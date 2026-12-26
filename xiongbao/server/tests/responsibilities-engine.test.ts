import { describe, expect, test } from "bun:test";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import {
  BUSY_RETRY,
  createResponsibilityEngine,
  NEVER_STARTED,
  type RunResponsibilityTurn,
} from "../src/responsibilities/engine";
import {
  parseResponsibilityEvent,
  parseResponsibilityInput,
  type ResponsibilityRunContext,
  type ResponsibilityRunOutcome,
} from "../src/responsibilities/types";
import { VOIDED_REASON } from "../src/tenant/voided";
import {
  type HoldConversation,
  NEVER_FREE_REASON,
} from "../src/threads/one-at-a-time";
import type { WorkItem } from "../src/work/queue";

function runContext(): ResponsibilityRunContext {
  return {
    runId: "run-1",
    responsibilityId: "goal-1",
    ownerUserId: "person-1",
    // Tenants are 1:1 with people, so the goal's run is the owner's.
    tenantId: "person-1",
    agentId: "bot-1",
    channelId: "channel-1",
    threadId: "thread-1",
    instruction: "Produce the quarterly graph",
    successCriteria: "Graph is visible",
    progress: "",
    eventId: "event-1",
    event: { source: "github", type: "issue.opened", payload: { number: 8 } },
    continuation: null,
  };
}

function fixture(
  runTurn: (
    input: ResponsibilityRunContext & { signal: AbortSignal },
  ) => Promise<{ replyText: string; stopped?: true }>,
) {
  const outcomes: ResponsibilityRunOutcome[] = [];
  const replied: string[] = [];
  const finished: string[] = [];
  const context = runContext();
  let available = true;
  const item: WorkItem = {
    kind: "responsibility.run",
    key: "run-1",
    tenantId: "person-1",
    payload: { runId: "run-1" },
    attempts: 1,
  };
  const engine = createResponsibilityEngine({
    store: {
      async ingestEvent() {
        return { eventId: "event-1", duplicate: false, runIds: ["run-1"] };
      },
      async beginRun() {
        if (!available) return null;
        available = false;
        return context;
      },
      async settleRun(_id, outcome) {
        outcomes.push(outcome);
      },
      async requeueRun() {
        return false;
      },
    },
    queue: {
      async claim() {
        return [item];
      },
      async renew() {
        return true;
      },
      async finish(input) {
        finished.push(input.key);
        return true;
      },
      async release() {
        return false;
      },
    },
    runTurn,
    onReply: async (_run, text) => void replied.push(text),
  });
  return { engine, outcomes, finished, replied };
}

test("validates finite goals and authenticated normalized event shape", () => {
  expect(() =>
    parseResponsibilityInput({
      agentId: "bot",
      channelId: "channel",
      title: " ",
      instruction: "do",
      successCriteria: "done",
    }),
  ).toThrow();
  expect(() =>
    parseResponsibilityEvent({
      ownerUserId: "person",
      source: "github",
      externalId: "",
      type: "issue",
      payload: {},
    }),
  ).toThrow();
  expect(
    parseResponsibilityInput({
      agentId: "bot",
      channelId: "channel",
      title: "Quarterly graph",
      instruction: "Draw graph",
      successCriteria: "Graph is visible",
      subscriptions: [{ source: "github", eventType: "issue.opened" }],
    }).subscriptions,
  ).toHaveLength(1);
});

test("runs the selected owned Bot once and preserves its progress reply", async () => {
  const received: ResponsibilityRunContext[] = [];
  const { engine, outcomes, finished } = fixture(async (input) => {
    received.push(input);
    return { replyText: "The quarterly graph is ready." };
  });
  await engine.dispatch({ owner: "replica-1" });
  await engine.dispatch({ owner: "replica-2" });
  expect(received).toHaveLength(1);
  expect(received[0]?.agentId).toBe("bot-1");
  expect(outcomes).toEqual([
    { status: "succeeded", replyText: "The quarterly graph is ready." },
  ]);
  expect(finished).toEqual(["run-1", "run-1"]);
});

test("suspension persists the canonical waiting action and does not retry", async () => {
  let calls = 0;
  const waiting = {
    kind: "approval",
    requestId: "approval-1",
    toolCallId: "tool-1",
    args: { destination: "team" },
    runId: "canonical-run",
  };
  const { engine, outcomes } = fixture(async () => {
    calls += 1;
    throw new HeadlessToolSuspension("Approve this message", waiting);
  });
  const report = await engine.dispatch({ owner: "replica-1" });
  await engine.dispatch({ owner: "replica-2" });
  expect(calls).toBe(1);
  expect(report.waiting).toEqual(["run-1"]);
  expect(outcomes).toEqual([
    { status: "waiting", waiting, error: "Approve this message" },
  ]);
});

test("a failed selected-agent turn is recorded and never silently retried", async () => {
  let calls = 0;
  const { engine, outcomes } = fixture(async () => {
    calls += 1;
    throw new Error("Agent transport unavailable");
  });
  const report = await engine.dispatch({ owner: "replica-1" });
  await engine.dispatch({ owner: "replica-2" });
  expect(calls).toBe(1);
  expect(report.failed).toEqual([
    { runId: "run-1", error: "Agent transport unavailable" },
  ]);
  expect(outcomes).toEqual([
    { status: "failed", error: "Agent transport unavailable" },
  ]);
});

test("a turn its person stopped half-way did not reach the goal: its half reply is neither the result nor sent, and it is not retried", async () => {
  let calls = 0;
  const { engine, outcomes, replied } = fixture(async () => {
    calls += 1;
    return { replyText: "我先看看", stopped: true };
  });
  const report = await engine.dispatch({ owner: "replica-1" });
  await engine.dispatch({ owner: "replica-2" });
  expect(calls).toBe(1);
  expect(report).toMatchObject({
    succeeded: [],
    failed: [{ runId: "run-1", error: RUN_ENDED_EARLY }],
  });
  expect(outcomes).toEqual([{ status: "failed", error: RUN_ENDED_EARLY }]);
  expect(replied).toEqual([]);
});

/**
 * The task board an event-triggered goal leaves behind (ticket 020, spec C2).
 *
 * A separate fixture rather than the shared one, because everything above this line is about the
 * lease and the retry arithmetic — and those tests must keep proving what they prove whether or not
 * a board is wired in. A deployment with no board still has to run its goals.
 */
type Board = Pick<
  import("../src/tasks/projector").TaskProjector,
  "opened" | "finished"
>;

function cardFixture(
  runTurn: (
    input: Parameters<RunResponsibilityTurn>[0],
  ) => Promise<{ replyText: string }>,
  options: {
    overQuota?: boolean;
    trial?: boolean;
    /** What its queue row says of earlier tries: it was put back to wait, its card open. */
    waited?: Record<string, unknown>;
    calledOff?: "gone" | "banned" | "cut";
    /** Take its conversation, or say it is in use; nothing to take when absent. */
    hold?: HoldConversation;
    /** Carried on after a person's answer. */
    answered?: boolean;
    cardFails?: boolean;
  } = {},
) {
  const cards: { kind: string; [key: string]: unknown }[] = [];
  const outcomes: ResponsibilityRunOutcome[] = [];
  const finished: string[] = [];
  const context: ResponsibilityRunContext = {
    ...runContext(),
    ...(options.trial ? { trial: true } : {}),
    ...(options.answered
      ? {
          continuation: {
            waiting: { kind: "computer_sign_in", signInRequestId: "s" },
            response: "ok",
          },
        }
      : {}),
  };
  const item: WorkItem = {
    kind: "responsibility.run",
    key: "run-1",
    tenantId: "person-1",
    payload: { runId: "run-1", ...options.waited },
    attempts: 1,
  };
  const board: Board = {
    async opened(input) {
      if (options.cardFails) throw new Error("Connection closed");
      cards.push({ kind: "opened", ...input });
      return "task-1";
    },
    async finished(input) {
      cards.push({ kind: "finished", ...input });
    },
  };
  let asked = 0;
  const said: string[] = [];
  const engine = createResponsibilityEngine({
    store: {
      async ingestEvent() {
        return { eventId: "event-1", duplicate: false, runIds: ["run-1"] };
      },
      async beginRun() {
        return options.calledOff === "gone" ? null : context;
      },
      async settleRun(_id, outcome) {
        outcomes.push(outcome);
      },
      async requeueRun() {
        return Boolean(options.hold);
      },
    },
    queue: {
      async claim() {
        return [item];
      },
      async renew() {
        return true;
      },
      async finish(input) {
        finished.push(input.key);
        return true;
      },
      async release(input) {
        if (!options.hold) return false;
        item.payload = { ...item.payload, ...input.payload };
        return true;
      },
    },
    runTurn,
    ...(options.hold ? { hold: options.hold } : {}),
    onReply: async (_context, text) => {
      said.push(text);
    },
    board,
    quota: {
      async assertCapacity() {
        asked += 1;
        if (options.overQuota) {
          const { QuotaExceeded } = await import("../src/quota/limits");
          throw new QuotaExceeded("tasksPerMonth", 50, 50, "Free");
        }
      },
    } as unknown as import("../src/quota/limits").QuotaService,
    deviceIdOf: async () => "laptop-1",
    accessRevokedOf: async () => options.calledOff === "banned",
    signInOf: async () => ({
      via: "xiongbao",
      cut: options.calledOff === "cut",
    }),
  });
  return { engine, cards, outcomes, finished, said, item, asked: () => asked };
}

test("an event that woke a coworker opens one card and closes it on the same run", async () => {
  const { engine, cards, outcomes } = cardFixture(async () => ({
    replyText: "The quarterly graph is ready.",
  }));

  await engine.dispatch({ owner: "replica-1" });

  expect(cards[0]).toMatchObject({
    kind: "opened",
    tenantId: "person-1",
    executorAgentId: "bot-1",
    source: "responsibility",
    // Story C2: the 自主工作 lane's sub-label (职责) reads this, not the lane.
    triggerSource: "responsibility",
    channelRef: "channel-1",
    runRef: "run-1",
    // Device mode: the board has to say which machine the work happened on, the same fact a chat
    // run carries, or the machine filter answers differently depending on how the work started.
    deviceId: "laptop-1",
  });
  expect(cards[1]).toMatchObject({
    kind: "finished",
    tenantId: "person-1",
    runRef: "run-1",
  });
  expect(outcomes[0]).toMatchObject({ status: "succeeded" });
});

test("a goal on trial says so on its card, so the person checks what it would have done", async () => {
  const live = cardFixture(async () => ({ replyText: "Done." }));
  await live.engine.dispatch({ owner: "replica-1" });
  expect(live.cards[0]?.title).toBe("Produce the quarterly graph");

  const trial = cardFixture(async () => ({ replyText: "Would have…" }), {
    trial: true,
  });
  await trial.engine.dispatch({ owner: "replica-1" });
  expect(trial.cards[0]?.title).toBe("试运行：Produce the quarterly graph");
});

test("a goal that failed closes its card as failed", async () => {
  const { engine, cards } = cardFixture(async () => {
    throw new Error("the model refused");
  });

  await engine.dispatch({ owner: "replica-1" });

  expect(cards[1]).toMatchObject({ kind: "finished", failed: true });
});

test("a goal waiting on a person reviews, and is not filed against an approval it does not have", async () => {
  const { engine, cards } = cardFixture(async () => {
    throw new HeadlessToolSuspension("Approve this message", {
      kind: "approval",
      requestId: "approval-1",
    });
  });

  await engine.dispatch({ owner: "replica-1" });

  // `finished` without `failed` is the review lane. Nothing here writes an approval id: the card is
  // not held against a row nobody created.
  expect(cards[1]).toMatchObject({ kind: "finished" });
  expect(cards[1]).not.toMatchObject({ failed: true });
});

test("a goal that waited is in the month's count already: its own card does not refuse it", async () => {
  for (const waited of [
    { busyRetries: 3 },
    { offlineRetries: 1 },
    { failedRetries: 1 },
  ]) {
    const { engine, outcomes, asked } = cardFixture(
      async () => ({ replyText: "Done." }),
      { overQuota: true, waited },
    );
    await engine.dispatch({ owner: "replica-1" });
    expect(asked()).toBe(0);
    expect(outcomes.map(({ status }) => status)).toEqual(["succeeded"]);
  }
});

test("a goal called off while it waited does not leave its card in progress", async () => {
  for (const calledOff of ["gone", "banned"] as const) {
    const turns = async () => {
      throw new Error("must not run");
    };
    const first = cardFixture(turns, { calledOff });
    await first.engine.dispatch({ owner: "replica-1" });
    expect(first.cards).toEqual([]);

    const again = cardFixture(turns, { calledOff, waited: { busyRetries: 1 } });
    await again.engine.dispatch({ owner: "replica-1" });
    expect(again.cards).toEqual([
      {
        kind: "finished",
        tenantId: "person-1",
        runRef: "run-1",
        failed: true,
        // Disabled: void, and as it had not begun, given back to the month's count.
        ...(calledOff === "banned"
          ? { voided: "not begun" }
          : { onlyUnsettled: true }),
      },
    ]);
    expect(again.finished).toEqual(["run-1"]);
  }

  // The first half handed its card in; carried on after the answer, the work was not done.
  for (const [calledOff, ended] of [
    ["cut", { stopped: true, keepFailed: true }],
    // Their whole account was disabled: void, like everything else that waited.
    ["banned", { failed: true, voided: "begun", voidedReason: VOIDED_REASON }],
  ] as const) {
    const carried = cardFixture(
      async () => {
        throw new Error("must not run");
      },
      { calledOff, answered: true },
    );
    await carried.engine.dispatch({ owner: "replica-1" });
    expect(carried.cards).toEqual([
      { kind: "finished", tenantId: "person-1", runRef: "run-1", ...ended },
    ]);
  }
});

describe("a goal takes its conversation before it opens its card", () => {
  const busy = () =>
    Object.assign(new Error("Thread is already running"), {
      name: "ThreadBusyError",
    });

  test("in use: nothing opened and nothing charged until the conversation is its own", async () => {
    let inUse = true;
    const order: string[] = [];
    const { engine, cards, item } = cardFixture(
      async (input) => {
        order.push(`turn ${input.turnRunId}`);
        return { replyText: "Done." };
      },
      {
        hold: async (turn) => {
          if (inUse) throw busy();
          order.push(`held ${turn.threadId} ${turn.runId}`);
          return {
            release: async () => {
              order.push("released");
            },
          };
        },
      },
    );
    for (const waited of [1, 2]) {
      const report = await engine.dispatch({ owner: "replica-1" });
      expect(report.busy).toEqual(["run-1"]);
      expect(item.payload).toMatchObject({ busyRetries: waited });
    }
    expect(cards).toEqual([]);

    inUse = false;
    const report = await engine.dispatch({ owner: "replica-1" });
    expect(report.succeeded).toEqual(["run-1"]);
    expect(cards.map(({ kind }) => kind)).toEqual(["opened", "finished"]);
    const turnRunId = order[0]?.split(" ")[2];
    expect(turnRunId).toBeTruthy();
    // Held for that very turn, and given back only once it is over.
    expect(order).toEqual([
      `held thread-1 ${turnRunId}`,
      `turn ${turnRunId}`,
      "released",
    ]);
  });

  test("never free: it says so where it was to work, and has no card", async () => {
    const { engine, cards, outcomes, said } = cardFixture(
      async () => {
        throw new Error("must not run");
      },
      {
        waited: { busyRetries: BUSY_RETRY.tries },
        hold: async () => {
          throw busy();
        },
      },
    );
    const report = await engine.dispatch({ owner: "replica-1" });
    expect(report.failed[0]?.error).toStartWith(NEVER_STARTED);
    expect(outcomes.map(({ status }) => status)).toEqual(["failed"]);
    expect(cards.filter(({ kind }) => kind === "opened")).toEqual([]);
    expect(said).toEqual([NEVER_FREE_REASON]);
  });

  test("a person who writes just as it starts: its card is kept, and is not asked for again", async () => {
    let first = true;
    const { engine, cards, item, asked } = cardFixture(
      async () => {
        if (!first) return { replyText: "Done." };
        first = false;
        throw busy();
      },
      { hold: async () => ({ release: async () => {} }) },
    );
    expect((await engine.dispatch({ owner: "replica-1" })).busy).toEqual([
      "run-1",
    ]);
    expect(item.payload).toMatchObject({ busyRetries: 1 });
    expect(cards.map(({ kind }) => kind)).toEqual(["opened"]);
    expect(asked()).toBe(1);

    expect((await engine.dispatch({ owner: "replica-1" })).succeeded).toEqual([
      "run-1",
    ]);
    // Its own card is not counted against it, and is closed with the run.
    expect(asked()).toBe(1);
    expect(cards.at(-1)).toMatchObject({ kind: "finished", runRef: "run-1" });
  });

  test("a dropped connection as it asks for the conversation: nothing ran, so it waits too", async () => {
    const { engine, cards, outcomes, item } = cardFixture(
      async () => {
        throw new Error("must not run");
      },
      {
        hold: async () => {
          throw new Error("Connection closed");
        },
      },
    );
    expect((await engine.dispatch({ owner: "replica-1" })).busy).toEqual([
      "run-1",
    ]);
    expect(item.payload).toMatchObject({ busyRetries: 1 });
    expect(cards).toEqual([]);
    expect(outcomes).toEqual([]);
  });

  test("carried on after a person's answer: its first half's card does not refuse it", async () => {
    const { engine, outcomes, asked } = cardFixture(
      async () => ({ replyText: "Done." }),
      { overQuota: true, answered: true },
    );
    await engine.dispatch({ owner: "replica-1" });
    expect(asked()).toBe(0);
    expect(outcomes.map(({ status }) => status)).toEqual(["succeeded"]);
  });

  for (const [how, options, voided] of [
    ["carried on after a person's answer", { answered: true }, "begun"],
    [
      "put back before, nothing done yet",
      { waited: { offlineRetries: 1 } },
      "not begun",
    ],
    ["put back after a failed try", { waited: { failedRetries: 1 } }, "begun"],
  ] as const)
    test(`${how}, disabled while it asks for its conversation: the card from before is closed as void`, async () => {
      let disabled = false;
      const { engine, cards, outcomes } = cardFixture(
        async () => {
          throw new Error("must not run");
        },
        {
          ...options,
          get calledOff() {
            return disabled ? ("banned" as const) : undefined;
          },
          hold: async () => {
            disabled = true;
            throw new Error("Connection closed");
          },
        },
      );
      await engine.dispatch({ owner: "replica-1" });
      expect(outcomes.map(({ status }) => status)).toEqual(["skipped"]);
      expect(cards).toMatchObject([{ kind: "finished", failed: true, voided }]);
    });

  test("its card cannot be written on a later try: the one from before is closed with the run", async () => {
    const { engine, cards, outcomes } = cardFixture(
      async () => {
        throw new Error("must not run");
      },
      { waited: { busyRetries: 1 }, cardFails: true },
    );
    await engine.dispatch({ owner: "replica-1" });
    expect(outcomes.map(({ status }) => status)).toEqual(["failed"]);
    expect(cards).toMatchObject([{ kind: "finished", failed: true }]);
  });
});

test("over the month's ceiling the goal is skipped without a card and without a turn", async () => {
  let turns = 0;
  const { engine, cards, outcomes, finished } = cardFixture(
    async () => {
      turns += 1;
      return { replyText: "should not happen" };
    },
    { overQuota: true },
  );

  const report = await engine.dispatch({ owner: "replica-1" });

  expect(turns).toBe(0);
  expect(cards).toEqual([]);
  expect(outcomes).toEqual([
    {
      status: "skipped",
      error:
        "The Free plan allows 50 tasks per month; this workspace is using 50.",
    },
  ]);
  // The lease is handed back like every other skip: a skipped goal must not sit claimed until expiry.
  expect(finished).toEqual(["run-1"]);
  expect(report.skipped).toEqual(["run-1"]);
});
