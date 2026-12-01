import { expect, test } from "bun:test";
import {
  AVATAR_MENU_ITEM,
  NAVIGATION,
  navigationFor,
  navigationOwns,
  railForPath,
} from "@/lib/navigation";

/*
 * XiongBao's destinations live in one list (`lib/navigation.ts`) that every skin draws from. 管理后台
 * 解散后（Task 28）管理员和成员看到同一份清单：团队管理在设置侧栏里。
 *
 * 熊宝版（M5b）按用户拍板的清单排：主导航 员工、任务看板、自主工作、@Waker、能力、连接；
 * 「更多」组团流程；账户菜单 我的分身、套餐与用量、设置。
 * 「侧栏照这份清单画」、Business 版的用例不收。
 */

test("NAVIGATION 里没有 admin", () => {
  // 管理后台解散（Task 28，§5.10）：管理员的控制都在 设置 › 团队管理 和各话题页里，导航里不再有「管理」一项。
  expect(NAVIGATION.map((item): string => item.id)).not.toContain("admin");
  expect(NAVIGATION.map((item) => item.label)).not.toContain("管理");
  for (const item of NAVIGATION) {
    expect([item.id, item.to.startsWith("/admin")]).toEqual([item.id, false]);
  }
  const ids = (edition?: "team" | "personal" | null) =>
    navigationFor(edition).map((item): string => item.id);
  const team = [
    "bots",
    "tasks",
    "autonomous",
    "reachability",
    "capabilities",
    "connections",
    "pipelines",
    "plans",
    "settings",
  ];
  // 管理员和成员看到的是同一份清单（`navigationFor` 不看角色）。
  expect(ids()).toEqual(team);
  expect(ids("team")).toEqual(team);
  // A04：个人版没有能力页，「能力」不给；版本还在读（null）时也先不给，个人版不会看见它一闪。
  const withoutCapabilities = team.filter((id) => id !== "capabilities");
  expect(ids("personal")).toEqual(withoutCapabilities);
  expect(ids(null)).toEqual(withoutCapabilities);
});

test("the primary destinations are the six pages the user chose, under their Chinese names", () => {
  expect(
    NAVIGATION.filter((item) => item.section === "primary").map(
      ({ id, label, to }) => ({ id, label, to }),
    ),
  ).toEqual([
    { id: "bots", label: "人才市场", to: "/bots" },
    { id: "tasks", label: "任务看板", to: "/tasks" },
    { id: "autonomous", label: "自主工作", to: "/autonomous" },
    { id: "reachability", label: "@Waker", to: "/reachability" },
    { id: "capabilities", label: "能力", to: "/capabilities" },
    { id: "connections", label: "连接", to: "/settings/connections/apps" },
  ]);
});

test("组团流程 is folded under 更多", () => {
  expect(
    NAVIGATION.filter((item) => item.section === "more").map(
      ({ id, label, to }) => ({ id, label, to }),
    ),
  ).toEqual([{ id: "pipelines", label: "组团流程", to: "/pipelines" }]);
});

test("the account menu is 我的分身, 套餐与用量, 设置, for admins too", () => {
  expect(AVATAR_MENU_ITEM).toMatchObject({
    id: "avatar",
    label: "我的分身",
    section: "account",
  });
  expect(
    navigationFor()
      .filter((item) => item.section === "account")
      .map(({ id, label, to }) => ({ id, label, to })),
  ).toEqual([
    { id: "plans", label: "套餐与用量", to: "/settings/plans" },
    { id: "settings", label: "设置", to: "/settings" },
  ]);
});

test("the old addresses are gone from the list; they redirect instead", () => {
  const addresses = NAVIGATION.map((item) => item.to as string);
  for (const old of [
    "/wakers",
    "/resources",
    "/settings/connected-accounts",
    "/plans",
    "/routines",
  ]) {
    expect(addresses).not.toContain(old);
  }
});

test("工作台「连接」打开 /settings/connections/apps，入口栏亮「我」", () => {
  const connections = NAVIGATION.find((item) => item.id === "connections");
  if (!connections) throw new Error("没有「连接」一项");
  // 快捷入口（§5.2 的 *）：列在工作台的常用里，但页面在设置里，不由它认领。
  expect(connections).toMatchObject({
    to: "/settings/connections/apps",
    shortcut: true,
    rail: "work",
    section: "primary",
  });
  for (const path of [
    "/settings/connections/apps",
    "/settings/connections",
    "/settings/connections/apps/notion",
  ]) {
    expect(navigationOwns(connections, path)).toBe(false);
    expect([path, railForPath(path)]).toEqual([path, "me"]);
  }
  const settings = NAVIGATION.find((item) => item.id === "settings");
  if (!settings) throw new Error("没有「设置」一项");
  expect(navigationOwns(settings, "/settings/connections/apps")).toBe(true);
  // 只有快捷入口不认领；其他项照旧。
  expect(
    NAVIGATION.filter((item) => item.shortcut).map((item) => item.id),
  ).toEqual(["connections"]);
});
