import { randomUUID } from "node:crypto";
import { replyShown } from "@xiongbao/shared/run-stop";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { z } from "zod";
import type { RunAssertion } from "../agents/callback-token";
import type { AgentActor } from "../agents/profile-types";
import type { AuditInitiator } from "../audit";
import type { ChannelStore } from "../channels/routes";
import type { Database } from "../db/client";
import type { DeliveryScope } from "../delivery/types";
import { endAnsweredRun } from "../responsibilities/account-cut";
import type { ResponsibilityStore } from "../responsibilities/types";
import type { TaskProjector } from "../tasks/projector";
import { runAsClaimedTenant } from "../tenant/context";
import { stoppedInQueue } from "../tenant/sign-in-frame";
import { VOIDED_REASON } from "../tenant/voided";
import { arrangementOf, calledOff, notGoneOn } from "../threads/called-off";
import {
  ASK_AGAIN_MS,
  conversationBusy,
  surelyWritten,
} from "../threads/one-at-a-time";
import { holdWhileWorking } from "../work/loop";
import type { WorkQueue } from "../work/queue";
import { claimInLine, putInLine } from "./lines";
import { askingRun, resumePersonQuestion } from "./question-resume";
import {
  type PersonQuestion,
  personQuestionSchema,
  questionAnswerId,
  questionCardRef,
  questionConversationBot,
} from "./questions";
import { ApprovalRefusedError } from "./types";

const clip = (text: string, limit: number) => {
  const whole = Array.from(text);
  return whole.length > limit ? `${whole.slice(0, limit).join("")}…` : text;
};

/** Nothing of it ran: the answer waits, as for a conversation in use, and it is no failed try. */
const notYet = (reason: string) =>
  Object.assign(new Error(reason), { name: "ThreadBusyError" });

/**
 * One pass of the person-response loop: claim a person's answer to a Bot's question, check the
 * question still belongs where it was asked, resume the turn that asked it, and post the reply
 * back to the channel the question came from.
 *
 * Moved out of index.ts verbatim. `notify` is taken as a function because index.ts assigns
 * delivery after this loop is created: the loop reads it when it runs, never when it is built.
 *
 * WHOSE ANSWER THIS IS comes from the row the queue handed out, never from the payload (G01): the
 * route the person answered through offered it in their own frame, so the database stamped their
 * tenant on it. A row stamped as nobody's, or naming somebody else, is ended and never run. The
 * resumed turn is told that tenant, since this loop claims it on a timer and has none of its own.
 *
 * With a `board` (this product's task board, spec I3), the card that asked goes on to the review lane
 * once the answer's turn has replied.
 *
 * AN ANSWER MAY WAIT, for another turn in its conversation, and its person may take the work back meanwhile
 * (`threads/called-off.ts`). No turn begins then, and they are told, with their answer.
 */
export function createPersonResponseTick(deps: {
  approvalQueue: WorkQueue;
  /** This process, as the queue names it; each claim adds an id of its own. */
  personResponseOwner: string;
  database: Database;
  authoriseQuestion: (question: PersonQuestion) => Promise<unknown>;
  approvalContinuationRunner: TurnRunner;
  responsibilityStore: ResponsibilityStore;
  responsibilityAnswerTurn: NonNullable<
    Parameters<typeof resumePersonQuestion>[0]["responsibilityTurn"]
  >;
  sourceForCoordinationRun: (
    run: RunAssertion,
  ) => Promise<{ channelId: string } | null | undefined>;
  channelStore: ChannelStore;
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  notify: (
    scope: DeliveryScope,
    input: { id: string; text: string; kind: "reply" },
  ) => Promise<void>;
  board?: Pick<TaskProjector, "finished">;
  /** One line of a Bot in its own conversation. False: the conversation is mid-run, and it is said later. */
  say?: (line: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }) => Promise<unknown>;
  /** Whether this person's account is disabled now (`accessLost`, tenant/access.ts). */
  accessLost?: (ownerUserId: string) => Promise<boolean>;
  /** The crew's run that asked was called off by its person since: their answer carries nothing on. */
  calledOff?: (
    tenantId: string,
    initiator: AuditInitiator | undefined,
  ) => Promise<boolean>;
  /** An answer its person's 熊宝 account was cut on goes back to them (`reopenStoppedAnswer`). */
  reopen?: (item: {
    key: string;
    tenantId: string;
    claimedBy: string;
  }) => Promise<void>;
}): () => Promise<void> {
  const {
    approvalQueue,
    authoriseQuestion,
    approvalContinuationRunner,
    responsibilityStore,
    responsibilityAnswerTurn,
    sourceForCoordinationRun,
    channelStore,
    actorFor,
  } = deps;
  const leaseMs = 10 * 60_000;
  /**
   * The turn an answer started did not get through it, and nothing starts it again: the card that asked,
   * moved back to 进行中 by the answer, is not left there with nobody on it. One that stopped to ask
   * again waits on a card of its own, so the one that asked first has been handed on and goes to review,
   * as it does for an answer given in the open conversation. A responsibility's run closes its own.
   */
  const leftUndone = async (
    tenantId: string,
    item: { payload: { question?: unknown } },
    error: unknown,
  ): Promise<void> => {
    const asked = personQuestionSchema.safeParse(item.payload.question);
    if (!asked.success || asked.data.initiator?.kind === "responsibility")
      return;
    await deps.board
      ?.finished({
        tenantId,
        runRef: questionCardRef(asked.data),
        stopped: !(error instanceof HeadlessToolSuspension),
        onlyUnsettled: true,
      })
      .catch((failed) => console.error("task projection failed", failed));
  };
  /**
   * Taken back since they answered, a while ago as it may be: told where it was asked, with their answer,
   * which is nowhere in the conversation yet, and whatever waited for it is closed. False: it is to go on.
   */
  const takenBack = async (
    tenantId: string,
    {
      question,
      response,
      answeredAt,
    }: { question: PersonQuestion; response: string; answeredAt?: string },
    answerId: string,
  ): Promise<boolean> => {
    // Saved by an earlier version, which did not say when.
    if (!answeredAt) return false;
    const scope = {
      agentId: questionConversationBot(question),
      threadId: question.threadId,
    };
    // The answer's only try is not lost to a database that does not answer: nothing began, it is asked later.
    const [taken, waits] = await surelyWritten(
      async () =>
        [
          await calledOff(
            deps.database,
            tenantId,
            {
              ...scope,
              runId: questionCardRef(question),
              by: arrangementOf(question.initiator),
            },
            answeredAt,
            "answered",
          ),
          await askingRun(deps.database, question),
        ] as const,
    ).catch((error: unknown) => {
      throw notYet(error instanceof Error ? error.message : String(error));
    });
    // A goal that is not on takes no answer, and its run would wait for it for ever. Or ended here already,
    // and not told of yet.
    const over =
      (waits?.status === "waiting" && waits.goal !== "active") ||
      waits?.error === notGoneOn("over");
    const why = taken ?? (over ? "over" : undefined);
    if (!why) return false;
    const reason = notGoneOn(why);
    const goalRun =
      waits && (await endAnsweredRun(deps.database, waits.id, reason))
        ? waits.id
        : undefined;
    const close = (
      card: Omit<Parameters<TaskProjector["finished"]>[0], "tenantId">,
    ) =>
      deps.board
        ?.finished({ tenantId, stopped: true, ...card })
        .catch((error) => console.error("task projection failed", error));
    await close({ runRef: questionCardRef(question), onlyUnsettled: true });
    // The half before the question handed its card in, and the work is not done.
    if (goalRun) await close({ runRef: goalRun, keepFailed: true });
    // In full where they can read it again: nothing else shows what they wrote.
    const line = (limit = Number.POSITIVE_INFINITY) => ({
      id: `${answerId}:off`,
      text: `${reason}\n\n问题：${clip(question.question, 500)}\n\n你的回答：${clip(response, limit)}`,
    });
    // A line that cannot be said does not keep the answer open.
    const untold = (error: unknown) =>
      console.error(
        JSON.stringify({
          type: "person-response-off-untold",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    const said = await surelyWritten(async () =>
      deps.say?.({ tenantId, ...scope, ...line() }),
    ).catch(untold);
    if (said === false) throw notYet("The conversation is mid-run.");
    // Answered in WeChat or on the phone: they read there what became of it.
    const tellThere = async () => {
      const source = await sourceForCoordinationRun({
        ...question,
        botId: scope.agentId,
        depth: 0,
      });
      if (source)
        await deps.notify(
          { ownerUserId: tenantId, channelId: source.channelId, ...scope },
          { ...line(2000), kind: "reply" },
        );
    };
    await tellThere().catch(untold);
    return true;
  };
  /** One answer, if one is due. True when it was put back with its line, and the next may be. */
  const carryOne = async (): Promise<boolean> => {
    let putBack = false;
    // An owner per claim, as the approval resume loop's: several workers share this process.
    const personResponseOwner = `${deps.personResponseOwner}:${randomUUID()}`;
    let release: (() => void) | undefined;
    try {
      const [item] = await approvalQueue.claim({
        ...claimInLine("person.response"),
        owner: personResponseOwner,
        leaseMs,
        limit: 1,
      });
      if (!item) return putBack;
      release = holdWhileWorking(approvalQueue, {
        kind: item.kind,
        key: item.key,
        owner: personResponseOwner,
        leaseMs,
      });
      const claimed = await runAsClaimedTenant(
        item,
        item.payload.ownerUserId,
        async (tenantId) => {
          /**
           * The person's account is disabled, or was while the answer's turn ran: the answer is ended with
           * that reason. Put back, it would only use up its one try, and once they are back nothing would
           * say why it was never given (`readTaskStates`, tasks/state.ts).
           */
          const voided = async (): Promise<boolean> => {
            if (!(await deps.accessLost?.(tenantId))) return false;
            await approvalQueue.finish({
              kind: item.kind,
              key: item.key,
              owner: personResponseOwner,
              reason: VOIDED_REASON,
            });
            return true;
          };
          /**
           * The person's 熊宝 account was cut on this answer, now or while its turn ran: theirs to answer
           * again. Not with the whole account disabled, which comes first.
           */
          const givenBack = async (): Promise<boolean> => {
            if (!deps.reopen || !(await stoppedInQueue(tenantId))) return false;
            if (await voided()) return true;
            await deps.reopen({
              key: item.key,
              tenantId,
              claimedBy: personResponseOwner,
            });
            return true;
          };
          try {
            const payload = z
              .object({
                ownerUserId: z.string().min(1),
                // The saved question, initiator included, so the answer resumes the turn that asked.
                question: personQuestionSchema,
                response: z.string().min(1).max(6000),
                answeredAt: z.string().optional(),
              })
              .parse(item.payload);
            if (payload.ownerUserId !== payload.question.actorId)
              throw new ApprovalRefusedError(
                "The saved question owner does not match.",
              );
            putBack = await putInLine(
              approvalQueue,
              item,
              personResponseOwner,
              { threadId: payload.question.threadId },
            );
            if (putBack) return;
            if (await voided()) return;
            if (await givenBack()) return;
            const finish = async () => {
              if (
                !(await approvalQueue.finish({
                  kind: item.kind,
                  key: item.key,
                  owner: personResponseOwner,
                }))
              )
                throw new Error(
                  "The question response lease was lost before completion.",
                );
            };
            if (await deps.calledOff?.(tenantId, payload.question.initiator)) {
              await leftUndone(tenantId, item, undefined);
              await finish();
              return;
            }
            const answerId = questionAnswerId(item.key, payload.question);
            if (await takenBack(tenantId, payload, answerId))
              return await finish();
            await authoriseQuestion(payload.question);
            const outcome = await resumePersonQuestion({
              ownerUserId: payload.ownerUserId,
              question: payload.question,
              response: payload.response,
              answeredAt: payload.answeredAt,
              messageId: answerId,
              runTurn: (turn) =>
                approvalContinuationRunner({ ...turn, tenantId }),
              responsibilities: responsibilityStore,
              responsibilityTurn: (goal) => {
                const run = responsibilityAnswerTurn(goal);
                return (turn) => run({ ...turn, tenantId });
              },
            });
            /*
             * Stopped by the cut: what it had said is in the conversation, the rest is not gone on with. A
             * turn that had said everything before the cut is not asked about: the answer was carried out,
             * and giving it back would have the person answer it a second time.
             */
            if (outcome.stopped && (await givenBack())) return;
            /*
             * Spec I3: the card that asked was moved back to 进行中 when the person answered; the turn
             * the answer started has now replied, so the card goes on to the review lane. A
             * responsibility's own run closes its own card when it finishes, so it is left to do that.
             */
            if (!outcome.responsibilityId && deps.board)
              await deps.board
                .finished({
                  tenantId,
                  runRef: questionCardRef(payload.question),
                  stopped: outcome.stopped,
                  onlyUnsettled: true,
                })
                .catch((error) =>
                  console.error("task projection failed", error),
                );
            const source = await sourceForCoordinationRun({
              ...payload.question,
              botId: questionConversationBot(payload.question),
              depth: 0,
            });
            if (source && outcome.replyText)
              await channelStore.recordActivity(
                await actorFor(payload.ownerUserId),
                source.channelId,
                {
                  text: replyShown(outcome),
                  agentId: questionConversationBot(payload.question),
                  at: new Date(),
                },
                { id: answerId },
              );
            if (source && outcome.replyText)
              await deps.notify(
                {
                  ownerUserId: payload.ownerUserId,
                  channelId: source.channelId,
                  agentId: questionConversationBot(payload.question),
                  threadId: payload.question.threadId,
                },
                {
                  id: answerId,
                  text: replyShown(outcome),
                  kind: "reply",
                },
              );
            await finish();
          } catch (error) {
            if (await voided().catch(() => false)) return;
            // This was its only try, so it goes back now or never.
            if (await givenBack().catch(() => false)) return;
            // Another turn has the conversation: nothing ran, so its one try is given back.
            const busy = conversationBusy(error);
            if (!busy) await leftUndone(tenantId, item, error);
            await approvalQueue.release({
              kind: item.kind,
              key: item.key,
              owner: personResponseOwner,
              delayMs: busy ? ASK_AGAIN_MS : 0,
              reason: error instanceof Error ? error.message : String(error),
              ...(busy ? { uncounted: true } : {}),
            });
            if (busy) return;
            throw error;
          }
        },
      );
      if (!claimed.ran) {
        await approvalQueue.finish({
          kind: item.kind,
          key: item.key,
          owner: personResponseOwner,
        });
        /*
         * Ended, not retried: no frame would ever make this row a person's. Every path that answers
         * runs in the owner's frame, so this is a legacy or misfiled row, reported where an operator
         * looks rather than run as whoever its payload names.
         */
        console.error(
          JSON.stringify({
            type: "person-response-untrusted-tenant",
            key: item.key,
            reason: claimed.reason,
          }),
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "person-response-error",
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        }),
      );
    } finally {
      release?.();
    }
    return putBack;
  };
  return async () => {
    while (await carryOne()) {
      // The next one due.
    }
  };
}
