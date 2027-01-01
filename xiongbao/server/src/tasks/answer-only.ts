/**
 * 交代的本来就只是要一句答复，员工也答全了：话就是成果，不能因为没有文件、没有改动就记成没做完。
 *
 * 只在一种情形下问（`threads/postgres-runner.ts`）：等本人的那一步他没来、取消了或不批准，员工接着做了一轮，没有交东西，
 * 也没有做过可能改动了什么的事。这时说的是「没登录上」还是答案，从事件里看不出来。
 *
 * 由员工明说，服务器不猜。靠认字去猜「这句话答上了没有」试过几遍，每一遍都把没答上的、答的是别的事的算成做完了。所以
 * 接着做以前告诉它（{@link ANSWER_ASKED}）：要的只是一句答复、也答全了，才写「结论：」和「自查：」，别的都直接说没做成。
 * 认法和外部员工只交文字结论时的一样（`agents/acp/delivery.ts`）。没写的照旧按实际结果记没做完，话仍然在对话里；写了
 * 的也只是待查收，由本人看过才算完。
 */
import {
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { conclusionOf, selfChecksOf } from "../agents/acp/delivery";
import { uncheckedPhysical } from "./physical-gate";

/** 本人没来、没同意以后，接着做的那一轮听到的话。 */
export const ANSWER_ASKED =
  "这一轮是接着做：你停下来等本人（批准、到电脑前、登录网站），他没来、取消了，或者不同意。所以这件活默认记成没做完。只有一种情形例外：对方要的从头到尾只是一句答复，而你没靠他也查到了，每一问都答全了。这时在回复最后单独写一行，用「结论：」开头，写出完整的答复；再单独写一行，用「自查：」开头，写你从哪里查到、怎么核对的。写这两行，等于说他交代的每一件事都办完了，一点不欠。所以只要有一件没查到、只查到一部分或者说不准，或者他还要你动手（点、发、回复、付、改、补货、下单、每天提醒等）、要文件，就都不要写这两行，别的答上了也不写：直接说没做成、缺什么。";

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

/** 交代的原话：对话里最后一句人话。 */
function askOf(messages: readonly Message[]): string {
  const content = messages.findLast(({ role }) => role === "user")?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { text?: unknown }).text)
    .filter((part) => typeof part === "string")
    .join("\n");
}

/** 员工最后说的话：最后一次用工具以后说的，前面「我先看看」不算。 */
function lastWordsOf(events: readonly BaseEvent[]): string {
  const from = events.findLastIndex(
    ({ type }) =>
      type === EventType.TOOL_CALL_START ||
      type === EventType.TOOL_CALL_CHUNK ||
      type === EventType.TOOL_CALL_RESULT,
  );
  let said = "";
  for (const event of events.slice(from + 1)) {
    const { type, delta } = event as BaseEvent & { delta?: unknown };
    if (
      (type === EventType.TEXT_MESSAGE_CONTENT ||
        type === EventType.TEXT_MESSAGE_CHUNK) &&
      typeof delta === "string"
    )
      said += delta;
    else if (type === EventType.TEXT_MESSAGE_END) said += "\n";
  }
  return said.trim();
}

/** 模型不是自己说完的：到了长度上限、被拦下、出了岔子（`RUN_FINISHED` 带的 `finishReason`，不是每种员工都带）。 */
const cutShort = (events: readonly BaseEvent[]): boolean =>
  events.some((event) => {
    if (event.type !== EventType.RUN_FINISHED) return false;
    const reason = (event as { metadata?: { finishReason?: unknown } }).metadata
      ?.finishReason;
    return reason != null && reason !== "stop" && reason !== "tool-calls";
  });

/** 结论里自己写着有的没查到、给不了：答复不全，不是交成果。只看结论，查的经过里说「没能再核对一遍」不碍事。 */
const ADMITS_A_GAP =
  /[查看找拿取给答算核]不(?:了|到|出|全)|没(?:有)?(?:能|法|查到|查全|找到|看到|拿到)|无法|不(?:清楚|知道|确定)|说不准|待(?:查|确认|核实)/;

/**
 * 员工把答复当成果交了：话说完了，写了结论和怎么查的，结论里没有说还缺什么。交代里说要表格、文件这类实物的不算（和
 * `deliver_task` 只交文字时同一条规矩，`physical-gate.ts`），员工写了也不算。
 */
export function answerHandedIn(
  messages: readonly Message[],
  events: readonly BaseEvent[],
): boolean {
  if (cutShort(events)) return false;
  // 加粗、标题不影响认。
  const said = lastWordsOf(events).replace(/[*_#>`]+/g, "");
  const conclusion = conclusionOf(said);
  return (
    conclusion !== undefined &&
    !ADMITS_A_GAP.test(conclusion) &&
    selfChecksOf(said).some((check) => /^自查\s*[：:]\s*\S/.test(check)) &&
    !uncheckedPhysical({
      items: [{ kind: "note", ref: conclusion }],
      criteria: null,
      title: askOf(messages),
      messages: [],
    })
  );
}
