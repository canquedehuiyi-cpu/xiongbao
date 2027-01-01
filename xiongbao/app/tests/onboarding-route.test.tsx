import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { queryClient } from "@/query-client";
import type { RouterContext } from "@/router-context";
import { Route as AuthedRoute } from "@/routes/_authed";
import { Route as OnboardingRoute } from "@/routes/_authed/onboarding";
import { editRoute } from "./route-sandbox";
import { settleReactWork } from "./settle-react-work";

/**
 * The first run asks one thing at most: a name, and only of somebody whose account has none. Anyone
 * else goes straight to where they were going. The step can be skipped, and either way out ends on
 * the page the person was opening when the gate sent them here (`?next=`).
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost:3010" }));
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
let completed: boolean;
let completeFail: boolean;
let named: string | null;
const defaults = queryClient.getDefaultOptions();

beforeEach(() => {
  // Another file's screens may have cached the signed-in person in the app's one query client.
  queryClient.clear();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: false },
    mutations: { ...defaults.mutations, retry: false },
  });
  completed = false;
  completeFail = false;
  named = null;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      if (path === "/api/me")
        return Response.json({
          user: {
            id: "person-1",
            email: "maya@example.com",
            name: named ?? "maya@example.com",
            needsName: named === null,
            role: "admin",
            onboarding: {
              step: 0,
              completedAt: completed ? "2026-10-23T00:00:00Z" : null,
            },
          },
        });
      if (path === "/api/me/profile" && method === "PATCH") {
        named = (JSON.parse(String(init?.body)) as { name: string }).name;
        return Response.json({ profile: { name: named, needsName: false } });
      }
      if (path === "/api/me/onboarding" && method === "POST") {
        expect(JSON.parse(String(init?.body))).toEqual({ completed: true });
        if (completeFail)
          return Response.json({ error: "down" }, { status: 503 });
        completed = true;
        return Response.json({
          onboarding: { step: 0, completedAt: "2026-10-23T00:00:00Z" },
        });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  queryClient.clear();
  queryClient.setDefaultOptions(defaults);
});

function open(path: string) {
  const rootRoute = createRootRouteWithContext<RouterContext>()({
    component: Outlet,
  });
  // The real gate, so where it sends somebody and what it takes along are checked with the page.
  const authedRoute = createRoute({
    id: "/_authed",
    getParentRoute: () => rootRoute,
    beforeLoad: AuthedRoute.options.beforeLoad as unknown as () => void,
    component: Outlet,
  });
  const page = (path: string, words: string) =>
    createRoute({
      path,
      getParentRoute: () => authedRoute,
      component: () => <p>{words}</p>,
    });
  const wired = editRoute(
    OnboardingRoute as unknown as {
      update: (options: unknown) => typeof OnboardingRoute;
    },
    {
      id: "/onboarding",
      path: "/onboarding",
      getParentRoute: () => authedRoute,
    },
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      authedRoute.addChildren([
        page("/", "Home"),
        page("/channel/$channelId", "Conversation"),
        wired,
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return Object.assign(view, { router });
}

const NAME = "我们该怎么称呼你？";
const opens = (view: ReturnType<typeof open>, words: string) =>
  waitFor(() => expect(view.getByText(words)).toBeTruthy(), { timeout: 3000 });

test("somebody whose name is known never sees it: signing in opens the app", async () => {
  named = "Maya";
  const view = open("/");

  await opens(view, "Home");
  expect(view.router.state.location.pathname).toBe("/");
  expect(completed).toBe(false);
});

test("a link opened by somebody with a name opens that page", async () => {
  named = "Maya";
  const view = open("/channel/c1?m=5");

  await opens(view, "Conversation");
});

test("somebody without a name is asked for it, and nothing else, before the page they were opening", async () => {
  const view = open("/channel/c1?m=5");

  expect(await view.findByRole("heading", { name: NAME })).toBeTruthy();
  expect(view.router.state.location.pathname).toBe("/onboarding");
  // One question: no list of steps, no permission switch.
  expect(view.container.querySelector("[data-onboarding-steps]")).toBeNull();
  expect(view.queryByRole("switch")).toBeNull();

  await userEvent.setup({ document }).type(view.getByLabelText("名字"), "Maya");
  fireEvent.click(view.getByRole("button", { name: "开始使用" }));

  await waitFor(() =>
    expect(
      view.container.querySelector(
        '[data-onboarding-finish] [data-state="done"]',
      ),
    ).not.toBeNull(),
  );
  expect(named).toBe("Maya");
  expect(completed).toBe(true);
  expect(
    view.getByRole("button", { name: "好了" }).hasAttribute("data-done"),
  ).toBe(true);
  await opens(view, "Conversation");
  expect(view.router.state.location.pathname).toBe("/channel/c1");
  expect(view.router.state.location.search).toEqual({ m: 5 } as never);
  // Back never returns to a question already answered.
  expect(view.router.history.canGoBack()).toBe(false);
});

test("the name can be left for later, and is not asked for again", async () => {
  const view = open("/");
  await view.findByRole("heading", { name: NAME });

  fireEvent.click(view.getByRole("button", { name: "以后再说" }));

  await opens(view, "Home");
  expect(named).toBeNull();
  expect(completed).toBe(true);
});

test("a skip that could not be saved says so once, stays, and can be pressed again", async () => {
  completeFail = true;
  const view = open("/");
  await view.findByRole("heading", { name: NAME });

  fireEvent.click(view.getByRole("button", { name: "以后再说" }));
  expect((await view.findByRole("alert")).textContent).toBe("down");
  expect(view.queryByText("Home")).toBeNull();

  completeFail = false;
  fireEvent.click(view.getByRole("button", { name: "以后再说" }));
  await opens(view, "Home");
});

test("synchronous double-click on 以后再说 sends onboarding completion once and still allows retry after failure", async () => {
  let posts = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/me/onboarding" && init?.method === "POST") {
        posts += 1;
      }
      return previousFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  completeFail = true;
  const view = open("/");
  await view.findByRole("heading", { name: NAME });
  const skip = view.getByRole("button", { name: "以后再说" });
  fireEvent.click(skip);
  fireEvent.click(skip);
  expect((await view.findByRole("alert")).textContent).toBe("down");
  expect(posts).toBe(1);

  completeFail = false;
  fireEvent.click(skip);
  fireEvent.click(skip);
  await opens(view, "Home");
  expect(posts).toBe(2);
});

test("a completion that fails after saving the name is said once, under the field", async () => {
  completeFail = true;
  const view = open("/");
  await view.findByRole("heading", { name: NAME });

  await userEvent.setup({ document }).type(view.getByLabelText("名字"), "Maya");
  fireEvent.click(view.getByRole("button", { name: "开始使用" }));

  expect((await view.findAllByRole("alert")).map((a) => a.textContent)).toEqual(
    ["down"],
  );
});

test("a return address on another site, or back to this page, is ignored", async () => {
  for (const next of [
    "https://evil.example/",
    "//evil.example",
    "/onboarding?next=%2Fonboarding",
  ]) {
    const view = open(`/onboarding?next=${encodeURIComponent(next)}`);
    await view.findByRole("heading", { name: NAME });
    expect(
      (view.router.state.location.search as { next?: string }).next,
    ).toBeUndefined();
    cleanup();
    queryClient.clear();
  }
});

test("an old address with a step still opens the one question", async () => {
  const view = open("/onboarding?step=sources");

  expect(await view.findByRole("heading", { name: NAME })).toBeTruthy();
});

test("somebody who has finished, or whose name is known, is sent on from the page itself", async () => {
  named = "Maya";
  const view = open("/onboarding?next=%2Fchannel%2Fc1");

  await opens(view, "Conversation");
});
