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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type AgentProfile, agentKeys } from "@/lib/agents/queries";
import {
  type Automation,
  type AutomationFiring,
  type AutomationFiringStatus,
  type AutomationTrigger,
  automationKeys,
} from "@/lib/automations/queries";
import {
  type AutonomousSummary,
  autonomousOverviewKey,
} from "@/lib/autonomous/queries";
import { buildEntries } from "@/lib/autonomous/unified";
import { responsibilityKeys } from "@/lib/responsibilities";
import { routineKeys } from "@/lib/routines/queries";
import { Route as AutonomousRoute } from "@/routes/_authed/_app/autonomous";
import { editRoute } from "./route-sandbox";
import { settleReactWork } from "./settle-react-work";

/**
 * Parity plan, 自主工作 (`/autonomous-work` in the reference): the header's primary action, the one
 * panel of four metrics, the toolbar's search and 执行者 / 触发类型 / 状态 / 排序 (mirrored into the
 * URL), one list over every kind of unattended work, and its switches writing through the existing
 * endpoints. Reads are seeded; what is asserted is what the page computes and what it writes.
 */
let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});
afterAll(async () => {
  if (!registeredHere) return;
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = globalThis.fetch;
const drawnClients: QueryClient[] = [];
const calls: { method: string; path: string; body: unknown }[] = [];
const writes = () => calls.filter((entry) => entry.method !== "GET");

afterEach(async () => {
  cleanup();
  try {
    await Promise.all(drawnClients.map((client) => client.cancelQueries()));
  } finally {
    for (const client of drawnClients) client.clear();
    drawnClients.length = 0;
    calls.length = 0;
    globalThis.fetch = originalFetch;
  }
});

/** Every request is recorded; writes answer `ok`, and reads answer whatever the case asks. */
function serve(read: (path: string) => Response = readFixtures) {
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const method = init?.method ?? "GET";
    const path = String(input);
    calls.push({
      method,
      path,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (method === "GET") return read(path);
    return Response.json({ ok: true });
  }) as typeof fetch;
}

/** Reads after a write answer the fixtures again, in the shape each endpoint sends. */
function readFixtures(path: string): Response {
  if (path === "/api/agents/autonomous/all")
    return Response.json({ autonomous: OVERVIEW });
  if (path.startsWith("/api/agents/") && path.endsWith("/autonomous"))
    return Response.json({ autonomous: OVERVIEW[0] });
  if (path === "/api/automations")
    return Response.json({ automations: AUTOMATIONS });
  if (path === "/api/responsibilities")
    return Response.json({ responsibilities: [] });
  return Response.json({});
}

const agent = (over: Partial<AgentProfile>): AgentProfile => ({
  id: "agent-night",
  name: "Night Librarian",
  title: "Watches the stacks",
  roleDescription: "Summarises arrivals.",
  avatarSeed: "nl",
  visibility: "private",
  endpoint: null,
  builtIn: true,
  hasAuth: false,
  modelRef: null,
  persona: null,
  hasCallbackToken: false,
  hidden: false,
  pinned: false,
  systemOwned: false,
  canManage: true,
  mine: true,
  isolated: false,
  isolationActive: false,
  isolationOffReason: null,
  ...over,
});

const AGENTS = [
  agent({}),
  agent({ id: "agent-day", name: "Day Clerk", avatarSeed: "dc" }),
];

const HOUR = 3_600_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

const OVERVIEW: AutonomousSummary[] = [
  {
    agentId: "agent-night",
    routines: [
      {
        id: "routine-1",
        instruction: "Summarise arrivals",
        enabled: true,
        nextRunAt: at(HOUR),
        channelId: "channel-1",
        lastRun: { status: "succeeded", at: at(-24 * HOUR) },
      },
    ],
    responsibilities: [
      {
        id: "goal-1",
        title: "Watch finance inbox",
        status: "active",
        channelId: "channel-1",
        lastRun: { status: "running", at: at(-600_000) },
      },
    ],
    proactive: [
      {
        id: "proactive-1",
        focus: "Unfinished work",
        enabled: false,
        intervalMinutes: 240,
        nextRunAt: at(HOUR / 2),
        lastRunAt: at(-2 * HOUR),
        lastStatus: "failed",
      },
    ],
    lastActivityAt: at(-600_000),
  },
  {
    agentId: "agent-day",
    routines: [
      {
        id: "routine-2",
        instruction: "Post standup",
        enabled: false,
        nextRunAt: at(2 * HOUR),
        channelId: "channel-2",
        lastRun: { status: "failed", at: at(-3 * HOUR) },
      },
    ],
    responsibilities: [],
    proactive: [],
    lastActivityAt: at(-3 * HOUR),
  },
];

const automation = (over: Partial<Automation>): Automation => ({
  id: "auto-1",
  name: "Weekly report",
  target: { kind: "waker", agentId: "agent-day" },
  enabled: true,
  maxRuns: null,
  endDate: null,
  runCount: 2,
  createdAt: at(-48 * HOUR),
  ...over,
});

const AUTOMATIONS = [
  automation({}),
  automation({
    id: "auto-2",
    name: "Deploy hook",
    target: {
      kind: "wakerflow",
      flowId: "11111111-1111-4111-8111-111111111111",
    },
  }),
];

const TRIGGERS: Record<string, AutomationTrigger[]> = {
  "auto-1": [
    {
      id: "trigger-1",
      automationId: "auto-1",
      config: {
        kind: "schedule",
        cron: "0 9 * * 1",
        timezone: "Asia/Shanghai",
      },
      enabled: true,
      nextRunAt: at(3 * HOUR),
      hasSecret: false,
      lastError: null,
    },
  ],
  "auto-2": [
    {
      id: "trigger-2",
      automationId: "auto-2",
      config: { kind: "webhook" },
      enabled: true,
      nextRunAt: null,
      hasSecret: true,
      lastError: null,
    },
  ],
};

function draw(
  options: {
    url?: string;
    overview?: AutonomousSummary[];
    automations?: Automation[];
    /** Leave the automation list unread, so the page asks the server for it. */
    unreadAutomations?: boolean;
    /** Pre-fill each automation's detail; off to see what the page reads by itself. */
    seedDetails?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  drawnClients.push(queryClient);
  const automations = options.automations ?? AUTOMATIONS;
  queryClient.setQueryData(agentKeys.list(false), AGENTS);
  queryClient.setQueryData(autonomousOverviewKey, options.overview ?? OVERVIEW);
  if (!options.unreadAutomations)
    queryClient.setQueryData(automationKeys.list(), automations);
  for (const entry of options.seedDetails === false ? [] : automations) {
    queryClient.setQueryData(automationKeys.detail(entry.id), {
      automation: entry,
      triggers: TRIGGERS[entry.id] ?? [],
    });
  }
  queryClient.setQueryData(automationKeys.flows(), [
    {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Release flow",
      inputs: [],
    },
  ]);
  queryClient.setQueryData(automationKeys.capabilities(), { wakerflow: false });
  queryClient.setQueryData(routineKeys.list(), {
    routines: [
      {
        id: "routine-1",
        agentId: "agent-night",
        schedule: "每天 09:00",
        timezone: "Asia/Shanghai",
        instruction: "Summarise arrivals",
        channel: { id: "channel-1", name: "Night", gone: false },
        enabled: true,
        nextRunAt: at(HOUR),
        lastRun: null,
      },
    ],
    sweep: { lastSweptAt: null, working: true },
  });
  queryClient.setQueryData(responsibilityKeys.all, [
    {
      id: "goal-1",
      agentId: "agent-night",
      channelId: "channel-1",
      threadId: "thread-1",
      title: "Watch finance inbox",
      instruction: "",
      successCriteria: "",
      status: "active",
      progress: "",
      lastResult: null,
      subscriptions: [{ source: "github", eventType: "issues.opened" }],
      updatedAt: at(-HOUR),
    },
  ]);
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    context: {},
    history: createMemoryHistory({
      initialEntries: [options.url ?? "/autonomous"],
    }),
    routeTree: root.addChildren([
      editRoute(AutonomousRoute, {
        getParentRoute: () => root,
        path: "/autonomous",
      } as never),
      createRoute({
        getParentRoute: () => root,
        path: "/responsibilities",
        component: () => null,
      } as never),
      createRoute({
        getParentRoute: () => root,
        path: "/capabilities/memory",
        component: () => null,
      } as never),
      createRoute({
        getParentRoute: () => root,
        path: "/tasks",
        component: () => null,
      } as never),
    ]),
  });
  const user = userEvent.setup({ document });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, user, router, queryClient };
}

/** The names of the listed automations, top to bottom. */
const listed = (view: ReturnType<typeof draw>["view"]) =>
  within(view.getByRole("list", { name: "自动任务列表" }))
    .getAllByRole("listitem")
    // The rows only: each row's trigger chips are list items of their own list.
    .filter((item) => item.hasAttribute("data-name"))
    .map((item) => item.getAttribute("data-name"));

// The panel is named by its visible heading, 自动任务概览 (docs/design/ios-studio, 03-自主工作.png).
const metric = (view: ReturnType<typeof draw>["view"], label: string) =>
  within(view.getByRole("region", { name: "自动任务概览" }))
    .getByText(label)
    .closest("[data-metric]")
    ?.getAttribute("data-value");

test("the header carries the title and the primary 新建自动任务 action, which opens the creation flow", async () => {
  serve();
  const { view, user } = draw();

  const header = (
    await view.findByRole("heading", { name: "自主工作" })
  ).closest("header") as HTMLElement;
  const action = within(header).getByRole("button", { name: "新建自动任务" });
  expect(action.getAttribute("aria-expanded")).toBe("false");
  await user.click(action);
  expect(action.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("form", { name: "新建自动任务" })).toBeTruthy();

  // API preselects the Hook / API trigger of the existing automation form.
  await user.click(view.getByRole("tab", { name: "API" }));
  const kind = view.getByLabelText("触发方式 1") as HTMLSelectElement;
  expect(kind.value).toBe("webhook");

  // 事件 has no automation trigger kind: the flow says so and points at 长期职责.
  await user.click(view.getByRole("tab", { name: "事件" }));
  expect(view.queryByRole("form", { name: "新建自动任务" })).toBeNull();
  expect(view.getByText(/自动任务暂不支持按内部事件触发/)).toBeTruthy();
  expect(
    view.getByRole("link", { name: "去长期职责新建" }).getAttribute("href"),
  ).toBe("/responsibilities");
});

test("the four metrics are computed from every kind of unattended work", async () => {
  serve();
  const { view } = draw();

  await view.findByText("Summarise arrivals");
  expect(metric(view, "自动任务总数")).toBe("6");
  expect(metric(view, "已启用")).toBe("4");
  expect(metric(view, "员工执行")).toBe("5");
  expect(metric(view, "WakerFlow 执行")).toBe("1");
  // 运行中 and 需要关注 left the panel (the reference has neither); the status filter counts them.
  // The filter reads 「状态」 as the reference labels it (docs/design/ios-studio, 03-自主工作.png).
  const status = view.getByLabelText("状态") as HTMLSelectElement;
  expect(
    Array.from(status.options).map((option) => option.textContent),
  ).toContain("运行中 · 1");
  expect(
    Array.from(status.options).map((option) => option.textContent),
  ).toContain("需要关注 · 2");
});

test("each row names its executor and its trigger with the detail", async () => {
  serve();
  const { view } = draw();

  const row = (name: string) =>
    view.getByRole("listitem", { name }) as HTMLElement;
  await view.findByText("Weekly report");
  expect(
    within(row("Weekly report")).getByText(/员工 · Day Clerk/),
  ).toBeTruthy();
  expect(within(row("Weekly report")).getByText(/0 9 \* \* 1/)).toBeTruthy();
  expect(
    within(row("Deploy hook")).getByText(/Flow · Release flow/),
  ).toBeTruthy();
  expect(within(row("Deploy hook")).getByText(/Hook \/ API/)).toBeTruthy();
  expect(
    within(row("Summarise arrivals")).getByText(/每天 09:00/),
  ).toBeTruthy();
  expect(
    within(row("Watch finance inbox")).getByText(/GitHub · issues\.opened/),
  ).toBeTruthy();
  expect(
    within(row("Unfinished work")).getByText(/每隔 240 分钟/),
  ).toBeTruthy();
  // Background research is edited in 能力 › 记忆与信息源 (M5b; 能力与资源 › 信息源与记忆 before).
  expect(
    within(row("Unfinished work"))
      .getByRole("link", { name: "编辑" })
      .getAttribute("href"),
  ).toBe("/capabilities/memory");
});

test("executor, trigger type and status narrow the list, and each is written into the URL", async () => {
  serve();
  const { view, router } = draw();
  await view.findByText("Weekly report");

  fireEvent.change(view.getByLabelText("执行者"), {
    target: { value: "flow" },
  });
  await waitFor(() => expect(listed(view)).toEqual(["Deploy hook"]));
  expect(router.state.location.search).toMatchObject({ executor: "flow" });

  fireEvent.change(view.getByLabelText("执行者"), { target: { value: "" } });
  fireEvent.change(view.getByLabelText("触发类型"), {
    target: { value: "event" },
  });
  await waitFor(() =>
    expect(listed(view)?.sort()).toEqual([
      "Deploy hook",
      "Watch finance inbox",
    ]),
  );
  expect(router.state.location.search).toMatchObject({ trigger: "event" });
  expect(router.state.location.search).not.toHaveProperty("executor");

  fireEvent.change(view.getByLabelText("触发类型"), {
    target: { value: "schedule" },
  });
  fireEvent.change(view.getByLabelText("状态"), {
    target: { value: "paused" },
  });
  await waitFor(() =>
    expect(listed(view)?.sort()).toEqual(["Post standup", "Unfinished work"]),
  );
  expect(router.state.location.search).toMatchObject({
    trigger: "schedule",
    status: "paused",
  });

  fireEvent.change(view.getByLabelText("搜索自动任务"), {
    target: { value: "standup" },
  });
  await waitFor(() => expect(listed(view)).toEqual(["Post standup"]));
  expect(router.state.location.search).toMatchObject({ q: "standup" });

  fireEvent.change(view.getByLabelText("搜索自动任务"), {
    target: { value: "nothing like this" },
  });
  expect(await view.findByText("没有符合条件的自动任务。")).toBeTruthy();
  await userEvent.click(view.getByRole("button", { name: "清除筛选" }));
  await waitFor(() => expect(listed(view)).toHaveLength(6));
  expect(router.state.location.search).toEqual({});
});

test("a deep link restores the filters it carries", async () => {
  serve();
  const { view } = draw({ url: "/autonomous?trigger=api&sort=name" });

  await waitFor(() => expect(listed(view)).toEqual(["Deploy hook"]));
  expect((view.getByLabelText("触发类型") as HTMLSelectElement).value).toBe(
    "api",
  );
  expect((view.getByLabelText("排序") as HTMLSelectElement).value).toBe("name");
});

test("sorting orders by next run, last run or name", async () => {
  serve();
  const { view, router } = draw();
  await view.findByText("Weekly report");

  // 下次运行 (no longer the default — 最近创建 is): the next firing first; nothing scheduled
  // (paused, event-driven) after, by name.
  fireEvent.change(view.getByLabelText("排序"), { target: { value: "next" } });
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ sort: "next" }),
  );
  expect(listed(view)).toEqual([
    "Summarise arrivals",
    "Weekly report",
    "Deploy hook",
    "Post standup",
    "Unfinished work",
    "Watch finance inbox",
  ]);

  fireEvent.change(view.getByLabelText("排序"), { target: { value: "last" } });
  await waitFor(() =>
    expect(listed(view)).toEqual([
      "Watch finance inbox",
      "Unfinished work",
      "Post standup",
      "Summarise arrivals",
      "Deploy hook",
      "Weekly report",
    ]),
  );
  expect(router.state.location.search).toMatchObject({ sort: "last" });

  fireEvent.change(view.getByLabelText("排序"), { target: { value: "name" } });
  await waitFor(() =>
    expect(listed(view)).toEqual([
      "Deploy hook",
      "Post standup",
      "Summarise arrivals",
      "Unfinished work",
      "Watch finance inbox",
      "Weekly report",
    ]),
  );
});

test("a row's switch writes through that kind's existing endpoint", async () => {
  serve();
  const { view, user } = draw();

  await user.click(
    await view.findByRole("switch", { name: "启停：Summarise arrivals" }),
  );
  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "PUT",
    path: "/api/routines/routine-1/enabled",
    body: { enabled: false },
  });

  await user.click(view.getByRole("switch", { name: "启停：Weekly report" }));
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(writes()[1]).toEqual({
    method: "PUT",
    path: "/api/automations/auto-1/enabled",
    body: { enabled: false },
  });

  await user.click(
    view.getByRole("switch", { name: "启停：Watch finance inbox" }),
  );
  await waitFor(() => expect(writes()).toHaveLength(3));
  expect(writes()[2]?.path).toBe("/api/responsibilities/goal-1/pause");
  await settleReactWork();
});

test("editing an automation patches its name, cap and end date through the management API", async () => {
  serve();
  const { view, user } = draw();
  const row = (await view.findByRole("listitem", {
    name: "Weekly report",
  })) as HTMLElement;

  await user.click(within(row).getByRole("button", { name: "编辑" }));
  const form = view.getByRole("form", { name: "编辑自动任务：Weekly report" });
  const name = within(form).getByLabelText("名称") as HTMLInputElement;
  await user.clear(name);
  await user.type(name, "Monday report");
  await user.type(within(form).getByLabelText("最大运行次数"), "10");
  await user.click(within(form).getByRole("button", { name: "保存" }));

  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "PATCH",
    path: "/api/automations/auto-1",
    // The end date nobody touched is not sent, so an expired one cannot refuse a rename.
    body: { name: "Monday report", maxRuns: 10 },
  });

  // A routine has no edit contract: the action is there, disabled, with the reason.
  const routine = view.getByRole("listitem", {
    name: "Summarise arrivals",
  }) as HTMLElement;
  const edit = within(routine).getByRole("button", { name: "编辑" });
  expect(edit.hasAttribute("disabled")).toBe(true);
  expect(edit.getAttribute("title")).toContain("对话");
});

test("editing an employee automation's execution instruction patches target and clears when blank", async () => {
  serve();
  const { view, user } = draw();
  const row = (await view.findByRole("listitem", {
    name: "Weekly report",
  })) as HTMLElement;

  await user.click(within(row).getByRole("button", { name: "编辑" }));
  const form = view.getByRole("form", { name: "编辑自动任务：Weekly report" });
  await user.type(
    within(form).getByLabelText("执行指令"),
    "汇总本周核心指标并列出 3 条风险",
  );
  await user.click(within(form).getByRole("button", { name: "保存" }));

  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "PATCH",
    path: "/api/automations/auto-1",
    body: {
      name: "Weekly report",
      target: {
        kind: "waker",
        agentId: "agent-day",
        instruction: "汇总本周核心指标并列出 3 条风险",
      },
      maxRuns: null,
    },
  });

  cleanup();
  calls.length = 0;
  serve();
  const withInstruction = draw({
    automations: [
      {
        id: "auto-1",
        name: "Weekly report",
        target: {
          kind: "waker",
          agentId: "agent-day",
          instruction: "旧指令内容",
        },
        enabled: true,
        maxRuns: null,
        endDate: null,
        runCount: 0,
        createdAt: new Date().toISOString(),
        triggers: [],
      },
    ],
  });
  const secondRow = (await withInstruction.view.findByRole("listitem", {
    name: "Weekly report",
  })) as HTMLElement;
  await withInstruction.user.click(
    within(secondRow).getByRole("button", { name: "编辑" }),
  );
  const secondForm = withInstruction.view.getByRole("form", {
    name: "编辑自动任务：Weekly report",
  });
  const field = within(secondForm).getByLabelText(
    "执行指令",
  ) as HTMLTextAreaElement;
  expect(field.value).toBe("旧指令内容");
  await withInstruction.user.clear(field);
  await withInstruction.user.click(
    within(secondForm).getByRole("button", { name: "保存" }),
  );

  await waitFor(() => expect(writes()).toHaveLength(1));
  expect(writes()[0]).toEqual({
    method: "PATCH",
    path: "/api/automations/auto-1",
    body: {
      name: "Weekly report",
      target: {
        kind: "waker",
        agentId: "agent-day",
      },
      maxRuns: null,
    },
  });
});

test("details open under the row and keep the existing run-now action reachable", async () => {
  serve();
  const { view, user, router } = draw();
  const row = (await view.findByRole("listitem", {
    name: "Summarise arrivals",
  })) as HTMLElement;

  await user.click(within(row).getByRole("button", { name: /^详情/ }));
  expect(within(row).getByRole("button", { name: "立即运行" })).toBeTruthy();
  expect(router.state.location.search).toMatchObject({
    detail: "routine:routine-1",
  });
});

test("with nothing unattended anywhere the page says so, and the metrics read zero", async () => {
  serve();
  const { view } = draw({ overview: [], automations: [] });

  expect(await view.findByText(/还没有自动任务/)).toBeTruthy();
  expect(metric(view, "自动任务总数")).toBe("0");
  expect(metric(view, "WakerFlow 执行")).toBe("0");
  expect(view.queryByRole("list", { name: "自动任务列表" })).toBeNull();
});

test("the per-employee view stays one link away, in the URL", async () => {
  serve();
  const { view, user, router } = draw();
  await view.findByText("Weekly report");

  await user.click(view.getByRole("link", { name: "按员工查看" }));
  expect(router.state.location.search).toMatchObject({ view: "agents" });
  expect(await view.findByRole("button", { name: "全部员工" })).toBeTruthy();
});

test("a failed automation read says so with a retry, and the other rows stay", async () => {
  let failing = true;
  serve((path) =>
    path === "/api/automations"
      ? failing
        ? Response.json({ error: "服务暂时不可用" }, { status: 500 })
        : Response.json({ automations: AUTOMATIONS })
      : readFixtures(path),
  );
  const { view, user } = draw({ unreadAutomations: true });

  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("自动任务加载失败");
  expect(view.getByText("Summarise arrivals")).toBeTruthy();
  expect(view.queryByText(/还没有自动任务/)).toBeNull();

  failing = false;
  await user.click(within(alert).getByRole("button", { name: "重试" }));
  expect(await view.findByText("Weekly report")).toBeTruthy();
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
});

/*
 * Request volume. The list endpoint carries no triggers, so the
 * unified list reads each automation's detail once. It must not then poll every detail every five
 * minutes, nor poll 长期职责 every ten seconds the way the /responsibilities page does: a detail is
 * read again only when the list shows that automation changed.
 */
test("the unified list reads automation details without polling them, and responsibilities slowly", async () => {
  serve();
  const { view, queryClient } = draw();
  await view.findByRole("heading", { level: 1, name: "自主工作" });
  for (const automation of AUTOMATIONS) {
    const query = queryClient
      .getQueryCache()
      .find({ queryKey: automationKeys.detail(automation.id) });
    const intervals = query?.observers.map(
      (observer) => observer.options.refetchInterval,
    );
    expect(intervals?.length).toBeGreaterThan(0);
    expect(intervals?.every((interval) => interval === false)).toBe(true);
  }
  const duties = queryClient
    .getQueryCache()
    .find({ queryKey: responsibilityKeys.all });
  expect(
    duties?.observers.map((observer) => observer.options.refetchInterval),
  ).toEqual([60_000]);
});

/**
 * A WakerFlow's run may be under way for a while, or wait for its person. Nobody tells the page when that is
 * over, so one left open asks again within a minute, and goes back to five when there is nothing to wait for.
 */
test.each([
  ["running", 60_000],
  ["waiting", 60_000],
  ["failed", 300_000],
  ["aborted", 300_000],
] as const)(
  "with a run that is %s, the list and that automation's runs are read again every %i ms",
  async (status, every) => {
    const AT = at(-HOUR);
    serve((path) =>
      path.startsWith("/api/automations/auto-1/firings")
        ? Response.json({
            firings: [
              {
                id: "firing-1",
                triggerKind: "schedule",
                status,
                error: null,
                at: AT,
                finishedAt: null,
              },
            ],
          })
        : readFixtures(path),
    );
    const { view, user, queryClient } = draw({
      automations: [
        automation({ id: "auto-1", name: "Flow", lastRun: { at: AT, status } }),
        automation({ id: "auto-2", name: "Idle", lastRun: null }),
      ],
    });
    const row = await view.findByRole("listitem", { name: "Flow" });
    await user.click(within(row).getByRole("button", { name: /^详情/ }));
    await within(row).findByRole("list", { name: "运行记录列表" });
    for (const queryKey of [
      automationKeys.list(),
      automationKeys.firings("auto-1"),
    ]) {
      const query = queryClient.getQueryCache().find({ queryKey });
      const intervals = query?.observers.map(({ options }) =>
        typeof options.refetchInterval === "function"
          ? options.refetchInterval(query)
          : options.refetchInterval,
      );
      expect(intervals?.length).toBeGreaterThan(0);
      expect(new Set(intervals)).toEqual(new Set([every]));
    }
  },
);

test("an automation's detail is read again when the list shows it ran, and only that one", async () => {
  serve();
  const { view, queryClient } = draw();
  await view.findByRole("heading", { level: 1, name: "自主工作" });
  const [first, second] = AUTOMATIONS;
  if (!first || !second) throw new Error("fixture needs two automations");
  calls.length = 0;
  act(() => {
    queryClient.setQueryData(
      automationKeys.list(),
      AUTOMATIONS.map((entry) =>
        entry.id === first.id
          ? { ...entry, runCount: entry.runCount + 1 }
          : entry,
      ),
    );
  });
  await waitFor(() =>
    expect(calls.map((call) => call.path)).toContain(
      `/api/automations/${first.id}`,
    ),
  );
  expect(calls.map((call) => call.path)).not.toContain(
    `/api/automations/${second.id}`,
  );
});

test("each row's 详情 button names its automation, so a screen reader can tell them apart", async () => {
  serve();
  const { view } = draw();
  await view.findByRole("heading", { level: 1, name: "自主工作" });
  const names = view
    .getAllByRole("button", { name: /^详情/ })
    .map((button) => button.textContent?.trim());
  expect(names.length).toBeGreaterThan(1);
  expect(new Set(names).size).toBe(names.length);
  expect(names).toContain("详情：Deploy hook");
});

test("the row switches are drawn small but hit 44×44", async () => {
  serve();
  const { view } = draw();
  await view.findByRole("heading", { level: 1, name: "自主工作" });
  const switches = view.getAllByRole("switch");
  expect(switches.length).toBeGreaterThan(0);
  for (const control of switches) {
    // 24 + 2×10 wide, 14 + 2×15 tall: the touch target a finger needs, the look unchanged.
    expect(control.className).toContain("after:-inset-x-[10px]");
    expect(control.className).toContain("after:-inset-y-[15px]");
  }
});

/*
 * A server whose list carries each automation's triggers (`GET /api/automations` → triggers) needs
 * no per-automation detail read at all: the rows draw from the list, and the detail cache is seeded
 * from it so opening 详情 has the triggers at once.
 */
test("when the list carries triggers, no automation detail is requested", async () => {
  serve();
  const withTriggers = AUTOMATIONS.map((entry) => ({
    ...entry,
    triggers: TRIGGERS[entry.id] ?? [],
  }));
  const { view, queryClient } = draw({
    automations: withTriggers,
    seedDetails: false,
  });
  await view.findByRole("heading", { level: 1, name: "自主工作" });
  await waitFor(() =>
    expect(view.getAllByText(/Hook \/ API/).length).toBeGreaterThan(0),
  );
  expect(
    calls.filter((call) => /^\/api\/automations\/[^/]+$/.test(call.path)),
  ).toEqual([]);
  const seeded = queryClient.getQueryData(
    automationKeys.detail(withTriggers[1]!.id),
  ) as { triggers: unknown[] } | undefined;
  expect(seeded?.triggers).toEqual(TRIGGERS[withTriggers[1]!.id] ?? []);
});

/*
 * 验收 08: an automation's runs. The list carries each automation's newest firing (`lastRun`), so
 * the row says when it last ran and how, the way the other kinds of work do; 详情 lists its firings
 * from `GET /api/automations/:id/firings`, newest first, with the reason a failure or a skip gives,
 * and links to the task board where each firing's card is reviewed.
 */
test("an automation's row says when it last ran and how; one that never ran says so", async () => {
  serve();
  const ranAt = at(-2 * HOUR);
  const { view } = draw({
    automations: [
      automation({ lastRun: { at: ranAt, status: "failed" } }),
      automation({
        id: "auto-2",
        name: "Deploy hook",
        target: {
          kind: "wakerflow",
          flowId: "11111111-1111-4111-8111-111111111111",
        },
        lastRun: null,
      }),
    ],
  });
  const row = (name: string) =>
    view.getByRole("listitem", { name }) as HTMLElement;
  await view.findByText("Weekly report");

  const last = within(row("Weekly report")).getByText(/^最近/);
  expect(last.textContent).toBe("最近 2小时前（失败）");
  expect(last.getAttribute("title")).toBe(ranAt);
  // The newest firing failed: the row asks for attention, as a failed routine's does.
  expect(within(row("Weekly report")).getByText("需要关注")).toBeTruthy();

  expect(within(row("Deploy hook")).getByText(/^最近/).textContent).toBe(
    "最近 从未运行",
  );
  expect(within(row("Deploy hook")).queryByText("需要关注")).toBeNull();
  expect(view.container.textContent).not.toContain("暂未开放查询");
});

test("a WakerFlow's run reads as what it is: still going, stopped for its person, or stopped by them", async () => {
  const AT = at(-2 * HOUR);
  const flow = (id: string, name: string, status: AutomationFiringStatus) =>
    automation({
      id,
      name,
      target: {
        kind: "wakerflow",
        flowId: "11111111-1111-4111-8111-111111111111",
      },
      lastRun: { at: AT, status },
    });
  const reason = "这次 WakerFlow 被中止了，后面的步骤没有做。";
  serve((path) =>
    path.startsWith("/api/automations/auto-3/firings")
      ? Response.json({
          firings: [
            {
              id: "firing-9",
              triggerKind: "schedule",
              status: "aborted",
              error: reason,
              at: AT,
              finishedAt: AT,
            },
          ],
        })
      : readFixtures(path),
  );
  const { view, user } = draw({
    automations: [
      flow("auto-1", "Going", "running"),
      flow("auto-2", "Asking", "waiting"),
      flow("auto-3", "Stopped", "aborted"),
    ],
  });
  await view.findByText("Going");
  const row = (name: string) =>
    view.getByRole("listitem", { name }) as HTMLElement;
  const said = (name: string) =>
    within(row(name)).getByText(/^最近/).textContent;
  expect(said("Going")).toBe("最近 2小时前（运行中）");
  expect(said("Asking")).toBe("最近 2小时前（等待中）");
  expect(said("Stopped")).toBe("最近 2小时前（已中止）");
  for (const name of ["Going", "Asking", "Stopped"])
    expect(within(row(name)).queryByText("需要关注")).toBeNull();

  await user.click(
    within(row("Stopped")).getByRole("button", { name: /^详情/ }),
  );
  const why = await within(row("Stopped")).findByText(`原因：${reason}`);
  // Nothing went wrong: it does not read as an alarm.
  expect(why.classList.contains("text-signal-ink")).toBe(false);
});

test("an automation's newest firing decides 运行中 and 需要关注, in the firing's own words", () => {
  const ranAt = at(-HOUR);
  const entriesFor = (lastRun: Automation["lastRun"]) =>
    buildEntries({
      overview: [],
      automations: [automation({ lastRun })],
      triggersOf: (id) => TRIGGERS[id],
      routines: [],
      responsibilities: [],
      agentName: () => "Day Clerk",
      flowName: () => "Release flow",
    })[0];
  expect(entriesFor({ at: ranAt, status: "running" })).toMatchObject({
    running: true,
    failed: false,
    lastRunAt: ranAt,
    lastStatus: "running",
  });
  expect(entriesFor({ at: ranAt, status: "succeeded" })).toMatchObject({
    running: false,
    failed: false,
    lastStatus: "succeeded",
  });
  expect(entriesFor({ at: ranAt, status: "failed" })).toMatchObject({
    failed: true,
  });
  expect(entriesFor({ at: ranAt, status: "circuit_breaker" })).toMatchObject({
    failed: true,
  });
  // A WakerFlow that stopped for its person, or that they stopped: neither under way nor gone wrong.
  for (const status of ["waiting", "aborted"] as const)
    expect(entriesFor({ at: ranAt, status })).toMatchObject({
      running: false,
      failed: false,
      lastStatus: status,
    });
  // From a server that does not carry it, or one that never fired: nothing invented.
  expect(entriesFor(undefined)).toMatchObject({
    running: false,
    failed: false,
    lastRunAt: null,
    lastStatus: null,
  });
  expect(entriesFor(null)).toMatchObject({ lastRunAt: null, lastStatus: null });
});

const FIRINGS: AutomationFiring[] = [
  {
    id: "firing-4",
    triggerKind: "schedule",
    status: "running",
    error: null,
    at: at(-5 * 60_000),
    finishedAt: null,
  },
  {
    id: "firing-3",
    triggerKind: "webhook",
    status: "failed",
    error: "Notion 授权已过期",
    at: at(-3 * HOUR),
    finishedAt: at(-3 * HOUR + 60_000),
  },
  {
    id: "firing-2",
    triggerKind: "once",
    status: "skipped",
    error: "上一次还没跑完，这次跳过。",
    at: at(-26 * HOUR),
    finishedAt: at(-26 * HOUR),
  },
  {
    id: "firing-1",
    triggerKind: "schedule",
    status: "waiting",
    error: "这一步在等你批准。",
    at: at(-3 * 24 * HOUR),
    finishedAt: null,
  },
];

async function openRuns(
  firings: (path: string) => Response | undefined,
): Promise<HTMLElement> {
  serve((path) => firings(path) ?? readFixtures(path));
  const { view, user } = draw();
  const row = (await view.findByRole("listitem", {
    name: "Weekly report",
  })) as HTMLElement;
  await user.click(within(row).getByRole("button", { name: /^详情/ }));
  return within(row).getByRole("region", { name: "运行记录" });
}

test("an automation's detail lists its runs newest first, with how each started and why one failed", async () => {
  const runs = await openRuns((path) =>
    path.startsWith("/api/automations/auto-1/firings")
      ? Response.json({ firings: FIRINGS })
      : undefined,
  );
  const items = await waitFor(() => {
    const found = within(runs).getAllByRole("listitem");
    expect(found).toHaveLength(4);
    return found;
  });
  expect(items.map((item) => item.getAttribute("data-firing"))).toEqual([
    "firing-4",
    "firing-3",
    "firing-2",
    "firing-1",
  ]);
  const [live, failed, skipped, waiting] = items as [
    HTMLElement,
    HTMLElement,
    HTMLElement,
    HTMLElement,
  ];
  expect(live.textContent).toContain("5分钟前");
  expect(live.textContent).toContain("定期");
  expect(within(live).getByText("运行中")).toBeTruthy();
  // The time is relative, with the absolute instant on hover.
  const when = live.querySelector("time");
  expect(when?.getAttribute("dateTime")).toBe(FIRINGS[0]?.at ?? "");
  expect(when?.getAttribute("title")).toBe(
    new Date(FIRINGS[0]?.at ?? "").toLocaleString("zh-CN", { hour12: false }),
  );

  expect(failed.textContent).toContain("Hook / API");
  expect(within(failed).getByText("失败")).toBeTruthy();
  expect(failed.textContent).toContain("Notion 授权已过期");
  expect(skipped.textContent).toContain("一次性");
  expect(within(skipped).getByText("跳过")).toBeTruthy();
  expect(skipped.textContent).toContain("上一次还没跑完，这次跳过。");
  // A firing waits for a device or for a person's approval alike; the reason says which.
  expect(within(waiting).getByText("等待中")).toBeTruthy();
  expect(waiting.textContent).toContain("原因：这一步在等你批准。");
  // A failure's reason reads as an alarm; a skip's does not, since nothing went wrong.
  expect(
    within(failed)
      .getByText(/^原因：/)
      .classList.contains("text-signal-ink"),
  ).toBe(true);
  expect(
    within(skipped)
      .getByText(/^原因：/)
      .classList.contains("text-signal-ink"),
  ).toBe(false);

  expect(
    calls.filter((call) => call.path.startsWith("/api/automations/auto-1/")),
  ).toEqual([
    { method: "GET", path: "/api/automations/auto-1/firings", body: null },
  ]);
});

test("the run history links to the task board, narrowed to this automation", async () => {
  const runs = await openRuns((path) =>
    path.startsWith("/api/automations/auto-1/firings")
      ? Response.json({ firings: FIRINGS })
      : undefined,
  );
  const board = within(runs).getByRole("link", { name: "到任务看板查收" });
  const href = new URL(
    board.getAttribute("href") ?? "",
    "http://xiongbao.test",
  );
  expect(href.pathname).toBe("/tasks");
  expect(href.searchParams.get("q")).toBe("Weekly report");
  expect(href.searchParams.get("period")).toBe("all");
});

test("a WakerFlow automation's board link looks for the Flow's own card, which is named after the Flow", async () => {
  serve((path) =>
    path.startsWith("/api/automations/auto-2/firings")
      ? Response.json({ firings: [] })
      : readFixtures(path),
  );
  const { view, user } = draw();
  const row = (await view.findByRole("listitem", {
    name: "Deploy hook",
  })) as HTMLElement;
  await user.click(within(row).getByRole("button", { name: /^详情/ }));
  const runs = within(row).getByRole("region", { name: "运行记录" });
  const board = within(runs).getByRole("link", { name: "到任务看板查收" });
  const href = new URL(
    board.getAttribute("href") ?? "",
    "http://xiongbao.test",
  );
  expect(href.searchParams.get("q")).toBe("Release flow");
});

test("an open run history is read again when the list shows a new run, even when the list carries triggers", async () => {
  let answered = 0;
  serve((path) => {
    if (path.startsWith("/api/automations/auto-1/firings")) {
      answered += 1;
      return Response.json({ firings: answered === 1 ? [] : FIRINGS });
    }
    return readFixtures(path);
  });
  const withTriggers = AUTOMATIONS.map((entry) => ({
    ...entry,
    triggers: TRIGGERS[entry.id] ?? [],
  }));
  const { view, user, queryClient } = draw({
    automations: withTriggers,
    seedDetails: false,
  });
  const row = (await view.findByRole("listitem", {
    name: "Weekly report",
  })) as HTMLElement;
  await user.click(within(row).getByRole("button", { name: /^详情/ }));
  const runs = within(row).getByRole("region", { name: "运行记录" });
  await within(runs).findByText("还没有运行过");
  act(() => {
    queryClient.setQueryData(
      automationKeys.list(),
      withTriggers.map((entry) =>
        entry.id === "auto-1"
          ? { ...entry, lastRun: { at: FIRINGS[0]!.at, status: "running" } }
          : entry,
      ),
    );
  });
  await waitFor(() =>
    expect(within(runs).getAllByRole("listitem")).toHaveLength(4),
  );
});

test("an automation that never ran says so in its run history", async () => {
  const runs = await openRuns((path) =>
    path.startsWith("/api/automations/auto-1/firings")
      ? Response.json({ firings: [] })
      : undefined,
  );
  expect(await within(runs).findByText("还没有运行过")).toBeTruthy();
  expect(within(runs).queryAllByRole("listitem")).toEqual([]);
});

test("a run history that cannot be read says so, in the server's words", async () => {
  const runs = await openRuns((path) =>
    path.startsWith("/api/automations/auto-1/firings")
      ? Response.json({ error: "服务暂时不可用" }, { status: 500 })
      : undefined,
  );
  expect((await within(runs).findByText(/运行记录加载失败/)).textContent).toBe(
    "运行记录加载失败：服务暂时不可用",
  );
  expect(within(runs).queryByText("还没有运行过")).toBeNull();
});
