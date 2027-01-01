import { AsyncLocalStorage } from "node:async_hooks";
import type { QueuedOrigin } from "../devices/queue";

/** The tool call or HTTP action id follows a governed action to the runner's durable receipt. */
export const computerActionIdentity = new AsyncLocalStorage<string>();

/**
 * Which Bot, person and conversation a governed action was carried out for.
 *
 * Set by the gateway around the one call it forwards, from what the server already holds (the Bot it
 * governed for, the actor it authenticated, the run's own thread), so the device queue can remember
 * where to report an action that waits for a machine that is away. Nothing a model or a browser
 * writes into an action's arguments reaches it.
 */
export const computerActionOrigin = new AsyncLocalStorage<QueuedOrigin>();

/**
 * When its person last came back to a turn that had waited for them on the spot (`computer/headless-tools.ts`)
 * and went on as the same turn, by its run. Kept here, where that turn runs: it does not outlive the process.
 * A turn that ended to wait goes on as another one, which says so itself (`goesOn` in audit.ts).
 */
const cameBack = new Map<string, string>();
const CAME_BACK_KEPT_MS = 2 * 60 * 60_000;
/** The latest of them, where a turn goes on as another run and is still part of the first. */
export const cameBackTo = (...runIds: (string | undefined)[]) =>
  runIds
    .flatMap((runId) => (runId && cameBack.get(runId)) || [])
    .sort()
    .at(-1);
export function noteCameBack(runId: string, at: string): void {
  // Two waits of one turn at the same time may be heard of in the other order.
  if (at < (cameBack.get(runId) ?? "")) return;
  cameBack.set(runId, at);
  // Longer than any turn lasts.
  setTimeout(() => {
    if (cameBack.get(runId) === at) cameBack.delete(runId);
  }, CAME_BACK_KEPT_MS).unref?.();
}

/**
 * The conversation, and the turn in it, that a subagent works for. The subagent has a thread of its own
 * that nobody opens: where the person takes the work back, and where they are told of it, is the one that
 * sent it out.
 */
export const askedFrom = new AsyncLocalStorage<{
  threadId: string;
  runId: string | undefined;
}>();
