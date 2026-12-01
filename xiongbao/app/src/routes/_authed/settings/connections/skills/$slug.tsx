import { createFileRoute } from "@tanstack/react-router";
import { SkillPage } from "@/components/manage/skill-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 一条部署技能的详情（N33、L05）：每位员工一个开关、改正文、删除。原来的 管理 › 技能 › 详情 与个人版 设置 ›
 * 技能 › 详情。守卫同写团队技能那一页。
 */
export const Route = createFileRoute(
  "/_authed/settings/connections/skills/$slug",
)({
  beforeLoad: guardSubpage(
    "team-admin-or-personal",
    "/settings/connections/skills",
  ),
  component: function SkillRoute() {
    const { slug } = Route.useParams();
    return <SkillPage slug={slug} />;
  },
});
