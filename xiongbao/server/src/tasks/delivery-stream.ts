/**
 * 从一轮的事件流里认「交付被接受」，以及「交付被接受之后才出现的运行错误」。
 *
 * 口径同 `delivery-end.ts` 的 `acceptedDelivery`：工具名从 TOOL_CALL_START / TOOL_CALL_CHUNK 认，按 toolCallId
 * 和 TOOL_CALL_RESULT 配对；答复是 `delivered: true` 才算。被挡回、被拒、读不懂的都不算。
 * 服务器判这一轮成败（`threads/postgres-runner.ts`）和复盘（`learning/retrospect.ts`）都用这一处。
 */
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { readFiring } from "@xiongbao/shared/routine-firing";
import { REPLY_TO_GO_ON } from "@xiongbao/shared/turn-notices";
import type { AskedTool } from "@xiongbao/toolkit/run-turn";
import { askedPerson } from "../agents/ask-end";
import { textOf } from "../agents/message-text";
import { answerFailed } from "../learning/tool-outcome";
import { COMPACTION_SUMMARY_CONTEXT } from "../threads/context-usage";
import { acceptedDelivery } from "./delivery-end";

type ToolEvent = BaseEvent & {
  toolCallId?: string;
  toolCallName?: string;
  content?: unknown;
};

/** 这样的工具答复在事件里的下标，照先后。 */
function resultIndexes(
  events: readonly BaseEvent[],
  wanted: (toolName: string, result: string) => boolean,
): number[] {
  const found: number[] = [];
  const names = new Map<string, string>();
  for (let index = 0; index < events.length; index++) {
    const event = events[index] as ToolEvent;
    if (!event.toolCallId) continue;
    if (
      (event.type === EventType.TOOL_CALL_START ||
        event.type === EventType.TOOL_CALL_CHUNK) &&
      event.toolCallName
    )
      names.set(event.toolCallId, event.toolCallName);
    if (
      event.type === EventType.TOOL_CALL_RESULT &&
      typeof event.content === "string" &&
      wanted(names.get(event.toolCallId) ?? "", event.content)
    )
      found.push(index);
  }
  return found;
}

/** 这一轮叫过的每个工具，和它答了什么；没答的没有 `result`。出了错的一轮，走到哪了照它判断（`acted.ts` 的 `gotTo`）。 */
export function toolsAsked(events: readonly BaseEvent[]): AskedTool[] {
  const asked = new Map<string, AskedTool>();
  for (const event of events as readonly ToolEvent[]) {
    const { toolCallId: id, toolCallName: name, content } = event;
    if (!id) continue;
    const call = asked.get(id) ?? { name: "" };
    if (name) call.name = name;
    if (event.type === EventType.TOOL_CALL_RESULT)
      call.result =
        typeof content === "string" ? content : JSON.stringify(content);
    asked.set(id, call);
  }
  return [...asked.values()];
}

/** 对话前面那一段压缩成了摘要，叫过哪些工具看不见了。哪里都不认识它，所以按可能动过手算（`acted.ts`）。 */
export const SUMMARISED_AWAY = "(summarised away)";

/** 服务器为一张卡叫起的一轮，和本人在卡上回的话（`card-turns.ts`）：还是那件活。 */
const SAME_CARD = /^(?:task-nudge|card-user):/;

/** 到点由服务器交代的（定时任务、自动任务、心跳、主动巡检）：每次的话都一样，每次都是新的一件。 */
const byTheClock = (message: Message, words: string): boolean =>
  readFiring(words) !== null || /^(?:heartbeat|check-in):/.test(message.id);

/** 叫员工接着上一轮做的话：「继续」按钮发的就是这两个字（`app/src/lib/channels/step-limit.ts`），自己打的也这样开头。 */
const GO_ON =
  /^(?:请|麻烦你?|你|那就?|好的?[，,]?)*(?:继续|接着|重试|再试|再来|重新)|^(?:go on|continue|retry|try again)\b/i;

/** 一句短短的答应：答的是员工刚才说的事，自己不交代什么。 */
const AGREES =
  /^(?:可以|好|行|嗯|对|是|没(?:问题|错)|确认|同意|就这(?:样|么)|(?:都|全)?发吧|ok(?:ay)?\b|yes\b|sure\b)/i;
const AGREES_CHARS = 12;

/** 员工话里在问本人：带着问号，或者说要等他定。「需要的话告诉我」这种客套不算。 */
const ASKS_BACK =
  /？|\?(?=\s|$)|(?:等|请)(?:你|您)(?:来|先)?(?:确认|决定|定|选|回|告诉)/;

/**
 * 这件活从哪一句开始交代：那句话在对话里的下标。
 *
 * 只有新交代的一件活才从头算。下面这些都不是新交代的，再往前看：员工问了一句（用工具问的、话里问的）、本人答的那句，和
 * 一句短短的「可以」；催办和卡上的话；上一轮没说完就断了，或者服务器替它收了尾（重启、到点、次数用完），再说一句；
 * 「继续」「再试一次」，和同样的话再发一遍。分不清的多算一段：说成动过手，顶多请本人多看一眼。
 */
export function whereWorkBegan(messages: readonly Message[]): number {
  let from = 0;
  /** 上一段说完了：最后是员工的一段话，不是工具。 */
  let finished = false;
  /** 员工在等他答：用工具问的，或者最后那段话里问的。 */
  let questioned = false;
  let asking = false;
  const names = new Map<string, string>();
  /** 本人为这件活说过的话。 */
  let said = new Set<string>();
  messages.forEach((message, at) => {
    if (message.role === "user") {
      const words = textOf(message.content);
      const goesOn =
        !byTheClock(message, words) &&
        (questioned ||
          asking ||
          SAME_CARD.test(message.id) ||
          GO_ON.test(words) ||
          said.has(words) ||
          (words.length <= AGREES_CHARS && AGREES.test(words)));
      if (finished && !goesOn) {
        from = at;
        said = new Set();
      }
      said.add(words);
      finished = questioned = asking = false;
    } else if (message.role === "assistant") {
      const calls = message.toolCalls ?? [];
      const words = textOf(message.content);
      finished = calls.length === 0 && !words.endsWith(REPLY_TO_GO_ON);
      asking = calls.length === 0 && ASKS_BACK.test(words);
      for (const call of calls) names.set(call.id, call.function.name);
    } else if (message.role === "tool") {
      finished = asking = false;
      questioned ||= askedPerson(
        names.get(message.toolCallId) ?? "",
        resultOf(message.content),
      );
    }
  });
  return from;
}

const resultOf = (content: unknown): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** 请本人来以前，为这件活叫过的工具：接着做的一轮带着整段对话，停下以前做过什么都在里面。 */
export function askedBeforeWait(
  messages: readonly Message[],
  context: RunAgentInput["context"] = [],
): AskedTool[] {
  const from = whereWorkBegan(messages);
  const summarised =
    from === 0 &&
    context.some(
      ({ description }) => description === COMPACTION_SUMMARY_CONTEXT,
    );
  const asked = new Map<string, AskedTool>();
  for (const message of messages.slice(from)) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? [])
        asked.set(call.id, { name: call.function.name });
    } else if (message.role === "tool") {
      asked.set(message.toolCallId, {
        name: asked.get(message.toolCallId)?.name ?? "",
        result: resultOf(message.content),
      });
    }
  }
  // 和停下来等的那一步同一口气叫的，没有轮到。
  const last = messages.findLast(({ role }) => role === "assistant");
  if (last?.role === "assistant")
    for (const { id } of last.toolCalls ?? [])
      if (asked.get(id)?.result === undefined) asked.delete(id);
  return [
    ...(summarised ? [{ name: SUMMARISED_AWAY }] : []),
    ...asked.values(),
  ];
}

/** 第一个被接受的 `deliver_task` 答复在事件里的下标；没有是 -1。 */
export const acceptedDeliveryIndex = (events: readonly BaseEvent[]): number =>
  resultIndexes(events, acceptedDelivery)[0] ?? -1;

/** 这一轮自己的事件里有没有一次被接受的 `deliver_task`。 */
export function ownDeliveryAccepted(events: readonly BaseEvent[]): boolean {
  return acceptedDeliveryIndex(events) >= 0;
}

/**
 * 这一轮把一个问题送到了人那里（`ask_person`），之后没有再干活，只等他答。问完又用了工具的，活还没干完。`elsewhere`：别处
 * 运行的员工问完停不停，我们管不到，它又开了口，说的可能是活，也不算；内置员工问完开口，说的就是那个问题。
 */
export function endsOnQuestion(
  events: readonly BaseEvent[],
  elsewhere: boolean,
): boolean {
  const asked = resultIndexes(events, askedPerson).at(-1);
  if (asked === undefined) return false;
  return !events
    .slice(asked + 1)
    .some(
      ({ type }) =>
        type === EventType.TOOL_CALL_START ||
        type === EventType.TOOL_CALL_CHUNK ||
        (elsewhere &&
          (type === EventType.TEXT_MESSAGE_CONTENT ||
            type === EventType.TEXT_MESSAGE_CHUNK)),
    );
}

const ASKS_PERSON_OVER: ReadonlySet<string> = new Set([
  "computer_request_help",
  "computer_request_secret",
  "computer_request_sign_in",
]);

/** 这个工具是不是请本人到电脑前或登录网站。 */
export const asksPersonOver = (tool: string): boolean =>
  ASKS_PERSON_OVER.has(tool);

/** 这一轮里请本人到电脑前或登录网站，他当场来做了。 */
export const personCame = (events: readonly BaseEvent[]): boolean =>
  resultIndexes(
    events,
    (tool, result) => ASKS_PERSON_OVER.has(tool) && !answerFailed(result),
  ).length > 0;

/** 这一轮里做成了的工具，照模型看到的名字。没认出名字的是空的。 */
export function toolsDone(events: readonly BaseEvent[]): ReadonlySet<string> {
  const done = new Set<string>();
  resultIndexes(events, (tool, result) => {
    if (mayHaveWorked(result)) done.add(tool);
    return false;
  });
  return done;
}

/** 这个工具做成了，或者没等到确认：发出去了，对方有没有照做不知道（`outcomeUnknown`）。 */
function mayHaveWorked(result: string): boolean {
  if (!answerFailed(result)) return true;
  try {
    return (
      (JSON.parse(result) as { outcomeUnknown?: unknown } | null)
        ?.outcomeUnknown === true
    );
  } catch {
    return false;
  }
}

/** 模型的输出或工具调用：说明这一轮在错误之后还继续了。 */
const CONTENT_EVENTS: ReadonlySet<string> = new Set([
  EventType.TEXT_MESSAGE_START,
  EventType.TEXT_MESSAGE_CONTENT,
  EventType.TEXT_MESSAGE_END,
  EventType.TEXT_MESSAGE_CHUNK,
  EventType.TOOL_CALL_START,
  EventType.TOOL_CALL_ARGS,
  EventType.TOOL_CALL_END,
  EventType.TOOL_CALL_CHUNK,
  EventType.TOOL_CALL_RESULT,
  EventType.REASONING_START,
  EventType.REASONING_MESSAGE_START,
  EventType.REASONING_MESSAGE_CONTENT,
  EventType.REASONING_MESSAGE_END,
  EventType.REASONING_MESSAGE_CHUNK,
  EventType.REASONING_END,
]);

/**
 * 第一个 `RUN_ERROR` 是不是出现在一次被接受的交付之后、且之后没有再出现模型输出或工具调用：是，这个错误只是
 * 交付已经落地之后收尾时的尾部噪声（收尾段被停掉、或交付后提醒触发的那次模型调用出错）。没有 `RUN_ERROR` 返回
 * false。
 */
export function runErrorAfterDelivery(events: readonly BaseEvent[]): boolean {
  const error = events.findIndex((event) => event.type === EventType.RUN_ERROR);
  if (error < 0) return false;
  const delivered = acceptedDeliveryIndex(events);
  return delivered >= 0 && delivered < error;
}

/**
 * 这一轮算不算失败：有 `RUN_ERROR`，除非它是交付被接受之后的尾部错误且之后这一轮没有再继续
 * （没有新的模型输出或工具调用）。交付之前的错误、被挡回或被拒的交付之后的错误、没有交付的错误、错误之后又继续了的，
 * 都照旧算失败。
 */
export function turnFailedByStream(events: readonly BaseEvent[]): boolean {
  const error = events.findIndex((event) => event.type === EventType.RUN_ERROR);
  if (error < 0) return false;
  if (!runErrorAfterDelivery(events)) return true;
  return events
    .slice(error + 1)
    .some((event) => CONTENT_EVENTS.has(event.type));
}
