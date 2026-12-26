/**
 * 部署手册「退回上一个版本」里那段 SQL，照抄执行：退回 v0.2.28 以前，把停用、移除和注销了的人的心跳、主动巡检、
 * 自己安排的跟进停掉（旧版只在登录时看停用名单）。其他人的一行都不能动。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
} from "./support/database";

const manual = await Bun.file(
  new URL("../../docs/deployment-xiongbao.md", import.meta.url),
).text();
const block =
  /<!-- stop-revoked:start -->\s*```sql\n([\s\S]*?)\n```\s*<!-- stop-revoked:end -->/.exec(
    manual,
  )?.[1];

let disposable: DisposableTestDatabase;
let owner: SQL;

beforeAll(async () => {
  disposable = await createDisposableTestDatabase();
  const url = new URL(process.env.TEST_DATABASE_ADMIN_URL ?? "");
  url.pathname = `/${disposable.databaseName}`;
  owner = new SQL(url.toString(), { max: 1 });
});

afterAll(async () => {
  await owner?.end();
  await disposable?.drop();
}, DISPOSABLE_DROP_TIMEOUT_MS);

test("停掉停用的人的心跳、巡检和跟进，别人的照旧", async () => {
  if (!block) throw new Error("手册里没有 stop-revoked 这一段");
  await owner.unsafe("SELECT set_config('app.tenant_id', 'platform', false)");
  for (const who of ["gone", "here"]) {
    // 停用名单里存的是小写，账号里的邮箱可能带大写。
    await owner`INSERT INTO users (id, name, email) VALUES (${who}, ${who}, ${`${who === "gone" ? "Gone" : who}@example.test`})`;
    await owner`INSERT INTO agents (id, name, type, configuration, tenant_id)
      VALUES (${`bot-${who}`}, ${who}, 'built_in', ${{ prompt: "p", heartbeat: { enabled: true, chain: "c" } }}::jsonb, ${who})`;
    await owner`INSERT INTO proactive_settings (id, owner_user_id, agent_id, channel_id, thread_id, tenant_id)
      VALUES (${`watch-${who}`}, ${who}, ${`bot-${who}`}, 'c', 't', ${who})`;
    for (const kind of ["heartbeat.run", "bot.wakeup"])
      await owner`INSERT INTO work_items (kind, key, payload, tenant_id)
        VALUES (${kind}, ${`${kind}-${who}`}, ${{ ownerUserId: who, agentId: `bot-${who}` }}::jsonb, ${who})`;
  }
  await owner`INSERT INTO revoked_access (email, revoked_by) VALUES ('gone@example.test', 'admin')`;

  await owner.unsafe(block).simple();

  await owner.unsafe("SELECT set_config('app.tenant_id', 'platform', false)");
  const beats = await owner`SELECT id, configuration FROM agents
    WHERE id IN ('bot-gone', 'bot-here') ORDER BY id`;
  expect(
    beats.map((row: { configuration: unknown }) => row.configuration),
  ).toEqual([
    { prompt: "p", heartbeat: { enabled: false, chain: "c" } },
    { prompt: "p", heartbeat: { enabled: true, chain: "c" } },
  ]);
  expect([
    ...(await owner`SELECT id, enabled FROM proactive_settings ORDER BY id`),
  ]).toEqual([
    { id: "watch-gone", enabled: false },
    { id: "watch-here", enabled: true },
  ]);
  expect([
    ...(await owner`SELECT key, finished_at IS NOT NULL AS done FROM work_items
      WHERE kind = 'bot.wakeup' ORDER BY key`),
  ]).toEqual([
    { key: "bot.wakeup-gone", done: true },
    { key: "bot.wakeup-here", done: false },
  ]);
});
