import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  automationFirings,
  automations,
  automationTriggers,
  routineRuns,
} from "../db/schema";

/** 一次性的自动任务到点时停着：它已经用掉了，恢复以后也不会再来，要本人重新定。 */
export const ONCE_CUT_REASON =
  "熊宝账号已停用或注销，这一次没有执行，恢复后也不会补做。需要的话请重新定一个时间。";

/**
 * 到了点、还没人领就断开的例行任务和自动任务，在自己的运行记录里留一笔没做和原因；不留的话，哪里也看不出它到过点。
 * 已经领走的（`attempts` 大于 0）由领它的那边记。和停下它们同一笔事务里调。
 */
export async function recordUnfired(
  transaction: Pick<Database, "execute" | "select" | "update" | "insert">,
  items: readonly {
    key: string;
    attempts: number;
    payload: Record<string, unknown>;
  }[],
  kind: "routine.fire" | "automation.fire",
  reason: string,
): Promise<void> {
  for (const { key, attempts, payload } of items) {
    if (attempts > 0) continue;
    if (kind === "routine.fire") {
      await transaction.insert(routineRuns).values({
        id: `routine_run_${crypto.randomUUID()}`,
        routineId: String(payload.routineId),
        status: "skipped",
        error: reason,
        finishedAt: new Date(),
      });
      continue;
    }
    const [trigger] = await transaction
      .select({
        id: automationTriggers.id,
        automationId: automations.id,
        target: automations.target,
        // 一次性的，排进队里就用掉了：关着、没有下一次、也没记过错（`automations/store.ts` 的 `advanceTrigger`）。
        used: sql<boolean>`${automationTriggers.config}->>'kind' = 'once' and not ${automationTriggers.enabled} and ${automationTriggers.nextRunAt} is null and ${automationTriggers.lastError} is null`,
      })
      .from(automationTriggers)
      .innerJoin(
        automations,
        eq(automations.id, automationTriggers.automationId),
      )
      .where(
        sql`${automationTriggers.id}::text = ${String(payload.triggerId)}`,
      );
    if (!trigger) continue;
    const why = trigger.used ? ONCE_CUT_REASON : reason;
    const { externalId, scheduledFor } = payload;
    await transaction
      .insert(automationFirings)
      .values({
        automationId: trigger.automationId,
        triggerId: trigger.id,
        // 和真的开工时记的是同一个键（`automations/sweep.ts`），同一次不会记两笔。
        externalId:
          typeof scheduledFor === "string"
            ? `due:${scheduledFor.slice(0, 16)}Z`
            : typeof externalId === "string" && externalId
              ? externalId
              : `item:${key}`,
        fingerprint: key,
        target: trigger.target,
        status: "skipped",
        error: why,
      })
      .onConflictDoNothing();
    if (trigger.used)
      await transaction
        .update(automationTriggers)
        .set({ lastError: why })
        .where(
          and(
            eq(automationTriggers.id, trigger.id),
            isNull(automationTriggers.lastError),
          ),
        );
  }
}
