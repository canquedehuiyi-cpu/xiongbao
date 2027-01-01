/**
 * What a person had asked of a colleague's external employee, in a group both are in. Its turn, its card and
 * its computer are the colleague's who hired it, and it is the asker's work all the same: void when their
 * account is disabled. Neither the group nor the colleague is told whose account it was.
 */
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import {
  and,
  eq,
  inArray,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import { acpTurns, groupBotThreads, tasks } from "../db/schema";
import { holdCards, voidedRound } from "../tasks/account-cut";
import { actedNearCard } from "./acted-nearby";
import { cardsActedNear } from "./acted-steps";
import { begunActions, firstOf, reasonsOfWork } from "./void-actions";
import {
  among,
  cardOfTurn,
  closeCardsVoid,
  giveBackQuota,
  sayTurnsVoid,
} from "./void-records";
import {
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** An external employee's turn: `tenantId` is who hired it. */
export type AskedTurn = {
  tenantId: string;
  turnId: string;
  threadId: string;
  runRef?: string | null;
};

/**
 * What a turn the computer had says of what was done in it. At the least that there may be something: what a
 * computer does up to the moment it hears that it is to stop is heard of later, or never.
 */
async function reasonOfTurn(
  tx: Transaction,
  { tenantId, turnId, runRef }: AskedTurn,
): Promise<string> {
  const allowed = await begunActions(
    tx,
    tenantId,
    sql`"approval_requests"."run_id" = ${`acp:${turnId}`}`,
  );
  const known = await reasonsOfWork(tx, tenantId, [cardOfTurn(turnId, runRef)]);
  return firstOf([
    VOIDED_ACTION_REASONS.maybe,
    ...known.values(),
    ...allowed.map(({ reason }) => reason),
  ]);
}

/**
 * A round of this card's that a computer had begun and not brought to its end; `unbegun` is known not to be
 * one. One that it was told to stop too, if anything was heard of it, or if its card says that it was stopped
 * halfway: what it did until then may not have been heard of.
 */
const cutShort = (unbegun: string) => sql<boolean>`exists (
  select 1 from ${acpTurns}
  where ${acpTurns.tenantId} = "tasks"."tenant_id" and ${acpTurns.threadId} = "tasks"."thread_ref"
    and (${acpTurns.status} not in ('queued', 'done', 'cancelled')
      or (${acpTurns.status} = 'cancelled' and (${acpTurns.lastSeq} > 0 or "tasks"."last_error" = ${RUN_ENDED_EARLY})))
    and ${acpTurns.turnId} <> ${unbegun}
    and ${acpTurns.createdAt} > "tasks"."created_at" - interval '1 minute')`;

/**
 * The followed cards of the one who hired the employee that answer `which`. Theirs to end: each is held where
 * it is, and nobody is set to work on it again until they say so (`holdCards`). It says `atLeast`, or more
 * where more is known: what was found before, when its steps were at hand, is not taken back.
 */
export async function holdAskedCards(
  tx: Transaction,
  tenantId: string,
  which: SQL | undefined,
  atLeast: string = VOIDED_REASON,
  unbegun = "",
): Promise<void> {
  const followed = await tx
    .select({
      id: tasks.id,
      near: sql<boolean>`(${cutShort(unbegun)} or ${actedNearCard})`,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        which,
      ),
    )
    .orderBy(tasks.id);
  for (const { id, near } of followed) {
    const before = await voidedRound(tx, tenantId, id);
    const acted =
      near || (await cardsActedNear(tx, tenantId, eq(tasks.id, id))).length > 0;
    const reason = firstOf([
      atLeast,
      ...(acted ? [VOIDED_ACTION_REASONS.maybe] : []),
      ...Object.values(VOIDED_ACTION_REASONS).filter(
        (said) => before === said || before === withoutWhoseAccount(said),
      ),
    ]);
    const said = withoutWhoseAccount(reason);
    if (said !== before)
      await holdCards(tx, tenantId, { onlyTask: id, reason: said });
  }
}

/**
 * Said of one such turn in the group and on its card, in the platform's frame. `begun`: the computer had it,
 * and nobody is asked to say it again as if nothing had been done.
 */
export async function sayAskedTurnVoid(
  tx: Transaction,
  turn: AskedTurn,
  begun: boolean,
): Promise<void> {
  const { tenantId, turnId, threadId, runRef } = turn;
  const card = cardOfTurn(turnId, runRef);
  const reason = begun ? await reasonOfTurn(tx, turn) : VOIDED_REASON;
  await sayTurnsVoid(
    tx,
    tenantId,
    [{ turnId, threadId }],
    new Set(begun ? [turnId] : []),
  );
  await closeCardsVoid(
    tx,
    tenantId,
    [card],
    withoutWhoseAccount(reason),
    reason === VOIDED_REASON ? { saidLess: [VOIDED_REASON] } : {},
  );
  if (!begun) await giveBackQuota(tx, tenantId, [card]);
  await holdAskedCards(
    tx,
    tenantId,
    or(eq(tasks.runRef, card), eq(tasks.threadRef, threadId)),
    reason,
    begun ? "" : turnId,
  );
}

/**
 * Every turn of these that is not over, as their asker comes back. Their own computers' are `voidTurns`'. And
 * the cards followed in their conversations whether or not a turn is under way: the next round would be
 * started by nobody's wish but the old one's.
 */
export async function voidAskedTurns(
  tx: Transaction,
  userId: string,
  runRef: SQL<string | null>,
): Promise<void> {
  const theirs = tx
    .select({ threadId: groupBotThreads.threadId })
    .from(groupBotThreads)
    .where(eq(groupBotThreads.ownerUserId, userId));
  const open = await tx
    .select({
      tenantId: acpTurns.tenantId,
      turnId: acpTurns.turnId,
      threadId: acpTurns.threadId,
      status: acpTurns.status,
      runRef,
    })
    .from(acpTurns)
    .where(
      and(
        ne(acpTurns.tenantId, userId),
        notInArray(acpTurns.status, ["done", "interrupted", "cancelled"]),
        inArray(acpTurns.threadId, theirs),
      ),
    )
    .orderBy(acpTurns.turnId)
    .for("update");
  for (const begun of [false, true]) {
    const these = open.filter(({ status }) => (status !== "queued") === begun);
    if (these.length === 0) continue;
    await tx
      .update(acpTurns)
      .set({
        status: begun ? "interrupted" : "cancelled",
        updatedAt: sql`now()`,
      })
      .where(
        among(
          acpTurns.turnId,
          these.map(({ turnId }) => turnId),
        ),
      );
    for (const turn of these) await sayAskedTurnVoid(tx, turn, begun);
  }
  const hirers = await tx
    .selectDistinct({ tenantId: tasks.tenantId })
    .from(tasks)
    .where(
      and(
        ne(tasks.tenantId, userId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        inArray(tasks.threadRef, theirs),
      ),
    )
    .orderBy(tasks.tenantId);
  for (const { tenantId } of hirers)
    await holdAskedCards(tx, tenantId, inArray(tasks.threadRef, theirs));
}
