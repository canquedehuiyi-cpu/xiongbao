/**
 * What the actions a person had decided on came to, asked by the work they were for: work that is void is
 * never to be asked for whole again when some of it was done, whatever it stopped for after that.
 */
import { and, eq, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import type { ApprovalRecord } from "../approvals/types";
import {
  voidedReasonAfter,
  voidedReasonSince,
} from "../approvals/voided-after";
import { runIdFor } from "../channels/group-run-id";
import type { Database } from "../db/client";
import {
  acpTurns,
  approvalRequests,
  groupMessagePrivate,
  groupMessages,
} from "../db/schema";
import { among, handedInBy, sayInGroup } from "./void-records";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
} from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** What an external employee's turn goes by on the board; one taken off its queue runs under a name of its own. */
export const refOfTurn = sql`coalesce(turn.prompt->>'runRef', 'acp-' || turn.turn_id)`;

/**
 * The work an action was for, by the ref its card and its run go by. An external employee's permission is
 * answered inside its turn and names only that.
 */
export const workOfAction = sql<
  string | null
>`case when ${approvalRequests.runId} like 'acp:%' then
  (select ${refOfTurn} from ${acpTurns} turn
    where turn.tenant_id = ${approvalRequests.ownerUserId} and turn.turn_id = substr(${approvalRequests.runId}, 5))
  else coalesce(${approvalRequests.action}->'continuation'->>'cardRef', ${approvalRequests.action}->'continuation'->>'runId') end`;

/** The actions of this person that were begun and answer `which`, with what void work says of each. */
export async function begunActions(
  tx: Pick<Database, "select">,
  userId: string,
  which: SQL | undefined,
): Promise<
  { request: ApprovalRecord; runId: string; work: string; reason: string }[]
> {
  const begun = await tx
    .select({
      id: approvalRequests.id,
      runId: approvalRequests.runId,
      action: approvalRequests.action,
      status: approvalRequests.status,
      decision: approvalRequests.decision,
      result: approvalRequests.result,
      consumedAt: approvalRequests.consumedAt,
      work: workOfAction,
    })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.ownerUserId, userId),
        or(
          isNotNull(approvalRequests.consumedAt),
          eq(approvalRequests.decision, "handled"),
        ),
        which,
      ),
    );
  return begun.flatMap(({ work, runId, ...row }) => {
    const request = row as ApprovalRecord;
    if (!work) return [];
    if (!runId.startsWith("acp:"))
      return [{ request, runId, work, reason: voidedReasonSince(request) }];
    // The computer was told to go ahead, and nothing it has reported says what came of that.
    if (!request.decision?.startsWith("allow")) return [];
    const { action } = request;
    const continuation = { ...action.continuation, runId: work } as NonNullable<
      typeof action.continuation
    >;
    return [
      {
        request: {
          ...request,
          action: {
            ...action,
            continuation: { ...continuation, cardRef: work },
          },
        },
        runId,
        work,
        reason: VOIDED_ACTION_REASONS.unsure,
      },
    ];
  });
}

/** Of several, the one nobody can be sure of is what the person has to look at first. */
const FIRST = [VOIDED_ACTION_REASONS.unsure, VOIDED_ACTION_REASONS.done];

/**
 * What each of these pieces of work says of what was done of it, by the ref it goes by. Not one of which
 * nothing was: that is only void.
 */
export async function reasonsOfWork(
  database: Pick<Database, "select">,
  userId: string,
  refs: readonly string[],
): Promise<Map<string, string>> {
  const said = new Map<string, string>();
  if (refs.length === 0) return said;
  const begun = await begunActions(database, userId, among(workOfAction, refs));
  for (const reason of FIRST)
    for (const one of begun)
      if (one.reason === reason && !said.has(one.work))
        said.set(one.work, reason);
  return said;
}

/**
 * What a run that is going on says when it is void: whatever it stopped for last (`approvalId`), an action
 * of it before that was done all the same.
 */
export const reasonOfRun = async (
  database: Pick<Database, "select">,
  userId: string,
  runId: string,
  approvalId: unknown,
): Promise<string> =>
  (await reasonsOfWork(database, userId, [runId])).get(runId) ??
  voidedReasonAfter(database, userId, approvalId);

/** Which of these runs had an action of theirs begun, or their work handed in: said again, it is done twice. */
export async function actedIn(
  database: Pick<Database, "select" | "selectDistinct">,
  userId: string,
  runs: readonly string[],
): Promise<Set<string>> {
  return new Set([
    ...(await handedInBy(database, userId, runs)),
    ...(await reasonsOfWork(database, userId, runs)).keys(),
  ]);
}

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
  const begun = (
    await tx
      .select({ id: groupMessages.id })
      .from(groupMessages)
      .where(
        and(
          inArray(groupMessages.id, ids),
          eq(groupMessages.ownerUserId, turn.ownerUserId),
          eq(groupMessages.status, "running"),
        ),
      )
      .for("update")
  ).map(({ id }) => id);
  if (begun.length > 0) {
    const acted = await actedIn(tx, turn.ownerUserId, begun.map(runIdFor));
    for (const id of begun)
      await tx
        .update(groupMessages)
        .set({
          status: "failed",
          text: acted.has(runIdFor(id)) ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP,
        })
        .where(eq(groupMessages.id, id));
    // The part of the answer only its sender could read.
    await tx
      .delete(groupMessagePrivate)
      .where(inArray(groupMessagePrivate.messageId, begun));
  }
  for (const agentId of turn.agentIds)
    await sayInGroup(tx, {
      id: `${turn.messageId}:${agentId}`,
      channelId: turn.channelId,
      ownerUserId: turn.ownerUserId,
      agentId,
    });
}
