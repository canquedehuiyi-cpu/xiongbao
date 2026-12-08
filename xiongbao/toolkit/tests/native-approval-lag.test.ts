import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import type { BuiltInAgentConfiguration } from "@copilotkit/runtime/v2";
import { Observable } from "rxjs";
import { parametersFor } from "../src/granted-tool";
import {
  executeNativeApprovalTool,
  nativeApprovalRun,
  nativeRunScope,
} from "../src/native-approval";
import { BuiltInAgentWithSaneHistory } from "../src/runtime/agents";

/*
 * 调用已发出就等到中间件处理到为止：服务器工具都包在 `executeNativeApprovalTool` 里，先等审批中间件处理到
 * 这次调用的 `TOOL_CALL_END`，最多 2 秒。中间件逐个事件处理、每个事件都克隆一遍整段历史，所以长历史、
 * 一步里思考很多、参数一小片一小片流出时，模型确实发出的调用会晚于 2 秒才被处理到，以前就被判成
 * 「not emitted through AG-UI」。现在源头流里出现过它就等（上限 60 秒）；源头从没出现过才照旧 2 秒报错。
 * 中间件本身也不再逐个事件克隆历史，见 `native-approval-middleware.test.ts`。
 */

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const DELIVERED = JSON.stringify({ delivered: true, taskId: "t1" });

/** 第一步：大量思考事件，再把交付参数按 2 字一片流出；之后说一句话收尾。 */
function laggingModel(thoughts: number, argument: string) {
  let step = 0;
  const stream = (parts: Record<string, unknown>[]) => ({
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  });
  return {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("streaming only");
    },
    doStream: async () => {
      step += 1;
      if (step > 1)
        return stream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: "交付好了。" },
          { type: "text-end", id: "text" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage,
          },
        ]);
      const parts: Record<string, unknown>[] = [
        { type: "stream-start", warnings: [] },
        { type: "reasoning-start", id: "think" },
      ];
      for (let i = 0; i < thoughts; i++)
        parts.push({ type: "reasoning-delta", id: "think", delta: "想。" });
      parts.push({ type: "reasoning-end", id: "think" });
      parts.push({
        type: "tool-input-start",
        id: "call_lag",
        toolName: "deliver_task",
      });
      for (let i = 0; i < argument.length; i += 2)
        parts.push({
          type: "tool-input-delta",
          id: "call_lag",
          delta: argument.slice(i, i + 2),
        });
      parts.push({ type: "tool-input-end", id: "call_lag" });
      parts.push({
        type: "tool-call",
        toolCallId: "call_lag",
        toolName: "deliver_task",
        input: argument,
      });
      parts.push({
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
      });
      return stream(parts);
    },
  };
}

/** 长历史：count 条，每条 size 字。 */
function history(count: number, size: number): Message[] {
  const text = "历".repeat(size);
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? { id: `u${i}`, role: "user" as const, content: text }
      : { id: `a${i}`, role: "assistant" as const, content: text },
  );
}

/** 直接起一次审批运行（不经过 agent）用的输入。 */
const input = {
  threadId: "thread",
  runId: "run",
  messages: [],
  state: {},
  tools: [],
  context: [],
  forwardedProps: {},
};

/**
 * 源头一口气（同步）发出：开始、一个 CUSTOM「stall」、调用 x 的开始和结束，之后一直开着。
 * 订阅方收到 stall 时忙等 2.1 秒：x 在订阅方卡完之后才发出，那时中间件的归约器（只走微任务）还没处理到它。
 * 修 PR 之前的中间件每个事件都等一轮 `setTimeout(0)`，x 的 2 秒计时器会先到点；现在不论哪种实现，
 * 「源头发出了、中间件还没处理到」都是确定的，不靠机器快慢。
 */
function stalledRun(after?: () => void) {
  const scope = nativeRunScope();
  const source = () =>
    new Observable<BaseEvent>((subscriber) => {
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: "thread",
        runId: "run",
      } as BaseEvent);
      subscriber.next({
        type: EventType.CUSTOM,
        name: "stall",
        value: null,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TOOL_CALL_START,
        toolCallId: "x",
        toolCallName: "deliver_task",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TOOL_CALL_END,
        toolCallId: "x",
      } as BaseEvent);
    });
  const subscription = nativeApprovalRun(input, source, scope).subscribe({
    next(event) {
      if (event.type !== EventType.CUSTOM) return;
      const until = Date.now() + 2_100;
      while (Date.now() < until) {}
      after?.();
    },
  });
  const run = scope.run;
  if (!run) throw new Error("the run was not put in its scope");
  return { run, subscription };
}

describe("调用已发出：中间件慢于 2 秒也等到处理到为止", () => {
  test("a call the source emitted is waited for even when the middleware lags past 2 seconds", async () => {
    const argument = JSON.stringify({ summary: "交付摘要".repeat(122) });
    expect(argument.length).toBeGreaterThan(480);
    // 包法照 server/src/copilot.ts：每个服务器工具的 execute 都先过 executeNativeApprovalTool。
    const execute = (
      args: unknown,
      execution?: { toolCallId?: string },
    ): Promise<string> =>
      executeNativeApprovalTool(
        "deliver_task",
        args,
        execution?.toolCallId,
        undefined,
        async () => DELIVERED,
      );
    const agent = new BuiltInAgentWithSaneHistory(
      {
        model: laggingModel(1500, argument) as never,
        prompt: "Work.",
        maxSteps: 5,
        tools: [
          {
            name: "deliver_task",
            description: "Hand in.",
            parameters: parametersFor({
              type: "object",
              properties: { summary: { type: "string" } },
              required: ["summary"],
            } as never),
            execute,
          },
        ],
      } as BuiltInAgentConfiguration,
      { observe: (r) => r },
    );
    agent.threadId = "thread";
    agent.setMessages([
      ...history(100, 5000),
      { id: "ask", role: "user", content: "交付它。" },
    ]);
    const results: { toolCallId?: string; content?: string }[] = [];
    const types: string[] = [];
    await agent.runAgent(
      {},
      {
        onEvent: ({ event }: { event: BaseEvent }) => {
          types.push(event.type);
          if (event.type === EventType.TOOL_CALL_RESULT)
            results.push(event as never);
        },
      },
    );
    const delivered = results.find((r) => r.toolCallId === "call_lag");
    expect(delivered?.content).not.toContain("not emitted");
    // 工具的返回值（一段 JSON 文字）原样作为结果，再序列化一次。
    expect(delivered?.content).toBe(JSON.stringify(DELIVERED));
    expect(types.at(-1)).toBe("RUN_FINISHED");
  }, 60_000);

  test("a call the source never emitted still fails after 2 seconds", async () => {
    const scope = nativeRunScope();
    // 源头只说开始、发出另一次调用，就一直开着：要找的那次调用从没出现过。
    const source = () =>
      new Observable<BaseEvent>((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: "thread",
          runId: "run",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TOOL_CALL_START,
          toolCallId: "other",
          toolCallName: "deliver_task",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TOOL_CALL_END,
          toolCallId: "other",
        } as BaseEvent);
      });
    const subscription = nativeApprovalRun(input, source, scope).subscribe();
    try {
      const run = scope.run;
      if (!run) throw new Error("the run was not put in its scope");
      const started = Date.now();
      await expect(run.waitForCall("never")).rejects.toThrow(
        "The native tool call was not emitted through AG-UI.",
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      // 发出过的那一次照常等到。
      expect(
        (await run.waitForCall("other")).messages.some((m) => m.id === "other"),
      ).toBeTrue();
    } finally {
      subscription.unsubscribe();
    }
  });

  test("a call the source emitted is captured even after the middleware stalls past 2 seconds", async () => {
    const { run, subscription } = stalledRun();
    try {
      expect(
        (await run.waitForCall("x")).messages.some((m) => m.id === "x"),
      ).toBeTrue();
    } finally {
      subscription.unsubscribe();
    }
  }, 10_000);

  test("an emitted call whose run is stopped before it is captured never counts as success", async () => {
    // 卡完之后运行被取消：x 发出过，但中间件再也处理不到它，等待必须以失败收场。
    const stalled = stalledRun(() =>
      queueMicrotask(() => stalled.subscription.unsubscribe()),
    );
    await expect(stalled.run.waitForCall("x")).rejects.toThrow(
      "The native tool run was stopped.",
    );
  }, 10_000);
});
