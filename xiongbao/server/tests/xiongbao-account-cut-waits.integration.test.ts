/**
 * 只断开熊宝账号时，停在「需要你到电脑上来一下」或「请登录网站」的那一轮到此为止，以后不会自己接着做；凭原来的登录
 * 安排的例行任务照旧等着他。真的：数据库、熊宝账号服务、断开时的收回、等人的那张表和它的巡查、接着做的那条路、对话
 * 运行器。假的：电脑和模型。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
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
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { eq, inArray } from "drizzle-orm";
import { EMPTY } from "rxjs";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { takeBackUndone } from "../src/approvals/reopen";
import { parseApprovalContinuation } from "../src/approvals/types";
import { automationFiringInitiator } from "../src/automations/waker-executor";
import type { EndedWait } from "../src/computer/account-cut";
import { personSeat } from "../src/computer/computer-key";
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
  computerWaits,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
  tasks,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  createSignInResumer,
  createWaitResumer,
} from "../src/passwords/resume";
import { createSignInService } from "../src/passwords/service";
import { createPasswordStore } from "../src/passwords/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { createTaskProjector } from "../src/tasks/projector";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { withSignInFrame } from "../src/tenant/sign-in-frame";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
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
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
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
    for (const table of [automationFirings, automationTriggers, automations])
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

async function world() {
  const id = `xbw-${randomUUID()}`;
  const bot = `${id}-bot`;
  const accountId = randomUUID();
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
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
  const agent = new Speaks({ agentId: bot });
  const turn = createTurnRunner({
    admission: async ({ signal }) => signal ?? new AbortController().signal,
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
    buildAgentFor: async () => agent,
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
      snapshot: async () => ({ snapshotId: 1, elements: [] }),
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
    resumeDeps,
    agent,
    replies,
    logs,
    handoff,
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

/** 断开以前停在这里的一次例行任务，凭 `via` 安排的。 */
async function firing(
  { id, bot }: { id: string; bot: string },
  waiting: Record<string, unknown>,
  via: "own" | "xiongbao",
) {
  const routineId = `r-${id}`;
  const runId = `rr-${id}`;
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
    await database
      .insert(routineRuns)
      .values({ id: runId, routineId, status: "waiting", waiting });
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
    const id = fired?.id as string;
    await database
      .update(computerWaits)
      .set({
        continuation: {
          ...(w.continuation as Record<string, unknown>),
          initiator: automationFiringInitiator(id),
        } as never,
      })
      .where(eq(computerWaits.id, w.waitId));
    return id;
  });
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
