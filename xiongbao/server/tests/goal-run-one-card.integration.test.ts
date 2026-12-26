import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import {
  checkRunningTurnsForTests,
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
  responsibilityRuns,
  revokedAccess,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createServerResponsibilityEngine } from "../src/responsibilities/wiring";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 目标跑一次，看板上是一张卡，这个月算一次：引擎开过卡，对话运行器就不再另开一张。停下来等本人批准时，
 * 等着的也是这一张。没有人先开过卡的一轮（聊天、自己约的跟进），卡是对话运行器开的，停用后同样写明作废。
 * 真的：数据库、看板、审批、续跑、服务器自己接的目标引擎和对话运行器。假的：模型和要批准的那个动作。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const quota = createQuotaService(database);
const board = createTaskProjector(database, undefined, quota);
const runner = new PostgresAgentRunner(database, board, quota);
const queue = createWorkQueue(database);
const approvals = createApprovalStore(database, board);
const service = createApprovalService(approvals, undefined, undefined, {
  settlement: "database",
});
const prefix = `one-card-${randomUUID()}`;
const people: string[] = [];

/** 要批准的动作，做一次记一次；`asks` 是第一段要不要停下来问。 */
let asks = false;
let sent = 0;
/** 员工说完以前，要发生的事。 */
let during = async () => {};

class Employee extends AbstractAgent {
  run({ threadId, runId, messages }: RunAgentInput) {
    return new Observable<BaseEvent>((observer) => {
      const emit = (event: object) => observer.next(event as BaseEvent);
      const answered = messages.some(({ role }) => role === "tool");
      emit({ type: EventType.RUN_STARTED, threadId, runId });
      const id = randomUUID();
      if (asks && !answered) {
        emit({
          type: EventType.TOOL_CALL_START,
          toolCallId: id,
          toolCallName: "send_quote",
          parentMessageId: randomUUID(),
        });
        emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: "{}" });
        emit({ type: EventType.TOOL_CALL_END, toolCallId: id });
      } else {
        emit({
          type: EventType.TEXT_MESSAGE_START,
          messageId: id,
          role: "assistant",
        });
        emit({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: id,
          delta: "看过了",
        });
        emit({ type: EventType.TEXT_MESSAGE_END, messageId: id });
      }
      void during().then(() => {
        emit({ type: EventType.RUN_FINISHED, threadId, runId });
        observer.complete();
      });
    });
  }
  override clone() {
    return this;
  }
}

beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  }),
);
afterEach(() => {
  asks = false;
  sent = 0;
  during = async () => {};
});
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    const bots = people.map((id) => `${id}-bot`);
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database
      .delete(approvalRequests)
      .where(inArray(approvalRequests.ownerUserId, people));
    await database.delete(channels).where(
      inArray(
        channels.id,
        people.map((id) => `${id}-channel`),
      ),
    );
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        people.map((id) => `${id}@example.test`),
      ),
    );
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

/** 一个人和他的员工，在一个对话里。 */
async function person() {
  const id = `${prefix}-${people.length}`;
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

/** 这个人看板上的卡，和这个月算了几次。 */
const boardOf = (id: string) =>
  runAsTenant(id, async () => ({
    cards: await database
      .select({
        source: tasks.source,
        status: tasks.status,
        why: tasks.lastError,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, id)),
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

/** 一个人的一个目标，来了一件事。 */
async function scene() {
  const id = await person();
  const store = createResponsibilityStore(database, {
    resolveTarget: async (_owner, _agentId, channelId) => ({
      threadId: `${channelId}-thread`,
    }),
  });
  const action = {
    actorId: id,
    botId: `${id}-bot`,
    toolRef: "mcp/mail/send",
    effect: "write" as const,
    scope: "project" as const,
    args: {},
    target: {},
  };
  const asked: string[] = [];
  const engine = createServerResponsibilityEngine({
    database,
    responsibilityStore: store,
    routineIntelligence: {
      getOrCreateThread: async () => ({}),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (lock: object) => ({ ...lock, joinToken: "t" }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 120 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    routineAgentRunner: runner as never,
    componentCatalog: {
      names: new Set(),
      toolsForTurn: async () => [
        {
          definition: {
            name: "send_quote",
            description: "发报价",
            parameters: { type: "object", properties: {} },
          },
          execute: async () => {
            const request = await approvals.open(
              approvalAction({
                ...action,
                continuation: currentApprovalContext(),
              }),
            );
            asked.push(request.id);
            throw new HeadlessToolSuspension("等批准", {
              kind: "approval",
              approvalId: request.id,
            });
          },
        },
      ],
    } as never,
    buildAgentFor: async ({ agentId }) => new Employee({ agentId }),
    actorFor: async (userId) => ({ id: userId, role: "user" }),
    computerGateway: undefined,
    agentProfileStore: { get: async () => null } as never,
    bootAuditStore: { insert: async () => {} } as never,
    signInService: undefined,
    channelStore: { recordActivity: async () => undefined } as never,
    notify: async () => {},
    board,
    quota,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
  const goal = await runAsTenant(id, () =>
    store.create(id, {
      agentId: `${id}-bot`,
      channelId: `${id}-channel`,
      title: "报价",
      instruction: "发报价",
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
  /** 库里还有别处留下的：这个人的排在最前。 */
  const first = async <T>(sweep: () => Promise<T>) => {
    await runAsTenant(id, () =>
      database
        .update(workItems)
        .set({ runAt: sql`now() - interval '9 years'` })
        .where(eq(workItems.tenantId, id)),
    );
    return asPlatform(sweep);
  };
  const tick = createApprovalResumeTick({
    approvalQueue: queue,
    approvalOwner: prefix,
    approvalService: service,
    executeApprovedAction: async () => {
      await service.gate({ ...action, continuation: currentApprovalContext() });
      sent += 1;
      return "发出去了";
    },
    database,
    responsibilityStore: store,
    groupConversations: { continueWaiting: (_id, run) => run() },
    approvalContinuationRunner: async () => ({ replyText: "" }),
    channelStore: {} as ChannelStore,
    actorFor: async () => ({ id, role: "user" }),
    notify: async () => undefined,
  });
  return {
    id,
    dispatch: () =>
      first(() => engine.dispatch({ owner: `${prefix}-goals`, limit: 1 })),
    /** 本人答了，动作照着做（或不做），目标放回队里接着做。 */
    answer: async (decision: "allow_once" | "deny") => {
      await runAsTenant(id, () =>
        approvals.decide(id, asked[0] as string, decision, "web"),
      );
      await first(tick);
    },
    left: async (): Promise<unknown> => {
      // 对话运行器收卡是另起的一步。
      await Bun.sleep(100);
      const [run] = await runAsTenant(id, () =>
        database
          .select({ status: responsibilityRuns.status })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId)),
      );
      return { run: run?.status, ...(await boardOf(id)) };
    },
  };
}
const card = (status: string, why: string | null = null) => ({
  cards: [{ source: "responsibility", status, why }],
  counted: [1],
});

describe("目标跑一次", () => {
  test("做完：一张卡，算一次", async () => {
    const { dispatch, left } = await scene();
    expect((await dispatch()).succeeded).toHaveLength(1);
    expect(await left()).toEqual({
      run: "succeeded",
      ...card("awaiting_review"),
    });
  }, 30_000);

  test("停下来等批准：等着的就是这张卡；批准以后接着做完，还是一张、一次", async () => {
    asks = true;
    const { dispatch, answer, left } = await scene();
    expect((await dispatch()).waiting).toHaveLength(1);
    expect(await left()).toEqual({ run: "waiting", ...card("needs_action") });
    await answer("allow_once");
    expect(sent).toBe(1);
    expect(await left()).toEqual({ run: "queued", ...card("running") });
    expect((await dispatch()).succeeded).toHaveLength(1);
    expect(await left()).toEqual({
      run: "succeeded",
      ...card("awaiting_review"),
    });
  }, 30_000);

  test("本人不准：卡就此失败，员工回一句知道了也不翻回待查收", async () => {
    asks = true;
    const { dispatch, answer, left } = await scene();
    await dispatch();
    await answer("deny");
    expect(sent).toBe(0);
    expect((await dispatch()).succeeded).toHaveLength(1);
    expect(await left()).toEqual({ run: "succeeded", ...card("failed") });
  }, 30_000);

  test("说到一半停用：只有一张卡，写明作废，没有另一张停在待查收", async () => {
    const { id, dispatch, left } = await scene();
    during = async () => {
      await suspendTenant(database, id, { id: "boss" });
      await checkRunningTurnsForTests();
    };
    expect((await dispatch()).skipped).toHaveLength(1);
    const voided = { run: "skipped", ...card("failed", VOIDED_REASON) };
    expect(await left()).toEqual(voided);
    await restoreTenant(database, id);
    expect(await left()).toEqual(voided);
  }, 30_000);
});

describe("对话运行器自己开的卡", () => {
  /** 本人在对话里说一句，员工答一句，答完等卡收好。 */
  const turn = async (id: string): Promise<unknown> => {
    const threadId = randomUUID();
    await runAsTenant(
      id,
      () =>
        new Promise<void>((resolve, reject) => {
          runner
            .run({
              threadId,
              agent: new Employee({ agentId: `${id}-bot` }) as never,
              input: {
                runId: randomUUID(),
                threadId,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
                messages: [{ id: randomUUID(), role: "user", content: "看看" }],
              },
            })
            .subscribe({ complete: resolve, error: reject });
        }),
    );
    await Bun.sleep(100);
    return boardOf(id);
  };
  const own = (status: string, why: string | null = null) => ({
    cards: [{ source: "chat", status, why }],
    counted: [1],
  });

  test("答完：等着查收", async () => {
    expect(await turn(await person())).toEqual(own("awaiting_review"));
  }, 30_000);

  test.each(["还停着", "马上又恢复"])(
    "答到一半停用，%s：卡写明作废，不留在待查收",
    async (then) => {
      const id = await person();
      during = async () => {
        await suspendTenant(database, id, { id: "boss" });
        if (then === "马上又恢复") await restoreTenant(database, id);
      };
      const voided = own("failed", VOIDED_REASON);
      expect(await turn(id)).toEqual(voided);
      await restoreTenant(database, id);
      expect<unknown>(await boardOf(id)).toEqual(voided);
    },
    30_000,
  );
});
