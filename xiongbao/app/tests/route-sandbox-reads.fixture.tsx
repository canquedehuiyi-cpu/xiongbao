import { expect, test } from "bun:test";
import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { routeTree } from "@/routeTree.gen";
import { Route as SettingsRoute } from "@/routes/_authed/settings/route";
import { Route as ConnectionsRoute } from "@/routes/_authed/settings/connections/index";
import { Route as DescribeRoute } from "@/routes/_authed/settings/team/permissions.describe";

/*
 * `route-sandbox.test.ts` 的夹具，不单独跑：同一进程里排在 `route-sandbox-edits.fixture.tsx` 之后。那个文件改过
 * 两条真路由、没有还原；这里拿生成的路由树建路由器，两条都得是生成文件接的样子，守卫也还在。
 */

test("前一个文件改过的路由，这里拿到的是生成文件接的样子", () => {
  const router = createRouter({
    routeTree,
    context: {} as never,
    history: createMemoryHistory({ initialEntries: ["/settings/connections"] }),
  });
  expect(router.routesById["/_authed/settings/connections/"]).toBe(
    ConnectionsRoute as never,
  );
  expect(ConnectionsRoute.options.getParentRoute?.()).toBe(SettingsRoute);
  expect(ConnectionsRoute.fullPath as string).toBe("/settings/connections/");
  expect(router.routesById["/_authed/settings/team/permissions/describe"]).toBe(
    DescribeRoute as never,
  );
  expect(DescribeRoute.options.getParentRoute?.()).toBe(SettingsRoute);
  expect(typeof DescribeRoute.options.beforeLoad).toBe("function");
});
