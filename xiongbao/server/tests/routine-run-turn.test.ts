import { describe, expect, test } from "bun:test";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { AbstractAgent, EventType } from "@ag-ui/client";
import {
  DECLINED_BY_PERSON,
  NO_ANSWER_YET,
  NOT_RUN_WHILE_WAITING,
} from "@xiongbao/shared/approval-outcomes";
import {
  routineTimeoutMessage,
  runStopReasonOf,
} from "@xiongbao/shared/run-stop";
import {
  type HeadlessTool,
  HeadlessToolSuspension,
  XIONGBAO_WAITING_METADATA,
} from "@xiongbao/toolkit/headless-tools";
import type { TurnAdmission } from "@xiongbao/toolkit/ports";
import {
  createTurnRunner,
  drawnComponents,
  frameFiring,
  sanitizeSeededHistory,
} from "@xiongbao/toolkit/run-turn";
import { EMPTY, type Observable, of } from "rxjs";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import { HEADLESS_COMPONENTS } from "../src/components/headless";
import { acceptedDelivery } from "../src/tasks/delivery-end";
import { runAsTenant } from "../src/tenant/context";

/**
 * A headless turn, asserted without a gateway, without a database and without a model.
 *
 * This file exists because `run-turn.ts` RESTATES BY HAND five `ɵ`-prefixed request shapes that
 * `@copilotkit/runtime` does not export. Nothing else in the repository can catch a lock that is
 * acquired and never released, a renew that keeps a different lock alive than the one the cleanup
 * releases, or a `persistedInputMessages` that quietly re-persists a whole transcript — and every one
 * of those is felt by a person rather than by a test: a leaked lock refuses their next browser message
 * with 409 for the whole TTL, so a routine that fails at three in the morning locks them out of their
 * own conversation.
 *
 * So the properties here are the lifecycle ones: cleanup exactly once on every exit path, one run id
 * everywhere, the subtraction, and the order the three platform calls happen in.
 */

const OWNER = "user_owner";
const ROUTINE_ID = "routine_standup";
const AGENT_ID = "bot_helper";
const THREAD_ID = "thread_owner_channel_1";
const INSTRUCTION = "Post the standup summary.";

/**
 * A fragment of the firing frame that no instruction a person writes would contain by accident, and
 * which every one of the frame's three jobs runs through. Asserted rather than the whole paragraph so
 * the wording can be improved without rewriting the suite.
 */
const FRAME_MARK = "firing right now";

type HistoryRow = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
};

/** The platform refusing a renewal for a lock this run no longer owns, as the client raises it. */
function lockConflict(): Error {
  const error = new Error(
    "Intelligence platform error 409: THREAD_LOCK_RENEWAL_FAILED",
  );
  error.name = "PlatformRequestError";
  (error as Error & { status?: number }).status = 409;
  return error;
}

class FakeAgent extends AbstractAgent {
  aborts = 0;
  /** Set by a driver that wants the run to end when the turn is stopped. */
  onAbort?: () => void;

  run(_input?: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }

  override abortRun(): void {
    this.aborts += 1;
    this.onAbort?.();
    super.abortRun();
  }
}

type Observer = {
  next: (event: { type: string; message?: string }) => void;
  error: (error: unknown) => void;
  complete: () => void;
};

type Driver = (context: {
  agent: FakeAgent;
  observer: Observer;
  request: { input: { runId: string; threadId: string } };
}) => void;

/** The default: the Bot answers, the way the runner leaves the answer on the agent it was passed. */
const answers: Driver = ({ agent, observer }) => {
  agent.messages = [
    ...agent.messages,
    { id: "assistant_1", role: "assistant", content: "Three things happened." },
  ] as typeof agent.messages;
  observer.complete();
};

function harness(options: {
  history?: HistoryRow[];
  /** What the server knows of the steps the conversation has no result for. */
  stepAnswers?: (calls: readonly string[]) => Map<string, string | null>;
  /** What the acquire call does. A thunk that throws, for the same reason `renew` is one. */
  acquireFails?: () => Error;
  drive?: Driver;
  /**
   * What a renew does. A thunk that THROWS rather than one that returns a rejected promise: a
   * pre-rejected promise handed back through the async fake below is briefly handler-less while the
   * async function adopts it, which the test runner reports as an uncaught error even though the
   * code under test catches it.
   */
  renew?: () => unknown;
  turnTimeoutMs?: number;
  abortGraceMs?: number;
  heartbeatMs?: number;
  lockTtlSeconds?: number;
  learningContainerId?: string;
  /** What the turn reports for each tool call it finishes. */
  onToolCall?: (call: { name: string; args: unknown }) => void;
  /** What the turn reports for each piece of thinking it finishes. */
  onReasoning?: (reasoning: { text: string; ms?: number }) => void;
  /** What the turn may use without a browser. */
  tools?: HeadlessTool[];
  /** Defaults to the server's own, which admits everything while nothing is configured. */
  admission?: TurnAdmission;
  /** What counts as a turn's hand-in. */
  handedIn?: (toolName: string, result: string) => boolean;
  /** A turn picked up again at the step it stopped on, as an approval's resume runs one. */
  continuation?: Parameters<
    ReturnType<typeof createTurnRunner>
  >[0]["continuation"];
}) {
  const order: string[] = [];
  const calls = {
    threads: [] as { threadId: string; userId: string; agentId: string }[],
    acquired: [] as {
      threadId: string;
      runId: string;
      userId: string;
      agentId: string;
      ttlSeconds?: number;
    }[],
    renewed: [] as { threadId: string; runId: string; ttlSeconds: number }[],
    cleaned: [] as { threadId: string; runId: string }[],
    runs: [] as {
      threadId: string;
      input: { runId: string; messages: { id: string }[] };
      persistedInputMessages?: { id: string; content?: unknown }[];
    }[],
    stops: [] as { threadId: string; runId?: string }[],
  };

  const agent = new FakeAgent({ agentId: AGENT_ID });
  const drive = options.drive ?? answers;

  const intelligence = {
    getOrCreateThread: async (params: {
      threadId: string;
      userId: string;
      agentId: string;
    }) => {
      order.push("getOrCreateThread");
      calls.threads.push(params);
      return { thread: { id: params.threadId }, created: false };
    },
    getThreadMessages: async () => {
      order.push("getThreadMessages");
      return { messages: options.history ?? [] };
    },
    ...(options.stepAnswers
      ? {
          stepAnswers: async (params: {
            threadId: string;
            userId: string;
            calls: readonly string[];
          }) => {
            order.push("stepAnswers");
            expect(params).toMatchObject({
              threadId: THREAD_ID,
              userId: OWNER,
            });
            return (
              options.stepAnswers?.(params.calls) ??
              new Map<string, string | null>()
            );
          },
        }
      : {}),
    ɵacquireThreadLock: async (params: {
      threadId: string;
      runId: string;
      userId: string;
      agentId: string;
      ttlSeconds?: number;
    }) => {
      order.push("acquire");
      if (options.acquireFails) throw options.acquireFails();
      calls.acquired.push(params);
      return { threadId: params.threadId, runId: params.runId, joinToken: "t" };
    },
    ɵrenewThreadLock: async (params: {
      threadId: string;
      runId: string;
      ttlSeconds: number;
    }) => {
      calls.renewed.push(params);
      if (options.renew) return options.renew();
      return { ttlSeconds: params.ttlSeconds };
    },
    ɵcleanupThreadLock: async (params: { threadId: string; runId: string }) => {
      order.push("cleanup");
      calls.cleaned.push(params);
    },
  };

  const runner = {
    run: (request: {
      threadId: string;
      agent: unknown;
      input: { runId: string; threadId: string; messages: { id: string }[] };
      persistedInputMessages?: { id: string; content?: unknown }[];
    }) => {
      order.push("run");
      calls.runs.push(request);
      return {
        subscribe(observer: Observer) {
          drive({ agent: request.agent as FakeAgent, observer, request });
          return { unsubscribe: () => undefined };
        },
      };
    },
    stop: async (request: { threadId: string; runId?: string }) => {
      order.push("stop");
      calls.stops.push(request);
      return true;
    },
  };

  const builtFor: { initiator: { kind: string; id?: string } }[] = [];
  const runTurn = createTurnRunner({
    admission: options.admission ?? serverTurnAdmission,
    // 怎么写成一段话是服务器的事（since-the-stop.test.ts），这里只看交给它的是哪些。
    sinceTheStop: ({ stoppedAt, since }) =>
      JSON.stringify({ stoppedAt, since }),
    // biome-ignore lint/suspicious/noExplicitAny: narrow structural fakes, on purpose.
    intelligence: intelligence as any,
    // biome-ignore lint/suspicious/noExplicitAny: narrow structural fakes, on purpose.
    runner: runner as any,
    buildAgentFor: async (input) => {
      builtFor.push(input);
      return agent;
    },
    ...(options.tools ? { toolsForTurn: async () => options.tools ?? [] } : {}),
    ...(options.handedIn ? { handedIn: options.handedIn } : {}),
    ...(options.turnTimeoutMs === undefined
      ? {}
      : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options.abortGraceMs === undefined
      ? {}
      : { abortGraceMs: options.abortGraceMs }),
    ...(options.heartbeatMs === undefined
      ? {}
      : { heartbeatMs: options.heartbeatMs }),
    ...(options.lockTtlSeconds === undefined
      ? {}
      : { lockTtlSeconds: options.lockTtlSeconds }),
  });

  // In the owner's frame, as every production caller runs a turn: the pause guard reads it.
  const run = () =>
    runAsTenant(OWNER, () =>
      runTurn({
        ownerUserId: OWNER,
        routineId: ROUTINE_ID,
        agentId: AGENT_ID,
        threadId: THREAD_ID,
        instruction: INSTRUCTION,
        ...(options.continuation ? { continuation: options.continuation } : {}),
        ...(options.onToolCall ? { onToolCall: options.onToolCall } : {}),
        ...(options.onReasoning ? { onReasoning: options.onReasoning } : {}),
      }),
    );

  return { run, agent, calls, order, builtFor };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const THREE_ROWS: HistoryRow[] = [
  { id: "m1", role: "user", content: "Hello." },
  { id: "m2", role: "assistant", content: "Hello back." },
  { id: "m3", role: "user", content: "Again." },
];

describe("a routine's headless turn", () => {
  test("creates the thread, takes the lock, then runs — in that order", async () => {
    const { run, order, calls } = harness({});

    await run();

    expect(order.indexOf("getOrCreateThread")).toBeLessThan(
      order.indexOf("acquire"),
    );
    expect(order.indexOf("acquire")).toBeLessThan(order.indexOf("run"));
    expect(calls.threads).toEqual([
      { threadId: THREAD_ID, userId: OWNER, agentId: AGENT_ID },
    ]);
  });

  test("returns what the Bot said, taken from the agent the runner was handed", async () => {
    const { run } = harness({});

    expect(await run()).toEqual({ replyText: "Three things happened." });
  });

  test("does not leak history into the reply: the before-set must be taken after seeding, not before", async () => {
    // A non-empty history containing an existing assistant row ("Hello back.") is the regression
    // guard the empty-history tests above cannot provide: if `before` were ever taken ABOVE
    // `agent.setMessages(messages)` instead of below it, that seeded row would read as "new" too,
    // and the reply would come back as "Hello back.\n\nThree things happened." instead of just the
    // one line the run actually added.
    const { run } = harness({ history: THREE_ROWS });

    expect(await run()).toEqual({ replyText: "Three things happened." });
  });

  test("seeds the thread's history and the turn onto the agent", async () => {
    const { run, agent } = harness({
      history: [
        ...THREE_ROWS,
        {
          id: "m4",
          role: "assistant",
          toolCalls: [{ id: "call_1", name: "search", args: '{"q":"x"}' }],
        },
        // The result that answers `call_1`. Present because the row above is otherwise a dangling
        // call, which `sanitizeSeededHistory` drops — and what this test is about is the conversion,
        // not the sanitation, so the fixture has to be a healthy exchange.
        { id: "m5", role: "tool", content: "found x", toolCallId: "call_1" },
      ],
    });

    await run();

    expect(agent.threadId).toBe(THREAD_ID);
    // The five history rows, then this turn's instruction, then what the run added.
    expect(agent.messages.map((message) => message.id).slice(0, 5)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
      "m5",
    ]);
    // A tool-call-only row has no content on the platform, and AG-UI requires the field.
    expect(agent.messages[3]).toMatchObject({
      content: "",
      toolCalls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "search", arguments: '{"q":"x"}' },
        },
      ],
    });
    // And a result row still points at the call it answers.
    expect(agent.messages[4]).toMatchObject({ toolCallId: "call_1" });
    expect(agent.messages[5]).toMatchObject({ role: "user" });
    // The turn's own message carries the instruction, framed as a firing — see the describe below.
    expect(agent.messages[5]?.content).toContain(INSTRUCTION);
    expect(agent.messages[5]?.content).toContain(FRAME_MARK);
  });

  /*
   * A thread nobody has run yet. The platform used to answer this with a 404 the caller had to swallow;
   * the store this deployment keeps answers it with no rows, which is the same reading and one less
   * error shape to mistake for an outage.
   */
  test("a conversation with nothing stored runs with only this turn's message", async () => {
    const { run, calls } = harness({ history: [] });

    await run();

    expect(calls.runs[0]?.input.messages).toHaveLength(1);
  });
});

/**
 * The turn has to know it IS a firing.
 *
 * FOUND ON A LIVE FIRING. The instruction read "Every run, append the current date and time as a new
 * bulleted list item to the Notion page …" and went to the model verbatim. The model read
 * schedule-shaped prose as a request about SCHEDULING: it called `list_routines`, found a routine
 * that already said that, replied "already configured", and appended nothing. The firing recorded
 * `succeeded` having done nothing — a routine reporting that it works while doing nothing at all,
 * which is worse than one that fails.
 */
describe("the turn's message is framed as a firing happening now", () => {
  test("carries the instruction and the frame around it", async () => {
    const { run, calls } = harness({ history: THREE_ROWS });

    await run();

    const seeded = calls.runs[0]?.input.messages ?? [];
    const turn = seeded[seeded.length - 1] as { content?: unknown };
    expect(typeof turn.content).toBe("string");
    const content = String(turn.content);
    // The instruction survives whole — the frame wraps it, it does not rewrite it.
    expect(content).toContain(INSTRUCTION);
    expect(content).toContain(FRAME_MARK);
    // And the three things the bare instruction could not say.
    expect(content.toLowerCase()).toContain("schedule");
    expect(content.toLowerCase()).toContain("this turn");
    expect(content).toContain("routine");
  });

  test("the framed message is what persists, so the transcript shows what was asked", async () => {
    const { run, calls } = harness({ history: THREE_ROWS });

    await run();

    const [request] = calls.runs;
    expect(request?.persistedInputMessages).toHaveLength(1);
    const persisted = String(request?.persistedInputMessages?.[0]?.content);
    expect(persisted).toContain(FRAME_MARK);
    expect(persisted).toContain(INSTRUCTION);
  });

  test("a prior firing's framed message, arriving back as history, is not framed again", async () => {
    // The framed text persists, so the NEXT firing reads it back as history. Only the new message is
    // framed; history is seeded exactly as the platform handed it over. Without that, an instruction
    // would grow a fresh paragraph of frame on every single firing until the turn is mostly frame.
    const alreadyFramed = frameFiring(
      "Append the current UTC time to the log page.",
    );
    const { run, calls } = harness({
      history: [
        { id: "m1", role: "user", content: alreadyFramed },
        { id: "m2", role: "assistant", content: "Appended." },
      ],
    });

    await run();

    const seeded = calls.runs[0]?.input.messages ?? [];
    expect(seeded).toHaveLength(3);
    // Byte for byte what came out of the platform.
    expect((seeded[0] as { content?: unknown }).content).toBe(alreadyFramed);
    // And exactly one frame in it, not two.
    const occurrences =
      String((seeded[0] as { content?: unknown }).content).split(FRAME_MARK)
        .length - 1;
    expect(occurrences).toBe(1);
    // The new message is the only framed one this turn added.
    expect(String((seeded[2] as { content?: unknown }).content)).toBe(
      frameFiring(INSTRUCTION),
    );
  });
});

/**
 * The seeded history has to be a conversation the model API will ACCEPT, and a thread that was once
 * interrupted mid-tool-call is not one.
 *
 * Found in production: two firings fifteen minutes apart both failed with `Tool result is missing for
 * tool call call_TTbiXzJVNifQt8ioU1JJmj4S.` — the SAME call id both times, so it came from persisted
 * history rather than from the live turn. One interrupted chat turn therefore poisoned every
 * subsequent firing in that channel until the fatigue rule disabled the routine: a permanent failure
 * out of transient damage. These are the properties that keep that from happening again.
 */
describe("the seeded history is sanitized of dangling tool calls", () => {
  test("an unanswered tool call is dropped and the answered one survives, with all text intact", async () => {
    const { run, calls } = harness({
      history: [
        { id: "m1", role: "user", content: "Look two things up." },
        {
          id: "m2",
          role: "assistant",
          content: "Looking them up.",
          toolCalls: [
            { id: "call_answered", name: "search", args: '{"q":"x"}' },
            { id: "call_dangling", name: "search", args: '{"q":"y"}' },
          ],
        },
        {
          id: "m3",
          role: "tool",
          content: "found x",
          toolCallId: "call_answered",
        },
        { id: "m4", role: "assistant", content: "Here is x." },
      ],
    });

    await run();

    const seeded = calls.runs[0]?.input.messages ?? [];
    // Every message survives — nothing said out loud is thrown away — and only the call that has no
    // answer is gone.
    expect(seeded.map((message) => message.id).slice(0, 4)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
    ]);
    expect(seeded).toHaveLength(5);
    expect(seeded[1]).toMatchObject({
      content: "Looking them up.",
      toolCalls: [
        {
          id: "call_answered",
          type: "function",
          function: { name: "search", arguments: '{"q":"x"}' },
        },
      ],
    });
    expect(seeded[2]).toMatchObject({ toolCallId: "call_answered" });
  });

  test("an assistant message whose only content was a dangling tool call is dropped entirely", async () => {
    // An assistant row with neither text nor tool calls is itself invalid for some providers, so
    // stripping the call is not enough: the husk has to go too.
    const { run, calls } = harness({
      history: [
        { id: "m1", role: "user", content: "Look it up." },
        {
          id: "m2",
          role: "assistant",
          toolCalls: [{ id: "call_dangling", name: "search", args: "{}" }],
        },
        { id: "m3", role: "user", content: "Anything?" },
      ],
    });

    await run();

    const seeded = calls.runs[0]?.input.messages ?? [];
    expect(seeded.map((message) => message.id).slice(0, 2)).toEqual([
      "m1",
      "m3",
    ]);
    expect(seeded).toHaveLength(3);
  });

  test("an orphaned tool result is dropped", async () => {
    // The mirror-image dangle: a result whose call is not in the history at all.
    const { run, calls } = harness({
      history: [
        { id: "m1", role: "user", content: "Hello." },
        {
          id: "m2",
          role: "tool",
          content: "left over",
          toolCallId: "call_gone",
        },
        { id: "m3", role: "assistant", content: "Hello back." },
      ],
    });

    await run();

    const seeded = calls.runs[0]?.input.messages ?? [];
    expect(seeded.map((message) => message.id).slice(0, 2)).toEqual([
      "m1",
      "m3",
    ]);
    expect(seeded).toHaveLength(3);
  });

  test("a clean history passes through unchanged, object for object", () => {
    const clean = [
      { id: "m1", role: "user", content: "Look it up." },
      {
        id: "m2",
        role: "assistant",
        content: "Looking it up.",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "search", arguments: "{}" },
          },
        ],
      },
      { id: "m3", role: "tool", content: "found", toolCallId: "call_1" },
      { id: "m4", role: "assistant", content: "Here it is." },
    ] as unknown as Message[];
    const snapshot = structuredClone(clean);

    const sanitized = sanitizeSeededHistory(clean);

    // Nothing reordered, nothing rewritten — and not even reallocated, so there is no room for a
    // silent normalization to creep in on the overwhelmingly common healthy-thread path.
    expect(sanitized).toEqual(snapshot);
    for (const [index, message] of sanitized.entries()) {
      expect(message).toBe(clean[index]);
    }
    // And the caller's array was not mutated underneath it.
    expect(clean).toEqual(snapshot);
  });
});

describe("persistedInputMessages is the subtraction", () => {
  test("a history of three plus one new message persists exactly the new one", async () => {
    const { run, calls } = harness({ history: THREE_ROWS });

    await run();

    const [request] = calls.runs;
    expect(request?.input.messages).toHaveLength(4);
    expect(request?.persistedInputMessages).toHaveLength(1);
    expect(request?.persistedInputMessages?.[0]?.content).toContain(
      INSTRUCTION,
    );
    // Identified by id, not by position: none of the history's ids may appear.
    const historic = new Set(THREE_ROWS.map((row) => row.id));
    for (const message of request?.persistedInputMessages ?? []) {
      expect(historic.has(message.id)).toBe(false);
    }
  });

  test("a history carrying a dangle persists exactly the new message, and nothing sanitized", async () => {
    // The subtraction is over the ids the PLATFORM handed back, and sanitizing changes no id: a
    // message the sanitizer stripped a tool call from keeps its id and so is still subtracted out,
    // and a message it dropped was never a candidate to persist in the first place. So a dangle
    // must not turn this firing into one that re-persists half the transcript.
    const { run, calls } = harness({
      history: [
        ...THREE_ROWS,
        {
          id: "m4",
          role: "assistant",
          toolCalls: [{ id: "call_dangling", name: "search", args: "{}" }],
        },
      ],
    });

    await run();

    const [request] = calls.runs;
    // Three seeded rows survive the sanitation, plus this turn's instruction.
    expect(request?.input.messages).toHaveLength(4);
    expect(request?.persistedInputMessages).toHaveLength(1);
    expect(request?.persistedInputMessages?.[0]?.content).toContain(
      INSTRUCTION,
    );
  });

  test("an empty history persists everything", async () => {
    const { run, calls } = harness({ history: [] });

    await run();

    const [request] = calls.runs;
    expect(request?.persistedInputMessages).toHaveLength(1);
    expect(request?.persistedInputMessages?.length).toBe(
      request?.input.messages.length,
    );
  });
});

describe("the lock is released on every exit path", () => {
  test("on success", async () => {
    const { run, calls } = harness({});

    await run();

    expect(calls.cleaned).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId ?? "" },
    ]);
  });

  test("when the run rejects", async () => {
    const { run, calls } = harness({
      drive: ({ observer }) => observer.error(new Error("the socket died")),
    });

    await expect(run()).rejects.toThrow("the socket died");

    expect(calls.cleaned).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId ?? "" },
    ]);
  });

  test("when the deadline fires", async () => {
    const { run, calls, agent } = harness({
      // Never finishes and never notices the abort: the backstop is what settles this.
      drive: () => undefined,
      turnTimeoutMs: 5,
      abortGraceMs: 5,
    });

    await expect(run()).rejects.toThrow("could not be stopped");

    expect(agent.aborts).toBe(1);
    expect(calls.cleaned).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId ?? "" },
    ]);
  });

  test("when a heartbeat renew is refused as a conflict", async () => {
    const { run, calls } = harness({
      drive: ({ agent, observer }) => {
        agent.onAbort = () => observer.complete();
      },
      heartbeatMs: 2,
      renew: () => {
        throw lockConflict();
      },
    });

    await expect(run()).rejects.toThrow("THREAD_LOCK_RENEWAL_FAILED");

    expect(calls.cleaned).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId ?? "" },
    ]);
    // And the timer really was cleared: no second renew, however long we wait.
    const renews = calls.renewed.length;
    await wait(20);
    expect(calls.renewed.length).toBe(renews);
  });

  test("when the deadline fires and the run then finishes inside the grace", async () => {
    const { run, calls } = harness({
      // The abort works: the run ends, with an answer on the agent. It is still a stopped turn, and
      // half a sentence must not be posted into the channel as if it were the reply.
      drive: (context) => {
        context.agent.onAbort = () => answers(context);
      },
      turnTimeoutMs: 5,
      abortGraceMs: 50,
    });

    // The sentence comes from shared/run-stop, so the card history reads it as a stop (5 ms rounds to 0 s).
    const error = await run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(routineTimeoutMessage(0));
    expect(runStopReasonOf((error as Error).message)).toEqual({
      reason: "timeout",
      seconds: 0,
    });

    expect(calls.cleaned).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId ?? "" },
    ]);
  });
});

describe("cleanup only runs for a lock that was actually taken", () => {
  test("a rejected acquire never cleans up, renews, or starts the heartbeat", async () => {
    // `ɵcleanupThreadLock` is DELETE on the platform's lock endpoint. If cleanup ran when the
    // acquire itself failed, it would delete whoever DOES hold the lock — the person's own browser
    // session, most likely. So this is not just "no cleanup call happened to be made", it is "no
    // cleanup call may ever be made when we never held anything to begin with".
    const { run, calls } = harness({
      acquireFails: () => new Error("lock service unavailable"),
      heartbeatMs: 2,
    });

    await expect(run()).rejects.toThrow("lock service unavailable");

    expect(calls.cleaned).toEqual([]);
    expect(calls.renewed).toEqual([]);
    // And no heartbeat was ever scheduled: still nothing, even after it would have ticked.
    await wait(20);
    expect(calls.renewed).toEqual([]);
  });
});

describe("one run id, everywhere", () => {
  test("reaches the acquire, every renew and the cleanup", async () => {
    const { run, calls } = harness({
      heartbeatMs: 2,
      drive: ({ observer, agent }) => {
        setTimeout(
          () => answers({ observer, agent, request: null as never }),
          20,
        );
      },
    });

    await run();

    const runId = calls.acquired[0]?.runId;
    expect(typeof runId).toBe("string");
    expect(calls.renewed.length).toBeGreaterThan(1);
    for (const renew of calls.renewed) {
      expect(renew).toEqual({
        threadId: THREAD_ID,
        runId,
        // The literal, not the constant, so moving the lifetime off the platform's 120 fails here.
        ttlSeconds: 120,
      });
    }
    expect(calls.cleaned).toEqual([{ threadId: THREAD_ID, runId }]);
    expect(calls.runs[0]?.input.runId).toBe(runId);
  });

  test("reaches runner.stop when the turn is stopped", async () => {
    const { run, calls } = harness({
      drive: () => undefined,
      turnTimeoutMs: 5,
      abortGraceMs: 5,
    });

    await expect(run()).rejects.toThrow("could not be stopped");

    const runId = calls.acquired[0]?.runId;
    expect(calls.stops).toEqual([{ threadId: THREAD_ID, runId }]);
  });

  test("stops the run exactly once when the heartbeat rejects and the deadline also fires", async () => {
    // Two independent callers of `stopTurn` — the heartbeat-reject path and the deadline path — can
    // both fire in the same run. `runner.stop` deletes the platform's stop-requested flag work for
    // one run id; issuing it twice is not double-safe the way the lock cleanup's `.catch` is, it is
    // just two racing calls. The `stopPromise ??=` dedup (mirroring `channel-manager.mjs:222-229`)
    // is what keeps this to exactly one call regardless of which path got there first.
    const { run, calls } = harness({
      drive: () => undefined,
      heartbeatMs: 2,
      turnTimeoutMs: 20,
      abortGraceMs: 50,
      renew: () => {
        throw lockConflict();
      },
    });

    await expect(run()).rejects.toThrow("could not be stopped");

    expect(calls.stops).toHaveLength(1);
  });
});

describe("a heartbeat refused as a conflict stops the turn", () => {
  test("aborts the agent, stops the run, and rethrows", async () => {
    const { run, calls, agent } = harness({
      drive: ({ agent: driven, observer }) => {
        driven.onAbort = () => observer.complete();
      },
      heartbeatMs: 2,
      renew: () => {
        throw lockConflict();
      },
    });

    await expect(run()).rejects.toThrow("THREAD_LOCK_RENEWAL_FAILED");

    expect(agent.aborts).toBe(1);
    expect(calls.stops).toEqual([
      { threadId: THREAD_ID, runId: calls.acquired[0]?.runId },
    ]);
  });

  test("does not return a reply, even when the Bot had already answered", async () => {
    const { run } = harness({
      drive: ({ agent, observer }) => {
        agent.onAbort = () => {
          answers({ agent, observer, request: null as never });
        };
      },
      heartbeatMs: 2,
      renew: () => {
        throw lockConflict();
      },
    });

    await expect(run()).rejects.toThrow("THREAD_LOCK_RENEWAL_FAILED");
  });
});

/*
 * A renewal that did not arrive is not a lock that was lost. Stopped here, the turn would be retried
 * from the start, and a Bot that had already acted would act again.
 */
describe("a heartbeat that merely failed does not stop the turn", () => {
  for (const [name, failure] of [
    ["a network failure", () => new TypeError("fetch failed")],
    [
      "a platform outage",
      () => {
        const error = new Error("Intelligence platform error 503");
        error.name = "PlatformRequestError";
        (error as Error & { status?: number }).status = 503;
        return error;
      },
    ],
  ] as const) {
    test(`${name} is skipped and the turn answers`, async () => {
      const { run, calls, agent } = harness({
        drive: (context) => {
          setTimeout(() => answers(context), 30);
        },
        heartbeatMs: 2,
        renew: () => {
          throw failure();
        },
      });

      expect(await run()).toEqual({ replyText: "Three things happened." });
      expect(calls.renewed.length).toBeGreaterThan(1);
      expect(agent.aborts).toBe(0);
      expect(calls.stops).toEqual([]);
    });
  }
});

describe("recovering what was said", () => {
  test("falls back to the streamed chunks when no message was added", async () => {
    const { run } = harness({
      drive: ({ agent, observer }) => {
        for (const subscriber of agent.subscribers) {
          void subscriber.onTextMessageEndEvent?.({
            event: {
              type: EventType.TEXT_MESSAGE_END,
              messageId: "streamed_1",
            },
            textMessageBuffer: "Said out loud but never persisted.",
            messages: agent.messages,
            state: agent.state,
            agent,
            // biome-ignore lint/suspicious/noExplicitAny: the subscriber params are not the subject.
          } as any);
        }
        observer.complete();
      },
    });

    expect(await run()).toEqual({
      replyText: "Said out loud but never persisted.",
    });
  });

  test("hands each tool call the run finishes to onToolCall, with its arguments", async () => {
    // 群聊把员工这一轮最后一份计划记在回复上（期二），读的就是这里交出的调用。
    const seen: { name: string; args: unknown }[] = [];
    const { run } = harness({
      onToolCall: (call) => seen.push(call),
      drive: ({ agent, observer }) => {
        for (const subscriber of agent.subscribers) {
          void subscriber.onToolCallEndEvent?.({
            event: { type: EventType.TOOL_CALL_END, toolCallId: "plan_1" },
            toolCallName: "update_plan",
            toolCallArgs: { items: [{ text: "查甲家", status: "done" }] },
            messages: agent.messages,
            state: agent.state,
            agent,
            // biome-ignore lint/suspicious/noExplicitAny: the subscriber params are not the subject.
          } as any);
          void subscriber.onTextMessageEndEvent?.({
            event: { type: EventType.TEXT_MESSAGE_END, messageId: "said_1" },
            textMessageBuffer: "Done.",
            messages: agent.messages,
            state: agent.state,
            agent,
            // biome-ignore lint/suspicious/noExplicitAny: the subscriber params are not the subject.
          } as any);
        }
        observer.complete();
      },
    });

    expect(await run()).toEqual({ replyText: "Done." });
    expect(seen).toEqual([
      {
        name: "update_plan",
        args: { items: [{ text: "查甲家", status: "done" }] },
      },
    ]);
  });

  test("hands each piece of thinking to onReasoning, with how long it took when the events say", async () => {
    // 群聊把员工这一轮的思考记在回复上（期三），读的就是这里交出的每一段。
    const seen: { text: string; ms?: number }[] = [];
    const { run } = harness({
      onReasoning: (reasoning) => seen.push(reasoning),
      drive: ({ agent, observer }) => {
        const events = [
          {
            type: EventType.REASONING_MESSAGE_START,
            messageId: "t1",
            role: "reasoning",
            timestamp: 1_000,
          },
          {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: "t1",
            delta: "先查 ",
          },
          {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: "t1",
            delta: "ENG-1。",
          },
          {
            type: EventType.REASONING_MESSAGE_END,
            messageId: "t1",
            timestamp: 13_000,
          },
          // 没带时刻的一段：只有文字，不编一个时长。
          {
            type: EventType.REASONING_MESSAGE_START,
            messageId: "t2",
            role: "reasoning",
          },
          {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: "t2",
            delta: "可以作答。",
          },
          { type: EventType.REASONING_MESSAGE_END, messageId: "t2" },
        ];
        for (const subscriber of agent.subscribers) {
          for (const event of events)
            void subscriber.onEvent?.({
              event,
              messages: agent.messages,
              state: agent.state,
              agent,
              // biome-ignore lint/suspicious/noExplicitAny: the subscriber params are not the subject.
            } as any);
          void subscriber.onTextMessageEndEvent?.({
            event: { type: EventType.TEXT_MESSAGE_END, messageId: "said_1" },
            textMessageBuffer: "Done.",
            messages: agent.messages,
            state: agent.state,
            agent,
            // biome-ignore lint/suspicious/noExplicitAny: the subscriber params are not the subject.
          } as any);
        }
        observer.complete();
      },
    });

    expect(await run()).toEqual({ replyText: "Done." });
    expect(seen).toEqual([
      { text: "先查 ENG-1。", ms: 12_000 },
      { text: "可以作答。" },
    ]);
  });

  test("throws when the turn finished without saying anything", async () => {
    const { run, calls } = harness({
      drive: ({ observer }) => observer.complete(),
    });

    await expect(run()).rejects.toThrow(
      "The turn finished without saying anything.",
    );
    expect(calls.cleaned).toHaveLength(1);
  });

  test("throws when the turn stopped to ask a question", async () => {
    const { run, calls } = harness({
      drive: (context) => {
        context.agent.pendingInterrupts = [
          // biome-ignore lint/suspicious/noExplicitAny: the interrupt's shape is not the subject.
          { id: "interrupt_1" } as any,
        ];
        answers(context);
      },
    });

    await expect(run()).rejects.toThrow("nobody to ask");
    expect(calls.cleaned).toHaveLength(1);
  });

  test("throws the interrupt sentence, not the empty-reply one, when the turn interrupted before saying anything", async () => {
    // Both conditions are true at once here: no new assistant message AND a pending interrupt. Only
    // one sentence can go on the run row and into the channel, and "finished without saying
    // anything" would be a lie about a turn that in fact stopped to ask a question.
    const { run } = harness({
      drive: ({ observer, agent }) => {
        agent.pendingInterrupts = [
          // biome-ignore lint/suspicious/noExplicitAny: the interrupt's shape is not the subject.
          { id: "interrupt_1" } as any,
        ];
        observer.complete();
      },
    });

    await expect(run()).rejects.toThrow(
      "The turn stopped to ask a question, and a routine has nobody to ask.",
    );
  });
});

/**
 * Admission is the first thing a turn does: a refused one has touched nothing, and the signal it
 * hands back is the one a pause uses to stop a turn already running.
 */
describe("a turn's admission", () => {
  test("is asked with the owner and the Bot, before the thread is touched", async () => {
    const asked: { ownerUserId: string; agentId: string; threadId?: string }[] =
      [];
    const { run, order } = harness({
      admission: async ({ ownerUserId, agentId, threadId, signal }) => {
        asked.push({ ownerUserId, agentId, threadId });
        order.push("admission");
        return signal ?? new AbortController().signal;
      },
    });

    await run();

    expect(asked).toEqual([
      { ownerUserId: OWNER, agentId: AGENT_ID, threadId: THREAD_ID },
    ]);
    expect(order[0]).toBe("admission");
  });

  test("a refusal ends the turn before any thread, lock or run", async () => {
    const { run, order, builtFor } = harness({
      admission: async () => {
        const error = new Error("Use Bots is off for this person.");
        error.name = "CapabilityRefusedError";
        throw error;
      },
    });

    await expect(run()).rejects.toThrow("Use Bots is off for this person.");
    expect(order).toEqual([]);
    expect(builtFor).toEqual([]);
  });

  test("aborting the signal it handed back stops a running turn and gives the lock back", async () => {
    const paused = new AbortController();
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { run, calls } = harness({
      admission: async () => paused.signal,
      // A run that never finishes on its own, so only the abort can end it.
      drive: () => started(),
    });

    const turn = run();
    await running;
    paused.abort();

    await expect(turn).rejects.toThrow("The headless turn was cancelled.");
    expect(calls.stops).toHaveLength(1);
    expect(calls.cleaned).toHaveLength(1);
  });

  test("a turn stopped while a tool runs does not ask the model again", async () => {
    const paused = new AbortController();
    let asked = 0;
    let over: Promise<unknown> | undefined;
    const { run } = harness({
      admission: async () => paused.signal,
      tools: [
        {
          definition: { name: "look", description: "Look.", parameters: {} },
          execute: async () => {
            paused.abort();
            return "seen";
          },
        },
      ],
      drive: ({ agent, observer, request }) => {
        agent.run = (input: RunAgentInput) => {
          asked += 1;
          const at = { threadId: input.threadId, runId: input.runId };
          const toolCallId = `call_${asked}`;
          return of<BaseEvent[]>(
            { type: EventType.RUN_STARTED, ...at },
            {
              type: EventType.TOOL_CALL_START,
              toolCallId,
              toolCallName: "look",
            },
            { type: EventType.TOOL_CALL_END, toolCallId },
            { type: EventType.RUN_FINISHED, ...at },
          );
        };
        over = agent
          .runAgent({ runId: request.input.runId })
          .catch(() => undefined)
          .finally(() => observer.complete());
      },
    });

    await expect(run()).rejects.toThrow("The headless turn was cancelled.");
    await over;
    expect(asked).toBe(1);
  });

  /** A turn that called `deliver_task`, was called off after `result`, and closed so many ms later, or never. */
  const calledOffAfter = async (result: object, closesAfter?: number) => {
    const paused = new AbortController();
    const running = Promise.withResolvers<void>();
    const { run, calls } = harness({
      admission: async () => paused.signal,
      handedIn: acceptedDelivery,
      abortGraceMs: 40,
      drive: ({ agent, observer }) => {
        agent.messages = [
          ...agent.messages,
          {
            id: "assistant_call",
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "deliver_task", arguments: "{}" },
              },
            ],
          },
          {
            id: "tool_1",
            role: "tool",
            toolCallId: "call_1",
            content: JSON.stringify(result),
          },
        ] as typeof agent.messages;
        agent.onAbort = () => {
          if (closesAfter === 0) observer.complete();
          else if (closesAfter)
            setTimeout(() => observer.complete(), closesAfter);
        };
        running.resolve();
      },
    });
    const turn = run();
    await running.promise;
    paused.abort();
    const ended = await turn.catch((error: Error) => error.message);
    expect(calls.stops).toHaveLength(1);
    expect(calls.cleaned).toHaveLength(1);
    return ended;
  };

  test("a turn called off after its hand-in was accepted has done its work, and is not cancelled", async () => {
    for (const closesAfter of [0, 5])
      expect(
        await calledOffAfter({ delivered: true }, closesAfter),
      ).toMatchObject({ replyText: "" });
  });

  test("called off after a hand-in that was sent back, or without ever closing, it is", async () => {
    const cancelled = "The headless turn was cancelled.";
    expect(await calledOffAfter({ bounced: true }, 5)).toBe(cancelled);
    expect(await calledOffAfter({ delivered: true })).toBe(cancelled);
  });
});

/**
 * The waiting details travel two ways: as an `xiongbao.headless.waiting` CUSTOM event, and on the
 * interrupt's metadata for when that event did not survive the trip. Both must end the turn as a
 * suspension that names the open request, never as the generic "nobody to ask" failure, or the
 * request the person still has to answer is lost.
 */
describe("a turn waiting on a person", () => {
  const WAITING = {
    kind: "approval",
    requestId: "request_1",
    message: "Waiting for Ada to approve the transfer.",
  };

  const interruptCarrying = (metadata: Record<string, unknown>) =>
    // biome-ignore lint/suspicious/noExplicitAny: only the metadata is the subject.
    ({ id: "interrupt_1", metadata }) as any;

  test("a waiting carried on the interrupt suspends the turn with its details", async () => {
    const { run, calls } = harness({
      drive: ({ agent, observer }) => {
        agent.pendingInterrupts = [
          interruptCarrying({ [XIONGBAO_WAITING_METADATA]: WAITING }),
        ];
        observer.complete();
      },
    });

    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HeadlessToolSuspension);
    expect((error as HeadlessToolSuspension).message).toBe(WAITING.message);
    expect((error as HeadlessToolSuspension).waiting).toEqual(WAITING);
    expect(calls.cleaned).toHaveLength(1);
  });

  test("a carried waiting without its own message gets the default sentence", async () => {
    const { run } = harness({
      drive: ({ agent, observer }) => {
        agent.pendingInterrupts = [
          interruptCarrying({
            [XIONGBAO_WAITING_METADATA]: { kind: "question" },
          }),
        ];
        observer.complete();
      },
    });

    await expect(run()).rejects.toThrow("The turn is waiting for human input.");
  });

  test("a carried waiting wins over whatever the turn said before it stopped", async () => {
    const { run } = harness({
      drive: (context) => {
        context.agent.pendingInterrupts = [
          interruptCarrying({ [XIONGBAO_WAITING_METADATA]: WAITING }),
        ];
        answers(context);
      },
    });

    await expect(run()).rejects.toBeInstanceOf(HeadlessToolSuspension);
  });

  test("metadata without a kind is not a waiting, and reads as an interrupt", async () => {
    const { run } = harness({
      drive: ({ agent, observer }) => {
        agent.pendingInterrupts = [
          interruptCarrying({
            [XIONGBAO_WAITING_METADATA]: { requestId: "request_1" },
          }),
        ];
        observer.complete();
      },
    });

    await expect(run()).rejects.toThrow("nobody to ask");
  });

  test("the CUSTOM event wins over the copy carried on the interrupt", async () => {
    const fromEvent = { kind: "approval", requestId: "request_event" };
    const { run } = harness({
      drive: ({ agent, observer }) => {
        observer.next({
          type: EventType.CUSTOM,
          name: "xiongbao.headless.waiting",
          value: fromEvent,
          // biome-ignore lint/suspicious/noExplicitAny: the harness observer types only RUN_ERROR.
        } as any);
        agent.pendingInterrupts = [
          interruptCarrying({ [XIONGBAO_WAITING_METADATA]: WAITING }),
        ];
        observer.complete();
      },
    });

    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HeadlessToolSuspension);
    expect((error as HeadlessToolSuspension).waiting).toEqual(fromEvent);
  });
});

describe("a RUN_ERROR through next", () => {
  test("rejects rather than hanging, and does not read as an empty answer", async () => {
    const { run, calls } = harness({
      drive: ({ observer }) => {
        observer.next({
          type: EventType.RUN_ERROR,
          message: "the model refused",
        });
        observer.complete();
      },
    });

    await expect(run()).rejects.toThrow("the model refused");
    expect(calls.cleaned).toHaveLength(1);
  });
});

describe("what the trail is told started the turn", () => {
  test("the Bot is built for the routine, not for the owner acting by hand", async () => {
    const { run, builtFor } = harness({});

    await run();

    expect(builtFor).toHaveLength(1);
    expect(builtFor[0]?.initiator).toEqual({
      kind: "routine",
      id: ROUTINE_ID,
    });
  });
});

test("drawnComponents returns the charts that were drawn, never a refused or unknown call", () => {
  const call = (id: string, name: string, args: string) => ({
    id,
    type: "function" as const,
    function: { name, arguments: args },
  });
  const messages: Message[] = [
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [
        call("c1", "showBarChart", '{"title":"Top","points":[]}'),
        call("c2", "showPieChart", '{"title":"Refused","points":[]}'),
        call("c3", "browser_navigate", '{"url":"https://x.test"}'),
        call("c4", "showLineChart", "not json"),
      ],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: "c1",
      content: "The bar chart is saved.",
    },
    {
      id: "t2",
      role: "tool",
      toolCallId: "c2",
      content: "Not shown: Donut chart. Withheld.",
    },
    { id: "t3", role: "tool", toolCallId: "c3", content: "ok" },
    { id: "t4", role: "tool", toolCallId: "c4", content: "saved" },
  ];
  const names = new Set(HEADLESS_COMPONENTS.map(({ name }) => name));
  expect(drawnComponents(messages, names)).toEqual([
    { name: "showBarChart", args: { title: "Top", points: [] } },
  ]);
  // A turn with no catalog drew nothing, whatever its tool calls were named.
  expect(drawnComponents(messages, new Set())).toEqual([]);
});

/*
 * 微信里的一句话、例行任务到点：没有页面替它问。批准过的一步做成了，结果却没进对话，以前整步被拿掉，员工会再做一遍。
 */
describe("a turn without a page hears what became of earlier steps", () => {
  const rows: HistoryRow[] = [
    { id: "u1", role: "user", content: "Send it and save it." },
    {
      id: "a1",
      role: "assistant",
      toolCalls: [
        { id: "mail", name: "send_email", args: "{}" },
        { id: "save", name: "computer_write_file", args: "{}" },
        { id: "look", name: "search", args: "{}" },
      ],
    },
    { id: "u2", role: "user", content: "Hello?" },
  ];
  const told = (messages: unknown) =>
    (
      messages as { role: string; toolCallId?: string; content?: unknown }[]
    ).flatMap((message) =>
      message.role === "tool" ? [[message.toolCallId, message.content]] : [],
    );

  test("what was done is told as done, what is still waiting is not to be repeated, and only what was done is kept", async () => {
    const asked: (readonly string[])[] = [];
    const { run, calls } = harness({
      history: rows,
      stepAnswers: (steps) => {
        asked.push(steps);
        return new Map([
          ["mail", "Sent to a@example.com."],
          ["save", null],
        ]);
      },
    });
    await run();
    expect(asked).toEqual([["mail", "save", "look"]]);
    const [sent] = calls.runs;
    expect(told(sent?.input.messages)).toEqual([
      ["mail", "Sent to a@example.com."],
      ["save", NO_ANSWER_YET],
    ]);
    expect(sent?.persistedInputMessages).toHaveLength(2);
    expect(told(sent?.persistedInputMessages)).toEqual([
      ["mail", "Sent to a@example.com."],
    ]);
  });

  test("a result kept after the person's next words is still read beside its call", async () => {
    const { run, calls, order } = harness({
      history: [
        ...rows.map((row) => ({
          ...row,
          toolCalls: row.toolCalls?.slice(0, 1),
        })),
        { id: "a2", role: "assistant", content: "Hi." },
        { id: "t1", role: "tool", toolCallId: "mail", content: "Sent." },
      ],
      stepAnswers: () => new Map(),
    });
    await run();
    expect(order).not.toContain("stepAnswers");
    expect(
      calls.runs[0]?.input.messages.slice(0, -1).map(({ id }) => id),
    ).toEqual(["u1", "a1", "t1", "u2", "a2"]);
  });

  test("a turn whose conversation has every result asks nothing, and one that cannot ask runs all the same", async () => {
    const healthy = harness({
      history: THREE_ROWS,
      stepAnswers: () => new Map(),
    });
    await healthy.run();
    expect(healthy.order).not.toContain("stepAnswers");

    const broken = harness({
      history: rows,
      stepAnswers: () => {
        throw new Error("the database is away");
      },
    });
    expect(await broken.run()).toEqual({
      replyText: "Three things happened.",
    });
    // 问不到，不等于没做：叫员工别重复，下一轮再问。
    expect(told(broken.calls.runs[0]?.input.messages)).toEqual([
      ["mail", NO_ANSWER_YET],
      ["save", NO_ANSWER_YET],
      ["look", NO_ANSWER_YET],
    ]);
  });

  const step = (id: string) => ({
    id,
    type: "function" as const,
    function: { name: "computer_write_file", arguments: "{}" },
  });
  /** 第一步的卡片还等着，本人说了别的话，员工又问了第二步；现在接着第二步说。 */
  const second = {
    snapshot: {
      runId: "run_second",
      threadId: THREAD_ID,
      toolCallId: "second",
      toolName: "computer_write_file",
      args: {},
      messages: [
        { id: "a1", role: "assistant", toolCalls: [step("first")] },
        { id: "t1", role: "tool", toolCallId: "first", content: NO_ANSWER_YET },
        { id: "u2", role: "user", content: "Save it too." },
        {
          id: "a2",
          role: "assistant",
          toolCalls: [step("second"), step("beside")],
        },
      ] as Message[],
      state: {},
      context: [],
      forwardedProps: undefined,
    },
    result: { content: '{"ok":true}' },
    messageId: "approval:request_2",
  };

  test.each([
    ["is told of the others", "Sent to a@example.com.", true],
    ["that cannot ask says what it knew", NO_ANSWER_YET, false],
  ])(
    "a turn picked up after one step %s, keeps the answer it was given, and stores no stand-in over a real one",
    async (_name, first, canAsk) => {
      const { run, calls } = harness({
        ...(canAsk
          ? {
              stepAnswers: (steps: readonly string[]) => {
                expect(steps).toEqual(["first", "beside"]);
                return new Map([["first", first]]);
              },
            }
          : {}),
        continuation: second,
      });
      await run();
      const [sent] = calls.runs;
      expect(told(sent?.input.messages)).toEqual([
        ["first", first],
        ["second", '{"ok":true}'],
        ["beside", NOT_RUN_WHILE_WAITING],
      ]);
      expect(sent?.persistedInputMessages?.map(({ id }) => id)).toEqual([
        "a1",
        ...(canAsk ? ["answer:first"] : []),
        "u2",
        "a2",
        "approval:request_2",
        "approval:request_2:beside",
      ]);
    },
  );
});

describe("a turn picked up after the person decides one of several steps", () => {
  /*
   * A Bot fills in a form in one breath: four fields, four steps asked for at once. The first one
   * needs the person (a hand-off, or Allow once / Deny), so the turn stops there, and the three after
   * it are never run. The person says "Don't do it", and the turn is picked up with their answer.
   *
   * The Claude Agent SDK Bot holds every step it handed out and goes on only when each has an answer:
   * sent the person's answer alone, it ended the run with RUN_STARTED, RUN_FINISHED and nothing said
   * (traced live against the harness), and the person's decision was never answered.
   */
  const asked = ["call_name", "call_email", "call_plant", "call_note"];
  const continuation = {
    snapshot: {
      runId: "run_form",
      threadId: THREAD_ID,
      toolCallId: "call_name",
      toolName: "computer_type",
      args: { ref: "e6", text: "Test Robot", snapshotId: 2 },
      messages: [
        {
          id: "u1",
          role: "user" as const,
          content: "Sign me up on this form.",
        },
        {
          id: "a1",
          role: "assistant" as const,
          content: "Let me fill them in.",
          toolCalls: asked.map((id) => ({
            id,
            type: "function" as const,
            function: { name: "computer_type", arguments: "{}" },
          })),
        },
      ],
      state: {},
      context: [],
      forwardedProps: undefined,
    },
    result: { content: DECLINED_BY_PERSON, error: DECLINED_BY_PERSON },
    messageId: "approval:request_1",
  };
  /** The Bot as the Claude Agent SDK harness behaves: it answers once every step it asked for has an answer. */
  const waitsForEveryStep: Driver = ({ agent, observer, request }) => {
    const answered = new Set(
      (
        request.input as unknown as {
          messages: { role: string; toolCallId?: string }[];
        }
      ).messages.flatMap((message) =>
        message.role === "tool" && message.toolCallId
          ? [message.toolCallId]
          : [],
      ),
    );
    if (asked.every((id) => answered.has(id)))
      agent.messages = [
        ...agent.messages,
        {
          id: "assistant_reply",
          role: "assistant",
          content: "I didn't fill in the form, because you said no.",
        },
      ] as typeof agent.messages;
    observer.complete();
  };

  test("the Bot hears about every step it asked for, and answers the person", async () => {
    const { run, calls } = harness({
      continuation,
      drive: waitsForEveryStep,
    });

    expect(await run()).toEqual({
      replyText: "I didn't fill in the form, because you said no.",
    });
    const [first] = calls.runs;
    if (!first) throw new Error("The turn never ran.");
    const sent = first.input.messages as unknown as {
      id: string;
      role: string;
      toolCallId?: string;
      content?: unknown;
    }[];
    // The person's answer for the step that waited, and a plain "not run" for each step after it.
    expect(
      sent
        .filter((message) => message.role === "tool")
        .map((message) => [message.toolCallId, message.content]),
    ).toEqual([
      ["call_name", DECLINED_BY_PERSON],
      ["call_email", NOT_RUN_WHILE_WAITING],
      ["call_plant", NOT_RUN_WHILE_WAITING],
      ["call_note", NOT_RUN_WHILE_WAITING],
    ]);
    // The steps are kept with the conversation, so it reads them as not done, not as still going.
    expect(first.persistedInputMessages?.map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "approval:request_1",
      "approval:request_1:call_email",
      "approval:request_1:call_plant",
      "approval:request_1:call_note",
    ]);
  });

  /*
   * 内置员工同时做一口气要的几步：停在 call_name 时，旁边不用问的几步可能已经做完了，结果在存着的对话里，停下时的
   * 那一份里没有。说成「没有执行，需要就再做一遍」，员工就真的再做一遍。
   */
  test("a step that was done beside the one that waited is told as done, never to be run again", async () => {
    const { run, calls } = harness({
      continuation,
      drive: waitsForEveryStep,
      history: [
        { id: "u1", role: "user", content: "Sign me up on this form." },
        {
          id: "a1",
          role: "assistant",
          toolCalls: asked.map((id) => ({
            id,
            name: "computer_type",
            args: "{}",
          })),
        },
        {
          id: "stood",
          role: "tool",
          toolCallId: "call_plant",
          content: NO_ANSWER_YET,
        },
        {
          id: "done",
          role: "tool",
          toolCallId: "call_email",
          content: '{"sent":true}',
        },
        // 等本人的这一步，答案由这一轮自己带着，存着的不作数。
        {
          id: "old",
          role: "tool",
          toolCallId: "call_name",
          content: "an older answer",
        },
      ],
    });
    await run();
    const [sent] = calls.runs;
    const messages = sent?.input.messages as unknown as {
      role: string;
      toolCallId?: string;
      content?: unknown;
    }[];
    expect(
      messages
        .filter((message) => message.role === "tool")
        .map((message) => [message.toolCallId, message.content]),
    ).toEqual([
      ["call_email", '{"sent":true}'],
      ["call_name", DECLINED_BY_PERSON],
      ["call_plant", NOT_RUN_WHILE_WAITING],
      ["call_note", NOT_RUN_WHILE_WAITING],
    ]);
    expect(sent?.persistedInputMessages?.map(({ id }) => id)).toEqual([
      "approval:request_1",
      "approval:request_1:call_plant",
      "approval:request_1:call_note",
    ]);
  });

  /** 停下时的那一份只到 call_name 自己为止：同一条消息里排在它后面的几步，只有存着的对话里有。 */
  test("the steps asked for after the one that waited are known too, but one cut off half-way is not", async () => {
    const [u1, a1] = continuation.snapshot.messages;
    const { run, calls } = harness({
      continuation: {
        ...continuation,
        snapshot: {
          ...continuation.snapshot,
          messages: [
            u1,
            { ...a1, toolCalls: a1?.toolCalls?.slice(0, 1) },
          ] as Message[],
        },
      },
      history: [
        { id: "u1", role: "user", content: "Sign me up on this form." },
        {
          id: "a1",
          role: "assistant",
          toolCalls: asked.map((id) => ({
            id,
            name: "computer_type",
            // 没有参数的工具，有的模型只传来空串；它已经做了，就不算写了一半。
            args:
              id === "call_note"
                ? '{"text":"Hel'
                : id === "call_email"
                  ? ""
                  : "{}",
          })),
        },
        {
          id: "done",
          role: "tool",
          toolCallId: "call_email",
          content: '{"sent":true}',
        },
      ],
    });
    await run();
    const sent = calls.runs[0]?.input.messages as unknown as {
      role: string;
      toolCalls?: { id: string }[];
      toolCallId?: string;
      content?: unknown;
    }[];
    expect(
      sent.flatMap(({ toolCalls }) => toolCalls ?? []).map(({ id }) => id),
    ).toEqual(["call_name", "call_email", "call_plant"]);
    expect(
      sent
        .filter((message) => message.role === "tool")
        .map((message) => [message.toolCallId, message.content]),
    ).toEqual([
      ["call_email", '{"sent":true}'],
      ["call_name", DECLINED_BY_PERSON],
      ["call_plant", NOT_RUN_WHILE_WAITING],
    ]);
  });

  describe("what happened in the conversation since the turn stopped", () => {
    const before: HistoryRow[] = [
      { id: "u1", role: "user", content: "Sign me up on this form." },
      {
        id: "a1",
        role: "assistant",
        content: "Let me fill them in.",
        toolCalls: asked.map((id) => ({
          id,
          name: "computer_type",
          args: "{}",
        })),
      },
    ];
    const since: HistoryRow[] = [
      { id: "u2", role: "user", content: "Send the letter first." },
      {
        id: "a2",
        role: "assistant",
        toolCalls: [{ id: "call_letter", name: "send_letter", args: "{}" }],
      },
      {
        id: "t2",
        role: "tool",
        toolCallId: "call_letter",
        content: '{"sent":true}',
      },
    ];
    const contextOf = async (
      history: HistoryRow[],
      snapshot: Partial<typeof continuation.snapshot> = {},
      stepAnswers?: Parameters<typeof harness>[0]["stepAnswers"],
    ) => {
      const { run, calls } = harness({
        continuation: {
          ...continuation,
          snapshot: { ...continuation.snapshot, ...snapshot },
        },
        history,
        ...(stepAnswers ? { stepAnswers } : {}),
      });
      await run();
      const { input } = calls.runs[0] as unknown as {
        input: {
          context: { description: string; value: string }[];
          messages: { id: string; role: string }[];
        };
      };
      return input;
    };

    test("is told to the turn beside its messages, which stay as they were", async () => {
      const { context, messages } = await contextOf([...before, ...since]);
      expect(context).toHaveLength(1);
      expect(context[0]?.value).toContain("computer_type");
      expect(context[0]?.value).toContain("Send the letter first.");
      expect(context[0]?.value).toContain("send_letter");
      expect(context[0]?.value).not.toContain("Sign me up on this form.");
      expect(messages.map(({ id }) => id).slice(0, 2)).toEqual(["u1", "a1"]);
      expect(messages.some(({ id }) => id === "u2" || id === "a2")).toBe(false);
      expect(messages.at(-1)?.role).toBe("tool");
    });

    test("is not told when nothing did, and the answers of the steps beside it are not it", async () => {
      const { context } = await contextOf([
        ...before,
        {
          id: "t-email",
          role: "tool",
          toolCallId: "call_email",
          content: '{"ok":true}',
        },
        { id: "t-name", role: "tool", toolCallId: "call_name", content: "" },
      ]);
      expect(context).toEqual([]);
    });

    test("is told anew from the first stop when the turn has stopped again, in place of what it was told then", async () => {
      const later: HistoryRow[] = [
        { id: "u3", role: "user", content: "And post it." },
      ];
      const first = {
        id: "a0",
        role: "assistant",
        toolCalls: [{ id: "call_first", name: "computer_click", args: "{}" }],
      } as HistoryRow;
      const other = { description: "Something else", value: "kept" };
      const { context } = await contextOf(
        // 头一次停在 call_first；那以后本人说过话；接着说的那一轮又停在 call_email。
        [
          ...before.slice(0, 1),
          first,
          ...since.slice(0, 2),
          ...before.slice(1),
          ...since.slice(2),
          ...later,
        ],
        {
          context: [
            other,
            {
              description:
                "Said and done in this conversation since the step that waited (call_first)",
              value: "the letter still waits",
            },
          ] as never,
        },
      );
      expect(context).toHaveLength(2);
      expect(context[0]).toEqual(other);
      expect(context[1]?.description).toEndWith("(call_first)");
      const { since: told } = JSON.parse(context[1]?.value ?? "") as {
        since: { id: string; content?: string }[];
      };
      expect(told.map(({ id }) => id)).toEqual(["u2", "a2", "t2", "u3"]);
      expect(told[2]?.content).toContain("sent");
    });

    test("a step of it that still waits is told as waiting", async () => {
      const { context } = await contextOf(
        [...before, ...since.slice(0, 2)],
        {},
        (calls) => new Map(calls.map((id) => [id, null])),
      );
      expect(context[0]?.value).toContain(NO_ANSWER_YET);
    });

    test("the stopped step is found by the last message both know when the conversation does not hold it", async () => {
      const { context } = await contextOf([...before.slice(0, 1), ...since]);
      expect(context[0]?.value).toContain("send_letter");
      const unknown = await contextOf(since);
      expect(unknown.context).toEqual([]);
    });
  });

  test("a step answered before the turn stopped keeps its own answer", async () => {
    const answeredFirst = {
      ...continuation,
      snapshot: {
        ...continuation.snapshot,
        toolCallId: "call_email",
        messages: [
          ...continuation.snapshot.messages,
          {
            id: "t1",
            role: "tool" as const,
            toolCallId: "call_name",
            content: '{"ok":true}',
          },
        ],
      },
    };
    const { run, calls } = harness({
      continuation: answeredFirst,
      drive: waitsForEveryStep,
    });

    await run();
    const [sent] = calls.runs;
    if (!sent) throw new Error("The turn never ran.");
    const results = (
      sent.input.messages as unknown as {
        role: string;
        toolCallId?: string;
        content?: unknown;
      }[]
    )
      .filter((message) => message.role === "tool")
      .map((message) => [message.toolCallId, message.content]);
    expect(results).toEqual([
      ["call_name", '{"ok":true}'],
      ["call_email", DECLINED_BY_PERSON],
      ["call_plant", NOT_RUN_WHILE_WAITING],
      ["call_note", NOT_RUN_WHILE_WAITING],
    ]);
  });
});
