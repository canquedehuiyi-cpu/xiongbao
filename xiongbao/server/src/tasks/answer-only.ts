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
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { FOLLOW_UP_OPENS, readFiring } from "@xiongbao/shared/routine-firing";
import { textOf } from "../agents/message-text";
import { groupSaid, groupWords } from "../channels/group-transcript";
import { COMPACTION_SUMMARY_CONTEXT } from "../threads/context-usage";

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

/** 带着「份」「图」，说的却不是一样东西。「表示」不在内：「把订单表示例发我」要的就是表。 */
const NOT_A_THING = /[月年股身省]份|份额|[企试意]图|图书/g;
/** 要交的是一样东西：表、文件、报告、图。 */
const THING =
  /文件|檔案|文[档檔稿]|稿|[表錶]|[报報](?:告|表)|[周日月季年简]报|簡報|幻灯|投影片|课件|演示|海报|海報|[图圖]|照片|相片|截[屏圖]|视频|影片|音频|录[音像]|附件|压缩包|[清名][单單]|\b(?:files?|documents?|docx?|reports?|tables?|(?:spread)?sheets?|workbooks?|excel|xlsx?|csv|pdf|word|pptx?|slides?|decks?|presentations?|charts?|graphs?|images?|pictures?|photos?|screenshots?|posters?|videos?|audio|recordings?|attachments?|exports?|downloads?)\b/i;
/** 也可能只是去看的地方：同一段话里说了要做，才算。 */
const PLACE =
  /网[页站]|網[頁站]|页面|頁面|程[序式]|应用|應用|软件|軟體|脚本|代码|\b(?:pages?|web ?sites?|apps?|programs?|scripts?|code)\b/i;
const MAKES =
  /[做写寫弄搞建搭画畫改]|设计|設計|生成|制作|製作|\b(?:make|create|build|write|design|generate|draw)\b/i;
/** 没说是什么东西，说的是要一样东西的话：「导出来」「整理一下发我」「来一份」。 */
const HAND_OVER =
  /[导匯][出成]|下[载載]|[存做弄写寫]成|保存|生成|制作|製作|设计|設計|[画畫份]|整理|[汇彙][总總]|归档|打包|[做弄搞写寫][个個一]|一[版张張套]/;
const namesThing = (words: string): boolean => {
  const plain = words.replace(NOT_A_THING, " ");
  return THING.test(plain) || (PLACE.test(plain) && MAKES.test(plain));
};
const asksForThing = (words: string): boolean =>
  namesThing(words) || HAND_OVER.test(words.replace(NOT_A_THING, " "));

/** 到点的交代里带着这些，说的就不只是它自己：「照上次的样子」「把刚才那件做完」。 */
const LOOKS_BACK =
  /[刚剛]才|上[次回面]|[之以]前|前面|那[个個份张張件些]|照|同上|老样子|一[样樣]|[继繼][续續]|接着|要求|说[过好的]|\b(?:previous|last|earlier|before|same|that|those|continue|as (?:agreed|asked))\b/i;

/**
 * 交代里要的是表格、文件这样一样东西，只说话就不算交了。
 *
 * 不去分辨哪一句说的是手上这件活。分过几遍，每一遍都有漏的：「我登录好了，你再看看」「为什么少了两单？补上」「整理一下发我」
 * 接的都是前面要的那张表。所以这段对话里他要过、员工提过（他可能答应了）、群聊里别人说过的，都当要，说了「不用」的也一样，
 * 已经交过的也一样（可能还要改）。只有到点由服务器交代的那一轮每次都把话说全，只看它自己。
 *
 * 看多了，最多是答全了的也记没做完，话还在对话里；看漏了，没交的就成了待查收。
 */
function wantsThing({ messages, context }: Conversation): boolean {
  const asked = messages.findLastIndex(({ role }) => role === "user");
  const firing = readFiring(
    groupWords(textOf(messages[asked]?.content)).trim(),
  );
  const alone =
    firing !== null &&
    !firing.startsWith(FOLLOW_UP_OPENS) &&
    !LOOKS_BACK.test(firing);
  const summaries = alone
    ? []
    : (context ?? []).filter(
        ({ description }) => description === COMPACTION_SUMMARY_CONTEXT,
      );
  return (
    summaries.some(({ value }) => namesThing(value)) ||
    messages.slice(alone ? asked : 0).some((message, at) => {
      if (message.role === "user") {
        const { content } = message;
        return (
          asksForThing(groupSaid(textOf(content))) ||
          // 他附了东西来：多半是要照着做、改好。
          (Array.isArray(content) &&
            content.some(({ type }) => type !== "text"))
        );
      }
      if (message.role !== "assistant") return false;
      return (
        // 这一轮里说的，他还没有看到，不会是答应了。
        (!alone && at < asked && namesThing(textOf(message.content))) ||
        // 接活、提问时写的。看电脑的那些，写的是去看哪里。
        (message.toolCalls ?? []).some(
          ({ function: call }) =>
            !call.name.startsWith("computer_") && namesThing(call.arguments),
        )
      );
    })
  );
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
    !wantsThing(conversation)
  );
}
