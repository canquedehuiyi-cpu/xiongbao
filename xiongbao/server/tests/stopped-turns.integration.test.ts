/**
 * 一轮说到一半被停下：停用、断开、取消、到时。停下以后要说没做完，不能把说了一半的话当成答案交回去、记成做完了；
 * 真正说完以后才停的，照实记做完。
 *
 * 真的：数据库、对话运行器、无人值守的一轮、转交、看板、账号服务。假的：模型，和账号服务问的那一头。开工前后的那个检查
 * （`agents/lifecycle.ts`）没有看着这些轮次，所以停下它们的总是对话运行器自己。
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
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { and, eq, inArray } from "drizzle-orm";
import { EMPTY } from "rxjs";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import {
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createDatabase } from "../src/db/client";
import {
  agents,
  revokedAccess,
  taskEvents,
  tasks,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { suspendTenant } from "../src/platform/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { DELIVER_TASK } from "../src/tasks/delivery-tools";
import { createTaskProjector } from "../src/tasks/projector";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { turnForCard } from "../src/threads/unattended-card";
import { accountEmail } from "../src/xiongbao-account/identity";
import { createAccountService } from "../src/xiongbao-account/service";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createPeopleStore(database, []);
const board = createTaskProjector(database);
const made: { id: string; email: string }[] = [];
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
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    const { threadId, runId } = parameters as RunAgentInput;
    const messageId = `reply-${runId}`;
    const toolCallId = `call-${runId}`;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
    if (this.handedIn) {
      emit({
        type: EventType.TOOL_CALL_START,
        toolCallId,
        toolCallName: DELIVER_TASK,
      });
      emit({ type: EventType.TOOL_CALL_END, toolCallId });
      emit({
        type: EventType.TOOL_CALL_RESULT,
        messageId: `result-${runId}`,
        toolCallId,
        content: JSON.stringify({ delivered: true }),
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
      this.messages = [
        ...this.messages,
        { id: messageId, role: "assistant", content: "我先看看" },
      ] as typeof this.messages;
    }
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
  run() {
    return EMPTY;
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
  }: {
    agent?: HalfSaid;
    turnTimeoutMs?: number;
    signal?: AbortSignal;
    /** 是哪张在跟的卡的一轮（{@link followed}）。 */
    taskId?: string;
  } = {},
): Promise<Started> {
  const runner = new PostgresAgentRunner(database, board);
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
async function halfWayHop(who: Person): Promise<Started> {
  const runner = new PostgresAgentRunner(database);
  const agent = new HalfSaid({ agentId: who.agentId });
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

test.concurrent.each(WAYS)(
  "%s时已经说完、只差收尾：照实记做完",
  async (_, kind, stop) => {
    const turn = await halfWay(await person(kind));
    const hop = await halfWayHop(await person(kind));
    for (const { agent } of [turn, hop]) {
      agent.finish(false);
      await agent.over.promise;
    }
    await Promise.all([turn, hop].map(stop));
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
  ["管理员停用", {}, suspended],
  ["说完了", {}, async ({ agent }: Started) => agent.finish()],
] as const;

test.each(HOW)(
  "看板卡，%s",
  async (name, options, stop) => {
    const turn = await halfWay(await person("mail"), options);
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
    await suspended(turn);
    expect((await cardOf(turn, taskId)).lastError).toBe(said);
    expect(await historyOf(who, taskId)).toMatchObject([
      said
        ? { kind: "run_failed", detail: { runId: turn.runId, error: said } }
        : { kind: "run_ended", detail: { runId: turn.runId } },
    ]);
  },
  20_000,
);
