/**
 * 部署手册里关于停用了的人的几段 SQL，照抄执行。
 *
 * 「退回上一个版本」：退回 v0.2.28 以前，把停用、移除和注销了的人的心跳、主动巡检、自己安排的跟进、从对话中学习停掉
 * （旧版只在登录时看停用名单）。其他人的一行都不能动。
 *
 * 「恢复」：停用名单从原来的库带到恢复出来的库，两边各自有没有 `directory_id` 这一列都要能用。备份以后改过邮箱
 * 再停用的人，恢复出来还是旧邮箱，也要停着。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createDisposableTestDatabase,
  DISPOSABLE_DROP_TIMEOUT_MS,
  type DisposableTestDatabase,
  testDatabaseUrl,
} from "./support/database";

const manual = await Bun.file(
  new URL("../../docs/deployment-xiongbao.md", import.meta.url),
).text();
const block =
  /<!-- stop-revoked:start -->\s*```sql\n([\s\S]*?)\n```\s*<!-- stop-revoked:end -->/.exec(
    manual,
  )?.[1];
/** 恢复的两段在 shell 里喂给 psql 的 SQL。 */
const fedToPsql = (marker: string) => {
  const part = manual
    .split(`<!-- ${marker}:start -->`)[1]
    ?.split(`<!-- ${marker}:end -->`)[0];
  const sql = /<<"SQL"\n([\s\S]*?)\nSQL\n/.exec(part ?? "")?.[1];
  if (!sql) throw new Error(`手册的 ${marker} 里没有 SQL`);
  return sql;
};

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

test("停掉停用的人的心跳、巡检、跟进和学习，别人的照旧", async () => {
  if (!block) throw new Error("手册里没有 stop-revoked 这一段");
  await owner.unsafe("SELECT set_config('app.tenant_id', 'platform', false)");
  // 从没学过的人没有这一行，旧版当成开着，所以也要补一行关着的。
  await owner`INSERT INTO users (id, name, email) VALUES ('gone-learnt', 'g', 'gone-learnt@example.test')`;
  await owner`INSERT INTO local_learning_state (tenant_id, enabled) VALUES ('gone-learnt', true)`;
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
  await owner`INSERT INTO revoked_access (email, revoked_by) VALUES ('gone@example.test', 'admin'), ('gone-learnt@example.test', 'admin')`;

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
  expect([
    ...(await owner`SELECT tenant_id, enabled FROM local_learning_state ORDER BY tenant_id`),
  ]).toEqual([
    { tenant_id: "gone", enabled: false },
    { tenant_id: "gone-learnt", enabled: false },
  ]);
});

for (const [before, after] of [
  [true, true],
  [true, false],
  [false, true],
  [false, false],
] as const)
  test(`停用名单带到恢复出来的库里：原来的库${before ? "有" : "没有"}目录编号，备份${after ? "有" : "没有"}`, async () => {
    const shape = async (withDirectoryId: boolean) => {
      await owner.unsafe("TRUNCATE revoked_access");
      await owner.unsafe(
        withDirectoryId
          ? "ALTER TABLE revoked_access ADD COLUMN IF NOT EXISTS directory_id text"
          : "ALTER TABLE revoked_access DROP COLUMN IF EXISTS directory_id",
      );
    };
    const at = "2026-12-01T08:00:00.000Z";
    await owner.unsafe("SELECT set_config('app.tenant_id', 'platform', false)");

    await shape(before);
    await owner`INSERT INTO revoked_access (email, revoked_at, revoked_by) VALUES
      ('by-directory@example.test', ${at}, 'scim:directory'), ('by-admin@example.test', ${at}, 'an-admin'),
      ('moved-to@example.test', ${at}, 'an-admin'), ('moved-too@example.test', ${at}, 'an-admin')`;
    await owner`DELETE FROM users WHERE id IN ('moved', 'moved-too', 'steady')`;
    await owner`INSERT INTO users (id, name, email) VALUES ('moved', 'm', 'Moved-To@example.test'),
      ('moved-too', 'm', 'moved-too@example.test'), ('steady', 's', 'by-admin@example.test')`;
    if (before)
      await owner`UPDATE revoked_access SET directory_id = 'person-7' WHERE revoked_by = 'scim:directory'`;
    const select = /^COPY \(([\s\S]*)\) TO STDOUT;$/.exec(
      fedToPsql("restore-revoked"),
    )?.[1];
    if (!select) throw new Error("取名单的那一句变了样");
    const list = await owner.unsafe(select).values();

    // 备份里的样子：目录停的那位那时是别人停的，还有登录着的人和没用过的邀请。
    await shape(after);
    await owner`INSERT INTO revoked_access (email, revoked_at, revoked_by) VALUES
      ('by-directory@example.test', '2026-11-01', 'an-older-ban')`;
    await owner`INSERT INTO users (id, name, email) VALUES ('in', 'in', 'in@example.test') ON CONFLICT DO NOTHING`;
    // 备份里两个人的旧邮箱只差大小写，名单里是同一条。
    await owner`UPDATE users SET email = 'Moved-From@example.test' WHERE id = 'moved'`;
    await owner`UPDATE users SET email = 'moved-from@example.test' WHERE id = 'moved-too'`;
    await owner`INSERT INTO sessions (id, token, user_id, expires_at) VALUES ('s', 's', 'in', now() + interval '1 day')`;
    await owner`INSERT INTO signup_invitations (email, token_hash, invited_by, expires_at)
      VALUES (${`open-${before}-${after}@example.test`}, ${`${before}-${after}`}, 'server-shell', now() + interval '1 day')`;
    const copied = list
      .map(
        (row: unknown[]) =>
          `(${row.map((each) => (each === null ? "NULL" : `'${each instanceof Date ? each.toISOString() : each}'`)).join(", ")})`,
      )
      .join(", ");
    const restore = fedToPsql("restore");
    const loads = "\\copy kept from /tmp/revoked.tsv";
    if (!restore.includes(loads)) throw new Error("装名单的那一句变了样");
    await owner
      .unsafe(
        restore.replace(loads, () => `INSERT INTO kept VALUES ${copied};`),
      )
      .simple();
    await owner.unsafe("DROP TABLE kept");

    const directoryId = before && after ? "person-7" : null;
    expect([
      ...(await owner`SELECT email, revoked_at, revoked_by, to_jsonb(r) ->> 'directory_id' AS directory_id
        FROM revoked_access r ORDER BY email`),
    ]).toEqual([
      {
        email: "by-admin@example.test",
        revoked_at: new Date(at),
        revoked_by: "an-admin",
        directory_id: null,
      },
      {
        email: "by-directory@example.test",
        revoked_at: new Date(at),
        revoked_by: "scim:directory",
        directory_id: directoryId,
      },
      ...["moved-from", "moved-to", "moved-too"].map((name) => ({
        email: `${name}@example.test`,
        revoked_at: new Date(at),
        revoked_by: "an-admin",
        directory_id: null,
      })),
    ]);
    expect([...(await owner`SELECT id FROM sessions`)]).toEqual([]);
    expect([
      ...(await owner`SELECT id FROM signup_invitations WHERE accepted_at IS NULL AND revoked_at IS NULL`),
    ]).toEqual([]);
  });

test("恢复事务让未用的配对码失效并保留已消费记录，restore-verify-devices 校验新旧库及权限前提", async () => {
  const verifySql =
    /<!-- restore-verify-devices:start -->\s*```sql\n([\s\S]*?)\n```\s*<!-- restore-verify-devices:end -->/.exec(
      manual,
    )?.[1];
  if (!verifySql) throw new Error("手册里没有 restore-verify-devices 这一段");
  const restore = fedToPsql("restore");
  const loads = "\\copy kept from /tmp/revoked.tsv";
  if (!restore.includes(loads)) throw new Error("装名单的那一句变了样");

  await owner.unsafe("SELECT set_config('app.tenant_id', 'platform', false)");
  await owner.unsafe(
    "DELETE FROM sessions; DELETE FROM signup_invitations; DELETE FROM device_pair_codes; DELETE FROM registered_devices; DELETE FROM revoked_access;",
  );
  await owner`INSERT INTO users (id, name, email) VALUES ('pair-owner', 'p', 'pair-owner@example.test') ON CONFLICT DO NOTHING`;
  await owner`INSERT INTO sessions (id, token, user_id, expires_at) VALUES ('sess-pair', 'tok-pair', 'pair-owner', now() + interval '1 day')`;
  await owner`INSERT INTO device_pair_codes (code, tenant_id, minted_by_user_id, expires_at, used_at, device_id) VALUES
    ('TESTWXYZ', 'pair-owner', 'pair-owner', now() + interval '10 minutes', NULL, NULL),
    ('TESTKEEP', 'pair-owner', 'pair-owner', now() + interval '10 minutes', NULL, NULL),
    ('TESTSPNT', 'pair-owner', 'pair-owner', now() + interval '10 minutes', now(), 'dev-before')`;
  await owner`INSERT INTO registered_devices (tenant_id, device_id, name, token_hash, paired_by_user_id)
    VALUES ('pair-owner', 'dev-before', 'rehearsal-device', 'rehearsal-token-hash', 'pair-owner')`;

  // Execute the verbatim restore SQL with an empty revoked.tsv.
  await owner.unsafe(restore.replace(loads, "")).simple();
  await owner.unsafe("DROP TABLE IF EXISTS kept");

  expect([
    ...(await owner`SELECT code, used_at IS NOT NULL AS used, expires_at = to_timestamp(0) AS invalidated, device_id
      FROM device_pair_codes ORDER BY code`),
  ]).toEqual([
    { code: "TESTKEEP", used: false, invalidated: true, device_id: null },
    {
      code: "TESTSPNT",
      used: true,
      invalidated: false,
      device_id: "dev-before",
    },
    { code: "TESTWXYZ", used: false, invalidated: true, device_id: null },
  ]);

  // Execute verbatim restore-verify-devices as owner (superuser): returns summary + device row.
  const ownerResults = (await owner.unsafe(verifySql).simple()) as unknown[];
  const rows = ownerResults.filter(
    (entry): entry is Array<Record<string, unknown>> =>
      Array.isArray(entry) && entry.length > 0,
  );
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual([
    {
      live_sessions: "0",
      live_unused_pair_codes: "0",
      spent_pair_codes: "1",
      restored_devices: "1",
    },
  ]);
  expect(rows[1]).toEqual([
    expect.objectContaining({
      tenant_id: "pair-owner",
      device_id: "dev-before",
      name: "rehearsal-device",
      paired_by_user_id: "pair-owner",
    }),
  ]);

  // Negative permission premise: the non-superuser, NOBYPASSRLS suite role must fail rather than return 0.
  const appUrl = new URL(testDatabaseUrl());
  appUrl.pathname = `/${disposable.databaseName}`;
  const app = new SQL(appUrl.toString(), { max: 1 });
  try {
    await expect(app.unsafe(verifySql).simple()).rejects.toThrow(
      /row-level security/i,
    );
  } finally {
    await app.end();
  }

  // Old-DB premise: without device_pair_codes, restore still succeeds via undefined_table handler,
  // while raw restore-verify-devices fails loudly so operators know to skip those subqueries.
  await owner.unsafe(
    "ALTER TABLE public.device_pair_codes RENAME TO device_pair_codes_hidden",
  );
  try {
    await owner.unsafe(restore.replace(loads, "")).simple();
    await owner.unsafe("DROP TABLE IF EXISTS kept");
    await expect(owner.unsafe(verifySql).simple()).rejects.toThrow(
      /device_pair_codes/,
    );
  } finally {
    await owner.unsafe("ROLLBACK").catch(() => {});
    await owner.unsafe(
      "ALTER TABLE public.device_pair_codes_hidden RENAME TO device_pair_codes",
    );
  }
});
