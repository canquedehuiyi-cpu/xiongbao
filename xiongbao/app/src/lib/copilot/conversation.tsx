import { createContext, type ReactNode, useContext, useMemo } from "react";
import { saveReturnPoint } from "@/components/channels/composer/draft";
import type { TurnEnd } from "@/lib/channels/turn-end";

/**
 * Lets transcript-rendered components add a user turn back into the containing conversation.
 */

/** A message that got no answer at all: `unsent` never reached the server, `unknown` may have. */
export type SendFailure = "unsent" | "unknown";

type Conversation = {
  /** Which conversation this is, where it is one that is kept. */
  id?: string | undefined;
  /** Submit a user turn from a transcript-rendered component. `failed`: nothing was heard of it. */
  ask: (text: string, failed?: (how: SendFailure) => void) => void;
  /**
   * Called on the way out to a settings page a card links to in this same tab: that page then offers
   * the way back here, and what was typed and not sent is kept (`saveReturnPoint`).
   */
  leave: () => void;
  /** How its last turn ended, as far as this page saw it; absent when it did not. */
  turn?: TurnEnd | undefined;
};

const ConversationContext = createContext<Conversation | null>(null);

export function ConversationProvider({
  accountId,
  ask,
  channelId,
  turn,
  children,
}: {
  ask: (text: string, failed?: (how: SendFailure) => void) => void;
  /** The conversation to come back to. Without one, leaving records nothing. */
  channelId?: string;
  accountId?: string;
  turn?: TurnEnd | undefined;
  children: ReactNode;
}) {
  const how = turn?.how;
  const threadId = turn?.how === "well" ? turn.threadId : undefined;
  const runId = turn?.how === "well" ? turn.runId : undefined;
  // Keep context identity stable across unrelated composer renders.
  const value = useMemo(
    () => ({
      id: channelId,
      ask,
      leave: () => {
        if (channelId)
          saveReturnPoint(channelId, accountId ? { accountId } : undefined);
      },
      turn:
        how === "well"
          ? threadId && runId
            ? { how, threadId, runId }
            : undefined
          : how && { how },
    }),
    [ask, channelId, accountId, how, threadId, runId],
  );
  return (
    <ConversationContext.Provider value={value}>
      {children}
    </ConversationContext.Provider>
  );
}

/** The conversation this component is drawn in, if it is drawn in one. */
export function useConversation(): Conversation | null {
  return useContext(ConversationContext);
}
