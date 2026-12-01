import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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
import { AuditPage } from "@/components/manage/audit-page";
import { agentKeys } from "@/lib/agents/queries";
import { Route as WhatIfRoute } from "@/routes/_authed/settings/approvals/what-if";
import { settleReactWork } from "./settle-react-work";
import { seedTeamAdmin } from "./team-admin-client";
import answers from "./what-if.fixture.json";
import { editRoute } from "./route-sandbox";

/**
 * Admin > What would happen, and Audit's "Why?".
 *
 * The page through its real data functions, with `fetch` answering as the server answered for the
 * same XiongBao (`what-if.fixture.json`, captured through the functions the routes call). A question
 * becomes chips; Check draws each control in order, with the one that decides marked and the ones a
 * real action never reaches faded. On Audit, a row a control decided carries "Why?", which explains it
 * from the row alone.
 */

beforeAll(() => GlobalRegistrator.register());
afterEach(() => cleanup());

const originalFetch = globalThis.fetch;
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await settleReactWork();
  await GlobalRegistrator.unregister();
});

const QUESTION =
  "Could the Sales Bot send an email from Gmail when a routine runs it?";

type Served = { path: string; body: unknown };

function serve(routes: Record<string, unknown>) {
  const asked: Served[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://127.0.0.1");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      asked.push({ path: url.pathname, body });
      if (url.pathname in routes) return Response.json(routes[url.pathname]);
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  return asked;
}

function client() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  queryClient.setQueryData(agentKeys.list(false), [
    { id: "whatif-sales", name: "Sales" },
  ]);
  queryClient.setQueryData(agentKeys.list(true), []);
  return queryClient;
}

function renderWhatIf() {
  /*
   * The page reads its search through its own route, `/_authed/settings/approvals/what-if`, so it is
   * mounted at that id, under the same layout routes the app has. Mounted elsewhere, its
   * `Route.useSearch()` found no match and threw whenever the shard ran it after other route tests.
   * 守卫（只有团队版管理员进得去）读缓存里的团队版管理员放行。
   */
  const root = createRootRoute({ component: Outlet });
  const authed = createRoute({
    id: "/_authed",
    getParentRoute: () => root,
    component: Outlet,
  });
  const settings = createRoute({
    path: "/settings",
    getParentRoute: () => authed,
    component: Outlet,
  });
  const admin = createRoute({
    path: "/admin",
    getParentRoute: () => authed,
    component: Outlet,
  });
  const page = editRoute(
    WhatIfRoute as unknown as { update: (options: unknown) => never },
    {
      id: "/approvals/what-if",
      path: "/approvals/what-if",
      getParentRoute: () => settings,
    },
  );
  // The pages the rows link to, so a link resolves; nothing here opens them.
  const pages = ["plugins", "permissions"].map((name) =>
    createRoute({
      getParentRoute: () => admin,
      path: `/${name}`,
      component: () => null,
    }),
  );
  const settingsPages = ["devices", "approvals", "approvals/boundaries"].map(
    (name) =>
      createRoute({
        getParentRoute: () => settings,
        path: `/${name}`,
        component: () => null,
      }),
  );
  const queryClient = seedTeamAdmin(client());
  const router = createRouter({
    context: { queryClient },
    routeTree: root.addChildren([
      authed.addChildren([
        settings.addChildren([page, ...settingsPages]),
        admin.addChildren(pages),
      ]),
    ]),
    history: createMemoryHistory({
      initialEntries: ["/settings/approvals/what-if"],
    }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("a question becomes chips, and Check shows every control in order with the one that decides", async () => {
  const asked = serve({
    "/api/admin/what-if/vocabulary": answers.vocabulary,
    "/api/admin/what-if/ask": {
      understood: "yes",
      action: answers.checked.action,
      labels: answers.checked.labels,
      missing: null,
    },
    "/api/admin/what-if/check": answers.checked,
  });
  const view = renderWhatIf();
  const user = userEvent.setup({ document });

  // Nothing set yet: the action says what to choose, and Check waits.
  await view.findByText("选一位员工。");
  expect(
    (view.getByRole("button", { name: "检查" }) as HTMLButtonElement).disabled,
  ).toBe(true);

  await user.type(view.getByLabelText("问问会发生什么"), QUESTION);
  await user.click(view.getByRole("button", { name: "提问" }));

  await waitFor(() =>
    expect(
      [...view.container.querySelectorAll("[data-what-if-chip]")].map(
        (chip) => chip.textContent,
      ),
    ).toEqual([
      "员工：Sales",
      "以谁的身份：Sam Lee",
      "发起方：定时任务",
      "用的是：一个应用",
      "应用：Gmail",
      "工具：Send email",
      "影响：会改动东西",
    ]),
  );
  expect(asked.find((call) => call.path.endsWith("/ask"))?.body).toEqual({
    question: QUESTION,
  });

  await user.click(view.getByRole("button", { name: "检查" }));
  await view.findByText("会发生什么");
  // The confirmed action is what is checked, with the question it came from.
  expect(asked.find((call) => call.path.endsWith("/check"))?.body).toEqual({
    action: answers.checked.action,
    question: QUESTION,
  });

  const rows = [...view.container.querySelectorAll("[data-layer]")];
  expect(rows.map((row) => row.getAttribute("data-layer"))).toEqual([
    "grant",
    "app_allowlist",
    "capabilities",
    "boundaries",
    "safety",
    "approvals",
  ]);
  const boundaries = rows[3] as HTMLElement;
  expect(boundaries.getAttribute("data-decides")).toBe("true");
  expect(within(boundaries).getByText("拒绝")).toBeTruthy();
  expect(boundaries.textContent).toContain(
    "规则：No email when nobody is watching",
  );
  // 每一层的「去设置」指向那一页的新地址，链接词是新的页名（服务器发的仍是旧地址，经 movedHref 换）。
  expect(
    within(boundaries)
      .getByRole("link", { name: "打开边界规则" })
      .getAttribute("href"),
  ).toBe("/settings/approvals/boundaries");
  expect(
    within(rows[5] as HTMLElement)
      .getByRole("link", { name: "打开审批与安全" })
      .getAttribute("href"),
  ).toBe("/settings/approvals#team-approvals");
  // The safety floor would ask, but a refused action never reaches it.
  expect(rows[4]?.getAttribute("data-unreached")).toBe("true");
  expect(rows[4]?.textContent).toContain("走不到这一步");
  expect(
    view.container.querySelector("[data-what-if-headline]")?.textContent,
  ).toContain("会被拒绝");

  // Changing a chip makes the answer stale, so it goes.
  await user.click(
    within(
      view.container.querySelector(
        '[data-what-if-chip="initiator"]',
      ) as HTMLElement,
    ).getByRole("button"),
  );
  await user.click(
    await view.findByRole("menuitemradio", { name: "有人在对话里" }),
  );
  await waitFor(() =>
    expect(view.container.querySelector("[data-layer]")).toBeNull(),
  );
});

test("an Audit row a control decided carries Why?, which explains it from the row with today's settings", async () => {
  const asked = serve({
    "/api/admin/audit-events": { events: [answers.event] },
    [`/api/admin/what-if/explain/${answers.event.id}`]: answers.explained,
  });
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <AuditPage ask /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup({ document });

  const why = await view.findByRole("button", { name: "为什么？" });
  await user.click(why);

  const dialog = await view.findByRole("dialog");
  await within(dialog).findByText("为什么会这样？");
  await waitFor(() =>
    expect(dialog.querySelector("[data-why-recorded]")?.textContent).toContain(
      'Refused by the boundary "No email when nobody is watching".',
    ),
  );
  expect(
    dialog
      .querySelector('[data-layer="boundaries"]')
      ?.getAttribute("data-decides"),
  ).toBe("true");
  // The same answer then and now, so nothing says a setting changed.
  expect(dialog.textContent).not.toContain("按今天的设置，结果会不一样");
  expect(
    asked.some(
      (call) => call.path === `/api/admin/what-if/explain/${answers.event.id}`,
    ),
  ).toBe(true);
});

test("a row no control decides has no Why?", async () => {
  serve({
    "/api/admin/audit-events": {
      events: [
        {
          ...answers.event,
          id: "00000000-0000-4000-8000-0000000000aa",
          eventType: "configuration.changed",
          targetType: "mcp_tool",
          payload: { change: "plugin_granted", ref: "whatif-gmail/send_email" },
        },
      ],
    },
  });
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <AuditPage ask /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await view.findByText("1 条事件");
  expect(view.queryByRole("button", { name: "为什么？" })).toBeNull();
});
