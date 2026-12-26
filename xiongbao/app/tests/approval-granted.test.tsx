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

/** 画出这一页，写请求都记下来并答成功；`reads` 换掉几个读取的回答。 */
async function open(
  reads: Record<string, unknown>,
  audience: AudienceName = "team-member",
) {
  const view = await renderAt("/settings/approvals", audience, { reads });
  const answered = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") return answered(input, init);
      sent.push({
        method,
        path: new URL(String(input), "http://localhost/").pathname,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json({
        app: { ref: "app_excel", name: "Excel", trustReadOnly: false },
      });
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
