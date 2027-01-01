import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  BotPausedError,
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createApprovalResumeTick } from "../src/approvals/resume-sweep";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { approvalAction, currentApprovalContext } from "../src/approvals/types";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  channelAgents,
  channels,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { createPipelineStore } from "../src/pipeline/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "../src/tenant/voided";
import {
  createWakerFlowStore,
  flowRunEventWriter,
} from "../src/wakerflows/store";
import { createWorkQueue, type WorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const store = createApprovalStore(database, board);
const queue = createWorkQueue(database);
const goals = createResponsibilityStore(database, {
  resolveTarget: async (_o, _a, channelId) => ({
    threadId: `${channelId}-thread`,
  }),
});
/*
 * 和 `void-after-action` 同一条规矩：批准的动作做了才停用，凡是写作废的地方都要说动作做了。这里是单子上一眼看不出对应的几处：
 * 接着做的一轮又停在第二个动作上、流程里的一步，和放回去等着说的那一句。
 */
const suite = randomUUID().slice(0, 8);
const people: string[] = [];
const stop = (id: string) => suspendTenant(database, id, { id: "boss" });
const back = (id: string) => restoreTenant(database, id);

beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  }),
);
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database
      .delete(approvalRequests)
      .where(inArray(approvalRequests.ownerUserId, people));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

async function person() {
  const id = `voided-${suite}-${people.length}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: `${id}-bot`,
      name: "小赵",
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(channels)
      .values({ id: `${id}-channel`, name: "对话", description: "" });
    await database
      .insert(channelAgents)
      .values({ channelId: `${id}-channel`, agentId: `${id}-bot` });
  });
  return id;
}

const ask = (
  id: string,
  runId: string,
  more: {
    cardRef?: string;
    initiator?: unknown;
    n?: number;
    threadId?: string;
    policy?: unknown;
  } = {},
) =>
  runAsTenant(id, () =>
    store.open(
      approvalAction({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: { x: more.n ?? 1 },
        target: {},
        ...(more.policy ? { policy: more.policy as never } : {}),
        continuation: {
          runId,
          threadId: more.threadId ?? `${id}-thread`,
          toolCallId: randomUUID(),
          toolName: "mcp/mail/send",
          args: { x: more.n ?? 1 },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          ...(more.cardRef ? { cardRef: more.cardRef } : {}),
          ...(more.initiator ? { initiator: more.initiator as never } : {}),
        },
      }),
    ),
  );

function loop(
  id: string,
  options: { queue?: WorkQueue; extra?: Record<string, unknown> } = {},
) {
  const told: string[] = [];
  const state = { sent: 0, spoke: 0, busy: true, sentArgs: [] as unknown[] };
  const service = createApprovalService(store, undefined, undefined, {
    settlement: "database",
  });
  const tick = createApprovalResumeTick({
    approvalQueue: options.queue ?? queue,
    approvalOwner: `v-${id}`,
    approvalService: service,
    executeApprovedAction: async (action) => {
      await service.gate({
        actorId: id,
        botId: `${id}-bot`,
        toolRef: "mcp/mail/send",
        effect: "write",
        scope: "project",
        args: (action as { args: unknown }).args as never,
        target: {},
        continuation: currentApprovalContext(),
      });
      state.sent += 1;
      state.sentArgs.push((action as { args: unknown }).args);
      return "发出去了";
    },
    database,
    responsibilityStore: goals,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async (turn) => {
      if (state.busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      turn.onStarted?.();
      state.spoke += 1;
      return { replyText: "" };
    },
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    say: async ({ text, tenantId }) => {
      if (await accessLost(database, tenantId)) throw new Error("写不进去");
      if (state.busy) return false;
      told.push(text);
      return true;
    },
    ...options.extra,
  });
  const go = async (rounds = 3) => {
    for (let round = 0; round < rounds; round += 1) {
      await runAsTenant(id, () =>
        database
          .update(workItems)
          .set({ runAt: sql`now() - interval '1 year'` })
          .where(eq(workItems.tenantId, id)),
      );
      await asPlatform(tick);
    }
  };
  return { told, state, go, tick, service };
}
const cards = (id: string) =>
  runAsTenant(id, () =>
    database
      .select({
        ref: tasks.runRef,
        status: tasks.status,
        why: tasks.lastError,
        units: tasks.quotaUnits,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, id)),
  );
const _counted = (id: string) =>
  runAsTenant(id, async () =>
    (
      await database
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, id),
            eq(usageCounters.metric, "tasks"),
          ),
        )
    ).map(({ value }) => Number(value)),
  );
const _items = (id: string) =>
  runAsTenant(id, () =>
    database
      .select({
        kind: workItems.kind,
        key: workItems.key,
        over: sql<boolean>`${workItems.finishedAt} is not null`,
        inMinutes: sql<number>`round(extract(epoch from (${workItems.runAt} - now())) / 60)::int`,
        why: workItems.lastError,
        attempts: workItems.attempts,
      })
      .from(workItems)
      .where(eq(workItems.tenantId, id)),
  );

test("同一件活里第二次批准的动作做了（接着做的一轮还挂在原来的卡上），停用又恢复：卡上也说动作做了", async () => {
  const id = await person();
  const first = randomUUID();
  await board.opened({
    tenantId: id,
    title: "先查客户，再发报价",
    source: "chat",
    runRef: first,
  });
  // 第一次批准：照常做完，员工接着说；接着说的那一轮（新的 run id，卡还是原来那张）又停在第二个动作上。
  const one = await ask(id, first, { n: 1 });
  await runAsTenant(id, () => store.decide(id, one.id, "allow_once", "web"));
  const work = loop(id);
  work.state.busy = false;
  await work.go(1);
  expect(work.state).toMatchObject({ sent: 1, spoke: 1 });
  const second = await ask(id, randomUUID(), { n: 2, cardRef: first });
  await Bun.sleep(100);
  await runAsTenant(id, () => store.decide(id, second.id, "allow_once", "web"));
  work.state.busy = true;
  await work.go(1);
  expect(work.state).toMatchObject({ sent: 2, spoke: 1 });
  await stop(id);
  await back(id);
  work.state.busy = false;
  await work.go();
  expect((await cards(id))[0]?.why).toBe(VOIDED_ACTION_REASONS.done);
  expect(work.told).toEqual([VOIDED_ACTION_REASONS.done]);
  expect(work.state.sent).toBe(2);
}, 30_000);

test("放回去等的那一下正赶上恢复：恢复以后马上就说，不等一小时", async () => {
  const id = await person();
  const runId = randomUUID();
  await board.opened({
    tenantId: id,
    title: "发报价",
    source: "chat",
    runRef: runId,
  });
  const request = await ask(id, runId);
  await runAsTenant(id, () =>
    store.decide(id, request.id, "allow_once", "web"),
  );
  let between = false;
  const slow: WorkQueue = {
    ...queue,
    release: async (input) => {
      // 恢复正好在「看过名单，人还停着」和「放回去」之间做完。
      if (between && input.key === request.id) {
        between = false;
        await back(id);
      }
      return queue.release(input);
    },
  };
  const work = loop(id, { queue: slow });
  await work.go(1);
  expect(work.state.sent).toBe(1);
  await stop(id);
  between = true;
  await work.go(1);
  work.state.busy = false;
  // 队列是共用的，别的测试留下的活可能排在前面，所以先看它是不是马上就到点，再把它排到最前面。
  expect(
    await runAsTenant(id, () =>
      database
        .select({ due: sql<boolean>`${workItems.runAt} <= now()` })
        .from(workItems)
        .where(eq(workItems.key, request.id)),
    ),
  ).toEqual([{ due: true }]);
  await work.go(1);
  expect(work.told).toEqual([VOIDED_ACTION_REASONS.done]);
  expect(work.state).toMatchObject({ sent: 1, spoke: 0 });
}, 30_000);

/** 两步的流程，第一步停在一个等批准的动作上。 */
async function flowAsking({ secondToo = false } = {}) {
  const id = await person();
  const bot = `${id}-bot`;
  const calls: string[] = [];
  let approvalId = "";
  let step = "";
  const canUse = async () => true;
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    events: flowRunEventWriter,
    executeStep: async (call) => {
      calls.push(call.instruction.split("\n")[0] as string);
      if (calls.length > (secondToo ? 2 : 1))
        return { status: "done", output: "又发了一次" };
      const request = await ask(id, call.stepRunRef, {
        n: calls.length,
        threadId: `group-run-${call.stepRunRef}`,
        initiator: { kind: "routine", id: `group-run:${call.runId}` },
      });
      approvalId ||= request.id;
      step ||= call.stepRunRef;
      return { status: "awaiting_action", approvalId: request.id };
    },
  });
  const drives: Promise<unknown>[] = [];
  const flows = createWakerFlowStore({
    database,
    pipeline,
    board,
    canUse,
    drive: (run) => {
      drives.push(pipeline.advance(run));
    },
  });
  const created = await flows.create(id, { idea: "报价" });
  const flow = await flows.save(id, id, created.id, {
    revision: 0,
    plan: {
      name: "报价",
      description: "",
      members: [{ agentId: bot, role: "销售" }],
      inputs: [{ key: "customer", label: "客户", required: true }],
      steps: [
        {
          id: "send",
          agentId: bot,
          instruction: "把报价发给客户",
          inputKeys: ["customer"],
          outputKey: "sent",
        },
        {
          id: "log",
          agentId: bot,
          instruction: "记到表里",
          inputKeys: ["sent"],
          outputKey: "logged",
        },
      ],
    },
  });
  const started = await flows.start(id, id, flow.id, {
    requestId: randomUUID(),
    revision: flow.revision,
    inputs: { customer: "甲" },
  });
  while (drives.length > 0) await drives.shift();
  const runId = started.runId as string;
  expect((await flows.run(id, flow.id, runId)).status).toBe("awaiting_action");
  return {
    id,
    pipeline,
    calls,
    approvalId,
    runId,
    run: () => flows.run(id, flow.id, runId),
    /** 第一步那一轮的编号。 */
    step,
  };
}

for (const meets of [false, true])
  test(`流程的一步等批准，动作做了，停用又恢复（停用期间${meets ? "轮到过" : "没轮到"}）：那一步写明动作做了`, async () => {
    const { id, pipeline, calls, approvalId, run } = await flowAsking();
    await runAsTenant(id, () =>
      store.decide(id, approvalId, "allow_once", "web"),
    );
    const work = loop(id, { extra: { pipeline } });
    await work.go(1);
    expect(work.state.sent).toBe(1);
    await stop(id);
    if (meets) await work.go(1);
    await back(id);
    work.state.busy = false;
    await work.go();
    const over = await run();
    expect(over.status).toBe("failed");
    expect(over.steps[0]?.error).toBe(VOIDED_ACTION_REASONS.done);
    expect(calls).toEqual(["把报价发给客户"]);
  }, 30_000);

test("流程的第一步发了邮件、做完了，第二步停在没批准的动作上，停用又恢复：整件活的卡写明前面有动作做过了，第二步只说作废", async () => {
  const { id, pipeline, calls, approvalId, run, runId } = await flowAsking({
    secondToo: true,
  });
  await runAsTenant(id, () =>
    store.decide(id, approvalId, "allow_once", "web"),
  );
  const work = loop(id, { extra: { pipeline } });
  work.state.busy = false;
  await work.go(1);
  while (calls.length < 2 || (await run()).status !== "awaiting_action")
    await Bun.sleep(20);
  expect(work.state.sent).toBe(1);
  await stop(id);
  await back(id);
  const over = await run();
  expect(
    over.steps.map(({ state, error }) => ({ state, error })),
  ).toStrictEqual([
    { state: "done", error: undefined },
    { state: "failed", error: VOIDED_REASON },
  ]);
  const whole = (await cards(id)).find(({ ref }) => ref === runId);
  expect(whole).toMatchObject({
    status: "failed",
    why: withoutWhoseAccount(VOIDED_ACTION_REASONS.done),
  });
}, 30_000);

for (const half of [false, true])
  test(`流程的一步，动作做了，接着做的一轮又停在第二个动作上${half ? "，没批准，正往下说" : ""}，停用又恢复：那一步还是写明动作做了`, async () => {
    const { id, pipeline, calls, approvalId, run, step } = await flowAsking();
    await runAsTenant(id, () =>
      store.decide(id, approvalId, "allow_once", "web"),
    );
    let second = "";
    const speaking = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const work = loop(id, {
      extra: {
        pipeline,
        approvalContinuationRunner: async (turn: { onStarted?(): void }) => {
          turn.onStarted?.();
          if (second) {
            speaking.resolve();
            await go.promise;
            throw new BotPausedError("停下来了");
          }
          const next = await ask(id, randomUUID(), {
            n: 2,
            cardRef: step,
            threadId: `group-run-${step}`,
          });
          second = next.id;
          throw new HeadlessToolSuspension("等批准", {
            kind: "approval",
            approvalId: second,
          });
        },
      },
    });
    await work.go(1);
    expect((await run()).status).toBe("awaiting_action");
    let saying: Promise<unknown> | undefined;
    if (half) {
      await runAsTenant(id, () => store.decide(id, second, "deny", "web"));
      saying = work.go(1);
      await speaking.promise;
    }
    await stop(id);
    await back(id);
    go.resolve();
    await saying;
    const over = await run();
    expect(over.status).toBe("failed");
    expect(over.steps[0]?.error).toBe(VOIDED_ACTION_REASONS.done);
    expect(work.state.sent).toBe(1);
    expect(calls).toEqual(["把报价发给客户"]);
  }, 30_000);

test("这台服务器的钟比数据库慢 5 秒：恢复以后该说的那一句照样说", async () => {
  const id = await person();
  const runId = randomUUID();
  await board.opened({
    tenantId: id,
    title: "发报价",
    source: "chat",
    runRef: runId,
  });
  const request = await ask(id, runId);
  await runAsTenant(id, () =>
    store.decide(id, request.id, "allow_once", "web"),
  );
  const work = loop(id);
  await work.go(1);
  await stop(id);
  await back(id);
  work.state.busy = false;
  const real = Date.now;
  Date.now = () => real() - 5_000;
  try {
    await work.go(2);
  } finally {
    Date.now = real;
  }
  expect(work.told).toHaveLength(1);
}, 30_000);
