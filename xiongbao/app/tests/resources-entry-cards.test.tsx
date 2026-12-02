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
 * 能力（M5b 起的 `/capabilities/*`，熊宝的「资源入口」画法）against the reference's description (6)
 * as docs/design/ios-studio (05-能力与资源.png) draws it: the entries as one continuous panel of cells
 * instead of a text tab row — the open one marked, with its line of description read as its
 * description — the other three as the small links on the 「资源入口」 title line, every one of them
 * a link to its own address. (The 插件 tab and its card grid were archived into 设置 › 连接与技能 ›
 * 连接, A52.) Drawn from a fake `fetch` keyed by path, the same harness as `resources-parity.test.tsx`.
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
  entry: initial = "/capabilities/knowledge",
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

// 模型库搬去了 设置 › 员工与模型（A54）；插件并进了 设置 › 连接与技能 › 连接（A52），技能并进了
// 设置 › 连接与技能 › 技能（A53）。
const ENTRIES = ["知识库", "WakerFlow", "公开项目"];

test("the page is titled 能力 with the reference's subtitle", async () => {
  const { view } = draw();
  expect((await view.findByRole("heading", { level: 1 })).textContent).toBe(
    "能力",
  );
  expect(view.getByText("释放你的员工潜能，解锁更多可能")).toBeTruthy();
});

test("three entry cells in one panel are the first links of the navigation; the open one carries its description and is marked", async () => {
  const { view } = draw();
  const nav = await view.findByRole("navigation", { name: "能力" });
  const row = nav.querySelector("[data-slot='resource-entry-cards']");
  expect(row).toBeTruthy();
  // 三格在窄屏上也排成一行，不折行。
  expect(row?.className).toContain("grid-cols-3");
  expect(row?.className).not.toContain("grid-cols-2");
  const cards = within(row as HTMLElement).getAllByRole("link");
  expect(
    cards.map(
      (link) =>
        link.querySelector("[data-slot='entry-label']")?.textContent ?? "",
    ),
  ).toEqual(ENTRIES);

  const open = within(nav).getByRole("link", { name: "知识库" });
  expect(open.getAttribute("aria-current")).toBe("page");
  // The description is the open card's own, read as its description, not its name.
  const describedBy = open.getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
    "为员工准备可查阅的资料",
  );
  expect(
    open.querySelector("[data-slot='entry-arrow']")?.getAttribute("data-state"),
  ).toBe("active");
  // The open cell itself is marked (its red bottom line in docs/design/ios-studio), and its
  // icon plate turns red; the other cells are not.
  expect(open.getAttribute("data-state")).toBe("active");

  const flows = within(nav).getByRole("link", { name: "WakerFlow" });
  expect(flows.getAttribute("aria-current")).toBeNull();
  expect(flows.querySelector("[data-slot='entry-description']")).toBeNull();
  expect(
    flows
      .querySelector("[data-slot='entry-arrow']")
      ?.getAttribute("data-state"),
  ).toBe("idle");
  expect(flows.getAttribute("data-state")).toBe("idle");
  // 技能不再是能力的页签（A53）：它在下面的「能力市场」里，是去设置的入口，不在页签导航里。
  expect(within(nav).queryByRole("link", { name: "技能" })).toBeNull();
});

test("能力市场 sits under 资源入口: 技能, 插件 and 连接器 are entries to their pages in 设置 › 连接与技能, never the open tab", async () => {
  const { view, router, user } = draw();
  const market = await view.findByRole("navigation", { name: "能力市场" });
  const section = market.closest("section");
  expect(
    document.getElementById(section?.getAttribute("aria-labelledby") ?? "")
      ?.textContent,
  ).toBe("能力市场");
  // Under the 资源入口 panel, not inside the 能力 tab navigation.
  const tabs = view.getByRole("navigation", { name: "能力" });
  expect(tabs.contains(market)).toBe(false);
  expect(
    tabs.compareDocumentPosition(market) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  const row = market.querySelector("[data-slot='capability-market-cards']");
  expect(row?.className).toContain("grid-cols-3");
  const links = within(row as HTMLElement).getAllByRole("link");
  expect(
    links.map(
      (link) =>
        link.querySelector("[data-slot='entry-label']")?.textContent ?? "",
    ),
  ).toEqual(["技能", "插件", "连接器"]);
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "/settings/connections/skills",
    "/settings/connections/apps",
    "/settings/connections/apps#connectors",
  ]);
  for (const link of links) {
    // They lead elsewhere, so none is ever the current page, and each says where it goes.
    expect(link.getAttribute("aria-current")).toBeNull();
    expect(
      document.getElementById(link.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toContain("设置 › 连接与技能");
  }

  await user.click(within(market).getByRole("link", { name: "连接器" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/settings/connections/apps"),
  );
  expect(router.state.location.hash).toBe("connectors");
  expect(await view.findByText("连接子页")).toBeTruthy();
});

test("记忆与信息源, 角色模板 and 我的 are the secondary links of the 资源入口 section, each to its own address", async () => {
  const { view, router, user } = draw();
  const nav = await view.findByRole("navigation", { name: "能力" });
  const more = nav.querySelector("[data-slot='resource-more-tabs']");
  expect(more).toBeTruthy();
  // docs/design/ios-studio puts them on the right of the section's title line, 「资源入口」, with no
  // caption of their own; the heading names the section the whole navigation sits in.
  const section = nav.closest("section");
  expect(
    section?.getAttribute("aria-labelledby")
      ? document.getElementById(section.getAttribute("aria-labelledby") ?? "")
          ?.textContent
      : null,
  ).toBe("资源入口");
  const moreScope = within(more as HTMLElement);
  expect(
    moreScope.getAllByRole("link").map((link) => link.textContent),
  ).toEqual(["记忆与信息源", "角色模板", "我的"]);

  await user.click(moreScope.getByRole("link", { name: "记忆与信息源" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/capabilities/memory"),
  );
  // Each tab draws its own shell, so the navigation is read again from the page.
  await waitFor(() =>
    expect(
      within(view.getByRole("navigation", { name: "能力" }))
        .getByRole("link", { name: "记忆与信息源" })
        .getAttribute("aria-current"),
    ).toBe("page"),
  );
});
