import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { shortName } from "@/lib/brand";
import type { QueuedMessage } from "./queue";

/**
 * 一次发送没成，算哪一种：确定没送到，还是说不准。说得准的才能直接请人重发；说不准的要先问服务器
 * （`lib/channels/unsent.ts`），否则重发就是让员工做第二遍。
 */
export type SendFailureOutcome = "unsent" | "unknown";

export type ClassifiedSendFailure = {
  outcome: SendFailureOutcome;
  reason: string;
  accountCut: boolean;
  /**
   * 服务器说清楚了的：拒绝了，或者这一轮出错收尾，原因已经在屏幕上。没听到回音的（断网、网关不答）不是。
   */
  ended: boolean;
  /** 不还给输入框，留成一条「没发出去」：没听到回音的，和账号断开的。 */
  keep: boolean;
  /** 员工还忙着，没有接：这句话没有离开过这一页。 */
  notNow: boolean;
};

/**
 * 发送失败时随错误一起携带的投递确定性，避免调用方仅凭文案猜测是否可以安全重发。
 */
export class SendFailureError extends Error {
  override readonly name = "SendFailureError";
  readonly outcome: SendFailureOutcome;
  readonly accountCut: boolean;
  readonly ended: boolean;
  readonly httpStatus: number | undefined;
  readonly notNow: boolean;

  constructor(
    message: string,
    options: {
      outcome: SendFailureOutcome;
      accountCut?: boolean;
      ended?: boolean;
      httpStatus?: number;
      notNow?: boolean;
    },
  ) {
    super(message);
    this.outcome = options.outcome;
    this.accountCut = options.accountCut ?? false;
    this.ended = options.ended ?? false;
    this.httpStatus = options.httpStatus;
    this.notNow = options.notNow ?? false;
  }
}

export const BUSY_UNSENT_REASON =
  "服务器正忙，没有收下这句话，员工没有看到。原文和附件都在。";
/** 浏览器存满了、或者不让存的那一条，另写一句：它只在这一页里。 */
export const HERE_ONLY_NOTE =
  "浏览器存不下它，关掉或刷新这一页就没了，请先复制。";
const BEGUN = "这一轮员工已经开始了，先看看做到哪了，再决定要不要重新发送。";
/** 出错收尾、话要还给输入框的那一轮，员工已经开始了：原话再发一次，做过的会再做一遍，所以接着出错的原因说一句。 */
export function begunBeforeItBroke(reason: string): string {
  // 原因里已经叫人先核对了。
  if (reason.includes(RUN_ENDED_EARLY)) return reason;
  if (/[。！？]$/.test(reason)) return `${reason}${BEGUN}`;
  return `${reason}${/[.!?]$/.test(reason) ? " " : "。"}${BEGUN}`;
}
export const DISCONNECTED_UNSENT_REASON =
  "账号已断开或登录失效，消息未发送，已保留原文和附件。";
export const DISCONNECTED_UNKNOWN_REASON =
  "账号已断开或登录失效，发送结果未知，未自动重发。";

export function httpStatusOfError(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const matched = /\bHTTP (\d{3})\b/.exec(message);
  return matched ? Number(matched[1]) : undefined;
}

export function isAccountCutMessage(message: string): boolean {
  return message.includes(`${shortName()}账号停用或注销了`);
}

/** 断在路上，没有哪一边说过结果：连不上、等太久，或者网关没等到服务器。 */
export function isUnheard(error: unknown): boolean {
  const status = httpStatusOfError(error);
  if (status !== undefined) return status >= 500 || status === 408;
  const { name, cause } = (error ?? {}) as { name?: unknown; cause?: unknown };
  return (
    // 换成一句人话再抛出来的，原来的错误在 `cause` 里。
    (cause !== undefined && cause !== error && isUnheard(cause)) ||
    error instanceof TypeError ||
    name === "TypeError" ||
    name === "NetworkError" ||
    name === "TimeoutError" ||
    name === "AbortError" ||
    // 换成人看得懂的话以后（`lib/at-once.ts`）。
    (cause !== undefined && isUnheard(cause))
  );
}

export function classifySendFailure(error: unknown): ClassifiedSendFailure {
  if (error instanceof SendFailureError) {
    return {
      outcome: error.outcome,
      reason: error.message,
      accountCut: error.accountCut,
      ended: error.ended,
      keep: error.accountCut || !error.ended,
      notNow: error.notNow,
    };
  }
  const message =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";
  if (isAccountCutMessage(message)) {
    return {
      // 连「什么都没有做」的那一句，也可能已经记在对话里：问过才知道。
      outcome: "unknown",
      reason: message,
      accountCut: true,
      ended: true,
      keep: true,
      notNow: false,
    };
  }
  if (httpStatusOfError(error) === 401) {
    return {
      outcome: "unsent",
      reason: DISCONNECTED_UNSENT_REASON,
      accountCut: true,
      ended: true,
      keep: true,
      notNow: false,
    };
  }
  const unheard = isUnheard(error);
  // 其他未能确认投递状态的失败一律按结果未知处理，避免自动重复发送。
  return {
    outcome: "unknown",
    reason: message || "发送失败，请先核对对话后再决定是否重发。",
    accountCut: false,
    ended: !unheard,
    keep: unheard,
    notNow: false,
  };
}

/** 没发出去的、说不准的、正在确认的：不自己发，也不并进别的消息里。 */
export function isHeldMessage(message: QueuedMessage): boolean {
  return (
    message.status === "unsent" ||
    message.status === "unknown" ||
    message.status === "checking"
  );
}
