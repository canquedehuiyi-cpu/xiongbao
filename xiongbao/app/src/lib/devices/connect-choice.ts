import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { actedOnCard } from "@/lib/copilot/carry-on";
import { rememberForSession } from "@/lib/session-memory";
import { readCompat, removeCompat, writeCompat } from "@/lib/storage-compat";
import { sayOnCard } from "./mutations";
import { askToConnectThisComputer } from "./this-computer";

/**
 * 对话里那张「要用到你的电脑」卡片上，这个人选了什么。按卡片（工具调用的 id）记在这个浏览器里，刷新、去设置页
 * 再回来、开着另一个标签页，都是同一个答案。
 *
 * 记它只为一件事：员工接着做，得是因为他点了连接、而且他选的那台连上了。没有点过、选了「连接这台电脑」又取消、
 * 或者点了「暂不」，这时旧电脑正好上线，都不能替他接着做。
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

/**
 * 这一页里选的，同时也给存不了东西的浏览器（无痕窗口）兜底。退出登录就忘掉：同一页里再登录进来，以前点过的
 * 「连接」不算他刚刚点的。
 */
const chosenHere = new Map<string, string>();

/**
 * 这段对话里点过「暂不」的那张卡。员工再问一次是另一张卡，可他说过的话还算：第二张只给按钮，旧电脑自己上线不替他
 * 接着做，直到他在哪一张上又点了连接或者继续。
 */
const DECLINED = "xiongbao:connect-declined:";
/** 只给存不了东西的浏览器用。 */
const declinedHere = new Map<string, string>();

rememberForSession(() => {
  chosenHere.clear();
  declinedHere.clear();
});

/** 群里的卡片没有所属的对话，也从不替人说话，不用记。 */
const declinedIn = (conversationId: string | undefined) =>
  conversationId
    ? (readCompat(DECLINED + conversationId) ??
      declinedHere.get(conversationId) ??
      null)
    : null;

function setDeclined(
  conversationId: string | undefined,
  toolCallId: string | null,
) {
  if (!conversationId) return;
  declinedHere.delete(conversationId);
  if (toolCallId === null) return removeCompat(DECLINED + conversationId);
  writeCompat(DECLINED + conversationId, toolCallId);
  if (readCompat(DECLINED + conversationId) !== toolCallId)
    declinedHere.set(conversationId, toolCallId);
}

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

/** `toolCallId` 是空的（群里的卡片）就只在这一页里找。 */
const stored = (key: string, toolCallId: string | undefined) =>
  (toolCallId ? readCompat(KEY + toolCallId) : null) ??
  chosenHere.get(key) ??
  null;

function store(
  key: string,
  toolCallId: string | undefined,
  conversationId: string | undefined,
  next: ConnectChoice,
) {
  const said = JSON.stringify(next);
  chosenHere.set(key, said);
  if (toolCallId) {
    writeCompat(KEY + toolCallId, said);
    const card = { card: toolCallId, conversation: conversationId };
    if (next.kind === "later") {
      setDeclined(conversationId, toolCallId);
      // 他的另一个窗口（设备端、浏览器各存各的）也不能替他接着做。
      sayOnCard({ ...card, said: "later" });
    }
    // 又点了连接，这张卡就重新等着它；「重新选择」还没有选，不算。
    else if (next.kind !== "open") {
      setDeclined(conversationId, null);
      sayOnCard({ ...card, said: "connect", press: actedOnCard(toolCallId) });
    }
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** 画在页面上的卡片，各自在设备端里被「暂不」以后要做的事。 */
const drawn = new Map<string, () => void>();

export function readConnectChoice(
  toolCallId: string | undefined,
): ConnectChoice | null {
  if (!toolCallId) return null;
  return parse(stored(toolCallId, toolCallId));
}

export function subscribeConnectChoice(changed: () => void) {
  return subscribe(changed);
}

export function reopenConnectChoice(
  toolCallId: string,
  conversationId: string | undefined,
) {
  store(toolCallId, toolCallId, conversationId, { kind: "open" });
}

function subscribe(changed: () => void) {
  window.addEventListener("storage", changed);
  window.addEventListener(CHANGED, changed);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener(CHANGED, changed);
  };
}

export function useConnectChoice(
  toolCallId: string | undefined,
  /** 卡片在哪一段对话里；群里的没有。 */
  conversationId: string | undefined,
  /** 他在设备端的窗口里点了「暂不」，而且正是为这张卡片。每请一次最多一次，卡片没画着就不叫。 */
  onDeclined: () => void,
): {
  choice: ConnectChoice | null;
  /** 是在这一页里选的，不是以前留下的。 */
  justNow: boolean;
  /** 这段对话里，他在别的卡片上点过「暂不」，后来也没有改主意。 */
  declinedBefore: boolean;
  /** 他按了「继续」：以前的「暂不」不算了。 */
  goesOn: () => void;
  /** 他改了主意，而页面还没来得及重画：直接去读记着的，别的标签页刚点的也算。 */
  changed: () => boolean;
  choose: (choice: ConnectChoice) => void;
  /** 选「连接这台电脑」：记下来，并请设备端打开它的窗口。 */
  askHere: () => void;
} {
  // 没有工具调用 id 的卡片（群里的）只记在这一页里。
  const own = useId();
  const key = toolCallId ?? own;
  const read = useCallback(() => stored(key, toolCallId), [key, toolCallId]);
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const choice = useMemo(() => parse(raw), [raw]);
  // 单独听：刷新以后又点了同一个，记着的那句话没有变，变的只是「刚刚点的」。
  const readJustNow = useCallback(() => {
    const said = read();
    return said !== null && chosenHere.get(key) === said;
  }, [key, read]);
  const justNow = useSyncExternalStore(subscribe, readJustNow, () => false);
  const readDeclined = useCallback(
    () => declinedIn(conversationId),
    [conversationId],
  );
  const declined = useSyncExternalStore(subscribe, readDeclined, () => null);
  const changed = () => read() !== raw || readDeclined() !== declined;
  const goesOn = useCallback(() => {
    setDeclined(conversationId, null);
    window.dispatchEvent(new Event(CHANGED));
  }, [conversationId]);
  const choose = useCallback(
    (next: ConnectChoice) => store(key, toolCallId, conversationId, next),
    [key, toolCallId, conversationId],
  );
  const latestOnDeclined = useRef(onDeclined);
  latestOnDeclined.current = onDeclined;
  useEffect(() => {
    const declined = () => latestOnDeclined.current();
    drawn.set(key, declined);
    return () => {
      if (drawn.get(key) === declined) drawn.delete(key);
    };
  }, [key]);
  const askHere = useCallback(() => {
    store(key, toolCallId, conversationId, { kind: "here" });
    askToConnectThisComputer(() => {
      // 这期间他在卡片上改了主意（点过「暂不」、又重新选），以卡片上的为准。
      if (parse(stored(key, toolCallId))?.kind !== "here") return;
      store(key, toolCallId, conversationId, { kind: "later" });
      drawn.get(key)?.();
    });
  }, [key, toolCallId, conversationId]);
  return {
    choice,
    justNow,
    declinedBefore: declined !== null && declined !== toolCallId,
    goesOn,
    changed,
    choose,
    askHere,
  };
}
