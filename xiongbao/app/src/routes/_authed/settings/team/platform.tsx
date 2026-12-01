import { createFileRoute } from "@tanstack/react-router";
import { PlatformPage } from "@/components/platform/platform-page";
import { guardSubpage } from "@/lib/settings/audience";

/**
 * 团队管理 › 平台管理（N46，原 管理 › 平台）：从团队管理的平台一行进来。旧地址 `/admin/platform`（U59）和更早的
 * `/platform`（U60）都转到这里。服务端只认 `role === "admin"`；前端只给团队版管理员画，别人送回团队管理。
 */
export const Route = createFileRoute("/_authed/settings/team/platform")({
  beforeLoad: guardSubpage("team-admin", "/settings/team"),
  component: PlatformPage,
});
