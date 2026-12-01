import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { AccessRequestInbox } from "@/components/approvals/access-requests";
import { ApprovalDetail } from "@/components/approvals/approval-detail";
import { ApprovalInbox } from "@/components/approvals/inbox";
import { SharedUseRequests } from "@/components/approvals/shared-use-requests";
import { PageShell } from "@/components/layout/page-shell";

/**
 * 待审批（`/approvals`）：只剩要你处理的事，等你回答的提问和等你批准的动作；管理员还能在这里处理同事替员工
 * 提出的访问申请（N15）和共享账号的使用申请（N16）。审批的设置、规则和团队设置都在 设置 › 审批与安全。
 *
 * 带 `?id=<审批 id>` 时画那一条的详情（外部员工 Task 12，设计稿第 5 屏）：手机网页上批，按钮大、贴在底部。
 */
export const Route = createFileRoute("/_authed/_app/approvals")({
  /**
   * `focus` is one approval's id: a line in a group that is stopped on it links here with it (and the
   * old `/settings/approvals?focus=` address lands here, U41). The inbox marks that row and scrolls to it.
   */
  validateSearch: z.object({
    id: z.string().optional(),
    focus: z.string().optional(),
  }),
  component: ApprovalsPage,
});

function ApprovalsPage() {
  const { id, focus } = Route.useSearch();
  if (id)
    return (
      <div className="h-full min-h-0 overflow-y-auto">
        <ApprovalDetail id={id} />
      </div>
    );
  return (
    <PageShell
      title="待审批"
      description="员工在等你回答、等你批准的事。"
      width="workbench"
    >
      <div className="space-y-8">
        <ApprovalInbox focus={focus} />
        {/* 只有管理员看得到：员工替同事申请使用的应用（迁移 0153，N15），和共享账号的使用申请（N16）。 */}
        <AccessRequestInbox />
        <SharedUseRequests />
      </div>
    </PageShell>
  );
}
