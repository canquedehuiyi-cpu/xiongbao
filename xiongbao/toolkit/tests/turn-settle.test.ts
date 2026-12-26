import { describe, expect, test } from "bun:test";
import { AbstractAgent, type Message } from "@ag-ui/client";
import { EMPTY, Observable } from "rxjs";
import {
  HeadlessToolSuspension,
  XIONGBAO_WAITING_METADATA,
} from "../src/headless-tools";
import {
  createTurnRunner,
  settle,
  type TurnEvidence,
  turnInput,
  turnMessages,
} from "../src/run-turn";

/**
 * How a headless turn ends, decided without running one.
 *
 * `routine-run-turn.test.ts` drives every exit path through a real runner; this file pins the one
 * decision those paths feed, so a change to the order is a change to a table rather than a reading
 * of the runner's control flow.
 */

const REPLY: Message = {
  id: "assistant_1",
  role: "assistant",
  content: "Three things happened.",
};

function evidence(overrides: Partial<TurnEvidence> = {}): TurnEvidence {
  return {
    stopped: false,
    added: [],
    chunks: [],
    pendingInterrupts: [],
    componentNames: new Set(),
    ...overrides,
  };
}

const waiting = new HeadlessToolSuspension("Waiting for Ada.", {
  kind: "approval",
  requestId: "request_1",
});

const interrupt = (metadata?: Record<string, unknown>) =>
  ({ id: "interrupt_1", ...(metadata ? { metadata } : {}) }) as never;

describe("settle", () => {
  test("a run that answered completes with what it said", () => {
    expect(settle(evidence({ added: [REPLY] }))).toEqual({
      kind: "completed",
      replyText: "Three things happened.",
      components: [],
    });
  });

  test("falls back to the streamed chunks when nothing was added", () => {
    expect(settle(evidence({ chunks: ["One.", "Two."] }))).toEqual({
      kind: "completed",
      replyText: "One.\n\nTwo.",
      components: [],
    });
  });

  test("nothing said and nothing pending is empty", () => {
    expect(settle(evidence())).toEqual({ kind: "empty" });
  });

  /*
   * 交付即收尾：被接受的交付之后这一轮不再说话。这是完成，不是「什么也没说」，否则审批续跑会把它当失败重跑、
   * 重复交付（prod-anomalies 2.3 ①）。
   */
  describe("a hand-in the host accepts", () => {
    const handedIn = (name: string, result: string) =>
      name === "deliver_task" && JSON.parse(result).delivered === true;
    const handIn = (result: string): Message[] => [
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
      { id: "tool_1", role: "tool", toolCallId: "call_1", content: result },
    ];

    test("then silence completes with an empty reply", () => {
      expect(
        settle(
          evidence({
            added: handIn(JSON.stringify({ delivered: true })),
            handedIn,
          }),
        ),
      ).toEqual({ kind: "completed", replyText: "", components: [] });
    });

    test("a bounced hand-in is no hand-in: still empty", () => {
      expect(
        settle(
          evidence({
            added: handIn(JSON.stringify({ bounced: true })),
            handedIn,
          }),
        ),
      ).toEqual({ kind: "empty" });
    });

    test("without the host's predicate, silence is empty as before", () => {
      expect(
        settle(
          evidence({ added: handIn(JSON.stringify({ delivered: true })) }),
        ),
      ).toEqual({ kind: "empty" });
    });

    /*
     * The boundary is the turn, as the agent's own "delivery ends the turn" counts it: everything
     * after the person's latest message, however many runs the host cut it into.
     */
    const asked: Message = { id: "user_1", role: "user", content: "Fix it." };
    const approved: Message = {
      id: "approval:1",
      role: "tool",
      toolCallId: "call_check",
      content: "checked",
    };

    test("a hand-in earlier in this turn counts when the carried-on run ends at once", () => {
      // Handed in, let one more step for a reminder, stopped there on an approval; carried on after
      // the decision, the agent ends the turn without asking the model, so this run adds nothing.
      expect(
        settle(
          evidence({
            added: [],
            handedIn,
            conversation: [
              asked,
              ...handIn(JSON.stringify({ delivered: true })),
              {
                id: "assistant_check",
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "call_check",
                    type: "function",
                    function: { name: "computer_run_command", arguments: "{}" },
                  },
                ],
              },
              approved,
            ],
          }),
        ),
      ).toEqual({ kind: "completed", replyText: "", components: [] });
    });

    test("a hand-in from before the person's latest message is an earlier turn's: still empty", () => {
      expect(
        settle(
          evidence({
            added: [],
            handedIn,
            conversation: [
              { id: "user_0", role: "user", content: "Do the first card." },
              ...handIn(JSON.stringify({ delivered: true })),
              asked,
            ],
          }),
        ),
      ).toEqual({ kind: "empty" });
    });

    test("an interrupt still outranks it", () => {
      expect(
        settle(
          evidence({
            added: handIn(JSON.stringify({ delivered: true })),
            handedIn,
            pendingInterrupts: [interrupt()],
          }),
        ),
      ).toEqual({ kind: "interrupted" });
    });
  });

  /*
   * Each row adds one condition that outranks everything below it, on top of evidence that would
   * otherwise settle as the row below. The order is the contract.
   */
  const failure = new Error("the model refused");
  const lost = new Error("lock lost");
  const ladder: [string, TurnEvidence, string][] = [
    [
      "a failure that escaped the run outranks everything",
      evidence({
        failed: { error: failure },
        heartbeatError: lost,
        stopped: true,
        waiting,
        added: [REPLY],
      }),
      "failed",
    ],
    [
      "a lost lock outranks the deadline",
      evidence({
        heartbeatError: lost,
        stopped: true,
        waiting,
        added: [REPLY],
      }),
      "lockLost",
    ],
    [
      "the deadline outranks a waiting",
      evidence({ stopped: true, waiting, added: [REPLY] }),
      "timedOut",
    ],
    [
      "an announced waiting outranks a reply",
      evidence({ waiting, added: [REPLY] }),
      "suspended",
    ],
    [
      "a waiting carried on the interrupt outranks a reply",
      evidence({
        added: [REPLY],
        pendingInterrupts: [
          interrupt({ [XIONGBAO_WAITING_METADATA]: { kind: "question" } }),
        ],
      }),
      "suspended",
    ],
    [
      "a bare interrupt outranks a reply",
      evidence({ added: [REPLY], pendingInterrupts: [interrupt()] }),
      "interrupted",
    ],
    [
      "a bare interrupt outranks saying nothing",
      evidence({ pendingInterrupts: [interrupt()] }),
      "interrupted",
    ],
  ];
  for (const [name, input, kind] of ladder) {
    test(name, () => {
      expect(settle(input).kind).toBe(kind);
    });
  }

  test("a failure keeps the exact value the run rejected with, even undefined", () => {
    expect(settle(evidence({ failed: { error: undefined } }))).toEqual({
      kind: "failed",
      error: undefined,
    });
  });

  test("the announced waiting wins over the copy carried on the interrupt", () => {
    const outcome = settle(
      evidence({
        waiting,
        pendingInterrupts: [
          interrupt({
            [XIONGBAO_WAITING_METADATA]: {
              kind: "question",
              requestId: "other",
            },
          }),
        ],
      }),
    );
    expect(outcome).toEqual({ kind: "suspended", suspension: waiting });
  });

  test("a carried waiting without a kind is not a waiting", () => {
    expect(
      settle(
        evidence({
          pendingInterrupts: [
            interrupt({ [XIONGBAO_WAITING_METADATA]: { requestId: "r" } }),
          ],
        }),
      ).kind,
    ).toBe("interrupted");
  });

  test("components are reported only by the names it was given", () => {
    const drew: Message[] = [
      {
        id: "a",
        role: "assistant",
        content: "Here.",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "showBarChart", arguments: '{"title":"Top"}' },
          },
        ],
      },
      { id: "t", role: "tool", toolCallId: "c1", content: "saved" },
    ];
    expect(
      settle(
        evidence({ added: drew, componentNames: new Set(["showBarChart"]) }),
      ),
    ).toEqual({
      kind: "completed",
      replyText: "Here.",
      components: [{ name: "showBarChart", args: { title: "Top" } }],
    });
    expect(settle(evidence({ added: drew }))).toEqual({
      kind: "completed",
      replyText: "Here.",
      components: [],
    });
  });
});

describe("turnMessages", () => {
  const seeded: Message[] = [
    { id: "m1", role: "user", content: "Hello." },
    { id: "m2", role: "assistant", content: "Hello back." },
  ];
  const turn: Message = { id: "now", role: "user", content: "Again." };

  test("a fresh turn is the history plus its own message, and persists only that message", () => {
    const { messages, persistedInputMessages } = turnMessages({
      seeded,
      historicIds: new Set(["m1", "m2"]),
      turn,
    });
    expect(messages.map((message) => message.id)).toEqual(["m1", "m2", "now"]);
    expect(persistedInputMessages.map((message) => message.id)).toEqual([
      "now",
    ]);
  });

  test("a continuation is its snapshot plus the answer, and never the turn message", () => {
    const { messages, persistedInputMessages } = turnMessages({
      seeded,
      historicIds: new Set(["m1"]),
      turn,
      continuation: {
        snapshot: {
          runId: "run",
          threadId: "thread",
          toolCallId: "call_1",
          toolName: "send",
          args: {},
          messages: [
            { id: "m1", role: "user", content: "Send it." },
            {
              id: "a1",
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "send", arguments: "{}" },
                },
              ],
            },
          ],
          state: {},
          context: [],
          forwardedProps: undefined,
        },
        result: { content: "approved" },
        messageId: "answer_1",
      },
    });
    expect(messages.map((message) => message.id)).toEqual([
      "m1",
      "a1",
      "answer_1",
    ]);
    expect(persistedInputMessages.map((message) => message.id)).toEqual([
      "a1",
      "answer_1",
    ]);
  });
});

describe("turnInput", () => {
  const tools = [
    {
      definition: { name: "offered", description: "", parameters: {} },
      execute: async () => "",
    },
    {
      definition: { name: "refusal_only", description: "", parameters: {} },
      hidden: true,
      execute: async () => "",
    },
  ];

  test("offers only the tools that are not hidden, and resumes nothing on a fresh turn", () => {
    const input = turnInput({
      threadId: "thread",
      runId: "run",
      messages: [],
      state: {},
      tools,
    });
    expect(input.tools.map((tool) => tool.name)).toEqual(["offered"]);
    expect(input.context).toEqual([]);
    expect("resume" in input).toBe(false);
  });
});

/** 只有这一处真的跑一轮：交付被接受以后才被叫停的，等它收尾等多久。 */
describe("交付以后被叫停的一轮", () => {
  const HANDED_IN = [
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
    { id: "tool_1", role: "tool", toolCallId: "call_1", content: "收下了" },
  ] as Message[];

  class Employee extends AbstractAgent {
    readonly stopped = Promise.withResolvers<void>();
    run = () => EMPTY;
    override abortRun = () => this.stopped.resolve();
  }

  /** 停下以后过 `closesAfter` 毫秒它的流才关；停下的宽限只有 20 毫秒，列文件的另有 `observeGraceMs`。 */
  async function calledOff(
    closesAfter: number,
    observed: Partial<Parameters<typeof createTurnRunner>[0]>,
  ) {
    const agent = new Employee({ agentId: "bot" });
    const calledOffBy = new AbortController();
    const running = Promise.withResolvers<void>();
    const turn = createTurnRunner({
      intelligence: {
        getOrCreateThread: async () => ({}),
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async (lock: object) => lock,
        ɵrenewThreadLock: async () => ({}),
        ɵcleanupThreadLock: async () => undefined,
      } as never,
      runner: {
        run: () =>
          new Observable((out) => {
            agent.messages = [...agent.messages, ...HANDED_IN];
            void agent.stopped.promise
              .then(() => Bun.sleep(closesAfter))
              .then(() => out.complete());
            running.resolve();
          }),
        stop: async () => true,
      } as never,
      admission: async () => calledOffBy.signal,
      buildAgentFor: async () => agent,
      handedIn: (_tool, result) => result === "收下了",
      abortGraceMs: 20,
      ...observed,
    })({
      ownerUserId: "person",
      routineId: "routine",
      agentId: "bot",
      threadId: "thread",
      instruction: "把订单提交了",
    });
    await running.promise;
    calledOffBy.abort();
    return turn.then(
      ({ replyText }) => ({ replyText }),
      (error: Error) => error.message,
    );
  }
  const listing = { observeTurn: <T>(stream: T) => stream };

  test("停下以后还要列它留下的文件：等到列完，算它做完了", async () => {
    expect(
      await calledOff(150, { ...listing, observeGraceMs: 10_000 }),
    ).toEqual({ replyText: "" });
  });

  test("没有文件要列的不多等；要列的，等过了头也不再等", async () => {
    const cancelled = "The headless turn was cancelled.";
    expect(await calledOff(5_000, { observeGraceMs: 10_000 })).toBe(cancelled);
    expect(await calledOff(5_000, { ...listing, observeGraceMs: 20 })).toBe(
      cancelled,
    );
  });
});
