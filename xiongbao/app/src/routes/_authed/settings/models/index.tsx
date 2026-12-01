import { createFileRoute } from "@tanstack/react-router";
import { TeamModelsSection } from "@/components/admin/controls/model-sections";
import { PageShell } from "@/components/layout/page-shell";
import { ComponentsSection } from "@/components/settings/components-section";
import { ModelLibrarySection } from "@/components/settings/model-library-section";
import { ModelStatusSection } from "@/components/settings/model-status-section";
import { useSettingsAudience } from "@/lib/settings/audience";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";

/**
 * 员工与模型（spec §5.3.2）：每位员工现在能不能派活、模型库，团队版管理员还有团队的模型。原来分在能力 ›
 * 模型库、管理 › 模型提供方和企业管控三处。每节自己按受众决定画不画（`SettingsSection`）。
 *
 * 宽度同其他话题页（`workbench`）：模型库原来就在能力页的同一宽度里，行里一排按钮放得下。
 */
export const Route = createFileRoute("/_authed/settings/models/")({
  component: ModelsSettingsPage,
});

function ModelsSettingsPage() {
  const audience = useSettingsAudience();
  useAnchorScroll(audience.ready);
  return (
    <PageShell
      description="看每位员工能不能派活、用的是哪个模型，并管理你接入的模型。"
      title="员工与模型"
      width="workbench"
    >
      <ModelStatusSection />
      <ModelLibrarySection />
      <ComponentsSection />
      <TeamModelsSection />
    </PageShell>
  );
}
