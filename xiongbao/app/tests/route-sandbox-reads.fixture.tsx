import { beforeAll, describe, expect, test } from "bun:test";
import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { routeTree } from "@/routeTree.gen";
import { Route as SettingsRoute } from "@/routes/_authed/settings/route";
import { Route as ConnectionsRoute } from "@/routes/_authed/settings/connections/index";
import { Route as NotificationsRoute } from "@/routes/_authed/settings/notifications";
import { Route as DescribeRoute } from "@/routes/_authed/settings/team/permissions.describe";
import { editRoute } from "./route-sandbox";
import { Unwired } from "./route-sandbox-unwired.fixture";

/*
 * `route-sandbox.test.ts` 的夹具，不单独跑：同一进程里排在 `route-sandbox-edits.fixture.tsx` 之后。那个文件改过
 * 几条真路由、没有还原；这里拿生成的路由树建路由器，都得是生成文件接的样子，守卫也还在。
 *
 * 先在**模块顶层**就建一个（`router.test.ts` 经 `src/router` 就是这样）：这时本文件的钩子一个都还没跑，看到的是
 * 前一个文件跑完时还原的结果。`init` 在这里就把 id、父路由算进路由器，之后再还原也补不回这个路由器，所以只能
 * 在这里把看到的记下来，留给测试去比。
 */

const early = createRouter({
  routeTree,
  context: {} as never,
  history: createMemoryHistory({ initialEntries: ["/settings/notifications"] }),
});
const seenAtModuleTop = {
  notifications:
    early.routesById["/_authed/settings/notifications"] ===
    (NotificationsRoute as never),
  notificationsParent:
    NotificationsRoute.options.getParentRoute?.() === SettingsRoute,
  describe:
    early.routesById["/_authed/settings/team/permissions/describe"] ===
    (DescribeRoute as never),
  describeGuard: typeof DescribeRoute.options.beforeLoad,
  unwiredChildren: Unwired.children,
  unwiredStaticData: Unwired.options.staticData,
};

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
  expect(NotificationsRoute.options.getParentRoute?.()).toBe(SettingsRoute);
});

test("模块顶层建路由器时，前一个文件模块顶层改的路由已经还原", () => {
  const { unwiredChildren, unwiredStaticData, ...wired } = seenAtModuleTop;
  expect(wired).toEqual({
    notifications: true,
    notificationsParent: true,
    describe: true,
    describeGuard: "function",
  });
  // Asserted one by one: toEqual reads an expected `undefined` the same as a missing key.
  expect(unwiredChildren).toBeUndefined();
  expect(unwiredStaticData).toBeUndefined();
});

test("还没接线的路由：前一个文件测试里挂的子路由不在，测试外的改动也还原了", () => {
  expect(Unwired.children).toBeUndefined();
  expect(Unwired.options.staticData).toBeUndefined();
});

/*
 * 本文件在此之前没有测试外的改动，`beforeAll` 里这一次就是头一回：沙箱这时注册的 `afterAll` 会被 bun 1.4.4 在这个
 * `beforeAll` 一结束就跑掉。它不能当成「文件跑完」去还原，否则下面的测试就看不到 `beforeAll` 里的改动了。
 */
describe("beforeAll 里改的", () => {
  beforeAll(() => {
    editRoute(DescribeRoute, { staticData: { fromBeforeAll: true } } as never);
  });

  test("本文件的测试里一直看得到", () => {
    expect(DescribeRoute.options.staticData).toEqual({ fromBeforeAll: true });
  });
});
