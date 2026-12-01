import { expect, test } from "bun:test";
import { NAVIGATION, railForPath } from "@/lib/navigation";

const RAILS = ["msg", "contacts", "work", "me"];

test("每个导航项都有入口归属", () => {
  for (const item of NAVIGATION) expect(RAILS).toContain(item.rail);
});

const CASES: [string, string][] = [
  ["/", "msg"],
  ["/channel/x", "msg"],
  ["/group/x", "msg"],
  ["/channel/new", "msg"],
  ["/bots", "contacts"],
  ["/bots/a/setup", "contacts"],
  ["/assemble/a", "contacts"],
  ["/contacts", "contacts"],
  ["/tasks", "work"],
  ["/autonomous", "work"],
  ["/reachability", "work"],
  ["/capabilities/knowledge", "work"],
  ["/settings/connections", "me"],
  ["/settings/connections/apps", "me"],
  // 应用页、工具页、目录页搬进连接子页下面（Task 22）：和连接子页一样亮「我」。
  ["/settings/connections/apps/notion", "me"],
  ["/settings/connections/apps/notion/tools/search", "me"],
  ["/settings/connections/apps/browse/composio", "me"],
  ["/pipelines", "work"],
  ["/team-bots", "work"],
  ["/approvals", "work"],
  // 管理后台解散（Task 28）：团队管理和它的子页在设置里，亮「我」。
  ["/settings/team", "me"],
  ["/settings/team/platform", "me"],
  ["/workbench", "work"],
  ["/settings", "me"],
  ["/settings/plans", "me"],
  ["/me", "me"],
  ["/nowhere", "msg"],
];

test("railForPath 按归属表返回入口", () => {
  for (const [path, rail] of CASES)
    expect([path, railForPath(path)]).toEqual([path, rail]);
});

test("入口栏归属表里没有 /admin：那一族地址都转走了，不再归工作台", () => {
  // 认不出的地址归消息；/admin 不再被当成工作台的页（§5.2 入口栏归属）。
  for (const path of ["/admin", "/admin/platform", "/admin/whatever"])
    expect([path, railForPath(path)]).toEqual([path, "msg"]);
});
