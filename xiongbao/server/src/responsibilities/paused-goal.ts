import { and, eq, isNotNull, sql } from "drizzle-orm";
import { ApprovalRefusedError } from "../approvals/types";
import type { Database } from "../db/client";
import { responsibilities, responsibilityRuns } from "../db/schema";
import { runAsTenant } from "../tenant/context";

export const GOAL_PAUSED =
  "这一步属于一个因熊宝账号停用或注销而暂停的长期目标。请先用原来的登录恢复这个目标，再来处理。";

/**
 * 决定一张批准、回答一个问题之前问：等着它的长期目标是不是因熊宝账号断开停下了。停着的目标接不了答案，先批准的话，
 * 动作做了，那一轮却一直停在等待。拒绝也一样要等：拒绝同样要送回那一轮。
 */
export async function requireOpenGoal(
  database: Database,
  ownerUserId: string,
  waits: { approvalId: string } | { goalId: string },
): Promise<void> {
  const [paused] = await runAsTenant(ownerUserId, () =>
    database
      .select({ id: responsibilities.id })
      .from(responsibilities)
      .leftJoin(
        responsibilityRuns,
        and(
          eq(responsibilityRuns.responsibilityId, responsibilities.id),
          eq(responsibilityRuns.status, "waiting"),
        ),
      )
      .where(
        and(
          eq(responsibilities.ownerUserId, ownerUserId),
          eq(responsibilities.status, "paused"),
          isNotNull(responsibilities.accountPausedAt),
          "goalId" in waits
            ? eq(responsibilities.id, waits.goalId)
            : sql`${responsibilityRuns.waiting} ->> 'approvalId' = ${waits.approvalId}`,
        ),
      )
      .limit(1),
  );
  if (paused) throw new ApprovalRefusedError(GOAL_PAUSED);
}
