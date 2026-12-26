import { useEffect, useRef, useState } from "react";
import { rememberForSession } from "@/lib/session-memory";
import { readCompat, writeCompat } from "@/lib/storage-compat";
import { useConversation } from "./conversation";

/**
 * Carrying on with the task an app card interrupted, once the app is ready, without the person
 * having to type their question again.
 *
 * WHY NOT THE HANDOFF RESUME. `handoff-resume.ts` answers a browser tool call that is still open:
 * the turn is paused inside the call, and resuming hands that call its result. An app card is drawn
 * from a call that has already answered — a refusal, or `show_app_access` — and the turn it was in
 * has ended with the Bot saying what it needs. There is nothing open to answer. What carries the
 * task on is simply the next turn, so that is what this sends: one short message, as the person,
 * through the same `ask` a button inside any transcript card uses.
 *
 * A MESSAGE RATHER THAN A HIDDEN RUN, deliberately. It is what the person would have typed, it
 * shows in the transcript so nobody wonders why the Bot started again, and it reaches the Bot with
 * the whole conversation behind it, so the Bot picks up the task it had stopped on. A run with no
 * new message would have the model guessing why it was woken.
 *
 * ONCE, AND ONLY WHILE NOTHING ELSE HAS HAPPENED. The card counts as the latest thing only while
 * the person has said nothing since it, has nothing queued, and the Bot is not working (see
 * `ChatTranscript`). A person who moved on is not dragged back to an older task. And it is sent
 * once per card, across re-renders, remounts and other tabs on this browser, by a mark kept in
 * `localStorage` under the tool call the card was drawn for, set before the message is sent.
 *
 * SEEN, OR OFFERED. A card that watched the app go from blocked to ready carries on by itself: the
 * person was here, and the change is what they were waiting for. A card drawn already ready, in a
 * conversation opened after the change (an admin approved overnight), cannot know the person still
 * wants the task done, so it offers Continue and leaves it to them.
 *
 * AND ONLY A TASK OF THIS VISIT. Seeing the change is not enough for a card read back from the
 * history: an account that was disabled and restored, or signed in to another way, must not have what
 * it was doing before made up for it (docs/phone-tasks.md), and a computer that dials in by itself is
 * not the person asking again. So this page must have been there when the Bot asked
 * ({@link sawAsked}), or the person must have pressed something on the card in it. Kept in memory and
 * dropped with the sign-in, so a reload, another tab and the next sign-in all get the button.
 *
 * ONCE LEFT TO THEM, IT STAYS WITH THEM. A computer goes to sleep and wakes, a network drops and comes
 * back: what is ready turns not ready and ready again. Where Continue was drawn and nobody pressed it,
 * that is not the change the person was waiting for ({@link leaveToThem}).
 */

/** Where an app card sits in its conversation, as the transcript knows it. */
export type CardPlace = {
  /** The tool call the card was drawn for: what "only once" is counted against. */
  toolCallId: string;
  /** Nothing said or queued since the card, and the Bot is not working. */
  latest: boolean;
  /**
   * The Bot went on after this call, in the same turn, and got something done. It may have finished the
   * task without what the card asks for, so a card that knows it never asks for more by itself.
   */
  workedAfter?: boolean;
};

const MARK = "xiongbao:carried-on:";

/** Marks kept here as well, for a browser that refuses `localStorage` (a private window, a policy). */
const carriedHere = new Set<string>();

function hasCarriedOn(toolCallId: string): boolean {
  if (carriedHere.has(toolCallId)) return true;
  try {
    return readCompat(MARK + toolCallId) !== null;
  } catch {
    return false;
  }
}

/** Mark this card as carried on. False when something already had: this caller must not send. */
function markCarriedOn(toolCallId: string): boolean {
  if (hasCarriedOn(toolCallId)) return false;
  carriedHere.add(toolCallId);
  try {
    writeCompat(MARK + toolCallId, new Date().toISOString());
  } catch {
    // The in-memory mark still holds for this tab.
  }
  return true;
}

/** Tool calls this page was there for, and cards acted on in it, since the person signed in. */
const ofThisVisit = new Set<string>();
/** Cards that left it to the person since then, and were not acted on after. */
const leftToThem = new Set<string>();
rememberForSession(() => {
  ofThisVisit.clear();
  leftToThem.clear();
});

/** The Bot is making this call now, in front of the person, or they pressed something on its card. */
export function sawAsked(toolCallId: string): void {
  ofThisVisit.add(toolCallId);
  leftToThem.delete(toolCallId);
}

/**
 * This card offered to go on and was not pressed, or the person said no on it: whatever becomes ready
 * afterwards, going on is theirs to say, until they press something on it again ({@link sawAsked}).
 */
export function leaveToThem(toolCallId: string): void {
  leftToThem.add(toolCallId);
}

/** What is sent as the person when the task carries on. Short, and true whoever made it ready. */
export function carryOnMessage(app: string): string {
  return `${app} 已经可以用了，请继续刚才的任务。`;
}

/**
 * Carry on when this card's app becomes ready, or offer to.
 *
 * `ready` is null until the card knows; only a known `false` counts as having seen the app blocked.
 * `blockedWhenAsked` says whether the app was out of reach when the Bot asked — what lets a card
 * drawn already ready offer Continue only where something changed since. Returns `carried` once
 * this card has carried on (here or in another tab), `offer` when a Continue is worth drawing, and
 * `byItself` when none will be needed.
 */
export function useCarryOn({
  place,
  ready,
  blockedWhenAsked,
  waited = false,
  hold = false,
  askFirst = false,
  before,
  app,
  message,
}: {
  place: CardPlace | undefined;
  ready: boolean | null;
  blockedWhenAsked: boolean;
  /** The person set about making it ready from this card, in this page: as good as having seen it change. */
  waited?: boolean;
  /**
   * What became ready is not what the person chose, or they chose to go without: never carry on for
   * them. Continue is offered instead, for them to press.
   */
  hold?: boolean;
  /**
   * This card never carries on by itself, and does not say it will: the task may be done already, or
   * they said no to the same thing earlier in this conversation.
   */
  askFirst?: boolean;
  /**
   * What has to be settled before the message goes out. If it fails nothing is sent, `error` says why
   * and Continue is offered; answering `false` sends nothing either, because the person changed their
   * mind while it was being settled, or the same card has gone on in another window. It is given what
   * `offer` was pressed with, and whether nobody pressed and the card carries on by itself.
   */
  before?: (
    picked: string | undefined,
    byItself: boolean,
  ) => Promise<false | undefined>;
  app: string;
  /** What is sent instead of {@link carryOnMessage}, for something that is not an app. */
  message?: string;
}): {
  carried: boolean;
  offer: ((picked?: string) => void) | null;
  /** Once what it waits for is ready, the task goes on without a press: what the card may promise. */
  byItself: boolean;
  error: Error | null;
} {
  const ask = useConversation()?.ask;
  const sawBlocked = useRef(false);
  // Only re-renders this card once it has sent, so `carried` is read again.
  const [, rerender] = useState(0);
  useEffect(() => {
    if (ready === false) sawBlocked.current = true;
  }, [ready]);

  const toolCallId = place?.toolCallId;
  const carried = toolCallId ? hasCarriedOn(toolCallId) : false;
  const can = Boolean(ask && toolCallId && place?.latest && ready === true);
  const itself = can && !hold;

  const [error, setError] = useState<Error | null>(null);
  const send = () => {
    if (!ask || !toolCallId || !markCarriedOn(toolCallId)) return;
    ask(message ?? carryOnMessage(app));
    rerender((count) => count + 1);
  };
  const settling = useRef(false);
  /** Whether this card, as it is drawn now, may still speak: gone or moved on from, it may not. */
  const may = useRef(false);
  useEffect(() => {
    may.current = can;
    return () => {
      may.current = false;
    };
  }, [can]);
  const go = async (picked?: string, alone = false) => {
    if (!before) return send();
    if (!can || settling.current || carried) return;
    settling.current = true;
    setError(null);
    try {
      if ((await before(picked, alone)) === false) {
        leaveToThem(toolCallId as string);
        rerender((count) => count + 1);
      } else if (may.current) sendRef.current();
    } catch (failed) {
      setError(failed as Error);
    } finally {
      settling.current = false;
    }
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  const goRef = useRef(go);
  goRef.current = go;

  const present =
    !askFirst &&
    toolCallId !== undefined &&
    !leftToThem.has(toolCallId) &&
    (waited || ofThisVisit.has(toolCallId));
  const seen = present && (waited || sawBlocked.current);
  useEffect(() => {
    if (itself && present && (waited || sawBlocked.current))
      void goRef.current(undefined, true);
  }, [itself, present, waited]);

  const offered =
    can && !carried && blockedWhenAsked && (hold || error !== null || !seen);
  /** What is offered is to go on with what they wait for, not to take something else instead. */
  const left = offered && (!hold || error !== null);
  useEffect(() => {
    if (left && toolCallId) leaveToThem(toolCallId);
  }, [left, toolCallId]);

  return {
    carried,
    offer: offered ? (picked) => void go(picked) : null,
    byItself: Boolean(place?.latest) && present,
    error,
  };
}
