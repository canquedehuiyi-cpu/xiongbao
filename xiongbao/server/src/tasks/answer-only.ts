/**
 * 交代的本来就只是要一句答复，员工也答全了：话就是成果，不能因为没有文件、没有改动就记成没做完。
 *
 * 只在一种情形下问（`threads/postgres-runner.ts`）：等本人的那一步他没来、取消了或不批准，员工接着做了一轮，没有交东西，
 * 也没有做过可能改动了什么的事。这时说的是「没登录上」还是答案，从事件里看不出来。
 *
 * 由员工明说，服务器不猜。靠认字去猜「这句话答上了没有」试过几遍，每一遍都把没答上的、答的是别的事的算成做完了。所以
 * 接着做以前告诉它（{@link ANSWER_ASKED}）：要的只是一句答复、也答全了，最后一行才写 {@link ANSWERED_IN_FULL}。这一句得
 * 一字不差，写在最后：「结论：还没查到」也是结论，写了「结论」不等于答全了。没写的照旧按实际结果记没做完，话仍然在对话里；
 * 写了的也只是待查收，由本人看过才算完。
 */
import {
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { uncheckedPhysical } from "./physical-gate";
import { QUESTION, saidSoFar } from "./work-began";

/** 员工写在最后一行的话：三样都得当着本人的面说死，没答全的、还要动手的、要文件的都说不出口。 */
export const ANSWERED_IN_FULL =
  "每一问都答全了，没有要动手的，也没有要交的文件。";

/** 等本人的那一步没成以后，接着做的那一轮听到的话。 */
export const ANSWER_ASKED = `这一轮是接着做：你停下来等本人（批准、到电脑前、登录网站），他没来、取消了、不同意，或者那一步没做成。所以这件活默认记成没做完。只有一种情形例外：对方要的从头到尾只是一句答复，而你没靠那一步也查到了，每一问都答全了。这时回复的最后两行这样写：先单独一行，用「自查：」开头，写你从哪里查到、怎么核对的；再单独一行，一字不差地写「${ANSWERED_IN_FULL}」，后面不要再写别的。只要有一件没查到、只查到一部分或者说不准，或者他还要你动手（点、发、回复、付、改、补货、下单、每天提醒等）、要文件，就不要写这最后一行，别的答上了也不写：直接说没做成、缺什么。`;

const ABOUT = "接着做";

/**
 * 这一轮的说明里有没有 {@link ANSWER_ASKED}：不是对话里的一句话，是给员工的说明。停下来再等本人的一轮，说明跟着记下的东西
 * 一起留着；他后来来了，就得拿掉。
 */
export function withAnswerAsked(
  input: RunAgentInput,
  asked: boolean,
): RunAgentInput {
  const given = input.context ?? [];
  const others = given.filter(({ description }) => description !== ABOUT);
  if (!asked && others.length === given.length) return input;
  return {
    ...input,
    context: asked
      ? [...others, { description: ABOUT, value: ANSWER_ASKED }]
      : others,
  };
}

/** 话里要的是表格、文件这类实物：和 `deliver_task` 只交文字时同一条规矩（`physical-gate.ts`）。 */
const namesFile = (title: string): boolean =>
  uncheckedPhysical({
    items: [{ kind: "note", ref: "" }],
    criteria: null,
    title,
    messages: [],
  });

/** 明明白白地说不：员工问「要做成表格吗？」，这样答的才不算要。 */
const REFUSES =
  /^(?:不用|不要|不需要|不必|没必要|算了|不|no)[了的吧]?(?=$|[\s，,。.！!、；;])/i;

/** 另外要的一句答复，自己就说全了；先答应一声再说的，可能还是前面那件。 */
const LOOKS_UP = /查|看一?看|看一?下|告诉我|问一?问|问一?下|说说|统计/;
const AGREES_FIRST =
  /^(?:可以|好|行|嗯|[对對]|是|需要|当然|[没沒]问题|就这[样么]|那就|ok|yes|sure)[的了吧啊呀嘛]*[\s，,。.！!]/i;
const asksAnew = (words: string): boolean =>
  (QUESTION.test(words) || LOOKS_UP.test(words)) && !AGREES_FIRST.test(words);

/**
 * 交代里要表格、文件的，只说话不算交了。拿不准就当要：说过一次就一直算，连同员工问他要不要、他没有说不的；直到他另外
 * 要了一句答复，或者到点交代的又说了一遍。看多了，最多是答全了的也记没做完，话还在对话里；看漏了，没交的就成了待查收。
 */
function wantsFile(messages: readonly Message[]): boolean {
  let wanted = false;
  for (const { words, answers, piece, fired } of saidSoFar(messages)) {
    if (piece === "new" && (fired || asksAnew(words))) wanted = false;
    wanted ||= namesFile(words) || (!REFUSES.test(words) && namesFile(answers));
  }
  return wanted;
}

/** 员工最后说的那一段话：最后一次用工具以后、分几段说的只看最后一段。前面写过、后来又改口的不算。 */
function lastWordsOf(events: readonly BaseEvent[]): string {
  let said = "";
  let speaking: unknown;
  for (const event of events) {
    const { type, delta, messageId } = event as BaseEvent & {
      delta?: unknown;
      messageId?: unknown;
    };
    if (
      type === EventType.TOOL_CALL_START ||
      type === EventType.TOOL_CALL_CHUNK ||
      type === EventType.TOOL_CALL_RESULT
    )
      said = "";
    else if (
      (type === EventType.TEXT_MESSAGE_CONTENT ||
        type === EventType.TEXT_MESSAGE_CHUNK) &&
      typeof delta === "string"
    ) {
      said = messageId === speaking ? said + delta : delta;
      speaking = messageId;
    }
  }
  return said;
}

/** 模型不是自己说完的：到了长度上限、被拦下、出了岔子（`RUN_FINISHED` 带的 `finishReason`，不是每种员工都带）。 */
const cutShort = (events: readonly BaseEvent[]): boolean =>
  events.some((event) => {
    if (event.type !== EventType.RUN_FINISHED) return false;
    const reason = (event as { metadata?: { finishReason?: unknown } }).metadata
      ?.finishReason;
    return reason != null && reason !== "stop" && reason !== "tool-calls";
  });

/** 去掉加粗。引用（`>`）和代码块的记号留着：引来的、举例的不是它自己说的。 */
const linesOf = (said: string): string[] =>
  said
    .split("\n")
    .map((line) => line.replaceAll("**", "").trim())
    .filter((line) => line !== "");

const withoutStop = (line: string) => line.replace(/[。.！!]+$/, "");

/**
 * 员工把答复当成果交了：话说完了，写了怎么查的，最后一行就是那一句。交代里要实物的，员工写了也不算。
 */
export function answerHandedIn(
  messages: readonly Message[],
  events: readonly BaseEvent[],
): boolean {
  if (cutShort(events)) return false;
  const lines = linesOf(lastWordsOf(events));
  return (
    withoutStop(lines.at(-1) ?? "") === withoutStop(ANSWERED_IN_FULL) &&
    lines.some((line) => /^(?:[-*•]\s*)?自查\s*[：:]\s*\S/.test(line)) &&
    !wantsFile(messages)
  );
}
