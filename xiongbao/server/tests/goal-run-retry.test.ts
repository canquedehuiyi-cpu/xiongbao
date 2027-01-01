import { describe, expect, test } from "bun:test";
import { EventType, HttpAgent, type RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  askedForAToolBefore,
  createTurnRunner,
  runThatFailed,
} from "../../toolkit/src/run-turn";
import { worthTryingAgain } from "../src/provider-error";
import {
  COMPUTER_STAYED_AWAY,
  createResponsibilityEngine,
  FAILED_RETRY,
  FAILURE_LIMIT,
  NEVER_STARTED,
  PAUSED_AFTER_FAILURES,
  passedBeforeAnyTool,
} from "../src/responsibilities/engine";
import type {
  ResponsibilityRunContext,
  ResponsibilityRunOutcome,
} from "../src/responsibilities/types";
import { NEVER_FREE_REASON } from "../src/threads/one-at-a-time";
import { runErrorCode } from "../src/wire-codes";
import type { WorkItem } from "../src/work/queue";

/*
 * 长期职责的一轮失败了，原因会过去（模型供应商限流、出错、连不上），而且还没要过任何工具：放回队列，
 * 5 分钟后再试，每次翻倍，最多隔 1 小时，最多再试 5 次。要过工具就不再试，免得同一件事做两遍。
 * 同一个职责自上次改动以来失败满 10 次就自动暂停，并在它的频道里说一次。
 */

const REFUSED = runErrorCode("PROVIDER_REQUEST_REFUSED");

/** An error as the turn runner raises a provider's refusal. */
function refusal(message: string) {
  return Object.assign(new Error(message), {
    name: "RoutineTurnRunError",
    code: REFUSED,
  });
}

describe("which failures pass", () => {
  test("a rate limit, a timeout, a 5xx and a dropped connection pass", () => {
    expect(
      worthTryingAgain(
        refusal(
          "模型供应商在这一刻限流了，这一轮没有排上（HTTP 429）。供应商没有说明原因。",
        ),
      ),
    ).toBe(true);
    expect(
      worthTryingAgain(refusal("模型供应商返回了 HTTP 408（HTTP 408）。")),
    ).toBe(true);
    expect(
      worthTryingAgain(refusal("模型供应商那边出了错（HTTP 503）。")),
    ).toBe(true);
    expect(
      worthTryingAgain(
        Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      ),
    ).toBe(true);
  });

  test("credit, a refusal a person must fix, and anything without the code do not", () => {
    expect(
      worthTryingAgain(
        refusal(
          "模型供应商说账户余额已经用完或达到了消费上限，请充值或调高上限后再试（HTTP 429）。",
        ),
      ),
    ).toBe(false);
    expect(
      worthTryingAgain(refusal("模型供应商说它这里没有这个模型（HTTP 404）。")),
    ).toBe(false);
    expect(
      worthTryingAgain(
        new Error("模型供应商在这一刻限流了，这一轮没有排上（HTTP 429）。"),
      ),
    ).toBe(false);
    expect(worthTryingAgain("429")).toBe(false);
  });

  test("the provider's own words never read as a dropped connection", () => {
    // A 400 whose body happens to say "fetch failed" is still a 400.
    expect(
      worthTryingAgain(
        refusal(
          "模型供应商不接受这一轮的请求（HTTP 400）。供应商原话：「Image fetch failed: https://example.com」",
        ),
      ),
    ).toBe(false);
    // Another run error's code decides by itself, whatever its words.
    expect(
      worthTryingAgain(
        Object.assign(new Error("fetch failed"), {
          code: runErrorCode("MODEL_REFUSED"),
        }),
      ),
    ).toBe(false);
    // Without a run's code, the words are all there is.
    expect(worthTryingAgain(new Error("fetch failed"))).toBe(true);
  });

  test("a failure no turn recorded may have asked for a tool, so it is not tried again", () => {
    const error = refusal("模型供应商那边出了错（HTTP 500）。");
    expect(askedForAToolBefore(error)).toBeUndefined();
    expect(runThatFailed(error)).toBeUndefined();
    expect(passedBeforeAnyTool(error)).toBe(false);
  });
});

describe("what a failed turn records", () => {
  /** A Bot that asks for `probe` first when `tool`, then fails with the provider's refusal. */
  function failingBot(tool: boolean, requests: RunAgentInput[]) {
    return new HttpAgent({
      agentId: "bot",
      url: "https://agent.example/ag-ui",
      fetch: async (_url, init) => {
        const input = JSON.parse(String(init?.body)) as RunAgentInput;
        requests.push(input);
        const events = [
          {
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          },
          ...(tool && requests.length === 1
            ? [
                {
                  type: EventType.TOOL_CALL_START,
                  toolCallId: "call-1",
                  toolCallName: "probe",
                  parentMessageId: "m-1",
                },
                {
                  type: EventType.TOOL_CALL_ARGS,
                  toolCallId: "call-1",
                  delta: "{}",
                },
                { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
                {
                  type: EventType.RUN_FINISHED,
                  threadId: input.threadId,
                  runId: input.runId,
                },
              ]
            : [
                {
                  type: EventType.RUN_ERROR,
                  message:
                    "模型供应商在这一刻限流了，这一轮没有排上（HTTP 429）。",
                  code: REFUSED,
                },
              ]),
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
  }

  async function failedTurn(input: {
    tool: boolean;
    history?: { id: string; role: "user"; content: string }[];
    turnMessageId?: string;
  }) {
    const requests: RunAgentInput[] = [];
    const runTurn = createTurnRunner({
      admission: async () => new AbortController().signal,
      intelligence: {
        getOrCreateThread: async () => undefined,
        getThreadMessages: async () => ({ messages: input.history ?? [] }),
        ɵacquireThreadLock: async () => undefined,
        ɵrenewThreadLock: async () => undefined,
        ɵcleanupThreadLock: async () => undefined,
      },
      runner: {
        // As the platform's runner: a failed run is a RUN_ERROR, and then the stream completes.
        run: ({ agent, input: runInput }) =>
          new Observable((subscriber) => {
            agent
              .runAgent(runInput, {
                onEvent: ({ event }) => subscriber.next(event),
              })
              .then(
                () => subscriber.complete(),
                () => subscriber.complete(),
              );
          }),
        stop: async () => true,
      },
      buildAgentFor: async () => failingBot(input.tool, requests),
      toolsForTurn: async () => [
        {
          definition: {
            name: "probe",
            description: "Look.",
            parameters: { type: "object", properties: {} },
          },
          execute: async () => ({ ok: true }),
        },
      ],
    });
    const error = await runTurn({
      ownerUserId: "owner",
      routineId: "goal",
      agentId: "bot",
      threadId: "thread",
      instruction: "看一下。",
      initiator: { kind: "responsibility", id: "goal" },
      ...(input.turnMessageId ? { turnMessageId: input.turnMessageId } : {}),
    }).then(
      () => {
        throw new Error("Expected the turn to fail.");
      },
      (failure: unknown) => failure,
    );
    return { error, requests };
  }

  test("a refusal before any tool keeps its code and is marked as asking for none", async () => {
    const { error } = await failedTurn({ tool: false });
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: unknown }).code).toBe(REFUSED);
    expect(askedForAToolBefore(error)).toBe(false);
    expect(passedBeforeAnyTool(error)).toBe(true);
  });

  test("a refusal after a tool is marked as asking for one, and is not tried again", async () => {
    const { error, requests } = await failedTurn({ tool: true });
    expect(runThatFailed(error)).toBe(requests[0]?.runId as string);
    expect(worthTryingAgain(error)).toBe(true);
    expect(askedForAToolBefore(error)).toBe(true);
    expect(passedBeforeAnyTool(error)).toBe(false);
  });

  test("the turn's message takes the caller's id, and one already in the conversation is not sent twice", async () => {
    const first = await failedTurn({ tool: false, turnMessageId: "turn-1" });
    const sent = first.requests[0]?.messages ?? [];
    expect(sent.filter((message) => message.id === "turn-1")).toHaveLength(1);

    const again = await failedTurn({
      tool: false,
      turnMessageId: "turn-1",
      history: [{ id: "turn-1", role: "user", content: "看一下。" }],
    });
    const resent = again.requests[0]?.messages ?? [];
    expect(resent.filter((message) => message.id === "turn-1")).toHaveLength(1);
    expect(resent.filter((message) => message.role === "user")).toHaveLength(1);
  });

  test("a held turn message goes last, after what was said in the thread since", async () => {
    const { requests } = await failedTurn({
      tool: false,
      turnMessageId: "turn-1",
      history: [
        { id: "turn-1", role: "user", content: "看一下。" },
        { id: "chat-1", role: "user", content: "顺便问个别的。" },
      ],
    });
    const sent = requests[0]?.messages ?? [];
    expect(sent.map((message) => message.id)).toEqual(["chat-1", "turn-1"]);
  });
});

describe("a goal's run that failed", () => {
  function context(): ResponsibilityRunContext {
    return {
      runId: "run-1",
      responsibilityId: "goal-1",
      ownerUserId: "person-1",
      tenantId: "person-1",
      agentId: "bot-1",
      channelId: "channel-1",
      threadId: "thread-1",
      instruction: "Watch the issues",
      successCriteria: "",
      progress: "",
      eventId: "event-1",
      event: { source: "github", type: "issues.opened", payload: {} },
      continuation: null,
    };
  }

  function fixture(options: {
    error: unknown;
    tries?: number;
    tryAgain?: boolean;
    pause?: boolean;
    payload?: Record<string, unknown>;
  }) {
    const outcomes: ResponsibilityRunOutcome[] = [];
    const released: { delayMs?: number; payload?: unknown }[] = [];
    const finished: string[] = [];
    const replies: string[] = [];
    const paused: { id: string; limit: number }[] = [];
    const item: WorkItem = {
      kind: "responsibility.run",
      key: "run-1",
      tenantId: "person-1",
      payload: {
        runId: "run-1",
        ...(options.tries ? { failedRetries: options.tries } : {}),
        ...options.payload,
      },
      attempts: 1,
    };
    const engineOptions: Parameters<typeof createResponsibilityEngine>[0] = {
      store: {
        ingestEvent: async () => ({
          eventId: "event-1",
          duplicate: false,
          runIds: ["run-1"],
        }),
        beginRun: async () => context(),
        settleRun: async (_id, outcome) => {
          outcomes.push(outcome);
        },
        requeueRun: async () => true,
        pauseAfterFailures: async (id, limit) => {
          paused.push({ id, limit });
          return { failures: limit, paused: options.pause ?? false };
        },
      },
      queue: {
        claim: async () => [item],
        renew: async () => true,
        finish: async (input) => {
          finished.push(input.key);
          return true;
        },
        release: async (input) => {
          released.push({ delayMs: input.delayMs, payload: input.payload });
          return true;
        },
      },
      runTurn: async () => {
        throw options.error;
      },
      tryAgain: () => options.tryAgain ?? true,
      onReply: async (_context, text) => {
        replies.push(text);
      },
    };
    const engine = createResponsibilityEngine(engineOptions);
    return {
      engine,
      engineOptions,
      outcomes,
      released,
      finished,
      replies,
      paused,
    };
  }

  test("is put back for five minutes, then ten, never more than an hour apart", async () => {
    const error = refusal("（HTTP 429）");
    const first = fixture({ error });
    const report = await first.engine.dispatch({ owner: "worker" });
    expect(report.retrying).toEqual([
      { runId: "run-1", error: "（HTTP 429）" },
    ]);
    expect(report.failed).toEqual([]);
    expect(first.outcomes).toEqual([]);
    expect(first.finished).toEqual([]);
    expect(first.released).toEqual([
      { delayMs: 5 * 60_000, payload: { failedRetries: 1 } },
    ]);

    const second = fixture({ error, tries: 1 });
    await second.engine.dispatch({ owner: "worker" });
    expect(second.released[0]?.delayMs).toBe(10 * 60_000);

    const fourth = fixture({ error, tries: 4 });
    await fourth.engine.dispatch({ owner: "worker" });
    expect(fourth.released[0]).toEqual({
      delayMs: 60 * 60_000,
      payload: { failedRetries: 5 },
    });
    expect(FAILED_RETRY).toEqual({
      firstMs: 5 * 60_000,
      maxMs: 60 * 60_000,
      tries: 5,
    });
  });

  test("fails as before once its tries are spent, or when it may have done something", async () => {
    const spent = fixture({ error: refusal("（HTTP 500）"), tries: 5 });
    const report = await spent.engine.dispatch({ owner: "worker" });
    expect(report.retrying).toEqual([]);
    expect(spent.outcomes).toEqual([
      { status: "failed", error: "（HTTP 500）" },
    ]);
    expect(spent.released).toEqual([]);
    expect(spent.finished).toEqual(["run-1"]);

    const acted = fixture({ error: refusal("（HTTP 500）"), tryAgain: false });
    await acted.engine.dispatch({ owner: "worker" });
    expect(acted.outcomes).toEqual([
      { status: "failed", error: "（HTTP 500）" },
    ]);
    expect(acted.released).toEqual([]);
  });

  test("a goal that keeps failing is paused, and says so once in its channel", async () => {
    const quiet = fixture({ error: new Error("broken"), tryAgain: false });
    await quiet.engine.dispatch({ owner: "worker" });
    expect(quiet.paused).toEqual([{ id: "goal-1", limit: FAILURE_LIMIT }]);
    expect(quiet.replies).toEqual([]);

    const tripped = fixture({
      error: new Error("broken"),
      tryAgain: false,
      pause: true,
    });
    await tripped.engine.dispatch({ owner: "worker" });
    expect(FAILURE_LIMIT).toBe(10);
    expect(tripped.replies).toEqual([PAUSED_AFTER_FAILURES]);
    expect(PAUSED_AFTER_FAILURES).toContain("paused");
  });

  test("a run whose conversation stayed busy spent nothing, so it does not ask to pause the goal", async () => {
    const busy = Object.assign(new Error("Thread lock denied"), {
      name: "PlatformRequestError",
      status: 409,
      retryable: true,
      code: "THREAD_LOCK_FAILED",
    });
    const spent = fixture({ error: busy, pause: true });
    const report = await createResponsibilityEngine({
      ...spent.engineOptions,
      busyRetry: { firstMs: 1, maxMs: 1, tries: 0 },
    }).dispatch({ owner: "worker" });
    expect(report.failed[0]?.error).toStartWith(NEVER_STARTED);
    expect(spent.paused).toEqual([]);
    // Said where it was to work: there is no card to show that it never started.
    expect(spent.replies).toEqual([NEVER_FREE_REASON]);
  });

  test("a run cancelled while it failed is skipped, not settled again", async () => {
    const cancelled = fixture({ error: refusal("（HTTP 429）") });
    const report = await createResponsibilityEngine({
      ...cancelled.engineOptions,
      store: {
        ...cancelled.engineOptions.store,
        requeueRun: async () => false,
      },
    }).dispatch({ owner: "worker" });
    expect(report.skipped).toEqual(["run-1"]);
    expect(report.retrying).toEqual([]);
    expect(cancelled.outcomes).toEqual([]);
    expect(cancelled.finished).toEqual(["run-1"]);
  });

  test("a run put back for retry is not counted toward pausing it", async () => {
    const retried = fixture({ error: refusal("（HTTP 429）") });
    await retried.engine.dispatch({ owner: "worker" });
    expect(retried.paused).toEqual([]);
  });
});

describe("an external employee's goal run whose computer was away", () => {
  const away = () =>
    Object.assign(new Error("小码的电脑现在不在线，这一轮没有开始。"), {
      name: "RoutineTurnRunError",
      code: runErrorCode("ACP_NOT_STARTED"),
    });

  function fixture(payload: Record<string, unknown> = {}) {
    const outcomes: ResponsibilityRunOutcome[] = [];
    const released: { delayMs?: number; payload?: unknown }[] = [];
    const finished: string[] = [];
    const paused: string[] = [];
    const engine = createResponsibilityEngine({
      store: {
        ingestEvent: async () => ({
          eventId: "event-1",
          duplicate: false,
          runIds: ["run-1"],
        }),
        beginRun: async () => ({
          runId: "run-1",
          responsibilityId: "goal-1",
          ownerUserId: "person-1",
          tenantId: "person-1",
          agentId: "codex-1",
          channelId: "channel-1",
          threadId: "thread-1",
          instruction: "Watch the issues",
          successCriteria: "",
          progress: "",
          eventId: "event-1",
          event: { source: "github", type: "issues.opened", payload: {} },
          continuation: null,
          trial: true,
        }),
        settleRun: async (_id, outcome) => {
          outcomes.push(outcome);
        },
        requeueRun: async () => true,
        pauseAfterFailures: async (id) => {
          paused.push(id);
          return { failures: 0, paused: false };
        },
      },
      queue: {
        claim: async () => [
          {
            kind: "responsibility.run",
            key: "run-1",
            tenantId: "person-1",
            payload: { runId: "run-1", ...payload },
            attempts: 1,
          },
        ],
        renew: async () => true,
        finish: async (input) => {
          finished.push(input.key);
          return true;
        },
        release: async (input) => {
          released.push({ delayMs: input.delayMs, payload: input.payload });
          return true;
        },
      },
      runTurn: async () => {
        throw away();
      },
    });
    return { engine, outcomes, released, finished, paused };
  }

  test("waits for it as a failed run would, counted on its own and never toward pausing", async () => {
    const first = fixture();
    const report = await first.engine.dispatch({ owner: "worker" });
    expect(report.retrying).toEqual([
      { runId: "run-1", error: "小码的电脑现在不在线，这一轮没有开始。" },
    ]);
    expect(report.failed).toEqual([]);
    expect(first.outcomes).toEqual([]);
    expect(first.finished).toEqual([]);
    expect(first.released).toEqual([
      { delayMs: 5 * 60_000, payload: { offlineRetries: 1 } },
    ]);
    expect(first.paused).toEqual([]);

    // A run that had failed for another reason still waits for its computer.
    const later = fixture({ failedRetries: 5, offlineRetries: 4 });
    await later.engine.dispatch({ owner: "worker" });
    expect(later.released).toEqual([
      { delayMs: 60 * 60_000, payload: { offlineRetries: 5 } },
    ]);
  });

  test("is skipped, not failed, once the waits are spent", async () => {
    const spent = fixture({ offlineRetries: FAILED_RETRY.tries });
    const report = await spent.engine.dispatch({ owner: "worker" });
    expect(report.skipped).toEqual(["run-1"]);
    expect(report.failed).toEqual([]);
    expect(report.retrying).toEqual([]);
    expect(spent.outcomes).toEqual([
      { status: "skipped", error: COMPUTER_STAYED_AWAY },
    ]);
    expect(spent.released).toEqual([]);
    expect(spent.finished).toEqual(["run-1"]);
    expect(spent.paused).toEqual([]);
  });
});
