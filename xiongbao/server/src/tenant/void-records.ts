/**
 * What a void piece of work leaves behind, the same whoever finds it: the restore that ends what is still
 * waiting (`./void-waiting.ts`), or a worker that had taken it up while its person was out.
 */
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  notExists,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { promptDropped } from "../agents/acp/turns";
import type { ApprovalAction, ApprovalRecord } from "../approvals/types";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  acpTurns,
  automationFirings,
  channels,
  groupBotThreads,
  groupMessagePrivate,
  groupMessages,
  responsibilityRuns,
  routineRuns,
  taskEvents,
  tasks,
  usageCounters,
} from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { forEveryone } from "../xiongbao-account/sign-in";
import { actedBeforeRound, actedNearTurn } from "./acted-nearby";
import { roundsActedBefore } from "./acted-steps";
import { runAsTenant } from "./context";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
} from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const now = sql`now()`;

/** What a card or a run may say until what became of its action is known. */
const SAID_LESS: readonly string[] = [
  VOIDED_REASON,
  VOIDED_ACTION_REASONS.maybe,
  VOIDED_ACTION_REASONS.unsure,
];

/**
 * `reason` as a card says it. The cards of a crew go to a colleague with its group once whoever made it is
 * out of that group, by a function in the database that asks nobody what they say: whose account it was is
 * left out of them from the start.
 */
export const onCard = (reason: string): SQL<string> =>
  sql<string>`case when ${tasks.source} = 'group_run' then ${forEveryone(reason)} else ${reason} end`;

/** Whether a card says one of these, in either way (`onCard`). */
export const cardSays = (reasons: readonly string[]): SQL =>
  inArray(
    tasks.lastError,
    reasons.flatMap((said) => [said, forEveryone(said)]),
  );

/**
 * One line in a group, from an employee whose answer is not coming, to whoever asked. Filed as the group's
 * other lines are (`stampFor`, channels/group.ts). One that asks to say it again is taken back once it is known
 * that something may have been done.
 */
export const sayInGroup = (
  tx: Transaction,
  line: {
    id: string;
    channelId: string;
    ownerUserId: string;
    agentId: string;
    threadId?: string;
    text?: string;
  },
) =>
  tx.execute(sql`
    insert into ${groupMessages} (id, tenant_id, channel_id, owner_user_id, agent_id, thread_id, text, status)
    select ${line.id}, case when ${channels.tenantId} = ${TEAM_TENANT} then ${TEAM_TENANT} else ${line.ownerUserId} end,
      ${channels.id}, ${line.ownerUserId}, ${line.agentId}, ${line.threadId ?? null}, ${line.text ?? VOIDED_IN_GROUP}, 'failed'
    from ${channels}
    where ${channels.id} = ${line.channelId}
    on conflict (id) do update set text = excluded.text
      where ${groupMessages.text} = ${VOIDED_IN_GROUP} and excluded.text = ${GROUP_WAITING_ENDED}
  `);

/**
 * The list of conversations says a dispatch waits for its person until something else is said there. Of a
 * dispatch by one of these runs, which is void, it says that instead. `did`: what those say that had done
 * something (`reasonsOfWork`). In the platform's frame: a group its person shares with colleagues is none of
 * their own rows.
 */
export async function dispatchWaitsNoMore(
  database: Pick<Database, "update">,
  runIds: readonly string[],
  did: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const say = (reason: string, of: readonly string[]) =>
    of.length === 0
      ? undefined
      : database
          .update(channels)
          .set({
            lastMessage: sql`case when ${channels.tenantId} = ${TEAM_TENANT} then ${reason === VOIDED_REASON ? VOIDED_IN_GROUP : GROUP_WAITING_ENDED} else ${reason} end`,
          })
          .where(
            inArray(
              channels.lastMessageSourceId,
              of.map((runId) => `dispatch:${runId}`),
            ),
          );
  await say(
    VOIDED_REASON,
    runIds.filter((runId) => !did.has(runId)),
  );
  for (const [runId, reason] of did) await say(reason, [runId]);
}

/** Whether this conversation is an employee's in a group others are in, who would read what it says there. */
export const isInSharedGroup = (threadId: SQLWrapper | string): SQL<boolean> =>
  sql<boolean>`exists (
    select 1 from ${groupBotThreads} join ${channels} on ${channels.id} = ${groupBotThreads.channelId}
    where ${groupBotThreads.threadId} = ${threadId} and ${channels.tenantId} = ${TEAM_TENANT})`;

/**
 * A round its hirer, or the board for them, began on their own card in a conversation of a group they have
 * left since. Nobody in the group asked for it: only they are told (`sayFixed`, channels/group.ts).
 */
const ownAfterLeaving = sql<boolean>`(exists (select 1 from thread_runs own
    where own.id = case when jsonb_typeof(${acpTurns.prompt}) = 'object' then ${acpTurns.prompt}->>'runRef' end)
  and exists (select 1 from group_bot_threads theirs where theirs.thread_id = ${acpTurns.threadId}
    and theirs.owner_user_id <> ${acpTurns.tenantId} and not exists (select 1 from channel_memberships still
      where still.channel_id = theirs.channel_id and still.user_id = ${acpTurns.tenantId})))`;

/**
 * External employees' turns that are over. One asked for in a group had been promised there, maybe to a
 * colleague who can see nothing else of it. `acted`: those that may have done something they were allowed
 * to, which nobody is asked to have done again; nor what earlier rounds of the same work did.
 */
export async function sayTurnsVoid(
  tx: Transaction,
  userId: string,
  turns: readonly { turnId: string; threadId: string }[],
  acted: ReadonlySet<string> = new Set(),
): Promise<void> {
  if (turns.length === 0) return;
  const after = await tx
    .select({ turnId: acpTurns.turnId })
    .from(acpTurns)
    .where(
      and(
        among(
          acpTurns.turnId,
          turns.map(({ turnId }) => turnId),
        ),
        actedBeforeRound,
      ),
    );
  const groups = await tx
    .select()
    .from(groupBotThreads)
    .where(
      inArray(
        groupBotThreads.threadId,
        turns.map(({ threadId }) => threadId),
      ),
    );
  const before = await roundsActedBefore(
    tx,
    userId,
    turns.flatMap(({ turnId, threadId }) =>
      groups.some((one) => one.threadId === threadId) ? turnId : [],
    ),
  );
  const own = await tx
    .select({ turnId: acpTurns.turnId })
    .from(acpTurns)
    .where(
      and(
        among(
          acpTurns.turnId,
          turns.map(({ turnId }) => turnId),
        ),
        ownAfterLeaving,
      ),
    );
  for (const { turnId, threadId } of turns) {
    if (own.some((one) => one.turnId === turnId)) continue;
    const group = groups.find((one) => one.threadId === threadId);
    if (group)
      await sayInGroup(tx, {
        id: `${turnId}:voided`,
        ...group,
        ...(acted.has(turnId) ||
        before.has(turnId) ||
        after.some((one) => one.turnId === turnId)
          ? { text: GROUP_WAITING_ENDED }
          : {}),
      });
  }
}

/**
 * Those of employees outside that had not begun. Their person's own conversation had been told that they
 * would start by themselves: marked, it hears that they do not (`createDroppedTurnNotices`,
 * agents/acp/account-cut.ts). A group has heard it already (`sayTurnsVoid`), in the same frame.
 */
export async function dropQueuedTurns(
  database: Pick<Database, "select" | "update" | "execute">,
  userId: string,
  turnIds: readonly string[],
): Promise<void> {
  const before = await roundsActedBefore(database, userId, turnIds);
  await database
    .update(acpTurns)
    .set({
      prompt: promptDropped(
        sql<boolean>`(${among(acpTurns.turnId, [...before])} or ${actedNearTurn})`,
      ),
    })
    .where(
      and(
        among(acpTurns.turnId, turnIds),
        or(
          ownAfterLeaving,
          notExists(
            database
              .select({ one: sql`1` })
              .from(groupBotThreads)
              .where(eq(groupBotThreads.threadId, acpTurns.threadId)),
          ),
        ),
      ),
    );
}

/**
 * What had stopped for the person's decision about an action, and was not gone on with: its run and its
 * card say what became of the action (`VOIDED_ACTION_REASONS`), so that they do not ask for it again. The
 * card of a followed one stays open, and says it as why it is held; answered, for the restore that holds it
 * (`voidCards`).
 *
 * Whoever closed them before this was known said less, only that they are void or that it is to be looked
 * at first: this says it instead.
 */
export async function voidAfterAction(
  tx: Pick<Database, "select" | "update">,
  userId: string,
  approval: Pick<ApprovalRecord, "id" | "action">,
  reason: string,
  saidLess: readonly string[] = SAID_LESS,
): Promise<string | null> {
  const { continuation } = approval.action;
  const cardRef = continuation?.cardRef;
  const firingId = firingOfInitiator(continuation?.initiator);
  const ended = {
    status: "skipped" as const,
    error: reason,
    waiting: null,
    finishedAt: now,
  };
  // An unattended turn's run and its card go by one id.
  const goals = await tx
    .update(responsibilityRuns)
    .set({ ...ended, continuation: null })
    .where(
      and(
        eq(responsibilityRuns.tenantId, userId),
        or(
          and(
            eq(responsibilityRuns.status, "waiting"),
            sql`${responsibilityRuns.waiting}->>'approvalId' = ${approval.id}`,
          ),
          cardRef
            ? and(
                eq(responsibilityRuns.id, cardRef),
                eq(responsibilityRuns.status, "skipped"),
                inArray(responsibilityRuns.error, [...saidLess]),
              )
            : undefined,
        ),
      ),
    )
    .returning({ id: responsibilityRuns.id });
  const firings = await tx
    .update(routineRuns)
    .set(ended)
    .where(
      and(
        eq(routineRuns.tenantId, userId),
        or(
          and(
            eq(routineRuns.status, "waiting"),
            sql`${routineRuns.waiting}->>'approvalId' = ${approval.id}`,
          ),
          cardRef
            ? and(
                eq(routineRuns.id, cardRef),
                eq(routineRuns.status, "skipped"),
                inArray(routineRuns.error, [...saidLess]),
              )
            : undefined,
        ),
      ),
    )
    .returning({ id: routineRuns.id });
  if (firingId)
    await tx
      .update(automationFirings)
      .set({
        status: "skipped",
        error: reason,
        waitReason: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(automationFirings.tenantId, userId),
          sql`${automationFirings.id}::text = ${firingId}`,
          or(
            eq(automationFirings.status, "waiting"),
            and(
              eq(automationFirings.status, "skipped"),
              inArray(automationFirings.error, [...saidLess]),
            ),
          ),
        ),
      );
  const refs = [
    ...(continuation ? [continuation.runId] : []),
    ...(cardRef ? [cardRef] : []),
    ...(firingId ? [firingId] : []),
  ];
  await closeCardsVoid(tx, userId, refs, reason, { saidLess });
  await closeCardsVoid(
    tx,
    userId,
    [...goals, ...firings].map(({ id }) => id),
    reason,
    { waited: true, saidLess },
  );
  const followed = await followedCardOf(tx, userId, approval.action);
  if (followed)
    await tx
      .update(tasks)
      .set({ lastError: onCard(reason), updatedAt: now })
      .where(
        and(
          eq(tasks.tenantId, userId),
          eq(tasks.id, followed),
          cardSays(saidLess),
        ),
      );
  return followed;
}

/**
 * The followed card an action was for: the one its round is on, or was. A round that stopped for a decision
 * is no longer named on its card, only in the card's history. Never a guess by the conversation: another
 * card of the same employee would say that something was done which nobody asked for on it.
 */
export async function followedCardOf(
  database: Pick<Database, "select">,
  userId: string,
  { continuation }: Pick<ApprovalAction, "continuation">,
): Promise<string | null> {
  const round = continuation?.cardRef ?? continuation?.runId;
  if (!round) return null;
  const [card] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, userId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        or(
          eq(tasks.activeRunRef, round),
          eq(tasks.runRef, round),
          exists(
            database
              .select({ one: sql`1` })
              .from(taskEvents)
              .where(
                and(
                  eq(taskEvents.tenantId, userId),
                  sql`${taskEvents.taskId} = ${tasks.id}`,
                  sql`${taskEvents.detail}->>'runId' = ${round}`,
                ),
              ),
          ),
        ),
      ),
    )
    .limit(1);
  return card?.id ?? null;
}

/**
 * The open cards of this work, and those that said less of why it is void: void, and `reason` why.
 * `waited`: its run was waiting, or was to go on from that, and its card may read as one to look at.
 */
export async function closeCardsVoid(
  tx: Pick<Database, "update">,
  userId: string,
  refs: readonly string[],
  reason: string,
  {
    waited = false,
    saidLess = SAID_LESS,
  }: { waited?: boolean; saidLess?: readonly string[] } = {},
): Promise<void> {
  if (refs.length === 0) return;
  await tx
    .update(tasks)
    .set({
      status: "failed",
      lastError: onCard(reason),
      pendingApprovalId: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.tenantId, userId),
        eq(tasks.tracked, false),
        among(tasks.runRef, refs),
        or(
          inArray(tasks.status, [
            "running",
            "needs_action",
            ...(waited ? (["awaiting_review"] as const) : []),
          ]),
          and(
            eq(tasks.status, "failed"),
            // One whose person had said no to the last thing it asked has failed, and says nothing yet.
            waited
              ? or(cardSays(saidLess), isNull(tasks.lastError))
              : cardSays(saidLess),
          ),
        ),
      ),
    );
}

/**
 * A round in a group whose approved action may have been done: over, without asking anybody to say it
 * again. What was held back for its owner to allow is not shown to anybody.
 */
export async function endGroupWaiting(
  database: Pick<Database, "select" | "update" | "delete">,
  userId: string,
  approvalId: string,
): Promise<string[]> {
  const rows = await database
    .select({ id: groupMessages.id, channelId: groupMessages.channelId })
    .from(groupMessages)
    .innerJoin(
      groupMessagePrivate,
      and(
        eq(groupMessagePrivate.messageId, groupMessages.id),
        eq(groupMessagePrivate.ownerUserId, groupMessages.ownerUserId),
      ),
    )
    .where(
      and(
        eq(groupMessages.ownerUserId, userId),
        eq(groupMessages.status, "waiting"),
        sql`${groupMessagePrivate.details}->>'approvalId' = ${approvalId}`,
      ),
    );
  if (rows.length === 0) return [];
  const ids = rows.map(({ id }) => id);
  await database
    .update(groupMessages)
    .set({ status: "failed", text: GROUP_WAITING_ENDED })
    .where(
      and(
        among(groupMessages.id, ids),
        eq(groupMessages.ownerUserId, userId),
        eq(groupMessages.status, "waiting"),
      ),
    );
  await database
    .delete(groupMessagePrivate)
    .where(
      and(
        among(groupMessagePrivate.messageId, ids),
        eq(groupMessagePrivate.ownerUserId, userId),
      ),
    );
  return [...new Set(rows.map(({ channelId }) => channelId))];
}

/**
 * One of these refs, however many: a list of values is a parameter each, of which a statement takes 65 535,
 * and what was void before, or came in while the person was out, is never cleared away.
 */
export const among = (value: SQLWrapper, refs: readonly string[]) =>
  sql`${value} in (select jsonb_array_elements_text(${JSON.stringify(refs)}::text::jsonb))`;

/** The card of a queued turn, where the run that queued it left none of its own. */
export const cardOfTurn = (turnId: string, runRef?: string | null) =>
  runRef ?? `acp-${turnId}`;

/**
 * Which of these runs had handed work in, and had it taken: said again, it would be done twice. One that was
 * carried on after a wait did it under a run of its own, whose line names the first (`workRef`).
 */
export async function handedInBy(
  database: Pick<Database, "selectDistinct">,
  userId: string,
  runIds: readonly string[],
): Promise<string[]> {
  if (runIds.length === 0) return [];
  const runId = sql<string | null>`${taskEvents.detail}->>'runId'`;
  const workRef = sql<string | null>`${taskEvents.detail}->>'workRef'`;
  const rows = await database
    .selectDistinct({ runId, workRef })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, userId),
        eq(taskEvents.kind, "delivered"),
        or(among(runId, runIds), among(workRef, runIds)),
      ),
    );
  return rows
    .flatMap((row) => [row.runId, row.workRef])
    .filter((ref) => ref !== null);
}

/**
 * Work nobody had started is not counted against the month: asked for again it is counted then, and once.
 * What had started stays counted, as anything that is stopped half way does. So does a card that is
 * followed: it stays open, and going on with it counts nothing more. A card already closed as void is
 * found too: whoever knows that its work was not begun may come after whoever closed it.
 */
export async function giveBackQuota(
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
        among(tasks.runRef, refs),
        gt(tasks.quotaUnits, 0),
        eq(tasks.tracked, false),
        or(
          inArray(tasks.status, ["running", "needs_action"]),
          and(
            eq(tasks.status, "failed"),
            // The second is said of a run that only went on with an earlier one, which was counted itself.
            cardSays([VOIDED_REASON, VOIDED_ACTION_REASONS.maybe]),
          ),
        ),
      ),
    )
    .for("update");
  for (const { id, units, createdAt } of cards) {
    await tx.update(tasks).set({ quotaUnits: 0 }).where(eq(tasks.id, id));
    await uncount(tx, userId, createdAt, units);
  }
}

/**
 * Work that was put back to wait because somebody wrote in its conversation just as it was to start: its
 * card was closed then, with nothing to say (`threads/one-at-a-time.ts`), for the next try to take up.
 */
export async function sayWhyClosed(
  tx: Pick<Database, "update">,
  userId: string,
  refs: readonly string[],
): Promise<void> {
  if (refs.length === 0) return;
  await tx
    .update(tasks)
    .set({ lastError: onCard(VOIDED_REASON), updatedAt: now })
    .where(
      and(
        eq(tasks.tenantId, userId),
        among(tasks.runRef, refs),
        eq(tasks.tracked, false),
        eq(tasks.status, "failed"),
        isNull(tasks.lastError),
      ),
    );
}

/**
 * The same for one try, by the worker whose turn it is and who finds its person out, or let back in just
 * now: the row is over then, and the restore does not come by it. Only for a try that has not begun.
 */
export const voidPutBack = (
  database: Database,
  userId: string,
  runRef: string,
): Promise<void> =>
  runAsTenant(userId, () =>
    database.transaction(async (tx) => {
      await sayWhyClosed(tx, userId, [runRef]);
      await giveBackQuota(tx, userId, [runRef]);
    }),
  ).catch((error: unknown) =>
    console.error(
      JSON.stringify({
        type: "put-back-void-failed",
        runRef,
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
  );

/** Take `units` back off the month they were counted in. */
export const uncount = (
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
