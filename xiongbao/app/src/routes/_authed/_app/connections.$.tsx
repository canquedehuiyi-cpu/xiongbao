import { createFileRoute, notFound } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * `/connections/*` 下没有页面的地址：先问旧地址表，命中就转走（应用页、工具页、员工页和目录页搬走以后，
 * 由这里接住它们的旧地址），否则按不存在处理，而不是画一个空页。
 */
export const Route = createFileRoute("/_authed/_app/connections/$")({
  beforeLoad: (opts) => {
    redirectIfMoved(opts);
    throw notFound();
  },
});
