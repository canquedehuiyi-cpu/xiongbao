import { createFileRoute, redirect } from "@tanstack/react-router";
import { redirectIfMoved } from "@/lib/settings/moves";

/**
 * `/admin/*` 下的任何地址：同 `/admin` 本身（`route.tsx`），先问旧地址表，表外的送团队管理，不画空页。
 * 平时 `/admin` 那一层的预检已经转走了，这里是同一条规则的兜底。
 */
export const Route = createFileRoute("/_authed/admin/$")({
  beforeLoad: (opts) => {
    redirectIfMoved(opts);
    throw redirect({ to: "/settings/team", replace: true });
  },
});
