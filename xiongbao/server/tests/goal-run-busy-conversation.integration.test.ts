import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { AbstractAgent, type RunAgentInput } from "@ag-ui/client";
import { and, eq, inArray } from "drizzle-orm";
import { EMPTY } from "rxjs";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { PERSON_QUESTION_WAITING } from "../src/approvals/question-resume";
import type { Resumed } from "../src/audit";
import { createDatabase } from "../src/db/client";
import { approvalRequests } from "../src/db/schema";
import { agents, users } from "../src/db/schema/core";
import { responsibilityRuns } from "../src/db/schema/responsibilities";
import { workItems } from "../src/db/schema/work";
import { giveUpWaiting } from "../src/devices/queue";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createServerResponsibilityEngine } from "../src/responsibilities/wiring";
import { runAsTenant } from "../src/tenant/context";
import { momentAgo } from "../src/threads/called-off";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import {
  afterAll,
  beforeAll,
  beforeEach,
  test,
} from "./support/platform-frame";

/**
 * A goal's run started while another run has its conversation.
 *
 * FOUND LIVE: "Create a goal … then run it now" in one message started the goal's run while the
 * Bot was still answering in that conversation. Intelligence refused the run's lock with 409
 * `THREAD_LOCK_FAILED`, marked retryable, and the run was recorded as failed with the platform's
 * response body as its reason.
 *
 * Real: PostgreSQL, the goal store and the work queue, the engine the server builds
 * (`createServerResponsibilityEngine`) and the headless turn it runs. Intelligence and the agent
 * runner are stand-ins; the refusal is the one Intelligence sent on that run, as the runtime's
 * client raises it.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `goal-run-busy-${randomUUID()}`;
const ownerId = `${prefix}-owner`;
const botId = `${prefix}-bot`;
const channelId = `${prefix}-channel`;
const threadId = `${prefix}-thread`;

const store = createResponsibilityStore(database, {
  async resolveTarget(owner, bot, channel) {
    return owner === ownerId && bot === botId && channel === channelId
      ? { threadId }
      : null;
  },
});

/** The runtime's `PlatformRequestError`, which `@copilotkit/runtime` does not export. */
class PlatformRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable?: boolean,
    readonly code?: string,
  ) {
    super(message);
    this.name = "PlatformRequestError";
  }
}

/** Intelligence's answer to the run's lock while the Bot was still answering, word for word. */
function lockRefused(retryable = true) {
  const body = JSON.stringify({
    error: {
      code: "THREAD_LOCK_FAILED",
      message: "Thread is already locked by another runner.",
      category: "conflict",
      retryable,
    },
    requestId: "9f62408a-71cc-49fb-9f43-0160cc8394db",
    traceId: "d7c2a4c678fd63c8b497a237fbe82c6f",
  });
  return new PlatformRequestError(
    `Intelligence platform error 409: ${body}`,
    409,
    retryable,
  );
}

class Agent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

/** Refuse the lock this many times, then hand it over. */
let busyFor = 0;
let retryable = true;
const acquired: string[] = [];
const replies: string[] = [];
/** What the Bot said in its conversation without a turn. */
const said: string[] = [];
/** Whose doing each turn was, as the tools it calls are told. */
const initiators: unknown[] = [];

const intelligence = {
  getOrCreateThread: async () => ({}),
  getThreadMessages: async () => ({ messages: [] }),
  ɵacquireThreadLock: async (input: { runId: string; threadId: string }) => {
    if (busyFor > 0) {
      busyFor -= 1;
      throw lockRefused(retryable);
    }
    acquired.push(input.runId);
    return { ...input, joinToken: "token" };
  },
  ɵrenewThreadLock: async () => ({ ttlSeconds: 120 }),
  ɵcleanupThreadLock: async () => undefined,
};

const engine = createServerResponsibilityEngine({
  database,
  responsibilityStore: store,
  routineIntelligence: intelligence as never,
  routineAgentRunner: {
    run: (request: { agent: AbstractAgent; input: RunAgentInput }) => ({
      subscribe(observer: { complete(): void }) {
        request.agent.setMessages([
          ...request.agent.messages,
          {
            id: `reply-${request.input.runId}`,
            role: "assistant",
            content: "Checked the releases.",
          },
        ]);
        observer.complete();
        return { unsubscribe() {} };
      },
    }),
    stop: async () => true,
  } as never,
  componentCatalog: { names: new Set(), toolsForTurn: async () => [] },
  buildAgentFor: async ({ initiator }) => {
    initiators.push(initiator);
    return new Agent({ agentId: botId });
  },
  actorFor: async (id) => ({ id, role: "user" }),
  computerGateway: undefined,
  agentProfileStore: {} as never,
  bootAuditStore: {} as never,
  signInService: undefined,
  channelStore: { recordActivity: async () => undefined } as never,
  notify: async (_scope, input) => {
    replies.push(input.text);
  },
  say: async ({ tenantId, agentId, threadId: where, text }) => {
    expect([tenantId, agentId, where]).toEqual([ownerId, botId, threadId]);
    if (busyFor > 0) return false;
    said.push(text);
    return true;
  },
  // The real waits double from five seconds; these are a millisecond, three tries.
  busyRetry: { firstMs: 1, maxMs: 1, tries: 3 },
});

const runIds: string[] = [];

/** Start a run of a new goal, as Run now does. */
async function runNow() {
  const goal = await store.create(ownerId, {
    agentId: botId,
    channelId,
    title: "Watch XiongBao releases",
    instruction: "Check the releases page.",
    successCriteria: "Each new release is reported.",
    trial: false,
  });
  const { runIds: [runId] = [] } = await engine.ingest({
    ownerUserId: ownerId,
    responsibilityId: goal.id,
    source: "manual",
    externalId: randomUUID(),
    type: "requested",
    payload: {},
  });
  if (!runId) throw new Error("Expected a queued run.");
  runIds.push(runId);
  return runId;
}

async function runOf(runId: string) {
  const [run] = await database
    .select()
    .from(responsibilityRuns)
    .where(eq(responsibilityRuns.id, runId));
  if (!run) throw new Error("The run is gone.");
  return run;
}

/** One sweep of the goal engine, as the server's goal sweep runs it, after any wait has passed. */
async function sweep() {
  await Bun.sleep(5);
  return engine.dispatch({ owner: `${prefix}-sweep`, limit: 50 });
}

beforeAll(async () => {
  await database
    .insert(users)
    .values({ id: ownerId, email: `${ownerId}@example.test` });
  await database.insert(agents).values({
    id: botId,
    name: "Goal run busy test Bot",
    type: "built_in",
    configuration: {},
  });
});

beforeEach(() => {
  busyFor = 0;
  retryable = true;
  acquired.length = 0;
  replies.length = 0;
  said.length = 0;
  initiators.length = 0;
});

afterAll(async () => {
  if (runIds.length)
    await database
      .delete(workItems)
      .where(
        and(
          eq(workItems.kind, "responsibility.run"),
          inArray(workItems.key, runIds),
        ),
      );
  await database.delete(users).where(eq(users.id, ownerId));
  await database.delete(agents).where(eq(agents.id, botId));
  await database.$client.end({ timeout: 5 });
});

test("a run refused because its conversation is busy waits, then runs once it is free", async () => {
  busyFor = 2;
  const runId = await runNow();

  const first = await sweep();
  expect(first.busy).toContain(runId);
  expect(first.failed.map((failure) => failure.runId)).not.toContain(runId);
  // Back in the queue, not failed: nothing ran.
  expect((await runOf(runId)).status).toBe("queued");

  expect((await sweep()).busy).toContain(runId);
  const third = await sweep();
  expect(third.succeeded).toContain(runId);

  const run = await runOf(runId);
  expect(run.status).toBe("succeeded");
  expect(run.error).toBeNull();
  expect(run.replyText).toBe("Checked the releases.");
  expect(acquired).toHaveLength(1);
  expect(replies).toEqual(["Checked the releases."]);
});

/*
 * What it does then counts from there (`threads/called-off.ts`): the run may wait for its conversation, and
 * they may say 「停止」 meanwhile. What it switches off is their word where they had told it something
 * (`switchedOffBy` in agents/run-mode.ts).
 */
const AT = "2026-12-01T08:00:00.000Z";
test.each([
  [PERSON_QUESTION_WAITING, { said: true, at: AT }, { said: true, at: AT }],
  // Answered under a version that did not say when.
  [PERSON_QUESTION_WAITING, undefined, { said: true }],
  ["approval", { at: AT }, { at: AT }],
  ["approval", { turn: "the-turn-before" }, { turn: "the-turn-before" }],
  ["approval", undefined, undefined],
] as const)(
  "a run that waited on %s and is answered with %j goes on knowing how its person came back to it",
  async (kind, given, resumed) => {
    const runId = await runNow();
    await sweep();
    const { responsibilityId } = await runOf(runId);
    const own = { kind: "responsibility", id: responsibilityId };
    const toolCallId = `call-${runId}`;
    await database
      .update(responsibilityRuns)
      .set({
        status: "waiting",
        waiting: {
          kind,
          continuation: {
            runId,
            threadId: `${prefix}-thread`,
            toolCallId,
            toolName: "a_tool",
            args: {},
            messages: [{ id: "u", role: "user", content: "do it" }],
            state: {},
            context: [],
            forwardedProps: {},
            initiator: own,
          },
        },
      })
      .where(eq(responsibilityRuns.id, runId));
    expect(
      await store.resumeWaiting(
        ownerId,
        runId,
        { content: "The person answered: 把它停掉。" },
        given,
      ),
    ).toBe(true);
    await sweep();
    expect(initiators).toEqual([
      own,
      { ...own, ...(resumed ? { resumed } : {}) },
    ]);
  },
);

/** The run waited on its person, who has just come back to it. */
async function comesBack(
  runId: string,
  waiting: Record<string, unknown>,
  resumed: Resumed | undefined,
  answeredAt?: string,
) {
  await database
    .update(responsibilityRuns)
    .set({
      status: "waiting",
      waiting: {
        continuation: {
          runId,
          threadId,
          toolCallId: `call-${runId}`,
          toolName: "a_tool",
          args: {},
          messages: [{ id: "u", role: "user", content: "do it" }],
          state: {},
          context: [],
          forwardedProps: {},
        },
        ...waiting,
      } as never,
    })
    .where(eq(responsibilityRuns.id, runId));
  expect(
    await store.resumeWaiting(
      ownerId,
      runId,
      { content: "好的。" },
      resumed,
      answeredAt,
    ),
  ).toBe(true);
}
/** A step of the run its person approved, and which was done. */
async function carriedOut(runId: string) {
  const approvalId = randomUUID();
  await runAsTenant(ownerId, () =>
    database.insert(approvalRequests).values({
      id: approvalId,
      ownerUserId: ownerId,
      runId,
      toolCallId: `call-${runId}`,
      actionDigest: approvalId,
      action: { threadId, toolRef: "mail/send" } as never,
      status: "consumed",
      decision: "allow_once",
      consumedAt: new Date(),
      result: { content: "已发送" } as never,
    }),
  );
  return approvalId;
}
const stops = () =>
  runAsTenant(ownerId, () =>
    database.transaction((transaction) =>
      giveUpWaiting(transaction, ownerId, { threadId }),
    ),
  );

test("answered, and stopped while the run waits for its conversation: it does not begin, and says so once it can", async () => {
  const runId = await runNow();
  await sweep();
  acquired.length = 0;
  replies.length = 0;
  await comesBack(
    runId,
    { kind: PERSON_QUESTION_WAITING },
    { said: true, at: await momentAgo(database, 0) },
  );
  busyFor = 1;
  expect((await sweep()).busy).toContain(runId);
  await stops();
  // Still in use: it is said later, and nothing is settled before.
  busyFor = 1;
  expect((await sweep()).busy).toContain(runId);
  expect((await runOf(runId)).status).toBe("queued");
  busyFor = 0;
  expect((await sweep()).skipped).toContain(runId);
  await sweep();

  expect(acquired).toEqual([]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("还没轮到接着做，你就按了停止");
  expect(replies).toEqual(said);
  expect(await runOf(runId)).toMatchObject({
    status: "skipped",
    error: said[0],
  });
});

test("approved and carried out, and stopped before the goal went on: what became of the step is said", async () => {
  const runId = await runNow();
  await sweep();
  acquired.length = 0;
  const approvalId = await carriedOut(runId);
  await comesBack(
    runId,
    { kind: "approval", approvalId },
    { at: await momentAgo(database, 0) },
  );
  await stops();
  expect((await sweep()).skipped).toContain(runId);
  expect(acquired).toEqual([]);
  expect(said).toEqual([
    "这一步已经执行了，之后你就按了停止，所以没有接着做后面的。",
  ]);
});

test("they said no, and stopped it before the goal went on with that: it does not begin", async () => {
  const runId = await runNow();
  await sweep();
  acquired.length = 0;
  await comesBack(
    runId,
    { kind: "sign_in" },
    { turn: runId },
    await momentAgo(database, 0),
  );
  await stops();
  expect((await sweep()).skipped).toContain(runId);
  expect(acquired).toEqual([]);
  expect(said[0]).toContain("你就按了停止");
});

test("answered a question, stopped, and later said no to a step: the goal goes on with their no", async () => {
  const runId = await runNow();
  await sweep();
  acquired.length = 0;
  const answered = await momentAgo(database, 0);
  await stops();
  // What it goes on as is still the answer; when they last decided is the no.
  await comesBack(
    runId,
    { kind: "approval", approvalId: randomUUID() },
    { said: true, at: answered },
    await momentAgo(database, 0),
  );
  expect((await sweep()).succeeded).toContain(runId);
  expect(said).toEqual([]);
});

test("the employee paused before they approved a step, and still: that it was carried out is said", async () => {
  const lifecycle = createBotLifecycleStore(database);
  configureBotLifecycle({ database });
  try {
    const runId = await runNow();
    await sweep();
    acquired.length = 0;
    await runAsTenant(ownerId, () => lifecycle.pause(ownerId, botId));
    const approvalId = await carriedOut(runId);
    const at = await momentAgo(database, 0);
    await comesBack(runId, { kind: "approval", approvalId }, { at }, at);
    expect((await sweep()).skipped).toContain(runId);
    expect(acquired).toEqual([]);
    expect(said).toEqual([
      "这一步已经执行了，这位员工还暂停着，所以没有接着做后面的。",
    ]);
    expect(await runOf(runId)).toMatchObject({
      status: "skipped",
      error: said[0],
    });
  } finally {
    await runAsTenant(ownerId, () => lifecycle.resume(ownerId, botId));
    resetBotLifecycleForTests();
  }
});

test("the goal or its employee paused after the answer, and left so: they are told, once", async () => {
  const lifecycle = createBotLifecycleStore(database);
  configureBotLifecycle({ database });
  const goalOf = async (runId: string) =>
    (await runOf(runId)).responsibilityId as string;
  try {
    for (const [off, on, why] of [
      [
        async () => {
          await runAsTenant(ownerId, () => lifecycle.pause(ownerId, botId));
        },
        async () => {
          await runAsTenant(ownerId, () => lifecycle.resume(ownerId, botId));
        },
        "这位员工就被暂停了",
      ],
      [
        async (runId: string) => {
          await store.transition(ownerId, await goalOf(runId), "paused");
        },
        async (runId: string) => {
          await store.transition(ownerId, await goalOf(runId), "active");
        },
        "这个长期目标就暂停或删除了",
      ],
      // By the server, after too many failures: nobody took it back, and it does not go on either.
      [
        async (runId: string) => {
          await store.transition(ownerId, await goalOf(runId), "paused", {
            byItself: true,
          });
        },
        async (runId: string) => {
          await store.transition(ownerId, await goalOf(runId), "active");
        },
        "这个长期目标已经停下或结束了",
      ],
    ] as const) {
      said.length = 0;
      const runId = await runNow();
      await sweep();
      acquired.length = 0;
      await comesBack(
        runId,
        { kind: PERSON_QUESTION_WAITING },
        { said: true, at: await momentAgo(database, 0) },
      );
      await off(runId);
      busyFor = 1;
      expect((await sweep()).busy).toContain(runId);
      busyFor = 0;
      expect((await sweep()).skipped).toContain(runId);
      await sweep();
      await on(runId);
      expect(acquired).toEqual([]);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(why);
      expect((await runOf(runId)).status).toBe("skipped");
    }
  } finally {
    resetBotLifecycleForTests();
  }
});

test("「暂不」 after an approval that was carried out is about the computer: the goal goes on", async () => {
  const runId = await runNow();
  await sweep();
  acquired.length = 0;
  await comesBack(
    runId,
    { kind: "approval", approvalId: randomUUID() },
    { at: await momentAgo(database, 0) },
  );
  await runAsTenant(ownerId, () =>
    database.transaction((transaction) =>
      giveUpWaiting(transaction, ownerId, { cardIn: [threadId] }),
    ),
  );
  expect((await sweep()).succeeded).toContain(runId);
  expect(said).toEqual([]);
});

test("stopped before they answered, or the time of the answer unknown: the run goes on", async () => {
  await stops();
  for (const resumed of [
    { said: true, at: await momentAgo(database, 0) } as const,
    undefined,
  ]) {
    const runId = await runNow();
    await sweep();
    acquired.length = 0;
    await comesBack(runId, { kind: PERSON_QUESTION_WAITING }, resumed);
    if (!resumed) await stops();
    expect((await sweep()).succeeded).toContain(runId);
    expect(acquired).toHaveLength(1);
  }
  expect(said).toEqual([]);
});

test("a conversation that stays busy past the waits fails the run in words a person reads", async () => {
  busyFor = Number.POSITIVE_INFINITY;
  const runId = await runNow();

  for (let sweepCount = 0; sweepCount < 3; sweepCount += 1)
    expect((await sweep()).busy).toContain(runId);
  const last = await sweep();
  expect(last.failed.map((failure) => failure.runId)).toContain(runId);

  const run = await runOf(runId);
  expect(run.status).toBe("failed");
  expect(run.error).toBe(
    "This goal's conversation was busy for about a minute, so the run never started and nothing was done. Run the goal again when the conversation is free.",
  );
  expect(run.error).not.toContain("Intelligence platform error");
  expect(acquired).toEqual([]);
});

test("a refusal the platform marks as not retryable is not waited out", async () => {
  busyFor = 1;
  retryable = false;
  const runId = await runNow();

  const report = await sweep();
  expect(report.busy).not.toContain(runId);
  expect(report.failed.map((failure) => failure.runId)).toContain(runId);
  expect((await runOf(runId)).status).toBe("failed");
});
