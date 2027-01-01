/**
 * Running one firing of a routine with nobody's browser open.
 *
 * A turn normally has a person in front of it: their browser runs the agent, sees the reply, and
 * tells the server what was said, which is what moves the channel to the top of their roster and
 * lights the unread dot. A routine has none of that, so this file does that last step itself —
 * `recordActivity` — and it is the only place a headless turn does, which is why there is exactly
 * one of those calls per successful firing here and why the tests count them.
 *
 * TWO LEDGERS, AND THEY ARE NOT THE SAME LEDGER.
 *
 * The queue's attempt count (`server/src/work/queue.ts`) bounds retries of ONE FIRING: a consumer
 * that died mid-turn, a runner that is flapping, a lease that stopped being renewed. It answers
 * "how many times have we handed this one due moment out?".
 *
 * The fatigue rule below counts CONSECUTIVE FIRINGS THAT FAILED, in `routine_runs`, across days.
 * It answers "is this routine still worth firing at all?" — a Notion token that expired in March
 * fails every night, and no number of retries of any one night's firing will fix it.
 *
 * Conflating them is how a broken routine either spams a channel — a per-attempt notification
 * posting three times for one bad night — or retries for ever, because a rule counting attempts
 * within a firing never sees the routine that fails cleanly, once, every single night.
 *
 * A FIRING DOES NOT STOP WHAT THE SERVER IS ALREADY DOING IN ITS CONVERSATION. It takes the conversation
 * first (`threads/one-at-a-time.ts`), before its card is opened and the month's task is charged; when it
 * is in use the run row stays open and the firing waits its turn (`waiting.ts`).
 */

import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { voidedAt, voidedWhy, whyNotRun } from "../agents/lifecycle";
import type { AgentActor } from "../agents/profile-types";
import type { ChannelStore } from "../channels/routes";
import { QuotaExceeded, type QuotaService } from "../quota/limits";
import { deliverableRefOf, type TaskProjector } from "../tasks/projector";
import { runAsClaimedTenant, runAsTenant } from "../tenant/context";
import { VOIDED_REASON } from "../tenant/voided";
import {
  conversationBusy,
  type HoldConversation,
  NEVER_FREE_REASON,
  type Try,
  WAIT_AT_MOST_MS,
} from "../threads/one-at-a-time";
import { untilRecorded } from "../threads/stopped-runs";
import {
  type SignInOfWork,
  WORK_CUT_REASON,
  type WorkSignIn,
  withWorkSignIn,
} from "../xiongbao-account/sign-in";
import type { RoutineRunContext, RoutineStore } from "./store";

/** The turn engine's types live in the toolkit now; re-exported for the server modules that named them here. */
export type { DrawnComponent, TurnRunner } from "@xiongbao/toolkit/run-turn";
export type RoutineRunner = { run(routineRunId: string): Promise<void> };

/** A firing whose conversation was in use: nothing of it was done, and its run row is still open. */
export type WaitingFiring = {
  routineRunId: string;
  routineId: string;
  tenantId: string;
  threadId: string;
  source?: RoutineRunContext["source"];
  /** Its card is open already: the person wrote in the conversation as it was about to start. */
  carded: boolean;
};

/** Why a scheduled firing was not kept waiting: the one before it has not started yet either. */
export const STILL_WAITING_REASON =
  "上一次还在等这段对话空出来，这次不再重复排队。";

export const ROUTINE_PAUSED_REASON = "这个例行任务停用了，这次没有执行。";

/**
 * How much of a failure's reason the channel notification carries.
 *
 * `recordActivity` caps its preview at 200 code points on its own, so this is not about safety, it
 * is about the sentence surviving: the prefix plus this much reason still fits, so the roster shows
 * a failure that says what failed rather than a truncated "This routine failed: Error: could not…".
 * The whole message is on the run row for anybody who wants all of it.
 */
const MAX_NOTIFIED_REASON = 160;

/** Consecutive failed firings after which a routine stops being fired at all. */
const FATIGUE_LIMIT = 10;

/**
 * What a card closed by the fatigue rule carries in `tasks.deliverable_ref` (spec C3).
 *
 * `kind` discriminates it from any other deliverable reference the column may hold later.
 */
export type CircuitBreakerRef = {
  kind: "circuit_breaker";
  /** The consecutive failures that tripped it, this firing included. */
  failures: number;
  routineId: string;
};

const SWITCHED_OFF =
  "This routine has failed ten times in a row, so I have switched it off. Ask me to turn it back on when whatever it needs is working.";

/** Measured in code points, like every other cap in this area, so nothing is cut mid-pair. */
function shorten(reason: string): string {
  const codePoints = Array.from(reason);
  if (codePoints.length <= MAX_NOTIFIED_REASON) return reason;
  return `${codePoints.slice(0, MAX_NOTIFIED_REASON - 1).join("")}…`;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRoutineRunner(options: {
  routineStore: RoutineStore;
  channelStore: ChannelStore;
  runTurn: TurnRunner;
  /**
   * The task board (ticket 020, spec C2).
   *
   * A headless firing used to leave no mark on it: the run row is a ledger nobody reads on their own,
   * and "your coworker did this while you slept" is board information. Optional because a deployment
   * without a board still has to be able to run its routines.
   */
  board?: Pick<TaskProjector, "opened" | "finished">;
  /** The plan's monthly ceiling, asked before the model is dialled rather than after. */
  quota?: QuotaService;
  /**
   * Whether an administrator has taken this person's access back (spec J5). A ban freezes the queue and
   * the runner; a clock that keeps firing on a banned account is work still happening for somebody the
   * platform has decided stops getting it. Optional because a deployment that never bans nobody has
   * nothing to ask.
   */
  accessRevokedOf?: (userId: string) => Promise<boolean>;
  /** 这件活凭哪种登录安排的，是不是因为熊宝账号断开了不能跑（`xiongbao-account/sign-in.ts`）。 */
  signInOf?: SignInOfWork;
  /** Which of the owner's machines this coworker's actions run on, in device mode. */
  deviceIdOf?: (
    agentId: string,
    taskRef?: string,
    channelId?: string,
  ) => Promise<string | null>;
  /**
   * F03：这位内置员工这一轮有没有模型可调（`models/run-credential.ts` 的 `modelNotConnected`，在 owner 的帧里问）。
   * 给出错误就在问额度、开卡之前跳过这次触发。
   */
  modelNotConnected?: (agentId: string) => Promise<Error | null>;
  /**
   * The owner with their real role (交付前审计 F12). Read at each firing, so a role taken away since the
   * routine was made counts. Without it, or when it cannot be read, the owner is a plain user.
   */
  actorFor?: (userId: string) => Promise<AgentActor>;
  /**
   * Take the conversation for the firing, or refuse, and where a refused one waits (`waiting.ts`; false
   * when it is not to wait). Absent, a firing starts whatever else runs there.
   */
  conversation?: {
    hold: HoldConversation;
    keep(firing: WaitingFiring): Promise<boolean>;
  };
}): RoutineRunner & {
  /**
   * Try a firing that waited again. Answers whether it has a card when it is to be asked once more: its
   * conversation is still in use, or something broke before it had it. `waitingSince` is when it first
   * found it so, as the clock of its line has it.
   */
  attempt(
    firing: Pick<WaitingFiring, "routineRunId" | "tenantId" | "carded">,
    waitingSince: number,
  ): Promise<Pick<WaitingFiring, "carded"> | undefined>;
} {
  const {
    routineStore,
    channelStore,
    runTurn,
    board,
    quota,
    deviceIdOf,
    accessRevokedOf,
  } = options;

  /** Answers the firing when its conversation is in use: nothing was done, and nothing is recorded. */
  async function runOnce(
    routineRunId: string,
    waitingSince = Date.now(),
    taken: Try = {},
  ): Promise<WaitingFiring | undefined> {
    const context = await routineStore.runContext(routineRunId);
    /*
     * A deleted routine's queued run is nobody's problem. The routine is gone, its runs cascaded
     * with it, and there is no row left to finish — so there is nothing to record and nothing to
     * say to anybody. The firing is dropped on the floor deliberately.
     */
    if (!context) return;
    /*
     * A run is run once. One that already has an outcome is a replay of a finished id, not a firing:
     * nothing is run, nothing is recorded on the row, and nobody is told anything but the log.
     */
    if (context.status != null) {
      console.warn(
        JSON.stringify({
          type: "routine-run-already-finished",
          routineId: context.routineId,
          routineRunId,
          status: context.status,
        }),
      );
      return;
    }
    /*
     * THE OWNER'S TENANT, from here to the end of the firing.
     *
     * This request arrived over a worker secret with no session behind it, so the connection has no
     * tenant in its context and would run as `system`. Every row below is read afterwards inside one
     * person's tenant — the thread the turn writes, the card it opens, the activity it records, and
     * the outcome stamped onto this very run row — so left unframed the routine really fires, the
     * model really is spent, and the routines page still says it never ran. The tenant comes from the
     * routine rather than from the run id's owner column, because a runner told whose rows they were
     * by an id alone could be told the wrong answer.
     */
    /*
     * And only when that tenant is the owner's (G01-C). A routine stamped `system`, `platform` or
     * nothing, or stamped with somebody other than its owner, names nobody to act as: it is not run,
     * and its run row is closed from the platform frame, which is the one that can reach a row the
     * routine's stamp does not admit. The sweep refuses such a routine before it is ever offered;
     * this is the same guard on the worker and Run-now entries, which arrive with an id alone.
     */
    const ran = await runAsClaimedTenant(
      context,
      context.ownerUserId,
      async () => {
        try {
          return await runAsOwner(routineRunId, context, waitingSince, taken);
        } finally {
          await taken.held?.release();
        }
      },
    );
    if (ran.ran) return ran.value;
    console.warn(
      JSON.stringify({
        type: "routine-run-untrusted-tenant",
        routineId: context.routineId,
        routineRunId,
        reason: ran.reason,
      }),
    );
    await runAsTenant("platform", () =>
      routineStore.finishRun(
        routineRunId,
        "failed",
        "This routine has no owner to run as. Create it again.",
      ),
    );
  }

  async function runAsOwner(
    routineRunId: string,
    context: RoutineRunContext,
    waitingSince: number,
    taken: Try,
  ): Promise<WaitingFiring | undefined> {
    /*
     * PAUSED NEVER RUNS, checked here at the moment of running rather than only when the firing was
     * offered: a person who switched the routine off after the dispatch, or a Run now that raced a
     * pause, has said what they want. Skipped, so the fatigue rule does not count it.
     */
    if (context.enabled === false) {
      await routineStore.finishRun(
        routineRunId,
        "skipped",
        context.accountPausedAt ? WORK_CUT_REASON : ROUTINE_PAUSED_REASON,
      );
      return;
    }

    const { routineId, ownerUserId, agentId, channelId, instruction } = context;
    // Everything below is done AS the owner: their channel, their thread, their grants -- and their
    // role, so an administrator outside a department's group still reaches the channel they can open
    // (交付前审计 F12). A role that cannot be read is a plain user's, never more.
    let owner: AgentActor = { id: ownerUserId, role: "user" };
    if (options.actorFor) {
      try {
        const actor = await options.actorFor(ownerUserId);
        if (actor.id === ownerUserId) owner = actor;
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "routine-owner-role-unread",
            routineRunId,
            reason: reasonOf(error),
          }),
        );
      }
    }

    /** One activity record, from the routine's Bot, or a logged miss. Never a throw. */
    async function say(text: string): Promise<void> {
      try {
        await channelStore.recordActivity(owner, channelId, {
          text,
          agentId,
          at: new Date(),
        });
      } catch (error) {
        /*
         * A channel that cannot be written to must not turn a recorded outcome into an unrecorded
         * one. The run row is the ledger; this call is the courtesy of saying so where a person
         * will see it, and losing the courtesy is not worth losing the ledger.
         */
        console.error(
          JSON.stringify({
            type: "routine-activity-unrecorded",
            routineId,
            routineRunId,
            reason: reasonOf(error),
          }),
        );
      }
    }

    /*
     * `get` as the owner already filters soft-deleted channels and non-members, so null covers all
     * three ways this can be over: the channel was deleted, the row is gone, or the owner is no
     * longer in it. No second check, and no turn — a reply with nowhere to land is model spend for
     * nothing.
     *
     * This is why `routines.channel_id` is not a foreign key: the routine survives its channel so
     * the routines page can show it as broken, and the person can point it somewhere else.
     */
    const channel = await channelStore.get(owner, channelId);

    /*
     * Spec J5: an administrator's ban freezes this workspace's work, and a clock is the one thing that
     * would otherwise ignore it. Like the ceiling and a paused Bot, the firing is `skipped` rather than
     * `failed` — the routine is fine and the integration is not broken; the person is barred. This firing
     * is not made up once they are back; the routine goes on with its next.
     *
     * Asked before a missing channel is: a shared group is out of the sight of somebody who is out, and
     * would read as gone.
     */
    if (await accessRevokedOf?.(ownerUserId)) {
      await routineStore.finishRun(routineRunId, "skipped", VOIDED_REASON);
      return;
    }
    if (!channel) {
      await routineStore.finishRun(
        routineRunId,
        "skipped",
        "the channel is gone",
      );
      return;
    }

    const signIn = await options.signInOf?.(ownerUserId, context);
    /** One that stood in line for its conversation was accepted when it first got there. */
    const accepted = ({ via, since = waitingSince }: WorkSignIn) => ({
      via,
      since: Math.min(since, waitingSince),
    });
    if (signIn?.cut) {
      await routineStore.finishRun(routineRunId, "skipped", WORK_CUT_REASON);
      return;
    }

    // A paused Bot's firing is skipped, not failed, so a long pause never trips the fatigue rule.
    const refused = await whyNotRun(ownerUserId, agentId);
    if (refused) {
      await routineStore.finishRun(routineRunId, "skipped", refused);
      return;
    }
    /*
     * F03：没有模型可调（部署没有密钥，员工也没绑带密钥的模型），这一轮注定在运行里失败。在问额度、开卡之前
     * 跳过：不扣这个月的任务。`skipped` 而不是 `failed`，同额度用完：例行任务本身没坏，接上模型就照常跑，
     * 不该攒满十次被疲劳规则停掉。原因照样写进运行记录，也在对话里说一句。
     */
    const noModel = await options.modelNotConnected?.(agentId);
    if (noModel) {
      /*
       * 排期触发的上一次已经为同一个原因跳过、说过了，就只记运行记录，不在对话里每次触发都说一遍（F03 复核）。
       * 人点「立即运行」是在等一个回答，照样说。
       */
      const saidBefore = await routineStore
        .listRuns(ownerUserId, routineId, 5)
        .then((runs) => {
          const current = runs.find((run) => run.id === routineRunId);
          if (current?.source === "run_now") return false;
          const previous = runs.find((run) => run.id !== routineRunId);
          return (
            previous?.status === "skipped" && previous.error === noModel.message
          );
        })
        .catch(() => false);
      await routineStore.finishRun(routineRunId, "skipped", noModel.message);
      if (!saidBefore) await say(noModel.message);
      return;
    }
    /*
     * The ceiling is asked before the turn, exactly as a person's turn asks it (ticket 022): the
     * fifty-first conversation does not happen at all. Refused, the firing is `skipped` and not
     * `failed` — over quota is not a broken integration, and reading it as a failure would let a rich
     * month switch a good routine off under the fatigue rule.
     */
    try {
      // One whose card is open is in the month's count already.
      if (!taken.card)
        await quota?.assertCapacity(ownerUserId, "tasksPerMonth");
    } catch (error) {
      if (error instanceof QuotaExceeded) {
        await routineStore.finishRun(routineRunId, "skipped", error.message);
        await say(error.message);
        return;
      }
      throw error;
    }

    /** The conversation is in use. The firing waits, unless it has waited longer than anything should. */
    const inUse = async (): Promise<WaitingFiring | undefined> => {
      if (Date.now() - waitingSince < WAIT_AT_MOST_MS)
        return {
          routineRunId,
          routineId,
          tenantId: context.tenantId,
          threadId: channel.threadId,
          source: context.source,
          carded: taken.card !== undefined,
        };
      await routineStore.finishRun(routineRunId, "skipped", NEVER_FREE_REASON);
      // Opened only if it got as far as starting once; a card that is not there matches nothing.
      await board
        ?.finished({
          tenantId: context.tenantId,
          runRef: routineRunId,
          failed: true,
        })
        .catch(() => undefined);
      await say(NEVER_FREE_REASON);
    };
    // The turn's run id, minted here because the conversation is held for that turn and no other.
    const turnRunId = crypto.randomUUID();
    try {
      taken.held = await options.conversation?.hold({
        threadId: channel.threadId,
        runId: turnRunId,
        agentId,
      });
    } catch (error) {
      if (conversationBusy(error)) return inUse();
      throw error;
    }

    /*
     * A card opened before the work starts, keyed by this firing's own id.
     *
     * The run row stays the ledger: a board that cannot be written is logged and the turn goes ahead,
     * because the person asked for the job, not for the card. `finished` matches on the same run ref,
     * so a card that was never opened leaves that update matching nothing rather than mis-filing
     * somebody else's row. Opened and closed in the tenant read off the routine (`context.tenantId`),
     * the one this whole firing runs in, never one inferred from who owns it.
     */
    let carded = false;
    if (board) {
      try {
        await board.opened({
          tenantId: context.tenantId,
          title: instruction,
          executorAgentId: agentId,
          source: "routine",
          triggerSource: "routine",
          channelRef: channelId,
          runRef: routineRunId,
          deviceId:
            (await deviceIdOf?.(agentId, routineRunId, channelId)) ?? null,
        });
        carded = true;
        taken.card = "now";
      } catch (error) {
        if (quota) {
          await routineStore.finishRun(
            routineRunId,
            error instanceof QuotaExceeded ? "skipped" : "failed",
            reasonOf(error),
          );
          await say(reasonOf(error));
          return;
        }
        console.error(
          JSON.stringify({
            type: "routine-board-open-failed",
            routineId,
            routineRunId,
            reason: reasonOf(error),
          }),
        );
      }
    }
    /*
     * The conversation shown as working while the firing runs, and told it is over once the run
     * row has its outcome. The run row is what the conversation reads "a routine is running" from
     * (see channels/working.ts), so the signal that ends it comes after `finishRun`, not after the
     * turn. Best-effort both ways: a firing is not worth failing over a dot.
     */
    await channelStore.signalBusy(channel.threadId, true).catch(() => {});
    try {
      return await fire(channel.threadId);
    } finally {
      await channelStore.signalBusy(channel.threadId, false).catch(() => {});
    }

    async function fire(threadId: string): Promise<WaitingFiring | undefined> {
      let replyText: string;
      let produced: Pick<
        Awaited<ReturnType<TurnRunner>>,
        "components" | "attachments" | "stopped"
      > = {};
      try {
        const turn = () =>
          runTurn({
            ownerUserId,
            routineId,
            agentId,
            threadId,
            instruction,
            runId: turnRunId,
            // The card's key, so the model this turn ran on is read back onto the card.
            runRef: routineRunId,
            // The card opened above is this firing's record; the runner files nothing. When that write
            // failed, the runner's own card is the only mark the month's work leaves.
            cardOwnedByCaller: carded,
          });
        ({ replyText, ...produced } = await (signIn
          ? withWorkSignIn(ownerUserId, accepted(signIn), turn)
          : turn()));
        // Stopped half-way by its person: what it had said is not this firing's result.
        if (produced.stopped) throw new Error(RUN_ENDED_EARLY);
      } catch (error) {
        // Its owner's account was disabled while it ran, back already or not.
        const voided = await accessRevokedOf?.(ownerUserId).catch(() => false);
        if (error instanceof HeadlessToolSuspension && !voided) {
          await routineStore.finishRun(
            routineRunId,
            "waiting",
            error.message,
            error.waiting,
          );
          /*
           * The card is closed here and nothing new is filed under the approval column: a headless
           * suspension waits on a durable request id, and the run row carries the real waiting state.
           *
           * A card the round already parked on an approval it opened stays in 需要操作 (`finished` keeps a
           * card whose pending approval is still undecided), so the decision finds it and the carried-on
           * turn finishes it (审计 F04). Otherwise it goes to the review lane.
           */
          if (carded && board) {
            await board
              .finished({ tenantId: context.tenantId, runRef: routineRunId })
              .catch((boardError) =>
                console.error(
                  JSON.stringify({
                    type: "routine-board-close-failed",
                    routineId,
                    routineRunId,
                    reason: reasonOf(boardError),
                  }),
                ),
              );
          }
          await say(error.message);
          return;
        }
        // Void, whatever it had stopped for, and nothing for the fatigue rule.
        if (voided) {
          await routineStore.finishRun(
            routineRunId,
            "skipped",
            voidedAt(error) === "begun"
              ? await voidedWhy(ownerUserId, routineRunId)
              : VOIDED_REASON,
          );
          if (carded && board)
            await board
              .finished({
                tenantId: context.tenantId,
                runRef: routineRunId,
                failed: true,
                voided: voidedAt(error),
              })
              .catch((boardError) =>
                console.error(
                  JSON.stringify({
                    type: "routine-board-close-failed",
                    routineId,
                    routineRunId,
                    reason: reasonOf(boardError),
                  }),
                ),
              );
          return;
        }
        // The person wrote in the conversation as this was about to start: theirs goes first.
        if (conversationBusy(error)) return inUse();
        const reason = reasonOf(error);
        await routineStore.finishRun(routineRunId, "failed", reason);

        /*
         * THE FATIGUE RULE, read after the failure is recorded — the count has to include this
         * firing, or the tenth failure in a row reads as the ninth and the routine keeps going.
         *
         * Read before the card is closed, because the card is where the breaker is shown (spec C3): the
         * tenth failure's card closes failed carrying `circuit_breaker`, which is what the board draws as
         * 已熔断·已自动停用. Its own try/catch, around the read and the switching-off: all of it happens
         * after `finishRun`, and nothing in it is allowed to throw its way out of a firing whose failure
         * is already on the row — nor to keep the card from closing.
         */
        let failures: number | null = null;
        let switchedOff = false;
        try {
          failures = await routineStore.consecutiveFailures(routineId);
          if (failures >= FATIGUE_LIMIT) {
            // A dead integration should not burn model spend for ever.
            await routineStore.setEnabled(ownerUserId, routineId, false, {
              byItself: true,
            });
            switchedOff = true;
          }
        } catch (fatigueError) {
          console.error(
            JSON.stringify({
              type: "routine-fatigue-rule-failed",
              routineId,
              routineRunId,
              reason: reasonOf(fatigueError),
            }),
          );
        }

        if (carded && board) {
          /*
           * The breaker rides the card only once the routine really is off: the badge says 已自动停用,
           * and a switch-off that failed must not be drawn as one that happened. A discriminated `kind`,
           * so a later deliverable ref (`{ kind: "deliverable", ... }`) can share the column.
           */
          const breaker: CircuitBreakerRef | null =
            switchedOff && failures !== null
              ? { kind: "circuit_breaker", failures, routineId }
              : null;
          await board
            .finished({
              tenantId: context.tenantId,
              runRef: routineRunId,
              failed: true,
              ...(breaker ? { deliverableRef: breaker } : {}),
            })
            .catch((boardError) =>
              console.error(
                JSON.stringify({
                  type: "routine-board-close-failed",
                  routineId,
                  routineRunId,
                  reason: reasonOf(boardError),
                }),
              ),
            );
        }

        if (failures === 1) {
          // Only the first failure after a success. A routine that fails every night at three has
          // one line in the channel, not one line a night for a month.
          await say(`This routine failed: ${shorten(reason)}`);
        } else if (switchedOff) {
          // Said out loud, because a routine that goes quiet without explaining itself is worse than
          // one that fails.
          await say(SWITCHED_OFF);
        }
        // In between, nothing is said. The run rows carry it, and the routines page reads them.
        return;
      }

      /*
       * The reply, then the outcome. `say` cannot throw, and `finishRun` is finish-once, so neither
       * order can lose the run row — this one is the browser's order: what was said lands in the
       * channel, and then the firing is closed.
       */
      // Empty when it ended by handing its card in: that is on the card, not a line to say.
      if (replyText) await say(replyText);
      await routineStore.finishRun(routineRunId, "succeeded");
      if (carded && board) {
        await board
          .finished({
            tenantId: context.tenantId,
            runRef: routineRunId,
            // What the firing drew or handed over, for the person who opens 查收结果 (spec A9).
            deliverableRef: deliverableRefOf(produced),
            // Its owner's account was disabled and is back since it answered: the card says void, and so
            // does the run.
            onlyUnsettled: true,
          })
          .catch((boardError) =>
            console.error(
              JSON.stringify({
                type: "routine-board-close-failed",
                routineId,
                routineRunId,
                reason: reasonOf(boardError),
              }),
            ),
          );
      }
    }
  }

  /**
   * The card of a firing that will not start after all, opened before it was sent back to wait. Void, when
   * its owner's account was disabled meanwhile: it says so then, and is not counted.
   */
  async function closeUnstarted(
    firing: Pick<WaitingFiring, "routineRunId" | "tenantId">,
  ): Promise<void> {
    await runAsTenant(firing.tenantId, async () =>
      board?.finished({
        tenantId: firing.tenantId,
        runRef: firing.routineRunId,
        failed: true,
        onlyUnsettled: true,
        ...((await accessRevokedOf?.(firing.tenantId).catch(() => false))
          ? { voided: "not begun" as const }
          : {}),
      }),
    );
  }

  return {
    async attempt(firing, waitingSince) {
      const taken: Try = firing.carded ? { card: "before" } : {};
      let waits: WaitingFiring | undefined;
      try {
        waits = await runOnce(firing.routineRunId, waitingSince, taken);
      } catch (error) {
        // Nothing of it ran yet, and it is handed out once: a dropped connection is not its end.
        if (taken.held || Date.now() - waitingSince >= WAIT_AT_MOST_MS)
          throw error;
        console.error(
          JSON.stringify({
            type: "routine-waiting-try-failed",
            routineRunId: firing.routineRunId,
            reason: reasonOf(error),
          }),
        );
        return { carded: firing.carded };
      }
      if (!waits && taken.card === "before") await closeUnstarted(firing);
      return waits;
    },
    async run(routineRunId) {
      /*
       * `run` never throws. Every outcome a routine can have — a gone channel, a refused model, a
       * routine deleted underneath the firing — is recorded on the run row above rather than raised
       * at whoever is draining the queue. This backstop is for the ones that are not outcomes at
       * all, a store that cannot be reached being the honest example: said out loud, because the
       * alternative is a firing that vanishes without a line anywhere.
       */
      try {
        const waits = await untilRecorded(() => runOnce(routineRunId));
        if (waits && (await options.conversation?.keep(waits)) === false) {
          await runAsTenant(waits.tenantId, () =>
            routineStore.finishRun(
              routineRunId,
              "skipped",
              STILL_WAITING_REASON,
            ),
          );
          if (waits.carded) await closeUnstarted(waits);
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "routine-run-crashed",
            routineRunId,
            reason: reasonOf(error),
          }),
        );
      }
    },
  };
}
