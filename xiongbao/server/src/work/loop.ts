/**
 * Running something over and over, one at a time.
 *
 * A `setInterval` fires on the clock whether or not the last run has finished, which is right for
 * housekeeping that takes milliseconds and wrong for anything that takes a turn. The sweep this was
 * written for claims work with `for update skip locked`, so overlapping runs do not contend over the
 * same row: they each take a DIFFERENT batch, which is the worse failure. One delivery may run for
 * its whole deadline, and a two-second interval starts a hundred and fifty more sweeps while it
 * does, each claiming another batch and starting its own agent runs. The concurrency has no bound
 * but the backlog.
 *
 * So the next run is scheduled when the last one ends, and the gap is measured from the end rather
 * than from the start. An idle deployment also stops paying for a claim every two seconds.
 *
 * WHOSE TENANT. The platform's, and this is the one place that says it for every loop at once.
 * A timer outlives every session: it is not running for a person, and row-level security reads that
 * as no tenant, which the database client reports as `system`. Every query a loop then makes can see
 * only the platform's own rows — so the claims return nothing, the reapers reap nothing, and the
 * work each of these loops exists to do simply stops, quietly and on every deployment at once, the
 * moment the server connects as a role that cannot bypass those policies. Loops run as `platform`,
 * which the policies treat as the operator's view rather than as a tenant's.
 *
 * That frame is the FLOOR and not the answer. A loop that writes a row one person will read — a
 * reply, a run's outcome, a card — takes that reader's tenant for the write, from the claimed row or
 * from the record it just read; `platform` on such an insert files the work where nobody is looking.
 * Nesting is what makes both true at once: an inner `runAsTenant` wins for its own query, so a loop
 * that narrows per item loses nothing.
 */
import { runAsTenant } from "../tenant/context";
import type { WorkQueue } from "./queue";
export type Repeating = {
  /** Stop scheduling. A run already in flight is left to finish. */
  stop: () => void;
};

export function repeatAfterEach(
  work: () => Promise<void>,
  everyMs: number,
  /**
   * The timer, so a test can drive this without waiting in real time.
   *
   * Defaulted rather than required: every caller in this deployment wants the real one, and a seam
   * nobody uses in production is a seam that can be wrong without anybody noticing.
   */
  schedule: (
    run: () => void,
    ms: number,
  ) => { unref?: () => void } = setTimeout,
): Repeating {
  let stopped = false;
  const next = () => {
    if (stopped) return;
    const timer = schedule(() => {
      if (stopped) return;
      /*
       * Both outcomes schedule the next run, and the failure is swallowed HERE rather than left to
       * `finally`.
       *
       * A loop that stopped the first time the database blinked would stay stopped until somebody
       * restarted the pod, silently. But `finally` re-raises what it caught, so `void work().finally`
       * keeps looping and leaves an unhandled rejection behind every failed run — which on Bun ends
       * the process by default, turning a blink into a crash loop.
       *
       * Swallowed rather than reported because the caller is the one that knows what a failure
       * means: `sweep` already logs its own. A caller that wants this to be loud should say so in
       * `work` rather than throwing past it.
       */
      void runAsTenant("platform", () => work()).then(next, next);
    }, everyMs);
    // Unref'd where the timer supports it, so this never holds the process open on its own. A pod
    // draining should drain.
    timer.unref?.();
  };
  next();
  return {
    stop: () => {
      stopped = true;
    },
  };
}

/**
 * Several of the same loop side by side, for work whose one item can take a whole turn: with one, a
 * person's slow turn holds up everybody else's item behind it. `work` claims from the queue, which
 * hands each item to one worker.
 */
export function repeatWithWorkers(
  count: number,
  work: () => Promise<void>,
  everyMs: number,
): Repeating {
  const workers = Array.from({ length: count }, () =>
    repeatAfterEach(work, everyMs),
  );
  return {
    stop: () => {
      for (const worker of workers) worker.stop();
    },
  };
}

type Held = { kind: string; key: string; owner: string; leaseMs: number };
/** What this process is working on, by the queue it was claimed from. */
const holds = new WeakMap<object, Map<Held, NodeJS.Timeout>>();

/**
 * Keep a claimed item held while it is worked on, until the returned function is called. A renewal
 * that fails is tried again at the next; a hold that was lost shows when the item is finished.
 */
export function holdWhileWorking(
  queue: Pick<WorkQueue, "renew">,
  held: Held,
): () => void {
  const timer = setInterval(() => {
    void queue.renew(held).catch(() => undefined);
  }, held.leaseMs / 3);
  timer.unref?.();
  const here = holds.get(queue) ?? new Map<Held, NodeJS.Timeout>();
  holds.set(queue, here.set(held, timer));
  return () => {
    clearInterval(timer);
    here.delete(held);
  };
}

/**
 * This process is stopping, and the work it holds from `queue` ends with it: held for `withinMs` more,
 * not for the rest of a lease nobody will renew. Still its own until then, so work that ends in its
 * last moments is finished as usual.
 */
export async function leaveHeld(
  queue: Pick<WorkQueue, "renew">,
  withinMs: number,
): Promise<void> {
  await Promise.all(
    [...(holds.get(queue) ?? [])].map(([held, timer]) => {
      clearInterval(timer);
      return queue.renew({ ...held, leaseMs: withinMs }).catch(() => undefined);
    }),
  );
}
