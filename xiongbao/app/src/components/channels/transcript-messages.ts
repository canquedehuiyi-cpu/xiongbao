import type { Message } from "@ag-ui/core";
import type { Attachment } from "@copilotkit/react-core/v2";
import type { UnsentMessage } from "@/lib/channels/unsent";
import { rememberForSession } from "@/lib/session-memory";

/**
 * What a transcript shows while a brand-new channel is still joining.
 *
 * NOT DECIDED ON `messages.length`: the runtime replaces its messages wholesale, so the seed would
 * be dropped on the first assistant token with the person's own turn already gone. A role rather
 * than an id, because the agent's copy and the restored copy each mint their own.
 */
export function transcriptMessages(
  messages: readonly Message[],
  seed: Message | null,
): readonly Message[] {
  if (seed === null) {
    return messages;
  }
  if (messages.some((message) => message.role === "user")) {
    return messages;
  }
  return [seed, ...messages];
}

/** The person's message, in the shape the transcript and the agent both take. */
export function seedMessage(text: string, id: string): Message {
  return { id, role: "user", content: text };
}

/**
 * The message a channel was created by, waiting for the screen that will send it.
 *
 * A module-level map rather than router state because `HistoryState` is an empty interface and
 * typing a value into it means augmenting `@tanstack/history`, which is not a dependency of this
 * app. It also earns something router state would not give: taking is destructive, so a component
 * that mounts twice cannot send the same message twice.
 *
 * Deliberately not persisted. A reload finds nothing here: by then the message is in the thread and
 * arrives through the normal replay, or it is kept as one that was not sent (`lib/channels/unsent.ts`),
 * for the person to send.
 */
export type FirstMessage = {
  /**
   * The words, with a `/` skill still at their start as `/<command>`: the server finds the skill
   * there and gives the Bot its instructions, for the first message as for every later one.
   */
  text: string;
  /**
   * 随第一条消息发的附件，已经传进这个对话（新对话页上先放在本地、对话建好后才上传的那些，见
   * `lib/channels/start.ts`）。和以后的消息带的附件同一个样子，发的时候也走同一条路。没有附件时不带这个
   * 字段，从前存下的那种只有字的第一条消息照旧能读。
   */
  attachments?: Attachment[];
  /** 为它留着的那一条（`lib/channels/unsent.ts`）：打开对话以前整页刷新了，字和附件也还在。 */
  kept?: UnsentMessage;
};

const firstMessages = new Map<string, FirstMessage>();
rememberForSession(() => firstMessages.clear());

export function stashFirstMessage(
  channelId: string,
  text: string,
  attachments: readonly Attachment[] = [],
  kept?: UnsentMessage,
): void {
  firstMessages.set(channelId, {
    text,
    ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    ...(kept ? { kept } : {}),
  });
}

/** Read the pending first message and forget it. Null for a channel opened any other way. */
export function takeFirstMessage(channelId: string): FirstMessage | null {
  const message = firstMessages.get(channelId) ?? null;
  firstMessages.delete(channelId);
  return message;
}
