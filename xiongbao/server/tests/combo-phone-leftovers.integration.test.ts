/**
 * 组合验证：删掉手机任务以后，迟到写回来的对话清不清得掉（#163）。只经过 runner，不碰里面怎么写。只给组合验证
 * 分支用，不合并。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { eq, sql } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  phoneTasks,
  threads,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import { createPhoneTaskStore } from "../src/phone-tasks/store";
import { createQuotaService } from "../src/quota/limits";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { avatarAgentId } from "../src/tenant/provisioning";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createPhoneTaskStore({
  database,
  quota: createQuotaService(database),
  config: {
    perDay: new Map([["default", 1000]]),
    maxActive: 50,
    retentionDays: 7,
  },
});
const DAY = 24 * 60 * 60_000;
let turn: TurnRunner = async () => ({ replyText: "好了" });
const deps: Parameters<typeof createPhoneTaskRunner>[0] = {
  store,
  queue: createWorkQueue(database),
  owner: `combo-${randomUUID()}`,
  runTurn: (input) => turn(input),
  webTools: async () => [],
  isRevoked: async () => false,
  config: { enabled: true, timeoutMs: 30_000, webCalls: 2 },
  beatMs: 60_000,
};
const owner = `combo-phone-${randomUUID().slice(0, 8)}`;
const many = `combo-many-${randomUUID().slice(0, 8)}`;
let release: (() => Promise<void>) | undefined;
beforeAll(async () => {
  release = await bindTestRoleWriter(database);
  for (const id of [owner, many])
    await asPlatform(async () =>
      database.insert(users).values({
        id,
        email: `${id}@combo.test`,
        name: id,
        emailVerified: true,
      }),
    );
  await runAsTenant(owner, async () =>
    database
      .insert(xiongbaoAccountLinks)
      .values({ accountId: randomUUID(), userId: owner, userName: "演练" }),
  );
});
afterAll(async () => {
  await asPlatform(async () => {
    for (const id of [owner, many])
      await database.delete(users).where(eq(users.id, id));
  });
  await release?.();
  await database.$client.end({ timeout: 5 });
});
const left = async (id: string) =>
  runAsTenant(
    owner,
    async () =>
      (
        await database
          .select({ id: threads.id })
          .from(threads)
          .where(sql`${threads.id} like ${`phone-task-${id}-%`}`)
      ).length,
  );
const save = (id: string) =>
  runAsTenant(owner, () =>
    database.insert(threads).values({
      id: `phone-task-${id}-1`,
      agentId: avatarAgentId(owner),
      messagesSnapshot: [{ role: "user", content: "要删掉的内容" }],
    }),
  );
const create = async () =>
  (
    await store.create(owner, {
      requestId: randomUUID(),
      kind: "document",
      request: "写",
    })
  ).task.id;
const agePurge = (id: string, ms: number) =>
  runAsTenant(owner, () =>
    database
      .update(phoneTasks)
      .set({ purgedAt: new Date(Date.now() - ms) })
      .where(eq(phoneTasks.id, id)),
  );

test("不重启：删了三天以后才写回来的对话，之后的巡查也会清掉", async () => {
  // 用户 2026-12-26 复现的：三次巡查以后还剩 1、1、1，重启以后才是 0。
  const runner = createPhoneTaskRunner(deps);
  await runner.sweep(); // 不是刚启动的那一次
  const id = await create();
  await runner.cancel(owner, id);
  await store.purge(owner, id);
  await agePurge(id, 3 * DAY);
  await save(id);
  const after: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    await runner.sweep();
    await runner.idle();
    after.push(await left(id));
  }
  expect(after.at(-1)).toBe(0);
});

test("任务刚开跑的那一刻删除：下一次报活就停下，也不留对话", async () => {
  let id = "";
  let runner: ReturnType<typeof createPhoneTaskRunner>;
  const seen: { aborted: boolean }[] = [];
  runner = createPhoneTaskRunner({
    ...deps,
    // 线上是五秒。
    beatMs: 500,
    store: {
      ...store,
      // 数据库里已经是在跑，这边还没登记上：删除正好落在中间。
      start: async (by: string, task: string) => {
        const row = await store.start(by, task);
        if (task === id) {
          await runner.cancel(owner, id);
          await store.purge(owner, id);
        }
        return row;
      },
    },
  });
  turn = async ({ threadId, signal }) => {
    // 没被停下的一轮会一直写；给它三秒。
    await Promise.race([
      Bun.sleep(3000),
      new Promise<void>((done) => {
        if (signal?.aborted) done();
        signal?.addEventListener("abort", () => done());
      }),
    ]);
    seen.push({ aborted: signal?.aborted ?? false });
    await save(threadId.replace(/^phone-task-|-1$/g, ""));
    return { replyText: "好了" };
  };
  id = await create();
  await runner.kick(owner, id);
  await runner.idle();
  expect(seen.filter(({ aborted }) => !aborted)).toEqual([]);
  expect(await left(id)).toBe(0);
}, 20_000);

test("删过的任务很多时，一次巡查不拖住别的", async () => {
  const N = Number(process.env.COMBO_N ?? 20_000);
  await runAsTenant(many, () =>
    database.execute(sql`
      INSERT INTO phone_tasks (id, tenant_id, owner_user_id, request_id, input_hash, kind, request, status, purged_at, created_at, updated_at)
      SELECT gen_random_uuid(), ${many}, ${many}, gen_random_uuid()::text, 'x', 'document', '', 'cancelled', now(), now(), now()
      FROM generate_series(1, ${N})`),
  );
  await runAsTenant(many, () =>
    database.execute(sql`
      INSERT INTO threads (id, tenant_id, agent_id, messages_snapshot)
      SELECT 'other-' || gen_random_uuid(), ${many}, ${avatarAgentId(many)}, '[]'::jsonb FROM generate_series(1, ${N})`),
  );
  const runner = createPhoneTaskRunner({
    ...deps,
    config: { ...deps.config, enabled: false },
  });
  const took: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const from = performance.now();
    await runner.sweep();
    took.push(Math.round(performance.now() - from));
  }
  expect(Math.max(...took)).toBeLessThan(2000);
}, 120_000);
