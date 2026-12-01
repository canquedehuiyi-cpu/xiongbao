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
import type { ComponentType } from "react";
import { TeamSkillsSection } from "@/components/settings/team/team-skills-section";
import { EditSkill } from "@/components/skills/edit-skill";
import { type PluginsPage, pluginKeys } from "@/lib/plugins/queries";
import { Route as SkillsTabRoute } from "@/routes/_authed/settings/connections/skills/index";
import { editRoute } from "./route-sandbox";

/**
 * The three places skills are listed or opened, when `GET /api/plugins` fails.
 *
 * Each read `data?.skills ?? []` once `isPending` was false, and `isPending` goes false on a failed
 * fetch exactly as it does on a successful one: a request that never came back was drawn as "You
 * don't have any skills yet.", "No skills yet." and "That skill no longer exists", to people who
 * may have written a dozen. `agent-roster-error.test.tsx` is the same mistake on the agent screens.
 *
 * Only the plugins read fails here; who is signed in and the roster answer.
 *
 * THE HARNESS IS THIS REPOSITORY'S, as in `agent-roster-error.test.tsx` and
 * `boundaries-read-failure.test.tsx`: `GlobalRegistrator` in `beforeAll`/`afterAll`, `cleanup` in
 * `afterEach`, queries off `render()`'s own return, a `QueryClient` with `retry: false`, and the
 * exported `Route` singleton captured and restored around its `.update()`.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const path = String(input).split("?")[0];
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      if (path === "/api/me") {
        return json({
          user: {
            id: "user-1",
            email: "person@example.com",
            role: "admin",
            onboarding: null,
          },
        });
      }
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

/** A client already holding a plugins page with no skills in it: the honest empty answer. */
function answeredEmpty() {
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

async function waitForFailedRead(client: QueryClient) {
  await waitFor(() => {
    expect(client.getQueryState(pluginKeys.page())?.status).toBe("error");
  });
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

const pristineSkillsRouteState = captureRouteState(SkillsTabRoute);
let skillsRouteSnapshot: Record<string, unknown>;

beforeEach(() => {
  skillsRouteSnapshot = captureRouteState(pristineSkillsRouteState);
});

afterEach(() => {
  restoreRouteState(SkillsTabRoute, skillsRouteSnapshot);
});

/**
 * 设置 › 连接与技能 › 技能 (`/settings/connections/skills`, which 能力 › 技能, the standalone `/skills`
 * page and 能力与资源's 技能 tab were archived into), at the id its `Route.useSearch()` reads:
 * `/_authed/settings/connections/skills/`.
 */
function renderSkills(client: QueryClient) {
  const rootRoute = createRootRoute({ component: Outlet });
  const authedRoute = createRoute({
    id: "/_authed",
    getParentRoute: () => rootRoute,
    component: Outlet,
  });
  const settingsRoute = createRoute({
    path: "/settings",
    getParentRoute: () => authedRoute,
    component: Outlet,
  });
  const skills = editRoute(
    SkillsTabRoute as unknown as { update: (options: unknown) => unknown },
    {
      id: "/connections/skills/",
      path: "/connections/skills/",
      getParentRoute: () => settingsRoute,
    },
  );
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([settingsRoute.addChildren([skills as never])]),
  ]);
  const router = createRouter({
    routeTree: tree,
    history: createMemoryHistory({
      initialEntries: ["/settings/connections/skills"],
    }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** A component that reads no route of its own, drawn under a root route for `Link`/`useNavigate`. */
function renderAlone(client: QueryClient, Component: ComponentType) {
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: createRootRoute({ component: () => <Component /> }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

/** The skills screen's own alert (it offers 重试); 团队的技能 below says its own sentence too. */
async function screenAlert(view: ReturnType<typeof render>) {
  const alerts = await view.findAllByRole("alert");
  const alert = alerts.find((one) => one.textContent?.includes("读不到技能"));
  if (!alert) throw new Error("技能那一屏没有说读不到");
  return alert;
}

test("a person's skills page says the skills failed to load, not that they have none", async () => {
  const client = failingQueryClient();
  const view = renderSkills(client);
  await waitForFailedRead(client);

  const alert = await screenAlert(view);
  expect(alert.textContent).toContain("读不到技能");
  expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
  expect(view.queryByText("你还没有写过技能。")).toBeNull();
  expect(view.queryByText("团队还没有管理员写的技能。")).toBeNull();
  // 只说一次：团队的技能一节读同一个查询，不再另说一遍、也不画「还没有技能。」。
  expect(await view.findAllByRole("alert")).toHaveLength(1);
  expect(view.queryByText("还没有技能。")).toBeNull();
});

test("a person with genuinely no skills is still told so", async () => {
  const client = answeredEmpty();
  const view = renderSkills(client);
  await waitForFailedRead(client);

  // The answer already held stays on screen; the refetch that failed after it is said above it,
  // rather than replacing it.
  expect(await view.findByText("你还没有写过技能。")).toBeTruthy();
  expect(view.getByText("团队还没有管理员写的技能。")).toBeTruthy();
  expect((await screenAlert(view)).textContent).toContain("读不到技能");
});

test("团队的技能 stays quiet when the skills fail to load: the screen above already said so", async () => {
  const client = failingQueryClient();
  const view = renderAlone(client, TeamSkillsSection);
  await waitForFailedRead(client);

  // 节本身画出来了（管理员受众），只是读不到时不说第二遍，也不说「没有」。
  expect(await view.findByRole("heading", { name: "团队的技能" })).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
  expect(view.queryByText("还没有技能。")).toBeNull();
});

test("a deployment with genuinely no skills still says so in 团队的技能", async () => {
  const client = answeredEmpty();
  const view = renderAlone(client, TeamSkillsSection);
  await waitForFailedRead(client);

  expect(await view.findByText("还没有技能。")).toBeTruthy();
  expect(view.queryByRole("alert")).toBeNull();
});

test("opening a skill to edit says it failed to load, not that it no longer exists", async () => {
  const client = failingQueryClient();
  const view = renderAlone(client, () => <EditSkill slug="triage" />);
  await waitForFailedRead(client);

  expect(await view.findByText("读不到这个技能。")).toBeTruthy();
  expect(view.queryByText("这个技能已经不存在了，或者不归你编辑。")).toBeNull();
});
