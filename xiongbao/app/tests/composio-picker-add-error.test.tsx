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
import userEvent from "@testing-library/user-event";
import { authKeys } from "@/lib/auth/queries";
import { Route as ComposioRoute } from "@/routes/_authed/settings/connections/apps/browse.composio";
import { settleReactWork } from "./settle-react-work";
import { editRoute } from "./route-sandbox";

/**
 * WHAT A FAILED ADD SAYS WHEN A SECOND ADD IS PRESSED BEFORE THE FIRST ONE ANSWERS.
 *
 * ONE MUTATION OBSERVER SERVES EVERY ROW on this screen — the list is a few hundred apps and a
 * `useMutation` per row would be a few hundred observers — and the screen reads that observer for
 * everything: `enable.isPending` and `enable.variables` to decide which row says "Adding…", and
 * `enable.error` for the banner. The first two are correct; the third is not, and for the same
 * reason the first two work. React Query's `MutationObserver.mutate` does
 * `this.#currentMutation?.removeObserver(this)` and rebuilds, so every field on the observer
 * describes ONLY the most recent press.
 *
 * SO A SECOND ADD SILENTLY DISCARDED THE FIRST APP'S REFUSAL. An administrator pressing Add on
 * Slack and then, a beat later, on Gmail watched Slack's row revert from "Adding…" to "Add" with
 * its request still in flight — and when Slack came back 409, or 503, or carrying Composio's own
 * sentence about a bad key, the banner never showed it, because `enable.error` was Gmail's and
 * Gmail's was null. What was left was a row saying "Add" and no record that anything had failed.
 *
 * THE FIX IS THE SHAPE THE SIBLING GRANT SCREEN ALREADY USES (`$key_.bots.$agentId.tsx:98`): the
 * mutation-level `options.onError` still fires after `removeObserver`, so the sentence is kept in
 * the screen's own state rather than read back off an observer that has moved on.
 *
 * THE HARNESS IS THIS REPOSITORY'S, from `agent-roster-error.test.tsx`: `GlobalRegistrator` in
 * `beforeAll`/`afterAll`, `cleanup` in `afterEach`, queries off `render()`'s own return, and a
 * `QueryClient` with `retry: false`. The `fetch` here is a small stateful stub rather than one
 * canned response, because the whole property is a SEQUENCE — a slow failure overtaken by a fast
 * success — and a stub that answered both presses identically could not express it.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(async () => {
  // Unmount while this file still owns its DOM and fetch stub, then drain React's scheduled effects.
  cleanup();
  await queryClient?.cancelQueries();
  queryClient?.clear();
  await settleReactWork();
});
afterAll(() => GlobalRegistrator.unregister());

const originalFetch = global.fetch;
let queryClient: QueryClient | undefined;
afterEach(() => {
  global.fetch = originalFetch;
});

const SLACK_REFUSAL = "Composio would not take this deployment's key.";

/** Releases whatever the Slack add is waiting on. Set by the stub, called by the test. */
let releaseSlack: () => void = () => undefined;
/** How many times the directory itself was read: every read is counted against the day's browse quota. */
let directoryReads = 0;

beforeEach(() => {
  directoryReads = 0;
  const slackWaits = new Promise<void>((resolve) => {
    releaseSlack = resolve;
  });

  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requested = typeof input === "string" ? input : String(input);
    const path = requested.split("?")[0] ?? requested;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (path === "/api/plugins/composio/apps" && init?.method === "POST") {
      const slug = (JSON.parse(String(init.body)) as { slug: string }).slug;
      if (slug === "slack") {
        // HELD, so the second press genuinely overtakes the first rather than following it. This is
        // the window the defect lives in and the only way a test can stand inside it.
        await slackWaits;
        return json({ error: SLACK_REFUSAL }, 409);
      }
      // The route's own answer: the row it made.
      return json({ server: { id: `composio-${slug}` } }, 201);
    }
    if (path === "/api/plugins/composio/apps") {
      directoryReads += 1;
      return json({
        apps: [
          {
            slug: "slack",
            name: "Slack",
            description: "Messages, channels and files.",
            logo: null,
            categories: [],
            actionCount: 167,
            // What the server sends on every row; Slack and Gmail are both sign-in apps.
            connection: { kind: "consent" },
            enabled: false,
          },
          {
            slug: "gmail",
            name: "Gmail",
            description: "Mail, threads and labels.",
            logo: null,
            categories: [],
            actionCount: 42,
            // What the server sends on every row; Slack and Gmail are both sign-in apps.
            connection: { kind: "consent" },
            enabled: false,
          },
        ],
      });
    }
    // Everything else this screen's invalidation touches.
    return json({ servers: [], catalogue: [], composioConfigured: true });
  }) as unknown as typeof fetch;
});

function renderPicker() {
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
  const wired = editRoute(
    ComposioRoute as unknown as {
      update: (options: unknown) => typeof ComposioRoute;
    },
    {
      id: "/apps/browse/composio",
      path: "/apps/browse/composio",
      getParentRoute: () => adminRoute,
    },
  );
  const tree = rootRoute.addChildren([
    authedRoute.addChildren([adminRoute.addChildren([pluginsRoute, wired])]),
  ]);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // 目录页只给个人版和团队版管理员（守卫读当前用户）：以管理员打开。
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "admin-1",
    email: "admin@example.com",
    name: "Admin",
    role: "admin",
    onboarding: null,
  });
  const router = createRouter({
    routeTree: tree,
    context: { queryClient },
    history: createMemoryHistory({
      initialEntries: ["/settings/connections/apps/browse/composio"],
    }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("an add that fails while a second one is pressed still says what went wrong", async () => {
  const view = renderPicker();

  // Both rows, in the order the screen sorts them: Gmail then Slack.
  // `directory-…`：两个目录页（Composio、Arcade）合成共用的那一页以后，测试 id 只说是目录页（Task 22）。
  const slackRow = await view.findByTestId("directory-slack");
  const gmailRow = await view.findByTestId("directory-gmail");

  // The press that will fail, held open by the stub.
  await userEvent.click(
    await within(slackRow).findByRole("button", { name: "添加" }),
  );
  // And the press that overtakes it, which rebuilds the shared observer under the first one.
  await userEvent.click(
    await within(gmailRow).findByRole("button", { name: "添加" }),
  );

  /*
   * AND SLACK'S ROW IS STILL "ADDING…", which is the other half of the same defect. Read off the
   * observer, `enable.variables` names Gmail by now, so Slack's row put itself back to "Add" with
   * its request still open — an invitation to press it again, which asks the server to enable an app
   * it is already enabling.
   */
  expect(
    within(slackRow)
      .getByRole("button", { name: "正在添加…" })
      .hasAttribute("disabled"),
  ).toBe(true);

  // Now let Slack's request answer, long after the observer stopped describing it.
  releaseSlack();

  await waitFor(() => {
    expect(view.getByRole("alert").textContent).toContain(SLACK_REFUSAL);
  });

  // And the row drains on the refusal exactly as it would on a success, so a retry is possible.
  await waitFor(() => {
    expect(within(slackRow).getByRole("button", { name: "添加" })).toBeTruthy();
  });
});

/*
 * 每读一次目录，服务器就记一次看的人当天的浏览额度（own-apps 规格 §5.5）。添加以后插件查询要重读，目录不用：
 * 行的状态读的是插件页和连接。目录挂在插件查询的前缀下时，每按一次「添加」都重下整个目录、多扣一次额度。
 */
test("adding an app does not read the directory again", async () => {
  releaseSlack();
  const view = renderPicker();
  const gmailRow = await view.findByTestId("directory-gmail");
  expect(directoryReads).toBe(1);

  await userEvent.click(
    await within(gmailRow).findByRole("button", { name: "添加" }),
  );
  // 加上以后这一行不再是「添加」：缓存里的那一格改成已添加，没有再下一次目录。
  await waitFor(() => {
    expect(within(gmailRow).queryByRole("button", { name: "添加" })).toBeNull();
  });
  await settleReactWork();
  expect(directoryReads).toBe(1);
});
