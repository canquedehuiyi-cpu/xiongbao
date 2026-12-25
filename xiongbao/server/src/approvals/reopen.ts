import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { createAuditStore, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  approvalConversationGrants,
  approvalRequests,
  approvalRules,
  workItems,
} from "../db/schema";
import type { TaskProjector } from "../tasks/projector";
import type { ApprovalRecord } from "./types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 退回重批的那一条，卡片上在原来的理由前面写的话。 */
export const REOPENED_REASON =
  "你之前批准过，但还没执行，熊宝账号就停用或注销了，那次批准已作废。看过没问题就重新批准，不会自己执行。";

/**
 * 这一条是退回重批的。还在等、却有决定过的时间，只有 {@link reopenUnrunApprovals} 会这样写。
 */
export const wasReopened = (
  request: Pick<ApprovalRecord, "status" | "decidedAt">,
): boolean => request.status === "pending" && request.decidedAt !== null;

/**
 * 绑着的熊宝账号断开时，把这个人已经批准、还没执行的动作退回「等本人批准」。
 *
 * 批准上没记是用哪种登录点的，分不出是不是熊宝那条，所以都要他用原来的登录重新看一遍。动作、对话和停着的那一轮
 * 都原样留着，原来那次批准在审计里；已经开始执行的不动。「总是允许」和「这次对话里都允许」连同那次存下的规则一起
 * 收回，不然员工再试一次就放行了。
 *
 * 只认还排着队要执行的（`approval.resume`）：外部员工的许可当场就答了，不经过这里。队列里的那一项删掉而不是标记
 * 做完：重新批准时用的是同一个编号，留着就排不进去了。正拿着它的那个副本去领取时会看到又在等，不会执行。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。答提交以后要做的事：把看板上的卡停回去。
 */
export async function reopenUnrunApprovals(
  transaction: Transaction,
  ownerUserId: string,
  board?: TaskProjector,
): Promise<() => void> {
  const queued = and(
    eq(workItems.kind, "approval.resume"),
    eq(workItems.key, approvalRequests.id),
    isNull(workItems.finishedAt),
  );
  const waiting = await transaction
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.ownerUserId, ownerUserId),
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.result),
        sql`${approvalRequests.decision} <> 'handled'`,
        exists(
          transaction.select({ one: sql`1` }).from(workItems).where(queued),
        ),
      ),
    )
    .for("update");
  const audit = createAuditStore(transaction as unknown as Database);
  for (const { id, action } of waiting) {
    await transaction
      .update(approvalConversationGrants)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(approvalConversationGrants.ownerUserId, ownerUserId),
          eq(approvalConversationGrants.approvalId, id),
          isNull(approvalConversationGrants.revokedAt),
        ),
      );
    // 规则上没记是哪条请求存下的，但和那次决定在同一笔事务里，时间一模一样。
    await transaction
      .update(approvalRules)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(approvalRules.ownerUserId, ownerUserId),
          eq(approvalRules.botId, action.botId),
          eq(approvalRules.toolRef, action.toolRef),
          isNull(approvalRules.revokedAt),
          sql`${approvalRules.createdAt} = (select r.decided_at from approval_requests r where r.id = ${id} and r.decision = 'allow_always')`,
        ),
      );
    await transaction
      .delete(workItems)
      .where(and(eq(workItems.kind, "approval.resume"), eq(workItems.key, id)));
    await transaction
      .update(approvalRequests)
      .set({ status: "pending", decision: null })
      .where(eq(approvalRequests.id, id));
    await recordAuditEvent(audit, {
      eventType: "approval.withdrawn",
      targetType: "approval",
      targetId: id,
      initiator: { kind: "deployment" },
      payload: {
        bot: action.botId,
        tool: action.toolRef,
        reason: REOPENED_REASON,
      },
    });
  }
  return () => {
    for (const { id, runId, action } of waiting)
      void board
        ?.needsAction({
          tenantId: ownerUserId,
          runRef: runId,
          approvalId: id,
          ...(action.continuation?.cardRef
            ? { cardRef: action.continuation.cardRef }
            : {}),
        })
        .catch((error) => console.error("task projection failed", error));
  };
}
