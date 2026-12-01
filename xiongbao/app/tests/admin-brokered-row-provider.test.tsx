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
import { cleanup, render } from "@testing-library/react";
import type { PluginServer, PluginsPage } from "@/lib/plugins/queries";
import { Route as AdminPluginRoute } from "@/routes/_authed/settings/connections/apps/$key";
import { editRoute } from "./route-sandbox";

/**
 * The app page's brokered row, read by a team admin, on a deployment with no Composio key (spec D11):
 * the sentence is pinned as an exact string. 应用页与管理员插件页合成一页（Task 22）以后，管理员在应用页
 * 上方自己的账号那一行读到的仍是这一句（点名要设置的变量），而不是成员读到的「请联系管理员」。
 *
 * 熊宝版只有 Composio 一个中转，也没有共享账号，所以按 Arcade、共享账号行和只能共享的应用写的用例不收。
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await GlobalRegistrator.unregister();
});

const APP = "gmail";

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
const pristine = captureRouteState(AdminPluginRoute);
let snapshot: Record<string, unknown>;
beforeEach(() => {
  snapshot = captureRouteState(pristine);
});
afterEach(() => {
  restoreRouteState(AdminPluginRoute, snapshot);
});

function server(): PluginServer {
  return {
    authScheme: "OAUTH2",
    id: APP,
    title: "Gmail",
    vendor: "Google",
    url: "https://example.invalid",
    summary: "Mail.",
    docsUrl: "",
    provenance: "composio",
    hasCredential: false,
    toolsRefreshedAt: null,
    lastError: null,
    addedBy: null,
    dynamicClient: false,
    adminConnectOnly: false,
    tools: [],
    withdrawn: [],
  };
}

function install(setup: { configured: boolean }) {
  const page: PluginsPage = {
    catalogue: [],
    servers: [server()],
    skills: [],
    botsMayCallBack: true,
    redirectUri: null,
    composioConfigured: setup.configured,
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
      status,
    });
  global.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input).split("?")[0] ?? "";
    if (path === "/api/plugins") return json(page);
    if (path.startsWith("/api/plugins/connections"))
      return json({ connections: [], redirectUri: null });
    if (path.startsWith("/api/agents")) return json([]);
    // 合成后的应用页按团队版管理员读：管理员看到的是部署该设置什么，而不是「请联系管理员」。
    if (path === "/api/me")
      return json({
        user: {
          id: "u-admin",
          name: "管理员",
          email: "admin@example.com",
          role: "admin",
          onboarding: null,
        },
      });
    if (path === "/api/capabilities") return json({ edition: "team" });
    return json({ error: "unexpected" }, 404);
  }) as typeof fetch;
}

function renderScreen() {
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
  const indexRoute = createRoute({
    path: "/apps/",
    getParentRoute: () => adminRoute,
    component: () => null,
  });
  const wired = editRoute(
    AdminPluginRoute as unknown as {
      update: (options: unknown) => typeof AdminPluginRoute;
    },
    {
      id: "/apps/$key",
      path: "/apps/$key",
      getParentRoute: () => adminRoute,
    },
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      authedRoute.addChildren([adminRoute.addChildren([indexRoute, wired])]),
    ]),
    history: createMemoryHistory({
      initialEntries: [`/settings/connections/apps/${APP}`],
    }),
  });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

const COMPOSIO_KEY_MISSING =
  "请在这个部署上设置 COMPOSIO_API_KEY。没有它就连不到中转服务，所以这个账号在这里既连不上也断不开。应用仍保持启用，它工具上的授权也都还在。";

test("on a Composio deployment with no key a team admin's brokered row on the app page renders its sentence verbatim", async () => {
  install({ configured: false });
  const view = renderScreen();
  expect((await view.findByText(COMPOSIO_KEY_MISSING)).textContent).toBe(
    COMPOSIO_KEY_MISSING,
  );
});
