/**
 * 一轮说到一半被停下：停用、断开、取消、到时。停下以后要说没做完，不能把说了一半的话当成答案交回去、记成做完了；
 * 真正说完以后才停的，照实记做完。
 *
 * 真的：数据库、对话运行器、无人值守的一轮、转交、看板、账号服务。假的：模型，和账号服务问的那一头。开工前后的那个检查
 * （`agents/lifecycle.ts`）没有看着这些轮次，所以停下它们的总是对话运行器自己。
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
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import {
  type HeadlessTool,
  HeadlessToolsMiddleware,
  stopSignal,
} from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray } from "drizzle-orm";
import { EMPTY, Observable, of } from "rxjs";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import {
  createApprovalQuestions,
  withQuestionParking,
} from "../src/approvals/questions";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  revokedAccess,
  taskEvents,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { DELIVER_TASK } from "../src/tasks/delivery-tools";
import { createTaskProjector } from "../src/tasks/projector";
import { createTaskRunner } from "../src/tasks/runner";
import { STOPPED_BY_PERSON } from "../src/tasks/state";
import { createTaskTurn } from "../src/tasks/turn";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { FLUSH_EVERY_MS } from "../src/threads/run-event-writer";
import { turnForCard } from "../src/threads/unattended-card";
import { accountEmail } from "../src/xiongbao-account/identity";
import { createAccountService } from "../src/xiongbao-account/service";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { slowlyAsked } from "./support/slowly-asked";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createPeopleStore(database, []);
const plainBoard = createTaskProjector(database);
const questions = createApprovalQuestions(database, async () => {}, plainBoard);
const board = withQuestionParking(plainBoard, questions);
const made: { id: string; email: string }[] = [];
/** 跑着的每一轮隔一会儿要做的那一下（`FLUSH_EVERY_MS`：存一次、问一次人停用没有），`suspendedAndSeen` 用。 */
const beats = new Map<unknown, () => void>();
const realInterval = globalThis.setInterval;
const realClear = globalThis.clearInterval;
const timers = [
  spyOn(globalThis, "setInterval").mockImplementation(((
    beat: () => void,
    ms?: number,
  ) => {
    const timer = realInterval(beat, ms);
    if (ms === FLUSH_EVERY_MS) beats.set(timer, beat);
    return timer;
  }) as typeof setInterval),
  spyOn(globalThis, "clearInterval").mockImplementation(((timer: never) => {
    beats.delete(timer);
    realClear(timer);
  }) as typeof clearInterval),
];
afterAll(() => {
  for (const timer of timers) timer.mockRestore();
});
beforeAll(() => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
  });
});
afterAll(async () => {
  configureSignIn({});
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    // 没领走的活留在共用的队列里，别的测试领活时会先领到它们。
    await database.delete(workItems).where(
      inArray(
        workItems.tenantId,
        made.map(({ id }) => id),
      ),
    );
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        made.map(({ email }) => email),
      ),
    );
    await database.delete(users).where(
      inArray(
        users.id,
        made.map(({ id }) => id),
      ),
    );
  });
  await database.$client.end({ timeout: 5 });
});

type Person = { id: string; agentId: string; accountId: string };
/** 带一个员工的人：只有邮箱的、绑着熊宝账号的、只有熊宝账号的。 */
async function person(kind: "mail" | "bound" | "bear"): Promise<Person> {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  const accountId = randomUUID();
  const email = kind === "bear" ? accountEmail(accountId) : `${id}@stop.test`;
  made.push({ id, email });
  await asPlatform(() => database.insert(users).values({ id, email }));
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    if (kind !== "mail")
      await database
        .insert(xiongbaoAccountLinks)
        .values({ userId: id, accountId, userName: "熊宝用户" });
  });
  return { id, agentId, accountId };
}

/** 说了半句就等着的员工：停下它才收尾，和真的一样照常收尾。 */
class HalfSaid extends AbstractAgent {
  /** 一个字还没说：还在用工具。 */
  silent = false;
  /** 说之前已经把活交了，也被接受了。 */
  handedIn = false;
  /** 说之前问了本人一个问题，问题已经送到了。 */
  asked = false;
  readonly said = Promise.withResolvers<void>();
  /** 收尾已经发出去了。 */
  readonly over = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  readonly #close = Promise.withResolvers<void>();
  /** 说完了。`closed`：运行器也已经知道它收了尾；不给就还差最后一步。 */
  finish = (closed = true) => {
    this.#finish.resolve();
    if (closed) this.#close.resolve();
  };
  /** 带着的工具。 */
  tools: HeadlessTool[] = [];
  /** 开口，到说了半句为止。 */
  protected speak(
    { threadId, runId }: Pick<RunAgentInput, "threadId" | "runId">,
    emit: (event: object) => void,
  ): void {
    const messageId = `reply-${runId}`;
    const toolCallId = `call-${runId}`;
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    if (this.handedIn || this.asked) {
      emit({
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: this.asked ? "ask_person" : DELIVER_TASK,
      });
      emit({ type: EventType.TOOL_CALL_END, toolCallId });
      emit({
        type: EventType.TOOL_CALL_RESULT,
        messageId: `result-${runId}`,
        toolCallId,
        content: this.asked
          ? `${PUT_TO}本人。`
          : JSON.stringify({ delivered: true }),
      });
    }
    if (!this.silent) {
      emit({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      });
      emit({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "我先看看",
      });
      emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    }
  }
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const { threadId, runId } = parameters as RunAgentInput;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    this.speak({ threadId, runId }, emit);
    if (!this.silent)
      this.messages = [
        ...this.messages,
        { id: `reply-${runId}`, role: "assistant", content: "我先看看" },
      ] as typeof this.messages;
    this.said.resolve();
    await this.#finish.promise;
    emit({ type: EventType.RUN_FINISHED, threadId, runId });
    this.over.resolve();
    await this.#close.promise;
    return { result: undefined, newMessages: [] };
  }
  override abortRun(): void {
    this.finish();
  }
  run(_input: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }
}

const COMPUTER: HeadlessTool = {
  definition: { name: "computer", description: "", parameters: {} },
  execute: async () => "",
};

/**
 * 带着工具的员工，说了半句：经过员工自己的那些中间件。停下它，模型那一头的流就断在那里，没有收尾，和真的模型一样。
 */
class HalfSaidWithTools extends HalfSaid {
  override tools = [COMPUTER];
  override runAgent = AbstractAgent.prototype.runAgent;
  #cut = () => {};
  override abortRun = () => this.#cut();
  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((out) => {
      this.#cut = () => out.complete();
      this.finish = () => {
        out.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        out.complete();
      };
      this.speak(input, (event) => out.next(event as BaseEvent));
      this.said.resolve();
    });
  }
}

/** 有电脑的员工，一口气说完：经过员工自己的那些中间件，收尾以前还要列这一轮留下的文件。 */
class SaysAll extends HalfSaid {
  override tools = [COMPUTER];
  override runAgent = AbstractAgent.prototype.runAgent;
  override abortRun = () => {};
  /** 开口以前。 */
  before = () => {};
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    const messageId = `reply-${runId}`;
    this.said.resolve();
    this.before();
    return of(
      { type: EventType.RUN_STARTED, threadId, runId } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "都查完了",
      } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent,
    );
  }
}

const lock = {
  getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
    thread: { id: threadId },
    created: false,
  }),
  getThreadMessages: async () => ({ messages: [] }),
  ɵacquireThreadLock: async (held: { threadId: string; runId: string }) => ({
    ...held,
    joinToken: "test",
  }),
  ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
  ɵcleanupThreadLock: async () => undefined,
} as never;

type Started = {
  who: Person;
  runner: PostgresAgentRunner;
  agent: HalfSaid;
  runId: string;
  threadId: string;
  ended: Promise<string>;
};
const outcome = (turn: Promise<{ replyText: string }>) =>
  turn.then(
    ({ replyText }) => `做完了：${replyText}`,
    (error: Error) => `没做完：${error.name}`,
  );

/** 没人看着的一轮，说了半句。 */
async function halfWay(
  who: Person,
  {
    agent = new HalfSaid({ agentId: who.agentId }),
    turnTimeoutMs,
    signal,
    taskId,
    asks = database,
  }: {
    agent?: HalfSaid;
    turnTimeoutMs?: number;
    signal?: AbortSignal;
    /** 是哪张在跟的卡的一轮（{@link followed}）。 */
    taskId?: string;
    /** 运行器用的数据库（{@link slowlyAsked}）。 */
    asks?: typeof database;
  } = {},
): Promise<Started> {
  const runner = new PostgresAgentRunner(asks, board);
  const runId = randomUUID();
  const threadId = `thread-${taskId ? who.id : runId}`;
  const forCard = <T>(work: () => T): T =>
    taskId ? turnForCard(taskId, work) : work();
  const turn = createTurnRunner({
    admission: async ({ signal: asked }) =>
      asked ?? new AbortController().signal,
    intelligence: lock,
    runner: runner as never,
    buildAgentFor: async () => agent,
    toolsForTurn: async () => agent.tools,
    ...(turnTimeoutMs ? { turnTimeoutMs } : {}),
  });
  const ended = outcome(
    runAsTenant(who.id, () =>
      forCard(() =>
        turn({
          ownerUserId: who.id,
          routineId: "chat",
          runId,
          agentId: who.agentId,
          threadId,
          instruction: "查一下订单",
          ...(signal ? { signal } : {}),
        }),
      ),
    ),
  );
  await agent.said.promise;
  return { who, runner, agent, runId, threadId, ended };
}

/** 转交给另一个员工的一跳，他说了半句。 */
async function halfWayHop(
  who: Person,
  onBoard = false,
  agent = new HalfSaid({ agentId: who.agentId }),
  asks = database,
): Promise<Started> {
  const runner = new PostgresAgentRunner(asks);
  const runId = randomUUID();
  const threadId = `thread-${runId}`;
  const hop = createHandoffDelivery({
    admission: async () => new AbortController().signal,
    agentFor: async () => agent,
    history: async () => [],
    newRunId: () => runId,
    mintThreadId: () => threadId,
    lock: {
      acquire: async () => ({ runId }),
      renew: async () => {},
      release: async () => {},
    },
    runner: runner as never,
    ...(onBoard ? { board } : {}),
  });
  const ended = outcome(
    runAsTenant(who.id, () =>
      hop
        .deliver({
          work: {
            fromBotId: "asker",
            toBotId: who.agentId,
            actorId: who.id,
            threadId: `asking-${runId}`,
            runId: `asking-${runId}`,
            depth: 1,
            task: "查一下订单",
          },
          message: "查一下订单",
          assertion: "signed",
        })
        .then(({ answer }) => ({ replyText: answer ?? "" })),
    ),
  );
  await agent.said.promise;
  return { who, runner, agent, runId, threadId, ended };
}

/** 真的账号服务听说这个熊宝账号停用了。 */
const accountDisabled = async ({ who, runner }: Started) => {
  const service = createAccountService({
    database,
    client: {
      user: async () => ({
        id: who.accountId,
        userName: "熊宝用户",
        disabled: true,
      }),
    } as unknown as Parameters<typeof createAccountService>[0]["client"],
    createUser: async () => {
      throw new Error("不该建人");
    },
    onDisabled: async (userId) => {
      await runner.stopTenant(userId);
    },
  });
  expect(await service.check(who.accountId)).toBe("closed");
};
const suspended = ({ who }: Started) =>
  suspendTenant(database, who.id, { id: "boss" });
/**
 * 停用，跟着就是运行器的下一次核对：它每五秒问一次人停用没有，等它自己走到那一刻，要等零到五秒，和 `cardOf` 等的一样
 * 久，机器一慢就不够。`WAYS` 里的不叫这一下，照旧等它自己走到。
 */
const suspendedAndSeen = async (turn: Started) => {
  const answer = await suspended(turn);
  // 开跑时问的那一次要是也看到了停用，这一轮已经自己停下了，没有下一次可叫：等它收完尾，停得对不对由后面的断言说。
  if (beats.size === 0) await turn.ended;
  for (const beat of beats.values()) beat();
  return answer;
};

const WAYS: [
  string,
  Parameters<typeof person>[0],
  (turn: Started) => Promise<unknown>,
][] = [
  ["管理员停用只有邮箱的人", "mail", suspended],
  ["管理员停用绑着熊宝账号的人", "bound", suspended],
  [
    "管理员在成员页移除",
    "mail",
    ({ who }: Started) => asPlatform(() => store.revoke(who.id, "boss")),
  ],
  ["只有熊宝账号，账号停用", "bear", accountDisabled],
  [
    "停用的人，停止是别的副本传过来的",
    "mail",
    async (turn: Started) => {
      await suspended(turn);
      await turn.runner.stopFromRemote({
        tenantId: turn.who.id,
        threadId: turn.threadId,
      });
    },
  ],
];

test.concurrent.each(WAYS)(
  "%s时正说到一半：没做完",
  async (_, kind, stop) => {
    const spoken = await halfWay(await person(kind));
    const silent = new HalfSaid({ agentId: "" });
    silent.silent = true;
    const who = await person(kind);
    silent.agentId = who.agentId;
    const quiet = await halfWay(who, { agent: silent });
    const hop = await halfWayHop(await person(kind));
    await Promise.all([spoken, quiet, hop].map(stop));
    for (const { ended } of [spoken, quiet, hop])
      expect(await ended).toMatch(/^没做完：(Error|AccountCutError)$/);
  },
  20_000,
);

/** 说完那一刻问的，比停用先查到，还是停用以后才查到。 */
const ASKED = [
  ["", false],
  ["，说完时问的停用以后才查到", true],
] as const;

test.concurrent.each(
  ASKED.flatMap(([when, late]) =>
    WAYS.map(([how, kind, stop]) => [how + when, kind, stop, late] as const),
  ),
)(
  "%s时已经说完、只差收尾：照实记做完",
  async (_, kind, stop, late) => {
    const slow = slowlyAsked(database);
    const turn = await halfWay(await person(kind), { asks: slow.database });
    const hop = await halfWayHop(
      await person(kind),
      false,
      undefined,
      slow.database,
    );
    if (late) slow.ask();
    for (const { agent } of [turn, hop]) {
      agent.finish(false);
      await agent.over.promise;
    }
    await Promise.all([turn, hop].map(stop));
    slow.answer();
    const ends = [await turn.ended, await hop.ended];
    // 熊宝账号自己停用的，从停用那一刻起它的活都算断在那里（`endedAtCut`）。
    if (kind === "bear") return;
    expect(ends).toEqual(["做完了：我先看看", "做完了：我先看看"]);
  },
  20_000,
);

/** 这一轮在看板上的卡，等它收尾。 */
async function cardOf({ who, runId }: Started, taskId?: string) {
  const ended = async () => {
    const [card] = await runAsTenant(who.id, () =>
      database
        .select({
          status: tasks.status,
          lastError: tasks.lastError,
          round: tasks.activeRunRef,
        })
        .from(tasks)
        .where(taskId ? eq(tasks.id, taskId) : eq(tasks.runRef, runId)),
    );
    if (!card) return undefined;
    return (taskId ? card.round === null : card.status !== "running")
      ? card
      : undefined;
  };
  for (let tries = 0; tries < 100; tries += 1) {
    const card = await ended();
    if (card) return card;
    await Bun.sleep(50);
  }
  throw new Error("看板卡一直没有收尾");
}

const HOW = [
  [
    "本人点了停止",
    {},
    ({ who, runner, threadId }: Started) =>
      runAsTenant(who.id, () => runner.stop({ threadId })),
  ],
  ["到时", { turnTimeoutMs: 300 }, async () => {}],
  ["管理员停用", {}, suspendedAndSeen],
  ["说完了", {}, async ({ agent }: Started) => agent.finish()],
] as const;

/** 员工带不带工具：带着的，停下时流断在半路，没有收尾。 */
const AGENTS = [
  ["没带工具", HalfSaid],
  ["带着工具", HalfSaidWithTools],
] as const;

test.each(
  AGENTS.flatMap(([held, Agent]) =>
    HOW.map((how) => [how[0], held, how[1], how[2], Agent] as const),
  ),
)(
  "看板卡，%s，员工%s",
  async (name, _, options, stop, Agent) => {
    const who = await person("mail");
    const agent = new Agent({ agentId: who.agentId });
    const turn = await halfWay(who, { ...options, agent });
    await stop(turn);
    expect((await cardOf(turn)).status).toBe(
      name === "说完了" ? "awaiting_review" : "failed",
    );
    // 本人点的停止，他自己知道：排队的活不会因此再来一遍。
    const done = name === "说完了" || name === "本人点了停止";
    expect(await turn.ended).toStartWith(done ? "做完了" : "没做完");
  },
  20_000,
);

test.each(AGENTS)(
  "一个字还没说，本人就点了停止，员工%s：卡记成没做完，也不当成出错、过一会儿自己再做一遍",
  async (_, Agent) => {
    const who = await person("mail");
    const agent = new Agent({ agentId: who.agentId });
    agent.silent = true;
    const turn = await halfWay(who, { agent });
    await byHand(turn);
    expect(await turn.ended).toBe(`做完了：${RUN_ENDED_EARLY}`);
    expect((await cardOf(turn)).status).toBe("failed");
  },
);

test.each(
  AGENTS.flatMap(([name, Agent]) =>
    [true, false].map((silent) => [name, silent, Agent] as const),
  ),
)(
  "今日待办里开始的活，员工%s，本人点了停止（一个字还没说：%p）：只开工一次，记成没做完",
  async (_, silent, Agent) => {
    const who = await person("mail");
    const runner = new PostgresAgentRunner(database, board);
    const threadId = `thread-${randomUUID()}`;
    const started: HalfSaid[] = [];
    const actorFor = async (id: string) => ({ id, role: "user" as const });
    const lines: string[] = [];
    const channels = {
      create: async () => ({ id: "channel" }),
      recordActivity: async (
        _actor: unknown,
        _channel: string,
        line: { text: string },
      ) => {
        lines.push(line.text);
      },
      signalBusy: async () => {},
    } as never;
    const item = {
      kind: "task.start",
      key: "",
      tenantId: who.id,
      payload: {} as unknown,
      attempts: 0,
      free: true,
      done: false,
      reason: undefined as string | undefined,
    };
    const task = {
      id: randomUUID(),
      channelId: "channel",
      agentId: who.agentId,
      title: "整理本周进展",
      why: null,
      sourceLink: null,
    };
    const work = createTaskRunner({
      database,
      channels,
      actorFor,
      owner: "stopped-turns",
      retryMs: 50,
      queue: {
        offer: async (offered: object) => {
          Object.assign(item, offered);
          return "queued";
        },
        claim: async () => {
          if (!item.free || item.done || item.attempts > 1) return [];
          item.free = false;
          item.attempts += 1;
          return [{ ...item }];
        },
        finish: async ({ reason }: { reason?: string }) => {
          item.done = true;
          item.reason = reason;
          return true;
        },
        release: async () => {
          item.free = true;
          return true;
        },
        renew: async () => true,
      } as never,
      store: { byItem: async () => task, locate: async () => task } as never,
      scopeFor: async () =>
        ({
          ownerUserId: who.id,
          channelId: "channel",
          agentId: who.agentId,
          threadId,
        }) as never,
      runTask: createTaskTurn({
        channels,
        actorFor,
        runTurn: createTurnRunner({
          admission: async ({ signal }) =>
            signal ?? new AbortController().signal,
          intelligence: lock,
          runner: runner as never,
          buildAgentFor: async () => {
            const agent = new Agent({ agentId: who.agentId });
            agent.silent = silent;
            started.push(agent);
            return agent;
          },
          toolsForTurn: async () => new Agent({}).tools,
        }),
      }),
    });
    await runAsTenant(who.id, () =>
      work.startFromItem({
        ownerUserId: who.id,
        item: {
          id: "item",
          agentId: who.agentId,
          title: task.title,
          detail: "",
        } as never,
      }),
    );
    while (!started[0]) await Bun.sleep(20);
    await started[0].said.promise;
    await runAsTenant(who.id, () => runner.stop({ threadId }));
    // 留够重来一遍的时间。
    await Bun.sleep(500);
    started[1]?.finish();
    await work.idle();
    expect(started).toHaveLength(1);
    expect(item.done).toBe(true);
    expect(item.reason).toBe(STOPPED_BY_PERSON);
    expect(lines.at(-1)).toContain(silent ? RUN_ENDED_EARLY : "我先看看");
  },
);

test.each(AGENTS)(
  "转交出去的一跳，自己开的看板卡，本人点了停止，员工%s：没做完",
  async (_, Agent) => {
    const who = await person("mail");
    const agent = new Agent({ agentId: who.agentId });
    if (agent.tools.length > 0)
      agent.use(
        new HeadlessToolsMiddleware(
          agent.tools,
          { kind: "person" },
          {
            stopped: stopSignal(agent),
          },
        ),
      );
    const hop = await halfWayHop(who, true, agent);
    await byHand(hop);
    expect((await cardOf(hop)).status).toBe("failed");
    // 已经说的照样带回去，写明没说完；这一跳不会过一会儿又自己重来。
    expect(await hop.ended).toBe(`做完了：${RUN_ENDED_EARLY}\n\n我先看看`);
  },
);

test("看板卡，取消", async () => {
  const cancel = new AbortController();
  const turn = await halfWay(await person("mail"), { signal: cancel.signal });
  cancel.abort();
  expect((await cardOf(turn)).status).toBe("failed");
  expect(await turn.ended).toStartWith("没做完");
});

/** 一张已经接下、有人跟的卡。 */
async function followed(who: Person): Promise<string> {
  return runAsTenant(who.id, async () => {
    const [card] = await database
      .insert(tasks)
      .values({
        title: "查一下订单",
        source: "chat",
        status: "running",
        executorAgentId: who.agentId,
        tracked: true,
        acceptedAt: new Date(),
        threadRef: `thread-${who.id}`,
        runRef: `first-${who.id}`,
      })
      .returning({ id: tasks.id });
    if (!card) throw new Error("没有看板卡");
    return card.id;
  });
}
const historyOf = (who: Person, taskId: string) =>
  runAsTenant(who.id, () =>
    database
      .select({ kind: taskEvents.kind, detail: taskEvents.detail })
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.taskId, taskId),
          inArray(taskEvents.kind, ["run_ended", "run_failed"]),
        ),
      ),
  );

test.each([
  ["说到一半", false, RUN_ENDED_EARLY],
  ["已经交付、正在说后面的话", true, null],
] as const)(
  "在跟的卡，%s时停用",
  async (_, handedIn, said) => {
    const who = await person("mail");
    const taskId = await followed(who);
    const agent = new HalfSaid({ agentId: who.agentId });
    agent.handedIn = handedIn;
    const turn = await halfWay(who, { agent, taskId });
    await suspendedAndSeen(turn);
    expect((await cardOf(turn, taskId)).lastError).toBe(said);
    expect(await historyOf(who, taskId)).toMatchObject([
      said
        ? { kind: "run_failed", detail: { runId: turn.runId, error: said } }
        : { kind: "run_ended", detail: { runId: turn.runId } },
    ]);
  },
  20_000,
);

/** 这一轮停下时，它问本人的那句话还等着回答。 */
async function askedIn({ who, runId, threadId }: Started): Promise<string> {
  const key = `question-${runId}`;
  await runAsTenant(who.id, () =>
    database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: {
        actorId: who.id,
        botId: who.agentId,
        threadId,
        runId,
        question: "合并到哪个分支？",
        mode: "completed_question",
      },
    }),
  );
  return key;
}
const byHand = ({ who, runner, threadId }: Started) =>
  runAsTenant(who.id, () => runner.stop({ threadId }));
const waitingOn = async (who: Person, runId: string) => {
  const [card] = await runAsTenant(who.id, () =>
    database
      .select({ status: tasks.status, on: tasks.pendingApprovalId })
      .from(tasks)
      .where(eq(tasks.runRef, runId)),
  );
  return card;
};
/** 等卡变成这样；等不到就答它现在的样子。 */
async function settledAs(
  who: Person,
  runRef: string,
  want: { status: string; on: string | null },
) {
  let card = await waitingOn(who, runRef);
  for (let tries = 0; tries < 60; tries += 1) {
    if (card?.status === want.status && card.on === want.on) break;
    await Bun.sleep(50);
    card = await waitingOn(who, runRef);
  }
  return card;
}

const CUT_SHORT: [string, { turnTimeoutMs?: number }, typeof byHand][] = [
  ["本人点了停止", {}, byHand],
  ["到时", { turnTimeoutMs: 400 }, async () => true],
];
test.each(
  AGENTS.flatMap(([held, Agent]) =>
    CUT_SHORT.map((how) => [how[0], held, how[1], how[2], Agent] as const),
  ),
)(
  "问了本人以后、话没说完就被停下，%s，员工%s：卡停在等本人回答，答了照常接着做",
  async (name, _, options, stop, Agent) => {
    const who = await person("mail");
    const agent = new Agent({ agentId: who.agentId });
    agent.asked = true;
    const turn = await halfWay(who, { ...options, agent });
    const key = await askedIn(turn);
    await stop(turn);
    // 问题已经交给本人了，这一轮不算没做成：自己开卡的定时任务也不会把等着回答的卡记成失败。
    expect(await turn.ended).toStartWith(
      name === "到时" ? "没做完" : "做完了：我先看看",
    );
    const parked = { status: "needs_action" as const, on: key };
    expect(await settledAs(who, turn.runId, parked)).toEqual(parked);

    await runAsTenant(who.id, () => questions.respond(who.id, key, "main"));
    expect(await waitingOn(who, turn.runId)).toEqual({
      status: "running",
      on: null,
    });
  },
  20_000,
);

test.each(AGENTS)(
  "问了本人以后、话没说完管理员就停用，员工%s：连问题一起作废，不等着他回来答",
  async (_, Agent) => {
    const who = await person("mail");
    const agent = new Agent({ agentId: who.agentId });
    agent.asked = true;
    const turn = await halfWay(who, { agent });
    const key = await askedIn(turn);
    await suspended(turn);
    // 说了一半的话不是结果：叫它起来的例行任务、长期目标都不能记成做完。
    expect(await turn.ended).toStartWith("没做完");
    const over = { status: "failed" as const, on: null };
    expect(await settledAs(who, turn.runId, over)).toEqual(over);
    expect((await cardOf(turn)).lastError).toBe(VOIDED_REASON);

    // 放回来以后问题已经不在了，答不了，卡也不会自己接着做。
    await restoreTenant(database, who.id);
    await expect(
      runAsTenant(who.id, () => questions.respond(who.id, key, "main")),
    ).rejects.toThrow();
    expect(await waitingOn(who, turn.runId)).toEqual(over);
  },
  20_000,
);

test.each([
  [
    "别的副本传来的停止",
    async (turn: Started) => {
      await suspended(turn);
      await turn.runner.stopFromRemote({
        tenantId: turn.who.id,
        threadId: turn.threadId,
        accessLost: "all",
      });
    },
  ],
  // 它自己每 5 秒看一次。
  ["没有谁来叫停，等它自己发现", suspended],
])(
  "问了本人、还没开口说别的，整个账号停用，%s：不算做完",
  async (_, stop) => {
    const who = await person("mail");
    const agent = new HalfSaid({ agentId: who.agentId });
    agent.asked = true;
    agent.silent = true;
    const turn = await halfWay(who, { agent });
    await askedIn(turn);
    await stop(turn);
    expect(await turn.ended).toStartWith("没做完");
    const over = { status: "failed" as const, on: null };
    expect(await settledAs(who, turn.runId, over)).toEqual(over);
    expect((await cardOf(turn)).lastError).toBe(VOIDED_REASON);
  },
  20_000,
);

test("还在说话时本人就答了，这一轮让位给下一轮：卡不算失败", async () => {
  const who = await person("mail");
  const agent = new HalfSaid({ agentId: who.agentId });
  agent.asked = true;
  const turn = await halfWay(who, { agent });
  const key = await askedIn(turn);
  await runAsTenant(who.id, () => questions.respond(who.id, key, "main"));
  await byHand(turn);
  expect((await cardOf(turn)).status).toBe("awaiting_review");
});

test("在跟的卡，问了本人以后被停下：停在等本人回答，不会被当成没人做", async () => {
  const who = await person("mail");
  const taskId = await followed(who);
  const agent = new HalfSaid({ agentId: who.agentId });
  agent.asked = true;
  const turn = await halfWay(who, { agent, taskId });
  const key = await askedIn(turn);
  await byHand(turn);
  await cardOf(turn, taskId);
  expect(await waitingOn(who, `first-${who.id}`)).toEqual({
    status: "needs_action",
    on: key,
  });
});

test.each([
  ["没有在跟的卡", false, HalfSaid],
  ["在跟的卡", true, HalfSaid],
  ["自己开的卡，员工带着工具", false, HalfSaidWithTools],
  ["在跟的卡，员工带着工具", true, HalfSaidWithTools],
] as const)(
  "等本人许可时被停下，%s：还等着许可，许可以后照常接着做",
  async (_, isFollowed, Agent) => {
    const who = await person("mail");
    const taskId = isFollowed ? await followed(who) : undefined;
    const turn = await halfWay(who, {
      agent: new Agent({ agentId: who.agentId }),
      ...(taskId ? { taskId } : {}),
    });
    const runRef = taskId ? `first-${who.id}` : turn.runId;
    const approvalId = randomUUID();
    await runAsTenant(who.id, async () => {
      await database.insert(approvalRequests).values({
        id: approvalId,
        ownerUserId: who.id,
        runId: turn.runId,
        toolCallId: approvalId,
        actionDigest: approvalId,
        action: {} as never,
      });
      await board.needsAction({
        tenantId: who.id,
        runRef: turn.runId,
        approvalId,
      });
    });
    await byHand(turn);
    await turn.ended;
    if (taskId) await cardOf(turn, taskId);
    // 收尾是不等着写的：等它写过了再看。
    else await Bun.sleep(500);
    expect(await waitingOn(who, runRef)).toEqual({
      status: "needs_action",
      on: approvalId,
    });
    await board.resumed({ tenantId: who.id, approvalId, failed: false });
    expect(await waitingOn(who, runRef)).toEqual({
      status: "running",
      on: null,
    });
  },
);

const STOPS: [string, (turn: Started) => Promise<unknown>][] = [
  [
    "管理员停用",
    async (turn: Started) => {
      await suspended(turn);
      expect(await turn.runner.stopTenant(turn.who.id)).toBe(1);
    },
  ],
  [
    "管理员停用，马上又恢复",
    async (turn: Started) => {
      await suspended(turn);
      await turn.runner.stopTenant(turn.who.id);
      await restoreTenant(database, turn.who.id);
    },
  ],
  ["管理员停用，没有谁来叫停", suspended],
  [
    "管理员停用，马上又恢复，没有谁来叫停",
    async (turn: Started) => {
      await suspended(turn);
      await restoreTenant(database, turn.who.id);
    },
  ],
  [
    "管理员在成员页移除，没有谁来叫停",
    ({ who }: Started) => asPlatform(() => store.revoke(who.id, "boss")),
  ],
  ["本人点了停止", byHand],
];

test.each(
  ASKED.flatMap(([when, late]) =>
    STOPS.map(([how, stop]) => [how + when, stop, late] as const),
  ),
)(
  "话已经说完，正在列这一轮留下的文件，%s：照实记做完",
  async (_, stop, late) => {
    const slow = slowlyAsked(database);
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
    try {
      const who = await person("mail");
      const agent = new SaysAll({ agentId: who.agentId });
      if (late) agent.before = slow.ask;
      const turn = await halfWay(who, { agent, asks: slow.database });
      await listing.promise;
      await stop(turn);
      listed.resolve();
      slow.answer();
      expect(await turn.ended).toBe("做完了：都查完了");
      // 恢复那一刻先把它记成作废，这一轮收好尾再改过来，所以要等它。
      await settledAs(who, turn.runId, { status: "awaiting_review", on: null });
      expect(await cardOf(turn)).toMatchObject({
        status: "awaiting_review",
        lastError: null,
      });
    } finally {
      slow.answer();
      listed.resolve();
      configureTurnArtifacts(undefined);
    }
  },
);

test.each([
  ["还停用着", false],
  ["马上又恢复", true],
])("停用以后才说完，%s，说完时问的过后才查到：没做完", async (_, back) => {
  const slow = slowlyAsked(database);
  const turn = await halfWay(await person("mail"), { asks: slow.database });
  await suspended(turn);
  slow.ask();
  turn.agent.finish(false);
  await turn.agent.over.promise;
  if (back) await restoreTenant(database, turn.who.id);
  slow.answer();
  turn.agent.finish();
  expect(await turn.ended).toMatch(/^没做完：/);
  expect(await cardOf(turn)).toMatchObject({
    status: "failed",
    lastError: VOIDED_REASON,
  });
});
