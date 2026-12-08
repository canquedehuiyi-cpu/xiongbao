import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  Middleware,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable, type Subscriber } from "rxjs";
import {
  NATIVE_CALL_CAPTURE_CEILING_MS,
  nativeApprovalRun,
  nativeRunScope,
} from "../src/native-approval";

/*
 * 审批中间件自己的开销与等待上限。
 *
 * 以前中间件走 `@ag-ui/client` 的 `runNextWithState`：每个事件都 `await setTimeout(0)`，再把整段
 * messages 和 state 各 `structuredClone` 一遍，代价是「事件数 × 历史长度」。长任务里一步就有几千个思考、
 * 参数小片，服务器工具要等好几秒才轮到。现在只在 `TOOL_CALL_END` 处给对话拍一次快照。
 */

type Run = NonNullable<ReturnType<typeof nativeRunScope>["run"]>;

/** 长历史：count 条，每条 size 字。 */
function history(count: number, size: number): Message[] {
  const text = "历".repeat(size);
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? { id: `u${i}`, role: "user" as const, content: text }
      : { id: `a${i}`, role: "assistant" as const, content: text },
  );
}

function inputWith(messages: Message[], state: unknown = {}): RunAgentInput {
  return {
    threadId: "thread",
    runId: "run",
    messages,
    state,
    tools: [],
    context: [],
    forwardedProps: {},
  };
}

const event = (e: Record<string, unknown>) => e as unknown as BaseEvent;

/** 一步：很多思考小片，然后一次调用，参数一小片一小片流出。 */
function longStep(
  emit: (e: BaseEvent) => void,
  {
    thoughts,
    argPieces,
    id,
  }: { thoughts: number; argPieces: number; id: string },
) {
  emit(event({ type: EventType.REASONING_START, messageId: `r-${id}` }));
  emit(
    event({
      type: EventType.REASONING_MESSAGE_START,
      messageId: `r-${id}`,
      role: "reasoning",
    }),
  );
  for (let i = 0; i < thoughts; i++)
    emit(
      event({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: `r-${id}`,
        delta: "想。",
      }),
    );
  emit(event({ type: EventType.REASONING_MESSAGE_END, messageId: `r-${id}` }));
  emit(event({ type: EventType.REASONING_END, messageId: `r-${id}` }));
  emit(
    event({
      type: EventType.TOOL_CALL_START,
      toolCallId: id,
      toolCallName: "deliver_task",
      parentMessageId: `m-${id}`,
    }),
  );
  emit(
    event({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: '{"s":"' }),
  );
  for (let i = 0; i < argPieces; i++)
    emit(
      event({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: "交付" }),
    );
  emit(event({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: '"}' }));
  emit(event({ type: EventType.TOOL_CALL_END, toolCallId: id }));
}

/** 源头：开始，然后交给 body 发事件，之后一直开着（模型还在等工具结果）。 */
function openSource(body: (subscriber: Subscriber<BaseEvent>) => void) {
  let current: Subscriber<BaseEvent> | undefined;
  const source = () =>
    new Observable<BaseEvent>((subscriber) => {
      current = subscriber;
      subscriber.next(
        event({
          type: EventType.RUN_STARTED,
          threadId: "thread",
          runId: "run",
        }),
      );
      body(subscriber);
    });
  return { source, subscriber: () => current };
}

function start(input: RunAgentInput, source: () => Observable<BaseEvent>) {
  const scope = nativeRunScope();
  const seen: BaseEvent[] = [];
  const subscription = nativeApprovalRun(input, source, scope).subscribe({
    next: (e) => seen.push(e),
  });
  const run = scope.run as Run;
  if (!run) throw new Error("the run was not put in its scope");
  return { run, subscription, seen };
}

describe("中间件不再每个事件都克隆整段历史", () => {
  test("a call at the end of a long step on a long history is captured quickly", async () => {
    let ended = 0;
    const { source } = openSource((subscriber) => {
      longStep(
        (e) => {
          if (e.type === EventType.TOOL_CALL_END) ended = performance.now();
          subscriber.next(e);
        },
        { thoughts: 3_000, argPieces: 500, id: "x" },
      );
    });
    const { run, subscription } = start(inputWith(history(200, 5_000)), source);
    try {
      const { messages } = await run.waitForCall("x", "deliver_task");
      const waited = performance.now() - ended;
      console.info(
        `captured ${waited.toFixed(0)} ms after the source emitted it`,
      );
      // 以前要几秒到几十秒（3500 多个事件，每个都等一轮定时器、克隆 1M 字两遍）。
      expect(waited).toBeLessThan(500);
      const call = messages
        .flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []))
        .find((c) => c.id === "x");
      expect(call?.function.arguments).toBe(`{"s":"${"交付".repeat(500)}"}`);
      const thought = messages.find((m) => m.id === "r-x");
      expect(thought?.content).toBe("想。".repeat(3_000));
    } finally {
      subscription.unsubscribe();
    }
  }, 120_000);
});

/** 对照组：照旧走 `runNextWithState`，在每个 TOOL_CALL_END 记下它交出的 messages 和 state。 */
class Reference extends Middleware {
  readonly atEnd = new Map<string, { messages: Message[]; state: unknown }>();
  run(input: RunAgentInput, next: AbstractAgent) {
    return new Observable<BaseEvent>((subscriber) => {
      const subscription = this.runNextWithState(input, next).subscribe({
        next: ({ event, messages, state }) => {
          if (event.type === EventType.TOOL_CALL_END)
            this.atEnd.set(String(event.toolCallId), { messages, state });
          subscriber.next(event);
        },
        error: (error) => subscriber.error(error),
        complete: () => subscriber.complete(),
      });
      return () => subscription.unsubscribe();
    });
  }
}
class Replay extends AbstractAgent {
  constructor(
    private readonly events: BaseEvent[],
    input: RunAgentInput,
  ) {
    super({ initialMessages: input.messages, initialState: input.state });
  }
  run() {
    return new Observable<BaseEvent>((subscriber) => {
      for (const e of this.events) subscriber.next(e);
      subscriber.complete();
    });
  }
}

/** 三段事件，每段以一次调用收尾：普通文字、思考、带 metadata 的参数、只发 CHUNK 的调用、结果、state 增量。 */
const segments: { call: string; events: BaseEvent[] }[] = [
  {
    call: "c1",
    events: [
      event({ type: EventType.STATE_SNAPSHOT, snapshot: { phase: "a", n: 1 } }),
      event({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "t1",
        role: "assistant",
      }),
      ...["先", "查", "一", "下", "。"].map((delta) =>
        event({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: "t1", delta }),
      ),
      event({ type: EventType.TEXT_MESSAGE_END, messageId: "t1" }),
      event({ type: EventType.REASONING_START, messageId: "r1" }),
      event({
        type: EventType.REASONING_MESSAGE_START,
        messageId: "r1",
        role: "reasoning",
      }),
      ...Array.from({ length: 10 }, (_, i) =>
        event({
          type: EventType.REASONING_MESSAGE_CONTENT,
          messageId: "r1",
          delta: `想${i}`,
        }),
      ),
      event({ type: EventType.REASONING_MESSAGE_END, messageId: "r1" }),
      event({ type: EventType.REASONING_END, messageId: "r1" }),
      event({
        type: EventType.TOOL_CALL_START,
        toolCallId: "c1",
        toolCallName: "web_search",
        parentMessageId: "t1",
      }),
      event({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "c1",
        delta: '{"q":',
      }),
      event({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "c1",
        delta: '"熊',
        metadata: { source: "piece" },
      }),
      event({ type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: '宝"' }),
      event({ type: EventType.TOOL_CALL_ARGS, toolCallId: "c1", delta: "}" }),
      event({ type: EventType.TOOL_CALL_END, toolCallId: "c1" }),
    ],
  },
  {
    call: "c2",
    events: [
      event({
        type: EventType.TOOL_CALL_RESULT,
        messageId: "res1",
        toolCallId: "c1",
        content: "找到了",
      }),
      event({
        type: EventType.STATE_DELTA,
        delta: [{ op: "replace", path: "/phase", value: "b" }],
      }),
      event({
        type: EventType.TOOL_CALL_CHUNK,
        toolCallId: "c2",
        toolCallName: "update_plan",
        parentMessageId: "m2",
        delta: '{"step":',
      }),
      event({ type: EventType.TOOL_CALL_CHUNK, delta: "2}" }),
      event({ type: EventType.STEP_FINISHED, stepName: "step" }),
    ],
  },
  {
    call: "c3",
    events: [
      event({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "t3",
        role: "assistant",
      }),
      event({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "t3",
        delta: "交",
      }),
      event({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "t3",
        delta: "付",
      }),
      event({
        type: EventType.TOOL_CALL_START,
        toolCallId: "c3",
        toolCallName: "deliver_task",
        parentMessageId: "t3",
      }),
      event({ type: EventType.TOOL_CALL_ARGS, toolCallId: "c3", delta: "{}" }),
      // 交错：调用开着时正文又来一片。
      event({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "t3",
        delta: "。",
      }),
      event({ type: EventType.TOOL_CALL_END, toolCallId: "c3" }),
    ],
  },
];

describe("工具拿到的对话与以前一字不差", () => {
  test("messages and state at each call match what runNextWithState handed over", async () => {
    const input = inputWith(history(4, 20), { phase: "start" });
    const started = event({
      type: EventType.RUN_STARTED,
      threadId: "thread",
      runId: "run",
    });
    const all = [started, ...segments.flatMap((s) => s.events)];
    const reference = new Reference();
    await new Promise<void>((resolve, reject) =>
      reference
        .run(input, new Replay(all, input))
        .subscribe({ complete: resolve, error: reject }),
    );
    expect(reference.atEnd.size).toBe(3);

    // 被测的一边：一段一段发，每段发完等它的调用被处理到，再看工具拿到的是什么。
    const { source, subscriber } = openSource(() => {});
    const { run, subscription } = start(input, source);
    const seen: Awaited<ReturnType<Run["waitForCall"]>>[] = [];
    try {
      for (const { call, events } of segments) {
        const emit = subscriber();
        if (!emit) throw new Error("the source was not subscribed");
        for (const e of events) emit.next(e);
        seen.push(await run.waitForCall(call));
        expect(seen.at(-1) as never).toEqual(
          reference.atEnd.get(call) as never,
        );
      }
      const c1 = seen[0]?.messages
        .flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []) : []))
        .find((c) => c.id === "c1");
      expect(c1?.function.arguments).toBe('{"q":"熊宝"}');
    } finally {
      subscription.unsubscribe();
    }
  });

  test("calls emitted together each get the conversation as of their own END", async () => {
    const input = inputWith(history(4, 20), { phase: "start" });
    const started = event({
      type: EventType.RUN_STARTED,
      threadId: "thread",
      runId: "run",
    });
    const all = [started, ...segments.flatMap((s) => s.events)];
    const reference = new Reference();
    await new Promise<void>((resolve, reject) =>
      reference
        .run(input, new Replay(all, input))
        .subscribe({ complete: resolve, error: reject }),
    );

    // 一步里的几个调用一口气发出：c2 的执行在发出前就在等；c1 的执行等到整步都处理完才来（AI SDK 在一步结束时才执行工具）。
    const { source, subscriber } = openSource(() => {});
    const { run, subscription } = start(input, source);
    try {
      const early = run.waitForCall("c2");
      const emit = subscriber();
      if (!emit) throw new Error("the source was not subscribed");
      for (const e of segments.flatMap((s) => s.events)) emit.next(e);
      const last = await run.waitForCall("c3");
      const seen = [await run.waitForCall("c1"), await early, last];
      ["c1", "c2", "c3"].forEach((call, i) => {
        expect(seen[i] as never).toEqual(reference.atEnd.get(call) as never);
      });
    } finally {
      subscription.unsubscribe();
    }
  });

  test("every event still reaches the subscriber, in order and unmerged", () => {
    const all = segments.flatMap((s) => s.events);
    const { source } = openSource((subscriber) => {
      for (const e of all) subscriber.next(e);
    });
    const { seen, subscription } = start(inputWith([]), source);
    subscription.unsubscribe();
    const contents = seen.filter(
      (e) => e.type === EventType.REASONING_MESSAGE_CONTENT,
    );
    expect(contents).toHaveLength(10);
    expect(seen.filter((e) => e.type === EventType.TOOL_CALL_END)).toHaveLength(
      3,
    );
  });
});

describe("已发出的调用等待有上限，等久了留日志", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  /** 只发 CHUNK 的源头：调用 c 的参数发完就停住，END 要等下一个别的事件才合成出来。 */
  function chunkOnly() {
    return openSource((subscriber) => {
      subscriber.next(
        event({
          type: EventType.TOOL_CALL_CHUNK,
          toolCallId: "c",
          toolCallName: "deliver_task",
          parentMessageId: "m",
          delta: "{}",
        }),
      );
    });
  }

  test("a call a CHUNK-only source emitted is waited for past 2 seconds, and the wait is logged", async () => {
    jest.useFakeTimers();
    const info = spyOn(console, "info").mockImplementation(() => {});
    const { source, subscriber } = chunkOnly();
    const { run, subscription } = start(inputWith([]), source);
    try {
      let settled: string | undefined;
      const waiting = run.waitForCall("c", "deliver_task").then(
        () => {
          settled = "captured";
        },
        (error: Error) => {
          settled = error.message;
        },
      );
      jest.advanceTimersByTime(2_500);
      await Promise.resolve();
      // 以前只认 TOOL_CALL_END，2 秒一到就判「not emitted」。
      expect(settled).toBeUndefined();
      // 下一个事件到了，END 才合成出来，调用被处理到。
      subscriber()?.next(
        event({ type: EventType.STEP_FINISHED, stepName: "step" }),
      );
      await waiting;
      expect(settled).toBe("captured");
      const lines = info.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(lines).toEqual([
        {
          type: "native-tool-call-wait",
          runId: "run",
          toolCallId: "c",
          toolName: "deliver_task",
          waitedMs: 2_500,
          outcome: "captured",
        },
      ]);
    } finally {
      info.mockRestore();
      subscription.unsubscribe();
    }
  });

  test("a call captured within 2 seconds logs nothing", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    const { source } = openSource((subscriber) => {
      longStep((e) => subscriber.next(e), {
        thoughts: 3,
        argPieces: 3,
        id: "x",
      });
    });
    const { run, subscription } = start(inputWith([]), source);
    try {
      await run.waitForCall("x", "deliver_task");
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      subscription.unsubscribe();
    }
  });

  test("an emitted call that is never captured fails after 60 seconds", async () => {
    expect(NATIVE_CALL_CAPTURE_CEILING_MS).toBe(60_000);
    jest.useFakeTimers();
    const info = spyOn(console, "info").mockImplementation(() => {});
    const { source } = chunkOnly();
    const { run, subscription } = start(inputWith([]), source);
    try {
      let failure: Error | undefined;
      const waiting = run
        .waitForCall("c", "deliver_task")
        .catch((error: Error) => {
          failure = error;
        });
      jest.advanceTimersByTime(59_999);
      await Promise.resolve();
      expect(failure).toBeUndefined();
      jest.advanceTimersByTime(1);
      await waiting;
      expect(failure?.message).toBe(
        "The native tool call was emitted but its run did not reach it within 60 seconds, so it was not run.",
      );
      expect(JSON.parse(String(info.mock.calls.at(-1)?.[0]))).toEqual({
        type: "native-tool-call-wait",
        runId: "run",
        toolCallId: "c",
        toolName: "deliver_task",
        waitedMs: 60_000,
        outcome: "timed-out",
      });
    } finally {
      info.mockRestore();
      subscription.unsubscribe();
    }
  });
});
