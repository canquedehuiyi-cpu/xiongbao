import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup } from "@testing-library/react";
import { SETTING_KEYS } from "@/lib/settings/setting-keys";
import { queryClient } from "@/query-client";
import {
  AUDIENCES,
  type AudienceName,
  keyVisibleFor,
  OfflineWebSocket,
  renderAt,
  settingKeysIn,
} from "./settings-audience-kit";
import { settleReactWork } from "./settle-react-work";

/*
 * 每个设置只渲染一处（spec §10.3）：每种受众下渲染所有话题页和子页，收集 `data-setting-key`，
 * 每个该看见的键恰好出现一次。后续 PR 往 PAGES 里加自己的话题页和子页、往 SETTING_KEYS 里加键。
 */
const PAGES: readonly string[] = [
  "/settings",
  "/settings/devices",
  "/settings/approvals",
  "/settings/models",
  "/settings/connections",
  "/settings/connections/apps",
  "/settings/connections/skills",
  // Task 25：已保存的登录、密钥、添加密钥。密钥两页团队版成员进不去（送回话题页），见 `SENT_AWAY`。
  "/settings/connections/logins",
  "/settings/connections/keys",
  "/settings/connections/keys/new",
  // Task 26：主动与通知（团队的主动巡检的每日上限 `enterprise.proactiveDailyRuns`）。
  "/settings/notifications",
  // Task 27：团队管理和它的三个子页。只有团队版管理员进得去，别人送回 /settings，见 `SENT_AWAY`。
  "/settings/team",
  "/settings/team/people",
  "/settings/team/platform",
  "/settings/team/permissions/describe",
];

/** 团队管理和它的子页：成员、本机评估的成员、读不到版本的成员和个人版都送回 /settings。 */
const TEAM_ADMIN_ONLY: Readonly<Partial<Record<AudienceName, string>>> = {
  "team-member": "/settings",
  "team-member-local": "/settings",
  personal: "/settings",
  // 读不到版本的成员按团队版成员（§10.2）。
  "unknown-edition-member": "/settings",
};

/**
 * 预期会被守卫送走的（页面, 受众）和落到哪里：落地页已经在 PAGES 里，再数一遍键就重复了，所以这一页对这种
 * 受众不计。只有列在这里的组合可以被送走，而且要落到写明的那一页；别的页被送走（或这里列了的没被送走）都判
 * 失败，不让意外的重定向悄悄过去。
 * 密钥两页：团队版只有管理员进得来，成员（含本机评估的、读不到版本的成员）送回 /settings/connections。
 */
const SENT_AWAY: Readonly<
  Record<string, Readonly<Partial<Record<AudienceName, string>>>>
> = {
  "/settings/connections/keys": {
    "team-member": "/settings/connections",
    "team-member-local": "/settings/connections",
    "unknown-edition-member": "/settings/connections",
  },
  "/settings/connections/keys/new": {
    "team-member": "/settings/connections",
    "team-member-local": "/settings/connections",
    "unknown-edition-member": "/settings/connections",
  },
  "/settings/team": TEAM_ADMIN_ONLY,
  "/settings/team/people": TEAM_ADMIN_ONLY,
  "/settings/team/platform": TEAM_ADMIN_ONLY,
  "/settings/team/permissions/describe": TEAM_ADMIN_ONLY,
};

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

const TEST_MS = 90000;

test("settingKeysIn 收集带键的控制，重复的算两次，不带键的行不算", () => {
  const root = document.createElement("div");
  root.innerHTML =
    '<input data-setting-key="a.b"><p data-setting-key="a.b"></p><span>只读行</span><i data-setting-key="c"></i>';
  expect(settingKeysIn(root).sort()).toEqual(["a.b", "a.b", "c"]);
});

test("SETTING_KEYS 没有重复，也没有空键", () => {
  expect(new Set(SETTING_KEYS).size).toBe(SETTING_KEYS.length);
  expect(
    SETTING_KEYS.every((key) => /^[a-z][A-Za-z]*(\.[A-Za-z0-9-]+)*$/.test(key)),
  ).toBe(true);
});

test("keyVisibleFor：企业设置、能力开关、团队审批、网络策略只有团队版管理员看得到", () => {
  for (const key of [
    "enterprise.x",
    "capability.y",
    "approvals.team.z",
    "network.policy.organization",
  ]) {
    expect(keyVisibleFor(key, "team-admin")).toBe(true);
    expect(keyVisibleFor(key, "unknown-edition")).toBe(true);
    expect(keyVisibleFor(key, "team-member")).toBe(false);
    expect(keyVisibleFor(key, "team-member-local")).toBe(false);
    expect(keyVisibleFor(key, "personal")).toBe(false);
    expect(keyVisibleFor(key, "unknown-edition-member")).toBe(false);
  }
  expect(keyVisibleFor("account.name", "personal")).toBe(true);
  expect(keyVisibleFor("approvals.autoReview", "team-member")).toBe(true);
});

test("keyVisibleFor：共享给你的员工（▲）团队版所有人看得到，个人版没有；其余审批键人人有", () => {
  for (const audience of AUDIENCES) {
    expect(keyVisibleFor("approvals.sharedConsents", audience)).toBe(
      audience !== "personal",
    );
    for (const key of [
      "approvals.enabled",
      "approvals.autoReview",
      "approvals.hostCommands",
      "approvals.rules",
    ]) {
      expect(keyVisibleFor(key, audience)).toBe(true);
    }
  }
});

for (const audience of AUDIENCES) {
  test(
    `${audience}：每个设置键在全部话题页里恰好出现一次`,
    async () => {
      const seen: string[] = [];
      for (const page of PAGES) {
        const { container, finalHref } = await renderAt(page, audience);
        const stayed = finalHref().split(/[?#]/)[0] === page;
        const away = SENT_AWAY[page]?.[audience];
        expect(`${page} ${stayed ? "留在本页" : `被送到 ${finalHref()}`}`).toBe(
          `${page} ${away ? `被送到 ${away}` : "留在本页"}`,
        );
        if (stayed) seen.push(...settingKeysIn(container));
        cleanup();
      }
      const visible = SETTING_KEYS.filter((key) =>
        keyVisibleFor(key, audience),
      );
      expect(seen.sort()).toEqual([...visible].sort());
    },
    TEST_MS,
  );
}
