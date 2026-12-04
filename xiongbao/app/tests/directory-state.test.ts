import { expect, test } from "bun:test";
import { directoryAppState } from "@/lib/plugins/directory-state";
import type { PluginServer } from "@/lib/plugins/queries";

/**
 * 应用目录里一行对看的人是什么状态（`directoryAppState`）：用站点账号的预置成员装不上，可以另加自己的一份
 * （用户 2026-12-04 定），那一行对成员还是「添加」；他加了以后按他自己那一份读。
 */

const row = (over: Partial<PluginServer>): PluginServer =>
  ({
    id: "composio-desk",
    title: "Desk",
    vendor: "Composio",
    url: "composio://desk",
    provenance: "composio",
    accountMode: "shared",
    mine: false,
    siteAccount: true,
    tools: [],
    withdrawn: [],
    ...over,
  }) as PluginServer;

const app = { slug: "desk", enabled: true, connection: null } as never;

test("a member may add their own copy beside a preset on the site's account", () => {
  const input = {
    provider: "composio" as const,
    servers: [row({})],
    connections: [],
  };
  expect(directoryAppState(app, { ...input, mayAddOwnCopy: true })).toEqual({
    kind: "addable",
  });
  // 管理员（或个人版）照旧读作已添加。
  expect(directoryAppState(app, input)).toEqual({ kind: "added" });
});

test("once they have their own copy, the row reads their copy", () => {
  const mine = row({
    id: "own-1",
    mine: true,
    siteAccount: false,
    accountMode: "personal",
  });
  expect(
    directoryAppState(app, {
      provider: "composio",
      servers: [row({}), mine],
      connections: [],
      mayAddOwnCopy: true,
    }),
  ).toEqual({ kind: "not_connected", serverId: "own-1" });
});
