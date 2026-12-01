import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TEAM_ADMIN_NOTE } from "@/components/settings/settings-section";
import type {
  BotCheckInMetrics,
  CheckInMetrics,
} from "@/lib/enterprise/queries";
import { queryClient } from "@/query-client";
import { OfflineWebSocket, renderAt } from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 主动与通知里团队版管理员的「团队的主动巡检」（spec §5.3.6 `#team-check-ins`，N34–N36）：原来的 管理 ›
 * 主动巡检。组织层的开关 `capability.proactive` 只留在权限里（§5.4），这里是只读的「已开 / 已关」加一个链接；
 * 每日上限开对话框；动态是每位员工的数字。经真实路由树打开 `/settings/notifications`，`GET /api/admin/enterprise`
 * 与 `GET /api/admin/proactive` 按它们的形状回答，写入是企业设置自己的路由。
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

const skipped = (counts: Partial<BotCheckInMetrics["runs"]["skipped"]>) => ({
  off_admin: 0,
  off_person: 0,
  paused: 0,
  capped: 0,
  unreachable: 0,
  no_sources: 0,
  busy: 0,
  ...counts,
});

const inbox: BotCheckInMetrics = {
  agentId: "inbox-bot",
  name: "Inbox Bot",
  avatarSeed: "inbox-bot",
  peopleOn: 11,
  runs: {
    quiet: 1227,
    raised: 37,
    failed: 12,
    skipped: skipped({ paused: 4, capped: 2 }),
  },
  items: { raised: 47, started: 29, hidden: 9, cleared: 2, open: 7 },
  acceptance: 29 / 38,
  pinged: 44,
};
const fresh: BotCheckInMetrics = {
  agentId: "general-assistant",
  name: "General Assistant",
  avatarSeed: "general-assistant",
  peopleOn: 2,
  runs: { quiet: 0, raised: 0, failed: 0, skipped: skipped({}) },
  items: { raised: 0, started: 0, hidden: 0, cleared: 0, open: 0 },
  acceptance: null,
  pinged: 0,
};

type Served = {
  organization: boolean | null;
  dailyRuns: number;
  writes: { request: string; body: unknown }[];
};

function overview(served: Served) {
  return {
    capabilities: [
      {
        capability: "proactive",
        title: "Check-ins",
        description:
          "Bots check people's apps in the background and tell them when something needs them.",
        default: true,
        organization: served.organization,
        roles: {},
        groups: {},
      },
    ],
    settings: {
      ssoRequired: false,
      actionRecording: false,
      inactiveComputerDays: 30,
      modelAllowlist: { enabled: false, models: [] },
      mcpAllowlist: { enabled: false, servers: [] },
      proactiveDailyRuns: served.dailyRuns,
      modelSelection: false,
    },
    groups: [],
    network: [],
    defaultDestinations: [],
    mcpServers: [],
    builtInModel: "openai/gpt-5.6-terra",
    scim: {
      configured: false,
      connectionId: "directory",
      baseUrl: null,
      rotating: false,
    },
    otel: { configured: false },
    actionRecordRetentionDays: 90,
  };
}

/** 以团队版管理员打开主动与通知；之后的 PUT 记账并按企业设置的路由回答。 */
async function openTeamCheckIns(organization: boolean | null = null) {
  const served: Served = { organization, dailyRuns: 24, writes: [] };
  const view = await renderAt("/settings/notifications", "team-admin", {
    reads: {
      "/api/admin/enterprise": () => Response.json(overview(served)),
      "/api/admin/proactive": () => {
        const body: CheckInMetrics = {
          days: 7,
          dailyRuns: served.dailyRuns,
          bots: [fresh, inbox],
          pings: { sent: 59, itemsPerPing: 2.2291 },
        };
        return Response.json(body);
      },
    },
  });
  const reads = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if ((init?.method ?? "GET") === "PUT") {
        const body = JSON.parse(String(init?.body));
        served.writes.push({ request: `PUT ${path}`, body });
        if (path === "/api/admin/enterprise/settings/proactiveDailyRuns") {
          served.dailyRuns = body.value;
          return Response.json({
            key: "proactiveDailyRuns",
            value: body.value,
          });
        }
      }
      return reads(input, init);
    },
    { preconnect: reads.preconnect },
  );
  const section = view.container.querySelector<HTMLElement>(
    "section#team-check-ins",
  );
  if (!section) throw new Error("没有 #team-check-ins 一节");
  return { ...view, section, served };
}

test(
  "团队的主动巡检里「主动巡检」是只读状态加链接，没有开关",
  async () => {
    const { section } = await openTeamCheckIns();
    expect(section.querySelector("h2")?.textContent).toBe("团队的主动巡检");
    expect(section.querySelector("p")?.textContent).toContain(TEAM_ADMIN_NOTE);
    // 组织层的开关只留在权限里：这一节没有任何开关，也不带 capability.proactive 的键。
    expect(within(section).queryAllByRole("switch")).toHaveLength(0);
    expect(
      section.querySelectorAll('[data-setting-key="capability.proactive"]'),
    ).toHaveLength(0);
    const row = within(section)
      .getByText("主动巡检", { selector: "[data-slot=item-title]" })
      .closest("[data-slot=item]");
    expect(row?.textContent).toContain("已开");
    const link = within(section).getByRole("link", {
      name: "在 团队管理 › 权限 里改",
    });
    expect(link.getAttribute("href")).toBe("/settings/team#permissions");
  },
  TEST_MS,
);

test(
  "组织关了主动巡检时这一行写已关",
  async () => {
    const { section } = await openTeamCheckIns(false);
    const row = within(section)
      .getByText("主动巡检", { selector: "[data-slot=item-title]" })
      .closest("[data-slot=item]");
    expect(row?.textContent).toContain("已关");
    expect(row?.textContent).not.toContain("已开");
  },
  TEST_MS,
);

test("capability.proactive 在全部话题页只出现一次，在团队管理", async () => {
  const counts: string[] = [];
  for (const page of [
    "/settings",
    "/settings/models",
    "/settings/approvals",
    "/settings/connections",
    "/settings/devices",
    "/settings/notifications",
    "/settings/team",
  ]) {
    const { container } = await renderAt(page, "team-admin");
    // 带键的控制和叫「主动巡检」的开关，同一个元素只算一次。
    const found = container.querySelectorAll(
      '[data-setting-key="capability.proactive"], [role="switch"][aria-label="主动巡检"]',
    ).length;
    if (page === "/settings/notifications") {
      const section = container.querySelector("section#team-check-ins");
      expect(section).not.toBeNull();
      expect(section?.querySelectorAll('[role="switch"]').length).toBe(0);
    }
    for (let index = 0; index < found; index += 1) {
      counts.push(page);
    }
    cleanup();
    queryClient.clear();
  }
  expect(counts).toEqual(["/settings/team"]);
  // 在团队管理里，它是权限一节里那个带键的开关。
  const { container } = await renderAt("/settings/team", "team-admin");
  const toggle = container.querySelector(
    'section#permissions [role="switch"][aria-label="主动巡检"]',
  );
  expect(toggle?.getAttribute("data-setting-key")).toBe("capability.proactive");
}, 140000);

test(
  "每位员工写明大家开始处理的比例，详情只有数字，跳过的按原因列",
  async () => {
    const { section } = await openTeamCheckIns();
    expect(section.querySelector("h3")?.textContent).toBe("动态");
    const row = within(section).getByRole("button", { name: /Inbox Bot/ });
    expect(row.textContent).toContain(
      "11 人 · 巡检 1,276 次 · 47 项 · 已开始 76%",
    );
    // 还没人回应不是 0%。
    expect(
      within(section).getByRole("button", { name: /General Assistant/ })
        .textContent,
    ).toContain("还没有反馈");
    expect(within(section).getByText("平均每条含 2.2 项")).toBeTruthy();

    fireEvent.click(row);
    const dialog = await within(document.body).findByRole("dialog");
    expect(dialog.textContent).toContain(
      "最近 7 天。目前有 11 人开着主动巡检。",
    );
    expect(dialog.textContent).toContain("查看前就跳过6");
    expect(dialog.textContent).toContain("员工已暂停4");
    expect(dialog.textContent).toContain("超出每日上限2");
    // 没有跳过的原因不列。
    expect(dialog.textContent).not.toContain("被管理员关闭");
  },
  TEST_MS,
);

test(
  "每日上限开对话框，只存 1 到 1440 的整数",
  async () => {
    const { section, served } = await openTeamCheckIns();
    const limit = within(section).getByRole("button", { name: /每日上限/ });
    expect(limit.getAttribute("data-setting-key")).toBe(
      "enterprise.proactiveDailyRuns",
    );
    expect(limit.textContent).toContain("每位员工每天为每个人最多巡检 24 次");
    fireEvent.click(limit);
    const field = await within(document.body).findByLabelText(
      "每位员工每天为每个人巡检的次数",
    );
    const save = within(document.body).getByRole("button", { name: "保存" });
    /*
     * 逐键输入而不是 `fireEvent.change`：这是 Base UI 的输入框，读的是按键，改 DOM 的值不会改对话框自己的状态。
     */
    const user = userEvent.setup({ document });
    for (const value of ["0", "1441", "2.5", ""]) {
      await user.clear(field);
      if (value) await user.type(field, value);
      expect(save.hasAttribute("disabled")).toBe(true);
    }
    await user.clear(field);
    await user.type(field, "12");
    expect(save.hasAttribute("disabled")).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(served.writes).toContainEqual({
        request: "PUT /api/admin/enterprise/settings/proactiveDailyRuns",
        body: { value: 12 },
      }),
    );
    await within(section).findByText("每位员工每天为每个人最多巡检 12 次");
    // 不写组织层的能力开关。
    expect(
      served.writes.some(
        (write) => write.request === "PUT /api/admin/enterprise/capabilities",
      ),
    ).toBe(false);
  },
  TEST_MS,
);
