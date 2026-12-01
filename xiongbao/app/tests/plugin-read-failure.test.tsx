import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import { authKeys } from "@/lib/auth/queries";
import { type PluginsPage, pluginKeys } from "@/lib/plugins/queries";
import {
  Route as AdminAppRoute,
  Route as ConnectedAccountRoute,
} from "@/routes/_authed/settings/connections/apps/$key";
import { Route as AdminToolRoute } from "@/routes/_authed/settings/connections/apps/$key_.tools.$tool";
import { editRoute } from "./route-sandbox";

/**
 * A connector's own pages, when `GET /api/plugins` fails.
 *
 * Each of them decides whether the connector exists from `plugins.data`, and `isPending` goes false
 * on a failed fetch exactly as it does on a successful one, so a request that never came back fell
 * through to "there is no such connector" — about a connector that may be added and granted right
 * now. The per-Bot grant screen beside them already tells the two apart (`plugins.data && !server`,
 * see `bot-app-grants-screen.test.tsx`); these are the three pages that did not.
 *
 * Only the plugins read fails here. The connections and roster reads answer, so each case is about
 * that one read and nothing else on the page.
 *
 * THE HARNESS IS THIS REPOSITORY'S, as in `bot-app-grants-screen.test.tsx` and
 * `brokered-account-row.test.tsx`: `GlobalRegistrator` in `beforeAll`/`afterAll`, `cleanup` in
 * `afterEach`, queries off `render()`'s own return, a `QueryClient` with `retry: false`, and each
 * exported `Route` singleton captured and restored around its `.update()`.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

const APP_KEY = "slack";
const TOOL_NAME = "list_channels";
const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const path = String(input).split("?")[0];
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      if (path === "/api/plugins/connections") return json({ connections: [] });
      if (path === "/api/agents") return json({ agents: [] });
      // The one read under test: a 500 with no body, the shape a broken server sends.
      return new Response(null, { status: 500 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
});

/** A client the failing query settles on in one attempt, so no test waits on a retry. */
function failingQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

/** A client already holding a plugins page that genuinely lacks this connector. */
function answeredWithout() {
  const client = failingQueryClient();
  const page: PluginsPage = {
    catalogue: [],
    servers: [],
    skills: [],
    botsMayCallBack: true,
    redirectUri: null,
    composioConfigured: false,
  };
  client.setQueryData(pluginKeys.page(), page);
  return client;
}

function captureRouteState(route: object): Record<string, unknown> {
  return { ...route, options: { ...(route as { options: object }).options } };
}

function restoreRouteState(
  route: object,
  snapshot: Record<string, unknown>,
): void {
  for (const key of Object.keys(route)) {
    if (!(key in snapshot)) {
      delete (route as Record<string, unknown>)[key];
    }
  }
  Object.assign(route, snapshot);
}

const routes = [AdminAppRoute, AdminToolRoute, ConnectedAccountRoute];
const pristine = routes.map(captureRouteState);
let snapshots: Record<string, unknown>[] = [];

beforeEach(() => {
  snapshots = pristine.map(captureRouteState);
});

afterEach(() => {
  routes.forEach((route, index) => {
    restoreRouteState(route, snapshots[index] ?? {});
  });
});

type Updatable = { update: (options: unknown) => unknown };

/**
 * 应用页和工具页（Task 22 从 `/admin/plugins/*` 搬到连接子页下面），挂在它们的 `useParams` 读的 id 上，
 * 以团队版管理员打开：工具页的守卫读当前用户，应用页的团队设置一节也只给管理员。
 */
function renderAdmin(client: QueryClient, at: string) {
  client.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    email: "admin@example.com",
    name: "Admin",
    role: "admin",
    onboarding: null,
  });
  const rootRoute = createRootRoute({ component: Outlet });
  const authedRoute = createRoute({
    id: "/_authed",
    getParentRoute: () => rootRoute,
    component: Outlet,
  });
  const adminRoute = createRoute({
    path: "/settings/connections",
    getParentRoute: () => authedRoute,
    component: Outlet,
  });
  const pluginsRoute = createRoute({
    path: "/apps/",
    getParentRoute: () => adminRoute,
    component: () => null,
  });
  const app = editRoute(AdminAppRoute as unknown as Updatable, {
    id: "/apps/$key",
    path: "/apps/$key",
    getParentRoute: () => adminRoute,
  });
  const tool = editRoute(AdminToolRoute as unknown as Updatable, {
    id: "/apps/$key_/tools/$tool",
    path: "/apps/$key/tools/$tool",
    getParentRoute: () => adminRoute,
  });
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([
      adminRoute.addChildren([pluginsRoute, app as never, tool as never]),
    ]),
  ]);
  const router = createRouter({
    routeTree: tree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** 应用页（Task 22 起在 设置 › 连接与技能 › 连接 下）, at the id its `useParams` reads. */
function renderAccount(client: QueryClient) {
  const rootRoute = createRootRoute({ component: Outlet });
  const authedRoute = createRoute({
    id: "/_authed",
    getParentRoute: () => rootRoute,
    component: Outlet,
  });
  const settingsRoute = createRoute({
    path: "/settings/connections",
    getParentRoute: () => authedRoute,
    component: Outlet,
  });
  const indexRoute = createRoute({
    path: "/apps/",
    getParentRoute: () => settingsRoute,
    component: () => null,
  });
  const account = editRoute(ConnectedAccountRoute as unknown as Updatable, {
    id: "/apps/$key",
    path: "/apps/$key",
    getParentRoute: () => settingsRoute,
  });
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([
      settingsRoute.addChildren([indexRoute, account as never]),
    ]),
  ]);
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({
      initialEntries: [`/settings/connections/apps/${APP_KEY}`],
    }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

async function waitForFailedRead(client: QueryClient) {
  await waitFor(() => {
    expect(client.getQueryState(pluginKeys.page())?.status).toBe("error");
  });
}

/*
 * 应用页与管理员插件页合成一页（Task 22）：管理员读到的上半页和别人一样，读失败时说读不到，团队设置一节
 * 什么都不画（它的每一行都出自同一个读取）。
 */
test("the app page, read by an admin, says the plugin list failed, not that there is no such app", async () => {
  const client = failingQueryClient();
  const view = renderAdmin(client, `/settings/connections/apps/${APP_KEY}`);
  await waitForFailedRead(client);

  expect(
    await view.findByText(
      "读不到这个应用。请刷新页面；如果一直这样，请告诉管理员。",
    ),
  ).toBeTruthy();
  expect(view.queryByText("找不到这个应用")).toBeNull();
  expect(view.queryByText("没有可配置的。")).toBeNull();
  expect(view.container.querySelector("#team-app")).toBeNull();
});

test("a list that genuinely lacks the app still says there is no such app, to an admin too", async () => {
  const client = answeredWithout();
  // 不用 slack：没有同名应用时，slack 和 github 的应用页画的是账号关联。
  const view = renderAdmin(client, "/settings/connections/apps/tracker");
  await waitForFailedRead(client);

  expect(await view.findByText("找不到这个应用")).toBeTruthy();
  expect(view.queryByText(/读不到/)).toBeNull();
  expect(view.container.querySelector("#team-app")).toBeNull();
});

test("a tool's admin page says the plugin list failed, not that the connector is off", async () => {
  const client = failingQueryClient();
  const view = renderAdmin(
    client,
    `/settings/connections/apps/${APP_KEY}/tools/${TOOL_NAME}`,
  );
  await waitForFailedRead(client);

  expect(await view.findByText("读不到这个应用。请刷新页面。")).toBeTruthy();
  expect(view.queryByText("这个部署没有启用那个连接器。")).toBeNull();
  expect(view.queryByText("这个连接器没有提供叫这个名字的工具。")).toBeNull();
});

test("a list that genuinely lacks the connector still says it is not enabled, on the tool page", async () => {
  const client = answeredWithout();
  const view = renderAdmin(
    client,
    `/settings/connections/apps/${APP_KEY}/tools/${TOOL_NAME}`,
  );
  await waitForFailedRead(client);

  expect(await view.findByText("这个部署没有启用那个连接器。")).toBeTruthy();
  expect(view.queryByText("读不到这个应用。请刷新页面。")).toBeNull();
});

test("a connected account's page says the plugin list failed, not that it is not a service to connect", async () => {
  const client = failingQueryClient();
  const view = renderAccount(client);
  await waitForFailedRead(client);

  expect(await view.findByRole("alert")).toBeTruthy();
  expect(view.queryByText("这个应用不需要你自己连接。")).toBeNull();
});
