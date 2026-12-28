import { useEffect, useRef, useState } from "react";
import { isLastTurn } from "@/lib/channels/turn-end";
import { rememberForSession } from "@/lib/session-memory";
import { readCompat, removeCompat, writeCompat } from "@/lib/storage-compat";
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
 * `localStorage` under the tool call the card was drawn for, set before the message is sent. It is taken off
 * again only if the message certainly never reached the server, and then Continue is theirs to press. Where
 * the line broke before the first answer nobody here knows: the server follows a turn it took in to its end,
 * so a second Continue could have the work done twice. The card says that it does not know instead
 * (`unsure`).
 *
 * PRESSED, OR OFFERED. A card goes on by itself in one case only: the person pressed the button on it that
 * makes ready what it asks for, in this page, not long ago ({@link actedOnCard}), and now it is ready. That
 * press said they want the task done, so they are not asked twice. Nobody pressed, and it became ready all
 * the same (an administrator switched the app on, an old computer woke up): the card offers Continue, and
 * going on is one press of theirs. What becomes ready by itself says nothing about the person, who may have
 * paused the employee, cancelled the task or walked away meanwhile, and every rule for telling those apart
 * from still waiting has let another one through.
 *
 * AND ONLY AFTER A TURN THAT ENDED AS TURNS DO. A turn the person stopped, one in which they said no to
 * a step, one that waits for their answer, one that failed or ran out of time: each is a place where the
 * next word is theirs, and a sentence sent as them would take it (it even lifts the rule that what they
 * declined is not asked for again). There are more such endings than anybody lists, so none is listed
 * here: this page must have watched the turn end well (`lib/channels/turn-end.ts`), and the turn must have
 * done nothing but ask for what the card asks for ({@link CardPlace.settled}). Anything else, the unknown
 * included, gets the button. And the server is asked last ({@link isLastTurn}): what has happened to the
 * conversation or the task since may not have reached this page.
 *
 * What is sent then says that it was sent by itself ({@link sentByItself}): the employee may have asked
 * something in words, and this is no answer to it.
 *
 * ONCE LEFT TO THEM, IT STAYS WITH THEM. A computer goes to sleep and wakes, a network drops and comes
 * back: what is ready turns not ready and ready again. Where Continue was drawn, or the going on was
 * refused, the press before it is used up ({@link leaveToThem}).
 */

/** Where an app card sits in its conversation, as the transcript knows it. */
export type CardPlace = {
  /** The tool call the card was drawn for: what "only once" is counted against. */
  toolCallId: string;
  /** Nothing said or queued since the card, and the Bot is not working. */
  latest: boolean;
  /**
   * This card is all its turn came to: the Bot asked for one thing on it and did nothing else
   * (`cardOfTurn` in `chat-transcript.tsx`). Absent when it is not known.
   */
  settled?: boolean;
};

const MARK = "xiongbao:carried-on:";

/** Marks kept here as well, for a browser that refuses `localStorage` (a private window, a policy). */
const carriedHere = new Set<string>();
rememberForSession(() => carriedHere.clear());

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

/** The mark of a card whose message may or may not have reached the server. */
const UNSURE = "unsure";
const unsureHere = new Set<string>();
rememberForSession(() => unsureHere.clear());

function isUnsure(toolCallId: string): boolean {
  if (unsureHere.has(toolCallId)) return true;
  try {
    return readCompat(MARK + toolCallId) === UNSURE;
  } catch {
    return false;
  }
}

function markUnsure(toolCallId: string): void {
  unsureHere.add(toolCallId);
  try {
    writeCompat(MARK + toolCallId, UNSURE);
  } catch {
    // Said in this tab, then.
  }
}

/** What a card says then, in place of saying that the employee is on it. */
export const UNSURE_CARRIED_ON =
  "不确定刚才那一句有没有送到，员工可能已经接着做了。没有动静的话，再跟他说一次。";

/** What this card said for the person never reached the server: going on is theirs to press again. */
function notCarriedOn(toolCallId: string): void {
  carriedHere.delete(toolCallId);
  try {
    removeCompat(MARK + toolCallId);
  } catch {
    // Refused as the mark itself was: there is none kept there.
  }
  leaveToThem(toolCallId);
}

/**
 * When the person pressed something on a card, in this page, to make ready what it asks for. Dropped with
 * the sign-in, so a reload, another tab and the next sign-in all get the button.
 */
const pressed = new Map<string, number>();
rememberForSession(() => pressed.clear());

/** How long a press stands for wanting the task done: enough to install and sign in, not for coming back later. */
const PRESS_COUNTS_MS = 30 * 60_000;

/** How much longer the press on this card counts; 0 when there is none that does. */
const pressLasts = (toolCallId: string | undefined): number => {
  const at = toolCallId === undefined ? undefined : pressed.get(toolCallId);
  return at === undefined ? 0 : Math.max(0, at + PRESS_COUNTS_MS - Date.now());
};

/** The person pressed something on this card to make ready what it asks for. Answers which press it was. */
export function actedOnCard(toolCallId: string): number {
  const at = Date.now();
  pressed.set(toolCallId, at);
  return at;
}

/** The press on this card that it may still go on after, as {@link actedOnCard} answered it. */
export const pressOn = (toolCallId: string): number | undefined =>
  pressed.get(toolCallId);

/**
 * This card offered to go on and was not pressed, or the person said no on it: whatever becomes ready
 * afterwards, going on is theirs to say, until they press something on it again ({@link actedOnCard}).
 */
export function leaveToThem(toolCallId: string): void {
  pressed.delete(toolCallId);
}

/** What is sent as the person when the task carries on. Short, and true whoever made it ready. */
export function carryOnMessage(app: string): string {
  return `${app} 已经可以用了，请继续刚才的任务。`;
}

/** The same, sent without a press: no answer to anything the employee asked in words meanwhile. */
export function sentByItself(message: string): string {
  return `${message}（这句是弄好以后自动发出的。你问过我的，我还没有回答。）`;
}

/**
 * Carry on when this card's app becomes ready, or offer to.
 *
 * `ready` is null until the card knows. `blockedWhenAsked` says whether the app was out of reach when the
 * Bot asked — what lets a card drawn already ready offer Continue only where something changed since.
 * Returns `carried` once this card has carried on (here or in another tab), `offer` when a Continue is
 * worth drawing, and `byItself` when none will be needed.
 */
export function useCarryOn({
  place,
  ready,
  blockedWhenAsked,
  hold = false,
  askFirst = false,
  before,
  app,
  message = carryOnMessage(app),
}: {
  place: CardPlace | undefined;
  ready: boolean | null;
  blockedWhenAsked: boolean;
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
   * `offer` was pressed with, and whether the card carries on by itself. It is left to it then to ask
   * whether the turn is still the last one; without it, that is asked here.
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
  /** It has carried on, but whether the server heard it is not known ({@link UNSURE_CARRIED_ON}). */
  unsure: boolean;
  offer: ((picked?: string) => void) | null;
  /** They pressed, and once what it waits for is ready the task goes on: what the card may promise. */
  byItself: boolean;
  /** The server is being asked, or the turn that has just ended is still looked at: nothing to press yet. */
  busy: boolean;
  error: Error | null;
} {
  const conversation = useConversation();
  const ask = conversation?.ask;
  const turn = conversation?.turn?.how;
  // Only re-renders this card once something kept outside it has changed, so that is read again.
  const [, rerender] = useState(0);

  const toolCallId = place?.toolCallId;
  const carried = toolCallId ? hasCarriedOn(toolCallId) : false;
  // A turn that has just ended is still being looked at: neither spoken for nor left to them yet.
  const can = Boolean(
    ask && toolCallId && place?.latest && ready === true && turn !== "checking",
  );

  const [error, setError] = useState<Error | null>(null);
  const [settling, setSettling] = useState(false);
  const send = (words: string) => {
    if (!ask || !toolCallId || !markCarriedOn(toolCallId)) return;
    ask(words, (how) => {
      if (how === "unsent") notCarriedOn(toolCallId);
      else markUnsure(toolCallId);
      rerender((count) => count + 1);
    });
    rerender((count) => count + 1);
  };
  const underway = useRef(false);
  /** Whether this card, as it is drawn now, may still speak: gone or moved on from, it may not. */
  const may = useRef(false);
  useEffect(() => {
    may.current = can;
    return () => {
      may.current = false;
    };
  }, [can]);
  const go = async (picked?: string, alone = false) => {
    if (!before && !alone) return send(message);
    if (!can || underway.current || carried) return;
    underway.current = true;
    setSettling(true);
    setError(null);
    try {
      const yes = before
        ? (await before(picked, alone)) !== false
        : await isLastTurn(conversation?.turn);
      if (!yes) leaveToThem(toolCallId as string);
      else if (may.current && !alone) sendRef.current(message);
      // Pressed too long ago by now, or no longer theirs to go on with: read again, the server took a while.
      else if (may.current && presentRef.current && pressLasts(toolCallId) > 0)
        sendRef.current(sentByItself(message));
    } catch (failed) {
      leaveToThem(toolCallId as string);
      setError(failed as Error);
    } finally {
      underway.current = false;
      setSettling(false);
      // The press may be used up now, and `settling` may never have been drawn: draw what is left either way.
      rerender((count) => count + 1);
    }
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  const goRef = useRef(go);
  goRef.current = go;
  const presentRef = useRef(false);

  const pressedAt = toolCallId ? pressed.get(toolCallId) : undefined;
  const present =
    pressLasts(toolCallId) > 0 &&
    !askFirst &&
    turn === "well" &&
    place?.settled === true;
  presentRef.current = present;
  const alone = can && !hold && present;
  useEffect(() => {
    if (alone) void goRef.current(undefined, true);
  }, [alone]);
  // The promise that it goes on by itself ends with the press it rests on.
  useEffect(() => {
    if (pressedAt === undefined) return;
    const over = setTimeout(
      () => rerender((count) => count + 1),
      pressedAt + PRESS_COUNTS_MS - Date.now(),
    );
    return () => clearTimeout(over);
  }, [pressedAt]);

  const offered =
    can && !carried && blockedWhenAsked && (hold || error !== null || !present);
  /** What is offered is to go on with what they wait for, not to take something else instead. */
  const left = offered && (!hold || error !== null);
  useEffect(() => {
    if (left && toolCallId) leaveToThem(toolCallId);
  }, [left, toolCallId]);

  return {
    carried,
    unsure: carried && isUnsure(toolCallId as string),
    offer: offered ? (picked) => void go(picked) : null,
    byItself: Boolean(place?.latest) && present,
    busy: settling || turn === "checking",
    error,
  };
}
