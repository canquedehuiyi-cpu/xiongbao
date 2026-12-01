import { createFileRoute } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * `/skills` 现在是 设置 › 连接与技能 › 技能（U30）。对话里提议的技能会链到这里，那些消息还留在历史里，所以保留成
 * 重定向；`/skills?new=true` 仍打开写技能的面板，`/skills?edit=<slug>` 仍打开那条技能。
 */
export const Route = createFileRoute("/_authed/_app/skills")({
  beforeLoad: redirectIfMoved,
});
