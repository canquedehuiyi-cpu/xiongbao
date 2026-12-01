import { createFileRoute } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * `/connections`：连接搬进了 设置 › 连接与技能 › 连接（U04）。地址留着，因为授权失败的回跳还落在这里
 * （厂商记着它），所以查询参数一个不丢地带过去，那一页读完一次再清掉。
 */
export const Route = createFileRoute("/_authed/_app/connections/")({
  beforeLoad: redirectIfMoved,
});
