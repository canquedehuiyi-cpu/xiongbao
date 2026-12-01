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
import { cleanup, render, waitFor, within } from "@testing-library/react";
import { TeamAppsSection } from "@/components/settings/team/team-apps-section";
import { authKeys } from "@/lib/auth/queries";
import type {
  PluginConnection,
  PluginServer,
  PluginsPage,
} from "@/lib/plugins/queries";
import {
  Route as AdminAppRoute,
  Route as ConnectedAccountRoute,
} from "@/routes/_authed/settings/connections/apps/$key";
import { Route as ConnectedAccountsRoute } from "@/routes/_authed/settings/connections/apps/index";
import { editRoute } from "./route-sandbox";

/**
 * A curated connector whose row id is not its catalogue key.
 *
 * Since G01-E the deployment's row for a catalogue entry is the team's `team:<catalogue key>`, while
 * the catalogue, the route param and every grant ref still name the bare key. The server resolves
 * either, but the screens matched a server by `server.id` against the key, so on a real deployment an
 * added Baidu Netdisk showed twice on the plugin list (connected, and still "not added" under
 * discover), its admin page drew the deployment switch off and a bearer-token row in place of the
 * OAuth client — leaving nobody able to register one — and the connected-accounts page never listed
 * it for anybody to connect.
 *
 * THE HARNESS IS THIS REPOSITORY'S, as in `plugin-read-failure.test.tsx`: `GlobalRegistrator`,
 * `cleanup`, a `QueryClient` with `retry: false`, each exported `Route` captured and restored around
 * its `.update()`, and `fetch` replaced so no request leaves the process.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

const KEY = "baidu-netdisk";
const ROW_ID = `team:${KEY}`;

const server: PluginServer = {
  id: ROW_ID,
  title: "百度网盘",
  logo: null,
  vendor: "pan.baidu.com",
  url: "https://pan.baidu.com/mcp",
  summary: "读取你网盘里的文件。",
  docsUrl: "",
  provenance: "first-party",
  hasCredential: false,
  toolsRefreshedAt: null,
  lastError: null,
  addedBy: "admin@example.com",
  dynamicClient: false,
  adminConnectOnly: false,
  authScheme: null,
  tools: [
    {
      serverId: ROW_ID,
      name: "list_files",
      description: "",
      inputSchema: {},
      // A grant ref names the app by its catalogue key, not the row id.
      ref: `${KEY}/list_files`,
      effect: "read",
      destructive: false,
      grantedTo: [],
    },
  ],
  withdrawn: [],
};

const page: PluginsPage = {
  catalogue: [
    {
      key: KEY,
      title: "百度网盘",
      vendor: "pan.baidu.com",
      summary: "读取你网盘里的文件。",
      docsUrl: "",
      auth: "user-oauth",
      perInstance: false,
    },
  ],
  servers: [server],
  skills: [],
  botsMayCallBack: true,
  redirectUri: null,
  composioConfigured: false,
};

/** A person's connection row, which carries the ROW id, as `connectionsFor` reads it. */
const connectionRow: PluginConnection = {
  serverId: ROW_ID,
  scope: "basic netdisk",
  connectedAt: "2026-11-01T00:00:00.000Z",
};

let connections: PluginConnection[] = [];
const originalFetch = global.fetch;

beforeEach(() => {
  connections = [];
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const path = String(input).split("?")[0];
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      if (path === "/api/plugins") return json(page);
      if (path === "/api/plugins/connections") {
        return json({ connections, redirectUri: null });
      }
      if (path === "/api/agents") return json({ agents: [] });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
});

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

const routes = [AdminAppRoute, ConnectedAccountRoute, ConnectedAccountsRoute];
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

function mount(router: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // 团队的应用只画给团队版管理员（能力接口没答，按团队版）。
  client.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    email: "admin@example.com",
    role: "admin",
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/**
 * 团队的应用（原来的 `/admin/plugins/`，Task 21 并进连接子页）挂在 `/settings/connections/apps/` 上，旁边是
 * 应用页 `/settings/connections/apps/$key`（Task 22 与管理员插件页合成一页），在它的 hooks 读的 id 上。
 */
function renderAdmin(at: string) {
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
  const list = createRoute({
    path: "/apps/",
    getParentRoute: () => adminRoute,
    component: TeamAppsSection,
  });
  const app = editRoute(AdminAppRoute as unknown as Updatable, {
    id: "/apps/$key",
    path: "/apps/$key",
    getParentRoute: () => adminRoute,
  });
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([
      adminRoute.addChildren([list as never, app as never]),
    ]),
  ]);
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  return mount(router);
}

/** 连接子页和它下面的应用页，挂在它们的 hooks 读的 id 上（Task 21、22）。 */
function renderSettings(at: string) {
  const rootRoute = createRootRoute({ component: Outlet });
  const authedRoute = createRoute({
    id: "/_authed",
    getParentRoute: () => rootRoute,
    component: Outlet,
  });
  // 连接子页与应用页都在设置下（Task 21、22），id 与真实路由树里的同一个。
  const settingsRoute = createRoute({
    path: "/settings",
    getParentRoute: () => authedRoute,
    component: Outlet,
  });
  const list = editRoute(ConnectedAccountsRoute as unknown as Updatable, {
    id: "/connections/apps/",
    path: "/connections/apps/",
    getParentRoute: () => settingsRoute,
  });
  const account = editRoute(ConnectedAccountRoute as unknown as Updatable, {
    id: "/connections/apps/$key",
    path: "/connections/apps/$key",
    getParentRoute: () => settingsRoute,
  });
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([
      settingsRoute.addChildren([list as never, account as never]),
    ]),
  ]);
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  return mount(router);
}

test("an added curated connector is listed once, as connected, and links by its catalogue key", async () => {
  const view = renderAdmin("/settings/connections/apps/");

  const rows = await view.findAllByText("百度网盘");
  expect(rows).toHaveLength(1);
  // Nothing left to discover: the one catalogue entry is the one already added.
  expect(view.getByText("目录里的应用都已为团队打开。")).toBeTruthy();
  const link = rows[0]?.closest("a");
  expect(link?.getAttribute("href")).toBe(`/settings/connections/apps/${KEY}`);
});

test("the admin page opened by catalogue key shows the connector enabled and its OAuth client", async () => {
  const view = renderAdmin(`/settings/connections/apps/${KEY}`);

  const toggle = await view.findByRole("switch", {
    name: "为这个部署启用 百度网盘",
  });
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(view.getByText("OAuth 客户端")).toBeTruthy();
  expect(view.queryByText("访问密钥")).toBeNull();
});

test("the admin page opened by row id still finds the catalogue entry", async () => {
  const view = renderAdmin(
    `/settings/connections/apps/${encodeURIComponent(ROW_ID)}`,
  );

  expect(await view.findByText("OAuth 客户端")).toBeTruthy();
  expect(view.queryByText("访问密钥")).toBeNull();
  const toggle = view.getByRole("switch", { name: "为这个部署启用 百度网盘" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

test("connected accounts lists the connector for a person to connect", async () => {
  const view = renderSettings("/settings/connections/apps");

  const tile = await view.findByTestId(`account-${KEY}`);
  expect(tile.closest("a")?.getAttribute("href")).toBe(
    `/settings/connections/apps/${KEY}`,
  );
  // Listed once among your accounts, and not yet connected: the tile says so beside its Connect.
  // （M5b 起同一页下方还有「员工可用的连接器」一区，也会列出它；这里只数你的账号那一列。）
  expect(
    view
      .getAllByText("百度网盘")
      .filter((name) => name.closest('[data-testid^="account-"]')),
  ).toHaveLength(1);
  expect(within(tile).getByText("未连接")).toBeTruthy();
});

test("connected accounts reads the person's connection off the row id", async () => {
  connections = [connectionRow];
  const view = renderSettings("/settings/connections/apps");

  const tile = await view.findByTestId(`account-${KEY}`);
  expect(within(tile).getByText("已连接")).toBeTruthy();
  expect(within(tile).queryByText("未连接")).toBeNull();
});

test("the connected-account page finds the enabled connector by catalogue key", async () => {
  const view = renderSettings(`/settings/connections/apps/${KEY}`);

  expect(
    await view.findByText(
      "没有员工能以你的身份使用它。连接时会带你到 pan.baidu.com 那边授权。",
    ),
  ).toBeTruthy();
  expect(view.queryByText("暂时还不能用。管理员要先打开它。")).toBeNull();
});

test("the connected-account page reads the person's connection off the row id", async () => {
  connections = [connectionRow];
  const view = renderSettings(`/settings/connections/apps/${KEY}`);

  expect(await view.findByText("basic netdisk")).toBeTruthy();
  expect(view.getByText("访问权限")).toBeTruthy();
});
