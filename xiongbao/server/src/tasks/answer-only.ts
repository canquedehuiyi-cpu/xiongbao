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

/** 在问、在叫它去看：「有几单」「查一下」「告诉我」。 */
const ASKS =
  /[？?几幾谁誰哪吗嗎呢查瞧问問]|看(?!板)|多[少久大]|什么|什麼|怎么|怎麼|为何|为什么|為什麼|是否|有没有|有沒有|是不是|还是|還是|告[诉訴知]我|说说|讲讲|介绍|解释|推荐|对比|比较|核对|汇报|\b(?:what|how|who|when|where|which|why|whether|is|are|was|were|do|does|did|check|look|see|find out|tell me|compare)\b/i;
/** 去哪里看，后面没有再叫它做什么。 */
const GOES =
  /登[录錄陆陸入]|打[开開]|[进進][入到]|\b(?:log ?in|sign ?in|open|go to)\b/i;
const ALSO_DOES =
  /[买買付退改填删刪设設关關签簽批约約领領交提加补補抢搶]|[续續][费費]|[订訂](?![单單])/;
/** 客气话、什么时候做、流程里说整件活的那一行的开头，旁边有别的话才不用管。 */
const ASIDE =
  /^(?:任务|请|請|麻烦[你您]?了?|辛苦[你您]?了?|多?[谢謝]{1,2}[你您了啦]?|please|thanks?(?: you)?|[每天日周月早晚上中下午点點半分时時星期一二三四五六七八九十今明昨\d\s:：]+)$/i;
const GREETS = /^(?:[你您]好|在吗|早|hi|hello|hey)$/i;
/** 要它动手、要它交出来：交东西、发给谁、点一下。「几点」「发货」不算。 */
const HANDS =
  /把|[并並](?!且|不|[告向说說])|[顺順][手便](?![查看问問告说說])|[导導匯]|(?<![出开批沙])[发發](?![货貨生现現展薪])|[传傳寄]|[给給](?!我?[查看说說讲講算])|[做写寫建出拟擬弄搞列拉画畫](?:[个個一成份好到进進]|$)|截(?![止至])|拍|[录錄][屏音像个個一]|整理|[汇彙][总總]|下[载載]|保存|存[到成进進]|生成|制作|製作|设计|設計|归档|打包|起草|打印|[扫掃]描|回[复覆復](?!我)|提醒|通知(?!我)|补货|補貨|(?<![几幾0-9一二三四五六七八九十两兩零半早晚整重地差网網])[点點](?![钟鐘半0-9一二三四五六七八九十左前以之])|一[份版张張套]|\b(?:send|e-?mail|give|get me|forward|share|attach|put|make|create|build|write|draft|export|download|upload|fill|add|change|update|delete|remove|reply|post|publish|buy|pay|book|renew|cancel|click|press|submit|save|print|scan|record|take|draw|design|prepare|generate|compile|organi[sz]e|convert|turn|need|want)\b|\band (?!tell|let|check|look|see|find|what|how|when|where|who|which|why|whether)/i;
/** 说到一样东西：表、文件、单据、图。 */
const THING =
  /文件|檔案|文[档檔稿]|稿|[表錶]|[报報](?:告|表)|[周日月季年简]报|簡報|幻灯|投影片|课件|演示|海报|海報|(?<![企试意])[图圖](?!书)|照片|相片|截[屏圖]|录屏|视频|影片|音频|录[音像]|附件|压缩包|(?<![订訂下])[单單](?:子|据)|[清名账帳价價资資购購货貨][单單]|[发發]票|合同|协议|明细|明細|扫描件|电子版|执照|证书|模板|方案|标书|二维码|[\u4e00-\u9fff]版(?![本块])|\b(?:files?|documents?|docx?s?|reports?|tables?|(?:spread)?sheets?|workbooks?|excel|xlsx?|csvs?|pdfs?|word|pptx?|slides?|decks?|presentations?|charts?|graphs?|images?|pictures?|photos?|png|jpe?g|logo|screenshots?|posters?|videos?|audio|recordings?|attachments?|invoices?|contracts?|receipts?|statements?|proposals?|templates?)\b/i;
const LINK = /https?:\/\/[^\s，。；、\u4e00-\u9fff]+/gi;

/** 这一句从头到尾都只是在问：每一小段要么在问、叫它去看，要么说去哪里看。别的都不是。 */
function onlyAsks(said: string): boolean {
  // 写了这么长，不会只是在问；也不在长话里逐字找。
  if (said.length > 1_000) return false;
  const parts = said
    .replace(LINK, " ")
    .split(/[，。！!；;：\n]|,(?!\d)|[.:](?=\s|$)|(?<=[？?])/)
    .map((part) => part.replace(/[\s~～呀啊哦吧]+$/u, "").trim())
    .filter((part) => part !== "");
  if (parts.length > 0 && parts.every((part) => GREETS.test(part))) return true;
  const asks = (part: string) => ASKS.test(part) && !HANDS.test(part);
  return (
    !THING.test(said) &&
    parts.some(asks) &&
    parts.every(
      (part) =>
        asks(part) ||
        GREETS.test(part) ||
        ASIDE.test(part) ||
        (GOES.test(part) && !HANDS.test(part) && !ALSO_DOES.test(part)),
    )
  );
}

/** 员工问过要不要做一样东西，他可能答应了。 */
const OFFERS =
  /[？?吗]|要不要|需要|可以|我能|的话|打算|准备|\b(?:want me|shall i|should i|i can|i could|would you like|let me know)\b/i;
const offersThing = (said: string): boolean =>
  THING.test(said) || (OFFERS.test(said) && HANDS.test(said));

/** 到点的交代里带着这些，说的就不只是它自己：「照上次的样子」「把刚才那件做完」。 */
const LOOKS_BACK =
  /[刚剛]才|上[次回面]|[之以]前|前面|那[个個份张張件些]|照|同上|老样子|一[样樣]|[继繼][续續]|接着|要求|说[过好的]|\b(?:previous|last|earlier|before|same|that|those|continue|as (?:agreed|asked))\b/i;
/** 自动任务、流程的一步，前后包着的说明。 */
const WRAPPED =
  /^(?:自动任务「[^」\n]*」已触发，请按以下要求执行：|这是组里一次流程派给你的一个步骤[^\n]*)\n\n/;

/**
 * 要的从头到尾只是一句答复：这段对话里他说的每一句都只是在问、叫它去看。
 *
 * 反过来认过几遍，列要表格、要文件的说法，每一遍都有漏的：「截个屏发我」「我登录好了，你再看看」「为什么少了两单？补上」。
 * 所以只认看得明白的问话，别的一律当还要别的：答应了一声、答了员工问的、附了东西来、前面压缩成摘要看不见了的，也都算。
 * 也不去分辨哪一句说的是手上这件活，整段对话一起看。只有到点由服务器交代的那一轮每次都把话说全，只看它自己。
 *
 * 看严了，最多是答全了的也记没做完，话还在对话里；看漏了，没交的就成了待查收。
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
      return (
        onlyAsks(wordsOf(content)) &&
        // 群聊里别人说过的、别的员工转来时带着的。
        !THING.test(groupSaid(textOf(content))) &&
        // 附了东西来，多半是要照着做、改好。
        (!Array.isArray(content) ||
          content.every(({ type }) => type === "text"))
      );
    }
    if (message.role !== "assistant") return true;
    return (
      // 这一轮里说的，他还没有看到，不会是答应了。
      (alone || at > asked || !offersThing(textOf(message.content))) &&
      // 接活、提问时写的。看电脑的那些，写的是去看哪里。
      (message.toolCalls ?? []).every(
        ({ function: call }) =>
          call.name.startsWith("computer_") || !THING.test(call.arguments),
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
