/**
 * 一段对话里，员工手上这件活是从哪一句开始交代的。
 *
 * 出错停下的一轮要告诉本人「还没开始」还是「可能做过了，先看看」，看的是这件活以前动过手没有（`delivery-stream.ts` 的
 * `askedBeforeWait`）；只说了一段话的一轮算不算答全了，看的是这件活要的是什么（`answer-only.ts`）。两处都先问这里。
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

/** 员工的提问和本人的回答拼在一条里：`approvals/questions.ts` 的 `questionResponseMessage`，群组里也这样拼。 */
const ANSWERING = /^In response to your question: [^\n]*\n\n/;

/** 本人（或者到点的服务器）这一句说的：不算拼在前后的说明、群聊记录、点名和员工问的那一句。答应一声的，问的那句也算他说的。 */
export function wordsOf(message: Message): string {
  const words = groupWords(textOf(message.content)).trim();
  const answer = words.replace(ANSWERING, "");
  return (agrees(answer) ? words : answer).replace(/^(?:@\S+\s*)+/, "");
}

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
  /^(?:请|麻烦你?|你|那就?|好的?[，,]?)*(?:继续|繼續|接着|重试|再试|再来|重新)|^(?:go on|continue|retry|try again)\b/i;

/** 一句短短的答应或者挑一个：答的是员工刚才说的事，自己不交代什么。 */
const AGREES =
  /^(?:可以|好|行(?![程情李业])|嗯|[对對](?![比账照])|是|要[的吧啊]*$|[没沒](?:问题|問題|错|意见)|确认|確認|同意|通过|就(?:这|這|按|用|发|發)|那就|[都全]?[发發][吧了]?$|去吧|做吧|按|用|第?[0-9一二三四五六七八九十]+(?:个|個|版|种|项|条|家)?$|ok(?:ay)?\b|y(?:es|eah|ep)?\b|sure\b|go ahead|do it|(?:looks|sounds) good|👍|👌)/iu;
const AGREES_CHARS = 12;
const agrees = (words: string): boolean => {
  const said = words.replace(/[\s。.!！~～]+$/u, "");
  return said.length <= AGREES_CHARS && AGREES.test(said);
};

/** 员工话里在问本人：带着问号，或者说要等他定。 */
const ASKS =
  /？|\?(?=\s|$)|(?:等|请)(?:你|您)?(?:先|来)?(?:确认|决定|定|选|回|告诉)|(?:你|您)(?:确认|同意|定|选|回)(?:了|好|后|以后)|(?:告诉|回复?)我/;
/** 收尾的客套话，整句都是的才算：不是在等他答。「有问题，要不要换一个？」是在问。 */
const POLITE =
  /(^|[。！？?!，,\n])\s*(?:(?:如果|要是|如)?\s*(?:还(?:有|需要|要)?(?:我做)?(?:什么|别的|其他)(?:要求|吩咐|想法|问题|事情?|[要需想能可以帮做你您我忙的处理吗么呢再请随时跟说]|告诉|一声)*|(?:有(?:什么|别的|其他)?(?:问题|需要)|(?:别的)?需要的?话?)[，,]?\s*(?:请|再|随时|尽管|可以|直接)*(?:告诉|联系|找|叫|跟|和|问)我[^。！？?!，,\n]{0,4})|anything else[^.?!\n]*)(?=[。！？?!]|$)[。！？?!]?/giu;

/** 说这一句时，前面那一段停在哪。 */
type Before = {
  /** 没说完：最后是工具，或者服务器替它收了尾。 */
  open: boolean;
  /** 用提问的工具问了他，或者最后那段话里在问他。 */
  questioned: boolean;
  asking: boolean;
  /** 本人为这件活说过的话。 */
  said: ReadonlySet<string>;
};

/** 这一句是接着手上这件活说的，还是另外交代了一件；`older`：接着以前的一件，不知道是哪一件。 */
function standing(message: Message, before: Before): "same" | "new" | "older" {
  const words = wordsOf(message);
  const firing = readFiring(words);
  // 员工自己约的跟进：接着做原来那件。
  if (ON_A_CARD.test(message.id) || firing?.startsWith(FOLLOW_UP_OPENS))
    return "older";
  if (before.open || before.questioned || ANSWER.test(message.id))
    return "same";
  // 到点由服务器交代的（定时任务、自动任务、心跳、主动巡检）：每次的话都一样，每次都是新的一件，上一次没说完的除外。
  if (firing !== null || /^(?:heartbeat|check-in):/.test(message.id))
    return "new";
  return words === "" ||
    before.asking ||
    before.said.has(words) ||
    GO_ON.test(words) ||
    agrees(words)
    ? "same"
    : "new";
}

/** 这件活从哪一句开始交代：那句话在对话里的下标。 */
export function whereWorkBegan(messages: readonly Message[]): number {
  let from = 0;
  let open = true;
  let questioned = false;
  let asking = false;
  let said = new Set<string>();
  const names = new Map<string, string>();
  messages.forEach((message, at) => {
    if (message.role === "user") {
      const now = standing(message, { open, questioned, asking, said });
      if (now === "older") from = 0;
      if (now === "new") {
        from = at;
        said = new Set();
      }
      said.add(wordsOf(message));
      open = true;
      questioned = asking = false;
    } else if (message.role === "assistant") {
      const calls = message.toolCalls ?? [];
      const words = textOf(message.content).replace(/[*_\s]+$/, "");
      open = calls.length > 0 || words.endsWith(REPLY_TO_GO_ON);
      asking = calls.length === 0 && ASKS.test(words.replace(POLITE, "$1"));
      for (const call of calls) names.set(call.id, call.function.name);
    } else if (message.role === "tool") {
      open = true;
      asking = false;
      questioned ||= askedPerson(
        names.get(message.toolCallId) ?? "",
        resultOf(message.content),
      );
    }
  });
  return from;
}
