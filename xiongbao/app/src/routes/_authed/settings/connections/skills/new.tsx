import { createFileRoute } from "@tanstack/react-router";
import { NewSkillPage } from "@/components/manage/new-skill-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 写一个团队技能（N33、L04）：原来的 管理 › 技能 › 写一个技能 与个人版 设置 › 技能 › 新建技能。写的是整个部署
 * 的技能，所以团队版只有管理员进得来，成员送回技能子页；个人版人人（那一个人）进得来。
 */
export const Route = createFileRoute(
  "/_authed/settings/connections/skills/new",
)({
  beforeLoad: guardSubpage(
    "team-admin-or-personal",
    "/settings/connections/skills",
  ),
  component: NewSkillPage,
});
