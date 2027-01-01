import {
  type ApprovalContinuation,
  withApprovalContext,
} from "@xiongbao/toolkit/continuation";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { workVoided } from "../agents/lifecycle";
import type { Database } from "../db/client";
import { computerWaits } from "../db/schema/computer-waits";
import { consentGiven } from "../legal/gate";
import { accessLost, accessNotRevoked } from "../tenant/access";
import { runAsTenant, runWaitingAsTenant } from "../tenant/context";
import { withWorkSignIn } from "../tenant/sign-in-frame";
import { workingFrom } from "../tenant/working-since";
import { conversationBusy } from "../threads/one-at-a-time";
import { carriedOn } from "../threads/stopped-runs";
import { endsWaitAtCut } from "./account-cut";
import type { ComputerSeat } from "./computer-key";
import type { ComputerGateway } from "./gateway";

/**
 * A turn that asks a person at the computer waits for them, in the background (期九·三).
 *
 * Taking over the browser, typing one value into a field, and signing in used to stop the turn on the
 * spot: it ended waiting, parked in the review lane, and nothing carried it on when the person was done.
 * The browser had its own answer (the page held the tool call open and polled the computer), which a
 * closed page loses. Now the tool waits, on the server, up to {@link HANDOFF_WAIT_MS}: it polls the
 * computer's control state the way the page did, and when the person hands control back, or enters the
 * value, or cancels, it returns that as its result and the turn carries on.
 *
 * Past that time the turn ends as 「需要你」, as it always could, and the wait is written down
 * (`computer_waits`). A sweep reads the computer's state for each such wait and, once the person has
 * answered, continues the turn from where it stopped. Nothing is run again: the continuation is the
 * snapshot the turn left, with the outcome as the tool's result.
 *
 * Two lines are unchanged. The Bot never sees a secret: what the tool returns is whether a value was
 * entered, and the value goes from the person's keyboard to the page. And while a person holds the
 * wheel the Bot's own actions are still refused (`HumanHasControlError` in the gateway).
 */

/** How long the server holds a turn on a person: the same ten minutes the page waited for a secret. */
export const HANDOFF_WAIT_MS = 10 * 60_000;
/** How often a waiting tool asks the computer. */
export const WAIT_POLL_MS = 1_000;
/** How often the sweep looks at the waits that outlived their turn. */
export const WAIT_SWEEP_MS = 3_000;
/** A wait is left alone this long after it is written: its turn is still winding up. */
const WAIT_GRACE_MS = 5_000;
/** How long one resume may hold a wait before another sweep may take it: longer than a turn can run. */
const RESUME_LEASE_MS = 30 * 60_000;
/** A wait whose turn could not be carried on this many times is given up on, and said so in the log. */
export const MAX_RESUME_ATTEMPTS = 5;

export type ComputerWaitRecord = typeof computerWaits.$inferSelect;

export type ComputerWaitStore = {
  /**
   * Write a wait down, in the owner's frame. Nothing is written, and undefined answered, for a turn the
   * cut of its person's 熊宝 account has ended: a tool may still be waiting after the turn's own time
   * limit, where the cut neither reaches it nor finds a wait to take back. Nor for one whose person's
   * whole account was disabled since it began, back already or not: what it left is void.
   */
  open(input: {
    ownerUserId: string;
    botId: string;
    kind: "help" | "secret";
    requestId?: string;
    label: string;
    toolCallId: string;
    threadId: string;
    continuation: unknown;
  }): Promise<ComputerWaitRecord | undefined>;
  /** Take one wait for the caller alone. False when somebody else has it or it is finished. */
  claim(id: string): Promise<boolean>;
  /** Whether one taken is still being carried on: the cut of its person's 熊宝 account ends it at once. */
  held(id: string): Promise<boolean>;
  /** Take the waits that are due, from every tenant, for the sweep. */
  claimDue(input: { limit: number }): Promise<ComputerWaitRecord[]>;
  /**
   * Write down since when a taken wait is over (`overSince`, in what it goes on as): a computer says it
   * of a handover alone, and only until it starts anew. The first time counts, however long the turn waits.
   */
  foundOver(wait: ComputerWaitRecord, overSince: string): Promise<void>;
  /** The person has not answered yet: give it back, without counting a try. */
  release(id: string): Promise<void>;
  /** The turn could not be carried on: give it back and count it. True when that was the last try. */
  retry(id: string): Promise<boolean>;
  finish(id: string): Promise<void>;
};

function continuationObject(value: unknown): Record<string, unknown> | null {
  let current = value;
  for (let depth = 0; depth < 2 && typeof current === "string"; depth += 1) {
    try {
      current = JSON.parse(current);
    } catch {
      return null;
    }
  }
  return current !== null &&
    typeof current === "object" &&
    !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : null;
}

export function createComputerWaitStore(
  database: Database,
  /** How long a wait is left alone after it is written; a test passes 0. */
  options: { graceMs?: number } = {},
): ComputerWaitStore {
  const graceMs = options.graceMs ?? WAIT_GRACE_MS;
  return {
    async open(input) {
      const { ownerUserId, continuation } = input;
      if (await accessLost(database, ownerUserId)) return undefined;
      return database.transaction(async (transaction) => {
        if (await endsWaitAtCut(transaction, ownerUserId, continuation))
          return undefined;
        const [row] = await transaction
          .insert(computerWaits)
          .values({
            ownerUserId,
            botId: input.botId,
            kind: input.kind,
            requestId: input.requestId ?? null,
            label: input.label,
            toolCallId: input.toolCallId,
            threadId: input.threadId,
            continuation,
          })
          .returning();
        if (!row) throw new Error("The wait was not recorded.");
        return row;
      });
    },
    async claim(id) {
      const rows = await database
        .update(computerWaits)
        .set({
          status: "resuming",
          leaseUntil: sql`now() + (${RESUME_LEASE_MS} * interval '1 millisecond')`,
        })
        .where(
          and(eq(computerWaits.id, id), eq(computerWaits.status, "waiting")),
        )
        .returning({ id: computerWaits.id });
      return rows.length > 0;
    },
    async held(id) {
      const rows = await database
        .select({ id: computerWaits.id })
        .from(computerWaits)
        .where(
          and(eq(computerWaits.id, id), eq(computerWaits.status, "resuming")),
        )
        .limit(1);
      return rows.length > 0;
    },
    async claimDue({ limit }) {
      // The platform's frame reads and updates every tenant's rows; each is carried on in its own.
      return runAsTenant("platform", () => {
        const due = database
          .select({ id: computerWaits.id })
          .from(computerWaits)
          .where(
            and(
              sql`${computerWaits.createdAt} <= now() - (${graceMs} * interval '1 millisecond')`,
              accessNotRevoked(computerWaits.ownerUserId),
              // Looking at a cloud computer starts it, so it waits for its person to agree to the terms.
              consentGiven(computerWaits.tenantId),
              or(
                eq(computerWaits.status, "waiting"),
                and(
                  eq(computerWaits.status, "resuming"),
                  sql`${computerWaits.leaseUntil} < now()`,
                ),
              ),
            ),
          )
          .orderBy(asc(computerWaits.createdAt))
          .limit(limit)
          .for("update", { skipLocked: true });
        return database
          .update(computerWaits)
          .set({
            status: "resuming",
            leaseUntil: sql`now() + (${RESUME_LEASE_MS} * interval '1 millisecond')`,
          })
          .where(inArray(computerWaits.id, due))
          .returning();
      });
    },
    async foundOver({ id, continuation }, overSince) {
      const base = continuationObject(continuation);
      if (!base) return;
      await database
        .update(computerWaits)
        // Written whole: the column holds a JSON string, which `||` would make a list of.
        .set({ continuation: { ...base, overSince } })
        .where(
          and(eq(computerWaits.id, id), eq(computerWaits.status, "resuming")),
        );
    },
    async release(id) {
      await database
        .update(computerWaits)
        .set({ status: "waiting", leaseUntil: null })
        .where(
          and(eq(computerWaits.id, id), eq(computerWaits.status, "resuming")),
        );
    },
    async retry(id) {
      const [row] = await database
        .update(computerWaits)
        .set({
          attempts: sql`${computerWaits.attempts} + 1`,
          leaseUntil: null,
          status: sql`case when ${computerWaits.attempts} + 1 >= ${MAX_RESUME_ATTEMPTS} then 'done' else 'waiting' end`,
        })
        // Not one ended meanwhile (its person's 熊宝 account was cut): that is not opened again.
        .where(
          and(eq(computerWaits.id, id), eq(computerWaits.status, "resuming")),
        )
        .returning({ attempts: computerWaits.attempts });
      return (row?.attempts ?? 0) >= MAX_RESUME_ATTEMPTS;
    },
    async finish(id) {
      await database
        .update(computerWaits)
        .set({ status: "done", finishedAt: new Date(), leaseUntil: null })
        .where(eq(computerWaits.id, id));
    },
  };
}

/** What a tool that waits on a person needs besides the gateway. */
export type ComputerWaiting = {
  store: ComputerWaitStore;
  /** How long the tool waits. Tests shorten it. */
  maxMs: number;
  /** How often it asks. Tests shorten it. */
  pollMs: number;
};

let configured: ComputerWaiting | undefined;

/**
 * Turn the background wait on for every server-run turn of this process (the deployment does, once).
 * Left unset, the tools stop at once as they did before. Pass nothing to turn it off again.
 */
export function configureComputerWaits(waiting?: ComputerWaiting): void {
  configured = waiting;
}

export function computerWaiting(): ComputerWaiting | undefined {
  return configured;
}

/** The gateway calls a wait reads the computer with. */
export type WaitGateway = Pick<ComputerGateway, "control" | "snapshot">;

export type Reading =
  | { open: true }
  /** `handedBackAt`: when the person was done, where they said so and the computer says when. */
  | { open: false; result: Record<string, unknown>; handedBackAt?: string };

/**
 * What the Bot is told when the person hands control back after doing what it asked. The same words the
 * browser's tool says (`handedBack` in app/src/lib/computers/handoff.ts): the Bot reads this first and
 * is asked to say what it will do next, because a turn that ended in silence under the help request
 * read as a blank answer.
 */
export function handedBack(reason: string): string {
  return (
    `A person took control to do what you asked: "${reason}" They have finished and handed control back to you, ` +
    "and the snapshot here is the page as they left it. Carry on with the task now. Start your reply by telling the " +
    "person, in one short sentence, what you are doing next; if nothing is left to do, tell them it is done."
  );
}

/** A computer's own clock may be ahead: a moment it gives is never after now. */
const notAhead = (at: string) =>
  Date.parse(at) > Date.now() ? new Date().toISOString() : at;

/** Where a takeover request stands: still with the person, or over, and what the Bot is told if so. */
export async function readHandoff(
  gateway: WaitGateway,
  seat: ComputerSeat,
  request: { id: string; reason: string },
  signal?: AbortSignal,
): Promise<Reading> {
  const state = await gateway.control(seat, request.id);
  const current = state.request;
  if (!current || current.id !== request.id)
    return {
      open: false,
      result: {
        ok: false,
        requestId: request.id,
        reason:
          "The computer did not return the requested handoff. Nothing has been marked complete.",
      },
    };
  if (current.status === "waiting" || current.status === "taken")
    return { open: true };
  if (current.status === "completed") {
    const snapshot = await gateway.snapshot(seat, signal, request.id);
    return {
      open: false,
      result: {
        ok: true,
        result: handedBack(request.reason),
        handoffStatus: "completed",
        ...snapshot,
        requestId: request.id,
      },
      ...(current.finishedAt && !current.leftOpen
        ? { handedBackAt: notAhead(current.finishedAt) }
        : {}),
    };
  }
  return {
    open: false,
    result: {
      ok: false,
      requestId: request.id,
      handoffStatus: current.status,
      reason:
        current.interruption ??
        `The handoff was ${current.status}. The person has not completed this request.`,
    },
  };
}

/**
 * Whether the masked box for one value is still open. The computer holds one at a time and clears it
 * when the value is typed in, when the person takes the wheel, and when it expires. It says which only
 * for the last (`secretExpired`), and a computer from before that not even then; `late` is a turn that was
 * carried on after the wait it had made, and says so.
 */
export async function readSecret(
  gateway: WaitGateway,
  seat: ComputerSeat,
  label: string,
  late = false,
): Promise<Reading> {
  const state = await gateway.control(seat);
  if (state.secretWanted !== undefined) return { open: true };
  if (state.secretExpired)
    return {
      open: false,
      result: {
        ok: false,
        reason: `The request for ${label} ran out of time and nothing was entered. Nothing has been marked complete.`,
      },
    };
  return {
    open: false,
    result: {
      ok: true,
      result: late
        ? `The request for ${label} is closed: the person entered it into the field, or took control, or it ran out of time. You were not told what was entered. Take a snapshot to see the page before you go on, and do not ask for it another way.`
        : `The person has entered ${label} into the field. It was typed straight into the page and you were not told what it is.`,
    },
  };
}

/** Resolves after `ms`, or at once when the signal aborts. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export type Waited =
  | {
      kind: "answered";
      result: Record<string, unknown>;
      handedBackAt?: string;
    }
  | { kind: "stopped" }
  | { kind: "timeout" };

/**
 * Ask until the person has answered, the turn is stopped, or `maxMs` or the turn's own time (`timeUp`) has
 * passed. A read that fails is asked again: a computer that blinks does not end the wait, and one that
 * stays unreachable ends it as a timeout, which the durable wait then carries.
 */
export async function waitForPerson(options: {
  maxMs: number;
  pollMs: number;
  signal: AbortSignal;
  timeUp?: AbortSignal;
  read: () => Promise<Reading>;
}): Promise<Waited> {
  const { signal, timeUp } = options;
  const either = timeUp ? AbortSignal.any([signal, timeUp]) : signal;
  const deadline = Date.now() + options.maxMs;
  for (;;) {
    // Stop must actually stop, including out of a wait.
    if (signal.aborted) return { kind: "stopped" };
    if (timeUp?.aborted) return { kind: "timeout" };
    try {
      const reading = await options.read();
      // An answer that came with the turn's last moment is left to the durable wait: this turn has no
      // time left to go on with it.
      if (!reading.open && !timeUp?.aborted)
        return {
          kind: "answered",
          result: reading.result,
          ...(reading.handedBackAt
            ? { handedBackAt: reading.handedBackAt }
            : {}),
        };
    } catch {
      // Asked again below.
    }
    if (Date.now() >= deadline) return { kind: "timeout" };
    await pause(
      Math.min(options.pollMs, Math.max(0, deadline - Date.now())),
      either,
    );
  }
}

/**
 * The sweep that carries on a turn whose person answered after the turn stopped waiting.
 *
 * `resume` continues the turn with `content` as the tool's result and is not awaited by the tick: a
 * continued turn may run for twenty-five minutes, and the waits behind it must not wait for that.
 * The tick hands back what it started so a test can wait for it.
 */
export function createComputerWaitSweep(deps: {
  store: ComputerWaitStore;
  gateway: WaitGateway & Pick<ComputerGateway, "seatFor">;
  resume: (
    wait: ComputerWaitRecord,
    content: string,
    handedBackAt: string | undefined,
    /** When the wait was over, whichever way: what its person took back since does not go on. */
    overSince: string,
  ) => Promise<void>;
  /** How many due waits one tick looks at. */
  batch?: number;
  log?: (line: Record<string, unknown>) => void;
}): { tick(): Promise<Promise<void>[]> } {
  const log =
    deps.log ??
    ((line: Record<string, unknown>) => console.warn(JSON.stringify(line)));
  return {
    async tick() {
      const due = await deps.store.claimDue({ limit: deps.batch ?? 10 });
      const started: Promise<void>[] = [];
      for (const wait of due) {
        const { tenantId, createdAt } = wait;
        // The computer is read over the network: the person may be out and back in meanwhile.
        const one = runWaitingAsTenant(tenantId, createdAt, async () => {
          let reading: Reading;
          try {
            const seat = await deps.gateway.seatFor(
              wait.botId,
              wait.ownerUserId,
            );
            // As the stopped turn's own call: the page the Bot is given is the one the person left on the
            // computer that turn works on, not on the one another conversation of the Bot is at by now.
            reading = await withApprovalContext(
              wait.continuation as ApprovalContinuation,
              () =>
                wait.kind === "help" && wait.requestId
                  ? readHandoff(deps.gateway, seat, {
                      id: wait.requestId,
                      reason: wait.label,
                    })
                  : readSecret(deps.gateway, seat, wait.label, true),
            );
          } catch {
            // A computer that cannot be reached is not an answer, and is not a failed try either.
            await deps.store.release(wait.id).catch(() => undefined);
            return;
          }
          if (reading.open) {
            await deps.store.release(wait.id);
            return;
          }
          const { result, handedBackAt } = reading;
          const saved = continuationObject(wait.continuation)?.overSince;
          const known = typeof saved === "string" ? saved : undefined;
          const overSince = known ?? handedBackAt ?? new Date().toISOString();
          // Reading the computer takes a while, and so does making the Bot ready: the wait may have been
          // ended in the meantime, and its person told that it does not go on. So it is asked again then.
          let before: boolean | undefined;
          const ended = async () => before ?? !(await deps.store.held(wait.id));
          // Closed from here it has not been ended: what the turn still writes down after that, its card
          // above all, is told how it was before.
          const closing = async () => {
            before = await ended().catch(() => false);
          };
          try {
            if (await ended()) return;
            if (!known) await deps.store.foundOver(wait, overSince);
            await withWorkSignIn(
              wait.ownerUserId,
              "unknown",
              () =>
                deps.resume(
                  wait,
                  JSON.stringify(result),
                  handedBackAt,
                  overSince,
                ),
              ended,
            );
            await closing();
            await deps.store.finish(wait.id);
            carriedOn(wait.id);
          } catch (error) {
            await closing();
            // Not a try: their account is disabled now. It ends with its card as they come back
            // (tenant/void-waiting.ts); one still here after that is given up like any other. Nor is one
            // that found another turn in the conversation: nothing of it ran.
            const { ownerUserId } = wait;
            if (
              conversationBusy(error) ||
              (await workingFrom(ownerUserId, new Date(), () =>
                workVoided(ownerUserId),
              ))
            ) {
              await deps.store.release(wait.id);
              return;
            }
            const gaveUp = await deps.store.retry(wait.id);
            log({
              type: gaveUp ? "computer-wait-abandoned" : "computer-wait-retry",
              wait: wait.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
        started.push(one);
      }
      return started;
    },
  };
}
