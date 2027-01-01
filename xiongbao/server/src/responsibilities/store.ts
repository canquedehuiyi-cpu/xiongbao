import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  EXTERNAL_GOAL_TRIAL_ONLY,
  ExternalEmployeeWorkRefusedError,
  isExternalEmployee,
} from "../agents/acp/external";
import type { Database } from "../db/client";
import { routines } from "../db/schema/coworker";
import {
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  responsibilityTriggers,
} from "../db/schema/responsibilities";
import { workItems } from "../db/schema/work";
import { switchedOnAgain, writeTakenBack } from "../threads/called-off";
import {
  afterEdit,
  arrangedNow,
  mayReopen,
  REOPEN_NEEDS_REVIEW,
  reviewNeeded,
} from "../xiongbao-account/sign-in";
import { goalCutReason } from "./account-cut";
import { NEVER_STARTED, RESPONSIBILITY_RUN_KIND } from "./engine";
import {
  eventSubject,
  type GoalRepeats,
  parseResponsibilityEvent,
  parseResponsibilityInput,
  parseResponsibilityPatch,
  type Responsibility,
  ResponsibilityNotFoundError,
  ResponsibilityRefusedError,
  type ResponsibilityStore,
  routineRunsGoal,
  whyItRepeats,
} from "./types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * How many events one run carries: its own and at most this many folded in after it, the same cap
 * the `merged_event_ids` column checks (migration 0013). Past it a new run starts.
 */
export const MAX_FOLDED_EVENTS = 9;
/**
 * How much event payload one run carries in all, in JSON characters. An event fits in 32 KiB
 * (`MAX_EVENT_PAYLOAD`); ten of them would be a turn of mostly event, so a run stops taking more at
 * twice that.
 */
export const MAX_FOLDED_PAYLOAD = 65_536;
type Connection = Database | Transaction;
export type ResponsibilityTargetResolver = (
  ownerUserId: string,
  agentId: string,
  channelId: string,
) => Promise<{ threadId: string } | null>;

export function createResponsibilityStore(
  database: Database,
  options: { resolveTarget: ResponsibilityTargetResolver },
): ResponsibilityStore {
  async function owned(
    connection: Connection,
    ownerUserId: string,
    id: string,
    lock = false,
  ): Promise<Responsibility> {
    const query = connection
      .select()
      .from(responsibilities)
      .where(
        and(
          eq(responsibilities.id, id),
          eq(responsibilities.ownerUserId, ownerUserId),
        ),
      );
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw new ResponsibilityNotFoundError();
    return row;
  }
  async function queueRun(
    transaction: Transaction,
    runId: string,
    key = runId,
  ) {
    await transaction
      .insert(workItems)
      .values({ kind: RESPONSIBILITY_RUN_KIND, key, payload: { runId } })
      .onConflictDoNothing();
  }
  /**
   * Why this goal runs again and again (`GoalRepeats`), read where it already lives: its own flag,
   * its subscriptions, its enabled triggers, and the enabled routines of its Bot that run it
   * (`routineRunsGoal`: the goal a routine records, or for an older routine its id or whole quoted
   * title).
   */
  async function repeatsOf(
    connection: Connection,
    goal: Pick<
      Responsibility,
      "id" | "ownerUserId" | "agentId" | "title" | "recurring" | "subscriptions"
    >,
  ): Promise<GoalRepeats | null> {
    if (goal.recurring) return "recurring";
    // A person keeps at most 20 routines switched on (`MAX_ENABLED_ROUTINES`), so this read is small.
    const enabled = await connection
      .select({
        goalId: routines.goalId,
        goalByTitle: routines.goalByTitle,
        instruction: routines.instruction,
      })
      .from(routines)
      .where(
        and(
          eq(routines.ownerUserId, goal.ownerUserId),
          eq(routines.agentId, goal.agentId),
          eq(routines.enabled, true),
        ),
      );
    if (enabled.some((routine) => routineRunsGoal(routine, goal)))
      return "routine";
    if (goal.subscriptions.length > 0) return "event";
    const [trigger] = await connection
      .select({ id: responsibilityTriggers.id })
      .from(responsibilityTriggers)
      .where(
        and(
          eq(responsibilityTriggers.responsibilityId, goal.id),
          eq(responsibilityTriggers.enabled, true),
        ),
      )
      .limit(1);
    return trigger ? "event" : null;
  }
  /**
   * Folds this event into a run of this goal that is about the same subject and has not started:
   * queued, never answered, with room for one more event. The run's id, or null to make a new run.
   *
   * Called with the goal's row locked (`ingestEvent` takes it `for update`), and `beginRun` takes the
   * same lock before it moves a run off `queued`, so an event is folded into a run before that run
   * reads its events or not at all. One resumed after an answer (`continuation`) carries on a turn
   * already under way, so it never takes events.
   *
   * NOT A RUN WAITING TO BE TRIED AGAIN. One whose model failed, or whose external employee's
   * computer was away (`offlineRetries`), waits up to an hour between tries
   * and may fail for good when they are spent; an event folded into it would wait as long and be
   * lost with it, and would change the message the run already sent once. Such a run has started
   * before, so it takes no events: a new one gets a run of its own.
   *
   * THE NEWEST SUCH RUN. When the oldest is full by payload, a later event opened another; the
   * events after that belong in the newer one, not each in a run of its own.
   *
   * A RUN WAITING FOR ITS CONVERSATION TAKES EVENTS, AND ITS WAIT STARTS AGAIN. A run put back
   * because another run had the conversation (`BUSY_RETRY`) has run nothing, and is exactly where a
   * burst lands while the first event's run is under way. Its wait is counted on its queue item and
   * it fails when the wait is spent; an event folded in near the end would fail with it, though a
   * run of its own would have had the whole wait. So folding in gives the run its wait back.
   */
  async function foldInto(
    transaction: Transaction,
    responsibilityId: string,
    subject: string,
    eventId: string,
    event: { payload: Record<string, unknown> },
  ): Promise<string | null> {
    const waiting = await transaction
      .select({
        id: responsibilityRuns.id,
        eventId: responsibilityRuns.eventId,
        mergedEventIds: responsibilityRuns.mergedEventIds,
      })
      .from(responsibilityRuns)
      .innerJoin(
        responsibilityEvents,
        eq(responsibilityEvents.id, responsibilityRuns.eventId),
      )
      .where(
        and(
          eq(responsibilityRuns.responsibilityId, responsibilityId),
          eq(responsibilityRuns.status, "queued"),
          isNull(responsibilityRuns.continuation),
          eq(responsibilityEvents.subject, subject),
          sql`jsonb_array_length(${responsibilityRuns.mergedEventIds}) < ${MAX_FOLDED_EVENTS}`,
          // Not one waiting to be tried again after its model failed (`FAILED_RETRY`): see above.
          sql`not exists (select 1 from ${workItems} where ${workItems.kind} = ${RESPONSIBILITY_RUN_KIND} and ${workItems.key} = ${responsibilityRuns.id} and ${workItems.payload} ?| array['failedRetries', 'offlineRetries'])`,
        ),
      )
      .orderBy(desc(responsibilityRuns.createdAt))
      .limit(1)
      .for("update", { of: responsibilityRuns });
    const run = waiting[0];
    if (!run) return null;
    const [carried] = await transaction
      .select({
        size: sql<number>`coalesce(sum(length(${responsibilityEvents.payload}::text)), 0)::int`,
      })
      .from(responsibilityEvents)
      .where(
        inArray(responsibilityEvents.id, [run.eventId, ...run.mergedEventIds]),
      );
    if (
      (carried?.size ?? 0) + JSON.stringify(event.payload).length >
      MAX_FOLDED_PAYLOAD
    )
      return null;
    await transaction
      .update(responsibilityRuns)
      .set({ mergedEventIds: [...run.mergedEventIds, eventId] })
      .where(eq(responsibilityRuns.id, run.id));
    await transaction
      .update(workItems)
      .set({
        // `::text::jsonb`, as the queue writes it: the driver sends a JSON string as a jsonb string.
        payload: sql`${workItems.payload} || ${JSON.stringify({ busyRetries: 0 })}::text::jsonb`,
      })
      .where(
        and(
          eq(workItems.kind, RESPONSIBILITY_RUN_KIND),
          eq(workItems.key, run.id),
        ),
      );
    return run.id;
  }
  const store: ResponsibilityStore = {
    async create(ownerUserId, input) {
      const value = parseResponsibilityInput(input);
      /*
       * A duty runs with nobody asking, so nobody would answer an external employee's requests: its
       * goal is on trial only, which reads and asks nobody (agents/acp/external.ts).
       */
      if (
        !value.trial &&
        (await isExternalEmployee(database, ownerUserId, value.agentId))
      )
        throw new ExternalEmployeeWorkRefusedError(EXTERNAL_GOAL_TRIAL_ONLY);
      const target = await options.resolveTarget(
        ownerUserId,
        value.agentId,
        value.channelId,
      );
      if (!target)
        throw new ResponsibilityRefusedError(
          "Choose an accessible Bot and conversation you belong to.",
        );
      const [row] = await database
        .insert(responsibilities)
        .values({
          id: randomUUID(),
          ownerUserId,
          threadId: target.threadId,
          ...value,
          signedInWith: await arrangedNow(ownerUserId),
        })
        .returning();
      if (!row) throw new Error("Responsibility creation returned no row.");
      return row;
    },
    list: (ownerUserId) =>
      database
        .select()
        .from(responsibilities)
        .where(eq(responsibilities.ownerUserId, ownerUserId))
        .orderBy(desc(responsibilities.updatedAt))
        .limit(100),
    get: (ownerUserId, id) => owned(database, ownerUserId, id),
    async update(ownerUserId, id, input) {
      const patch = parseResponsibilityPatch(input);
      const via = await arrangedNow(ownerUserId);
      return database.transaction(async (transaction) => {
        const existing = await owned(transaction, ownerUserId, id, true);
        // An external employee's goal stays on trial (agents/acp/external.ts).
        if (
          patch.trial === false &&
          (await isExternalEmployee(database, ownerUserId, existing.agentId))
        )
          throw new ExternalEmployeeWorkRefusedError(EXTERNAL_GOAL_TRIAL_ONLY);
        const [row] = await transaction
          .update(responsibilities)
          .set({ ...patch, ...afterEdit(existing, via), updatedAt: new Date() })
          .where(eq(responsibilities.id, id))
          .returning();
        if (!row) throw new ResponsibilityNotFoundError();
        return row;
      });
    },
    async transition(ownerUserId, id, status, { byItself, before } = {}) {
      if (!["active", "paused", "completed"].includes(status))
        throw new ResponsibilityRefusedError(
          "Choose active, paused or completed.",
        );
      const via = status === "active" ? await arrangedNow(ownerUserId) : null;
      const reopen = await mayReopen(ownerUserId);
      return database.transaction(async (transaction) => {
        const existing = await owned(transaction, ownerUserId, id, true);
        if (existing.status === "completed" && status !== "completed")
          throw new ResponsibilityRefusedError(
            "A completed goal can't be resumed. Create a new goal.",
          );
        if (status === "active" && !reopen(existing))
          throw new ResponsibilityRefusedError(
            reviewNeeded(REOPEN_NEEDS_REVIEW),
          );
        // Nor one the server pauses after too many failures (`pauseAfterFailures`): nobody took that back.
        if (status !== "active" && !byItself)
          await writeTakenBack(transaction, ownerUserId, `goal:${id}`, {
            why: "goal",
            agentId: existing.agentId,
            ...(before ? { before } : {}),
          });
        if (status === "active")
          await switchedOnAgain(transaction, ownerUserId, `goal:${id}`);
        const [row] = await transaction
          .update(responsibilities)
          .set({
            status,
            ...(via && existing.status !== "active"
              ? { signedInWith: via, accountPausedAt: null }
              : {}),
            completedAt:
              status === "completed"
                ? (existing.completedAt ?? new Date())
                : null,
            updatedAt: new Date(),
          })
          .where(eq(responsibilities.id, id))
          .returning();
        if (!row) throw new ResponsibilityNotFoundError();
        return row;
      });
    },
    async recordProgress(ownerUserId, id, input, agentId) {
      const summary = input.summary.trim();
      if (!summary || summary.length > 6000)
        throw new ResponsibilityRefusedError(
          "Progress must contain 1–6000 characters.",
        );
      return database.transaction(async (transaction) => {
        const existing = await owned(transaction, ownerUserId, id, true);
        if (agentId && existing.agentId !== agentId)
          throw new ResponsibilityNotFoundError();
        if (existing.status !== "active")
          throw new ResponsibilityRefusedError(
            "Only an active goal can make progress.",
          );
        if (input.sourceRunId) {
          const [run] = await transaction
            .select()
            .from(responsibilityRuns)
            .where(
              and(
                eq(responsibilityRuns.id, input.sourceRunId),
                eq(responsibilityRuns.responsibilityId, id),
                eq(responsibilityRuns.status, "running"),
              ),
            );
          if (!run)
            throw new ResponsibilityRefusedError(
              "Progress must come from the goal's current run.",
            );
          // A run of a goal that repeats is one of many: it records its result, and the person ends it.
          const repeats = input.complete
            ? await repeatsOf(transaction, existing)
            : null;
          if (repeats)
            throw new ResponsibilityRefusedError(
              `This goal repeats because ${whyItRepeats(repeats)}, so a run can't complete it. Record this run's progress without complete, and the goal stays active. Only the person ends it.`,
            );
        }
        const [row] = await transaction
          .update(responsibilities)
          .set({
            progress: summary,
            ...(input.complete
              ? { status: "completed" as const, completedAt: new Date() }
              : {}),
            updatedAt: new Date(),
          })
          .where(eq(responsibilities.id, id))
          .returning();
        if (!row) throw new ResponsibilityNotFoundError();
        return row;
      });
    },
    repeats: async (ownerUserId, id) =>
      repeatsOf(database, await owned(database, ownerUserId, id)),
    async listRuns(ownerUserId, id) {
      await owned(database, ownerUserId, id);
      return database
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.responsibilityId, id))
        .orderBy(desc(responsibilityRuns.createdAt))
        .limit(50);
    },
    async ingestEvent(input) {
      const event = parseResponsibilityEvent(input);
      return database.transaction(async (transaction) => {
        if (event.responsibilityId)
          await owned(transaction, event.ownerUserId, event.responsibilityId);
        if (event.triggerId) {
          // The ingress resolved this trigger server-side; re-checked here so a caller of the store
          // cannot name a trigger that is not this owner's registration for this responsibility.
          const [trigger] = await transaction
            .select({ id: responsibilityTriggers.id })
            .from(responsibilityTriggers)
            .where(
              and(
                eq(responsibilityTriggers.id, event.triggerId),
                eq(responsibilityTriggers.ownerUserId, event.ownerUserId),
                eq(
                  responsibilityTriggers.responsibilityId,
                  event.responsibilityId ?? "",
                ),
              ),
            );
          if (!trigger) throw new ResponsibilityNotFoundError();
        }
        const eventId = randomUUID();
        const subject =
          event.subject ?? eventSubject(event.source, event.payload);
        const inserted = await transaction
          .insert(responsibilityEvents)
          .values({
            id: eventId,
            ownerUserId: event.ownerUserId,
            source: event.source,
            externalId: event.externalId,
            type: event.type,
            payload: event.payload,
            subject,
          })
          .onConflictDoNothing({
            target: [
              responsibilityEvents.ownerUserId,
              responsibilityEvents.source,
              responsibilityEvents.externalId,
            ],
          })
          .returning({ id: responsibilityEvents.id });
        if (inserted.length === 0) {
          const [existing] = await transaction
            .select({ id: responsibilityEvents.id })
            .from(responsibilityEvents)
            .where(
              and(
                eq(responsibilityEvents.ownerUserId, event.ownerUserId),
                eq(responsibilityEvents.source, event.source),
                eq(responsibilityEvents.externalId, event.externalId),
              ),
            );
          if (!existing)
            throw new Error(
              "Duplicate responsibility event could not be loaded.",
            );
          /*
           * The runs it made, and the run it was folded into. Only this owner's goals' runs are
           * read, by the (goal, event) index: neither `event_id` alone nor `merged_event_ids` has
           * one, and a redelivery is common enough not to read every run there is.
           */
          const runs = await transaction
            .select({ id: responsibilityRuns.id })
            .from(responsibilityRuns)
            .where(
              and(
                inArray(
                  responsibilityRuns.responsibilityId,
                  transaction
                    .select({ id: responsibilities.id })
                    .from(responsibilities)
                    .where(eq(responsibilities.ownerUserId, event.ownerUserId)),
                ),
                sql`(${responsibilityRuns.eventId} = ${existing.id} or ${responsibilityRuns.mergedEventIds} @> jsonb_build_array(${existing.id}::text))`,
              ),
            );
          return {
            eventId: existing.id,
            duplicate: true,
            runIds: runs.map((run) => run.id),
          };
        }
        const candidates = await transaction
          .select()
          .from(responsibilities)
          .where(
            and(
              eq(responsibilities.ownerUserId, event.ownerUserId),
              eq(responsibilities.status, "active"),
              ...(event.responsibilityId
                ? [eq(responsibilities.id, event.responsibilityId)]
                : []),
            ),
          )
          // In one order, as whoever else takes several of a person's goals (tenant/void-waiting.ts).
          .orderBy(responsibilities.id)
          .for("update");
        const matching = candidates.filter(
          (goal) =>
            (event.source === "manual" && event.responsibilityId === goal.id) ||
            (event.triggerId !== undefined &&
              event.responsibilityId === goal.id) ||
            goal.subscriptions.some(
              (subscription) =>
                subscription.source === event.source &&
                (subscription.eventType === event.type ||
                  subscription.eventType === "*"),
            ),
        );
        const runIds: string[] = [];
        for (const goal of matching) {
          const folded = subject
            ? await foldInto(transaction, goal.id, subject, eventId, event)
            : null;
          if (folded) {
            runIds.push(folded);
            continue;
          }
          const runId = randomUUID();
          await transaction
            .insert(responsibilityRuns)
            .values({ id: runId, responsibilityId: goal.id, eventId });
          await queueRun(transaction, runId);
          runIds.push(runId);
        }
        return { eventId, duplicate: false, runIds };
      });
    },
    async beginRun(runId, recovery) {
      // Resolve access before taking pooled transaction connections. The resolver reads the
      // actor/Bot/channel stores; running it inside two simultaneous transactions on a pool of
      // two would deadlock both while each waited for a third connection.
      const [reference] = await database
        .select({ responsibilityId: responsibilityRuns.responsibilityId })
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId));
      if (!reference) return null;
      const [targetGoal] = await database
        .select()
        .from(responsibilities)
        .where(eq(responsibilities.id, reference.responsibilityId));
      if (!targetGoal) return null;
      const lost = await recovery?.accessLost?.(targetGoal.ownerUserId);
      const target =
        targetGoal.status === "active" && !lost
          ? await options.resolveTarget(
              targetGoal.ownerUserId,
              targetGoal.agentId,
              targetGoal.channelId,
            )
          : null;
      const repeats =
        targetGoal.status === "active" && !lost
          ? await repeatsOf(database, targetGoal)
          : null;
      return database.transaction(async (transaction) => {
        const [reference] = await transaction
          .select({ responsibilityId: responsibilityRuns.responsibilityId })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId));
        if (!reference) return null;
        const [goal] = await transaction
          .select()
          .from(responsibilities)
          .where(eq(responsibilities.id, reference.responsibilityId))
          .for("update");
        if (!goal) return null;
        const [run] = await transaction
          .select()
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId))
          .for("update");
        if (!run) return null;
        if (run.status === "running" && recovery?.recovered) {
          await transaction
            .update(responsibilityRuns)
            .set({
              status: "failed",
              error:
                "The worker stopped during this run. Actions may already have executed; this run was not replayed.",
              finishedAt: new Date(),
            })
            .where(eq(responsibilityRuns.id, runId));
          return null;
        }
        if (run.status !== "queued") return null;
        const off =
          goal.status !== "active" && !goal.accountPausedAt && run.continuation
            ? `The goal is ${goal.status}.`
            : undefined;
        if (
          !lost &&
          !off &&
          (goal.status !== "active" ||
            !target ||
            target.threadId !== goal.threadId)
        ) {
          // Paused by the cut while this run waited its turn to be carried on: what became of the action
          // its person allowed is said, as it is for the ones the cut itself ended.
          const cut =
            goal.status !== "active" && goal.accountPausedAt && run.continuation
              ? await goalCutReason(transaction, run.continuation)
              : undefined;
          await transaction
            .update(responsibilityRuns)
            .set({
              status: "skipped",
              error:
                cut ??
                (goal.status !== "active"
                  ? `The goal is ${goal.status}.`
                  : "Bot or conversation access changed."),
              finishedAt: new Date(),
            })
            .where(eq(responsibilityRuns.id, runId));
          return null;
        }
        const [event] = await transaction
          .select()
          .from(responsibilityEvents)
          .where(eq(responsibilityEvents.id, run.eventId));
        if (!event) throw new Error("Responsibility run has no event.");
        const folded = run.mergedEventIds.length
          ? await transaction
              .select({
                id: responsibilityEvents.id,
                source: responsibilityEvents.source,
                type: responsibilityEvents.type,
                payload: responsibilityEvents.payload,
              })
              .from(responsibilityEvents)
              .where(inArray(responsibilityEvents.id, run.mergedEventIds))
          : [];
        // In the order they arrived, which is the order they were folded in.
        const laterEvents = run.mergedEventIds.flatMap((id) => {
          const found = folded.find((each) => each.id === id);
          return found
            ? [
                {
                  source: found.source,
                  type: found.type,
                  payload: found.payload,
                },
              ]
            : [];
        });
        await transaction
          .update(responsibilityRuns)
          .set({ status: "running", startedAt: new Date(), finishedAt: null })
          .where(eq(responsibilityRuns.id, runId));
        return {
          runId,
          responsibilityId: goal.id,
          ownerUserId: goal.ownerUserId,
          // Carried out to the engine so the turn runs as its subscriber rather than as whoever's
          // timer noticed the event; see `ResponsibilityRunContext.tenantId`.
          tenantId: goal.tenantId,
          agentId: goal.agentId,
          channelId: goal.channelId,
          threadId: goal.threadId,
          instruction: goal.instruction,
          successCriteria: goal.successCriteria,
          progress: goal.progress,
          eventId: run.eventId,
          event: {
            source: event.source,
            type: event.type,
            payload: event.payload,
          },
          ...(laterEvents.length ? { laterEvents } : {}),
          continuation: run.continuation,
          ...(off ? { off } : {}),
          repeats,
          trial: goal.trial,
          signedInWith: goal.signedInWith,
        };
      });
    },
    async settleRun(runId, outcome) {
      await database.transaction(async (transaction) => {
        const [reference] = await transaction
          .select({ responsibilityId: responsibilityRuns.responsibilityId })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId));
        if (!reference) throw new ResponsibilityNotFoundError();
        await transaction
          .select({ id: responsibilities.id })
          .from(responsibilities)
          .where(eq(responsibilities.id, reference.responsibilityId))
          .for("update");
        const [run] = await transaction
          .select()
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId))
          .for("update");
        if (run?.status !== "running")
          throw new ResponsibilityRefusedError(
            "This goal's run is no longer running.",
          );
        const replyText =
          outcome.status === "succeeded"
            ? outcome.replyText.slice(0, 32_000)
            : null;
        await transaction
          .update(responsibilityRuns)
          .set({
            status: outcome.status,
            replyText,
            error: "error" in outcome ? outcome.error : null,
            waiting: outcome.status === "waiting" ? outcome.waiting : null,
            continuation: null,
            finishedAt: outcome.status === "waiting" ? null : new Date(),
          })
          .where(eq(responsibilityRuns.id, runId));
        if (outcome.status === "succeeded")
          await transaction
            .update(responsibilities)
            .set({ lastResult: replyText, updatedAt: new Date() })
            .where(eq(responsibilities.id, run.responsibilityId));
      });
    },
    cutReason: (continuation) => goalCutReason(database, continuation),
    async requeueRun(runId) {
      const [requeued] = await database
        .update(responsibilityRuns)
        .set({ status: "queued", startedAt: null, finishedAt: null })
        .where(
          and(
            eq(responsibilityRuns.id, runId),
            eq(responsibilityRuns.status, "running"),
          ),
        )
        .returning({ id: responsibilityRuns.id });
      return Boolean(requeued);
    },
    async pauseAfterFailures(responsibilityId, limit) {
      return database.transaction(async (transaction) => {
        const [goal] = await transaction
          .select({
            status: responsibilities.status,
            updatedAt: responsibilities.updatedAt,
          })
          .from(responsibilities)
          .where(eq(responsibilities.id, responsibilityId))
          .for("update");
        if (!goal) return { failures: 0, paused: false };
        /*
         * SINCE THE GOAL LAST CHANGED. A run that succeeds, a resume, and an edit each touch
         * `updated_at`, so a goal the person turned back on, or changed, starts counting afresh. So
         * does a run that records progress before it fails: it got something done, and a goal that
         * keeps getting things done is not the broken one this rule is for.
         * A skipped run (a paused Bot, the month's quota) neither counts nor breaks the count, and
         * nor does one that failed without starting because its conversation stayed busy: those
         * spent nothing, and a person chatting a lot is no reason to pause their goal.
         */
        const [counted] = await transaction
          .select({ failures: sql<number>`count(*)::int` })
          .from(responsibilityRuns)
          .where(
            and(
              eq(responsibilityRuns.responsibilityId, responsibilityId),
              eq(responsibilityRuns.status, "failed"),
              sql`${responsibilityRuns.createdAt} > ${goal.updatedAt}`,
              sql`coalesce(${responsibilityRuns.error}, '') not like ${`${NEVER_STARTED}%`}`,
            ),
          );
        const failures = counted?.failures ?? 0;
        if (goal.status !== "active" || failures < limit)
          return { failures, paused: false };
        await transaction
          .update(responsibilities)
          .set({ status: "paused", updatedAt: new Date() })
          .where(eq(responsibilities.id, responsibilityId));
        return { failures, paused: true };
      });
    },
    async resumeWaiting(ownerUserId, runId, response, resumed, answeredAt) {
      if (JSON.stringify(response)?.length > 32_768)
        throw new ResponsibilityRefusedError(
          "Continuation response exceeds 32 KiB.",
        );
      return database.transaction(async (transaction) => {
        const [reference] = await transaction
          .select({ responsibilityId: responsibilityRuns.responsibilityId })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId));
        if (!reference) throw new ResponsibilityNotFoundError();
        const goal = await owned(
          transaction,
          ownerUserId,
          reference.responsibilityId,
          true,
        );
        const [run] = await transaction
          .select()
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId))
          .for("update");
        if (!run) throw new ResponsibilityNotFoundError();
        if (goal.status !== "active")
          throw new ResponsibilityRefusedError(
            "Resume the goal before answering its waiting run.",
          );
        if (run.status !== "waiting" || !run.waiting) return false;
        await transaction
          .update(responsibilityRuns)
          .set({
            status: "queued",
            continuation: {
              waiting: run.waiting,
              response,
              ...(resumed ? { resumed } : {}),
              ...(answeredAt ? { answeredAt } : {}),
            },
            error: null,
          })
          .where(eq(responsibilityRuns.id, runId));
        await queueRun(transaction, runId, `${runId}:resume:${randomUUID()}`);
        return true;
      });
    },
  };
  return store;
}
