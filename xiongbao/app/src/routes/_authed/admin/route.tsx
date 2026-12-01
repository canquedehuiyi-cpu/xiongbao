import { createFileRoute, redirect } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * 管理后台解散了（Task 28，§5.10）：`/admin` 一族只剩旧地址。先问旧地址表（`SETTINGS_MOVES`，§7），命中就带着
 * 列出的参数转走；表外的 `/admin/...` 送团队管理，不画空页。这里不看版本和角色：目标页自己的守卫决定，成员和
 * 个人版到了团队管理再被送回 `/settings`（U18）。
 */
export const Route = createFileRoute("/_authed/admin")({
  beforeLoad: ({ location }) => {
    redirectIfMoved({ location });
    throw redirect({ to: "/settings/team", replace: true });
  },
});
