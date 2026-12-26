/**
 * 一轮被停下（不是真出错）的三种原因，以及它们在界面上的说法（设计稿 2026-11-25-borrowed-improvements 5.2）。
 *
 * 前后端共用这一处：服务器的卡片流水句子（`server/src/tasks/events.ts`）、浏览器的卡片历史
 * （`app/src/lib/tasks/delivery.ts`）、失败交接的「停在哪」（`server/src/tasks/failure-handoff.ts`）和
 * 复盘日志的错误类别（`server/src/learning/retrospect.ts`）。
 *
 * 两句常量是 headless 运行（`toolkit/src/headless-tools.ts`）抛出的错误原文，也定义在这里：toolkit 依赖
 * shared，shared 不依赖 toolkit，浏览器也能从这里读到它们。
 */

/**
 * What a person reads when a Bot's stream ends with neither an answer nor an error.
 *
 * It used to read "Remote agent ended without a terminal event.", in red under the message: seen on
 * XiongBao Desktop when the LangGraph harness died on a provider's refusal it did not catch. The
 * harness now ends every run with an error of its own, so this is for a Bot that still does not, and for
 * a turn stopped from outside, as when the account behind it is disconnected. It does not say "try
 * again": the turn may have come after an action that was already carried out.
 */
export const RUN_ENDED_EARLY =
  "员工还没说完就停下了。前面的动作可能已经做了，请先核对，再决定要不要继续。";
/** 以前的说法，存着的记录里还有，旧版的模型服务也还会发，照样认。 */
const RUN_ENDED_EARLY_BEFORE =
  "The Bot stopped before it finished answering. Try again.";
const endedEarly = [RUN_ENDED_EARLY, RUN_ENDED_EARLY_BEFORE];

/**
 * 一轮的回复送到别处（聊天软件、会话列表、叫它做事的员工）时怎么写：没说完就停下的，先写明没说完，再是说到的地方。
 * 写在前面，太长截断时也还在。
 */
export const replyShown = (reply: {
  replyText: string;
  stopped?: boolean;
}): string =>
  reply.stopped && reply.replyText !== RUN_ENDED_EARLY
    ? `${RUN_ENDED_EARLY}\n\n${reply.replyText}`
    : reply.replyText;

/** What the run's error says when a turn used up its rounds of tool calls. A host may recognise it. */
export const SEGMENT_LIMIT_MESSAGE =
  "The headless tool continuation limit was reached.";

/** 提前结束、步数到顶、超时。 */
export type RunStopReason = "ended_early" | "segment_limit" | "timeout";

/**
 * 一轮到时被停下时的错误原文（例行任务、子代理、看板卡的一轮都是这一句）。`toolkit/src/run-turn.ts` 用它写，
 * 这里按同一句认，格式只有这一处。
 */
export function routineTimeoutMessage(seconds: number): string {
  return `The routine's turn was stopped after ${seconds}s.`;
}

/**
 * 认超时按整句锚定（{@link routineTimeoutMessage}），不只认「stopped after Ns」：第三方错误里碰巧有
 * 「stream stopped after 30s of inactivity」这种话时，不会被当成超时。前面允许再包一层前缀。
 */
const TIMEOUT = /The routine's turn was stopped after (\d+)s\./;
/** 整个错误就是那一句超时，前后没有别的字。 */
const BARE_TIMEOUT = /^The routine's turn was stopped after \d+s\.$/;

/**
 * 一轮的错误文字是不是「被停下」，是哪一种。错误外面可以再包一层前缀（如子代理的
 * 「The subagent did not finish: …」）。不是停下（真出错）为 null。
 */
export function runStopReasonOf(
  error: string,
): { reason: RunStopReason; seconds?: number } | null {
  if (endedEarly.some((said) => error.includes(said)))
    return { reason: "ended_early" };
  if (error.includes(SEGMENT_LIMIT_MESSAGE)) return { reason: "segment_limit" };
  const timeout = TIMEOUT.exec(error);
  if (timeout) return { reason: "timeout", seconds: Number(timeout[1]) };
  return null;
}

/** 掐断一条网上来的流时，AG-UI 的客户端替它写的 `RUN_ERROR` 带的 `code`。 */
const STREAM_ABORTED = "abort";

/**
 * 一条被我们停下的流，收尾时带出来的错误是不是只说了「停下了」：员工自带的运行时说没说完就停了；接在别处的员工，是客户端
 * 掐断了连接。只在知道是自己停的时候才问，别处断线也可能是同一个样子。
 */
export const onlyEndedEarly = (error: {
  type?: unknown;
  message?: unknown;
  code?: unknown;
}): boolean =>
  error.code === STREAM_ABORTED ||
  (typeof error.message === "string" &&
    runStopReasonOf(error.message)?.reason === "ended_early");

/** 停下的原因念给人听：提前结束、步数到顶、超时 N 秒（不知道秒数时只说超时）。 */
export function runStopText(stop: {
  reason: RunStopReason;
  seconds?: number;
}): string {
  switch (stop.reason) {
    case "ended_early":
      return "提前结束";
    case "segment_limit":
      return "步数到顶";
    case "timeout":
      return stop.seconds === undefined ? "超时" : `超时 ${stop.seconds} 秒`;
  }
}

/**
 * 错误是不是只有停下的那一句，前后没有别的字。不是时（包了前缀，或者夹在别的话里），界面认作停下的同时，
 * 把原文折叠在「技术细节」里：万一认错了，人还看得到原文。
 */
export function isBareRunStop(error: string): boolean {
  const text = error.trim();
  return (
    endedEarly.includes(text) ||
    text === SEGMENT_LIMIT_MESSAGE ||
    BARE_TIMEOUT.test(text)
  );
}
