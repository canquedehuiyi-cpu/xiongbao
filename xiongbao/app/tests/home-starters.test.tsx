/*
 * 首页起点（settings consolidation §5.7.1、T03）：「开始新对话」下面的三张示例，只显示当前走得通的。点一张只
 * 把交办草稿填进输入框、收件人选成推荐员工，不发送；没有可派发员工时不画示例，只给一行去选模型。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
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
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { agentKeys } from "@/lib/agents/queries";
import type { AgentReadiness } from "@/lib/agents/readiness";
import { authKeys } from "@/lib/auth/queries";
import { takeFailedStart } from "@/lib/channels/pending-start";
import { channelKeys } from "@/lib/channels/queries";
import { availableStarters, recommendBot, STARTERS } from "@/lib/home/starters";
import { wakerGroupKeys } from "@/lib/waker-groups/queries";
import { Route as HomeRoute } from "@/routes/_authed/_app/index";
import { settleReactWork } from "./settle-react-work";

type Sent = { url: string; method: string };
const sent: Sent[] = [];
let respond: (request: Sent) => Promise<Response> | Response | undefined;
let originalFetch: typeof fetch;
const clients: QueryClient[] = [];
/** `/` mounts the rich-text composer as well, so a find there needs more than the default second. */
const SLOW = { timeout: 5000 };

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:3010" });
  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = { url: String(input), method: init?.method ?? "GET" };
      sent.push(request);
      return (
        (await respond(request)) ??
        Response.json({ error: "not served" }, { status: 404 })
      );
    },
    { preconnect: originalFetch.preconnect },
  );
});
beforeEach(() => {
  window.localStorage.clear();
  sent.length = 0;
  respond = () => undefined;
});
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.length = 0;
});
afterAll(async () => {
  await settleReactWork();
  globalThis.fetch = originalFetch;
  GlobalRegistrator.unregister();
});

function agent(id: string, name: string, mine = true) {
  return {
    id,
    name,
    title: "",
    roleDescription: "",
    avatarSeed: id,
    visibility: "private",
    hidden: false,
    pinned: false,
    mine,
    summonKind: null,
    summoned: true,
  };
}

function readiness(
  agentId: string,
  verdict: AgentReadiness["verdict"],
): AgentReadiness {
  return {
    agentId,
    kind: "built_in",
    model: "qwen-max",
    source: "deployment_default",
    deploymentDefault: "qwen-max",
    lastTest: null,
    verdict,
    reason: verdict === "blocked" ? "no_model" : null,
  };
}

function app(key: string, extra: Record<string, unknown> = {}) {
  return {
    key,
    displayName: key,
    logo: null,
    provider: "catalogue",
    account: "personal",
    connect: "oauth",
    authScheme: null,
    accountMode: "personal",
    state: "ready",
    unavailable: null,
    accountHolder: "you",
    asksFirst: false,
    granted: true,
    ...extra,
  };
}

type Setup = {
  verdicts: Record<string, AgentReadiness["verdict"]>;
  /** 已连接的应用；`deployment` 是团队账号的那一行。 */
  connected?: (string | { serverId: string; holder: "deployment" })[];
  /** 每位员工拿到的应用；对象可以改写应用的字段（如 `accountHolder`）。 */
  apps?: Record<
    string,
    (string | { key: string; extra: Record<string, unknown> })[]
  >;
  /** 本人的偏好；不给就回 404。 */
  preferences?: Record<string, unknown>;
  /** 读 readiness 时一直不回。 */
  holdReadiness?: boolean;
};

/** 按 `Setup` 回答首页起点读的三种请求。 */
function serve(setup: Setup) {
  respond = ({ url }) => {
    const ready = url.match(/^\/api\/agents\/([^/]+)\/readiness$/);
    if (ready?.[1]) {
      if (setup.holdReadiness) return new Promise<Response>(() => {});
      const id = decodeURIComponent(ready[1]);
      const verdict = setup.verdicts[id];
      return verdict
        ? Response.json(readiness(id, verdict))
        : Response.json({ error: "没有这位员工" }, { status: 404 });
    }
    if (url === "/api/plugins/connections?shared=1")
      return Response.json({
        connections: (setup.connected ?? []).map((row) => ({
          ...(typeof row === "string" ? { serverId: row } : row),
          scope: "",
          connectedAt: "2026-11-01T00:00:00Z",
        })),
        redirectUri: null,
      });
    const apps = url.match(/^\/api\/plugins\/for\/([^/]+)\/apps$/);
    if (apps?.[1])
      return Response.json({
        apps: (setup.apps?.[decodeURIComponent(apps[1])] ?? []).map((entry) =>
          typeof entry === "string" ? app(entry) : app(entry.key, entry.extra),
        ),
      });
    if (url === "/api/settings/preferences" && setup.preferences)
      return Response.json({ preferences: setup.preferences });
    return undefined;
  };
}

const AGENTS = [
  agent("bot-blocked", "没模型的员工"),
  agent("bot-untested", "小周"),
  agent("bot-ready", "小林"),
];

function renderHome(agents: unknown[] = AGENTS) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(queryClient);
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user",
    email: "user@example.com",
    name: "熊宝用户",
    role: "user",
    onboarding: null,
  });
  queryClient.setQueryData(agentKeys.list(false), agents);
  queryClient.setQueryData(wakerGroupKeys.list(), []);
  queryClient.setQueryData(channelKeys.list(), {
    pages: [{ channels: [], nextCursor: null }],
    pageParams: [""],
  });
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const routeTree = rootRoute.addChildren([
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      validateSearch: HomeRoute.options.validateSearch,
      component: HomeRoute.options.component,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/start/$startId",
      component: () => <p>Starting</p>,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings/models",
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots",
      component: () => null,
    }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots/$agentId/setup",
      component: () => null,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, router };
}

async function starters(view: ReturnType<typeof renderHome>["view"]) {
  return within(await view.findByRole("region", { name: "示例" }, SLOW));
}

function labels(region: ReturnType<typeof within>) {
  return region
    .getAllByRole("button")
    .map(
      (card: HTMLElement) =>
        card.querySelector("[data-starter-label]")?.textContent,
    );
}

/** 输入框里的各行：编辑器用 `<br>` 换行。 */
function boxLines(box: HTMLElement): string[] {
  return [...box.childNodes]
    .map((node) => (node.nodeName === "BR" ? "\n" : (node.textContent ?? "")))
    .join("")
    .split("\n");
}

const ASK_MODEL = "先给员工选一个能用的模型";

test("有可派发员工时显示三张示例；没连网盘不显示第三张", async () => {
  serve({
    verdicts: {
      "bot-blocked": "blocked",
      "bot-untested": "untested",
      "bot-ready": "ready",
    },
  });
  const first = renderHome();
  expect(labels(await starters(first.view))).toEqual([
    "整理这份附件",
    "在工作区生成清单",
  ]);
  expect(first.view.queryByText(ASK_MODEL)).toBeNull();
  cleanup();

  serve({
    verdicts: {
      "bot-blocked": "blocked",
      "bot-untested": "untested",
      "bot-ready": "ready",
    },
    connected: ["baidu-netdisk"],
    apps: { "bot-ready": ["baidu-netdisk"] },
  });
  const second = renderHome();
  const region = await starters(second.view);
  await waitFor(() =>
    expect(labels(region)).toEqual([
      "整理这份附件",
      "在工作区生成清单",
      "列出我能读取的网盘资料",
    ]),
  );
  // 网盘示例交给拿到网盘应用的那位，不是第一位可派发的。
  expect(
    region.getByRole("button", { name: /列出我能读取的网盘资料/ }).textContent,
  ).toContain("小林");
  expect(
    region.getByRole("button", { name: /整理这份附件/ }).textContent,
  ).toContain("小周");
});

test("没有可派发员工：不显示示例，显示「先给员工选一个能用的模型」并链到 /settings/models#model-status", async () => {
  serve({
    verdicts: {
      "bot-blocked": "blocked",
      "bot-untested": "blocked",
      "bot-ready": "remote",
    },
  });
  const { view } = renderHome();
  const link = await view.findByRole("link", { name: ASK_MODEL }, SLOW);
  expect(link.getAttribute("href")).toBe("/settings/models#model-status");
  expect(view.queryByRole("region", { name: "示例" })).toBeNull();
  expect(view.queryByText("整理这份附件")).toBeNull();
});

describe("一位都派不了活：「先选模型」只算本人的员工（终审 #21）", () => {
  const SHARED_NOTE =
    "共享给你的员工现在都派不了活，要等它们的主人先选好模型。";
  const OTHERS = [
    agent("bot-shared", "同事的员工", false),
    agent("bot-team", "团队员工", false),
  ];
  const ALL_BLOCKED = {
    "bot-shared": "blocked",
    "bot-team": "remote",
    "bot-blocked": "blocked",
    "bot-untested": "blocked",
  } as const;

  test("只有别人的员工卡住：不画链接，只说一句", async () => {
    serve({ verdicts: ALL_BLOCKED });
    const { view } = renderHome(OTHERS);
    expect(await view.findByText(SHARED_NOTE, undefined, SLOW)).toBeTruthy();
    expect(view.queryByRole("link", { name: /选一个能用的模型/ })).toBeNull();
    expect(view.queryByRole("region", { name: "示例" })).toBeNull();
  });

  test("只有一位自己的员工卡住：链接写它的名字，直达它的设置", async () => {
    serve({ verdicts: ALL_BLOCKED });
    const { view, router } = renderHome([agent("bot-blocked", "没模型的员工")]);
    const link = await view.findByRole(
      "link",
      { name: "先给没模型的员工选一个能用的模型" },
      SLOW,
    );
    expect(link.getAttribute("href")).toBe("/bots/bot-blocked/setup");
    expect(view.queryByText(SHARED_NOTE)).toBeNull();
    await userEvent.click(link);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/bots/bot-blocked/setup"),
    );
  });

  test("几位自己的员工卡住：去「员工能不能跑」", async () => {
    serve({ verdicts: ALL_BLOCKED });
    const { view } = renderHome([
      agent("bot-blocked", "没模型的员工"),
      agent("bot-untested", "小周"),
    ]);
    const link = await view.findByRole("link", { name: ASK_MODEL }, SLOW);
    expect(link.getAttribute("href")).toBe("/settings/models#model-status");
  });

  test("自己的和别人的都卡住：只按自己的算", async () => {
    serve({ verdicts: ALL_BLOCKED });
    const one = renderHome([...OTHERS, agent("bot-blocked", "没模型的员工")]);
    expect(
      (
        await one.view.findByRole(
          "link",
          { name: "先给没模型的员工选一个能用的模型" },
          SLOW,
        )
      ).getAttribute("href"),
    ).toBe("/bots/bot-blocked/setup");
    expect(one.view.queryByText(SHARED_NOTE)).toBeNull();
    cleanup();

    const several = renderHome([
      agent("bot-blocked", "没模型的员工"),
      ...OTHERS,
      agent("bot-untested", "小周"),
    ]);
    expect(
      (
        await several.view.findByRole("link", { name: ASK_MODEL }, SLOW)
      ).getAttribute("href"),
    ).toBe("/settings/models#model-status");
  });

  test("别人的员工能派活：照常画示例，交给它", async () => {
    serve({ verdicts: { ...ALL_BLOCKED, "bot-shared": "ready" } });
    const { view } = renderHome([
      agent("bot-blocked", "没模型的员工"),
      ...OTHERS,
    ]);
    const region = await starters(view);
    expect(
      region.getByRole("button", { name: /整理这份附件/ }).textContent,
    ).toContain("同事的员工");
    expect(view.queryByRole("link", { name: /选一个能用的模型/ })).toBeNull();
  });
});

test("readiness 还在读时，示例和「先选模型」都不画", async () => {
  serve({ verdicts: {}, holdReadiness: true });
  const { view } = renderHome();
  await view.findByRole("textbox", { name: "消息" }, SLOW);
  await waitFor(() =>
    expect(
      sent.filter((request) => request.url.endsWith("/readiness")),
    ).toHaveLength(AGENTS.length),
  );
  expect(view.queryByRole("region", { name: "示例" })).toBeNull();
  expect(view.queryByText(ASK_MODEL)).toBeNull();
});

test("点「整理这份附件」：草稿开头是员工、资料、预期产物、验收条件四项，收件人是推荐员工，没有发送", async () => {
  serve({
    verdicts: {
      "bot-blocked": "blocked",
      "bot-untested": "untested",
      "bot-ready": "ready",
    },
  });
  const { view, router } = renderHome();
  const region = await starters(view);
  await userEvent.click(region.getByRole("button", { name: /整理这份附件/ }));
  const box = await view.findByRole("textbox", { name: "消息" });
  await waitFor(() => expect(box.textContent).toContain("资料："));
  const lines = boxLines(box);
  expect(lines.slice(0, 4).map((line) => line.split("：")[0])).toEqual([
    "员工",
    "资料",
    "预期产物",
    "验收条件",
  ]);
  expect(lines[0]).toBe("员工：@小周");
  const recipients = [...box.querySelectorAll("[data-chip-trigger='@']")].map(
    (chip) => chip.getAttribute("data-chip-value"),
  );
  expect(recipients).toEqual(["bot-untested"]);
  expect(router.state.location.pathname).toBe("/");
  expect(sent.filter((request) => request.method !== "GET")).toEqual([]);
});

const ALL_DISPATCHABLE = {
  "bot-blocked": "blocked",
  "bot-untested": "untested",
  "bot-ready": "ready",
} as const;

test("团队账号的网盘连接不算已连接：不画第三张", async () => {
  serve({
    verdicts: ALL_DISPATCHABLE,
    connected: [{ serverId: "baidu-netdisk", holder: "deployment" }],
    apps: { "bot-ready": ["baidu-netdisk"] },
  });
  const { view } = renderHome();
  expect(labels(await starters(view))).toEqual([
    "整理这份附件",
    "在工作区生成清单",
  ]);
});

test("网盘已连接，但没有可派发员工拿到网盘应用：不画第三张", async () => {
  serve({
    verdicts: ALL_DISPATCHABLE,
    connected: ["baidu-netdisk"],
    // 拿到网盘的那位不可派发。
    apps: { "bot-blocked": ["baidu-netdisk"] },
  });
  const { view } = renderHome();
  expect(labels(await starters(view))).toEqual([
    "整理这份附件",
    "在工作区生成清单",
  ]);
  // 读过可派发员工的应用才下的结论。
  expect(
    sent.filter((request) => request.url.endsWith("/apps")).length,
  ).toBeGreaterThan(0);
});

test("网盘示例不交给读所有者网盘的员工：accountHolder 不是本人的不算", async () => {
  serve({
    verdicts: ALL_DISPATCHABLE,
    connected: ["baidu-netdisk"],
    apps: {
      "bot-untested": [
        { key: "baidu-netdisk", extra: { accountHolder: "owner" } },
      ],
      "bot-ready": [{ key: "google-drive", extra: { accountHolder: "owner" } }],
    },
  });
  const { view } = renderHome();
  expect(labels(await starters(view))).toEqual([
    "整理这份附件",
    "在工作区生成清单",
  ]);
});

test("输入框里已有字：点示例先问；选保留原文不变，选替换后是草稿", async () => {
  serve({ verdicts: ALL_DISPATCHABLE });
  const { view } = renderHome();
  const region = await starters(view);
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }),
    "我自己写的",
  );
  const card = region.getByRole("button", { name: /整理这份附件/ });

  await user.click(card);
  const keep = await view.findByRole(
    "dialog",
    { name: "替换输入框里已写的内容？" },
    SLOW,
  );
  await user.click(within(keep).getByRole("button", { name: "保留" }));
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  const kept = view.getByRole("textbox", { name: "消息" });
  expect(boxLines(kept)).toEqual(["我自己写的"]);
  expect(kept.querySelectorAll("[data-chip-trigger='@']")).toHaveLength(0);

  await user.click(card);
  const replace = await view.findByRole(
    "dialog",
    { name: "替换输入框里已写的内容？" },
    SLOW,
  );
  await user.click(within(replace).getByRole("button", { name: "替换" }));
  await waitFor(() =>
    expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
      "员工：@小周",
    ),
  );
  expect(view.queryByRole("dialog")).toBeNull();
  expect(sent.filter((request) => request.method !== "GET")).toEqual([]);
});

test("输入框是空的：点示例直接填，不问", async () => {
  serve({ verdicts: ALL_DISPATCHABLE });
  const { view } = renderHome();
  const region = await starters(view);
  await userEvent.click(
    region.getByRole("button", { name: /在工作区生成清单/ }),
  );
  await waitFor(() =>
    expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
      "员工：@小周",
    ),
  );
  expect(view.queryByRole("dialog")).toBeNull();
});

/** 记下打开选文件对话框的点击（点的是输入框里那个 `type="file"`）。返回次数的读法。 */
function countFilePickerOpens() {
  let opened = 0;
  const listener = (event: Event) => {
    const target = event.target as HTMLInputElement | null;
    if (target?.tagName === "INPUT" && target.type === "file") opened += 1;
  };
  document.addEventListener("click", listener, true);
  return {
    count: () => opened,
    stop: () => document.removeEventListener("click", listener, true),
  };
}

test("点「整理这份附件」：草稿填好的同时打开选文件，不用换到新建对话（审计 F10）", async () => {
  serve({ verdicts: ALL_DISPATCHABLE });
  const { view } = renderHome();
  const region = await starters(view);
  const opens = countFilePickerOpens();
  try {
    await userEvent.click(region.getByRole("button", { name: /整理这份附件/ }));
    await waitFor(() =>
      expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
        "员工：@小周",
      ),
    );
    await waitFor(() => expect(opens.count()).toBe(1));
  } finally {
    opens.stop();
  }
  // 「+」就在输入框上，取消了选择也能再点；草稿不再叫人等对话开始后才附上。
  expect(view.getByLabelText("添加附件")).toBeTruthy();
  const box = boxLines(view.getByRole("textbox", { name: "消息" }));
  expect(box[1]).not.toContain("对话开始后");
  expect(box[1]).toContain("+");
  expect(sent.filter((request) => request.method !== "GET")).toEqual([]);
});

test("先放了附件再点「整理这份附件」：附件留在输入框里，不再弹选文件", async () => {
  serve({ verdicts: ALL_DISPATCHABLE });
  const { view } = renderHome();
  const region = await starters(view);
  await view.findByLabelText("添加附件");
  fireEvent.change(
    view.container.querySelector('input[type="file"]') as HTMLInputElement,
    {
      target: {
        files: [new File(["数字"], "季度报告.txt", { type: "text/plain" })],
      },
    },
  );
  await view.findByLabelText("移除 季度报告.txt");
  const opens = countFilePickerOpens();
  try {
    await userEvent.click(region.getByRole("button", { name: /整理这份附件/ }));
    await waitFor(() =>
      expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
        "员工：@小周",
      ),
    );
    await settleReactWork();
    expect(opens.count()).toBe(0);
  } finally {
    opens.stop();
  }
  expect(view.getByLabelText("移除 季度报告.txt")).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
});

test("不要附件的示例只填草稿，不打开选文件", async () => {
  serve({ verdicts: ALL_DISPATCHABLE });
  const { view } = renderHome();
  const region = await starters(view);
  const opens = countFilePickerOpens();
  try {
    await userEvent.click(
      region.getByRole("button", { name: /在工作区生成清单/ }),
    );
    await waitFor(() =>
      expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
        "员工：@小周",
      ),
    );
    await settleReactWork();
    expect(opens.count()).toBe(0);
  } finally {
    opens.stop();
  }
});

describe("和入门引导", () => {
  // 入门引导只对这位员工、且本人还没领过时出现（`starter-tour/starter-suggestions.tsx`）。
  const TOUR_AGENTS = [agent("picked-harness", "小助手"), ...AGENTS];

  test("入门引导不等示例读完：readiness 还在读时它已经在", async () => {
    serve({ verdicts: {}, holdReadiness: true, preferences: {} });
    const { view } = renderHome(TOUR_AGENTS);
    expect(
      await view.findByRole("region", { name: "入门任务" }, SLOW),
    ).toBeTruthy();
    expect(view.queryByRole("region", { name: "示例" })).toBeNull();
  });

  test("画示例时入门引导照旧在；示例写明只填不发", async () => {
    serve({
      verdicts: { ...ALL_DISPATCHABLE, "picked-harness": "ready" },
      preferences: {},
    });
    const { view } = renderHome(TOUR_AGENTS);
    const region = await starters(view);
    expect(labels(region)).toEqual(["整理这份附件", "在工作区生成清单"]);
    expect(region.getByText("选一个示例填进输入框，改好再发送。")).toBeTruthy();
    expect(
      await view.findByRole("region", { name: "入门任务" }, SLOW),
    ).toBeTruthy();
  });

  test("没有示例可画时，入门引导照旧", async () => {
    serve({
      verdicts: {
        "picked-harness": "blocked",
        "bot-blocked": "blocked",
        "bot-untested": "blocked",
        "bot-ready": "blocked",
      },
      preferences: {},
    });
    const { view } = renderHome(TOUR_AGENTS);
    expect(
      await view.findByRole("region", { name: "入门任务" }, SLOW),
    ).toBeTruthy();
    expect(view.getByRole("link", { name: ASK_MODEL })).toBeTruthy();
  });
});

describe("starters", () => {
  const bots = [
    { id: "a", readiness: readiness("a", "blocked"), apps: ["googledrive"] },
    { id: "b", readiness: readiness("b", "remote"), apps: ["google-drive"] },
    { id: "c", readiness: readiness("c", "untested"), apps: [] },
    {
      id: "d",
      readiness: readiness("d", "ready"),
      apps: ["composio-googledrive"],
    },
  ];
  const byId = (id: string) => {
    const starter = STARTERS.find((entry) => entry.id === id);
    if (!starter) throw new Error(id);
    return starter;
  };

  test("推荐员工：第一位可派发的；网盘示例要拿到网盘应用", () => {
    expect(recommendBot(byId("attachment"), bots)).toBe("c");
    expect(recommendBot(byId("workspace-list"), bots)).toBe("c");
    expect(recommendBot(byId("netdisk"), bots)).toBe("d");
    expect(recommendBot(byId("netdisk"), bots.slice(0, 3))).toBeNull();
    expect(recommendBot(byId("attachment"), bots.slice(0, 2))).toBeNull();
  });

  test("没连网盘去掉 netdisk", () => {
    expect(
      availableStarters({ netdiskConnected: false }).map((s) => s.id),
    ).toEqual(["attachment", "workspace-list"]);
    expect(
      availableStarters({ netdiskConnected: true }).map((s) => s.label),
    ).toEqual(["整理这份附件", "在工作区生成清单", "列出我能读取的网盘资料"]);
  });
});

test("回首页选了附件再点示例：之前那条没开始成时不冲掉附件，那条留给下一个首页（审计 F10）", async () => {
  let answer: (response: Response) => void = () => undefined;
  serve({ verdicts: ALL_DISPATCHABLE });
  const inner = respond;
  respond = (request) => {
    if (request.url === "/api/route")
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    return inner(request);
  };
  const { view, router } = renderHome();
  const user = userEvent.setup({ document: view.container.ownerDocument });
  await user.type(
    await view.findByRole("textbox", { name: "消息" }, SLOW),
    "先发的那条",
  );
  await user.click(await view.findByRole("button", { name: "发送消息" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toMatch(/^\/start\//),
  );
  await router.navigate({ to: "/" });
  await view.findByRole("textbox", { name: "消息" }, SLOW);
  fireEvent.change(
    view.container.querySelector('input[type="file"]') as HTMLInputElement,
    {
      target: {
        files: [new File(["数字"], "我的文件.txt", { type: "text/plain" })],
      },
    },
  );
  await view.findByLabelText("移除 我的文件.txt");
  const region = await starters(view);
  await user.click(region.getByRole("button", { name: /整理这份附件/ }));
  await waitFor(() =>
    expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
      "员工：@小周",
    ),
  );
  answer(
    Response.json(
      { error: "More than one coworker matches that name.", names: ["A", "B"] },
      { status: 409 },
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  await settleReactWork();
  expect(view.queryByLabelText("移除 我的文件.txt")).toBeTruthy();
  expect(boxLines(view.getByRole("textbox", { name: "消息" }))[0]).toBe(
    "员工：@小周",
  );
  expect(takeFailedStart()?.text).toBe("先发的那条");
});
