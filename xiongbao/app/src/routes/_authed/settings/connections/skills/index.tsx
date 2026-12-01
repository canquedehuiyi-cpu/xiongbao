import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { z } from "zod";
import { PageShell } from "@/components/layout/page-shell";
import { SkillsManagement } from "@/components/manage/skills-page";
import { TeamSkillsSection } from "@/components/settings/team/team-skills-section";
import { SkillsScreen } from "@/components/skills/skills-screen";
import { useSettingsAudience } from "@/lib/settings/audience";
import { useAnchorScroll } from "@/lib/settings/use-anchor-scroll";

/**
 * 设置 › 连接与技能 › 技能（spec §5.3.4，Task 24）：原来的 能力 › 技能——自己的 `/` 技能（写、改、删）和部署里
 * 管理员写的技能（只读）；团队版管理员多「团队的技能」一节（原 管理 › 技能），个人版这一节叫「技能管理」（原
 * 设置 › 技能）。两者都落在 `#team-skills`，旧的 `/admin/skills`、`/settings/skills` 带着它来（U23、U26）。
 *
 * 写技能、改技能、读正文都是地址参数而不是路由（`?new=true`、`?edit=<slug>`、`?view=<slug>`），所以面板打开
 * 时列表仍在后面，也能分享、刷新，按后退就关上。`/capabilities/skills`、`/skills` 与 `/resources?tab=skills`
 * 的重定向把参数照带过来（U29、U30、U62）。
 */
const skillsSearchSchema = z.object({
  new: z.boolean().optional(),
  /** The slug being edited. Absent means nothing is. */
  edit: z.string().optional(),
  /**
   * 正在读正文的那条技能。只读——写归 `edit`，两者互斥，`new` 优先于两者。
   */
  view: z.string().optional(),
  /** 搜索框里的字。 */
  q: z.string().optional(),
});

export const Route = createFileRoute("/_authed/settings/connections/skills/")({
  validateSearch: (search: Record<string, unknown>) =>
    skillsSearchSchema.parse({
      // The default search parser reads `?edit=42` or `?q=42` as JSON, so a number comes back as text.
      ...(search.new === true || search.new === "true" ? { new: true } : {}),
      ...(typeof search.edit === "string" || typeof search.edit === "number"
        ? { edit: String(search.edit) }
        : {}),
      ...(typeof search.view === "string" || typeof search.view === "number"
        ? { view: String(search.view) }
        : {}),
      ...((typeof search.q === "string" && search.q) ||
      typeof search.q === "number"
        ? { q: String(search.q) }
        : {}),
    }),
  component: SkillsPage,
});

/** 返回连接与技能的技能一节。 */
const BACK = {
  label: "连接与技能",
  linkProps: { to: "/settings/connections", hash: "skills" },
} as const;

function SkillsPage() {
  // 旧地址带着 #team-skills 来（U23、U26）：那一节要等受众读完才画。
  useAnchorScroll(useSettingsAudience().ready);
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [query, setQuery] = useState(search.q ?? "");
  // 打开、关上面板都是一次导航，所以后退能撤销。搜索框里的字跟着走，不因为开关面板丢掉。
  const keepQuery = query ? { q: query } : {};
  return (
    <PageShell backButton={BACK} className="@container" title="技能">
      <SkillsScreen
        creating={search.new === true}
        editing={search.edit}
        onClose={() => navigate({ search: keepQuery })}
        onCompose={() => navigate({ search: { ...keepQuery, new: true } })}
        onEdit={(slug) => navigate({ search: { ...keepQuery, edit: slug } })}
        onQuery={(value) => {
          setQuery(value);
          navigate({
            search: (previous) => ({
              ...previous,
              q: value || undefined,
            }),
            replace: true,
          });
        }}
        query={query}
        viewing={search.view}
      >
        {/* 在面板旁边的主栏里，写技能、读正文的面板打开时它们照样留在列表下面。两节按版本只画一节。 */}
        <TeamSkillsSection />
        <SkillsManagement />
      </SkillsScreen>
    </PageShell>
  );
}
