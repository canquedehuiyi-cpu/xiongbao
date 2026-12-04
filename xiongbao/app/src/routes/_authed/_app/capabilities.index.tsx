import { createFileRoute, redirect } from "@tanstack/react-router";
import { deploymentIsPersonal } from "@/lib/market/route";

/**
 * `/capabilities` on its own opens the first tab: 插件（最初就是插件；设计 §5.1）. 个人版没有市场，第一个页签是
 * 知识库，和以前一样。
 */
export const Route = createFileRoute("/_authed/_app/capabilities/")({
  beforeLoad: async ({ context }) => {
    throw redirect({
      to: (await deploymentIsPersonal(context.queryClient))
        ? "/capabilities/knowledge"
        : "/capabilities/plugins",
      replace: true,
    });
  },
});
