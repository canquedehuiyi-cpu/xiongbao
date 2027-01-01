/**
 * 批准过的动作已经做了，后来整个账号停用又恢复：本人在卡片、运行记录、任务列表里读到的，都要说那个动作做过了。只写
 * 「请重新交代」的话，他照做，同一封报价就发了两遍。动作可能不是停用时正等着的那一个：接着做的一轮又停在第二个批准上，
 * 或者先断开过熊宝账号，断开那一边已经把停着的活收了一部分。
 *
 * 真的：数据库、审批、看板、停用、断开和恢复、任务状态。假的：动作和员工接着说的话。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq, inArray, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { reopenStoppedApproval, takeBackUndone } from "../src/approvals/reopen";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import { createDatabase } from "../src/db/client";
import {
  agents,
  botTasks,
  channelAgents,
  channels,
  intelligenceChannelMappings,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  revokedAccess,
  routineRuns,
  routines,
  taskEvents,
  tasks,
  usageCounters,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTaskProjector } from "../src/tasks/projector";
import { readTaskStates } from "../src/tasks/state";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  ACTION_CUT_REASONS,
  configureSignIn,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const { done } = VOIDED_ACTION_REASONS;
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const queue = createWorkQueue(database);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const store = createApprovalStore(database, board);
const approvals = createApprovalService(store, undefined, undefined, {
  settlement: "database",
});
const goals = createResponsibilityStore(database, {
  resolveTarget: async (_owner, _agentId, channelId) => ({
    threadId: `${channelId}-thread`,
  }),
});
const disabled = new Map<string, boolean>();
const account = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: disabled.get(id) ?? false,
});
const service = createAccountService({
  database,
  client: {
    exchange: account,
    user: account,
    entitlement: async () => ({ plan: "free", expiresAt: null }),
  } as unknown as AccountClient,
  createUser: async () => {
    throw new Error("这里的人都是先建好的");
  },
  pauseWork: (userId) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
  takeBackUndone: (transaction, userId) =>
    takeBackUndone(transaction, userId, board),
});
const made: string[] = [];

beforeAll(() => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
});
afterAll(async () => {
  resetBotLifecycleForTests();
  configureSignIn({});
  await asPlatform(async () => {
    await database.delete(tasks).where(inArray(tasks.tenantId, made));
    await database.delete(workItems).where(inArray(workItems.tenantId, made));
    await database.delete(channels).where(
      inArray(
        channels.id,
        made.map((id) => `${id}-channel`),
      ),
    );
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        made.map((id) => `${id}@example.test`),
      ),
    );
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 绑着熊宝账号的老用户，和他的一位员工、一段对话。 */
async function person() {
  const id = `earlier-${randomUUID()}`;
  const accountId = randomUUID();
  const [bot, channel, thread] = [`${id}-bot`, `${id}-channel`, `${id}-thread`];
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  const own = <T>(work: () => Promise<T>) => runAsTenant(id, work);
  await own(async () => {
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
    await database
      .insert(agents)
      .values({ id: bot, name: "小赵", type: "built_in", configuration: {} });
    await database
      .insert(channels)
      .values({ id: channel, name: "对话", description: "" });
    await database
      .insert(channelAgents)
      .values({ channelId: channel, agentId: bot });
    await database
      .insert(intelligenceChannelMappings)
      .values({ channelId: channel, userId: id, threadId: thread });
  });
  const account = async (stop: boolean) => {
    disabled.set(accountId, stop);
    await service.check(accountId);
  };
  const seen = { sent: 0, spoke: 0, told: [] as string[], busy: true };
  /** 员工接着做的一轮。没给就说一句「好了」。 */
  let next: (() => Promise<never>) | undefined;
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `earlier-${id}`,
    approvalService: approvals,
    executeApprovedAction: async (action) => {
      const { args } = action as unknown as { args: never };
      await approvals.gate({
        actorId: id,
        botId: bot,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args,
        target: {},
        continuation: currentApprovalContext(),
      });
      seen.sent += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: goals,
    groupConversations: { continueWaiting: (_id, run) => run() },
    // 对话正忙着时，动作照做，员工过一会儿才接着说。
    approvalContinuationRunner: (async (turn: { onStarted?: () => void }) => {
      if (seen.busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      seen.spoke += 1;
      turn.onStarted?.();
      return next ? next() : { replyText: "好了" };
    }) as never,
    channelStore: { recordActivity: async () => {} } as never,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    reopen: (request) => reopenStoppedApproval(database, request, board),
    say: async ({ text, id: line }) => {
      if (seen.busy) return false;
      seen.told.push(text);
      await own(() =>
        database
          .update(channels)
          .set({
            lastMessage: text,
            lastMessageAt: new Date(),
            lastMessageAgentId: bot,
            lastMessageSourceId: line,
          })
          .where(eq(channels.id, channel)),
      );
      return true;
    },
  });
  const card = async () => {
    const runRef = randomUUID();
    await board.opened({
      tenantId: id,
      title: "发报价",
      source: "chat",
      runRef,
      executorAgentId: bot,
      channelRef: channel,
    });
    return runRef;
  };
  /** 问本人能不能发出第 `n` 封。`cardRef`、`initiator`：没人看着的一轮，记着它的卡和是谁叫起来的。 */
  const ask = async (
    runId: string,
    { n = 1, ...rest }: { n?: number; cardRef?: string; initiator?: object },
  ) => {
    const { id: approvalId } = await own(() =>
      store.open(
        approvalAction({
          actorId: id,
          botId: bot,
          toolRef: "mcp/mail/send",
          effect: "write",
          scope: "project",
          args: { n },
          target: {},
          continuation: {
            runId,
            threadId: thread,
            toolCallId: randomUUID(),
            toolName: "mcp/mail/send",
            args: { n },
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
            ...rest,
          } as never,
        }),
      ),
    );
    await until(async () => (await left()).cards[0]?.pending === approvalId);
    return approvalId;
  };
  const left = () =>
    own(async () => ({
      cards: await database
        .select({
          status: tasks.status,
          why: tasks.lastError,
          pending: tasks.pendingApprovalId,
        })
        .from(tasks)
        .where(eq(tasks.tenantId, id)),
      runs: [
        ...(await database
          .select({ status: routineRuns.status, why: routineRuns.error })
          .from(routineRuns)
          .where(eq(routineRuns.tenantId, id))),
        ...(await database
          .select({
            status: responsibilityRuns.status,
            why: responsibilityRuns.error,
          })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.tenantId, id))),
      ],
    }));
  return {
    id,
    bot,
    channel,
    thread,
    own,
    seen,
    card,
    ask,
    left,
    account,
    stop: () => suspendTenant(database, id, { id: "boss" }),
    back: () => restoreTenant(database, id),
    /** 本人批准，动作做了，员工还没接着做。 */
    async approve(approvalId: string) {
      await withSignInFrame(
        async () => ({ userId: id, via: "own" as const }),
        () => own(() => store.decide(id, approvalId, "allow_once", "web")),
      );
      await this.turn();
      expect(seen.sent).toBe(1);
    },
    /** 轮到批准过的动作：没做的去做，做了的接着做。 */
    async turn(then?: () => Promise<never>) {
      next = then;
      await own(() =>
        database
          .update(workItems)
          .set({ runAt: new Date(0) })
          .where(eq(workItems.tenantId, id)),
      );
      await asPlatform(tick);
    },
  };
}
type Person = Awaited<ReturnType<typeof person>>;

async function until(met: () => Promise<boolean>) {
  const end = Date.now() + 5_000;
  while (!(await met())) {
    if (Date.now() > end) throw new Error("一直没等到");
    await Bun.sleep(10);
  }
}

/** 例行任务的一次，停在 `approvalId` 上；凭熊宝的登录安排的。 */
const routine = (who: Person, id: string, approvalId: string) =>
  who.own(async () => {
    await database.insert(routines).values({
      id,
      ownerUserId: who.id,
      agentId: who.bot,
      channelId: who.channel,
      instruction: "发报价",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 86_400_000),
      signedInWith: "xiongbao",
    });
    await database.insert(routineRuns).values({
      id,
      routineId: id,
      status: "waiting",
      waiting: { kind: "approval", approvalId },
    });
  });
/** 长期目标的一次。没有 `approvalId` 的，还在排队，没开过工。 */
const goal = (who: Person, id: string, approvalId?: string) =>
  who.own(async () => {
    await database.insert(responsibilities).values({
      id,
      ownerUserId: who.id,
      agentId: who.bot,
      channelId: who.channel,
      threadId: who.thread,
      title: "报价",
      instruction: "发报价",
      successCriteria: "发了",
      signedInWith: "xiongbao",
    });
    await database.insert(responsibilityEvents).values({
      id,
      ownerUserId: who.id,
      source: "manual",
      externalId: id,
      type: "manual",
      payload: {},
    });
    await database.insert(responsibilityRuns).values({
      id,
      responsibilityId: id,
      eventId: id,
      ...(approvalId
        ? { status: "waiting", waiting: { kind: "approval", approvalId } }
        : { status: "queued" }),
    });
  });

test.each(["对话", "例行任务"])(
  "%s：动作做了，断开熊宝账号时说过；账号恢复，后来管理员停用又恢复：仍说动作做过了",
  async (kind) => {
    const who = await person();
    const ref = await who.card();
    const approvalId =
      kind === "对话"
        ? await who.ask(ref, {})
        : await who.ask(randomUUID(), {
            cardRef: ref,
            initiator: { kind: "routine", id: ref },
          });
    if (kind !== "对话") await routine(who, ref, approvalId);
    await who.approve(approvalId);
    await who.account(true);
    who.seen.busy = false;
    await who.turn();
    expect(who.seen.told).toHaveLength(1);
    await who.account(false);
    await who.stop();
    await who.back();
    expect((await who.left()).cards[0]?.why).not.toBe(VOIDED_REASON);
    expect(who.seen).toMatchObject({ sent: 1, spoke: 0 });
  },
  30_000,
);

test("长期目标：动作做了，接着做的一轮正排着队，断开后又整个停用：运行记录和卡都说动作做过了", async () => {
  const who = await person();
  const ref = await who.card();
  const approvalId = await who.ask(randomUUID(), {
    cardRef: ref,
    initiator: { kind: "responsibility", id: ref },
  });
  await goal(who, ref, approvalId);
  await who.approve(approvalId);
  await until(async () => (await who.left()).runs[0]?.status === "queued");
  await who.account(true);
  await who.stop();
  await who.back();
  const { runs, cards } = await who.left();
  // Ended by the cut itself, which says it on the run and closes the card without a word of its own.
  expect(runs[0]).toEqual({ status: "skipped", why: ACTION_CUT_REASONS.done });
  expect(cards[0]).toMatchObject({ status: "failed", why: null });
}, 30_000);

test.each(["对话", "例行任务"])(
  "%s：第一个动作做了，接着做的一轮又停在第二个批准上，停用又恢复：说前一个做过了",
  async (kind) => {
    const who = await person();
    const ref = await who.card();
    const named =
      kind === "对话" ? {} : { initiator: { kind: "routine", id: ref } };
    const first = await who.ask(kind === "对话" ? ref : randomUUID(), {
      ...(kind === "对话" ? {} : { cardRef: ref }),
      ...named,
    });
    if (kind !== "对话") await routine(who, ref, first);
    await who.approve(first);
    who.seen.busy = false;
    await who.turn(async () => {
      const approvalId = await who.ask(randomUUID(), {
        n: 2,
        cardRef: ref,
        ...named,
      });
      throw new HeadlessToolSuspension("等你批准第二封。", {
        kind: "approval",
        approvalId,
      });
    });
    await who.stop();
    await who.back();
    const { cards, runs } = await who.left();
    expect(cards[0]).toMatchObject({ status: "failed", why: done });
    if (kind !== "对话")
      expect(runs[0]).toEqual({ status: "skipped", why: done });
    expect(who.seen).toMatchObject({ sent: 1, spoke: 1 });
  },
  30_000,
);

test("在跟的卡：动作做了，停用又恢复：卡还在员工手上，卡面和经过都说动作做过了；重新接着做就不再说", async () => {
  const who = await person();
  const ref = await who.card();
  await who.own(() =>
    database
      .update(tasks)
      .set({ tracked: true, activeRunRef: ref })
      .where(eq(tasks.runRef, ref)),
  );
  await who.approve(await who.ask(ref, {}));
  await who.stop();
  await who.back();
  who.seen.busy = false;
  await who.turn();
  expect((await who.left()).cards[0]).toMatchObject({
    status: "running",
    why: done,
  });
  const held = await who.own(() =>
    database
      .select({ detail: taskEvents.detail })
      .from(taskEvents)
      .where(eq(taskEvents.tenantId, who.id)),
  );
  expect(held.map(({ detail }) => detail?.error)).toEqual([done]);
  expect(who.seen.told).toEqual([done]);
  const { createDelivery } = await import("../src/tasks/delivery");
  const [card] = await who.own(() =>
    database.select({ id: tasks.id }).from(tasks).where(eq(tasks.runRef, ref)),
  );
  await createDelivery(database).attachRun(
    who.id,
    card?.id as string,
    randomUUID(),
  );
  expect((await who.left()).cards[0]?.why).toBeNull();
}, 30_000);

test("任务停在一个批准上，动作做了，停用又恢复：任务列表说没做成、动作做过了，不是「可以查收了」", async () => {
  const who = await person();
  const id = randomUUID();
  const earlier = new Date(Date.now() - 300_000);
  await who.own(async () => {
    await database.insert(botTasks).values({
      id,
      ownerUserId: who.id,
      agentId: who.bot,
      channelId: who.channel,
      title: "发报价，再记到表里",
      origin: "check_in",
      createdAt: earlier,
    });
    // 它自己的那一轮停下来等批准，就算做完了。
    await database.insert(workItems).values({
      kind: "proactive.task",
      key: id,
      payload: { taskId: id, ownerUserId: who.id },
      attempts: 1,
      finishedAt: earlier,
      createdAt: earlier,
    });
  });
  await who.approve(await who.ask(await who.card(), {}));
  await who.stop();
  await who.back();
  who.seen.busy = false;
  await who.turn();
  const state = await who.own(async () => {
    const rows = await database
      .select()
      .from(botTasks)
      .where(eq(botTasks.id, id));
    return (await readTaskStates(database, who.id, rows, new Date())).get(id);
  });
  expect(state).toMatchObject({ failure: done, working: false });
}, 30_000);

test("长期目标排着队没开过工，断开后又整个停用：那一次的次数退回来，只退一次", async () => {
  const who = await person();
  const counted = async () => {
    const [row] = await who.own(() =>
      database
        .select({ value: sql<number>`${usageCounters.value}::int` })
        .from(usageCounters)
        .where(eq(usageCounters.tenantId, who.id)),
    );
    return row?.value ?? 0;
  };
  await who.card();
  const ref = await who.card();
  await goal(who, ref);
  await who.own(() =>
    queue.offer({ kind: "responsibility.run", key: ref, payload: {} }),
  );
  expect(await counted()).toBe(2);
  // 另一张卡开过工，照旧算着。
  await who.account(true);
  await who.stop();
  await who.back();
  expect(await counted()).toBe(1);
  await who.stop();
  await who.back();
  expect(await counted()).toBe(1);
}, 30_000);
