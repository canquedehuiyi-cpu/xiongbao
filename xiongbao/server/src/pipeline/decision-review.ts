import {
  type ApprovalDecision,
  ApprovalRefusedError,
} from "../approvals/types";
import { PipelineReviewNeededError, type PipelineStore } from "./store";

/**
 * 决定一张批准之前问（`createApprovalService` 的 `beforeDecision`）：流程停在这张批准上、熊宝账号又断开了的，
 * 只认本人原来的登录。聊天软件里点的、别的登录点的都拒绝，批准还留着等。
 *
 * 要在存下决定之前问：执行决定的是后台巡查，那时已经不知道是谁用哪种登录点的了。拒绝不用复核，流程就停在那里。
 */
export const createDecisionReview =
  (pipeline: Pick<PipelineStore, "runHoldingApproval" | "review">) =>
  async (
    ownerUserId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<void> => {
    if (decision === "deny") return;
    const held = await pipeline.runHoldingApproval({ approvalId });
    if (held?.tenantId !== ownerUserId) return;
    try {
      await pipeline.review(held);
    } catch (error) {
      if (error instanceof PipelineReviewNeededError)
        throw new ApprovalRefusedError(error.message);
      throw error;
    }
  };
