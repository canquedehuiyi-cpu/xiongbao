import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { approvalRequests } from "../db/schema";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../tenant/voided";
import { actionBecame } from "./action-became";
import type { ApprovalRecord } from "./types";

/** What void work says that had stopped for the person's decision on this action, by what became of it. */
export function voidedReasonOf(
  request: Pick<ApprovalRecord, "action" | "status" | "decision" | "result">,
): string {
  const became = actionBecame(request);
  return became === "not_done" ? VOIDED_REASON : VOIDED_ACTION_REASONS[became];
}

/**
 * The same by the request's id, for work that has gone on from it: the request is over by then, and only
 * the moment its action was begun still says that it was.
 */
export async function voidedReasonAfter(
  database: Pick<Database, "select">,
  ownerUserId: string,
  approvalId: unknown,
): Promise<string> {
  if (typeof approvalId !== "string") return VOIDED_REASON;
  const [request] = await database
    .select({
      action: approvalRequests.action,
      status: approvalRequests.status,
      decision: approvalRequests.decision,
      result: approvalRequests.result,
      consumedAt: approvalRequests.consumedAt,
    })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, approvalId),
        eq(approvalRequests.ownerUserId, ownerUserId),
      ),
    )
    .limit(1);
  if (!request) return VOIDED_REASON;
  const { consumedAt, ...left } = request;
  return voidedReasonOf({
    ...left,
    status:
      left.status === "completed" && consumedAt ? "consumed" : left.status,
  } as ApprovalRecord);
}
