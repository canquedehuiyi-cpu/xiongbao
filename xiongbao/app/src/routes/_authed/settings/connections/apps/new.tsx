import { createFileRoute, redirect } from "@tanstack/react-router";
import { NewCustomAppPage } from "@/components/settings/new-custom-app-page";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { editionOf } from "@/lib/edition-guard";

/**
 * 按地址添加（own-apps 规格 §5.6）：团队版人人都能加到「我的应用」；`?target=preset` 是管理员加成站点预置，
 * 别人带着它来按加给自己处理。个人版没有「我的应用」，送回连接子页。
 *
 * 这个地址占了 `apps/$key` 下的 `new`：服务器不让按地址加的应用叫这个名字，见 store 的 `addCustomServer`。
 */
export const Route = createFileRoute("/_authed/settings/connections/apps/new")({
  validateSearch: (search: Record<string, unknown>): { target?: "preset" } =>
    search.target === "preset" ? { target: "preset" } : {},
  beforeLoad: async ({ context, search }) => {
    const { queryClient } = context;
    if ((await editionOf(queryClient)) === "personal")
      throw redirect({ to: "/settings/connections/apps", replace: true });
    if (search.target !== "preset") return;
    const user = await queryClient
      .ensureQueryData(currentUserQueryOptions())
      .catch(() => null);
    if (user?.role !== "admin")
      throw redirect({
        to: "/settings/connections/apps/new",
        search: {},
        replace: true,
      });
  },
  component: NewCustomAppRoute,
});

function NewCustomAppRoute() {
  const { target } = Route.useSearch();
  return <NewCustomAppPage target={target === "preset" ? "preset" : "own"} />;
}
