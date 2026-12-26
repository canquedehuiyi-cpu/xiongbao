import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { FINAL_ACP_TURN_STATUSES } from "../agents/acp/turns";
import { ATTEMPTS } from "../approvals/lines";
import {
  acpTurns,
  approvalRequests,
  responsibilityRuns,
  routineRuns,
  tasks,
  threadRunLiveness,
  threadRuns,
  workItems,
} from "../db/schema";

/**
 * The work-queue kind of an `@` dispatch from a 1:1 conversation (`channels/dispatch.ts`).
 *
 * Declared here, and re-exported there, because this is the file that reads it as a ledger: the
 * CronJob builds the sweep from this module and must not have to import the dispatch route to do it.
 */
export const DISPATCH_LEDGER_KIND = "channel.dispatch";

/**
 * Which unattended cards this pass may close, and why age alone is not the answer.
 *
 * A card left at `running` by a process that never came back is a real fault: `running` is what the
 * board counts as in progress and what a coworker's status line reads as "answering right now", so an
 * abandoned firing sits on somebody's board for ever. Closing those cards is what `reclaimAbandoned`
 * does. Closing the WRONG ones is worse than leaving them — a card that says "failed" while its run is
 * still executing tells the person the work is dead, and they move on while it writes to their world.
 *
 * So the age test is necessary and not sufficient. The horizon (`ABANDONED_RUN_MS`, ten minutes) is a
 * bound on how long a card may be unexplained, while the ledger below is the statement about whether it
 * still is explained: device-mode work can queue while a laptop is offline, and one legitimate slow
 * turn can outlive any timeout an author guesses. A card whose run row is still open is not a wreck,
 * however old its `updated_at` says it is.
 *
 * TWO LEDGERS, because the two engines keep two books and their "open" are not the same set:
 * `routine_runs.status` is left NULL while a firing is in flight and only written when it settles,
 * while `responsibility_runs.status` starts at `queued` and has a `running` value of its own. Reading
 * one table's vocabulary onto the other is exactly the mistake this file exists to prevent: as
 * `queued`, a responsibility run would look terminal to a routine-shaped test, and the sweep would
 * close cards for work about to happen.
 *
 * WHAT IS DELIBERATELY NOT HERE.
 *
 * - `source = 'group_run'`. A crew's cards are reconciled by `pipeline/reap.ts`, which reads the run
 *   row and its steps and closes the parent and the parked step together. A generic pass cannot see
 *   that a step's `runRef` is the step's own turn rather than the crew's run, so it would either miss
 *   the parent or close a step the crew is about to resume.
 * - A chat card on age alone. A card that outlives a closed browser tab is the board remembering a
 *   conversation, not a job somebody abandoned. A chat card is closed only when a ledger says its
 *   turn is over (`strandedChatTurn`, below), and two ledgers can:
 *   - An `@` dispatch (spec B2): that turn runs on the server with nobody's browser behind it, exactly
 *     like a routine firing, and it keeps a ledger of its own — its `channel.dispatch` work item, keyed
 *     by the card's `run_ref`. A dispatch card is closed when that row says the turn is no longer in
 *     flight: finished, or handed out (the queue hands a dispatch out once) and no longer leased. A
 *     row still waiting to be claimed is a backlog, not a wreck.
 *   - The turn's own book: `thread_runs` has the turn under the card's `run_ref`, and
 *     `thread_run_liveness` does not say it is still running. Such a card was meant to be closed by its
 *     turn's end, which did not happen (an earlier version's race between opening and closing it, a
 *     process that stopped before it wrote the close), and nothing else ever will: the employee would
 *     read as busy with it for good.
 * - `tracked = true`. A followed card (the delivery loop) outlives every turn it spans; a round that
 *   stopped is the delivery checker's to chase, not a reason to close the work.
 * - `status = 'needs_action'`. Those cards are held against an approval row, which is a person's claim
 *   to answer, not a crashed process's leftover: deciding it — either way — moves the card through
 *   `board.resumed`. Reaping by age would silently retire a decision somebody is coming back to make,
 *   and leave the approval row pointing at a card nobody was told about.
 */
export function staleUnattendedCards(olderThanMs: number) {
  return and(
    or(
      inArray(tasks.source, ["routine", "responsibility"]),
      and(
        eq(tasks.source, "chat"),
        sql`exists (
          select 1 from ${workItems}
          where ${workItems.kind} = ${DISPATCH_LEDGER_KIND}
            and ${workItems.key} = ${tasks.runRef}
        )`,
      ),
      and(eq(tasks.source, "chat"), strandedChatTurn()),
    ),
    eq(tasks.status, "running"),
    // A followed card is never a wreck: a round of it failing or stopping leaves it with its coworker,
    // and only the person ends it (spec 2026-11-15-delivery-loop §3).
    eq(tasks.tracked, false),
    sql`${tasks.updatedAt} < now() - (${olderThanMs} * interval '1 millisecond')`,
    // Whichever kind of turn asked: an automation's, a routine's and a follow-up's card is in no run ledger
    // while the decision waits.
    sql`not ${stillToCarryOn()}`,
    /*
     * Not open in EITHER ledger, so each card is asked of the book its own source keeps. The `source`
     * guard on each half is what makes that true: without it a routine card would be kept alive by
     * somebody else's queued responsibility run that happened to share its id, and the ids are uuids,
     * so the collision is not possible — but a predicate that only works because of a fact about the
     * ids is a predicate nobody can re-derive in six months.
     */
    sql`not (
      ${tasks.source} = 'routine'
      and exists (
        select 1 from ${routineRuns}
        where ${routineRuns.id} = ${tasks.runRef}
          and (${routineRuns.status} is null or ${routineRuns.status} = 'waiting')
      )
    )`,
    sql`not (
      ${tasks.source} = 'responsibility'
      and exists (
        select 1 from ${responsibilityRuns}
        where ${responsibilityRuns.id} = ${tasks.runRef}
          and ${responsibilityRuns.status} in ('queued', 'running', 'waiting')
      )
    )`,
    sql`not (
      ${tasks.source} = 'chat'
      and exists (
        select 1 from ${workItems}
        where ${workItems.kind} = ${DISPATCH_LEDGER_KIND}
          and ${workItems.key} = ${tasks.runRef}
          and ${workItems.finishedAt} is null
          and (${workItems.attempts} = 0 or ${workItems.leaseUntil} > now())
      )
    )`,
  );
}

/**
 * How long a chat card's turn may go without writing a single row before its absence is proof it is
 * over. A turn writes its first rows within seconds (`FLUSH_EVERY_MS`) and no turn runs longer than
 * `workTurnTimeoutMs` (25 minutes), so a day is far past anything a live turn could explain.
 */
export const UNWRITTEN_CHAT_TURN_MS = 24 * 60 * 60_000;

/**
 * A chat card whose turn is over by its own book, and whose work waits on nothing: the second ledger a
 * chat card may be closed by (see `staleUnattendedCards`).
 *
 * Over: `thread_runs` has the turn (`run_ref` is the turn's run id) and `thread_run_liveness` does not
 * call it running -- `finished`, `interrupted`, or no row, which is every turn from before that table.
 * A turn that never wrote a row is over only after {@link UNWRITTEN_CHAT_TURN_MS}.
 *
 * Waits on nothing: a turn that queued its work for an employee's computer ends with the card still
 * open, for the run that does that work to close (`adoptRunnerCard`), so a card with an ACP turn still
 * on its way -- named by the card (`prompt.runRef`), or on the card's thread for a turn stored before
 * it carried one -- is left alone. A card with no `run_ref` has no turn to ask, and is never touched.
 *
 * Nor is one whose person has decided or answered ({@link stillToCarryOn}).
 */
function strandedChatTurn() {
  return and(
    isNotNull(tasks.runRef),
    sql`not exists (
      select 1 from ${acpTurns}
      where ${acpTurns.status} not in (${sql.join(
        FINAL_ACP_TURN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
        and (${acpTurns.prompt}->>'runRef' = ${tasks.runRef} or ${acpTurns.threadId} = ${tasks.channelRef})
    )`,
    sql`(
      exists (
        select 1 from ${threadRuns}
        where ${threadRuns.id} = ${tasks.runRef}
          and not exists (
            select 1 from ${threadRunLiveness}
            where ${threadRunLiveness.runId} = ${threadRuns.id}
              and ${threadRunLiveness.status} = 'running'
          )
      )
      or (
        not exists (select 1 from ${threadRuns} where ${threadRuns.id} = ${tasks.runRef})
        and ${tasks.updatedAt} < now() - (${UNWRITTEN_CHAT_TURN_MS} * interval '1 millisecond')
      )
    )`,
  );
}

/**
 * Whether the card's person has decided or answered and that is still to be carried on: the turn that asked
 * is over, and the card is `running` for the one that comes. It can wait in line, for its conversation, for
 * the person's computer, or for days while they have new terms to agree to. One that has used up its tries
 * is not waiting for anything.
 */
function stillToCarryOn() {
  return sql`exists (
  select 1 from ${workItems}
  left join ${approvalRequests}
    on ${workItems.kind} = 'approval.resume' and ${approvalRequests.id} = ${workItems.key}
  where ${workItems.tenantId} = ${tasks.tenantId}
    and ${workItems.finishedAt} is null
    and (
      (
        ${workItems.kind} = 'approval.resume'
        and (${workItems.attempts} < ${ATTEMPTS["approval.resume"]} or ${workItems.leaseUntil} > now())
        and ${tasks.runRef} in (
          ${approvalRequests.action}->'continuation'->>'runId',
          ${approvalRequests.action}->'continuation'->>'cardRef'
        )
      )
      or (
        ${workItems.kind} = 'person.response'
        and (${workItems.attempts} < ${ATTEMPTS["person.response"]} or ${workItems.leaseUntil} > now())
        and ${tasks.runRef} in (
          ${workItems.payload}->'question'->>'runId',
          ${workItems.payload}->'question'->>'cardRef'
        )
      )
    )
)`;
}
