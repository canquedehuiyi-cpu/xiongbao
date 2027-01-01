import { answerToQuestion } from "@xiongbao/shared/question-answer";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { questionPartSchema } from "../agents/escalation";
import { groupSourceForRun, submitGroupTurn } from "../channels/group";
import type { Database } from "../db/client";
import { workItems } from "../db/schema/work";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { currentSignIn, presentWithOwn } from "../tenant/sign-in-frame";
import { VOIDED_REASON, VOIDED_STEP } from "../tenant/voided";
import { momentAgo } from "../threads/called-off";
import {
  DECISION_REVIEW_NEEDED,
  refusedAtCut,
  reviewNeeded,
  SIGN_IN_AGAIN,
} from "../xiongbao-account/sign-in";
import {
  ApprovalNotFoundError,
  ApprovalRefusedError,
  type ApprovalVia,
} from "./types";

/** What starts a run, apart from another employee handing it on. */
const CAUSES = [
  z.object({
    kind: z.literal("person"),
    // Asked in a chat app's group: the answer resumes it there, still without private memory.
    audience: z.literal("im_group").optional(),
  }),
  z.object({ kind: z.literal("deployment") }),
  z.object({ kind: z.literal("routine"), id: z.string().min(1) }),
  z.object({
    kind: z.literal("responsibility"),
    id: z.string().min(1),
    // A goal on trial stays one wherever its run is written down and read back.
    trial: z.literal(true).optional(),
  }),
  z.object({ kind: z.literal("memory"), id: z.string().min(1) }),
] as const;
const questionSchema = z.object({
  actorId: z.string().min(1),
  botId: z.string().min(1),
  threadId: z.string().min(1),
  runId: z.string().min(1),
  question: z.string().min(1).max(6000),
  why: z.string().max(6000).optional(),
  /** The separate decisions inside the question, each answered on its own. */
  parts: z.array(questionPartSchema).max(6).optional(),
  mode: z.literal("completed_question"),
  /**
   * The key of the card the question parked, written when that is not `runId`: a turn carried on after
   * an approval works on the first turn's card (审计 F04). Server-written by `parkRun`, never asked for.
   */
  cardRef: z.string().min(1).optional(),
  /**
   * The id its answer is stored under in the conversation, when that is not the first one's: set when
   * an answer was given back (`reopen.ts`). Server-written, never asked for.
   */
  answerId: z.string().min(1).optional(),
  sourceBotId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  /**
   * What started the run that asked. Kept so the answer resumes that run's work as the same kind of
   * turn: a responsibility's question comes back to the responsibility, with its tools.
   */
  initiator: z
    .discriminatedUnion("kind", [
      ...CAUSES,
      z.object({
        kind: z.literal("handoff"),
        id: z.string().min(1),
        // What it was handed on from: switched off, nobody wants the rest of it either.
        origin: z.discriminatedUnion("kind", CAUSES).optional(),
      }),
    ])
    .optional(),
});
export const personQuestionSchema = questionSchema;
export type PersonQuestion = z.infer<typeof questionSchema>;
/** The key of the board card a question waits on. */
export const questionCardRef = (question: PersonQuestion) =>
  question.cardRef ?? question.runId;
/**
 * The id a question's answer is stored under in the conversation. A conversation keeps the first
 * message it holds under an id, so an answer given again after the first was given back needs its own.
 */
export const questionAnswerId = (
  key: string,
  question?: Pick<PersonQuestion, "answerId">,
) => question?.answerId ?? `person-response:${key}`;
export const questionConversationBot = (question: PersonQuestion) =>
  question.sourceBotId ?? question.botId;
/**
 * Whether an answer given in the open conversation goes on there, as that conversation's next turn.
 *
 * A question a person's own turn asked is answered by the person's next turn, and the screen they
 * typed it on is where that turn belongs: run there, it streams its steps as they happen, has a Stop,
 * and has every tool the conversation's turns have. Resumed here instead, it ran headless and the
 * screen showed only "reading your answer" until the whole turn was over.
 *
 * A question asked under anything else (a routine, a responsibility, a hand-off) still comes back
 * here: its answer resumes that run's work with that run's own tools and initiator, which the
 * conversation's turn does not have.
 */
export const questionContinuesInConversation = (question: PersonQuestion) =>
  question.initiator === undefined || question.initiator.kind === "person";
export const questionResponseMessage = (
  question: PersonQuestion,
  response: string,
  id: string,
) => ({
  id,
  role: "user" as const,
  content: answerToQuestion(question.question, response),
});
/** Answered once, and given back when the person's 熊宝 account was cut (`reopen.ts`). */
const wasReopened = (payload: unknown): boolean =>
  (payload as { reopened?: unknown } | null)?.reopened === true;
/**
 * A waiting question as the person's inbox lists it, or null for a row that is not one.
 *
 * `conversationBotId` is the Bot whose conversation the question belongs to: for a hand-off, the Bot
 * that handed the work on, not the one that asked. It is the Bot the attention badge and the Bot's
 * activity count the question under, so a screen showing one Bot's questions filters on it.
 */
export function listedQuestion(row: {
  key: string;
  payload: unknown;
  createdAt: Date;
}) {
  const value = questionSchema.safeParse(row.payload);
  return value.success
    ? {
        id: row.key,
        botId: value.data.botId,
        conversationBotId: questionConversationBot(value.data),
        threadId: value.data.threadId,
        /** The conversation it was asked in, which is where it is answered. */
        channelId: value.data.channelId,
        question: value.data.question,
        why: value.data.why,
        parts: value.data.parts,
        createdAt: row.createdAt,
        ...(value.data.answerId ? { answerId: value.data.answerId } : {}),
        ...(wasReopened(row.payload) ? { reopened: true as const } : {}),
      }
    : null;
}
export type ApprovalQuestions = ReturnType<typeof createApprovalQuestions>;
/**
 * Spec I3 / A8 for questions: a run that stops to ask its person parks its board card in 需要操作, the
 * way an approval does, and the person's answer moves it back to 进行中.
 *
 * The card is keyed by the question's own key (`pendingApprovalId`), so the board can tell which open
 * question a card is waiting on, and `resumed` moves exactly the cards parked on it.
 *
 * WHY THE PARK HAPPENS AFTER `finished`, NOT WHEN THE QUESTION IS SAVED. `ask_person` is answered in
 * `completed_question` mode: the turn that asked goes on to end, and the runner then closes its card
 * with `finished` -- which writes `awaiting_review` and clears `pendingApprovalId`. A park written while
 * the turn was still running would be overwritten by that close every time. So the board is told to
 * park by `parkRun`, which the deployment calls right after a card is finished (see `index.ts`): the
 * last word on a run that left a question open is "it is waiting on you".
 */
export function createApprovalQuestions(
  database: Database,
  authorise: (question: PersonQuestion) => Promise<void>,
  board?: Pick<TaskProjector, "needsAction" | "resumed" | "finished">,
) {
  const owned = (owner: string, key?: string) =>
    and(
      eq(workItems.kind, "person.question"),
      sql`${workItems.payload}->>'actorId' = ${owner}`,
      ...(key ? [eq(workItems.key, key)] : []),
    );
  return {
    /**
     * Park the card of `runRef` on the newest question that run left open, if it left one. Called after
     * the run's card was finished. The tenant the card is parked under is the one on the claimed question
     * row, read in that tenant's frame, never the caller's default.
     */
    async parkRun(input: {
      tenantId: string;
      runRef: string;
      /** The run that asked, when the card is keyed by something else (a carried-on turn's). */
      runId?: string;
    }) {
      if (!board) return false;
      const [open] = await runAsTenant(
        input.tenantId,
        async () =>
          await database
            .select({
              tenantId: workItems.tenantId,
              key: workItems.key,
              askedBy: sql<string>`${workItems.payload}->>'runId'`,
            })
            .from(workItems)
            .where(
              and(
                eq(workItems.kind, "person.question"),
                eq(workItems.tenantId, input.tenantId),
                input.runId
                  ? sql`${workItems.payload}->>'runId' in (${input.runRef}, ${input.runId})`
                  : sql`${workItems.payload}->>'runId' = ${input.runRef}`,
                isNull(workItems.finishedAt),
              ),
            )
            .orderBy(desc(workItems.createdAt))
            .limit(1),
      );
      if (!open) return false;
      // A carried-on turn's question names the card it waits on, so the answer's turn closes that card.
      if (open.askedBy !== input.runRef)
        await runAsTenant(
          open.tenantId,
          async () =>
            await database
              .update(workItems)
              .set({
                payload: sql`${workItems.payload} || jsonb_build_object('cardRef', ${input.runRef}::text)`,
                updatedAt: sql`now()`,
              })
              .where(
                and(
                  eq(workItems.kind, "person.question"),
                  eq(workItems.tenantId, open.tenantId),
                  eq(workItems.key, open.key),
                ),
              ),
        );
      await board.needsAction({
        tenantId: open.tenantId,
        runRef: input.runRef,
        approvalId: open.key,
      });
      return true;
    },
    async list(owner: string) {
      const rows = await database
        .select()
        .from(workItems)
        .where(and(owned(owner), isNull(workItems.finishedAt)))
        .orderBy(desc(workItems.createdAt))
        .limit(100);
      return rows.map(listedQuestion).filter((row) => row !== null);
    },
    /**
     * Answer a question. Resumed here, as a queued turn, unless the answer was given in the open
     * conversation (`inConversation`) and that conversation's next turn is where it belongs
     * (`questionContinuesInConversation`): then the question is closed and the conversation runs
     * the answer as its own turn, which `continueHere` in the result tells it to.
     *
     * A question a Bot asked in a group conversation is answered in that group, wherever the answer
     * was given: the person's words go into the shared transcript, and that Bot answers them in its
     * next group turn, told what they answer. Resumed here instead, the Bot's reply went to its own
     * thread and never reached the group the question was asked in.
     */
    async respond(
      owner: string,
      id: string,
      response: string,
      {
        inConversation = false,
        via,
      }: { inConversation?: boolean; via?: ApprovalVia } = {},
    ): Promise<
      { id: string; queued: true } | { id: string; continueHere: true }
    > {
      const answer = z.string().trim().min(1).max(6000).parse(response);
      const [current] = await database
        .select()
        .from(workItems)
        .where(owned(owner, id))
        .limit(1);
      if (!current) throw new ApprovalNotFoundError();
      const parsed = questionSchema.safeParse(current.payload);
      if (!parsed.success)
        throw new ApprovalRefusedError(
          "This question has no completed conversation to continue.",
        );
      await authorise(parsed.data);
      const group = await groupSourceForRun(database, {
        threadId: parsed.data.threadId,
        actorId: owner,
        botId: questionConversationBot(parsed.data),
      });
      // 从聊天软件来答的查不到登录，照旧；网页上的，断开以后只收原来的登录。
      const found = await currentSignIn(owner);
      const signedIn = via === "web" || found === "xiongbao" ? found : "own";
      const reviewed = await presentWithOwn(owner);
      // The tenant of the row claimed and locked below, for the board after the commit.
      let claimedTenant: string | undefined;
      let question: PersonQuestion = parsed.data;
      const outcome = await database.transaction(async (tx) => {
        if (await refusedAtCut(tx, owner, signedIn))
          throw new ApprovalRefusedError(reviewNeeded(SIGN_IN_AGAIN));
        const [row] = await tx
          .select()
          .from(workItems)
          .where(owned(owner, id))
          .for("update")
          .limit(1);
        if (!row) throw new ApprovalNotFoundError();
        if (row.finishedAt)
          throw new ApprovalRefusedError(
            row.lastError === VOIDED_REASON
              ? VOIDED_STEP
              : "You already answered this question.",
          );
        if (!reviewed && wasReopened(row.payload))
          throw new ApprovalRefusedError(reviewNeeded(DECISION_REVIEW_NEEDED));
        claimedTenant = row.tenantId;
        // The question as locked: a park that landed since the read above wrote the card it waits on.
        const lockedQuestion = questionSchema.safeParse(row.payload);
        question = lockedQuestion.success ? lockedQuestion.data : parsed.data;
        if (group) {
          await tx
            .update(workItems)
            .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
            .where(owned(owner, id));
          await submitGroupTurn(tx, {
            ownerUserId: owner,
            channelId: group.channelId,
            messageId: questionAnswerId(id, parsed.data),
            agentIds: [group.botId],
            text: answer,
            inResponseTo: parsed.data.question,
          });
          return { id, queued: true as const };
        }
        if (inConversation && questionContinuesInConversation(parsed.data)) {
          await tx
            .update(workItems)
            .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
            .where(owned(owner, id));
          return { id, continueHere: true as const };
        }
        await tx
          .insert(workItems)
          .values({
            kind: "person.response",
            key: id,
            payload: {
              ownerUserId: owner,
              question,
              response: answer,
              // The turn it starts may have to wait, and what they take back meanwhile counts.
              answeredAt: await momentAgo(tx, 0),
              // One conversation's answers are carried on one at a time (`person-response-sweep.ts`).
              threadId: question.threadId,
            },
          })
          .onConflictDoNothing();
        await tx
          .update(workItems)
          .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
          .where(owned(owner, id));
        await tx.execute(
          sql`select pg_notify('xiongbao_work_offered', 'person.response')`,
        );
        return { id, queued: true as const };
      });
      // Answered: every card parked on this question goes back to work (spec I3), after the commit,
      // under the tenant of the row that was claimed and locked above.
      // A board write never decides whether an answer was saved: it is logged, not thrown.
      if (board && claimedTenant) {
        /*
         * The card goes back to work and the answer's turn closes it. Answered in the open conversation,
         * the work goes on as that conversation's next turn, on its own card: nothing would ever close
         * this one, so an untracked card goes to review now (审计 F04). A followed card stays with its
         * Bot: `finished` leaves it alone, and `resumed` has already sent it back to work.
         */
        const moved = (async () => {
          await board.resumed({
            tenantId: claimedTenant,
            approvalId: id,
            failed: false,
          });
          if ("continueHere" in outcome) {
            await board.finished({
              tenantId: claimedTenant,
              runRef: questionCardRef(question),
              onlyUnsettled: true,
            });
          }
        })();
        await moved.catch((error) =>
          console.error("task projection failed", error),
        );
      }
      return outcome;
    },
    /**
     * Put a question down without answering it. The run that asked already finished, so nothing
     * is resumed and nothing is sent to the Bot: the question just stops waiting on the person.
     */
    async dismiss(owner: string, id: string) {
      const [row] = await database
        .update(workItems)
        .set({ finishedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(owned(owner, id), isNull(workItems.finishedAt)))
        .returning({ key: workItems.key });
      if (!row) throw new ApprovalNotFoundError();
      return { id, dismissed: true };
    },
  };
}

/**
 * The board projector the runners write through, with I3's last word added: once a run's card is
 * finished, a question that run left open parks it in 需要操作 (see `createApprovalQuestions`). A failed
 * run is not parked -- the failure is the answer -- and a crew step's card is the pipeline's to move. A
 * park that cannot be written is logged; it never fails the close it follows.
 */
export function withQuestionParking(
  board: TaskProjector,
  questions: Pick<ApprovalQuestions, "parkRun">,
): TaskProjector {
  return {
    ...board,
    async finished(input) {
      await board.finished(input);
      if (input.failed || input.pipelineRunId) return;
      await questions
        .parkRun({
          tenantId: input.tenantId,
          runRef: input.runRef,
          ...(input.runId ? { runId: input.runId } : {}),
        })
        .catch((error) => console.error("task projection failed", error));
    },
  };
}
