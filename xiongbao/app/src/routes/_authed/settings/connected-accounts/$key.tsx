import { createFileRoute } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * 一个已连接的账号：现在是 设置 › 连接与技能 › 连接 下的应用页（U03，M02）。
 *
 * 地址留着，`?action=`、`?linked=`、`?connect=` 由旧地址表照带：升级前开始的单个动作授权，验证完还会落到
 * 这里，说刚授权的是哪个动作；落地的应用页读它们的方式和以前一样。
 */
export const Route = createFileRoute(
  "/_authed/settings/connected-accounts/$key",
)({
  beforeLoad: redirectIfMoved,
});
