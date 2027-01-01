/**
 * 一段对话里，员工手上这件活是从哪一句开始交代的。
 *
 * 出错停下的一轮要告诉本人「还没开始」还是「可能做过了，先看看」，看的是这件活以前动过手没有（`delivery-stream.ts` 的
 * `askedBeforeWait`）。
 *
 * 对话里没有哪里写着「这是新的一件」，只能看话，总有看漏的：「把剩下两家也发了」接在一句没说完的话后面，也可能还是那件活。所以用它
 * 的地方不能靠它说死：以前动过手的，只说「这次交代的还没开始」，不说「什么都没有改动」（`passwords/resume.ts` 的 `notBegun`）。
 */
import type { Message } from "@ag-ui/client";
import { FOLLOW_UP_OPENS, readFiring } from "@xiongbao/shared/routine-firing";
import { REPLY_TO_GO_ON } from "@xiongbao/shared/turn-notices";
import { askedPerson } from "../agents/ask-end";
import { textOf } from "../agents/message-text";
import { groupWords } from "../channels/group-transcript";
import { acceptedDelivery } from "./delivery-end";

/** 员工的提问和本人的回答拼在一条里：`approvals/questions.ts` 的 `questionResponseMessage`，群组里也这样拼。 */
const ANSWERING = /^In response to your question: [^\n]*\n\n/;

export const resultOf = (content: unknown): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/**
 * 服务器为一张卡叫起的一轮、本人在卡上回的话（`card-turns.ts`）：接着做的是那张卡的活，不一定是对话里刚说的那一件。
 * 是哪一件从对话里看不出来，所以整段都算。
 */
const ON_A_CARD = /^(?:task-nudge|card-user):/;
/** 他对提问的回答（`approvals/questions.ts` 的 `questionAnswerId`，那个文件牵着整个群组，不从这里引）。 */
const ANSWER = /^person-response:/;

/** 叫员工接着上一轮做的话：「继续」按钮发的就是这两个字（`app/src/lib/channels/step-limit.ts`），自己打的也这样开头。 */
const GO_ON =
  /^(?:@\S+\s+)?(?:(?:请|麻烦|你|那就?|好的?[，,]?)*(?:继续|繼續|接着|重试|再试|再来|重新)|(?:go on|continue|retry|try again)\b)/i;

/** 在问一件事：自己就说全了，不用看前面。 */
const QUESTION =
  /[？?]|几|多少|谁|什么|哪|吗|呢|怎么|咋|为何|是否|有没有|是不是/;

/** 一句短短的答应或者挑一个：答的是员工刚才说的事，自己不交代什么，也不问什么。 */
const AGREES =
  /^(?:可以|好|行(?![程情李业])|嗯|[对對](?![比账照])|是|需要|当然|要[的吧啊]*$|[没沒](?:问题|問題|错|意见)|确认|確認|同意|通过|就(?:这|這|按|用|发|發)|那就|[都全]?[发發][吧了]?$|去吧|做吧|按|用|第?[0-9一二三四五六七八九十]+(?:个|個|版|种|项|条|家)?$|ok(?:ay)?\b|y(?:es|eah|ep)?\b|sure\b|go ahead|do it|(?:looks|sounds) good|👍|👌)/iu;
const AGREES_CHARS = 12;
const agrees = (words: string): boolean =>
  // 先看长短：后面几样逐字找，长话里不该跑。
  words.length <= AGREES_CHARS * 2 &&
  words.replace(/[\s。.!！~～]+$/u, "").length <= AGREES_CHARS &&
  AGREES.test(words) &&
  !QUESTION.test(words);

/** 员工话里在问本人：带着问号，或者说要等他定。 */
const ASKS =
  /？|\?(?=\s|$)|(?:等|请)(?:你|您)?(?:先|来)?(?:确认|决定|定|选|回|告诉)|(?:你|您)(?:确认|同意|定|选|回)(?:了|好|后|以后)|(?:告诉|回复?)我/;
/** 收尾的客套话，到句末都是的才算，不是在等他答：「有问题，要不要换一个？」「还有其他两家，现在发吗？」是在问。 */
const POLITE = [
  /^(?:如果|要是|如)?[你您]?还(?:有|需要|要|想)?我?(?:做|帮)?(?:什么|别的|其他|其它)(?:的|问题|要求|需要|需求|帮助|吩咐|想法|事情?|要|想|能|可以|帮|做|处理|你|您|我|忙|吗|么|呢|再|请|随时|尽管|跟|说|告诉|联系|找|叫|一声|[，, ])*[。！？?!]?$/,
  /^(?:如果|要是|如)?[你您]?(?:有(?:什么|别的|其他|任何)?(?:问题|疑问|需要(?:修改的地方)?)|(?:别的)?需要的?话?)[，, ]*(?:请|再|随时|尽管|可以|直接)*(?:告诉|联系|找|叫|跟|和|问)我[^，,]{0,4}$/,
  /^anything else\b/i,
];
const POLITE_CHARS = 40;
/** 去掉句末的客套：「都发了，有问题告诉我」留下「都发了」。太长的不是客套，也不逐字去找。 */
function withoutPolite(sentence: string): string {
  const from = Math.max(0, sentence.length - POLITE_CHARS);
  for (let at = from; at < sentence.length; at += 1)
    if (
      (at === 0 || /[，,]/.test(sentence[at - 1] as string)) &&
      POLITE.some((polite) => polite.test(sentence.slice(at)))
    )
      return sentence.slice(0, at);
  return sentence;
}
/** 员工这段话是不是在等他回一句：一句一句看，客套的不算。 */
const asksBack = (words: string): boolean =>
  (words.replaceAll("**", "").match(/[^。！？?!\n]+[。！？?!]?/g) ?? [])
    .map((sentence) => sentence.trim())
    .some((sentence) => ASKS.test(withoutPolite(sentence)));

/** 这件活从哪一句开始交代：那句话在对话里的下标。 */
export function whereWorkBegan(messages: readonly Message[]): number {
  let from = 0;
  const calls = new Map<string, string>();
  /** 本人为手上这件活说过的话。 */
  let known = new Set<string>();
  /** 没说完：最后是工具，或者服务器替它收了尾。交出去了的是说完了。 */
  let open = true;
  /** 用提问的工具问了他。 */
  let questioned = false;
  /** 员工最后那段话是在问他。 */
  let asking = false;
  messages.forEach((message, at) => {
    if (message.role === "user") {
      const whole = groupWords(textOf(message.content)).trim();
      const asked = ANSWERING.exec(whole)?.[0] ?? "";
      const words = whole.slice(asked.length).trim();
      const firing = readFiring(words);
      const fired =
        firing !== null || /^(?:heartbeat|check-in):/.test(message.id);
      const same =
        open ||
        questioned ||
        asked !== "" ||
        ANSWER.test(message.id) ||
        // 到点交代的每次的话都一样，每次都是新的一件，上一次没说完的除外。
        (!fired &&
          (words === "" ||
            asking ||
            agrees(words) ||
            known.has(words) ||
            GO_ON.test(words)));
      // 员工自己约的跟进、服务器为一张卡叫起的：接着以前的一件，不知道是哪一件，整段都算。
      if (ON_A_CARD.test(message.id) || firing?.startsWith(FOLLOW_UP_OPENS))
        from = 0;
      else if (!same) {
        from = at;
        known = new Set();
      }
      known.add(words);
      open = true;
      questioned = asking = false;
    } else if (message.role === "assistant") {
      const asked = message.toolCalls ?? [];
      const words = textOf(message.content).trim();
      open =
        asked.length > 0 ||
        // 只看结尾那一截：长话里逐字找行尾的空白太慢。
        words
          .slice(-REPLY_TO_GO_ON.length * 2)
          .replace(/[*_\s]+$/, "")
          .endsWith(REPLY_TO_GO_ON);
      asking = asked.length === 0 && asksBack(words);
      for (const call of asked) calls.set(call.id, call.function.name);
    } else if (message.role === "tool") {
      const tool = calls.get(message.toolCallId) ?? "";
      const result = resultOf(message.content);
      open = !acceptedDelivery(tool, result);
      asking = false;
      if (askedPerson(tool, result)) questioned = true;
    }
  });
  return from;
}
