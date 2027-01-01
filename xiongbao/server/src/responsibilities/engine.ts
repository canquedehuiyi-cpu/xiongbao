import { randomUUID } from "node:crypto";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { isThreadBusy } from "@xiongbao/toolkit/lease";
import { askedForAToolBefore } from "@xiongbao/toolkit/run-turn";
import { BOT_PAUSED_REASON, voidedAt, whyNotRun } from "../agents/lifecycle";
import { worthTryingAgain } from "../provider-error";
import { QuotaExceeded, type QuotaService } from "../quota/limits";
import {
  type DeliverableComponent,
  deliverableRefOf,
  type TaskProjector,
} from "../tasks/projector";
import { runAsTenant, runWaitingAsTenant } from "../tenant/context";
import { VOIDED_REASON } from "../tenant/voided";
import {
  type ConversationHold,
  type HoldConversation,
  NEVER_FREE_REASON,
} from "../threads/one-at-a-time";
import { recording } from "../threads/stopped-runs";
import { isRunErrorCode } from "../wire-codes";
import type { WorkQueue } from "../work/queue";
import {
  type SignInOfWork,
  WORK_CUT_REASON,
  withWorkSignIn,
} from "../xiongbao-account/sign-in";
import {
  ResponsibilityRefusedError,
  type ResponsibilityRunContext,
  type ResponsibilityStore,
} from "./types";

export const RESPONSIBILITY_RUN_KIND = "responsibility.run";
export type RunResponsibilityTurn = (
  input: ResponsibilityRunContext & {
    signal: AbortSignal;
    /** See `TurnRunner`'s `cardOwnedByCaller` — the engine files the run's card itself. */
    cardOwnedByCaller?: boolean;
    /** The run id its turn is to have: the conversation is held for that turn and no other. */
    turnRunId: string;
  },
) => Promise<{
  replyText: string;
  /** What the turn drew and handed over, for the board's 查收 (spec A9). */
  components?: DeliverableComponent[];
  attachments?: string[];
  /** Its person stopped it before it was finished; see `TurnRunner`. */
  stopped?: true;
}>;
export type ResponsibilityDispatchReport = {
  succeeded: string[];
  waiting: string[];
  skipped: string[];
  /** Put back to wait for a conversation another run was using. Nothing ran. */
  busy: string[];
  /** Put back to be tried again later: the model failed for a reason that passes, before any tool. */
  retrying: { runId: string; error: string }[];
  failed: { runId: string; error: string }[];
};

/**
 * How long a run waits for a conversation another run is using: `firstMs`, doubling, never more than
 * `maxMs` between tries, for at most `tries` tries before the run fails.
 *
 * FOUND LIVE: "Create a goal … then run it now" in one message started the goal's run while the Bot
 * was still answering in that conversation. Intelligence refused the run's lock with 409
 * `THREAD_LOCK_FAILED`, marked retryable, and the run was recorded as failed with the platform's
 * response body as its reason. The defaults wait about two hours in all, as everything else that waits
 * for a conversation does (`WAIT_AT_MOST_MS`, threads/one-at-a-time.ts): several of the longest turns.
 */
export type BusyRetry = { firstMs: number; maxMs: number; tries: number };
export const BUSY_RETRY: BusyRetry = {
  firstMs: 5_000,
  maxMs: 60_000,
  tries: 123,
};

/**
 * What a waiting item counts its tries under, by why it waits. Any of them: its card may be open. One that
 * only waited for its conversation has none, unless a person wrote just as its turn began.
 */
const WAITED = ["busyRetries", "offlineRetries", "failedRetries"];

/**
 * How a run that failed for a reason that passes is tried again: after `firstMs`, doubling, never
 * more than `maxMs` apart, at most `tries` more times. Only a run that asked for no tool before it
 * failed, so trying again cannot do anything twice (`askedForAToolBefore`).
 *
 * FROM agent-autoloop, which waits five minutes and doubles to an hour. A provider's rate limit
 * (429), a 5xx and a dropped connection are each gone within the hour as a rule; the model call
 * already tried once more on its own by then. The defaults wait about two and a quarter hours in
 * all, then the run fails as it always did.
 */
export const FAILED_RETRY: BusyRetry = {
  firstMs: 5 * 60_000,
  maxMs: 60 * 60_000,
  tries: 5,
};

/**
 * Failed runs in a row, since the goal last changed, after which it is paused (`pauseAfterFailures`).
 * Ten, as a routine's fatigue rule: a goal whose model or integration is broken would otherwise spend
 * on every event it is sent, failing each time.
 */
export const FAILURE_LIMIT = 10;

/**
 * Whether a failed turn may be tried again: it failed for a reason that passes (`worthTryingAgain`)
 * and had asked for no tool first. A failure the turn runner did not record is treated as one that
 * may have.
 */
export function passedBeforeAnyTool(error: unknown): boolean {
  return worthTryingAgain(error) && askedForAToolBefore(error) === false;
}

/**
 * Why an external employee's goal run was skipped: its computer stayed away for every try
 * (`FAILED_RETRY`'s waits). Not a failure: nothing broke and nothing was spent.
 */
export const COMPUTER_STAYED_AWAY =
  "员工的电脑一直不在线，这一轮没有开始，什么都没做。电脑上线后的下一个事件会照常处理。";

export const PAUSED_AFTER_FAILURES =
  "This goal has failed ten times in a row, so I have paused it. Ask me to resume it when whatever it needs is working.";

/** How the failure of a run whose conversation stayed busy begins, so it is not counted as one that ran. */
export const NEVER_STARTED = "This goal's conversation was busy";

/** An external employee's computer was away, or still busy: nothing was sent to it. */
const computerWasAway = (error: unknown) =>
  error instanceof Error &&
  isRunErrorCode((error as Error & { code?: unknown }).code, "ACP_NOT_STARTED");

/** Whether a turn that ended with this error had not begun. */
const neverStarted = (error: unknown) =>
  computerWasAway(error) || voidedAt(error) === "not begun";

/** The longest a run waits in all, in whole minutes, for the sentence that says it gave up. */
function waitedFor({ firstMs, maxMs, tries }: BusyRetry): string {
  let total = 0;
  for (let index = 0; index < tries; index += 1)
    total += Math.min(firstMs * 2 ** index, maxMs);
  const minutes = Math.max(1, Math.round(total / 60_000));
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
}

function errorText(error: unknown) {
  return Array.from(error instanceof Error ? error.message : String(error))
    .slice(0, 1000)
    .join("");
}

function untold(runId: string, error: unknown): void {
  console.error(
    JSON.stringify({
      type: "responsibility-notice-failed",
      runId,
      reason: errorText(error),
    }),
  );
}

export function createResponsibilityEngine(options: {
  store: Pick<
    ResponsibilityStore,
    "ingestEvent" | "beginRun" | "settleRun" | "requeueRun"
  > &
    Partial<Pick<ResponsibilityStore, "pauseAfterFailures" | "cutReason">>;
  queue: Pick<WorkQueue, "claim" | "renew" | "finish" | "release">;
  runTurn: RunResponsibilityTurn;
  /**
   * Take the conversation the run works in (`threads/one-at-a-time.ts`), before its card is opened and
   * charged. Refused, the run waits (`BUSY_RETRY`) and has cost nothing. Absent, only the turn can say
   * that its conversation is in use.
   */
  hold?: HoldConversation;
  /**
   * The task board (ticket 020, spec C2): an event that woke a coworker is work somebody should see
   * started, not a row in a table nobody opens.
   */
  board?: Pick<TaskProjector, "opened" | "finished">;
  /** The plan's monthly ceiling, asked before the model is dialled. */
  quota?: QuotaService;
  /** Which of the owner's machines this coworker's actions run on, in device mode. */
  deviceIdOf?: (
    agentId: string,
    taskRef?: string,
    channelId?: string,
  ) => Promise<string | null>;
  /**
   * Whether an administrator has revoked this workspace's access (spec J5). A ban freezes the queue;
   * an event that arrives for a banned account must not be spent on that account's models.
   */
  accessRevokedOf?: (userId: string, since?: number) => Promise<boolean>;
  /** 这件活凭哪种登录安排的，是不是因为熊宝账号断开了不能跑（`xiongbao-account/sign-in.ts`）。 */
  signInOf?: SignInOfWork;
  /**
   * What to say of a run that was to go on once its person had come back to it, where they have taken the
   * work back since (`threads/called-off.ts`). The run waits for its conversation like any other, and beginning
   * then is not what they want any more. Nothing for one that is to go on.
   */
  takenBack?: (
    context: ResponsibilityRunContext,
  ) => Promise<string | undefined>;
  /** Says that in its conversation. False: another turn is running there, and it is said later. */
  say?: (context: ResponsibilityRunContext, text: string) => Promise<unknown>;
  onReply?: (
    context: ResponsibilityRunContext,
    replyText: string,
  ) => Promise<void>;
  /**
   * What a run says that went on from what it had stopped for, and is void: whether the action it had
   * stopped for was done (`approvals/voided-after.ts`).
   */
  voidedReasonOf?: (context: ResponsibilityRunContext) => Promise<string>;
  busyRetry?: BusyRetry;
  failedRetry?: BusyRetry;
  /** Whether a failed turn is tried again later. Defaults to {@link passedBeforeAnyTool}. */
  tryAgain?: (error: unknown) => boolean;
}) {
  const {
    store,
    queue,
    runTurn,
    onReply,
    board,
    quota,
    deviceIdOf,
    accessRevokedOf,
    signInOf,
  } = options;
  const busyRetry = options.busyRetry ?? BUSY_RETRY;
  const failedRetry = options.failedRetry ?? FAILED_RETRY;
  const tryAgain = options.tryAgain ?? passedBeforeAnyTool;
  return {
    ingest: (event: unknown) => store.ingestEvent(event),
    async dispatch(input: {
      owner: string;
      limit?: number;
      leaseMs?: number;
    }): Promise<ResponsibilityDispatchReport> {
      const leaseMs = input.leaseMs ?? 15 * 60_000;
      if (leaseMs < 1000)
        throw new Error("Responsibility lease must be at least one second.");
      const report: ResponsibilityDispatchReport = {
        succeeded: [],
        waiting: [],
        skipped: [],
        busy: [],
        retrying: [],
        failed: [],
      };
      const items = await queue.claim({
        kind: RESPONSIBILITY_RUN_KIND,
        owner: input.owner,
        leaseMs,
        limit: input.limit ?? 5,
        maxAttempts: 2,
        keepUntilAgreed: true,
      });
      for (const item of items) {
        const runId = item.payload.runId;
        if (typeof runId !== "string" || !runId)
          throw new Error("Responsibility work item has no run ID.");
        if (
          !(await queue.renew({
            kind: RESPONSIBILITY_RUN_KIND,
            key: item.key,
            owner: input.owner,
            leaseMs,
          }))
        )
          throw new Error("Responsibility work lease expired before dispatch.");
        /*
         * Put back to wait before, perhaps with the card of an earlier try open: in the month's count
         * already then, and nobody else's to close when the run is called off meanwhile. Closing one that
         * is not there does nothing, and a new one asks for the month's count itself.
         */
        let mayHaveCard = WAITED.some((key) => item.payload[key] !== undefined);
        const closeEarlier = async () => {
          if (!mayHaveCard || !board) return;
          await board
            .finished({
              tenantId: item.tenantId,
              runRef: runId,
              // The first half of one carried on handed its card in, and the work is not done.
              ...(context?.continuation
                ? { stopped: true, keepFailed: true }
                : { failed: true, onlyUnsettled: true }),
            })
            .catch((error) =>
              console.error(
                JSON.stringify({
                  type: "responsibility-board-close-failed",
                  runId,
                  reason: errorText(error),
                }),
              ),
            );
        };
        /*
         * Asked of all the time this run has been waiting: one from before a ban is not carried out after
         * it either.
         */
        const lostSince = async (ownerUserId: string) =>
          (await accessRevokedOf?.(ownerUserId, item.createdAt?.getTime())) ??
          false;
        const context = await store.beginRun(runId, {
          recovered: item.attempts > 1,
          accessLost: lostSince,
        });
        if (!context) {
          await closeEarlier();
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }
        // Carried on after a person's answer: its first half opened one.
        if (context.continuation) mayHaveCard = true;
        /*
         * Spec J5, and it is asked before anything is spent: an administrator's ban freezes this
         * workspace's work, and an incoming event is the one thing that would otherwise walk straight
         * past it. Skipped rather than failed, with the lease handed back like every other skip here —
         * lifting a ban should not require repairing a broken integration.
         */
        const accessLost = () => lostSince(context.ownerUserId);
        /** It goes on from what it stopped for: what came before that was a start, with a card of its own. */
        const goesOn = context.continuation != null;
        /**
         * Its person's account was disabled while it waited or ran: void, whatever it came to, and not
         * put back to wait. If they are back already, the run and its queue row were ended with that
         * (`tenant/void-waiting.ts`), and only the card is left to close. `started` is of this try; one
         * whose earlier try failed, or stopped to wait for something, had started too, and stays in the
         * month's count.
         */
        const endVoid = async (carded: boolean, started: boolean) => {
          const voidedReason =
            (await options.voidedReasonOf?.(context)) ?? VOIDED_REASON;
          await store
            .settleRun(runId, { status: "skipped", error: voidedReason })
            .catch((error) => {
              if (!(error instanceof ResponsibilityRefusedError)) throw error;
            });
          if (carded && board)
            await board
              .finished({
                tenantId: context.ownerUserId,
                runRef: runId,
                failed: true,
                voided:
                  started || goesOn || item.payload.failedRetries !== undefined
                    ? "begun"
                    : "not begun",
                // Only void is the least that can be said: a card that knows more keeps it.
                ...(voidedReason === VOIDED_REASON ? {} : { voidedReason }),
              })
              .catch((error) =>
                console.error(
                  JSON.stringify({
                    type: "responsibility-board-close-failed",
                    runId,
                    reason: errorText(error),
                  }),
                ),
              );
          await queue.finish({
            kind: RESPONSIBILITY_RUN_KIND,
            key: item.key,
            owner: input.owner,
            reason: voidedReason,
          });
          report.skipped.push(runId);
        };
        if (await accessLost()) {
          await endVoid(mayHaveCard, false);
          continue;
        }
        // A paused Bot's run is skipped, not failed. See agents/lifecycle.ts.
        // Whole-account voiding goes first; for a continuation whose Bot is paused, let `signIn.cut`
        // and `takenBack` run first so the person is told what became of the approved/answered step.
        const refused = await whyNotRun(context.ownerUserId, context.agentId);
        if (refused === VOIDED_REASON) {
          await endVoid(mayHaveCard, false);
          continue;
        }
        if (
          refused &&
          (!context.continuation || refused !== BOT_PAUSED_REASON)
        ) {
          await store.settleRun(runId, {
            status: "skipped",
            error: refused,
          });
          await closeEarlier();
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }
        const signIn = await signInOf?.(context.ownerUserId, context);
        if (signIn?.cut) {
          await store.settleRun(runId, {
            status: "skipped",
            error:
              (await store.cutReason?.(context.continuation)) ??
              WORK_CUT_REASON,
          });
          // Carried on after an answer: its card has been open since the turn that asked.
          await closeEarlier();
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }
        const takenBack =
          context.continuation && (await options.takenBack?.(context));
        if (takenBack) {
          const tries = Number(item.payload.busyRetries) || 0;
          const said =
            tries >= busyRetry.tries ||
            (await options
              .say?.(context, takenBack)
              .catch((error) => untold(runId, error)));
          if (said === false && (await store.requeueRun(runId))) {
            await backToWaiting(
              item.key,
              tries,
              "The conversation is mid-run.",
            );
            report.busy.push(runId);
            continue;
          }
          await store.settleRun(runId, { status: "skipped", error: takenBack });
          await closeEarlier();
          if (onReply)
            await runAsTenant(context.tenantId, () =>
              onReply(context, takenBack),
            ).catch((error) => untold(runId, error));
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }
        // A paused Bot's run is skipped, not failed. See agents/lifecycle.ts. One its person had come back to
        // is told of above.
        const paused =
          context.off ??
          (await whyNotRun(context.ownerUserId, context.agentId));
        if (paused) {
          await store.settleRun(runId, {
            status: "skipped",
            error: paused,
          });
          await closeEarlier();
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }
        /*
         * The ceiling first, and refused means this firing never happened — the same arithmetic a
         * person's turn is held to (ticket 022). `skipped` rather than `failed`, because over quota is
         * not a broken integration; the lease is handed back like every other skip here.
         */
        try {
          if (!mayHaveCard)
            await quota?.assertCapacity(context.ownerUserId, "tasksPerMonth");
        } catch (error) {
          if (!(error instanceof QuotaExceeded)) throw error;
          await store.settleRun(runId, {
            status: "skipped",
            error: error.message,
          });
          await finish(item.key);
          report.skipped.push(runId);
          continue;
        }

        /** This try has written the run's card, or found it written. */
        let carded = false;
        /**
         * One card per firing, keyed by the run id this board call returns nothing for on purpose:
         * `finished` below finds it by the same ref. A board that cannot be written is logged and the
         * job goes ahead, because the person subscribed to the outcome, not to the card -- unless the
         * card is what the month is counted by: then the run is settled here, and false is no turn.
         */
        const openCard = async (): Promise<boolean> => {
          if (!board) return true;
          try {
            await board.opened({
              tenantId: context.ownerUserId,
              // A trial run's card is what it would have done, to check before turning it on.
              title: context.trial
                ? `试运行：${context.instruction}`
                : context.instruction,
              executorAgentId: context.agentId,
              source: "responsibility",
              triggerSource: "responsibility",
              channelRef: context.channelId,
              runRef: runId,
              deviceId:
                (await deviceIdOf?.(
                  context.agentId,
                  runId,
                  context.channelId,
                )) ?? null,
            });
            carded = true;
          } catch (error) {
            if (quota) {
              await store.settleRun(runId, {
                status: error instanceof QuotaExceeded ? "skipped" : "failed",
                error: errorText(error),
              });
              if (error instanceof QuotaExceeded) report.skipped.push(runId);
              else report.failed.push({ runId, error: errorText(error) });
              await closeCard(true);
              return false;
            }
            console.error(
              JSON.stringify({
                type: "responsibility-board-open-failed",
                runId,
                reason: errorText(error),
              }),
            );
          }
          return true;
        };
        const closeCard = async (failed: boolean, deliverableRef?: unknown) => {
          if (!board || !(carded || mayHaveCard)) return;
          try {
            await board.finished({
              tenantId: context.ownerUserId,
              runRef: runId,
              failed,
              deliverableRef,
              // The person said no to what it stopped for: that ended the card, and this only tells them.
              ...(goesOn ? { keepFailed: true } : {}),
            });
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "responsibility-board-close-failed",
                runId,
                reason: errorText(error),
              }),
            );
          }
        };
        /**
         * The run failed for good. Then the fatigue rule, read after the failure is recorded so the
         * count includes it: a goal failing `FAILURE_LIMIT` times in a row is paused, and says so
         * once, in its channel. Nothing in the rule may keep the card from closing. A run that never
         * started (its conversation stayed busy) spent nothing, so it is not what the rule is for:
         * it neither asks nor is counted (`pauseAfterFailures`). As a rule it has no card to show for it
         * either, so the channel is told.
         */
        const failed = async (reason: string, { ran }: { ran: boolean }) => {
          await store.settleRun(runId, { status: "failed", error: reason });
          report.failed.push({ runId, error: reason });
          let paused = false;
          if (ran)
            try {
              paused = Boolean(
                (
                  await store.pauseAfterFailures?.(
                    context.responsibilityId,
                    FAILURE_LIMIT,
                  )
                )?.paused,
              );
            } catch (error) {
              console.error(
                JSON.stringify({
                  type: "responsibility-fatigue-rule-failed",
                  runId,
                  reason: errorText(error),
                }),
              );
            }
          await closeCard(true);
          const notice = ran
            ? paused && PAUSED_AFTER_FAILURES
            : NEVER_FREE_REASON;
          if (notice && onReply)
            await runAsTenant(context.tenantId, () =>
              onReply(context, notice),
            ).catch((error) => untold(runId, error));
        };
        const controller = new AbortController();
        const { during, recorded } = recording();
        /** Put back on the queue to wait for its conversation, or ended as void: not finished here. */
        let released = false;
        /** The conversation, once it is this run's. */
        let conversation: ConversationHold | undefined;
        /** How often it was found in use so far. */
        const waits = Number(item.payload.busyRetries) || 0;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let renewing: Promise<void> | undefined;
        let lostLease: Error | undefined;
        const scheduleRenewal = () => {
          timer = setTimeout(
            () => {
              renewing = renew();
            },
            Math.floor(leaseMs / 3),
          );
        };
        const renew = async () => {
          try {
            const held = await queue.renew({
              kind: RESPONSIBILITY_RUN_KIND,
              key: item.key,
              owner: input.owner,
              leaseMs,
            });
            if (!held) throw new Error("Responsibility work lease was lost.");
          } catch (error) {
            lostLease =
              error instanceof Error ? error : new Error(String(error));
            controller.abort(lostLease);
          }
          if (!stopped && !lostLease) scheduleRenewal();
        };
        scheduleRenewal();
        try {
          // The turn's run id, minted here because the conversation is held for that turn and no other.
          const turnRunId = randomUUID();
          conversation = await runAsTenant(context.tenantId, async () =>
            options.hold?.({
              threadId: context.threadId,
              runId: turnRunId,
              agentId: context.agentId,
            }),
          );
          if (lostLease) throw lostLease;
          // Not before: a run that only waits is charged nothing, and has nothing to give back.
          if (!(await openCard())) continue;
          /*
           * THE SUBSCRIBER'S TENANT FOR THE TURN ITSELF. The claim, the lease and this run's own row
           * are the platform's business and stay the platform's; what the turn writes is not. A
           * headless turn creates the thread the person will open and the messages inside it, and
           * those rows take the tenant of the context they are written in — as the loop's `platform`
           * they would be filed where no subscriber can read them, which is an event that woke a
           * coworker with nothing anywhere to show for it.
           */
          const turn = () =>
            runTurn({
              ...context,
              signal: controller.signal,
              turnRunId,
              // The card opened for this firing above is the run's record; when that write failed the
              // runner's own card is the only mark this run leaves.
              cardOwnedByCaller: carded,
            });
          const result = await during(() =>
            runWaitingAsTenant(context.tenantId, item, () =>
              signIn
                ? withWorkSignIn(context.ownerUserId, signIn.via, turn)
                : turn(),
            ),
          );
          if (lostLease) throw lostLease;
          // Its person stopped it half-way: what it had said is not the goal's result, and is not sent.
          if (result.stopped) {
            // Unless it was their account being disabled: then it is void.
            if (await accessLost().catch(() => false)) {
              await endVoid(carded || mayHaveCard, true);
              released = true;
            } else await failed(RUN_ENDED_EARLY, { ran: true });
            continue;
          }
          await store.settleRun(runId, {
            status: "succeeded",
            replyText: result.replyText,
          });
          report.succeeded.push(runId);
          // The reply is a thing to look at, not a done deal: the review lane is where it goes.
          await closeCard(false, deliverableRefOf(result));
          // Empty when it ended by handing its card in: that is on the card, not a line to say.
          if (onReply && result.replyText) {
            try {
              await runAsTenant(context.tenantId, () =>
                onReply(context, result.replyText),
              );
            } catch (error) {
              report.failed.push({
                runId,
                error: `Reply delivery failed: ${errorText(error)}`,
              });
            }
          }
        } catch (error) {
          if (await accessLost().catch(() => false)) {
            // The card of an earlier try or of its first half is closed too, also when this one never had
            // the conversation, and so did nothing.
            await endVoid(
              carded || mayHaveCard,
              (!options.hold || conversation !== undefined) &&
                !neverStarted(error),
            );
            released = true;
          } else if (error instanceof HeadlessToolSuspension) {
            await store.settleRun(runId, {
              status: "waiting",
              waiting: error.waiting,
              error: errorText(error),
            });
            report.waiting.push(runId);
            /*
             * To review, not to needs_action: that lane holds a card against an approval row, and a
             * headless suspension waits on a durable request id. Filing one under the approval column
             * would create a card only a signature nobody made can move.
             */
            await closeCard(false);
          } else if (
            !lostLease &&
            (isThreadBusy(error) || (options.hold && !conversation))
          ) {
            /*
             * ANOTHER RUN HAS THE CONVERSATION, SO NOTHING RAN. It is asked for before anything is
             * streamed: the run goes back to queued and the item back on the queue, uncounted, to be
             * tried after a wait that doubles. Only once the waits are spent is it a failure, in words
             * a person reads. The same when it could not be asked for: a dropped connection.
             */
            if (waits >= busyRetry.tries) {
              await failed(
                `${NEVER_STARTED} for about ${waitedFor(busyRetry)}, so the run never started and nothing was done. Run the goal again when the conversation is free.`,
                { ran: false },
              );
            } else if (!(await store.requeueRun(runId))) {
              report.skipped.push(runId);
              await closeCard(true);
            } else {
              await backToWaiting(item.key, waits, errorText(error));
              released = true;
              report.busy.push(runId);
            }
          } else if (!lostLease && computerWasAway(error)) {
            /*
             * AN EXTERNAL EMPLOYEE'S COMPUTER WAS AWAY, OR STILL BUSY IN THIS CONVERSATION. Nothing
             * started there and nothing was sent: the run goes back to queued and waits as a failed
             * one would (`FAILED_RETRY`), counted on its own. Once the waits are spent it is skipped,
             * not failed: a computer that is off is no broken goal, so the fatigue rule never sees it.
             */
            const waited = Number(
              (item.payload as { offlineRetries?: unknown }).offlineRetries ??
                0,
            );
            const tries = Number.isFinite(waited) ? waited : 0;
            if (tries >= failedRetry.tries) {
              await store.settleRun(runId, {
                status: "skipped",
                error: COMPUTER_STAYED_AWAY,
              });
              report.skipped.push(runId);
              await closeCard(true);
            } else if (!(await store.requeueRun(runId))) {
              report.skipped.push(runId);
            } else {
              released = await queue.release({
                kind: RESPONSIBILITY_RUN_KIND,
                key: item.key,
                owner: input.owner,
                delayMs: Math.min(
                  failedRetry.firstMs * 2 ** tries,
                  failedRetry.maxMs,
                ),
                reason: errorText(error),
                uncounted: true,
                payload: { offlineRetries: tries + 1 },
              });
              if (!released)
                throw new Error(
                  "Responsibility work lease was lost before the run could wait for its computer.",
                );
              report.retrying.push({ runId, error: errorText(error) });
            }
          } else {
            const reason = errorText(error);
            const waited = Number(
              (item.payload as { failedRetries?: unknown }).failedRetries ?? 0,
            );
            const tries = Number.isFinite(waited) ? waited : 0;
            /*
             * A FAILURE THAT PASSES, BEFORE ANY TOOL, IS TRIED AGAIN LATER. The provider was
             * rate-limited, broke or could not be reached, and the turn had asked for nothing: the
             * run goes back to queued and its item back on the queue, uncounted, after a wait that
             * doubles (`FAILED_RETRY`). Its card stays open meanwhile, as a busy run's does. Asked
             * for a tool, or unknown, it fails now: doing it again might do that thing twice.
             */
            if (!lostLease && tries < failedRetry.tries && tryAgain(error)) {
              if (!(await store.requeueRun(runId))) {
                // No longer running (cancelled meanwhile): nothing to try again, as a busy run's.
                report.skipped.push(runId);
              } else {
                released = await queue.release({
                  kind: RESPONSIBILITY_RUN_KIND,
                  key: item.key,
                  owner: input.owner,
                  delayMs: Math.min(
                    failedRetry.firstMs * 2 ** tries,
                    failedRetry.maxMs,
                  ),
                  reason,
                  uncounted: true,
                  payload: { failedRetries: tries + 1 },
                });
                if (!released)
                  throw new Error(
                    "Responsibility work lease was lost before the run could be tried again.",
                  );
                report.retrying.push({ runId, error: reason });
              }
            } else await failed(reason, { ran: true });
          }
        } finally {
          stopped = true;
          if (timer) clearTimeout(timer);
          await renewing;
          try {
            await conversation?.release();
            if (!released) await finish(item.key);
          } finally {
            recorded();
          }
        }
      }
      return report;
      /** Its conversation is in use: the item waits for it, uncounted, after `waits` tries that did. */
      async function backToWaiting(key: string, waits: number, reason: string) {
        const released = await queue.release({
          kind: RESPONSIBILITY_RUN_KIND,
          key,
          owner: input.owner,
          delayMs: Math.min(busyRetry.firstMs * 2 ** waits, busyRetry.maxMs),
          reason,
          uncounted: true,
          payload: { busyRetries: waits + 1 },
        });
        if (!released)
          throw new Error(
            "Responsibility work lease was lost before the run could wait.",
          );
      }
      async function finish(key: string) {
        const finished = await queue.finish({
          kind: RESPONSIBILITY_RUN_KIND,
          key,
          owner: input.owner,
        });
        if (!finished)
          throw new Error(
            "Responsibility work lease was lost before completion.",
          );
      }
    },
  };
}

export type ResponsibilityEngine = ReturnType<
  typeof createResponsibilityEngine
>;
