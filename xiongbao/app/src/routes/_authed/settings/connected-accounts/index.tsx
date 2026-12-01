import { createFileRoute } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * 已连接的账号：早先在设置里的那一页，后来搬去连接，现在是 设置 › 连接与技能 › 连接（U02，M02）。
 *
 * 地址留着：迁移前开始的授权，厂商记着当时给的回跳地址，还会回到这里。`?connected=`、`?authorized=`、
 * `?linked=` 由旧地址表照带过去，按它们在地址里的文字（`searchText`），数字样的回报也不会在半路丢掉。
 */
export const Route = createFileRoute("/_authed/settings/connected-accounts/")({
  beforeLoad: redirectIfMoved,
});
