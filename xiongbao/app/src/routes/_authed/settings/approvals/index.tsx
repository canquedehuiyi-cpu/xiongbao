import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { GrantedSection } from "@/components/approvals/granted";
import {
  AdvancedApprovalSettings,
  ApprovalSettings,
} from "@/components/approvals/settings";
import {
  AlwaysAskSection,
  DesktopWordsSection,
  TeamApprovalSection,
  TeamRulesSection,
} from "@/components/approvals/team-settings";
import { PageShell } from "@/components/layout/page-shell";
import { AuditRecordsSection } from "@/components/settings/audit-records-section";
import { SettingsFold } from "@/components/settings/settings-fold";
import {
  BoundariesSection,
  WhatIfSection,
} from "@/components/settings/team/approval-subpage-sections";
import { RecordsSection } from "@/components/settings/team/records-section";
import { TeamBotConsents } from "@/components/settings/team-bot-consents";
import {
  ADVANCED_ANCHORS,
  TEAM_ANCHORS,
} from "@/lib/settings/approval-anchors";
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
 * 审批与安全（spec §5.3.3，2026-12-26 改版）：先是一个选择（什么时候先问你）和不会变的几件，再是一份能看全、
 * 能撤销的授权清单。多数人到这里就够了。自动审查、规则、共享员工的一次清除收在「高级设置」里；团队版管理员的
 * 审批设置、总要先问的操作、桌面逐次审批、团队规则、边界规则、记录与导出、动作推演收在「团队的审批与安全」里。
 * 等你处理的审批在 工作台 › 待审批（`/approvals`），不在这里。每节自己按受众决定画不画（`SettingsSection`）。
 */
function ApprovalsSettingsPage() {
  const audience = useSettingsAudience();
  useAnchorScroll(audience.ready);
  return (
    <PageShell
      description="员工做重要的事之前会先问你。默认就是安全的，不用改也能放心用。"
      title="审批与安全"
      width="workbench"
    >
      <ApprovalSettings />
      <GrantedSection />
      <AuditRecordsSection />
      <SettingsFold
        anchors={ADVANCED_ANCHORS}
        description="自动审查、自己写的规则。不设置也能正常用。"
        title="高级设置"
      >
        <AdvancedApprovalSettings />
        <TeamBotConsents />
      </SettingsFold>
      <SettingsFold
        anchors={TEAM_ANCHORS}
        audience={{ who: "team-admin", edition: "team" }}
        className="mt-4"
        description="只有管理员看得到。改动对所有成员生效。"
        title="团队的审批与安全"
      >
        <TeamApprovalSection />
        <AlwaysAskSection />
        <DesktopWordsSection />
        <TeamRulesSection />
        <BoundariesSection />
        <RecordsSection />
        <WhatIfSection />
      </SettingsFold>
    </PageShell>
  );
}
