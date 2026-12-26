import { and, desc, eq, gt, isNotNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { taskEvents, tasks } from "../db/schema";
import { VOIDED_REASON } from "../tenant/voided";
import { appendTaskEvent } from "./events";

/** 卡上 `run_failed` 那一行的 `reason`：熊宝账号断开时停在这里的，不再自动催。 */
export const ACCOUNT_CUT = "account_cut";
export const CARD_CUT_REASON =
  "熊宝账号停用或注销了，先不催员工接着做。用原来的登录跟员工说一声，或者点「再催」，就会接着做。";
/** 断开时正跑着的那一轮收尾时，记在卡的经过里。 */
export const ROUND_CUT = "正在做的这一轮停下了，没有做完。";

/**
 * 绑着的熊宝账号断开时，还在员工手上的在跟的活都记一笔。活是凭哪种登录派的没记，看不出就停：卡和内容都不动，
 * 只是检查交付的不再自己开新的一轮催它，到点照样提醒本人（{@link heldSinceCut}）。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。`onlyTask`：只记这一件，断开以后才跟起来的（`Delivery.track`）。整个账号停用时
 * 也这样停在这里，`reason` 是那时的原因（`tenant/void-waiting.ts`）。
 */
export async function holdCards(
  transaction: Pick<Database, "update" | "insert">,
  tenantId: string,
  {
    onlyTask,
    reason = CARD_CUT_REASON,
  }: { onlyTask?: string; reason?: string } = {},
): Promise<void> {
  const held = await transaction
    .update(tasks)
    .set({ lastError: reason })
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        eq(tasks.status, "running"),
        onlyTask === undefined ? undefined : eq(tasks.id, onlyTask),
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

/** 卡的这一行是不是说它停在这里、不再自动催。 */
export const saysHeld = (line: { kind: string; detail: unknown }) =>
  line.kind === "run_failed" &&
  (line.detail as { reason?: unknown } | null)?.reason === ACCOUNT_CUT;

/** 这一轮是整个账号停用时正跑着的，那以后还没人接着做过：它收尾时，卡上还写停用的原因。 */
export async function voidedRound(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<boolean> {
  const [held] = await database
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "run_failed"),
        sql`${taskEvents.detail}->>'error' = ${VOIDED_REASON}`,
        sql`${taskEvents.detail}->>'round' = ${runId}`,
      ),
    )
    .limit(1);
  return held !== undefined && heldSinceCut(database, tenantId, taskId);
}

/**
 * 断开以后，这件活还没人接着做过。断开时正跑着的那一轮随后收尾不算（它收尾也记这个 `reason`，从最后一笔算起）；
 * 本人在卡上做了什么，或者又跑完一轮，就照常检查交付。账号恢复或换绑了也一样，不自己接上。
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
