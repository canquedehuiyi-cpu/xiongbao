import { describe, expect, test } from "bun:test";
import { type BaseEvent, EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import { HeadlessToolsMiddleware } from "../src/headless-tools";
import { STAMPED_TIMING_EVENTS, stampTimingEvent } from "../src/runtime/agents";

describe("tool and reasoning event timing stamps (T-06)", () => {
  test("stampTimingEvent adds epoch ms to bare reasoning and tool-call boundaries without overwriting existing stamps", () => {
    let tick = 1_700_000_000_000;
    const now = () => {
      tick += 10;
      return tick;
    };
    for (const type of STAMPED_TIMING_EVENTS) {
      const bare = { type } as BaseEvent;
      const stamped = stampTimingEvent(bare, now);
      expect(stamped.timestamp).toBe(tick);
      expect(stamped).not.toBe(bare);

      const preset = { type, timestamp: 42_000 } as BaseEvent;
      expect(stampTimingEvent(preset, now)).toBe(preset);
    }

    const delta = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m1",
      delta: "hi",
    } as BaseEvent;
    expect(stampTimingEvent(delta, now)).toBe(delta);
    expect(stampTimingEvent(delta, now).timestamp).toBeUndefined();
  });

  test("HeadlessToolsMiddleware stamps each concurrent TOOL_CALL_RESULT when its own promise settles", async () => {
    let segment = 0;
    const agent = {
      run: () =>
        new Observable<BaseEvent>((subscriber) => {
          segment += 1;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent);
          if (segment === 1) {
            subscriber.next({
              type: EventType.TOOL_CALL_START,
              toolCallId: "slow",
              toolCallName: "slow_tool",
              timestamp: Date.now(),
            } as BaseEvent);
            subscriber.next({
              type: EventType.TOOL_CALL_END,
              toolCallId: "slow",
              timestamp: Date.now(),
            } as BaseEvent);
            subscriber.next({
              type: EventType.TOOL_CALL_START,
              toolCallId: "fast",
              toolCallName: "fast_tool",
              timestamp: Date.now(),
            } as BaseEvent);
            subscriber.next({
              type: EventType.TOOL_CALL_END,
              toolCallId: "fast",
              timestamp: Date.now(),
            } as BaseEvent);
          }
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r1",
          } as BaseEvent);
          subscriber.complete();
        }),
    };

    const middleware = new HeadlessToolsMiddleware([
      {
        concurrent: true,
        definition: { name: "slow_tool", description: "slow", parameters: {} },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return { ok: true, id: "slow" };
        },
      },
      {
        concurrent: true,
        definition: { name: "fast_tool", description: "fast", parameters: {} },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { ok: true, id: "fast" };
        },
      },
    ]);

    const events: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      middleware
        .run(
          {
            threadId: "t1",
            runId: "r1",
            state: {},
            messages: [],
            tools: [],
            context: [],
          },
          agent as never,
        )
        .subscribe({
          next: (event) => events.push(event),
          error: reject,
          complete: resolve,
        });
    });

    const results = events.filter(
      (event) => event.type === EventType.TOOL_CALL_RESULT,
    ) as (BaseEvent & { toolCallId: string })[];
    expect(results.map((event) => event.toolCallId)).toEqual(["slow", "fast"]);
    const slowTs = results[0]?.timestamp;
    const fastTs = results[1]?.timestamp;
    expect(typeof slowTs).toBe("number");
    expect(typeof fastTs).toBe("number");
    // Results emit in call order, yet `fast` records its earlier true settlement timestamp.
    expect((fastTs as number) < (slowTs as number)).toBe(true);
    expect(typeof results[0]?.metadata?.executionStartedAt).toBe("number");
    expect(typeof results[1]?.metadata?.executionStartedAt).toBe("number");
  });

  test("HeadlessToolsMiddleware records executionStartedAt excluding queue time for sequential tools", async () => {
    let segment = 0;
    const agent = {
      run: () =>
        new Observable<BaseEvent>((subscriber) => {
          segment += 1;
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: "t1",
            runId: "r2",
          } as BaseEvent);
          if (segment === 1) {
            const endTs = Date.now();
            for (const id of ["slow", "fast"]) {
              subscriber.next({
                type: EventType.TOOL_CALL_START,
                toolCallId: id,
                toolCallName: `${id}_tool`,
                timestamp: endTs,
              } as BaseEvent);
              subscriber.next({
                type: EventType.TOOL_CALL_END,
                toolCallId: id,
                timestamp: endTs,
              } as BaseEvent);
            }
          }
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: "t1",
            runId: "r2",
          } as BaseEvent);
          subscriber.complete();
        }),
    };

    const middleware = new HeadlessToolsMiddleware([
      {
        definition: { name: "slow_tool", description: "slow", parameters: {} },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { ok: true };
        },
      },
      {
        definition: { name: "fast_tool", description: "fast", parameters: {} },
        execute: async () => ({ ok: true }),
      },
    ]);

    const events: BaseEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      middleware
        .run(
          {
            threadId: "t1",
            runId: "r2",
            state: {},
            messages: [],
            tools: [],
            context: [],
          },
          agent as never,
        )
        .subscribe({
          next: (event) => events.push(event),
          error: reject,
          complete: resolve,
        });
    });

    const results = events.filter(
      (event) => event.type === EventType.TOOL_CALL_RESULT,
    ) as (BaseEvent & {
      toolCallId: string;
      metadata?: { executionStartedAt?: number };
    })[];
    expect(results.map((event) => event.toolCallId)).toEqual(["slow", "fast"]);
    const slowStart = results[0]?.metadata?.executionStartedAt as number;
    const slowEnd = results[0]?.timestamp as number;
    const fastStart = results[1]?.metadata?.executionStartedAt as number;
    const fastEnd = results[1]?.timestamp as number;
    expect(slowEnd - slowStart).toBeGreaterThanOrEqual(30);
    expect(fastStart).toBeGreaterThanOrEqual(slowEnd);
    expect(fastEnd - fastStart).toBeLessThan(slowEnd - slowStart);
  });
});
