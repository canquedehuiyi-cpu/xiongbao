/**
 * One conversation, one turn at a time, for the turns the server starts by itself.
 *
 * The runner lets a later turn of a conversation supersede the one running there. That is right for a
 * person, who types again because they want something else, and wrong for work nobody is typing: a
 * dispatch (`@`), a routine that comes due, a goal's run, an answer carried on. Two of those starting
 * together, or one coming due while another ran, ended the first half-way: it was written down as not
 * done and nobody did it again.
 *
 * So such a turn takes the conversation first (`PostgresAgentRunner.hold`, across every replica) and
 * gives it back when it is over. A turn that finds it taken has done nothing at all: whoever started it
 * keeps it where it was waiting -- on its queue, given back uncounted -- and asks again a little later.
 * Everything that is asked as work starts (paused, disabled, cancelled, cut off) is asked again then,
 * which is what lets a person call off work that is only waiting.
 *
 * A PERSON'S OWN MESSAGE DOES NOT WAIT FOR SUCH WORK. It goes ahead of it, as it always has; what the turn
 * that made way was asked and had said stays in the conversation. It does wait for work they asked for
 * themselves, whether that is going on or has yet to begin (`PostgresAgentRunner.waitsBehind`): a page is told
 * so ({@link stillAtWork}), and what came from a chat app or as a text is kept until it is over
 * (`delivery/router.ts`).
 */
import { createHash, randomUUID } from "node:crypto";
import { isThreadBusy } from "@xiongbao/toolkit/lease";
import type { WorkQueue } from "../work/queue";

export type ConversationHold = { release(): Promise<void> };

/**
 * One try at a piece of work: the conversation once it is its own, which the caller gives back, and its
 * card. A person who writes just as it starts sends it back to wait with its card open already; ended at
 * a gate after that (paused, cut off), that card is still "before", and nobody else would close it.
 */
export type Try = { held?: ConversationHold; card?: "before" | "now" };

/** Take the conversation for one turn, or throw what {@link conversationBusy} recognises. */
export type HoldConversation = (turn: {
  threadId: string;
  runId: string;
  agentId: string;
}) => Promise<ConversationHold>;

/** How soon work that found its conversation taken asks again, where every try costs the same. */
export const ASK_AGAIN_MS = 3_000;
/** The same, where one asks for a long time by itself: from the first to the second, doubling. */
const ASK_AGAIN_FIRST_MS = 2_000;
const ASK_AGAIN_MAX_MS = 20_000;

/**
 * How long work at the head of its line waits for a conversation that never comes free, before it is
 * called off and the person told. A turn lasts twenty-five minutes at the very most, so this is several
 * of them; past it something is wrong, and work done half a day late is not what was asked for.
 */
export const WAIT_AT_MOST_MS = 2 * 60 * 60_000;

/** Work not asked for so long was not waiting for its conversation: a quiet night, a server that was down. */
const ASKED_LATELY_MS = 10 * 60_000;

/** Since when a piece of work waits for its conversation, as its queue row says ({@link backToWaiting}). */
export function waitingFrom(payload: Record<string, unknown>): number {
  const since = Number(payload.waitingSince);
  const asked = Number(payload.askedAt);
  return since > 0 && Date.now() - asked < ASKED_LATELY_MS ? since : Date.now();
}

/** A write to the queue without which the work is lost: tried a few times, for a dropped connection. */
export async function surelyWritten<T>(write: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await write();
    } catch (error) {
      if (tries >= 4) throw error;
      await Bun.sleep(250 * 2 ** tries);
    }
  }
}

/**
 * Put work back on its queue to wait for its conversation. Nothing of it ran, so the hand-out was no
 * attempt. False when it is not this caller's any more: called off, or its lease lost.
 */
export function backToWaiting(
  queue: Pick<WorkQueue, "release">,
  item: { kind: string; key: string; owner: string },
  waits: { since: number; delayMs?: number; payload?: Record<string, unknown> },
): Promise<boolean> {
  return surelyWritten(() =>
    queue.release({
      kind: item.kind,
      key: item.key,
      owner: item.owner,
      delayMs: waits.delayMs ?? ASK_AGAIN_MS,
      reason: "the conversation is in use",
      uncounted: true,
      payload: {
        ...waits.payload,
        waitingSince: waits.since,
        askedAt: Date.now(),
      },
    }),
  );
}

/** What the person reads on work that was called off because its conversation never came free. */
export const NEVER_FREE_REASON =
  "这段对话一直有别的任务在进行，等了两个小时还没轮到，这次没有开始。";

const OPENING_CHARS = 20;
/** The first words of what somebody said, enough to know it by in a sentence of our own. */
export function opening(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > OPENING_CHARS
    ? `${chars.slice(0, OPENING_CHARS).join("")}…`
    : chars.join("");
}

/**
 * What the page answers the message `said` with that came while the person's earlier work was still to be
 * done. It names the message: a page that was sent several draws them all and the answer once. A page that sat
 * open through the other work has no stop button for it until it is loaded again.
 */
export function stillAtWork(said?: string): string {
  const words = said && opening(said);
  return `${words ? `「${words}」` : "这句话"}没有交给它：你前面交代的它还没做完。等它做完再发；要让它停下，请刷新页面，再按停止。`;
}

/** What the page answers with when that earlier work is the very message it sends again. */
export const ALREADY_AT_IT =
  "这件事它正在做，不用再发。做完以后刷新页面，就能看到结果。";

/** A turn that is over without having taken its conversation: nothing of it was done, and nothing will be. */
export class NeverBeganError extends Error {
  override readonly name = "NeverBeganError";
}

/**
 * Whether a turn was refused because its conversation is taken: nothing of it ran, so trying again
 * later repeats nothing. By name, like the platform's own refusal (`isThreadBusy`, toolkit/lease.ts), so
 * the entries need not load the runner.
 */
export function conversationBusy(error: unknown): boolean {
  return error instanceof Error && error.name === "ThreadBusyError";
}

/**
 * Whether a turn ended with nothing of it done: its conversation was taken, was no longer its person's
 * (`ThreadUnavailableError`, by name as above), or its wait was over.
 */
export const neverBegan = (error: unknown): boolean =>
  error instanceof NeverBeganError ||
  isThreadBusy(error) ||
  (error instanceof Error && error.name === "ThreadUnavailableError");

/**
 * A conversation's run lock that holds the conversation too: null, as a lock somebody else has, when it
 * is in use. For a caller that asks through a lock and knows how to wait for one.
 */
export function heldLock<
  Taken extends {
    threadId: string;
    runId: string;
    agentId: string;
  },
  Lock extends {
    acquire(input: Taken): Promise<{ runId: string } | null>;
    release(input: { threadId: string; runId: string }): Promise<unknown>;
  },
>(lock: Lock, hold: HoldConversation): Lock {
  const held = new Map<string, ConversationHold>();
  return {
    ...lock,
    acquire: async (input: Taken) => {
      let taken: ConversationHold;
      try {
        taken = await hold(input);
      } catch (error) {
        if (conversationBusy(error)) return null;
        throw error;
      }
      const locked = await lock.acquire(input).catch(async (error) => {
        await taken.release();
        throw error;
      });
      // Nobody releases a lock they did not get.
      if (locked) held.set(input.runId, taken);
      else await taken.release();
      return locked;
    },
    release: async (input: { threadId: string; runId: string }) => {
      const taken = held.get(input.runId);
      held.delete(input.runId);
      await taken?.release();
      return lock.release(input);
    },
  };
}

/**
 * The run id of one hand-out of a piece of work, the same each time it is put back to wait. A card is
 * found by its run, so one that was opened just as the turn was refused is taken up by the next try,
 * instead of a second one being opened and charged.
 */
export function steadyRunId(...work: (string | number)[]): string {
  const hex = createHash("sha256").update(JSON.stringify(work)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The next try's delay after `tries` that found the conversation taken. */
export function askAgainIn(tries: number): number {
  return Math.min(ASK_AGAIN_FIRST_MS * 2 ** tries, ASK_AGAIN_MAX_MS);
}

/** How an entry with no queue of its own to go back to waits where it is. */
export type WaitHere = {
  /** Asked before every try but the first: throws when the work is not to be done any more. */
  stillWanted: () => Promise<void>;
  waitMs?: number;
  everyMs?: number;
};

/**
 * `runTurn` with its conversation held for as long as the turn lasts. Refused as busy at once, for the
 * caller's queue to try again, unless it is told how to wait here.
 */
export function oneAtATime<
  Turn extends {
    threadId: string;
    agentId: string;
    runId?: string;
    signal?: AbortSignal;
  },
  Outcome,
>(
  hold: HoldConversation,
  runTurn: (turn: Turn) => Promise<Outcome>,
  wait?: WaitHere,
): (turn: Turn) => Promise<Outcome> {
  return async (input) => {
    const runId = input.runId ?? randomUUID();
    const until = Date.now() + (wait?.waitMs ?? WAIT_AT_MOST_MS);
    for (let tries = 0; ; tries += 1) {
      input.signal?.throwIfAborted();
      try {
        const held = await hold({
          threadId: input.threadId,
          runId,
          agentId: input.agentId,
        });
        try {
          return await runTurn({ ...input, runId });
        } finally {
          await held.release();
        }
      } catch (error) {
        if (!wait || !conversationBusy(error)) throw error;
        // Not busy any more to whoever asked: it is over.
        if (Date.now() >= until) throw new Error(NEVER_FREE_REASON);
      }
      await Bun.sleep(wait.everyMs ?? askAgainIn(tries));
      await wait.stillWanted();
    }
  };
}
