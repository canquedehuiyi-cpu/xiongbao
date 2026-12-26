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
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { ATTEMPTS } from "../approvals/lines";
import { skipMissedTriggers } from "../automations/store";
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
  groupBotThreads,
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
  tasks,
  usageCounters,
  wechatBindAttempts,
  wechatPrompts,
  workItems,
} from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { PHONE_TASK_RUNS } from "../phone-tasks/store";
import { nextOccurrence, ScheduleRefusedError } from "../routines/schedule";
import { holdCards } from "../tasks/account-cut";
import { TASK_RUNS } from "../tasks/state";
import { flowRunEventWriter } from "../wakerflows/store";
import { DEFAULT_MAX_ATTEMPTS } from "../work/queue";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "./voided";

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

/** End everything of this person's that is queued or waiting, inside the transaction that lets them back in. */
export async function voidWaitingWork(
  tx: Transaction,
  userId: string,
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
  // Before the queue rows and the turns they are looked up by.
  await voidDecisions(tx, userId);
  const unstarted = await voidTurns(tx, userId);
  await skipMissedOccurrences(tx, userId);
  await voidPipelines(tx, userId);
  await voidMessages(tx, userId);
  const { refs, replies } = await voidQueue(tx, userId);
  // After the queue: a firing writes its run and then asks whether its item is still its own.
  await voidRuns(tx, userId);
  await voidGroupReplies(tx, userId, replies);
  await giveBackQuota(tx, userId, [...unstarted, ...refs]);
  // Last: the board says of every card what became of the work above.
  await voidCards(tx, userId);
  await asThePerson(tx, userId, () => voidWikiJobs(tx, userId));
}

/**
 * Actions for a computer that was not connected. What was approved is already recorded as used up, so
 * nothing else stands between one of these and the computer once it is back.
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
    eq(workItems.tenantId, userId),
    sql`starts_with(${workItems.kind}, ${`runner.action/${userId}/`})`,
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
 * What waits for the person's word, and what they allowed that nothing has been done about.
 *
 * `completed` with an error, rather than `denied`: it was not refused, and the app takes a decided request
 * for one that is being carried on. What the person had answered stays on the row. One that was already
 * begun (`consumed`) may have happened: the sweep that finds it says so (`approvals/resume-sweep.ts`).
 */
async function voidDecisions(tx: Transaction, userId: string): Promise<void> {
  const reason = { content: VOIDED_REASON, error: VOIDED_REASON };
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
      result: sql`coalesce(${approvalRequests.result}, ${reason}::jsonb)`,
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
            isNull(approvalRequests.result),
            or(sql`${approvalRequests.runId} not like 'acp:%'`, turnOpen),
          ),
          and(eq(approvalRequests.status, "denied"), unresumed),
        ),
      ),
    )
    .returning({ runId: approvalRequests.runId });
  // The list of conversations still says a dispatch waits for them, unless something was said since.
  if (undecided.length > 0)
    await tx
      .update(channels)
      .set({
        lastMessage: sql`case when ${channels.tenantId} = ${TEAM_TENANT} then ${VOIDED_IN_GROUP} else ${VOIDED_REASON} end`,
      })
      .where(
        inArray(
          channels.lastMessageSourceId,
          undecided.map(({ runId }) => `dispatch:${runId}`),
        ),
      );
  await tx
    .update(signInRequests)
    .set({
      status: "cancelled",
      outcome: VOIDED_REASON,
      resolvedAt: now,
      fillingUntil: null,
      // What the turn would have gone on with.
      continuation: null,
    })
    .where(
      and(
        eq(signInRequests.ownerUserId, userId),
        inArray(signInRequests.status, [
          "pending",
          "filling",
          "code_required",
          "taken_over",
        ]),
      ),
    );
  await tx
    .update(computerWaits)
    .set({ status: "done", finishedAt: now, leaseUntil: null })
    .where(
      and(
        eq(computerWaits.ownerUserId, userId),
        ne(computerWaits.status, "done"),
      ),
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
}

const turnNotOver = notInArray(acpTurns.status, [
  "done",
  "interrupted",
  "cancelled",
]);

/**
 * External employees' turns: queued for a computer, or on one and not reported over. Answers which cards
 * belong to turns no computer had been sent.
 *
 * One asked for in a group had been promised there, maybe to a colleague who can see nothing else of it.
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
      runRef: sql<
        string | null
      >`case when jsonb_typeof(${acpTurns.prompt}) = 'object' then ${acpTurns.prompt}->>'runRef' end`,
    });
  const stopped = await tx
    .update(acpTurns)
    .set({ status: "interrupted", updatedAt: now })
    .where(and(mine, turnNotOver))
    .returning({ turnId: acpTurns.turnId, threadId: acpTurns.threadId });
  const ended = [...queued, ...stopped];
  const groups = ended.length
    ? await tx
        .select()
        .from(groupBotThreads)
        .where(
          inArray(
            groupBotThreads.threadId,
            ended.map(({ threadId }) => threadId),
          ),
        )
    : [];
  for (const { turnId, threadId } of ended) {
    const group = groups.find((one) => one.threadId === threadId);
    if (group) await sayInGroup(tx, { id: `${turnId}:voided`, ...group });
  }
  return queued.map(({ turnId, runRef }) => runRef ?? `acp-${turnId}`);
}

/**
 * One line in a group, from an employee whose answer is not coming, to whoever asked. Filed as the group's
 * other lines are (`stampFor`, channels/group.ts).
 */
const sayInGroup = (
  tx: Transaction,
  line: {
    id: string;
    channelId: string;
    ownerUserId: string;
    agentId: string;
    threadId?: string;
  },
) =>
  tx.execute(sql`
    insert into ${groupMessages} (id, tenant_id, channel_id, owner_user_id, agent_id, thread_id, text, status)
    select ${line.id}, case when ${channels.tenantId} = ${TEAM_TENANT} then ${TEAM_TENANT} else ${line.ownerUserId} end,
      ${channels.id}, ${line.ownerUserId}, ${line.agentId}, ${line.threadId ?? null}, ${VOIDED_IN_GROUP}, 'failed'
    from ${channels}
    where ${channels.id} = ${line.channelId}
    on conflict do nothing
  `);

/** Runs of goals, routines, automations, heartbeats and check-ins that are queued, under way or waiting. */
async function voidRuns(tx: Transaction, userId: string): Promise<void> {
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
      ),
    );
  await tx
    .update(heartbeatRuns)
    .set({ outcome: "failed", error: VOIDED_REASON, finishedAt: now })
    .where(
      and(
        eq(heartbeatRuns.ownerUserId, userId),
        eq(heartbeatRuns.outcome, "running"),
      ),
    );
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

/**
 * Crews and Flows, stopped at the step they were on, as the person's own 「停止」 with a reason would leave
 * them (`abort`, pipeline/store.ts): from there they can start again from that step.
 */
async function voidPipelines(tx: Transaction, userId: string): Promise<void> {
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
  for (const run of open) {
    const before: PipelineStepStateRow[] = Array.isArray(run.steps)
      ? run.steps
      : [];
    const steps = before.map((step, at): PipelineStepStateRow => {
      if (at !== run.cursor || stepIsSettled(step.state)) return step;
      const { approvalId, question, ...left } = step as PipelineStepStateRow & {
        question?: string;
      };
      return { ...left, state: "failed", error: VOIDED_REASON };
    });
    const [closed] = await tx
      .update(groupTaskRuns)
      .set({
        status: "failed",
        steps,
        advanceOwner: null,
        revision: sql`${groupTaskRuns.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(groupTaskRuns.id, run.id))
      .returning({ revision: groupTaskRuns.revision });
    if (run.flowId && closed)
      await flowRunEventWriter(tx, {
        tenantId: userId,
        runId: run.id,
        flowId: run.flowId,
        revision: closed.revision,
        inputs: {},
        before: { status: run.status, steps: before },
        after: { status: "failed", cursor: run.cursor, steps },
      });
  }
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

/**
 * The queue itself. Answers which cards belong to work nobody had started, and which group messages were
 * waiting for replies.
 */
async function voidQueue(
  tx: Transaction,
  userId: string,
): Promise<{ refs: string[]; replies: Unanswered[] }> {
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
      payload: workItems.payload,
    });

  // A finished one would read as ready to look at. This is how one that used its tries up reads, with
  // 「再试一次」 beside it.
  await tx
    .update(workItems)
    .set({
      attempts: sql`greatest(${workItems.attempts}, ${TASK_RUNS})`,
      claimedBy: null,
      leaseUntil: null,
      lastError: VOIDED_REASON,
      updatedAt: now,
    })
    .where(waiting(userId, { "proactive.task": TASK_RUNS }));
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
  return {
    refs: rows.flatMap(({ kind, key, attempts }) =>
      kind === "channel.dispatch" && attempts === 0 ? [key] : [],
    ),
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
  payload: Record<string, unknown>;
};

/** A firing nobody had taken has no line in its history yet: one that says it was not done. */
async function recordUnfired(
  tx: Transaction,
  userId: string,
  items: readonly VoidedItem[],
): Promise<void> {
  for (const { kind, key, attempts, payload } of items) {
    if (attempts > 0) continue;
    if (kind === "routine.fire") {
      await tx.execute(sql`
        insert into ${routineRuns} (id, tenant_id, routine_id, finished_at, status, error)
        select ${`routine_run_${crypto.randomUUID()}`}, ${userId}, ${routines.id}, now(), 'skipped', ${VOIDED_REASON}
        from ${routines}
        where ${routines.id} = ${String(payload.routineId)} and ${routines.ownerUserId} = ${userId}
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
      await tx.execute(sql`
        insert into ${automationFirings} (tenant_id, automation_id, trigger_id, external_id, fingerprint, target, status, error)
        select ${userId}, ${automations.id}, ${automationTriggers.id}, ${externalId}, ${key}, ${automations.target}, 'skipped', ${VOIDED_REASON}
        from ${automationTriggers} join ${automations} on ${automations.id} = ${automationTriggers.automationId}
        where ${trigger}
        on conflict do nothing
      `);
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

/** Replies in groups: those begun or waiting, and those of employees whose turn had not come. */
async function voidGroupReplies(
  tx: Transaction,
  userId: string,
  replies: readonly Unanswered[],
): Promise<void> {
  const ended = await tx
    .update(groupMessages)
    .set({ status: "failed", text: VOIDED_IN_GROUP })
    .where(
      and(
        eq(groupMessages.ownerUserId, userId),
        inArray(groupMessages.status, ["queued", "running", "waiting"]),
      ),
    )
    .returning({ id: groupMessages.id });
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
      .where(inArray(groupMessagePrivate.messageId, ids));
  for (const { messageId, channelId, agentIds } of replies)
    for (const agentId of agentIds)
      await sayInGroup(tx, {
        id: `${messageId}:${agentId}`,
        channelId,
        ownerUserId: userId,
        agentId,
      });
}

/**
 * Work nobody had started is not counted against the month: asked for again it is counted then, and once.
 * What had started stays counted, as anything that is stopped half way does. So does a card that is
 * followed: it stays open, and going on with it counts nothing more.
 */
async function giveBackQuota(
  tx: Transaction,
  userId: string,
  refs: readonly string[],
): Promise<void> {
  if (refs.length === 0) return;
  const cards = await tx
    .select({
      id: tasks.id,
      units: tasks.quotaUnits,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, userId),
        inArray(tasks.runRef, [...refs]),
        gt(tasks.quotaUnits, 0),
        eq(tasks.tracked, false),
        inArray(tasks.status, ["running", "needs_action"]),
      ),
    )
    .for("update");
  for (const { id, units, createdAt } of cards) {
    await tx.update(tasks).set({ quotaUnits: 0 }).where(eq(tasks.id, id));
    await uncount(tx, userId, createdAt, units);
  }
}

/** Take `units` back off the month they were counted in. */
const uncount = (
  tx: Transaction,
  userId: string,
  countedAt: Date,
  units: number,
) =>
  tx
    .update(usageCounters)
    .set({
      value: sql`greatest(${usageCounters.value} - ${units}, 0)`,
      updatedAt: now,
    })
    .where(
      and(
        eq(usageCounters.tenantId, userId),
        eq(usageCounters.metric, "tasks"),
        eq(usageCounters.period, countedAt.toISOString().slice(0, 7)),
      ),
    );

/**
 * The board. A card nobody follows ends with its run. One that is followed is only the person's to end:
 * it stays with its employee, who is not set to work on it again until the person says so
 * (`tasks/account-cut.ts`). A card posted for whoever is free is taken off offer, to be withdrawn or
 * posted again.
 */
async function voidCards(tx: Transaction, userId: string): Promise<void> {
  const open = and(
    eq(tasks.tenantId, userId),
    inArray(tasks.status, ["running", "needs_action"]),
  );
  await tx
    .update(tasks)
    .set({
      status: "failed",
      lastError: VOIDED_REASON,
      pendingApprovalId: null,
      updatedAt: now,
    })
    .where(and(open, eq(tasks.tracked, false)));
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
  await holdCards(tx, userId, { reason: VOIDED_REASON });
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
