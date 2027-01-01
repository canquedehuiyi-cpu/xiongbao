import { type BaseEvent, EventType } from "@ag-ui/client";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { askedForIn } from "../agents/hop-of-run";
import type { Database } from "../db/client";
import {
  groupBotThreads,
  intelligenceChannelMappings,
  taskEvents,
  tasks,
  threadRunEvents,
} from "../db/schema";
import { runAsTenant } from "../tenant/context";
import { reasonsOfWork } from "../tenant/void-actions";
import { VOIDED_REASON } from "../tenant/voided";
import { workOf } from "../threads/stopped-runs";
import {
  canReview,
  endedAtCut,
  refusedAtCut,
  type SignedInWith,
} from "../xiongbao-account/sign-in";
import {
  ACCOUNT_CUT,
  askedLineGone,
  askedOnCardFace,
  askedRoundOver,
  CARD_CUT_REASON,
  cutLineGone,
  cutOnCardFace,
  heldSinceCut,
  holdCards,
  holdUnseen,
  ROUND_CUT,
  voidedRound,
  withoutVoid,
} from "./account-cut";
import { type DueRefusal, readDueTime } from "./due-time";
import { appendTaskEvent, type TaskEventActor } from "./events";
import { failureHandoffOf, renderFailureHandoff } from "./failure-handoff";
import { type DeliverableRef, isDeliverableRef } from "./projector";
import { roundOnCard, turnInFlight } from "./turn-cards";

/**
 * The delivery loop's followed cards (spec 2026-11-15-delivery-loop §1-§3): the one module that
 * reads or writes a card with `tracked = true`.
 *
 * An untracked card is a projection, written only by `tasks/projector.ts` and never read by the
 * execution path. A followed card is the other way round: it outlives the turn that opened it, and
 * every later turn of its thread with its coworker -- a follow-up, a nudge, a return, an unrelated
 * question -- hangs on it instead of opening a card of its own (一件活一张卡). So the runner and the
 * group turn ask this module, before a turn starts, whether there is such a card, and hand the turn's
 * end to it instead of to `finished()`.
 *
 * Every call takes the card's tenant and runs in that tenant's frame, whatever frame the caller is in:
 * a group turn and a server-side turn are not a person's request.
 */

/** A followed card that has not ended: only the person's 验收 or 取消 ends one (spec §3). */
const OPEN_STATUSES = ["running", "needs_action", "awaiting_review"] as const;

/** How long a 退回's claim on its card holds (`return_pending_at`) before it counts as a request that died. */
export const RETURN_CLAIM_MS = 2 * 60_000;
/** How long a progress line may be (spec §7: the reply's first sentence, cut to 60 characters). */
const PROGRESS_CHARS = 60;
/** How long `last_error` may be: one sentence, not a stack trace. */
const ERROR_CHARS = 200;
/** On a card that a round took on and broke off before it had begun. */
const NOT_BEGUN_ON_CARD = "员工接下以后出错停了，还没开始做，什么都没有改动。";
/** 同上，这段对话里更早动过手：那是不是这件活，只能看话，所以不说什么都没有改动（`work-began.ts`）。 */
const NOT_BEGUN_THIS_ON_CARD =
  "员工接下以后出错停了，这次交代的还没开始做；以前做过的不用再交代。";
/** 同上，停下来等本人的时候另外动过手：可能就是这件活，他换了个办法叫员工做的。 */
const NOT_BEGUN_ACTED_MEANWHILE =
  "员工接下以后出错停了；停下来等你的时候，它可能另外动过手，请先看看做到哪了，再决定要不要重新交代。";
/** Said when a round failed without a message of its own. */
const UNNAMED_FAILURE = "这一轮出错了";

/** The card a run belongs to, as the delivery tools need it (`cardOfRun`). */
export type RunCard = {
  id: string;
  tracked: boolean;
  status: (typeof tasks.$inferSelect)["status"];
  acceptedAt: Date | null;
  title: string;
  source: (typeof tasks.$inferSelect)["source"];
  triggerSource: string | null;
  channelRef: string | null;
  deviceId: string | null;
  threadRef: string | null;
  criteria: string | null;
  /** The crew card it hangs under, for a pipeline step's card (`source = 'group_run'`). */
  parentTaskId: string | null;
};

export type Delivery = {
  /**
   * The open followed card this thread's coworker is working on, if any: the most recently accepted
   * (`accepted_at`), and among cards not yet accepted, the most recently created. `preferred` names
   * the card a turn was started for (a 退回's, `threads/unattended-card.ts` `turnForCard`): that one
   * when it is still an open followed card of this thread's coworker, otherwise the usual pick.
   */
  openTrackedCard(
    tenantId: string,
    threadRef: string,
    agentId: string,
    preferred?: string,
  ): Promise<{ id: string; acceptedAt: Date | null } | null>;
  /**
   * Hang a turn on the card: its `active_run_ref` names the run until the round ends, so an approval
   * or a question raised in the round (filed under the run id) parks this card. The round's own
   * history line is written by {@link Delivery.runEnded}, with its run id. A round the column still
   * names, which never reported its end, is replaced and logged `run_failed {reason: "superseded"}`.
   * A card held since its person's account was disabled says so no longer: somebody is at it again.
   * False when nothing was hung: the card is not followed and open, or `keepIfRunning` kept the round
   * it names.
   */
  attachRun(
    tenantId: string,
    taskId: string,
    runId: string,
    options?: {
      /**
       * For a round that may only start on an idle thread: the round the card names now is left alone,
       * and nothing is written, when this says it is still running here. Asked under the row's lock.
       */
      keepIfRunning?: (runId: string) => boolean;
    },
  ): Promise<boolean>;
  /**
   * Take back an `attachRun` of a round that then did not start: `active_run_ref` is cleared while it
   * still names `runId`. Nothing is written to the history; the round never ran. A card that was held
   * says so again.
   */
  detachRun(tenantId: string, taskId: string, runId: string): Promise<void>;
  /**
   * A round of a followed card waits for its computer: a card held where it was (`holdAskedCard`) no longer
   * tells its person to ask for one.
   */
  roundQueued(tenantId: string, taskId: string): Promise<void>;
  /**
   * What this round took on as its person's account was disabled and let back, unseen by the restore that
   * holds every followed card (`tenant/void-waiting.ts`), is held as those are.
   */
  holdTakenOn(tenantId: string, runId: string): Promise<void>;
  /**
   * A round on the card ended. The card's status is not moved: a round ending is not a delivery
   * (`deliver_task` is), and a round failing is not the work failing (spec §3). A failure records
   * `last_error` and `run_failed`; a success clears `last_error` and records `run_ended`. With a first
   * sentence, one `progress` line goes before it. Once per run: a second call for the same run writes
   * nothing. A card that is not followed, or has ended, is not touched. `active_run_ref` is cleared
   * when it still names this run.
   *
   * A failure also leaves the next round a `failure_handoff` line (spec 2026-11-25-borrowed-improvements
   * 5.4), in the same transaction: where it stopped, the card's latest progress, the round's last tool
   * calls and the files it wrote, masked (`tasks/failure-handoff.ts`). Read from `events`, the round's
   * own when the caller holds them, else from what the thread stored for the run. A round superseded
   * before it ended was closed by `attachRun`, so it writes none.
   */
  runEnded(
    tenantId: string,
    taskId: string,
    round: {
      runId: string;
      failed: boolean;
      /**
       * What the work goes by when that is not this run: a turn that carries another on is a run of its own,
       * and what the first one was allowed to do is filed under this (`lastRounds`, tenant/void-waiting.ts).
       */
      workRef?: string;
      error?: string;
      firstSentence?: string;
      /** It had said everything before its person's account was disabled: it ended, though its card is held. */
      inTime?: boolean;
      /** The round's events, when the caller has them: the last of them may not be stored yet. */
      events?: readonly BaseEvent[];
      /**
       * It took this card on and broke before it had begun, and its person is told so and asked to hand
       * the work out anew (`passwords/resume.ts`): a card of the coworker's own making is closed as not
       * done and not followed any more, or the work would be chased on it as well.
       */
      notBegun?: boolean;
      /** With `notBegun`: something was done in this conversation before they said this. */
      earlier?: boolean;
      /** With `notBegun`: something was done in it while this waited for its person. */
      meanwhile?: boolean;
    },
  ): Promise<void>;
  /**
   * The failure hand-over the card's next round starts with: the newest `failure_handoff` line's text,
   * unless it was already handed on or a round of the card has ended well since. Taking it marks it
   * (`failure_handoff_carried`), under the card's lock, so it is given once. Null when there is none.
   */
  takeFailureHandoff(tenantId: string, taskId: string): Promise<string | null>;
  /**
   * {@link Delivery.takeFailureHandoff} in two steps, for a round that may yet fail to start: the
   * hand-over it would take, with its line's id, and nothing marked. A round that did not start has not
   * used it up; the next one is given it again.
   */
  peekFailureHandoff(
    tenantId: string,
    taskId: string,
  ): Promise<{ id: string; text: string } | null>;
  /** The round that started with the hand-over `handoffId` is running: it is handed on, once. */
  failureHandoffCarried(
    tenantId: string,
    taskId: string,
    handoffId: string,
  ): Promise<void>;
  /**
   * Start following a card: `tracked = true`, its thread recorded, and a `dispatched` line. A card
   * already followed is left alone. The thread is `threadRef` when the caller knows it; otherwise the
   * card's own record says: for a group card, its coworker's group thread with the card's person
   * (`group_bot_threads`), never the channel; for a card filed under a one-to-one channel (a routine's,
   * a dispatched `@`), this person's thread of that channel; for a conversation turn's card, its
   * `channel_ref`, which is the thread.
   */
  markTracked(
    tenantId: string,
    taskId: string,
    actor: TaskEventActor,
    options?: { threadRef?: string },
  ): Promise<void>;
  /**
   * 验收 of a followed card: `awaiting_review` → `done` (clearing `active_run_ref`), and a `reviewed`
   * line saying how. `null` when
   * the card is not a followed one -- the caller's own path applies -- and `false` when it is followed
   * but not awaiting review.
   */
  review(
    tenantId: string,
    taskId: string,
    actor: TaskEventActor,
    via: "archive" | "review",
  ): Promise<boolean | null>;
  /**
   * Like `review`, with an optional `deliveryEventId` pinning the exact `delivered` event row the
   * person saw. Locked on the task row before comparing so a concurrent hand-in cannot slip past.
   */
  reviewDelivered(
    tenantId: string,
    taskId: string,
    actor: TaskEventActor,
    via: "archive" | "review",
    options?: { deliveryEventId?: string },
  ): Promise<"ok" | "untracked" | "not_awaiting_review" | "stale_delivery">;
  /**
   * The open card a coworker's run belongs to, followed or not: the followed card the run hangs on
   * (`active_run_ref`), the card the run opened (`run_ref`), or the card the turn's entry filed under
   * its own key (`entryRef`, a routine's firing). The newest-accepted first when there are several.
   */
  cardOfRun(
    tenantId: string,
    run: { runId: string; agentId: string; entryRef?: string },
  ): Promise<RunCard | null>;
  /**
   * The coworker takes the work on (`accept_task`): the card becomes followed on `threadRef` (kept when
   * it already has one), `accepted_at` is now, the criteria are the coworker's, and the round running
   * now is the card's (`active_run_ref`; no other card holds it any more). `dueAt` null means no time
   * was given: `due_reported` false, checked two hours after acceptance. `original_due_at` keeps the
   * first time ever reported. A due time or criteria the person set while the card waited (`editTask`)
   * stand over the coworker's: 「你改的直接生效」. The answer carries the card's due time and criteria
   * as they now are. One `accepted` line, with what the coworker said. Null when the card is not open
   * and not yet accepted. Without `criteria` (an external employee's turn starting, which the server
   * takes on for it, spec §9) the card's criteria stay as they are.
   */
  accept(
    tenantId: string,
    taskId: string,
    input: {
      runId: string;
      threadRef: string;
      actor: TaskEventActor;
      title?: string;
      dueAt: Date | null;
      criteria?: string;
      /** The id its line is written under (`appendTaskEvent`), which the chat's card names too. */
      eventId?: string;
      /**
       * When it was taken on, on the caller's clock: the same clock its 「预计」 was read on. A card with no
       * time reported is checked two hours after this, so it must not come from a different clock.
       */
      at?: Date;
    },
  ): Promise<{ taskId: string; dueAt: Date | null; criteria: string } | null>;
  /**
   * The open card an external employee's turn answers for (spec §9): the card the run hangs on or
   * opened, the card the run that queued it left open (`cardRef`, `adoptRunnerCard`), or else the
   * open followed card of this employee on this thread. Null when there is none.
   */
  cardOfExternalTurn(
    tenantId: string,
    turn: {
      runId: string;
      agentId: string;
      threadId: string;
      cardRef?: string;
    },
  ): Promise<
    | (RunCard & {
        dueReported: boolean;
        createdAt: Date;
        runRef: string | null;
      })
    | null
  >;
  /**
   * The due time an external employee said in its reply (「预计 16:00」, spec §9), the first one only:
   * on an accepted, open followed card that has no reported time yet, `due_reported` becomes true,
   * `original_due_at` takes it when empty, and `due_at` takes it unless the person set one of their
   * own (an `edited` line naming `dueAt` since the latest hand-over), as for `accept`. False when nothing was written.
   */
  reportDue(
    tenantId: string,
    taskId: string,
    input: { dueAt: Date },
  ): Promise<boolean>;
  /**
   * The evidence gate passed (`deliver_task`): an accepted, running card -- or one already awaiting
   * review, handed more -- goes to `awaiting_review`, with this hand-in merged into its
   * `deliverable_ref`. One `delivered` line. Null when the card is in no state to take a hand-in.
   *
   * Only from the card's coworker (`executor_agent_id = agentId`) in the card's current round
   * (`active_run_ref = runId`), asked under the row's lock: a hand-in from a coworker the work was
   * taken away from (换人接手, spec §8), or from a round the card no longer runs, moves nothing --
   * however it got past the lookup before the change.
   */
  delivered(
    tenantId: string,
    taskId: string,
    input: {
      runId: string;
      agentId: string;
      actor: TaskEventActor;
      deliverable: DeliverableRef;
      /** Also when a later round has the card by now: work done on its own computer goes on behind its run. */
      behindItsRun?: true;
      /**
       * The computer the hand-in's files and programs are on (`computerKeyText` of the seat the server
       * works out for the coworker and the card's person), kept on the card as `deliverable_ref.seat`
       * so its preview does not depend on a round having announced it (`computer.turn_artifacts`): a
       * file written by an approved action is written outside every round. Not written to the
       * `delivered` line or the chat's card, which carry `deliverable` as handed in.
       */
      seat?: string;
      /** The id its line is written under (`appendTaskEvent`), which the chat's card names too. */
      eventId?: string;
    },
  ): Promise<DeliverableRef | null>;
  /** The evidence gate refused a hand-in: one `bounced` line, and the card is not touched. */
  bounced(
    tenantId: string,
    taskId: string,
    input: {
      runId: string;
      actor: TaskEventActor;
      reason: string;
      missing?: string[];
      /** Which of the later gates refused it (`rerun-gate.ts`'s keys); absent for the evidence gate. */
      gate?: string;
      /** The id its line is written under (`appendTaskEvent`), which the chat's card names too. */
      eventId?: string;
    },
  ): Promise<void>;
  /**
   * The coworker asks for more time (`request_extension`): one `extension_requested` line. `due_at` is
   * not touched; only the person granting it moves it. False when the card is not followed and open.
   */
  requestExtension(
    tenantId: string,
    taskId: string,
    input: {
      dueAt: Date;
      reason: string;
      runId?: string;
      actor?: TaskEventActor;
      /** The id its line is written under (`appendTaskEvent`), which the chat's card names too. */
      eventId?: string;
    },
  ): Promise<boolean>;
  /**
   * Whether the turn about to run is a round of a card still waiting for its 接活回执 (派出 · 待接下):
   * followed, open, not accepted, on this thread with this coworker, and either the card the runner
   * found (`taskId`) or the one an entry hung the run on already (`active_run_ref = runId`). Such a
   * turn is told, in its instructions, to answer with `accept_task` first.
   */
  awaitsReceipt(
    tenantId: string,
    turn: { threadId: string; agentId: string; runId: string; taskId?: string },
  ): Promise<boolean>;
  /**
   * 当作一件活来跟 (`POST /api/tasks/:id/track`): an open card nobody follows yet becomes followed
   * and waits for its coworker's 接活回执 (see {@link Delivery.markTracked} for the thread it hangs on);
   * one in 查收结果 goes back to `running`, since nothing has been handed in under the three steps.
   * Refused when the card is already followed, has ended, or names no coworker to take it on.
   */
  track(
    tenantId: string,
    taskId: string,
    actor: TaskEventActor,
    /**
     * 这件活是不是断开以前安排的、断开以后才跟起来：断开没看见它，在这里记上同一笔（`holdCards`）。在事务里第一个问，
     * 先锁对应、再锁卡，和断开同一个先后。
     */
    holds?: (transaction: Pick<Database, "select">) => Promise<boolean>,
  ): Promise<
    | { ok: true; threadRef: string | null }
    | { ok: false; why: "followed" | "ended" | "no_coworker" }
  >;
  /**
   * 退回 (`POST /api/tasks/:id/return`): a followed card awaiting review goes back to `running`, with
   * `returns + 1` and a `returned {reason}` line. `accepted_at`, `due_at` and what was handed in stay.
   * The card's thread and coworker come back so the caller can post the reason there; null when the
   * card is not a followed one awaiting review with both. With `claimedAt`, only while that claim
   * (`claimReturn`) still holds the card; the claim is cleared either way it succeeds. Null too with a
   * `signedInWith` that 熊宝 being cut took away: the reason was said and is not going to be worked on.
   */
  returnTask(
    tenantId: string,
    taskId: string,
    input: {
      actor: TaskEventActor;
      reason: string;
      claimedAt?: Date;
      signedInWith?: SignedInWith;
    },
  ): Promise<{ threadRef: string; agentId: string; returns: number } | null>;
  /**
   * Take the card for a 退回 before its reason is said (`return_pending_at`): only a followed card
   * awaiting review with a thread and a coworker, and only when no other 退回 holds it -- a claim older
   * than {@link RETURN_CLAIM_MS} is a request that died, and is taken over. Two returns at once: one
   * gets the card, the other `pending`. What comes back is where to say the reason, and the claim's
   * stamp that {@link Delivery.returnTask} and {@link Delivery.releaseReturn} name it by.
   */
  claimReturn(
    tenantId: string,
    taskId: string,
  ): Promise<
    | {
        ok: true;
        threadRef: string;
        agentId: string;
        claimedAt: Date;
        /** The card's 验收标准 as it stands: its required items are said again with the reason. */
        criteria: string | null;
      }
    | { ok: false; why: "pending" | "not_returnable" }
  >;
  /** The reason could not be said: the claim `claimedAt` is let go, and the card is as it was. */
  releaseReturn(
    tenantId: string,
    taskId: string,
    claimedAt: Date,
  ): Promise<void>;
  /**
   * 取消 (`POST /api/tasks/:id/cancel`): a followed card in any state that has not ended becomes
   * `cancelled`, its `active_run_ref` cleared, with a `cancelled` line. What comes back names the round
   * that was running on it, for the caller to stop; null when the card is not followed and open.
   */
  cancelTask(
    tenantId: string,
    taskId: string,
    actor: TaskEventActor,
    /** What is committed with the cancelling, when there was something to cancel. */
    alongside?: (transaction: Pick<Database, "update">) => Promise<void>,
  ): Promise<{
    threadRef: string | null;
    agentId: string | null;
    runId: string | null;
    /** The run the work began with: an external employee may be at it still, with no round on the card. */
    runRef: string | null;
  } | null>;
  /**
   * The person's answer to the coworker's 延期申请 (`POST /api/tasks/:id/extension`), only while the
   * latest request has not been answered and was made by the coworker that has the work now (after
   * the latest `reassigned` line, if any). Granting moves `due_at` to `dueAt` (or, absent, to the time
   * asked for), read and checked as a due time is (future, at most 30 days); denying leaves it. One
   * `extension_granted` / `extension_denied` line; `original_due_at` is never touched. Not on a card
   * already handed in (`handed_in`): its due time is on record, as for `editTask`.
   */
  decideExtension(
    tenantId: string,
    taskId: string,
    input: {
      actor: TaskEventActor;
      decision: "grant" | "deny";
      dueAt?: string;
      /**
       * 答复的是要延到几点的那条申请（对话里延期卡上的时间）。给了就要和最新那条申请的时间一致，否则
       * 拒绝（`stale_request`）：员工后来又申请了一次，不能拿旧卡上的答复去答新申请。
       */
      requestedDueAt?: string;
      /**
       * 答复的是流水里哪一行申请（那一行的 id，弹层打开时记下的）。给了就要是最新那条申请，否则拒绝
       * （`stale_request`）：两次申请延到同一个时间时，只比时间分不出新旧。旧客户端不带，照旧比时间。
       */
      requestEventId?: string;
      now: Date;
      timeZone: string;
    },
  ): Promise<
    | {
        ok: true;
        dueAt: Date | null;
        threadRef: string | null;
        agentId: string | null;
        runId: string | null;
      }
    | {
        ok: false;
        why:
          | "not_open"
          | "handed_in"
          | "no_request"
          | "stale_request"
          | DueRefusal;
      }
  >;
  /**
   * The person changes the card (`PATCH /api/tasks/:id`): `due_at` and/or `criteria`, while the work
   * is with the coworker (`running` or `needs_action`) -- not once it is handed in, until a 退回 gives
   * it back (spec §5.4). `original_due_at` is never touched. One `edited {before, after}` line naming
   * the fields that changed.
   */
  editTask(
    tenantId: string,
    taskId: string,
    input: { actor: TaskEventActor; dueAt?: Date; criteria?: string },
  ): Promise<
    | { ok: true; dueAt: Date | null; criteria: string | null }
    | { ok: false; why: "not_followed" | "not_editable" }
  >;
  /**
   * 换人接手 (`POST /api/tasks/:id/reassign`, spec §8): a followed card the coworker has (`running`)
   * goes to `agentId`, on `threadRef` -- the new coworker's thread with
   * the person, which is also the conversation the card now belongs to (`channel_ref`, where the board
   * opens it) -- and back to 派出 · 待接下 (`accepted_at` cleared, `running`): the new coworker takes it
   * on with its own `accept_task`, on its own clock: `due_at` (with any time the person set for the
   * first coworker), `due_reported`, `overdue_at`, `last_nudged_at`, the day's nudges,
   * `last_notified_at` and `reminder_held_at` are cleared, so the new coworker's first time counts and,
   * if it names none, the card is checked two hours after it takes the work on. `original_due_at`,
   * the day's reminder count and what was handed in stay; the `reassigned` line names the due time and
   * the overdue mark that were cleared. The round running on the card is let go (`active_run_ref` cleared) and closed in the history
   * as `run_failed {reason: "reassigned"}`, so its late end writes nothing; one `reassigned` line.
   * What comes back is the round to stop and what the new coworker is to be told. Refused while the
   * card waits on the person (`needs_action`): deciding that approval or answering that question
   * carries on the old coworker's round, so it is decided first.
   */
  reassign(
    tenantId: string,
    taskId: string,
    input: {
      agentId: string;
      threadRef: string;
      actor: TaskEventActor;
      /** The person's sign-in, read before: one the cut takes along hands nothing over any more. */
      signedInWith?: SignedInWith;
    },
  ): Promise<
    | {
        ok: true;
        previous: {
          agentId: string | null;
          threadRef: string | null;
          runId: string | null;
          /** As in `cancelTask`. */
          runRef: string | null;
        };
        title: string;
        /** As `askedOn` has it. */
        asked: string | null;
        criteria: string | null;
        deliverable: DeliverableRef | null;
        /** The first coworker's latest progress line. */
        progress: string | null;
        /** The hand-over waiting to go out (`handover_pending_at`), until its round starts. */
        pendingAt: Date;
      }
    | {
        ok: false;
        why:
          | "not_open"
          | "handed_in"
          | "waiting_on_you"
          | "same_coworker"
          | "account_cut";
      }
  >;
  /**
   * What the new coworker is to be told on a hand-over still waiting to go out (`handover_pending_at`
   * set): the card's title, criteria and what was handed in, and the first coworker's latest progress
   * line before the latest `reassigned` one. Null when no hand-over waits, or the card is not followed
   * and open.
   */
  handoverOf(
    tenantId: string,
    taskId: string,
  ): Promise<{
    pendingAt: Date;
    title: string;
    asked: string | null;
    criteria: string | null;
    deliverable: DeliverableRef | null;
    progress: string | null;
  } | null>;
  /**
   * The hand-over's round started: `handover_pending_at` cleared, if it is still the hand-over
   * `pendingAt` names (a later hand-over waits on its own).
   */
  handedOver(tenantId: string, taskId: string, pendingAt: Date): Promise<void>;
  /**
   * A nudge the coworker was given (the checker's, or the person's 再催): `nudges + 1`,
   * `last_nudged_at = at`, one more on `day`'s count (`nudged_on` / `nudged_count`: `day` is the
   * person's local day, and a new day starts the count again), and one `nudged` line with what it was
   * told. The person's own 再催 counts toward the day's three, so the checker does not add three of its
   * own on top, but is never refused by it. Null when the card is not followed and open.
   */
  nudged(
    tenantId: string,
    taskId: string,
    input: { actor: TaskEventActor; text: string; at: Date; day: string },
  ): Promise<{ nudges: number } | null>;
};

/**
 * Where a followed card is in the three steps, as the board and the sidebar draw it; null for a card
 * nobody follows.
 */
export type DeliveryStage =
  | "pending_accept"
  | "accepted"
  | "delivered"
  | "reviewed";

export function stageOf(card: {
  tracked: boolean;
  status: string;
  acceptedAt: Date | string | null;
}): DeliveryStage | null {
  if (!card.tracked) return null;
  if (card.status === "done") return "reviewed";
  if (card.status === "awaiting_review") return "delivered";
  return card.acceptedAt ? "accepted" : "pending_accept";
}

export function createDelivery(database: Database): Delivery {
  return {
    cardOfRun: (tenantId, run) =>
      runAsTenant(tenantId, async () => {
        const ofRun = or(
          eq(tasks.activeRunRef, run.runId),
          eq(tasks.runRef, run.runId),
          ...(run.entryRef ? [eq(tasks.runRef, run.entryRef)] : []),
        );
        const [row] = await database
          .select({
            id: tasks.id,
            tracked: tasks.tracked,
            status: tasks.status,
            acceptedAt: tasks.acceptedAt,
            title: tasks.title,
            source: tasks.source,
            triggerSource: tasks.triggerSource,
            channelRef: tasks.channelRef,
            deviceId: tasks.deviceId,
            threadRef: tasks.threadRef,
            criteria: tasks.criteria,
            parentTaskId: tasks.parentTaskId,
          })
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.executorAgentId, run.agentId),
              inArray(tasks.status, [...OPEN_STATUSES]),
              ofRun,
            ),
          )
          .orderBy(
            desc(sql`${tasks.activeRunRef} is not distinct from ${run.runId}`),
            desc(sql`coalesce(${tasks.acceptedAt}, ${tasks.createdAt})`),
            desc(tasks.createdAt),
          )
          .limit(1);
        return row ?? null;
      }),

    cardOfExternalTurn: (tenantId, turn) =>
      runAsTenant(tenantId, async () => {
        const named = or(
          eq(tasks.activeRunRef, turn.runId),
          eq(tasks.runRef, turn.runId),
          ...(turn.cardRef ? [eq(tasks.runRef, turn.cardRef)] : []),
        );
        const [row] = await database
          .select({
            id: tasks.id,
            tracked: tasks.tracked,
            status: tasks.status,
            acceptedAt: tasks.acceptedAt,
            title: tasks.title,
            source: tasks.source,
            triggerSource: tasks.triggerSource,
            channelRef: tasks.channelRef,
            deviceId: tasks.deviceId,
            threadRef: tasks.threadRef,
            criteria: tasks.criteria,
            parentTaskId: tasks.parentTaskId,
            dueReported: tasks.dueReported,
            createdAt: tasks.createdAt,
            runRef: tasks.runRef,
          })
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.executorAgentId, turn.agentId),
              inArray(tasks.status, [...OPEN_STATUSES]),
              or(
                named,
                and(
                  eq(tasks.tracked, true),
                  eq(tasks.threadRef, turn.threadId),
                ),
              ),
            ),
          )
          .orderBy(
            desc(sql`${tasks.activeRunRef} is not distinct from ${turn.runId}`),
            desc(sql`coalesce(${named}, false)`),
            desc(sql`coalesce(${tasks.acceptedAt}, ${tasks.createdAt})`),
            desc(tasks.createdAt),
          )
          .limit(1);
        return row ?? null;
      }),

    reportDue: (tenantId, taskId, input) =>
      runAsTenant(tenantId, async () => {
        const at = input.dueAt.toISOString();
        const rows = await database
          .update(tasks)
          .set({
            dueAt: sql`case when ${personSetDue(tenantId)} then ${tasks.dueAt} else ${at}::timestamptz end`,
            originalDueAt: sql`coalesce(${tasks.originalDueAt}, ${at}::timestamptz)`,
            dueReported: true,
            updatedAt: new Date(),
          })
          .where(
            and(
              openTracked(tenantId, taskId),
              isNotNull(tasks.acceptedAt),
              eq(tasks.dueReported, false),
            ),
          )
          .returning({ id: tasks.id });
        return rows.length > 0;
      }),

    accept: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const now = input.at ?? new Date();
          const [card] = await transaction
            .update(tasks)
            .set({
              tracked: true,
              threadRef: sql`coalesce(${tasks.threadRef}, ${input.threadRef})`,
              /*
               * Nothing has been handed in on a card not yet accepted: one an earlier turn left in 查收结果
               * is work in progress now. A card waiting on the person (an approval) stays waiting.
               */
              status: sql`case when ${tasks.status} = 'awaiting_review' then 'running'::task_status else ${tasks.status} end`,
              acceptedAt: now,
              // Taken on: a hand-over still waiting to go out is not asked for again.
              handoverPendingAt: null,
              /*
               * The person's own due time, set while the card waited (`editTask`), stands: 「你改的直接
               * 生效」. The coworker's still goes into `original_due_at` below. One set before a hand-over
               * was for the coworker the work was taken from, and does not (`personSetDue`).
               */
              dueAt: input.dueAt
                ? sql`case when ${personSetDue(tenantId)} then ${tasks.dueAt} else ${input.dueAt.toISOString()}::timestamptz end`
                : sql`${tasks.dueAt}`,
              originalDueAt: sql`coalesce(${tasks.originalDueAt}, ${input.dueAt?.toISOString() ?? null}::timestamptz)`,
              dueReported: input.dueAt ? true : sql`${tasks.dueReported}`,
              /*
               * The same for the criteria: the person's own, written while the card waited, stand --
               * with their 必需 items, which the evidence gate holds the hand-in to. Only a change the
               * person made (an `edited` line naming `criteria`) counts; the coworker's words stay in
               * its 接下 line below.
               */
              criteria:
                input.criteria === undefined
                  ? sql`${tasks.criteria}`
                  : sql`case when exists (
                  select 1 from ${taskEvents}
                  where ${taskEvents.tenantId} = ${tenantId}
                    and ${taskEvents.taskId} = ${tasks.id}
                    and ${taskEvents.kind} = 'edited'
                    and ${taskEvents.detail}->'after'->'criteria' is not null
                ) then ${tasks.criteria} else ${input.criteria} end`,
              ...(input.title ? { title: input.title.slice(0, 200) } : {}),
              activeRunRef: input.runId,
              // An external employee's round reaches the card here and nowhere else: as in `attachRun`.
              lastError: withoutVoid,
              updatedAt: now,
            })
            .where(
              and(
                eq(tasks.tenantId, tenantId),
                eq(tasks.id, taskId),
                inArray(tasks.status, [...OPEN_STATUSES]),
                isNull(tasks.acceptedAt),
              ),
            )
            .returning({
              dueAt: tasks.dueAt,
              title: tasks.title,
              criteria: tasks.criteria,
            });
          if (!card) return null;
          // The round is this card's now: an approval it raises parks this card, not one taken on before.
          await transaction
            .update(tasks)
            .set({ activeRunRef: null, updatedAt: now })
            .where(
              and(
                eq(tasks.tenantId, tenantId),
                eq(tasks.activeRunRef, input.runId),
                ne(tasks.id, taskId),
              ),
            );
          await appendTaskEvent(transaction, {
            id: input.eventId,
            tenantId,
            taskId,
            kind: "accepted",
            actor: input.actor,
            detail: {
              runId: input.runId,
              title: card.title,
              dueAt: input.dueAt?.toISOString() ?? null,
              dueReported: input.dueAt !== null,
              criteria: input.criteria ?? null,
            },
          });
          return {
            taskId,
            dueAt: card.dueAt,
            criteria: card.criteria ?? input.criteria ?? "",
          };
        }),
      ),

    delivered: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const [card] = await transaction
            .select({ deliverableRef: tasks.deliverableRef })
            .from(tasks)
            .where(
              and(
                openTracked(tenantId, taskId),
                isNotNull(tasks.acceptedAt),
                inArray(tasks.status, ["running", "awaiting_review"]),
                // The card's coworker, in the card's round: not one the work was taken from.
                eq(tasks.executorAgentId, input.agentId),
                or(
                  eq(tasks.activeRunRef, input.runId),
                  ...(input.behindItsRun
                    ? [
                        sql`exists (select 1 from ${taskEvents} where ${taskEvents.tenantId} = ${tenantId} and ${taskEvents.taskId} = ${taskId} and ${taskEvents.detail}->>'runId' = ${input.runId})`,
                      ]
                    : []),
                ),
              ),
            )
            .for("update");
          if (!card) return null;
          const merged = mergeDeliverables(
            isDeliverableRef(card.deliverableRef)
              ? card.deliverableRef
              : undefined,
            input.seat
              ? { ...input.deliverable, seat: input.seat }
              : input.deliverable,
          );
          await transaction
            .update(tasks)
            .set({
              status: "awaiting_review",
              deliverableRef: merged,
              lastError: null,
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          const work = workOf(input.runId);
          await appendTaskEvent(transaction, {
            id: input.eventId,
            tenantId,
            taskId,
            kind: "delivered",
            actor: input.actor,
            detail: {
              runId: input.runId,
              // Carried on after a wait, it has a run of its own: whose work it is, is asked for by this.
              ...(work && work !== input.runId ? { workRef: work } : {}),
              deliverable: input.deliverable,
            },
          });
          return merged;
        }),
      ),

    bounced: (tenantId, taskId, input) =>
      runAsTenant(tenantId, async () => {
        const [card] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(openTracked(tenantId, taskId))
          .limit(1);
        if (!card) return;
        await appendTaskEvent(database, {
          id: input.eventId,
          tenantId,
          taskId,
          kind: "bounced",
          actor: input.actor,
          detail: {
            runId: input.runId,
            reason: input.reason,
            ...(input.missing?.length ? { missing: input.missing } : {}),
            ...(input.gate ? { gate: input.gate } : {}),
          },
        });
      }),

    requestExtension: (tenantId, taskId, input) =>
      runAsTenant(tenantId, async () => {
        const [card] = await database
          .select({ agentId: tasks.executorAgentId })
          .from(tasks)
          .where(openTracked(tenantId, taskId))
          .limit(1);
        if (!card) return false;
        await appendTaskEvent(database, {
          id: input.eventId,
          tenantId,
          taskId,
          kind: "extension_requested",
          actor:
            input.actor ?? (card.agentId ? `agent:${card.agentId}` : "system"),
          detail: {
            ...(input.runId ? { runId: input.runId } : {}),
            dueAt: input.dueAt.toISOString(),
            reason: input.reason,
          },
        });
        return true;
      }),

    openTrackedCard: (tenantId, threadRef, agentId, preferred) =>
      runAsTenant(tenantId, async () => {
        const [row] = await database
          .select({ id: tasks.id, acceptedAt: tasks.acceptedAt })
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.tracked, true),
              eq(tasks.threadRef, threadRef),
              eq(tasks.executorAgentId, agentId),
              inArray(tasks.status, [...OPEN_STATUSES]),
            ),
          )
          .orderBy(
            ...(preferred ? [desc(sql`${tasks.id}::text = ${preferred}`)] : []),
            desc(sql`coalesce(${tasks.acceptedAt}, ${tasks.createdAt})`),
            desc(tasks.createdAt),
          )
          .limit(1);
        return row ?? null;
      }),

    attachRun: (tenantId, taskId, runId, options) =>
      runAsTenant(tenantId, () =>
        // The card and the line that closes the round it replaces are written together, or neither is.
        database.transaction(async (transaction) => {
          const [card] = await transaction
            .select({ previous: tasks.activeRunRef })
            .from(tasks)
            .where(openTracked(tenantId, taskId))
            .for("update");
          if (!card) return false;
          const previous = card.previous;
          // A round still running here is not replaced by one that only starts on an idle thread.
          if (
            previous &&
            previous !== runId &&
            options?.keepIfRunning?.(previous)
          )
            return false;
          await transaction
            .update(tasks)
            .set({
              activeRunRef: runId,
              lastError: withoutVoid,
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          /*
           * A round still named here never reported its end -- its process died, or a newer turn on the
           * thread superseded it. It is closed in the history as failed, which also makes its late
           * `runEnded`, if one ever comes, a no-op (one end line per run).
           */
          if (previous && previous !== runId)
            await appendTaskEvent(transaction, {
              tenantId,
              taskId,
              kind: "run_failed",
              actor: "system",
              detail: { runId: previous, reason: "superseded" },
            });
          return true;
        }),
      ),

    roundQueued: (tenantId, taskId) =>
      runAsTenant(tenantId, async () => {
        await database
          .update(tasks)
          .set({ lastError: askedLineGone })
          .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
      }),

    detachRun: (tenantId, taskId, runId) =>
      runAsTenant(tenantId, async () => {
        // Cleared when it was attached (`withoutVoid`), and this round did not go on with it after all.
        const held = await voidedRound(database, tenantId, taskId);
        await database
          .update(tasks)
          .set({
            activeRunRef: null,
            lastError: sql`coalesce(${tasks.lastError}, ${held})`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.id, taskId),
              eq(tasks.activeRunRef, runId),
            ),
          );
      }),

    holdTakenOn: (tenantId, runId) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const cards = await transaction
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.tenantId, tenantId),
                eq(tasks.activeRunRef, runId),
                eq(tasks.tracked, true),
              ),
            )
            .for("update");
          if (cards.length === 0) return;
          const why =
            (await reasonsOfWork(transaction, tenantId, [runId])).get(runId) ??
            VOIDED_REASON;
          for (const { id } of cards)
            await holdUnseen(transaction, tenantId, id, runId, why);
        }),
      ),

    runEnded: async (tenantId, taskId, round) => {
      // 只有熊宝账号这一种登录的，整个人都停了，没有原来的登录来看过：不停在这里等，恢复以后照常接着做。
      const endedByCut =
        (await endedAtCut(tenantId, round.runId)) &&
        (await canReview(database, tenantId));
      return runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          /*
           * The row first, locked: two ends of the same round (the runner's and an entry's own, for a
           * card taken on mid-turn) queue here, and the second one's check below then sees the lines the
           * first wrote. So does a restore that is just holding the card: asked before it, whether the card is
           * held would be answered as it was. For a card nobody follows this matches nothing, which is what
           * most turns are.
           */
          const [open] = await transaction
            .select({ status: tasks.status })
            .from(tasks)
            .where(openTracked(tenantId, taskId))
            .for("update");
          if (!open) return;
          const held = await voidedRound(
            transaction,
            tenantId,
            taskId,
            round.runId,
          );
          const voided = round.inTime && !round.failed ? null : held;
          // 断开时停下的：卡上写断开的原因，等本人看过再接着做。赶在停下以前自己说完的，照实记说完了，卡一样等着。
          const cut =
            held !== null ||
            (endedByCut &&
              ((await heldSinceCut(transaction, tenantId, taskId)) ||
                (await holdUnseen(
                  transaction,
                  tenantId,
                  taskId,
                  round.runId,
                ))));
          const broke =
            voided ??
            (!round.failed
              ? null
              : cut
                ? CARD_CUT_REASON
                : (round.error?.trim() || UNNAMED_FAILURE).slice(
                    0,
                    ERROR_CHARS,
                  ));
          // One the person sent out to be followed stays followed, and so does one that waits on them.
          const notBegun =
            broke !== null &&
            !cut &&
            round.notBegun === true &&
            open.status === "running" &&
            !(await wasDispatched(transaction, tenantId, taskId));
          const error = !notBegun
            ? broke
            : round.meanwhile
              ? NOT_BEGUN_ACTED_MEANWHILE
              : round.earlier
                ? NOT_BEGUN_THIS_ON_CARD
                : NOT_BEGUN_ON_CARD;
          // The round a colleague's cut let go on to its end: the card stops here now.
          const lastRound =
            error === null &&
            (await askedRoundOver(transaction, tenantId, taskId, round.runId));
          // The card is followed and open, and this run has not already been recorded on it.
          const [card] = await transaction
            .update(tasks)
            .set({
              // Handed in, or waiting on the person, it waits for them as any other does.
              lastError:
                held ??
                (cut
                  ? cutOnCardFace(null)
                  : lastRound
                    ? askedOnCardFace(null)
                    : error),
              ...(notBegun
                ? { status: "failed" as const, tracked: false }
                : {}),
              // The round is over; a later round of the card writes its own.
              activeRunRef: sql`case when ${tasks.activeRunRef} = ${round.runId} then null else ${tasks.activeRunRef} end`,
              updatedAt: new Date(),
            })
            .where(
              and(
                openTracked(tenantId, taskId),
                sql`not exists (
                select 1 from ${taskEvents}
                where ${taskEvents.tenantId} = ${tenantId}
                  and ${taskEvents.taskId} = ${tasks.id}
                  and ${taskEvents.kind} in ('run_ended', 'run_failed')
                  and ${taskEvents.detail}->>'runId' = ${round.runId}
              )`,
              ),
            )
            .returning({ agentId: tasks.executorAgentId });
          if (!card) return;
          const sentence = round.firstSentence
            ? firstSentenceOf(round.firstSentence)
            : undefined;
          if (sentence)
            await appendTaskEvent(transaction, {
              tenantId,
              taskId,
              kind: "progress",
              actor: card.agentId ? `agent:${card.agentId}` : "system",
              detail: { runId: round.runId, text: sentence },
            });
          const { runId, workRef } = round;
          const of = {
            runId,
            ...(workRef && workRef !== runId ? { workRef } : {}),
          };
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: error === null ? "run_ended" : "run_failed",
            actor: "system",
            detail:
              error === null
                ? {
                    ...of,
                    ...(cut || lastRound ? { reason: ACCOUNT_CUT } : {}),
                  }
                : {
                    ...of,
                    ...(cut
                      ? {
                          reason: ACCOUNT_CUT,
                          round: round.runId,
                          error: ROUND_CUT,
                        }
                      : { error }),
                  },
          });
          // Nothing of a round that never began is there to go on from.
          if (error === null || notBegun) return;
          /*
           * What the next round is told about this one: the round's events, read without a model.
           * Optional, unlike the lines above: built and written in a savepoint of its own, so a hand-over
           * that cannot be built (a stored event that does not parse, a shape the reader did not expect)
           * is skipped with a log line, and run_failed, last_error and the cleared run still commit.
           * Without the savepoint the throw would roll them back and leave the card looking busy.
           */
          try {
            await transaction.transaction(async (savepoint) => {
              const handoff = failureHandoffOf({
                error: cut ? ROUND_CUT : round.error?.trim() || error,
                events:
                  round.events ??
                  (await storedRunEvents(savepoint, tenantId, round.runId)),
                progress: await latestProgress(savepoint, tenantId, taskId),
              });
              await appendTaskEvent(savepoint, {
                tenantId,
                taskId,
                kind: "failure_handoff",
                actor: "system",
                detail: {
                  runId: round.runId,
                  stoppedAt: handoff.stoppedAt,
                  text: renderFailureHandoff(handoff),
                },
              });
            });
          } catch (failure) {
            console.error(
              JSON.stringify({
                type: "failure-handoff-skipped",
                taskId,
                runId: round.runId,
                error:
                  failure instanceof Error ? failure.message : String(failure),
              }),
            );
          }
        }),
      );
    },

    takeFailureHandoff: (tenantId, taskId) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          // The card's lock: two rounds starting at once do not both take the same hand-over.
          if (!(await lockCard(transaction, tenantId, taskId))) return null;
          const pending = await pendingHandoff(transaction, tenantId, taskId);
          if (!pending) return null;
          await carried(transaction, tenantId, taskId, pending.id);
          return pending.text;
        }),
      ),

    peekFailureHandoff: (tenantId, taskId) =>
      runAsTenant(tenantId, () => pendingHandoff(database, tenantId, taskId)),

    failureHandoffCarried: (tenantId, taskId, handoffId) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          if (!(await lockCard(transaction, tenantId, taskId))) return;
          // Once per hand-over, however many rounds report having started with it.
          const [already] = await transaction
            .select({ id: taskEvents.id })
            .from(taskEvents)
            .where(
              and(
                eq(taskEvents.tenantId, tenantId),
                eq(taskEvents.taskId, taskId),
                eq(taskEvents.kind, "failure_handoff_carried"),
                sql`${taskEvents.detail}->>'handoffId' = ${handoffId}`,
              ),
            )
            .limit(1);
          if (!already) await carried(transaction, tenantId, taskId, handoffId);
        }),
      ),

    markTracked: (tenantId, taskId, actor, options) =>
      runAsTenant(tenantId, async () => {
        const [card] = await database
          .select({
            tracked: tasks.tracked,
            channelRef: tasks.channelRef,
            executorAgentId: tasks.executorAgentId,
          })
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
          .limit(1);
        if (!card || card.tracked) return;
        const threadRef =
          options?.threadRef ?? (await threadOfCard(database, tenantId, card));
        // Followed and its 「派出」 line, together or not at all.
        await database.transaction(async (transaction) => {
          const marked = await transaction
            .update(tasks)
            .set({ tracked: true, threadRef, updatedAt: new Date() })
            .where(
              and(
                eq(tasks.tenantId, tenantId),
                eq(tasks.id, taskId),
                eq(tasks.tracked, false),
              ),
            )
            .returning({ id: tasks.id });
          if (marked.length === 0) return;
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "dispatched",
            actor,
            detail: threadRef ? { threadRef } : {},
          });
        });
      }),

    awaitsReceipt: (tenantId, turn) =>
      runAsTenant(tenantId, async () => {
        const [row] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.tracked, true),
              eq(tasks.threadRef, turn.threadId),
              eq(tasks.executorAgentId, turn.agentId),
              inArray(tasks.status, [...OPEN_STATUSES]),
              isNull(tasks.acceptedAt),
              turn.taskId
                ? eq(tasks.id, turn.taskId)
                : eq(tasks.activeRunRef, turn.runId),
            ),
          )
          .limit(1);
        return Boolean(row);
      }),

    track: (tenantId, taskId, actor, holds) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const held = await holds?.(transaction);
          const [card] = await transaction
            .select({
              tracked: tasks.tracked,
              status: tasks.status,
              source: tasks.source,
              channelRef: tasks.channelRef,
              executorAgentId: tasks.executorAgentId,
              runRef: tasks.runRef,
            })
            .from(tasks)
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
            .for("update");
          if (!card) return { ok: false, why: "ended" } as const;
          if (card.tracked) return { ok: false, why: "followed" } as const;
          if (!isOpen(card.status)) return { ok: false, why: "ended" } as const;
          if (!card.executorAgentId)
            return { ok: false, why: "no_coworker" } as const;
          const threadRef = await threadOfCard(transaction, tenantId, card);
          /*
           * Followed while the turn that opened it is still answering: that round is the card's now,
           * as it is when the coworker calls `accept_task` mid-turn. The card names it, so the coworker
           * reads busy until it ends (`presence.ts` counts a followed card only while a round is on
           * it), and the runner writes its end here and clears it (`roundOnCard`). Registered under the
           * row lock: a turn ending meanwhile waits on it in `runEnded` and then finds the card followed.
           * A turn running in another process cannot be told, so it is not named, rather than named for
           * ever.
           */
          const live =
            card.runRef !== null && turnInFlight(card.runRef)
              ? card.runRef
              : null;
          if (live) roundOnCard(live, tenantId, taskId);
          // Handed over, it was given in another conversation than the one its rounds are on from here.
          const asked =
            card.source === "handoff" && card.runRef
              ? await askedForIn(
                  transaction,
                  tenantId,
                  card.executorAgentId,
                  card.runRef,
                )
              : null;
          await transaction
            .update(tasks)
            .set({
              tracked: true,
              threadRef,
              ...(live ? { activeRunRef: live } : {}),
              /*
               * 派出 · 待接下: nothing has been handed in under the three steps yet, so a card an earlier
               * turn left in 查收结果 is work waiting to be taken on. One waiting on the person stays so.
               */
              status:
                card.status === "awaiting_review" ? "running" : card.status,
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "dispatched",
            actor,
            detail: {
              via: "track",
              ...(threadRef ? { threadRef } : {}),
              ...(asked ? { asked } : {}),
            },
          });
          if (held)
            await holdCards(transaction, tenantId, { onlyTask: taskId });
          return { ok: true, threadRef } as const;
        }),
      ),

    returnTask: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          if (
            input.signedInWith &&
            (await refusedAtCut(transaction, tenantId, input.signedInWith))
          )
            return null;
          // The work is the coworker's again; what it was given, when it took it on, stays as it was.
          const [card] = await transaction
            .update(tasks)
            .set({
              status: "running",
              returns: sql`${tasks.returns} + 1`,
              returnPendingAt: null,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(tasks.tenantId, tenantId),
                eq(tasks.id, taskId),
                eq(tasks.tracked, true),
                eq(tasks.status, "awaiting_review"),
                isNotNull(tasks.threadRef),
                isNotNull(tasks.executorAgentId),
                ...(input.claimedAt
                  ? [eq(tasks.returnPendingAt, input.claimedAt)]
                  : []),
              ),
            )
            .returning({
              threadRef: tasks.threadRef,
              agentId: tasks.executorAgentId,
              returns: tasks.returns,
            });
          if (!card?.threadRef || !card.agentId) return null;
          await appendTaskEvent(transaction, {
            // Claimed before its reason started a round: dated then, ahead of that round's lines.
            ...(input.claimedAt ? { at: input.claimedAt } : {}),
            tenantId,
            taskId,
            kind: "returned",
            actor: input.actor,
            detail: { reason: input.reason, returns: card.returns },
          });
          return {
            threadRef: card.threadRef,
            agentId: card.agentId,
            returns: card.returns,
          };
        }),
      ),

    claimReturn: (tenantId, taskId) =>
      runAsTenant(tenantId, async () => {
        const claimedAt = new Date();
        const returnable = and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.id, taskId),
          eq(tasks.tracked, true),
          eq(tasks.status, "awaiting_review"),
          isNotNull(tasks.threadRef),
          isNotNull(tasks.executorAgentId),
        );
        const [card] = await database
          .update(tasks)
          .set({ returnPendingAt: claimedAt })
          .where(
            and(
              returnable,
              or(
                isNull(tasks.returnPendingAt),
                lt(
                  tasks.returnPendingAt,
                  new Date(claimedAt.getTime() - RETURN_CLAIM_MS),
                ),
              ),
            ),
          )
          .returning({
            threadRef: tasks.threadRef,
            agentId: tasks.executorAgentId,
            criteria: tasks.criteria,
          });
        if (card?.threadRef && card.agentId)
          return {
            ok: true,
            threadRef: card.threadRef,
            agentId: card.agentId,
            claimedAt,
            criteria: card.criteria ?? null,
          } as const;
        const [held] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(returnable)
          .limit(1);
        return { ok: false, why: held ? "pending" : "not_returnable" } as const;
      }),

    releaseReturn: (tenantId, taskId, claimedAt) =>
      runAsTenant(tenantId, async () => {
        await database
          .update(tasks)
          .set({ returnPendingAt: null })
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.id, taskId),
              eq(tasks.returnPendingAt, claimedAt),
            ),
          );
      }),

    cancelTask: (tenantId, taskId, actor, alongside) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const [card] = await transaction
            .select({
              threadRef: tasks.threadRef,
              agentId: tasks.executorAgentId,
              runId: tasks.activeRunRef,
              runRef: tasks.runRef,
            })
            .from(tasks)
            .where(openTracked(tenantId, taskId))
            .for("update");
          if (!card) return null;
          await transaction
            .update(tasks)
            // Over: the round running on it is the caller's to stop, and nothing parks it again.
            .set({
              status: "cancelled",
              activeRunRef: null,
              lastError: cutLineGone,
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "cancelled",
            actor,
            detail: card.runId ? { runId: card.runId } : {},
          });
          await alongside?.(transaction);
          return card;
        }),
      ),

    decideExtension: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          // The row first, locked: two answers to the same request queue here, and the second sees the first's line.
          const [card] = await transaction
            .select({
              threadRef: tasks.threadRef,
              agentId: tasks.executorAgentId,
              runId: tasks.activeRunRef,
              dueAt: tasks.dueAt,
              status: tasks.status,
            })
            .from(tasks)
            .where(openTracked(tenantId, taskId))
            .for("update");
          if (!card) return { ok: false, why: "not_open" } as const;
          // Handed in: the due time is on record and no longer moves (spec §5.4), until a 退回.
          if (card.status === "awaiting_review")
            return { ok: false, why: "handed_in" } as const;
          const [latest] = await transaction
            .select({
              id: taskEvents.id,
              kind: taskEvents.kind,
              detail: taskEvents.detail,
            })
            .from(taskEvents)
            .where(
              and(
                eq(taskEvents.tenantId, tenantId),
                eq(taskEvents.taskId, taskId),
                /*
                 * A hand-over closes a request still open: it was the coworker the work was taken from
                 * asking for its own time, and the new coworker takes the work on afresh (spec §8), its
                 * due time cleared. Deciding it afterwards would set the old coworker's time on the new
                 * one's card and say so on the new thread; only a request made since counts.
                 */
                inArray(taskEvents.kind, [
                  "extension_requested",
                  "extension_granted",
                  "extension_denied",
                  "reassigned",
                ]),
              ),
            )
            .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
            .limit(1);
          if (latest?.kind !== "extension_requested")
            return { ok: false, why: "no_request" } as const;
          const requested = (latest.detail as { dueAt?: unknown }).dueAt;
          const requestedDueAt =
            typeof requested === "string" ? requested : null;
          if (
            input.requestEventId !== undefined &&
            input.requestEventId !== latest.id
          )
            return { ok: false, why: "stale_request" } as const;
          if (
            input.requestedDueAt !== undefined &&
            (requestedDueAt === null ||
              Date.parse(requestedDueAt) !== Date.parse(input.requestedDueAt))
          )
            return { ok: false, why: "stale_request" } as const;
          const previousDueAt = card.dueAt?.toISOString() ?? null;
          const where = { tenantId, taskId, actor: input.actor };
          if (input.decision === "deny") {
            await appendTaskEvent(transaction, {
              ...where,
              kind: "extension_denied",
              detail: { requestedDueAt, dueAt: previousDueAt },
            });
            return { ok: true, dueAt: card.dueAt, ...route(card) } as const;
          }
          const reading = readDueTime(
            input.dueAt ?? requestedDueAt ?? "",
            input.now,
            input.timeZone,
          );
          if (!reading.at) return { ok: false, why: reading.why } as const;
          await transaction
            .update(tasks)
            .set({ dueAt: reading.at, updatedAt: new Date() })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          await appendTaskEvent(transaction, {
            ...where,
            kind: "extension_granted",
            detail: {
              requestedDueAt,
              previousDueAt,
              dueAt: reading.at.toISOString(),
            },
          });
          return { ok: true, dueAt: reading.at, ...route(card) } as const;
        }),
      ),

    editTask: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const [card] = await transaction
            .select({
              tracked: tasks.tracked,
              status: tasks.status,
              dueAt: tasks.dueAt,
              criteria: tasks.criteria,
            })
            .from(tasks)
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
            .for("update");
          if (!card?.tracked)
            return { ok: false, why: "not_followed" } as const;
          // Handed in, reviewed or over: what was promised is on record (spec §5.4); a 退回 reopens it.
          if (card.status !== "running" && card.status !== "needs_action")
            return { ok: false, why: "not_editable" } as const;
          const before: Record<string, unknown> = {};
          const after: Record<string, unknown> = {};
          const changes: Partial<typeof tasks.$inferInsert> = {};
          if (input.dueAt && input.dueAt.getTime() !== card.dueAt?.getTime()) {
            before.dueAt = card.dueAt?.toISOString() ?? null;
            after.dueAt = input.dueAt.toISOString();
            changes.dueAt = input.dueAt;
          }
          if (
            input.criteria !== undefined &&
            input.criteria !== card.criteria
          ) {
            before.criteria = card.criteria;
            after.criteria = input.criteria;
            changes.criteria = input.criteria;
          }
          if (Object.keys(changes).length === 0)
            return {
              ok: true,
              dueAt: card.dueAt,
              criteria: card.criteria,
            } as const;
          const [edited] = await transaction
            .update(tasks)
            .set({ ...changes, updatedAt: new Date() })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
            .returning({ dueAt: tasks.dueAt, criteria: tasks.criteria });
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "edited",
            actor: input.actor,
            detail: { before, after },
          });
          return {
            ok: true,
            dueAt: edited?.dueAt ?? null,
            criteria: edited?.criteria ?? null,
          } as const;
        }),
      ),

    reassign: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          if (
            input.signedInWith &&
            (await refusedAtCut(transaction, tenantId, input.signedInWith))
          )
            return { ok: false, why: "account_cut" } as const;
          const [card] = await transaction
            .select({
              agentId: tasks.executorAgentId,
              threadRef: tasks.threadRef,
              channelRef: tasks.channelRef,
              runId: tasks.activeRunRef,
              runRef: tasks.runRef,
              status: tasks.status,
              title: tasks.title,
              criteria: tasks.criteria,
              deliverableRef: tasks.deliverableRef,
              dueAt: tasks.dueAt,
              overdueAt: tasks.overdueAt,
            })
            .from(tasks)
            .where(openTracked(tenantId, taskId))
            .for("update");
          if (!card) return { ok: false, why: "not_open" } as const;
          // Handed in: the work is the person's to review or send back, not anybody's to take over.
          if (card.status === "awaiting_review")
            return { ok: false, why: "handed_in" } as const;
          if (card.status === "needs_action")
            return { ok: false, why: "waiting_on_you" } as const;
          if (card.agentId === input.agentId)
            return { ok: false, why: "same_coworker" } as const;
          const progress = await latestProgress(transaction, tenantId, taskId);
          const pendingAt = new Date();
          await transaction
            .update(tasks)
            .set({
              executorAgentId: input.agentId,
              threadRef: input.threadRef,
              /*
               * And the conversation the card belongs to: the board's 打开 (`tasks/routes.ts`
               * `openTargetsFor`), the sidebar and a first turn's context all find the card by
               * `channel_ref`, and the work is now done on the new coworker's conversation. A thread id
               * is one of the shapes `channel_ref` already takes (the conversation runner writes one),
               * and resolves to its channel at read. The `reassigned` line keeps where it was.
               */
              channelRef: input.threadRef,
              // 派出 · 待接下 again: the new coworker answers with its own 接活回执.
              acceptedAt: null,
              /*
               * The new coworker is on its own clock (spec §8: it takes the work on afresh). Its own
               * first time is taken (an external employee's 「预计」 included, `reportDue`); until it
               * says one, none is in force -- once it takes the work on, two hours after that, as for
               * any coworker who named none. The first coworker's due time and whatever the person
               * set for it go: a time promised by somebody the work was taken from is nobody's
               * deadline now. `original_due_at` keeps the first time ever reported, for good.
               */
              dueAt: null,
              dueReported: false,
              /*
               * And so is everything the checker kept about the first coworker: its overdue mark (the
               * `overdue` line stays in the history, and the `reassigned` line below names it), when it
               * was last nudged and the day's nudges (the new coworker has three of its own), when the
               * person was last told, and a reminder held for a briefing. Only how many times the
               * person was told today stays: three a day about one piece of work, whoever has it.
               */
              overdueAt: null,
              lastNudgedAt: null,
              nudgedOn: null,
              nudgedCount: 0,
              lastNotifiedAt: null,
              reminderHeldAt: null,
              status: "running",
              activeRunRef: null,
              lastError: null,
              returnPendingAt: null,
              /*
               * The hand-over's message has not reached the new coworker yet: cleared once its round
               * starts (`tasks/nudge-run.ts` `reassignTask`, or the checker's next look when the new
               * coworker's thread was busy), so a busy thread delays the hand-over, never loses it.
               */
              handoverPendingAt: pendingAt,
              updatedAt: new Date(),
            })
            .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));
          // The old round's own end, if it ever comes, is then a second end of the same run: a no-op.
          if (card.runId)
            await appendTaskEvent(transaction, {
              tenantId,
              taskId,
              kind: "run_failed",
              actor: "system",
              detail: { runId: card.runId, reason: "reassigned" },
            });
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "reassigned",
            actor: input.actor,
            detail: {
              from: card.agentId,
              to: input.agentId,
              previousThreadRef: card.threadRef,
              threadRef: input.threadRef,
              previousChannelRef: card.channelRef,
              previousDueAt: card.dueAt?.toISOString() ?? null,
              previousOverdueAt: card.overdueAt?.toISOString() ?? null,
            },
          });
          return {
            ok: true,
            previous: {
              agentId: card.agentId,
              threadRef: card.threadRef,
              runId: card.runId,
              runRef: card.runRef,
            },
            title: card.title,
            asked: await askedOn(transaction, tenantId, taskId),
            criteria: card.criteria,
            deliverable: isDeliverableRef(card.deliverableRef)
              ? card.deliverableRef
              : null,
            progress,
            pendingAt,
          } as const;
        }),
      ),

    handoverOf: (tenantId, taskId) =>
      runAsTenant(tenantId, async () => {
        const [card] = await database
          .select({
            pendingAt: tasks.handoverPendingAt,
            title: tasks.title,
            criteria: tasks.criteria,
            deliverableRef: tasks.deliverableRef,
          })
          .from(tasks)
          .where(
            and(
              openTracked(tenantId, taskId),
              isNotNull(tasks.handoverPendingAt),
            ),
          )
          .limit(1);
        if (!card?.pendingAt) return null;
        const [handed] = await database
          .select({ at: taskEvents.createdAt })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.tenantId, tenantId),
              eq(taskEvents.taskId, taskId),
              eq(taskEvents.kind, "reassigned"),
            ),
          )
          .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
          .limit(1);
        return {
          pendingAt: card.pendingAt,
          title: card.title,
          asked: await askedOn(database, tenantId, taskId),
          criteria: card.criteria,
          deliverable: isDeliverableRef(card.deliverableRef)
            ? card.deliverableRef
            : null,
          // What the first coworker last said, as the hand-over itself read it: nothing said since.
          progress: await latestProgress(
            database,
            tenantId,
            taskId,
            handed?.at,
          ),
        };
      }),

    handedOver: (tenantId, taskId, pendingAt) =>
      runAsTenant(tenantId, async () => {
        await database
          .update(tasks)
          .set({ handoverPendingAt: null })
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.id, taskId),
              eq(tasks.handoverPendingAt, pendingAt),
            ),
          );
      }),

    nudged: (tenantId, taskId, input) =>
      runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          const [card] = await transaction
            .update(tasks)
            .set({
              nudges: sql`${tasks.nudges} + 1`,
              lastError: cutLineGone,
              lastNudgedAt: input.at,
              nudgedCount: sql`case when ${tasks.nudgedOn} = ${input.day}::date then ${tasks.nudgedCount} + 1 else 1 end`,
              nudgedOn: input.day,
              updatedAt: new Date(),
            })
            .where(openTracked(tenantId, taskId))
            .returning({ nudges: tasks.nudges });
          if (!card) return null;
          await appendTaskEvent(transaction, {
            tenantId,
            taskId,
            kind: "nudged",
            actor: input.actor,
            detail: { text: input.text, at: input.at.toISOString() },
          });
          return { nudges: card.nudges };
        }),
      ),

    review: async (tenantId, taskId, actor, via) => {
      const outcome = await reviewTrackedCard(
        database,
        tenantId,
        taskId,
        actor,
        via,
      );
      if (outcome === "untracked") return null;
      return outcome === "ok";
    },

    reviewDelivered: (tenantId, taskId, actor, via, options) =>
      reviewTrackedCard(
        database,
        tenantId,
        taskId,
        actor,
        via,
        options?.deliveryEventId,
      ),
  };
}

type ReviewOutcome =
  | "ok"
  | "untracked"
  | "not_awaiting_review"
  | "stale_delivery";

async function reviewTrackedCard(
  database: Database,
  tenantId: string,
  taskId: string,
  actor: TaskEventActor,
  via: "archive" | "review",
  deliveryEventId?: string,
): Promise<ReviewOutcome> {
  return runAsTenant(tenantId, async () =>
    // 验收 and its 「验收」 line, together or not at all; locking the card row first ensures a
    // concurrent hand-in cannot slip between checking `deliveryEventId` and marking `done`.
    database.transaction(async (transaction) => {
      const [card] = await transaction
        .select({ tracked: tasks.tracked, status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
        .for("update");
      if (!card?.tracked) return "untracked";
      if (card.status !== "awaiting_review") return "not_awaiting_review";
      if (deliveryEventId !== undefined) {
        const [latest] = await transaction
          .select({ id: taskEvents.id })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.tenantId, tenantId),
              eq(taskEvents.taskId, taskId),
              eq(taskEvents.kind, "delivered"),
            ),
          )
          .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
          .limit(1);
        if (latest?.id !== deliveryEventId) return "stale_delivery";
      }
      const reviewed = await transaction
        .update(tasks)
        // The work is over, and so is any round still running on it: nothing parks it again.
        .set({ status: "done", activeRunRef: null, updatedAt: new Date() })
        .where(
          and(
            eq(tasks.tenantId, tenantId),
            eq(tasks.id, taskId),
            eq(tasks.tracked, true),
            eq(tasks.status, "awaiting_review"),
          ),
        )
        .returning({ id: tasks.id });
      if (reviewed.length === 0) return "not_awaiting_review";
      await appendTaskEvent(transaction, {
        tenantId,
        taskId,
        kind: "reviewed",
        actor,
        detail: { via },
      });
      return "ok";
    }),
  );
}

/**
 * One hand-in added to what the card already holds: each list concatenated, the same attachment,
 * link, file path or line not twice.
 */
export function mergeDeliverables(
  before: DeliverableRef | undefined,
  added: DeliverableRef,
): DeliverableRef {
  // 「只答了一段话，还没有做完」 said of an earlier turn is no longer so.
  const held = before?.wordsOnly ? undefined : before;
  const unique = <T>(items: T[], key: (item: T) => string) => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const value = key(item);
      if (seen.has(value)) return false;
      seen.add(value);
      return true;
    });
  };
  const both = <K extends Exclude<keyof DeliverableRef, "kind" | "wordsOnly">>(
    key: K,
  ) =>
    [...(held?.[key] ?? []), ...(added[key] ?? [])] as NonNullable<
      DeliverableRef[K]
    >;
  const merged: DeliverableRef = { kind: "deliverable" };
  const components = both("components");
  const attachments = unique(both("attachments"), (id) => id);
  const links = unique(both("links"), (link) => link.url);
  const diffs = unique(both("diffs"), (diff) => diff.ref);
  const notes = unique(both("notes"), (note) => note);
  const checks = unique(both("checks"), (check) => check);
  const workspaceFiles = unique(both("workspaceFiles"), (path) => path);
  if (components.length) merged.components = components;
  if (attachments.length) merged.attachments = attachments;
  if (links.length) merged.links = links;
  if (diffs.length) merged.diffs = diffs;
  if (notes.length) merged.notes = notes;
  if (checks.length) merged.checks = checks;
  if (workspaceFiles.length) merged.workspaceFiles = workspaceFiles;
  // A file this hand-in checked is no longer unverified, whatever an earlier hand-in said of it.
  const checkedNow = new Set(
    (added.workspaceFiles ?? []).filter(
      (path) => !(added.unverifiedFiles ?? []).includes(path),
    ),
  );
  const unverifiedFiles = unique(
    both("unverifiedFiles"),
    (path) => path,
  ).filter((path) => !checkedNow.has(path) && workspaceFiles.includes(path));
  if (unverifiedFiles.length) merged.unverifiedFiles = unverifiedFiles;
  const apps = unique(both("apps"), (app) => `${app.port} ${app.path}`);
  if (apps.length) merged.apps = apps;
  // A program this hand-in requested a page from is no longer unverified either.
  const askedNow = new Set(
    (added.apps ?? [])
      .map((app) => app.port)
      .filter((port) => !(added.unverifiedApps ?? []).includes(port)),
  );
  const unverifiedApps = unique(both("unverifiedApps"), String).filter(
    (port) => !askedNow.has(port) && apps.some((app) => app.port === port),
  );
  if (unverifiedApps.length) merged.unverifiedApps = unverifiedApps;
  // Each re-run check once, as the latest hand-in that named it found it (`rerun-gate.ts`).
  const reruns = [
    ...new Map(both("reruns").map((rerun) => [rerun.command, rerun])).values(),
  ];
  if (reruns.length) merged.reruns = reruns;
  // A file this hand-in delivered again is described only by what this hand-in found: an earlier
  // 「已核算」 or 「核算不一致」 was about contents that may have changed since. Other files keep
  // their lines, once per file and kind.
  const redelivered = new Set(added.workspaceFiles ?? []);
  // The same for the copy kept of it: a file handed in again that could not be read this time has none,
  // rather than the earlier hand-in's.
  const keptFiles = [
    ...(held?.keptFiles ?? []).filter((file) => !redelivered.has(file.path)),
    ...(added.keptFiles ?? []),
  ];
  if (keptFiles.length) merged.keptFiles = keptFiles;
  const fileChecks = [
    ...new Map(
      [
        ...(held?.fileChecks ?? []).filter(
          (line) => !redelivered.has(line.path),
        ),
        ...(added.fileChecks ?? []),
      ].map((line) => [`${line.check} ${line.path}`, line]),
    ).values(),
  ];
  if (fileChecks.length) merged.fileChecks = fileChecks;
  // The computer of the latest hand-in that named one: the seat the server took that hand-in on.
  const seat = added.seat ?? held?.seat;
  if (seat) merged.seat = seat;
  return merged;
}

/**
 * Whether the person set the card's due time themselves (`editTask`: an `edited` line naming `dueAt`)
 * for the coworker who has the work now -- since the latest hand-over (`reassigned`), if any. A time
 * set for a coworker the work was then taken from is not the new coworker's, which takes the work on
 * afresh (spec §8). Read inside an update of `tasks`, for the row being updated.
 */
function personSetDue(tenantId: string) {
  return sql`exists (
    select 1 from task_events edited
    where edited.tenant_id = ${tenantId}
      and edited.task_id = ${tasks.id}
      and edited.kind = 'edited'
      and edited.detail->'after'->>'dueAt' is not null
      and edited.created_at > coalesce((
        select max(handed.created_at) from task_events handed
        where handed.tenant_id = ${tenantId}
          and handed.task_id = ${tasks.id}
          and handed.kind = 'reassigned'
      ), '-infinity'::timestamptz)
  )`;
}

/** The card's row, locked for the rest of the transaction; false when there is no such card. */
async function lockCard(
  transaction: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<boolean> {
  const [card] = await transaction
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
    .for("update");
  return Boolean(card);
}

/**
 * The failure hand-over the card's next round would start with: its newest `failure_handoff` line,
 * unless that one was handed on already or a round of the card has ended well since (「从断点接着做」
 * no longer holds). Null when there is none.
 */
async function pendingHandoff(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<{ id: string; text: string } | null> {
  const [latest] = await database
    .select({ id: taskEvents.id, detail: taskEvents.detail })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "failure_handoff"),
      ),
    )
    .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
    .limit(1);
  const text = latest?.detail.text;
  if (!latest || typeof text !== "string" || !text.trim()) return null;
  const [since] = await database
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        or(
          and(
            eq(taskEvents.kind, "failure_handoff_carried"),
            sql`${taskEvents.detail}->>'handoffId' = ${latest.id}`,
          ),
          and(
            eq(taskEvents.kind, "run_ended"),
            // Compared in the database: the stamp is finer than a JavaScript date.
            sql`${taskEvents.createdAt} > (select handoff.created_at from task_events handoff where handoff.id = ${latest.id})`,
          ),
        ),
      ),
    )
    .limit(1);
  return since ? null : { id: latest.id, text };
}

/** The hand-over `handoffId` was given to a round that started: it is not given again. */
function carried(
  transaction: Pick<Database, "insert">,
  tenantId: string,
  taskId: string,
  handoffId: string,
) {
  return appendTaskEvent(transaction, {
    tenantId,
    taskId,
    kind: "failure_handoff_carried",
    actor: "system",
    detail: { handoffId },
  });
}

/** What the thread stored of one run, in order: its events as the run streamed them. */
async function storedRunEvents(
  database: Pick<Database, "select">,
  tenantId: string,
  runId: string,
): Promise<BaseEvent[]> {
  const rows = await database
    .select({ event: threadRunEvents.event })
    .from(threadRunEvents)
    .where(
      and(
        eq(threadRunEvents.tenantId, tenantId),
        eq(threadRunEvents.runId, runId),
      ),
    )
    .orderBy(threadRunEvents.seq);
  return rows.map((row) =>
    typeof row.event === "string"
      ? (JSON.parse(row.event) as BaseEvent)
      : (row.event as BaseEvent),
  );
}

/** Whether its person sent the card out to be followed, rather than a coworker taking it on. */
async function wasDispatched(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<boolean> {
  const [line] = await database
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "dispatched"),
      ),
    )
    .limit(1);
  return line !== undefined;
}

/** The card's latest progress line (at or before `until`, when given): its words, or null. */
async function latestProgress(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
  until?: Date,
): Promise<string | null> {
  const [latest] = await database
    .select({ detail: taskEvents.detail })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "progress"),
        ...(until ? [lte(taskEvents.createdAt, until)] : []),
      ),
    )
    .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
    .limit(1);
  const said = latest?.detail.text;
  return typeof said === "string" && said.trim() ? said : null;
}

/**
 * What a followed card's work was asked for in full, where that was handed over by another coworker: kept as the
 * card was followed (`track`), for the rounds of the card are on another conversation than the one that has it.
 */
export async function askedOn(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<string | null> {
  const [followed] = await database
    .select({ asked: sql<string>`${taskEvents.detail}->>'asked'` })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "dispatched"),
        sql`${taskEvents.detail} ? 'asked'`,
      ),
    )
    .limit(1);
  return followed?.asked ?? null;
}

/** The card, when it is followed and has not ended. */
function openTracked(tenantId: string, taskId: string) {
  return and(
    eq(tasks.tenantId, tenantId),
    eq(tasks.id, taskId),
    eq(tasks.tracked, true),
    inArray(tasks.status, [...OPEN_STATUSES]),
  );
}

function isOpen(status: string): boolean {
  return (OPEN_STATUSES as readonly string[]).includes(status);
}

/** Where a decision about the card is said: its thread, its coworker, and the round running on it. */
function route(card: {
  threadRef: string | null;
  agentId: string | null;
  runId: string | null;
}) {
  return {
    threadRef: card.threadRef,
    agentId: card.agentId,
    runId: card.runId,
  };
}

/**
 * The thread a card's later rounds run on, from what the card records. A group card's `channel_ref`
 * is the group's channel, and its coworker answers this person on their own group thread
 * (`group_bot_threads`), never the channel. A routine's or a dispatched card's is a one-to-one
 * channel, whose thread is this person's mapping of it. A conversation turn's card already names
 * its thread.
 */
async function threadOfCard(
  database: Pick<Database, "select">,
  tenantId: string,
  card: { channelRef: string | null; executorAgentId: string | null },
): Promise<string | null> {
  if (!card.channelRef || !card.executorAgentId) return card.channelRef;
  const [group] = await database
    .select({ threadId: groupBotThreads.threadId })
    .from(groupBotThreads)
    .where(
      and(
        eq(groupBotThreads.ownerUserId, tenantId),
        eq(groupBotThreads.channelId, card.channelRef),
        eq(groupBotThreads.agentId, card.executorAgentId),
      ),
    )
    .limit(1);
  if (group) return group.threadId;
  const [mapped] = await database
    .select({ threadId: intelligenceChannelMappings.threadId })
    .from(intelligenceChannelMappings)
    .where(
      and(
        eq(intelligenceChannelMappings.userId, tenantId),
        eq(intelligenceChannelMappings.channelId, card.channelRef),
      ),
    )
    .limit(1);
  return mapped?.threadId ?? card.channelRef;
}

/**
 * The first sentence of a reply, for a progress line: up to and including the first Chinese or
 * English sentence-ending mark (an English full stop only when a space or the end follows it, so
 * "3.5" is not a sentence end), or the first line break, cut to 60 characters. Undefined for a reply
 * with no words.
 */
export function firstSentenceOf(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const end = /[。！？!?]|\.(?=\s|$)|\n/.exec(trimmed);
  const sentence = (
    end
      ? trimmed.slice(0, end.index + (end[0] === "\n" ? 0 : end[0].length))
      : trimmed
  )
    .replace(/\s+/g, " ")
    .trim();
  if (!sentence) return undefined;
  return Array.from(sentence).slice(0, PROGRESS_CHARS).join("");
}

/** What the coworker said in a streamed turn, read from its text events. */
export function replyTextOf(events: readonly BaseEvent[]): string {
  let said = "";
  for (const event of events) {
    const value = event as BaseEvent & { delta?: unknown; role?: unknown };
    if (
      (event.type === EventType.TEXT_MESSAGE_CONTENT ||
        event.type === EventType.TEXT_MESSAGE_CHUNK) &&
      typeof value.delta === "string"
    )
      said += value.delta;
    else if (event.type === EventType.TEXT_MESSAGE_END) said += "\n";
  }
  return said;
}

/** Why a streamed turn failed, as its `RUN_ERROR` said. */
export function runErrorOf(events: readonly BaseEvent[]): string | undefined {
  for (const event of events) {
    if (event.type !== EventType.RUN_ERROR) continue;
    const message = (event as BaseEvent & { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return undefined;
}
