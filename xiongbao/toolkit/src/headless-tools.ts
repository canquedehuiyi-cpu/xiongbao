import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  Middleware,
  type RunAgentInput,
  type RunFinishedEvent,
  type Tool,
  type ToolCall,
} from "@ag-ui/client";
import { CUT_OFF_BEFORE_START } from "@xiongbao/shared/approval-outcomes";
import {
  RUN_ENDED_EARLY,
  SEGMENT_LIMIT_MESSAGE,
} from "@xiongbao/shared/run-stop";
import { XIONGBAO_WAITING_METADATA } from "@xiongbao/shared/waiting";
import { Observable, type Subscription } from "rxjs";
import { withApprovalContext } from "./continuation";
import type { AuditInitiator } from "./initiator";
import { TURN_LIMITS } from "./limits";

/*
 * The two errors a headless run ends with when it is stopped rather than broken: a stream that ended
 * without a terminal event (`RUN_ENDED_EARLY`) and a turn that used up its rounds of tool calls
 * (`SEGMENT_LIMIT_MESSAGE`). They live in `shared/run-stop.ts` with the code that tells a stop from an
 * error, so the card history in the browser reads the same sentences; re-exported for this package's
 * importers.
 */
export { RUN_ENDED_EARLY, SEGMENT_LIMIT_MESSAGE };

/** Client tools supplied by XiongBao when the caller has no browser. */
export type HeadlessTool = {
  definition: Tool;
  /**
   * Executed when called but never offered to the model. For a tool the Bot does not hold, so a
   * call it makes anyway gets a governed refusal rather than going unanswered.
   */
  hidden?: boolean;
  /**
   * Started with the other calls of its step rather than after them. Calls are otherwise run one at
   * a time, in order, because a browser's clicks and typing depend on the page the last one left.
   */
  concurrent?: boolean;
  execute(args: unknown, context: HeadlessToolContext): Promise<unknown>;
};

/** What a call is told about the turn it runs in. */
export type HeadlessToolContext = {
  toolCallId: string;
  /** Nobody reads this call's result any more: the run was torn down. */
  signal: AbortSignal;
  /**
   * The turn was stopped, by anything but its own time limit. Its result is still taken, so a call that
   * acts finishes what it began; one that only waits for a person listens to this and stops waiting.
   */
  stopped?: AbortSignal;
  /**
   * Run around a call that only waits for a person. The turn's own time limit does not stop it: `timeUp`
   * aborts instead, and the call puts the wait on record and suspends, so the turn ends as waiting for
   * them and is carried on from there once they answer, whenever that is.
   */
  forPerson?: ForPerson;
};

export type ForPerson = <T>(
  wait: (timeUp: AbortSignal) => Promise<T>,
) => Promise<T>;

/** Where a suspended run's waiting details ride on its AG-UI interrupt. Shared with the browser. */
export { XIONGBAO_WAITING_METADATA };

/**
 * The CUSTOM event a run emits when it stops to wait for a person, carrying the same details as the
 * interrupt (a run relayed through Intelligence arrives without the interrupt's metadata).
 */
export const HEADLESS_WAITING_EVENT = "xiongbao.headless.waiting";

/** Whether a CUSTOM event's name is the waiting event. */
export function isHeadlessWaitingEvent(name: unknown): boolean {
  return name === HEADLESS_WAITING_EVENT;
}

export type HeadlessWaiting = {
  kind: string;
  requestId?: string;
  [key: string]: unknown;
};

/** A durable request remains open; continuing the Bot would invent a human answer. */
export class HeadlessToolSuspension extends Error {
  constructor(
    message: string,
    readonly waiting: HeadlessWaiting,
  ) {
    super(message);
    this.name = "HeadlessToolSuspension";
  }
}

/**
 * Raised once `agent` is told to stop, and it stays raised: for an agent built or cloned for one turn.
 *
 * `abortRun` reaches the model call in flight and nothing else. Between two calls, while a tool runs,
 * there is none, so on its own a stop that lands there is lost and the turn goes on to its end.
 */
export function stopSignal(agent: AbstractAgent): AbortSignal {
  const stopped = new AbortController();
  const abortRun = agent.abortRun;
  agent.abortRun = () => {
    stopped.abort();
    abortRun.call(agent);
  };
  return stopped.signal;
}

/** The light turn's ceiling, unless the turn says otherwise (`TURN_LIMITS.toolSegments`). */
const MAX_TOOL_SEGMENTS = TURN_LIMITS.toolSegments;

/**
 * Executes AG-UI client tools inside the Intelligence run. Backend results are
 * forwarded unchanged; only newly emitted unanswered calls can be executed.
 */
export class HeadlessToolsMiddleware extends Middleware {
  private readonly maxSegments: number;
  private readonly stopped: AbortSignal | undefined;
  private readonly calledOff: AbortSignal | undefined;
  private readonly forPerson: ForPerson | undefined;

  constructor(
    private readonly tools: HeadlessTool[],
    private readonly initiator?: AuditInitiator,
    /**
     * `maxSegments`: how many rounds of these tools one turn may take; 30 when not said (期五).
     *
     * `stopped`: the turn's stop ({@link stopSignal}). A tool already running is left to finish and its
     * result is kept, since it may have acted; nothing is started after it, neither tool nor model. The
     * stream ends with {@link RUN_ENDED_EARLY}, which the person reads; whoever stopped the turn does not
     * take it for a failure.
     *
     * `calledOff`: the same without the turn's own time limit ({@link HeadlessToolContext.stopped}).
     *
     * `forPerson`: handed to the tools as it is ({@link HeadlessToolContext.forPerson}).
     */
    options: {
      maxSegments?: number;
      stopped?: AbortSignal;
      calledOff?: AbortSignal;
      forPerson?: ForPerson;
    } = {},
  ) {
    super();
    this.maxSegments = options.maxSegments ?? MAX_TOOL_SEGMENTS;
    this.stopped = options.stopped;
    this.calledOff = options.calledOff;
    this.forPerson = options.forPerson;
    const names = tools.map((tool) => tool.definition.name);
    if (new Set(names).size !== names.length)
      throw new Error("Headless tool names must be unique.");
  }

  run(
    originalInput: RunAgentInput,
    next: AbstractAgent,
  ): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const controller = new AbortController();
      const tools = new Map(
        this.tools.map((tool) => [tool.definition.name, tool]),
      );
      // A browser chat offers its own computer tools; a plugin added beside them must not answer those.
      const callerOffers = new Set(
        originalInput.tools
          .map((tool) => tool.name)
          .filter((name) => !tools.has(name)),
      );
      const executed = new Set<string>();
      let subscription: Subscription | undefined;
      let started = false;
      const work = async () => {
        let request: RunAgentInput = {
          ...originalInput,
          tools: [
            ...originalInput.tools.filter((tool) => !tools.has(tool.name)),
            ...this.tools
              .filter((tool) => !tool.hidden)
              .map((tool) => tool.definition),
          ],
        };
        for (let segment = 0; segment <= this.maxSegments; segment += 1) {
          if (subscriber.closed) return;
          if (this.stopped?.aborted) throw new Error(RUN_ENDED_EARLY);
          const historical = new Set(
            request.messages.flatMap((message) =>
              message.role === "assistant"
                ? (message.toolCalls ?? []).map((call) => call.id)
                : [],
            ),
          );
          const emitted = new Set<string>();
          let messages = request.messages;
          let state = request.state;
          let terminal: RunFinishedEvent | undefined;
          let failed = false;
          await new Promise<void>((resolve, reject) => {
            subscription = this.runNextWithState(
              request,
              new InvocationTransport(next, request),
            ).subscribe({
              next: ({
                event,
                messages: updatedMessages,
                state: updatedState,
              }) => {
                messages = updatedMessages;
                state = updatedState;
                if (event.type === EventType.TOOL_CALL_START)
                  emitted.add(String(event.toolCallId));
                if (event.type === EventType.MESSAGES_SNAPSHOT) {
                  for (const message of messages) {
                    if (message.role !== "assistant") continue;
                    for (const call of message.toolCalls ?? []) {
                      if (!historical.has(call.id)) emitted.add(call.id);
                    }
                  }
                }
                if (event.type === EventType.RUN_FINISHED) {
                  terminal = event as RunFinishedEvent;
                  return;
                }
                if (event.type === EventType.RUN_STARTED) {
                  if (started) return;
                  started = true;
                }
                if (event.type === EventType.RUN_ERROR) failed = true;
                subscriber.next(event);
              },
              error: reject,
              complete: resolve,
            });
          });
          if (subscriber.closed || failed) return;
          if (!terminal) throw new Error(RUN_ENDED_EARLY);
          const answered = new Set(
            messages.flatMap((message) =>
              message.role === "tool" ? [message.toolCallId] : [],
            ),
          );
          const pending: ToolCall[] = messages.flatMap((message) =>
            message.role === "assistant"
              ? (message.toolCalls ?? []).filter(
                  (call) =>
                    emitted.has(call.id) &&
                    !historical.has(call.id) &&
                    !answered.has(call.id) &&
                    !executed.has(call.id),
                )
              : [],
          );
          const owned = pending.filter(
            (call) =>
              tools.has(call.function.name) ||
              (call.function.name.startsWith("computer_") &&
                !callerOffers.has(call.function.name)),
          );
          if (owned.length === 0) {
            subscriber.next(terminal);
            return;
          }
          if (segment === this.maxSegments)
            throw new Error(SEGMENT_LIMIT_MESSAGE);
          const results = new Map<string, string>();
          const startedAt = new Map<string, number>();
          const finishedAt = new Map<string, number>();
          const run = async (call: ToolCall, seen: Message[]) => {
            startedAt.set(call.id, Date.now());
            try {
              const tool = tools.get(call.function.name);
              if (!tool)
                throw new Error(
                  `The tool ${call.function.name} is unavailable for this headless turn.`,
                );
              const args: unknown = JSON.parse(call.function.arguments || "{}");
              const continuation = {
                runId: request.runId,
                threadId: request.threadId,
                toolCallId: call.id,
                toolName: call.function.name,
                args,
                messages: seen,
                state,
                context: request.context,
                forwardedProps: request.forwardedProps,
                initiator: this.initiator,
              };
              return await withApprovalContext(continuation, () =>
                tool.execute(args, {
                  toolCallId: call.id,
                  signal: controller.signal,
                  ...(this.calledOff ? { stopped: this.calledOff } : {}),
                  ...(this.forPerson ? { forPerson: this.forPerson } : {}),
                }),
              );
            } finally {
              finishedAt.set(call.id, Date.now());
            }
          };
          /*
           * A tool that may run beside the others is started now, with them all, and its result is
           * taken in order below like any other. One that is never reached, because an earlier call
           * stopped the run, is stopped with it by the abort on teardown; its rejection is observed
           * here so it is not reported as unhandled.
           */
          const early = new Map<string, Promise<unknown>>();
          for (const call of owned) {
            if (!tools.get(call.function.name)?.concurrent) continue;
            const started = run(call, messages);
            started.catch(() => undefined);
            early.set(call.id, started);
          }
          for (const call of owned) {
            if (subscriber.closed) return;
            executed.add(call.id);
            let content: string;
            let error: string | undefined;
            try {
              const begun = early.get(call.id);
              if (!begun && this.stopped?.aborted)
                throw new Error(CUT_OFF_BEFORE_START);
              const result = await (begun ?? run(call, messages));
              content =
                typeof result === "string" ? result : JSON.stringify(result);
              if (content === undefined)
                throw new Error(
                  `The tool ${call.function.name} returned no result.`,
                );
            } catch (failure) {
              if (failure instanceof HeadlessToolSuspension) {
                failure.waiting.continuation ??= {
                  runId: request.runId,
                  threadId: request.threadId,
                  toolCallId: call.id,
                  toolName: call.function.name,
                  args: JSON.parse(call.function.arguments || "{}"),
                  messages,
                  state,
                  context: request.context,
                  forwardedProps: request.forwardedProps,
                  initiator: this.initiator,
                };
                subscriber.next({
                  type: EventType.CUSTOM,
                  name: HEADLESS_WAITING_EVENT,
                  value: {
                    ...failure.waiting,
                    message: failure.message,
                    toolCallId: call.id,
                  },
                });
                subscriber.next({
                  ...terminal,
                  outcome: {
                    type: "interrupt",
                    interrupts: [
                      {
                        id: call.id,
                        toolCallId: call.id,
                        reason: "human_input",
                        message: failure.message,
                        metadata: {
                          [XIONGBAO_WAITING_METADATA]: failure.waiting,
                        },
                      },
                    ],
                  },
                });
                return;
              }
              error =
                failure instanceof Error ? failure.message : String(failure);
              // Said as a field, so the page need not guess it from the words: it may have happened.
              const mayHaveRun =
                (failure as { outcomeUnknown?: unknown } | null)
                  ?.outcomeUnknown === true;
              content = JSON.stringify({
                ok: false,
                error,
                ...(mayHaveRun ? { outcomeUnknown: true } : {}),
              });
            }
            if (subscriber.closed) return;
            const message: Message = {
              id: crypto.randomUUID(),
              role: "tool",
              toolCallId: call.id,
              content,
              ...(error ? { error } : {}),
            };
            messages = [...messages, message];
            results.set(call.id, content);
            // AG-UI 1.0's TOOL_CALL_RESULT has no `error` field and validation strips one; the
            // refusal travels in `content`, and on the tool message, which keeps `error`.
            const executionStartedAt = startedAt.get(call.id);
            subscriber.next({
              type: EventType.TOOL_CALL_RESULT,
              messageId: message.id,
              toolCallId: call.id,
              role: "tool",
              content,
              timestamp: finishedAt.get(call.id) ?? Date.now(),
              ...(executionStartedAt !== undefined
                ? { metadata: { executionStartedAt } }
                : {}),
            });
          }
          const interrupts =
            terminal.outcome?.type === "interrupt"
              ? terminal.outcome.interrupts
              : [];
          const unresolved = interrupts.filter(
            (interrupt) => !results.has(interrupt.toolCallId ?? interrupt.id),
          );
          if (owned.length !== pending.length || unresolved.length > 0) {
            subscriber.next(
              unresolved.length > 0
                ? {
                    ...terminal,
                    outcome: { type: "interrupt", interrupts: unresolved },
                  }
                : terminal,
            );
            return;
          }
          request = {
            ...request,
            messages,
            state,
            resume:
              interrupts.length > 0
                ? interrupts.map((interrupt) => ({
                    interruptId: interrupt.id,
                    status: "resolved" as const,
                    payload: results.get(interrupt.toolCallId ?? interrupt.id),
                  }))
                : undefined,
          };
        }
      };
      // Observable teardown owns cancellation; both asynchronous exits are observed.
      work().then(
        () => subscriber.complete(),
        (error: unknown) => {
          if (subscriber.closed) return;
          subscriber.next({
            type: EventType.RUN_ERROR,
            code: "XIONGBAO_HEADLESS_TOOL_ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
          subscriber.complete();
        },
      );
      return () => {
        controller.abort();
        subscription?.unsubscribe();
      };
    });
  }
}

/** AG-UI accumulation reads transport history, so seed each continuation explicitly. */
class InvocationTransport extends AbstractAgent {
  constructor(
    private readonly transport: AbstractAgent,
    input: RunAgentInput,
  ) {
    super({ initialMessages: input.messages, initialState: input.state });
  }
  run(input: RunAgentInput) {
    return this.transport.run(input);
  }
}
