import { RUN_ENDED_EARLY, replyShown } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, sql } from "drizzle-orm";
import { workVoided } from "../agents/lifecycle";
import { arrangedBy } from "../approvals/arranged-by";
import {
  type ApprovalContinuation,
  parseApprovalContinuation,
} from "../approvals/types";
import { cardOf } from "../computer/account-cut";
import type { Database } from "../db/client";
import { intelligenceChannelMappings, routineRuns } from "../db/schema";
import { responsibilityRuns } from "../db/schema/responsibilities";
import type { DeliveryScope } from "../delivery/types";
import type { TaskProjector } from "../tasks/projector";
import {
  currentSignIn,
  stoppedFromHere,
  stoppedInQueue,
  withWorkSignIn as withSignInOf,
} from "../tenant/sign-in-frame";
import { workingFrom } from "../tenant/working-since";
import { carriedOn, carryingOn } from "../threads/stopped-runs";
import {
  AccountCutError,
  QUEUED_CUT_REASON,
  STARTED_TURN_CUT_REASONS,
  signInOfWork,
  untilCut,
  withWorkSignIn,
} from "../xiongbao-account/sign-in";
import { signInToolResult } from "./service";
import type { SignInRequestRecord } from "./types";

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
  /** The board, whose card of a turn cut before it could go on is closed here: no turn is there to. */
  board?: Pick<TaskProjector, "finished">;
}) {
  const resume = async (answer: WaitAnswer) => {
    const [waitingRun] = await deps.database
      .select({ id: responsibilityRuns.id })
      .from(responsibilityRuns)
      .where(
        and(
          eq(responsibilityRuns.status, "waiting"),
          sql`${responsibilityRuns.waiting}->>${answer.key} = ${answer.id}`,
        ),
      )
      .limit(1);
    if (waitingRun) {
      await deps.resumeResponsibility(
        answer.ownerUserId,
        waitingRun.id,
        answer.content,
      );
      return;
    }
    const snapshot = parseApprovalContinuation(answer.continuation);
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
        if (
          error instanceof HeadlessToolSuspension ||
          !(
            error instanceof AccountCutError ||
            (await stoppedInQueue(answer.ownerUserId))
          ) ||
          // Their whole account is disabled: what waited is void, and is closed so as they come back.
          (await workVoided(answer.ownerUserId))
        )
          throw error;
        // The runner's own refusal: it was cut before the turn could start.
        neverStarted =
          !(error instanceof AccountCutError) &&
          error instanceof Error &&
          error.message === QUEUED_CUT_REASON;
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
    try {
      outcome = await inAccount();
    } catch (error) {
      if (error instanceof HeadlessToolSuspension) stoppedAgain = error;
      else if (error instanceof AccountCutError) cut = error.message;
      else throw error;
    }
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
    if (channelId && cut)
      await deps.recordReply({
        ownerUserId: answer.ownerUserId,
        channelId,
        botId: answer.botId,
        text: cut,
        messageId: `${messageId}:cut`,
      });
    // Cut, or stopped half-way by its person.
    const undone = cut ?? (outcome.stopped ? RUN_ENDED_EARLY : undefined);
    // A routine firing that was waiting on this is finished now, as after an approval, or waits on.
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
    if (neverStarted)
      for (const runRef of [
        ...settled.map(({ id }) => id),
        snapshot.cardRef ?? snapshot.runId,
      ])
        await deps.board?.finished({
          tenantId: answer.ownerUserId,
          runRef,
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
 *
 * The turn has been waiting since the answer: its person's whole account disabled after that, back
 * already or not, makes it void. Nothing else closes its card then, as the request was no longer open.
 */
export function createSignInResumer(
  deps: Parameters<typeof createWaitResumer>[0],
) {
  const resume = createWaitResumer(deps);
  return async (request: SignInRequestRecord) => {
    if (!request.continuation) return;
    const { id, ownerUserId, botId, continuation, resolvedAt } = request;
    await workingFrom(ownerUserId, resolvedAt, async () => {
      try {
        // Answered already, so a cut finds nothing of it to take back: how it ended is not asked again.
        await resume({
          key: "signInRequestId",
          id,
          ownerUserId,
          botId,
          continuation,
          content: JSON.stringify(signInToolResult(request)),
          messageId: (snapshot) =>
            `sign-in-result:${id}:${snapshot.toolCallId}`,
        });
      } catch (error) {
        const card = cardOf(continuation);
        if (card && (await workVoided(ownerUserId)))
          await deps.board?.finished({
            tenantId: ownerUserId,
            runRef: card,
            failed: true,
            voided: "begun",
          });
        throw error;
      }
    });
    carriedOn(id);
  };
}

async function channelFor(
  database: Database,
  ownerUserId: string,
  threadId: string,
) {
  const [source] = await database
    .select({ channelId: intelligenceChannelMappings.channelId })
    .from(intelligenceChannelMappings)
    .where(
      and(
        eq(intelligenceChannelMappings.userId, ownerUserId),
        eq(intelligenceChannelMappings.threadId, threadId),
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
