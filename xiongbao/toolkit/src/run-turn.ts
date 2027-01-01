/**
 * One headless turn, run into the Intelligence thread the person will open.
 *
 * WRITTEN AGAINST `@copilotkit/runtime` 1.69.0, MIRRORING
 * `node_modules/@copilotkit/runtime/dist/v2/runtime/core/channel-manager.mjs:189-316`
 * (`runCanonicalChannelAgent`, the package's own module-private headless-turn engine) and
 * `dist/v2/runtime/handlers/intelligence/run.mjs:114-127` for `persistedInputMessages`. That engine is
 * not exported, so this is a hand copy of it with one addition — `getOrCreateThread` first — and it
 * has to be re-read against the package whenever the runtime is upgraded.
 *
 * WHY NOT A SECOND MOUNTED HANDLER. A loopback that mounts a second `mountCopilotRuntime` and POSTs
 * to its own run route is viable on identity grounds: `identifyUser` and `identifyActor` are both
 * injectable there (`copilot.ts:915-916`), so a routine's request could assert its owner without a
 * header. It was rejected on information, not on identity. The run route answers at gateway-JOIN
 * rather than at completion (`run.mjs:229-247` returns `{threadId, runId, joinToken, realtime}` as
 * soon as the runner has joined), so a caller learns that a turn STARTED and nothing else: no
 * completion signal, no reply text, and no failure. Recovering either would need a second transport —
 * a websocket back into the gateway — which is strictly more moving parts for strictly less
 * information than driving the runner in-process.
 *
 * WHAT WE ARE REACHING INTO. Five `ɵ`-prefixed methods: `ɵgetRunnerWsUrl` and `ɵgetRunnerAuthToken`
 * (at wiring time, in `index.ts`), and `ɵacquireThreadLock`, `ɵrenewThreadLock`,
 * `ɵcleanupThreadLock` here. They typecheck today and are how the package's own handlers do this, but
 * the `ɵ` prefix is the package saying it may change them without a major. Their request and response
 * interfaces — `AcquireThreadLockRequest`, `RenewThreadLockRequest`, `CleanupThreadLockRequest` — are
 * declared in `dist/v2/runtime/intelligence-platform/client.d.mts:339-367` and are NOT exported from
 * `@copilotkit/runtime/v2`, so the shapes in `IntelligenceLike` below are RESTATED BY HAND. Nothing
 * fails loudly when the package changes them: a renamed field would typecheck against our own
 * restatement and be silently dropped on the wire. That is what the test file is for.
 *
 * THE LOCK LIFECYCLE IS NOW OURS TO KEEP CORRECT. In the browser path the runtime holds the lock and
 * releases it; here we do. A bug in it is not a failed routine, it is a thread the person cannot chat
 * in — see the `finally` block, which is the single most important thing in this file.
 *
 * GATEWAY AVAILABILITY IS NOW ON THE CRON RUN'S CRITICAL PATH. Driving the runner means the turn goes
 * through the Intelligence gateway's Phoenix channel: it can answer `CHANNEL_JOIN_ERROR` or time out
 * joining (`runner/intelligence.mjs:194-229`), and events must be durably acknowledged within
 * `EVENT_DURABILITY_DEADLINE_MS = 60_000` (`intelligence.mjs:16, 505-511`) or the run fails. So a
 * routine firing during an Intelligence incident fails HERE, where a turn that only called the model
 * and never persisted anything would have succeeded. That trade was made deliberately: a reply nobody
 * can find in the channel is not a reply, and the transcript is the whole point of a routine.
 *
 * WHY A SECOND RUNNER INSTANCE IS SAFE. The thread lock is a platform resource, not a process one —
 * `POST /api/threads/:id/lock`, Redis-backed, keyed by thread — so a lock taken by this runner is seen
 * by the runtime's runner and by every other replica. `IntelligenceAgentRunner.threads` is a local
 * fast path (`intelligence.mjs:105`, "Thread already running") and nothing else, which is why the
 * runner is built ONCE at wiring time and reused: one instance per turn would fragment that map, and
 * two concurrent turns on one thread would then race past the local check and collide at the platform
 * lock instead of failing cheaply here.
 */
import type {
  AbstractAgent,
  BaseEvent,
  Message,
  RunAgentInput,
  ToolCall,
} from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import {
  NO_ANSWER_YET,
  NOT_RUN_WHILE_WAITING,
  saysNothingOfTheStep,
} from "@xiongbao/shared/approval-outcomes";
import { NOT_SHOWN } from "@xiongbao/shared/component-markers";
import { frameFiring } from "@xiongbao/shared/routine-firing";
import {
  onlyEndedEarly,
  routineTimeoutMessage,
} from "@xiongbao/shared/run-stop";
import { waitingIn } from "@xiongbao/shared/waiting";
import type { Observable } from "rxjs";
import type { ApprovalContinuation } from "./continuation";
import {
  type ForPerson,
  type HeadlessTool,
  HeadlessToolSuspension,
  HeadlessToolsMiddleware,
  type HeadlessWaiting,
  isHeadlessWaitingEvent,
  stopSignal,
} from "./headless-tools";
import {
  callsWithoutResult,
  sanitizeSeededHistory,
  withAnswersInPlace,
} from "./history-sanitize";
import type { AuditInitiator } from "./initiator";
import { keepLease } from "./lease";
import { TURN_LIMITS } from "./limits";
import type {
  ComponentCatalog,
  ModelObserver,
  TurnAdmission,
  TurnAnswered,
  TurnScope,
} from "./ports";
import { historyOrEmpty } from "./thread-history";

/** Everything a headless turn needs, injectable so tests never dial a model. */
export type TurnRunner = (input: {
  ownerUserId: string; // the actor the run asserts — grants and connections resolve to them
  routineId: string; // what the trail names as having started this turn, rather than the owner
  agentId: string;
  threadId: string; // the owner's thread for the routine's channel
  instruction: string; // the user message of this turn
  initiator?: AuditInitiator;
  signal?: AbortSignal;
  continuation?: {
    snapshot: ApprovalContinuation;
    result: { content: string; error?: string };
    messageId: string;
  };
  userMessage?: Message;
  /**
   * The id of the message this turn frames from `instruction`, when the caller runs the same work
   * again. A turn whose message the thread already holds does not add it twice (see
   * {@link turnMessages}). Absent, a fresh id. Ignored with `userMessage` or `continuation`.
   */
  turnMessageId?: string;
  /** Durable inbound delivery id; reused by lock, runner and emitted events. */
  runId?: string;
  /**
   * The board card this turn answers for, when the caller keyed it by something other than `runId`.
   *
   * A routine firing files its card under the firing's own id (`routine_run_…`) and lets the turn mint
   * a fresh run id for the lock, so the usage row that names the model has to be told which card it
   * belongs to — the card reads the model back by exactly this reference. Absent, it is `runId`.
   */
  runRef?: string;
  /**
   * Whose run this is, when the caller does its work outside that tenant's frame.
   *
   * A follow-up, a delivery, a proactive run and a resumed question are each claimed by a worker on a
   * timer, which has no tenant of its own, so the turn's own frame would file the usage row that names
   * its model under nobody. Such a caller names the tenant of the row it claimed instead. Absent, the
   * turn's own frame decides, which is right for every caller that already runs inside one.
   */
  tenantId?: string;
  /**
   * The caller has opened, and will close, this turn's card on the task board.
   *
   * Set it at the entry, not at the runner. A runner that files a `chat` card for every turn it is
   * handed is right for the turn a person starts in a browser (that is the only card there is) and
   * wrong for a routine firing, a crew's step, a responsibility run, a group Bot's answer or a hop:
   * each of those opens its own card first, so an unmarked turn is a second card for the same work and
   * a second charge against the month (audit N10, ticket WP-1.2).
   *
   * An entry that does NOT open a card — background research, a follow-up wake-up, a person's answer
   * relayed into a conversation that is not on the board yet — leaves this unset and keeps the card the
   * runner files for it. The host acts on it through the `scope` port of `createTurnRunner`.
   */
  cardOwnedByCaller?: boolean;
  /**
   * This turn is one round of a task-board card handed to the coworker (a dispatch): nobody reads the
   * answer as it streams and no page draws components for it. Set only by that entry; the host's
   * `scope` makes it known to the prompt (`boardTurnNow`), which then leaves out the section about
   * when to draw a component.
   */
  boardCard?: boolean;
  /** How deep in a Bot-to-Bot chain this turn is. Absent is a person's own turn, depth zero. */
  depth?: number;
  /** The reply so far, each time more of it arrives, for a surface that shows a turn in progress. */
  onText?: (text: string) => void;
  /**
   * Called once, when the run's first event arrives: the turn got past its admission, holds the
   * thread's lock and is running, so the person's message is in it. A caller that must not report a
   * turn it could not start waits for this; a failure before it rejects the turn's promise instead.
   */
  onStarted?: () => void;
  /**
   * Each CUSTOM event of the run, for a host that reports one to its surface (a group's reply row
   * notes that the Bot's context was compacted before this turn, or could not be).
   */
  onCustom?: (event: { name: string; value: unknown }) => void;
  /**
   * Each tool call of the run once its arguments are complete, by the name the model called and the
   * arguments as the stream assembled them, for a host that keeps something a call says (a group's
   * reply row keeps the Bot's latest plan, so everyone in the group sees it).
   */
  onToolCall?: (call: { name: string; args: unknown }) => void;
  /**
   * Each piece of the run's thinking once it ends: its text, and how long it took when its reasoning
   * events carry the moments they went out (`timestamp`). For a host that keeps the thinking where
   * the run's own events are not read (a group's reply row, so everyone in the group sees it).
   */
  onReasoning?: (reasoning: { text: string; ms?: number }) => void;
  /**
   * The skill the person picked for this turn, by its command, when the host resolved one: a group
   * turn's message starts with the group's framing, so the `/<command>` the person began with is not
   * where the server looks for it. Only a slug; the server reads the skill's instructions from its
   * own store, and only for a skill this Bot holds. See `PICKED_SKILL_PROP`.
   */
  skill?: string;
}) => Promise<{
  replyText: string;
  components?: DrawnComponent[];
  /** Attachment ids the Bot's own messages carried in this turn. */
  attachments?: string[];
  /**
   * Its person stopped the turn before it was finished: `replyText` is as far as it had got. Whoever
   * asked for the turn records it as not finished and passes no half answer on; not thrown, because it
   * is not a failure to try again -- they stopped it.
   */
  stopped?: true;
  /** Its person's access was asked about as it said its last word, and was there: gone since, it is done. */
  inTime?: true;
}>;

/** A display component the Bot drew in a turn and the server allowed, with the props it drew. */
export type DrawnComponent = { name: string; args: Record<string, unknown> };

/**
 * One row of Intelligence history, as `ThreadMessagesResponse` declares it
 * (`client.d.mts:280-302`). Restated because it is not exported.
 */
type ThreadHistoryMessage = {
  id: string;
  role: string;
  content?: unknown;
  activityType?: string;
  toolCalls?: { id: string; name: string; args: string }[];
  toolCallId?: string;
};

/**
 * The platform client, named by the methods this file calls and nothing else.
 *
 * Narrow and structural on purpose. It is what lets the tests drive every exit path without a
 * gateway, and it is the honest documentation of how much of the platform client a headless turn
 * depends on. The real client satisfies it; see the seam note above about the `ɵ` shapes being
 * restatements rather than imports.
 */
export type IntelligenceLike = {
  getOrCreateThread(params: {
    threadId: string;
    userId: string;
    agentId: string;
  }): Promise<unknown>;
  getThreadMessages(params: {
    threadId: string;
    userId: string;
  }): Promise<{ messages: ThreadHistoryMessage[] }>;
  /**
   * 对话里没有结果的那几步，问过本人的，各自该怎么答：还没定的为 null，没问过的不在里面。没有审批的部署不给。
   */
  stepAnswers?(params: {
    threadId: string;
    userId: string;
    calls: readonly string[];
  }): Promise<ReadonlyMap<string, string | null>>;
  ɵacquireThreadLock(params: {
    threadId: string;
    runId: string;
    userId: string;
    agentId: string;
    ttlSeconds?: number;
  }): Promise<unknown>;
  /** NOTE: no `userId` and no `agentId` — renew is identified by the thread and the run alone. */
  ɵrenewThreadLock(params: {
    threadId: string;
    runId: string;
    ttlSeconds: number;
  }): Promise<unknown>;
  ɵcleanupThreadLock(params: {
    threadId: string;
    runId: string;
  }): Promise<void>;
};

/**
 * What we subscribe to. Declared rather than imported as `Observable<BaseEvent>` so a fake is a plain
 * object; the real observable satisfies it.
 */
type EventStream = {
  subscribe(observer: {
    next: (event: BaseEvent) => void;
    error: (error: unknown) => void;
    complete: () => void;
  }): unknown;
};

/** The `IntelligenceAgentRunner`, named by the two methods this file calls. */
export type RunnerLike = {
  run(request: {
    threadId: string;
    agent: AbstractAgent;
    input: RunAgentInput;
    persistedInputMessages?: Message[];
  }): EventStream;
  stop(request: {
    threadId: string;
    runId?: string;
  }): Promise<boolean | undefined>;
};

/**
 * Convert one canonical Intelligence row into an AG-UI message.
 *
 * The shape at `channel-manager.mjs:337-353`, minus the managed-asset hydration that only a Slack or
 * Teams attachment needs. `content ?? ""` because the platform omits content on a tool-call-only
 * assistant row and AG-UI requires the field; `toolCalls` are re-nested into AG-UI's
 * `{ id, type: "function", function: { name, arguments } }`; `toolCallId` is carried so a tool result
 * in history still points at the call it answers.
 *
 * Rows with `role: "activity"` are seeded as they are. `prepareRunAgentInput` filters them out of the
 * input it hands the agent (`@ag-ui/client` 0.0.57), so there is no filter to write here.
 *
 * Cast at the end because the platform types `role` as `string` and `content` as `unknown`, while
 * `Message` is a union discriminated on `role`. There is nothing to narrow against at this boundary:
 * the platform is the authority on its own history.
 */
function toAgentMessage(message: ThreadHistoryMessage): Message {
  return {
    id: message.id,
    role: message.role,
    content: message.content ?? "",
    ...(message.activityType ? { activityType: message.activityType } : {}),
    ...(message.toolCalls
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.args },
          })),
        }
      : {}),
    ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
  } as Message;
}

/**
 * Re-exported from `./history-sanitize.ts`, where it lives because a chat turn needs it too. Kept as
 * a name on this module because this is where the reasoning was found and where the tests that
 * cover the seeding path still reach for it.
 */
export { sanitizeSeededHistory };

/** What a message said out loud, or nothing if it did not say anything. */
function assistantText(message: Message): string | undefined {
  if (message.role !== "assistant") return undefined;
  const { content } = message;
  return typeof content === "string" && content.length > 0
    ? content
    : undefined;
}

/**
 * The display components this turn drew, in order: a component call whose result is not a refusal.
 * A chat surface that cannot open the conversation (Teams, Slack) draws them from this.
 */
export function drawnComponents(
  messages: Message[],
  componentNames: ReadonlySet<string>,
): DrawnComponent[] {
  const results = new Map<string, string>();
  for (const message of messages)
    if (message.role === "tool" && typeof message.content === "string")
      results.set(message.toolCallId, message.content);
  const drawn: DrawnComponent[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      if (!componentNames.has(call.function.name)) continue;
      const result = results.get(call.id);
      if (result === undefined || result.startsWith(NOT_SHOWN)) continue;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        if (args && typeof args === "object" && !Array.isArray(args))
          drawn.push({ name: call.function.name, args });
      } catch {
        // A call whose arguments are not JSON was refused by the schema check, so nothing was drawn.
      }
    }
  }
  return drawn;
}

/*
 * The frame is declared in `shared/` because the transcript has to recognise it again — see
 * `readFiring` there. Imported AND re-exported, and it needs both: the turn runner below calls it to
 * build this turn's message, and `server/tests/routine-run-turn.test.ts:7` imports it from this
 * module, which is the right place for it to look because this is the module that decides a firing
 * is framed at all. A bare `export … from` would satisfy the test and leave the call site
 * unresolved.
 *
 * No line number for the call site on purpose. An intra-file reference shifts every time anything
 * above it grows or shrinks — deleting the doc comment this replaced moved that call by thirty
 * lines — so it would be stale on arrival. The cross-file citation above does not have that problem.
 */
export { frameFiring };

/**
 * What a turn is given, and what it may persist.
 *
 * `messages` is the conversation the run sees: the seeded history plus this turn's message, or, for a
 * continuation, the snapshot it stopped on plus the answer to the call it was waiting for.
 *
 * `persistedInputMessages` is WHAT THIS RUN IS ALLOWED TO PERSIST, and it is mandatory. `run.mjs:117-127`:
 * the set subtraction on ids, not on positions. The runner defaults it to the WHOLE input
 * (`intelligence.mjs:283`), so omitting it re-persists every message in the thread on every firing — a
 * transcript that doubles in size every night until the person's channel is unreadable.
 */
export function turnMessages(input: {
  /** The thread's history as the platform holds it, already converted and sanitized. */
  seeded: Message[];
  /** The ids of that history, before sanitizing, which is what the platform already holds. */
  historicIds: ReadonlySet<string>;
  /** This turn's own message; ignored for a continuation. */
  turn: Message;
  continuation?: Parameters<TurnRunner>[0]["continuation"];
}): { messages: Message[]; persistedInputMessages: Message[] } {
  const { seeded, historicIds, turn, continuation } = input;
  /*
   * A turn whose message the thread already holds is a retry of it, which a failed run that got as
   * far as persisting its input leaves behind: the message is there once, never sent twice. It is
   * what this turn answers, so it goes last, after whatever was said in the thread since.
   */
  const held = seeded.findIndex((message) => message.id === turn.id);
  const messages: Message[] = continuation
    ? sanitizeSeededHistory([
        ...continuation.snapshot.messages,
        {
          id: continuation.messageId,
          role: "tool",
          toolCallId: continuation.snapshot.toolCallId,
          ...continuation.result,
        },
        ...notRunBeside(continuation),
      ])
    : held === -1
      ? [...seeded, turn]
      : [
          ...seeded.slice(0, held),
          ...seeded.slice(held + 1),
          seeded[held] as Message,
        ];
  return {
    messages,
    // 「还没有结果」不算这一轮说的话，不必存。本机的存储不看这一份，照样会存下它：它让位给真正的答案，不顶掉什么。
    persistedInputMessages: messages.filter(
      (message) =>
        !historicIds.has(message.id) && message.content !== NO_ANSWER_YET,
    ),
  };
}

/** 一步的参数写完整了没有：停下时流一断，后面那一步可能只写了一半。有结果的不用问，它已经做了。 */
function wholeCall({ function: { arguments: args } }: ToolCall): boolean {
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
}

/**
 * 停下时的那一份，加上同一口气里别的步骤，和存着的对话里已经有的结果。
 *
 * 内置员工同时做一口气要的几步。要问本人的那一步停下时，那一份只到它自己为止：排在它后面的步骤不在里面，旁边不用
 * 问的已经做完了，结果也不在里面。这些都在存着的对话里。不带上，员工就以为没有做过，再做一遍。
 */
function withStoredSteps(
  { messages, toolCallId }: { messages: Message[]; toolCallId: string },
  stored: readonly Message[],
): Message[] {
  const callsOf = (message: Message): ToolCall[] =>
    message.role === "assistant" ? (message.toolCalls ?? []) : [];
  const has = (message: Message) =>
    callsOf(message).some(({ id }) => id === toolCallId);
  const known = new Set(messages.flatMap(callsOf).map(({ id }) => id));
  const done = new Map<string, Message>();
  for (const message of stored)
    if (
      message.role === "tool" &&
      !saysNothingOfTheStep(message.content) &&
      !done.has(message.toolCallId)
    )
      done.set(message.toolCallId, message);
  const beside = stored
    .filter(has)
    .flatMap(callsOf)
    .filter(
      (call) => !known.has(call.id) && (done.has(call.id) || wholeCall(call)),
    );
  const whole = beside.length
    ? messages.map((message) =>
        has(message)
          ? ({
              ...message,
              toolCalls: [...callsOf(message), ...beside],
            } as Message)
          : message,
      )
    : messages;
  const results = callsWithoutResult(whole).flatMap(
    (id) => (id !== toolCallId && done.get(id)) || [],
  );
  return results.length ? [...whole, ...results] : whole;
}

/** `context` 里 {@link SinceTheStop} 那一段的名字。后面跟着从哪一步停下算起（工具调用 id）。 */
const SINCE_THE_STOP =
  "Said and done in this conversation since the step that waited";

export const isSinceTheStop = ({ description }: { description: string }) =>
  description.startsWith(SINCE_THE_STOP);

/**
 * 从哪一步停下算起。接着说的那一轮又停下来等本人，快照里带着上一次说的那一段：从那一段算起的地方重新算，原来那一段换掉。
 * 接着往后添的话，前一段说「还在等」的一步后来做完了，两段就对不上。
 */
function firstStop({
  context,
  toolCallId,
}: {
  context: RunAgentInput["context"];
  toolCallId: string;
}): string {
  const told = context.find(isSinceTheStop)?.description;
  return told?.slice(SINCE_THE_STOP.length + 2, -1) || toolCallId;
}

/**
 * 停在 `toolCallId` 以后又存进这段对话的：本人接着说的话、员工另一轮做过的事。这一轮手上的 `messages` 里有的不算，那几步
 * 自己的结果也不算，它们由 `withStoredSteps` 带进来。存着的对话里找不到停在哪里，就从两边都有的最后一条算起。
 */
function storedSince(
  { messages, toolCallId }: { messages: Message[]; toolCallId: string },
  stored: readonly Message[],
): Message[] {
  const callsOf = (message: Message): string[] =>
    message.role === "assistant"
      ? (message.toolCalls ?? []).map(({ id }) => id)
      : [];
  const ids = new Set(messages.map(({ id }) => id));
  const calls = new Set([toolCallId, ...messages.flatMap(callsOf)]);
  const asked = stored.findLastIndex((message) =>
    callsOf(message).includes(toolCallId),
  );
  const stop =
    asked === -1 ? stored.findLastIndex(({ id }) => ids.has(id)) : asked;
  if (stop === -1) return [];
  return stored
    .slice(stop + 1)
    .filter(
      (message) =>
        !ids.has(message.id) &&
        !(message.role === "tool" && calls.has(message.toolCallId)),
    );
}

/** `messages`，每一步的结果都在它的位置上；没有结果的，问 `ask`（`withAnswersInPlace`）。问不到就叫员工别重复，这一轮照跑。 */
async function withStepAnswers(
  messages: Message[],
  settling: string | undefined,
  ask: (
    calls: readonly string[],
  ) => Promise<ReadonlyMap<string, string | null>> | undefined,
): Promise<Message[]> {
  const calls = callsWithoutResult(messages).filter((id) => id !== settling);
  let known: ReadonlyMap<string, string | null> | undefined;
  try {
    if (calls.length) known = await ask(calls);
  } catch (error) {
    console.error("could not look up the answers of earlier steps", error);
    known = new Map(calls.map((id) => [id, null]));
  }
  return withAnswersInPlace(messages, known);
}

/**
 * An answer for each step asked for beside the one the turn stopped on, which never ran.
 *
 * A Bot asks for several steps at once (filling in a form's fields is one breath), and the turn stops
 * at the first that waits for the person: the browser and the headless runner both run the steps in
 * order and stop there. The ones after it were never run and nothing will ever answer them. Left
 * unanswered, the history sanitizer dropped them, so the Bot never learned they had not happened,
 * and the Claude Agent SDK's Bot, which waits for an answer to every step it asked for before it
 * goes on, waited for them for ever: the person's decision reached it and it said nothing.
 *
 * A step that was answered before the turn stopped keeps its answer; only a step with none gets this.
 * 内置员工是同时做的：旁边做完了的，结果先由 `withStoredSteps` 带进来，到这里还没有的才是真没做。
 */
function notRunBeside(
  continuation: NonNullable<Parameters<TurnRunner>[0]["continuation"]>,
): Message[] {
  const { messages, toolCallId } = continuation.snapshot;
  const asked = messages.find(
    (message) =>
      message.role === "assistant" &&
      message.toolCalls?.some((call) => call.id === toolCallId),
  );
  if (asked?.role !== "assistant") return [];
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "tool" ? [message.toolCallId] : [],
    ),
  );
  return (asked.toolCalls ?? [])
    .filter((call) => call.id !== toolCallId && !answered.has(call.id))
    .map((call) => ({
      id: `${continuation.messageId}:${call.id}`,
      role: "tool" as const,
      toolCallId: call.id,
      content: NOT_RUN_WHILE_WAITING,
      error: NOT_RUN_WHILE_WAITING,
    }));
}

/**
 * 停下以后这段对话里又说过、做过的（`since`），写成给员工看的一段话。没有什么可说的，就不说。
 *
 * 接着说的那一轮读的是停下时的那一份。等本人批准的时候，对话没有停：本人可能先让员工把别的做了，同一条消息里另一步批准
 * 以后也可能接着做完了剩下的。不说这些，员工会把做过的再做一遍，也不知道本人后来改了主意。
 *
 * 放在 `context` 里，不放进消息：员工这边有好几处按「本人最后一句话以后」算这一轮（交付、计划、步数），那条线不能动；
 * 它也不是谁说的话，不存进对话。又停下来等批准，再接着说时从头一次停下的地方重新写（`firstStop`）。
 */
export type SinceTheStop = (told: {
  since: Message[];
  /** 存着的整段对话，`since` 是它的后一截。 */
  stored: readonly Message[];
  /** 这一轮停在哪一步：工具名。 */
  stoppedAt: string;
}) => string | undefined;

/** The run's input: this run's id, the conversation, the tools it is offered, and any resume. */
/**
 * The `forwardedProps` key a headless turn names the skill the person picked under. The server's
 * runtime reads it (`server/src/plugins/picked-skill.ts`) beside the `/<command>` a browser message
 * starts with.
 */
export const PICKED_SKILL_PROP = "xiongbaoSkill";

export function turnInput(input: {
  threadId: string;
  runId: string;
  messages: Message[];
  state: unknown;
  tools: readonly HeadlessTool[];
  continuation?: Parameters<TurnRunner>[0]["continuation"];
  /** What is said of the conversation since the turn stopped, instead of what was said before. See {@link SinceTheStop}. */
  since?: RunAgentInput["context"][number];
  skill?: string;
}): RunAgentInput {
  const {
    threadId,
    runId,
    messages,
    state,
    tools,
    continuation,
    since,
    skill,
  } = input;
  const carried = continuation?.snapshot.forwardedProps;
  return {
    threadId,
    runId,
    messages,
    state,
    tools: tools.filter((tool) => !tool.hidden).map((tool) => tool.definition),
    context: since
      ? [
          ...(continuation?.snapshot.context ?? []).filter(
            (entry) => !isSinceTheStop(entry),
          ),
          since,
        ]
      : (continuation?.snapshot.context ?? []),
    // An approval's resume carries what the run it continues was sent, the picked skill with it.
    forwardedProps: skill
      ? {
          ...(carried && typeof carried === "object" ? carried : {}),
          [PICKED_SKILL_PROP]: skill,
        }
      : carried,
    ...(continuation
      ? {
          resume: [
            {
              interruptId: continuation.snapshot.toolCallId,
              status: "resolved" as const,
              payload: continuation.result.content,
            },
          ],
        }
      : {}),
  };
}

/**
 * The thread's lock for one run, held until it is released.
 *
 * Acquired with this run's own id and renewed on a heartbeat with the same id, so the lock the
 * cleanup releases is the lock that was taken. A renew refused as a conflict means somebody else is
 * in this thread — the person, most likely, having just typed something — so the heartbeat stops
 * and `onLost` is told, once; the caller stops the turn rather than write its events into their
 * run. A renew that merely failed is skipped; see `keepLease`.
 *
 * This is a deliberate departure from the runtime's own channel runner (`channel-manager.mjs:257-273`),
 * which stops on any renewal error: a turn stopped by a network blip is retried from the start, and
 * a Bot that already sent an email sends it again.
 */
type Lease = {
  /** Stop renewing. Safe to call more than once. */
  stopHeartbeat: () => void;
  /** Give the lock back. Never rejects: the TTL is the backstop for a cleanup that cannot be reached. */
  release: () => Promise<void>;
};

async function takeLease(input: {
  intelligence: IntelligenceLike;
  threadId: string;
  runId: string;
  userId: string;
  agentId: string;
  ttlSeconds: number;
  heartbeatMs: number;
  onLost: (error: unknown) => void;
}): Promise<Lease> {
  const {
    intelligence,
    threadId,
    runId,
    userId,
    agentId,
    ttlSeconds,
    heartbeatMs,
    onLost,
  } = input;
  await intelligence.ɵacquireThreadLock({
    threadId,
    runId,
    userId,
    agentId,
    ttlSeconds,
  });

  const heartbeat = keepLease({
    renew: () => intelligence.ɵrenewThreadLock({ threadId, runId, ttlSeconds }),
    everyMs: heartbeatMs,
    lifetimeMs: ttlSeconds * 1000,
    onLost,
  });

  return {
    stopHeartbeat: heartbeat.stop,
    release: () =>
      intelligence
        .ɵcleanupThreadLock({ threadId, runId })
        .catch(() => undefined),
  };
}

/**
 * How a headless turn ended: exactly one of these per turn, decided by {@link settle} and turned into
 * a reply or an error only by {@link conclude}.
 */
export type TurnOutcome =
  /** The Bot answered. */
  | { kind: "completed"; replyText: string; components: DrawnComponent[] }
  /** The run itself failed: a RUN_ERROR, a broken stream, a cancellation, or a stop that never landed. */
  | { kind: "failed"; error: unknown }
  /** The thread's lock was lost partway through, so whatever the turn said is not an answer. */
  | { kind: "lockLost"; error: unknown }
  /** The deadline stopped the run; whatever it had said is half a sentence. */
  | { kind: "timedOut" }
  /** The turn is waiting on a person, with a durable request open. */
  | { kind: "suspended"; suspension: HeadlessToolSuspension }
  /** The turn stopped to ask a question with nobody there to answer it. */
  | { kind: "interrupted" }
  /** The run finished and said nothing. */
  | { kind: "empty" };

/** Everything a finished run left behind, which is all {@link settle} decides from. */
export type TurnEvidence = {
  /** Set when the run's own promise rejected; wrapped because the rejection itself may be anything. */
  failed?: { error: unknown };
  /** The renew failure that lost the lock, when one did. */
  heartbeatError?: unknown;
  /** Whether the deadline stopped the run. */
  stopped: boolean;
  /** The waiting the run announced through its `xiongbao.headless.waiting` event. */
  waiting?: HeadlessToolSuspension;
  /** The messages this run added to the agent. */
  added: Message[];
  /** What was streamed, for when nothing was added. */
  chunks: string[];
  pendingInterrupts: AbstractAgent["pendingInterrupts"];
  componentNames: ReadonlySet<string>;
  /**
   * Whether a tool result is the turn's hand-in (the host's `handedIn`, see {@link createTurnRunner}).
   * Absent, no tool result is.
   */
  handedIn?: (toolName: string, result: string) => boolean;
  /**
   * The whole conversation as the agent holds it once the run is over, history and what a continuation
   * carried in included. The hand-in is looked for in the turn: everything after the person's latest
   * message. Absent, only `added` is looked at.
   */
  conversation?: Message[];
};

/**
 * Whether this turn made a hand-in the host accepts: a tool call whose result `handedIn` says yes to,
 * after the person's latest message.
 *
 * The same boundary as the agent's own "delivery ends the turn" (`stepsSinceHandIn` in
 * `runtime/last-step.ts`), which counts from the person's latest message so a turn the host cut into
 * several runs counts the same. A turn that handed its card in, was let one more step for a reminder,
 * stopped in it for an approval and was carried on after the decision ends at once, with nothing
 * added by this run: its hand-in is in what the continuation carried in, and it still answered. A
 * hand-in from before the person's latest message is an earlier turn's and makes nothing an answer.
 */
function handedInDuring(
  turn: readonly Message[],
  handedIn: ((toolName: string, result: string) => boolean) | undefined,
): boolean {
  if (!handedIn) return false;
  const since = turn.slice(
    turn.map((message) => message.role).lastIndexOf("user") + 1,
  );
  const names = new Map<string, string>();
  for (const message of since)
    if (message.role === "assistant")
      for (const call of message.toolCalls ?? [])
        names.set(call.id, call.function.name);
  return since.some(
    (message) =>
      message.role === "tool" &&
      typeof message.content === "string" &&
      handedIn(names.get(message.toolCallId) ?? "", message.content),
  );
}

/**
 * The one decision about how a turn ended, in this order and no other.
 *
 * A failure that escaped the run wins, because nothing after it was reached. Then a lost lock and the
 * deadline: a turn that lost its lock or was stopped is not a turn that answered, however much text it
 * produced first. Then a waiting, announced or carried on the interrupt, which names the request a
 * person still has to answer. Then a bare interrupt, checked BEFORE the empty reply: a turn that
 * interrupted before saying anything has both conditions true at once, and "finished without saying
 * anything" would be a lie about a turn that in fact stopped to ask a question.
 */
export function settle(evidence: TurnEvidence): TurnOutcome {
  if (evidence.failed) return { kind: "failed", error: evidence.failed.error };
  if (evidence.heartbeatError !== undefined)
    return { kind: "lockLost", error: evidence.heartbeatError };
  if (evidence.stopped) return { kind: "timedOut" };
  if (evidence.waiting)
    return { kind: "suspended", suspension: evidence.waiting };

  // The diff first, the streamed chunks as the fallback: the diff is what was persisted, which is
  // what the person will read in the channel, and the chunks are only what went past.
  const said = evidence.added
    .map(assistantText)
    .filter((text): text is string => text !== undefined);
  const replyText = (said.length > 0 ? said : evidence.chunks).join("\n\n");

  // The waiting details, when the CUSTOM event did not survive the trip, ride on the interrupt.
  const carried = evidence.pendingInterrupts
    .map((interrupt) => waitingIn(interrupt.metadata))
    .find(
      (value): value is HeadlessWaiting & { message?: string } =>
        !!value &&
        typeof value === "object" &&
        typeof (value as { kind?: unknown }).kind === "string",
    );
  if (carried)
    return {
      kind: "suspended",
      suspension: new HeadlessToolSuspension(
        carried.message ?? "The turn is waiting for human input.",
        carried,
      ),
    };
  if (evidence.pendingInterrupts.length > 0) return { kind: "interrupted" };
  /*
   * Silence after an accepted hand-in is an answer, not an empty turn. The host's "delivery ends the
   * turn" (server `tasks/delivery-end.ts`) stops the run right after `deliver_task` is accepted, with
   * nothing more said by design: what was handed in is in the call itself. Reported as empty, the
   * approval resume loop took the finished turn for a failure and ran the rest of the conversation
   * again, handing the same card in on every try.
   */
  if (
    replyText.length === 0 &&
    !handedInDuring(evidence.conversation ?? evidence.added, evidence.handedIn)
  )
    return { kind: "empty" };
  return {
    kind: "completed",
    replyText,
    components: drawnComponents(evidence.added, evidence.componentNames),
  };
}

/**
 * A turn that finished and said nothing. A failure for a turn somebody is waiting to read, which is
 * every turn but one: a check-in that read what it was asked to and found nothing new often ends
 * without a closing line, and for it silence is the answer. Its own class so that caller can tell
 * this apart by type; everyone else meets it as the error it always was, word for word.
 *
 * Never raised for a turn that made a hand-in its host accepts (`handedIn`) and then stopped: that
 * turn completed, with an empty reply.
 */
/**
 * The tools a turn that failed had asked for first, keyed by the error it failed with.
 *
 * A failure before any tool was asked for did nothing anywhere, so its work can be done again from
 * the start; after one, doing it again may do that thing twice. Read with {@link askedForAToolBefore}
 * and {@link toolsAskedBefore}.
 */
const toolsBeforeFailure = new WeakMap<object, readonly AskedTool[]>();
/** The run a turn that failed was, by the error it failed with. */
const runBeforeFailure = new WeakMap<object, string>();

/** The run that ended in `error`: none for an error no turn recorded, as of one that never ran. */
export function runThatFailed(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? runBeforeFailure.get(error)
    : undefined;
}

/** A tool a turn asked for, and what it answered: no `result` for one that never did. */
export type AskedTool = { name: string; result?: string };

/** Which tools the turn that failed with `error` had asked for: none for an error no turn recorded. */
export function toolsAskedBefore(error: unknown): readonly AskedTool[] {
  return typeof error === "object" && error !== null
    ? (toolsBeforeFailure.get(error) ?? [])
    : [];
}

/** The tools asked for in these messages, in order. A result whose call is not among them has no name. */
function toolsAskedIn(messages: readonly Message[]): AskedTool[] {
  const asked = new Map<string, AskedTool>();
  for (const message of messages) {
    if (message.role === "assistant")
      for (const call of message.toolCalls ?? [])
        asked.set(call.id, { name: call.function.name });
    if (message.role === "tool")
      asked.set(message.toolCallId, {
        name: asked.get(message.toolCallId)?.name ?? "",
        result:
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content),
      });
  }
  return [...asked.values()];
}

/**
 * Whether the turn that failed with `error` had asked for a tool before it did: `undefined` for an
 * error no turn recorded, which a caller treats as "it may have".
 */
export function askedForAToolBefore(error: unknown): boolean | undefined {
  const tools =
    typeof error === "object" && error !== null
      ? toolsBeforeFailure.get(error)
      : undefined;
  return tools && tools.length > 0;
}

export class EmptyTurnError extends Error {
  constructor() {
    super("The turn finished without saying anything.");
    this.name = "EmptyTurnError";
  }
}

/**
 * The outcome as the caller receives it: a reply, or the error that names what happened.
 *
 * For a lost lock and a deadline, `stopped` is awaited first — the reference's own order
 * (`channel-manager.mjs:311-313`) — so a stop this turn itself requested has actually settled before
 * it is reported on, not just been requested.
 */
async function conclude(
  outcome: TurnOutcome,
  stopped: Promise<unknown> | undefined,
  turnTimeoutMs: number,
): Promise<{ replyText: string; components?: DrawnComponent[] }> {
  switch (outcome.kind) {
    case "failed":
      throw outcome.error;
    case "lockLost":
      await stopped;
      throw outcome.error;
    case "timedOut":
      await stopped;
      throw new Error(routineTimeoutMessage(Math.round(turnTimeoutMs / 1000)));
    case "suspended":
      throw outcome.suspension;
    case "interrupted":
      throw new Error(
        "The turn stopped to ask a question, and a routine has nobody to ask.",
      );
    case "empty":
      throw new EmptyTurnError();
    case "completed":
      return outcome.components.length > 0
        ? { replyText: outcome.replyText, components: outcome.components }
        : { replyText: outcome.replyText };
  }
}

export function createTurnRunner(options: {
  intelligence: IntelligenceLike;
  runner: RunnerLike;
  /** Checked before anything else; see `serverTurnAdmission` in agents/turn-admission.ts. */
  admission: TurnAdmission;
  /** The owner's coworkers, resolved as the owner. Built per turn, keyed by registry id. */
  buildAgentFor: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    /** The conversation the turn runs in, for a Bot built differently there (a chat app group's). */
    threadId?: string;
  }) => Promise<AbstractAgent>;
  toolsForTurn?: (input: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    threadId: string;
    runId: string;
  }) => Promise<HeadlessTool[]>;
  /**
   * The governed gallery, so a turn with no browser can still answer with a chart. Offered and
   * decided exactly as the browser would for this Bot. Absent, nothing is offered and nothing is
   * reported as drawn.
   */
  components?: ComponentCatalog;
  /** How long one headless turn may take before it is stopped. */
  turnTimeoutMs?: number;
  /** Whether the run ends itself when its time is up (an external employee's work): then this clock does not. */
  timedByItself?: (runId: string) => boolean;
  /** How many rounds of headless tool calls it may take (`TURN_LIMITS.toolSegments` when not said). */
  maxToolSegments?: number;
  /**
   * The limits of a turn whose Bot holds computer tools (`toolsForTurn` answered some): it writes files,
   * installs, converts, and a model that is slow to answer spends the light turn's few minutes before
   * the first file is done. A turn with none keeps `turnTimeoutMs` and `maxToolSegments`.
   */
  workLimits?: { turnTimeoutMs: number; maxToolSegments: number };
  lockTtlSeconds?: number;
  heartbeatMs?: number;
  /** See `TURN_LIMITS.abortGraceMs`; injectable so a test need not wait five real seconds. */
  abortGraceMs?: number;
  /**
   * How long `observeTurn` may keep the stream open after a stopped turn's agent is aborted: it still
   * has the turn's last events to send (the files the turn left), and giving up on the stop before it is
   * done would report a turn that did stop as one that could not be stopped, release its lock early and
   * leave those events unheard. Added to `abortGraceMs`.
   */
  observeGraceMs?: number;
  /** Reads the model a streamed event names; the first one named is what `answered` is told. */
  modelNamedIn?: ModelObserver;
  /** What the host does with a turn that answered, beyond handing back the reply. */
  answered?: TurnAnswered;
  /** Wraps the whole turn, for the host's own per-turn context (whose board card it is). */
  scope?: TurnScope;
  /**
   * Whether a tool result is the turn's hand-in (for the server, an accepted `deliver_task`). A turn
   * that made one and then said nothing completed with an empty reply: it answered by handing in,
   * and the agent may well have been stopped right after on purpose. Nor is one called off after it
   * reported as cancelled: it answered, with what it had said by then. Absent, a turn that said nothing
   * is always {@link EmptyTurnError}.
   */
  handedIn?: (toolName: string, result: string) => boolean;
  /** Absent, a carried-on turn is told nothing of what happened since it stopped. */
  sinceTheStop?: SinceTheStop;
  /**
   * Looks at the whole stream of a turn that runs tools between the model's steps. The model's steps
   * are separate runs of the agent and the tools run between them, outside any one step's stream, so
   * whatever must see the turn as one (the files it left on the Bot's computer) is given the stream
   * of all of it, ending with the turn's own `RUN_FINISHED`.
   */
  observeTurn?: (
    stream: Observable<BaseEvent>,
    turn: { runId: string; threadId: string; agentId: string },
  ) => Observable<BaseEvent>;
}): TurnRunner {
  const {
    intelligence,
    runner,
    admission,
    buildAgentFor,
    toolsForTurn,
    sinceTheStop,
    components,
    turnTimeoutMs: lightTurnTimeoutMs = TURN_LIMITS.turnTimeoutMs,
    maxToolSegments: lightMaxToolSegments = TURN_LIMITS.toolSegments,
    workLimits,
    lockTtlSeconds = TURN_LIMITS.lockTtlSeconds,
    heartbeatMs = TURN_LIMITS.heartbeatMs,
    abortGraceMs = TURN_LIMITS.abortGraceMs,
    observeGraceMs = 0,
    modelNamedIn,
    answered,
    scope,
    observeTurn,
    handedIn,
    timedByItself,
  } = options;

  /*
   * The turn itself. The wrapper at the bottom of this function hands it to the host's `scope`.
   */
  const startTurn = async (
    hostTurn: Parameters<TurnRunner>[0],
  ): ReturnType<TurnRunner> => {
    let {
      ownerUserId,
      routineId,
      agentId,
      threadId,
      instruction,
      initiator: suppliedInitiator,
      continuation,
      signal,
      userMessage,
      runId: suppliedRunId,
      depth,
      onText,
      onStarted,
      onCustom,
      onToolCall,
      onReasoning,
      skill,
    } = hostTurn;
    const { runRef, tenantId } = hostTurn;
    if (signal?.aborted) throw new Error("The headless turn was cancelled.");
    // A paused Bot or a refused capability throws here; a pause mid-turn aborts the returned signal.
    signal = await admission({
      ownerUserId,
      agentId,
      threadId,
      ...(suppliedRunId ? { runId: suppliedRunId } : {}),
      signal,
    });
    if (continuation && continuation.snapshot.threadId !== threadId)
      throw new Error(
        "The interrupted conversation does not match this thread.",
      );
    const initiator = suppliedInitiator ?? {
      kind: "routine" as const,
      id: routineId,
    };
    /*
     * One id for this turn, minted once.
     *
     * The same value goes to the lock acquire, to every renew, to `runner.stop`, and to the cleanup.
     * `ɵacquireThreadLock` does echo back a canonical `threadId` and `runId` — and the Channels path
     * adopts them, because a Slack thread id is not a platform one — but ours already IS the canonical
     * pair: the thread was just created through `getOrCreateThread` below, and the run id is minted
     * here and nowhere else. Re-minting or re-reading it is how a renew keeps a different lock alive
     * than the one the cleanup releases.
     */
    const runId = suppliedRunId ?? crypto.randomUUID();
    if (!runId.trim())
      throw new Error("The headless turn needs a non-empty run id.");

    /*
     * THE ONE ADDITION over `runCanonicalChannelAgent`.
     *
     * A routine may be the very first thing to touch this (person, channel) thread. In the browser
     * path the thread is created by the first message anybody sends; here there is no browser, and
     * every call below — history, the lock, the run — is about a thread the platform has never heard
     * of. `getOrCreateThread` is public API, idempotent, and already handles the 409 create-race
     * (`client.d.mts:603-621`), so it is safe on the thousandth firing as well as the first.
     */
    await intelligence.getOrCreateThread({
      threadId,
      userId: ownerUserId,
      agentId,
    });

    /*
     * History, seeded by us because nobody else will.
     *
     * The browser path takes history from the request body (`handle-run.mjs:44`) and the Channels path
     * loads its own; a headless turn has neither, so a routine that did not do this would ask its Bot
     * the same question every night with no memory of the last answer. `historyOrEmpty` is the
     * 404-on-a-fresh-thread case: `getOrCreateThread` above makes that rare, not impossible, since a
     * concurrent delete is still a thing that can happen between the two calls.
     *
     * And sanitized on the way in — see {@link sanitizeSeededHistory}, which is the difference
     * between a routine that survives one interrupted chat turn and one that never fires again.
     */
    const history = await historyOrEmpty(
      () => intelligence.getThreadMessages({ threadId, userId: ownerUserId }),
      { messages: [] as ThreadHistoryMessage[] },
    );

    /*
     * 接着说的那一轮读的是停下时的那一份，别的轮次读存着的对话。里面没有结果的那几步，先问问服务器知不知道：
     * 批准了、做成了，结果却没进对话的，照真的说；还没做完的，叫员工别重复。正接着的这一步自己带着结果。
     */
    const stored = history.messages.map(toAgentMessage);
    const stepAnswers = (calls: readonly string[]) =>
      intelligence.stepAnswers?.({ threadId, userId: ownerUserId, calls });
    const known = continuation
      ? withStoredSteps(continuation.snapshot, stored)
      : stored;
    const recalled = await withStepAnswers(
      known,
      continuation?.snapshot.toolCallId,
      stepAnswers,
    );
    const stop = continuation && firstStop(continuation.snapshot);
    const later =
      stop && sinceTheStop
        ? storedSince({ messages: known, toolCallId: stop }, stored)
        : [];
    const told =
      continuation && later.length > 0
        ? sinceTheStop?.({
            since: await withStepAnswers(later, undefined, stepAnswers),
            stored,
            stoppedAt: continuation.snapshot.toolName,
          })
        : undefined;
    const since = told && {
      description: `${SINCE_THE_STOP} (${stop})`,
      value: told,
    };
    const seeded = continuation ? [] : sanitizeSeededHistory(recalled);
    /*
     * This turn's own message — and the ONLY message that is framed. See {@link frameFiring} for the
     * firing it did nothing on. The seeded history above is untouched, which is what keeps a previous
     * firing's framed message (it persisted, so it is back here as history) from being framed twice.
     */
    const turn =
      userMessage ??
      ({
        id: hostTurn.turnMessageId ?? crypto.randomUUID(),
        role: "user",
        content: frameFiring(instruction),
      } as Message);
    const { messages, persistedInputMessages } = turnMessages({
      seeded,
      historicIds: new Set(history.messages.map((message) => message.id)),
      turn,
      ...(continuation
        ? {
            continuation: {
              ...continuation,
              snapshot: { ...continuation.snapshot, messages: recalled },
            },
          }
        : {}),
    });

    /*
     * The Bot, resolved as its owner, and pointed at this thread.
     *
     * `threadId` and the messages are assigned ON THE AGENT because that is where the runner reads
     * them from: it calls `agent.runAgent(input, …)` (`intelligence.mjs:309`) and `runAgent` rebuilds
     * its own `RunAgentInput` from `this.threadId`, `this.messages` and `this.state` through
     * `prepareRunAgentInput`, taking only `runId`, `tools`, `context` and `forwardedProps` from what
     * is passed. So an input object alone would run the right id against an empty conversation.
     *
     * `agent.run` is never called from here. The runner owns the run: it is what stamps canonical
     * ownership on every event and pushes them to the gateway, which is the whole reason this file
     * exists rather than a bare `runAgent`.
     */
    const agent = await buildAgentFor({
      ownerUserId,
      agentId,
      initiator,
      ...(depth ? { depth } : {}),
      threadId,
    });
    agent.threadId = threadId;
    agent.setMessages(messages);
    if (continuation) agent.setState(continuation.snapshot.state);
    const stoppedAgent = stopSignal(agent);
    /** Whether the deadline stopped this turn. See `settle`. */
    let stopped = false;
    /*
     * Stopped by somebody, or because this turn may not go on: what a tool waiting for a person hears. Not
     * the turn's own deadline: it hears of that through `forPerson`, puts the wait on record and ends the
     * turn there, and the turn is carried on when they answer.
     */
    const calledOff = new AbortController();
    stoppedAgent.addEventListener(
      "abort",
      () => {
        if (!stopped) calledOff.abort();
      },
      { once: true },
    );
    const timeUp = new AbortController();
    /** How many calls are only waiting for a person right now. */
    let asking = 0;
    const forPerson: ForPerson = async (wait) => {
      asking += 1;
      try {
        return await wait(timeUp.signal);
      } finally {
        asking -= 1;
      }
    };
    const computerTools =
      (await toolsForTurn?.({
        ownerUserId,
        agentId,
        initiator,
        threadId,
        runId,
      })) ?? [];
    const { turnTimeoutMs, maxToolSegments } =
      workLimits && computerTools.length > 0
        ? workLimits
        : {
            turnTimeoutMs: lightTurnTimeoutMs,
            maxToolSegments: lightMaxToolSegments,
          };
    const headlessTools = [
      ...computerTools,
      ...((await components?.toolsForTurn({
        agentId,
        ownerUserId,
        initiator,
      })) ?? []),
    ];
    if (headlessTools.length > 0) {
      // First added is outermost, so this sees the stream of every segment the middleware below runs.
      if (observeTurn)
        agent.use((request, next) =>
          observeTurn(next.run(request), { runId, threadId, agentId }),
        );
      agent.use(
        new HeadlessToolsMiddleware(headlessTools, initiator, {
          maxSegments: maxToolSegments,
          stopped: stoppedAgent,
          calledOff: calledOff.signal,
          forPerson,
        }),
      );
    }
    if (signal?.aborted) throw new Error("The headless turn was cancelled.");

    const input = turnInput({
      threadId,
      runId,
      messages,
      state: agent.state,
      tools: headlessTools,
      ...(continuation ? { continuation } : {}),
      ...(since ? { since } : {}),
      ...(skill ? { skill } : {}),
    });

    /*
     * The reply is recovered by diffing the agent, because the runner throws away what `runAgent`
     * returns (`intelligence.mjs:309` awaits it and discards the `RunAgentResult`), so `newMessages`
     * is unreachable from out here. This is the before-picture.
     */
    const before = new Set(agent.messages.map((message) => message.id));
    const chunks: string[] = [];
    const spoken = agent.subscribe({
      onTextMessageEndEvent: ({ textMessageBuffer }) => {
        if (textMessageBuffer.length > 0) chunks.push(textMessageBuffer);
      },
      // The buffer is the message before this delta, so the delta is appended to report it.
      ...(onText
        ? {
            onTextMessageContentEvent: ({
              event,
              textMessageBuffer,
            }: {
              event: { delta: string };
              textMessageBuffer: string;
            }) => {
              onText(
                [...chunks, `${textMessageBuffer}${event.delta}`].join("\n\n"),
              );
            },
          }
        : {}),
      ...(onCustom
        ? {
            onCustomEvent: ({
              event,
            }: {
              event: { name: string; value: unknown };
            }) => {
              onCustom({ name: event.name, value: event.value });
            },
          }
        : {}),
      ...(onReasoning ? { onEvent: thinkingOf(onReasoning) } : {}),
      ...(onToolCall
        ? {
            onToolCallEndEvent: ({
              toolCallName,
              toolCallArgs,
            }: {
              toolCallName: string;
              toolCallArgs: Record<string, unknown>;
            }) => {
              onToolCall({ name: toolCallName, args: toolCallArgs });
            },
          }
        : {}),
    });

    let deadline: ReturnType<typeof setTimeout> | undefined;
    let backstop: ReturnType<typeof setTimeout> | undefined;
    let heartbeatError: unknown;
    let waiting: HeadlessToolSuspension | undefined;
    /** The first model the stream named — what a remote Bot, which chooses its own, is recorded as. */
    let observedModel: string | undefined;
    /** Set when the run's promise rejected, so it can be reported after the lock is released. */
    let failed: { error: unknown } | undefined;
    /**
     * `stopCanonicalRun`'s shape (`channel-manager.mjs:222-229`): one promise for the whole turn,
     * not one per caller. Both the heartbeat-reject path and the deadline path call `stopTurn`, and
     * without the `??=` each would issue its own `runner.stop`, which is two stops racing each other
     * for one run id. The seam note above about the acquire echo applies here too: if this file ever
     * adopts the acquired `threadId`/`runId` instead of minting its own, it must guard the echo the
     * way `run.mjs:94` does — `lock.threadId || threadId` — before trusting it, not use it bare.
     */
    let stopPromise: Promise<boolean | undefined> | undefined;
    let cancelTurn: (() => void) | undefined;
    const calledOffError = new Error("The headless turn was cancelled.");
    /** The run has closed its stream, however it ended. */
    let closed: Promise<unknown> | undefined;

    /** Stop this exact run, both ends: the agent's own abort and the runner's stop flag. */
    const stopTurn = () => {
      try {
        agent.abortRun();
      } catch {
        // An agent that cannot be aborted must not stop us telling the runner to give up. The
        // reason it refused is not actionable here and `runner.stop` is the half that matters:
        // it sets `stopRequested`, which is what makes `finalizeRunEvents` close the run as
        // stopped rather than leaving it open for ever on the platform.
      }
      stopPromise ??= runner.stop({ threadId, runId }).catch(() => undefined);
    };

    const lease = await takeLease({
      intelligence,
      threadId,
      runId,
      userId: ownerUserId,
      agentId,
      ttlSeconds: lockTtlSeconds,
      heartbeatMs,
      /*
       * A lock we no longer hold means somebody else is in this thread — the person, most likely,
       * having just typed something. Continuing would write this turn's events into their run, so
       * the turn is stopped and the failure is raised rather than recovered.
       */
      onLost: (error) => {
        heartbeatError = error;
        stopTurn();
      },
    });

    try {
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelTurn = () => {
          stopTurn();
          reject(calledOffError);
        };
        signal?.addEventListener("abort", cancelTurn, { once: true });
        if (signal?.aborted) cancelTurn();
      });
      const completed = new Promise<void>((resolve, reject) => {
        let terminal: Error | undefined;
        let began = false;
        runner
          .run({
            threadId,
            agent,
            input,
            persistedInputMessages,
          })
          .subscribe({
            /*
             * RUN_ERROR THROUGH `next` IS TERMINAL. The Intelligence runner reports a failed run by
             * emitting RUN_ERROR and then COMPLETING the observable (`intelligence.mjs:317-340`) —
             * `error` is only for a socket or durability failure. A RUN_ERROR not caught here would
             * therefore arrive as a successful completion, and the turn would look like a Bot that
             * answered with nothing.
             */
            next: (event) => {
              if (!began) {
                began = true;
                onStarted?.();
              }
              // Snapshots are skipped: they restate the whole conversation, and a model is named in an
              // event of its own, not in the history.
              if (
                modelNamedIn &&
                !observedModel &&
                event.type !== EventType.MESSAGES_SNAPSHOT &&
                event.type !== EventType.STATE_SNAPSHOT
              )
                observedModel = modelNamedIn(event);
              if (
                event.type === EventType.CUSTOM &&
                isHeadlessWaitingEvent(event.name)
              ) {
                const value = event.value as HeadlessWaiting & {
                  message?: string;
                };
                waiting = new HeadlessToolSuspension(
                  value.message ?? "The turn is waiting for human input.",
                  value,
                );
              }
              if (event.type !== EventType.RUN_ERROR || terminal) return;
              const message =
                "message" in event && typeof event.message === "string"
                  ? event.message
                  : "The routine's turn failed.";
              // Stopped from this end, a Bot that holds tools ends this way. Not a failure to try again:
              // the host says in `answered` that it did not finish.
              if (answered && stoppedAgent.aborted && onlyEndedEarly(event))
                return;
              terminal = new Error(message);
              terminal.name = "RoutineTurnRunError";
              // The sender's code, so a reader can tell whose refusal this was (`wire-codes.ts`).
              if ("code" in event && typeof event.code === "string")
                Object.assign(terminal, { code: event.code });
            },
            error: reject,
            complete: () => {
              if (terminal) reject(terminal);
              else resolve();
            },
          });
      });

      const timeout = new Promise<never>((_resolve, reject) => {
        const stopAfter = (ms: number) => {
          deadline = setTimeout(() => {
            if (timedByItself?.(runId)) return;
            // Only waiting for a person: that is put on record, and the turn ends by itself.
            if (asking > 0 && !timeUp.signal.aborted) {
              timeUp.abort();
              stopAfter(abortGraceMs);
              return;
            }
            stopped = true;
            stopTurn();
            giveUp();
          }, ms);
          deadline.unref?.();
        };
        const giveUp = () => {
          backstop = setTimeout(
            () => {
              reject(
                new Error(
                  `The routine's turn did not finish within ${Math.round(turnTimeoutMs / 1000)}s and could not be stopped.`,
                ),
              );
            },
            abortGraceMs + (observeTurn ? observeGraceMs : 0),
          );
          backstop.unref?.();
        };
        stopAfter(turnTimeoutMs);
      });

      closed = completed.catch(() => undefined);
      await Promise.race([completed, timeout, cancelled]);
    } catch (error) {
      failed = { error };
      /*
       * Called off with its hand-in accepted: what it was asked for is done, and only a closing word is
       * missing. Reported as cancelled, it would be done a second time. The host says in `answered` whether
       * that stands, once the run has closed.
       */
      if (
        error === calledOffError &&
        handedInDuring(agent.messages, handedIn)
      ) {
        let late: ReturnType<typeof setTimeout> | undefined;
        failed = await Promise.race([
          closed?.then(() => undefined),
          new Promise<{ error: unknown }>((resolve) => {
            late = setTimeout(
              () => resolve({ error }),
              // What it left on the computer is listed after the stop, as in `giveUp`.
              abortGraceMs + (observeTurn ? observeGraceMs : 0),
            );
          }),
        ]);
        clearTimeout(late);
      }
    } finally {
      /*
       * THE SINGLE MOST IMPORTANT LINES IN THIS FILE, on every exit path — success, a thrown run, the
       * deadline, a failed heartbeat.
       *
       * While this lock is held, the person's next browser message is refused with 409 "Thread lock
       * denied" (`run.mjs:85-92`) for the whole TTL. A routine that fails quietly and leaks its lock
       * does not just fail: it locks somebody out of their own conversation, at three in the morning,
       * for a reason no screen explains. `release` never rejects, because a cleanup that cannot be
       * reached must not replace the real failure with a second one — the TTL is the backstop for
       * that case.
       */
      lease.stopHeartbeat();
      if (cancelTurn) signal?.removeEventListener("abort", cancelTurn);
      if (signal?.aborted) await stopPromise;
      if (deadline !== undefined) clearTimeout(deadline);
      if (backstop !== undefined) clearTimeout(backstop);
      spoken.unsubscribe();
      await lease.release();
    }

    // Decided and reported only now, after the lock is released, on every path.
    const added = agent.messages.filter((message) => !before.has(message.id));
    const outcome = settle({
      ...(failed ? { failed } : {}),
      heartbeatError,
      stopped,
      ...(waiting ? { waiting } : {}),
      added,
      chunks,
      pendingInterrupts: agent.pendingInterrupts,
      componentNames: components?.names ?? new Set(),
      ...(handedIn ? { handedIn, conversation: [...agent.messages] } : {}),
    });
    const asked = toolsAskedIn(added);
    const reply = await conclude(outcome, stopPromise, turnTimeoutMs).catch(
      (error: unknown) => {
        if (typeof error === "object" && error !== null)
          runBeforeFailure.set(error, runId);
        // One that ended without a word or ran out of time is only recorded for having asked.
        if (
          typeof error === "object" &&
          error !== null &&
          (asked.length > 0 || outcome.kind === "failed")
        )
          toolsBeforeFailure.set(error, asked);
        throw error;
      },
    );
    /*
     * Only here, once the turn has answered: a refused, failed or waiting turn did not finish on any
     * model and handed nothing over, so the host hears of none of them.
     */
    if (!answered) return reply;
    const {
      attachments,
      stopped: short,
      inTime,
    } = await answered({
      ownerUserId,
      agentId,
      threadId,
      runId,
      ...(runRef ? { runRef } : {}),
      ...(tenantId ? { tenantId } : {}),
      ...(observedModel ? { observedModel } : {}),
      added,
    });
    return {
      ...reply,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(short ? { stopped: true as const } : {}),
      ...(inTime ? { inTime } : {}),
    };
  };

  /*
   * Set for the whole turn rather than around `runner.run` alone: the observable is lazy, and whatever
   * the host keys on the turn (a board card, for one) is opened when the turn subscribes to it, not
   * when it is built.
   */
  return scope ? (input) => scope(input, () => startTurn(input)) : startTurn;
}

/**
 * The run's thinking, a piece at a time: the text of each reasoning message and, when both its start
 * and its end carry a moment, how long it took. Given to `agent.subscribe` as `onEvent`.
 */
function thinkingOf(
  onReasoning: (reasoning: { text: string; ms?: number }) => void,
): (params: { event: unknown }) => void {
  const open = new Map<string, { text: string; start?: number }>();
  return ({ event }) => {
    const record = event as {
      type?: unknown;
      messageId?: unknown;
      delta?: unknown;
      timestamp?: unknown;
    };
    if (typeof record.messageId !== "string") return;
    const moment =
      typeof record.timestamp === "number" && Number.isFinite(record.timestamp)
        ? record.timestamp
        : undefined;
    switch (record.type) {
      case "REASONING_MESSAGE_START":
        open.set(record.messageId, {
          text: "",
          ...(moment === undefined ? {} : { start: moment }),
        });
        return;
      case "REASONING_MESSAGE_CONTENT": {
        const piece = open.get(record.messageId);
        if (piece && typeof record.delta === "string")
          piece.text += record.delta;
        return;
      }
      case "REASONING_MESSAGE_END": {
        const piece = open.get(record.messageId);
        open.delete(record.messageId);
        if (!piece?.text.trim()) return;
        const ms =
          piece.start !== undefined &&
          moment !== undefined &&
          moment >= piece.start
            ? moment - piece.start
            : undefined;
        onReasoning({ text: piece.text, ...(ms === undefined ? {} : { ms }) });
        return;
      }
      default:
        return;
    }
  };
}
