/**
 * What the actions a person had decided on came to, and what was done without asking them, by the work they
 * were for: work that is void is never to be asked for whole again when some of it was done, whatever it
 * stopped for after that.
 */
import {
  and,
  eq,
  inArray,
  isNotNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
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
  tasks,
  workItems,
} from "../db/schema";
import { actedInThreads, actedNearCard } from "./acted-nearby";
import {
  actedInSteps,
  cardsActedNear,
  linesActedSince,
  questionsActedNear,
} from "./acted-steps";
import { among, handedInBy, sayInGroup } from "./void-records";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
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
const FIRST: readonly string[] = [
  VOIDED_ACTION_REASONS.unsure,
  VOIDED_ACTION_REASONS.done,
  VOIDED_ACTION_REASONS.maybe,
];

/** What work says of several actions that each say one of these. */
export const firstOf = (reasons: readonly string[]): string =>
  FIRST.find((reason) => reasons.includes(reason)) ?? VOIDED_REASON;

/**
 * What each of these pieces of work says of what was done of it, by the ref it goes by. Not one of which
 * nothing was: that is only void.
 */
export async function reasonsOfWork(
  database: Pick<Database, "select" | "execute">,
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
  const left = refs.filter((ref) => !said.has(ref));
  for (const ref of await actedInSteps(database, userId, left))
    said.set(ref, VOIDED_ACTION_REASONS.maybe);
  return said;
}

/** What the work of this action says, when the action itself says `reason`: it may have had others. */
export async function reasonWithOthers(
  database: Pick<Database, "select" | "execute">,
  userId: string,
  { id, action }: Pick<ApprovalRecord, "id" | "action">,
  reason: string,
): Promise<string> {
  const work = action.continuation?.cardRef ?? action.continuation?.runId;
  if (!work) return reason;
  const others = await begunActions(
    database,
    userId,
    and(sql`${workOfAction} = ${work}`, ne(approvalRequests.id, id)),
  );
  const said = firstOf([reason, ...others.map((other) => other.reason)]);
  return said === VOIDED_REASON &&
    (await actedInSteps(database, userId, [work])).has(work)
    ? VOIDED_ACTION_REASONS.maybe
    : said;
}

/**
 * What a run that is going on says when it is void: whatever it stopped for last (`approvalId`), an action
 * of it before that was done all the same.
 */
export async function reasonOfRun(
  database: Pick<Database, "select" | "execute">,
  userId: string,
  runId: string,
  approvalId: unknown,
): Promise<string> {
  const known =
    (await reasonsOfWork(database, userId, [runId])).get(runId) ??
    (await voidedReasonAfter(database, userId, approvalId));
  if (known !== VOIDED_REASON) return known;
  const ofRun = eq(tasks.runRef, runId);
  const [near] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.tenantId, userId), ofRun, actedNearCard))
    .limit(1);
  return near || (await cardsActedNear(database, userId, ofRun)).length > 0
    ? VOIDED_ACTION_REASONS.maybe
    : known;
}

/**
 * The messages employees answer in a group, by the ids of their lines: those with an action begun for them,
 * or their work handed in. Said again, that is done twice. The answer to a question an employee had asked is
 * a message of its own (`questionAnswerId`): what was done before it asked counts too, and when nobody can
 * say what that was. So is what one employee asks of another in its answer, which the person had asked for
 * with the message it answered.
 */
export async function actedInReplies(
  database: Pick<Database, "select" | "selectDistinct" | "execute">,
  userId: string,
  lines: readonly string[],
): Promise<Set<string>> {
  /** A line, the one whose words it answers (`<that line>><employee>:<employee>`), and so on. */
  const askedBy = (line: string): string[] => {
    const at = line.lastIndexOf(">");
    return at < 0 ? [line] : [line, ...askedBy(line.slice(0, at))];
  };
  const runs = [...new Set(lines.flatMap(askedBy))].map(runIdFor);
  const acted = new Set([
    ...(await handedInBy(database, userId, runs)),
    ...(await reasonsOfWork(database, userId, runs)).keys(),
  ]);
  const questionOf = (line: string) =>
    /^person-response:([^:]+):/.exec(line)?.[1];
  const keys = lines.flatMap((line) => questionOf(line) ?? []);
  const asked =
    keys.length === 0
      ? []
      : await database
          .select({
            key: workItems.key,
            acted: actedInThreads(
              userId,
              sql`"work_items"."payload"->>'threadId'`,
              sql`"work_items"."created_at" - interval '1 day'`,
            ),
          })
          .from(workItems)
          .where(
            and(
              eq(workItems.kind, "person.question"),
              among(workItems.key, keys),
            ),
          );
  const unasked = await questionsActedNear(database, userId, keys);
  const since = await linesActedSince(database, userId, lines);
  return new Set(
    lines.filter((line) => {
      const key = questionOf(line);
      return (
        since.has(line) ||
        askedBy(line).some((one) => acted.has(runIdFor(one))) ||
        (key !== undefined &&
          (unasked.has(key) ||
            asked.find((question) => question.key === key)?.acted !== false))
      );
    }),
  );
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
  const acted = await actedInReplies(tx, turn.ownerUserId, ids);
  const begun = (
    await tx
      .select({ id: groupMessages.id })
      .from(groupMessages)
      .where(
        and(
          inArray(groupMessages.id, ids),
          eq(groupMessages.ownerUserId, turn.ownerUserId),
          or(
            eq(groupMessages.status, "running"),
            // Ended as its person was let back, when its last step was not known yet.
            and(
              eq(groupMessages.status, "failed"),
              eq(groupMessages.text, VOIDED_IN_GROUP),
              among(groupMessages.id, [...acted]),
            ),
          ),
        ),
      )
      .for("update")
  ).map(({ id }) => id);
  if (begun.length > 0) {
    for (const id of begun)
      await tx
        .update(groupMessages)
        .set({
          status: "failed",
          text: acted.has(id) ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP,
        })
        .where(eq(groupMessages.id, id));
    // The part of the answer only its sender could read.
    await tx
      .delete(groupMessagePrivate)
      .where(inArray(groupMessagePrivate.messageId, begun));
  }
  for (const agentId of turn.agentIds) {
    const id = `${turn.messageId}:${agentId}`;
    await sayInGroup(tx, {
      id,
      channelId: turn.channelId,
      ownerUserId: turn.ownerUserId,
      agentId,
      ...(acted.has(id) ? { text: GROUP_WAITING_ENDED } : {}),
    });
  }
}
