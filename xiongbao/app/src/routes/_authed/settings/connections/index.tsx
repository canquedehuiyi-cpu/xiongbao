import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { AppStatusSection } from "@/components/settings/app-status-section";
import { AppsSection } from "@/components/settings/apps-section";
import { KeysSection } from "@/components/settings/keys-section";
import { LocalLearningSection } from "@/components/settings/local-learning-section";
import { LoginsSection } from "@/components/settings/logins-section";
import { SkillsSection } from "@/components/settings/skills-section";
import { useSettingsAudience } from "@/lib/settings/audience";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";

/**
 * 连接与技能（spec §5.3.4）：应用一行进连接子页，接着是应用能不能用（`#app-status`，§5.5），技能一行进技能
 * 子页（`#skills`），从对话中学习（`#learning`，整节在这一页上），登录信息一行进已保存的登录（`#logins`），
 * 密钥一行进密钥子页（`#keys`：个人版「你的密钥」，团队版管理员「团队的密钥」，成员没有）。
 */
export const Route = createFileRoute("/_authed/settings/connections/")({
  component: ConnectionsSettingsPage,
});

function ConnectionsSettingsPage() {
  const audience = useSettingsAudience();
  useAnchorScroll(audience.ready);
  return (
    <PageShell
      description="连接员工代你使用的应用和账号。"
      title="连接与技能"
      width="workbench"
    >
      <AppsSection />
      <AppStatusSection />
      <SkillsSection />
      <LocalLearningSection />
      <LoginsSection />
      <KeysSection />
    </PageShell>
  );
}
