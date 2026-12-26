import { useCallback, useId, useMemo, useSyncExternalStore } from "react";
import { readCompat, writeCompat } from "@/lib/storage-compat";

/**
 * 对话里那张「要用到你的电脑」卡片上，这个人选了什么。按卡片（工具调用的 id）记在这个浏览器里，刷新、去设置页
 * 再回来、开着另一个标签页，都是同一个答案。
 *
 * 记它只为一件事：员工接着做，得是因为他选的那台连上了。选了「连接这台电脑」又取消，或者点了「暂不」，这时
 * 旧电脑正好上线，不能替他接着做。
 */
export type ConnectChoice =
  /** 连接眼前这台：只有这台连上才算。 */
  | { kind: "here" }
  /** 去连接另一台：选的时候已经在列表里的都不算（`before` 是它们各自配对的时间），新连接的才算。 */
  | { kind: "another"; before: Record<string, string | undefined> }
  /** 先不连接。 */
  | { kind: "later" }
  /** 点过「暂不」又点了「重新选择」，还没有选。 */
  | { kind: "open" };

const KEY = "xiongbao:connect-choice:";
const CHANGED = "xiongbao-connect-choice";

/** 这一页里选的，同时也给存不了东西的浏览器（无痕窗口）兜底。 */
const chosenHere = new Map<string, string>();

function parse(raw: string | null): ConnectChoice | null {
  if (!raw) return null;
  try {
    const said = JSON.parse(raw) as Partial<ConnectChoice> | null;
    if (
      said?.kind === "here" ||
      said?.kind === "later" ||
      said?.kind === "open"
    )
      return { kind: said.kind };
    if (
      said?.kind === "another" &&
      said.before &&
      typeof said.before === "object"
    )
      return { kind: "another", before: said.before };
  } catch {
    // 认不出来就当没选过。
  }
  return null;
}

function subscribe(changed: () => void) {
  window.addEventListener("storage", changed);
  window.addEventListener(CHANGED, changed);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener(CHANGED, changed);
  };
}

export function useConnectChoice(toolCallId: string | undefined): {
  choice: ConnectChoice | null;
  /** 是在这一页里选的，不是以前留下的。 */
  justNow: boolean;
  choose: (choice: ConnectChoice) => void;
} {
  // 没有工具调用 id 的卡片（群里的）只记在这一页里。
  const own = useId();
  const key = toolCallId ?? own;
  const read = useCallback(
    () =>
      (toolCallId ? readCompat(KEY + toolCallId) : null) ??
      chosenHere.get(key) ??
      null,
    [key, toolCallId],
  );
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const choice = useMemo(() => parse(raw), [raw]);
  const choose = useCallback(
    (next: ConnectChoice) => {
      const said = JSON.stringify(next);
      chosenHere.set(key, said);
      if (toolCallId) writeCompat(KEY + toolCallId, said);
      window.dispatchEvent(new Event(CHANGED));
    },
    [key, toolCallId],
  );
  return {
    choice,
    justNow: raw !== null && chosenHere.get(key) === raw,
    choose,
  };
}
