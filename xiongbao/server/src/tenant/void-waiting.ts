/**
 * WORK LEFT FROM BEFORE A BAN IS VOID.
 *
 * Whatever a person had queued, or waiting for their decision, when their whole account was disabled is
 * not done once they are back: it is ended where it stands, says so, and is theirs to ask for again.
 * Recurring work goes on with its next occurrence, and none of those missed meanwhile is made up.
 *
 * Done when a ban is lifted, in the transaction that ends everything else from before it
 * (`endHandedOut`), and not when it begins or by a sweep. Every way back in goes through there, so it
 * makes no difference how long the ban lasted, who it came from, how many there were, or whether a
 * process was restarted meanwhile. If it fails, they stay out.
 *
 * What is ended is a row that could still go on. One that has used up its tries is over, though the queue
 * leaves it open: its reason and its date are the record of what happened, and stay. Doing it twice
 * changes nothing, and it holds against a worker that has the row in hand: closing it takes the claim away with it, and the worker's own last
 * word finds a row that is not its any more. The turn it was about to start is refused by the time its
 * work has been waiting (`./working-since.ts`).
 *
 * Kept as they were: a person's settings, standing permissions and grants, requests that wait for an
 * administrator, suggestions and drafts (which stay to be looked at, and are not sent to anybody any
 * more), and what was already sent off, which may have happened (an approved action that had begun is
 * reported as unknown by its own sweep).
 */

import {
  HANDLED_BY_PERSON,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { ATTEMPTS } from "../approvals/lines";
import type { ApprovalRecord } from "../approvals/types";
import { voidedReasonOf } from "../approvals/voided-after";
import { skipMissedTriggers } from "../automations/store";
import { runIdFor } from "../channels/group-run-id";
import { cardOf } from "../computer/account-cut";
import type { Database } from "../db/client";
import {
  acpTurns,
  approvalRequests,
  automationFirings,
  automations,
  automationTriggers,
  boardCards,
  channels,
  computerWaits,
  deliveryInbox,
  deliveryOutbox,
  flowRunRetries,
  groupMessagePrivate,
  groupMessages,
  groupTaskRuns,
  heartbeatRuns,
  localLearningState,
  memorySources,
  type PipelineStepStateRow,
  phoneTasks,
  proactiveCheckInRuns,
  proactivePings,
  proactiveSettings,
  proactiveSuggestions,
  projectWikiJobs,
  responsibilities,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  staffingProposals,
  stepIsSettled,
  taskEvents,
  tasks,
  wakerFlowRequests,
  wechatBindAttempts,
  wechatPrompts,
  workItems,
} from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { PHONE_TASK_RUNS } from "../phone-tasks/store";
import { answeredByApp, turnedAwayUncalled } from "../pipeline/action-step";
import { nextOccurrence, ScheduleRefusedError } from "../routines/schedule";
import { holdCards } from "../tasks/account-cut";
import { triedRuns } from "../tasks/runner";
import { TASK_RUNS } from "../tasks/state";
import { steadyRunId } from "../threads/one-at-a-time";
import {
  carryOnInTime,
  carryOnsInTime,
  endingInTime,
} from "../threads/stopped-runs";
import { flowRunEventWriter } from "../wakerflows/store";
import { DEFAULT_MAX_ATTEMPTS } from "../work/queue";
import { WORK_CUT_REASON } from "../xiongbao-account/sign-in";
import type { Held } from "./access";
import { actedNearCard, actedNearCardUntil } from "./acted-nearby";
import { cardsActedNear, toolsMayAct } from "./acted-steps";
import {
  actedInReplies,
  begunActions,
  firstOf,
  reasonOfRun,
  reasonsOfWork,
  reasonWithOthers,
  refOfTurn,
  voidGroupTurn,
  workOfAction,
} from "./void-actions";
import { voidAskedTurns } from "./void-asked";
import {
  among,
  cardOfTurn,
  cardSays,
  closeCardsVoid,
  dispatchWaitsNoMore,
  dropQueuedTurns,
  endGroupWaiting,
  followedCardOf,
  giveBackQuota,
  isInSharedGroup,
  onCard,
  sayTurnsVoid,
  sayWhyClosed,
  uncount,
  voidAfterAction,
} from "./void-records";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const now = sql`now()`;

/**
 * Queue kinds that are over once their row is finished with a reason, and how often each is handed out
 * (the `maxAttempts` it is claimed with).
 */
export const ENDED_KINDS = {
  ...ATTEMPTS,
  "automation.fire": DEFAULT_MAX_ATTEMPTS,
  "bot.message": DEFAULT_MAX_ATTEMPTS,
  "bot.wakeup": 1,
  "channel.dispatch": 1,
  "delivery.inbound": DEFAULT_MAX_ATTEMPTS,
  "delivery.outbound": DEFAULT_MAX_ATTEMPTS,
  "group.turn": 2,
  // These two wait for the person and are handed to nobody.
  "person.decision": 1,
  "person.question": 1,
  "phone.task": PHONE_TASK_RUNS,
  "proactive.run": 1,
  "responsibility.run": 2,
  "routine.fire": DEFAULT_MAX_ATTEMPTS,
  "routine.turn": 1,
  "sign-in.turn": 2,
} as const;

/** Kinds that end another way, each for its own reason ({@link voidQueue}, {@link voidDeviceActions}). */
export const ENDED_OTHERWISE = [
  "heartbeat.run",
  "proactive.task",
  "runner.action",
] as const;

/** Housekeeping: nobody asked for it, and it starts nothing of the person's. */
export const LEFT_ALONE = [
  "channel.summary",
  "computer.suspend",
  "delivery.push-receipt",
  "recovery.abandoned",
] as const;

/** What a row that is ended here is set to; a holder's claim goes with it. */
const ended = {
  finishedAt: now,
  claimedBy: null,
  leaseUntil: null,
  lastError: VOIDED_REASON,
  updatedAt: now,
};

/** Rows whose worker ends them itself: its turn had said everything before the ban (`endingInTime`). */
const notThese = (rows: readonly string[]) =>
  rows.length === 0
    ? undefined
    : notInArray(sql`${workItems.kind} || '/' || ${workItems.key}`, [...rows]);

/** This person's queue rows, whoever's frame they were offered in. */
const theirs = (userId: string) =>
  or(
    eq(workItems.tenantId, userId),
    sql`${workItems.payload}->>'ownerUserId' = ${userId}`,
    sql`${workItems.payload}->>'actorId' = ${userId}`,
  );

/**
 * This person's queue rows of these kinds that are waiting or under way. Not those out of tries, which
 * nobody takes again.
 */
const waiting = (userId: string, tries: Readonly<Record<string, number>>) =>
  and(
    isNull(workItems.finishedAt),
    or(
      ...Object.entries(tries).map(([kind, most]) =>
        and(
          eq(workItems.kind, kind),
          or(lt(workItems.attempts, most), gt(workItems.leaseUntil, now)),
        ),
      ),
    ),
    theirs(userId),
  );

/**
 * An answer from the employee somebody was asked through, still to be written where it was asked
 * (`goesHome`, agents/handoff-runner.ts). The work was done before the ban, and this is all of it anybody
 * is shown. Not in a group others are in: what an employee says there waits for its owner's word, who was
 * out (`overBeforeTheBan`). This server's own words are (`fixed`): the group was told that it would hear how the
 * work ended, and they say nothing of it or of anybody's account.
 */
const answersGoingHome = sql`(${workItems.kind} = 'bot.message' and ${workItems.payload}->>'answerIn' <> '' and ${workItems.payload}->>'answer' <> ''
  and (${workItems.payload}->>'fixed' <> '' or not ${isInSharedGroup(sql`${workItems.payload}->>'answerIn'`)}))`;

/**
 * End everything of this person's that is queued or waiting, inside the transaction that lets them back in.
 * `held`: whether they had access from one moment to another, with the ban that ends here counted in.
 */
export async function voidWaitingWork(
  tx: Transaction,
  userId: string,
  held: Held,
): Promise<void> {
  // First, as everything that touches a computer's queue does: its lock before any row of it.
  await voidDeviceActions(tx, userId);
  // A goal's row before its runs and their queue rows, as an event that comes in for it takes them.
  await tx
    .select({ id: responsibilities.id })
    .from(responsibilities)
    .where(eq(responsibilities.tenantId, userId))
    .orderBy(responsibilities.id)
    .for("update");
  const { over, rows } = await overBeforeTheBan(tx, userId, held);
  const goingOn = await workGoingOn(tx, userId);
  // Before the queue rows and the turns they are looked up by.
  const followed = await voidAfterActions(tx, userId, over);
  await voidGoalsAfterActions(tx, userId, over);
  const parked = await voidDecisions(tx, userId, rows, held);
  const unstarted = await voidTurns(tx, userId);
  await voidAskedTurns(tx, userId, runRefOfTurn);
  await skipMissedOccurrences(tx, userId);
  // Before the runs still going are ended, which have not come to anything.
  const flowsOver = await flowsOverBeforeTheBan(tx, userId, held);
  const steps = await voidPipelines(tx, userId);
  // And one that came to its end as its row was waited for: what is ended there is never `done`.
  flowsOver.push(...(await flowsOverBeforeTheBan(tx, userId, () => false)));
  await voidMessages(tx, userId);
  const goals = await unstartedGoals(tx, userId);
  const stopped = (await runsThatWaited(tx, userId)).filter(
    (id) => !over.includes(id),
  );
  const { refs, replies, begun } = await voidQueue(tx, userId, rows);
  // After the queue: a firing writes its run and then asks whether its item is still its own.
  await voidRuns(tx, userId, [...over, ...flowsOver]);
  await voidGroupReplies(tx, userId, replies, over);
  await sayWhyClosed(tx, userId, refs);
  await giveBackQuota(tx, userId, [...unstarted, ...goals, ...refs]);
  // Then the board, which says of every card what became of the work above.
  for (const [card, reason] of await lastRounds(tx, userId, goingOn))
    if (!followed.has(card) || reason === VOIDED_ACTION_REASONS.unsure)
      followed.set(card, reason);
  for (const card of await afterOtherActions(tx, userId))
    if (!followed.has(card)) followed.set(card, VOIDED_ACTION_REASONS.maybe);
  await voidCards(
    tx,
    userId,
    [...stopped, ...parked],
    followed,
    // A crew that is void takes the end of its own step no more, whatever that came to.
    over.filter((ref) => !steps.includes(ref)),
  );
  await sayWhatWasDone(tx, userId);
  await sayWhatFlowsDid(tx, userId);
  await sayInTheQueue(tx, userId, begun);
  await asThePerson(tx, userId, () => voidWikiJobs(tx, userId));
}

/**
 * Actions for a computer that was not connected. What was approved is already recorded as used up, so
 * nothing else stands between one of these and the computer once it is back. Their own computers, and a
 * colleague's whose employee they had asked: that one may have been away for as long as they were out.
 *
 * `last_error` is the word the queue reads the outcome from: anything else would count as an action whose
 * result nobody knows, and stop the computer. Why goes in the payload, for the conversation to say
 * (`devices/queued-results.ts`). One that was sent may have happened and is left to its own rule.
 */
async function voidDeviceActions(
  tx: Transaction,
  userId: string,
): Promise<void> {
  const unsent = and(
    sql`starts_with(${workItems.kind}, 'runner.action/')`,
    or(
      eq(workItems.tenantId, userId),
      sql`${workItems.payload}->'origin'->>'actorId' = ${userId}`,
    ),
    isNull(workItems.finishedAt),
    eq(workItems.attempts, 0),
  );
  const devices = await tx
    .selectDistinct({ kind: workItems.kind })
    .from(workItems)
    .where(unsent)
    .orderBy(workItems.kind);
  if (devices.length === 0) return;
  for (const { kind } of devices)
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${kind}, 0))`,
    );
  await tx
    .update(workItems)
    .set({
      ...ended,
      lastError: "failed",
      payload: sql`${workItems.payload} || ${{ voided: true }}::jsonb`,
    })
    .where(unsent);
}

/**
 * An action they allowed that was begun, and maybe done, with the employee yet to go on from it. What
 * waited on it says which, and its sweep, due now, says so in the conversation (`approvals/resume-sweep.ts`),
 * which it could not while they were out. Answers what each followed card it was for is to say.
 */
async function voidAfterActions(
  tx: Transaction,
  userId: string,
  over: readonly string[],
): Promise<Map<string, string>> {
  const begun = await tx
    .select({
      id: approvalRequests.id,
      action: approvalRequests.action,
      status: approvalRequests.status,
      decision: approvalRequests.decision,
      result: approvalRequests.result,
    })
    .from(approvalRequests)
    .innerJoin(
      workItems,
      and(
        eq(workItems.kind, "approval.resume"),
        eq(workItems.key, approvalRequests.id),
        isNull(workItems.finishedAt),
      ),
    )
    .where(
      and(
        eq(approvalRequests.ownerUserId, userId),
        or(
          eq(approvalRequests.status, "consumed"),
          // What they did themselves; ended with the other decisions below.
          and(
            eq(approvalRequests.status, "approved"),
            eq(approvalRequests.decision, "handled"),
          ),
        ),
      ),
    );
  const followed = new Map<string, string>();
  for (const request of begun as Pick<
    ApprovalRecord,
    "id" | "action" | "status" | "decision" | "result"
  >[]) {
    if (voidedReasonOf(request) === VOIDED_REASON) continue;
    const { continuation } = request.action;
    const reason = await reasonWithOthers(
      tx,
      userId,
      request,
      voidedReasonOf(request),
    );
    // Gone on from, and all said before the ban: only the card it is followed on is held, and says it.
    const said = over.includes(
      continuation?.cardRef ?? continuation?.runId ?? "",
    );
    const card = said
      ? await followedCardOf(tx, userId, request.action)
      : await voidAfterAction(tx, userId, request, reason);
    if (card && followed.get(card) !== VOIDED_ACTION_REASONS.unsure)
      followed.set(card, reason);
    if (!said) await endGroupWaiting(tx, userId, request.id);
  }
  if (begun.length > 0)
    await tx
      .update(workItems)
      .set({ runAt: now })
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          inArray(
            workItems.key,
            begun.map(({ id }) => id),
          ),
          isNull(workItems.finishedAt),
        ),
      );
  return followed;
}

/**
 * Work ended here that had more than one action to its name, or that an account cut had already told of its
 * action and ended: what was done before it stopped is not to be asked for again either. Of several, the
 * one nobody can be sure of is what the person has to look at first.
 */
async function sayWhatWasDone(tx: Transaction, userId: string): Promise<void> {
  const { unsure, done, maybe } = VOIDED_ACTION_REASONS;
  // Whoever closed one while its person was out may have known no more.
  const less = [VOIDED_REASON, maybe];
  // The work first, usually a handful, and then its actions: not every action ever done, each looked for in
  // everybody's runs.
  const work = [
    ...(await tx
      .select({ ref: tasks.runRef })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, userId),
          // A followed one may have had an action of an earlier round done long ago (`lastRounds`).
          eq(tasks.tracked, false),
          cardSays(less),
        ),
      )),
    ...(await tx
      .select({ ref: routineRuns.id })
      .from(routineRuns)
      .where(
        and(eq(routineRuns.tenantId, userId), inArray(routineRuns.error, less)),
      )),
    ...(await tx
      .select({ ref: responsibilityRuns.id })
      .from(responsibilityRuns)
      .where(
        and(
          eq(responsibilityRuns.tenantId, userId),
          inArray(responsibilityRuns.error, less),
        ),
      )),
    ...(await tx
      .select({ ref: sql<string>`${automationFirings.id}::text` })
      .from(automationFirings)
      .where(
        and(
          eq(automationFirings.tenantId, userId),
          inArray(automationFirings.error, less),
        ),
      )),
  ].flatMap(({ ref }) => ref ?? []);
  if (work.length === 0) return;
  const said = await begunActions(
    tx,
    userId,
    or(
      among(workOfAction, work),
      among(sql`${approvalRequests.action}->'continuation'->>'runId'`, work),
    ),
  );
  for (const reason of [unsure, done])
    for (const one of said)
      if (one.reason === reason)
        await voidAfterAction(tx, userId, one.request, reason, less);
  // What was begun and says no more than that yet; what was not has been given back (`giveBackQuota`), but
  // for a crew's steps, which are counted with the crew. However long they were out: whoever closed it then
  // could not look. By what was done up to then, as it may be an old one.
  const begun = and(
    eq(tasks.tenantId, userId),
    eq(tasks.tracked, false),
    cardSays([VOIDED_REASON]),
    or(gt(tasks.quotaUnits, 0), eq(tasks.source, "group_run")),
  );
  const near = await tx
    .update(tasks)
    .set({ lastError: onCard(maybe) })
    .where(
      and(
        begun,
        actedNearCardUntil(sql`"tasks"."updated_at" + interval '1 minute'`),
      ),
    )
    .returning({ ref: tasks.runRef });
  // And what nobody was asked about, which is in no request.
  const unasked = await cardsActedNear(tx, userId, begun);
  if (unasked.length > 0)
    near.push(
      ...(await tx
        .update(tasks)
        .set({ lastError: onCard(maybe) })
        .where(and(begun, among(sql`${tasks.id}::text`, unasked)))
        .returning({ ref: tasks.runRef })),
    );
  const runs = near.flatMap(({ ref }) => ref ?? []);
  if (runs.length === 0) return;
  await tx
    .update(automationFirings)
    .set({ error: maybe })
    .where(
      and(
        eq(automationFirings.tenantId, userId),
        eq(automationFirings.error, VOIDED_REASON),
        among(sql`${automationFirings.id}::text`, runs),
      ),
    );
  for (const table of [routineRuns, responsibilityRuns])
    await tx
      .update(table)
      .set({ error: maybe })
      .where(
        and(
          eq(table.tenantId, userId),
          eq(table.error, VOIDED_REASON),
          among(table.id, runs),
        ),
      );
}

/**
 * The same of a firing that started a WakerFlow. The card, the steps and the actions are its run's, which
 * goes by a ref of its own; and a run that stopped by itself while its person was out says nothing of this
 * anywhere else.
 */
async function sayWhatFlowsDid(tx: Transaction, userId: string): Promise<void> {
  const fired = await flowsOfFirings(
    tx,
    userId,
    eq(automationFirings.error, VOIDED_REASON),
  );
  for (const run of fired) {
    const reason = firstOf(await saidBySteps(tx, userId, stepsOf(run), []));
    if (reason !== VOIDED_REASON)
      await tx
        .update(automationFirings)
        .set({ error: reason })
        .where(
          and(
            eq(automationFirings.tenantId, userId),
            sql`${automationFirings.id}::text = ${run.id}`,
          ),
        );
  }
}

/**
 * The same of work whose row in the queue is where its person reads what became of it: a follow-up, what one
 * employee had asked of another, a task of their list.
 */
async function sayInTheQueue(
  tx: Transaction,
  userId: string,
  begun: readonly Begun[],
): Promise<void> {
  const said = await reasonsOfWork(
    tx,
    userId,
    begun.flatMap(({ tries }) => tries),
  );
  for (const { kind, key, tries } of begun) {
    const reason = firstOf(tries.flatMap((ref) => said.get(ref) ?? []));
    if (reason === VOIDED_REASON) continue;
    await tx
      .update(workItems)
      .set(
        kind === "bot.wakeup"
          ? {
              // An older release could leave one that is not an object.
              payload: sql`case when jsonb_typeof(${workItems.payload}) = 'object'
                then jsonb_set(${workItems.payload}, '{outcome,detail}', to_jsonb(${reason}::text))
                else ${workItems.payload} end`,
            }
          : { lastError: reason },
      )
      .where(
        and(
          eq(workItems.kind, kind),
          eq(workItems.key, key),
          eq(workItems.lastError, VOIDED_REASON),
        ),
      );
  }
}

/**
 * The work an employee was going on with, or was next to, from what the person has dealt with: a decision,
 * a question, the computer, a site to sign in to. By the ref the work goes by, and read before any of that
 * is ended: a turn that carries work on has a run of its own, and nothing else says whose work it is until
 * it is over. Not what the person never answered: they may have gone on with something else since.
 */
async function workGoingOn(tx: Transaction, userId: string): Promise<string[]> {
  // Not one out of tries, which nobody takes again: the work has gone on without it since.
  const due = (kind: "approval.resume" | "person.response" | "sign-in.turn") =>
    and(
      eq(workItems.kind, kind),
      isNull(workItems.finishedAt),
      or(
        lt(workItems.attempts, ENDED_KINDS[kind]),
        gt(workItems.leaseUntil, now),
      ),
    );
  const inQueue = (kind: Parameters<typeof due>[0], key: SQLWrapper) =>
    sql`exists (select 1 from ${workItems} where ${due(kind)} and ${workItems.key} = ${key})`;
  const rows: { continuation: unknown }[] = [
    ...(await tx
      .select({
        continuation: sql`${approvalRequests.action}->'continuation'`,
      })
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.ownerUserId, userId),
          inQueue("approval.resume", approvalRequests.id),
        ),
      )),
    ...(await tx
      .select({ continuation: sql`${workItems.payload}->'question'` })
      .from(workItems)
      .where(and(due("person.response"), theirs(userId)))),
    ...(await tx
      .select({ continuation: computerWaits.continuation })
      .from(computerWaits)
      .where(
        and(
          eq(computerWaits.ownerUserId, userId),
          eq(computerWaits.status, "resuming"),
        ),
      )),
    ...(await tx
      .select({ continuation: signInRequests.continuation })
      .from(signInRequests)
      .where(
        and(
          eq(signInRequests.ownerUserId, userId),
          inQueue("sign-in.turn", signInRequests.id),
        ),
      )),
  ];
  return [
    ...new Set(rows.flatMap(({ continuation }) => cardOf(continuation) ?? [])),
  ];
}

/**
 * What became of the actions of each followed card's last round, and of the one it still waits for a
 * decision in. The other rounds are over, and have said what they did. A round that was carried on is the
 * same one, by the ref its first turn goes by: the lines of the turns after it name that (`workRef`), and
 * what is still being gone on with says it itself (`goingOn`).
 *
 * A turn of other work may have hung on the card, being in the same conversation: a routine's, carried on.
 * Its own ref is on no line of the card, and what it did says nothing of the card. An external employee's
 * is the card's all the same: a message to it in a group goes by a ref that is written on no card.
 */
async function lastRounds(
  tx: Transaction,
  userId: string,
  goingOn: readonly string[],
): Promise<Map<string, string>> {
  /** Whether `ref` is work of this card, and not only of the conversation it is in. */
  const its = (card: "card" | "chain" | "work", ref: SQL) => {
    const of = sql.raw(card);
    return sql`(${ref} = ${of}.run_ref or exists (
      select 1 from ${taskEvents} own
      where own.tenant_id = ${userId} and own.task_id = ${of}.id and own.detail->>'runId' = ${ref}))`;
  };
  const open = (await tx.execute(sql`
    with recursive last as materialized (
      select card.id, card.run_ref, card.pending_approval_id,
        coalesce(card.active_run_ref, line.run, card.run_ref) as run
      from ${tasks} card
      left join lateral (
        select line.detail->>'runId' as run from ${taskEvents} line
        where line.tenant_id = card.tenant_id and line.task_id = card.id
          and line.kind in ('run_ended', 'run_failed') and line.detail->>'runId' is not null
          and (line.detail->>'workRef' is null or ${its("card", sql`line.detail->>'workRef'`)}
            or starts_with(line.detail->>'runId', 'acp-'))
        order by line.created_at desc limit 1) line on true
      where card.tenant_id = ${userId} and card.tracked and card.status in ('running', 'needs_action')),
    chain as (
      select last.id, last.run_ref, ${workOfAction} as ref from last join ${approvalRequests}
        on ${approvalRequests.ownerUserId} = ${userId}
          and (${approvalRequests.runId} = last.run or ${approvalRequests.id} = last.pending_approval_id)
      union
      select last.id, last.run_ref, going.ref
        from last, jsonb_array_elements_text(${JSON.stringify(goingOn)}::text::jsonb) going(ref)),
    work as (
      (select last.id, last.run_ref, last.run as ref from last where last.run is not null
        union
        select chain.* from chain where ${its("chain", sql`chain.ref`)})
      union
      select work.id, work.run_ref, line.detail->>'workRef' from work join ${taskEvents} line
        on line.tenant_id = ${userId} and line.task_id = work.id and line.detail->>'runId' = work.ref
        where ${its("work", sql`line.detail->>'workRef'`)})
    select work.id as card, work.ref as round from work
    union
    select last.id, ${refOfTurn} from last join ${acpTurns} turn
      on turn.tenant_id = ${userId} and starts_with(last.run, 'acp-' || turn.turn_id)`)) as unknown as {
    card: string;
    round: string;
  }[];
  if (open.length === 0) return new Map();
  const begun = await begunActions(
    tx,
    userId,
    among(
      workOfAction,
      open.map(({ round }) => round),
    ),
  );
  const said = new Map<string, string>();
  for (const { card, round } of open)
    for (const { work, reason } of begun)
      if (
        work === round &&
        reason !== VOIDED_REASON &&
        said.get(card) !== VOIDED_ACTION_REASONS.unsure
      )
        said.set(card, reason);
  return said;
}

/**
 * The followed cards in whose conversation an action was begun since the work came up, or before they went
 * to somebody else. Not every way a round comes to its card is written down (an answer typed in the open
 * conversation, a second piece of work taken on in one turn), so one of these, with nothing better known
 * of it, is never to say only "ask for it again".
 */
async function afterOtherActions(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  const open = and(
    eq(tasks.tenantId, userId),
    eq(tasks.tracked, true),
    inArray(tasks.status, ["running", "needs_action"]),
  );
  const cards = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(open, actedNearCard));
  return [
    ...cards.map(({ id }) => id),
    ...(await cardsActedNear(tx, userId, open)),
  ];
}

/**
 * Runs of goals that were going on from an action they had stopped for: the request is over by then, and
 * what became of the action is only said here. What was done is not to be asked for again.
 */
async function voidGoalsAfterActions(
  tx: Transaction,
  userId: string,
  over: readonly string[],
): Promise<void> {
  const goingOn = await tx
    .select({
      id: responsibilityRuns.id,
      continuation: responsibilityRuns.continuation,
    })
    .from(responsibilityRuns)
    .where(
      and(
        eq(responsibilityRuns.tenantId, userId),
        inArray(responsibilityRuns.status, ["queued", "running"]),
        isNotNull(responsibilityRuns.continuation),
        notInArray(responsibilityRuns.id, [...over]),
      ),
    );
  for (const { id, continuation } of goingOn) {
    const reason = await reasonOfRun(
      tx,
      userId,
      id,
      continuation?.waiting.approvalId,
    );
    if (reason === VOIDED_REASON) continue;
    await tx
      .update(responsibilityRuns)
      .set({
        status: "skipped",
        error: reason,
        waiting: null,
        continuation: null,
        finishedAt: now,
      })
      .where(eq(responsibilityRuns.id, id));
    await closeCardsVoid(tx, userId, [id], reason, { waited: true });
  }
}

/**
 * What waits for the person's word, and what they allowed that nothing has been done about.
 *
 * `completed` with an error, rather than `denied`: it was not refused, and the app takes a decided request
 * for one that is being carried on. What the person had answered stays on the row. One that was already
 * begun (`consumed`) may have happened: the sweep that finds it says so (`approvals/resume-sweep.ts`). One
 * the person did themselves was done, and says that.
 *
 * Answers the cards of the turns that had stopped for the person at a computer or a site: closed then as
 * ones to look at, with nothing but the wait to say otherwise. Not one whose turn has been carried on and
 * has said everything: only its result is still to be written.
 */
async function voidDecisions(
  tx: Transaction,
  userId: string,
  over: readonly string[],
  held: Held,
): Promise<string[]> {
  const reason = sql`case when ${approvalRequests.decision} = 'handled'
    then ${{ content: HANDLED_BY_PERSON }}::jsonb
    else ${{ content: VOIDED_REASON, error: VOIDED_REASON }}::jsonb end`;
  const unresumed = exists(
    tx
      .select({ one: sql`1` })
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          sql`${workItems.key} = ${approvalRequests.id}`,
          isNull(workItems.finishedAt),
        ),
      ),
  );
  // An external employee's permission is answered inside its turn, so it is open as long as that is.
  const turnOpen = exists(
    tx
      .select({ one: sql`1` })
      .from(acpTurns)
      .where(
        and(
          sql`${acpTurns.tenantId} = ${approvalRequests.ownerUserId}`,
          sql`'acp:' || ${acpTurns.turnId} = ${approvalRequests.runId}`,
          turnNotOver,
        ),
      ),
  );
  const undecided = await tx
    .update(approvalRequests)
    .set({
      status: "completed",
      result: sql`coalesce(${approvalRequests.result}, ${reason})`,
      decidedAt: sql`coalesce(${approvalRequests.decidedAt}, now())`,
      completedAt: now,
    })
    .where(
      and(
        eq(approvalRequests.ownerUserId, userId),
        or(
          eq(approvalRequests.status, "pending"),
          and(
            eq(approvalRequests.status, "approved"),
            or(
              and(
                isNull(approvalRequests.result),
                or(sql`${approvalRequests.runId} not like 'acp:%'`, turnOpen),
              ),
              // Done by the person, or refused at the last check: only the employee was to go on from it.
              unresumed,
            ),
          ),
          and(eq(approvalRequests.status, "denied"), unresumed),
        ),
      ),
    )
    .returning({ runId: approvalRequests.runId });
  const openSignIns = and(
    eq(signInRequests.ownerUserId, userId),
    inArray(signInRequests.status, [
      "pending",
      "filling",
      "code_required",
      "taken_over",
    ]),
  );
  // Read before they are ended, which takes what the turn would have gone on with.
  const signIns = await tx
    .select({
      id: signInRequests.id,
      continuation: signInRequests.continuation,
    })
    .from(signInRequests)
    .where(openSignIns)
    .for("update");
  // Answered, with the turn that is to go on still in the queue (`passwords/carry-on.ts`), which ends below.
  const answered = await tx
    .select({
      id: signInRequests.id,
      continuation: signInRequests.continuation,
    })
    .from(signInRequests)
    .innerJoin(
      workItems,
      and(
        eq(workItems.kind, "sign-in.turn"),
        sql`${workItems.key} = ${signInRequests.id}`,
        isNull(workItems.finishedAt),
        notThese(over),
      ),
    )
    .where(eq(signInRequests.ownerUserId, userId));
  await tx
    .update(signInRequests)
    .set({
      status: "cancelled",
      outcome: VOIDED_REASON,
      resolvedAt: now,
      fillingUntil: null,
      continuation: null,
    })
    .where(openSignIns);
  const waits = await tx
    .update(computerWaits)
    .set({ status: "done", finishedAt: now, leaseUntil: null })
    .where(
      and(
        eq(computerWaits.ownerUserId, userId),
        ne(computerWaits.status, "done"),
      ),
    )
    .returning({
      id: computerWaits.id,
      continuation: computerWaits.continuation,
    });
  const parked = [...signIns, ...answered, ...waits].filter(
    ({ id }) => !carryOnInTime(id, held),
  );
  const waitedFor = [
    ...undecided.map(({ runId }) => runId),
    ...parked.flatMap(({ continuation }) => {
      const { runId } = (continuation ?? {}) as { runId?: string };
      return runId ? [runId] : [];
    }),
  ];
  if (waitedFor.length > 0)
    await dispatchWaitsNoMore(
      tx,
      waitedFor,
      await reasonsOfWork(tx, userId, waitedFor),
    );
  await tx
    .update(staffingProposals)
    .set({
      status: "discarded",
      // Beside the steps that were done, where the card and the employee read what became of it.
      result: sql`(case when jsonb_typeof(${staffingProposals.result}) = 'array'
        then ${staffingProposals.result} else '[]'::jsonb end) || ${JSON.stringify([{ step: "作废", outcome: "failed", message: VOIDED_REASON }])}::text::jsonb`,
      updatedAt: now,
    })
    .where(
      and(
        eq(staffingProposals.ownerId, userId),
        inArray(staffingProposals.status, [
          "pending",
          "applying",
          "partially_applied",
        ]),
      ),
    );
  return parked.flatMap(({ continuation }) => cardOf(continuation) ?? []);
}

const turnNotOver = notInArray(acpTurns.status, [
  "done",
  "interrupted",
  "cancelled",
]);

const runRefOfTurn = sql<
  string | null
>`case when jsonb_typeof(${acpTurns.prompt}) = 'object' then ${acpTurns.prompt}->>'runRef' end`;

/**
 * External employees' turns: queued for a computer, or on one and not reported over. Answers which cards
 * belong to turns no computer had been sent.
 */
async function voidTurns(tx: Transaction, userId: string): Promise<string[]> {
  const mine = eq(acpTurns.tenantId, userId);
  const queued = await tx
    .update(acpTurns)
    .set({ status: "cancelled", updatedAt: now })
    .where(and(mine, eq(acpTurns.status, "queued")))
    .returning({
      turnId: acpTurns.turnId,
      threadId: acpTurns.threadId,
      runRef: runRefOfTurn,
    });
  const stopped = await tx
    .update(acpTurns)
    .set({ status: "interrupted", updatedAt: now })
    .where(and(mine, turnNotOver))
    .returning({
      turnId: acpTurns.turnId,
      threadId: acpTurns.threadId,
      runRef: runRefOfTurn,
    });
  // Said once more where the computer had been told to go ahead with something, or had not had to ask, that
  // would be done twice.
  const permission = (turnId: string) => `acp:${turnId}`;
  const allowed = await begunActions(
    tx,
    userId,
    among(
      approvalRequests.runId,
      stopped.map(({ turnId }) => permission(turnId)),
    ),
  );
  const unasked = await reasonsOfWork(
    tx,
    userId,
    stopped.map(({ turnId, runRef }) => cardOfTurn(turnId, runRef)),
  );
  const acted = stopped.flatMap(({ turnId, runRef }) =>
    unasked.has(cardOfTurn(turnId, runRef)) ||
    allowed.some(({ runId }) => runId === permission(turnId))
      ? turnId
      : [],
  );
  await sayTurnsVoid(tx, userId, [...queued, ...stopped], new Set(acted));
  await dropQueuedTurns(
    tx,
    userId,
    queued.map(({ turnId }) => turnId),
  );
  return queued.map(({ turnId, runRef }) => cardOfTurn(turnId, runRef));
}

/**
 * Runs of goals nobody had started: waiting for their turn, their conversation or their employee's
 * computer, with the card of the first try open. One that is under way says itself whether it had begun.
 * One that waits after a try that failed had, and so had one that goes on from what it stopped for
 * (`responsibilities/engine.ts`). One that an account cut put aside while it waited had not either.
 */
async function unstartedGoals(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ id: responsibilityRuns.id })
    .from(responsibilityRuns)
    .where(
      and(
        eq(responsibilityRuns.tenantId, userId),
        or(
          eq(responsibilityRuns.status, "queued"),
          eq(responsibilityRuns.error, WORK_CUT_REASON),
        ),
        isNull(responsibilityRuns.continuation),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(workItems)
            .where(
              and(
                eq(workItems.kind, "responsibility.run"),
                sql`${workItems.key} = ${responsibilityRuns.id}`,
                sql`${workItems.payload} ? 'failedRetries'`,
              ),
            ),
        ),
      ),
    );
  return rows.map(({ id }) => id);
}

/**
 * Runs that stopped to wait for something, or were to go on from it. Whoever ran them closed their card
 * then, as one to look at where it was not for the person to decide.
 */
async function runsThatWaited(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  const rows = [
    ...(await tx
      .select({ id: responsibilityRuns.id })
      .from(responsibilityRuns)
      .where(
        and(
          eq(responsibilityRuns.tenantId, userId),
          or(
            eq(responsibilityRuns.status, "waiting"),
            and(
              eq(responsibilityRuns.status, "queued"),
              isNotNull(responsibilityRuns.continuation),
            ),
          ),
        ),
      )),
    ...(await tx
      .select({ id: routineRuns.id })
      .from(routineRuns)
      .where(
        and(
          eq(routineRuns.tenantId, userId),
          eq(routineRuns.status, "waiting"),
        ),
      )),
    ...(await tx
      .select({ id: automationFirings.id })
      .from(automationFirings)
      .where(
        and(
          eq(automationFirings.tenantId, userId),
          eq(automationFirings.status, "waiting"),
        ),
      )),
  ];
  return rows.map(({ id }) => id);
}

/**
 * The runs and cards of turns here that had said everything before the ban, with only their files to be
 * listed or their result to be written: that is still to come, and is what they came to. And the queue rows
 * they were taken from.
 */
async function overBeforeTheBan(
  tx: Transaction,
  userId: string,
  held: Held,
): Promise<{ over: string[]; rows: string[] }> {
  const waits = carryOnsInTime(held);
  const carriedOn =
    waits.length === 0
      ? []
      : await tx
          .select({ id: routineRuns.id })
          .from(routineRuns)
          .where(
            and(
              eq(routineRuns.tenantId, userId),
              eq(routineRuns.status, "waiting"),
              inArray(
                sql`coalesce(${routineRuns.waiting}->>'waitId', ${routineRuns.waiting}->>'signInRequestId')`,
                waits,
              ),
            ),
          );
  const { refs, rows } = endingInTime(held);
  // One in a group others are in is void all the same: its owner is out, and cannot be asked whether they
  // may read it (`staysAnswered`, channels/group.ts).
  const shared = (
    refs.length === 0
      ? []
      : await tx
          .select({ id: groupMessages.id })
          .from(groupMessages)
          .where(
            and(
              eq(groupMessages.ownerUserId, userId),
              ne(groupMessages.tenantId, userId),
              inArray(groupMessages.status, ["queued", "running", "waiting"]),
            ),
          )
  ).map(({ id }) => runIdFor(id));
  return {
    over: [
      ...refs.filter((ref) => !shared.includes(ref)),
      ...carriedOn.map(({ id }) => id),
    ],
    rows,
  };
}

/** This person's firings that started a WakerFlow and answer `which`, with the run each of them started. */
const flowsOfFirings = (
  tx: Transaction,
  userId: string,
  which: SQL | undefined,
) =>
  tx
    .select({
      id: sql<string>`${automationFirings.id}::text`,
      status: groupTaskRuns.status,
      at: groupTaskRuns.updatedAt,
      steps: groupTaskRuns.steps,
    })
    .from(automationFirings)
    .innerJoin(
      wakerFlowRequests,
      and(
        eq(wakerFlowRequests.tenantId, automationFirings.tenantId),
        eq(wakerFlowRequests.requestId, automationFirings.id),
      ),
    )
    .innerJoin(
      groupTaskRuns,
      and(
        eq(groupTaskRuns.tenantId, automationFirings.tenantId),
        eq(groupTaskRuns.id, wakerFlowRequests.runId),
      ),
    )
    .where(and(eq(automationFirings.tenantId, userId), which));

/**
 * Firings whose WakerFlow run is done, or had failed or been stopped before the ban: `settleFlows`
 * (automations/waker-executor.ts) has only to write that on them, and it is what they came to. One that
 * failed while they were out was broken off by the ban, and is void.
 */
async function flowsOverBeforeTheBan(
  tx: Transaction,
  userId: string,
  held: Held,
): Promise<string[]> {
  const rows = await flowsOfFirings(
    tx,
    userId,
    and(
      inArray(automationFirings.status, ["running", "waiting"]),
      inArray(groupTaskRuns.status, ["done", "failed", "aborted"]),
    ),
  );
  return rows
    .filter(({ status, at }) => status === "done" || held(+at, +at))
    .map(({ id }) => id);
}

/**
 * Runs of goals, routines, automations, heartbeats and check-ins that are queued, under way or waiting.
 * Not one that was `over` before.
 */
async function voidRuns(
  tx: Transaction,
  userId: string,
  over: readonly string[],
): Promise<void> {
  await tx
    .update(responsibilityRuns)
    .set({
      status: "skipped",
      error: VOIDED_REASON,
      waiting: null,
      continuation: null,
      finishedAt: now,
    })
    .where(
      and(
        eq(responsibilityRuns.tenantId, userId),
        inArray(responsibilityRuns.status, ["queued", "running", "waiting"]),
        notInArray(responsibilityRuns.id, [...over]),
      ),
    );
  await tx
    .update(routineRuns)
    .set({
      status: "skipped",
      error: VOIDED_REASON,
      waiting: null,
      finishedAt: now,
    })
    .where(
      and(
        eq(routineRuns.tenantId, userId),
        or(isNull(routineRuns.status), eq(routineRuns.status, "waiting")),
        notInArray(routineRuns.id, [...over]),
      ),
    );
  await tx
    .update(automationFirings)
    .set({
      status: "skipped",
      error: VOIDED_REASON,
      waitReason: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(automationFirings.tenantId, userId),
        inArray(automationFirings.status, ["queued", "running", "waiting"]),
        notInArray(sql`${automationFirings.id}::text`, [...over]),
      ),
    );
  const beats = await tx
    .update(heartbeatRuns)
    .set({ outcome: "failed", error: VOIDED_REASON, finishedAt: now })
    .where(
      and(
        eq(heartbeatRuns.ownerUserId, userId),
        eq(heartbeatRuns.outcome, "running"),
      ),
    )
    .returning({ id: heartbeatRuns.id });
  const beaten = await reasonsOfWork(
    tx,
    userId,
    beats.map(({ id }) => id),
  );
  for (const [id, error] of beaten)
    await tx
      .update(heartbeatRuns)
      .set({ error })
      .where(eq(heartbeatRuns.id, id));
  await tx
    .update(proactiveCheckInRuns)
    .set({ outcome: "failed", error: VOIDED_REASON, finishedAt: now })
    .where(
      and(
        eq(proactiveCheckInRuns.ownerUserId, userId),
        eq(proactiveCheckInRuns.outcome, "running"),
      ),
    );
  await tx
    .update(proactiveSettings)
    .set({ lastStatus: "error", lastError: VOIDED_REASON })
    .where(
      and(
        eq(proactiveSettings.ownerUserId, userId),
        eq(proactiveSettings.lastStatus, "running"),
      ),
    );
}

/**
 * Whatever came due while they were out has been missed: the next one is the first after this moment. A
 * clock left in the past would have its sweep make the last one up, as if it were only a little late.
 */
async function skipMissedOccurrences(
  tx: Transaction,
  userId: string,
): Promise<void> {
  const at = new Date();
  const due = await tx
    .select({
      id: routines.id,
      cron: routines.cron,
      timezone: routines.timezone,
    })
    .from(routines)
    .where(
      and(
        eq(routines.ownerUserId, userId),
        eq(routines.enabled, true),
        lte(routines.nextRunAt, at),
      ),
    )
    .for("update");
  for (const { id, cron, timezone } of due) {
    let next: Date;
    try {
      next = nextOccurrence(cron, timezone, at);
    } catch (error) {
      // Its sweep switches it off and says why.
      if (error instanceof ScheduleRefusedError) continue;
      throw error;
    }
    await tx
      .update(routines)
      .set({ nextRunAt: next, updatedAt: now })
      .where(eq(routines.id, id));
  }
  const arranged = await tx
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.tenantId, userId),
        exists(
          tx
            .select({ one: sql`1` })
            .from(automationTriggers)
            .where(
              and(
                sql`${automationTriggers.automationId} = ${automations.id}`,
                eq(automationTriggers.tenantId, userId),
                eq(automationTriggers.enabled, true),
                lte(automationTriggers.nextRunAt, at),
              ),
            ),
        ),
      ),
    )
    .for("update");
  for (const automation of arranged)
    await skipMissedTriggers(tx, automation, at);
  await tx
    .update(proactiveSettings)
    .set({
      nextRunAt: sql`now() + make_interval(mins => ${proactiveSettings.intervalMinutes})`,
    })
    .where(
      and(
        eq(proactiveSettings.ownerUserId, userId),
        eq(proactiveSettings.enabled, true),
        lte(proactiveSettings.nextRunAt, at),
      ),
    );
  await tx
    .update(memorySources)
    .set({ nextSyncAt: sql`now() + interval '15 minutes'` })
    .where(
      and(
        eq(memorySources.ownerUserId, userId),
        eq(memorySources.enabled, true),
        lte(memorySources.nextSyncAt, at),
      ),
    );
  await tx
    .update(localLearningState)
    .set({ nextRunAt: sql`now() + interval '1 day'` })
    .where(
      and(
        eq(localLearningState.tenantId, userId),
        eq(localLearningState.enabled, true),
        lte(localLearningState.nextRunAt, at),
      ),
    );
}

type PipelineRun = Pick<typeof groupTaskRuns.$inferSelect, "id" | "steps">;

const stepsOf = ({ steps }: Pick<PipelineRun, "steps">) =>
  Array.isArray(steps) ? steps : [];

const NOTHING_DONE = [VOIDED_REASON, withoutWhoseAccount(VOIDED_REASON)];
const MAY_BE_DONE = Object.values(VOIDED_ACTION_REASONS).flatMap((said) => [
  said,
  withoutWhoseAccount(said),
]);
/** Why a request was taken back that its person had not answered, for what it asked to go on without. */
const ALLOWED_BY_RULE: readonly string[] = [
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
];

/**
 * What is known of these steps of one run, whatever they did it with. `open`: the runs as they were.
 * `read`: the runs within this one whose steps have been looked at.
 */
async function saidBySteps(
  tx: Transaction,
  userId: string,
  steps: readonly PipelineStepStateRow[],
  open: readonly TriedRun[],
  read: Set<string> = new Set(),
): Promise<string[]> {
  const refs = steps.flatMap(({ runRef }) => runRef ?? []);
  const said = [...(await reasonsOfWork(tx, userId, refs)).values()];
  for (const step of steps)
    said.push(...(await saidByStep(tx, userId, step, open, read)));
  return said;
}

/**
 * Whether an action step that is over never got to its app: we turned it away, its person skipped it or it
 * had stopped for a decision that never let it go on, or this looked at it before (an earlier disable) and
 * nothing of it was done. A request that was allowed, or taken back because a rule allows it from now on,
 * says nothing: what a rule lets through is not marked on it.
 */
async function neverCalled(
  tx: Transaction,
  userId: string,
  runRef: string,
  { state, error }: PipelineStepStateRow,
): Promise<boolean> {
  if (state !== "failed" && state !== "skipped") return false;
  if (error) {
    if (MAY_BE_DONE.includes(error) || answeredByApp(error)) return false;
    if (NOTHING_DONE.includes(error) || turnedAwayUncalled(error)) return true;
  }
  const asked = await tx
    .select({
      status: approvalRequests.status,
      why: sql<string | null>`${approvalRequests.result}->>'error'`,
    })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.ownerUserId, userId),
        eq(approvalRequests.runId, runRef),
      ),
    );
  return (
    asked.length > 0 &&
    asked.every(
      ({ status, why }) =>
        status === "pending" ||
        (status === "denied" && !ALLOWED_BY_RULE.includes(why ?? "")),
    )
  );
}

/**
 * What a step did that is in no turn of its own: an app called with nobody in between, which leaves no step
 * to look at and, where nobody had to be asked, no request; or a Flow started within this one, whichever
 * time it was tried.
 */
async function saidByStep(
  tx: Transaction,
  userId: string,
  step: PipelineStepStateRow,
  open: readonly TriedRun[],
  read: Set<string> = new Set(),
): Promise<string[]> {
  const { kind, tool, runRef, approvalId, childRunId } = step;
  if (kind === "action")
    return tool &&
      runRef &&
      !approvalId &&
      (await toolsMayAct(tx, [tool])) &&
      !(await neverCalled(tx, userId, runRef, step))
      ? [VOIDED_ACTION_REASONS.maybe]
      : [];
  if (!childRunId || read.has(childRunId)) return [];
  const child =
    open.find(({ id }) => id === childRunId) ??
    (await triedRun(tx, userId, childRunId));
  if (!child) return [];
  const said: string[] = [];
  for (const one of [child, ...(await otherTries(tx, userId, child))]) {
    if (read.has(one.id)) continue;
    read.add(one.id);
    said.push(...(await saidBySteps(tx, userId, stepsOf(one), open, read)));
  }
  return said;
}

type TriedRun = PipelineRun &
  Pick<typeof groupTaskRuns.$inferSelect, "parentRunId" | "parentStepId">;

const ofTry = {
  id: groupTaskRuns.id,
  steps: groupTaskRuns.steps,
  parentRunId: groupTaskRuns.parentRunId,
  parentStepId: groupTaskRuns.parentStepId,
};

const triedRun = async (
  tx: Transaction,
  userId: string,
  id: string,
): Promise<TriedRun | undefined> =>
  (
    await tx
      .select(ofTry)
      .from(groupTaskRuns)
      .where(and(eq(groupTaskRuns.tenantId, userId), eq(groupTaskRuns.id, id)))
  )[0];

/**
 * The other runs of the same piece of work, by their steps: what this one was started again from, and those
 * started again from that (`retry`, wakerflows/store.ts). What was over by then is in the new run with its
 * output alone, and the step it starts at with nothing: which turn or app it was done by is only to be read
 * here. One started by a step of another Flow is a new run each time that one is started again: what the same
 * step had started before is the same work.
 */
async function otherTries(
  tx: Transaction,
  userId: string,
  run: TriedRun,
): Promise<TriedRun[]> {
  const found = new Map([[run.id, run]]);
  const look = async (which: SQL | undefined) => {
    const rows = await tx
      .select(ofTry)
      .from(groupTaskRuns)
      .where(and(eq(groupTaskRuns.tenantId, userId), which));
    const more = rows.filter(({ id }) => !found.has(id));
    for (const one of more) found.set(one.id, one);
    return more;
  };
  const { parentRunId, parentStepId } = run;
  let next: TriedRun[] = [run];
  if (parentRunId && parentStepId) {
    const parent = await triedRun(tx, userId, parentRunId);
    const before = parent ? await otherTries(tx, userId, parent) : [];
    if (before.length > 0)
      next.push(
        ...(await look(
          and(
            eq(groupTaskRuns.parentStepId, parentStepId),
            inArray(
              groupTaskRuns.parentRunId,
              before.map(({ id }) => id),
            ),
          ),
        )),
      );
  }
  while (next.length > 0) {
    const ids = next.map(({ id }) => id);
    const retried = (
      of: typeof flowRunRetries.newRunId | typeof flowRunRetries.sourceRunId,
      from: typeof flowRunRetries.newRunId | typeof flowRunRetries.sourceRunId,
    ) =>
      inArray(
        groupTaskRuns.id,
        tx
          .select({ id: of })
          .from(flowRunRetries)
          .where(and(eq(flowRunRetries.tenantId, userId), inArray(from, ids))),
      );
    next = await look(
      or(
        retried(flowRunRetries.sourceRunId, flowRunRetries.newRunId),
        retried(flowRunRetries.newRunId, flowRunRetries.sourceRunId),
      ),
    );
  }
  found.delete(run.id);
  return [...found.values()];
}

/**
 * Crews and Flows, stopped at the step they were on, as the person's own 「停止」 with a reason would leave
 * them (`abort`, pipeline/store.ts): from there they can start again from that step.
 *
 * The crew of a shared group goes to a colleague with its runs once whoever made it is out of the group, and
 * what they say must not tell whose account was disabled. Answers the refs of the steps that had begun.
 */
async function voidPipelines(
  tx: Transaction,
  userId: string,
): Promise<string[]> {
  const open = await tx
    .select()
    .from(groupTaskRuns)
    .where(
      and(
        eq(groupTaskRuns.tenantId, userId),
        inArray(groupTaskRuns.status, ["running", "awaiting_action"]),
      ),
    )
    .for("update");
  if (open.length === 0) return [];
  // Of the group's own row (`channelWakerGroupId`, waker-groups/channel-link.ts).
  const crew = sql<string | null>`${channels}."waker_group_id"`;
  const sharedCrews = await tx
    .select({ id: crew })
    .from(channels)
    .where(
      and(
        eq(channels.tenantId, TEAM_TENANT),
        inArray(
          crew,
          open.map(({ groupId }) => groupId),
        ),
      ),
    );
  const steps: string[] = [];
  for (const run of open) {
    const shared = sharedCrews.some(({ id }) => id === run.groupId);
    const before = stepsOf(run);
    // The step it stopped at may have had its action done: trying again from there would do it twice.
    const step = before[run.cursor];
    const earlier = run.flowId
      ? (await otherTries(tx, userId, run)).map(stepsOf)
      : [];
    const reason = firstOf([
      await reasonOfRun(tx, userId, step?.runRef ?? "", step?.approvalId),
      ...(step ? await saidByStep(tx, userId, step, open) : []),
      ...(await saidBySteps(
        tx,
        userId,
        // Going on from here does the steps after it again as well.
        earlier.flatMap((steps) => steps.slice(run.cursor)),
        open,
      )),
    ]);
    const refs = before.flatMap(({ runRef }) => runRef ?? []);
    // Its card is of all the steps: one that was over by then may have had its action done as well.
    const whole = firstOf([
      reason,
      ...(await saidBySteps(tx, userId, [...before, ...earlier.flat()], open)),
    ]);
    const after = before.map((step, at): PipelineStepStateRow => {
      if (at !== run.cursor || stepIsSettled(step.state)) return step;
      const { approvalId, question, ...left } = step as PipelineStepStateRow & {
        question?: string;
      };
      return {
        ...left,
        state: "failed",
        error: shared ? withoutWhoseAccount(reason) : reason,
      };
    });
    steps.push(...refs);
    const [closed] = await tx
      .update(groupTaskRuns)
      .set({
        status: "failed",
        steps: after,
        advanceOwner: null,
        revision: sql`${groupTaskRuns.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(groupTaskRuns.id, run.id))
      .returning({ revision: groupTaskRuns.revision });
    if (whole !== VOIDED_REASON)
      await closeCardsVoid(tx, userId, [run.id], whole);
    if (step?.runRef && reason !== VOIDED_REASON)
      await closeCardsVoid(tx, userId, [step.runRef], reason);
    if (run.flowId && closed)
      await flowRunEventWriter(tx, {
        tenantId: userId,
        runId: run.id,
        flowId: run.flowId,
        revision: closed.revision,
        inputs: {},
        before: { status: run.status, steps: before },
        after: { status: "failed", cursor: run.cursor, steps: after },
      });
  }
  return steps;
}

/** Messages that came in or are to go out through a chat app, a text message, mail or the phone app. */
async function voidMessages(tx: Transaction, userId: string): Promise<void> {
  await tx
    .update(deliveryInbox)
    .set({ state: "failed", error: VOIDED_REASON })
    .where(
      and(
        eq(deliveryInbox.ownerUserId, userId),
        inArray(deliveryInbox.state, ["queued", "running", "accepted"]),
      ),
    );
  // Only what was not on its way: whether the others arrived is their own sweep's to say.
  await tx
    .update(deliveryOutbox)
    .set({ state: "failed", error: VOIDED_REASON })
    .where(
      and(
        eq(deliveryOutbox.ownerUserId, userId),
        eq(deliveryOutbox.state, "queued"),
      ),
    );
  await tx
    .update(proactivePings)
    .set({ offeredAt: now })
    .where(
      and(
        eq(proactivePings.ownerUserId, userId),
        isNull(proactivePings.offeredAt),
      ),
    );
  // What was found and waited for its turn to be sent counts as sent. It stays on the person's list.
  const found = and(
    eq(proactiveSuggestions.ownerUserId, userId),
    eq(proactiveSuggestions.status, "open"),
    isNull(proactiveSuggestions.pingId),
  );
  const unsent = await tx
    .select({ id: proactiveSuggestions.id })
    .from(proactiveSuggestions)
    .where(found)
    .for("update");
  if (unsent.length > 0) {
    const pingId = crypto.randomUUID();
    await tx.insert(proactivePings).values({
      id: pingId,
      tenantId: userId,
      ownerUserId: userId,
      itemCount: unsent.length,
      text: VOIDED_REASON,
      pushBody: VOIDED_REASON,
      offeredAt: now,
    });
    await tx.update(proactiveSuggestions).set({ pingId }).where(found);
  }
  // The one that holds a message for the person to say whom it is for. The others stay open: a digit sent
  // back to one is answered with what became of it, and not taken for something new.
  await tx
    .update(wechatPrompts)
    .set({ state: "done" })
    .where(
      and(
        eq(wechatPrompts.userId, userId),
        eq(wechatPrompts.kind, "pick_agent"),
        eq(wechatPrompts.state, "open"),
      ),
    );
  await tx
    .update(wechatBindAttempts)
    .set({ status: "expired" })
    .where(
      and(
        eq(wechatBindAttempts.userId, userId),
        notInArray(wechatBindAttempts.status, [
          "bound",
          "taken",
          "failed",
          "expired",
        ]),
      ),
    );
}

/** A group turn's replies that were still to come, by the message that asked for them. */
type Unanswered = { messageId: string; channelId: string; agentIds: string[] };

/** A row of the queue that had been handed out, with the runs its tries had. */
type Begun = { kind: string; key: string; tries: string[] };

/**
 * The queue itself. Answers which cards belong to work nobody had started, which group messages were
 * waiting for replies, and what had been begun that says so itself.
 */
async function voidQueue(
  tx: Transaction,
  userId: string,
  over: readonly string[],
): Promise<{ refs: string[]; replies: Unanswered[]; begun: Begun[] }> {
  const voided = await tx
    .update(workItems)
    .set({
      ...ended,
      // A follow-up's row is also where its story is told.
      payload: sql`case when ${workItems.kind} = 'bot.wakeup' and jsonb_typeof(${workItems.payload}) = 'object'
        then ${workItems.payload} || jsonb_build_object('outcome', jsonb_build_object(
          'status', 'skipped', 'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'detail', ${VOIDED_REASON}::text))
        else ${workItems.payload} end`,
    })
    .where(
      and(
        waiting(userId, ENDED_KINDS),
        notThese(over),
        sql`${answersGoingHome} is not true`,
        // Begun, and maybe done: its own sweep reads that and says so.
        sql`not (${workItems.kind} = 'approval.resume' and exists (
          select 1 from ${approvalRequests}
          where ${approvalRequests.id} = ${workItems.key} and ${approvalRequests.status} = 'consumed'
        ))`,
        // On its way already.
        sql`not (${workItems.kind} = 'delivery.outbound' and exists (
          select 1 from ${deliveryOutbox}
          where ${deliveryOutbox.id} = ${workItems.key} and ${deliveryOutbox.state} in ('running', 'accepted')
        ))`,
      ),
    )
    .returning({
      kind: workItems.kind,
      key: workItems.key,
      attempts: workItems.attempts,
      createdAt: workItems.createdAt,
      payload: workItems.payload,
    });

  // That an external employee goes on with it (`endsOwingFrom`, agents/handoff-wiring.ts) is not true any more.
  // What came of it is owed still, and said in its place.
  await tx
    .update(workItems)
    .set(ended)
    .where(
      and(
        waiting(userId, { "bot.message": DEFAULT_MAX_ATTEMPTS }),
        sql`${workItems.payload}->>'owes' is not null`,
      ),
    );
  await tx
    .update(workItems)
    .set({ runAt: now, updatedAt: now })
    .where(
      and(
        waiting(userId, { "bot.message": DEFAULT_MAX_ATTEMPTS }),
        answersGoingHome,
      ),
    );

  // A finished one would read as ready to look at. This is how one that used its tries up reads, with
  // 「再试一次」 beside it.
  const listed = await tx
    .update(workItems)
    .set({
      attempts: sql`greatest(${workItems.attempts}, ${TASK_RUNS})`,
      claimedBy: null,
      leaseUntil: null,
      lastError: VOIDED_REASON,
      updatedAt: now,
    })
    .where(
      and(waiting(userId, { "proactive.task": TASK_RUNS }), notThese(over)),
    )
    .returning({ key: workItems.key, payload: workItems.payload });
  // Each beat arranges the next one, so its row stays. One that has been handed out before does only that.
  await tx
    .update(workItems)
    .set({
      attempts: 1,
      claimedBy: null,
      leaseUntil: null,
      lastError: VOIDED_REASON,
      updatedAt: now,
    })
    .where(
      and(
        eq(workItems.kind, "heartbeat.run"),
        isNull(workItems.finishedAt),
        lte(workItems.runAt, now),
        theirs(userId),
        notThese(over),
      ),
    );

  await tx
    .update(phoneTasks)
    .set({
      status: "failed",
      errorCode: "account_disabled",
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(phoneTasks.ownerUserId, userId), eq(phoneTasks.status, "running")),
    );
  const unstartedTasks = await tx
    .update(phoneTasks)
    .set({
      status: "failed",
      errorCode: "account_disabled",
      finishedAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(phoneTasks.ownerUserId, userId), eq(phoneTasks.status, "queued")),
    )
    .returning({
      startedAt: phoneTasks.startedAt,
      createdAt: phoneTasks.createdAt,
    });
  for (const { startedAt, createdAt } of unstartedTasks)
    if (!startedAt) await uncount(tx, userId, createdAt, 1);

  const rows = voided.map((row) => ({
    ...row,
    payload: (row.payload ?? {}) as Record<string, unknown>,
  }));
  await recordUnfired(tx, userId, rows);
  const begun = rows.flatMap(({ kind, key, attempts, payload }): Begun[] => {
    if (kind === "bot.message") {
      const tries = Array.from({ length: attempts }, (_, at) =>
        steadyRunId(kind, key, at + 1),
      );
      // Said again to the employee who handed it on, its own part would be done twice.
      if (typeof payload.runId === "string") tries.push(payload.runId);
      return tries.length > 0 ? [{ kind, key, tries }] : [];
    }
    return kind === "bot.wakeup" && attempts > 0
      ? [{ kind, key, tries: [steadyRunId(kind, key)] }]
      : [];
  });
  // Whether one of these was begun is in no column any more; a try there never was has no run.
  for (const { key, payload } of listed)
    begun.push({
      kind: "proactive.task",
      key,
      tries: await triedRuns(tx, userId, {
        key,
        payload,
        attempts: TASK_RUNS,
      }),
    });
  return {
    begun,
    // Most have a card only if a person wrote in the conversation just as they were to start.
    refs: rows.flatMap(({ kind, key, attempts, payload }) => {
      // A hand-off's tries each have a run of their own (`steadyRunId`, agents/handoff-runner.ts). One
      // that was put back after it had begun is only to be told of.
      if (kind === "bot.message")
        return payload.begun ? [] : steadyRunId(kind, key, attempts + 1);
      if (attempts > 0) return [];
      if (kind === "bot.wakeup") return steadyRunId(kind, key);
      return ["channel.dispatch", "routine.turn"].includes(kind) ? key : [];
    }),
    replies: rows.flatMap(({ kind, key, payload }) =>
      kind === "group.turn" && Array.isArray(payload.agentIds)
        ? [
            {
              messageId: key,
              channelId: String(payload.channelId),
              agentIds: payload.agentIds.map(String),
            },
          ]
        : [],
    ),
  };
}

type VoidedItem = {
  kind: string;
  key: string;
  attempts: number;
  createdAt: Date;
  payload: Record<string, unknown>;
};

/**
 * A firing that has no line in its history yet gets one that says it was not done. One that was taken may
 * have its line: a routine's is a run opened since it was queued, which cannot appear while this has the
 * queue row (`insertRun`, routines/store.ts), and an automation's has the same identity as this one.
 */
async function recordUnfired(
  tx: Transaction,
  userId: string,
  items: readonly VoidedItem[],
): Promise<void> {
  for (const { kind, key, attempts, createdAt, payload } of items) {
    if (kind === "routine.fire") {
      await tx.execute(sql`
        insert into ${routineRuns} (id, tenant_id, routine_id, finished_at, status, error)
        select ${`routine_run_${crypto.randomUUID()}`}, ${userId}, ${routines.id}, now(), 'skipped', ${VOIDED_REASON}
        from ${routines}
        where ${routines.id} = ${String(payload.routineId)} and ${routines.ownerUserId} = ${userId}
          and (${attempts} = 0 or not exists (
            select 1 from ${routineRuns}
            where ${routineRuns.routineId} = ${routines.id} and ${routineRuns.source} = 'schedule'
              and ${routineRuns.startedAt} >= ${createdAt.toISOString()}::timestamptz
          ))
      `);
    } else if (kind === "automation.fire") {
      const trigger = and(
        sql`${automationTriggers.id}::text = ${String(payload.triggerId)}`,
        eq(automationTriggers.tenantId, userId),
      );
      const scheduled =
        typeof payload.scheduledFor === "string"
          ? `due:${payload.scheduledFor.slice(0, 16)}Z`
          : null;
      const externalId =
        typeof payload.externalId === "string"
          ? payload.externalId
          : (scheduled ?? `item:${key}`);
      const made = (await tx.execute(sql`
        insert into ${automationFirings} (tenant_id, automation_id, trigger_id, external_id, fingerprint, target, status, error)
        select ${userId}, ${automations.id}, ${automationTriggers.id}, ${externalId}, ${key}, ${automations.target}, 'skipped', ${VOIDED_REASON}
        from ${automationTriggers} join ${automations} on ${automations.id} = ${automationTriggers.automationId}
        where ${trigger}
        on conflict do nothing
        returning id
      `)) as unknown as unknown[];
      if (made.length === 0) continue;
      // A one-off was used up when its firing was queued: it says why nothing came of it.
      await tx
        .update(automationTriggers)
        .set({ lastError: VOIDED_REASON })
        .where(
          and(
            trigger,
            sql`${automationTriggers.config}->>'kind' = 'once'`,
            eq(automationTriggers.enabled, false),
            isNull(automationTriggers.nextRunAt),
            isNull(automationTriggers.lastError),
          ),
        );
    }
  }
}

/**
 * Replies in groups: those begun or waiting, and those of employees whose turn had not come. Not one that
 * was `over` before.
 */
async function voidGroupReplies(
  tx: Transaction,
  userId: string,
  replies: readonly Unanswered[],
  over: readonly string[],
): Promise<void> {
  const isOver = (rowId: string) => over.includes(runIdFor(rowId));
  const open = await tx
    .select({ id: groupMessages.id })
    .from(groupMessages)
    .where(
      and(
        eq(groupMessages.ownerUserId, userId),
        inArray(groupMessages.status, ["queued", "running", "waiting"]),
      ),
    )
    .orderBy(groupMessages.id)
    .for("update");
  const ended = open.filter(({ id }) => !isOver(id));
  // One that handed its work in, or went on from an action and stopped again: said once more, that would
  // be done twice.
  const acted = await actedInReplies(
    tx,
    userId,
    ended.map(({ id }) => id),
  );
  for (const text of [GROUP_WAITING_ENDED, VOIDED_IN_GROUP]) {
    const lines = ended.flatMap(({ id }) =>
      acted.has(id) === (text === GROUP_WAITING_ENDED) ? id : [],
    );
    if (lines.length > 0)
      await tx
        .update(groupMessages)
        .set({ status: "failed", text })
        .where(among(groupMessages.id, lines));
  }
  // An external employee's question in a group is a line of its own, finished as a line all along.
  const questions = await tx
    .update(groupMessages)
    .set({
      details: sql`jsonb_set(${groupMessages.details}, '{acpPermission,status}', '"expired"')`,
    })
    .where(
      and(
        eq(groupMessages.ownerUserId, userId),
        sql`${groupMessages.details}->'acpPermission'->>'status' = 'waiting'`,
      ),
    )
    .returning({ id: groupMessages.id });
  const ids = [...ended, ...questions].map(({ id }) => id);
  // What was held back for its owner to allow is not shown to anybody.
  if (ids.length > 0)
    await tx
      .delete(groupMessagePrivate)
      .where(among(groupMessagePrivate.messageId, ids));
  for (const reply of replies)
    await voidGroupTurn(tx, {
      ...reply,
      ownerUserId: userId,
      agentIds: reply.agentIds.filter(
        (agentId) => !isOver(`${reply.messageId}:${agentId}`),
      ),
    });
}

/**
 * The board. A card nobody follows ends with its run, and `waited` names the runs whose card reads as one
 * to look at although nothing came of them. Those `over` before are closed by their own turn, as what they
 * came to. One that is followed is only the person's to end:
 * it stays with its employee, who is not set to work on it again until the person says so
 * (`tasks/account-cut.ts`), and says what became of the action it stopped for, as `followed` has it. A card posted for whoever is free is taken off offer, to be withdrawn or
 * posted again.
 */
async function voidCards(
  tx: Transaction,
  userId: string,
  waited: readonly string[],
  followed: ReadonlyMap<string, string>,
  over: readonly string[],
): Promise<void> {
  const mine = eq(tasks.tenantId, userId);
  const open = and(mine, inArray(tasks.status, ["running", "needs_action"]));
  await tx
    .update(tasks)
    .set({
      status: "failed",
      lastError: onCard(VOIDED_REASON),
      pendingApprovalId: null,
      updatedAt: now,
    })
    .where(
      and(
        or(
          open,
          and(
            mine,
            eq(tasks.status, "awaiting_review"),
            among(tasks.runRef, waited),
          ),
        ),
        eq(tasks.tracked, false),
        or(isNull(tasks.runRef), not(among(tasks.runRef, over))),
      ),
    );
  // What it was waiting for is gone; then held where it is.
  await tx
    .update(tasks)
    .set({ status: "running", pendingApprovalId: null, updatedAt: now })
    .where(
      and(
        open,
        eq(tasks.tracked, true),
        or(
          eq(tasks.status, "needs_action"),
          isNotNull(tasks.pendingApprovalId),
        ),
      ),
    );
  await holdCards(tx, userId, { reason: VOIDED_REASON, reasons: followed });
  await tx
    .update(tasks)
    .set({ activeRunRef: null })
    .where(and(open, eq(tasks.tracked, true), isNotNull(tasks.activeRunRef)));
  await tx
    .update(boardCards)
    .set({
      accountPausedAt: sql`coalesce(${boardCards.accountPausedAt}, now())`,
      status: sql`case ${boardCards.status} when 'open' then 'paused' else ${boardCards.status} end`,
    })
    .where(
      and(
        eq(boardCards.ownerUserId, userId),
        or(isNull(boardCards.accountPausedAt), eq(boardCards.status, "open")),
      ),
    );
}

/** A project's guide being written, or waiting for its computer. What is written stays. */
async function voidWikiJobs(tx: Transaction, userId: string): Promise<void> {
  await tx
    .update(projectWikiJobs)
    .set({
      status: "incomplete",
      note: VOIDED_REASON,
      waitingForDevice: false,
      updatedAt: now,
    })
    .where(
      and(
        eq(projectWikiJobs.ownerUserId, userId),
        inArray(projectWikiJobs.status, ["queued", "running"]),
      ),
    );
}

/**
 * For tables that only their owner may touch, whose rows the platform's frame finds none of. The frame of
 * an open transaction is a setting of it, which a nested `runAsTenant` does not change.
 */
async function asThePerson(
  tx: Transaction,
  userId: string,
  work: () => Promise<void>,
): Promise<void> {
  const frame: SQL = sql`current_setting('app.tenant_id', true)`;
  const [was] = (await tx.execute(
    sql`select ${frame} as "tenant"`,
  )) as unknown as {
    tenant: string | null;
  }[];
  await tx.execute(sql`select set_config('app.tenant_id', ${userId}, true)`);
  await work();
  await tx.execute(
    sql`select set_config('app.tenant_id', ${was?.tenant ?? ""}, true)`,
  );
}
