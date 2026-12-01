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
import { NewSkillPage } from "@/components/manage/new-skill-page";
import { SkillPage } from "@/components/manage/skill-page";
import { SkillsManagement } from "@/components/manage/skills-page";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import { SkillsSection } from "@/components/settings/skills-section";
import { type PluginSkill, pluginKeys } from "@/lib/plugins/queries";
import { queryClient } from "@/query-client";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/**
 * 技能子页 设置 › 连接与技能 › 技能（spec §5.3.4、N32、N33、L04、L05）：原来 能力 › 技能 的那一屏（你的技能可写、
 * 改、删，团队的只读），团队版管理员多「团队的技能」一节（原 管理 › 技能），个人版这一节叫「技能管理」（原
 * 设置 › 技能）。写技能和技能详情是它下面的两页，一行一个员工开关，删除要先确认。
 *
 * 前三组在真实地址（`/settings/connections/skills`、`/new`、`/$slug`）下画，每个链接和每次跳转都是应用里
 * 真会发生的那一次，`fetch` 是记账的假实现。最后一组走真实路由树和 parity 夹具，按受众渲染整页。
 */

const originalWebSocket = globalThis.WebSocket;
beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
let writes: { method: string; path: string; body: unknown }[];
let skills: PluginSkill[];

function skill(overrides: Partial<PluginSkill> = {}): PluginSkill {
  return {
    id: "skill-triage",
    slug: "triage",
    ownerUserId: null,
    title: "Triage the inbox",
    summary: "Sorts new mail by what needs an answer",
    instructions: "Read my unread mail and sort it.",
    origin: "admin",
    installedBy: null,
    grantedTo: ["bot-ada"],
    tools: [],
    ...overrides,
  };
}

beforeEach(() => {
  writes = [];
  skills = [skill()];
  global.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const path = url.split("?")[0] ?? url;
      const method = init?.method ?? "GET";
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      if (method !== "GET") {
        writes.push({
          method,
          path: url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return json({ ok: true });
      }
      // 个人版的「技能管理」一节：受众读完、是个人版才画。
      if (path === "/api/capabilities") return json({ edition: "personal" });
      if (path === "/api/me")
        return json({
          user: {
            id: "me",
            name: "Me",
            email: "me@example.com",
            role: "admin",
            onboarding: null,
          },
        });
      if (path === "/api/agents")
        return json({
          agents: url.includes("hidden=true")
            ? []
            : [
                { id: "bot-ada", name: "Ada" },
                { id: "bot-grace", name: "Grace" },
              ],
        });
      if (path === "/api/plugins")
        return json({
          catalogue: [],
          servers: [
            {
              id: "notion",
              title: "Notion",
              logo: null,
              tools: [
                {
                  name: "search_pages",
                  description: "Search pages by title. Returns ids.",
                  ref: "notion/search_pages",
                  effect: "read",
                },
                {
                  name: "create_page",
                  description: "Create a page.",
                  ref: "notion/create_page",
                  effect: "write",
                },
              ],
            },
          ],
          skills,
          botsMayCallBack: true,
          redirectUri: null,
          composioConfigured: false,
        });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
});

function drawAt(path: string) {
  const root = createRootRoute({ component: Outlet });
  const list = createRoute({
    getParentRoute: () => root,
    path: "/settings/connections/skills",
    component: SkillsManagement,
  });
  const create = createRoute({
    getParentRoute: () => root,
    path: "/settings/connections/skills/new",
    component: NewSkillPage,
  });
  const one = createRoute({
    getParentRoute: () => root,
    path: "/settings/connections/skills/$slug",
    component: function One() {
      const { slug } = one.useParams();
      return <SkillPage slug={slug} />;
    },
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    routeTree: root.addChildren([list, create, one]),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return { view, router };
}

describe("个人版的技能管理", () => {
  test("each row opens the skill's page and says how many Bots offer it", async () => {
    const { view } = drawAt("/settings/connections/skills");
    const row = (await view.findByText("Triage the inbox")).closest("a");
    expect(row?.getAttribute("href")).toBe(
      "/settings/connections/skills/triage",
    );
    expect(
      within(row as HTMLElement).getByText(
        "Sorts new mail by what needs an answer",
      ),
    ).toBeTruthy();
    // The command is the skill's key, not something to read, and the row has no icon.
    expect(row?.textContent).not.toContain("/triage");
    expect(row?.querySelector("svg.tabler-icon-file-text")).toBeNull();
    expect(
      within(row as HTMLElement).getByText("2 位员工中的 1 位"),
    ).toBeTruthy();
    // No chip per Bot and no Remove on the row: those are on the skill's page.
    expect(view.queryByRole("button", { name: "Ada" })).toBeNull();
    expect(view.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(view.container.textContent).not.toContain("every Bot");
  });

  test("New skill is a link to its own page", async () => {
    const { view } = drawAt("/settings/connections/skills");
    await view.findByText("Triage the inbox");
    expect(view.getByText("新建技能").closest("a")?.getAttribute("href")).toBe(
      "/settings/connections/skills/new",
    );
  });
});

describe("writing a skill", () => {
  test("saves it for the deployment and opens its page to choose the Bots", async () => {
    const { view, router } = drawAt("/settings/connections/skills/new");
    const user = userEvent.setup({ document });
    await user.type(await view.findByLabelText("命令"), "Standup");
    await user.type(view.getByLabelText("标题"), "Standup notes");
    await user.type(view.getByLabelText("指令"), "Summarise yesterday.");
    skills = [...skills, skill({ id: "skill-standup", slug: "standup" })];
    await user.click(view.getByRole("button", { name: "保存技能" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/settings/connections/skills/standup",
      ),
    );
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/api/plugins/skills",
        body: expect.objectContaining({
          slug: "standup",
          title: "Standup notes",
          instructions: "Summarise yesterday.",
          global: true,
        }),
      },
    ]);
  });
});

describe("choosing a skill's tools", () => {
  test("each app is one row, and its tools are ticked in a dialog", async () => {
    const { view } = drawAt("/settings/connections/skills/new");
    const user = userEvent.setup({ document });
    const notion = (await view.findByText("Notion")).closest("button");
    expect(within(notion as HTMLElement).getByText("未选")).toBeTruthy();
    // No button per tool on the page itself.
    expect(view.queryByRole("button", { name: "search_pages" })).toBeNull();

    await user.click(notion as HTMLElement);
    const dialog = await view.findByRole("dialog");
    // Named for people, described by the first sentence, writes marked.
    expect(within(dialog).getByText("Search pages")).toBeTruthy();
    expect(within(dialog).getByText("Search pages by title.")).toBeTruthy();
    expect(within(dialog).getByText("会做改动")).toBeTruthy();
    await user.click(
      within(dialog).getByRole("checkbox", { name: "使用 Search pages" }),
    );
    await user.click(within(dialog).getByRole("button", { name: "完成" }));

    const row = view.getByText("Notion").closest("button") as HTMLElement;
    expect(within(row).getByText("Search pages")).toBeTruthy();
    expect(within(row).getByText("1/2 个工具")).toBeTruthy();

    await user.type(view.getByLabelText("标题"), "Find a page");
    await user.type(view.getByLabelText("命令"), "find");
    await user.type(view.getByLabelText("指令"), "Find it.");
    await user.click(view.getByRole("button", { name: "保存技能" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.body).toMatchObject({ tools: ["notion/search_pages"] });
  });

  test("Select all ticks every tool of the app", async () => {
    const { view } = drawAt("/settings/connections/skills/new");
    const user = userEvent.setup({ document });
    await user.click(
      (await view.findByText("Notion")).closest("button") as HTMLElement,
    );
    const dialog = await view.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "全选" }));
    expect(
      within(dialog).getByRole("button", { name: "全部取消" }),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "完成" }));
    const row = view.getByText("Notion").closest("button") as HTMLElement;
    expect(within(row).getByText("全部 2 个工具")).toBeTruthy();
  });
});

describe("a skill's page", () => {
  test("each Bot's switch offers or withdraws the skill at once", async () => {
    const { view } = drawAt("/settings/connections/skills/triage");
    const grace = await view.findByRole("switch", {
      name: "Grace 提供 Triage the inbox",
    });
    fireEvent.click(grace);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({
      method: "POST",
      path: "/api/plugins/grants",
      body: { kind: "skill", ref: "triage", agentId: "bot-grace" },
    });
    fireEvent.click(
      view.getByRole("switch", { name: "Ada 提供 Triage the inbox" }),
    );
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]?.method).toBe("DELETE");
    expect(writes[1]?.path).toBe(
      "/api/plugins/grants?kind=skill&ref=triage&agentId=bot-ada",
    );
  });

  test("deleting asks first, then goes back to the list", async () => {
    const { view, router } = drawAt("/settings/connections/skills/triage");
    const user = userEvent.setup({ document });
    await user.click(
      await view.findByRole("button", { name: /^删除\s*删除后没人能再运行它/ }),
    );
    expect(writes).toEqual([]);
    const dialog = await view.findByRole("dialog");
    expect(within(dialog).getByText("删除 Triage the inbox？")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/settings/connections/skills",
      ),
    );
    expect(writes).toEqual([
      { method: "DELETE", path: "/api/plugins/skills/triage", body: null },
    ]);
  });

  test("the screen-reader label of 指令 stays inside its own field", async () => {
    // `sr-only` 是绝对定位的 1px 盒子：没有定位的祖先时它挂到设置页外层 `overflow-hidden` 的容器上，把外层
    // 撑出可滚动的高度（截图和聚焦时滚的是外层，正文下面空出一大片）。它所在的那一栏要 `relative`。
    const { view } = drawAt("/settings/connections/skills/triage");
    const label = await view.findByText("指令", { selector: "label" });
    expect(label.className).toContain("sr-only");
    expect(label.closest('[data-slot="field"]')?.className).toContain(
      "relative",
    );
  });

  test("a skill that is not there says so", async () => {
    const { view } = drawAt("/settings/connections/skills/gone");
    expect(await view.findByText("找不到这个技能")).toBeTruthy();
  });
});

test("the list reads its skills from the plugins page", () => {
  // Guards the cache key these pages share with the rest of Admin.
  expect(pluginKeys.page()).toEqual(["plugins", "page"]);
});

/* ---------------- 技能子页整页：真实路由树、parity 夹具、按受众 ---------------- */

/** 技能那一屏的两组的标题（h3 里组名后面跟着条数）。 */
function groupNames(root: HTMLElement): string[] {
  return [...root.querySelectorAll("h3")]
    .map((heading) => heading.firstChild?.textContent ?? "")
    .filter((name) => name === "我的" || name.endsWith("的"));
}

/** 页面本身：去掉设置侧栏（侧栏里有同名的话题链接和别的页的名字）。 */
function withoutSettingsNav(container: HTMLElement): HTMLElement {
  const copy = container.cloneNode(true) as HTMLElement;
  copy.querySelector('nav[aria-label="设置导航"]')?.remove();
  return copy;
}

describe("技能子页 /settings/connections/skills", () => {
  const TEST_MS = 60000;
  /*
   * 夹具里演示用户自己写了「营销文案写作」，部署有「经营周报」（已上架）「售后话术」「告警分级」三条。
   */
  test(
    "团队版管理员看到你的技能和团队的技能（已安装、上架开关、写一个团队技能）",
    async () => {
      const { container, finalHref } = await renderAt(
        "/settings/connections/skills",
        "team-admin",
      );
      expect(finalHref()).toBe("/settings/connections/skills");
      expect(container.querySelector("h1")?.textContent).toBe("技能");
      const page = within(container);
      // 你的技能：原来 能力 › 技能 那一屏，搜索、撰写、我的、部署都在。
      expect(page.getByRole("searchbox", { name: "搜索技能" })).toBeTruthy();
      expect(page.getByRole("button", { name: "撰写" })).toBeTruthy();
      expect(
        page.getByRole("button", { name: "营销文案写作 的操作" }),
      ).toBeTruthy();
      // 设置的正文宽度里一条技能一行（设置行），不是能力页宽版的三列卡片：卡片在这里只剩一百多像素，名字
      // 一字一行。行的文字那一栏至少留 10rem，右边的看正文、装了几个员工放不下时折到下面。
      // 「经营周报」在下面团队的技能里也有一行，这里取技能那一屏的那一个（设置行的标题）。
      const title = page.getByText("经营周报", {
        selector: '[data-slot="item-title"]',
      });
      expect(title.closest("li")).toBeNull();
      const row = title.closest('[data-slot="item"]');
      if (!row) throw new Error("经营周报不在一行里");
      expect(title.closest('[data-slot="item-content"]')?.className).toContain(
        "min-w-40",
      );
      expect(row.textContent).toContain("/weekly-report");
      expect(row.textContent).toContain("看正文");
      // 两组叫「我的」「团队的」，管理员页以外的说法里没有「部署」。
      expect(groupNames(container).slice(0, 2)).toEqual(["我的", "团队的"]);
      // 两组各是一个读屏读得出组名的区域，组名不带条数（终审 #47）。
      const mine = page.getByRole("region", { name: "我的" });
      expect(within(mine).getByText("营销文案写作")).toBeTruthy();
      expect(page.getByRole("region", { name: "团队的" })).toBeTruthy();
      // 管理员自己写的技能只在「我的」里出现一次，只有那一个删除入口（同数据只留一个控制，规格 15.1）。
      expect(page.getAllByText("营销文案写作")).toHaveLength(1);
      // 团队的技能：团队管理员的一节，在你的技能后面。
      const team = container.querySelector("section#team-skills");
      if (!team) throw new Error("没有 #team-skills 一节");
      const teamView = within(team as HTMLElement);
      expect(teamView.getByRole("heading", { level: 2 }).textContent).toBe(
        "团队的技能",
      );
      expect(team.textContent).toContain(TEAM_ADMIN_NOTE);
      expect(
        teamView
          .getAllByRole("heading", { level: 3 })
          .map((heading) => heading.textContent),
      ).toEqual(["已安装"]);
      // 按钮样式的链接（`Button render={<Link />}`），读屏念作按钮。
      const write = teamView.getByRole("button", { name: "写一个团队技能" });
      expect(write.getAttribute("href")).toBe(
        "/settings/connections/skills/new",
      );
      const listed = teamView.getByRole("switch", {
        name: "上架 /weekly-report",
      });
      expect(listed.getAttribute("aria-checked")).toBe("true");
      expect(
        teamView
          .getByRole("switch", { name: "上架 /after-sales" })
          .getAttribute("aria-checked"),
      ).toBe("false");
      const detail = [...team.querySelectorAll("a")].find(
        (a) =>
          a.getAttribute("href") ===
          "/settings/connections/skills/weekly-report",
      );
      expect(detail?.textContent).toContain("经营周报");
      expect(team.textContent).not.toContain("营销文案写作");
      expect(team.textContent).not.toContain("/copywriting");
      // 原来的按钮名「写一个技能」不再出现（§5.8）。
      expect(container.textContent).not.toContain("写一个技能");
      // 返回连接与技能的技能一节（设置侧栏里同名的话题链接不算）。
      const back = [
        ...withoutSettingsNav(container).querySelectorAll("a"),
      ].find((a) => a.textContent?.trim() === "连接与技能");
      expect(back?.getAttribute("href")).toBe("/settings/connections#skills");
    },
    TEST_MS,
  );

  test(
    "个人版这一节叫技能管理",
    async () => {
      const { container } = await renderAt(
        "/settings/connections/skills",
        "personal",
      );
      const section = container.querySelector("section#team-skills");
      if (!section) throw new Error("没有 #team-skills 一节");
      const view = within(section as HTMLElement);
      expect(view.getByRole("heading", { level: 2 }).textContent).toBe(
        "技能管理",
      );
      expect(section.textContent).not.toContain(TEAM_ADMIN_NOTE);
      expect(
        view.getByRole("button", { name: "新建技能" }).getAttribute("href"),
      ).toBe("/settings/connections/skills/new");
      const row = [...section.querySelectorAll("a")].find(
        (a) =>
          a.getAttribute("href") ===
          "/settings/connections/skills/weekly-report",
      );
      expect(row?.textContent).toContain("经营周报");
      // 团队的东西不在个人版：没有上架开关，也没有写团队技能。
      expect(view.queryByRole("switch")).toBeNull();
      expect(container.textContent).not.toContain("写一个团队技能");
      expect(container.textContent).not.toContain("团队的技能");
      // 你的技能那一屏照旧；个人版没有团队，第二组叫「所有员工的」，也不说「部署」。
      expect(
        within(container).getByRole("button", { name: "撰写" }),
      ).toBeTruthy();
      expect(groupNames(container)).toEqual(["我的", "所有员工的"]);
      expect(withoutSettingsNav(container).textContent).not.toContain("部署");
      // 页头那句按 shared-words 说通顺：每位员工都会的在哪、到哪里改。
      expect(container.textContent).toContain(
        "每位员工都会的在“所有员工的”里，要改就到下面的技能管理。",
      );
    },
    TEST_MS,
  );

  test(
    "成员的团队技能只读",
    async () => {
      const { container } = await renderAt(
        "/settings/connections/skills",
        "team-member",
      );
      const page = within(container);
      expect(container.querySelector("#team-skills")).toBeNull();
      // 管理员页以外不说「部署」：团队的技能那一组叫「团队的」。
      expect(withoutSettingsNav(container).textContent).not.toContain("部署");
      expect(groupNames(container)).toEqual(["我的", "团队的"]);
      // 团队的技能列在「团队的」里，看得到，改不了：没有操作菜单、没有上架开关、没有详情页链接。
      expect(page.getByText("经营周报")).toBeTruthy();
      expect(
        page.queryByRole("button", { name: "经营周报 的操作" }),
      ).toBeNull();
      expect(page.queryByRole("switch")).toBeNull();
      expect(container.textContent).not.toContain("写一个团队技能");
      expect(
        [...container.querySelectorAll("a")].some((a) =>
          a.getAttribute("href")?.startsWith("/settings/connections/skills/"),
        ),
      ).toBe(false);
      // 自己写的照旧能改能删。
      expect(
        page.getByRole("button", { name: "营销文案写作 的操作" }),
      ).toBeTruthy();
    },
    TEST_MS,
  );

  test(
    "团队版点「写一个团队技能」进去的页叫写一个团队技能，个人版仍叫新建技能",
    async () => {
      const team = await renderAt(
        "/settings/connections/skills/new",
        "team-admin",
      );
      expect(team.container.querySelector("h1")?.textContent).toBe(
        "写一个团队技能",
      );
      cleanup();
      queryClient.clear();
      const personal = await renderAt(
        "/settings/connections/skills/new",
        "personal",
      );
      expect(personal.container.querySelector("h1")?.textContent).toBe(
        "新建技能",
      );
    },
    TEST_MS,
  );
});

/* ---------------- 话题页的技能一行：已有的计数不被后台刷新失败盖掉 ---------------- */

describe("话题页 #skills 一行", () => {
  const me = {
    id: "me",
    name: "Me",
    email: "me@example.com",
    role: "user",
    onboarding: null,
  };
  function drawRow(options: { seeded?: PluginSkill[]; meFails?: boolean }) {
    global.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = String(input).split("?")[0];
        if (path === "/api/me" && !options.meFails)
          return Response.json({ user: me });
        // 其余一律读不到：技能列表的后台刷新失败，或者连当前用户都读不到。
        return new Response(null, { status: 500 });
      },
      { preconnect: originalFetch.preconnect },
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    });
    if (options.seeded) {
      client.setQueryData(pluginKeys.page(), {
        catalogue: [],
        servers: [],
        skills: options.seeded,
        botsMayCallBack: true,
        redirectUri: null,
        composioConfigured: false,
      });
    }
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: createRootRoute({ component: SkillsSection }),
    });
    const view = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
    return { view, client };
  }

  test("后台刷新失败时，缓存里已有的计数留着", async () => {
    const { view, client } = drawRow({
      seeded: [
        skill({ id: "a", slug: "a", ownerUserId: "me" }),
        skill({ id: "b", slug: "b", ownerUserId: null }),
        skill({ id: "c", slug: "c", ownerUserId: null }),
      ],
    });
    await waitFor(() =>
      expect(client.getQueryState(pluginKeys.page())?.status).toBe("error"),
    );
    expect(await view.findByText("你写的 1 个 · 团队的 2 个")).toBeTruthy();
    expect(view.queryByText("读不到技能。")).toBeNull();
  });

  test("当前用户读不到时说读不到，不一直停在加载中", async () => {
    const { view } = drawRow({
      seeded: [skill({ id: "b", slug: "b", ownerUserId: null })],
      meFails: true,
    });
    expect(await view.findByText("读不到技能。")).toBeTruthy();
    expect(view.queryByText("技能是员工照着做的具名指令。")).toBeNull();
  });
});
