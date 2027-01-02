import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { eq, inArray } from "drizzle-orm";
import { EMPTY, lastValueFrom } from "rxjs";
import {
  mintedAt,
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { sayWhereHopWasAsked } from "../src/agents/handoff-wiring";
import { createRunSigner } from "../src/agents/run-signing";
import { takeBackUndone } from "../src/approvals/reopen";
import { createGroupStore, GROUP_TURN_KIND } from "../src/channels/group";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  boardCards,
  channelAgents,
  channelMemberships,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  tasks,
  threads,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { CARD_CUT_REASON, heldSinceCut } from "../src/tasks/account-cut";
import { createCardAutonomy } from "../src/tasks/card-autonomy";
import { createCardTurns } from "../src/tasks/card-turns";
import { createBoardCards } from "../src/tasks/claim";
import { createDelivery } from "../src/tasks/delivery";
import { runDeliveryCheck } from "../src/tasks/delivery-checker";
import { appendTaskEvent, listTaskEvents } from "../src/tasks/events";
import { createNudgeRuns } from "../src/tasks/nudge-run";
import { createTaskProjector } from "../src/tasks/projector";
import { returnTaskWithReason } from "../src/tasks/return-task";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  NOBODY,
  type SignedInWith,
  stoppedInQueue,
  withQueuedSignIn,
  withSignInFrame,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { asPersonChat } from "../src/threads/unattended-card";
import { createWorkQueue } from "../src/work/queue";
import { accountEmail } from "../src/xiongbao-account/identity";
import {
  configureSignIn,
  createSignInOfWork,
  endedAtCut,
  markedAtCut,
  NOT_STARTED_CUT_REASON,
  noteCutAt,
  noteRunEndsWithAccount,
  pauseAccountWork,
  QUEUED_CUT_REASON,
  stopQueuedTurns,
  withWorkSignIn as withArrangedSignIn,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 熊宝账号断开的那一刻正在跑的一轮，和同一刻才排进去的活。真的：数据库、对话运行器、无人值守的一轮。假的：模型。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people: string[] = [];
beforeAll(() => configureSignIn({ database }));
afterAll(async () => {
  configureSignIn({});
  await asPlatform(() =>
    database.delete(workItems).where(inArray(workItems.tenantId, people)),
  );
  await asPlatform(() =>
    database.delete(users).where(inArray(users.id, people)),
  );
  await database.$client.end({ timeout: 5 });
});

/** 绑着熊宝账号的老用户，带一个员工。 */
async function person(onlyAccount = false) {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  const accountId = randomUUID();
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({
      id,
      email: onlyAccount ? accountEmail(accountId) : `${id}@cut.test`,
    }),
  );
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    await database.insert(xiongbaoAccountLinks).values({
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
  });
  return { id, agentId };
}
const setCut = (userId: string, disabled = true) =>
  asPlatform(() =>
    database
      .update(xiongbaoAccountLinks)
      .set({ disabled })
      .where(eq(xiongbaoAccountLinks.userId, userId)),
  );

/** 说了半句就等着的员工：停下它才收尾，和真的一样照常收尾。 */
class HalfSaid extends AbstractAgent {
  ran = false;
  /** 一个字还没说：还在用工具。 */
  silent = false;
  readonly said = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  finish = () => this.#finish.resolve();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    this.ran = true;
    const { threadId, runId } = parameters as RunAgentInput;
    const messageId = `reply-${runId}`;
    const emit = (event: object) =>
      subscriber?.onEvent?.({ event: event as BaseEvent } as Parameters<
        NonNullable<AgentSubscriber["onEvent"]>
      >[0]);
    emit({ type: EventType.RUN_STARTED, threadId, runId });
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
    return { result: undefined, newMessages: [] };
  }
  override abortRun(): void {
    this.finish();
  }
  run() {
    return EMPTY;
  }
}

/** 开一轮要的东西，`preparing`：准备员工的那一会儿里发生的事。 */
function turnsOf(
  { agentId }: { agentId: string },
  preparing: () => Promise<void> = async () => undefined,
  runner = new PostgresAgentRunner(database),
) {
  const agent = new HalfSaid({ agentId });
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
    buildAgentFor: async () => {
      await preparing();
      return agent;
    },
  });
  return { runner, agent, turn };
}

/** 开一轮。 */
function startTurn(
  who: { id: string; agentId: string },
  within: <T>(work: () => T) => T = (work) => work(),
  preparing?: () => Promise<void>,
) {
  const { id, agentId } = who;
  const { runner, agent, turn } = turnsOf(who, preparing);
  const runId = randomUUID();
  const ended = runAsTenant(id, () =>
    within(() =>
      turn({
        ownerUserId: id,
        routineId: "chat",
        runId,
        agentId,
        threadId: `thread-${runId}`,
        instruction: "查一下订单",
      }),
    ),
  ).then(
    ({ replyText }) => replyText,
    (error: Error) => error,
  );
  return { runner, agent, runId, ended };
}

/** 开一轮，等它说了半句。 */
async function halfSaid(...started: Parameters<typeof startTurn>) {
  const turn = startTurn(...started);
  await turn.agent.said.promise;
  return turn;
}

test.each([
  ["聊天软件里来的", undefined, true],
  ["凭熊宝登录安排的", "xiongbao", true],
  ["凭邮箱登录安排的", "own", false],
] as const)(
  "断开时正说到一半：%s，停下的不当作答完了，没停的照常答完",
  async (_, via, stops) => {
    const who = await person();
    const { runner, agent, ended } = await halfSaid(who, (work) =>
      via ? withWorkSignIn(who.id, via, work) : work(),
    );
    await setCut(who.id);
    // 它自己刚好也在查，先停了的话，这里就没有可停的了。
    const stopped = await runner.stopTenant(who.id, { keepOwn: true });
    if (!stops) expect(stopped).toBe(0);
    if (!stops) agent.finish();
    const outcome = await ended;
    if (stops) {
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(QUEUED_CUT_REASON);
    } else expect(outcome).toBe("我先看看");
  },
);

test.each([
  ["聊天软件里来的", undefined, true],
  ["凭邮箱登录安排的", "own", false],
] as const)(
  "在别的副本上断开、账号马上又恢复了，停止才传到这里：%s，该停的停，停下的不当作答完了",
  async (_, via, stops) => {
    const who = await person();
    const { runner, agent, runId, ended } = await halfSaid(who, (work) =>
      via ? withWorkSignIn(who.id, via, work) : work(),
    );
    expect(
      await runner.stopFromRemote({
        tenantId: who.id,
        threadId: `thread-${runId}`,
        accessLost: "account",
      }),
    ).toBe(stops);
    if (!stops) agent.finish();
    const outcome = await ended;
    if (stops) expect((outcome as Error).message).toBe(QUEUED_CUT_REASON);
    else expect(outcome).toBe("我先看看");
  },
);

test("别的副本断开又马上恢复，停止没传到这里：断开前收下的一轮自己停下，凭证按收下的时刻记；断开以后才来的照常答完", async () => {
  const who = await person();
  const key = "x".repeat(44);
  const before = await halfSaid(who);
  await Bun.sleep(5);
  const at = Date.now();
  await asPlatform(() => noteCutAt(database, who.id, at));
  await Bun.sleep(5);
  // 员工这时才拿到凭证：签得比断开晚，这一轮却是断开前收下的。
  const assertion = createRunSigner(key)(who.id)(who.agentId, before.runId);
  const signed = readRunAssertion(assertion, key);
  expect(signed?.endsWithAccount).toBe(before.runId);
  expect(signed?.acceptedAt).toBeLessThan(at);
  expect(mintedAt(assertion, key)).toBeGreaterThan(at);
  const after = await halfSaid(who);
  expect(((await before.ended) as Error).message).toBe(QUEUED_CUT_REASON);
  after.agent.finish();
  expect(await after.ended).toBe("我先看看");
}, 20_000);

/** 断开又马上恢复：对应看起来一直是好的，只有那个时刻记着。 */
const cutAndBack = async (userId: string) => {
  await Bun.sleep(5);
  await setCut(userId);
  await asPlatform(() => noteCutAt(database, userId));
  await setCut(userId, false);
  await Bun.sleep(5);
};

test.each([
  ["凭熊宝登录", "xiongbao", true],
  ["凭邮箱登录", "own", false],
] as const)(
  "网页上%s交代的一句，还在准备员工时断开又恢复了：凭熊宝的不开跑，凭邮箱的照做",
  async (_, via, stops) => {
    const who = await person();
    const { agent, ended } = startTurn(
      who,
      (work) => withSignInFrame(async () => ({ userId: who.id, via }), work),
      () => cutAndBack(who.id),
    );
    if (!stops) await agent.said.promise;
    agent.finish();
    const outcome = await ended;
    expect(agent.ran).toBe(!stops);
    if (stops) expect((outcome as Error).message).toBe(QUEUED_CUT_REASON);
    else expect(outcome).toBe("我先看看");
  },
);

/** 本人在网页对话里发一句，`meanwhile`：收下以后、开始以前发生的事。答这段对话里留下的话。 */
async function sentFromPage(
  who: { id: string; agentId: string },
  via: SignedInWith,
  meanwhile: () => Promise<void>,
  threadId = `thread-${randomUUID()}`,
  messages: Message[] = [
    { id: randomUUID(), role: "user", content: "查一下订单" },
  ],
) {
  const agent = new HalfSaid({ agentId: who.agentId });
  agent.setMessages(messages);
  agent.finish();
  const runId = randomUUID();
  // 开跑以前要问的那几件事，问到这里时。
  const runner = new PostgresAgentRunner(
    database,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      await meanwhile();
      return null;
    },
  );
  const input = {
    threadId,
    runId,
    messages,
    state: {},
    tools: [],
    context: [],
    forwardedProps: {},
  };
  const refused = await runAsTenant(who.id, () =>
    withSignInFrame(
      async () => ({ userId: who.id, via }),
      () =>
        asPersonChat(() =>
          lastValueFrom(runner.run({ threadId, agent, input })),
        ),
    ),
  ).then(
    () => null,
    (error: Error) => error.message,
  );
  await whenRunPersisted(runId);
  return { ran: agent.ran, refused, said: await saidIn(who.id, threadId) };
}

/** 这段对话里留下的话。 */
async function saidIn(userId: string, threadId: string) {
  const [row] = await runAsTenant(userId, () =>
    database.select().from(threads).where(eq(threads.id, threadId)),
  );
  return ((row?.messagesSnapshot ?? []) as { content: string }[]).map(
    ({ content }) => content,
  );
}

test.each([
  ["凭熊宝登录", "xiongbao", "断开着", true],
  ["凭熊宝登录", "xiongbao", "又恢复了", true],
  ["凭邮箱登录", "own", "又恢复了", false],
] as const)(
  "网页对话里%s（%s）刚发的一句，还没开始就断开，%s：说的话留在对话里；没做的写明没有交给员工",
  async (_, via, then, stops) => {
    const who = await person();
    expect(
      await sentFromPage(who, via, () =>
        then === "又恢复了" ? cutAndBack(who.id) : setCut(who.id),
      ),
    ).toEqual({
      ran: !stops,
      refused: null,
      said: ["查一下订单", stops ? NOT_STARTED_CUT_REASON : "我先看看"],
    });
  },
);

test("员工发过邮件、画了张图，页面带着结果自己再叫它一次，还没开始就断开：不说什么都没有做", async () => {
  const who = await person();
  const called = (id: string, name: string, content: string): Message[] => [
    {
      id: randomUUID(),
      role: "assistant",
      content: "",
      toolCalls: [
        { id, type: "function", function: { name, arguments: "{}" } },
      ],
    },
    { id: randomUUID(), role: "tool", toolCallId: id, content },
  ];
  const threadId = `thread-${randomUUID()}`;
  const messages: Message[] = [
    { id: randomUUID(), role: "user", content: "把报价发给客户，再画张图" },
    ...called("a", "mail_send", "发好了"),
    ...called("b", "showBarChart", "画好了"),
  ];
  const { said, ...rest } = await sentFromPage(
    who,
    "xiongbao",
    () => cutAndBack(who.id),
    threadId,
    messages,
  );
  expect(rest).toEqual({ ran: false, refused: null });
  expect(said.slice(-2)).toEqual(["画好了", QUEUED_CUT_REASON]);
  // 已经在对话里的一句，页面又交来一次：也说不准做过没有。
  const again = await sentFromPage(
    who,
    "xiongbao",
    () => cutAndBack(who.id),
    threadId,
    messages.slice(0, 1),
  );
  expect(again.said).not.toContain(NOT_STARTED_CUT_REASON);
});

test("同一段对话里另一轮断开时被停下、还在收尾，又发来的一句还没开始：那一轮说过的话留着", async () => {
  const who = await person();
  const first = await halfSaid(who, (work) => work());
  const stopping = Promise.withResolvers<void>();
  first.agent.abortRun = () => stopping.resolve();
  const second = await sentFromPage(
    who,
    "xiongbao",
    async () => {
      await cutAndBack(who.id);
      await first.runner.stopTenant(who.id, { keepOwn: true });
      await stopping.promise;
    },
    `thread-${first.runId}`,
  );
  // 那句话没有留下，由页面替他留着；说的也是「没有交给员工」，不是「没有做完」。
  expect([second.ran, second.refused]).toEqual([false, NOT_STARTED_CUT_REASON]);
  first.agent.finish();
  await first.ended;
  await whenRunPersisted(first.runId);
  expect(await saidIn(who.id, `thread-${first.runId}`)).toContain("我先看看");
});

test("同一段对话里凭邮箱登录交代的正在做，又凭熊宝发了一句，还没开始就断开：正在做的不被它顶掉", async () => {
  const who = await person();
  const first = await halfSaid(who, (work) =>
    withWorkSignIn(who.id, "own", work),
  );
  const second = await sentFromPage(
    who,
    "xiongbao",
    () => cutAndBack(who.id),
    `thread-${first.runId}`,
  );
  expect(second.ran).toBe(false);
  expect(second.refused).toBe(NOT_STARTED_CUT_REASON);
  first.agent.finish();
  expect(await first.ended).toBe("我先看看");
});

test.each([
  ["刚收下", "xiongbao", "failed"],
  ["刚收下", "own", "succeeded"],
  ["准备员工", "xiongbao", "failed"],
  ["排队等对话", "xiongbao", "failed"],
] as const)(
  "点了立即运行，%s时断开又恢复了（%s）：运行记录写着 %s",
  async (when, via, status) => {
    const who = await person();
    const { agent, turn } = turnsOf(who, async () => {
      if (when === "准备员工") await cutAndBack(who.id);
    });
    agent.finish();
    const finished: unknown[] = [];
    const runner = createRoutineRunner({
      routineStore: {
        runContext: async () => {
          if (when === "刚收下") await cutAndBack(who.id);
          return {
            routineId: "routine",
            ownerUserId: who.id,
            tenantId: who.id,
            agentId: who.agentId,
            channelId: "channel",
            instruction: "查一下订单",
            signedInWith: via,
          };
        },
        finishRun: async (_id: string, ...how: unknown[]) => {
          finished.push(how.slice(0, 2));
        },
        consecutiveFailures: async () => 1,
      },
      channelStore: {
        get: async () => ({ id: "channel", threadId: `t-${randomUUID()}` }),
        recordActivity: async () => undefined,
        signalBusy: async () => undefined,
      },
      runTurn: turn,
      signInOf: createSignInOfWork({
        database,
        abortRun: async () => undefined,
      }),
    } as unknown as Parameters<typeof createRoutineRunner>[0]);
    const runs = () =>
      when === "排队等对话"
        ? runner.attempt(
            { routineRunId: "run", tenantId: who.id, carded: false },
            Date.now() - 60_000,
          )
        : runner.run("run");
    if (when === "排队等对话") await cutAndBack(who.id);
    await withSignInFrame(async () => ({ userId: who.id, via }), runs);
    expect(agent.ran).toBe(status === "succeeded");
    expect(finished).toMatchObject([
      status === "failed" ? [status, QUEUED_CUT_REASON] : [status],
    ]);
  },
);

test("服务器的钟和数据库的差几秒：断开前后收下的一轮照样分得清", async () => {
  try {
    for (const skew of [2_000, -2_000]) {
      const who = await person();
      const cut = Date.now() + skew;
      setSystemTime(cut);
      await asPlatform(() => noteCutAt(database, who.id));
      expect([
        await endedAtCut(who.id, randomUUID(), cut - 100),
        await endedAtCut(who.id, randomUUID(), cut + 100),
      ]).toEqual([true, false]);
      setSystemTime();
    }
  } finally {
    setSystemTime();
  }
});

test("查不到断没断开时：别处运行的员工拿凭证来的不放行，一轮收尾照旧算答完", async () => {
  const who = await person();
  configureSignIn({
    database: {
      select: () => {
        throw new Error("数据库连不上");
      },
    } as never,
  });
  const [mine, theirs] = [randomUUID(), randomUUID()];
  noteRunEndsWithAccount(mine, who.id);
  try {
    expect([
      await endedAtCut(who.id, mine),
      await endedAtCut(who.id, theirs, Date.now()),
    ]).toEqual([false, true]);
  } finally {
    configureSignIn({ database });
  }
});

test("断开时一个字还没说的一轮：说成停下了，不说成看过了、没什么要说", async () => {
  for (const cut of [true, false]) {
    const who = await person();
    const { runner, agent, ended } = startTurn(who);
    agent.silent = true;
    await agent.said.promise;
    if (cut) {
      await setCut(who.id);
      await runner.stopTenant(who.id, { keepOwn: true });
    } else agent.finish();
    expect(((await ended) as Error).name).toBe(
      cut ? "AccountCutError" : "EmptyTurnError",
    );
  }
});

test("没断开的一轮照常答完", async () => {
  const { agent, ended } = await halfSaid(await person());
  agent.finish();
  expect(await ended).toBe("我先看看");
});

test("和断开撞在同一刻排进去、还没记上就开工了的：记上以后自己停下", async () => {
  const who = await person();
  await setCut(who.id);
  const item = { kind: `test.${randomUUID()}`, key: randomUUID() };
  await runAsTenant(who.id, () => createWorkQueue(database).offer(item));
  const { ended } = await halfSaid(who, (work) =>
    withQueuedSignIn(item, who.id, work),
  );
  await runAsTenant(who.id, () => stopQueuedTurns(database, who.id));
  const outcome = await ended;
  expect((outcome as Error).message).toBe(QUEUED_CUT_REASON);
}, 15_000);

const cutOf = (userId: string, item: { kind: string; key: string }) =>
  withQueuedSignIn(item, userId, () => stoppedInQueue(userId));

test("聊天软件里来的一轮、别处运行的员工回来转交的，断开以后也算断开前的；断开以后才来的不算", async () => {
  const who = await person();
  const before = await halfSaid(who);
  await setCut(who.id);
  const after = await halfSaid(who);
  const queue = markedAtCut(database, createWorkQueue(database));
  const kind = `test.${randomUUID()}`;
  const found: Record<string, boolean> = {};
  for (const [key, runId] of Object.entries({
    before: before.runId,
    after: after.runId,
    unknown: randomUUID(),
  })) {
    // 回来叫工具的请求没有登录，也不在哪一帧里。
    await runAsTenant(who.id, () =>
      queue.offer({ kind, key, payload: { runId } }),
    );
    found[key] = await cutOf(who.id, { kind, key });
  }
  expect(found).toEqual({ before: true, after: false, unknown: false });
  // 它要求过的转交，本人在断开以后才批准：在做的是那次批准，没有被收回。
  const approval = { kind: `${kind}.approval`, key: "approved" };
  await runAsTenant(who.id, () => createWorkQueue(database).offer(approval));
  const handOn = (key: string) =>
    runAsTenant(who.id, () =>
      withQueuedSignIn(approval, who.id, () =>
        queue.offer({ kind, key, payload: { runId: before.runId } }),
      ),
    ).then(() => cutOf(who.id, { kind, key }));
  expect(await handOn("approved")).toBe(false);
  await runAsTenant(who.id, () => stopQueuedTurns(database, who.id));
  expect(await handOn("taken-back")).toBe(true);
  expect(await endedAtCut(who.id, before.runId)).toBe(true);
  expect(await endedAtCut(who.id, after.runId)).toBe(false);
  before.agent.finish();
  after.agent.finish();
  await Promise.all([before.ended, after.ended]);
});

test("交给别处运行的员工的凭证上，写着这一轮断开就该停；邮箱问的、断开以后才来的不写", async () => {
  const who = await person();
  const key = "x".repeat(44);
  const signer = createRunSigner(key)(who.id);
  const hop = { handoff: { key: "hop", owner: "worker" }, depth: 2 };
  const of = { botId: who.agentId, actorId: who.id };
  const writes = async (via?: SignedInWith) => {
    const one = await halfSaid(
      who,
      via && ((work) => withWorkSignIn(who.id, via, work)),
    );
    const sign = (previous?: string) =>
      readRunAssertion(
        signer(who.agentId, one.runId, `thread-${one.runId}`, previous),
        key,
      );
    const signed = sign();
    // 转交的那一轮：原来的凭证照旧带着，只写上现在跑的是哪一轮、该不该停。以前写的不作数。
    const old = { ...of, ...hop, runId: "hop-run", threadId: "asked-in" };
    const handed = sign(
      mintRunAssertion({ ...old, endsWithAccount: "hop-run" }, key),
    );
    one.agent.finish();
    await one.ended;
    expect(signed).toMatchObject({
      ...of,
      runId: one.runId,
      threadId: `thread-${one.runId}`,
    });
    expect(handed).toMatchObject(old);
    expect(handed?.endsWithAccount).toBe(signed?.endsWithAccount);
    if (signed?.endsWithAccount) expect(signed.endsWithAccount).toBe(one.runId);
    return signed?.endsWithAccount !== undefined;
  };
  expect(await writes("xiongbao")).toBe(true);
  expect(await writes()).toBe(true);
  expect(await writes("own")).toBe(false);
  await setCut(who.id);
  expect(await writes()).toBe(false);
});

test("网页上刚好撞着断开交代的：登录已经被删掉也认得出；用原来的登录交代的照做", async () => {
  const who = await person();
  await setCut(who.id);
  const kind = `test.${randomUUID()}`;
  const queue = markedAtCut(
    database,
    createWorkQueue(database),
    ({ ownerUserId }) => ownerUserId,
  );
  const offer = async (key: string, via?: SignedInWith) => {
    await runAsTenant(who.id, () =>
      withSignInFrame(
        async () => (via ? { userId: who.id, via } : NOBODY),
        () => queue.offer({ kind, key, payload: { ownerUserId: who.id } }),
      ),
    );
    return cutOf(who.id, { kind, key });
  };
  expect(await offer("gone")).toBe(true);
  expect(await offer("bear", "xiongbao")).toBe(true);
  expect(await offer("mail", "own")).toBe(false);
});

test("记着的轮次一天以后就忘了，不越积越多", async () => {
  const who = await person();
  await setCut(who.id);
  const runId = randomUUID();
  noteRunEndsWithAccount(runId, who.id);
  expect(await endedAtCut(who.id, runId)).toBe(true);
  const now = Date.now;
  try {
    Date.now = () => now() + 25 * 60 * 60_000;
    noteRunEndsWithAccount(randomUUID(), who.id);
  } finally {
    Date.now = now;
  }
  expect(await endedAtCut(who.id, runId)).toBe(false);
});

test("转交了两层的停下时，话由那个对话自己的员工说", async () => {
  const who = await person();
  const threadId = randomUUID();
  await runAsTenant(who.id, () =>
    database.insert(threads).values({ id: threadId, agentId: who.agentId }),
  );
  const lines: unknown[] = [];
  const say = sayWhereHopWasAsked(database, async (line) => {
    lines.push(line);
    return true;
  });
  const line = { tenantId: who.id, agentId: "middle", id: "handoff-cut-1" };
  await say({ ...line, threadId });
  await say({ ...line, threadId: "没记过的对话" });
  expect(lines).toEqual([
    { ...line, threadId, agentId: who.agentId, text: QUEUED_CUT_REASON },
    { ...line, threadId: "没记过的对话", text: QUEUED_CUT_REASON },
  ]);
});

test("网页上的群里刚好撞着断开发出去的一句：不再开始；断开以后从聊天软件里来的照做", async () => {
  const who = await person();
  const channelId = randomUUID();
  await runAsTenant(who.id, () =>
    database
      .insert(channels)
      .values({ id: channelId, name: "小组", description: "" }),
  );
  await setCut(who.id);
  const store = createGroupStore(database, randomUUID);
  const send = async (via?: SignedInWith, fromPage = true) => {
    const messageId = randomUUID();
    await runAsTenant(who.id, () =>
      withSignInFrame(
        async () => (via ? { userId: who.id, via } : NOBODY),
        () =>
          store.submit(
            {
              ownerUserId: who.id,
              channelId,
              messageId,
              agentIds: [who.agentId],
              text: "查一下订单",
            },
            { fromPage },
          ),
      ),
    );
    return cutOf(who.id, { kind: GROUP_TURN_KIND, key: messageId });
  };
  expect({
    gone: await send(),
    bear: await send("xiongbao"),
    mail: await send("own"),
    chat: await send(undefined, false),
  }).toEqual({ gone: true, bear: true, mail: false, chat: false });
});

test.each(["unknown", "xiongbao", "own"] as const)(
  "安排好的活正在准备开工时断开（来源：%s）：断开找不到还没开始的它，它自己不开工；原来的登录安排的照做",
  async (via) => {
    const who = await person();
    let found = -1;
    const { runner, agent, ended } = startTurn(
      who,
      (work) => withArrangedSignIn(who.id, via, work),
      async () => {
        await setCut(who.id);
        found = await runner.stopTenant(who.id, { keepOwn: true });
      },
    );
    if (via === "own") agent.finish();
    const outcome = await ended;
    expect(found).toBe(0);
    if (via === "own") expect(outcome).toBe("我先看看");
    else expect((outcome as Error).message).toBe(QUEUED_CUT_REASON);
  },
);

/** 和真的断开一样的次序：对应、退回没做的，再停下安排好的活。 */
async function disconnect(userId: string) {
  await runAsTenant(userId, () =>
    database.transaction(async (transaction) => {
      await transaction
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, userId));
      await takeBackUndone(transaction, userId);
    }),
  );
  await pauseAccountWork({ database, abortRun: async () => undefined }, userId);
}

/** 看板上一张卡，交给 `threadRef` 那段对话。 */
const cardOf = (
  who: Awaited<ReturnType<typeof person>>,
  status: "running" | "awaiting_review",
  threadRef: string = randomUUID(),
) =>
  runAsTenant(who.id, async () => {
    const [card] = await database
      .insert(tasks)
      .values({
        title: "整理报价",
        source: "chat",
        status,
        tracked: true,
        threadRef,
        executorAgentId: who.agentId,
        acceptedAt: new Date(),
        runRef: randomUUID(),
      })
      .returning({ id: tasks.id });
    if (!card) throw new Error("没有看板卡");
    return card.id;
  });

/** 本人在网页上点「再催」，正准备员工时熊宝账号断开：登录会话跟着没了，这时去查已经认不出他。`starts`：这一轮在叫停之前还是之后开工。 */
async function nudgedAtCut(via: SignedInWith, starts: "之前" | "之后") {
  const who = await person();
  let signedIn = true;
  const { runner, agent, turn } = turnsOf(who, async () => {
    await disconnect(who.id);
    signedIn = via === "own";
    if (starts === "之后") await runner.stopTenant(who.id, { keepOwn: true });
  });
  const taskId = await cardOf(who, "running");
  const rounds = createNudgeRuns({
    database,
    runTurn: turn,
    runner: runner as never,
  } as unknown as Parameters<typeof createNudgeRuns>[0]);
  const nudged = await withSignInFrame(
    async () => (signedIn ? { userId: who.id, via } : NOBODY),
    () =>
      rounds.nudgeNow(who.id, taskId, {
        actor: `user:${who.id}`,
        now: new Date(),
        timeZone: "UTC",
      }),
  );
  if (starts === "之前") await runner.stopTenant(who.id, { keepOwn: true });
  agent.finish();
  return { nudged: nudged.ok, ran: agent.ran };
}

test.each(["之前", "之后"] as const)(
  "点了「再催」，准备员工时熊宝断开，这一轮在叫停%s才开工：不做；用原来的登录点的照做",
  async (starts) => {
    expect(await nudgedAtCut("xiongbao", starts)).toEqual({
      nudged: false,
      ran: false,
    });
    expect(await nudgedAtCut("own", starts)).toEqual({
      nudged: true,
      ran: true,
    });
  },
);

test.each([
  ["网页上用熊宝账号按的", "xiongbao", true, "不换"],
  ["网页上用原来的登录按的", "own", true, "换"],
  ["聊天软件里说的", undefined, false, "换"],
] as const)(
  "换人接手，正查新员工的对话时熊宝断开，%s：%s",
  async (_name, via, fromPage, expected) => {
    const who = await person();
    const next = `bot-${randomUUID()}`;
    await runAsTenant(who.id, () =>
      database.insert(agents).values({
        id: next,
        name: "接手的",
        type: "built_in",
        configuration: {},
      }),
    );
    const taskId = await cardOf(who, "running");
    let signedIn = via !== undefined;
    const { runner, agent, turn } = turnsOf(who, async () => undefined);
    const rounds = createNudgeRuns({
      database,
      runTurn: turn,
      runner: runner as never,
      coworkerThread: async () => {
        await disconnect(who.id);
        signedIn = via === "own";
        return randomUUID();
      },
    } as unknown as Parameters<typeof createNudgeRuns>[0]);
    const moved = await withSignInFrame(
      async () => (signedIn && via ? { userId: who.id, via } : NOBODY),
      () =>
        rounds.reassignTask(who.id, taskId, next, `user:${who.id}`, {
          fromPage,
        }),
    );
    agent.finish();
    const [card] = await runAsTenant(who.id, () =>
      database
        .select({
          agentId: tasks.executorAgentId,
          handover: tasks.handoverPendingAt,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId)),
    );
    if (expected === "换") {
      expect(moved.ok).toBeTrue();
      expect(card?.agentId).toBe(next);
    } else {
      expect(moved).toEqual({ ok: false, why: "account_cut" });
      expect(card).toEqual({ agentId: who.agentId, handover: null });
    }
  },
);

test.each(["xiongbao", "own"] as const)(
  "按「退回」，正认领那张卡时熊宝断开（%s）：用熊宝账号按的不再做一轮，卡还是待查收",
  async (via) => {
    const who = await person();
    const taskId = await cardOf(who, "awaiting_review");
    let signedIn = true;
    const { runner, agent, turn } = turnsOf(who, async () => undefined);
    const delivery = createDelivery(database);
    const returned = await withSignInFrame(
      async () => (signedIn ? { userId: who.id, via } : NOBODY),
      () =>
        returnTaskWithReason(
          {
            delivery: {
              ...delivery,
              claimReturn: async (...args) => {
                const claim = await delivery.claimReturn(...args);
                await disconnect(who.id);
                signedIn = via === "own";
                await runner.stopTenant(who.id, { keepOwn: true });
                return claim;
              },
            },
            turns: createCardTurns({
              database,
              runTurn: turn,
              runner: runner as never,
            }),
          },
          who.id,
          taskId,
          { actor: `user:${who.id}`, reason: "数字不对", fromPage: true },
        ),
    );
    agent.finish();
    const [card] = await runAsTenant(who.id, () =>
      database
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.id, taskId)),
    );
    expect({ ok: returned.ok, ran: agent.ran, status: card?.status }).toEqual(
      via === "own"
        ? { ok: true, ran: true, status: "running" }
        : { ok: false, ran: false, status: "awaiting_review" },
    );
  },
);

/** 群里的卡：那句话发进群里，由群排队去做，所以卡这一头不知道那一轮已经收回了。 */
test.each([
  ["认领以后", "xiongbao"],
  ["发进群里以后", "xiongbao"],
  ["发进群里以后", "own"],
] as const)(
  "按「退回」群里的一张卡，%s熊宝断开（%s）：用熊宝账号按的卡还是待查收，之后不会自己催员工开工",
  async (when, via) => {
    const who = await person();
    const channelId = `channel-${who.id}`;
    const threadId = randomUUID();
    await runAsTenant(who.id, async () => {
      await database
        .insert(channels)
        .values({ id: channelId, name: "小组", description: "" });
      await database
        .insert(threads)
        .values({ id: threadId, agentId: who.agentId });
      await database.insert(groupBotThreads).values({
        channelId,
        ownerUserId: who.id,
        agentId: who.agentId,
        threadId,
      });
    });
    const taskId = await cardOf(who, "awaiting_review", threadId);
    let signedIn = true;
    const { runner, agent, turn } = turnsOf(who, async () => undefined);
    const cut = async () => {
      await disconnect(who.id);
      signedIn = via === "own";
      await runner.stopTenant(who.id, { keepOwn: true });
    };
    const delivery = createDelivery(database);
    const said: string[] = [];
    const returned = await withSignInFrame(
      async () => (signedIn ? { userId: who.id, via } : NOBODY),
      () =>
        returnTaskWithReason(
          {
            delivery: {
              ...delivery,
              claimReturn: async (...args) => {
                const claim = await delivery.claimReturn(...args);
                if (when === "认领以后") await cut();
                return claim;
              },
            },
            turns: createCardTurns({
              database,
              runTurn: turn,
              runner: runner as never,
              groupSend: async (_owner, _channel, message) => {
                said.push(message.text);
                if (when === "发进群里以后") await cut();
                return { id: message.id } as never;
              },
            }),
          },
          who.id,
          taskId,
          { actor: `user:${who.id}`, reason: "数字不对", fromPage: true },
        ),
    );
    const [card] = await runAsTenant(who.id, () =>
      database
        .update(tasks)
        .set({ acceptedAt: new Date(Date.now() - 3 * 3_600_000) })
        .where(eq(tasks.id, taskId))
        .returning({
          status: tasks.status,
          returns: tasks.returns,
          claimed: tasks.returnPendingAt,
        }),
    );
    const nudges: string[] = [];
    await runDeliveryCheck(
      {
        database,
        workHours: async () => ({
          start: "00:00",
          end: "24:00",
          weekends: true,
          timeZone: "Asia/Shanghai",
        }),
        notify: async () => "sent",
        nudge: async (_tenant: string, _task: string, text: string) => {
          nudges.push(text);
          return "started";
        },
        turnRunning: async () => false,
        agentName: async () => "小助理",
        onlyTenants: [who.id],
      } as unknown as Parameters<typeof runDeliveryCheck>[0],
      new Date(),
    );
    agent.finish();
    expect(said).toEqual(["退回：数字不对"]);
    expect({ ok: returned.ok, ...card, nudges: nudges.length }).toEqual(
      via === "own"
        ? { ok: true, status: "running", returns: 1, claimed: null, nudges: 1 }
        : {
            ok: false,
            status: "awaiting_review",
            returns: 0,
            claimed: null,
            nudges: 0,
          },
    );
  },
);

test("原来的登录安排的活，有一次没查到断没断开：还是原来的登录安排的，断开以后照做", async () => {
  const who = await person();
  let failing = 1;
  configureSignIn({
    database: new Proxy(database, {
      get: (target, key) => {
        if (key === "select" && failing > 0) {
          failing -= 1;
          throw new Error("the connection was lost");
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  try {
    const { runner, agent, ended } = await halfSaid(who, (work) =>
      withArrangedSignIn(who.id, "own", work),
    );
    expect(failing).toBe(0);
    await setCut(who.id);
    expect(await runner.stopTenant(who.id, { keepOwn: true })).toBe(0);
    agent.finish();
    expect(await ended).toBe("我先看看");
  } finally {
    configureSignIn({ database });
  }
});

/**
 * 员工领走一张来源是 `via` 的卡，断开落在：准备开工时；这一轮正要挂到看板卡上，进门时的那次检查已经过了；或者已经
 * 说了半句。
 */
async function cutOnCard(
  via: SignedInWith | null,
  when: "preparing" | "hanging" | "running" | "waiting" = "preparing",
) {
  const who = await person();
  const channelId = `channel-${who.id}`;
  const threadId = `${channelId}-thread`;
  const cards = createBoardCards(database, { maxParallel: () => 9 });
  const cardId = await runAsTenant(who.id, async () => {
    await database.insert(agentProfiles).values({
      agentId: who.agentId,
      ownerUserId: who.id,
      title: "助理",
      roleDescription: "帮忙",
      avatarSeed: "a",
      visibility: "private",
    });
    await database
      .insert(channels)
      .values({ id: channelId, name: "对话", description: "" });
    await database
      .insert(channelMemberships)
      .values({ channelId, userId: who.id });
    await database
      .insert(channelAgents)
      .values({ channelId, agentId: who.agentId });
    await database
      .insert(intelligenceChannelMappings)
      .values({ userId: who.id, channelId, threadId });
    const { id } = await cards.create({
      title: "整理报价",
      role: "助理",
      createdBy: "test",
    });
    await database
      .update(boardCards)
      .set({ signedInWith: via })
      .where(eq(boardCards.id, id));
    return id;
  });
  const board = createTaskProjector(database);
  const { runner, agent, turn } = turnsOf(
    who,
    async () => {
      if (when === "preparing") await disconnect(who.id);
    },
    new PostgresAgentRunner(database, board),
  );
  const delivery = createDelivery(database);
  if (when === "hanging") {
    const { delivery: runnerDelivery } = runner as unknown as {
      delivery: typeof delivery;
    };
    const attachRun = runnerDelivery.attachRun;
    runnerDelivery.attachRun = async (...round) => {
      await disconnect(who.id);
      return attachRun(...round);
    };
  }
  const autonomy = createCardAutonomy({
    cards,
    board,
    delivery,
    rounds: createNudgeRuns({
      database,
      delivery,
      runTurn: turn,
      runner: runner as never,
    } as unknown as Parameters<typeof createNudgeRuns>[0]),
    actorFor: async () => ({ id: who.id }) as never,
    channels: {
      direct: async () => ({ id: channelId, threadId }) as never,
    },
    enabled: () => true,
    maxParallel: () => 1,
  });
  const claim = () => autonomy.claimAndStart(who.id, who.agentId);
  // 跑着的一轮要卡和叫醒员工的都是邮箱，才算邮箱的。
  const started = await (via === "own" && when === "running"
    ? withWorkSignIn(who.id, "own", claim)
    : claim());
  if (when === "running" || when === "waiting") {
    await agent.said.promise;
    if (when === "waiting")
      await runAsTenant(who.id, () =>
        database.update(tasks).set({ status: "needs_action" }),
      );
    await disconnect(who.id);
    await runner.stopTenant(who.id, { keepOwn: true });
  }
  // 断开时该停的自己会停，不用等它做完。
  if (when === "preparing" || via === "own") agent.finish();
  return runAsTenant(who.id, async () => {
    const taskOf = async () => {
      const [task] = await database
        .select({
          id: tasks.id,
          status: tasks.status,
          lastError: tasks.lastError,
          round: tasks.activeRunRef,
        })
        .from(tasks);
      if (!task) throw new Error("没有看板卡");
      return task;
    };
    for (let tries = 0; started && tries < 100; tries += 1) {
      if (agent.ran && (await taskOf()).round === null) break;
      await Bun.sleep(50);
    }
    const [card] = await database
      .select({ status: boardCards.status, taskId: boardCards.taskId })
      .from(boardCards)
      .where(eq(boardCards.id, cardId));
    const { id, round, ...task } = await taskOf();
    return {
      started,
      ran: agent.ran,
      card,
      task,
      round,
      held: await heldSinceCut(database, who.id, id),
    };
  });
}

test.each([
  ["说不清", "unknown"],
  ["没记过", null],
  ["熊宝登录", "xiongbao"],
] as const)(
  "刚领走的卡正在准备开工时断开（来源：%s）：不开工，卡停着等复核，看板卡取消，不再叫人点「再催」",
  async (_, via) => {
    expect(await cutOnCard(via)).toMatchObject({
      started: 0,
      ran: false,
      card: { status: "paused", taskId: null },
      task: { status: "cancelled", lastError: null },
    });
  },
);

test("邮箱放的卡正在准备开工时断开：照常开工", async () => {
  expect(await cutOnCard("own")).toMatchObject({
    started: 1,
    ran: true,
    card: { status: "claimed", taskId: expect.any(String) },
    task: { status: "running" },
  });
});

test.each(["hanging", "running"] as const)(
  "卡上的一轮已经开跑才断开（%s）：停下，不自己催员工接着做，卡上写着为什么",
  async (when) => {
    expect(await cutOnCard("unknown", when)).toMatchObject({
      ran: true,
      task: { status: "running", lastError: CARD_CUT_REASON },
      round: null,
      held: true,
    });
  },
  15_000,
);

test("断开时卡正停着等本人许可：一样记下，不自己催；卡上还是等他许可，不叫他点那里没有的「再催」", async () => {
  expect(await cutOnCard("unknown", "waiting")).toMatchObject({
    task: { status: "needs_action", lastError: null },
    round: null,
    held: true,
  });
}, 15_000);

test("邮箱放的卡跑着时断开：没被停，照常说完，之后照常检查交付", async () => {
  expect(await cutOnCard("own", "running")).toMatchObject({
    ran: true,
    task: { status: "running", lastError: null },
    round: null,
    held: false,
  });
}, 15_000);

/** 断开时停下的一轮，收尾时手上有这件活。`before`、`after`：断开前后发生的事。 */
async function roundEndsAtCut(
  steps: {
    before?: (at: CutRound) => Promise<unknown>;
    after?: (at: CutRound) => Promise<unknown>;
  },
  {
    failed = true,
    onlyAccount = false,
    own = false,
  }: {
    failed?: boolean;
    /** 他只有熊宝账号这一种登录：断开就是整个人停用。 */
    onlyAccount?: boolean;
    /** 这一轮是邮箱安排的，断开不停它。 */
    own?: boolean;
  } = {},
) {
  const who = await person(onlyAccount);
  const delivery = createDelivery(database);
  const runId = randomUUID();
  const [card] = await runAsTenant(who.id, () =>
    database
      .insert(tasks)
      .values({
        title: "核对发票",
        source: "chat",
        status: "running",
        executorAgentId: who.agentId,
      })
      .returning({ id: tasks.id }),
  );
  if (!card) throw new Error("没有看板卡");
  const at: CutRound = {
    delivery,
    tenantId: who.id,
    taskId: card.id,
    agentId: who.agentId,
    runId,
  };
  if (!own) noteRunEndsWithAccount(runId, who.id);
  await steps.before?.(at);
  await (onlyAccount ? setCut(who.id) : disconnect(who.id));
  await steps.after?.(at);
  await delivery.runEnded(who.id, card.id, {
    runId,
    failed,
    ...(failed ? { error: "模型没接上" } : {}),
  });
  return runAsTenant(who.id, async () => {
    const [task] = await database
      .select({ status: tasks.status, lastError: tasks.lastError })
      .from(tasks)
      .where(eq(tasks.id, card.id));
    const lines = await listTaskEvents(database, {
      tenantId: who.id,
      taskId: card.id,
    });
    return {
      ...task,
      held: await heldSinceCut(database, who.id, card.id),
      ended: lines
        .filter(({ detail }) => detail?.runId === runId)
        .map(({ kind }) => kind)
        .filter((kind) => kind === "run_ended" || kind === "run_failed"),
    };
  });
}
type CutRound = {
  delivery: ReturnType<typeof createDelivery>;
  tenantId: string;
  taskId: string;
  agentId: string;
  runId: string;
};
const takeOn = ({ delivery, tenantId, taskId, agentId, runId }: CutRound) =>
  delivery.accept(tenantId, taskId, {
    runId,
    actor: `agent:${agentId}`,
    threadRef: `thread-${tenantId}`,
    dueAt: null,
  });
const follow = ({ delivery, tenantId, taskId, agentId }: CutRound) =>
  delivery.markTracked(tenantId, taskId, `agent:${agentId}`);
const nudged = ({ tenantId, taskId }: CutRound) =>
  runAsTenant(tenantId, () =>
    appendTaskEvent(database, {
      tenantId,
      taskId,
      kind: "nudged",
      actor: `user:${tenantId}`,
    }),
  );

test.each([
  ["断开以后、停下以前才接下的", { after: takeOn }, true],
  ["断开以后、停下以前才派出的", { after: follow }, true],
  ["断开以前接下、断开时记过的", { before: takeOn }, true],
  ["断开时记过、本人已经又催过的", { before: takeOn, after: nudged }, false],
  [
    "断开以后别的一轮接下的",
    { after: (at: CutRound) => takeOn({ ...at, runId: randomUUID() }) },
    false,
  ],
] as const)(
  "断开停下的一轮收尾时，手上的活是%s：等不等本人看过",
  async (_, steps, held) => {
    expect(await roundEndsAtCut(steps)).toMatchObject({
      status: "running",
      held,
      ended: ["run_failed"],
      ...(held ? { lastError: CARD_CUT_REASON } : {}),
    });
  },
);

test("赶在断开停下以前说完的：照实记说完了；没交的等本人看过，已经交了的不挂着断开的原因", async () => {
  expect(await roundEndsAtCut({ before: takeOn }, { failed: false })).toEqual({
    status: "running",
    lastError: CARD_CUT_REASON,
    held: true,
    ended: ["run_ended"],
  });
  const handIn = ({ taskId }: CutRound) =>
    asPlatform(() =>
      database
        .update(tasks)
        .set({ status: "awaiting_review" })
        .where(eq(tasks.id, taskId)),
    );
  expect(
    await roundEndsAtCut({ before: takeOn, after: handIn }, { failed: false }),
  ).toMatchObject({
    status: "awaiting_review",
    lastError: null,
    ended: ["run_ended"],
  });
});

test("邮箱安排的一轮断开时跑着，后来自己出错了：和平时一样记出错，照常检查交付", async () => {
  expect(await roundEndsAtCut({ before: takeOn }, { own: true })).toEqual({
    status: "running",
    lastError: "模型没接上",
    held: false,
    ended: ["run_failed"],
  });
});

test("断开时跑着的一轮，随后被别的一轮接替：它怎么收的尾没人知道，这件活还停着等本人看", async () => {
  const next = ({ delivery, tenantId, taskId }: CutRound) =>
    delivery.attachRun(tenantId, taskId, randomUUID());
  expect(await roundEndsAtCut({ before: takeOn, after: next })).toMatchObject({
    held: true,
    ended: ["run_failed"],
  });
});

test("只有熊宝账号的人停用时，同一轮才接下的活：不记成等他复核，恢复以后照常检查", async () => {
  expect(
    await roundEndsAtCut({ after: takeOn }, { onlyAccount: true }),
  ).toMatchObject({ status: "running", lastError: "模型没接上", held: false });
});
