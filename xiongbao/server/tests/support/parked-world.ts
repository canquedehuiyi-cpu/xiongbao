/** 停在电脑前等本人的一轮，整个人停用又恢复。真的：数据库、停用和恢复、等人的表和巡查、续跑、对话运行器、看板。 */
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
import { EMPTY, Observable, of } from "rxjs";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../../src/agents/lifecycle";
import { takeBackUndone } from "../../src/approvals/reopen";
import type { AuditInitiator } from "../../src/audit";
import type { EndedWait } from "../../src/computer/account-cut";
import { personSeat } from "../../src/computer/computer-key";
import { createHeadlessComputerTools } from "../../src/computer/headless-tools";
import { configureTurnArtifacts } from "../../src/computer/turn-artifacts";
import {
  createComputerWaitStore,
  createComputerWaitSweep,
} from "../../src/computer/waits";
import { createDatabase } from "../../src/db/client";
import {
  agents,
  channels,
  computerWaits,
  intelligenceChannelMappings,
  revokedAccess,
  routineRuns,
  routines,
  signInRequests,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../../src/db/schema";
import {
  createSignInResumer,
  createWaitResumer,
} from "../../src/passwords/resume";
import { createSignInService } from "../../src/passwords/service";
import { createPasswordStore } from "../../src/passwords/store";
import { restoreTenant, suspendTenant } from "../../src/platform/store";
import { createTurnRunner } from "../../src/routines/run-turn";
import { createTaskProjector } from "../../src/tasks/projector";
import { accessLost } from "../../src/tenant/access";
import { asPlatform, runAsTenant } from "../../src/tenant/context";
import { withSignInFrame } from "../../src/tenant/sign-in-frame";
import { PostgresAgentRunner } from "../../src/threads/postgres-runner";
import type { AccountClient } from "../../src/xiongbao-account/client";
import { accountEmail } from "../../src/xiongbao-account/identity";
import { createAccountService } from "../../src/xiongbao-account/service";
import {
  configureSignIn,
  pauseAccountWork,
} from "../../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./database";
import { slowlyAsked } from "./slowly-asked";

export const database = createDatabase(testDatabaseUrl(), TEST_POOL);
export const board = createTaskProjector(database);
/** 说完时问的，要它答得比停用还晚的时候用。 */
export const lastWords = slowlyAsked(database);
export const runner = new PostgresAgentRunner(lastWords.database, board);
const disabled = new Map<string, boolean>();
export const told: (EndedWait & { reason: string })[] = [];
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
  pauseWork: (userId: string) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
  takeBackUndone: (transaction: never, userId: string) =>
    takeBackUndone(transaction, userId, board, async (wait, reason) => {
      told.push({ ...wait, reason });
    }),
  onDisabled: async (userId: string) => {
    await runner.stopTenant(userId, { keepOwn: false });
  },
} as unknown as Parameters<typeof createAccountService>[0]);
const made: string[] = [];

export const setUp = () => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
};
export const tearDown = async () => {
  resetBotLifecycleForTests();
  configureSignIn({});
  await asPlatform(async () => {
    await database
      .delete(computerWaits)
      .where(inArray(computerWaits.ownerUserId, made));
    await database.delete(workItems).where(inArray(workItems.tenantId, made));
    await database.delete(tasks).where(inArray(tasks.tenantId, made));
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
  // Left open: the files that use this world share one process on a CI shard, and this one pool with it.
};

/** 接着做的员工：说一句话就完。 */
export class Speaks extends AbstractAgent {
  ran = 0;
  /** 说了一半停在那里。 */
  held?: { said: () => void; go: Promise<void> };
  release?: () => void;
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

/** 有电脑的员工，一口气说完，经过员工自己的那些中间件：收尾以前还要列这一轮留下的文件。 */
export class SaysAll extends AbstractAgent {
  ran = 0;
  override abortRun = () => {};
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const messageId = `reply-${runId}`;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "订单都提交了",
      },
      { type: EventType.TEXT_MESSAGE_END, messageId },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ) as Observable<BaseEvent>;
  }
}

/** 带着电脑的员工手上的一样工具：有了它，收尾以前才列这一轮留下的文件。 */
export const COMPUTER = {
  definition: { name: "computer", description: "", parameters: {} },
  execute: async () => "",
} as never;

/** 说完以后列这一轮留下的文件，停在这里，放开（`release`）才收尾。 */
export function listingFiles() {
  const listing = Promise.withResolvers<void>();
  const listed = Promise.withResolvers<void>();
  const seat = { key: { kind: "bot", id: "seat" } } as never;
  configureTurnArtifacts({
    gateway: {
      markTurn: async () => undefined as never,
      turnChanges: async () => {
        listing.resolve();
        await listed.promise;
        return null as never;
      },
    },
    seatOf: async () => seat,
  });
  return {
    listing: listing.promise,
    release: () => {
      listed.resolve();
    },
  };
}

/** 说到一半停在那里，`goOn` 以后才说完，经过员工自己的那些中间件。 */
export class SaysHalf extends SaysAll {
  private readonly at = Promise.withResolvers<void>();
  private readonly go = Promise.withResolvers<void>();
  half = this.at.promise;
  goOn = () => this.go.resolve();
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const messageId = `reply-${runId}`;
    const says = (delta: string) => ({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta,
    });
    return new Observable<BaseEvent>((out) => {
      const say = (...events: object[]) => {
        for (const event of events) out.next(event as BaseEvent);
      };
      say(
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
        says("订单"),
      );
      this.at.resolve();
      void this.go.promise.then(() => {
        say(
          says("都提交了"),
          { type: EventType.TEXT_MESSAGE_END, messageId },
          { type: EventType.RUN_FINISHED, threadId, runId },
        );
        out.complete();
      });
    });
  }
}

/** 这个人和员工的对话登记过：接着做的回答写得进去。 */
export const talks = (w: World) =>
  runAsTenant(w.id, async () => {
    await database
      .insert(channels)
      .values({ id: `c-${w.id}`, name: "对话", description: "" } as never);
    await database.insert(intelligenceChannelMappings).values({
      userId: w.id,
      channelId: `c-${w.id}`,
      threadId: `thread-${w.id}`,
    } as never);
  });

export const SHOP = "https://shop.example.test";
/** 一开口就请本人到电脑前来（或请他登录一个网站）的员工。 */
export class AsksForHelp extends AbstractAgent {
  ran = 0;
  signsIn?: string;
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const toolCallId = `help-${runId}`;
    const [toolCallName, args] = this.signsIn
      ? ["computer_request_sign_in", { site: this.signsIn }]
      : ["computer_request_help", { reason: "请登录" }];
    return of(
      { type: EventType.RUN_STARTED, threadId, runId },
      { type: EventType.TOOL_CALL_START, toolCallId, toolCallName },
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

/** `mail`：只有邮箱。`bound`：邮箱，又绑着熊宝账号。`bear`：只有熊宝账号。 */
export async function world(kind: "mail" | "bound" | "bear" = "mail") {
  const id = `rv1-${randomUUID()}`;
  const bot = `${id}-bot`;
  const accountId = randomUUID();
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email: kind === "bear" ? accountEmail(accountId) : `${id}@example.test`,
    }),
  );
  await runAsTenant(id, async () => {
    if (kind !== "mail")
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
  const handoff = { id: `help-${id}`, status: "waiting", reason: "请登录" };
  const reading: { began?: () => void; held?: Promise<void> } = {};
  const building: { began?: () => void; held?: Promise<void> } = {};
  const store = createComputerWaitStore(database, { graceMs: 0 });
  const agent: { current: AbstractAgent & { ran: number } } = {
    current: new Speaks({ agentId: bot }),
  };
  const ports = {
    // 真的进门检查（agents/turn-admission.ts）：不传 admission。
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
  const tools: { current: never[] } = { current: [] };
  const turn = createTurnRunner({
    ...ports,
    buildAgentFor: async () => {
      building.began?.();
      await building.held;
      return agent.current;
    },
    toolsForTurn: async () => tools.current,
  });
  const replies: string[] = [];
  const recorded: { text: string; messageId: string }[] = [];
  const logs: unknown[] = [];
  const resumeDeps: Parameters<typeof createWaitResumer>[0] = {
    database,
    resumeResponsibility: async () => undefined,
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
    recordReply: async ({ text, messageId }) => {
      recorded.push({ text, messageId });
    },
    board,
  };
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
      control: async () => ({ request: { ...handoff } }),
      snapshot: async () => {
        reading.began?.();
        await reading.held;
        return { snapshotId: 1, elements: [] };
      },
    } as never,
    resume: (record, content) =>
      createWaitResumer(resumeDeps)({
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
    kind,
    ports,
    store,
    resumeDeps,
    agent,
    tools,
    replies,
    recorded,
    logs,
    handoff,
    reading,
    building,
    ran: () => agent.current.ran,
    tick: async () => void (await Promise.all(await sweep.tick())),
    /** 管理员停用、恢复：平台控制台那两个按钮走的。 */
    ban: () => suspendTenant(database, id, { id: "boss" }),
    back: () => restoreTenant(database, id),
    /** 熊宝账号停用、恢复。 */
    bear: async (stop: boolean) => {
      disabled.set(accountId, stop);
      await service.check(accountId);
    },
    waits: () =>
      runAsTenant(id, () =>
        database
          .select({
            id: computerWaits.id,
            status: computerWaits.status,
            continuation: computerWaits.continuation,
          })
          .from(computerWaits)
          .where(eq(computerWaits.ownerUserId, id)),
      ),
    cards: () =>
      runAsTenant(id, () =>
        database
          .select({ status: tasks.status, why: tasks.lastError })
          .from(tasks)
          .where(eq(tasks.tenantId, id)),
      ),
    signIn: async () => {
      const [row] = await runAsTenant(id, () =>
        database
          .select()
          .from(signInRequests)
          .where(eq(signInRequests.ownerUserId, id)),
      );
      return row;
    },
  };
}
export type World = Awaited<ReturnType<typeof world>>;

/** 正在工具里等本人的一轮。`looked`：每看一次电脑叫一下，`parked` 是这时等人的那一行写下了没有。 */
export async function asking(
  w: World,
  {
    maxMs,
    looked,
    turnTimeoutMs,
    abortGraceMs,
    signIns,
    initiator,
    cardOwnedByCaller,
    runRef,
    parkedAt,
  }: {
    maxMs: number;
    looked?: (parked: boolean) => unknown;
    turnTimeoutMs?: number;
    abortGraceMs?: number;
    signIns?: ReturnType<typeof createSignInService>;
    initiator?: AuditInitiator;
    cardOwnedByCaller?: boolean;
    runRef?: string;
    parkedAt?: () => unknown;
  },
) {
  const waiting = Promise.withResolvers<void>();
  let parked = false;
  const open = w.store.open.bind(w.store);
  const store = {
    ...w.store,
    open: async (input: Parameters<typeof open>[0]) => {
      const wait = await open(input);
      parked = true;
      await parkedAt?.();
      return wait;
    },
  };
  const agent = new AsksForHelp({ agentId: w.bot });
  if (signIns) agent.signsIn = SHOP;
  const threadId = `thread-${w.id}`;
  const turn = createTurnRunner({
    ...w.ports,
    ...(abortGraceMs === undefined ? {} : { abortGraceMs }),
    ...(turnTimeoutMs
      ? { workLimits: { turnTimeoutMs, maxToolSegments: 30 } }
      : {}),
    buildAgentFor: async () => agent,
    toolsForTurn: async () =>
      createHeadlessComputerTools({
        gateway: {
          requestHelp: async () => ({ request: { ...w.handoff } }),
          control: async () => {
            waiting.resolve();
            await looked?.(parked);
            return { request: { ...w.handoff } };
          },
          cancelControl: async () => ({ request: { ...w.handoff } }),
        } as never,
        seat: personSeat(w.id, w.bot),
        actor: { id: w.id, userId: w.id, initiator: { kind: "person" } },
        waits: { store, maxMs, pollMs: 10 },
        ...(signIns ? { signIn: signIns } : {}),
      }),
  });
  const start = () =>
    turn({
      ownerUserId: w.id,
      routineId: "help",
      agentId: w.bot,
      threadId,
      instruction: "登录商城，把订单提交了",
      ...(initiator ? { initiator } : {}),
      ...(cardOwnedByCaller ? { cardOwnedByCaller } : {}),
      ...(runRef ? { runRef } : {}),
    });
  return { agent, threadId, waiting: waiting.promise, turn, start };
}

/** 一次例行任务，凭 `via` 安排的；`waiting` 是它记着在等什么。 */
export async function firing(
  w: World,
  waiting: Record<string, unknown> | null,
  via: "own" | "xiongbao" = "own",
) {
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
      signedInWith: via,
    });
    await database.insert(routineRuns).values({
      id: runId,
      routineId,
      status: waiting ? "waiting" : null,
      waiting,
    });
  });
  await board.opened({
    tenantId: w.id,
    title: "提交订单",
    executorAgentId: w.bot,
    source: "routine",
    runRef: runId,
  });
  if (waiting) await board.finished({ tenantId: w.id, runRef: runId });
  const read = () =>
    runAsTenant(w.id, async () => {
      const [run] = await database
        .select({ status: routineRuns.status, error: routineRuns.error })
        .from(routineRuns)
        .where(eq(routineRuns.id, runId));
      const [card] = await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.runRef, runId));
      return { ...run, card: card?.status, why: card?.why };
    });
  return { routineId, runId, read };
}

/** 停在电脑前等本人的一条：和工具里写下的一样。 */
export async function parkedWait(
  w: World,
  more: { initiator?: AuditInitiator; cardRef?: string; runId?: string } = {},
) {
  const wait = await runAsTenant(w.id, () =>
    w.store.open({
      ownerUserId: w.id,
      botId: w.bot,
      kind: "help",
      requestId: w.handoff.id,
      label: "请登录",
      toolCallId: "call-1",
      threadId: `thread-${w.id}`,
      continuation: snapshotOf(w, more),
    }),
  );
  if (!wait) throw new Error("没有记下来");
  return wait;
}
export const snapshotOf = (
  w: World,
  more: { initiator?: AuditInitiator; cardRef?: string; runId?: string } = {},
) => ({
  runId: more.runId ?? `run-${w.id}`,
  threadId: `thread-${w.id}`,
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
  context: [],
  forwardedProps: {},
  initiator: more.initiator ?? { kind: "person" as const },
  ...(more.cardRef ? { cardRef: more.cardRef } : {}),
});

/** 真的登录请求：表单交上去就算登录成功。`onResolved`：登录好了以后怎么接着做，没给就当场接着做。 */
export const signInsOf = (
  w: World,
  onResolved: Parameters<typeof createSignInService>[0]["onResolved"] = (
    request,
  ) => createSignInResumer(w.resumeDeps)(request),
) =>
  createSignInService({
    store: createPasswordStore(database),
    gateway: {
      seatFor: async () => personSeat(w.id, w.bot),
      signIn: async () => ({ submitted: true, url: `${SHOP}/home` }),
    } as never,
    encryptionKey: Buffer.alloc(32, 7).toString("base64"),
    onResolved,
  } as Parameters<typeof createSignInService>[0]);
/** 本人在网页上，用原来的登录把表单交上去。 */
export const submitSignIn = (
  w: World,
  signIns: ReturnType<typeof createSignInService>,
  id: string,
) =>
  withSignInFrame(
    async () => ({ userId: w.id, via: "own" as const }),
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
/** 等看板写完那几下（不等人的写）。 */
export const until = async <T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  ms = 3_000,
): Promise<T> => {
  const end = Date.now() + ms;
  let value = await read();
  while (!ok(value) && Date.now() < end) {
    await Bun.sleep(20);
    value = await read();
  }
  return value;
};
