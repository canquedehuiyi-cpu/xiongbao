import { RUN_ENDED_EARLY, replyShown } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { arrangedBy } from "../approvals/arranged-by";
import {
  type ApprovalContinuation,
  parseApprovalContinuation,
} from "../approvals/types";
import { firingOfInitiator } from "../automations/initiator";
import { NOT_COMING_BACK, wentOnNote } from "../computer/nobody-came";
import type { Database } from "../db/client";
import {
  automationFirings,
  automations,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  routineRuns,
  routines,
  taskEvents,
  tasks,
} from "../db/schema";
import { responsibilityRuns } from "../db/schema/responsibilities";
import type { DeliveryScope } from "../delivery/types";
import {
  crewRunOf,
  handledByPerson,
  noteOnParkedStep,
  runCalledOff,
} from "../pipeline/parked";
import { mayHaveActedBefore } from "../tasks/acted";
import type { TaskProjector } from "../tasks/projector";
import {
  currentSignIn,
  stoppedFromHere,
  stoppedInQueue,
  withWorkSignIn as withSignInOf,
} from "../tenant/sign-in-frame";
import { conversationBusy, NeverBeganError } from "../threads/one-at-a-time";
import { carriedOn, carryingOn } from "../threads/stopped-runs";
import {
  AccountCutError,
  FLOW_WAIT_CUT_REASON,
  QUEUED_CUT_REASON,
  STARTED_TURN_CUT_REASONS,
  signInOfWork,
  untilCut,
  withWorkSignIn,
} from "../xiongbao-account/sign-in";
import { signInToolResult } from "./service";
import type { SignInRequestRecord } from "./types";

/** Said of a turn that was carried on, did something, and then stopped without a word of how it went. */
export const STOPPED_HALF_WAY =
  "员工接着往下做了，但没说做成没有就停了。有的动作可能已经做成，请先看看做到哪了，再决定要不要重新交代。";

/**
 * What a turn that waited on a person's answer at the computer does once it comes (期九·三), whichever
 * answer it was: a sign-in request's, or a takeover or a secret that outlived the wait the tool made.
 *
 * The same two paths an approval takes (index.ts, the approval sweep): a responsibility run that is
 * waiting on this is re-queued with the outcome as its tool result, and any other headless turn is
 * continued from the snapshot the tool saved, with its reply written to the conversation. A group's
 * turn is continued through the group (`continueTurn` is given the key it waits on), so the reply lands
 * in the shared transcript on the row that was waiting. A turn that stops again, on another approval or
 * another wait, has ended where it should: that stop is recorded as the conversation's last line and is
 * not a failure to be tried again.
 *
 * `key` is the field of the suspension that names the wait (`signInRequestId`, `waitId`), which is what
 * a responsibility run, a routine run and a group's waiting row were stored under.
 */
export type WaitAnswer = {
  key: "signInRequestId" | "waitId";
  id: string;
  ownerUserId: string;
  botId: string;
  continuation: Record<string, unknown>;
  /** The tool's result. Built from the outcome and never from a credential. */
  content: string;
  /** The id of the message the result is written under; the same for a retry, so a retry adds nothing. */
  messageId: (snapshot: ApprovalContinuation) => string;
};

export function createWaitResumer(deps: {
  database: Database;
  resumeResponsibility(
    ownerUserId: string,
    runId: string,
    result: string,
  ): Promise<unknown>;
  continueTurn(input: {
    ownerUserId: string;
    botId: string;
    snapshot: ApprovalContinuation;
    result: { content: string };
    messageId: string;
    /** What the turn waited on, for a group to find the row that waits. */
    waitKey: string;
  }): Promise<{ replyText?: string; stopped?: true }>;
  recordReply(input: {
    ownerUserId: string;
    channelId: string;
    botId: string;
    text: string;
    messageId: string;
  }): Promise<void>;
  /**
   * What to say in the conversation about a turn that could not be carried on, when nobody is left who
   * would hear of the failure. Absent, or answering nothing, the failure goes to whoever asked.
   */
  failedUnheard?(error: unknown): string | undefined;
  /** The board, whose card of a turn cut before it could go on is closed here: no turn is there to. */
  board?: Pick<TaskProjector, "finished">;
}) {
  const resume = async (answer: WaitAnswer) => {
    const [waitingRun] = await deps.database
      .select({ id: responsibilityRuns.id, status: responsibilityRuns.status })
      .from(responsibilityRuns)
      .where(sql`${responsibilityRuns.waiting}->>${answer.key} = ${answer.id}`)
      .limit(1);
    if (waitingRun) {
      // Not waiting any more: it has the answer already, or was called off. The goal's own run goes on.
      if (waitingRun.status !== "waiting") return;
      await deps.resumeResponsibility(
        answer.ownerUserId,
        waitingRun.id,
        answer.content,
      );
      return;
    }
    const snapshot = parseApprovalContinuation(answer.continuation);
    // Its person called the crew's run off while it waited, or did the step themselves or skipped it and
    // moved the run on: nothing of it goes on, and its card stays.
    const crewRunId = crewRunOf(snapshot.initiator);
    const runRef = snapshot.cardRef ?? snapshot.runId;
    if (
      (await runCalledOff(
        deps.database,
        answer.ownerUserId,
        snapshot.initiator,
      )) ||
      (crewRunId &&
        (await handledByPerson(deps.database, {
          tenantId: answer.ownerUserId,
          runId: crewRunId,
          runRef,
        })))
    )
      return;
    const messageId = answer.messageId(snapshot);
    const waitedOn = sql`${routineRuns.waiting}->>${answer.key} = ${answer.id}`;
    const arranged = await arrangedBy(
      deps.database,
      answer.ownerUserId,
      snapshot.initiator,
    );
    let neverStarted = false;
    const carryOn = async () => {
      try {
        return await deps.continueTurn({
          ownerUserId: answer.ownerUserId,
          botId: answer.botId,
          snapshot,
          result: { content: answer.content },
          messageId,
          waitKey: answer.id,
        });
      } catch (error) {
        if (error instanceof HeadlessToolSuspension) throw error;
        // It never had its conversation, or the runner refused it: cut before the turn could start.
        neverStarted =
          !(error instanceof AccountCutError) &&
          (error instanceof NeverBeganError ||
            conversationBusy(error) ||
            (error instanceof Error && error.message === QUEUED_CUT_REASON));
        if (
          !(error instanceof AccountCutError) &&
          !(await stoppedInQueue(answer.ownerUserId))
        )
          throw error;
        throw new AccountCutError(
          neverStarted ? QUEUED_CUT_REASON : STARTED_TURN_CUT_REASONS.not_done,
        );
      }
    };
    /*
     * An arranged turn is carried on as what it was arranged with, so a cut stops the right ones. Any other
     * one, like the wait it comes from, cannot be shown to be the original sign-in's. The cut may come while
     * the Bot is still being made ready, and the account may be back a moment later, so what a cut ended is
     * asked again when the turn starts. One the person answered on the web with their own sign-in is theirs.
     */
    const inAccount = async () => {
      const signIn =
        arranged &&
        (await signInOfWork(deps.database, answer.ownerUserId, arranged));
      const takenBack = stoppedFromHere(answer.ownerUserId);
      if (signIn?.via === "own")
        return withWorkSignIn(answer.ownerUserId, "own", carryOn, takenBack);
      const via = signIn?.via ?? (await currentSignIn(answer.ownerUserId));
      if (via === "own") return carryOn();
      const cutSince = await untilCut(
        deps.database,
        answer.ownerUserId,
        snapshot.runId,
      );
      const stopped = async () => (await takenBack()) || (await cutSince());
      return signIn
        ? withWorkSignIn(answer.ownerUserId, via, carryOn, stopped)
        : withSignInOf(answer.ownerUserId, via, carryOn, stopped);
    };
    let outcome: { replyText?: string; stopped?: true } = {};
    let stoppedAgain: HeadlessToolSuspension | undefined;
    // The person's 熊宝 account was cut while the turn was carried on: it is not tried again.
    let cut: string | undefined;
    // Over and not done, with nobody left to hear of it: said in the conversation.
    let gaveUp: string | undefined;
    let halfWay = false;
    try {
      outcome = await inAccount();
    } catch (error) {
      if (error instanceof HeadlessToolSuspension) stoppedAgain = error;
      else if (error instanceof AccountCutError) cut = error.message;
      else {
        // What it did before it stopped stays done, so it is not carried on again from the same place. One
        // that only looked is: a model that was busy for a moment must not cost its person the work.
        halfWay = await mayHaveActedBefore(deps.database, error);
        gaveUp = halfWay ? STOPPED_HALF_WAY : deps.failedUnheard?.(error);
        if (!gaveUp) throw error;
        console.error(
          JSON.stringify({
            type: "wait-turn-gave-up",
            wait: answer.id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    // Cut, given up, or stopped half-way by its person.
    const undone =
      cut ?? gaveUp ?? (outcome.stopped ? RUN_ENDED_EARLY : undefined);
    // A routine firing that was waiting on this is finished now, as after an approval, or waits on. Before
    // anything is written into the conversation, which may be gone: it would ask for the person for ever.
    const settled = await deps.database
      .update(routineRuns)
      .set(
        stoppedAgain
          ? { waiting: stoppedAgain.waiting, error: stoppedAgain.message }
          : {
              status: undone ? "failed" : "succeeded",
              finishedAt: new Date(),
              error: undone ?? null,
              waiting: null,
            },
      )
      .where(and(eq(routineRuns.status, "waiting"), waitedOn))
      .returning({ id: routineRuns.id });
    const channelId = await channelFor(
      deps.database,
      answer.ownerUserId,
      snapshot.threadId,
    );
    if (channelId && outcome.replyText)
      await deps.recordReply({
        ownerUserId: answer.ownerUserId,
        channelId,
        botId: answer.botId,
        text: replyShown({ ...outcome, replyText: outcome.replyText }),
        messageId,
      });
    // The conversation's last line says what it waits on now.
    if (channelId && stoppedAgain)
      await deps.recordReply({
        ownerUserId: answer.ownerUserId,
        channelId,
        botId: answer.botId,
        text: stoppedAgain.message,
        messageId: `${messageId}:waiting`,
      });
    if (channelId && (cut ?? gaveUp))
      await deps.recordReply({
        ownerUserId: answer.ownerUserId,
        channelId,
        botId: answer.botId,
        text: (cut ?? gaveUp) as string,
        messageId: `${messageId}:${cut ? "cut" : "failed"}`,
      });
    if (crewRunId && (cut ?? gaveUp))
      await noteOnParkedStep(deps.database, {
        tenantId: answer.ownerUserId,
        runId: crewRunId,
        runRef,
        reason: cut
          ? FLOW_WAIT_CUT_REASON
          : halfWay
            ? wentOnNote("")
            : NOT_COMING_BACK,
      });
    if (neverStarted)
      for (const card of [...settled.map(({ id }) => id), runRef])
        await deps.board?.finished({
          tenantId: answer.ownerUserId,
          runRef: card,
          stopped: true,
          keepFailed: true,
        });
  };
  return (answer: WaitAnswer) => carryingOn(answer.id, () => resume(answer));
}

/**
 * What happens to an unattended turn once its sign-in request is answered.
 *
 * The same two paths an approval takes (index.ts, the approval sweep): a responsibility run that is
 * waiting on this request is re-queued with the outcome as its tool result, and any other headless
 * turn is continued from the snapshot the tool saved, with its reply written to the conversation.
 * A request opened by the open chat has no continuation; that chat is polling and needs nothing here.
 * So has a request whose turn waited for the answer in the tool (期九·三): the tool takes the answer
 * itself, and hangs the turn on the request only when it stops waiting.
 *
 * The tool result is `signInToolResult`, which is built from the row and carries no credential.
 */
export function createSignInResumer(
  deps: Parameters<typeof createWaitResumer>[0],
) {
  const resume = createWaitResumer(deps);
  return async (request: SignInRequestRecord) => {
    if (!request.continuation) return;
    // Answered already, so a cut finds nothing of it to take back: how it ended is not asked again.
    await resume({
      key: "signInRequestId",
      id: request.id,
      ownerUserId: request.ownerUserId,
      botId: request.botId,
      continuation: request.continuation,
      content: JSON.stringify(signInToolResult(request)),
      messageId: (snapshot) =>
        `sign-in-result:${request.id}:${snapshot.toolCallId}`,
    });
    carriedOn(request.id);
  };
}

/** What a turn that waits belongs to, as far as it is there, switched on and not cancelled. */
export type WaitStanding = {
  channelId?: string;
  routineId?: string;
  automationId?: string;
  /** The followed card it was a round of. */
  cardId?: string;
};

/** Asked as the person answers, and again when the turn may begin: what is missing by then was called off. */
export const createWaitStanding =
  (database: Database) =>
  async (request: SignInRequestRecord): Promise<WaitStanding> => {
    const { id, ownerUserId, threadId } = request;
    const [routine] = await database
      .select({ id: routines.id })
      .from(routineRuns)
      .innerJoin(routines, eq(routines.id, routineRuns.routineId))
      .where(
        and(
          sql`${routineRuns.waiting}->>'signInRequestId' = ${id}`,
          eq(routines.enabled, true),
        ),
      )
      .limit(1);
    return {
      channelId:
        threadId === null
          ? undefined
          : ((await channelFor(database, ownerUserId, threadId)) ??
            (await groupFor(database, threadId))),
      routineId: routine?.id,
      ...(await workOf(database, request)),
    };
  };

/** The automation whose firing asked for the turn, and the followed card it was a round of. */
async function workOf(
  database: Database,
  { ownerUserId, threadId, continuation }: SignInRequestRecord,
): Promise<Pick<WaitStanding, "automationId" | "cardId">> {
  const { initiator, runId, cardRef } = (continuation ??
    {}) as Partial<ApprovalContinuation>;
  const firing = firingOfInitiator(
    initiator?.kind === "handoff" ? initiator.origin : initiator,
  );
  const [automation] = firing
    ? await database
        .select({ id: automations.id })
        .from(automationFirings)
        .innerJoin(
          automations,
          eq(automations.id, automationFirings.automationId),
        )
        .where(
          and(
            sql`${automationFirings.id}::text = ${firing}`,
            isNull(automations.deletedAt),
            // One that switched itself off with its last run was not called off.
            or(
              eq(automations.enabled, true),
              gte(automations.runCount, automations.maxRuns),
            ),
          ),
        )
        .limit(1)
    : [];
  const [card] =
    threadId && runId
      ? await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.tenantId, ownerUserId),
              eq(tasks.threadRef, threadId),
              eq(tasks.tracked, true),
              ne(tasks.status, "cancelled"),
              or(
                inArray(tasks.runRef, [runId, cardRef ?? runId]),
                sql`exists (select 1 from ${taskEvents} where ${taskEvents.taskId} = ${tasks.id} and ${taskEvents.detail}->>'runId' = ${runId})`,
              ),
            ),
          )
          .limit(1)
      : [];
  return { automationId: automation?.id, cardId: card?.id };
}

/** The group a coworker's thread is its line in, unless it was deleted. */
async function groupFor(database: Database, threadId: string) {
  const [group] = await database
    .select({ channelId: groupBotThreads.channelId })
    .from(groupBotThreads)
    .innerJoin(channels, eq(channels.id, groupBotThreads.channelId))
    .where(
      and(eq(groupBotThreads.threadId, threadId), isNull(channels.deletedAt)),
    )
    .limit(1);
  return group?.channelId;
}

/** A deleted conversation is none: nothing can be written there any more. */
async function channelFor(
  database: Database,
  ownerUserId: string,
  threadId: string,
) {
  const [source] = await database
    .select({ channelId: intelligenceChannelMappings.channelId })
    .from(intelligenceChannelMappings)
    .innerJoin(channels, eq(channels.id, intelligenceChannelMappings.channelId))
    .where(
      and(
        eq(intelligenceChannelMappings.userId, ownerUserId),
        eq(intelligenceChannelMappings.threadId, threadId),
        isNull(channels.deletedAt),
      ),
    )
    .limit(1);
  return source?.channelId;
}

/**
 * Tell the owner a sign-in is waiting, on the channels this conversation is delivered to.
 *
 * Uses delivery's exported notify, which fans out to every binding (Slack, SMS) and every push device
 * the owner has. The message carries a link to the private form and nothing else: a credential must
 * never be answered in a chat reply, and the text says so.
 */
export function createSignInNotifier(deps: {
  database: Database;
  appUrl: string | undefined;
  notify(
    scope: DeliveryScope,
    input: {
      id: string;
      text: string;
      kind: "reply" | "question" | "approval";
      requestId?: string;
    },
  ): Promise<unknown>;
}) {
  return async (request: SignInRequestRecord) => {
    if (!request.threadId) return;
    const channelId = await channelFor(
      deps.database,
      request.ownerUserId,
      request.threadId,
    );
    if (!channelId) return;
    const link = deps.appUrl
      ? `${deps.appUrl.replace(/\/$/, "")}/sign-in/${request.id}`
      : `/sign-in/${request.id}`;
    await deps.notify(
      {
        ownerUserId: request.ownerUserId,
        channelId,
        agentId: request.botId,
        threadId: request.threadId,
      },
      {
        id: `sign-in:${request.id}`,
        kind: "question",
        requestId: request.id,
        text: `Your Bot needs you to sign in to ${request.origin}${request.reason ? ` (${request.reason})` : ""}. Open the private sign-in form: ${link}\nDo not reply with a password here.`,
      },
    );
  };
}
