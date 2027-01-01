import type { BaseEvent } from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { loggable } from "../db/query-failure";
import {
  threadRunEvents,
  threadRunLiveness,
  threadRuns,
  threads,
} from "../db/schema";
import { runAsTenant } from "../tenant/context";
import { createRunEventCompactor } from "./run-event-compaction";

/**
 * A turn's events, written to PostgreSQL while the turn is still running (期九·二).
 *
 * They used to be written once, when the turn ended, so a process that stopped half way through a
 * twenty-five minute turn left nothing of it. The writer is fed every event of the turn in order and
 * writes what has settled each time it is asked to {@link RunEventWriter.flush}; {@link RunEventWriter.finish}
 * writes what is left. Together they store exactly what one write of the whole turn stored: the same
 * rows, the same `seq` for each, because the joining of consecutive deltas
 * (`run-event-compaction.ts`) is done by one compactor that only ever holds back the delta still being
 * joined.
 *
 * Rows are inserted with `ON CONFLICT DO NOTHING` on (thread, run, seq), so a write that is repeated
 * adds nothing, and one that failed is simply tried again with the next flush: the rows it did not
 * land stay queued, with the same `seq` they were given.
 */

/** Rows of one run's events per INSERT: four parameters each, well inside the driver's 65534. */
export const EVENT_INSERT_BATCH = 2000;

/** A turn is written once this many of its events have come in since the last write... */
export const FLUSH_EVERY_EVENTS = 200;
/** ...or this long after the last write, whichever comes first. It is also the turn's heartbeat. */
export const FLUSH_EVERY_MS = 5_000;

export type RunWriteTarget = {
  tenant: string;
  threadId: string;
  runId: string;
  agentId: string;
  startedAt: number;
};

const idOf = (message: unknown) => (message as { id?: unknown } | null)?.id;

/**
 * The messages to store for a thread whose row holds `stored` when a turn ends with `messages`: those, as
 * they are, when everything stored is among them, and otherwise with what they lack put back, in the order
 * the row had it and what is new after it. Only what the turn's agent took out itself (`dropped`) goes.
 *
 * They come from this process's memory, which need not be whole: the store lets go of a thread, and an
 * earlier turn's write can land after a later one's. Written as they were, they took the place of the rest.
 */
export function withStored(
  stored: unknown[],
  messages: unknown[],
  dropped: ReadonlySet<unknown>,
): unknown[] {
  const held = new Map(messages.map((message) => [idOf(message), message]));
  const kept = stored.filter((message) => !dropped.has(idOf(message)));
  if (kept.every((message) => held.has(idOf(message)))) return messages;
  const known = new Set(kept.map(idOf));
  return [
    ...kept.map((message) => held.get(idOf(message)) ?? message),
    ...messages.filter((message) => !known.has(idOf(message))),
  ];
}

export class RunEventWriter {
  /** Whether the thread's row held messages that the ones given to {@link finish} lacked. */
  storedMore = false;
  private readonly compactor = createRunEventCompactor();
  /** Settled rows taken from the compactor and not yet in the database, with the `seq` they get. */
  private queued: BaseEvent[] = [];
  /** How many rows are in the database, which is the next row's `seq`. */
  private written = 0;
  private headed = false;
  /** Whether the turn has a row in `thread_run_liveness`: it was written to while it ran. */
  private live = false;
  /** Whether a mid-turn flush or liveness write has already been queued. */
  private flushRequested = false;
  private livenessRequested = false;
  private finished = false;
  private dropped: ReadonlySet<unknown> = new Set();
  private pushed = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly database: Database,
    private readonly target: RunWriteTarget,
  ) {}

  /** Events fed in since the last write was asked for: what the count trigger reads. */
  get pending(): number {
    return this.pushed;
  }

  /** Whether anything of the turn is in the database or already queued for a mid-turn write. */
  get started(): boolean {
    return this.headed || this.flushRequested;
  }

  push(event: BaseEvent): void {
    this.compactor.push(event);
    this.pushed += 1;
  }

  /**
   * 仅登记 `threads` / `thread_runs` / `thread_run_liveness(status='running')`，不提前冲刷事件队列：
   * 使同租户其他副本在轮次启动后毫秒级即可识别运行态，同时保持事件批次按既定 5 秒 / 200 事件节奏落盘（路线图 T-15）。
   */
  ensureLiveness(): void {
    if (this.livenessRequested || this.headed || this.finished) return;
    this.livenessRequested = true;
    this.flushRequested = true;
    const next = this.chain.then(() => this.writeLivenessHeader());
    this.chain = next.catch(() => undefined);
  }

  private flushing = false;

  /** {@link flush}, unless a write is still in flight: a slow database is not given a queue of them. */
  flushSoon(): void {
    if (this.flushing) return;
    this.flushing = true;
    void this.flush().finally(() => {
      this.flushing = false;
    });
  }

  /** Write what has settled, and stamp the turn as alive. Never rejects; a failure is logged and retried. */
  flush(): Promise<void> {
    this.pushed = 0;
    this.flushRequested = true;
    return this.enqueue(false, undefined);
  }

  /**
   * Write the rest, and mark the turn finished. `snapshot` is the thread's messages as of the turn's
   * end; it is written first, as it always was, and never over stored ones it lacks ({@link withStored}):
   * only those its agent `dropped` go.
   */
  finish(
    snapshot?: unknown[],
    dropped: ReadonlySet<unknown> = new Set(),
  ): Promise<void> {
    this.pushed = 0;
    this.finished = true;
    this.dropped = dropped;
    return this.enqueue(true, snapshot);
  }

  private enqueue(final: boolean, snapshot: unknown[] | undefined) {
    // The settled rows are taken in call order, and written in the same order.
    this.queued.push(...(final ? this.compactor.end() : this.compactor.take()));
    const next = this.chain.then(() => this.write(final, snapshot));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async writeLivenessHeader(): Promise<void> {
    if (this.headed || this.finished) return;
    const { tenant, threadId, runId, agentId, startedAt } = this.target;
    await runAsTenant(tenant, async () => {
      try {
        await this.database
          .insert(threads)
          .values({
            id: threadId,
            tenantId: tenant,
            agentId,
            createdAt: new Date(startedAt),
          })
          .onConflictDoNothing();
        await this.database
          .insert(threadRuns)
          .values({
            id: runId,
            threadId,
            agentId,
            eventCount: 0,
          })
          .onConflictDoNothing();
        await this.database
          .insert(threadRunLiveness)
          .values({ runId, status: "running" })
          .onConflictDoNothing();
        this.live = true;
        this.headed = true;
      } catch (error) {
        console.error(
          "thread liveness header failed",
          threadId,
          loggable(error),
        );
      }
    });
  }

  /** One step with reading the row: another turn's end, here or on another replica, writes it too. */
  private async writeMessages(snapshot: unknown[]): Promise<void> {
    const { threadId } = this.target;
    await this.database.transaction(async (transaction) => {
      const [row] = await transaction
        .select({ messages: threads.messagesSnapshot })
        .from(threads)
        .where(eq(threads.id, threadId))
        .for("no key update");
      const messages = withStored(row?.messages ?? [], snapshot, this.dropped);
      await transaction
        .update(threads)
        .set({ messagesSnapshot: messages, updatedAt: new Date() })
        .where(eq(threads.id, threadId));
      this.storedMore = messages !== snapshot;
    });
  }

  private async write(
    final: boolean,
    snapshot: unknown[] | undefined,
  ): Promise<void> {
    const { tenant, threadId, runId, agentId, startedAt } = this.target;
    // The macrotask that lands this write has no async-local-storage frame of the request that
    // produced it, so the tenant is re-entered here by hand. Without it the connection runs as
    // `system`, row-level security filters the row out of its own UPDATE, and nothing is written.
    await runAsTenant(tenant, async () => {
      try {
        if (!this.headed || final) {
          await this.database
            .insert(threads)
            .values({
              id: threadId,
              tenantId: tenant,
              agentId,
              createdAt: new Date(startedAt),
            })
            .onConflictDoNothing();
        }
        if (final && snapshot) await this.writeMessages(snapshot);
        if (!this.headed) {
          await this.database
            .insert(threadRuns)
            .values({
              id: runId,
              threadId,
              agentId,
              eventCount: 0,
            })
            .onConflictDoNothing();
          // A turn written in one go is finished the moment it exists, which is what no row says.
          if (!final) {
            await this.database
              .insert(threadRunLiveness)
              .values({ runId, status: "running" })
              .onConflictDoNothing();
            this.live = true;
          }
          this.headed = true;
        }
        /*
         * Taken before anything is awaited: rows queued while this write is in flight belong to the next
         * one, and a failed write puts these back in front of them with the `seq` they were given.
         */
        const first = this.written;
        const rows = this.queued;
        this.queued = [];
        try {
          /*
           * One INSERT binds four parameters a row and the driver takes 65534, so a run past 16383
           * events lost every one of them at once, and a thinking run is made of one event per token.
           * Written in batches, inside one transaction with the count: they all land or none do.
           */
          await this.database.transaction(async (transaction) => {
            for (let at = 0; at < rows.length; at += EVENT_INSERT_BATCH)
              await transaction
                .insert(threadRunEvents)
                .values(
                  rows
                    .slice(at, at + EVENT_INSERT_BATCH)
                    .map((event, offset) => ({
                      threadId,
                      runId,
                      seq: first + at + offset,
                      event,
                    })),
                )
                .onConflictDoNothing();
            await transaction
              .update(threadRuns)
              .set({ eventCount: first + rows.length })
              .where(eq(threadRuns.id, runId));
            if (this.live)
              await transaction
                .update(threadRunLiveness)
                .set({
                  heartbeatAt: new Date(),
                  ...(final ? { status: "finished" } : {}),
                })
                .where(
                  and(
                    eq(threadRunLiveness.runId, runId),
                    // A turn the sweep already called interrupted is not moved back to running.
                    ...(final ? [] : [eq(threadRunLiveness.status, "running")]),
                  ),
                );
          });
          this.written = first + rows.length;
        } catch (error) {
          this.queued = [...rows, ...this.queued];
          throw error;
        }
      } catch (error) {
        console.error("thread persistence failed", threadId, loggable(error));
      }
    });
  }
}
