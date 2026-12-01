import { expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import "@/routeTree.gen";
import { Route as ConnectionsRoute } from "@/routes/_authed/settings/connections/index";
import { Route as DescribeRoute } from "@/routes/_authed/settings/team/permissions.describe";
import { editRoute } from "./route-sandbox";

/*
 * `route-sandbox.test.ts` 的夹具，不单独跑：它另起一个 bun 进程，先跑本文件、再跑 `route-sandbox-reads.fixture.tsx`。
 *
 * 本文件照测试里最常见的两种写法改真路由，用完一概不还原：模块顶层把团队规则描述页挂到自己的根上、去掉它的守卫
 * （`permissions-describe.test.tsx` 的写法），测试里把连接与技能话题页挂到自己的根上（`i18n-dom-scan.test.tsx`
 * 的写法），再各建一个路由器，让 `init` 把派生状态也算成小根上的样子。生成的路由树先加载：同一分片里总有更早的
 * 文件加载过它，改动落在接好线的路由上，这才是会坏事的那种顺序。
 */

const root = createRootRoute();

const describePage = editRoute(DescribeRoute, {
  id: "/settings/team/permissions/describe",
  path: "/settings/team/permissions/describe",
  getParentRoute: () => root,
  beforeLoad: undefined,
} as never);

test("模块顶层改过的路由在本文件里一直是改过的样子", () => {
  createRouter({
    routeTree: root.addChildren([describePage]),
    history: createMemoryHistory({
      initialEntries: ["/settings/team/permissions/describe"],
    }),
  });
  expect(DescribeRoute.options.beforeLoad).toBeUndefined();
  expect(DescribeRoute.options.getParentRoute?.()).toBe(root as never);
});

test("测试里改过的路由在这条测试里是改过的样子", () => {
  const connections = editRoute(ConnectionsRoute, {
    id: "/settings/connections",
    path: "/settings/connections",
    getParentRoute: () => root,
  } as never);
  createRouter({
    routeTree: root.addChildren([connections, describePage]),
    history: createMemoryHistory({ initialEntries: ["/settings/connections"] }),
  });
  expect(ConnectionsRoute.options.getParentRoute?.()).toBe(root as never);
  expect(DescribeRoute.options.beforeLoad).toBeUndefined();
});
