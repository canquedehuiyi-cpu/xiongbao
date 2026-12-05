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
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { authKeys } from "@/lib/auth/queries";
import type { PluginsPage } from "@/lib/plugins/queries";
import { capabilitiesRouter } from "./capabilities-router";
import { settleReactWork } from "./settle-react-work";

/**
 * Parity plan F4, 能力（M5b 起的 `/capabilities/*`）: every tab is its own address under one
 * shell — 知识库 · WakerFlow · 公开项目 as the 资源入口 entry cards, then
 * 记忆与信息源 · 角色模板 · 我的 as the secondary links on the section's title line — and only the open
 * tab's reads are made. 连接器 and the old 插件 tab (A52) are under 设置 › 连接与技能 › 连接, and 技能
 * (A53) is 设置 › 连接与技能 › 技能.
 * Everything is drawn from a fake `fetch` keyed by path.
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
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;
const ME = "user-me";

type Auth = PluginsPage["catalogue"][number]["auth"];

const entry = (key: string, title: string, auth: Auth) => ({
  key,
  title,
  vendor: title,
  summary: `${title}的说明。`,
  docsUrl: "",
  auth,
  perInstance: false,
});

const server = (
  id: string,
  title: string,
  tools: { name: string; grantedTo: string[] }[],
  extra: Partial<PluginsPage["servers"][number]> = {},
) => ({
  id,
  title,
  logo: null,
  vendor: title,
  url: `https://${id}.example/mcp`,
  summary: `${title}的说明。`,
  docsUrl: "",
  provenance: "first-party",
  hasCredential: false,
  toolsRefreshedAt: null,
  lastError: null,
  addedBy: null,
  dynamicClient: false,
  adminConnectOnly: false,
  authScheme: null,
  tools: tools.map(({ name, grantedTo }) => ({
    serverId: id,
    name,
    description: `${name} 工具`,
    inputSchema: {},
    ref: `${id}/${name}`,
    effect: "read" as const,
    destructive: false,
    grantedTo,
  })),
  withdrawn: [],
  ...extra,
});

/** Twenty-five catalogue entries: more than one page of twenty. */
const catalogue = [
  entry("notion", "Notion", "user-oauth"),
  entry("linear", "Linear", "user-oauth"),
  entry("github", "GitHub", "deployment-bearer"),
  entry("web-search", "联网搜索", "builtin"),
  ...Array.from({ length: 21 }, (_, index) =>
    entry(
      `app-${String(index + 1).padStart(2, "0")}`,
      `应用 ${String(index + 1).padStart(2, "0")}`,
      "deployment-bearer",
    ),
  ),
];

const basePage = (): PluginsPage => ({
  catalogue,
  servers: [
    server("notion", "Notion", [
      { name: "search", grantedTo: ["waker-a", "waker-b"] },
      { name: "create_page", grantedTo: ["waker-a"] },
    ]),
    server("github", "GitHub", [{ name: "repos", grantedTo: [] }], {
      hasCredential: true,
    }),
    // Added by URL: installed, and in no catalogue.
    server("internal-wiki", "内部知识库", [{ name: "read", grantedTo: [] }], {
      provenance: "custom",
    }),
  ],
  skills: [
    {
      id: "s-weekly",
      slug: "weekly-report",
      ownerUserId: null,
      title: "周报",
      summary: "周报的摘要。",
      instructions: "",
      origin: "deployment",
      installedBy: null,
      grantedTo: [],
      tools: [],
    },
  ],
  botsMayCallBack: true,
  redirectUri: null,
  composioConfigured: false,
});

let responses: Record<string, () => unknown> = {};

function resetResponses() {
  responses = {
    "/api/plugins": () => basePage(),
    "/api/plugins/listings": () => ({
      listings: [{ kind: "mcp", ref: "github", listedAt: null }],
    }),
    "/api/plugins/connections": () => ({ connections: [], redirectUri: null }),
    "/api/models": () => ({ models: [], templates: [] }),
    "/api/knowledge/notebooks": () => ({
      notebooks: [
        {
          id: "nb-1",
          title: "产品手册",
          revision: 1,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
        },
      ],
    }),
    "/api/knowledge/notebooks/nb-1": () => ({
      notebook: { id: "nb-1", title: "产品手册" },
      sources: [],
      bindings: [],
    }),
    "/api/memory/sources": () => ({ sources: [] }),
    "/api/components": () => ({ components: [] }),
    "/api/devices": () => ({ devices: [] }),
    "/api/wakerflows": () => ({ flows: [] }),
  };
}

function draw({
  entry: initial = "/capabilities",
  fail = [],
  role = "user",
}: {
  entry?: string;
  fail?: string[];
  role?: "user" | "admin";
} = {}) {
  const requested: string[] = [];
  const failing = new Set(fail);
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const path = String(input).split("?")[0] ?? "";
    requested.push(path);
    if (failing.has(path))
      return Response.json({ error: "服务出错了" }, { status: 500 });
    const answer = responses[path];
    if (!answer) return Response.json({ error: "unknown" }, { status: 404 });
    return Response.json(answer());
  }) as typeof fetch;

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(authKeys.currentUser(), {
    id: ME,
    email: "me@example.com",
    role,
    onboarding: null,
  });

  const router = capabilitiesRouter({ at: initial, queryClient });

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    view,
    router,
    requested,
    failing,
    user: userEvent.setup({ document: view.container.ownerDocument }),
  };
}

beforeEach(resetResponses);

type View = ReturnType<typeof draw>["view"];

const ORDER = [
  // 插件、技能、连接器是市场的三个页签，排在最前（能力市场，设计 §5.1）。
  "插件",
  "技能",
  "连接器",
  "知识库",
  "WakerFlow",
  "公开项目",
  // 模型库搬去了 设置 › 员工与模型（A54），组件搬去了它的界面组件（A56）。
  "记忆与信息源",
  "角色模板",
  // P4：员工级「被给了什么」一览（`/capabilities/mine`）。
  "我的",
];

/** The capability tab links, by name; a card's name is its label, not its description. */
function tabLink(view: View, name: string) {
  return within(view.getByRole("navigation", { name: "能力" })).getByRole(
    "link",
    { name },
  );
}

test("the six entry cards come first in order, then the three secondary links; /capabilities opens 插件", async () => {
  const { view, router } = draw();
  const nav = await view.findByRole("navigation", { name: "能力" });
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/capabilities/plugins"),
  );
  const links = within(nav).getAllByRole("link");
  expect(
    links.map(
      (link) =>
        link.querySelector("[data-slot='entry-label']")?.textContent ??
        link.textContent,
    ),
  ).toEqual(ORDER);
  await waitFor(() =>
    expect(tabLink(view, "插件").getAttribute("aria-current")).toBe("page"),
  );

  // Six entry cards, then the section's own secondary links on its title line.
  const cards = nav.querySelector("[data-slot='resource-entry-cards']");
  const more = nav.querySelector("[data-slot='resource-more-tabs']");
  expect(within(cards as HTMLElement).getAllByRole("link")).toHaveLength(6);
  expect(
    within(more as HTMLElement)
      .getAllByRole("link")
      .map((link) => link.textContent),
  ).toEqual(["记忆与信息源", "角色模板", "我的"]);

  // Each tab is a real address, and the open tab's content is a region named for it.
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/capabilities/plugins",
    "/capabilities/skills",
    "/capabilities/connectors",
    "/capabilities/knowledge",
    "/capabilities/wakerflows",
    "/capabilities/projects",
    "/capabilities/memory",
    "/capabilities/roles",
    // P4：员工级「被给了什么」一览（`/capabilities/mine`）。
    "/capabilities/mine",
  ]);
  expect(view.getByRole("region", { name: "插件" })).toBeTruthy();
});

test("the open tab is the address: a click, Back and a deep link all land on it", async () => {
  const { view, router, user } = draw({ entry: "/capabilities/knowledge" });
  await within(
    await view.findByRole("list", { name: "知识库列表" }),
  ).findByText("产品手册");

  await user.click(tabLink(view, "公开项目"));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/capabilities/projects"),
  );
  expect(await view.findByRole("region", { name: "公开项目" })).toBeTruthy();
  expect(tabLink(view, "公开项目").getAttribute("aria-current")).toBe("page");

  router.history.back();
  await waitFor(() =>
    expect(tabLink(view, "知识库").getAttribute("aria-current")).toBe("page"),
  );
  cleanup();

  const deep = draw({ entry: "/capabilities/wakerflows" });
  await deep.view.findByRole("navigation", { name: "能力" });
  expect(tabLink(deep.view, "WakerFlow").getAttribute("aria-current")).toBe(
    "page",
  );
  // An old link to an unknown tab of 能力与资源 falls back to the default rather than a blank page:
  // the old default was 插件, which is 设置 › 连接与技能 › 连接 now (U62).
  cleanup();
  const unknown = draw({ entry: "/resources?tab=nope" });
  await waitFor(() =>
    expect(unknown.router.state.location.pathname).toBe(
      "/settings/connections/apps",
    ),
  );
  expect(await unknown.view.findByText("连接子页")).toBeTruthy();
});

test("a tab that is not selected makes none of its reads", async () => {
  const { view, requested } = draw({ entry: "/capabilities/knowledge" });
  await within(
    await view.findByRole("list", { name: "知识库列表" }),
  ).findByText("产品手册");
  await settleReactWork();
  for (const path of [
    "/api/models",
    "/api/memory/sources",
    // The rest of the full screens 信息源与记忆 and 知识库 hold since `/memory` and `/knowledge` were
    // archived into them.
    "/api/memory",
    "/api/proactive/suggestions",
    "/api/proactive/settings",
    "/api/components",
    "/api/devices",
    "/api/wakerflows",
  ])
    expect(requested).not.toContain(path);
  expect(requested).toContain("/api/knowledge/notebooks");
});

test("another tab's failure is that tab's own alert with a retry", async () => {
  const { view } = draw({
    entry: "/capabilities/knowledge",
    fail: ["/api/knowledge/notebooks"],
  });
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toContain("读不到知识库");
  expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
});

test("a WakerFlow tab with no flows says so and offers the standalone page", async () => {
  const { view } = draw({ entry: "/capabilities/wakerflows" });
  expect(await view.findByText("还没有 WakerFlow")).toBeTruthy();
  expect(
    view.getByText("打开 WakerFlow 页").closest("a")?.getAttribute("href"),
  ).toBe("/wakerflows");
});
