/** 断开熊宝账号和恢复整个账号、收事撞在同一刻：不会互相等住，断开不会因此没断成。 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  responsibilities,
  revokedAccess,
  tasks,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  database,
  goals,
  type Person,
  person,
  setUp,
  tearDown,
} from "./support/account-cut-world";
import { testDatabaseUrl } from "./support/database";

/** 拿着锁的那一边和看谁在等的那一边，各用自己的连接，不占测试的那一池。 */
const aside = createDatabase(testDatabaseUrl(), { max: 2 } as never);

const people: string[] = [];
beforeAll(() => setUp());
afterAll(async () => {
  await asPlatform(() =>
    database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        people.map((id) => `${id}@example.test`),
      ),
    ),
  );
  await tearDown();
  await aside.$client.close();
});
/** 有 `n` 个连接在等锁。 */
async function waitersReach(n: number) {
  for (let i = 0; i < 400; i += 1) {
    const [row] = (await asPlatform(() =>
      aside.execute(
        sql`select count(distinct pid)::int as n from pg_locks where not granted and pid in (select pid from pg_stat_activity where datname = current_database())`,
      ),
    )) as unknown as { n: number }[];
    if ((row?.n ?? 0) >= n) return;
    await Bun.sleep(5);
  }
  throw new Error("没有人在等");
}
const linkDisabled = (w: Person) =>
  runAsTenant(w.id, async () => {
    const [row] = await database
      .select({ disabled: xiongbaoAccountLinks.disabled })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, w.id));
    return row?.disabled;
  });
const locked = (w: Person, goalId: string) => {
  const [held, free] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const holding = runAsTenant(w.id, () =>
    aside.transaction(async (tx) => {
      await tx
        .select()
        .from(responsibilities)
        .where(eq(responsibilities.id, goalId))
        .for("update");
      held.resolve();
      await free.promise;
    }),
  );
  return {
    held: held.promise,
    release: () => {
      free.resolve();
      return holding;
    },
  };
};
const goalOf = (
  w: Person,
  id: string,
  signedInWith: "own" | "xiongbao" = "xiongbao",
) =>
  runAsTenant(w.id, () =>
    database.insert(responsibilities).values({
      id,
      ownerUserId: w.id,
      agentId: w.bot,
      channelId: w.channel,
      threadId: w.thread,
      title: "盯着仓库",
      instruction: "看一眼",
      successCriteria: "看过",
      subscriptions: [{ source: "github", eventType: "*" }],
      signedInWith,
    }),
  );

test("管理员恢复这个人的同一刻，他的熊宝账号断开：两边都做成，不互相等住", async () => {
  const w = await person({ bound: true });
  people.push(w.id);
  const goalId = `goal-${w.id}`;
  await goalOf(w, goalId);
  await w.card(randomUUID());
  await runAsTenant(w.id, () =>
    database
      .update(tasks)
      .set({ tracked: true })
      .where(eq(tasks.tenantId, w.id)),
  );
  await suspendTenant(database, w.id, { id: "boss" });
  // 收一件事的那笔事务正拿着这个目标。
  const event = locked(w, goalId);
  await event.held;
  const back = restoreTenant(database, w.id);
  await waitersReach(1);
  const cut = w.cut();
  await waitersReach(2);
  await event.release();
  const settled = await Promise.allSettled([back, cut]);
  expect({
    settled: settled.map(({ status }) => status),
    cut: await linkDisabled(w),
  }).toEqual({ settled: ["fulfilled", "fulfilled"], cut: true });
}, 30_000);

test("一个人有两个目标，外面来的一件事两个都要收，这一刻熊宝账号断开：两边都做成，不互相等住", async () => {
  const w = await person({ bound: true });
  people.push(w.id);
  // 后面的那个先写下来：不说先后的话，数据库就先拿它。
  const [low, high] = [`a-${w.id}`, `z-${w.id}`];
  await goalOf(w, high);
  await goalOf(w, low);
  const other = locked(w, low);
  await other.held;
  const told = runAsTenant(w.id, () =>
    goals.ingestEvent({
      ownerUserId: w.id,
      source: "github",
      externalId: randomUUID(),
      type: "issues.edited",
      subject: "issue-1",
      payload: {},
    }),
  );
  await waitersReach(1);
  const cut = w.cut();
  await waitersReach(2);
  await other.release();
  const settled = await Promise.allSettled([told, cut]);
  expect({
    settled: settled.map(({ status }) => status),
    cut: await linkDisabled(w),
  }).toEqual({ settled: ["fulfilled", "fulfilled"], cut: true });
}, 30_000);
