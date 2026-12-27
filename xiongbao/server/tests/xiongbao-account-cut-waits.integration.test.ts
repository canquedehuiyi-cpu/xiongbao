/**
 * 只断开熊宝账号时，停在「需要你到电脑上来一下」或「请登录网站」的那一轮到此为止，以后不会自己接着做；凭原来的登录
 * 安排的例行任务照旧等着他。真的：数据库、熊宝账号服务、断开时的收回、等人的那张表和它的巡查、接着做的那条路、对话
 * 运行器。假的：电脑和模型。
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq, inArray } from "drizzle-orm";
import { EMPTY, type Observable, of } from "rxjs";
import { HEARTBEAT_KEY } from "../../shared/heartbeat";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { FOLLOW_UP_PREFIX, HEARTBEAT_PREFIX } from "../src/agents/light-model";
import { WAKE_UP_KIND } from "../src/agents/wake-up";
import { takeBackUndone } from "../src/approvals/reopen";
import { parseApprovalContinuation } from "../src/approvals/types";
import type { AuditInitiator } from "../src/audit";
import { automationFiringInitiator } from "../src/automations/initiator";
import { type EndedWait, sayWhenFree } from "../src/computer/account-cut";
import { personSeat } from "../src/computer/computer-key";
import { createHeadlessComputerTools } from "../src/computer/headless-tools";
import {
  createComputerWaitStore,
  createComputerWaitSweep,
} from "../src/computer/waits";
import { createDatabase } from "../src/db/client";
import {
  agents,
  automationFirings,
  automations,
  automationTriggers,
  boardCards,
  computerWaits,
  groupTaskRuns,
  heartbeatRuns,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  tasks,
  users,
  wakerGroups,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  createSignInResumer,
  createWaitResumer,
} from "../src/passwords/resume";
import { createSignInService } from "../src/passwords/service";
import { createPasswordStore } from "../src/passwords/store";
import { GROUP_RUN_PREFIX } from "../src/pipeline/initiator";
import { createTurnRunner } from "../src/routines/run-turn";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import type { AccountClient } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  AccountCutError,
  configureSignIn,
  FLOW_WAIT_CUT_REASON,
  pauseAccountWork,
  QUEUED_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const runner = new PostgresAgentRunner(database);
const disabled = new Map<string, boolean>();
const told: (EndedWait & { reason: string })[] = [];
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
    takeBackUndone(transaction, userId, board, async (wait, reason) => {
      told.push({ ...wait, reason });
    }),
  onDisabled: async (userId: string) => {
    await runner.stopTenant(userId, { keepOwn: true });
  },
} as Parameters<typeof createAccountService>[0]);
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
  // 这几张表不跟着人一起删，留着会混进别的测试。
  await asPlatform(async () => {
    await database
      .delete(computerWaits)
      .where(inArray(computerWaits.ownerUserId, made));
    for (const table of [
      automationFirings,
      automationTriggers,
      automations,
      groupTaskRuns,
      wakerGroups,
      heartbeatRuns,
      workItems,
    ])
      await database.delete(table).where(inArray(table.tenantId, made));
    await database.delete(users).where(inArray(users.id, made));
  });
  await database.$client.end({ timeout: 5 });
});

/** 叫一次就说一句话的员工。`held`：话说了一半停在那里，等人放行，或者被停下。 */
class Speaks extends AbstractAgent {
  ran = 0;
  held?: { said: () => void; go: Promise<void> };
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    this.ran += 1;
    const { threadId, runId } = parameters as RunAgentInput;
    const messageId = `reply-${runId}`;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    emit({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
    emit({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: "我接着把订单提交了",
    });
    this.held?.said();
    await this.held?.go;
    emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    this.messages = [
      ...this.messages,
      { id: messageId, role: "assistant", content: "我接着把订单提交了" },
    ] as typeof this.messages;
    emit({ type: EventType.RUN_FINISHED, threadId, runId });
    return { result: undefined, newMessages: [] };
  }
  override abortRun() {
    this.release?.();
  }
  release?: () => void;
  /** 下一次只说一半，等到有人停它。答说到一半的那一刻。 */
  half(): Promise<void> {
    const go = Promise.withResolvers<void>();
    const said = Promise.withResolvers<void>();
    this.release = go.resolve;
    this.held = { said: said.resolve, go: go.promise };
    return said.promise;
  }
  run() {
    return EMPTY;
  }
}

/** `only`：只有熊宝账号这一种登录的人，断开就是整个人停用。 */
async function world(only = false) {
  const id = `xbw-${randomUUID()}`;
  const bot = `${id}-bot`;
  const accountId = randomUUID();
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email: only ? accountEmail(accountId) : `${id}@example.test`,
    }),
  );
  await runAsTenant(id, async () => {
    await database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
    await database
      .insert(agents)
      .values({ id: bot, name: "员工", type: "built_in", configuration: {} });
  });
  const requestId = `req-${id}`;
  const handoff = { id: requestId, status: "waiting" as string };
  /** 有 `held` 时，巡查去读电脑的那一下停在那里。 */
  const reading: { began?: () => void; held?: Promise<void> } = {};
  /** 有 `held` 时，接着做的那一轮备员工（连模型、装工具）的那一下停在那里。 */
  const building: { began?: () => void; held?: Promise<void> } = {};
  const store = createComputerWaitStore(database, { graceMs: 0 });
  const wait = await runAsTenant(id, () =>
    store.open({
      ownerUserId: id,
      botId: bot,
      kind: "help",
      requestId,
      label: "请登录",
      toolCallId: "call-1",
      threadId: `thread-${id}`,
      continuation: parseApprovalContinuation({
        runId: `run-${id}`,
        threadId: `thread-${id}`,
        toolCallId: "call-1",
        toolName: "computer_request_help",
        args: {},
        messages: [
          { id: "u", role: "user", content: "登录商城，把订单提交了" },
          {
            id: "a",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "computer_request_help", arguments: "{}" },
              },
            ],
          },
        ],
        state: {},
        forwardedProps: {},
        initiator: { kind: "person" },
      }) as never,
    } as Parameters<typeof store.open>[0]),
  );
  if (!wait) throw new Error("没有记下来");
  const agent = new Speaks({ agentId: bot });
  const ports = {
    admission: async ({ signal }: { signal?: AbortSignal }) =>
      signal ?? new AbortController().signal,
    intelligence: {
      getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
        thread: { id: threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (lock: {
        threadId: string;
        runId: string;
      }) => ({ ...lock, joinToken: "test" }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: runner as never,
  } satisfies Partial<Parameters<typeof createTurnRunner>[0]>;
  const turn = createTurnRunner({
    ...ports,
    buildAgentFor: async () => {
      building.began?.();
      await building.held;
      return agent;
    },
  });
  const replies: string[] = [];
  const logs: unknown[] = [];
  const resumeDeps: Parameters<typeof createWaitResumer>[0] = {
    database,
    resumeResponsibility: async () => undefined,
    // 和 index.ts 的 continueWaitingTurn 一样，只少了群的那一层。
    continueTurn: async (input) => {
      const result = await turn({
        ownerUserId: input.ownerUserId,
        routineId: "computer-wait",
        agentId: input.botId,
        threadId: input.snapshot.threadId,
        instruction: "",
        initiator: input.snapshot.initiator ?? { kind: "person" },
        continuation: {
          snapshot: input.snapshot,
          result: input.result,
          messageId: input.messageId,
        },
      } as Parameters<typeof turn>[0]);
      replies.push(result.replyText);
      return result;
    },
    recordReply: async () => undefined,
  };
  const resume = createWaitResumer(resumeDeps);
  // 只拿这个人的，别的原样放回去。
  const claimDue = store.claimDue.bind(store);
  store.claimDue = async () => {
    const rows = await claimDue({ limit: 200 });
    for (const row of rows)
      if (row.ownerUserId !== id) await asPlatform(() => store.release(row.id));
    return rows.filter((row) => row.ownerUserId === id);
  };
  const sweep = createComputerWaitSweep({
    store,
    gateway: {
      seatFor: async () => personSeat(id, bot),
      control: async () => ({ request: { ...handoff, reason: "请登录" } }),
      snapshot: async () => {
        reading.began?.();
        await reading.held;
        return { snapshotId: 1, elements: [] };
      },
    } as never,
    resume: (record, content) =>
      resume({
        key: "waitId",
        id: record.id,
        ownerUserId: record.ownerUserId,
        botId: record.botId,
        continuation: record.continuation as Record<string, unknown>,
        content,
        messageId: (snapshot) =>
          `computer-wait-result:${record.id}:${snapshot.toolCallId}`,
      }),
    log: (line) => void logs.push(line),
  });
  return {
    id,
    bot,
    waitId: wait.id,
    continuation: wait.continuation,
    ports,
    store,
    resumeDeps,
    agent,
    replies,
    logs,
    handoff,
    reading,
    building,
    tick: async () => void (await Promise.all(await sweep.tick())),
    cut: async (stop: boolean) => {
      disabled.set(accountId, stop);
      await service.check(accountId);
    },
    link: () =>
      runAsTenant(id, async () => {
        const [row] = await database
          .select()
          .from(xiongbaoAccountLinks)
          .where(eq(xiongbaoAccountLinks.userId, id));
        return row?.disabled;
      }),
    row: () =>
      runAsTenant(id, async () => {
        const [row] = await database
          .select()
          .from(computerWaits)
          .where(eq(computerWaits.id, wait.id));
        return row?.status;
      }),
  };
}

/** 续跑里记着的，是谁叫起来的这一轮。`content`：对话里员工读到的话。 */
const startedBy = (
  w: Pick<Awaited<ReturnType<typeof world>>, "id" | "waitId" | "continuation">,
  initiator: AuditInitiator,
  content = "登录商城，把订单提交了",
) =>
  runAsTenant(w.id, () =>
    database
      .update(computerWaits)
      .set({
        continuation: {
          ...(w.continuation as Record<string, unknown>),
          messages: (
            w.continuation as { messages: Record<string, unknown>[] }
          ).messages.map((message) =>
            message.role === "user" ? { ...message, content } : message,
          ),
          initiator,
        } as never,
      })
      .where(eq(computerWaits.id, w.waitId)),
  );

/** 断开以前停在这里的一次例行任务，凭 `via` 安排的。 */
async function firing(
  w: Awaited<ReturnType<typeof world>>,
  waiting: Record<string, unknown> | null,
  via: "own" | "xiongbao",
) {
  const { id, bot } = w;
  const routineId = `r-${id}`;
  const runId = `rr-${id}`;
  await startedBy(w, { kind: "routine", id: routineId });
  await runAsTenant(id, async () => {
    await database.insert(routines).values({
      id: routineId,
      ownerUserId: id,
      agentId: bot,
      channelId: `c-${id}`,
      instruction: "每天去商城提交订单",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 3_600_000),
      signedInWith: via,
    });
    await database.insert(routineRuns).values({
      id: runId,
      routineId,
      // 停下来的那一轮还在收尾时，这里还没记。
      status: waiting ? "waiting" : null,
      waiting,
    });
  });
  // 和例行任务停在这里时一样：这一轮说完了，卡放到待查收。
  await board.opened({
    tenantId: id,
    title: "提交订单",
    executorAgentId: bot,
    source: "routine",
    runRef: runId,
  });
  await board.finished({ tenantId: id, runRef: runId });
  return () =>
    runAsTenant(id, async () => {
      const [run] = await database
        .select({ status: routineRuns.status, error: routineRuns.error })
        .from(routineRuns)
        .where(eq(routineRuns.id, runId));
      const [card] = await database
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.runRef, runId));
      return { ...run, card: card?.status };
    });
}
const CUT = { status: "failed", error: QUEUED_CUT_REASON, card: "failed" };
const settled = async (read: () => Promise<{ card?: string }>) => {
  const until = Date.now() + 5_000;
  while ((await read()).card === "awaiting_review" && Date.now() < until)
    await Bun.sleep(10);
  return read();
};

test("本人接管着没交还就断开：到此为止，在原来的对话里说明；接管后来被打断，员工也不自己接着做", async () => {
  const w = await world();
  w.handoff.status = "taken";
  await w.tick();
  await w.cut(true);
  expect(await w.row()).toBe("done");
  expect(told.filter(({ id }) => id === w.waitId)).toEqual([
    {
      id: w.waitId,
      tenantId: w.id,
      botId: w.bot,
      threadId: `thread-${w.id}`,
      reason: QUEUED_CUT_REASON,
    },
  ]);
  w.handoff.status = "interrupted";
  await w.tick();
  expect(w.agent.ran).toBe(0);
}, 30_000);

test.each(["还在等他", "他交还了、正在备员工"])(
  "没等到他已经记成没做完、他也归档了的卡，%s时断开都不动它：再记一次就又冒出来了",
  async (when) => {
    const w = await world();
    w.resumeDeps.board = board;
    const cardRef = `firing-${w.id}`;
    const card = () =>
      runAsTenant(w.id, async () => {
        const [row] = await database
          .select()
          .from(tasks)
          .where(eq(tasks.runRef, cardRef));
        return row;
      });
    await runAsTenant(w.id, () =>
      database
        .update(computerWaits)
        .set({
          continuation: {
            ...(w.continuation as Record<string, unknown>),
            cardRef,
          } as never,
        })
        .where(eq(computerWaits.id, w.waitId)),
    );
    await board.opened({
      tenantId: w.id,
      title: "每天发报价",
      executorAgentId: w.bot,
      source: "routine",
      runRef: cardRef,
    });
    await board.finished({ tenantId: w.id, runRef: cardRef, failed: true });
    expect(
      await board.archived({
        tenantId: w.id,
        taskId: (await card())?.id ?? "",
        archivedBy: w.id,
      }),
    ).toBe(true);
    const before = await card();
    expect(before?.status).toBe("failed");
    if (when === "还在等他") await w.cut(true);
    else {
      const held = Promise.withResolvers<void>();
      const began = Promise.withResolvers<void>();
      w.building.held = held.promise;
      w.building.began = began.resolve;
      w.handoff.status = "completed";
      const going = w.tick();
      await began.promise;
      await w.cut(true);
      held.resolve();
      await going;
    }
    expect(await w.row()).toBe("done");
    expect(w.agent.ran).toBe(0);
    // 看板的写入是发出去不等的。
    await Bun.sleep(300);
    expect(await card()).toEqual(before);
  },
  30_000,
);

test("熊宝账号恢复以后再交还电脑，也不接着做", async () => {
  const w = await world();
  w.handoff.status = "taken";
  await w.cut(true);
  await w.cut(false);
  w.handoff.status = "completed";
  await w.tick();
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("熊宝安排的例行任务停在这里时断开：那一次记没做完，不接着跑", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "xiongbao",
  );
  await w.cut(true);
  expect(await settled(read)).toEqual(CUT);
  w.handoff.status = "interrupted";
  await w.tick();
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("只有熊宝账号的人，例行任务停在这里时账号停用，停着的时候交还了电脑：那一次作废，恢复以后不接着跑", async () => {
  const w = await world(true);
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "xiongbao",
  );
  w.handoff.status = "completed";
  await w.cut(true);
  await w.tick();
  await w.cut(false);
  await w.tick();
  expect(await read()).toEqual({
    status: "skipped",
    error: VOIDED_REASON,
    card: "failed",
  });
  expect(await w.row()).toBe("done");
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("凭原来的登录安排的例行任务停在这里时断开：照旧等着他，交还以后接着跑完", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "own",
  );
  w.handoff.status = "taken";
  await w.cut(true);
  await w.tick();
  expect(w.agent.ran).toBe(0);
  expect(await read()).toMatchObject({ status: "waiting" });
  w.handoff.status = "completed";
  await w.tick();
  expect(w.agent.ran).toBe(1);
  expect(await read()).toMatchObject({ status: "succeeded", error: null });
}, 30_000);

test("长期目标停在这里时断开：那一轮记没做完；凭原来的登录定的照旧等着", async () => {
  for (const [via, status] of [
    ["xiongbao", "failed"],
    ["own", "waiting"],
  ] as const) {
    const w = await world();
    const goal = `g-${w.id}`;
    const runId = `gr-${w.id}`;
    await runAsTenant(w.id, async () => {
      await database.insert(responsibilities).values({
        id: goal,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: `c-${w.id}`,
        threadId: `thread-${w.id}`,
        title: "盯订单",
        successCriteria: "都提交了",
        instruction: "有新订单就提交",
        signedInWith: via,
      });
      const eventId = `ge-${w.id}`;
      await database.insert(responsibilityEvents).values({
        id: eventId,
        ownerUserId: w.id,
        source: "github",
        externalId: eventId,
        type: "order",
        payload: {},
      });
      await database.insert(responsibilityRuns).values({
        id: runId,
        responsibilityId: goal,
        eventId,
        status: "waiting",
        waiting: { kind: "computer_handoff", waitId: w.waitId },
      });
    });
    await startedBy(w, { kind: "responsibility", id: goal });
    await w.cut(true);
    const [run] = await runAsTenant(w.id, () =>
      database
        .select({ status: responsibilityRuns.status })
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId)),
    );
    expect(run?.status).toBe(status);
    expect(await w.row()).toBe(via === "own" ? "waiting" : "done");
  }
}, 30_000);

/** 断开以前停在这里的一次自动任务，凭 `via` 安排的：是哪一次，记在续跑里。 */
async function automated(
  w: Awaited<ReturnType<typeof world>>,
  via: "own" | "xiongbao",
) {
  const firingId = await runAsTenant(w.id, async () => {
    const [automation] = await database
      .insert(automations)
      .values({ name: "提交订单", target: {}, signedInWith: via })
      .returning({ id: automations.id });
    const automationId = automation?.id as string;
    const [trigger] = await database
      .insert(automationTriggers)
      .values({ automationId, config: {} })
      .returning({ id: automationTriggers.id });
    const [fired] = await database
      .insert(automationFirings)
      .values({
        automationId,
        triggerId: trigger?.id as string,
        externalId: w.id,
        fingerprint: w.id,
        target: {},
        status: "waiting",
      })
      .returning({ id: automationFirings.id });
    return fired?.id as string;
  });
  await startedBy(w, automationFiringInitiator(firingId));
  return async () => {
    const [fired] = await runAsTenant(w.id, () =>
      database
        .select({
          status: automationFirings.status,
          error: automationFirings.error,
        })
        .from(automationFirings)
        .where(eq(automationFirings.id, firingId)),
    );
    return fired;
  };
}

test.each([
  ["xiongbao", "failed", 0],
  ["own", "waiting", 1],
] as const)(
  "自动任务停在这里时断开，凭 %s 安排的：那一次变成 %s，交还以后接着做 %i 次",
  async (via, status, ran) => {
    const w = await world();
    const read = await automated(w, via);
    await w.cut(true);
    expect(await read()).toEqual({
      status,
      error: status === "failed" ? QUEUED_CUT_REASON : null,
    });
    w.handoff.status = "completed";
    await w.tick();
    expect(w.agent.ran).toBe(ran);
  },
  30_000,
);

test.each(["例行任务", "自动任务"])(
  "正接着做的时候断开，凭原来的登录安排的%s：不停，照样做完",
  async (kind) => {
    const w = await world();
    if (kind === "自动任务") await automated(w, "own");
    else await firing(w, { kind: "computer_handoff", waitId: w.waitId }, "own");
    w.handoff.status = "completed";
    const said = w.agent.half();
    let stopped = false;
    const finish = w.agent.release;
    w.agent.release = () => {
      stopped = true;
      finish?.();
    };
    const ticking = w.tick();
    await said;
    await w.cut(true);
    expect(stopped).toBe(false);
    finish?.();
    await ticking;
    expect(w.replies).toEqual(["我接着把订单提交了"]);
    expect(w.logs).toEqual([]);
  },
  30_000,
);

test("正接着做的时候断开：停下，不再来一次，例行任务那一次记没做完", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "xiongbao",
  );
  w.handoff.status = "completed";
  const said = w.agent.half();
  const ticking = w.tick();
  await said;
  await w.cut(true);
  await ticking;
  expect(await w.row()).toBe("done");
  expect(await settled(read)).toMatchObject({
    status: "failed",
    card: "failed",
  });
  expect(w.logs).toEqual([]);
  await w.cut(false);
  await w.tick();
  expect(w.agent.ran).toBe(1);
}, 30_000);

test("正接着做的时候断开，这一次又因为别的出了错：不重新排上", async () => {
  const w = await world();
  await runAsTenant(w.id, () =>
    database
      .update(computerWaits)
      .set({ status: "resuming" })
      .where(eq(computerWaits.id, w.waitId)),
  );
  await w.cut(true);
  await runAsTenant(w.id, () =>
    createComputerWaitStore(database, { graceMs: 0 }).retry(w.waitId),
  );
  expect(await w.row()).toBe("done");
});

/** 一开口就请本人到电脑前来的员工。`opens`：改成打开一个网页。`signsIn`：改成请他登录一个网站。 */
class AsksForHelp extends AbstractAgent {
  ran = 0;
  opens?: string;
  signsIn?: string;
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const toolCallId = `help-${runId}`;
    const [toolCallName, args] = this.signsIn
      ? ["computer_request_sign_in", { site: this.signsIn }]
      : this.opens
        ? ["computer_navigate", { url: this.opens }]
        : ["computer_request_help", { reason: "请登录" }];
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      {
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName,
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: JSON.stringify(args),
      },
      { type: EventType.TOOL_CALL_END, toolCallId },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

/** 测试里一轮的时限。别处没有这个毫秒数的计时器，`limitOnceAsked` 凭它认。 */
const TURN_LIMIT_MS = 199;

/**
 * 这一轮的时限到了，也等员工确实开口请人（`asked`）以后才算到：机器慢的时候，还没开口就到时，测的就不是等人了。
 * 答这一轮有没有定过时限，没定过就等于没拦住。
 */
function limitOnceAsked(asked: Promise<void>) {
  const real = globalThis.setTimeout;
  let limited = false;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...args: Parameters<typeof setTimeout>
  ) => {
    const [reached, ms] = args;
    if (ms !== TURN_LIMIT_MS) return real(...args);
    limited = true;
    spy.mockRestore();
    return real(() => void asked.then(() => reached()), ms);
  }) as typeof setTimeout);
  return () => {
    spy.mockRestore();
    return limited;
  };
}

/**
 * 正在工具里等本人到电脑前来的一轮。`timesOut`：等着他的时候，这一轮到了时限。`looked`：每看一次电脑叫一下，`parked`
 * 是这时等人的那一行写下了没有。`opens`：打开的网页要本人来过一道验证，`looked` 在打开的时候叫。`signIns`：改成请他
 * 登录一个网站。答这一轮和它写下的等人的行。
 */
async function askingForHelp(
  w: Awaited<ReturnType<typeof world>>,
  {
    maxMs,
    looked,
    timesOut,
    opens,
    signIns,
    initiator,
  }: {
    maxMs: number;
    looked?: (parked: boolean) => unknown;
    timesOut?: boolean;
    opens?: string;
    signIns?: ReturnType<typeof createSignInService>;
    initiator?: AuditInitiator;
  },
) {
  const handoff = { id: `help-${w.id}`, status: "waiting", reason: "请登录" };
  const waiting = Promise.withResolvers<void>();
  let parked = false;
  const open = w.store.open.bind(w.store);
  const store = {
    ...w.store,
    open: async (input: Parameters<typeof open>[0]) => {
      const wait = await open(input);
      parked = true;
      return wait;
    },
  };
  const agent = new AsksForHelp({ agentId: w.bot });
  if (opens) agent.opens = opens;
  if (signIns) agent.signsIn = SHOP;
  const threadId = `thread-help-${w.id}`;
  const turn = createTurnRunner({
    ...w.ports,
    ...(timesOut
      ? { workLimits: { turnTimeoutMs: TURN_LIMIT_MS, maxToolSegments: 30 } }
      : {}),
    buildAgentFor: async () => agent,
    toolsForTurn: async () =>
      createHeadlessComputerTools({
        gateway: {
          requestHelp: async () => ({ request: handoff }),
          control: async () => {
            waiting.resolve();
            await looked?.(parked);
            return { request: handoff };
          },
          cancelControl: async () => ({ request: handoff }),
          navigate: async () => {
            waiting.resolve();
            await looked?.(false);
            return {
              challenge: {
                kind: "captcha",
                requestId: handoff.id,
                reason: "请过一下验证",
              },
            };
          },
        } as never,
        seat: personSeat(w.id, w.bot),
        actor: { id: w.id, userId: w.id, initiator: { kind: "person" } },
        waits: { store, maxMs, pollMs: 10 },
        ...(signIns
          ? {
              signIn: {
                ...signIns,
                record: (...args: Parameters<typeof signIns.record>) => {
                  waiting.resolve();
                  return signIns.record(...args);
                },
              },
            }
          : {}),
      }),
  });
  const limited = timesOut ? limitOnceAsked(waiting.promise) : undefined;
  const ended = runAsTenant(w.id, () =>
    turn({
      ownerUserId: w.id,
      routineId: "help",
      agentId: w.bot,
      threadId,
      instruction: "登录商城，把订单提交了",
      ...(initiator ? { initiator } : {}),
    }),
  ).catch((error: unknown) => error);
  await Promise.race([waiting.promise, ended]);
  if (limited) expect(limited()).toBe(true);
  return {
    agent,
    threadId,
    ended,
    left: () =>
      runAsTenant(w.id, () =>
        database
          .select({ status: computerWaits.status })
          .from(computerWaits)
          .where(eq(computerWaits.threadId, threadId)),
      ),
  };
}

test("工具里正等着本人到电脑前来时断开：马上停，不留下以后会接着做的", async () => {
  const w = await world();
  const asking = await askingForHelp(w, { maxMs: 60_000 });
  const began = Date.now();
  await w.cut(true);
  expect(await asking.ended).toBeInstanceOf(AccountCutError);
  expect(Date.now() - began).toBeLessThan(10_000);
  expect(await asking.left()).toEqual([]);
  expect(asking.agent.ran).toBe(1);
}, 30_000);

test("工具里正等着本人到电脑前来时他自己点了停止：也马上停，不留下以后会接着做的", async () => {
  const w = await world();
  const asking = await askingForHelp(w, { maxMs: 60_000 });
  const began = Date.now();
  await runAsTenant(w.id, () => runner.stop({ threadId: asking.threadId }));
  expect(await asking.ended).toEqual({
    replyText: RUN_ENDED_EARLY,
    stopped: true,
  });
  expect(Date.now() - began).toBeLessThan(10_000);
  expect(await asking.left()).toEqual([]);
}, 30_000);

/** 只看这一轮自己写下的等人的行：`world` 里那一条先收掉。 */
async function worldWithoutWait() {
  const w = await world();
  await runAsTenant(w.id, () => w.store.finish(w.waitId));
  return w;
}
const toldTo = (id: string) =>
  told.filter(({ tenantId }) => tenantId === id).map(({ reason }) => reason);

test("工具里还等着本人，这一轮先到了时限：马上写下在等他，他随后交还就接着做，只做一次", async () => {
  const w = await worldWithoutWait();
  const asking = await askingForHelp(w, {
    maxMs: 60_000,
    timesOut: true,
  });
  // 停在等人，不是超时没做完。
  expect(await asking.ended).toBeInstanceOf(HeadlessToolSuspension);
  expect(await asking.left()).toEqual([{ status: "waiting" }]);
  w.handoff.id = `help-${w.id}`;
  w.handoff.status = "completed";
  await w.tick();
  await w.tick();
  expect(w.agent.ran).toBe(1);
  expect(await asking.left()).toEqual([{ status: "done" }]);
}, 30_000);

test("等本人时这一轮先到了时限、随后断开：到此为止，只说一声；恢复了、交还了、接管被打断都不接着做", async () => {
  for (const by of ["person", "routine"] as const) {
    const w = await worldWithoutWait();
    if (by === "routine") await firing(w, null, "xiongbao");
    const asking = await askingForHelp(w, {
      maxMs: 60_000,
      timesOut: true,
      ...(by === "routine"
        ? { initiator: { kind: "routine", id: `r-${w.id}` } }
        : {}),
    });
    await asking.ended;
    await w.cut(true);
    expect(await asking.left()).toEqual([{ status: "done" }]);
    expect(toldTo(w.id)).toEqual([QUEUED_CUT_REASON]);
    await w.cut(false);
    w.handoff.id = `help-${w.id}`;
    for (const status of ["completed", "interrupted"]) {
      w.handoff.status = status;
      await w.tick();
    }
    expect([by, w.agent.ran]).toEqual([by, 0]);
  }
}, 30_000);

test("凭原来的登录安排的例行任务，等本人时先到了时限再断开：照样等，交还以后接着做", async () => {
  const w = await worldWithoutWait();
  await firing(w, null, "own");
  const asking = await askingForHelp(w, {
    maxMs: 60_000,
    timesOut: true,
    initiator: { kind: "routine", id: `r-${w.id}` },
  });
  await asking.ended;
  await w.cut(true);
  expect(await asking.left()).toEqual([{ status: "waiting" }]);
  w.handoff.id = `help-${w.id}`;
  w.handoff.status = "completed";
  await w.tick();
  expect(w.agent.ran).toBe(1);
}, 30_000);

const SHOP = "https://shop.example.test";
/** 真的登录请求：表单交上去就算登录成功。 */
const signInsOf = (w: Awaited<ReturnType<typeof world>>) =>
  createSignInService({
    store: createPasswordStore(database),
    gateway: {
      seatFor: async () => personSeat(w.id, w.bot),
      signIn: async () => ({ submitted: true, url: `${SHOP}/home` }),
    } as never,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved: (request) => createSignInResumer(w.resumeDeps)(request),
  } as Parameters<typeof createSignInService>[0]);
const submitSignIn = (
  w: Awaited<ReturnType<typeof world>>,
  signIns: ReturnType<typeof createSignInService>,
  id: string,
) =>
  // 交表单的那个登录随断开删了，查不到是谁。
  withSignInFrame(
    async () => ({ userId: "", via: "unknown" as const }),
    () =>
      runAsTenant(w.id, () =>
        signIns.submit(
          w.id,
          id,
          {
            id: w.id,
            userId: w.id,
            initiator: { kind: "person" },
          } as never,
          { username: "u", password: "p-123456" },
        ),
      ),
  );
const signInRowOf = async (id: string) => {
  const [row] = await runAsTenant(id, () =>
    database
      .select()
      .from(signInRequests)
      .where(eq(signInRequests.ownerUserId, id)),
  );
  return row;
};

test("等本人登录网站时先到了时限：登录好了接着做；随后断开的，请求作废，不接着做", async () => {
  for (const cut of [false, true]) {
    const w = await worldWithoutWait();
    const signIns = signInsOf(w);
    const asking = await askingForHelp(w, {
      maxMs: 60_000,
      timesOut: true,
      signIns,
    });
    expect(await asking.ended).toBeInstanceOf(HeadlessToolSuspension);
    if (cut) await w.cut(true);
    const row = await signInRowOf(w.id);
    expect(row).toMatchObject(
      cut
        ? { status: "cancelled", outcome: QUEUED_CUT_REASON }
        : { status: "pending" },
    );
    await submitSignIn(w, signIns, row?.id as string).catch(() => {});
    expect([cut, w.agent.ran]).toEqual([cut, cut ? 0 : 1]);
  }
}, 30_000);

test("交还了电脑、登录好了网站，正在备员工时断开：不再开始，马上恢复了也一样", async () => {
  for (const by of ["交还", "登录"])
    for (const restored of [false, true]) {
      const w = await world();
      const held = Promise.withResolvers<void>();
      const began = Promise.withResolvers<void>();
      w.building.held = held.promise;
      w.building.began = began.resolve;
      let going: Promise<unknown>;
      if (by === "交还") {
        w.handoff.status = "completed";
        going = w.tick();
      } else {
        const signIns = signInsOf(w);
        const request = await runAsTenant(w.id, () =>
          signIns.request({
            ownerUserId: w.id,
            botId: w.bot,
            site: SHOP,
            actor: {
              id: w.id,
              userId: w.id,
              initiator: { kind: "person" },
            } as never,
            threadId: `thread-${w.id}`,
            toolCallId: "call-1",
            continuation: w.continuation as Record<string, unknown>,
          }),
        );
        going = submitSignIn(w, signIns, request.id).catch(() => {});
      }
      await began.promise;
      await w.cut(true);
      if (restored) await w.cut(false);
      held.resolve();
      await going;
      expect([by, restored, w.agent.ran]).toEqual([by, restored, 0]);
    }
}, 60_000);

test("凭原来的登录放在看板上的卡，领走以后停在电脑前等他时断开：照旧等着，交还以后接着做", async () => {
  const w = await world();
  const taskId = await runAsTenant(w.id, async () => {
    const id = await board.opened({
      tenantId: w.id,
      title: "提交订单",
      executorAgentId: w.bot,
      source: "routine",
      triggerSource: "board_claim",
      runRef: `board-card:${w.id}`,
    });
    await database.insert(boardCards).values({
      ownerUserId: w.id,
      title: "提交订单",
      role: "采购",
      status: "claimed",
      createdBy: w.id,
      claimedBy: w.bot,
      claimedAt: new Date(),
      taskId: id,
      signedInWith: "own",
    });
    return id;
  });
  await startedBy(w, { kind: "routine", id: `task-nudge:${taskId}` });
  await w.cut(true);
  expect(await w.row()).toBe("waiting");
  w.handoff.status = "completed";
  await w.tick();
  expect(w.agent.ran).toBe(1);
}, 30_000);

test("接着做的那一轮已经说完、还没记下结果时断开：照样记做完，不说它停下了", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "xiongbao",
  );
  const carryOn = w.resumeDeps.continueTurn;
  w.resumeDeps.continueTurn = async (input) => {
    const result = await carryOn(input);
    await w.cut(true);
    return result;
  };
  w.handoff.status = "completed";
  await w.tick();
  expect(await read()).toMatchObject({ status: "succeeded", error: null });
  expect(toldTo(w.id)).toEqual([]);
}, 30_000);

test("刚要停下来等本人的那一刻，他自己点了停止：记没做完，交还以后也不接着做", async () => {
  const w = await world();
  const threadId = `thread-help-${w.id}`;
  const stop = () => runAsTenant(w.id, () => runner.stop({ threadId }));
  const wrote = await askingForHelp(w, {
    maxMs: 0,
    looked: (parked) => (parked ? stop() : undefined),
  });
  expect(await wrote.ended).toEqual({
    replyText: RUN_ENDED_EARLY,
    stopped: true,
  });
  expect(await wrote.left()).toEqual([{ status: "done" }]);
  // 打开的网页要他来过验证，还在打开时就停了。
  const opened = await askingForHelp(w, {
    maxMs: 0,
    opens: "https://shop.example.test",
    looked: stop,
  });
  expect(await opened.ended).toEqual({
    replyText: RUN_ENDED_EARLY,
    stopped: true,
  });
}, 30_000);

test("打开的网页要本人来过验证，还在打开时断开：说断开了，不说在等本人", async () => {
  const w = await world();
  const asking = await askingForHelp(w, {
    maxMs: 0,
    opens: "https://shop.example.test",
    looked: () => w.cut(true),
  });
  expect(await asking.ended).toBeInstanceOf(AccountCutError);
}, 30_000);

test("等人的那一行刚写下、这一轮还在收尾时断开：说断开了，不说在等本人", async () => {
  const w = await world();
  let cut = false;
  const asking = await askingForHelp(w, {
    maxMs: 0,
    looked: async (parked) => {
      if (!parked || cut) return;
      cut = true;
      await w.cut(true);
    },
  });
  expect(await asking.ended).toBeInstanceOf(AccountCutError);
  expect(cut).toBe(true);
  expect(await asking.left()).toEqual([{ status: "done" }]);
}, 30_000);

test("请人登录网站时断开：请求作废，说明原因；以后过期、打开看一眼都不接着做", async () => {
  const w = await world();
  const signIns = createSignInService({
    store: createPasswordStore(database),
    gateway: {} as never,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved: (request) => createSignInResumer(w.resumeDeps)(request),
  } as Parameters<typeof createSignInService>[0]);
  const ask = (continuation?: Record<string, unknown>) =>
    runAsTenant(w.id, () =>
      signIns.request({
        ownerUserId: w.id,
        botId: w.bot,
        site: "https://shop.example.test",
        actor: {
          id: w.id,
          userId: w.id,
          initiator: { kind: "person" },
        } as never,
        threadId: `thread-${w.id}`,
        toolCallId: "call-1",
        ...(continuation ? { continuation } : {}),
      }),
    );
  const request = await ask(w.continuation as Record<string, unknown>);
  // 网页上正开着的对话要的，没有挂着一轮，不动它。
  const open = await ask();
  const read = await firing(
    w,
    { kind: "computer_sign_in", signInRequestId: request.id },
    "xiongbao",
  );
  await w.cut(true);
  expect(await settled(read)).toEqual(CUT);
  expect(told.map(({ id }) => id)).toContain(request.id);
  expect(told.map(({ id }) => id)).not.toContain(open.id);
  await runAsTenant(w.id, () =>
    database
      .update(signInRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(signInRequests.id, request.id)),
  );
  const seen = await withSignInFrame(
    async () => ({ userId: w.id, via: "own" as const }),
    () => runAsTenant(w.id, () => signIns.get(w.id, request.id)),
  );
  expect(seen).toMatchObject({
    status: "cancelled",
    outcome: QUEUED_CUT_REASON,
  });
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("例行任务接着做到一半，本人点了停止：那一次记没做完，不再来一次", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "own",
  );
  w.handoff.status = "completed";
  const said = w.agent.half();
  const ticking = w.tick();
  await said;
  await runAsTenant(w.id, () => runner.stop({ threadId: `thread-${w.id}` }));
  await ticking;
  expect(await read()).toMatchObject({
    status: "failed",
    error: RUN_ENDED_EARLY,
  });
  await w.tick();
  expect(w.agent.ran).toBe(1);
}, 30_000);

test("例行任务接着做时又要他到电脑前：那一次改成等新的，不记做完", async () => {
  const w = await world();
  const read = await firing(
    w,
    { kind: "computer_handoff", waitId: w.waitId },
    "own",
  );
  w.resumeDeps.continueTurn = async () => {
    throw new HeadlessToolSuspension("还要你点一下付款", {
      kind: "computer_handoff",
      waitId: "wait-2",
    });
  };
  w.handoff.status = "completed";
  await w.tick();
  expect(await read()).toMatchObject({
    status: "waiting",
    error: "还要你点一下付款",
  });
}, 30_000);

test.each([
  ["半个表情", "快递到了\ud83d"],
  ["空字符", "日志\u0000结束"],
])(
  "停在这里的那段对话里有%s：断开照样做成，那一轮也到此为止",
  async (_, content) => {
    const w = await world();
    // 他还有一次凭原来的登录安排的自动任务停着：断开时要认出哪些是它的。
    await automated(w, "own");
    await startedBy(w, { kind: "person" }, content);
    await w.cut(true);
    expect(await w.link()).toBe(true);
    expect(await w.row()).toBe("done");
  },
  30_000,
);

/** 停在这里的一轮，是这几样叫起来的：都不在自己身上记着在等哪一条，只有续跑里记着是谁。 */
const kinds = {
  跟进: async ({ id, bot }, signedInWith) => {
    const key = `wake:${id}`;
    await database.insert(workItems).values({
      kind: WAKE_UP_KIND,
      key,
      finishedAt: new Date(),
      payload: { ownerUserId: id, agentId: bot, signedInWith },
    });
    return `${FOLLOW_UP_PREFIX}${key}`;
  },
  心跳: async ({ id, bot }, signedInWith) => {
    await database
      .update(agents)
      .set({ configuration: { [HEARTBEAT_KEY]: { signedInWith } } })
      .where(eq(agents.id, bot));
    const [run] = await database
      .insert(heartbeatRuns)
      .values({ ownerUserId: id, agentId: bot, scheduledFor: new Date() })
      .returning({ id: heartbeatRuns.id });
    return `${HEARTBEAT_PREFIX}${run?.id}`;
  },
  流程的一步: async ({ id }, signedInWith) => {
    const [group] = await database
      .insert(wakerGroups)
      .values({ name: id, ownerUserId: id } as never)
      .returning({ id: wakerGroups.id });
    const [run] = await database
      .insert(groupTaskRuns)
      .values({ groupId: group?.id as string, steps: [], signedInWith })
      .returning({ id: groupTaskRuns.id });
    return `${GROUP_RUN_PREFIX}${run?.id}`;
  },
} satisfies Record<
  string,
  (
    w: { id: string; bot: string },
    signedInWith: "own" | "xiongbao",
  ) => Promise<string>
>;

test.each(Object.keys(kinds) as (keyof typeof kinds)[])(
  "%s停在这里时断开：凭原来的登录安排的照旧等着，交还以后接着做；熊宝安排的到此为止",
  async (kind) => {
    for (const via of ["own", "xiongbao"] as const) {
      const w = await world();
      const initiator = await runAsTenant(w.id, () => kinds[kind](w, via));
      await startedBy(w, { kind: "routine", id: initiator });
      await w.cut(true);
      w.handoff.status = "completed";
      await w.tick();
      expect([via, w.agent.ran]).toEqual([via, via === "own" ? 1 : 0]);
    }
  },
  30_000,
);

/** 群组流程停在请本人到电脑前的那一步。 */
async function parkedCrew(
  w: Awaited<ReturnType<typeof world>>,
  signedInWith: "own" | "xiongbao",
) {
  const step = (id: string, state: "awaiting_action" | "pending") => ({
    id,
    agentId: w.bot,
    instruction: id,
    state,
    // 等本人的就是这一步的那一轮。
    ...(state === "pending" ? {} : { runRef: `run-${w.id}` }),
  });
  const runId = await runAsTenant(w.id, async () => {
    const [group] = await database
      .insert(wakerGroups)
      .values({ name: w.id, ownerUserId: w.id } as never)
      .returning({ id: wakerGroups.id });
    const [run] = await database
      .insert(groupTaskRuns)
      .values({
        groupId: group?.id as string,
        status: "awaiting_action",
        steps: [step("登录", "awaiting_action"), step("下单", "pending")],
        signedInWith,
      })
      .returning({ id: groupTaskRuns.id });
    return run?.id as string;
  });
  await startedBy(w, { kind: "routine", id: `${GROUP_RUN_PREFIX}${runId}` });
  const row = () =>
    runAsTenant(w.id, async () => {
      const [run] = await database
        .select()
        .from(groupTaskRuns)
        .where(eq(groupTaskRuns.id, runId));
      return run;
    });
  return { runId, row };
}

test.each([
  ["xiongbao", FLOW_WAIT_CUT_REASON],
  ["own", undefined],
] as const)(
  "群组流程停在这里时断开，凭 %s 安排的：照样停着；员工不会再回来做的，写在那一步上，别的步骤不写",
  async (via, reason) => {
    const w = await world();
    const crew = await parkedCrew(w, via);
    await w.cut(true);
    const run = await crew.row();
    expect(run?.status).toBe("awaiting_action");
    expect(run?.steps.map(({ state, error }) => [state, error])).toEqual([
      ["awaiting_action", reason],
      ["pending", undefined],
    ]);
  },
  30_000,
);

test("本人已经点了「我处理完了」，流程停在下一步上，这时断开：不写到下一步上", async () => {
  const w = await world();
  const crew = await parkedCrew(w, "xiongbao");
  const steps = (await crew.row())?.steps.map((step) => ({
    ...step,
    state: step.state === "pending" ? "awaiting_action" : "done",
  })) as (typeof groupTaskRuns.$inferSelect)["steps"];
  await runAsTenant(w.id, () =>
    database
      .update(groupTaskRuns)
      .set({ cursor: 1, steps })
      .where(eq(groupTaskRuns.id, crew.runId)),
  );
  await w.cut(true);
  expect((await crew.row())?.steps).toEqual(steps);
}, 30_000);

test("群组流程停在这里，本人已经中止了：他后来再交还电脑、取消，员工都不接着做，也不再来一次", async () => {
  for (const status of ["completed", "cancelled"]) {
    const w = await world();
    const crew = await parkedCrew(w, "own");
    await runAsTenant(w.id, () =>
      database
        .update(groupTaskRuns)
        .set({ status: "aborted" })
        .where(eq(groupTaskRuns.id, crew.runId)),
    );
    w.handoff.status = status;
    await w.tick();
    expect([status, w.agent.ran, await w.row()]).toEqual([status, 0, "done"]);
    expect(w.logs).toEqual([]);
  }
}, 30_000);

test.each([
  ["先等过一次批准，记着的还是那一次", { kind: "approval", approvalId: "a-1" }],
  ["刚停下来，还没记在等什么", null],
])(
  "凭原来的登录安排的例行任务%s：断开时照旧等着，交还以后接着做",
  async (_, waiting) => {
    const w = await world();
    await firing(w, waiting, "own");
    await w.cut(true);
    expect(await w.row()).toBe("waiting");
    w.handoff.status = "completed";
    await w.tick();
    expect(w.agent.ran).toBe(1);
  },
  30_000,
);

test("巡查领走了、正在读电脑的时候断开：不再开始，恢复了也一样", async () => {
  for (const restored of [false, true]) {
    const w = await world();
    w.handoff.status = "completed";
    const held = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    w.reading.held = held.promise;
    w.reading.began = began.resolve;
    const ticking = w.tick();
    await began.promise;
    await w.cut(true);
    if (restored) await w.cut(false);
    held.resolve();
    await ticking;
    expect(w.agent.ran).toBe(0);
    expect(await w.row()).toBe("done");
  }
}, 30_000);

test("断开时那段对话正说着别的：等它说完再说；一直插不上就算了，不会没完没了", async () => {
  let asked = 0;
  await sayWhenFree(async () => ++asked === 3, { everyMs: 1 });
  expect(asked).toBe(3);
  await expect(
    sayWhenFree(async () => false, { everyMs: 1, forMs: 5 }),
  ).rejects.toThrow("conversation_busy");
});
