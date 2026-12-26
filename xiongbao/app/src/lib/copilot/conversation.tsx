import { createContext, type ReactNode, useContext, useMemo } from "react";
import { saveReturnPoint } from "@/components/channels/composer/draft";

/**
 * Lets transcript-rendered components add a user turn back into the containing conversation.
 */

type Conversation = {
  /** Which conversation this is, where it is one that is kept. */
  id?: string | undefined;
  /** Submit a user turn from a transcript-rendered component. */
  ask: (text: string) => void;
  /**
   * Called on the way out to a settings page a card links to in this same tab: that page then offers
   * the way back here, and what was typed and not sent is kept (`saveReturnPoint`).
   */
  leave: () => void;
};

const ConversationContext = createContext<Conversation | null>(null);

export function ConversationProvider({
  ask,
  channelId,
  children,
}: {
  ask: (text: string) => void;
  /** The conversation to come back to. Without one, leaving records nothing. */
  channelId?: string;
  children: ReactNode;
}) {
  // Keep context identity stable across unrelated composer renders.
  const value = useMemo(
    () => ({
      id: channelId,
      ask,
      leave: () => {
        if (channelId) saveReturnPoint(channelId);
      },
    }),
    [ask, channelId],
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
