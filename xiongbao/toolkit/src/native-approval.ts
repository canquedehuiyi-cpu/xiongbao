import { AsyncLocalStorage } from "node:async_hooks";
import {
  AbstractAgent,
  type BaseEvent,
  defaultApplyEvents,
  EventType,
  type Message,
  Middleware,
  type RunAgentInput,
  structuredClone_,
} from "@ag-ui/client";
import {
  NO_ANSWER_YET,
  OUTCOME_UNKNOWN,
} from "@xiongbao/shared/approval-outcomes";
import { Observable, Subject, type Subscription, tap } from "rxjs";
import { withApprovalContext } from "./continuation";
import {
  HEADLESS_WAITING_EVENT,
  HeadlessToolSuspension,
  XIONGBAO_WAITING_METADATA,
} from "./headless-tools";
import type { AuditInitiator } from "./initiator";

export { XIONGBAO_WAITING_METADATA };

/** The conversation and state as the reducer left them right after one call's TOOL_CALL_END. */
type CallSnapshot = { messages: Message[]; state: unknown };

type NativeRun = {
  input: RunAgentInput;
  waiting?: HeadlessToolSuspension;
  pending: Set<Promise<unknown>>;
  /**
   * 已经动手、流里还没有说出结果的那几步，各自现在该怎么说：做完了的是它的结果，还在做的是「结果不明」。停下来等本人
   * 以后流就断了，由 `suspend` 放进对话；等的时候被停止，由 `abort` 放。
   */
  results: Map<string, () => string>;
  /** 正等着本人决定的那几步。 */
  asking: Set<string>;
  abort(): void;
  /**
   * Settles once this middleware has reached the call's TOOL_CALL_END, with the conversation as of
   * that END: the call's own, never a later call's. `name` is for the log only.
   */
  waitForCall(id: string, name?: string): Promise<CallSnapshot>;
  suspend(error: HeadlessToolSuspension): Promise<void>;
};
const nativeRuns = new AsyncLocalStorage<NativeRun>();

/** 正在叫停的那一方要的一份。见 {@link stoppedWith}。 */
let copy: Map<string, string> | undefined;

/**
 * 叫员工停（或者直接断开它的流），当场拿回它替各步说的话（工具调用 id → 内容）：做完的是它的结果，还在做的是「结果
 * 不明」，等本人决定的是「还没有结果」。只有停在等本人那一刻才有，别的时候结果都已经在流里。停下的那一方马上就要收尾，
 * 等不到事件流：流外面的几层中间件要晚一拍才转过来，断开以后更不会再来。
 */
export function stoppedWith(stop: () => void): ReadonlyMap<string, string> {
  const outer = copy;
  const said = new Map<string, string>();
  copy = said;
  try {
    stop();
  } finally {
    copy = outer;
  }
  return said;
}

/**
 * The run a built-in Bot's tools belong to, held by the agent that runs them.
 *
 * THE SCOPE DOES NOT SURVIVE THE MODEL'S STREAM ON BUN. The AI SDK runs a step's tools when the
 * provider's stream ends, from the provider's `flush`, and Bun calls a stream's `flush` with no
 * async context when the end of a fetched body arrives on its own, after the last event: the way a
 * real provider closes its connection a moment after it has finished. So every native tool call in a
 * real conversation ran with no run in scope, and so with no approval context: the gate had no
 * conversation to ask in, and a send to other people was refused outright as "not part of a run
 * that can ask". A fake model that closes its body with its last event keeps the scope, which is how
 * this went unseen.
 *
 * SO THE RUN IS CARRIED BY THE TOOL, NOT LOOKED UP. An agent holds one of these, wraps each of its
 * tools with {@link withinNativeRun}, and hands it to {@link nativeApprovalRun}, which puts the run
 * in it when the run starts. A tool then re-enters exactly that run, however the call reached it.
 * An agent runs one run at a time (a built-in agent refuses a second while one is open), so the run
 * a tool finds is the one that called it by construction. Looking the run up by the call's id
 * instead matched across every person's open runs, and call ids are not unique: two runs numbering
 * their calls alike could fail a call, or ask in another person's conversation.
 */
export type NativeRunScope = {
  run?: NativeRun;
  /**
   * Every async context the run started in, re-entered with it (`AsyncLocalStorage.snapshot()`).
   * The same stream that loses the run loses the host's own context too: XiongBao's tenant frame
   * (server/src/tenant/context.ts) was gone by the time a tool ran, and every call was refused with
   * "no tenant frame". Carried the same way as the run, for the same reason.
   */
  resume?: <R>(fn: () => R) => R;
};
export const nativeRunScope = (): NativeRunScope => ({});

/** A tool's execute, re-entering the run its agent is in when it is called. */
export function withinNativeRun<A extends unknown[], R>(
  scope: NativeRunScope,
  execute: (...args: A) => R,
): (...args: A) => R {
  return (...args) => {
    const run = scope.run;
    // Only the agent's own run calls its tools, so a call with none has no conversation to ask in.
    if (!run)
      throw new Error(
        "This tool call is not part of a conversation, so it was not run.",
      );
    const call = () => nativeRuns.run(run, () => execute(...args));
    return scope.resume ? scope.resume(call) : call();
  };
}

/** 一步的结果写进对话的样子，和内置员工自己写的一样（`@copilotkit/runtime` 的 `tool-result`）。 */
function resultText(output: unknown): string {
  try {
    return JSON.stringify(output) ?? "null";
  } catch {
    return "[Unserializable tool result]";
  }
}

export async function executeNativeApprovalTool<T>(
  name: string,
  args: unknown,
  toolCallId: string | undefined,
  initiator: AuditInitiator | undefined,
  execute: () => Promise<T>,
  /** 这一步只读，不改东西：半路断了，再读一次就是，不用说「结果不明」。 */
  onlyReads = false,
): Promise<T> {
  const run = nativeRuns.getStore();
  if (!run || !toolCallId) return execute();
  if (run.waiting) throw run.waiting;
  const { messages, state } = await run.waitForCall(toolCallId, name);
  if (run.waiting) throw run.waiting;
  const callMessage = messages.find(
    (message) =>
      message.role === "assistant" &&
      message.toolCalls?.some((call) => call.id === toolCallId),
  );
  if (!callMessage)
    throw new Error(
      "The native tool call was not captured in its AG-UI conversation.",
    );
  const continuation = {
    runId: run.input.runId,
    threadId: run.input.threadId,
    toolCallId,
    toolName: name,
    args,
    messages,
    state,
    context: run.input.context,
    forwardedProps: run.input.forwardedProps,
    initiator,
  };
  const halfWay = () => {
    if (onlyReads) run.results.delete(toolCallId);
    else run.results.set(toolCallId, () => OUTCOME_UNKNOWN);
  };
  halfWay();
  const pending = Promise.resolve()
    .then(() => withApprovalContext(continuation, execute))
    .then(
      (output) => {
        run.results.set(toolCallId, () => resultText(output));
        return output;
      },
      (error) => {
        if (error instanceof HeadlessToolSuspension) {
          run.results.delete(toolCallId);
          run.asking.add(toolCallId);
        }
        // 停下时流一断，旁边还在做的步骤也收到停止信号。之后才报的错可能就是被它打断的，做没做成说不准。
        else if (run.waiting) halfWay();
        else {
          const text = `Error: ${error instanceof Error ? error.message : String(error)}`;
          run.results.set(toolCallId, () => text);
        }
        throw error;
      },
    );
  run.pending.add(pending);
  try {
    return await pending;
  } catch (error) {
    if (error instanceof HeadlessToolSuspension && !run.waiting) {
      run.waiting = error;
      await run.suspend(error);
    }
    throw error;
  } finally {
    run.pending.delete(pending);
  }
}

class NativeStream extends AbstractAgent {
  constructor(
    private readonly source: () => Observable<BaseEvent>,
    input: RunAgentInput,
  ) {
    super({ initialMessages: input.messages, initialState: input.state });
  }
  run() {
    return this.source();
  }
}
/** How long a call the source has not emitted is waited for before it is failed as never emitted. */
export const NATIVE_CALL_EMIT_GRACE_MS = 2_000;
/**
 * How long a call the source HAS emitted is waited for, all told, before it is failed. The middleware
 * reaches an emitted call in milliseconds now; this only bounds a run that stopped moving without
 * ending, so a tool cannot hang on it for good.
 */
export const NATIVE_CALL_CAPTURE_CEILING_MS = 60_000;

/** The delta events whose pieces join into one string on one message or call. */
function deltaTarget(event: BaseEvent): string | undefined {
  // Metadata is merged into its target per event: such an event is applied as it came.
  if (event.metadata !== undefined) return undefined;
  const e = event as BaseEvent & {
    messageId?: unknown;
    toolCallId?: unknown;
    delta?: unknown;
  };
  if (typeof e.delta !== "string") return undefined;
  const id =
    e.type === EventType.TEXT_MESSAGE_CONTENT ||
    e.type === EventType.REASONING_MESSAGE_CONTENT
      ? e.messageId
      : e.type === EventType.TOOL_CALL_ARGS
        ? e.toolCallId
        : undefined;
  return typeof id === "string" ? `${e.type}\u0000${id}` : undefined;
}

class NativeApprovalMiddleware extends Middleware {
  /**
   * Calls the source has emitted, recorded as they leave it, before this middleware reaches them: a
   * TOOL_CALL_END, or the first TOOL_CALL_CHUNK of a call whose END `runNext` synthesizes later.
   */
  readonly emitted = new Set<string>();
  constructor(private readonly scope?: NativeRunScope) {
    super();
  }
  run(input: RunAgentInput, next: AbstractAgent) {
    return new Observable<BaseEvent>((subscriber) => {
      let subscription: Subscription | undefined;
      let reduction: Subscription | undefined;
      const { emitted } = this;
      /*
       * EACH CALL KEEPS ITS OWN PHOTOGRAPH. Calls of one step can be reached in one go, before any of
       * their tools resumes: a single shared copy would be overwritten by the last of them, and an
       * earlier call would build its approval continuation from a later call's conversation. A copy
       * is handed over once and then dropped, so a run does not hold one per call it ever made; a call
       * asked for again after that gets the latest.
       */
      const captured = new Set<string>();
      const snapshots = new Map<string, CallSnapshot>();
      let latest: CallSnapshot = {
        messages: input.messages,
        state: input.state,
      };
      const take = (id: string): CallSnapshot => {
        const snapshot = snapshots.get(id) ?? latest;
        snapshots.delete(id);
        return snapshot;
      };
      type Waiter = {
        name?: string;
        since: number;
        timer?: ReturnType<typeof setTimeout>;
        settle(outcome: string, error?: Error): void;
      };
      const awaiting = new Map<string, Waiter>();
      const report = (id: string, waiter: Waiter, outcome: string) => {
        const waitedMs = Date.now() - waiter.since;
        // A call never emitted is failed at the grace itself: its error already says so.
        if (waitedMs <= NATIVE_CALL_EMIT_GRACE_MS || outcome === "not-emitted")
          return;
        try {
          console.info(
            JSON.stringify({
              type: "native-tool-call-wait",
              runId: input.runId,
              toolCallId: id,
              toolName: waiter.name,
              waitedMs,
              outcome,
            }),
          );
        } catch {
          // A log line that cannot be written is not a reason to fail the call.
        }
      };
      /*
       * 同一口气要的别的步骤，停下以后流已经断了，结果没有人说。不说，接着说的那一轮就告诉员工「没有执行，需要就再做
       * 一遍」，同一封邮件会发两次。
       */
      const sayResults = () => {
        for (const id of run.asking) copy?.set(id, NO_ANSWER_YET);
        for (const [toolCallId, text] of run.results) {
          const content = text();
          copy?.set(toolCallId, content);
          subscriber.next({
            type: EventType.TOOL_CALL_RESULT,
            messageId: crypto.randomUUID(),
            toolCallId,
            role: "tool",
            content,
          } as BaseEvent);
        }
        run.results.clear();
      };
      const run: NativeRun = {
        input,
        pending: new Set(),
        results: new Map(),
        asking: new Set(),
        abort: () => {
          if (run.waiting && !subscriber.closed) sayResults();
          subscriber.complete();
        },
        waitForCall(id, name) {
          if (captured.has(id)) return Promise.resolve(take(id));
          return new Promise<CallSnapshot>((resolve, reject) => {
            const waiter: Waiter = {
              name,
              since: Date.now(),
              settle(outcome, error) {
                clearTimeout(waiter.timer);
                awaiting.delete(id);
                report(id, waiter, outcome);
                if (error) reject(error);
                else resolve(take(id));
              },
            };
            waiter.timer = setTimeout(() => {
              if (!emitted.has(id)) {
                waiter.settle(
                  "not-emitted",
                  new Error(
                    "The native tool call was not emitted through AG-UI.",
                  ),
                );
                return;
              }
              if (subscriber.closed) {
                waiter.settle(
                  "stopped",
                  new Error("The native tool run was stopped."),
                );
                return;
              }
              /*
               * TWO SECONDS MEASURE THE SOURCE, NOT THIS MIDDLEWARE. A call the source has emitted is
               * on its way here and is waited for, but not for good: a run that stopped moving without
               * ending would hold the tool forever.
               */
              waiter.timer = setTimeout(
                () =>
                  waiter.settle(
                    "timed-out",
                    new Error(
                      `The native tool call was emitted but its run did not reach it within ${NATIVE_CALL_CAPTURE_CEILING_MS / 1_000} seconds, so it was not run.`,
                    ),
                  ),
                NATIVE_CALL_CAPTURE_CEILING_MS - NATIVE_CALL_EMIT_GRACE_MS,
              );
            }, NATIVE_CALL_EMIT_GRACE_MS);
            awaiting.set(id, waiter);
          });
        },
        async suspend(error) {
          // Stop the provider, then let every call it already started settle before ending the run.
          // Unsubscribing alone cannot cancel a database transaction: another call may still be
          // opening an approval. A subagent withdraws those requests after this terminal event.
          subscription?.unsubscribe();
          await Promise.allSettled(run.pending);
          if (subscriber.closed) return;
          sayResults();
          subscriber.next({
            type: EventType.CUSTOM,
            name: HEADLESS_WAITING_EVENT,
            // 等本人的不一定只有停下的这一步。这一轮还要做完电脑步骤才结束，那时才停的，靠它知道哪几步在等。
            value: {
              ...error.waiting,
              message: error.message,
              asking: [...run.asking],
            },
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            runId: input.runId,
            threadId: input.threadId,
            outcome: {
              type: "interrupt",
              interrupts: [
                {
                  id: String(
                    error.waiting.continuation &&
                      typeof error.waiting.continuation === "object" &&
                      "toolCallId" in error.waiting.continuation
                      ? error.waiting.continuation.toolCallId
                      : (error.waiting.requestId ?? "approval"),
                  ),
                  reason: "human_input",
                  message: error.message,
                  // Also on the interrupt: a run relayed through Intelligence arrives without the
                  // CUSTOM event above, and the interrupt is what a headless turn still sees.
                  metadata: {
                    [XIONGBAO_WAITING_METADATA]: {
                      ...error.waiting,
                      message: error.message,
                    },
                  },
                },
              ],
            },
          });
          subscriber.complete();
        },
      };
      // Kept after the run ends: a call still arriving belongs to it, and finds it waiting or done.
      if (this.scope) {
        this.scope.run = run;
        this.scope.resume = AsyncLocalStorage.snapshot();
      }

      /*
       * THE CONVERSATION IS PHOTOGRAPHED AT EACH CALL, NOT AT EACH EVENT. `runNextWithState` handed
       * every event over with its own copy of the whole conversation, one `setTimeout(0)` and two
       * `structuredClone`s of messages and state apiece. On a long task (a long history, a step of
       * thousands of thinking and argument pieces) that put a call the model had made seconds behind
       * the tool the AI SDK was already running for it, and every server tool waited that long.
       *
       * Now events pass straight through, and the same reducer `runNextWithState` used
       * (`defaultApplyEvents`) keeps the conversation, so a call sees exactly the messages and state
       * it saw before. Two things make it cheap: delta pieces in a row for one message or call are
       * joined into one before it applies them (the reducer copies the conversation once per event
       * that changes it), and the copy a tool reads is taken only where it can be read, once the
       * reducer has applied a TOOL_CALL_END: a marker queued right behind the END tells when.
       */
      let sourceDone = false;
      const reduced = new Subject<BaseEvent>();
      const markers = new WeakMap<BaseEvent, string>();
      reduction = defaultApplyEvents(input, reduced, next, [
        {
          onEvent({ event, messages, state }) {
            const id = markers.get(event);
            if (id === undefined) return;
            latest = {
              messages: structuredClone_(messages as Message[]),
              state: structuredClone_(state),
            };
            snapshots.set(id, latest);
            captured.add(id);
            awaiting.get(id)?.settle("captured");
            return { stopPropagation: true };
          },
        },
      ]).subscribe({
        // As in `runNextWithState`: a private bookkeeping copy whose failure must not end the run.
        error: () => {
          reduction = undefined;
        },
        complete: () => {
          reduction = undefined;
          if (sourceDone) subscriber.complete();
        },
      });
      let held:
        | { key: string; event: BaseEvent & { delta: string } }
        | undefined;
      const reduce = (event: BaseEvent) => {
        const key = deltaTarget(event);
        const delta = (event as { delta?: string }).delta ?? "";
        if (held && key === held.key) {
          held.event.delta += delta;
          return;
        }
        if (held) reduced.next(held.event);
        held =
          key === undefined ? undefined : { key, event: { ...event, delta } };
        if (held) return;
        reduced.next(event);
        if (
          event.type === EventType.TOOL_CALL_END &&
          typeof event.toolCallId === "string"
        ) {
          const marker: BaseEvent = {
            type: EventType.CUSTOM,
            name: "xiongbao.native-call-captured",
            value: event.toolCallId,
          } as BaseEvent;
          markers.set(marker, event.toolCallId);
          reduced.next(marker);
        }
      };
      subscription = nativeRuns.run(run, () =>
        this.runNext(input, next).subscribe({
          next(event) {
            if (!run.waiting) {
              if (event.type === EventType.TOOL_CALL_RESULT)
                run.results.delete(event.toolCallId as string);
              subscriber.next(event);
            }
            reduce(event);
          },
          error: (error) => subscriber.error(error),
          complete: () => {
            // Ended once the reducer has caught up, so a call it has yet to reach is still captured.
            sourceDone = true;
            if (held) reduced.next(held.event);
            held = undefined;
            reduced.complete();
            if (!reduction) subscriber.complete();
          },
        }),
      );
      return () => {
        // 流被直接断开的（到了时间）：流里说不出去了，只给叫停的那一方。
        if (run.waiting && copy) sayResults();
        subscription?.unsubscribe();
        reduction?.unsubscribe();
        for (const waiter of awaiting.values())
          waiter.settle(
            "stopped",
            new Error("The native tool run was stopped."),
          );
        awaiting.clear();
        snapshots.clear();
      };
    });
  }
}
export function nativeApprovalRun(
  input: RunAgentInput,
  source: () => Observable<BaseEvent>,
  /** Where this run is put for the agent's tools to find. See {@link NativeRunScope}. */
  scope?: NativeRunScope,
) {
  const middleware = new NativeApprovalMiddleware(scope);
  const emitting = () =>
    source().pipe(
      tap((event) => {
        if (
          (event.type === EventType.TOOL_CALL_END ||
            event.type === EventType.TOOL_CALL_CHUNK) &&
          typeof event.toolCallId === "string"
        )
          middleware.emitted.add(event.toolCallId);
      }),
    );
  return middleware.run(input, new NativeStream(emitting, input));
}
