import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { queryClient } from "@/query-client";
import {
  type AudienceName,
  OfflineWebSocket,
  renderAt,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/**
 * 审批与安全页的「你已经给的授权」：散在各处的长期授权在这里看得全，每一项写清给了谁、能做什么、到什么时候，
 * 旁边就能撤销，撤销打的是那一种授权自己的接口。
 */

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

type Sent = { method: string; path: string; body: unknown };
const sent: Sent[] = [];

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  globalThis.WebSocket = OfflineWebSocket as unknown as typeof WebSocket;
});
beforeEach(() => {
  sent.length = 0;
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

const approvals = (over: Record<string, unknown> = {}) => ({
  enabled: false,
  requests: [],
  rules: [],
  teamRules: [],
  conversationGrants: [],
  preferences: { enabled: false, autoReview: false, hostCommands: "ask" },
  team: { customRulesEnabled: true, hostCommandsCap: "allow" },
  hostCommands: "ask",
  questions: [],
  ...over,
});

const studio = {
  id: "device-1",
  deviceId: "studio-1",
  name: "峰哥工作站",
  platform: "win32",
  lastSeenAt: new Date().toISOString(),
  online: true,
  apps: [
    { ref: "app_excel", name: "Excel", trustReadOnly: true },
    { ref: "app_blender", name: "Blender", trustReadOnly: false },
  ],
};

/** 画出这一页，写请求都记下来，默认答成功；`reads` 换掉几个读取的回答，`answer` 换掉写请求的。 */
async function open(
  reads: Record<string, unknown>,
  audience: AudienceName = "team-member",
  answer: (request: Sent) => Response = () =>
    Response.json({
      app: { ref: "app_excel", name: "Excel", trustReadOnly: false },
    }),
) {
  const view = await renderAt("/settings/approvals", audience, { reads });
  const answered = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return answered(input, init);
      const request: Sent = {
        method,
        path: new URL(String(input), "http://localhost/").pathname,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      sent.push(request);
      return answer(request);
    },
    { preconnect: originalFetch.preconnect },
  );
  const section = await waitFor(() => {
    const found = view.container.querySelector("section#granted");
    if (!found) throw new Error("no granted section yet");
    return found as HTMLElement;
  });
  return { ...view, granted: within(section), section };
}

const GRANTED = {
  "/api/approvals": approvals({
    rules: [
      {
        id: "standing",
        botId: "*",
        toolRef: "mcp/gmail/*",
        effect: "*",
        scope: "*",
        behaviour: "allow",
      },
      {
        id: "asks",
        botId: "*",
        toolRef: "mcp/notion/*",
        effect: "*",
        scope: "*",
        behaviour: "ask",
      },
    ],
    conversationGrants: [
      {
        id: "talk",
        threadId: "thread-1",
        botId: "agent-analyst",
        toolRef: "slack/chat_postMessage",
        effect: "write",
        scope: "*",
        createdAt: new Date().toISOString(),
      },
    ],
  }),
  "/api/devices": { devices: [studio] },
  "/api/team-bots/consents": {
    consents: [{ botId: "bot-9", serverId: "gmail", decision: "once" }],
    everyBot: ["github"],
  },
};

const PAGE_MS = 60000;

test(
  "every standing authorization is one line saying what, for whom and how long; a rule that only asks is not one",
  async () => {
    const { granted, section } = await open(GRANTED);
    const revokes = await waitFor(() => {
      const found = granted.getAllByRole("button", { name: /^撤销：/ });
      expect(found).toHaveLength(5);
      return found.map((button) => button.getAttribute("aria-label"));
    });
    expect(revokes).toContain("撤销：Gmail 上的任何操作");
    expect(revokes).toContain("撤销：Excel：只读免审");
    expect(revokes.some((label) => label?.includes("Notion"))).toBe(false);
    expect(revokes.some((label) => label?.includes("Blender"))).toBe(false);
    const text = section.textContent ?? "";
    expect(text).toContain("一直有效，直到你撤销");
    expect(text).toContain("在一段对话里有效");
    expect(text).toContain("电脑 峰哥工作站");
    expect(text).toContain("只用一次，还没用掉");
    expect(text).toContain("所有共享员工");
    expect(text).not.toContain("还没有给过长期的授权");
    // Operating the desktop has no standing authorization, and the page says so.
    expect(text).toContain("没有长期授权。每个任务都要你当场点「允许」");
  },
  PAGE_MS,
);

test(
  "each kind is taken back through its own endpoint",
  async () => {
    const { granted } = await open(GRANTED);
    const user = userEvent.setup({ document });
    const press = async (name: RegExp) =>
      user.click(await granted.findByRole("button", { name }));
    await press(/^撤销：Gmail 上的任何操作/);
    await press(/^撤销：Excel：只读免审/);
    await press(/^撤销：用你自己的 Gmail 账号/);
    await press(/^撤销：用你自己的 Github 账号/);
    await waitFor(() => expect(sent).toHaveLength(4));
    expect(sent).toContainEqual({
      method: "DELETE",
      path: "/api/approvals/rules/standing",
      body: undefined,
    });
    expect(sent).toContainEqual({
      method: "PUT",
      path: "/api/devices/device-1/apps/app_excel/trust",
      body: { trusted: false },
    });
    expect(sent).toContainEqual({
      method: "POST",
      path: "/api/team-bots/consents/revoke",
      body: { serverId: "gmail", botId: "bot-9" },
    });
    expect(sent).toContainEqual({
      method: "POST",
      path: "/api/team-bots/consents/revoke",
      body: { serverId: "github" },
    });
  },
  PAGE_MS,
);

test(
  "a rule the administrator has switched off is listed as not in force, not as standing",
  async () => {
    const { section } = await open({
      ...GRANTED,
      "/api/approvals": {
        ...GRANTED["/api/approvals"],
        team: { customRulesEnabled: false, hostCommandsCap: "allow" },
      },
    });
    await waitFor(() =>
      expect(section.textContent).toContain("管理员关闭了个人规则，暂不生效"),
    );
  },
  PAGE_MS,
);

test(
  "with nothing granted the page says so, and a list that could not be read is not called empty",
  async () => {
    const { section } = await open({
      "/api/approvals": approvals(),
      "/api/devices": { devices: [] },
      "/api/team-bots/consents": { consents: [], everyBot: [] },
    });
    await waitFor(() =>
      expect(section.textContent).toContain("还没有给过长期的授权"),
    );
    expect(section.textContent).not.toContain("操作你的电脑桌面");
    cleanup();
    queryClient.clear();

    const broken = await open({
      "/api/approvals": approvals(),
      "/api/devices": () => new Response("{}", { status: 500 }),
      "/api/team-bots/consents": { consents: [], everyBot: [] },
    });
    await waitFor(
      () =>
        expect(broken.section.textContent).toContain(
          "有一部分授权暂时读不到，下面可能不全",
        ),
      { timeout: 10000 },
    );
    expect(broken.section.textContent).not.toContain("还没有给过长期的授权");
  },
  PAGE_MS,
);

type Consents = {
  consents: { botId: string; serverId: string; decision: "always" | "once" }[];
  everyBot: string[];
};

/** 服务器那一份共享员工的授权：撤销真的改它，刷新读到的就是改过的。 */
function consentServer(start: Consents, broken: () => boolean = () => false) {
  let now = start;
  return {
    reads: {
      "/api/approvals": approvals(),
      "/api/devices": { devices: [] },
      "/api/team-bots/consents": () => Response.json(now),
    },
    now: () => now,
    answer: ({ path, body }: Sent) => {
      if (broken())
        return Response.json({ error: "database is gone" }, { status: 500 });
      const { serverId, serverIds, botId } = body as {
        serverId?: string;
        serverIds?: string[];
        botId?: string;
      };
      if (path.endsWith("/revoke-app"))
        now = {
          consents: now.consents.filter(
            (one) => !serverIds?.includes(one.serverId),
          ),
          everyBot: now.everyBot.filter((id) => !serverIds?.includes(id)),
        };
      else if (botId)
        now = {
          ...now,
          consents: now.consents.filter(
            (one) => one.serverId !== serverId || one.botId !== botId,
          ),
        };
      else
        now = {
          ...now,
          everyBot: now.everyBot.filter((id) => id !== serverId),
        };
      return new Response(null, { status: 204 });
    },
  };
}

const TWICE: Consents = {
  consents: [
    { botId: "agent-analyst", serverId: "gmail", decision: "always" },
    { botId: "bot-9", serverId: "gmail", decision: "once" },
    { botId: "agent-analyst", serverId: "github", decision: "always" },
  ],
  everyBot: ["gmail"],
};

/** 清单里写着这几个字的那一行。 */
const rowWith = (section: HTMLElement, words: string) => {
  const row = [
    ...section.querySelectorAll<HTMLElement>("[data-slot=item]"),
  ].find((item) => item.textContent?.includes(words));
  if (!row) throw new Error(`no row with ${words}`);
  return row;
};
const status = (section: HTMLElement) =>
  section.querySelector("[role=status]")?.textContent ?? null;

test.each(["one employee first", "every employee first"])(
  "two answers for one app, %s: the page never promises a question the other answer still settles",
  async (order) => {
    const server = consentServer({
      consents: [
        { botId: "agent-analyst", serverId: "gmail", decision: "always" },
      ],
      everyBot: ["gmail"],
    });
    const { section } = await open(server.reads, "team-member", server.answer);
    const user = userEvent.setup({ document });
    const press = async (words: string) =>
      user.click(
        await waitFor(() =>
          within(rowWith(section, words)).getByRole("button", {
            name: "撤销：用你自己的 Gmail 账号",
          }),
        ),
      );
    // 撤销之前，每一项下面都写着另一份还在管用。
    await waitFor(() => {
      expect(section.textContent).toContain(
        "只撤销这一项还不够：你也允许了所有共享员工，共享员工「数据分析员」仍然能用你的 Gmail 账号。",
      );
      expect(section.textContent).toContain(
        "只撤销这一项还不够：你单独允许过共享员工「数据分析员」，仍然能用你的 Gmail 账号。",
      );
    });
    const one = "共享员工「数据分析员」 · 一直有效";
    const every = "所有共享员工 · 一直有效";
    const [first, second] =
      order === "one employee first" ? [one, every] : [every, one];

    await press(first);
    await waitFor(() => expect(status(section)).toContain("但你"));
    expect(status(section)).toContain("仍然能用你的 Gmail 账号");
    expect(status(section)).not.toContain("会先问你");
    // 只剩一份了：不再说还有别的，也不再有「全部撤销」。
    expect(section.textContent).not.toContain("只撤销这一项还不够");
    expect(section.textContent).not.toContain("全部撤销");

    await press(second);
    await waitFor(() => expect(status(section)).toContain("会先问你"));
    expect(status(section)).toStartWith("已撤销。下次共享员工");
    expect(section.textContent).toContain("还没有给过长期的授权");
  },
  PAGE_MS,
);

test(
  "one app is taken back whole in one press, saying how far it reaches, and another app stays",
  async () => {
    const server = consentServer(TWICE);
    const { granted, section } = await open(
      server.reads,
      "team-member",
      server.answer,
    );
    const user = userEvent.setup({ document });
    const all = await granted.findByRole("button", {
      name: "全部撤销：所有共享员工都不再用你的 Gmail 账号",
    });
    const row = rowWith(section, "所有共享员工都不再用你的 Gmail 账号");
    expect(row.textContent).toContain("还没用掉的「允许一次」也算在内");
    expect(row.textContent).toContain(
      "只管你自己的 Gmail 账号，别的应用和别人的授权都不变",
    );
    // Github 只有一份，撤销它就是全部。
    expect(granted.getAllByRole("button", { name: /^全部撤销/ })).toHaveLength(
      1,
    );
    await user.click(all);
    await waitFor(() =>
      expect(status(section)).toBe(
        "已全部撤销。以后任何共享员工要用你的 Gmail 账号，都会先问你。",
      ),
    );
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/api/team-bots/consents/revoke-app",
        body: { serverIds: ["gmail"] },
      },
    ]);
    const left = granted
      .getAllByRole("button", { name: /^撤销：/ })
      .map((button) => button.getAttribute("aria-label"));
    expect(left).toEqual(["撤销：用你自己的 Github 账号"]);
  },
  PAGE_MS,
);

test(
  "a revoke that failed says so and nothing else: every answer is still listed, and it can be tried again",
  async () => {
    let broken = true;
    const server = consentServer(TWICE, () => broken);
    const { granted, section } = await open(
      server.reads,
      "team-member",
      server.answer,
    );
    const user = userEvent.setup({ document });
    const press = async () =>
      user.click(await granted.findByRole("button", { name: /^全部撤销/ }));
    await press();
    await waitFor(() =>
      expect(
        rowWith(section, "所有共享员工都不再用你的 Gmail 账号").querySelector(
          "[role=alert]",
        ),
      ).not.toBeNull(),
    );
    expect(status(section)).toBeNull();
    expect(granted.getAllByRole("button", { name: /^撤销：/ })).toHaveLength(4);
    expect(server.now()).toEqual(TWICE);

    broken = false;
    await press();
    await waitFor(() => expect(status(section)).toContain("已全部撤销"));
    expect(section.querySelector("[role=alert]")).toBeNull();
  },
  PAGE_MS,
);

test(
  "taken back but the list could not be read again: said as that, not concluded from the old list",
  async () => {
    const server = consentServer(TWICE);
    let unreadable = false;
    const { granted, section } = await open(
      {
        ...server.reads,
        "/api/team-bots/consents": () =>
          unreadable
            ? Response.json({}, { status: 500 })
            : Response.json(server.now()),
      },
      "team-member",
      (request) => {
        unreadable = true;
        return server.answer(request);
      },
    );
    const user = userEvent.setup({ document });
    await user.click(await granted.findByRole("button", { name: /^全部撤销/ }));
    await waitFor(
      () => expect(status(section)).toContain("已撤销，但清单没能刷新"),
      { timeout: 15000 },
    );
  },
  PAGE_MS,
);

test(
  "a rule and a conversation's answer for the same thing each name the other, and an ordinary change is not promised a question the switch does not ask",
  async () => {
    const both = {
      ...approvals({
        rules: [
          {
            id: "slack",
            botId: "*",
            toolRef: "slack/*",
            effect: "*",
            scope: "*",
            behaviour: "allow",
          },
        ],
        conversationGrants: GRANTED["/api/approvals"].conversationGrants,
      }),
    };
    let now: Record<string, unknown> = both;
    const { section } = await open(
      {
        "/api/approvals": () => Response.json(now),
        "/api/devices": { devices: [] },
        "/api/team-bots/consents": { consents: [], everyBot: [] },
      },
      "team-member",
      () => {
        now = { ...both, rules: [] };
        return Response.json({ revoked: true });
      },
    );
    await waitFor(() => {
      expect(rowWith(section, "一直有效，直到你撤销").textContent).toContain(
        "你在 1 段对话里单独允许过，在那里仍然有效。",
      );
      expect(rowWith(section, "在一段对话里有效").textContent).toContain(
        "只撤销这一项还不够：「Slack 上的任何操作」（所有员工）也允许同样的事，仍然有效。",
      );
      // 开关关着：平常的改动本来就不问，撤销规则也不会让它开始问。
      expect(section.textContent).toContain(
        "你没有打开「改动前先问我」：规则和对话里的允许撤销以后，平常的改动员工仍会直接做。",
      );
    });
    const user = userEvent.setup({ document });
    await user.click(
      within(section).getByRole("button", {
        name: "撤销：Slack 上的任何操作",
      }),
    );
    await waitFor(() =>
      expect(status(section)).toBe(
        "已撤销「Slack 上的任何操作」，但你在 1 段对话里单独允许过，在那里仍然有效。",
      ),
    );
  },
  PAGE_MS,
);

test(
  "two rules for one action are told apart by site and folder, by the same name in the list, in what is left, and after taking one back",
  async () => {
    const rule = (id: string, toolRef: string, scope: string) => ({
      id,
      botId: "*",
      toolRef,
      effect: "*",
      scope,
      behaviour: "allow",
    });
    const all = [
      rule("shop", "computer_click", "shop.example.com"),
      rule("chat", "computer_click", "chat.example.com"),
      rule("wide", "*", "chat.example.com"),
      rule("folder", "host/write_file", "host-grant-7"),
    ];
    let rules = all;
    const { section, granted } = await open(
      {
        "/api/approvals": () => Response.json(approvals({ rules })),
        "/api/devices": { devices: [] },
        "/api/team-bots/consents": { consents: [], everyBot: [] },
        "/api/host-access": {
          connected: true,
          desktop: true,
          grants: [{ id: "host-grant-7", displayName: "报表", revoked: false }],
          pending: [],
        },
      },
      "team-member",
      ({ path }) => {
        rules = rules.filter((one) => !path.endsWith(`/${one.id}`));
        return Response.json({ revoked: true });
      },
    );
    await waitFor(() =>
      expect(
        granted
          .getAllByRole("button", { name: /^撤销：/ })
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual([
        "撤销：在 shop.example.com 上点击",
        "撤销：在 chat.example.com 上点击",
        "撤销：chat.example.com 上的任何操作",
        "撤销：保存文件（在 报表 中）",
      ]),
    );
    expect(section.textContent).not.toContain("host-grant-7");
    expect(
      rowWith(section, "在 chat.example.com 上点击").textContent,
    ).toContain(
      "只撤销这一项还不够：「chat.example.com 上的任何操作」（所有员工）也允许同样的事，仍然有效。",
    );
    const user = userEvent.setup({ document });
    for (const [name, said] of [
      [
        "在 shop.example.com 上点击",
        /^已撤销「在 shop\.example\.com 上点击」。/,
      ],
      [
        "在 chat.example.com 上点击",
        /^已撤销「在 chat\.example\.com 上点击」，但「chat\.example\.com 上的任何操作」（所有员工）也允许/,
      ],
      ["保存文件（在 报表 中）", /^已撤销「保存文件（在 报表 中）」。/],
    ] as const) {
      await user.click(granted.getByRole("button", { name: `撤销：${name}` }));
      await waitFor(() => expect(status(section)).toMatch(said));
    }
  },
  PAGE_MS,
);
