/**
 * 组合验证：整账号停用以前已经排着的、等批准的，恢复以后作废：不自己接着做，历史留着，由本人重新提。没停用的人、只断开熊宝
 * 账号的老用户不受影响。只给组合验证分支用，不合并。
 *
 * 只看做没做、还排不排着、记录在不在，不看作废记成什么状态。整套真服务器的在 `scripts/ci/queued-rehearsal.ts`。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction } from "../src/approvals/types";
import { reconcileDirectoryState } from "../src/auth/scim";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  approvalPreferences,
  approvalRequests,
  revokedAccess,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import {
  ACCOUNT_REVOKER,
  restoreTenant,
  suspendTenant,
} from "../src/platform/store";
import type { ResponsibilityStore } from "../src/responsibilities/types";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people = createPeopleStore(database, [], async () => ({ retired: 0 }));
const store = createApprovalStore(database);
const queue = createWorkQueue(database);
const made: string[] = [];
/** 谁的哪一件做了几次。 */
const ran: string[] = [];

beforeAll(async () => {
  // 别的测试中断后留在这个库里的，先放到一边：这里按真的领活来跑，不挑是谁的。
  await asPlatform(() =>
    database
      .update(workItems)
      .set({ runAt: new Date(Date.now() + 3_600_000) })
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          isNull(workItems.finishedAt),
        ),
      ),
  );
});
afterAll(async () => {
  for (const id of made)
    await runAsTenant(id, async () => {
      await database
        .delete(approvalPreferences)
        .where(eq(approvalPreferences.ownerUserId, id));
      await database
        .delete(approvalRequests)
        .where(eq(approvalRequests.ownerUserId, id));
      await database.delete(workItems).where(eq(workItems.tenantId, id));
    });
  await asPlatform(async () => {
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        made.map((id) => `${id}@example.test`),
      ),
    );
    await database
      .delete(xiongbaoAccountLinks)
      .where(inArray(xiongbaoAccountLinks.userId, made));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 服务器上领批准的那一圈；`by` 不同就是另一个进程。 */
const tick = (by: string) => {
  const sweep = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: by,
    approvalService: createApprovalService(store, undefined, undefined, {
      settlement: "database",
    }),
    executeApprovedAction: async (action) => {
      ran.push(`${action.actorId}:${action.toolRef}`);
      return "做了";
    },
    database,
    responsibilityStore: {} as ResponsibilityStore,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async (turn) => {
      turn.onStarted?.();
      return { replyText: "" };
    },
    channelStore: {
      recordActivity: async () => undefined,
    } as unknown as ChannelStore,
    actorFor: async (id: string) => ({ id, role: "user" }) as never,
    notify: async () => undefined,
  });
  return asPlatform(sweep);
};
/** 一直领到没有到点的为止：前面哪条没过，留下的也占着队。 */
const settle = async () => {
  for (let round = 0; round < 60; round += 1) {
    await tick(`one-${round}`);
    const due = await asPlatform(() =>
      database.$count(
        workItems,
        and(
          eq(workItems.kind, "approval.resume"),
          isNull(workItems.finishedAt),
          lte(workItems.runAt, new Date()),
        ),
      ),
    );
    if (due === 0) return;
  }
};

async function person() {
  const id = `void-${randomUUID()}`;
  const accountId = randomUUID();
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  const own = <T>(work: () => Promise<T>) =>
    withSignInFrame(
      async () => ({ userId: id, via: "own" as const }),
      () => runAsTenant(id, work),
    );
  const ask = (toolRef: string) => {
    const args = { x: randomUUID() };
    return runAsTenant(id, () =>
      store.open(
        approvalAction({
          actorId: id,
          botId: `avatar-${id}`,
          toolRef,
          effect: "write",
          scope: "project",
          args,
          target: {},
          continuation: {
            runId: randomUUID(),
            threadId: randomUUID(),
            toolCallId: randomUUID(),
            toolName: toolRef,
            args,
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
        }),
      ),
    );
  };
  const approve = (request: string) =>
    own(() => store.decide(id, request, "allow_once", "web"));
  const directory = (active: boolean) =>
    asPlatform(() =>
      reconcileDirectoryState(
        { database, initialAdminEmails: [] },
        { userId: id, active },
      ),
    );
  /** 熊宝账号那边停、恢复：和 `xiongbao-account/service.ts` 对只有熊宝账号的人做的一样。 */
  const account = async (stop: boolean) => {
    await asPlatform(() =>
      database
        .insert(xiongbaoAccountLinks)
        .values({
          userId: id,
          tenantId: id,
          accountId,
          userName: "熊宝用户",
          disabled: stop,
        })
        .onConflictDoUpdate({
          target: xiongbaoAccountLinks.userId,
          set: { disabled: stop },
        }),
    );
    if (stop) await suspendTenant(database, id, { id: ACCOUNT_REVOKER });
    else await restoreTenant(database, id, ACCOUNT_REVOKER);
  };
  return {
    id,
    ask,
    approve,
    out: () => isAccessRevoked(database, id),
    did: (toolRef: string) =>
      ran.filter((one) => one === `${id}:${toolRef}`).length,
    kept: () =>
      runAsTenant(id, () =>
        database
          .select({ status: approvalRequests.status })
          .from(approvalRequests)
          .where(eq(approvalRequests.ownerUserId, id)),
      ),
    waiting: () =>
      runAsTenant(id, () =>
        database
          .select({ kind: workItems.kind })
          .from(workItems)
          .where(and(eq(workItems.tenantId, id), isNull(workItems.finishedAt))),
      ),
    stops: {
      运营后台: [
        () => suspendTenant(database, id, { id: "boss" }),
        () => restoreTenant(database, id),
      ],
      成员页: [
        () => asPlatform(() => people.revoke(id, "boss")),
        () => asPlatform(() => people.restore(id)),
      ],
      公司目录: [() => directory(false), () => directory(true)],
      熊宝账号: [() => account(true), () => account(false)],
    } as Record<string, [() => Promise<unknown>, () => Promise<unknown>]>,
  };
}

/** 停用以前：一件还在等批准，一件批准了还没轮到，员工自己还约了一次后续。 */
async function before(who: Awaited<ReturnType<typeof person>>) {
  const asked = await who.ask("mail/asked");
  const approved = await who.ask("mail/approved");
  await who.approve(approved.id);
  await runAsTenant(who.id, () =>
    queue.offer({
      kind: "bot.wakeup",
      key: randomUUID(),
      payload: { ownerUserId: who.id, agentId: `avatar-${who.id}` },
      runAt: new Date(Date.now() + 3_600_000),
    }),
  );
  return asked.id;
}

for (const way of ["运营后台", "成员页", "公司目录", "熊宝账号"])
  test(`${way}停用又马上恢复：以前等批准的、批准了没轮到的都不做，历史留着，重新提的照做；别人的不受影响`, async () => {
    const who = await person();
    const other = await person();
    const asked = await before(who);
    const theirs = await before(other);
    const [stop, back] = who.stops[way] ?? [];
    if (!stop || !back) throw new Error(way);
    await stop();
    expect(await who.out()).toBe(true);
    await back();
    expect(await who.out()).toBe(false);

    expect(await who.waiting()).toEqual([]);
    await settle();
    // 页面还开着的人，点以前那张卡：批不批得了都不能做。
    await who.approve(asked).catch(() => {});
    await settle();
    expect([who.did("mail/asked"), who.did("mail/approved")]).toEqual([0, 0]);
    const kept = await who.kept();
    expect(kept.length).toBe(2);
    expect(kept.map(({ status }) => status)).not.toContain("pending");

    const again = await who.ask("mail/again");
    await who.approve(again.id);
    await other.approve(theirs);
    await settle();
    expect([
      who.did("mail/again"),
      other.did("mail/asked"),
      other.did("mail/approved"),
    ]).toEqual([1, 1, 1]);
    // 别人约好的后续还在。
    expect(await other.waiting()).toEqual([{ kind: "bot.wakeup" }]);
  }, 30_000);

test("两边都停过：放开一边时人还停着；两边都放开以后，以前的都作废", async () => {
  const who = await person();
  const asked = await before(who);
  const [bearStops, bearBack] = who.stops.熊宝账号 ?? [];
  const [bossStops, bossBack] = who.stops.运营后台 ?? [];
  await bearStops?.();
  await bossStops?.();
  await bearBack?.();
  expect(await who.out()).toBe(true);
  await settle();
  await bossBack?.();
  expect(await who.out()).toBe(false);
  expect(await who.waiting()).toEqual([]);
  await who.approve(asked).catch(() => {});
  await settle();
  expect([who.did("mail/asked"), who.did("mail/approved")]).toEqual([0, 0]);
});

test("人没有停着，三边照例各放一次：什么都不作废", async () => {
  const who = await person();
  const asked = await before(who);
  for (const way of ["运营后台", "成员页", "公司目录", "熊宝账号"])
    await who.stops[way]?.[1]();
  await who.approve(asked);
  await settle();
  expect([who.did("mail/asked"), who.did("mail/approved")]).toEqual([1, 1]);
  expect(await who.waiting()).toEqual([{ kind: "bot.wakeup" }]);
});

test("恢复的那一刻，六个进程同时在领：停用以前批准的一件也不做", async () => {
  for (let round = 0; round < 5; round += 1) {
    const who = await person();
    const [stop, back] = Object.values(who.stops)[round % 4] ?? [];
    for (let each = 0; each < 6; each += 1)
      await who.approve((await who.ask("mail/approved")).id);
    await stop?.();
    await Promise.all([
      back?.(),
      ...Array.from({ length: 6 }, async (_, by) => {
        for (let pass = 0; pass < 6; pass += 1) await tick(`race-${by}`);
      }),
    ]);
    expect(await who.out()).toBe(false);
    await settle();
    expect(who.did("mail/approved")).toBe(0);
    expect(await who.waiting()).toEqual([]);
  }
}, 60_000);
