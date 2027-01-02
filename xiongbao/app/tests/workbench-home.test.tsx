import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  routineTimeoutMessage,
  SEGMENT_LIMIT_MESSAGE,
} from "@xiongbao/shared/run-stop";
import { authKeys } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import { WorkbenchHome } from "@/skins/xiongbao/workbench-home";
import { settleReactWork } from "./settle-react-work";

/*
 * 工作台首页（聊天工作台 Task 10）：问候、今日六个数（前三格等你处理、可验收、正在运行，设置整理 Task 33）、
 * 今日动态、应用格子（团队版管理员多三张管理磁贴）。API 是个假的，按产品接口的形状回答（不看查询串）；页面和
 * 路由都是真的。时间都用本地时间的构造函数写。
 */

class OfflineWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  onclose = null;
  onerror = null;
  onmessage = null;
  onopen = null;
  close() {}
  send() {}
}

type SignedIn = {
  id: string;
  name: string;
  email: string;
  role: "user" | "admin";
  onboarding: null;
};

const member: SignedIn = {
  id: "alice",
  name: "Alice Park",
  email: "alice@example.com",
  role: "user",
  onboarding: null,
};

const admin: SignedIn = { ...member, id: "root", name: "熊大", role: "admin" };

/** 本地时间 2026-11-<day> hh:mm。 */
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute);

/** 页面上的「现在」：本地时间 11 月 14 日 20:00。 */
const NOW = at(14, 20);

/** 三位已召唤的员工，加上不算的：藏起来的、预设原件、还没召唤的分身。 */
const AGENTS = [
  { id: "a1", name: "代码熊", summonKind: null },
  { id: "a2", name: "小熊会计", summonKind: null },
  { id: "a3", name: "熊宝小管家", summonKind: null },
  { id: "a4", name: "藏起来的", summonKind: null, hidden: true },
  { id: "preset-doctor", name: "暖心医生", summonKind: "preset" },
  {
    id: "avatar-alice",
    name: "Alice 的分身",
    summonKind: "avatar",
    summoned: false,
  },
];

/** 本人员工的 id：上面三位已召唤的。 */
const EMPLOYEE_IDS = ["a1", "a2", "a3"];

let serial = 0;
function card(overrides: Record<string, unknown>) {
  serial += 1;
  return {
    id: `task-${serial}`,
    title: `任务 ${serial}`,
    executorAgentId: "a1",
    source: "chat",
    status: "done",
    channelRef: null,
    deliverableRef: null,
    model: null,
    deviceId: null,
    updatedAt: at(14, 10).toISOString(),
    ...overrides,
  };
}

/** 今天做完两件（一件待查收），还有进行中的、昨天做完的、今天失败的。 */
const TASKS = [
  card({
    title: "短信验证码登录",
    executorAgentId: "a1",
    status: "awaiting_review",
    updatedAt: at(14, 13, 15).toISOString(),
    open: { kind: "channel", id: "c-login" },
  }),
  card({
    title: "核对本月报销单",
    executorAgentId: "a2",
    status: "done",
    updatedAt: at(14, 11, 40).toISOString(),
  }),
  card({
    title: "进行中的",
    status: "running",
    open: { kind: "group", id: "g-running" },
  }),
  card({ title: "失败的", status: "failed" }),
  card({ title: "昨天的", updatedAt: at(13, 23, 59).toISOString() }),
];

/** 一条系统审批的动作：小熊会计要发邮件。 */
const SEND_MAIL = {
  botId: "a2",
  toolRef: "gmail/send",
  scope: "gmail",
  effect: "send",
  threadId: "th-a2",
  args: {},
};

/** 等你的：一个问题，一个待批的动作；已经批过的不算。 */
const INBOX = {
  enabled: true,
  questions: [
    {
      id: "q1",
      botId: "a1",
      threadId: "th-q1",
      channelId: "c-q1",
      question: "用哪个模板？",
      why: null,
      createdAt: at(14, 9).toISOString(),
    },
  ],
  requests: [
    {
      id: "r1",
      status: "pending",
      createdAt: at(14, 9).toISOString(),
      action: SEND_MAIL,
    },
    {
      id: "r2",
      status: "approved",
      createdAt: at(14, 8).toISOString(),
      action: SEND_MAIL,
    },
  ],
};

/** 员工提问：代码熊有一个提问（上面收件箱里那条）和一张确认卡，都在 questions；approvals 是收件箱里那条系统审批。 */
const ATTENTION = {
  bots: [
    {
      agentId: "a1",
      name: "代码熊",
      questions: 2,
      approvals: 0,
      handoffs: 0,
      unread: 0,
      paused: false,
      notify: "all",
      items: 0,
      tasks: { needsInput: 0, ready: 0, failed: 0 },
      waitingIn: "c-a1",
    },
    {
      agentId: "a2",
      name: "小熊会计",
      questions: 0,
      approvals: 1,
      handoffs: 0,
      unread: 0,
      paused: false,
      notify: "all",
      items: 0,
      tasks: { needsInput: 0, ready: 0, failed: 0 },
      waitingIn: "th-a2",
    },
  ],
  lastPingId: null,
};

/** 今晚要跑的：一个定时任务（21:00）、一个自动任务（次日 02:00）；次日 09:00 的不算。 */
const OVERVIEW = [
  {
    agentId: "a1",
    routines: [
      {
        id: "r-tonight",
        instruction: "整理代码评审",
        enabled: true,
        nextRunAt: at(14, 21).toISOString(),
        channelId: "c1",
        lastRun: null,
      },
      {
        id: "r-morning",
        instruction: "早会提醒",
        enabled: true,
        nextRunAt: at(15, 9).toISOString(),
        channelId: "c1",
        lastRun: null,
      },
    ],
    responsibilities: [],
    proactive: [],
    lastActivityAt: null,
  },
];

const AUTOMATIONS = [
  {
    id: "auto-1",
    name: "夜间备份",
    target: { kind: "waker", agentId: "a3" },
    enabled: true,
    maxRuns: null,
    endDate: null,
    runCount: 0,
    createdAt: at(1, 9).toISOString(),
    triggers: [
      {
        id: "trig-1",
        automationId: "auto-1",
        config: { kind: "schedule", cron: "0 2 * * *", timezone: "UTC" },
        enabled: true,
        nextRunAt: at(15, 2).toISOString(),
        hasSecret: false,
        lastError: null,
      },
    ],
  },
];

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
let answers: Map<string, unknown>;
let failing: Set<string>;
let requests: string[];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  requests = [];
  failing = new Set();
  answers = new Map<string, unknown>([
    ["GET /api/agents", { agents: AGENTS }],
    ["GET /api/tasks", { tasks: TASKS }],
    ["GET /api/approvals", INBOX],
    ["GET /api/bots/attention", ATTENTION],
    ["GET /api/bot-tasks", { tasks: [] }],
    ["GET /api/agents/autonomous/all", { autonomous: OVERVIEW }],
    ["GET /api/automations", { automations: AUTOMATIONS }],
    ["GET /api/capabilities", { localEvaluation: false, edition: "team" }],
  ]);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      const key = `${init?.method ?? "GET"} ${path}`;
      requests.push(key);
      if (failing.has(key)) {
        return Response.json({ error: "坏了" }, { status: 500 });
      }
      const answer = answers.get(key);
      if (answer !== undefined) return Response.json(answer);
      return Response.json({ error: "not served" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

/** 页面单独挂在 `/workbench`，旁边几个占位页面，好看格子链到哪。 */
function renderHome(user: SignedIn = member, now: Date = NOW) {
  queryClient.setQueryData(authKeys.currentUser(), user);
  const root = createRootRoute({ component: () => <Outlet /> });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        path: "/workbench",
        getParentRoute: () => root,
        component: () => <WorkbenchHome now={now} />,
      }),
      createRoute({
        path: "/tasks",
        getParentRoute: () => root,
        component: () => <p>任务看板页内容</p>,
      }),
      createRoute({
        path: "/approvals",
        getParentRoute: () => root,
        validateSearch: (search: Record<string, unknown>) => ({
          focus: typeof search.focus === "string" ? search.focus : undefined,
        }),
        component: () => <p>待审批页内容</p>,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/workbench"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, router };
}

/** 一个数：`<dt>` 是名字，紧跟的 `<dd>` 是数。 */
function stat(view: ReturnType<typeof render>, label: string) {
  const stats = within(view.getByRole("region", { name: "今日数据" }));
  const term = stats.getByText(label, { selector: "dt" });
  return term.parentElement?.querySelector("dd")?.textContent ?? "";
}

const APPS: readonly (readonly [string, string])[] = [
  ["任务看板", "/tasks"],
  ["自主工作", "/autonomous"],
  ["Waker", "/reachability"],
  ["人才市场", "/bots"],
  ["能力", "/capabilities"],
  // A13：快捷入口，打开 设置 › 连接与技能 › 连接。
  ["连接", "/settings/connections/apps"],
  ["组团流程", "/pipelines"],
  ["团队 Bot", "/team-bots"],
  ["待审批", "/approvals"],
];

const ADMIN: readonly (readonly [string, string])[] = [
  // A16：改名员工与模型，落到团队的模型一节。
  ["员工与模型", "/settings/models#team-models"],
  ["审计记录", "/settings/approvals/audit"],
  // A18：改名平台管理（三个名字合一），落到 设置 › 团队管理 › 平台管理（U59）。
  ["平台管理", "/settings/team/platform"],
];

describe("工作台首页", () => {
  test.each([
    [at(14, 9), "早上好，Alice Park"],
    [at(14, 15), "下午好，Alice Park"],
    [at(14, 20), "晚上好，Alice Park"],
    [at(15, 1), "晚上好，Alice Park"],
  ] as const)("按本地时间问好（%s）", async (now, expected) => {
    const { view } = renderHome(member, now);
    expect(
      await view.findByRole("heading", { level: 1, name: expected }),
    ).toBeTruthy();
  });

  test("没有名字时用邮箱问好", async () => {
    const { view } = renderHome({ ...member, name: "" });
    expect(
      await view.findByRole("heading", {
        level: 1,
        name: "晚上好，alice@example.com",
      }),
    ).toBeTruthy();
  });

  test("六个数：等你处理、可验收、正在运行，在岗员工、今日完成、今晚定时任务", async () => {
    const { view } = renderHome();
    // 等你处理 = 一条还在等的系统审批 + 代码熊的两个提问（一个提问、一张确认卡）。
    await waitFor(() => expect(stat(view, "等你处理")).toBe("3"));
    await waitFor(() => expect(stat(view, "可验收")).toBe("1"));
    await waitFor(() => expect(stat(view, "正在运行")).toBe("1"));
    await waitFor(() => expect(stat(view, "在岗员工")).toBe("3"));
    await waitFor(() => expect(stat(view, "今日完成")).toBe("2"));
    await waitFor(() => expect(stat(view, "今晚定时任务")).toBe("2"));
    // 「等你确认」并进了「等你处理」（A10）。
    expect(view.queryByText("等你确认")).toBeNull();
  });

  test("前三格依次是 等你处理、可验收、正在运行", async () => {
    const { view } = renderHome();
    const stats = await view.findByRole("region", { name: "今日数据" });
    const terms = Array.from(stats.querySelectorAll("dt")).map(
      (term) => term.textContent,
    );
    expect(terms).toEqual([
      "等你处理",
      "可验收",
      "正在运行",
      "在岗员工",
      "今日完成",
      "今晚定时任务",
    ]);
  });

  test("点等你处理里的一条审批去 /approvals?focus=<id>", async () => {
    const { view, router } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    const toggle = await stats.findByRole("button", { name: "等你处理 3" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const panel = within(stats.getByRole("region", { name: "等你处理" }));
    const links = panel.getAllByRole("link");
    // 员工提问按员工一行（只有提问有数的员工才列），系统审批一条一行排在后面。
    expect(links.map((link) => link.textContent)).toEqual([
      "代码熊 有 2 个问题等你回答",
      "小熊会计 等你批准：send（Gmail）",
    ]);
    // 提问去真有提问的那段对话（收件箱给的），不是 attention 的 waitingIn（c-a1）。
    expect(links[0]?.getAttribute("href")).toBe("/channel/c-q1");
    expect(links[1]?.getAttribute("href")).toBe("/approvals?focus=r1");
    fireEvent.click(links[1] as HTMLElement);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/approvals"),
    );
    expect(router.state.location.search).toEqual({ focus: "r1" });
    expect(await view.findByText("待审批页内容")).toBeTruthy();
  });

  test("交活中途员工提问时，首页等你处理计入，且不与审批重复", async () => {
    // 「你的任务」里两件在等你：bt1 的对话（线程 th-a2）里员工问了一个问题，那条系统审批 r1 也在这段对话里；
    // bt3 的对话里只有员工的一个提问。attention 不数任务对话里的提问（服务端 `inListedTask`），这两件任务
    // 变成 needs_input。
    answers.set("GET /api/bot-tasks", {
      tasks: [
        {
          id: "bt1",
          agentId: "a2",
          channelId: "c-task",
          threadId: "th-a2",
          title: "整理报销单",
          status: "needs_input",
        },
        {
          id: "bt2",
          agentId: "a3",
          channelId: "c-other",
          threadId: "th-other",
          title: "还在做的",
          status: "working",
        },
        {
          id: "bt3",
          agentId: "a1",
          channelId: "c-ask",
          threadId: "th-ask",
          title: "查一下竞品",
          status: "needs_input",
        },
      ],
    });
    const { view } = renderHome();
    // 两件任务 + 代码熊的两个提问 = 4。r1 在 bt1 里，不再单算（单算是 5）；不补任务里的提问是 3。
    await waitFor(() => expect(stat(view, "等你处理")).toBe("4"));
    const stats = within(view.getByRole("region", { name: "今日数据" }));
    fireEvent.click(stats.getByRole("button", { name: "等你处理 4" }));
    const links = within(
      stats.getByRole("region", { name: "等你处理" }),
    ).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "小熊会计 的任务「整理报销单」在等你处理",
      "代码熊 的任务「查一下竞品」在等你处理",
      "代码熊 有 2 个问题等你回答",
    ]);
    // 任务一行去那件任务的对话：审批、提问和确认卡都在那里。
    expect(links[0]?.getAttribute("href")).toBe("/channel/c-task");
  });

  test("「你的任务」读不到时等你处理画「—」（不知道哪些提问被算在任务上）", async () => {
    failing.add("GET /api/bot-tasks");
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "等你处理")).toContain("读不到"), {
      timeout: 4000,
    });
  });

  test("只有确认卡的员工：收件箱里没有它的提问，去它的「动态」页", async () => {
    answers.set("GET /api/bots/attention", {
      ...ATTENTION,
      bots: [
        ...ATTENTION.bots,
        {
          ...ATTENTION.bots[0],
          agentId: "a3",
          name: "熊宝小管家",
          questions: 1,
        },
      ],
    });
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "等你处理")).toBe("4"));
    const stats = within(view.getByRole("region", { name: "今日数据" }));
    fireEvent.click(stats.getByRole("button", { name: "等你处理 4" }));
    const panel = within(stats.getByRole("region", { name: "等你处理" }));
    expect(
      panel
        .getByRole("link", { name: "熊宝小管家 有 1 个问题等你回答" })
        .getAttribute("href"),
    ).toBe("/bots/a3/activity");
  });

  test("列不下时「还有 N 件」按件数算：员工提问一行可能是好几件", async () => {
    answers.set("GET /api/approvals", {
      ...INBOX,
      requests: [],
      questions: [],
    });
    answers.set("GET /api/bots/attention", {
      ...ATTENTION,
      bots: Array.from({ length: 12 }, (_, index) => ({
        ...ATTENTION.bots[0],
        agentId: `bot-${index}`,
        name: `员工 ${index}`,
        questions: 2,
      })),
    });
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "等你处理")).toBe("24"));
    const stats = within(view.getByRole("region", { name: "今日数据" }));
    fireEvent.click(stats.getByRole("button", { name: "等你处理 24" }));
    const links = within(
      stats.getByRole("region", { name: "等你处理" }),
    ).getAllByRole("link");
    // 列了 10 行，共 20 件；还剩 4 件（两行）。
    expect(links).toHaveLength(11);
    expect(links.at(-1)?.textContent).toBe("还有 4 件");
    expect(links.at(-1)?.getAttribute("href")).toBe("/approvals");
  });

  test("收起时按钮的 aria-controls 不指向不存在的清单，展开时指向它", async () => {
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    const toggle = await stats.findByRole("button", { name: "等你处理 3" });
    expect(toggle.hasAttribute("aria-controls")).toBe(false);
    fireEvent.click(toggle);
    const controls = toggle.getAttribute("aria-controls") ?? "";
    expect(document.getElementById(controls)?.getAttribute("aria-label")).toBe(
      "等你处理",
    );
    fireEvent.click(toggle);
    expect(toggle.hasAttribute("aria-controls")).toBe(false);
    // 其他两格收起时也一样。
    for (const name of ["可验收 1", "正在运行 1"]) {
      expect(
        stats.getByRole("button", { name }).hasAttribute("aria-controls"),
      ).toBe(false);
    }
  });

  test("可验收的一件去它的对话并滚到交付卡，正在运行的一件去它的对话", async () => {
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    fireEvent.click(await stats.findByRole("button", { name: "可验收 1" }));
    const accept = within(stats.getByRole("region", { name: "可验收" }));
    const delivery = accept.getByRole("link", {
      name: "代码熊 已提交「短信验证码登录」，待验收",
    });
    expect(delivery.getAttribute("href")).toBe(
      `/channel/c-login?card=${encodeURIComponent(TASKS[0]?.id ?? "")}`,
    );
    // 同一时间只开一格。
    fireEvent.click(stats.getByRole("button", { name: "正在运行 1" }));
    expect(stats.queryByRole("region", { name: "可验收" })).toBeNull();
    const running = within(stats.getByRole("region", { name: "正在运行" }));
    expect(
      running
        .getByRole("link", { name: "代码熊 正在做「进行中的」" })
        .getAttribute("href"),
    ).toBe("/group/g-running");
    // 再点一下收起。
    fireEvent.click(stats.getByRole("button", { name: "正在运行 1" }));
    expect(stats.queryByRole("region", { name: "正在运行" })).toBeNull();
  });

  test("在对话外面跑的活（没有对话可去）去它的详情页；一件都没有时直说", async () => {
    answers.set("GET /api/tasks", {
      tasks: [
        card({
          id: "flow-card",
          title: "流程里的",
          status: "running",
          open: { kind: "pipeline", id: "run-1" },
        }),
      ],
    });
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    fireEvent.click(await stats.findByRole("button", { name: "正在运行 1" }));
    expect(
      within(stats.getByRole("region", { name: "正在运行" }))
        .getByRole("link", { name: "代码熊 正在做「流程里的」" })
        .getAttribute("href"),
    ).toBe("/tasks/flow-card");
    fireEvent.click(stats.getByRole("button", { name: "可验收 0" }));
    expect(
      within(stats.getByRole("region", { name: "可验收" })).getByText(
        "现在没有待验收的成果。",
      ),
    ).toBeTruthy();
  });

  test("上一轮出错的活仍计入正在运行，清单写「上一轮出错了」，不写「正在做」", async () => {
    // 一轮失败时服务器不改卡的状态，卡仍是 running，只记 lastError；下一轮成功才清掉。
    answers.set("GET /api/tasks", {
      tasks: [
        card({
          id: "failed-round",
          title: "整理门店报表",
          status: "running",
          lastError: "模型服务暂时不可用",
          open: { kind: "channel", id: "c-report" },
        }),
        card({
          id: "still-going",
          title: "核对库存",
          status: "running",
          lastError: null,
          open: { kind: "channel", id: "c-stock" },
        }),
      ],
    });
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    // 数字不变：两件都算。
    fireEvent.click(await stats.findByRole("button", { name: "正在运行 2" }));
    const running = within(stats.getByRole("region", { name: "正在运行" }));
    const failed = running.getByRole("link", {
      name: "代码熊 手上的「整理门店报表」上一轮出错了",
    });
    expect(failed.getAttribute("href")).toBe("/channel/c-report");
    expect(running.queryByText(/正在做「整理门店报表」/)).toBeNull();
    expect(running.queryByText(/受阻/)).toBeNull();
    expect(
      running.getByRole("link", { name: "代码熊 正在做「核对库存」" }),
    ).toBeTruthy();
  });

  test("上一轮被停下的活写「上一轮被停下了：<原因>」，真出错的照旧写「上一轮出错了」", async () => {
    answers.set("GET /api/tasks", {
      tasks: [
        card({
          id: "stopped-round",
          title: "整理门店报表",
          status: "running",
          lastError: SEGMENT_LIMIT_MESSAGE,
          open: { kind: "channel", id: "c-report" },
        }),
        card({
          id: "timed-out",
          title: "汇总周报",
          status: "running",
          lastError: routineTimeoutMessage(1500),
          open: { kind: "channel", id: "c-weekly" },
        }),
        card({
          id: "broken-round",
          title: "核对库存",
          status: "running",
          lastError: "ECONNRESET",
          open: { kind: "channel", id: "c-stock" },
        }),
      ],
    });
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    fireEvent.click(await stats.findByRole("button", { name: "正在运行 3" }));
    const running = within(stats.getByRole("region", { name: "正在运行" }));
    expect(
      running
        .getByRole("link", {
          name: "代码熊 手上的「整理门店报表」上一轮被停下了：步数到顶",
        })
        .getAttribute("href"),
    ).toBe("/channel/c-report");
    expect(
      running.getByRole("link", {
        name: "代码熊 手上的「汇总周报」上一轮被停下了：超时 1500 秒",
      }),
    ).toBeTruthy();
    expect(
      running.getByRole("link", {
        name: "代码熊 手上的「核对库存」上一轮出错了",
      }),
    ).toBeTruthy();
    expect(running.queryByText(/「整理门店报表」上一轮出错了/)).toBeNull();
    expect(running.queryByText(/「汇总周报」上一轮出错了/)).toBeNull();
  });

  test("处理后数字和清单一起变：和待审批页、侧栏读的是同一批查询", async () => {
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "等你处理")).toBe("3"));
    // 在待审批页批了那条：收件箱里没有还在等的了，刷新同一个查询键。
    answers.set("GET /api/approvals", {
      ...INBOX,
      requests: INBOX.requests.map((request) => ({
        ...request,
        status: "approved",
      })),
    });
    await queryClient.invalidateQueries({ queryKey: ["approvals"] });
    await waitFor(() => expect(stat(view, "等你处理")).toBe("2"));
    // 在对话里验收了那件交付：看板的卡变成已完成，刷新 `["tasks"]`。
    answers.set("GET /api/tasks", {
      tasks: TASKS.map((task) =>
        task.status === "awaiting_review" ? { ...task, status: "done" } : task,
      ),
    });
    await queryClient.invalidateQueries({ queryKey: ["tasks"] });
    await waitFor(() => expect(stat(view, "可验收")).toBe("0"));
  });

  test("员工提问读不到时等你处理画「—」，别的格子照常", async () => {
    failing.add("GET /api/bots/attention");
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "可验收")).toBe("1"));
    await waitFor(() => expect(stat(view, "等你处理")).toContain("读不到"), {
      timeout: 4000,
    });
    expect(stat(view, "等你处理")).toContain("—");
    // 读不到的格子点不开。
    const stats = within(view.getByRole("region", { name: "今日数据" }));
    expect(stats.queryByRole("button", { name: /等你处理/ })).toBeNull();
  });

  test("任务看板按全部时间读（今天做完的也可能是很早以前建的）", async () => {
    renderHome();
    await waitFor(() => expect(requests).toContain("GET /api/tasks"));
    // 读的是 `period=all`：时间窗按建卡时间算，月初建、今天做完的卡不能被窗口挡在外面。
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return Response.json({ tasks: [] });
      },
      { preconnect: originalFetch.preconnect },
    );
    await queryClient.refetchQueries({ queryKey: ["tasks"] });
    expect(calls.some((url) => url.includes("/api/tasks?period=all"))).toBe(
      true,
    );
  });

  test("只按本人的员工、每种状态（做完了的两种和正在做的）各读一次：别人的卡挤不掉这几种", async () => {
    renderHome();
    await waitFor(() => expect(requests).toContain("GET /api/tasks"));
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return Response.json({ tasks: [] });
      },
      { preconnect: originalFetch.preconnect },
    );
    await queryClient.refetchQueries({ queryKey: ["tasks"] });
    const reads = calls
      .filter((url) => url.includes("/api/tasks?"))
      .map((url) => new URL(url, "http://localhost/").searchParams);
    expect(reads.map((query) => query.get("status")).sort()).toEqual([
      "awaiting_review",
      "done",
      "running",
    ]);
    for (const query of reads) {
      expect(query.get("period")).toBe("all");
      expect(query.get("executors")?.split(",").sort()).toEqual(EMPLOYEE_IDS);
    }
  });

  test("读不到的来源画「—」，不编 0；读到的照常画", async () => {
    failing.add("GET /api/tasks");
    failing.add("GET /api/automations");
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "在岗员工")).toBe("3"));
    await waitFor(() => expect(stat(view, "等你处理")).toBe("3"));
    // 失败的读会重试一次，给它时间。
    await waitFor(() => expect(stat(view, "今日完成")).toContain("读不到"), {
      timeout: 4000,
    });
    expect(stat(view, "今日完成")).toContain("—");
    expect(stat(view, "今日完成")).not.toContain("0");
    // 可验收、正在运行和今日完成是同一批读，一起读不到。
    expect(stat(view, "可验收")).toContain("读不到");
    expect(stat(view, "正在运行")).toContain("读不到");
    await waitFor(
      () => expect(stat(view, "今晚定时任务")).toContain("读不到"),
      { timeout: 4000 },
    );
    expect(stat(view, "今晚定时任务")).toContain("—");
    // 今日动态也说读不到，不说「今天还没有」。
    const feed = within(view.getByRole("region", { name: "今日动态" }));
    expect(await feed.findByText("读不到今天的任务。")).toBeTruthy();
  });

  test("还在读的时候也只画「—」", async () => {
    globalThis.fetch = Object.assign(() => new Promise<Response>(() => {}), {
      preconnect: originalFetch.preconnect,
    });
    const { view } = renderHome();
    await view.findByRole("region", { name: "今日数据" });
    for (const label of [
      "等你处理",
      "可验收",
      "正在运行",
      "在岗员工",
      "今日完成",
      "今晚定时任务",
    ]) {
      expect(stat(view, label)).toContain("—");
    }
  });

  test("今日动态：谁做完了什么，按时间倒序", async () => {
    const { view } = renderHome();
    const feed = within(await view.findByRole("region", { name: "今日动态" }));
    const items = await feed.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "代码熊 完成了「短信验证码登录」13:15",
      "小熊会计 完成了「核对本月报销单」11:40",
    ]);
    expect(items[0]?.querySelector("time")?.getAttribute("datetime")).toBe(
      at(14, 13, 15).toISOString(),
    );
  });

  test("员工只答了一段话就交了的：不写「已提交」「完成了」，照写只答了一段话", async () => {
    answers.set("GET /api/tasks", {
      tasks: [
        card({
          title: "昨天有几单",
          status: "awaiting_review",
          open: { kind: "channel", id: "c-words" },
          deliverableRef: {
            kind: "deliverable",
            wordsOnly: true,
            notes: ["员工接着做的这一轮只答了一段话，没有动手。", "12 单。"],
          },
        }),
      ],
    });
    const { view } = renderHome();
    const stats = within(await view.findByRole("region", { name: "今日数据" }));
    fireEvent.click(await stats.findByRole("button", { name: "可验收 1" }));
    const accept = within(stats.getByRole("region", { name: "可验收" }));
    accept.getByRole("link", {
      name: "代码熊 只答了一段话「昨天有几单」，待你看够不够",
    });
    const feed = within(await view.findByRole("region", { name: "今日动态" }));
    await feed.findByText("今天还没有做完的任务。");
  });

  test("今日动态最多 10 条", async () => {
    answers.set("GET /api/tasks", {
      tasks: Array.from({ length: 14 }, (_, index) =>
        card({
          title: `第 ${index} 件`,
          updatedAt: at(14, 1 + index).toISOString(),
        }),
      ),
    });
    const { view } = renderHome();
    const feed = within(await view.findByRole("region", { name: "今日动态" }));
    await waitFor(() => expect(feed.getAllByRole("listitem")).toHaveLength(10));
    expect(feed.getAllByRole("listitem")[0]?.textContent).toContain("第 13 件");
  });

  test("今天还没有做完的任务时直说", async () => {
    answers.set("GET /api/tasks", { tasks: [] });
    const { view } = renderHome();
    const feed = within(await view.findByRole("region", { name: "今日动态" }));
    expect(await feed.findByText("今天还没有做完的任务。")).toBeTruthy();
  });

  test("应用格子链到各自的页面，没有「整理今日日报」", async () => {
    const { view } = renderHome();
    const apps = within(await view.findByRole("region", { name: "应用" }));
    for (const [label, href] of APPS) {
      expect(apps.getByRole("link", { name: label }).getAttribute("href")).toBe(
        href,
      );
    }
    expect(view.queryByText("整理今日日报")).toBeNull();
    expect(view.queryByText(/日报/)).toBeNull();
  });

  test("「待审批」格子的说明是「等你拍板」", async () => {
    const { view } = renderHome();
    const apps = within(await view.findByRole("region", { name: "应用" }));
    const link = apps.getByRole("link", { name: "待审批" });
    const detail = document.getElementById(
      link.getAttribute("aria-describedby") ?? "",
    );
    expect(detail?.textContent).toBe("等你拍板");
  });

  test("没有「教员工做事」，也不再读 /api/browser", async () => {
    const { view } = renderHome();
    await view.findByRole("region", { name: "应用" });
    await waitFor(() => expect(requests).toContain("GET /api/capabilities"));
    await settleReactWork();
    expect(view.queryByRole("link", { name: "教员工做事" })).toBeNull();
    expect(requests).not.toContain("GET /api/browser");
  });

  test("成员看不到管理磁贴", async () => {
    const { view } = renderHome(member);
    await view.findByRole("region", { name: "应用" });
    await waitFor(() => expect(requests).toContain("GET /api/capabilities"));
    await settleReactWork();
    for (const [label] of ADMIN) {
      expect(view.queryByText(label)).toBeNull();
    }
  });

  test("首页管理磁贴：员工与模型、审计记录、平台管理，指新地址", async () => {
    const { view } = renderHome(admin);
    // 管理区标题删了（§8）：三张磁贴排在应用格子的最后，写着「仅管理员」。
    const apps = within(await view.findByRole("region", { name: "应用" }));
    await apps.findByRole("link", { name: "员工与模型" });
    const links = apps.getAllByRole("link");
    expect(
      links
        .slice(-ADMIN.length)
        .map((link) => [
          link.querySelector("span:not([aria-hidden])")?.textContent ?? "",
          link.getAttribute("href") ?? "",
        ]),
    ).toEqual(ADMIN.map(([label, href]) => [label, href]));
    for (const link of links.slice(-ADMIN.length)) {
      const detail = document.getElementById(
        link.getAttribute("aria-describedby") ?? "",
      );
      expect(detail?.textContent).toBe("仅管理员");
    }
    // 没有「管理」标题或区，也没有退役的磁贴名。
    expect(view.queryByRole("region", { name: "管理" })).toBeNull();
    expect(view.queryByRole("heading", { name: "管理" })).toBeNull();
    for (const old of ["模型与套餐", "平台设置"]) {
      expect(view.queryByText(old)).toBeNull();
    }
  });

  test("个人版没有人管理别人，管理员也看不到管理磁贴", async () => {
    answers.set("GET /api/capabilities", {
      localEvaluation: false,
      edition: "personal",
    });
    const { view } = renderHome(admin);
    await view.findByRole("region", { name: "应用" });
    await waitFor(() => expect(requests).toContain("GET /api/capabilities"));
    await settleReactWork();
    for (const [label] of ADMIN) {
      expect(view.queryByText(label)).toBeNull();
    }
  });

  test("版本还没读到时不画管理磁贴（不先当成团队版，免得个人版的管理员看见它一闪）", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(String(input), "http://localhost/").pathname ===
        "/api/capabilities"
          ? new Promise<Response>(() => {})
          : answer(input, init),
      { preconnect: originalFetch.preconnect },
    );
    const { view } = renderHome(admin);
    await view.findByRole("region", { name: "应用" });
    await settleReactWork();
    for (const [label] of ADMIN) {
      expect(view.queryByText(label)).toBeNull();
    }
  });

  test("版本读不到时按团队版（与设置受众同一判断）：管理员看得到管理磁贴", async () => {
    answers.delete("GET /api/capabilities");
    const { view } = renderHome(admin);
    const apps = within(await view.findByRole("region", { name: "应用" }));
    expect(
      (
        await apps.findByRole("link", { name: "平台管理" }, { timeout: 5000 })
      ).getAttribute("href"),
    ).toBe("/settings/team/platform");
  }, 10000);

  test("今日完成和今日动态只算本人的员工做完的、没归档的，和「在岗员工」对得上", async () => {
    answers.set("GET /api/tasks", {
      tasks: [
        ...TASKS,
        // 工作区里同事的员工做完的：不是这个人的员工，不算。
        card({
          title: "同事员工做完的",
          executorAgentId: "teammate-bot",
          updatedAt: at(14, 15).toISOString(),
        }),
        // 今天归档的：归档把更新时间刷成了归档那一刻，不是今天做完的。
        card({
          title: "归档了的",
          executorAgentId: "a3",
          updatedAt: at(14, 16).toISOString(),
          archivedAt: at(14, 16).toISOString(),
        }),
      ],
    });
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "在岗员工")).toBe("3"));
    await waitFor(() => expect(stat(view, "今日完成")).toBe("2"));
    const feed = within(await view.findByRole("region", { name: "今日动态" }));
    const items = await feed.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "代码熊 完成了「短信验证码登录」13:15",
      "小熊会计 完成了「核对本月报销单」11:40",
    ]);
  });

  test("员工名单读不到时，今日完成也画「—」（不知道该数谁的）", async () => {
    failing.add("GET /api/agents");
    const { view } = renderHome();
    await waitFor(() => expect(stat(view, "今日完成")).toContain("读不到"), {
      timeout: 4000,
    });
    expect(stat(view, "今日完成")).toContain("—");
  });

  test("手机上不横向溢出：页面一列是 minmax(0,1fr)、两边留白，六个数三列两行，应用格子双列不溢出", async () => {
    const { view } = renderHome();
    const heading = await view.findByRole("heading", { level: 1 });
    const page = heading.closest("header")?.parentElement as HTMLElement;
    // 默认的 `auto` 列会被今日动态里不换行的长标题撑宽，整页（连同四个数、应用格子）就伸出屏幕右边。
    expect(page.className).toContain("grid-cols-[minmax(0,1fr)]");
    expect(page.className).toContain("px-[13px]");
    expect(page.className).toContain("md:px-[26px]");
    expect(heading.className).toContain("[overflow-wrap:anywhere]");

    const stats = view.getByRole("region", { name: "今日数据" });
    const list = stats.querySelector("dl") as HTMLElement;
    // 手机上也是三列：前三格（等你处理、可验收、正在运行）总在第一行。
    expect(list.className.split(" ")).toContain("grid-cols-3");
    for (const tile of Array.from(list.children)) {
      expect(tile.className.split(" ")).toContain("min-w-0");
    }

    const apps = within(view.getByRole("region", { name: "应用" }));
    const grid = apps.getByRole("list");
    // 手机上双列、均分宽度；够宽时每格至少 176px 自适应列数。
    expect(grid.className.split(" ")).toContain("grid-cols-2");
    expect(grid.className).toContain(
      "md:grid-cols-[repeat(auto-fill,minmax(176px,1fr))]",
    );
    expect(grid.className).not.toMatch(/(^| )grid-cols-\[repeat\(auto-fill/);
    for (const item of apps.getAllByRole("listitem")) {
      expect(item.className.split(" ")).toContain("min-w-0");
      expect(
        (item.firstElementChild as HTMLElement).className.split(" "),
      ).toContain("min-w-0");
    }
  });

  test("只从 `--wb-*` 令牌取色，不写死白色", () => {
    const source = readFileSync(
      new URL("../src/skins/xiongbao/workbench-home.tsx", import.meta.url),
      "utf8",
    );
    expect(source).toContain("--wb-app-");
    expect(source).toContain("TONE.card");
    expect(source).not.toMatch(/bg-white|#fff\b|#ffffff|text-white/i);
  });
});
