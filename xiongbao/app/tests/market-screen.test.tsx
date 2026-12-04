import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authKeys } from "@/lib/auth/queries";
import { queryClient } from "@/query-client";
import type {
  MarketAction,
  MarketBotState,
  MarketCategory,
  MarketItem,
  MarketPage,
  MarketTab,
} from "../../shared/plugin-market";
import { capabilitiesRouter } from "./capabilities-router";
import { settleReactWork } from "./settle-react-work";

/**
 * 能力市场的页面（设计 §5.1、§5.3）：页签里的卡片、分类、搜索、翻页，「我的…」，详情抽屉的主按钮，
 * 选员工弹窗按动作提交，管理员的「管理…」按钮，没有员工时的说法。用户 2026-12-04 改了范围：人人独立，
 * 市场里没有申请与批准，要管理员先配好的那一项只灰着按钮写原因。
 * `/api/plugins/market` 打桩成固定的 `MarketPage`，写入一律记下来、答 200（`refuse` 里的员工答 403）。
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
afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});

/** 服务端给共用账号预置的原话（own-apps 规格 §5.2）。 */
const SHARED_PRESET = "这个应用用的是站点的共用账号，只给管理员的员工用。";
/** 服务端给发布出去的员工的原话（own-apps 规格 §5.2a）。 */
const PRESETS_ONLY = "发布出去的员工和别人的公开员工只能用站点预置的应用。";

const BOTS = [
  { id: "a1", name: "阿一", avatar: "seed-a" },
  { id: "b2", name: "贝二", avatar: null },
  { id: "c3", name: "丙三", avatar: "seed-c" },
];

function states(
  over: Partial<Record<string, Partial<MarketBotState>>> = {},
): MarketBotState[] {
  return BOTS.map((bot) => ({
    agentId: bot.id,
    installed: false,
    ...over[bot.id],
  }));
}

function item(
  ref: string,
  title: string,
  extra: {
    tab?: MarketTab;
    category?: MarketCategory;
    action?: MarketAction;
    bots?: MarketBotState[];
    status?: MarketItem["status"];
    readOnlyOnly?: boolean;
  } = {},
): MarketItem {
  return {
    tab: extra.tab ?? "plugins",
    category: extra.category ?? "builtin",
    ref,
    title,
    summary: `${title}的说明。`,
    logo: null,
    source: "熊宝",
    status: extra.status ?? "未安装",
    action: extra.action ?? { kind: "unavailable", reason: "连接异常。" },
    toolRefs: [`${ref}/run`],
    readOnlyOnly: extra.readOnlyOnly ?? false,
    bots: extra.bots ?? states(),
  };
}

/** 插件页签 22 项（内置能力 11、免凭据 11），技能、连接器各一项。 */
function fixture(over: Partial<MarketPage> = {}): MarketPage {
  const fillers = Array.from({ length: 20 }, (_, index) =>
    item(`filler-${index}`, `工具 ${String(index + 1).padStart(2, "0")}`, {
      category: index % 2 === 0 ? "builtin" : "open",
    }),
  );
  return {
    isAdmin: false,
    bots: BOTS,
    items: [
      item("web-search", "网页搜索", {
        action: { kind: "install", via: "admin" },
        bots: states({ a1: { installed: true } }),
        status: "已安装",
      }),
      item("routines", "例行任务", {
        category: "open",
        action: { kind: "unavailable", reason: SHARED_PRESET },
      }),
      ...fillers,
      item("weekly", "周报", {
        tab: "skills",
        category: "team-skill",
        action: { kind: "install", via: "skill" },
      }),
      item("notion", "Notion", {
        tab: "connectors",
        category: "personal",
        action: { kind: "connect-first", appKey: "notion" },
      }),
    ],
    ...over,
  };
}

type Sent = { url: string; method: string; body?: unknown };

function draw(
  at: string,
  page: MarketPage = fixture(),
  refuse: Record<string, string> = {},
) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const url = String(input);
    const path = url.split("?")[0] ?? "";
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (path === "/api/capabilities")
        return Response.json({ edition: "team" });
      if (path === "/api/plugins/market") return Response.json(page);
      return Response.json({ error: "unknown" }, { status: 404 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method, ...(body === undefined ? {} : { body }) });
    const target = /\/for\/([^/]+)\//.exec(url)?.[1];
    if (target !== undefined && target in refuse)
      return Response.json({ error: refuse[target] }, { status: 403 });
    return Response.json({ ok: true, request: { id: "x" } });
  }) as typeof fetch;
  queryClient.setQueryData(authKeys.currentUser(), {
    id: "user-me",
    email: "me@example.com",
    role: page.isAdmin ? "admin" : "user",
    onboarding: null,
  });
  const router = capabilitiesRouter({ at, queryClient });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { view, router, sent };
}

const cardTitles = (list: HTMLElement) =>
  within(list)
    .getAllByRole("listitem")
    .map(
      (card) =>
        card.querySelector("[data-slot='market-card-title']")?.textContent,
    );

async function openCard(view: ReturnType<typeof render>, title: string) {
  await userEvent.click(
    await view.findByRole("button", { name: `详情：${title}` }),
  );
  return view.findByRole("dialog", { name: title });
}

test("cards per tab：插件页签只列插件，分类带数量，搜索过滤，翻到第 2 页", async () => {
  const { view, router } = draw("/capabilities/plugins");
  const list = await view.findByRole("list", { name: "插件列表" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(20);
  expect(view.queryByText("周报")).toBeNull();
  expect(view.queryByText("Notion")).toBeNull();

  const nav = view.getByRole("navigation", { name: "插件分类" });
  expect(
    within(nav)
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["全部22", "内置能力11", "免凭据11"]);
  expect(view.getByRole("tab", { name: /插件市场/ }).textContent).toBe(
    "插件市场22",
  );

  await userEvent.click(within(nav).getByRole("button", { name: /免凭据/ }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ category: "open" }),
  );
  expect(
    within(view.getByRole("list", { name: "插件列表" })).getAllByRole(
      "listitem",
    ),
  ).toHaveLength(11);
  await userEvent.click(within(nav).getByRole("button", { name: /全部/ }));

  await userEvent.click(view.getByRole("button", { name: "下一页" }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ page: 2 }),
  );
  expect(
    within(view.getByRole("list", { name: "插件列表" })).getAllByRole(
      "listitem",
    ),
  ).toHaveLength(2);

  fireEvent.change(view.getByRole("searchbox", { name: "搜索插件" }), {
    target: { value: "网页" },
  });
  await waitFor(() =>
    expect(cardTitles(view.getByRole("list", { name: "插件列表" }))).toEqual([
      "网页搜索",
    ]),
  );
  expect(router.state.location.search).toEqual({ q: "网页" });
});

test("mine view：「我的插件」只列装在你任一位员工身上的", async () => {
  const { view, router } = draw("/capabilities/plugins");
  await view.findByRole("list", { name: "插件列表" });
  const mine = view.getByRole("tab", { name: /我的插件/ });
  expect(mine.textContent).toBe("我的插件1");
  await userEvent.click(mine);
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: "mine" }),
  );
  expect(cardTitles(view.getByRole("list", { name: "插件列表" }))).toEqual([
    "网页搜索",
  ]);
  expect(view.getByText("已装给 1 位员工")).toBeTruthy();
});

test("install flow：勾贝二、取消阿一，确定后阿一拿掉、贝二装上，弹窗里写结果", async () => {
  const { view, sent } = draw("/capabilities/plugins");
  const sheet = await openCard(view, "网页搜索");
  expect(within(sheet).getByText("装在：阿一")).toBeTruthy();
  await userEvent.click(
    within(sheet).getByRole("button", { name: "安装到员工…" }),
  );
  const picker = await view.findByRole("dialog", { name: "安装到员工" });
  const a1 = within(picker).getByRole("checkbox", { name: /^阿一/ });
  const b2 = within(picker).getByRole("checkbox", { name: /^贝二/ });
  expect(a1.getAttribute("aria-checked")).toBe("true");
  expect(b2.getAttribute("aria-checked")).toBe("false");
  await userEvent.click(a1);
  await userEvent.click(b2);
  await userEvent.click(within(picker).getByRole("button", { name: "确定" }));
  expect(
    await within(picker).findByText("已装给 贝二；已从 阿一 拿掉。"),
  ).toBeTruthy();
  expect(sent).toEqual([
    {
      url: "/api/plugins/for/b2/apps/web-search/grants",
      method: "POST",
      body: { add: ["web-search/run"], remove: [] },
    },
    {
      url: "/api/plugins/for/a1/apps/web-search/grants",
      method: "POST",
      body: { add: [], remove: ["web-search/run"] },
    },
  ]);
});

test("a shared-account preset is unavailable for a member with the sentence", async () => {
  const { view, sent } = draw("/capabilities/plugins");
  const sheet = await openCard(view, "例行任务");
  expect(within(sheet).queryByRole("button", { name: /申请/ })).toBeNull();
  expect(within(sheet).queryByText(/已申请/)).toBeNull();
  expect(view.queryByText(/已申请/)).toBeNull();
  expect(within(sheet).getByText("未安装")).toBeTruthy();
  const grey = within(sheet).getByRole("button", { name: "不可安装" });
  expect(grey.hasAttribute("disabled")).toBe(true);
  expect(within(sheet).getByText(SHARED_PRESET)).toBeTruthy();
  // 原来那句「要管理员先配好」已经没有了：服务端不再给 `request`。
  expect(within(sheet).queryByText(/要管理员先配好/)).toBeNull();
  await userEvent.click(grey);
  expect(view.queryByRole("dialog", { name: /安装到员工|申请/ })).toBeNull();
  expect(sent).toEqual([]);
});

test("a catalogue entry nobody added is add-first for a member", async () => {
  const page = fixture({
    isAdmin: false,
    items: [
      item("github", "GitHub", {
        tab: "connectors",
        category: "team",
        action: { kind: "add-first", appKey: "github" },
      }),
    ],
  });
  const { view } = draw("/capabilities/connectors", page);
  const sheet = await openCard(view, "GitHub");
  // 落在应用页的「我的应用」一节，成员在那里加给自己。
  expect(
    within(sheet)
      .getByRole("link", { name: "先添加这个应用" })
      .getAttribute("href"),
  ).toBe("/settings/connections/apps/github#app-settings");
  expect(within(sheet).queryByRole("button", { name: "不可安装" })).toBeNull();
  // 没人加过的条目不提站点的那一份。
  expect(within(sheet).queryByText(/站点的这一份/)).toBeNull();
});

test("a preset on the site's account says why a member adds their own copy", async () => {
  // 用户 2026-12-04 定：站点那一份只给管理员的员工，成员加自己的一份。
  const page = fixture({
    isAdmin: false,
    items: [
      item("notion", "Notion", {
        tab: "connectors",
        category: "team",
        action: { kind: "add-first", appKey: "notion", besideSitePreset: true },
      }),
    ],
  });
  const { view } = draw("/capabilities/connectors", page);
  const sheet = await openCard(view, "Notion");
  expect(
    within(sheet)
      .getByRole("link", { name: "添加我自己的一份" })
      .getAttribute("href"),
  ).toBe("/settings/connections/apps/notion#app-settings");
  expect(
    within(sheet).getByText(
      "站点的这一份用的是站点的账号，只给管理员的员工用。加一份你自己的，就能装给你自己的员工。",
    ),
  ).toBeTruthy();
  expect(
    within(sheet).queryByRole("link", { name: "先添加这个应用" }),
  ).toBeNull();
});

test("a bot the server refuses is greyed out in the picker with the reason", async () => {
  const page = fixture({
    items: [
      item("my-notes", "我的笔记", {
        action: { kind: "install", via: "give" },
        bots: states({ b2: { refusal: PRESETS_ONLY } }),
      }),
    ],
  });
  const { view } = draw("/capabilities/plugins", page);
  const sheet = await openCard(view, "我的笔记");
  await userEvent.click(
    within(sheet).getByRole("button", { name: "安装到员工…" }),
  );
  const picker = await view.findByRole("dialog", { name: "安装到员工" });
  const published = within(picker).getByRole("checkbox", { name: /^贝二/ });
  expect(published.getAttribute("aria-disabled")).toBe("true");
  expect(within(picker).getByText(PRESETS_ONLY)).toBeTruthy();
  const own = within(picker).getByRole("checkbox", { name: /^阿一/ });
  expect(own.getAttribute("aria-disabled")).not.toBe("true");
});

test("admin manage button：管理员有「管理插件」，成员没有；技能页签有「撰写技能」", async () => {
  const admin = draw("/capabilities/plugins", fixture({ isAdmin: true }));
  const manage = await admin.view.findByRole("link", { name: "管理插件" });
  expect(manage.getAttribute("href")).toBe("/settings/connections/apps");
  cleanup();
  queryClient.clear();

  const connectors = draw(
    "/capabilities/connectors",
    fixture({ isAdmin: true }),
  );
  expect(
    (
      await connectors.view.findByRole("link", { name: "管理连接器" })
    ).getAttribute("href"),
  ).toBe("/settings/connections/apps#team-apps");
  cleanup();
  queryClient.clear();

  const member = draw("/capabilities/skills");
  await member.view.findByRole("list", { name: "技能列表" });
  expect(member.view.queryByRole("link", { name: /管理/ })).toBeNull();
  expect(
    member.view.getByRole("link", { name: "撰写技能" }).getAttribute("href"),
  ).toBe("/settings/connections/skills?new=true");
  expect(member.view.getByRole("tab", { name: /技能市场/ })).toBeTruthy();
});

test("no bots：没有自己的员工时，弹窗写「你还没有自己的员工」并给新建员工", async () => {
  const page = fixture({
    bots: [],
    items: fixture().items.map((entry) => ({ ...entry, bots: [] })),
  });
  const { view } = draw("/capabilities/plugins", page);
  const sheet = await openCard(view, "网页搜索");
  await userEvent.click(
    within(sheet).getByRole("button", { name: "安装到员工…" }),
  );
  const picker = await view.findByRole("dialog", { name: "安装到员工" });
  expect(within(picker).getByText("你还没有自己的员工")).toBeTruthy();
  expect(
    within(picker).getByRole("link", { name: "新建员工" }).getAttribute("href"),
  ).toBe("/bots?new=true");
});

test("other actions：先连接账号、先添加这个应用、不可安装各按动作给按钮", async () => {
  const page = fixture({
    isAdmin: true,
    items: [
      item("notion", "Notion", {
        tab: "connectors",
        category: "personal",
        action: { kind: "connect-first", appKey: "notion" },
      }),
      item("github", "GitHub", {
        tab: "connectors",
        category: "team",
        action: { kind: "add-first", appKey: "github" },
      }),
      item("drive", "网盘", {
        tab: "connectors",
        category: "team",
        action: { kind: "unavailable", reason: "团队凭据还没填。" },
        status: "缺少凭据",
      }),
    ],
  });
  const { view } = draw("/capabilities/connectors", page);
  let sheet = await openCard(view, "Notion");
  expect(
    within(sheet)
      .getByRole("link", { name: "先连接账号" })
      .getAttribute("href"),
  ).toBe("/settings/connections/apps/notion");
  await userEvent.click(within(sheet).getByRole("button", { name: "关闭" }));
  await waitFor(() =>
    expect(view.queryByRole("dialog", { name: "Notion" })).toBeNull(),
  );

  sheet = await openCard(view, "GitHub");
  expect(
    within(sheet)
      .getByRole("link", { name: "先添加这个应用" })
      .getAttribute("href"),
  ).toBe("/settings/connections/apps/github#app-settings");
  await userEvent.click(within(sheet).getByRole("button", { name: "关闭" }));
  await waitFor(() =>
    expect(view.queryByRole("dialog", { name: "GitHub" })).toBeNull(),
  );

  sheet = await openCard(view, "网盘");
  expect(
    within(sheet)
      .getByRole("button", { name: "不可安装" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(within(sheet).getByText("团队凭据还没填。")).toBeTruthy();
});

test("技能页签换视图时不把个人版旧参数写进地址", async () => {
  const { view, router } = draw("/capabilities/skills?view=s1&new=true");
  await view.findByRole("list", { name: "技能列表" });
  await userEvent.click(view.getByRole("tab", { name: /我的技能/ }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: "mine" }),
  );
  expect(router.state.location.href).toBe("/capabilities/skills?view=mine");
});

test("主人可给的只给只读动作：抽屉写明，每位已装的员工有「按动作调整」", async () => {
  const page = fixture({
    items: [
      item("drive", "网盘", {
        category: "open",
        action: { kind: "install", via: "give" },
        readOnlyOnly: true,
        bots: states({ a1: { installed: true } }),
        status: "已安装",
      }),
    ],
  });
  const { view } = draw("/capabilities/plugins", page);
  const sheet = await openCard(view, "网盘");
  expect(within(sheet).getByText("只给只读动作。")).toBeTruthy();
  expect(within(sheet).queryByRole("button", { name: /申请/ })).toBeNull();
  expect(
    within(sheet)
      .getByRole("link", { name: "按动作调整" })
      .getAttribute("href"),
  ).toBe("/bots/a1/setup");
});

test("只拿掉：取消阿一后弹窗写「已从 阿一 拿掉。」，不说装给", async () => {
  const { view, sent } = draw("/capabilities/plugins");
  const sheet = await openCard(view, "网页搜索");
  await userEvent.click(
    within(sheet).getByRole("button", { name: "安装到员工…" }),
  );
  const picker = await view.findByRole("dialog", { name: "安装到员工" });
  await userEvent.click(
    within(picker).getByRole("checkbox", { name: /^阿一/ }),
  );
  await userEvent.click(within(picker).getByRole("button", { name: "确定" }));
  expect(await within(picker).findByText("已从 阿一 拿掉。")).toBeTruthy();
  expect(within(picker).queryByText(/装给/)).toBeNull();
  expect(sent).toEqual([
    {
      url: "/api/plugins/for/a1/apps/web-search/grants",
      method: "POST",
      body: { add: [], remove: ["web-search/run"] },
    },
  ]);
});

test("装在阿一身上：状态照实写「已安装」，不出现「已申请」", async () => {
  const page = fixture({
    items: [
      item("web-search", "网页搜索", {
        action: { kind: "install", via: "admin" },
        bots: states({ a1: { installed: true } }),
        status: "已安装",
      }),
    ],
  });
  const { view } = draw("/capabilities/plugins", page);
  const list = await view.findByRole("list", { name: "插件列表" });
  expect(within(list).getByText("已安装")).toBeTruthy();
  expect(within(list).getByText("已装给 1 位员工")).toBeTruthy();
  const sheet = await openCard(view, "网页搜索");
  expect(within(sheet).getByText("已安装")).toBeTruthy();
  expect(view.queryByText(/已申请/)).toBeNull();
});

test("部分没成：成功的一句是平常的颜色，只有没成的一句在提醒里、标红", async () => {
  const { view } = draw("/capabilities/plugins", fixture(), {
    c3: "这位员工不归你管。",
  });
  const sheet = await openCard(view, "网页搜索");
  await userEvent.click(
    within(sheet).getByRole("button", { name: "安装到员工…" }),
  );
  const picker = await view.findByRole("dialog", { name: "安装到员工" });
  await userEvent.click(
    within(picker).getByRole("checkbox", { name: /^贝二/ }),
  );
  await userEvent.click(
    within(picker).getByRole("checkbox", { name: /^丙三/ }),
  );
  await userEvent.click(within(picker).getByRole("button", { name: "确定" }));
  const alert = await within(picker).findByRole("alert");
  expect(alert.textContent).toBe("丙三 没装上：这位员工不归你管。");
  expect(alert.className).toContain("text-destructive");
  const done = within(picker).getByText("已装给 贝二。");
  expect(alert.contains(done)).toBe(false);
  expect(done.className).toContain("text-muted-foreground");
  expect(done.className).not.toContain("text-destructive");
});

test("已装在员工身上、却装不了的项：不说「暂时不能装」，说已装在谁身上、去装配页拿掉", async () => {
  const page = fixture({
    items: [
      item("routines", "例行任务", {
        category: "open",
        action: { kind: "unavailable", reason: SHARED_PRESET },
        bots: states({ a1: { installed: true }, c3: { installed: true } }),
        status: "已安装",
      }),
      item("drive", "网盘", {
        category: "open",
        action: { kind: "unavailable", reason: "它还没设置好，请联系管理员。" },
        bots: states({ b2: { installed: true } }),
        status: "缺少凭据",
      }),
    ],
  });
  const { view } = draw("/capabilities/plugins", page);
  let sheet = await openCard(view, "例行任务");
  expect(
    within(sheet).getByText("已装在 阿一、丙三 上；要拿掉，到员工装配页里改。"),
  ).toBeTruthy();
  expect(within(sheet).queryByText(/暂时不能装/)).toBeNull();
  await userEvent.click(within(sheet).getByRole("button", { name: "关闭" }));
  await waitFor(() =>
    expect(view.queryByRole("dialog", { name: "例行任务" })).toBeNull(),
  );

  sheet = await openCard(view, "网盘");
  expect(within(sheet).getByText("它还没设置好，请联系管理员。")).toBeTruthy();
  expect(
    within(sheet).getByText("已装在 贝二 上；要拿掉，到员工装配页里改。"),
  ).toBeTruthy();
});
