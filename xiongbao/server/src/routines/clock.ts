/**
 * This server firing its own due routines.
 *
 * Nothing used to, unless something OUTSIDE the server ran `scripts/fire-routines.ts` on a schedule: the
 * Helm chart's CronJob, or the worker a laptop starts. The single container and the delivery Compose have
 * neither, so there a routine asked for in a conversation was kept, shown with its next run time, and
 * never ran. Automations, follow-ups and heartbeats have always run on loops of the server's own; this is
 * the same loop for routines. No second process, and no secret for the two to share.
 *
 * ANY NUMBER OF THESE MAY RUN, every replica's and a CronJob or a host's cron that still runs the script
 * among them. The offer is keyed by the routine and the minute it was due, and the queue hands each item
 * to one claimer (`sweep.ts`), so however many notice a firing, it runs once.
 *
 * A PASS THAT FAILS SAYS SO ONCE, and the next is half a minute away. What it did not get to is still due
 * then.
 */
import { runAsTenant } from "../tenant/context";
import { type Repeating, repeatAfterEach } from "../work/loop";
import type { RoutineRunner } from "./runner";
import {
  dispatchClaimedRoutines,
  offerDueRoutines,
  ROUTINE_FIRE_KIND,
  type RoutineSweepOptions,
} from "./sweep";

/** As often as due automations are looked for, so a routine starts at most this long after its minute. */
const EVERY_MS = 30_000;

const PURGE_EVERY_MS = 60 * 60_000;
/** A finished firing outlives its run by a day, so a late replica still collides with it. */
const KEEP_MS = 24 * 60 * 60_000;

export function startRoutineClock(
  {
    runner,
    ...sweep
  }: Omit<RoutineSweepOptions, "dispatch"> & { runner: RoutineRunner },
  everyMs = EVERY_MS,
): Repeating {
  const options: RoutineSweepOptions = {
    ...sweep,
    // What `/internal/routines/run` does with a run it is handed: taken on, not waited for. The run row
    // carries the outcome, and `run` never throws by contract.
    dispatch: async (routineRunId) => {
      void runner.run(routineRunId).catch(() => {});
    },
  };
  const loudly = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "routine-sweep-error",
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  };
  const loops = [
    repeatAfterEach(
      () =>
        loudly(async () => {
          const { offered } = await offerDueRoutines(options);
          const report = await dispatchClaimedRoutines(options);
          if (offered.length || report.considered)
            console.info(
              JSON.stringify({ type: "routine-sweep", offered, ...report }),
            );
        }),
      everyMs,
    ),
    repeatAfterEach(
      () =>
        loudly(async () => {
          await options.queue.purge({
            kind: ROUTINE_FIRE_KIND,
            olderThanMs: KEEP_MS,
          });
        }),
      PURGE_EVERY_MS,
    ),
  ];
  /*
   * Looked at once at start, so the page does not say nothing is firing these for the first half minute
   * after an upgrade. Only noticed, not begun: what is due is queued for the first pass, by when people's
   * own computers have connected again.
   */
  void loudly(async () => {
    await runAsTenant("platform", () => offerDueRoutines(options));
  });
  return {
    stop: () => {
      for (const loop of loops) loop.stop();
    },
  };
}
