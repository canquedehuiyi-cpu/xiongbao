/**
 * 批准过的动作已经做了，后来整个账号停用又恢复：本人在卡片、运行记录、任务列表里读到的，都要说那个动作做过了。只写
 * 「请重新交代」的话，他照做，同一封报价就发了两遍。动作可能不是停用时正等着的那一个：接着做的一轮又停在第二个批准上，
 * 或者先断开过熊宝账号，断开那一边已经把停着的活收了一部分。做过的动作是不是这张卡的，认不准时只说「前面的动作有的可能
 * 已经做了」，请他先看看。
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
  approvalRequests,
  botTasks,
  channelAgents,
  channels,
  intelligenceChannelMappings,
  responsibilityRuns,
  revokedAccess,
  routineRuns,
  routines,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { PRIVATE_SHARE_EFFECT } from "../src/proactive/private-share";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createDelivery } from "../src/tasks/delivery";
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
  configureSignIn,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const { done, maybe, unsure } = VOIDED_ACTION_REASONS;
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
    await database
      .delete(xiongbaoAccountLinks)
      .where(inArray(xiongbaoAccountLinks.userId, made));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 绑着熊宝账号的老用户，和他的一位员工、一段对话。 */
async function person() {
  const id = `voidf-${randomUUID()}`;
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
  const seen = {
    sent: 0,
    spoke: 0,
    told: [] as string[],
    busy: true,
    /** 动作发出去了，没等到回话：不知道做成没有。 */
    lost: false,
  };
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
      if (seen.lost) throw new Error("connection reset");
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
    await until(async () =>
      (await left()).cards.some((card) => card.pending === approvalId),
    );
    return approvalId;
  };
  const left = () =>
    own(async () => ({
      cards: await database
        .select({
          id: tasks.id,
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
      const before = seen.sent;
      await this.turn();
      expect(seen.sent).toBe(before + 1);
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

const delivery = createDelivery(database);

/**
 * 在跟的一张卡，真的看板写的：员工在开卡的那一轮里接下它。`during`：做着别的活的一轮里又接下的，和 `accept_task` 一样，卡上
 * 不记是哪一轮开的。
 */
async function followed(who: Person, title = "发报价", during?: string) {
  const runRef = randomUUID();
  const id = (await board.opened({
    tenantId: who.id,
    title,
    source: "chat",
    ...(during ? {} : { runRef }),
    executorAgentId: who.bot,
    channelRef: who.thread,
  })) as string;
  await delivery.accept(who.id, id, {
    runId: during ?? runRef,
    threadRef: who.thread,
    dueAt: null,
    actor: `agent:${who.bot}`,
  } as never);
  const round = {
    /** 又一轮挂在这张卡上（催它、本人又说了一句）。 */
    async begin() {
      const runId = randomUUID();
      expect(await delivery.attachRun(who.id, id, runId)).toBe(true);
      return runId;
    },
    /** `workRef`：批准以后接着做的一轮，记着它接的是哪一轮。`cut`：没说完就被停下。 */
    end: (runId: string, workRef?: string, cut = false) =>
      delivery.runEnded(who.id, id, {
        runId,
        workRef,
        failed: cut,
        ...(cut ? { error: "The headless turn was cancelled." } : {}),
      }),
  };
  const face = async () =>
    (await who.left()).cards.find((card) => card.id === id);
  return { id, runRef, ...round, face };
}

const suspends = (approvalId: string) =>
  new HeadlessToolSuspension("等你批准。", { kind: "approval", approvalId });

test.each(["", "，他没理，说了句别的，员工答完了"])(
  "A 在跟的卡，后来的一轮：第一个动作做了，接着做的一轮又停在第二个批准上%s，停用又恢复：卡上要说前一个做过了",
  async (chats) => {
    const who = await person();
    const card = await followed(who);
    await card.end(card.runRef);
    const second = await card.begin();
    const first = await who.ask(second, {});
    await card.end(second);
    await who.approve(first);
    who.seen.busy = false;
    await who.turn(async () => {
      // 接着做的一轮，按真的运行器那样挂到对话里在跟的卡上。
      const next = await card.begin();
      // 真的运行器接着做时，卡还记着头一次停下的那一轮。
      const approvalId = await who.ask(next, { n: 2, cardRef: second });
      await card.end(next, second);
      throw suspends(approvalId);
    });
    expect(who.seen).toMatchObject({ sent: 1, spoke: 1 });
    if (chats) await card.end(await card.begin());
    expect((await card.face())?.pending).toBeString();
    await who.stop();
    await who.back();
    expect((await card.face())?.why).toBe(done);
  },
  30_000,
);

test("B 在跟的卡，后来的一轮动作做了，断开时说过；账号恢复，后来管理员停用又恢复：卡上仍说动作做过了", async () => {
  const who = await person();
  const card = await followed(who);
  await card.end(card.runRef);
  const second = await card.begin();
  const first = await who.ask(second, {});
  await card.end(second);
  await who.approve(first);
  await who.account(true);
  who.seen.busy = false;
  await who.turn();
  expect(who.seen.told).toHaveLength(1);
  await who.account(false);
  await who.stop();
  await who.back();
  expect((await card.face())?.why).toBe(done);
  expect(who.seen.sent).toBe(1);
}, 30_000);

test("C 在跟的卡，头一轮的动作早做完、早说过了，现在停在另一个还没批准的动作上，停用又恢复：不能说等决定的那个动作做了", async () => {
  const who = await person();
  const card = await followed(who);
  const early = await who.ask(card.runRef, {});
  await card.end(card.runRef);
  await who.approve(early);
  who.seen.busy = false;
  await who.turn();
  // 接着做的一轮说完了，这件事早就过去了。
  expect(who.seen).toMatchObject({ sent: 1, spoke: 1 });
  for (let round = 0; round < 3; round += 1) await card.end(await card.begin());
  const now = await card.begin();
  await who.ask(now, { n: 2 });
  await card.end(now);
  await who.stop();
  await who.back();
  expect(who.seen.sent).toBe(1);
  expect((await card.face())?.why).toBe(maybe);
}, 30_000);

test("D 同一段对话里在跟两张卡，老卡的一轮里动作做了，停用又恢复：说在老卡上，新卡上只叫他先看看", async () => {
  const who = await person();
  const older = await followed(who, "发报价");
  await older.end(older.runRef);
  const newer = await followed(who, "写周报");
  await newer.end(newer.runRef);
  const nudged = await older.begin();
  const approvalId = await who.ask(nudged, {
    initiator: { kind: "routine", id: `task-nudge:${older.id}` },
  });
  await older.end(nudged);
  await who.approve(approvalId);
  await who.stop();
  await who.back();
  expect({
    older: (await older.face())?.why,
    newer: (await newer.face())?.why,
  }).toEqual({ older: done, newer: maybe });
}, 30_000);

test("接着做的一轮里又接下另一件活，它的动作也做了，停用又恢复：两张卡都不能只叫他重新交代", async () => {
  const who = await person();
  const older = await followed(who, "发报价");
  const first = await who.ask(older.runRef, {});
  await older.end(older.runRef);
  await who.approve(first);
  who.seen.busy = false;
  let newer: typeof older | undefined;
  let second = "";
  await who.turn(async () => {
    const next = await older.begin();
    newer = await followed(who, "发合同", next);
    second = await who.ask(next, { n: 2, cardRef: older.runRef });
    // 两张卡的经过里，这一轮记的都是它接的那一轮，新卡上没有那个编号。
    for (const card of [older, newer]) await card.end(next, older.runRef);
    throw suspends(second);
  });
  who.seen.busy = true;
  await who.approve(second);
  await who.stop();
  await who.back();
  expect({
    older: (await older.face())?.why,
    newer: (await newer?.face())?.why,
  }).toEqual({ older: done, newer: maybe });
}, 30_000);

test.each([
  ["动作做了", maybe],
  ["他没批准", VOIDED_REASON],
] as const)(
  "换了人接手的卡，原来那位员工手上%s，停用又恢复",
  async (_, said) => {
    const who = await person();
    const card = await followed(who);
    const asked = await who.ask(card.runRef, {});
    await card.end(card.runRef);
    if (said === maybe) await who.approve(asked);
    else await who.own(() => store.decide(who.id, asked, "deny", "web"));
    who.seen.busy = false;
    await who.turn();
    const other = `${who.bot}-2`;
    await who.own(() =>
      database.insert(agents).values({
        id: other,
        name: "小钱",
        type: "built_in",
        configuration: {},
      }),
    );
    const moved = await delivery.reassign(who.id, card.id, {
      agentId: other,
      threadRef: `${who.thread}-2`,
      actor: `user:${who.id}`,
    });
    expect(moved.ok).toBe(true);
    await card.end(await card.begin());
    await who.stop();
    await who.back();
    expect((await card.face())?.why).toBe(said);
  },
  30_000,
);

test.each(["", "，员工接着做的一轮还挂过那张卡"])(
  "E 例行任务的动作做了，同一段对话里还在跟另一件活%s，停用又恢复：那张卡不说是它的动作做了",
  async (hung) => {
    const who = await person();
    const report = await followed(who, "写周报");
    await report.end(report.runRef);
    const ref = await who.card();
    const approvalId = await who.ask(randomUUID(), {
      cardRef: ref,
      initiator: { kind: "routine", id: ref },
    });
    await routine(who, ref, approvalId);
    await who.approve(approvalId);
    if (hung) await report.end(await report.begin(), ref);
    await who.stop();
    await who.back();
    const { runs } = await who.left();
    expect(runs[0]).toEqual({ status: "skipped", why: done });
    expect((await report.face())?.why).toBe(maybe);
  },
  30_000,
);

test("F 任务里第一个动作做了，又停在第二个批准上，停用又恢复：任务列表也要说动作做过了", async () => {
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
    await database.insert(workItems).values({
      kind: "proactive.task",
      key: id,
      payload: { taskId: id, ownerUserId: who.id },
      attempts: 1,
      finishedAt: earlier,
      createdAt: earlier,
    });
  });
  const ref = await who.card();
  await who.approve(await who.ask(ref, {}));
  who.seen.busy = false;
  await who.turn(async () => {
    throw suspends(await who.ask(randomUUID(), { n: 2, cardRef: ref }));
  });
  expect(who.seen).toMatchObject({ sent: 1, spoke: 1 });
  await who.stop();
  await who.back();
  expect((await who.left()).cards[0]?.why).toBe(done);
  const state = await who.own(async () => {
    const rows = await database
      .select()
      .from(botTasks)
      .where(eq(botTasks.id, id));
    return (await readTaskStates(database, who.id, rows, new Date())).get(id);
  });
  expect(state).toMatchObject({ failure: done, working: false });
}, 30_000);

test.each(
  ["例行任务", "在跟的卡"].flatMap((kind) =>
    ["又恢复", "停下来以后才恢复"].map((when) => [kind, when] as const),
  ),
)(
  "%s：头一个动作没确认做成，第二个他没批准，员工正往下说时停用，%s：仍叫他先看看头一个有没有生效",
  async (kind, when) => {
    const who = await person();
    const card = kind === "在跟的卡" ? await followed(who) : undefined;
    const ref = card?.runRef ?? (await who.card());
    const named = card ? {} : { initiator: { kind: "routine", id: ref } };
    const first = await who.ask(card ? ref : randomUUID(), {
      cardRef: ref,
      ...named,
    });
    await card?.end(ref);
    if (!card) await routine(who, ref, first);
    who.seen.lost = true;
    await who.approve(first);
    who.seen.busy = false;
    let second = "";
    await who.turn(async () => {
      const next = (await card?.begin()) ?? randomUUID();
      second = await who.ask(next, { n: 2, cardRef: ref, ...named });
      await card?.end(next, ref);
      throw suspends(second);
    });
    await who.own(() => store.decide(who.id, second, "deny", "web"));
    await who.turn(async () => {
      const last = (await card?.begin()) ?? randomUUID();
      await who.stop();
      if (when === "又恢复") await who.back();
      await card?.end(last, ref, true);
      throw new Error("The headless turn was cancelled.");
    });
    if (when !== "又恢复") await who.back();
    const { cards, runs } = await who.left();
    expect(who.seen).toMatchObject({ sent: 1, spoke: 2 });
    // 例行任务的写在那一次的运行记录里。
    expect((card ? cards : runs).map(({ why }) => why)).toEqual([unsure]);
  },
  30_000,
);

test.each([
  ["动作做了", done],
  ["动作没确认做成", unsure],
  ["没有停在哪个动作上", VOIDED_REASON],
] as const)(
  "在跟的卡，%s，停用又恢复，又一轮刚挂上来、没开始就让开了：卡上还写停住它时的那一句",
  async (_, said) => {
    const who = await person();
    const card = await followed(who);
    const asked =
      said === VOIDED_REASON ? undefined : await who.ask(card.runRef, {});
    await card.end(card.runRef);
    who.seen.lost = said === unsure;
    if (asked) await who.approve(asked);
    await who.stop();
    await who.back();
    expect((await card.face())?.why).toBe(said);
    const nudge = await card.begin();
    // 挂上来就不说作废了：它要接着做。
    expect((await card.face())?.why).toBeNull();
    await delivery.detachRun(who.id, card.id, nudge);
    expect((await card.face())?.why).toBe(said);
  },
  30_000,
);

test("只断开过熊宝，卡正等着本人批准，又一轮挂上来又让开了：卡上不说账号停用过", async () => {
  const who = await person();
  const card = await followed(who);
  await who.ask(card.runRef, {});
  await card.end(card.runRef);
  await who.account(true);
  const nudge = await card.begin();
  await delivery.detachRun(who.id, card.id, nudge);
  expect(await card.face()).toMatchObject({
    status: "needs_action",
    why: null,
  });
}, 30_000);

test.each([
  ["只允许过给别人看一句话", VOIDED_REASON],
  ["只在两天前做过一个动作", VOIDED_REASON],
  ["刚做了一个两天前问的动作", maybe],
])(
  "在跟的卡，这段对话里%s，停用又恢复：分得清该不该请他重新交代",
  async (what, why) => {
    const who = await person();
    const card = await followed(who);
    const asked = await who.ask(card.runRef, {});
    await card.end(card.runRef);
    await who.approve(asked);
    who.seen.busy = false;
    await who.turn();
    await card.end(await card.begin());
    const before = new Date(Date.now() - 48 * 3_600_000);
    await who.own(() =>
      database
        .update(approvalRequests)
        .set(
          what === "只在两天前做过一个动作"
            ? { createdAt: before, decidedAt: before, consumedAt: before }
            : what === "刚做了一个两天前问的动作"
              ? { createdAt: before }
              : {
                  action: sql`${approvalRequests.action} || ${{ effect: PRIVATE_SHARE_EFFECT }}::jsonb`,
                },
        )
        .where(eq(approvalRequests.id, asked)),
    );
    await who.stop();
    await who.back();
    expect((await card.face())?.why).toBe(why);
  },
  30_000,
);

test("网页接着办的一轮没开始就作废：卡上叫他先看看，不只叫他重新交代，这一轮的次数退回", async () => {
  const who = await person();
  const runRef = await who.card();
  const units = () =>
    who.own(() =>
      database
        .select({ why: tasks.lastError, units: tasks.quotaUnits })
        .from(tasks)
        .where(eq(tasks.tenantId, who.id)),
    );
  expect(await units()).toEqual([{ why: null, units: 1 }]);
  await board.finished({
    tenantId: who.id,
    runRef,
    failed: true,
    voided: "not begun",
    voidedReason: maybe,
  });
  expect(await units()).toEqual([{ why: maybe, units: 0 }]);
}, 30_000);
