import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { RequestError } from "@/lib/client";
import { forgetSession } from "@/lib/session-memory";
import { clearSkin } from "@/skins/store";
import { type AuthenticatedUser, authKeys, currentUser } from "./queries";
import { safeReturnPath } from "./return-to";

/**
 * 开着的旧页面：登录没了，或者同一个浏览器里已经换了人登录，这一页还画着原来那个人的内容，写出去的东西
 * 却会算到后来的人头上。所以在几个时候问一次“我现在是谁”，和打开这一页的不是同一个人就离开。
 */

/** 没有别的动静时，看得见的页面隔这么久问一次。引导页这类没有实时连接的，只靠它知道登录没了。 */
const CHECK_EVERY_MS = 20_000;

/** 离开用整页加载，不用站内跳转：内存里上一个人的内容、连接和没答完的对话一起丢掉。 */
type Leave = (path: string) => void;
const loadPage: Leave = (path) => window.location.replace(path);

/**
 * 打开这一页的人。单独记着，不看查询缓存：缓存随时可能被别处重新读成后来的人，页面上的内容却还是原来
 * 那个人的。没登录的页面没有。
 */
let pageUserId: string | undefined;
let checking: Promise<void> | undefined;
export type SessionEvent = "lost" | "switched";
const sessionListeners = new Set<(event: SessionEvent) => void>();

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

/** 问一次现在是谁。同时来的几次合成一次；问不到（断网、服务器在重启）就当没问过，页面不动。 */
export function checkSession(leave: Leave = loadPage): Promise<void> {
  checking ??= compare(leave).finally(() => {
    checking = undefined;
  });
  return checking;
}

async function compare(leave: Leave): Promise<void> {
  const opened = pageUserId;
  if (!opened) return;
  let now: AuthenticatedUser | null;
  try {
    now = await currentUser();
  } catch {
    return;
  }
  // 问的时候这一页已经自己退出或换人了，就不用管。
  if (now?.id === opened || pageUserId !== opened) return;
  const kind: SessionEvent = now ? "switched" : "lost";
  for (const listener of sessionListeners) listener(kind);
  forgetSession();
  clearSkin();
  if (now) return leave("/");
  const back = safeReturnPath(
    `${window.location.pathname}${window.location.search}`,
  );
  leave(back ? `/sign?redirect=${encodeURIComponent(back)}` : "/sign");
}

/** 读写被答 401 时问一次：可能是登录没了，也可能只是那一处不让用，所以不凭 401 直接离开。 */
export function checkSessionIfRefused(error: unknown): void {
  if (error instanceof RequestError && error.status === 401)
    void checkSession();
}

/** 登录后的每一页都挂着：回到这一页时问一次，看得见的时候隔一会儿问一次。 */
export function SessionWatch() {
  const queryClient = useQueryClient();
  useEffect(() => {
    pageUserId = queryClient.getQueryData<AuthenticatedUser | null>(
      authKeys.currentUser(),
    )?.id;
    const check = () => {
      if (document.visibilityState === "visible") void checkSession();
    };
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      pageUserId = undefined;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [queryClient]);
  return null;
}
