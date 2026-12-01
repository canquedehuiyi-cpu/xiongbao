import { expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { Route as ConnectionsRoute } from "@/routes/_authed/settings/connections/index";
import { Route as NotificationsRoute } from "@/routes/_authed/settings/notifications";
import { Route as DescribeRoute } from "@/routes/_authed/settings/team/permissions.describe";
import { editRoute } from "./route-sandbox";
import { kid, Unwired } from "./route-sandbox-unwired.fixture";

/*
 * `route-sandbox.test.ts` 的夹具，不单独跑：它另起一个 bun 进程，先跑本文件、再跑 `route-sandbox-reads.fixture.tsx`。
 *
 * 本文件照测试里最常见的两种写法改真路由，用完一概不还原：模块顶层把团队规则描述页挂到自己的根上、去掉它的守卫
 * （`permissions-describe.test.tsx` 的写法），测试里把连接与技能话题页挂到自己的根上（`i18n-dom-scan.test.tsx`
 * 的写法），再各建一个路由器，让 `init` 把派生状态也算成小根上的样子。
 *
 * 两种先后都走一遍：描述页改的时候生成的路由树还没加载（还没接线，生成文件之后才给它接线），连接页改的时候已经
 * 加载过（同一分片里总有更早的文件加载过它，改动落在接好线的路由上）。
 *
 * 另有两处，各守一个容易漏的时机：
 * - 生成树加载之后，在模块顶层把通知话题页挂到自己的根上（`channel-join-replay.test.tsx` 的写法）。后一个文件在
 *   **模块顶层**就拿真树建路由器，那时还没轮到它的任何钩子，只有本文件跑完时的还原赶得上。
 * - 一条还没接线的路由先在模块顶层改、再在测试里改，测试里给它 `addChildren` 挂子路由：两层转手函数都不能把
 *   这个子路由记进「原样」。
 */

const root = createRootRoute();

const describePage = editRoute(DescribeRoute, {
  id: "/settings/team/permissions/describe",
  path: "/settings/team/permissions/describe",
  getParentRoute: () => root,
  beforeLoad: undefined,
} as never);

editRoute(Unwired, { staticData: { fileLevel: true } });

await import("@/routeTree.gen");

editRoute(NotificationsRoute, {
  id: "/settings/notifications",
  path: "/settings/notifications",
  getParentRoute: () => root,
} as never);

test("模块顶层去掉的守卫在本文件里一直去掉着（生成文件晚到，只把 id、path、父路由接回去）", () => {
  expect(DescribeRoute.options.beforeLoad).toBeUndefined();
  expect(DescribeRoute.options.getParentRoute?.()).not.toBe(root as never);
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

test("还没接线的路由：模块顶层改过、测试里再改，测试里挂的子路由在这条测试里", () => {
  editRoute(Unwired, { staticData: { testLevel: true } });
  Unwired.addChildren([kid]);
  expect(Unwired.children).toEqual([kid]);
  expect(NotificationsRoute.options.getParentRoute?.()).toBe(root as never);
});
