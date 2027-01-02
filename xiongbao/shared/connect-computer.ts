/**
 * Offering to connect the person's own computer, at the moment a task needs it.
 *
 * Nobody is asked to connect a computer to start chatting (2026-12-26). The desktop and local-app tools
 * are offered only once a machine is paired, so without this a Bot asked for something on the person's
 * computer has no tool to be refused and could only say it cannot: this call is what draws the card.
 */
export const OFFER_CONNECT_COMPUTER_TOOL = "offer_connect_computer";

/**
 * What the call answers when the computer came on by itself since the turn began: there is nothing to
 * offer, and the Bot does the task in this same turn. The page knows it by these words and draws no
 * card: one drawn here would ask the Bot, in the person's name, for what it has just done.
 */
export const COMPUTER_ALREADY_CONNECTED =
  "对方已经连接了电脑，不用再展示卡片。请直接用电脑上的工具继续。";

/**
 * What the web page opens to ask the desktop client for its own 「连接这台电脑」 window. The client
 * answers it itself (`desktop-device/src-tauri/src/workspace.rs`, `CONNECT_PATH`); no server serves it,
 * and it carries nothing.
 */
export const DEVICE_CLIENT_CONNECT_PATH = "/__xiongbao-device/connect";

/** 「暂不」以后替人发出的那一句，员工换个办法接着做。 */
export const WITHOUT_COMPUTER_MESSAGE = "先不连接电脑，请用别的办法继续。";

type ConnectTurnMessage = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolCalls?: readonly {
    id?: string;
    function?: { name?: string };
  }[];
};

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        (part as { type?: unknown }).type === "text" &&
        "text" in part &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

/**
 * The latest `offer_connect_computer` call in the turn ending at `endExclusive` (after `startInclusive`)
 * that actually drew a card (whose tool answer, if present, is not `COMPUTER_ALREADY_CONNECTED`).
 */
function offeredConnectCardInRange(
  messages: readonly ConnectTurnMessage[],
  startInclusive: number,
  endExclusive: number,
): string | null {
  const answers = new Map<string, string>();
  for (let i = startInclusive; i < endExclusive; i++) {
    const message = messages[i];
    if (message?.role === "tool" && typeof message.toolCallId === "string") {
      answers.set(message.toolCallId, messageText(message.content));
    }
  }
  for (let i = endExclusive - 1; i >= startInclusive; i--) {
    const calls = messages[i]?.toolCalls;
    if (!Array.isArray(calls)) continue;
    for (let j = calls.length - 1; j >= 0; j--) {
      const call = calls[j];
      if (
        call?.function?.name !== OFFER_CONNECT_COMPUTER_TOOL ||
        typeof call.id !== "string"
      )
        continue;
      if (answers.get(call.id) === COMPUTER_ALREADY_CONNECTED) continue;
      return call.id;
    }
  }
  return null;
}

/**
 * Whether `messages` represents the automatic continuation turn right after declining a
 * `offer_connect_computer` card (`暂不` -> `WITHOUT_COMPUTER_MESSAGE`).
 *
 * Used on the server to withhold `offer_connect_computer` during that single continuation turn even
 * if the model insists on re-offering it, while leaving later user turns (or clicking `重新选择`)
 * completely unaffected.
 */
export function isConnectComputerDeclineTurn(
  messages: readonly ConnectTurnMessage[],
): boolean {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return false;
  if (
    messageText(messages[lastUser]?.content).trim() !== WITHOUT_COMPUTER_MESSAGE
  )
    return false;
  let prevUser = -1;
  for (let i = lastUser - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      prevUser = i;
      break;
    }
  }
  return offeredConnectCardInRange(messages, prevUser + 1, lastUser) !== null;
}

/**
 * The `offer_connect_computer` card id that is still the active decision for the conversation:
 * either drawn in the latest turn (no user message after it) or immediately followed only by its
 * own `WITHOUT_COMPUTER_MESSAGE` continuation turn. Returns null once the user moves on.
 */
export function activeConnectOfferCard(
  messages: readonly ConnectTurnMessage[],
): string | null {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUser = i;
      break;
    }
  }
  const latestCard = offeredConnectCardInRange(
    messages,
    lastUser + 1,
    messages.length,
  );
  if (latestCard) return latestCard;
  if (lastUser < 0) return null;
  if (
    messageText(messages[lastUser]?.content).trim() !== WITHOUT_COMPUTER_MESSAGE
  )
    return null;
  let prevUser = -1;
  for (let i = lastUser - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      prevUser = i;
      break;
    }
  }
  return offeredConnectCardInRange(messages, prevUser + 1, lastUser);
}
