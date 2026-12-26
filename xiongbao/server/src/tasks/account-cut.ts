import { and, desc, eq, gt, isNotNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { taskEvents, tasks } from "../db/schema";
import { appendTaskEvent } from "./events";

/** The `reason` on a card's `run_failed` line: its account was taken away here, so no round starts by itself. */
export const ACCOUNT_CUT = "account_cut";

/** Whether this line of a card's is the one that says so. */
export const saysHeld = (line: { kind: string; detail: unknown }) =>
  line.kind === "run_failed" &&
  (line.detail as { reason?: unknown } | null)?.reason === ACCOUNT_CUT;

/**
 * Hold every followed card still with an employee, when its person's account was disabled: the card and
 * what is in it stay as they are (only the person ends a followed card), but the delivery checker starts
 * no round of its own on it until they have said something about it ({@link heldSinceCut}). They are
 * reminded of it when it falls due as always.
 */
export async function holdCards(
  transaction: Pick<Database, "update" | "insert">,
  tenantId: string,
  reason: string,
): Promise<void> {
  const held = await transaction
    .update(tasks)
    .set({ lastError: reason })
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        eq(tasks.status, "running"),
      ),
    )
    .returning({ id: tasks.id, round: tasks.activeRunRef });
  for (const { id, round } of held)
    await appendTaskEvent(transaction, {
      tenantId,
      taskId: id,
      kind: "run_failed",
      actor: "system",
      detail: { reason: ACCOUNT_CUT, error: reason, round },
    });
}

/**
 * Whether nobody has gone on with this card since it was held. The round that was running then ends some
 * time after, and is not counted; the person doing anything on the card is, and so is another round of it.
 */
export async function heldSinceCut(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<boolean> {
  const line = and(
    eq(taskEvents.tenantId, tenantId),
    eq(taskEvents.taskId, taskId),
  );
  const [cut] = await database
    .select({ at: taskEvents.createdAt, detail: taskEvents.detail })
    .from(taskEvents)
    .where(
      and(
        line,
        eq(taskEvents.kind, "run_failed"),
        sql`${taskEvents.detail}->>'reason' = ${ACCOUNT_CUT}`,
      ),
    )
    .orderBy(desc(taskEvents.createdAt))
    .limit(1);
  if (!cut) return false;
  const runId = sql`${taskEvents.detail}->>'runId'`;
  const [since] = await database
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        line,
        gt(taskEvents.createdAt, cut.at),
        or(
          sql`${taskEvents.actor} like 'user:%'`,
          and(
            isNotNull(runId),
            sql`${runId} is distinct from ${cut.detail.round ?? null}::text`,
          ),
        ),
      ),
    )
    .limit(1);
  return !since;
}
