/**
 * One sweep: notice which routines are due, and fire whatever this pod can claim.
 *
 * Run from a CronJob rather than from a timer inside the API, for the reason the culler states: every
 * replica would fire its own timer and each would independently decide that the 09:00 summary is due.
 * Deleting old audit rows twice is harmless, which is why the retention sweep may work that way;
 * posting somebody's morning summary three times is not, and neither is spending three turns' worth
 * of tokens on it.
 *
 * Exits non-zero only when a phase itself could not run — no database, no secret, no server to hand a
 * run to. A single firing that failed is reported and left on the queue for the next sweep, because a
 * routine that fires a minute late has lost nothing, and a failing CronJob that pages somebody at 3am
 * should mean something worse than that.
 */

import { workOwner } from "@xiongbao/shared/work-owner";
import { checkRlsReadiness } from "../src/auth/role-writer-lifecycle";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { reapAbandonedPipelineRuns } from "../src/pipeline/reap";
import {
  abandonedWorkPhases,
  sweepAbandonedWork,
} from "../src/recovery/abandoned-work";
import { createRoutineStore } from "../src/routines/store";
import {
  dispatchClaimedRoutines,
  offerDueRoutines,
  ROUTINE_FIRE_KIND,
} from "../src/routines/sweep";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { recoverInterruptedFlowRuns } from "../src/wakerflows/recovery";
import { createWorkQueue } from "../src/work/queue";

const config = loadConfig(process.env);

/*
 * Refused up front rather than at the first dispatch.
 *
 * A sweep that cannot authenticate its handoff will open a run row for every due routine and collect
 * a 401 for each one: every firing recorded as attempted, none of them carried out, and the only
 * evidence a line in the server's audit trail. Saying so once, loudly, before anything is claimed is
 * the difference between a CronJob that failed and a deployment where routines quietly do nothing.
 */
const workerSharedSecret = config.workerSharedSecret;
if (!workerSharedSecret) {
  throw new Error(
    "WORKER_SHARED_SECRET is not set, so this sweep cannot authenticate itself to /internal/routines/run and no routine could be fired.",
  );
}

/*
 * Read from the environment rather than from `DeploymentConfig`, on purpose.
 *
 * Where this process can reach its own API server is a fact about where this process runs — a pod in
 * a namespace, a laptop on localhost — not a fact about the deployment, which is what that config
 * describes. A CronJob in another namespace and a developer's shell want different values for the
 * same deployment, so it belongs to the process's environment.
 */
const serverInternalUrl = process.env.SERVER_INTERNAL_URL;
if (!serverInternalUrl) {
  throw new Error(
    "SERVER_INTERNAL_URL is not set, so this sweep does not know where to hand a routine run.",
  );
}

const database = createDatabase(config.databaseUrl);

/*
 * The server's tenant-isolation preflight, before the sweep writes anything (audit C1). This job
 * connects with the API's own `DATABASE_URL` and writes run rows, the queue and the routines' clocks
 * through it, so it answers to the same gate under the same mode: the chart hands it the API's
 * environment, `config.extraEnv` included.
 */
await checkRlsReadiness({ database, environment: process.env });

const queue = createWorkQueue(database);
const routineStore = createRoutineStore(database);

// A name for the lease, so a stuck claim can be traced back to the pod that took it.
const owner = workOwner("routines");

/**
 * Hand one opened run to the server, which owns everything about running it.
 *
 * The run id is all that crosses: the server resolves the routine, the owner and the channel from it,
 * so nothing a caller says here can decide whose routine gets run. A 202 means accepted, not
 * finished — the run row carries the outcome — and anything else throws, which is what puts the work
 * item back on the queue for another go.
 */
async function dispatch(routineRunId: string): Promise<void> {
  const response = await fetch(`${serverInternalUrl}/internal/routines/run`, {
    method: "POST",
    headers: {
      // The whole header string is what the server compares, so the casing and the one space are the
      // credential's format rather than a style choice.
      authorization: `Bearer ${workerSharedSecret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ routineRunId }),
    // Mirrors worker/src/index.ts's dispatch: a wedged server must not stall the sweep, even under
    // the CronJob's own activeDeadlineSeconds.
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 202) {
    // The status is in the sentence, because it is the whole diagnosis: 401 is the secret, 404 is a
    // server with no runner mounted, 5xx is the server itself. That sentence ends up on the work
    // item's `last_error`, which is where somebody looks when a routine stopped firing.
    throw new Error(
      `the server answered ${response.status} rather than 202 when handed a routine run`,
    );
  }
}

/*
 * THE SWEEP RUNS AS THE PLATFORM, explicitly (G01). It belongs to no person: what is due, what is
 * claimable, what is stranded and what is stale are every tenant's rows, asked by nobody. Each
 * routine is offered in its owner's frame and each claimed firing opens its run in the claimed item's
 * tenant — `routines/sweep.ts` takes both from the row it read, never from this frame — and the
 * reapers close each row as its own tenant. Unframed, anything a phase forgot to frame would fall
 * through to the legacy `system` default, which files rows where every tenant can read them.
 */
const asPlatform = <T>(phase: () => Promise<T>) =>
  runAsTenant("platform", phase);

try {
  const options = {
    routineStore,
    queue,
    dispatch,
    owner,
    accessLost: (userId: string, since?: number) =>
      accessLost(database, userId, since),
  };
  /*
   * Both halves in one pass, offering first: the items this offer puts on the queue are claimable by
   * the consume below, so a routine due right now fires in this sweep rather than in the next one.
   * Neither half needs the other to have run — another replica's offer is claimed here just the same.
   */
  const { offered } = await asPlatform(() => offerDueRoutines(options));
  const report = await asPlatform(() => dispatchClaimedRoutines(options));
  /*
   * Restart recovery: crew runs and unattended cards a dead server left at `running` (ticket 021,
   * audit defect #10). The same sweep, lease and phases the API server runs on its own timer
   * (`src/recovery/abandoned-work.ts`), so there is one implementation; whichever process takes this
   * five-minute bucket's lease does the work and the other finds nothing to do. Nothing is replayed.
   * Best-effort with its own catch: a recovery pass that cannot run must not stop due routines firing.
   */
  try {
    const board = createTaskProjector(database);
    const recovered = await asPlatform(() =>
      sweepAbandonedWork({
        queue,
        owner,
        phases: abandonedWorkPhases({
          routineStore,
          reapPipelineRuns: (input) =>
            reapAbandonedPipelineRuns(database, board, input),
          recoverFlowRuns: (input) =>
            recoverInterruptedFlowRuns(database, board, input),
          board,
        }),
      }),
    );
    if (
      recovered.won &&
      (recovered.routineRuns ||
        recovered.pipelineRuns ||
        recovered.cards ||
        recovered.failed.length)
    ) {
      console.warn(
        JSON.stringify({ type: "restart-recovery-sweep", ...recovered }),
      );
    }
  } catch (error) {
    console.warn(
      JSON.stringify({
        type: "restart-recovery-sweep-failed",
        reason: String(error),
      }),
    );
  }
  /*
   * Sweep what is done with for a day. NOT OPTIONAL.
   *
   * A finished row is what stops a key being run twice, so it has to outlive the run by long enough
   * for a late replica to collide with it — and no longer, because a queue is not an archive. The
   * half that is easy to forget is the other one: an item at its attempt cap is not finished and is
   * reaped by nothing else, so without this its key stays wedged for ever and that routine can never
   * be offered for that minute again. `server/src/work/queue.ts:262-274` documents that bug at
   * length; the culler pays the same rent at `cull-idle-computers.ts:71-74`.
   */
  const purged = await asPlatform(() =>
    queue.purge({
      kind: ROUTINE_FIRE_KIND,
      olderThanMs: 24 * 60 * 60 * 1000,
    }),
  );
  console.info(
    JSON.stringify({
      type: "routine-sweep",
      offered,
      considered: report.considered,
      fired: report.fired,
      skipped: report.skipped,
      purged,
    }),
  );
} finally {
  await database.$client.end({ timeout: 5 });
}
