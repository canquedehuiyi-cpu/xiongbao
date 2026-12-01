import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { ApprovalSettings } from "@/components/approvals/settings";
import {
  AlwaysAskSection,
  DesktopWordsSection,
  TeamApprovalSection,
  TeamRulesSection,
} from "@/components/approvals/team-settings";
import { PageShell } from "@/components/layout/page-shell";
import { AuditRecordsSection } from "@/components/settings/audit-records-section";
import {
  BoundariesSection,
  WhatIfSection,
} from "@/components/settings/team/approval-subpage-sections";
import { RecordsSection } from "@/components/settings/team/records-section";
import { TeamBotConsents } from "@/components/settings/team-bot-consents";
import { useSettingsAudience } from "@/lib/settings/audience";
import { redirectIfMoved } from "@/lib/settings/moves";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";

export const Route = createFileRoute("/_authed/settings/approvals/")({
  /**
   * 带 `focus` 的是旧的审批收件箱链接（群里的「去审批」），转到 `/approvals?focus=`（U41）；不带 `focus` 的
   * 就是这一页。`focus` 要留在这里的校验里，转址才读得到它。
   */
  validateSearch: z.object({ focus: z.string().optional() }),
  beforeLoad: redirectIfMoved,
  component: ApprovalsSettingsPage,
});

/**
 * 审批与安全（spec §5.3.3）：这个人自己的审批设置和对所有员工生效的规则，以及共享给你的员工、审计记录；
 * 团队版管理员在后面还有团队的审批设置、总要先问的操作、桌面逐次审批、团队规则、边界规则、记录与导出、动作推演。
 * 等你处理的审批在 工作台 › 待审批（`/approvals`），不在这里。每节自己按受众决定画不画（`SettingsSection`）。
 */
function ApprovalsSettingsPage() {
  const audience = useSettingsAudience();
  useAnchorScroll(audience.ready);
  return (
    <PageShell
      description="决定员工什么时候要先问你。这里的规则对你的所有员工生效。"
      title="审批与安全"
      width="workbench"
    >
      <ApprovalSettings />
      <TeamBotConsents />
      <AuditRecordsSection />
      <TeamApprovalSection />
      <AlwaysAskSection />
      <DesktopWordsSection />
      <TeamRulesSection />
      <BoundariesSection />
      <RecordsSection />
      <WhatIfSection />
    </PageShell>
  );
}
