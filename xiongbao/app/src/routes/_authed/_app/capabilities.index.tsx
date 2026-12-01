import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * `/capabilities` on its own opens the first tab: 知识库（U61、P01）. 熊宝原来默认插件页签，插件页签归档进
 * 连接（A52，Task 22）以后不再有它。
 */
export const Route = createFileRoute("/_authed/_app/capabilities/")({
  beforeLoad: () => {
    throw redirect({ to: "/capabilities/knowledge", replace: true });
  },
});
