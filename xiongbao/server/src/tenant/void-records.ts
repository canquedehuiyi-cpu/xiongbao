/**
 * What a void piece of work leaves behind, the same whoever finds it: the restore that ends what is still
 * waiting (`./void-waiting.ts`), or a worker that had taken it up while its person was out.
 */
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  automationFirings,
  channels,
  groupBotThreads,
  groupMessagePrivate,
  groupMessages,
  responsibilityRuns,
  routineRuns,
  tasks,
  usageCounters,
} from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const now = sql`now()`;

/**
 * One line in a group, from an employee whose answer is not coming, to whoever asked. Filed as the group's
 * other lines are (`stampFor`, channels/group.ts).
 */
export const sayInGroup = (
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

/**
 * External employees' turns that are over. One asked for in a group had been promised there, maybe to a
 * colleague who can see nothing else of it.
 */
export async function sayTurnsVoid(
  tx: Transaction,
  turns: readonly { turnId: string; threadId: string }[],
): Promise<void> {
  if (turns.length === 0) return;
  const groups = await tx
    .select()
    .from(groupBotThreads)
    .where(
      inArray(
        groupBotThreads.threadId,
        turns.map(({ threadId }) => threadId),
      ),
    );
  for (const { turnId, threadId } of turns) {
    const group = groups.find((one) => one.threadId === threadId);
    if (group) await sayInGroup(tx, { id: `${turnId}:voided`, ...group });
  }
}

/**
 * What had stopped for the person's decision about an action, and was not gone on with: its run and its
 * card say what became of the action (`VOIDED_ACTION_REASONS`), so that they do not ask for it again. The
 * card of a followed one stays open and says why it is held, as every other (`voidCards`).
 */
export async function voidAfterAction(
  tx: Pick<Database, "update">,
  userId: string,
  approval: { id: string; runId: string; firingId: string | null },
  reason: string,
): Promise<void> {
  const ended = {
    status: "skipped" as const,
    error: reason,
    waiting: null,
    finishedAt: now,
  };
  const goals = await tx
    .update(responsibilityRuns)
    .set({ ...ended, continuation: null })
    .where(
      and(
        eq(responsibilityRuns.tenantId, userId),
        eq(responsibilityRuns.status, "waiting"),
        sql`${responsibilityRuns.waiting}->>'approvalId' = ${approval.id}`,
      ),
    )
    .returning({ id: responsibilityRuns.id });
  const firings = await tx
    .update(routineRuns)
    .set(ended)
    .where(
      and(
        eq(routineRuns.tenantId, userId),
        eq(routineRuns.status, "waiting"),
        sql`${routineRuns.waiting}->>'approvalId' = ${approval.id}`,
      ),
    )
    .returning({ id: routineRuns.id });
  if (approval.firingId)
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
          eq(automationFirings.status, "waiting"),
          sql`${automationFirings.id}::text = ${approval.firingId}`,
        ),
      );
  await tx
    .update(tasks)
    .set({
      status: "failed",
      lastError: reason,
      pendingApprovalId: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.tenantId, userId),
        eq(tasks.tracked, false),
        inArray(tasks.status, ["running", "needs_action"]),
        inArray(tasks.runRef, [
          approval.runId,
          ...(approval.firingId ? [approval.firingId] : []),
          ...[...goals, ...firings].map(({ id }) => id),
        ]),
      ),
    );
}

/** The card of a queued turn, where the run that queued it left none of its own. */
export const cardOfTurn = (turnId: string, runRef?: string | null) =>
  runRef ?? `acp-${turnId}`;

/**
 * One group message's answers, from every employee it asked: those not begun, and one that was stopped at
 * it. What an employee had already said stays.
 */
export async function voidGroupTurn(
  tx: Transaction,
  turn: {
    messageId: string;
    channelId: string;
    ownerUserId: string;
    agentIds: readonly string[];
  },
): Promise<void> {
  const ids = turn.agentIds.map((agentId) => `${turn.messageId}:${agentId}`);
  const stopped = await tx
    .update(groupMessages)
    .set({ status: "failed", text: VOIDED_IN_GROUP })
    .where(
      and(
        inArray(groupMessages.id, ids),
        eq(groupMessages.ownerUserId, turn.ownerUserId),
        eq(groupMessages.status, "running"),
      ),
    )
    .returning({ id: groupMessages.id });
  // The part of the answer only its sender could read.
  if (stopped.length > 0)
    await tx.delete(groupMessagePrivate).where(
      inArray(
        groupMessagePrivate.messageId,
        stopped.map(({ id }) => id),
      ),
    );
  for (const agentId of turn.agentIds)
    await sayInGroup(tx, {
      id: `${turn.messageId}:${agentId}`,
      channelId: turn.channelId,
      ownerUserId: turn.ownerUserId,
      agentId,
    });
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
        inArray(tasks.runRef, [...refs]),
        gt(tasks.quotaUnits, 0),
        eq(tasks.tracked, false),
        or(
          inArray(tasks.status, ["running", "needs_action"]),
          and(eq(tasks.status, "failed"), eq(tasks.lastError, VOIDED_REASON)),
        ),
      ),
    )
    .for("update");
  for (const { id, units, createdAt } of cards) {
    await tx.update(tasks).set({ quotaUnits: 0 }).where(eq(tasks.id, id));
    await uncount(tx, userId, createdAt, units);
  }
}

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
