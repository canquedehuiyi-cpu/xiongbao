import type { Message } from "@ag-ui/client";
import { RUN_ENDED_EARLY, replyShown } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import {
  type AskedTool,
  askedForAToolBefore,
  runThatFailed,
  toolsAskedBefore,
} from "@xiongbao/toolkit/run-turn";
import { and, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { askedPerson } from "../agents/ask-end";
import { workVoided } from "../agents/lifecycle";
import { arrangedBy } from "../approvals/arranged-by";
import {
  type ApprovalContinuation,
  parseApprovalContinuation,
} from "../approvals/types";
import {
  type AuditInitiator,
  carriedOnBy,
  goesOn,
  type Resumed,
} from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import { exhausted } from "../automations/store";
import { cardOf } from "../computer/account-cut";
import {
  brokeOffInStep,
  NOT_BEGUN_ASKED_IN_STEP,
  NOT_BEGUN_IN_STEP,
  NOT_COMING_BACK,
  STILL_FOLLOWED_IN_STEP,
} from "../computer/nobody-came";
import type { Database } from "../db/client";
import {
  automationFirings,
  automations,
  channelAgents,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  routineRuns,
  routines,
  taskEvents,
  tasks,
  threads,
} from "../db/schema";
import {
  responsibilities,
  responsibilityRuns,
} from "../db/schema/responsibilities";
import type { DeliveryScope } from "../delivery/types";
import {
  crewRunOf,
  handledByPerson,
  noteOnParkedStep,
  runCalledOff,
} from "../pipeline/parked";
import { REFUSAL_MARKER } from "../plugins/tools";
import { lastingRefusal, rateLimited } from "../provider-error";
import { endAnsweredRun } from "../responsibilities/account-cut";
import { askedInOtherTurns, gotTo } from "../tasks/acted";
import { askedBeforeWait, SUMMARISED_AWAY } from "../tasks/delivery-stream";
import { ACCEPT_TASK } from "../tasks/delivery-tools";
import { NUDGE_RUN_PREFIX } from "../tasks/initiator";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import {
  currentSignIn,
  type SignedInWith,
  stoppedFromHere,
  stoppedInQueue,
  withWorkSignIn as withSignInOf,
} from "../tenant/sign-in-frame";
import { reasonsOfWork } from "../tenant/void-actions";
import { dispatchWaitsNoMore } from "../tenant/void-records";
import { workingFrom } from "../tenant/working-since";
import {
  arrangementOf,
  type CalledOff,
  calledOff,
  notGoneOn,
} from "../threads/called-off";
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

/** What to do about work that goes on by itself on a card that is still followed. */
const STILL_FOLLOWED =
  "这件活还在跟进，到时间会再叫员工接着做，不用重新交代；不想再做，就在看板上取消它。";
const ASKED_YOU = "它问了你一句话，还在等你答：答了它就接着做。";

const MAY_BE_DONE = "有的动作可能已经做成，请先看看做到哪了";

/** Said of a turn that was carried on, did something, and then stopped without a word of how it went. */
export const STOPPED_HALF_WAY = `员工接着往下做了，但没说做成没有就停了。${MAY_BE_DONE}，再决定要不要重新交代。`;

/** The same, where the work is still followed. */
export const STOPPED_HALF_WAY_FOLLOWED = `员工接着往下做了，但没说做成没有就停了。${MAY_BE_DONE}。${STILL_FOLLOWED}`;

const whyItBroke = (error: unknown): string => {
  if (rateLimited(error)) return "模型这会儿太忙，限流了";
  const refused = lastingRefusal(error);
  return `员工接着做的时候出错停了${refused ? `：${refused}` : ""}`;
};

/**
 * Said of one that surely had not begun: it only looked, took the work on, or asked its person something
 * (`asked`), and then the model was too busy or the connection dropped. `followed`: the card of this work
 * is still followed. `earlier`: something was done in this conversation before they said this. Whether that
 * was for the same work is only read from their words, so nothing is said about it but that it stays done.
 */
export const notBegun = (
  error: unknown,
  asked: boolean,
  followed = false,
  earlier = false,
): string => {
  const again = earlier
    ? "把这次的话重新说一遍就行，以前做过的不用再交代。"
    : "重新交代一次就行。";
  return `${whyItBroke(error)}。${earlier ? "这次交代的还没开始做" : "还没开始做，什么都没有改动"}。${
    asked
      ? ASKED_YOU
      : followed
        ? STILL_FOLLOWED
        : lastingRefusal(error)
          ? `处理好以后，${again}`
          : `还要做的话，过一会儿${again}`
  }`;
};

/**
 * Said of one that had not begun, where something was done in this conversation while it waited: its person may
 * have had this very work done another way, so it is not said that it has not begun, nor to ask for it again.
 */
export const actedMeanwhile = (
  error: unknown,
  asked: boolean,
  followed = false,
): string =>
  `${whyItBroke(error)}。停下来等你的时候，它可能另外动过手，${MAY_BE_DONE}${
    asked
      ? `。${ASKED_YOU}`
      : followed
        ? `。${STILL_FOLLOWED}`
        : "，再决定要不要重新交代。"
  }`;

/** Said of one that did nothing since its person came, and had acted before it stopped for them. */
export const actedBefore = (
  error: unknown,
  asked: boolean,
  followed = false,
): string =>
  `${whyItBroke(error)}。停下来等你以前，它已经动过手，${MAY_BE_DONE}${
    asked
      ? `。${ASKED_YOU}`
      : followed
        ? `。${STILL_FOLLOWED}`
        : "，再决定要不要重新交代。"
  }`;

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
  /** When the person did what it waited for. Absent when they said no or never came. */
  cameBackAt?: string;
  /** When the wait was over, whichever way. */
  answeredAt?: string;
  /** The id of the message the result is written under; the same for a retry, so a retry adds nothing. */
  messageId: (snapshot: ApprovalContinuation) => string;
  /** It is not tried again after this: a turn that breaks is told of in the conversation now or never. */
  lastTry?: boolean;
};

/** The card had this run as one of its rounds: its own history says so, after the run has let go of it too. */
const wasRoundOf = (runId: string) =>
  sql`exists (select 1 from ${taskEvents} where ${taskEvents.taskId} = ${tasks.id} and ${taskEvents.detail}->>'runId' = ${runId})`;

/**
 * The card of this work goes on by itself: its person is not to hand the work out anew. Only a card that is
 * nudged (`running`, `delivery-checker.ts`) and only this work's own, as the conversation may have others
 * that are followed: the one its run stands for or was a round of (the card's own history has it), the one a
 * round was started for, or the one it took on (`tookOn`), which is the last that was taken on here before
 * `until`.
 */
export async function stillFollowed(
  database: Database,
  { ownerUserId, botId }: WaitAnswer,
  snapshot: ApprovalContinuation,
  tookOn: boolean,
  until: Date,
): Promise<boolean> {
  const here = and(
    eq(tasks.tenantId, ownerUserId),
    eq(tasks.threadRef, snapshot.threadId),
    eq(tasks.executorAgentId, botId),
  );
  const { initiator } = snapshot;
  const round =
    initiator?.kind === "routine" && initiator.id.startsWith(NUDGE_RUN_PREFIX)
      ? initiator.id.slice(NUDGE_RUN_PREFIX.length)
      : undefined;
  const lastTakenOn = database
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(here, lte(tasks.acceptedAt, until)))
    .orderBy(desc(tasks.acceptedAt))
    .limit(1);
  const [card] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        here,
        eq(tasks.tracked, true),
        eq(tasks.status, "running"),
        // Not one that was taken on after that: it goes with the turn that took it on.
        or(isNull(tasks.acceptedAt), lte(tasks.acceptedAt, until)),
        or(
          inArray(
            tasks.runRef,
            [snapshot.runId, snapshot.cardRef].filter(
              (ref) => ref !== undefined,
            ),
          ),
          wasRoundOf(snapshot.runId),
          ...(round ? [sql`${tasks.id}::text = ${round}`] : []),
          ...(tookOn ? [inArray(tasks.id, lastTakenOn)] : []),
        ),
      ),
    )
    .limit(1);
  return card !== undefined;
}

/** The conversation as it is kept, with whatever was said and done in it while a turn waited. */
const storedMessages = async (
  database: Pick<Database, "select">,
  threadId: string,
): Promise<Message[]> => {
  const [thread] = await database
    .select({ messages: threads.messagesSnapshot })
    .from(threads)
    .where(eq(threads.id, threadId))
    .limit(1);
  return (thread?.messages ?? []) as Message[];
};

/** Whether work was taken on among these, or may have been. */
const tookWorkOn = (tools: readonly AskedTool[]): boolean =>
  tools.some(
    ({ name, result }) =>
      name === SUMMARISED_AWAY ||
      (name === ACCEPT_TASK &&
        !(result ?? "").trimStart().startsWith(REFUSAL_MARKER)),
  );

export function createWaitResumer(deps: {
  database: Database;
  resumeResponsibility(
    ownerUserId: string,
    runId: string,
    result: string,
    resumed: Resumed | undefined,
    answeredAt: string | undefined,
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
  /** Closes a group's row that waits on this, for the same turn (`channels/group.ts` `endWaiting`). */
  endGroupWait?(waitKey: string): Promise<unknown>;
}) {
  /** A goal's run that waited is given the answer, and goes on by itself. */
  const resumeGoal = async (
    answer: WaitAnswer,
    resumed: Resumed | undefined,
    run: {
      id: string;
      status: string;
      threadId: string;
      signedInWith: string | null;
      accountPausedAt: Date | null;
      goal: string;
    },
  ) => {
    const { ownerUserId } = answer;
    // Their whole account is disabled: the goal's run is closed as void as they come back.
    if (await workVoided(ownerUserId)) return;
    /*
     * 熊宝 was cut after the person answered: the goal is paused and takes no answer, and the cut, which
     * ends the runs that wait and the ones that are queued, found this one between the two. Not waiting any
     * more, it has the answer already or was called off, or else was ended here and not told of everywhere.
     */
    const cut =
      run.status !== "waiting" ||
      run.accountPausedAt !== null ||
      (run.signedInWith !== "own" && (await stoppedInQueue(ownerUserId)));
    // A goal that is not on takes no answer: its run would wait for it for ever.
    const over = !cut && run.goal !== "active";
    const reason = over ? notGoneOn("over") : QUEUED_CUT_REASON;
    if (!cut && !over)
      return deps.resumeResponsibility(
        ownerUserId,
        run.id,
        answer.content,
        resumed,
        answer.answeredAt,
      );
    if (!(await endAnsweredRun(deps.database, run.id, reason))) return;
    await deps.board?.finished({
      tenantId: ownerUserId,
      runRef: run.id,
      stopped: true,
      keepFailed: true,
    });
    const channelId = await channelFor(
      deps.database,
      ownerUserId,
      run.threadId,
    );
    if (channelId)
      await deps.recordReply({
        ownerUserId,
        channelId,
        botId: answer.botId,
        text: reason,
        messageId: `goal-run-${over ? "off" : "cut"}:${run.id}`,
      });
  };
  const resume = async (answer: WaitAnswer) => {
    const [waitingRun] = await deps.database
      .select({
        id: responsibilityRuns.id,
        status: responsibilityRuns.status,
        threadId: responsibilities.threadId,
        signedInWith: responsibilities.signedInWith,
        accountPausedAt: responsibilities.accountPausedAt,
        goal: responsibilities.status,
      })
      .from(responsibilityRuns)
      .innerJoin(
        responsibilities,
        eq(responsibilities.id, responsibilityRuns.responsibilityId),
      )
      .where(sql`${responsibilityRuns.waiting}->>${answer.key} = ${answer.id}`)
      .limit(1);
    const saved = parseApprovalContinuation(answer.continuation);
    const resumed = goesOn(
      saved,
      answer.cameBackAt ? { at: answer.cameBackAt } : undefined,
    );
    if (waitingRun) {
      await resumeGoal(answer, resumed, waitingRun);
      return;
    }
    const snapshot = {
      ...saved,
      initiator: carriedOnBy(saved.initiator, resumed),
    };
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
          !(
            error instanceof AccountCutError ||
            (await stoppedInQueue(answer.ownerUserId))
          ) ||
          // Their whole account is disabled: what waited is void, and is closed so as they come back.
          (await workVoided(answer.ownerUserId))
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
    /** How far one that gave up had got; nothing for one that was not to go on at all. */
    let gotAsFarAs: "half way" | "acted before" | "not begun" | undefined;
    let asked = false;
    /** One that had not begun, with something done in this conversation before it was handed out. */
    let earlier = false;
    /** The same, done while it waited: it may have been this very work. */
    let meanwhile = false;
    // After a takeover or a secret; a sign-in's turn was asked about before it got here (`carry-on.ts`).
    const takenBack =
      answer.key === "waitId" &&
      answer.answeredAt &&
      !(await workVoided(answer.ownerUserId))
        ? await calledOff(
            deps.database,
            answer.ownerUserId,
            {
              agentId: answer.botId,
              threadId: snapshot.threadId,
              runId: snapshot.cardRef ?? snapshot.runId,
              by: arrangementOf(snapshot.initiator),
            },
            answer.answeredAt,
            "answered",
          )
        : undefined;
    /** It goes on by itself on a card that is still followed: its person is not to have it done anew. */
    let followed = false;
    const before = askedBeforeWait(snapshot.messages, snapshot.context);
    const cameAt = new Date();
    try {
      if (takenBack) {
        neverStarted = true;
        gaveUp = notGoneOn(takenBack);
      } else outcome = await inAccount();
    } catch (error) {
      if (error instanceof HeadlessToolSuspension) stoppedAgain = error;
      // Void: what waited is closed as that, and not told as a cut or a failure.
      else if (await workVoided(answer.ownerUserId)) throw error;
      else if (error instanceof AccountCutError) cut = error.message;
      // Somebody is talking to the Bot: nothing of this ran, and it is no failed try, not even the last.
      else if (conversationBusy(error)) throw error;
      else {
        // What it did before it stopped stays done, so it is not carried on again from the same place, nor
        // is one that had asked its person something. One that only looked is: a model that was busy for a
        // moment must not cost its person the work.
        const tools = toolsAskedBefore(error);
        const got = await gotTo(deps.database, tools);
        const unheard = deps.failedUnheard?.(error);
        // Nothing is on record for a turn that never ran, whose reason is told as it is.
        const ran = askedForAToolBefore(error) !== undefined;
        if (got === "unclear") gotAsFarAs = "half way";
        else if (got === "not begun" || answer.lastTry || (ran && unheard))
          gotAsFarAs = "not begun";
        else if (!unheard) throw error;
        // Carrying on from the wait repeats nothing of what came before it; handing the work out anew does.
        if (
          gotAsFarAs === "not begun" &&
          (await gotTo(deps.database, before)) === "unclear"
        )
          gotAsFarAs = "acted before";
        asked = tools.some(({ name, result }) =>
          askedPerson(name, result ?? ""),
        );
        // What it did for something handed out earlier in this conversation is not taken back by saying that
        // nothing was changed, so that is said of this alone.
        if (gotAsFarAs === "not begun") {
          const others = await askedInOtherTurns(deps.database, {
            threadId: snapshot.threadId,
            stopped: snapshot,
            known: snapshot.messages,
            runId: runThatFailed(error),
            stored: () => storedMessages(deps.database, snapshot.threadId),
          });
          const acted = async (tools: readonly AskedTool[]) =>
            (await gotTo(deps.database, tools)) === "unclear";
          // Nor is what it did while it waited, told to by its person in the meantime.
          meanwhile = await acted(others.filter(({ late }) => late));
          earlier =
            meanwhile ||
            (await acted([
              ...askedBeforeWait(snapshot.messages, snapshot.context, true),
              ...others,
            ]));
        }
        // One it took on only now is closed with a turn that had not begun (`notBegun` in `tasks/delivery.ts`),
        // and followed after any other. Not knowing it must not lose the error, nor have the turn run again.
        const onlyNow = gotAsFarAs !== "not begun";
        followed = await stillFollowed(
          deps.database,
          answer,
          snapshot,
          tookWorkOn(onlyNow ? [...before, ...tools] : before),
          onlyNow ? new Date() : cameAt,
        ).catch(() => false);
        gaveUp =
          gotAsFarAs === undefined
            ? unheard
            : gotAsFarAs === "half way"
              ? followed
                ? STOPPED_HALF_WAY_FOLLOWED
                : STOPPED_HALF_WAY
              : gotAsFarAs === "not begun"
                ? meanwhile
                  ? actedMeanwhile(error, asked, followed)
                  : notBegun(error, asked, followed, earlier)
                : actedBefore(error, asked, followed);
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
          : gotAsFarAs === undefined
            ? NOT_COMING_BACK
            : // The whole conversation is this step's: started anew, all of it is done again.
              gotAsFarAs !== "not begun" || earlier
              ? brokeOffInStep({
                  before: gotAsFarAs !== "half way",
                  asked,
                  followed,
                })
              : asked
                ? NOT_BEGUN_ASKED_IN_STEP
                : followed
                  ? STILL_FOLLOWED_IN_STEP
                  : NOT_BEGUN_IN_STEP,
      });
    // The group kept its row for a turn that found its conversation in use and was to come again.
    if (neverStarted && (cut || takenBack))
      await deps.endGroupWait?.(answer.id);
    if (neverStarted || outcome.stopped)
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
 *
 * The turn has been waiting since the answer: its person's whole account disabled after that, back
 * already or not, makes it void. Its card says so from then on; what else waited on it is closed as they
 * come back (tenant/void-waiting.ts). It is over with that, and nobody's to try again.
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
          ...(resolvedAt
            ? {
                answeredAt: resolvedAt.toISOString(),
                ...(request.status === "signed_in"
                  ? { cameBackAt: resolvedAt.toISOString() }
                  : {}),
              }
            : {}),
          messageId: (snapshot) =>
            `sign-in-result:${id}:${snapshot.toolCallId}`,
        });
      } catch (error) {
        if (!(await workVoided(ownerUserId))) throw error;
        const card = cardOf(continuation);
        if (card)
          await deps.board?.finished({
            tenantId: ownerUserId,
            runRef: card,
            failed: true,
            voided: "begun",
          });
        // Nothing of it is left for their return to say this of.
        const { runId } = (continuation ?? {}) as { runId?: string };
        if (!runId) return;
        const did = await reasonsOfWork(deps.database, ownerUserId, [runId]);
        await runAsTenant("platform", () =>
          dispatchWaitsNoMore(deps.database, [runId], did),
        );
      }
    });
    carriedOn(id);
  };
}

/**
 * Whether a routine or an automation is on. `ended`: an automation that switched itself off with the last of
 * its runs. Off for any other reason counts as its person's doing, who may have switched it off just as its
 * end date passed or its tenth failure in a row came in.
 */
export type Switched = "on" | "ended" | "stopped";

/** What a turn that waits belongs to, as far as it is there. */
export type WaitStanding = {
  channelId?: string;
  /** That conversation is a group, which is still there, and the coworker is not in it any more. */
  outOfGroup?: boolean;
  routine?: Switched;
  automation?: Switched;
  /** The followed card it was a round of, unless it was cancelled. */
  cardId?: string;
  /** That card is another coworker's now. */
  handedOver?: boolean;
  /** Why its person does not want it any more, in a way that leaves all of the above as it was. */
  takenBack?: CalledOff | undefined;
  /** What the work that asked for the turn was arranged with; nothing for what its person asked for. */
  arrangedWith?: SignedInWith;
};

/**
 * Asked as the person answers, and again, with what it was then (`answered`), every time the turn may begin:
 * the difference is what was called off meanwhile.
 */
export const createWaitStanding =
  (database: Database) =>
  async (
    request: SignInRequestRecord,
    answered: WaitStanding = {},
  ): Promise<WaitStanding> => {
    const { id, ownerUserId, threadId } = request;
    const { initiator, ...turn } = (request.continuation ??
      {}) as Partial<ApprovalContinuation>;
    // Handed on by a coworker, it is still a part of the work that asked first.
    const asked = initiator?.kind === "handoff" ? initiator.origin : initiator;
    const arranged = await arrangedBy(database, ownerUserId, asked);
    const by = arrangementOf(asked);
    const channelId =
      threadId === null
        ? undefined
        : ((await channelFor(database, ownerUserId, threadId)) ??
          (await groupFor(database, threadId)));
    const cardId = await followedCard(database, request, turn);
    return {
      channelId,
      outOfGroup:
        !channelId && (await channelIsThere(database, answered.channelId)),
      routine: await routineOf(database, id, asked),
      automation: await automationOf(database, asked),
      cardId,
      handedOver:
        !cardId && (await cardIsAnothers(database, request, answered.cardId)),
      // Stopped, the employee paused, resumed or not, its heartbeat switched off, or, for a crew's run, the
      // automation that had begun it, or the run aborted. Not by what else had arranged it: a routine, or an
      // automation that asked the employee itself, is asked about above, for switched off and on again its
      // person wants what they had seen to, and a goal ends its run itself.
      takenBack:
        threadId !== null && request.resolvedAt
          ? await calledOff(
              database,
              ownerUserId,
              {
                agentId: request.botId,
                threadId,
                runId: turn.cardRef ?? turn.runId,
                by: /^(?:heartbeat|run):/.test(by ?? "") ? by : undefined,
              },
              request.resolvedAt,
              "answered",
            )
          : undefined,
      arrangedWith:
        arranged &&
        ((arranged.signedInWith as SignedInWith | null) ?? "unknown"),
    };
  };

/** The routine whose firing asked for the turn, by its name or by the run that waits on the request. */
async function routineOf(
  database: Database,
  requestId: string,
  asked: AuditInitiator | undefined,
): Promise<Switched | undefined> {
  const [routine] = await database
    .select({ enabled: routines.enabled })
    .from(routines)
    .where(
      asked?.kind === "routine"
        ? eq(routines.id, asked.id)
        : sql`exists (select 1 from ${routineRuns} where ${routineRuns.routineId} = ${routines.id} and ${routineRuns.waiting}->>'signInRequestId' = ${requestId})`,
    )
    .limit(1);
  return routine && (routine.enabled ? "on" : "stopped");
}

/** The automation whose firing asked for the turn. */
async function automationOf(
  database: Database,
  asked: AuditInitiator | undefined,
): Promise<Switched | undefined> {
  const firing = firingOfInitiator(asked);
  if (!firing) return undefined;
  const [automation] = await database
    .select({
      enabled: automations.enabled,
      maxRuns: automations.maxRuns,
      runCount: automations.runCount,
      endDate: automations.endDate,
    })
    .from(automationFirings)
    .innerJoin(automations, eq(automations.id, automationFirings.automationId))
    .where(
      and(
        sql`${automationFirings.id}::text = ${firing}`,
        isNull(automations.deletedAt),
      ),
    )
    .limit(1);
  if (!automation) return undefined;
  if (automation.enabled) return "on";
  return exhausted(automation, new Date()) === "max_runs" ? "ended" : "stopped";
}

/** The followed card the turn was a round of. */
async function followedCard(
  database: Database,
  { ownerUserId, threadId }: SignInRequestRecord,
  { runId, cardRef }: Partial<ApprovalContinuation>,
): Promise<string | undefined> {
  if (!threadId || !runId) return undefined;
  const [card] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ownerUserId),
        eq(tasks.threadRef, threadId),
        eq(tasks.tracked, true),
        ne(tasks.status, "cancelled"),
        or(inArray(tasks.runRef, [runId, cardRef ?? runId]), wasRoundOf(runId)),
      ),
    )
    .limit(1);
  return card?.id;
}

/** Whether that card was not cancelled but given to another coworker. */
async function cardIsAnothers(
  database: Database,
  { ownerUserId, botId }: SignInRequestRecord,
  cardId: string | undefined,
): Promise<boolean> {
  if (!cardId) return false;
  const [card] = await database
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, ownerUserId),
        eq(tasks.id, cardId),
        ne(tasks.status, "cancelled"),
        ne(tasks.executorAgentId, botId),
      ),
    )
    .limit(1);
  return card !== undefined;
}

/**
 * The group a coworker's thread is its line in, unless it was deleted or the coworker taken out of it: a
 * member's thread outlives that, only the one who did it can delete theirs.
 */
async function groupFor(database: Database, threadId: string) {
  const [group] = await database
    .select({ channelId: groupBotThreads.channelId })
    .from(groupBotThreads)
    .innerJoin(channels, eq(channels.id, groupBotThreads.channelId))
    .innerJoin(
      channelAgents,
      and(
        eq(channelAgents.channelId, groupBotThreads.channelId),
        eq(channelAgents.agentId, groupBotThreads.agentId),
      ),
    )
    .where(
      and(eq(groupBotThreads.threadId, threadId), isNull(channels.deletedAt)),
    )
    .limit(1);
  return group?.channelId;
}

async function channelIsThere(
  database: Database,
  channelId: string | undefined,
): Promise<boolean> {
  if (!channelId) return false;
  const [channel] = await database
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.id, channelId), isNull(channels.deletedAt)))
    .limit(1);
  return channel !== undefined;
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
