/**
 * Firings that came due while the server was already working in their conversation.
 *
 * A firing starts at once when its conversation is free, as it always has. When it is not, it used to
 * stop whatever ran there and take over, and the work it stopped was lost. Now it waits: its run row
 * stays open and its id goes on the queue, under a kind of its own, until the conversation is free. On
 * the queue and not in this process, so a restart loses none of them, and any replica may carry one on.
 *
 * Nothing is decided here about whether it should still run. Each try goes through everything a firing is
 * asked as it starts (`runner.ts`), so a routine paused, deleted, or whose person was banned or cut off
 * while it waited is closed there, and no month's task is charged before the conversation is its own. One
 * whose person has new terms to agree to stays until they have (`legal/gate.ts`): it was taken on already,
 * unlike one that only comes due then, which is skipped.
 *
 * ONE LINE PER CONVERSATION, in the order they came due. An item is held for as long as its turn runs, so
 * the next of the line is not even handed out, and one of another conversation never waits for it.
 *
 * Handed out once: a turn whose process died may have done things, so it is not run again. Its row is
 * closed by the reaper (`reapAbandonedRuns`, which leaves the ones still waiting here alone).
 */
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { workItems } from "../db/schema";
import { runAsTenant, runWaitingAsTenant } from "../tenant/context";
import {
  askAgainIn,
  backToWaiting,
  waitingFrom,
} from "../threads/one-at-a-time";
import { untilRecorded } from "../threads/stopped-runs";
import { holdWhileWorking } from "../work/loop";
import type { WorkItem, WorkQueue } from "../work/queue";
import type { WaitingFiring } from "./runner";

/** The work-queue kind of a firing that waits for its conversation. Its key is the routine run's id. */
export const ROUTINE_TURN_KIND = "routine.turn";

const LEASE_MS = 2 * 60_000;
/** How many conversations one tick may start in: one firing each. */
const AT_ONCE = 10;
/** Finished rows are only history; the run row is the record a person reads. */
const KEEP_MS = 24 * 60 * 60_000;

export function createWaitingFirings(deps: {
  database: Pick<Database, "select">;
  queue: Pick<WorkQueue, "offer" | "claim" | "renew" | "release" | "finish"> &
    Partial<Pick<WorkQueue, "purge">>;
  /** This replica's name on the queue. */
  owner: string;
  /** Try the firing again: answers whether it has a card when it is still to wait (`runner.ts`). */
  attempt: (
    firing: Pick<WaitingFiring, "routineRunId" | "tenantId" | "carded">,
    waitingSince: number,
  ) => Promise<Pick<WaitingFiring, "carded"> | undefined>;
}) {
  const { queue, owner } = deps;

  async function carryOn(item: WorkItem): Promise<void> {
    const mine = { kind: item.kind, key: item.key, owner };
    const since = waitingFrom(item.payload);
    const tries = Number(item.payload.tries) || 0;
    const letGo = holdWhileWorking(queue, { ...mine, leaseMs: LEASE_MS });
    try {
      const waits = await runWaitingAsTenant(item.tenantId, item, () =>
        deps.attempt(
          {
            routineRunId: item.key,
            tenantId: item.tenantId,
            carded: item.payload.carded === true,
          },
          since,
        ),
      );
      if (waits)
        await backToWaiting(queue, mine, {
          since,
          delayMs: askAgainIn(tries),
          payload: { tries: tries + 1, carded: waits.carded },
        });
      else await queue.finish(mine);
    } finally {
      letGo();
    }
  }

  return {
    /**
     * Keep a firing until its conversation is free. False when it is not kept: an earlier firing of the
     * same schedule is still waiting to start, and running the same thing twice in a row once the
     * conversation is free is no use to anybody. (Without this a routine that fires more often than its
     * turn takes would pile up for ever.) What a person or an event started is always kept.
     */
    async keep(firing: WaitingFiring): Promise<boolean> {
      return runAsTenant(firing.tenantId, async () => {
        if (firing.source !== "run_now" && firing.source !== "trigger") {
          const [earlier] = await deps.database
            .select({ key: workItems.key })
            .from(workItems)
            .where(
              and(
                eq(workItems.kind, ROUTINE_TURN_KIND),
                ne(workItems.key, firing.routineRunId),
                sql`${workItems.payload} ->> 'routineId' = ${firing.routineId}`,
                isNull(workItems.finishedAt),
                eq(workItems.attempts, 0),
              ),
            )
            .limit(1);
          if (earlier) return false;
        }
        await queue.offer({
          kind: ROUTINE_TURN_KIND,
          key: firing.routineRunId,
          payload: {
            threadId: firing.threadId,
            routineId: firing.routineId,
            carded: firing.carded,
          },
          runAt: new Date(Date.now() + askAgainIn(0)),
        });
        return true;
      });
    },

    /**
     * Start what may start. Not waited for beyond that: a firing runs for minutes, and the others are not
     * its to hold up. The turns are returned for a caller that wants to know when they are over.
     */
    async tick(): Promise<Promise<void>[]> {
      const items = await queue.claim({
        kind: ROUTINE_TURN_KIND,
        owner,
        leaseMs: LEASE_MS,
        oneAtATimeBy: "threadId",
        limit: AT_ONCE,
        maxAttempts: 1,
        keepUntilAgreed: true,
      });
      return items.map((item) =>
        untilRecorded(() => carryOn(item)).catch((error) =>
          console.error(
            JSON.stringify({
              type: "routine-waiting-error",
              routineRunId: item.key,
              reason: error instanceof Error ? error.message : String(error),
            }),
          ),
        ),
      );
    },

    async purge(): Promise<number> {
      return (
        (await queue.purge?.({
          kind: ROUTINE_TURN_KIND,
          olderThanMs: KEEP_MS,
          maxAttempts: 1,
        })) ?? 0
      );
    },
  };
}

export type WaitingFirings = ReturnType<typeof createWaitingFirings>;
