import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray } from "drizzle-orm";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import {
  PERSON_QUESTION_WAITING,
  resumePersonQuestion,
} from "../src/approvals/question-resume";
import {
  createApprovalQuestions,
  type PersonQuestion,
  personQuestionSchema,
} from "../src/approvals/questions";
import { createApprovalService } from "../src/approvals/service";
import type { ApprovalStore } from "../src/approvals/types";
import type { ChannelStore } from "../src/channels/routes";
import { createDatabase } from "../src/db/client";
import { users } from "../src/db/schema/core";
import { workItems } from "../src/db/schema/work";
import { createLegalConsent } from "../src/legal/consent";
import { CONSENT_DUE_MESSAGE, configureConsentGate } from "../src/legal/gate";
import { responsibilityTools } from "../src/responsibilities/tools";
import type {
  Responsibility,
  ResponsibilityStore,
} from "../src/responsibilities/types";
import { ResponsibilityNotFoundError } from "../src/responsibilities/types";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A responsibility's run asked the person a question; the person answered on the Bot's page. The answer
 * must resume that responsibility's work, with its tools and initiator, in the same conversation.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `question-${randomUUID()}`;
const owner = `${prefix}-owner`;
const questions = createApprovalQuestions(database, async () => undefined);
const keys: string[] = [];
/** The owner's questions and answers are read and written as the owner. */
const asOwner = <T>(work: () => T) => runAsTenant(owner, work);
/** As the server's loops run (`work/loop.ts`). */
const platform = <T>(work: () => T) => runAsTenant("platform", work);

beforeAll(async () => {
  // The account is a deployment row.
  await runAsTenant("platform", () =>
    database
      .insert(users)
      .values({ id: owner, email: `${owner}@example.test` }),
  );
});
afterAll(async () => {
  if (keys.length)
    await asOwner(() =>
      database
        .delete(workItems)
        .where(
          and(
            inArray(workItems.kind, ["person.question", "person.response"]),
            inArray(workItems.key, keys),
          ),
        ),
    );
  await runAsTenant("platform", () =>
    database.delete(users).where(eq(users.id, owner)),
  );
  await database.$client.close();
});

const responsibility: Responsibility = {
  id: `${prefix}-lunch`,
  ownerUserId: owner,
  agentId: "general-assistant",
  channelId: `${prefix}-channel`,
  threadId: `${prefix}-thread`,
  title: "Order lunch",
  instruction: "Ask what I want for lunch and record it.",
  successCriteria: "Lunch choice recorded",
  subscriptions: [],
  recurring: false,
  trial: false,
  status: "active",
  progress: "",
  lastResult: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  completedAt: null,
} as Responsibility;

const question = (over: Partial<PersonQuestion> = {}): PersonQuestion => ({
  actorId: owner,
  botId: "general-assistant",
  threadId: responsibility.threadId,
  runId: randomUUID(),
  question: "What would you like for lunch?",
  mode: "completed_question",
  initiator: { kind: "responsibility", id: responsibility.id },
  ...over,
});

const ANSWERED_AT = "2026-12-26T09:00:00.000Z";

test("the question's initiator survives being asked and answered", async () => {
  const key = randomUUID();
  keys.push(key);
  await asOwner(() =>
    database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: question(),
    }),
  );
  expect(
    (await asOwner(() => questions.list(owner))).some(
      (entry) => entry.id === key,
    ),
  ).toBeTrue();
  const before = Date.now();
  await asOwner(() => questions.respond(owner, key, "Ramen, please."));
  const [response] = await asOwner(() =>
    database
      .select()
      .from(workItems)
      .where(
        and(eq(workItems.kind, "person.response"), eq(workItems.key, key)),
      ),
  );
  if (!response) throw new Error("the answer was not queued");
  const saved = response.payload as { question: unknown; answeredAt: string };
  expect(personQuestionSchema.parse(saved.question).initiator).toEqual({
    kind: "responsibility",
    id: responsibility.id,
  });
  // When they answered, for the turn that may have to wait its turn (`threads/called-off.ts`).
  const answeredAt = Date.parse(saved.answeredAt);
  expect(answeredAt).toBeGreaterThan(before - 1000);
  expect(answeredAt).toBeLessThan(Date.now() + 1000);
});

test("an answer from somebody who has yet to agree to the terms is refused and leaves the question open, to answer once they agree", async () => {
  const key = randomUUID();
  keys.push(key);
  await asOwner(() =>
    database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: question(),
    }),
  );
  const service = createApprovalService({} as ApprovalStore, questions);
  const isOpen = async () =>
    (await asOwner(() => questions.list(owner))).some(({ id }) => id === key);
  const answers = () =>
    asOwner(() =>
      database
        .select({ payload: workItems.payload })
        .from(workItems)
        .where(
          and(eq(workItems.kind, "person.response"), eq(workItems.key, key)),
        ),
    );
  const legal = createLegalConsent(database, {
    version: `question-${randomUUID()}`,
    contentDigest: "digest",
  });
  configureConsentGate(legal);
  try {
    for (const inConversation of [false, true])
      await expect(
        asOwner(() =>
          service.answerQuestion(owner, key, "Soba.", { inConversation }),
        ),
      ).rejects.toMatchObject({
        name: "ApprovalRefusedError",
        message: CONSENT_DUE_MESSAGE,
      });
    expect(await isOpen()).toBe(true);
    expect(await answers()).toEqual([]);

    await legal.accept(owner);
    await asOwner(() => service.answerQuestion(owner, key, "Udon."));
    expect(await isOpen()).toBe(false);
    expect(await answers()).toMatchObject([{ payload: { response: "Udon." } }]);
  } finally {
    configureConsentGate(undefined);
  }
});

test("an answer to a responsibility's question resumes it with its own tools, run and initiator", async () => {
  const recorded: unknown[] = [];
  const store = {
    get: async (ownerUserId: string, id: string) => {
      if (ownerUserId !== owner || id !== responsibility.id)
        throw new ResponsibilityNotFoundError();
      return responsibility;
    },
    listRuns: async () => [{ id: "run-latest" }, { id: "run-older" }],
    // Done once: nothing runs it again, so its run may complete it.
    repeats: async () => null,
    recordProgress: async (...args: unknown[]) => {
      recorded.push(args);
      return { ok: true };
    },
  } as unknown as ResponsibilityStore;
  const plain: TurnRunner = async () => {
    throw new Error("the ordinary runner must not be used");
  };
  let turn: Parameters<TurnRunner>[0] | undefined;
  let toldTools: unknown;
  const outcome = await resumePersonQuestion({
    ownerUserId: owner,
    question: question(),
    response: "Ramen, please.",
    answeredAt: ANSWERED_AT,
    messageId: "person-response:1",
    runTurn: plain,
    responsibilities: store,
    // The same construction the process uses: the responsibility's tools bound to its latest run.
    responsibilityTurn: ({
      responsibility: goal,
      responsibilityRunId,
      initiator,
    }) => {
      toldTools = initiator;
      const tools = responsibilityTools({
        store,
        engine: { ingest: async () => ({}) as never },
        ownerUserId: goal.ownerUserId,
        agentId: goal.agentId,
        channelId: goal.channelId,
        ...(responsibilityRunId ? { responsibilityRunId } : {}),
      });
      return async (input) => {
        turn = input;
        const report = tools.find(
          (tool) => tool.name === "report_goal_progress",
        );
        if (!report) throw new Error("report_goal_progress missing");
        await report.execute({
          id: goal.id,
          summary: "Lunch: ramen",
          complete: true,
        });
        return { replyText: "Ramen it is. Recorded." };
      };
    },
  });
  expect(outcome).toEqual({
    replyText: "Ramen it is. Recorded.",
    responsibilityId: responsibility.id,
  });
  const initiator = {
    kind: "responsibility",
    id: responsibility.id,
    resumed: { at: ANSWERED_AT, said: true },
  };
  // The tools the turn acts with are told the same: a step on the computer counts from the answer.
  expect(toldTools).toEqual(initiator);
  expect(turn).toMatchObject({
    ownerUserId: owner,
    routineId: responsibility.id,
    agentId: "general-assistant",
    threadId: responsibility.threadId,
    initiator,
    userMessage: {
      id: "person-response:1",
      role: "user",
      content: expect.stringContaining("Ramen, please."),
    },
  });
  // Progress is recorded against the responsibility's latest run, which is what completes it.
  expect(recorded).toEqual([
    [
      owner,
      responsibility.id,
      { summary: "Lunch: ramen", complete: true, sourceRunId: "run-latest" },
      "general-assistant",
    ],
  ]);
});

/*
 * The run that asked is suspended, waiting for this answer. It is resumed rather than a second,
 * detached turn run beside it: the detached turn could read the answer, but its progress was refused
 * by the real store because the run it named had already finished, and the goal never completed.
 */
test("an answer resumes the responsibility run that is waiting for it", async () => {
  const resumed: unknown[] = [];
  const store = {
    get: async () => responsibility,
    listRuns: async () => [
      {
        id: "run-asked",
        status: "waiting",
        waiting: { kind: PERSON_QUESTION_WAITING },
      },
    ],
    resumeWaiting: async (...args: unknown[]) => {
      resumed.push(args);
      return true;
    },
  } as unknown as Pick<
    ResponsibilityStore,
    "get" | "listRuns" | "resumeWaiting"
  >;
  const never: TurnRunner = async () => {
    throw new Error("no detached turn may run");
  };
  const outcome = await resumePersonQuestion({
    ownerUserId: owner,
    question: question(),
    response: "Latte, please.",
    answeredAt: "2026-12-01T08:00:00.000Z",
    messageId: "person-response:2",
    runTurn: never,
    responsibilities: store,
    responsibilityTurn: () => never,
  });
  expect(outcome).toEqual({
    replyText: "",
    responsibilityId: responsibility.id,
  });
  expect(resumed).toEqual([
    [
      owner,
      "run-asked",
      { content: "The person answered: Latte, please." },
      { said: true, at: "2026-12-01T08:00:00.000Z" },
    ],
  ]);
});

test("an answer cannot be pointed at another person's responsibility or another conversation", async () => {
  const store = {
    get: async (ownerUserId: string, id: string) => {
      if (id !== responsibility.id) throw new ResponsibilityNotFoundError();
      return { ...responsibility, ownerUserId };
    },
    listRuns: async () => [],
    // Never reached: both cases below are refused on their own grounds, before any continuation.
    // Present because the continuation path asks for it, and loud so that a refusal which stopped
    // refusing shows up as this sentence rather than as a quietly resumed run.
    resumeWaiting: async () => {
      throw new Error("an answer this test rejects was resumed anyway");
    },
  } as unknown as Pick<
    ResponsibilityStore,
    "get" | "listRuns" | "resumeWaiting"
  >;
  const never = () => {
    throw new Error("must not run");
  };
  await expect(
    resumePersonQuestion({
      ownerUserId: owner,
      question: question({
        initiator: { kind: "responsibility", id: "theirs" },
      }),
      response: "x",
      messageId: "m",
      runTurn: never,
      responsibilities: store,
      responsibilityTurn: never,
    }),
  ).rejects.toBeInstanceOf(ResponsibilityNotFoundError);
  await expect(
    resumePersonQuestion({
      ownerUserId: owner,
      question: question({ threadId: "another-thread" }),
      response: "x",
      messageId: "m",
      runTurn: never,
      responsibilities: store,
      responsibilityTurn: never,
    }),
  ).rejects.toThrow("does not belong to this goal");
});

test("other questions keep the initiator they were asked under, with when its person answered", async () => {
  const seen: unknown[] = [];
  const runTurn: TurnRunner = async (input) => {
    seen.push(input.initiator);
    return { replyText: "ok" };
  };
  for (const initiator of [
    undefined,
    { kind: "routine" as const, id: "routine-1" },
    // Asked by a turn that had itself gone on from an earlier answer: this is the later one.
    {
      kind: "routine" as const,
      id: "routine-1",
      resumed: { at: "2026-01-01T00:00:00Z", said: true as const },
    },
  ])
    await resumePersonQuestion({
      ownerUserId: owner,
      question: question({ initiator }),
      response: "yes",
      answeredAt: ANSWERED_AT,
      messageId: "m",
      runTurn,
    });
  const resumed = { at: ANSWERED_AT, said: true };
  expect(seen).toEqual([
    { kind: "person", resumed },
    { kind: "routine", id: "routine-1", resumed },
    { kind: "routine", id: "routine-1", resumed },
  ]);
});

/*
 * One loop carried every person's answers on, one after another, so a conversation whose turn took
 * minutes held up everybody else's answer. An answer has one try, so two of one conversation must
 * still not start together: the second would find the conversation busy and be lost.
 */
test("one conversation's long turn holds up no other answer, and its own next answer waits for it", async () => {
  const answered = async (threadId: string) => {
    const key = randomUUID();
    keys.push(key);
    await asOwner(() =>
      database.insert(workItems).values({
        kind: "person.question",
        key,
        payload: question({ threadId, initiator: { kind: "deployment" } }),
      }),
    );
    await asOwner(() => questions.respond(owner, key, "Yes."));
    return key;
  };
  const slowThread = `${prefix}-slow`;
  await answered(slowThread);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const ran: string[] = [];
  const answeredAt: unknown[] = [];
  const worker = createPersonResponseTick({
    approvalQueue: createWorkQueue(database),
    personResponseOwner: prefix,
    database,
    authoriseQuestion: async () => undefined,
    approvalContinuationRunner: async ({ threadId, initiator }) => {
      if (threadId.startsWith(prefix)) ran.push(threadId);
      answeredAt.push(initiator?.resumed?.at);
      if (threadId === slowThread && ran.length === 1) {
        entered.resolve();
        await gate.promise;
      }
      return { replyText: "" };
    },
    responsibilityStore: {} as ResponsibilityStore,
    responsibilityAnswerTurn: () => {
      throw new Error("no responsibility asked these");
    },
    sourceForCoordinationRun: async () => null,
    channelStore: {} as ChannelStore,
    actorFor: async (id) => ({ id, role: "user" }),
    notify: async () => undefined,
  });

  /** Passes of the loop, until ours has run: an answer another test left behind may come first. */
  const passes = async (ours: number) => {
    for (let pass = 0; pass < 50 && ran.length < ours; pass++)
      await platform(worker);
  };
  const first = passes(1);
  await Promise.race([entered.promise, first]);
  await answered(slowThread);
  await answered(`${prefix}-quick`);
  try {
    await passes(2);
    await platform(worker);
    expect(ran).toEqual([slowThread, `${prefix}-quick`]);
  } finally {
    gate.resolve();
    await first;
  }
  await passes(3);
  expect(ran).toEqual([slowThread, `${prefix}-quick`, slowThread]);
  expect(answeredAt).not.toContain(undefined);
});
