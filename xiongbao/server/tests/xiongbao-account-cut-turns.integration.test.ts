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
import { sayWhereHopWasAsked } from "../src/agents/handoff-wiring";
import { createGroupStore, GROUP_TURN_KIND } from "../src/channels/group";
import { createDatabase } from "../src/db/client";
import {
  agents,
  channels,
  threads,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createTurnRunner } from "../src/routines/run-turn";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  NOBODY,
  type SignedInWith,
  stoppedInQueue,
  withQueuedSignIn,
  withSignInFrame,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createWorkQueue } from "../src/work/queue";
import {
  configureSignIn,
  endedAtCut,
  markedAtCut,
  noteRunEndsWithAccount,
  QUEUED_CUT_REASON,
  stopQueuedTurns,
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
async function person() {
  const id = randomUUID();
  const agentId = `bot-${id}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@cut.test` }),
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
      accountId: randomUUID(),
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
  readonly said = Promise.withResolvers<void>();
  readonly #finish = Promise.withResolvers<void>();
  finish = () => this.#finish.resolve();
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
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
      delta: "我先看看",
    });
    emit({ type: EventType.TEXT_MESSAGE_END, messageId });
    this.messages = [
      ...this.messages,
      { id: messageId, role: "assistant", content: "我先看看" },
    ] as typeof this.messages;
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

/** 开一轮，等它说了半句。 */
async function halfSaid(
  { id, agentId }: { id: string; agentId: string },
  within: <T>(work: () => T) => T = (work) => work(),
) {
  const runner = new PostgresAgentRunner(database);
  const agent = new HalfSaid({ agentId });
  const runId = randomUUID();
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
  await agent.said.promise;
  return { runner, agent, runId, ended };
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
