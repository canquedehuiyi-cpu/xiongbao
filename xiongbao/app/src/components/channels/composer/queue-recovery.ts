import type { Attachment } from "@copilotkit/react-core/v2";
import { shortName } from "@/lib/brand";
import type { QueuedMessage } from "./queue";

/**
 * 隔离键：同时按站点来源、工作区、账号与对话分开，避免换号或切工作区时串读未发送消息与附件元数据。
 */
export type RecoveryScope = {
  origin?: string | null;
  workspaceId?: string | null;
  accountId: string;
  channelId: string;
};

export type SendFailureOutcome = "unsent" | "unknown";

export type ClassifiedSendFailure = {
  outcome: SendFailureOutcome;
  reason: string;
  /** True when the entry must never auto-drain or merge into an unrelated new send. */
  holdStandalone: boolean;
  accountCut: boolean;
};

/**
 * 发送失败时随错误一起携带的投递确定性，避免调用方仅凭文案猜测是否可以安全重发。
 */
export class SendFailureError extends Error {
  override readonly name = "SendFailureError";
  readonly outcome: SendFailureOutcome;
  readonly holdStandalone: boolean;
  readonly accountCut: boolean;
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    options: {
      outcome: SendFailureOutcome;
      holdStandalone: boolean;
      accountCut?: boolean;
      httpStatus?: number;
    },
  ) {
    super(message);
    this.outcome = options.outcome;
    this.holdStandalone = options.holdStandalone;
    this.accountCut = options.accountCut ?? false;
    this.httpStatus = options.httpStatus;
  }
}

export const DISCONNECTED_UNSENT_REASON =
  "账号已断开或登录失效，消息未发送，已保留原文和附件。";
export const DISCONNECTED_UNKNOWN_REASON =
  "账号已断开或登录失效，发送结果未知，未自动重发。";

const UNSENT_KEY_PREFIX = "xiongbao:composer:unsent:";
/** 与 draft.ts 的 12 小时一致，早于服务端 24 小时暂存附件清理窗口。 */
const UNSENT_KEEP_MS = 12 * 60 * 60 * 1000;

const memory = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function writeItem(key: string, value: string): void {
  const store = storage();
  if (store) {
    try {
      store.setItem(key, value);
      memory.delete(key);
      return;
    } catch {
      // 存储不可用或已满时退回内存。
    }
  }
  memory.set(key, value);
}

function readItem(key: string): string | null {
  try {
    const stored = storage()?.getItem(key);
    if (stored != null) return stored;
  } catch {
    // 退回内存。
  }
  return memory.get(key) ?? null;
}

function removeItem(key: string): void {
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // 内存里已清理。
  }
}

function currentOrigin(): string {
  try {
    if (typeof window !== "undefined" && window.location?.origin) {
      return window.location.origin;
    }
  } catch {
    // 非浏览器环境。
  }
  return "default";
}

export function recoveryStorageKey(scope: RecoveryScope): string {
  const origin = scope.origin?.trim() || currentOrigin();
  const workspace = scope.workspaceId?.trim() || "default";
  return (
    UNSENT_KEY_PREFIX +
    [origin, workspace, scope.accountId, scope.channelId]
      .map(encodeURIComponent)
      .join(":")
  );
}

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

export function classifySendFailure(error: unknown): ClassifiedSendFailure {
  if (error instanceof SendFailureError) {
    return {
      outcome: error.outcome,
      reason: error.message,
      holdStandalone: error.holdStandalone,
      accountCut: error.accountCut,
    };
  }
  const message =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";
  if (isAccountCutMessage(message)) {
    const notStarted = message.includes("什么都没有做");
    return {
      outcome: notStarted ? "unsent" : "unknown",
      reason: message,
      holdStandalone: true,
      accountCut: true,
    };
  }
  if (httpStatusOfError(error) === 401) {
    return {
      outcome: "unsent",
      reason: DISCONNECTED_UNSENT_REASON,
      holdStandalone: true,
      accountCut: true,
    };
  }
  // 其他未能确认投递状态的失败一律按结果未知处理，避免自动重复发送。
  return {
    outcome: "unknown",
    reason: message || "发送失败，请先核对对话后再决定是否重发。",
    holdStandalone: true,
    accountCut: false,
  };
}

function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.type !== "string") {
    return false;
  }
  const source = item.source;
  if (!source || typeof source !== "object") return false;
  const src = source as Record<string, unknown>;
  return typeof src.type === "string" && typeof src.value === "string";
}

function isRecoverableMessage(value: unknown): value is QueuedMessage {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    typeof item.text === "string" &&
    Array.isArray(item.commandIds) &&
    item.commandIds.every((id) => typeof id === "string") &&
    Array.isArray(item.attachments) &&
    item.attachments.every(isAttachment) &&
    (item.status === "unsent" || item.status === "unknown") &&
    (item.reason === undefined || typeof item.reason === "string") &&
    (item.holdStandalone === undefined ||
      typeof item.holdStandalone === "boolean")
  );
}

export function isHeldMessage(message: QueuedMessage): boolean {
  return message.status === "unsent" || message.status === "unknown";
}

export function saveUnsentQueue(
  scope: RecoveryScope,
  messages: readonly QueuedMessage[],
): void {
  const key = recoveryStorageKey(scope);
  const kept = messages.filter(isHeldMessage).map((message) => ({
    id: message.id,
    text: message.text,
    commandIds: [...message.commandIds],
    attachments: [...message.attachments],
    status: message.status,
    ...(message.reason !== undefined ? { reason: message.reason } : {}),
    ...(message.holdStandalone !== undefined
      ? { holdStandalone: message.holdStandalone }
      : {}),
  }));
  if (kept.length === 0) {
    removeItem(key);
    return;
  }
  writeItem(
    key,
    JSON.stringify({
      savedAt: Date.now(),
      version: 1,
      origin: scope.origin?.trim() || currentOrigin(),
      workspaceId: scope.workspaceId?.trim() || "default",
      accountId: scope.accountId,
      channelId: scope.channelId,
      messages: kept,
    }),
  );
}

export function readUnsentQueue(scope: RecoveryScope): QueuedMessage[] {
  const key = recoveryStorageKey(scope);
  const raw = readItem(key);
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as {
      savedAt?: unknown;
      origin?: unknown;
      workspaceId?: unknown;
      accountId?: unknown;
      channelId?: unknown;
      messages?: unknown;
    };
    const origin = scope.origin?.trim() || currentOrigin();
    const workspaceId = scope.workspaceId?.trim() || "default";
    if (
      typeof parsed.savedAt !== "number" ||
      Date.now() - parsed.savedAt > UNSENT_KEEP_MS ||
      parsed.origin !== origin ||
      parsed.workspaceId !== workspaceId ||
      parsed.accountId !== scope.accountId ||
      parsed.channelId !== scope.channelId ||
      !Array.isArray(parsed.messages)
    ) {
      removeItem(key);
      return [];
    }
    const messages = parsed.messages.filter(isRecoverableMessage);
    if (messages.length !== parsed.messages.length) {
      if (messages.length === 0) removeItem(key);
      else saveUnsentQueue(scope, messages);
    }
    return messages;
  } catch {
    removeItem(key);
    return [];
  }
}

export function clearUnsentQueue(scope: RecoveryScope): void {
  removeItem(recoveryStorageKey(scope));
}
