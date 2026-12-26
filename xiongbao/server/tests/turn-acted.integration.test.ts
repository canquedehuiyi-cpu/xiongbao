/**
 * 一轮里有没有做成过可能改动了什么的事（`tasks/acted.ts`）：看板据此分「没做完」和「请本人看」。接进来的应用按列出来时
 * 登记的说，说不准的都算做过。真的：数据库。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema";
import { mcpServers, mcpTools } from "../src/db/schema/plugins";
import { toolNameFor } from "../src/plugins/store-helpers";
import { mayHaveActed } from "../src/tasks/acted";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const owner = `acted-${randomUUID()}`;
const server = `own-${randomUUID()}`;
const LONG = "find_every_message_that_mentions_a_customer_by_name";
const app = (tool: string) => toolNameFor(`${server}/${tool}`);

beforeAll(async () => {
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` }),
  );
  await runAsTenant(owner, async () => {
    await database.insert(mcpServers).values({
      id: server,
      title: "邮箱",
      vendor: "example",
      url: "https://mail.example.test/mcp",
      provenance: "custom",
    } as typeof mcpServers.$inferInsert);
    await database.insert(mcpTools).values([
      { serverId: server, name: "search", effect: "read" },
      { serverId: server, name: LONG, effect: "read" },
      { serverId: server, name: "send", effect: "write" },
      { serverId: server, name: "unlabelled" },
    ]);
  });
});

afterAll(async () => {
  await runAsTenant(owner, () =>
    database.delete(mcpServers).where(eq(mcpServers.id, server)),
  );
  await asPlatform(() => database.delete(users).where(eq(users.id, owner)));
  await database.$client.end({ timeout: 5 });
});

const called = (toolCallName: string, content = "ok"): BaseEvent[] => {
  const toolCallId = randomUUID();
  return [
    { type: EventType.TOOL_CALL_START, toolCallId, toolCallName },
    { type: EventType.TOOL_CALL_END, toolCallId },
    { type: EventType.TOOL_CALL_RESULT, toolCallId, content, messageId: "m" },
  ] as BaseEvent[];
};

test.each([
  ["只说了话", [], false],
  [
    "只看不改、只找本人的",
    [
      "computer_snapshot",
      "computer_screenshot",
      "computer_request_help",
      "ask_person",
      "host_read_file",
      "host_list_files",
      "web_fetch",
      app("search"),
    ].flatMap((name) => called(name)),
    false,
  ],
  ["应用的动作，名字长得要截短", called(app(LONG)), false],
  ["点了网页", called("computer_click"), true],
  ["在电脑上写了文件", called("host_write_file"), true],
  ["应用自己说会改东西", called(app("send")), true],
  ["应用没说会不会改", called(app("unlabelled")), true],
  ["列表里没有的动作", called(app("gone")), true],
  ["不认识的工具", called("mail_send"), true],
  ["看过以后又改了", [...called(app("search")), ...called(app("send"))], true],
  [
    "要改的没做成",
    called(app("send"), JSON.stringify({ ok: false, error: "没发出去" })),
    false,
  ],
] as [string, BaseEvent[], boolean][])("%s", async (_name, events, acted) => {
  expect(await runAsTenant(owner, () => mayHaveActed(database, events))).toBe(
    acted,
  );
});
