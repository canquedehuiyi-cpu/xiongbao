import { createFileRoute } from "@tanstack/react-router";
import { PluginBotPage } from "@/components/manage/plugin-bot-page";
import { backToAppUnlessTeamAdmin } from "@/lib/settings/audience";

/**
 * 一位员工能用这个应用的哪些动作（原来在 管理 › 插件 下，U13；旧的 `/connections/$key/bots/$agentId` 也落到
 * 这里，U07）。团队版管理员画这一页；成员和个人版送回应用页。
 *
 * `$key_` opts this route out of nesting under `$key.tsx`, so the app page stays a page.
 */
export const Route = createFileRoute(
  "/_authed/settings/connections/apps/$key_/bots/$agentId",
)({
  beforeLoad: (opts) => backToAppUnlessTeamAdmin(opts),
  component: RouteComponent,
});

function RouteComponent() {
  const { key, agentId } = Route.useParams();
  return <PluginBotPage agentId={agentId} pluginKey={key} />;
}
