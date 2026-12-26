import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  createApprovalQuestions,
  withQuestionParking,
} from "../src/approvals/questions";
import { takeBackUndone } from "../src/approvals/reopen";
import { createDatabase } from "../src/db/client";
import {
  automations,
  automationTriggers,
  responsibilities,
  revokedAccess,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTaskProjector } from "../src/tasks/projector";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { testDatabaseUrl } from "./support/database";
import { clearWaitingWork, seedWaitingWork } from "./support/waiting-work";

/**
 * 断开提交以后才补的那笔暂停（`pauseAccountWork`）和管理员的恢复锁同样的行，先后不一样。互相等住时数据库掐掉一笔：
 * 掐的要是暂停，断开了的活就一直开着。
 */
const database = createDatabase(testDatabaseUrl(), { max: 8 } as never);
/** 另外的连接：外面来的一件事，和看谁在等谁。 */
const aside = createDatabase(testDatabaseUrl(), { max: 3 } as never);
const projector = createTaskProjector(database);
const board = withQuestionParking(
  projector,
  createApprovalQuestions(database, async () => {}, projector),
);
const made: string[] = [];
beforeAll(() => configureSignIn({ database }));
afterAll(async () => {
  configureSignIn({});
  for (const person of made) await clearWaitingWork(database, person);
  await asPlatform(() =>
    database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        made.map((id) => `${id}@example.test`),
      ),
    ),
  );
  await database.$client.end({ timeout: 5 });
  await aside.$client.end({ timeout: 5 });
});
async function waitersReach(n: number) {
  for (let i = 0; i < 600; i += 1) {
    const [row] = (await asPlatform(() =>
      aside.execute(
        sql`select count(distinct pid)::int as n from pg_locks where not granted and pid in (select pid from pg_stat_activity where datname = current_database())`,
      ),
    )) as unknown as { n: number }[];
    if ((row?.n ?? 0) >= n) return;
    await Bun.sleep(3);
  }
  throw new Error("没有人在等");
}
async function subject() {
  const id = `pause-${randomUUID().slice(0, 13)}`;
  made.push(id);
  const w = await seedWaitingWork(database, id);
  const accountId = randomUUID();
  const [low, high] = [`a-${id}`, `z-${id}`];
  await runAsTenant(id, async () => {
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
    for (const goal of [low, high])
      await database.insert(responsibilities).values({
        id: goal,
        ownerUserId: id,
        agentId: w.agentId,
        channelId: w.channelId,
        threadId: "t",
        title: "盯着仓库",
        instruction: "看一眼",
        successCriteria: "看过",
        subscriptions: [{ source: "github", eventType: "*" }],
        signedInWith: "xiongbao",
      });
    // 停用期间到过点的自动任务。
    const [automation] = await database
      .insert(automations)
      .values({
        name: "盯着上新",
        target: { kind: "waker", agentId: w.agentId, instruction: "看一眼" },
      } as never)
      .returning();
    await database.insert(automationTriggers).values({
      automationId: automation?.id,
      config: {
        kind: "schedule",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      },
      nextRunAt: new Date(Date.now() - 60_000),
    } as never);
  });
  return { id, accountId, high };
}
const state = (id: string) =>
  runAsTenant(id, async () => ({
    link: (
      await database
        .select({ disabled: xiongbaoAccountLinks.disabled })
        .from(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, id))
    )[0]?.disabled,
    goals: (
      await database
        .select({ status: responsibilities.status })
        .from(responsibilities)
        .where(
          and(
            eq(responsibilities.ownerUserId, id),
            eq(responsibilities.signedInWith, "xiongbao"),
          ),
        )
    ).map(({ status }) => status),
    automations: (
      await database
        .select({ enabled: automations.enabled })
        .from(automations)
        .where(eq(automations.tenantId, id))
    ).map(({ enabled }) => enabled),
  }));
function serviceFor(
  accountId: string,
  hooks: { beforePause: () => Promise<void>; inCut: () => Promise<void> },
) {
  const account = async () => ({
    id: accountId,
    userName: "熊宝用户",
    disabled: true,
  });
  const service = createAccountService({
    database,
    client: {
      exchange: account,
      user: account,
      entitlement: async () => ({ plan: "free", expiresAt: null }),
    } as never,
    createUser: async () => {
      throw new Error("no");
    },
    pauseWork: async (userId) => {
      await hooks.beforePause();
      return pauseAccountWork({ database, abortRun: async () => {} }, userId);
    },
    takeBackUndone: async (transaction, userId) => {
      const over = await takeBackUndone(transaction, userId, board);
      await hooks.inCut();
      return over;
    },
  });
  return service;
}
const holds = (id: string, goal: string, then?: () => Promise<void>) =>
  runAsTenant(id, () =>
    aside.transaction(async (tx) => {
      await tx
        .select({ id: responsibilities.id })
        .from(responsibilities)
        .where(eq(responsibilities.id, goal))
        .for("update");
      await then?.();
    }),
  );

test("熊宝账号断开的同一刻管理员恢复这个人，外面正好来了一件事：断开、暂停和恢复都做成", async () => {
  const { id, accountId, high } = await subject();
  await suspendTenant(database, id, { id: "boss" });
  const free = Promise.withResolvers<void>();
  let back: Promise<unknown> = Promise.resolve();
  let event: Promise<unknown> = Promise.resolve();
  const service = serviceFor(accountId, {
    // 断开那笔还没提交：外面来的一件事等着后一个目标，管理员点了恢复。
    inCut: async () => {
      event = holds(id, high, () => free.promise);
      await waitersReach(1);
      back = restoreTenant(database, id);
      await waitersReach(2);
    },
    // 断开提交了：恢复拿到前一个目标，等后一个。这时才轮到暂停。
    beforePause: async () => {
      await waitersReach(1);
      setTimeout(async () => {
        await waitersReach(2);
        free.resolve();
      }, 0);
    },
  });
  const [cut] = await Promise.allSettled([service.check(accountId)]);
  const [restored] = await Promise.allSettled([back]);
  await event;
  const reason =
    cut.status === "rejected"
      ? String((cut.reason as { cause?: unknown }).cause ?? cut.reason)
      : null;
  expect({ cut: cut.status, restored: restored.status, reason }).toEqual({
    cut: "fulfilled",
    restored: "fulfilled",
    reason: null,
  });
  expect(await state(id)).toEqual({
    link: true,
    goals: ["paused", "paused"],
    automations: [false, false],
  });
}, 30_000);
