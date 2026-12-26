/**
 * 只断开熊宝账号时，停在「需要你到电脑上来一下」或「请登录网站」的那一轮，以后不会自己接着做。
 * 真的：数据库、熊宝账号服务、断开时的收回、等人的那张表和它的巡查、接着做的那条路、对话运行器。假的：电脑和模型。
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
import { eq, inArray } from "drizzle-orm";
import { EMPTY } from "rxjs";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { takeBackUndone } from "../src/approvals/reopen";
import { parseApprovalContinuation } from "../src/approvals/types";
import { personSeat } from "../src/computer/computer-key";
import {
  createComputerWaitStore,
  createComputerWaitSweep,
} from "../src/computer/waits";
import { createDatabase } from "../src/db/client";
import {
  agents,
  computerWaits,
  routineRuns,
  routines,
  signInRequests,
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
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const runner = new PostgresAgentRunner(database);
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
  await asPlatform(() => database.delete(users).where(inArray(users.id, made)));
  await database.$client.end({ timeout: 5 });
});

/** 叫一次就说一句话的员工。 */
class Speaks extends AbstractAgent {
  ran = 0;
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
    emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    this.messages = [
      ...this.messages,
      { id: messageId, role: "assistant", content: "我接着把订单提交了" },
    ] as typeof this.messages;
    emit({ type: EventType.RUN_FINISHED, threadId, runId });
    return { result: undefined, newMessages: [] };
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
  if (!wait) throw new Error("没有记下这次等待");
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

test("本人接管着没交还，断开；电脑停过，接管被打断：员工不自己接着做", async () => {
  const w = await world();
  w.handoff.status = "taken";
  await w.tick();
  await w.cut(true);
  await w.tick();
  expect(w.agent.ran).toBe(0);
  w.handoff.status = "interrupted";
  await w.tick();
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("熊宝安排的定时任务停在这里，断开后已经暂停：那一次也不接着做", async () => {
  const w = await world();
  const routineId = `r-${w.id}`;
  const runId = `rr-${w.id}`;
  await runAsTenant(w.id, async () => {
    await database.insert(routines).values({
      id: routineId,
      ownerUserId: w.id,
      agentId: w.bot,
      channelId: `c-${w.id}`,
      instruction: "每天去商城提交订单",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 3_600_000),
      signedInWith: "xiongbao",
    });
    await database.insert(routineRuns).values({
      id: runId,
      routineId,
      status: "waiting",
      waiting: { kind: "computer_handoff", waitId: w.waitId },
    });
  });
  w.handoff.status = "taken";
  await w.cut(true);
  const read = () =>
    runAsTenant(w.id, async () => {
      const [routine] = await database
        .select({ enabled: routines.enabled, paused: routines.accountPausedAt })
        .from(routines)
        .where(eq(routines.id, routineId));
      const [run] = await database
        .select({ status: routineRuns.status })
        .from(routineRuns)
        .where(eq(routineRuns.id, runId));
      return { ...routine, run: run?.status };
    });
  w.handoff.status = "interrupted";
  await w.tick();
  expect(w.agent.ran).toBe(0);
  const after = await read();
  expect(after.paused).toBeInstanceOf(Date);
  expect(after.run).toBe("failed");
}, 30_000);

test("请人登录网站：断开以后过期，本人用原来的登录打开看一眼，也不接着做", async () => {
  const w = await world();
  const store = createPasswordStore(database);
  const service_ = createSignInService({
    store,
    gateway: {} as never,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved: (request) => createSignInResumer(w.resumeDeps)(request),
  } as Parameters<typeof createSignInService>[0]);
  const request = await runAsTenant(w.id, () =>
    service_.request({
      ownerUserId: w.id,
      botId: w.bot,
      site: "https://shop.example.test",
      actor: { id: w.id, userId: w.id, initiator: { kind: "person" } } as never,
      threadId: `thread-${w.id}`,
      toolCallId: "call-1",
      continuation: w.continuation as Record<string, unknown>,
    }),
  );
  await w.cut(true);
  await runAsTenant(w.id, () =>
    database
      .update(signInRequests)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(signInRequests.id, request.id)),
  );
  await w.tick();
  expect(w.agent.ran).toBe(0);
  await withSignInFrame(
    async () => ({ userId: w.id, via: "own" as const }),
    () => runAsTenant(w.id, () => service_.get(w.id, request.id)),
  );
  expect(w.agent.ran).toBe(0);
}, 30_000);

test("熊宝账号恢复以后，再交还电脑也不接着做", async () => {
  const w = await world();
  w.handoff.status = "taken";
  await w.cut(true);
  await w.tick();
  await w.cut(false);
  await w.tick();
  expect(w.agent.ran).toBe(0);
  w.handoff.status = "completed";
  await w.tick();
  expect(w.agent.ran).toBe(0);
}, 30_000);
