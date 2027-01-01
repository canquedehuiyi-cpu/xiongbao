/**
 * 从一轮的事件流里认「交付被接受」，以及「交付被接受之后才出现的运行错误」。
 *
 * 口径同 `delivery-end.ts` 的 `acceptedDelivery`：工具名从 TOOL_CALL_START / TOOL_CALL_CHUNK 认，按 toolCallId
 * 和 TOOL_CALL_RESULT 配对；答复是 `delivered: true` 才算。被挡回、被拒、读不懂的都不算。
 * 服务器判这一轮成败（`threads/postgres-runner.ts`）和复盘（`learning/retrospect.ts`）都用这一处。
 */
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { SUBAGENT_TOOL } from "@xiongbao/shared/subagent";
import type { AskedTool } from "@xiongbao/toolkit/run-turn";
import { askedPerson } from "../agents/ask-end";
import { answerFailed } from "../learning/tool-outcome";
import { COMPACTION_SUMMARY_CONTEXT } from "../threads/context-usage";
import { acceptedDelivery } from "./delivery-end";
import { resultOf, whereWorkBegan } from "./work-began";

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

/**
 * 和停下来等他的那一步同一口气叫的，一般还没有轮到。子代理不排队：一叫就开始做了，只是答复没等到（`agents/subagent.ts`）。
 */
export const startsAtOnce = (tool: string): boolean => tool === SUBAGENT_TOOL;

/**
 * 请本人来以前叫过的工具：接着做的一轮带着整段对话，停下以前做过什么都在里面。只要这件活的（`work-began.ts`）；
 * `ever` 要整段对话的，别的活也在内。
 */
export function askedBeforeWait(
  messages: readonly Message[],
  context: RunAgentInput["context"] = [],
  ever = false,
): AskedTool[] {
  const from = ever ? 0 : whereWorkBegan(messages);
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
  const last = messages.findLast(({ role }) => role === "assistant");
  if (last?.role === "assistant")
    for (const { id, function: tool } of last.toolCalls ?? [])
      if (asked.get(id)?.result === undefined && !startsAtOnce(tool.name))
        asked.delete(id);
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

/** 这一轮有没有把一个问题送到人那里（`ask_person`），不管问完又做了什么。 */
export const ownQuestionPut = (events: readonly BaseEvent[]): boolean =>
  resultIndexes(events, askedPerson).length > 0;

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

/** 这一轮正等着本人到电脑前或登录网站：请他来的那个工具还没有答复。 */
export function waitsAtComputer(events: readonly BaseEvent[]): boolean {
  const open = new Set<string>();
  for (const event of events as readonly ToolEvent[]) {
    if (!event.toolCallId) continue;
    if (ASKS_PERSON_OVER.has(event.toolCallName ?? ""))
      open.add(event.toolCallId);
    if (event.type === EventType.TOOL_CALL_RESULT)
      open.delete(event.toolCallId);
  }
  return open.size > 0;
}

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
