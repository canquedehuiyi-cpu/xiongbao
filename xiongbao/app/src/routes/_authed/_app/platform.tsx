import { createFileRoute } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * 平台管理更早的地址：现在在 设置 › 团队管理 › 平台管理（`/settings/team/platform`，U60）。去向写在
 * `SETTINGS_MOVES` 里，这里只问那张表。页面本身在 `components/platform/platform-page.tsx`。
 */
export const Route = createFileRoute("/_authed/_app/platform")({
  beforeLoad: redirectIfMoved,
});
