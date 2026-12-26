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
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AlwaysAskSection,
  DesktopWordsSection,
  TeamApprovalSection,
  TeamRulesSection,
} from "@/components/approvals/team-settings";
import { queryClient as appQueryClient } from "@/query-client";
import {
  AUDIENCES,
  OfflineWebSocket,
  renderAt,
  settingKeysIn,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/** 审批与安全 ★ 团队的节：团队的审批设置、总要先问的操作、桌面逐次审批、团队规则、记录与导出。 */

const originalWebSocket = globalThis.WebSocket;
beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  appQueryClient.clear();
});
afterAll(async () => {
  await settleReactWork();
  globalThis.WebSocket = originalWebSocket;
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
const sent: { path: string; method: string; body: unknown }[] = [];

const inbox = {
  enabled: false,
  requests: [
    {
      id: "request-1",
      status: "pending",
      createdAt: new Date().toISOString(),
      action: {
        botId: "Shopper",
        toolRef: "computer_click",
        effect: "write",
        scope: "shop.example",
        threadId: "thread",
        args: { element: "Pay now" },
        target: {},
        toolCallId: "pay-call",
        policy: {
          behaviour: "hand_off",
          source: "safety",
          reason:
            "Paying, purchasing or moving money is always done by the person.",
        },
      },
    },
  ],
  rules: [
    {
      id: "mine",
      botId: "*",
      toolRef: "mcp/gmail/*",
      effect: "*",
      scope: "*",
      behaviour: "allow",
    },
  ],
  teamRules: [
    {
      id: "locked",
      botId: "*",
      toolRef: "mcp/drive/share",
      effect: "*",
      scope: "*",
      behaviour: "ask",
    },
  ],
  preferences: { enabled: false, autoReview: false, hostCommands: "allow" },
  team: {
    enforceAutoReview: true,
    customRulesEnabled: true,
    hostCommandsCap: "ask",
  },
  hostCommands: "ask",
  questions: [],
};

beforeEach(() => {
  sent.length = 0;
  global.fetch = Object.assign(
    async (path: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(path);
      if (init?.method && init.method !== "GET") {
        sent.push({
          path: url,
          method: init.method,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true });
      }
      if (url === "/api/approvals") return Response.json(inbox);
      if (url === "/api/plugins/shared-use")
        return Response.json({ requests: [] });
      if (url === "/api/me")
        return Response.json({
          user: { id: "me", email: "me@example.test", role: "admin" },
        });
      return new Response(null, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
});
afterEach(() => {
  global.fetch = originalFetch;
});

/** 四个团队的节摆在一起，在路由里：团队规则一节链到用一句话描述。 */
function TeamSections() {
  return (
    <>
      <TeamApprovalSection />
      <AlwaysAskSection />
      <DesktopWordsSection />
      <TeamRulesSection />
    </>
  );
}

function draw() {
  const root = createRootRoute({ component: TeamSections });
  const describe = createRoute({
    path: "/settings/approvals/describe",
    getParentRoute: () => root,
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([describe]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("an administrator sets the team-wide controls", async () => {
  const view = draw();
  await view.findByText("团队的审批设置");
  const user = userEvent.setup({ document });
  await user.click(
    view.getByRole("combobox", {
      name: "成员电脑上运行命令的上限",
    }),
  );
  await user.click(await view.findByRole("option", { name: "从不" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team",
      method: "PATCH",
      body: { hostCommandsCap: "never" },
    }),
  );
  // Team rules only: a member's own rules are theirs, in Settings.
  expect(view.getAllByRole("button", { name: "移除" }).length).toBe(1);
});

test("an administrator adds a team rule for every Bot", async () => {
  const view = draw();
  await view.findByText("添加团队规则");
  const user = userEvent.setup({ document });
  await user.click(view.getByRole("button", { name: /添加团队规则/ }));
  await user.type(
    await view.findByRole("textbox", { name: "工具或应用" }),
    "mcp/slack/*",
  );
  await user.click(view.getByRole("button", { name: "保存规则" }));
  await waitFor(() =>
    expect(sent).toContainEqual({
      path: "/api/approvals/team/rules",
      method: "POST",
      body: {
        botId: "*",
        toolRef: "mcp/slack/*",
        effect: "*",
        scope: "*",
        behaviour: "ask",
      },
    }),
  );
});

/* -------------------- 整页：审批与安全 · 团队的节（Task 10，spec §5.3.3） -------------------- */

const ACTION_KIND_KEYS = [
  "approvals.team.actionKinds.sending",
  "approvals.team.actionKinds.deleting",
  "approvals.team.actionKinds.sharing",
  "approvals.team.actionKinds.publishing",
];
const TEAM_KEYS = [
  "approvals.team.enforceAutoReview",
  "approvals.team.customRulesEnabled",
  "approvals.team.enforceDangerousCommands",
  "approvals.team.hostCommandsCap",
  ...ACTION_KIND_KEYS,
  "approvals.team.desktopActionWords",
  "approvals.team.rules",
  "enterprise.actionRecording",
];
const PAGE_MS = 60000;

function sectionIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll("section[id]")].map(
    (section) => section.id,
  );
}

test(
  "团队版管理员在你的设置之后看到 团队的审批设置、总要先问的操作、桌面逐次审批、团队规则、边界规则、记录与导出、动作推演",
  async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    expect(sectionIds(container)).toEqual([
      "my-approvals",
      "granted",
      "audit",
      "more-approvals",
      "my-rules",
      "shared-consents",
      "team-approvals",
      "always-ask",
      "desktop-words",
      "team-rules",
      "boundaries",
      "records",
      "what-if",
    ]);
    const title = (id: string) =>
      container.querySelector(`section#${id} h2`)?.textContent;
    expect(title("team-approvals")).toBe("团队的审批设置");
    expect(title("always-ask")).toBe("总要先问的操作");
    expect(title("desktop-words")).toBe("桌面逐次审批");
    expect(title("team-rules")).toBe("团队规则");
    expect(title("boundaries")).toBe("边界规则");
    expect(title("records")).toBe("记录与导出");
    expect(title("what-if")).toBe("动作推演");
    // 八个键各出现一次（各节的读取各自结束，等它们都画出来）。
    await waitFor(() =>
      expect(
        TEAM_KEYS.every((key) => settingKeysIn(container).includes(key)),
      ).toBe(true),
    );
    const keys = settingKeysIn(container);
    for (const key of TEAM_KEYS) {
      expect(keys.filter((found) => found === key)).toEqual([key]);
    }
    // 到子页的几行指向子页现在的地址。
    const hrefs = (id: string) =>
      [...container.querySelectorAll(`section#${id} a`)].map((node) =>
        node.getAttribute("href"),
      );
    expect(hrefs("team-approvals")).toContain("/settings/approvals/guidance");
    expect(hrefs("team-rules")).toContain("/settings/approvals/describe");
    expect(hrefs("boundaries")).toContain("/settings/approvals/boundaries");
    expect(hrefs("what-if")).toContain("/settings/approvals/what-if");
    // 成员电脑上运行命令的上限：新名字，旧名字不再出现。
    expect(container.textContent).toContain("成员电脑上运行命令的上限");
    expect(container.textContent).not.toContain("成员电脑上执行命令的上限");
    // 共享账号的使用申请不在设置页的任何一节里。
    expect(container.textContent).not.toContain("使用申请");
  },
  PAGE_MS,
);

test(
  "「成员的个人规则可以放宽审批」写的是 customRulesEnabled，描述点名团队管理里的另一个开关",
  async () => {
    const { container } = await renderAt("/settings/approvals", "team-admin");
    await waitFor(() =>
      expect(
        container.querySelector(
          '[data-setting-key="approvals.team.customRulesEnabled"]',
        ),
      ).not.toBeNull(),
    );
    const switchEl = container.querySelector(
      '[data-setting-key="approvals.team.customRulesEnabled"]',
    );
    expect(switchEl?.getAttribute("aria-labelledby")).toBeTruthy();
    const row = switchEl?.closest("[data-slot='item']");
    expect(row?.textContent).toContain("成员的个人规则可以放宽审批");
    expect(row?.textContent).not.toContain("允许成员设置个人规则");
    expect(row?.textContent).toContain(
      "团队管理 › 权限 › 成员可以保存个人规则",
    );
    const base = globalThis.fetch;
    const calls: { path: string; method: string; body: unknown }[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method && init.method !== "GET") {
          calls.push({
            path: String(input),
            method: init.method,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          });
        }
        return base(input, init);
      },
      { preconnect: base.preconnect },
    );
    const user = userEvent.setup({ document });
    await user.click(switchEl as Element);
    await waitFor(() =>
      expect(calls).toContainEqual({
        path: "/api/approvals/team",
        method: "PATCH",
        body: { customRulesEnabled: expect.any(Boolean) },
      }),
    );
    expect(Object.keys(calls[0]?.body as object)).toEqual([
      "customRulesEnabled",
    ]);
  },
  PAGE_MS,
);

test(
  "成员和个人版看不到任何团队节",
  async () => {
    for (const audience of AUDIENCES) {
      if (audience === "team-admin" || audience === "unknown-edition") continue;
      const { container } = await renderAt("/settings/approvals", audience);
      const ids = sectionIds(container);
      for (const id of [
        "team-approvals",
        "always-ask",
        "desktop-words",
        "team-rules",
        "boundaries",
        "records",
        "what-if",
      ]) {
        expect(ids).not.toContain(id);
      }
      for (const key of TEAM_KEYS) {
        expect(settingKeysIn(container)).not.toContain(key);
      }
      cleanup();
      appQueryClient.clear();
    }
  },
  PAGE_MS * 2,
);

test(
  "企业管控已拆散（U57 转到团队管理），那里没有记录与导出；管理 › 审批的旧地址转到审批与安全的团队的审批设置（U42）",
  async () => {
    const enterprise = await renderAt("/admin/enterprise", "team-admin");
    expect(enterprise.finalHref()).toBe("/settings/team#sign-in");
    expect(enterprise.container.querySelector("h1")?.textContent).toBe(
      "团队管理",
    );
    expect(enterprise.container.textContent).not.toContain("记录与导出");
    expect(
      settingKeysIn(enterprise.container).filter(
        (key) => key === "enterprise.actionRecording",
      ),
    ).toEqual([]);
    cleanup();
    appQueryClient.clear();
    const approvals = await renderAt("/admin/approvals", "team-admin");
    expect(approvals.finalHref()).toBe("/settings/approvals#team-approvals");
    expect(
      approvals.container.querySelectorAll("section#team-approvals"),
    ).toHaveLength(1);
  },
  PAGE_MS,
);

test(
  "读不到版本的管理员（按团队版）也看得到团队节",
  async () => {
    const { container } = await renderAt(
      "/settings/approvals",
      "unknown-edition",
    );
    expect(sectionIds(container)).toContain("team-approvals");
    expect(sectionIds(container)).toContain("records");
  },
  PAGE_MS,
);

test(
  "团队成员打开审批与安全，不请求只有管理员读得到的边界规则",
  async () => {
    const base = globalThis.fetch;
    const urls: string[] = [];
    // renderAt 会换掉 fetch，所以包在 renderAt 之后再记也来不及：先记下 renderAt 内部装的桩。
    const original = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    let installed = base;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      get: () => installed,
      set: (next: typeof fetch) => {
        installed = Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            urls.push(String(input instanceof Request ? input.url : input));
            return next(input, init);
          },
          { preconnect: base.preconnect },
        );
      },
    });
    try {
      await renderAt("/settings/approvals", "team-member");
    } finally {
      if (original) Object.defineProperty(globalThis, "fetch", original);
    }
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => url.includes("/api/computers/policy"))).toEqual(
      [],
    );
  },
  PAGE_MS,
);
