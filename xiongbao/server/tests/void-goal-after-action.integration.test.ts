import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  checkRunningTurnsForTests,
  configureBotLifecycle,
  guardBotTurn,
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
  responsibilityRuns,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { reasonOfRun } from "../src/tenant/void-actions";
import { VOIDED_ACTION_REASONS, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const approvals = createApprovalStore(database, board);
const queue = createWorkQueue(database);
const delivery = createDelivery(database);
/*
 * 长期目标停在一个要本人批准的动作上，批准以后动作做了，它正要接着往下做，这时整个账号停用：这一次作废，运行和卡都要说动作
 * 已经做了，不然本人照着「请重新交代」会做两遍。
 * 真的：数据库、审批、队列、看板、目标的引擎、停用和恢复。假的：动作本身和员工的一轮。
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

const STOPS = ["又请他批准", "又问他一句", "请他到电脑前"] as const;
type Stops = (typeof STOPS)[number];

/** `tracked`：员工在头一轮里接下了这次的卡（accept_task），卡从此在跟，那一轮在卡的经过里有自己的编号。 */
async function scene(
  until: "asked" | "decided" | "resumed" = "resumed",
  { tracked = false } = {},
) {
  const id = `resumed-${suite}-${people.length}`;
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
  const state = {
    sent: 0,
    said: [] as string[],
    requestId: "",
    ahead: async () => {},
    turns: 0,
    during: async () => {},
    /** 接着做的一轮又停在哪里等他。 */
    stopsAgain: undefined as Stops | undefined,
  };
  const store = createResponsibilityStore(database, {
    resolveTarget: async (_o, _a, channelId) => ({
      threadId: `${channelId}-thread`,
    }),
  });
  const action = {
    actorId: id,
    botId: `${id}-bot`,
    toolRef: "mcp/mail/send",
    effect: "write" as const,
    scope: "project" as const,
    args: { x: 1 },
    target: {},
  };
  const engine = createResponsibilityEngine({
    store,
    queue,
    board,
    quota: createQuotaService(database),
    voidedReasonOf: ({ ownerUserId, runId, continuation }) =>
      runAsTenant(ownerUserId, () =>
        reasonOfRun(
          database,
          ownerUserId,
          runId,
          continuation?.waiting.approvalId,
        ),
      ),
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    busyRetry: { firstMs: 0, maxMs: 0, tries: 3 },
    onReply: async (_c, text) => {
      state.said.push(text);
    },
    runTurn: async (input) => {
      state.turns += 1;
      if (state.turns > 1) await state.ahead();
      const signal = await guardBotTurn(input);
      if (state.turns === 1) {
        const round = randomUUID();
        const threadId = `${id}-channel-thread`;
        const card = tracked ? await cardOf() : undefined;
        if (card)
          await delivery.accept(id, card, {
            runId: round,
            threadRef: threadId,
            dueAt: null,
            actor: `agent:${id}-bot`,
          });
        const request = await approvals.open(
          approvalAction({
            ...action,
            continuation: {
              runId: round,
              cardRef: runId,
              threadId,
              toolCallId: randomUUID(),
              toolName: "mcp/mail/send",
              args: { x: 1 },
              messages: [],
              state: {},
              context: [],
              forwardedProps: {},
            },
          }),
        );
        state.requestId = request.id;
        // 和运行器一样：这一轮记进卡的经过，写着它做的是目标的哪一次。
        if (card)
          await delivery.runEnded(id, card, {
            runId: round,
            failed: false,
            workRef: runId,
          });
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: request.id,
        });
      }
      const { stopsAgain } = state;
      state.stopsAgain = undefined;
      if (stopsAgain === "又请他批准") {
        const next = await approvals.open(
          approvalAction({
            ...action,
            args: { x: 2 },
            continuation: {
              runId: randomUUID(),
              cardRef: runId,
              threadId: `${id}-channel-thread`,
              toolCallId: randomUUID(),
              toolName: "mcp/mail/send",
              args: { x: 2 },
              messages: [],
              state: {},
              context: [],
              forwardedProps: {},
            },
          }),
        );
        state.requestId = next.id;
        throw new HeadlessToolSuspension("等批准", {
          kind: "approval",
          approvalId: next.id,
        });
      }
      if (stopsAgain)
        throw new HeadlessToolSuspension("等他", {
          kind:
            stopsAgain === "又问他一句"
              ? "person_question"
              : "computer_handoff",
          questionId: randomUUID(),
        } as never);
      await state.during();
      await checkRunningTurnsForTests();
      if (signal.aborted) throw new Error("The headless turn was cancelled.");
      return { replyText: "都做完了" };
    },
  });
  const service = createApprovalService(approvals, undefined, undefined, {
    settlement: "database",
  });
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: `r-${id}`,
    approvalService: service,
    executeApprovedAction: async () => {
      await service.gate({ ...action, continuation: currentApprovalContext() });
      state.sent += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: store,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async () => ({ replyText: "" }),
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id }) as never,
    notify: async () => undefined,
    say: async ({ text }) => {
      state.said.push(text);
      return true;
    },
  });
  const goal = await runAsTenant(id, () =>
    store.create(id, {
      agentId: `${id}-bot`,
      channelId: `${id}-channel`,
      title: "报价",
      instruction: "给客户发报价，再记到表里",
      successCriteria: "发了",
      trial: false,
    }),
  );
  const { runIds } = await runAsTenant(id, () =>
    engine.ingest({
      ownerUserId: id,
      responsibilityId: goal.id,
      source: "manual",
      externalId: randomUUID(),
      type: "requested",
      payload: {},
    }),
  );
  const runId = runIds[0] as string;
  const cardOf = async () => {
    const [card] = await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.runRef, runId));
    return card?.id;
  };
  const first = async (sweep: () => Promise<unknown>) => {
    await runAsTenant(id, () =>
      database
        .update(workItems)
        .set({ runAt: sql`now() - interval '1 year'` })
        .where(eq(workItems.tenantId, id)),
    );
    return sweep();
  };
  const dispatch = async () => {
    const r = await first(() =>
      asPlatform(() => engine.dispatch({ owner: `g-${id}` })),
    );
    for (const [what, of] of Object.entries(r as Record<string, unknown[]>))
      for (const one of of)
        if (
          (typeof one === "string" ? one : (one as { runId: string }).runId) ===
          runId
        )
          return what;
    return "未领到";
  };
  const go = async () => {
    for (let i = 0; i < 3; i += 1) await first(() => asPlatform(tick));
  };
  const left = () =>
    runAsTenant(id, async () => ({
      sent: state.sent,
      said: [...state.said],
      run: await database
        .select({
          status: responsibilityRuns.status,
          why: responsibilityRuns.error,
          reply: responsibilityRuns.replyText,
        })
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId)),
      card: await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.runRef, runId)),
      counted: (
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
    }));
  // 第一段：做到要批准的动作；批准；动作做了；活放回队里等接着做。
  const one = await dispatch();
  if (until !== "asked")
    await runAsTenant(id, () =>
      approvals.decide(id, state.requestId, "allow_once", "web"),
    );
  const beforeGo = await left();
  if (until === "resumed") await go();
  /** 他办完了，或者答了：活放回队里等接着做。第二个动作他没批准，这样做过的还是只有头一个。 */
  const answer = async (stops: Stops) => {
    if (stops === "又请他批准") {
      await runAsTenant(id, () =>
        approvals.decide(id, state.requestId, "deny", "web"),
      );
      await go();
    } else
      await runAsTenant(id, () =>
        store.resumeWaiting(id, runId, { content: "发给老王" }),
      );
  };
  return { id, runId, state, dispatch, left, one, beforeGo, engine, answer };
}

const { done } = VOIDED_ACTION_REASONS;
const voidedWith = (why: string, sent: number, tracked = false) => ({
  sent,
  said: [],
  run: [{ status: "skipped" as const, why, reply: null }],
  // 在跟的卡留在员工手里，由本人了结。
  card: [{ status: tracked ? ("running" as const) : ("failed" as const), why }],
  counted: [1],
});

for (const tracked of [false, true])
  test(`动作做了，等着接着做时停用又恢复${tracked ? "，员工接下的卡还在跟" : ""}`, async () => {
    const work = await scene("resumed", { tracked });
    await stop(work.id);
    await back(work.id);
    expect(await work.left()).toEqual(voidedWith(done, 1, tracked));
  }, 30_000);

test("动作做了，停用期间轮到它，再恢复", async () => {
  const work = await scene();
  await stop(work.id);
  expect(await work.dispatch()).toBe("skipped");
  expect(await work.left()).toEqual(voidedWith(done, 1));
  await back(work.id);
  expect(await work.left()).toEqual(voidedWith(done, 1));
}, 30_000);

test("动作做了，领到手、进门以前停用又恢复", async () => {
  const work = await scene();
  work.state.ahead = async () => {
    await stop(work.id);
    await back(work.id);
  };
  expect(await work.dispatch()).toBe("skipped");
  expect(await work.left()).toEqual(voidedWith(done, 1));
}, 30_000);

test("动作做了，接着做到一半停用，再恢复", async () => {
  const work = await scene();
  work.state.during = async () => {
    await stop(work.id);
  };
  expect(await work.dispatch()).toBe("skipped");
  await back(work.id);
  expect(await work.left()).toEqual(voidedWith(done, 1));
}, 30_000);

test("动作做了，接着做时对话正忙、放回去等，停用又恢复", async () => {
  const work = await scene();
  work.state.ahead = async () => {
    throw Object.assign(new Error("Intelligence platform error 409"), {
      name: "PlatformRequestError",
      status: 409,
      retryable: true,
      code: "THREAD_LOCK_FAILED",
    });
  };
  expect(await work.dispatch()).toBe("busy");
  await stop(work.id);
  await back(work.id);
  expect(await work.left()).toEqual(voidedWith(done, 1));
}, 30_000);

for (const stops of STOPS)
  for (const tracked of [false, true])
    test(`动作做了，接着做又停下（${stops}），停用又恢复${tracked ? "，员工接下的卡还在跟" : ""}：还是说动作做了`, async () => {
      const work = await scene("resumed", { tracked });
      work.state.stopsAgain = stops;
      expect(await work.dispatch()).toBe("waiting");
      await stop(work.id);
      await back(work.id);
      expect(await work.left()).toEqual(voidedWith(done, 1, tracked));
    }, 30_000);

for (const stops of STOPS)
  for (const when of ["排着队时", "做到一半时"] as const)
    for (const late of [false, true])
      test(`动作做了，又停下过（${stops}），他办完了，员工接着做，${when}停用，${late ? "以后才" : "马上"}恢复：卡和运行记录都说动作做了`, async () => {
        const work = await scene();
        work.state.stopsAgain = stops;
        expect(await work.dispatch()).toBe("waiting");
        await work.answer(stops);
        const cut = async () => {
          await stop(work.id);
          if (!late) await back(work.id);
        };
        if (when === "做到一半时") work.state.during = cut;
        else await cut();
        const got = await work.dispatch();
        expect(got).toBe(when === "做到一半时" || late ? "skipped" : "未领到");
        if (late) await back(work.id);
        expect(await work.left()).toEqual(voidedWith(done, 1));
      }, 30_000);

for (const until of ["asked", "decided"] as const)
  test(`动作还没做（${until === "asked" ? "等批准" : "刚批准"}），停用又恢复：照旧请他重新交代`, async () => {
    const work = await scene(until);
    await stop(work.id);
    await back(work.id);
    expect(await work.left()).toEqual(voidedWith(VOIDED_REASON, 0));
  }, 30_000);

test("没停用：接着做完", async () => {
  const work = await scene();
  expect(await work.dispatch()).toBe("succeeded");
  expect(await work.left()).toMatchObject({
    sent: 1,
    said: ["都做完了"],
    run: [{ status: "succeeded", why: null }],
  });
}, 30_000);
