import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, desc, eq, sql } from "drizzle-orm";
import { type AuditInitiator, carriedOnBy } from "../audit";
import type { Database } from "../db/client";
import { responsibilities, responsibilityRuns } from "../db/schema";
import type {
  Responsibility,
  ResponsibilityRun,
  ResponsibilityStore,
} from "../responsibilities/types";
import { answerFor } from "../threads/unattended-card";
import {
  type PersonQuestion,
  questionCardRef,
  questionConversationBot,
  questionResponseMessage,
} from "./questions";
import { ApprovalRefusedError } from "./types";

/** The waiting kind a responsibility run is suspended under while its question is unanswered. */
export const PERSON_QUESTION_WAITING = "person_question";

/**
 * Whether a goal's run waits for the answer to this very question: another of its runs may have asked
 * something as well. One saved without the turn that asked is taken to.
 */
const waitsFor = (
  waiting: ResponsibilityRun["waiting"],
  question: PersonQuestion,
) => {
  if (waiting?.kind !== PERSON_QUESTION_WAITING) return false;
  const asked = waiting.continuation as { runId?: string } | undefined;
  return !asked?.runId || asked.runId === question.runId;
};

/**
 * The goal's run that waits for this question's answer, or did when it was ended here. In the person's own
 * frame.
 */
export async function askingRun(
  database: Pick<Database, "select">,
  question: PersonQuestion,
) {
  if (question.initiator?.kind !== "responsibility") return undefined;
  const runs = await database
    .select({
      id: responsibilityRuns.id,
      status: responsibilityRuns.status,
      error: responsibilityRuns.error,
      waiting: responsibilityRuns.waiting,
      goal: responsibilities.status,
    })
    .from(responsibilityRuns)
    .innerJoin(
      responsibilities,
      eq(responsibilities.id, responsibilityRuns.responsibilityId),
    )
    .where(
      and(
        eq(responsibilities.id, question.initiator.id),
        sql`${responsibilityRuns.waiting}->>'kind' = ${PERSON_QUESTION_WAITING}`,
      ),
    )
    .orderBy(desc(responsibilityRuns.createdAt));
  return runs.find(({ waiting }) => waitsFor(waiting, question));
}

/**
 * A person's answer to a Bot's question, resumed as the same kind of turn that asked it.
 *
 * The answer goes back into the same conversation as a user message either way. What differs is the
 * turn around it: a question asked by a responsibility's run must come back to that responsibility,
 * run with its tools (`report_goal_progress` bound to its latest run) and its initiator,
 * or the Bot can read the answer but cannot record progress or complete the goal it was working on.
 * A question from anything else keeps the initiator it was asked under rather than becoming a
 * person's own turn.
 */
export async function resumePersonQuestion(input: {
  ownerUserId: string;
  question: PersonQuestion;
  response: string;
  /** When they answered, which may be a while ago. Absent for an answer saved by an earlier version. */
  answeredAt?: string | undefined;
  messageId: string;
  /** The ordinary headless runner: computer tools, the question's own initiator. */
  runTurn: TurnRunner;
  responsibilities?: Pick<
    ResponsibilityStore,
    "get" | "listRuns" | "resumeWaiting"
  >;
  /** A runner carrying the responsibility's own tools, bound to one of its runs. */
  responsibilityTurn?: (goal: {
    responsibility: Responsibility;
    responsibilityRunId: string | undefined;
    initiator: AuditInitiator;
  }) => TurnRunner;
}): Promise<{ replyText: string; stopped?: true; responsibilityId?: string }> {
  const { question, ownerUserId } = input;
  if (question.actorId !== ownerUserId)
    throw new ApprovalRefusedError("The saved question owner does not match.");
  const agentId = questionConversationBot(question);
  const userMessage = questionResponseMessage(
    question,
    input.response,
    input.messageId,
  );
  const answered = {
    said: true as const,
    ...(input.answeredAt ? { at: input.answeredAt } : {}),
  };
  const initiator = carriedOnBy(question.initiator, answered);
  // What was done before the question is known by the work that asked it.
  const goingOn = <T>(turn: () => T) =>
    answerFor(questionCardRef(question), turn);
  if (
    initiator.kind === "responsibility" &&
    input.responsibilities &&
    input.responsibilityTurn
  ) {
    // Owner-scoped: another person's responsibility id is not found.
    const responsibility = await input.responsibilities.get(
      ownerUserId,
      initiator.id,
    );
    if (
      responsibility.threadId !== question.threadId ||
      responsibility.agentId !== agentId
    )
      throw new ApprovalRefusedError(
        "That answer does not belong to this goal's conversation.",
      );
    const runs = await input.responsibilities.listRuns(
      ownerUserId,
      responsibility.id,
    );
    const [latest] = runs;
    const asking = runs.find(
      ({ status, waiting }) =>
        status === "waiting" && waitsFor(waiting, question),
    );
    /*
     * The run that asked is waiting for exactly this: resume it, with the answer as its question's
     * result. It runs again as the responsibility's current run, so it may record progress and
     * complete, and its reply goes wherever a responsibility's replies go.
     */
    if (asking) {
      await input.responsibilities.resumeWaiting(
        ownerUserId,
        asking.id,
        { content: `The person answered: ${input.response}` },
        answered,
      );
      return { replyText: "", responsibilityId: responsibility.id };
    }
    // Whether the goal is on trial is the goal's now, not what it was when the question was asked.
    const goals = carriedOnBy(
      {
        kind: "responsibility",
        id: responsibility.id,
        ...(responsibility.trial ? { trial: true as const } : {}),
      },
      answered,
    );
    const run = input.responsibilityTurn({
      responsibility,
      responsibilityRunId: latest?.id,
      initiator: goals,
    });
    const outcome = await goingOn(() =>
      run({
        ownerUserId,
        routineId: responsibility.id,
        agentId,
        threadId: question.threadId,
        initiator: goals,
        instruction: "",
        userMessage,
      }),
    );
    return { ...outcome, responsibilityId: responsibility.id };
  }
  return goingOn(() =>
    input.runTurn({
      ownerUserId,
      routineId: "person-response",
      agentId,
      threadId: question.threadId,
      initiator,
      instruction: "",
      userMessage,
    }),
  );
}
