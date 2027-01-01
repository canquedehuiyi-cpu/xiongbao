import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { RequestError } from "@/lib/client";
import { forgetSession } from "@/lib/session-memory";
import { clearSkin } from "@/skins/store";
import { type AuthenticatedUser, authKeys, readCurrentUser } from "./queries";
import { safeReturnPath } from "./return-to";

/**
 * 开着的旧页面：登录没了，或者同一个浏览器里已经换了人登录，这一页还画着原来那个人的内容，写出去的东西
 * 却会算到后来的人头上。所以在几个时候问一次“我现在是谁”，和打开这一页的不是同一个人就离开。
 */

/** 没有别的动静时，看得见的页面隔这么久问一次。引导页这类没有实时连接的，只靠它知道登录没了。 */
const CHECK_EVERY_MS = 20_000;
const SESSION_CHANNEL_NAME = "xiongbao:session";
const SESSION_STORAGE_SIGNAL = "xiongbao:session-check";
const SESSION_CHECK_MESSAGE = "check";
const SESSION_NUDGE_ID_PATTERN = /^\d+:\d+:[a-z0-9]{1,16}$/;
const MAX_SEEN_NUDGES = 32;

/** 离开用整页加载，不用站内跳转：内存里上一个人的内容、连接和没答完的对话一起丢掉。 */
type Leave = (path: string) => void;
const loadPage: Leave = (path) => window.location.replace(path);

/**
 * 打开这一页的人。单独记着，不看查询缓存：缓存随时可能被别处重新读成后来的人，页面上的内容却还是原来
 * 那个人的。没登录的页面没有。
 */
let pageUserId: string | undefined;
let sessionLeft = false;
let checkSeq = 0;
let recheckQueued = false;
let signalTick = 0;
let activeChannel: BroadcastChannel | null = null;
const seenNudges = new Set<string>();
export type SessionCheckOutcome = "same" | "left" | "unknown";
let checking: Promise<SessionCheckOutcome> | undefined;
export type SessionEvent = "lost" | "switched";
const sessionListeners = new Set<(event: SessionEvent) => void>();

/** Mirrors `SESSION_ACCOUNT_CHANGED_CODE` in server/src/team-bots/routes.ts. */
export const SESSION_ACCOUNT_CHANGED_CODE = "session_account_changed";

/** The account this page opened for, if SessionWatch is mounted. */
export const currentPageUserId = (): string | undefined => pageUserId;

/** 在登录失效或换号跳转前收到通知，用于保留当前账号的未发送内容并避免误删或泄露。 */
export function onSessionEvent(
  listener: (event: SessionEvent) => void,
): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

function nextNudgeId(): string {
  signalTick += 1;
  const rand = Math.random().toString(36).slice(2, 10) || "0";
  return `${Date.now()}:${signalTick}:${rand}`;
}

function markNudgeSeen(id: string): boolean {
  if (seenNudges.has(id)) return false;
  seenNudges.add(id);
  if (seenNudges.size > MAX_SEEN_NUDGES) {
    const oldest = seenNudges.values().next().value;
    if (oldest !== undefined) seenNudges.delete(oldest);
  }
  return true;
}

function parseBroadcastNudge(data: unknown): { id: string | null } | null {
  if (data === SESSION_CHECK_MESSAGE) return { id: null };
  if (data === null || typeof data !== "object" || Array.isArray(data))
    return null;
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length === 2 &&
    record.type === SESSION_CHECK_MESSAGE &&
    typeof record.id === "string" &&
    SESSION_NUDGE_ID_PATTERN.test(record.id)
  ) {
    return { id: record.id };
  }
  return null;
}

/**
 * Notify other same-origin tabs after a successful sign-in or sign-out so they re-verify `/api/me`
 * promptly. Emits on both BroadcastChannel and localStorage with the same ephemeral non-identity
 * nonce so heterogeneous tabs receive it and deduplicate duplicate delivery. Never carries
 * credentials, identity, or user data, and never triggers sign-out or deletion by itself.
 */
export function notifySessionChanged(): void {
  if (typeof window === "undefined") return;
  const id = nextNudgeId();
  if (typeof BroadcastChannel === "function") {
    try {
      const payload = { type: SESSION_CHECK_MESSAGE, id };
      if (activeChannel) {
        activeChannel.postMessage(payload);
      } else {
        const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
        try {
          channel.postMessage(payload);
        } finally {
          channel.close();
        }
      }
    } catch {
      // BroadcastChannel unavailable or postMessage failed; still try localStorage below.
    }
  }
  try {
    window.localStorage.setItem(SESSION_STORAGE_SIGNAL, id);
  } catch {
    // Storage disabled/full: other tabs still fall back to focus, visibilitychange, and polling.
  }
}

function requestSessionRecheck(): void {
  if (sessionLeft || !pageUserId) return;
  if (checking) {
    recheckQueued = true;
    return;
  }
  void checkSession();
}

function listenForSessionNudge(onNudge: () => void): () => void {
  let closeChannel: (() => void) | undefined;
  if (typeof BroadcastChannel === "function") {
    try {
      const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
      activeChannel = channel;
      const onMessage = (event: MessageEvent) => {
        const parsed = parseBroadcastNudge(event.data);
        if (!parsed) return;
        if (parsed.id !== null && !markNudgeSeen(parsed.id)) return;
        onNudge();
      };
      channel.addEventListener("message", onMessage);
      closeChannel = () => {
        channel.removeEventListener("message", onMessage);
        channel.close();
        if (activeChannel === channel) activeChannel = null;
      };
    } catch {
      // Restricted BroadcastChannel: storage listener below still runs.
    }
  }
  const onStorage = (event: StorageEvent) => {
    if (
      event.key !== SESSION_STORAGE_SIGNAL ||
      typeof event.newValue !== "string" ||
      !SESSION_NUDGE_ID_PATTERN.test(event.newValue)
    )
      return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (!markNudgeSeen(event.newValue)) return;
    onNudge();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    closeChannel?.();
    window.removeEventListener("storage", onStorage);
  };
}

/** 问一次现在是谁。同时来的几次合成一次；问不到（断网、服务器在重启）就当没问过，页面不动。 */
export function checkSession(
  leave: Leave = loadPage,
): Promise<SessionCheckOutcome> {
  checking ??= runChecks(leave).finally(() => {
    checking = undefined;
  });
  return checking;
}

async function runChecks(leave: Leave): Promise<SessionCheckOutcome> {
  while (true) {
    const seq = ++checkSeq;
    recheckQueued = false;
    const outcome = await compare(leave, seq);
    if (outcome === "left" || sessionLeft) {
      recheckQueued = false;
      return "left";
    }
    if (!recheckQueued || !pageUserId) return outcome;
  }
}

/**
 * Confirm the browser session still matches the account this page opened for before sending a
 * consent revoke/clear request. Fails closed when switched, signed out, or unverifiable, and never
 * deletes drafts.
 */
export async function ensurePageSession(
  leave: Leave = loadPage,
): Promise<void> {
  if (sessionLeft) {
    throw new RequestError("当前登录账号已变化，请刷新页面后重试。", 409, {
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
  }
  if (!pageUserId) return;
  const outcome = await checkSession(leave);
  if (outcome === "same") return;
  if (outcome === "left") {
    throw new RequestError("当前登录账号已变化，请刷新页面后重试。", 409, {
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
  }
  throw new RequestError("没能确认当前登录账号，请稍后再试。", 503);
}

async function compare(
  leave: Leave,
  seq: number,
): Promise<SessionCheckOutcome> {
  if (sessionLeft) return "left";
  const opened = pageUserId;
  if (!opened) return "same";
  let now: AuthenticatedUser | null;
  try {
    // A single stalled session read must not block every later verification on this page.
    now = await readCurrentUser(AbortSignal.timeout(8_000));
  } catch {
    return "unknown";
  }
  // 问的时候这一页已经自己退出、换人或发起了更新的核验，旧结果不得覆盖。
  if (seq !== checkSeq || pageUserId !== opened)
    return sessionLeft ? "left" : "unknown";
  if (now?.id === opened) return "same";
  sessionLeft = true;
  const kind: SessionEvent = now ? "switched" : "lost";
  for (const listener of sessionListeners) listener(kind);
  forgetSession();
  clearSkin();
  if (now) {
    leave("/");
    return "left";
  }
  const back = safeReturnPath(
    `${window.location.pathname}${window.location.search}`,
  );
  leave(back ? `/sign?redirect=${encodeURIComponent(back)}` : "/sign");
  return "left";
}

/** 读写被答 401 时问一次：可能是登录没了，也可能只是那一处不让用，所以不凭 401 直接离开。 */
export function checkSessionIfRefused(error: unknown): void {
  if (error instanceof RequestError && error.status === 401)
    void checkSession();
}

/** 登录后的每一页都挂着：收到同源换号提示、回到这一页时问一次，看得见的时候隔一会儿问一次。 */
export function SessionWatch() {
  const queryClient = useQueryClient();
  useEffect(() => {
    sessionLeft = false;
    recheckQueued = false;
    seenNudges.clear();
    pageUserId = queryClient.getQueryData<AuthenticatedUser | null>(
      authKeys.currentUser(),
    )?.id;
    const check = () => {
      if (document.visibilityState === "visible") void checkSession();
    };
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    const stopNudge = listenForSessionNudge(requestSessionRecheck);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      checkSeq += 1;
      pageUserId = undefined;
      sessionLeft = false;
      recheckQueued = false;
      seenNudges.clear();
      window.clearInterval(timer);
      stopNudge();
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [queryClient]);
  return null;
}
