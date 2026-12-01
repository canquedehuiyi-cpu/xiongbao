import { createFileRoute, notFound } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * `/capabilities/*` 下没有页面的地址：先问旧地址表，命中就转走（U33 模型库，以及后续搬走的页签），否则按不存在
 * 处理，而不是画一个空的能力页。
 */
export const Route = createFileRoute("/_authed/_app/capabilities/$")({
  beforeLoad: (opts) => {
    redirectIfMoved(opts);
    throw notFound();
  },
});
