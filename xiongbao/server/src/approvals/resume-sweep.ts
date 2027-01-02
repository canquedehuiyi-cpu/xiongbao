import { randomUUID } from "node:crypto";
import { isOwnersMachineTool } from "@xiongbao/shared/local-tools";
import { RUN_ENDED_EARLY, replyShown } from "@xiongbao/shared/run-stop";
import {
  HeadlessToolSuspension,
  type HeadlessWaiting,
} from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { headlessTurnRefusal } from "../admin/controls";
import { ownerTenantOfBot } from "../agents/bot-owner";
import type { AgentActor } from "../agents/profile-types";
import { type AuditInitiator, carriedOnBy, goesOn } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import { type GroupConversations, groupApprovalStop } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import {
  NOBODY_CAME,
  stepAtComputer,
  waitsAtComputer,
} from "../computer/nobody-came";
import type { Database } from "../db/client";
import {
  approvalRequests,
  groupBotThreads,
  groupMessages,
  intelligenceChannelMappings,
  responsibilities,
  responsibilityRuns,
  routineRuns,
  workItems,
} from "../db/schema";
import type { DeliveryScope } from "../delivery/types";
import { CALLED_OFF_REASONS, runCalledOff } from "../pipeline/parked";
import { APPROVAL_RESUME_GATED_REASON } from "../recovery/abandoned-work";
import { endAnsweredRun } from "../responsibilities/account-cut";
import type { ResponsibilityStore } from "../responsibilities/types";
import type { TaskProjector } from "../tasks/projector";
import {
  accessLost,
  accessReturnedAt,
  isAccessRevoked,
} from "../tenant/access";
import {
  assertPersonTenant,
  runAsClaimedTenant,
  runAsTenant,
  TenantContextError,
} from "../tenant/context";
import { stoppedInQueue, withQueuedSignIn } from "../tenant/sign-in-frame";
import { reasonsOfWork, reasonWithOthers } from "../tenant/void-actions";
import {
  dispatchWaitsNoMore,
  endGroupWaiting,
  voidAfterAction,
} from "../tenant/void-records";
import {
  APPROVAL_ACCESS_REVOKED,
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
} from "../tenant/voided";
import { workingFrom } from "../tenant/working-since";
import {
  arrangementOf,
  calledOff,
  handedOnSince,
  leftWhereAsked,
  movedOff,
  removedSince,
} from "../threads/called-off";
import { ASK_AGAIN_MS, conversationBusy } from "../threads/one-at-a-time";
import { untilRecorded } from "../threads/stopped-runs";
import { holdWhileWorking } from "../work/loop";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../work/queue";
import {
  ACTION_CUT_REASONS,
  AccountCutError,
  forEveryone,
  STARTED_TURN_CUT_REASONS,
} from "../xiongbao-account/sign-in";
import {
  type ActionBecame,
  actionBecame,
  takenBackSince,
  turnTakenBack,
} from "./action-became";
import { arrangedWithOwn } from "./arranged-by";
import { claimInLine, linesOf, putInLine } from "./lines";
import {
  ApprovalRecoveryBlockedError,
  type ApprovalResumeDependencies,
  type ApprovalService,
} from "./service";
import { type ApprovalAction, ApprovalRefusedError } from "./types";

/** What the person reads on the run that waited on such an action. */
export const WAITING_ACCESS_REVOKED =
  "这个账号的访问权限已被收回，没有接着做。";

/** The conversation cannot be told now: the decision is put back, to say it later. */
class SayLaterError extends Error {
  override readonly name = "SayLaterError";
  constructor(
    reason: string,
    readonly delayMs: number,
  ) {
    super(reason);
  }
}
const midRun = () => new SayLaterError("The conversation is mid-run.", 10_000);
/**
 * Nothing is written for somebody who is out. The restore makes it due (`tenant/void-waiting.ts`), so
 * this is only how often it is looked at until then.
 */
class PersonOutError extends SayLaterError {
  constructor() {
    super("The person's access is gone.", 60 * 60_000);
  }
}

/**
 * What a one-to-one conversation is told when the turn an approval carried on started and then failed.
 * The decision was made, allowed or declined, and what the turn did before it failed stays done; it is
 * not run again, so the person is told to ask for the rest.
 */
export const CONTINUATION_FAILED = "这一轮没能做完。发一条消息，让它接着做。";

/**
 * How many decisions, and how many answers to a Bot's question (`person-response-sweep.ts`), one
 * server process carries on at the same time. A carried-on turn can take 25 minutes, and with one
 * worker everybody else's waited behind it, long enough for a desktop action they allowed to be too
 * old to run. One conversation, and one person's computer, still get one at a time, in the order the
 * person decided or answered (`lines.ts`), however many workers and replicas there are.
 */
export const RESUME_WORKERS = 8;

/** How long a claimed decision is held without a word; renewed while it is being carried out. */
const APPROVAL_LEASE_MS = 15 * 60_000;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * A crew's pipeline, as the resume loop reaches it: the action step parked on an approval (WF7), and
 * the step whose coworker stopped to ask (ticket 021, spec I3). See pipeline/store.ts.
 */
export type ResumablePipeline = {
  actionHoldingApproval(input: {
    approvalId: string;
  }): Promise<{ runId: string; tenantId: string } | null | undefined>;
  resumeAction(input: {
    tenantId: string;
    runId: string;
    approvalId: string;
    /** false: the action is carried out, and the rest of the plan is left to {@link advance}. */
    drive?: boolean;
  }): Promise<unknown>;
  runHoldingApproval(input: {
    approvalId: string;
  }): Promise<
    { runId: string; tenantId: string; flowId?: string } | null | undefined
  >;
  resume(input: {
    tenantId: string;
    runId: string;
    /** What the resumed turn answered; absent with `error` when it started and failed. */
    output?: string;
    error?: string;
    /** false: the answer is recorded, and the rest of the plan is left to {@link advance}. */
    drive?: boolean;
  }): Promise<{ status: string }>;
  /** The step done in this conversation waits on this approval: its resumed turn stopped to ask again. */
  waitOnNext(input: {
    tenantId: string;
    runId: string;
    threadId: string;
    approvalId: string;
  }): Promise<unknown>;
  advance(input: { tenantId: string; runId: string }): Promise<unknown>;
};

/**
 * Whether it is done on a computer of the person's, so that what they say about those is about it as well. With
 * employees working on the deployment's computer (`workspace`), only some of their tools reach the person's.
 */
function onTheirComputer(
  { toolRef, continuation }: ApprovalAction,
  machine: "device" | "workspace" = "device",
): boolean {
  if (toolRef.startsWith("acp/")) return true;
  // `approvalAction` strips `subject`, so real `host/` folder tools are told apart from a custom MCP
  // connector named `host` (`mcp__host__*`) by `continuation.toolName` (`execute.ts`).
  if (toolRef.startsWith("host/"))
    return continuation?.toolName.startsWith("host_") === true;
  return machine === "device"
    ? toolRef.startsWith("computer_")
    : isOwnersMachineTool(toolRef);
}

/** The computer of theirs it was approved for, where the approval names it (`onMachine` in computer/gateway.ts). */
function approvedFor({ machine, target }: ApprovalAction): string | undefined {
  if (machine) return machine;
  // As an older server wrote it down.
  const named = (target as { machine?: unknown } | null | undefined)?.machine;
  return typeof named === "string" ? named : undefined;
}

/**
 * Whose computer a step is for: a colleague may use an employee that works on its owner's. A folder is on the
 * asker's own.
 */
async function whoseComputer(
  database: Database,
  { actorId, botId, toolRef }: ApprovalAction,
): Promise<string> {
  if (toolRef.startsWith("host/")) return actorId;
  return (await ownerTenantOfBot(database, botId)) ?? actorId;
}

/**
 * Why what they approved no longer counts, where the computer it was for, `whose`, was removed since then, or was
 * another account's in between, however it is connected now. A colleague is not told what became of it.
 */
async function computerChanged(
  database: Database,
  action: ApprovalAction,
  whose: string,
  since: Date,
): Promise<string | undefined> {
  const machine = approvedFor(action);
  const [removed, handed] = await runAsTenant(whose, async () => [
    await removedSince(database, whose, machine, since),
    await handedOnSince(database, whose, machine, since),
  ]);
  if (!removed && !handed) return undefined;
  if (whose !== action.actorId)
    return machine
      ? "批准以后，这位员工用的电脑变过，这个批准不再算数。"
      : "批准以后，这位员工能用的电脑变过，不能确定是不是批准时用的那台，这个批准不再算数。";
  if (machine)
    return removed
      ? "批准以后，本人移除了批准时用的那台电脑，这个批准不再算数。"
      : "批准以后，批准时用的那台电脑重新配对过，这个批准不再算数。";
  return `批准以后，本人${removed ? "移除过电脑" : "的电脑重新配对过"}，不能确定是不是批准时用的那台，这个批准不再算数。`;
}

/**
 * One pass of the approval resume loop: claim a decided approval, carry it out, and pick the waiting
 * turn back up — a responsibility run, a group conversation or a routine run — then tell the channel.
 *
 * Moved out of index.ts verbatim. `notify` is taken as a function because index.ts assigns delivery
 * after this loop is created: the loop reads it when it runs, never when it is built.
 *
 * WHOSE DECISION THIS IS comes from the row the queue handed out, never from the payload (G01). The
 * route the person decided through offered it inside their own frame, so the database stamped their
 * tenant on it; the payload's owner may only agree. A row stamped as nobody's, or naming somebody
 * else, is ended here and never runs. Everything the item does runs in that tenant's frame.
 *
 * This product's additions, each optional: a crew's step parked on the approval is carried on by the
 * pipeline (`pipeline`), and an automation firing that stopped for it is settled (`automations`).
 */
export function createApprovalResumeTick(deps: {
  approvalQueue: WorkQueue;
  /** This process, as the queue names it; each claim adds an id of its own. */
  approvalOwner: string;
  /** Only for tests. */
  leaseMs?: number;
  /** Where the employees' computer tools work: on their owner's own computer, or on the deployment's. */
  machine?: "device" | "workspace";
  approvalService: ApprovalService;
  executeApprovedAction: ApprovalResumeDependencies["execute"];
  database: Database;
  responsibilityStore: ResponsibilityStore;
  groupConversations: Pick<GroupConversations, "continueWaiting"> &
    Partial<Pick<GroupConversations, "endWaiting" | "announceTranscript">>;
  /**
   * Says one line in a Bot's own conversation, for a decision that is not gone on with. False: the
   * conversation is mid-run, and it is said later.
   */
  say?: (input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }) => Promise<unknown>;
  /**
   * Says what a colleague's turn came to where its work was asked for: the thread it ran in belongs to no
   * conversation (`agents/handoff-home.ts`). Nothing for any other turn.
   */
  tellAsker?: (input: {
    action: ApprovalAction;
    key: string;
    text: string;
  }) => Promise<void>;
  approvalContinuationRunner: TurnRunner;
  channelStore: ChannelStore;
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  notify: (
    scope: DeliveryScope,
    input: { id: string; text: string; kind: "reply"; turn?: string },
  ) => Promise<void>;
  /**
   * Resolves once the thread's stored history holds a carried-on turn's reply, or gives up.
   *
   * The conversation reads its history again when the channel says the Bot replied, and the
   * platform's read of a thread can trail the run that wrote it. Told first, the browser read the
   * reply half written ("...shared with") and kept that half, because a message it already holds is
   * never read twice. So the channel is told, and the request finished, only once the reply is there
   * to read. Absent, the channel is told at once.
   */
  transcriptHolds?: (input: {
    ownerUserId: string;
    threadId: string;
    replyText: string;
  }) => Promise<void>;
  /** A crew's pipeline, carried on when one of its steps was waiting on this decision. */
  pipeline?: ResumablePipeline;
  /**
   * A decision that was being saved as its person's 熊宝 account was cut goes back to them
   * (`reopenStoppedApproval`). Answers whether it did: one already carried out does not.
   */
  reopen?: (approval: { id: string; ownerUserId: string }) => Promise<boolean>;
  /** The board, whose card of work that was called off is closed here: no turn is there to. */
  board?: Pick<TaskProjector, "finished">;
  /** An automation firing that stopped for this approval (D06), settled once the turn continued. */
  automations?: {
    /** With `failure`, the carried-on turn started and failed: the firing fails with it. */
    settleWaitingFiring(firingId: string, failure?: string): Promise<unknown>;
  };
}): () => Promise<void> {
  const {
    approvalQueue,
    approvalService,
    database,
    responsibilityStore,
    groupConversations,
    approvalContinuationRunner,
    channelStore,
    actorFor,
    pipeline,
  } = deps;

  /**
   * A pipeline run looked up as `platform` names any person's run, so it is only acted on when its
   * tenant is this approval's owner (G01-E R10, R14); anything else is left parked and logged.
   */
  const ownedBy = (
    parked: { runId: string; tenantId: string },
    ownerUserId: string,
    type: string,
    approvalId: string,
  ): string | undefined => {
    try {
      return assertPersonTenant(parked.tenantId, ownerUserId);
    } catch (error) {
      if (!(error instanceof TenantContextError)) throw error;
      console.warn(JSON.stringify({ type, approvalId, runId: parked.runId }));
      return undefined;
    }
  };

  const leaseMs = deps.leaseMs ?? APPROVAL_LEASE_MS;

  /** One decision, if one is due. True when it was put back with its line, and the next may be. */
  const carryOne = async (): Promise<boolean> => {
    let putBack = false;
    // An owner per claim: workers share this process, and one whose hold lapsed must not be able to
    // finish or release what another has claimed since.
    const approvalOwner = `${deps.approvalOwner}:${randomUUID()}`;
    let release: (() => void) | undefined;
    // The rest of a plan, driven once this decision is off the queue: it can run for hours, and neither
    // the decision's lines (the person's computer, for one) nor its worker are anything it needs.
    let planGoesOn: (() => Promise<unknown>) | undefined;
    const driveOn = (tenantId: string, runId: string) => {
      planGoesOn = () =>
        runAsTenant(tenantId, async () =>
          pipeline?.advance({ tenantId, runId }),
        );
    };
    try {
      const [item] = await approvalQueue.claim({
        ...claimInLine("approval.resume"),
        owner: approvalOwner,
        leaseMs,
        limit: 1,
      });
      if (!item) return putBack;
      release = holdWhileWorking(approvalQueue, {
        kind: item.kind,
        key: item.key,
        owner: approvalOwner,
        leaseMs,
      });
      const claimed = await runAsClaimedTenant(
        item,
        item.payload.ownerUserId,
        async (tenantId) => {
          /*
           * The turn that goes on after the decision is the work's that asked, so it goes on where that
           * work does. The decision itself is not: how its person was signed in was not written down, so
           * what it allows is carried out as nobody's, and an action still waiting for their computer
           * when the 熊宝 account is cut is void like any other.
           */
          const asDecided = <T>(work: () => T): T =>
            withQueuedSignIn(item, tenantId, work);
          const executeApprovedAction: typeof deps.executeApprovedAction = (
            action,
          ) => asDecided(() => deps.executeApprovedAction(action));
          // Set once the item is understood, so its last failed try can still tell the Bot.
          let abandon: ((reason: string) => Promise<void>) | undefined;
          let abandoning = false;
          try {
            const input = z
              .object({
                ownerUserId: z.string().min(1),
                approvalId: z.string().min(1),
              })
              .parse(item.payload);
            // Not with the whole account disabled, or having been since: that voids it (`refusal` below).
            if (
              deps.reopen &&
              (await asDecided(() => stoppedInQueue(tenantId))) &&
              !(await accessLost(database, tenantId)) &&
              (await deps.reopen({
                id: input.approvalId,
                ownerUserId: tenantId,
              }))
            )
              return;
            if (item.payload.threadId === undefined) {
              const [asked] = await database
                .select({ action: approvalRequests.action })
                .from(approvalRequests)
                .where(
                  and(
                    eq(approvalRequests.id, input.approvalId),
                    eq(approvalRequests.ownerUserId, input.ownerUserId),
                  ),
                )
                .limit(1);
              putBack = await putInLine(
                approvalQueue,
                item,
                approvalOwner,
                asked && linesOf(input.ownerUserId, asked.action),
              );
              if (putBack) return;
            }
            /*
             * WF7: an action step of a crew run parked on this approval is carried on by the
             * pipeline itself, which calls the tool again with the identity it asked with, so the
             * gate consumes the decision once (or refuses it). It has no conversation to resume.
             */
            const parkedAction = await pipeline?.actionHoldingApproval({
              approvalId: input.approvalId,
            });
            const actionTenant = parkedAction
              ? ownedBy(
                  parkedAction,
                  input.ownerUserId,
                  "parked-action-owner-mismatch",
                  input.approvalId,
                )
              : undefined;
            if (pipeline && parkedAction && actionTenant) {
              const resumed = await runAsTenant(actionTenant, () =>
                pipeline.resumeAction({
                  tenantId: actionTenant,
                  runId: parkedAction.runId,
                  approvalId: input.approvalId,
                  drive: false,
                }),
              );
              if (resumed) {
                driveOn(actionTenant, parkedAction.runId);
                if (
                  !(await approvalQueue.finish({
                    kind: item.kind,
                    key: item.key,
                    owner: approvalOwner,
                  }))
                )
                  throw new Error(
                    "The approval work lease was lost before completion.",
                  );
                return;
              }
            }
            /** The crew's run with a step parked on this approval, if there is one and it is this owner's. */
            const crewParkedOn = async (approvalId: string) => {
              const parked = await pipeline?.runHoldingApproval({ approvalId });
              const tenantId = parked
                ? ownedBy(
                    parked,
                    input.ownerUserId,
                    "parked-crew-owner-mismatch",
                    approvalId,
                  )
                : undefined;
              return pipeline && parked && tenantId
                ? {
                    pipeline,
                    tenantId,
                    runId: parked.runId,
                    flowId: parked.flowId,
                  }
                : undefined;
            };
            /**
             * A crew's step parked on this approval gets its answer, or why there is none, in its owner's
             * frame; what follows in its plan is left for after this decision. `stoppedAt`: its turn, carried
             * on, stopped for its person at the computer, and the step does as when a turn first stops there
             * (`pipeline/turn-channel.ts`).
             */
            const answerCrew = async (
              approvalId: string,
              said:
                | { output: string }
                | { error: string }
                | { stoppedAt: Record<string, unknown> },
            ): Promise<void> => {
              const crew = await crewParkedOn(approvalId);
              if (!crew) return;
              const { tenantId, runId } = crew;
              const waited =
                "stoppedAt" in said
                  ? stepAtComputer(said.stoppedAt, Boolean(crew.flowId))
                  : undefined;
              // The runner leaves its card open and says beside it whether the Bot comes back to it.
              if (waited && !waited.fails) return;
              const answer =
                "stoppedAt" in said ? { error: NOBODY_CAME } : said;
              const resumed = await runAsTenant(tenantId, () =>
                crew.pipeline.resume({
                  tenantId,
                  runId,
                  ...answer,
                  drive: false,
                }),
              );
              if (resumed.status === "running") driveOn(tenantId, runId);
            };
            /** Its turn went on and stopped on another request: the step waits on that one from now on. */
            const crewWaitsOn = async (
              answered: string,
              next: { threadId: string; approvalId: string },
            ): Promise<void> => {
              const crew = await crewParkedOn(answered);
              if (!crew) return;
              const { tenantId, runId } = crew;
              await runAsTenant(tenantId, () =>
                crew.pipeline.waitOnNext({ tenantId, runId, ...next }),
              );
            };
            /** An automation firing that waits on this approval ends: succeeded, or failed for `undone`. */
            const settleFiring = async (
              initiator: AuditInitiator | undefined,
              undone?: string,
            ): Promise<void> => {
              const firing = firingOfInitiator(initiator);
              if (firing)
                await deps.automations?.settleWaitingFiring(
                  firing,
                  ...(undone === undefined ? [] : [undone]),
                );
            };
            /** The person's own conversation this thread is, where their channels are told. */
            const channelOf = async (threadId: string) => {
              const [mapped] = await database
                .select({ channelId: intelligenceChannelMappings.channelId })
                .from(intelligenceChannelMappings)
                .where(
                  and(
                    eq(intelligenceChannelMappings.userId, input.ownerUserId),
                    eq(intelligenceChannelMappings.threadId, threadId),
                  ),
                )
                .limit(1);
              return mapped;
            };
            /**
             * The decision's answer, carried on into the conversation that asked. `turn.started` is
             * set once the carried-on turn's run is under way, which is where repeating it would
             * repeat what its tools did (see `continue` below).
             */
            const carryOn = async (
              {
                continuation: snapshot,
                result,
                messageId,
                approvalId,
              }: Parameters<ApprovalResumeDependencies["continue"]>[0],
              turn: { started: boolean },
            ): Promise<void> => {
              const request = await approvalService.store.get(
                input.ownerUserId,
                approvalId,
              );
              // Said no to, or withdrawn, it goes on without the step: nobody asked for the rest.
              const resumed = goesOn(
                snapshot,
                request.decision &&
                  request.decision !== "deny" &&
                  request.decidedAt
                  ? { at: request.decidedAt.toISOString() }
                  : undefined,
              );
              const [waitingRun] = await database
                .select({
                  id: responsibilityRuns.id,
                  goal: responsibilities.status,
                })
                .from(responsibilityRuns)
                .innerJoin(
                  responsibilities,
                  eq(responsibilities.id, responsibilityRuns.responsibilityId),
                )
                .where(
                  and(
                    eq(responsibilityRuns.status, "waiting"),
                    sql`${responsibilityRuns.waiting}->>'approvalId' = ${approvalId}`,
                  ),
                )
                .limit(1);
              if (waitingRun && waitingRun.goal !== "active") {
                // A goal that is not on takes no answer: its run would wait for it for ever.
                const reason = turnTakenBack({ ...request, result }, "over");
                await tellStopped(request.action, reason);
                await endAnsweredRun(database, waitingRun.id, reason);
                await deps.board
                  ?.finished({
                    tenantId: input.ownerUserId,
                    runRef: waitingRun.id,
                    stopped: true,
                    keepFailed: true,
                  })
                  .catch((error) =>
                    console.error("task projection failed", error),
                  );
                return;
              }
              if (waitingRun) {
                await responsibilityStore.resumeWaiting(
                  input.ownerUserId,
                  waitingRun.id,
                  result,
                  resumed,
                  request.decidedAt?.toISOString(),
                );
                return;
              }
              /*
               * ASKING AGAIN IS WHERE THE TURN STOPS, NOT A FAILURE. A carried-on turn that reaches
               * another action needing the person opens its own request and stops on it, nothing
               * done, exactly as a run in the browser does. Thrown on from here, the resume loop
               * took it for a failure: it released this decision and carried the conversation on
               * again, from the same place, until its tries ran out, while the new request sat
               * pending where nobody was shown it. Now this decision is finished, the conversation
               * says what it waits on, and the new request carries it on when it is answered.
               */
              let waitingOn:
                | {
                    message: string;
                    waiting: HeadlessWaiting;
                    approvalId?: string;
                  }
                | undefined;
              let outcome: Awaited<
                ReturnType<GroupConversations["continueWaiting"]>
              >;
              // A failure once the turn started is not retried (see `continue`); before it, it is.
              let failedAfterStart: unknown;
              /**
               * The person's 熊宝 account was cut once the action was carried out: whoever waits on the
               * turn is told what became of the action, not just that the turn did not get through it.
               */
              const saidAtCut = async (error: unknown): Promise<unknown> => {
                if (
                  error instanceof HeadlessToolSuspension ||
                  // Somebody whose only account it is has nothing marked in the queue.
                  (!(error instanceof AccountCutError) &&
                    !(await stoppedInQueue(input.ownerUserId)))
                )
                  return error;
                const became = actionBecame({ ...request, result });
                return new AccountCutError(
                  (turn.started
                    ? STARTED_TURN_CUT_REASONS
                    : ACTION_CUT_REASONS)[became],
                );
              };
              try {
                // A group turn's approval also writes the resumed reply into the shared transcript.
                outcome = await groupConversations.continueWaiting(
                  approvalId,
                  // 群聊要接着记这一轮里交付卡的状态标记（`channels/group.ts` `continueWaiting`）。
                  (hooks) =>
                    approvalContinuationRunner({
                      onStarted: () => {
                        turn.started = true;
                      },
                      ...(hooks?.onCustom ? { onCustom: hooks.onCustom } : {}),
                      ...(hooks?.onToolCall
                        ? { onToolCall: hooks.onToolCall }
                        : {}),
                      ...(hooks?.onReasoning
                        ? { onReasoning: hooks.onReasoning }
                        : {}),
                      ownerUserId: input.ownerUserId,
                      routineId: "approval",
                      agentId: request.action.botId,
                      threadId: snapshot.threadId,
                      instruction: "",
                      initiator: carriedOnBy(snapshot.initiator, resumed),
                      continuation: { snapshot, result, messageId },
                    }).catch(async (error: unknown) => {
                      throw await saidAtCut(error);
                    }),
                  {
                    threadId: snapshot.threadId,
                    runRef: snapshot.cardRef ?? snapshot.runId,
                    ...(abandoning ? {} : { hasStarted: () => turn.started }),
                  },
                );
              } catch (error) {
                if (!(error instanceof HeadlessToolSuspension)) {
                  if (!turn.started) throw error;
                  failedAfterStart = error;
                  outcome = { replyText: "" };
                } else {
                  waitingOn = {
                    message: error.message,
                    waiting: error.waiting,
                    ...(typeof error.waiting.approvalId === "string"
                      ? { approvalId: error.waiting.approvalId }
                      : {}),
                  };
                  outcome = { replyText: "" };
                }
              }
              // Stopped as its person's account was disabled, it did not fail: it is void.
              if (
                (failedAfterStart !== undefined || outcome.stopped) &&
                (await accessLost(database, input.ownerUserId))
              ) {
                await endVoid(
                  request.action,
                  actionBecame({ ...request, result }),
                );
                if (failedAfterStart !== undefined) throw failedAfterStart;
                return;
              }
              if (outcome.stopped) {
                // If the owner left a shared group during async `shareGate`, `group.ts` could not
                // update `group_messages` under RLS and left `group_message_private` intact.
                await closeUnseenGroupWaiting(input.ownerUserId);
              }
              const failure =
                failedAfterStart === undefined
                  ? undefined
                  : messageOf(failedAfterStart);
              // For what waited on the turn: stopped half-way by its person, it did not finish either.
              const undone =
                failure ?? (outcome.stopped ? RUN_ENDED_EARLY : undefined);
              /*
               * ONE STEP FAILING NEVER STOPS THE NEXT. Once the turn started, the decision is not run
               * again (see `continue`), so a routine run, a firing or a crew step left waiting here is
               * left waiting for good: nothing sweeps a finished approval's waiters later. So each
               * step after the turn -- telling the conversation, telling Slack or the phone, settling
               * the crew step, the routine run and the firing -- is its own: one that fails (the Bot
               * taken out of the conversation, the conversation deleted, Slack down) is logged, and
               * the rest still happen. Before the turn started nothing ran, and a failure is thrown
               * on for the queue to retry.
               */
              const tell = async (
                step: string,
                body: () => Promise<unknown>,
              ) => {
                try {
                  await body();
                } catch (error) {
                  if (!turn.started) throw error;
                  console.error(
                    JSON.stringify({
                      type: "approval-continuation-step-failed",
                      approvalId,
                      step,
                      error: messageOf(error),
                      timestamp: new Date().toISOString(),
                    }),
                  );
                }
              };
              let source: { channelId: string } | undefined;
              await tell("conversation", async () => {
                source = await channelOf(snapshot.threadId);
              });
              const scope = (channelId: string) => ({
                ownerUserId: input.ownerUserId,
                channelId,
                agentId: request.action.botId,
                threadId: snapshot.threadId,
              });
              // The turn that asked, or the first of those carried on one after the other.
              const askedBy = snapshot.cardRef ?? snapshot.runId;
              const line = (text: string, id: string) => async () => {
                if (!source) return;
                await channelStore.recordActivity(
                  await actorFor(input.ownerUserId),
                  source.channelId,
                  { text, agentId: request.action.botId, at: new Date() },
                  { id },
                );
              };
              if (outcome.replyText) {
                const replyText = outcome.replyText;
                const shown = replyShown(outcome);
                await tell("reply", async () => {
                  await deps.transcriptHolds?.({
                    ownerUserId: input.ownerUserId,
                    threadId: snapshot.threadId,
                    replyText,
                  });
                  await line(shown, messageId)();
                });
                // A decision made in Slack, SMS or the phone gets its result back there too.
                await tell("notify", async () => {
                  if (source)
                    await deps.notify(scope(source.channelId), {
                      id: messageId,
                      text: shown,
                      kind: "reply",
                      turn: askedBy,
                    });
                });
              }
              // The conversation's last line says what it waits on, and its card is read with it.
              if (waitingOn)
                await tell(
                  "waiting",
                  line(waitingOn.message, `${messageId}:waiting`),
                );
              /*
               * A one-to-one conversation whose carried-on turn started and failed is told so, here
               * and where the decision was made. A group's row already says it failed
               * (`channels/group.ts` `continueWaiting`), and a group thread has no conversation of its
               * own here (`source` is not found), so this is never said twice.
               */
              if (failure !== undefined && source) {
                const failedLine = `${messageId}:failed`;
                const cut = failedAfterStart instanceof AccountCutError;
                const text = cut ? failure : CONTINUATION_FAILED;
                /*
                 * What became of the action is said in the conversation itself, as it is when the cut
                 * comes before the turn: the roster keeps one line, and the next message replaces it.
                 */
                let said: unknown;
                if (cut)
                  await tell("say", async () => {
                    said = await deps.say?.({
                      tenantId: input.ownerUserId,
                      agentId: request.action.botId,
                      threadId: snapshot.threadId,
                      id: failedLine,
                      text,
                    });
                  });
                if (!said) await tell("failed", line(text, failedLine));
                await tell("notify", async () => {
                  if (source)
                    await deps.notify(scope(source.channelId), {
                      id: failedLine,
                      text,
                      kind: "reply",
                      turn: askedBy,
                    });
                });
              }
              if (!source && !waitingOn) {
                /*
                 * What was done is on record in the colleague's own thread alone. Told only to have it go
                 * on, whoever asked would have all of it done again, so this says what became of the action.
                 */
                const text =
                  failure === undefined
                    ? outcome.replyText && replyShown(outcome)
                    : failedAfterStart instanceof AccountCutError
                      ? failure
                      : forEveryone(
                          STARTED_TURN_CUT_REASONS[
                            actionBecame({ ...request, result })
                          ],
                        );
                if (text)
                  await tell("asker", async () =>
                    deps.tellAsker?.({
                      action: request.action,
                      key: approvalId,
                      text,
                    }),
                  );
              }
              // A crew's step or a routine run waiting on this decision now waits on what its turn stopped
              // for: another request, or (the routine run) its person at the computer, whose answer looks
              // the run up by that wait.
              if (waitingOn) {
                const { approvalId: next, waiting, message } = waitingOn;
                if (next)
                  await tell("crew", () =>
                    crewWaitsOn(approvalId, {
                      threadId: snapshot.threadId,
                      approvalId: next,
                    }),
                  );
                if (next || waiting.waitId || waiting.signInRequestId)
                  await database
                    .update(routineRuns)
                    .set(
                      next
                        ? {
                            waiting: sql`jsonb_set(${routineRuns.waiting}, '{approvalId}', to_jsonb(${next}::text))`,
                          }
                        : { waiting, error: message },
                    )
                    .where(
                      and(
                        eq(routineRuns.status, "waiting"),
                        sql`${routineRuns.waiting}->>'approvalId' = ${approvalId}`,
                      ),
                    );
                // Its person at the computer, or a sign-in: the firing ends here, and so does a flow's step.
                if (!next && waitsAtComputer(waiting)) {
                  await tell("crew", () =>
                    answerCrew(approvalId, { stoppedAt: waiting }),
                  );
                  await tell("firing", () =>
                    settleFiring(snapshot.initiator, NOBODY_CAME),
                  );
                }
                return;
              }
              /*
               * A crew's step that stopped to ask is told the answer (ticket 021, spec I3).
               *
               * The person decided in the approvals region, which knows nothing about pipelines:
               * without this the coworker's resumed turn would finish inside its own thread while
               * the run it stopped in stayed `awaiting_action`. What that turn finally said IS the
               * step's output, so the sequence is handed the answer rather than asking again. A turn
               * that started and failed hands the step its failure instead, and the step fails.
               */
              await tell("crew", () =>
                answerCrew(
                  approvalId,
                  undone === undefined
                    ? { output: outcome.replyText }
                    : { error: undone },
                ),
              );
              // The routine run waiting on this decision ends as the turn did: succeeded, or failed.
              await tell("routine", async () => {
                await database
                  .update(routineRuns)
                  .set({
                    status: undone === undefined ? "succeeded" : "failed",
                    finishedAt: new Date(),
                    error: undone ?? null,
                    waiting: null,
                  })
                  .where(
                    and(
                      eq(routineRuns.status, "waiting"),
                      sql`${routineRuns.waiting}->>'approvalId' = ${approvalId}`,
                    ),
                  );
              });
              /*
               * An automation firing that stopped for this approval (D06) is settled the same
               * way, allowed or declined: the turn has now continued with the person's answer.
               * A turn that started and failed settles it as failed, with the routine's error.
               * Named by the snapshot's initiator and settled in this owner's frame, so another
               * person's firing id matches nothing.
               */
              await tell("firing", () =>
                settleFiring(snapshot.initiator, undone),
              );
              // Thrown on to `continue`, which logs it and finishes the request: not retried.
              if (failedAfterStart !== undefined) throw failedAfterStart;
            };
            /** Whether this was asked in a group, whose lines everybody in it reads. */
            const inGroupThread = (action: ApprovalAction): Promise<boolean> =>
              runAsTenant("platform", async () => {
                const [thread] = await database
                  .select({ channelId: groupBotThreads.channelId })
                  .from(groupBotThreads)
                  .where(eq(groupBotThreads.threadId, action.threadId))
                  .limit(1);
                if (thread) return true;
                // A Bot removed from a group drops its `group_bot_threads` row while its messages stay.
                const [message] = await database
                  .select({ id: groupMessages.id })
                  .from(groupMessages)
                  .where(eq(groupMessages.threadId, action.threadId))
                  .limit(1);
                return message !== undefined;
              });
            /*
             * A banned person's decision is closed without its turn, so what waited on it is closed
             * here, with the reason: nothing sweeps a finished approval's waiters later, and once the
             * ban is lifted they would still ask for an answer that was given. Before the request is
             * closed, so a failure here is retried with it, and closing one twice changes nothing.
             */
            /**
             * Ends the owner's own waiting group line when RLS hides the group after they left or were
             * put out, reusing this file's existing `endGroupWaiting` door (strictly scoped to
             * `owner_user_id + approvalId + status='waiting'`), then asks remaining members to re-read.
             */
            const closeUnseenGroupWaiting = async (userId: string) => {
              const channelIds = await runAsTenant("platform", () =>
                endGroupWaiting(database, userId, input.approvalId),
              );
              for (const channelId of channelIds)
                await groupConversations
                  .announceTranscript?.(channelId)
                  .catch(() => undefined);
            };
            const endWaiters = async (
              action: ApprovalAction,
              reason: string,
              groupReason = reason,
              options?: { closeCards?: boolean },
            ): Promise<{ inGroup: boolean; closed: boolean }> => {
              const { approvalId } = input;
              const ended = {
                status: "skipped" as const,
                error: reason,
                waiting: null,
                finishedAt: new Date(),
              };
              const closedGoals = await database
                .update(responsibilityRuns)
                .set(ended)
                .where(
                  and(
                    eq(responsibilityRuns.status, "waiting"),
                    sql`${responsibilityRuns.waiting}->>'approvalId' = ${approvalId}`,
                  ),
                )
                .returning({ id: responsibilityRuns.id });
              const closedRoutines = await database
                .update(routineRuns)
                .set(ended)
                .where(
                  and(
                    eq(routineRuns.status, "waiting"),
                    sql`${routineRuns.waiting}->>'approvalId' = ${approvalId}`,
                  ),
                )
                .returning({ id: routineRuns.id });
              const closed =
                (await groupConversations.endWaiting?.(
                  approvalId,
                  groupReason,
                )) === true;
              await answerCrew(approvalId, { error: reason });
              await settleFiring(action.continuation?.initiator, reason);
              if (options?.closeCards !== false) {
                const { continuation } = action;
                const refs = new Set<string>(
                  [
                    ...closedGoals.map(({ id }) => id),
                    ...closedRoutines.map(({ id }) => id),
                    firingOfInitiator(continuation?.initiator),
                    continuation?.cardRef,
                    continuation?.runId,
                  ].filter((ref): ref is string => Boolean(ref)),
                );
                for (const runRef of refs)
                  await deps.board
                    ?.finished({
                      tenantId: action.actorId,
                      runRef,
                      stopped: true,
                      onlyUnsettled: true,
                      keepFailed: true,
                    })
                    .catch((error) =>
                      console.error("task projection failed", error),
                    );
              }
              // Also where its line could not be ended: a person who is out has left the groups they
              // shared. A Bot's thread there is read by nobody but the Bot, for its next round.
              return {
                inGroup: closed || (await inGroupThread(action)),
                closed,
              };
            };
            /** What became of the action, said where it was asked for, of work that is not gone on with. */
            const tellStopped = async (
              action: ApprovalAction,
              text: string,
            ): Promise<void> => {
              const line = { id: `approval-cut-${input.approvalId}`, text };
              // A line that cannot be said does not keep the decision open.
              const untold = (error: unknown) =>
                console.error(
                  JSON.stringify({
                    type: "approval-cut-untold",
                    approvalId: input.approvalId,
                    error: messageOf(error),
                  }),
                );
              // Not the work it speaks about, which may start nothing any more: this begins now, and after
              // their return, which another clock than this machine's wrote down.
              const returned = await accessReturnedAt(database, action.actorId);
              const at = Math.max(Date.now(), (returned ?? 0) + 1);
              await workingFrom(action.actorId, at, async () => {
                const said = await deps
                  .say?.({
                    tenantId: action.actorId,
                    agentId: action.botId,
                    threadId: action.threadId,
                    ...line,
                  })
                  .catch(untold);
                if (said === false) throw midRun();
                // Decided in WeChat or on the phone: they read there what became of it.
                const told = async () => {
                  const source = await channelOf(action.threadId);
                  if (source)
                    await deps.notify(
                      {
                        ownerUserId: input.ownerUserId,
                        channelId: source.channelId,
                        agentId: action.botId,
                        threadId: action.threadId,
                      },
                      { ...line, kind: "reply" },
                    );
                };
                await told().catch(untold);
              });
            };
            /**
             * Its person's whole account was disabled since: whatever waited on the decision is void, and
             * says what became of the action, so that they do not have it done twice. The conversation is
             * told as well, once they are back.
             */
            let voidedAs: string | undefined;
            const endVoid = async (
              action: ApprovalAction,
              became: ActionBecame,
            ): Promise<void> => {
              const voided =
                became === "not_done"
                  ? undefined
                  : VOIDED_ACTION_REASONS[became];
              voidedAs = voided;
              const approval = { id: input.approvalId, action };
              // Before what waited is closed, which is how its card is found, and as void rather than failed.
              await voidAfterAction(
                database,
                input.ownerUserId,
                approval,
                await reasonWithOthers(
                  database,
                  input.ownerUserId,
                  approval,
                  voided ?? VOIDED_REASON,
                ),
                // Another action of the same work may have been done: what says so is not taken back.
                voided ? undefined : [VOIDED_REASON],
              );
              const { inGroup } = await endWaiters(
                action,
                voided ?? WAITING_ACCESS_REVOKED,
                GROUP_WAITING_ENDED,
                { closeCards: false },
              );
              if (!voided) {
                const { runId } = action.continuation ?? {};
                if (!runId) return;
                const did = await reasonsOfWork(database, input.ownerUserId, [
                  runId,
                ]);
                await runAsTenant("platform", () =>
                  dispatchWaitsNoMore(database, [runId], did),
                );
                return;
              }
              if (inGroup) {
                // Out of the group, they see none of its lines, and so could not end theirs above.
                await closeUnseenGroupWaiting(action.actorId);
                return;
              }
              if (await isAccessRevoked(database, action.actorId))
                throw new PersonOutError();
              await tellStopped(action, voided);
            };
            const resumeDependencies: ApprovalResumeDependencies = {
              // Asked before the action runs: with the person banned since they decided (spec J5), Use Bots
              // off, or the Bot's model off the allowlist, nothing is carried out and the refusal is final
              // rather than retried.
              refusal: async (action, became, decidedAt) => {
                if (await accessLost(database, action.actorId)) {
                  await endVoid(action, became);
                  return APPROVAL_ACCESS_REVOKED;
                }
                /*
                 * The crew's run that asked was called off by its person since: what they allow now is not
                 * done, and nothing goes on. Whoever it had handed the work to has a card of its own.
                 */
                const { continuation } = action;
                if (
                  await runCalledOff(
                    database,
                    action.actorId,
                    continuation?.initiator,
                  )
                ) {
                  const reason = CALLED_OFF_REASONS[became];
                  await endWaiters(action, reason);
                  return reason;
                }
                /*
                 * Decided before the person's 熊宝 account was cut and not gone on with since: denied, done
                 * by them, or carried out and not yet told. No turn may start to say so, so whatever
                 * waited on it is closed here and its conversation is told, with what became of the
                 * action: told only that the work was not finished, they would ask for all of it again.
                 */
                const cut = await stoppedInQueue(action.actorId);
                /*
                 * Taken back since they decided, in a way no turn hears of: the employee paused, the task
                 * cancelled or given to another, the crew's run aborted. The same: nothing more is done.
                 */
                const off =
                  cut || !decidedAt
                    ? undefined
                    : await runAsTenant(action.actorId, () =>
                        calledOff(
                          database,
                          action.actorId,
                          {
                            agentId: action.botId,
                            threadId: action.threadId,
                            runId: action.continuation?.runId,
                            turn: action.continuation?.initiator?.resumed?.turn,
                            noComputer: !onTheirComputer(action, deps.machine),
                            deviceId: approvedFor(action),
                            by: arrangementOf(action.continuation?.initiator),
                          },
                          decidedAt,
                          "approved",
                        ),
                      );
                /*
                 * Before `executeApprovedAction` runs, check in the owner's own frame whether a group
                 * turn's Bot was removed, the owner left the shared group (still visible via their
                 * `group_message_private` row), or the task card's channel is gone / soft-deleted.
                 */
                const groupStop =
                  cut || off
                    ? undefined
                    : await runAsTenant(action.actorId, () =>
                        groupApprovalStop(
                          database,
                          action.actorId,
                          input.approvalId,
                          action,
                        ),
                      );
                if (cut || off || groupStop) {
                  const why = off ?? groupStop?.why;
                  const reason = why
                    ? takenBackSince(became, why)
                    : ACTION_CUT_REASONS[became];
                  const { inGroup, closed } = await endWaiters(
                    action,
                    reason,
                    why && GROUP_WAITING_ENDED,
                  );
                  if ((inGroup || groupStop?.inGroup) && !closed)
                    await closeUnseenGroupWaiting(action.actorId);
                  if (!inGroup && !groupStop?.inGroup)
                    await tellStopped(action, reason);
                  return reason;
                }
                return headlessTurnRefusal({
                  ownerUserId: action.actorId,
                  agentId: action.botId,
                  threadId: action.threadId,
                });
              },
              validate: async (action, askedAt, decidedAt) => {
                const { actorId, threadId } = action;
                const machine = approvedFor(action);
                if (!machine && !onTheirComputer(action, deps.machine))
                  return approvalService.validateReentry(action, () =>
                    executeApprovedAction(action),
                  );
                // Somebody else's, whose employee they use, is not theirs to leave, nor to take off the list.
                const whose = await whoseComputer(database, action);
                const left =
                  whose === actorId && decidedAt
                    ? await runAsTenant(actorId, () =>
                        leftWhereAsked(
                          database,
                          actorId,
                          { threadId, deviceId: machine },
                          decidedAt,
                        ),
                      )
                    : undefined;
                if (left === "declined")
                  throw new ApprovalRefusedError(
                    "批准以后，本人选了先不连接电脑，这个批准不再算数。",
                  );
                /*
                 * Asked about one of their computers before they had its conversation go on with another: the
                 * one it names does nothing of that any more, whatever they answer. The Bot is told that
                 * it changed, and asks again where it is now. Which computer that is, is not asked here:
                 * the server may have started again since and know of no task's computer but this one.
                 */
                if (
                  whose === actorId &&
                  (machine
                    ? await runAsTenant(actorId, () =>
                        movedOff(
                          database,
                          actorId,
                          { threadId, deviceId: machine },
                          askedAt,
                        ),
                      )
                    : left)
                )
                  throw new ApprovalRefusedError(
                    "The approved action or resolved target has changed.",
                  );
                const changed =
                  decidedAt &&
                  (await computerChanged(database, action, whose, decidedAt));
                if (changed) throw new ApprovalRefusedError(changed);
                return approvalService.validateReentry(action, () =>
                  executeApprovedAction(action),
                );
              },
              execute: executeApprovedAction,
              /*
               * ONCE THE CARRIED-ON TURN HAS STARTED, NOTHING HERE RUNS IT AGAIN. Its tools ran as it
               * went (a file written, a card handed in, a message sent), and the queue's retry starts
               * the same continuation from the same place, doing all of it a second time: a turn that
               * ended by handing in its card handed it in again every ten seconds until its tries ran
               * out, while the request stayed `consumed` and the chat showed the action as running.
               * So once it started, whatever goes wrong after -- the turn failing, stopping, saying
               * nothing, or the bookkeeping after it -- ends this decision as it is: the request is
               * finished, and what the turn did stays done. Only a failure before the turn started,
               * when nothing ran, is thrown on for the queue to try again.
               *
               * Two ways it can still run again, both known limits, neither fixed here: this process
               * ending, or cut off from the database for the whole lease (15 minutes, renewed while
               * the turn runs), after the turn started, when another worker claims the item; and
               * `store.finish` failing after this returns, when the retry finds the answer saved and
               * carries the conversation on once more. Either needs a durable "started" mark on the
               * approval.
               */
              continue: async (answer) => {
                const turn = { started: false };
                try {
                  await untilRecorded(() => carryOn(answer, turn));
                } catch (error) {
                  // Kept to tell what became of it, which starts no turn.
                  if (!turn.started || error instanceof SayLaterError)
                    throw error;
                  console.error(
                    JSON.stringify({
                      type: "approval-continuation-ended",
                      approvalId: answer.approvalId,
                      error:
                        error instanceof Error ? error.message : String(error),
                      timestamp: new Date().toISOString(),
                    }),
                  );
                }
              },
            };
            abandon = (reason) => {
              abandoning = true;
              return approvalService.abandon(
                input.ownerUserId,
                input.approvalId,
                reason,
                resumeDependencies,
              );
            };
            await approvalService.resume(
              input.ownerUserId,
              input.approvalId,
              resumeDependencies,
            );
            if (
              !(await approvalQueue.finish({
                kind: item.kind,
                key: item.key,
                owner: approvalOwner,
                // The person's task reads here that nothing more comes of it (`tasks/state.ts`).
                ...(voidedAs ? { reason: voidedAs } : {}),
              }))
            )
              throw new Error(
                "The approval work lease was lost before completion.",
              );
          } catch (error) {
            /** Put back to be told what became of it, and nothing else: it holds no computer up. */
            const sayLater = async (later: SayLaterError) => {
              await approvalQueue.release({
                kind: item.kind,
                key: item.key,
                owner: approvalOwner,
                delayMs: later.delayMs,
                reason: later.message,
                uncounted: true,
                payload: { computer: null },
              });
              // Back in the meantime: the restore had made it due, and the release above put it off.
              if (
                later instanceof PersonOutError &&
                !(await isAccessRevoked(database, tenantId))
              )
                await database
                  .update(workItems)
                  .set({ runAt: sql`now()` })
                  .where(
                    and(
                      eq(workItems.kind, item.kind),
                      eq(workItems.key, item.key),
                      isNull(workItems.finishedAt),
                      isNull(workItems.claimedBy),
                    ),
                  );
            };
            if (error instanceof SayLaterError) {
              await sayLater(error);
              return;
            }
            const reason =
              error instanceof Error ? error.message : String(error);
            /*
             * Another turn has the conversation. What was allowed is done and its result saved; only the
             * turn that carries on from it waits, uncounted. It leaves its computer's line, so that it
             * holds up nobody else's work there; its turn may then run beside another conversation's.
             */
            const carriedOnLater = () =>
              approvalQueue.release({
                kind: item.kind,
                key: item.key,
                owner: approvalOwner,
                delayMs: ASK_AGAIN_MS,
                reason,
                uncounted: true,
                payload: { computer: null },
              });
            if (conversationBusy(error)) {
              await carriedOnLater();
              return;
            }
            // The queue will not hand this item out again, so the conversation hears now or never.
            if (abandon && item.attempts >= DEFAULT_MAX_ATTEMPTS) {
              try {
                await abandon(reason);
                await approvalQueue.finish({
                  kind: item.kind,
                  key: item.key,
                  owner: approvalOwner,
                });
                return;
              } catch (failure) {
                if (failure instanceof SayLaterError) {
                  await sayLater(failure);
                  return;
                }
                // Nor is the turn that asked over: its row would wait on this for good.
                if (conversationBusy(failure)) {
                  await carriedOnLater();
                  return;
                }
                console.error(
                  JSON.stringify({
                    type: "approval-abandon-error",
                    error:
                      failure instanceof Error
                        ? failure.message
                        : String(failure),
                    timestamp: new Date().toISOString(),
                  }),
                );
              }
            }
            await approvalQueue.release({
              kind: item.kind,
              key: item.key,
              owner: approvalOwner,
              delayMs: 10_000,
              reason,
            });
            throw error;
          }
        },
        (tenantId) =>
          arrangedWithOwn(database, tenantId, item.key).catch(
            async (error: unknown) => {
              // Nothing was started, so it is only put back: held, it would keep its lines for the lease.
              await approvalQueue.release({
                kind: item.kind,
                key: item.key,
                owner: approvalOwner,
                delayMs: 10_000,
                reason: messageOf(error),
                uncounted: true,
              });
              throw error;
            },
          ),
      );
      if (!claimed.ran) {
        await approvalQueue.finish({
          kind: item.kind,
          key: item.key,
          owner: approvalOwner,
        });
        /*
         * Ended, not retried: no frame would ever make this row a person's. Every path that decides
         * runs in the owner's frame (the app's routes, and OpenTag as the binding's tenant), so this
         * is a legacy or misfiled row, reported where an operator looks rather than run as whoever
         * its payload names.
         */
        console.error(
          JSON.stringify({
            type: "approval-resume-untrusted-tenant",
            key: item.key,
            reason: claimed.reason,
          }),
        );
      }
    } catch (error) {
      /*
       * Named, so an operator can tell this from a fault. The server settles approved actions on the
       * approval row itself (`settlement: "database"`), so this is raised only when a row's tenant,
       * owner or run binding does not match the frame that claimed it, and that row is never run.
       */
      if (error instanceof ApprovalRecoveryBlockedError) {
        console.warn(
          JSON.stringify({
            type: "approval-resume-gated",
            reason: APPROVAL_RESUME_GATED_REASON,
            timestamp: new Date().toISOString(),
          }),
        );
        return putBack;
      }
      console.error(
        JSON.stringify({
          type: "approval-resume-error",
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        }),
      );
    } finally {
      release?.();
      // Not waited for, so this worker takes the next decision. A plan cut off by a restart is closed by
      // the pipeline's own recovery, as one a person started is.
      void planGoesOn?.().catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "pipeline-drive-failed",
            reason: error instanceof Error ? error.message : String(error),
            timestamp: new Date().toISOString(),
          }),
        ),
      );
    }
    return putBack;
  };
  return async () => {
    while (await carryOne()) {
      // The next one due.
    }
  };
}
