import { createFileRoute, Outlet } from "@tanstack/react-router";

/**
 * 能力：知识库、WakerFlow、公开项目、记忆与信息源、角色模板、我的，每个页签一个子路由
 * （`capabilities.<tab>.tsx`），`/capabilities` 本身打开知识库（U61）。插件、技能、模型库、组件搬进了设置，旧
 * 地址由 `capabilities.$.tsx` 按旧地址表转走。每个页签自己画 `CapabilitiesShell`，标题为什么不在这里画，见那里的说明。
 */
export const Route = createFileRoute("/_authed/_app/capabilities")({
  component: Outlet,
});
