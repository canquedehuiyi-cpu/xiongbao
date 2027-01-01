/**
 * What a person had asked of a colleague's external employee, in a group both are in. Its turn, its card and
 * its computer are the colleague's who hired it, and it is the asker's work all the same: void when their
 * account is disabled. Neither the group nor the colleague is told whose account it was.
 */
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
import { holdCards } from "../tasks/account-cut";
import { runAsTenant } from "./context";
import { begunActions, firstOf, reasonsOfWork } from "./void-actions";
import {
  among,
  cardOfTurn,
  closeCardsVoid,
  giveBackQuota,
  sayTurnsVoid,
} from "./void-records";
import { VOIDED_REASON, withoutWhoseAccount } from "./voided";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** An external employee's turn: `tenantId` is who hired it. */
export type AskedTurn = {
  tenantId: string;
  turnId: string;
  threadId: string;
  runRef?: string | null;
};

/** Who asked for a turn in this conversation, when that is not who hired the employee (`hirer`). */
export async function askerOf(
  database: Database,
  threadId: string,
  hirer: string,
): Promise<string | null> {
  const [thread] = await runAsTenant("platform", () =>
    database
      .select({ asker: groupBotThreads.ownerUserId })
      .from(groupBotThreads)
      .where(eq(groupBotThreads.threadId, threadId))
      .limit(1),
  );
  return thread && thread.asker !== hirer ? thread.asker : null;
}

/**
 * Said of one such turn in the group and on its card, in the platform's frame. `begun`: the computer had it,
 * and something may have been done. A card that is followed is its person's to end: it is held where it is,
 * and nobody is set to work on it again until they say so (`holdCards`).
 */
export async function sayAskedTurnVoid(
  tx: Transaction,
  { tenantId, turnId, threadId, runRef }: AskedTurn,
  begun: boolean,
): Promise<void> {
  const card = cardOfTurn(turnId, runRef);
  const reason = begun
    ? firstOf([
        ...(await reasonsOfWork(tx, tenantId, [card])).values(),
        ...(
          await begunActions(
            tx,
            tenantId,
            sql`"approval_requests"."run_id" = ${`acp:${turnId}`}`,
          )
        ).map((action) => action.reason),
      ])
    : VOIDED_REASON;
  const said = withoutWhoseAccount(reason);
  await sayTurnsVoid(
    tx,
    tenantId,
    [{ turnId, threadId }],
    new Set(reason === VOIDED_REASON ? [] : [turnId]),
  );
  await closeCardsVoid(tx, tenantId, [card], said);
  if (!begun) await giveBackQuota(tx, tenantId, [card]);
  const followed = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        or(eq(tasks.runRef, card), eq(tasks.threadRef, threadId)),
      ),
    );
  for (const { id } of followed)
    await holdCards(tx, tenantId, { onlyTask: id, reason: said });
}

/** Every turn of these that is not over, as their asker comes back. Their own computers' are `voidTurns`'. */
export async function voidAskedTurns(
  tx: Transaction,
  userId: string,
  runRef: SQL<string | null>,
): Promise<void> {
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
        inArray(
          acpTurns.threadId,
          tx
            .select({ threadId: groupBotThreads.threadId })
            .from(groupBotThreads)
            .where(eq(groupBotThreads.ownerUserId, userId)),
        ),
      ),
    )
    .orderBy(acpTurns.turnId)
    .for("update");
  if (open.length === 0) return;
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
}
