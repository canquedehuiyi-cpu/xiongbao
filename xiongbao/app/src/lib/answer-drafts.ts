import { useCallback, useSyncExternalStore } from "react";
import { usePageAccount } from "@/lib/auth/page-account";
import { rememberForSession } from "@/lib/session-memory";

/**
 * 写给员工提问的回答，送到了才删。对话以外的几处（任务看板的卡片、「等你处理」、待审批）没有对话可以把没送到的话列
 * 出来，框子又可能一按就不在了（卡片先挪走），所以字不放在框里：断网、登录没了、离开这一页，回来还在那个问题下面。
 *
 * 一个账号一个问题一份，换了账号读不到。**从不自己发**：只是把字放回框里，由本人再按一次；同一个问题服务器只收一次
 * 回答，按两次也不会做两遍。
 */

const PREFIX = "xiongbao:answer:";
/** 和没发出去的话（`channels/unsent.ts`）留一样久。 */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

type Draft = { text: string; at: number };

/** 浏览器存不下时，以及还不知道是谁时，放在这里。 */
const memory = new Map<string, string>();
const listeners = new Set<() => void>();

// 还不知道是谁的那一份没有主人，不留给这一页上下一个登录的人。
rememberForSession(() => {
  for (const key of memory.keys())
    if (key.startsWith(keyOf(undefined, ""))) memory.delete(key);
  changed();
});

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function keyOf(accountId: string | undefined, questionId: string): string {
  return `${PREFIX}${encodeURIComponent(accountId ?? "")}:${encodeURIComponent(questionId)}`;
}

function changed(): void {
  for (const listener of [...listeners]) listener();
}

function parse(raw: string | null | undefined): Draft | null {
  if (!raw) return null;
  try {
    const { text, at } = JSON.parse(raw) as Partial<Draft>;
    return typeof text === "string" &&
      typeof at === "number" &&
      Date.now() - at <= KEEP_MS
      ? { text, at }
      : null;
  } catch {
    return null;
  }
}

function read(key: string): string {
  let raw = memory.get(key);
  try {
    raw ??= storage()?.getItem(key) ?? undefined;
  } catch {
    // 读不到就当没写过。
  }
  return parse(raw)?.text ?? "";
}

function drop(key: string): void {
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // 内存里的已经删了。
  }
}

function keys(): string[] {
  const found = new Set(memory.keys());
  try {
    const store = storage();
    for (let index = 0; index < (store?.length ?? 0); index++) {
      const key = store?.key(index);
      if (key?.startsWith(PREFIX)) found.add(key);
    }
  } catch {
    // 只有内存里的。
  }
  return [...found];
}

function write(accountId: string | undefined, key: string, text: string) {
  if (!text) drop(key);
  else {
    const raw = JSON.stringify({ text, at: Date.now() } satisfies Draft);
    memory.set(key, raw);
    try {
      const store = accountId === undefined ? null : storage();
      if (store) {
        store.setItem(key, raw);
        memory.delete(key);
      }
    } catch {
      // 满了、被禁用：这一页的内存里有。
    }
  }
  changed();
}

/** 这个问题了结了（答了，或者放下了），写了一半的也不要了。问题的编号只属于一个人，不用管是谁。 */
export function forgetAnswerDraft(questionId: string): void {
  const ending = `:${encodeURIComponent(questionId)}`;
  for (const key of keys()) if (key.endsWith(ending)) drop(key);
  changed();
}

function watch(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener();
  };
  // 早就过期的，顺手清掉。
  for (const key of keys()) if (read(key) === "") drop(key);
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** 一个问题下面那个回答框里的字，和改它的办法。`hereOnly`：浏览器没存下，关掉这一页就没了，框子旁边要说一声。 */
export function useAnswerDraft(
  questionId: string,
): [text: string, write: (text: string) => void, hereOnly: boolean] {
  const accountId = usePageAccount();
  const key = keyOf(accountId, questionId);
  const text = useSyncExternalStore(
    watch,
    () => read(key),
    () => "",
  );
  return [
    text,
    useCallback(
      (next: string) => write(accountId, key, next),
      [accountId, key],
    ),
    // 还不知道是谁的那一会儿不说：认出来以后写的就存下了。
    accountId !== undefined && text !== "" && memory.has(key),
  ];
}
