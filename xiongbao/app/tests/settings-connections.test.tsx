import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import { queryClient } from "@/query-client";
import {
  type AudienceName,
  OfflineWebSocket,
  renderAt,
  settingKeysIn,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 连接与技能 `/settings/connections` 与它的子页 连接 `/settings/connections/apps`（spec §5.3.4，U04、U11、
 * Q05、N21–N23、O09、O10、X04）；Task 25 加从对话中学习、已保存的登录、密钥（G01–G04、I01–I03、N02、N03、
 * L01、L02）：话题页一行进子页；子页是原来 `/connections` 的格子、搜索、浏览应用，团队版
 * 管理员多「团队的应用」和「只用已批准的 MCP 服务器」两节。同一套路由树、同一份 parity 夹具，按受众渲染。
 */

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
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

const TEST_MS = 60000;

/** 个人版的应用目录：一个要先设置的（不是一步就能连的）、一个能直接连接的，代理目录已经设置。 */
const PERSONAL_PLUGINS = {
  catalogue: [
    {
      key: "notion",
      title: "Notion",
      vendor: "Notion",
      summary: "读写你的 Notion 页面。",
      docsUrl: "",
      auth: "user-oauth",
      perInstance: false,
      oneStep: true,
    },
    {
      key: "jira",
      title: "Jira",
      vendor: "Atlassian",
      summary: "读写工单。",
      docsUrl: "",
      auth: "deployment-bearer",
      perInstance: true,
    },
  ],
  servers: [],
  skills: [],
  botsMayCallBack: true,
  redirectUri: null,
  composioConfigured: true,
  provider: "composio",
};

/** 团队版的应用目录：一个已为团队打开的、一个还没打开的。 */
const TEAM_PLUGINS = {
  catalogue: [
    {
      key: "notion",
      title: "Notion",
      vendor: "Notion",
      summary: "读写你的 Notion 页面。",
      docsUrl: "",
      auth: "user-oauth",
      perInstance: false,
    },
    {
      key: "jira",
      title: "Jira",
      vendor: "Atlassian",
      summary: "读写工单。",
      docsUrl: "",
      auth: "deployment-bearer",
      perInstance: true,
    },
  ],
  servers: [
    {
      id: "team:notion",
      title: "Notion",
      logo: null,
      vendor: "Notion",
      url: "https://notion.example/mcp",
      summary: "读写你的 Notion 页面。",
      docsUrl: "",
      provenance: "first-party",
      hasCredential: false,
      toolsRefreshedAt: null,
      lastError: null,
      addedBy: "admin@example.com",
      dynamicClient: true,
      adminConnectOnly: false,
      authScheme: null,
      tools: [],
      withdrawn: [],
      accountMode: null,
      sharedVendorConnected: false,
      ownerGrants: "any",
      ownerGrantsChosen: null,
    },
  ],
  skills: [],
  botsMayCallBack: true,
  redirectUri: null,
  composioConfigured: true,
  provider: "composio",
};

const h1 = (container: HTMLElement) =>
  container.querySelector("h1")?.textContent ?? null;

/* ----------------------- 员工可用的连接器（Task 9 修复轮 2） ----------------------- */

for (const audience of ["team-member", "team-admin"] as AudienceName[]) {
  test(
    `${audience}：员工可用的连接器不再说授予只是管理员的事，指向我的应用和站点预置`,
    async () => {
      const { container } = await renderAt(
        "/settings/connections/apps",
        audience,
        { reads: { "/api/plugins": TEAM_PLUGINS } },
      );
      const connectors = await waitFor(() => {
        const found = container.querySelector("section#connectors");
        if (!found?.textContent?.includes("要装给员工"))
          throw new Error("没画完");
        return found;
      });
      const text = connectors.textContent ?? "";
      // 成员也管自己的应用、装给自己的员工（own-apps 规格 §5.2、§5.6）。
      expect(text).not.toContain("授予是管理员的动作");
      expect(text).not.toContain("只有管理员看得到");
      expect(text).toContain(
        audience === "team-member"
          ? "这些是你能装给自己员工的应用"
          : "这些是员工能用的应用",
      );
      const links = [...connectors.querySelectorAll("a")].map((a) => [
        a.textContent,
        a.getAttribute("href"),
      ]);
      expect(links).toContainEqual([
        "我的应用",
        "/settings/connections/apps#own-apps",
      ]);
      expect(links).toContainEqual([
        "站点预置",
        audience === "team-member"
          ? "/settings/connections/apps#site-presets"
          : "/settings/connections/apps#team-apps",
      ]);
    },
    TEST_MS,
  );
}

/* ------------------------------ U04 ------------------------------ */

test(
  "U04 /connections?error=x&foo=1 去 /settings/connections/apps，参数全部带上",
  async () => {
    const { container, finalHref } = await renderAt(
      "/connections?error=x&foo=1",
      "team-member",
    );
    expect(finalHref()).toBe("/settings/connections/apps?error=x&foo=1");
    expect(h1(container)).toBe("连接");
  },
  TEST_MS,
);

/* ------------------------------ 话题页 ------------------------------ */

for (const audience of [
  "team-admin",
  "team-member",
  "personal",
] as AudienceName[]) {
  test(
    `${audience}：话题页「连接与技能」依次是应用、应用能不能用、技能、从对话中学习、登录信息、密钥（成员没有密钥）`,
    async () => {
      const { container } = await renderAt("/settings/connections", audience);
      expect(h1(container)).toBe("连接与技能");
      const apps = container.querySelector("section#apps");
      if (!apps) throw new Error("没有 #apps 一节");
      const row = [...apps.querySelectorAll("a")].find(
        (a) => a.getAttribute("href") === "/settings/connections/apps",
      );
      expect(row).toBeTruthy();
      expect(row?.textContent).toContain("连接");
      expect(row?.textContent).toMatch(/已连接 \d+ 个应用/);
      // Task 24：技能一行「你写的 N 个 · 团队的 M 个」进技能子页。夹具里演示用户自己写了一条，团队的有三条。
      const skills = container.querySelector("section#skills");
      if (!skills) throw new Error("没有 #skills 一节");
      const skillsRow = [...skills.querySelectorAll("a")].find(
        (a) => a.getAttribute("href") === "/settings/connections/skills",
      );
      // 个人版没有团队：那三条叫「所有员工的」，和技能子页里的组名一致。
      expect(skillsRow?.textContent).toContain(
        audience === "personal"
          ? "你写的 1 个 · 所有员工的 3 个"
          : "你写的 1 个 · 团队的 3 个",
      );
      // Task 25（§5.3.4）：从对话中学习、登录信息、密钥；密钥只有个人版本人和团队版管理员有。
      expect(
        [...container.querySelectorAll("section")].map((part) => part.id),
      ).toEqual(
        audience === "team-member"
          ? ["apps", "app-status", "skills", "learning", "logins"]
          : ["apps", "app-status", "skills", "learning", "logins", "keys"],
      );
      // 侧栏亮「连接与技能」。
      const current = container.querySelector(
        'nav[aria-label="设置导航"] [aria-current="page"]',
      );
      expect(current?.textContent).toContain("连接与技能");
    },
    TEST_MS,
  );
}

/* ------------------------- 从对话中学习（G01–G04） ------------------------- */

test(
  "从对话中学习一节在话题页上：开关、上次学习的摘要和现在学一次、技能草案",
  async () => {
    const { container } = await renderAt("/settings/connections", "personal");
    const learning = container.querySelector("section#learning");
    if (!learning) throw new Error("没有 #learning 一节");
    const view = within(learning as HTMLElement);
    expect(view.getByRole("heading", { level: 2 }).textContent).toBe(
      "从对话中学习",
    );
    const toggle = view.getByRole("switch", { name: "从对话中学习" });
    expect(toggle.getAttribute("data-setting-key")).toBe("learning.enabled");
    expect(settingKeysIn(learning)).toEqual(["learning.enabled"]);
    expect(learning.textContent).toContain("上次学习");
    expect(view.getByRole("button", { name: "现在学一次" })).toBeTruthy();
    // 技能草案是这一节里的一块（h3），不在节外另起平级的节。
    expect(
      view.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["技能草案"]);
    expect(view.getByText("整理周报")).toBeTruthy();
  },
  TEST_MS,
);

/* ------------------------- 登录信息（I01–I03） ------------------------- */

test(
  "登录信息一节一行「已保存的登录 · N 条」进子页，人人都有",
  async () => {
    for (const audience of ["team-member", "personal"] as AudienceName[]) {
      const { container } = await renderAt("/settings/connections", audience);
      const logins = container.querySelector("section#logins");
      if (!logins) throw new Error("没有 #logins 一节");
      const row = [...logins.querySelectorAll("a")].find(
        (a) => a.getAttribute("href") === "/settings/connections/logins",
      );
      if (!row) throw new Error("没有进已保存的登录的一行");
      expect(row.textContent).toContain("已保存的登录");
      expect(row.textContent).toContain("2 条");
      expect(settingKeysIn(logins)).toEqual(["logins"]);
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test(
  "已保存的登录子页：每条的站点、用户名、最近使用和删除；返回连接与技能的登录信息一节",
  async () => {
    const { container, finalHref } = await renderAt(
      "/settings/connections/logins",
      "team-member",
    );
    expect(finalHref()).toBe("/settings/connections/logins");
    expect(h1(container)).toBe("已保存的登录");
    const page = within(pageOf(container));
    expect(page.getByText("https://bi.example.com")).toBeTruthy();
    expect(page.getByText(/support-bot/).textContent).toContain("从未使用");
    expect(
      page.getByRole("button", {
        name: "删除 https://crm.example.com 的登录信息",
      }),
    ).toBeTruthy();
    const back = [...pageOf(container).querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "连接与技能",
    );
    expect(back?.getAttribute("href")).toBe("/settings/connections#logins");
    expect(pageOf(container).textContent).not.toContain("密码");
  },
  TEST_MS,
);

test(
  "工作区关了密码保存时，已保存的登录子页的空态不变",
  async () => {
    for (const logins of [
      [],
      [
        {
          id: "login-1",
          origin: "https://bi.example.com",
          username: "demo@example.com",
          createdAt: "2026-09-01T02:00:00.000Z",
          updatedAt: "2026-10-15T02:00:00.000Z",
          lastUsedAt: null,
        },
      ],
    ]) {
      const { container } = await renderAt(
        "/settings/connections/logins",
        "team-member",
        { reads: { "/api/passwords": { passwordManager: false, logins } } },
      );
      expect(h1(container)).toBe("已保存的登录");
      expect(container.textContent).toContain(
        "这个工作区关闭了密码保存。已有的登录信息会保留，但不会再提供。",
      );
      expect(container.textContent).not.toContain("bi.example.com");
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

/* ------------------------- 密钥（N02、N03、L01、L02） ------------------------- */

test(
  "个人版的节叫你的密钥，团队版管理员的叫团队的密钥，成员没有",
  async () => {
    const cases = [
      ["personal", "你的密钥"],
      ["team-admin", "团队的密钥"],
      ["team-member", null],
    ] as const;
    for (const [audience, title] of cases) {
      const seen: string[] = [];
      const { container } = await renderAt("/settings/connections", audience, {
        seen,
      });
      const keys = container.querySelector("section#keys");
      if (title === null) {
        expect(keys).toBeNull();
        // 成员不去读管理员的密钥接口。
        expect(seen).not.toContain("GET /api/admin/credentials");
      } else {
        if (!keys) throw new Error(`${audience} 没有 #keys 一节`);
        const view = within(keys as HTMLElement);
        expect(view.getByRole("heading", { level: 2 }).textContent).toBe(title);
        // 团队的密钥是管理员节：带固定首句；你的密钥是本人的节，不带。
        expect(keys.textContent?.includes(TEAM_ADMIN_NOTE)).toBe(
          audience === "team-admin",
        );
        const row = [...keys.querySelectorAll("a")].find(
          (a) => a.getAttribute("href") === "/settings/connections/keys",
        );
        if (!row) throw new Error("没有进密钥子页的一行");
        // 夹具里三个在用、一个已吊销。
        expect(row.textContent).toContain("在用 3 个");
      }
      for (const old of ["凭据", "令牌"]) {
        expect(pageOf(container).textContent).not.toContain(old);
      }
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test(
  "密钥子页：标题密钥、按钮添加密钥、一节已保存的密钥；类型说中文、在用和已吊销用字说，已吊销的没有吊销按钮",
  async () => {
    for (const audience of ["personal", "team-admin"] as AudienceName[]) {
      const { container, finalHref } = await renderAt(
        "/settings/connections/keys",
        audience,
      );
      expect(finalHref()).toBe("/settings/connections/keys");
      const page = pageOf(container);
      const view = within(page);
      expect(h1(page)).toBe("密钥");
      const add = view.getByRole("button", { name: "添加密钥" });
      expect(add.getAttribute("href")).toBe("/settings/connections/keys/new");
      expect(
        [...page.querySelectorAll("section h2")].map((h) => h.textContent),
      ).toEqual(["已保存的密钥"]);
      const back = [...page.querySelectorAll("a")].find(
        (a) => a.textContent?.trim() === "连接与技能",
      );
      expect(back?.getAttribute("href")).toBe("/settings/connections#keys");
      // X11：删掉的那一页的行为补进这一页。
      expect(page.textContent).toContain("连接器");
      expect(page.textContent).not.toContain("connector");
      expect(view.getAllByText("在用")).toHaveLength(3);
      expect(view.getAllByText("已吊销")).toHaveLength(1);
      expect(view.getAllByRole("button", { name: "吊销" })).toHaveLength(3);
      for (const old of ["凭据", "令牌", "部署"]) {
        expect(page.textContent).not.toContain(old);
      }
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test(
  "添加密钥页：标题添加密钥，返回密钥子页，保存后回到列表",
  async () => {
    const { container, finalHref } = await renderAt(
      "/settings/connections/keys/new",
      "personal",
    );
    expect(finalHref()).toBe("/settings/connections/keys/new");
    const page = pageOf(container);
    expect(h1(page)).toBe("添加密钥");
    const back = [...page.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "密钥",
    );
    expect(back?.getAttribute("href")).toBe("/settings/connections/keys");
    expect(within(page).getByRole("button", { name: "保存密钥" })).toBeTruthy();
    for (const old of ["凭据", "令牌"]) {
      expect(page.textContent).not.toContain(old);
    }
  },
  TEST_MS,
);

/* ------------------------------ 设置侧栏 ------------------------------ */

test(
  "设置侧栏只剩七个话题",
  async () => {
    const expected = {
      "team-admin": [
        "返回",
        "账户与外观",
        "员工与模型",
        "审批与安全",
        "连接与技能",
        "电脑与设备",
        "主动与通知",
        "团队管理",
      ],
      personal: [
        "返回",
        "账户与外观",
        "员工与模型",
        "审批与安全",
        "连接与技能",
        "电脑与设备",
        "主动与通知",
      ],
    } as const;
    for (const audience of ["team-admin", "personal"] as const) {
      const { container } = await renderAt("/settings/connections", audience);
      const nav = container.querySelector('nav[aria-label="设置导航"]');
      if (!nav) throw new Error("没有设置导航");
      expect(
        [...nav.querySelectorAll("a")].map((a) =>
          (a.textContent ?? "").replace(/，.*$/, "").replace(/\d+$/, "").trim(),
        ),
      ).toEqual([...expected[audience]]);
      expect(nav.textContent).not.toContain("其他设置");
      cleanup();
      queryClient.clear();
    }
  },
  TEST_MS,
);

test(
  "话题页的「已连接 N 个应用」数的是你自己连上的应用",
  async () => {
    const { container } = await renderAt(
      "/settings/connections",
      "team-member",
      {
        reads: {
          "/api/plugins/connections": {
            connections: [
              { serverId: "team:notion", status: "connected" },
              { serverId: "team:jira", status: "connected" },
            ],
          },
        },
      },
    );
    expect(container.querySelector("section#apps")?.textContent).toContain(
      "已连接 2 个应用",
    );
  },
  TEST_MS,
);

/* ------------------------------ 连接子页 ------------------------------ */

test(
  "连接子页：搜索、格子、显示 N 个需要先设置的应用、浏览应用；没有登录信息和密钥两行",
  async () => {
    const { container, finalHref } = await renderAt(
      "/settings/connections/apps",
      "personal",
      { reads: { "/api/plugins": PERSONAL_PLUGINS } },
    );
    expect(finalHref()).toBe("/settings/connections/apps");
    expect(h1(container)).toBe("连接");
    const view = within(container);
    expect(view.getByRole("textbox", { name: "搜索连接" })).toBeTruthy();
    expect(view.getByTestId("account-notion")).toBeTruthy();
    expect(view.getByTestId("account-browse").textContent).toContain(
      "浏览应用",
    );
    expect(
      view.getByRole("button", { name: "显示 1 个需要先设置的应用" }),
    ).toBeTruthy();
    // Q05：话题页上已有登录信息和密钥两节（Task 25），子页不再重复。只看页面本身，不看设置侧栏。
    const page = container.cloneNode(true) as HTMLElement;
    page.querySelector('nav[aria-label="设置导航"]')?.remove();
    expect(page.textContent).not.toContain("登录信息和密钥");
    expect(page.textContent).not.toContain("保存的登录");
    expect(page.textContent).not.toContain("密钥");
    // 返回按钮回连接与技能的应用一节。
    const back = [...page.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "连接与技能",
    );
    expect(back?.getAttribute("href")).toBe("/settings/connections#apps");
    // 个人版没有团队的应用和 MCP 服务器。
    expect(container.querySelector("#team-apps")).toBeNull();
    expect(container.querySelector("#mcp-servers")).toBeNull();
  },
  TEST_MS,
);

test(
  "团队版管理员在连接子页看到站点预置的管理（已添加的站点预置、发现应用）和只用已批准的 MCP 服务器",
  async () => {
    const { container } = await renderAt(
      "/settings/connections/apps",
      "team-admin",
      { reads: { "/api/plugins": TEAM_PLUGINS } },
    );
    const team = container.querySelector("section#team-apps");
    if (!team) throw new Error("没有 #team-apps 一节");
    const teamView = within(team as HTMLElement);
    expect(teamView.getByRole("heading", { level: 2 }).textContent).toBe(
      "站点预置",
    );
    expect(team.textContent).toContain(TEAM_ADMIN_NOTE);
    const parts = teamView
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(parts).toEqual(["已添加的站点预置", "发现应用", "更多应用"]);
    // 已添加的 Notion 按它的行 id 指向它的管理页（管理员自己可能也有一份 Notion）；还没加的 Jira 在发现应用里。
    const notion = teamView.getByTestId("plugin-team:notion");
    expect(notion.getAttribute("href")).toBe(
      "/settings/connections/apps/team%3Anotion",
    );
    // 按地址加站点预置的入口在这一节的标题行，去单独的一页。
    expect(
      teamView
        .getByText("按地址添加站点预置")
        .closest("a")
        ?.getAttribute("href"),
    ).toBe("/settings/connections/apps/new?target=preset");
    expect(teamView.getByTestId("plugin-jira").textContent).toContain("未添加");
    expect(teamView.getByTestId("plugin-directory").textContent).toContain(
      "浏览应用",
    );
    // 旧名不再出现（N21、N22）：标题、按钮、行里的任何文字都算，不只比较标题全文。
    for (const old of ["已连接", "发现插件", "浏览插件", "插件"]) {
      expect(team.textContent).not.toContain(old);
    }

    const mcp = container.querySelector("section#mcp-servers");
    if (!mcp) throw new Error("没有 #mcp-servers 一节");
    const mcpView = within(mcp as HTMLElement);
    expect(mcpView.getByRole("heading", { level: 2 }).textContent).toBe(
      "MCP 服务器",
    );
    expect(
      mcpView.getByRole("switch", { name: "只用已批准的 MCP 服务器" }),
    ).toBeTruthy();
    expect(settingKeysIn(mcp)).toEqual(["enterprise.mcpAllowlist"]);
    // 节的顺序：你的格子、我的应用、员工可用的连接器、站点预置的管理、MCP 服务器。管理员不另画给成员看的
    // 「站点预置」一节：同一批预置就在管理那一节里。
    const titles = [...container.querySelectorAll("section > div h2, h2")]
      .map((heading) => heading.textContent)
      .filter((text, index, all) => all.indexOf(text) === index);
    expect(container.querySelector("#site-presets")).toBeNull();
    expect(titles.indexOf("我的应用")).toBeGreaterThan(-1);
    expect(titles.indexOf("我的应用")).toBeLessThan(
      titles.indexOf("员工可用的连接器"),
    );
    expect(titles.indexOf("站点预置")).toBeLessThan(
      titles.indexOf("MCP 服务器"),
    );
    expect(titles.indexOf("员工可用的连接器")).toBeLessThan(
      titles.indexOf("站点预置"),
    );
  },
  TEST_MS,
);

test(
  "只用已批准的 MCP 服务器：开关和每个服务器的批准开关写 mcpAllowlist",
  async () => {
    const seen: string[] = [];
    const enterprise = {
      capabilities: [],
      settings: {
        ssoRequired: false,
        actionRecording: false,
        inactiveComputerDays: 7,
        modelAllowlist: { enabled: false, models: [] },
        mcpAllowlist: { enabled: true, servers: [] },
        proactiveDailyRuns: 24,
        modelSelection: false,
      },
      groups: [],
      network: [],
      defaultDestinations: [],
      mcpServers: [
        {
          id: "notion",
          rowIds: ["team:notion"],
          title: "Notion",
          url: "https://notion.example/mcp",
        },
      ],
      builtInModel: null,
      scim: {
        configured: false,
        connectionId: "",
        baseUrl: null,
        rotating: false,
      },
      otel: { configured: false },
      actionRecordRetentionDays: 30,
    };
    const bodies: unknown[] = [];
    const { container } = await renderAt(
      "/settings/connections/apps",
      "team-admin",
      { reads: { "/api/admin/enterprise": enterprise }, seen },
    );
    const mcp = within(
      container.querySelector("section#mcp-servers") as HTMLElement,
    );
    expect(mcp.getByText("已批准 0 个")).toBeTruthy();
    const stub = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") bodies.push(JSON.parse(String(init.body)));
        return stub(input, init);
      },
      { preconnect: stub.preconnect },
    );
    fireEvent.click(mcp.getByRole("switch", { name: "批准 Notion" }));
    await waitFor(() =>
      expect(seen).toContain("PUT /api/admin/enterprise/settings/mcpAllowlist"),
    );
    expect(bodies[0]).toEqual({
      value: { enabled: true, servers: ["notion"] },
    });
  },
  TEST_MS,
);

test(
  "团队版成员在连接子页看不到团队的应用和 MCP 服务器，也不去读管理员的接口",
  async () => {
    const seen: string[] = [];
    const { container } = await renderAt(
      "/settings/connections/apps",
      "team-member",
      { seen },
    );
    expect(h1(container)).toBe("连接");
    expect(container.querySelector("#team-apps")).toBeNull();
    expect(container.querySelector("#mcp-servers")).toBeNull();
    expect(seen).not.toContain("GET /api/admin/enterprise");
    // ▲ 员工可用的连接器团队版所有人都有。
    expect(container.textContent).toContain("员工可用的连接器");
  },
  TEST_MS,
);

test(
  "U11 /admin/plugins 落到连接子页的团队的应用一节",
  async () => {
    const { container, finalHref } = await renderAt(
      "/admin/plugins",
      "team-admin",
    );
    expect(finalHref()).toBe("/settings/connections/apps#team-apps");
    expect(container.querySelector("section#team-apps")).not.toBeNull();
  },
  TEST_MS,
);

test(
  "U11 /admin/plugins 对成员落在连接子页页顶，团队的应用一节不画、不报错",
  async () => {
    const { container, finalHref } = await renderAt(
      "/admin/plugins",
      "team-member",
    );
    expect(finalHref()).toBe("/settings/connections/apps#team-apps");
    expect(h1(container)).toBe("连接");
    expect(container.querySelector("#team-apps")).toBeNull();
    expect(container.textContent).not.toContain("出了点问题");
  },
  TEST_MS,
);

/* ------------------------------ 企业管控 ------------------------------ */

test(
  "企业管控已拆散（U57 转到团队管理），那里没有 MCP 服务器",
  async () => {
    const { container, finalHref } = await renderAt(
      "/admin/enterprise",
      "team-admin",
    );
    expect(finalHref()).toBe("/settings/team#sign-in");
    expect(h1(container)).toBe("团队管理");
    expect(container.textContent).not.toContain("MCP 服务器");
    expect(container.textContent).not.toContain("只用已批准的服务器");
  },
  TEST_MS,
);

/* ------------------------------ 应用页（Task 22） ------------------------------ */

/** 应用页的目录：Notion 按提问者本人连接（你连上了），Jira 是团队共用一份凭据。 */
const APP_PAGE_PLUGINS = {
  ...TEAM_PLUGINS,
  servers: [
    TEAM_PLUGINS.servers[0],
    {
      ...TEAM_PLUGINS.servers[0],
      id: "team:jira",
      title: "Jira",
      vendor: "Atlassian",
      summary: "读写工单。",
      provenance: "catalogue",
      hasCredential: true,
      dynamicClient: false,
    },
  ],
};
const MY_NOTION = {
  connections: [
    {
      serverId: "team:notion",
      scope: "read write",
      connectedAt: "2026-11-07T04:21:42.051Z",
      verified: true,
      verifiedAt: "2026-11-07T04:21:42.051Z",
      probe: null,
      checkable: true,
    },
  ],
  redirectUri: null,
};

/** 页面本身（去掉设置侧栏）。 */
function pageOf(container: HTMLElement): HTMLElement {
  const page = container.cloneNode(true) as HTMLElement;
  page.querySelector('nav[aria-label="设置导航"]')?.remove();
  return page;
}

test(
  "应用页：本人授权的应用连上了，菜单里能重新连接，也能断开；断开只在熊宝这边，并说清厂商那边还留着什么",
  async () => {
    let mine: unknown = MY_NOTION;
    const seen: string[] = [];
    const page = await renderAt(
      "/settings/connections/apps/notion",
      "team-member",
      {
        reads: {
          "/api/plugins": APP_PAGE_PLUGINS,
          "/api/plugins/connections": () => Response.json(mine),
        },
        writes: {
          "POST /api/plugins/servers/notion/connect": () =>
            Response.json({ connected: true }),
          "DELETE /api/plugins/servers/team%3Anotion/connection": () => {
            mine = { connections: [], redirectUri: null };
            return Response.json({
              disconnected: true,
              vendorRevocationRequested: false,
            });
          },
        },
        seen,
      },
    );
    const view = within(page.container);
    const user = userEvent.setup({ document });
    const menu = within(document.body);

    await user.click(await view.findByRole("button", { name: /已连接/ }));
    await user.click(await menu.findByRole("menuitem", { name: /重新连接/ }));
    await waitFor(() =>
      expect(seen).toContain("POST /api/plugins/servers/notion/connect"),
    );

    await user.click(view.getByRole("button", { name: /已连接/ }));
    await user.click(
      await menu.findByRole("menuitem", { name: "断开你的 Notion 账号" }),
    );
    await waitFor(() =>
      expect(seen).toContain(
        "DELETE /api/plugins/servers/team%3Anotion/connection",
      ),
    );
    const said = await view.findByRole("status");
    expect(said.textContent).toContain("已断开");
    expect(said.textContent).toContain("授权记录还在");
    expect(page.container.textContent).not.toContain("断开功能还没有做好");
    expect(await view.findByRole("button", { name: "连接" })).toBeTruthy();
  },
  TEST_MS,
);

test("应用页：你的账号、团队账号、访问权限；团队版管理员多一节「团队设置」", async () => {
  // 成员：Notion 是你的账号，连上了，所以有访问权限；没有团队设置。
  const member = await renderAt(
    "/settings/connections/apps/notion",
    "team-member",
    {
      reads: {
        "/api/plugins": APP_PAGE_PLUGINS,
        "/api/plugins/connections": MY_NOTION,
      },
    },
  );
  expect(member.finalHref()).toBe("/settings/connections/apps/notion");
  expect(h1(member.container)).toBe("Notion");
  const memberPage = within(pageOf(member.container));
  expect(memberPage.getByText("你的账号")).toBeTruthy();
  expect(memberPage.getByRole("heading", { name: "访问权限" })).toBeTruthy();
  expect(member.container.querySelector("#team-app")).toBeNull();
  expect(member.container.textContent).not.toContain("团队设置");
  cleanup();
  queryClient.clear();

  // 成员：Jira 是团队账号，没有自己要连的。
  const shared = await renderAt(
    "/settings/connections/apps/jira",
    "team-member",
    { reads: { "/api/plugins": APP_PAGE_PLUGINS } },
  );
  expect(within(pageOf(shared.container)).getByText("团队账号")).toBeTruthy();
  expect(shared.container.querySelector("#team-app")).toBeNull();
  cleanup();
  queryClient.clear();

  // 团队版管理员：同样的上半页，再多一节团队设置（原来管理 › 插件里这个应用的全部行）。
  const admin = await renderAt(
    "/settings/connections/apps/notion#team-app",
    "team-admin",
    {
      reads: {
        "/api/plugins": APP_PAGE_PLUGINS,
        "/api/plugins/connections": MY_NOTION,
        // 没有人在申请这个应用：申请那一块不画。
        "/api/plugins/access-requests": { requests: [] },
      },
    },
  );
  const adminPage = pageOf(admin.container);
  expect(h1(adminPage)).toBe("Notion");
  expect(within(adminPage).getAllByText("你的账号")).toHaveLength(1);
  expect(
    within(adminPage).getByRole("heading", { name: "访问权限" }),
  ).toBeTruthy();
  const team = adminPage.querySelector("section#team-app");
  if (!team) throw new Error("没有 #team-app 一节");
  const teamView = within(team as HTMLElement);
  expect(teamView.getByRole("heading", { level: 2 }).textContent).toBe(
    "团队设置",
  );
  expect(team.textContent).toContain(TEAM_ADMIN_NOTE);
  expect(
    teamView.getByRole("switch", { name: "为这个部署启用 Notion" }),
  ).toBeTruthy();
  // 「员工的主人可以把它给自己的员工」不再画：规格 §5.2 起它不拦任何人装预置。
  expect(
    teamView.queryByRole("switch", {
      name: "让员工的主人可以把 Notion 给自己的员工",
    }),
  ).toBeNull();
  // 团队设置在你的账号、访问权限之后，而且是页面上最后一节：原来管理员页的几节（接入方式、工具、申请…）
  // 都是这一节里的小标题，不在节外另起平级的节（N24）。
  const headings = [...adminPage.querySelectorAll("h2")].map(
    (heading) => heading.textContent,
  );
  expect(headings.indexOf("访问权限")).toBeLessThan(
    headings.indexOf("团队设置"),
  );
  expect(headings.at(-1)).toBe("团队设置");
  expect(headings).not.toContain("连接");
  expect(headings).not.toContain("工具");
  const parts = [...team.querySelectorAll("h3")].map(
    (heading) => heading.textContent,
  );
  expect(parts).toEqual(["接入方式", "工具"]);
  // 管理员节的固定首句只说一次，盖住整节。
  expect(adminPage.textContent?.split(TEAM_ADMIN_NOTE).length).toBe(2);
  // 有团队设置时，叫「连接」的标题和按钮也不和返回按钮撞名：返回按钮念「返回连接」。
  const adminView = within(adminPage);
  expect(
    adminView.getByRole("button", { name: "返回连接" }).textContent?.trim(),
  ).toBe("连接");
  expect(adminView.queryAllByRole("heading", { name: "连接" })).toHaveLength(0);
  cleanup();
  queryClient.clear();

  // 个人版：今天就合在一页的那一页，没有团队设置。
  const personal = await renderAt(
    "/settings/connections/apps/notion",
    "personal",
    { reads: { "/api/plugins": PERSONAL_PLUGINS } },
  );
  expect(h1(personal.container)).toBe("Notion");
  expect(personal.container.querySelector("#team-app")).toBeNull();
}, 120000);

test(
  "应用页的返回按钮叫「连接」、回连接子页；可及名「返回连接」，和页上自己的「连接」按钮不重名",
  async () => {
    const { container } = await renderAt(
      "/settings/connections/apps/notion",
      "team-member",
      { reads: { "/api/plugins": APP_PAGE_PLUGINS } },
    );
    const page = within(pageOf(container));
    const back = page.getByRole("button", { name: "返回连接" });
    expect(back.textContent?.trim()).toBe("连接");
    expect(back.getAttribute("href")).toBe("/settings/connections/apps");
    // 没连上的 Notion：页上只有一个叫「连接」的按钮，就是去授权的那一个。
    expect(page.getAllByRole("button", { name: "连接" })).toHaveLength(1);
    expect(page.queryByText("全部连接")).toBeNull();
  },
  TEST_MS,
);

test(
  "站点预置各行按行 id 指向新的应用页（Task 22）",
  async () => {
    const { container } = await renderAt(
      "/settings/connections/apps",
      "team-admin",
      { reads: { "/api/plugins": TEAM_PLUGINS } },
    );
    const team = container.querySelector("section#team-apps") as HTMLElement;
    // 按行 id：管理员自己也可能有同一个目录条目的一份，按目录键打开的是他自己那份。
    expect(
      within(team).getByTestId("plugin-team:notion").getAttribute("href"),
    ).toBe("/settings/connections/apps/team%3Anotion");
    expect(
      within(team).getByTestId("plugin-directory").getAttribute("href"),
    ).toBe("/settings/connections/apps/browse/composio");
  },
  TEST_MS,
);

/* ----------------------- 修复第 3 轮：不存在的应用、成员看站点账号的预置 ----------------------- */

test(
  "地址里的应用不存在：标题不是地址里的编号，也不说「不需要你自己连接」",
  async () => {
    const { container } = await renderAt(
      "/settings/connections/apps/own-deadbeef",
      "team-member",
      { reads: { "/api/plugins": APP_PAGE_PLUGINS } },
    );
    const page = pageOf(container);
    expect(h1(page)).toBe("找不到这个应用");
    expect(page.textContent).not.toContain("own-deadbeef");
    expect(page.textContent).not.toContain("这个应用不需要你自己连接。");
    expect(page.textContent).toContain("可能已经删掉了");
    expect(page.querySelector("#app-settings")).toBeNull();
  },
  TEST_MS,
);

/** Notion 的站点预置用站点的账号：成员的员工装不上它。 */
const SITE_NOTION = {
  ...TEAM_PLUGINS.servers[0],
  mine: false,
  siteAccount: true,
  catalogueKey: "notion",
};
/** 成员自己加的一份 Notion。 */
const MY_OWN_NOTION = {
  ...TEAM_PLUGINS.servers[0],
  id: "own-7d0c9a52-3c1e-4f8e-9a0b-5d1f2e3c4b5a",
  mine: true,
  siteAccount: false,
  catalogueKey: "notion",
  addedBy: "member@example.com",
};
const SITE_ACCOUNT_SENTENCE =
  "这个应用用的是站点的共用账号，只给管理员的员工用。";

test(
  "成员打开用站点账号的预置、还没加自己的一份：不给预置画「连接」，说一句那一份只给管理员的员工用",
  async () => {
    const { container } = await renderAt(
      "/settings/connections/apps/team%3Anotion",
      "team-member",
      {
        reads: {
          "/api/plugins": { ...TEAM_PLUGINS, servers: [SITE_NOTION] },
          "/api/plugins/connections": { connections: [], redirectUri: null },
        },
      },
    );
    const page = pageOf(container);
    const view = within(page);
    expect(h1(page)).toBe("Notion");
    expect(page.textContent).toContain(SITE_ACCOUNT_SENTENCE);
    expect(view.queryAllByRole("button", { name: "连接" })).toHaveLength(0);
    expect(view.queryByText("你的账号")).toBeNull();
    expect(page.textContent).not.toContain("没有员工能以你的身份使用它");
    // 下面「我的应用」一节让他加自己的一份。
    const own = page.querySelector("section#app-settings") as HTMLElement;
    expect(
      within(own).getByRole("switch", { name: "把 Notion 加到我的应用" }),
    ).toBeTruthy();
  },
  TEST_MS,
);

test("成员已经加了自己的一份：从预置的行 id 进来，上半页读他自己那一行的连接状态；管理员照旧读预置", async () => {
  const reads = {
    "/api/plugins": {
      ...TEAM_PLUGINS,
      servers: [SITE_NOTION, MY_OWN_NOTION],
    },
    "/api/plugins/connections": {
      connections: [
        { ...MY_NOTION.connections[0], serverId: MY_OWN_NOTION.id },
      ],
      redirectUri: null,
    },
    "/api/plugins/access-requests": { requests: [] },
  };
  const member = await renderAt(
    "/settings/connections/apps/team%3Anotion",
    "team-member",
    { reads },
  );
  const memberPage = pageOf(member.container);
  const memberView = within(memberPage);
  expect(memberPage.textContent).not.toContain(SITE_ACCOUNT_SENTENCE);
  expect(memberView.getByText("你的账号")).toBeTruthy();
  expect(memberView.getByRole("button", { name: /已连接/ })).toBeTruthy();
  expect(memberView.getByRole("heading", { name: "访问权限" })).toBeTruthy();
  cleanup();
  queryClient.clear();

  // 管理员：预置给他的员工用，上半页照旧是预置这一行，他自己没连预置。
  const admin = await renderAt(
    "/settings/connections/apps/team%3Anotion",
    "team-admin",
    { reads },
  );
  const adminPage = pageOf(admin.container);
  const adminView = within(adminPage);
  expect(adminPage.textContent).not.toContain(SITE_ACCOUNT_SENTENCE);
  expect(adminView.getByText("你的账号")).toBeTruthy();
  expect(adminView.queryByRole("button", { name: /已连接/ })).toBeNull();
  expect(adminView.getAllByRole("button", { name: "连接" })).toHaveLength(1);
}, 120000);
