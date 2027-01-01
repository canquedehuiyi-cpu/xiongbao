/**
 * 交代的本来就只是要一句答复，员工也答全了：话就是成果，不能因为没有文件、没有改动就记成没做完。
 *
 * 只在一种情形下问（`threads/postgres-runner.ts`）：等本人的那一步他没来、取消了或不批准，员工接着做了一轮，没有交东西，
 * 也没有做过可能改动了什么的事。这时说的是「没登录上」还是答案，从事件里看不出来。
 *
 * 由员工明说，服务器不猜。靠认字去猜「这句话答上了没有」试过几遍，每一遍都把没答上的、答的是别的事的算成做完了。所以
 * 接着做以前告诉它（{@link ANSWER_ASKED}）：要的只是一句答复、也答全了，最后一行才写 {@link ANSWERED_IN_FULL}。这一句得
 * 一字不差，写在最后：「结论：还没查到」也是结论，写了「结论」不等于答全了。没写的照旧按实际结果记没做完，话仍然在对话里；
 * 写了的也只是待查收，由本人看过才算完，卡上照实写着只有一段话（{@link WORDS_ONLY}）。
 */
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { FOLLOW_UP_OPENS, readFiring } from "@xiongbao/shared/routine-firing";
import { TURN_ARTIFACTS_EVENT } from "../../../shared/turn-artifacts";
import { textOf } from "../agents/message-text";
import { groupAround, groupWords } from "../channels/group-transcript";
import { cutAtCodeUnits } from "../channels/text";
import { COMPACTION_SUMMARY_CONTEXT } from "../threads/context-usage";
import { namesAct, namesThing, onlyAsks } from "./only-asks";
import type { DeliverableRef } from "./projector";

type Conversation = Pick<RunAgentInput, "messages"> &
  Partial<Pick<RunAgentInput, "context">>;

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

/** 卡上先写的一句：服务器确定知道的只有这些（再早动过手的不在内），要的是不是只有一句答复，由本人看。 */
export const WORDS_ONLY =
  "员工接着做的这一轮只答了一段话，没有动手，也没有交文件。要的不只是一句答复的话，这件活还没有做完。";
const SHOWN = 1_000;

/**
 * 说不准有没有动过手时写的：批准过的一步、这一轮里的一步没有等到答复，或者电脑上多了文件。这时不能说「没有动手」，他照着再
 * 交代一遍就做了两次。
 */
export const WORDS_UNSURE =
  "员工接着做的这一轮只答了一段话。这件活里有的步骤可能已经做了，或者留下了文件，这里没有写全：要重新交代以前，请先到对话里核对。";

/** 这一轮结束时，电脑上有新的或改过的文件（服务器自己查的）。 */
export const leftFiles = (events: readonly BaseEvent[]): boolean =>
  events.some((event) => {
    const { type, name, value } = event as BaseEvent & {
      name?: unknown;
      value?: { files?: unknown };
    };
    return (
      type === EventType.CUSTOM &&
      name === TURN_ARTIFACTS_EVENT &&
      Array.isArray(value?.files) &&
      value.files.length > 0
    );
  });

/** 这段话当成果时，卡上写的：{@link WORDS_ONLY}，说不准的写 {@link WORDS_UNSURE}，再是它说的话。 */
export function wordsOnly(
  events: readonly BaseEvent[],
  unsure = false,
): DeliverableRef {
  const said = linesOf(lastWordsOf(events))
    .filter((line) => !isHandIn(line))
    .join("\n");
  return {
    kind: "deliverable",
    wordsOnly: true,
    components: [],
    attachments: [],
    notes: [
      unsure ? WORDS_UNSURE : WORDS_ONLY,
      said.length > SHOWN
        ? `${cutAtCodeUnits(said, SHOWN)}……全文在对话里`
        : said,
    ],
  };
}

/** 员工问过要不要做一样东西、一件事，他可能答应了。 */
const OFFERS =
  /[？?吗]|要不要|需要|可以|我能|的话|打算|准备|\b(?:want me|shall i|should i|i can|i could|would you like|let me know)\b/i;
const offersMore = (said: string): boolean =>
  namesThing(said) || (OFFERS.test(said) && namesAct(said));

/** 到点的交代里带着这些，说的就不只是它自己：「照上次的样子」「把刚才那件做完」。 */
const LOOKS_BACK =
  /[刚剛]才|上[次回面]|[之以]前|前面|那[个個份张張件些]|照|同上|老样子|一[样樣]|[继繼][续續]|接着|要求|说[过好的]|\b(?:previous|last|earlier|before|same|that|those|continue|as (?:agreed|asked))\b/i;
/** 自动任务、流程的一步，前后包着的说明。 */
const WRAPPED =
  /^(?:自动任务「[^」\n]*」已触发，请按以下要求执行：|这是组里一次流程派给你的一个步骤[^\n]*)\n\n/;

/**
 * 要的从头到尾只是一句答复：这段对话里他说的每一句都只是在问、叫它去看（{@link onlyAsks}）。
 *
 * 不去分辨哪一句说的是手上这件活，整段对话一起看：答应了一声、答了员工问的、附了东西来、前面压缩成摘要看不见了的，都当还
 * 要别的。只有到点由服务器交代的那一轮每次都把话说全，只看它自己。
 *
 * 看严了，最多是答全了的也记没做完，话还在对话里；看漏了，卡进待查收，上面照实写着员工只答了一段话（{@link wordsOnly}）。
 */
function wordsWereAll({ messages, context }: Conversation): boolean {
  const asked = messages.findLastIndex(({ role }) => role === "user");
  const wordsOf = (content: unknown) => {
    const words = groupWords(textOf(content)).trim();
    return (readFiring(words) ?? words).replace(WRAPPED, "");
  };
  const last = groupWords(textOf(messages[asked]?.content)).trim();
  const alone =
    (readFiring(last) !== null || WRAPPED.test(last)) &&
    !wordsOf(last).startsWith(FOLLOW_UP_OPENS) &&
    !LOOKS_BACK.test(wordsOf(last));
  if (
    asked < 0 ||
    (!alone &&
      context?.some(
        ({ description }) => description === COMPACTION_SUMMARY_CONTEXT,
      ))
  )
    return false;
  return messages.slice(alone ? asked : 0).every((message, at) => {
    if (message.role === "user") {
      const { content } = message;
      // 群聊里说过的、别的员工转来时带着的：说不准是不是还要他接着做。
      const around = groupAround(textOf(content));
      return (
        onlyAsks(wordsOf(content), alone) &&
        !namesThing(around) &&
        !namesAct(around) &&
        // 附了东西来，多半是要照着做、改好。
        (!Array.isArray(content) ||
          content.every(({ type }) => type === "text"))
      );
    }
    if (message.role !== "assistant") return true;
    return (
      // 这一轮里说的，他还没有看到，不会是答应了。
      (alone || at > asked || !offersMore(textOf(message.content))) &&
      // 接活、提问时写的。看电脑的那些，写的是去看哪里。
      (message.toolCalls ?? []).every(
        ({ function: call }) =>
          call.name.startsWith("computer_") ||
          !(namesThing(call.arguments) || namesAct(call.arguments)),
      )
    );
  });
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

/** 就是那一句，末尾的句号写没写、写成什么都行。长的不是它，也不逐字去找行尾。 */
const isHandIn = (line: string): boolean => {
  const end = (words: string) => words.replace(/[。.！!]+$/, "");
  return (
    line.length <= ANSWERED_IN_FULL.length + 5 &&
    end(line) === end(ANSWERED_IN_FULL)
  );
};

/**
 * 员工把答复当成果交了：话说完了，写了怎么查的，最后一行就是那一句。交代里要实物的，员工写了也不算。
 */
export function answerHandedIn(
  conversation: Conversation,
  events: readonly BaseEvent[],
): boolean {
  if (cutShort(events)) return false;
  const lines = linesOf(lastWordsOf(events));
  return (
    isHandIn(lines.at(-1) ?? "") &&
    lines.some((line) => /^(?:[-*•]\s*)?自查\s*[：:]\s*\S/.test(line)) &&
    wordsWereAll(conversation)
  );
}
