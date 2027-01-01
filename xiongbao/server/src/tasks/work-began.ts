/**
 * 一段对话里，员工手上这件活是从哪一句开始交代的。
 *
 * 出错停下的一轮要告诉本人「还没开始」还是「可能做过了，先看看」，看的是这件活以前动过手没有（`delivery-stream.ts` 的
 * `askedBeforeWait`）；只说了一段话的一轮算不算答全了，看的是这件活要的是什么（`answer-only.ts`）。两处都先问这里。
 *
 * 对话里没有哪里写着「这是新的一件」，只能看话，总有看漏的：「那就发」接在一句没带问号的话后面，也可能还是那件活。所以用它
 * 的地方不能靠它说死：以前动过手的，只说「这次交代的还没开始」，不说「什么都没有改动」（`passwords/resume.ts` 的 `notBegun`）。
 */
import type { Message } from "@ag-ui/client";
import { FOLLOW_UP_OPENS, readFiring } from "@xiongbao/shared/routine-firing";
import { REPLY_TO_GO_ON } from "@xiongbao/shared/turn-notices";
import { askedPerson } from "../agents/ask-end";
import { textOf } from "../agents/message-text";
import { questionAnswerId } from "../approvals/questions";
import { groupWords } from "../channels/group-transcript";

/** 本人（或者到点的服务器）这一句说的，去掉群组拼上去的说明和群聊记录。 */
export const wordsOf = (message: Message): string =>
  groupWords(textOf(message.content)).trim();

export const resultOf = (content: unknown): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** 服务器为一张卡叫起的一轮、本人在卡上回的话（`card-turns.ts`）和他对提问的回答：还是那件活。 */
const isSameWork = (id: string): boolean =>
  ["task-nudge:", "card-user:", questionAnswerId("")].some((prefix) =>
    id.startsWith(prefix),
  );

/** 叫员工接着上一轮做的话：「继续」按钮发的就是这两个字（`app/src/lib/channels/step-limit.ts`），自己打的也这样开头。 */
const GO_ON =
  /^(?:请|麻烦你?|你|那就?|好的?[，,]?)*(?:继续|繼續|接着|重试|再试|再来|重新)|^(?:go on|continue|retry|try again)\b/i;

/** 员工话里在问本人：带着问号，或者说要等他定。 */
const ASKS =
  /？|\?(?=\s|$)|(?:等|请)(?:你|您)?(?:先|来)?(?:确认|决定|定|选|回|告诉)|(?:你|您)(?:确认|同意|定|选|回)(?:了|好|后|以后)|(?:告诉|回复?)我/;
/** 收尾的客套话：不是在等他答。 */
const POLITE =
  /(?:还(?:有|需要|要)?(?:什么|别的|其他)|(?:有(?:问题|需要)|需要的?话|别的需要))[^。！？?!\n]*[。！？?!]?/g;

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

/** 这一句是接着手上这件活说的，还是另外交代了一件。 */
function goesOn(message: Message, before: Before): boolean {
  const words = wordsOf(message);
  if (before.open || before.questioned || isSameWork(message.id)) return true;
  const firing = readFiring(words);
  // 员工自己约的跟进：接着做原来那件。
  if (firing?.startsWith(FOLLOW_UP_OPENS)) return true;
  // 到点由服务器交代的（定时任务、自动任务、心跳、主动巡检）：每次的话都一样，每次都是新的一件，上一次没说完的除外。
  if (firing !== null || /^(?:heartbeat|check-in):/.test(message.id))
    return false;
  const spoken = words.replace(/^(?:@\S+\s*)+/, "");
  return (
    spoken === "" ||
    before.asking ||
    before.said.has(words) ||
    GO_ON.test(spoken)
  );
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
      if (!goesOn(message, { open, questioned, asking, said })) {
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
      asking = calls.length === 0 && ASKS.test(words.replace(POLITE, ""));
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
