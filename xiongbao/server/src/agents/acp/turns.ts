import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Database } from "../../db/client";
import {
  type AcpTurnStatus,
  acpTurns,
  botLifecycle,
  taskEvents,
  tasks,
  threads,
} from "../../db/schema";
import {
  currentTenant,
  isPersonTenant,
  isTenantFramed,
  runAsTenant,
} from "../../tenant/context";
import { isPressedBy, type SignedInWith } from "../../tenant/sign-in-frame";
import { turnTakenBack } from "../../threads/called-off";
import {
  AccountCutError,
  forEveryone,
  QUEUED_CUT_REASON,
  refusedAtCut,
  refusedSinceAsked,
} from "../../xiongbao-account/sign-in";

/**
 * The turns of external employees (Codex, Claude Code, Hermes on the owner's computer), one row
 * each, from the server queueing a turn to the device ending it.
 *
 * A TURN WAITS IN ITS LANE. A lane is one employee in one conversation thread: the device keeps
 * each `(agentId, threadId)` apart (its own ACP session), so two threads, or two employees in one
 * group thread, run side by side on one computer, while the turns of one lane go one after another
 * in the order they were queued. Not the computer-action queue (devices/queue.ts), which runs one
 * action per device and pauses the whole device on an unknown outcome; a turn waiting hours for a
 * permission answer holds only its own lane.
 *
 * `queued`: not on the device yet. `sent`: written to the device, not acknowledged. `running` /
 * `awaiting` (a permission answer): the device has it. `done`, `interrupted` (the adapter's process
 * went away, or the device no longer knows the turn), `cancelled`: over, and FINAL: nothing changes
 * a final row again, so a replayed end or a late cancel cannot reopen or re-end a turn.
 */

/** The device has the turn (or was just given it): its lane is busy. */
export const ACTIVE_ACP_TURN_STATUSES = [
  "sent",
  "running",
  "awaiting",
] as const satisfies readonly AcpTurnStatus[];

/**
 * Not on the device yet: the queue (spec §3, a turn leaves it when the device says it started). What
 * `countQueued` and an offline employee's 「N 件排队中」 count.
 */
export const WAITING_ACP_TURN_STATUSES = [
  "queued",
  "sent",
] as const satisfies readonly AcpTurnStatus[];

/** Over. A row in one of these is never changed again. */
export const FINAL_ACP_TURN_STATUSES = [
  "done",
  "interrupted",
  "cancelled",
] as const satisfies readonly AcpTurnStatus[];

export function isFinalAcpTurnStatus(status: string): boolean {
  return (FINAL_ACP_TURN_STATUSES as readonly string[]).includes(status);
}

export type AcpTurnRow = typeof acpTurns.$inferSelect;

/**
 * A stored turn's prompt: `{content, runRef?}` (`runRef`: the card of the run that queued it), or
 * the bare content of a turn stored before it carried one. `signedInWith` is the sign-in it was asked
 * through (none stored: unknown); `accountCut` says the 熊宝 account was cut since (account-cut.ts).
 * `byHirer`: the employee's hirer asked for it on the card themselves, wherever they pressed it
 * ({@link askedByHirer}).
 */
export function acpPromptOf(row: Pick<AcpTurnRow, "prompt">): {
  content: unknown[];
  runRef?: string;
  /** A goal's turn on trial: held to reading, whoever follows it (`trialAllows`). */
  trial?: true;
  signedInWith?: SignedInWith;
  accountCut?: true;
  /** Cancelled before it began, by a cut or with its computer: `createDroppedTurnNotices` says so, once. */
  dropped?: true;
  /** Cancelled because its computer was removed, and told like a cut ({@link CUT_MARKS}). */
  computerRemoved?: true;
  /**
   * Dropped with the rest of what waited while its person's whole account was disabled; `acted`: and an
   * action had been done in its conversation before.
   */
  voided?: true | "acted";
  /** When it was last handed to the computer, in epoch milliseconds (`claim`). */
  claimedAt?: number;
  /** Cancelled because whoever asked (`askedBy`) did not hire the employee, and told the same way. */
  notTheirs?: { askedBy: string };
  /** Cancelled with the 熊宝 account of the colleague in whose conversation it was: not its hirer's. */
  askedByOther?: true;
  /**
   * For work another employee handed to it: the conversation that waits for what comes of it. Kept here, for
   * the card moves when its person gives it to somebody else.
   */
  askedIn?: string;
  /** It is `done`, and ended in an error over there. */
  failed?: true;
} {
  const { prompt } = row;
  if (Array.isArray(prompt)) return { content: prompt };
  if (prompt && typeof prompt === "object") {
    const {
      content,
      runRef,
      trial,
      signedInWith,
      accountCut,
      computerRemoved,
      voided,
      claimedAt,
      notTheirs,
      askedByOther,
      askedIn,
      failed,
    } = prompt as {
      claimedAt?: unknown;
      content?: unknown;
      runRef?: unknown;
      trial?: unknown;
      signedInWith?: unknown;
      accountCut?: unknown;
      computerRemoved?: unknown;
      voided?: unknown;
      notTheirs?: unknown;
      askedByOther?: unknown;
      askedIn?: unknown;
      failed?: unknown;
    };
    return {
      content: Array.isArray(content) ? content : [],
      ...(typeof runRef === "string" && runRef ? { runRef } : {}),
      ...(trial === true ? { trial: true as const } : {}),
      ...(signedInWith === "own" || signedInWith === "xiongbao"
        ? { signedInWith }
        : {}),
      ...(accountCut ? { accountCut: true as const } : {}),
      ...(accountCut === CUT_MARKS.untold || accountCut === CUT_MARKS.told
        ? { dropped: true as const }
        : {}),
      ...(computerRemoved ? { computerRemoved: true as const } : {}),
      ...(voided === true || voided === "acted" ? { voided } : {}),
      ...(typeof claimedAt === "number" ? { claimedAt } : {}),
      ...(notTheirs ? { notTheirs: notTheirs as { askedBy: string } } : {}),
      ...(askedByOther ? { askedByOther: true as const } : {}),
      ...(typeof askedIn === "string" ? { askedIn } : {}),
      ...(failed === true ? { failed: true as const } : {}),
    };
  }
  return { content: [] };
}

/**
 * What the ids of the runs that do this turn begin with: the run that asked for it, or one started from
 * the queue (`createAcpTurnStarter`), a new one each time the turn is taken up again.
 */
export const acpRunsOf = (
  row: Pick<AcpTurnRow, "turnId" | "prompt">,
): string[] => {
  const { runRef } = acpPromptOf(row);
  return [`acp-${row.turnId}-`, ...(runRef ? [runRef] : [])];
};

/**
 * What a cut of the 熊宝 account wrote on a turn (`prompt.accountCut`): `stopped` was with the computer
 * and is not gone on with; `untold` never started and was cancelled; `told` is that, once its
 * conversation has been told.
 */
export const CUT_MARKS = {
  stopped: "stopped",
  untold: "untold",
  told: "told",
} as const;
export type CutMark = (typeof CUT_MARKS)[keyof typeof CUT_MARKS];
export const cutMark = sql`${acpTurns.prompt}->>'accountCut'`;
const promptWith = (more: SQL) =>
  sql`(case when jsonb_typeof(${acpTurns.prompt}) = 'array' then jsonb_build_object('content', ${acpTurns.prompt}) else ${acpTurns.prompt} end) || ${more}`;
export const promptMarked = (mark: CutMark) =>
  promptWith(sql`jsonb_build_object('accountCut', ${mark}::text)`);

/** Never started and void: its conversation is still to be told (`createDroppedTurnNotices`), as `voided`. */
export const promptDropped = (acted: SQL<boolean>) =>
  sql`${promptMarked(CUT_MARKS.untold)} || jsonb_build_object('voided', case when ${acted} then '"acted"'::jsonb else 'true'::jsonb end)`;

/**
 * Held to the end of this transaction by whoever puts the work of a hop's try (`runRef`) in the queue, and by
 * whoever, finding none there, writes down that it is not to come any more (`alreadyAtItFrom`): one after the
 * other, so the second of them sees what the first did.
 */
export const oneAtATimeFor = (
  handle: Pick<Database, "execute">,
  tenantId: string,
  runRef: string,
) =>
  handle.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`handed-work\u001f${tenantId}\u001f${runRef}`}, 0))`,
  );

export type AcpTurnStore = {
  /**
   * Queue a turn. A `turnId` already stored is left as it is. Throws for work its person has stopped since it
   * was handed over (`turnTakenBack`): it would begin all the same.
   */
  enqueue(turn: {
    tenantId: string;
    agentId: string;
    threadId: string;
    deviceId: string;
    turnId: string;
    prompt: unknown;
  }): Promise<void>;
  /**
   * The lane's next turn: its oldest `queued` one, or null when none is queued or one of the lane's
   * turns is still active (`sent`, `running`, `awaiting`).
   */
  nextForThread(
    tenantId: string,
    threadId: string,
    agentId: string,
  ): Promise<AcpTurnRow | null>;
  /**
   * Every `queued` turn for this device, oldest first, but not of an employee its person has paused:
   * those stay in the queue, and start once the employee is resumed.
   */
  queuedForDevice(tenantId: string, deviceId: string): Promise<AcpTurnRow[]>;
  /**
   * Moves the tenant's turn to `status` (and `lastSeq` up to `lastSeq`). False when the tenant has
   * no such turn or it is already final. `failed`: it ended in an error over there.
   */
  setStatus(
    tenantId: string,
    turnId: string,
    status: AcpTurnStatus,
    lastSeq?: number,
    failed?: boolean,
  ): Promise<boolean>;
  /**
   * The turns that are not over which this run put in the queue (`runRef`), or is following (`acp-<turn>-…`,
   * `createAcpTurnStarter`), oldest first.
   */
  openFor(tenantId: string, runId: string): Promise<AcpTurnRow[]>;
  /** The employee's turns the device has not taken yet (`queued` and `sent`). */
  countQueued(tenantId: string, agentId: string): Promise<number>;
  get(tenantId: string, turnId: string): Promise<AcpTurnRow | null>;
  /** This device's `sent`, `running` and `awaiting` turns, oldest first. */
  activeForDevice(tenantId: string, deviceId: string): Promise<AcpTurnRow[]>;
  /**
   * The lane's turns on this device that are not over, oldest first; null when this device never
   * had a turn of that lane (its frames are not this tenant's to take in).
   */
  openInLane(
    tenantId: string,
    deviceId: string,
    agentId: string,
    threadId: string,
  ): Promise<AcpTurnRow[] | null>;
  /** `queued` → `sent`, once: the row when this call took it, null otherwise. */
  claim(tenantId: string, turnId: string): Promise<AcpTurnRow | null>;
  /**
   * `sent` → `queued`, for a claimed turn that could not be started; → `cancelled` when the 熊宝 account
   * was cut since it was asked for.
   */
  unclaim(tenantId: string, turnId: string): Promise<void>;
  /** Raises `lastSeq` (never lowers it), whatever the status. */
  recordSeq(tenantId: string, turnId: string, lastSeq: number): Promise<void>;
  /**
   * The thread's turns that are not over (queued, on a device, waiting for an answer), oldest first:
   * of one employee when `agentId` is given, else of every employee in it, whatever the device.
   * `ofNoOpenCard`: but for the rounds of its cards that are followed and open.
   */
  openInThread(
    tenantId: string,
    threadId: string,
    agentId?: string,
    options?: { ofNoOpenCard?: boolean },
  ): Promise<AcpTurnRow[]>;
};

/**
 * Whether work handed over has gone on from its card (the `tasks` of the query), beside the tries of its hop: with
 * 催一下, its person's or the checker's, or given to another and back. Told by its history: a nudge that began no
 * round leaves `last_nudged_at` behind all the same.
 */
export const goneOnFromCard = (tenantId: string) =>
  sql<boolean>`exists (select 1 from ${taskEvents} where ${taskEvents.tenantId} = ${tenantId} and ${taskEvents.taskId} = ${tasks}.id and ${taskEvents.kind} in ('nudged', 'reassigned'))`;

/** Whether a run is one of a card's (the `tasks` of the query): that filed it, is its round, or is in its history. */
export const isRunOfCard = (run: string | SQL) =>
  sql`(${tasks.runRef} = ${run} or ${tasks.activeRunRef} = ${run} or exists (select 1 from ${taskEvents}
    where ${taskEvents.tenantId} = ${tasks.tenantId} and ${taskEvents.taskId} = ${tasks}.id
      and ${taskEvents.detail}->>'runId' = ${run}))`;

/**
 * Whether a turn (the `acp_turns` of the query) is a round of a card that is followed, open and its employee's, but
 * for the card `besides`. Servers before this one hung a round that had waited for its computer on the card its
 * conversation had last: it is of the card that asked for it, which has it in its history.
 */
export const onOpenCard = (besides?: string) => sql`exists (
  select 1 from ${tasks}
    where ${tasks.tenantId} = ${acpTurns.tenantId} and ${tasks.tracked}
      and ${tasks.status} in ('running', 'needs_action', 'awaiting_review')
      and ${tasks.executorAgentId} = ${acpTurns.agentId}
      and ${besides === undefined ? sql`true` : ne(tasks.id, besides)}
      and (${isRunOfCard(sql`${acpTurns.prompt}->>'runRef'`)}
        or case when starts_with(${tasks.activeRunRef}, 'acp-' || ${acpTurns.turnId} || '-')
          then not exists (select 1 from ${taskEvents}
            where ${taskEvents.tenantId} = ${tasks.tenantId} and ${taskEvents.taskId} <> ${tasks}.id
              and ${taskEvents.detail}->>'runId' = ${acpTurns.prompt}->>'runRef') end))`;

export function createAcpTurnStore(
  database: Database,
  options: {
    /** A turn put back was cancelled instead (see `unclaim`): its owner has not been told. */
    onDropped?: (tenantId: string) => void;
  } = {},
): AcpTurnStore {
  const inLane = (tenantId: string, threadId: string, agentId: string) =>
    and(
      eq(acpTurns.tenantId, tenantId),
      eq(acpTurns.threadId, threadId),
      eq(acpTurns.agentId, agentId),
    );
  const oldestFirst = [asc(acpTurns.createdAt), asc(acpTurns.id)] as const;
  const raise = (lastSeq: number) =>
    sql`greatest(${acpTurns.lastSeq}, ${lastSeq})`;

  return {
    async enqueue(turn) {
      const { signedInWith, runRef } = acpPromptOf(turn);
      const { tenantId, turnId, agentId } = turn;
      // Asked for in a group by somebody who did not hire this employee: queued in the hirer's name.
      const here = isTenantFramed() ? currentTenant() : undefined;
      const asker =
        here !== tenantId && isPersonTenant(here) ? here : undefined;
      const byHirer = !asker && isPressedBy(tenantId);
      const stopped = async (handle: Pick<Database, "execute">) =>
        runRef !== undefined && (await turnTakenBack(handle, tenantId, runRef));
      const never = () =>
        new Error("its person stopped this work meanwhile, or another has it");
      await runAsTenant(tenantId, async () => {
        await database.transaction(async (transaction) => {
          if (runRef) await oneAtATimeFor(transaction, tenantId, runRef);
          // Asked for by a sign-in that is gone by now: queued after the cut, nothing would cancel it.
          if (
            signedInWith === "xiongbao" &&
            (await refusedAtCut(transaction, turn.tenantId, signedInWith))
          )
            throw new Error("the 熊宝 account that asked for this turn is cut");
          if (
            asker &&
            (await refusedSinceAsked(transaction, turn.tenantId, {
              userId: asker,
              via: "unknown",
            }))
          )
            throw new AccountCutError(forEveryone(QUEUED_CUT_REASON));
          if (await stopped(transaction)) throw never();
          // Held until this is written: whoever cancels the card, or gives it to another, finds the turn after that.
          const [hop] = runRef
            ? await transaction
                .select({
                  askedIn: threads.id,
                  status: tasks.status,
                  by: tasks.executorAgentId,
                  id: tasks.id,
                })
                .from(tasks)
                .leftJoin(threads, eq(threads.id, tasks.channelRef))
                .where(
                  and(
                    eq(tasks.tenantId, tenantId),
                    eq(tasks.runRef, runRef),
                    eq(tasks.source, "handoff"),
                  ),
                )
                .limit(1)
                .for("share", { of: tasks })
            : [];
          // Asked once it is held: a nudge that had it until then is on it by now.
          const [goneOn] = hop
            ? await transaction
                .select({ id: tasks.id })
                .from(tasks)
                .where(and(eq(tasks.id, hop.id), goneOnFromCard(tenantId)))
            : [];
          if (
            goneOn ||
            hop?.status === "cancelled" ||
            (hop?.by && hop.by !== agentId)
          )
            throw never();
          await transaction
            .insert(acpTurns)
            .values({
              tenantId: turn.tenantId,
              agentId: turn.agentId,
              threadId: turn.threadId,
              deviceId: turn.deviceId,
              turnId: turn.turnId,
              status: "queued",
              prompt:
                hop?.askedIn || byHirer
                  ? {
                      ...(turn.prompt as object),
                      ...(hop?.askedIn ? { askedIn: hop.askedIn } : {}),
                      ...(byHirer ? { byHirer } : {}),
                    }
                  : turn.prompt,
            })
            .onConflictDoNothing({ target: acpTurns.turnId });
        });
        // Stopped while this was written: whoever did it (`stopHandoff`) looked for a turn before there was one.
        if (!(await stopped(database))) return;
        await database
          .update(acpTurns)
          .set({ status: "cancelled", updatedAt: sql`now()` })
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.turnId, turnId),
              notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            ),
          );
        throw never();
      });
    },

    async nextForThread(tenantId, threadId, agentId) {
      return runAsTenant(tenantId, async () => {
        const [busy] = await database
          .select({ id: acpTurns.id })
          .from(acpTurns)
          .where(
            and(
              inLane(tenantId, threadId, agentId),
              inArray(acpTurns.status, [...ACTIVE_ACP_TURN_STATUSES]),
            ),
          )
          .limit(1);
        if (busy) return null;
        const [next] = await database
          .select()
          .from(acpTurns)
          .where(
            and(
              inLane(tenantId, threadId, agentId),
              eq(acpTurns.status, "queued"),
            ),
          )
          .orderBy(...oldestFirst)
          .limit(1);
        return next ?? null;
      });
    },

    async queuedForDevice(tenantId, deviceId) {
      return runAsTenant(tenantId, () =>
        database
          .select()
          .from(acpTurns)
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.deviceId, deviceId),
              eq(acpTurns.status, "queued"),
              notExists(
                database
                  .select({ agentId: botLifecycle.agentId })
                  .from(botLifecycle)
                  .where(
                    and(
                      eq(botLifecycle.ownerUserId, tenantId),
                      eq(botLifecycle.agentId, acpTurns.agentId),
                      isNotNull(botLifecycle.pausedAt),
                    ),
                  ),
              ),
            ),
          )
          .orderBy(...oldestFirst),
      );
    },

    async setStatus(tenantId, turnId, status, lastSeq, failed = false) {
      // Begun by the version before, which did not write down when: that it had is known only until now.
      const begun = sql`case when ${inArray(acpTurns.status, [...ACTIVE_ACP_TURN_STATUSES])} then jsonb_build_object('claimedAt', coalesce((${acpTurns.prompt}->>'claimedAt')::bigint, (extract(epoch from ${acpTurns.updatedAt}) * 1000)::bigint)) else '{}'::jsonb end`;
      const more = [
        ...(isFinalAcpTurnStatus(status) ? [begun] : []),
        ...(failed ? [sql`'{"failed": true}'::jsonb`] : []),
      ];
      const rows = await runAsTenant(tenantId, () =>
        database
          .update(acpTurns)
          .set({
            status,
            updatedAt: sql`now()`,
            ...(lastSeq === undefined ? {} : { lastSeq: raise(lastSeq) }),
            ...(more.length > 0
              ? { prompt: promptWith(sql.join(more, sql` || `)) }
              : {}),
          })
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.turnId, turnId),
              notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            ),
          )
          .returning({ id: acpTurns.id }),
      );
      return rows.length > 0;
    },

    async openFor(tenantId, runId) {
      return runAsTenant(tenantId, () =>
        database
          .select()
          .from(acpTurns)
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              or(
                sql`${acpTurns.prompt}->>'runRef' = ${runId}`,
                sql`starts_with(${runId}, 'acp-' || ${acpTurns.turnId} || '-')`,
              ),
              notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            ),
          )
          .orderBy(...oldestFirst),
      );
    },

    async countQueued(tenantId, agentId) {
      const [row] = await runAsTenant(tenantId, () =>
        database
          .select({ count: sql<number>`count(*)::int` })
          .from(acpTurns)
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.agentId, agentId),
              inArray(acpTurns.status, [...WAITING_ACP_TURN_STATUSES]),
            ),
          ),
      );
      return row?.count ?? 0;
    },

    async get(tenantId, turnId) {
      const [row] = await runAsTenant(tenantId, () =>
        database
          .select()
          .from(acpTurns)
          .where(
            and(eq(acpTurns.tenantId, tenantId), eq(acpTurns.turnId, turnId)),
          )
          .limit(1),
      );
      return row ?? null;
    },

    async activeForDevice(tenantId, deviceId) {
      return runAsTenant(tenantId, () =>
        database
          .select()
          .from(acpTurns)
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.deviceId, deviceId),
              inArray(acpTurns.status, [...ACTIVE_ACP_TURN_STATUSES]),
            ),
          )
          .orderBy(...oldestFirst),
      );
    },

    async openInLane(tenantId, deviceId, agentId, threadId) {
      return runAsTenant(tenantId, async () => {
        const lane = and(
          inLane(tenantId, threadId, agentId),
          eq(acpTurns.deviceId, deviceId),
        );
        const open = await database
          .select()
          .from(acpTurns)
          .where(
            and(
              lane,
              notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            ),
          )
          .orderBy(...oldestFirst);
        if (open.length > 0) return open;
        const [any] = await database
          .select({ id: acpTurns.id })
          .from(acpTurns)
          .where(lane)
          .limit(1);
        return any ? [] : null;
      });
    },

    async claim(tenantId, turnId) {
      const [row] = await runAsTenant(tenantId, () =>
        database
          .update(acpTurns)
          .set({
            status: "sent",
            prompt: promptWith(
              sql`jsonb_build_object('claimedAt', ${Date.now()}::bigint)`,
            ),
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.turnId, turnId),
              eq(acpTurns.status, "queued"),
            ),
          )
          .returning(),
      );
      return row ?? null;
    },

    async unclaim(tenantId, turnId) {
      const stopped = sql`${cutMark} is not null`;
      const [row] = await runAsTenant(tenantId, () =>
        database
          .update(acpTurns)
          .set({
            status: sql`case when ${stopped} then 'cancelled' else 'queued' end`,
            prompt: sql`case when ${stopped} then ${promptMarked(CUT_MARKS.untold)} else ${acpTurns.prompt} end`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.turnId, turnId),
              eq(acpTurns.status, "sent"),
            ),
          )
          .returning({ status: acpTurns.status }),
      );
      if (row?.status === "cancelled") options.onDropped?.(tenantId);
    },

    async openInThread(tenantId, threadId, agentId, { ofNoOpenCard } = {}) {
      return runAsTenant(tenantId, () =>
        database
          .select()
          .from(acpTurns)
          .where(
            and(
              eq(acpTurns.tenantId, tenantId),
              eq(acpTurns.threadId, threadId),
              ...(agentId ? [eq(acpTurns.agentId, agentId)] : []),
              ...(ofNoOpenCard ? [sql`not ${onOpenCard()}`] : []),
              notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            ),
          )
          .orderBy(...oldestFirst),
      );
    },

    async recordSeq(tenantId, turnId, lastSeq) {
      await runAsTenant(tenantId, () =>
        database
          .update(acpTurns)
          .set({ lastSeq: raise(lastSeq) })
          .where(
            and(eq(acpTurns.tenantId, tenantId), eq(acpTurns.turnId, turnId)),
          ),
      );
    },
  };
}
