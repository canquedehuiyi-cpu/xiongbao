import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { PERSON_QUESTION_WAITING } from "../src/approvals/question-resume";
import { createApprovalQuestions } from "../src/approvals/questions";
import type { AuditInitiator } from "../src/audit";
import { createDatabase, type Database } from "../src/db/client";
import {
  agents,
  responsibilityRuns,
  tasks,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { giveUpWaiting } from "../src/devices/queue";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createDelivery } from "../src/tasks/delivery";
import { appendTaskEvent } from "../src/tasks/events";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { writeTakenBack } from "../src/threads/called-off";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A person answers what an employee asked, and the turn that goes on has to wait for its conversation.
 * Meanwhile they press 「停止」, pause the employee, cancel the task or give it to somebody else. The turn
 * began all the same as soon as the conversation was free. The real questions, queue, board, goals and
 * PostgreSQL; only the turn itself is written down instead of run.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const questions = createApprovalQuestions(database, async () => {}, board);
const delivery = createDelivery(database);
configureBotLifecycle({ database });
const suite = randomUUID().slice(0, 8);
const ROUTINE = { kind: "routine", id: "routine_nightly" } as const;
const ANSWER = "发给财务的小李。";

/** Whether another turn has the conversation. */
let busy = false;
let ran: string[] = [];
let said: { id: string; text: string }[] = [];
let told: string[] = [];
/** How often a line cannot be written into the conversation. */
let unsaid = 0;
beforeEach(() => {
  busy = false;
  unsaid = 0;
  ran = [];
  said = [];
  told = [];
});
afterAll(async () => {
  resetBotLifecycleForTests();
  await database.$client.end({ timeout: 5 });
});

async function world(name: string, asking: Database = database) {
  const tenant = `answer-${name}-${suite}`;
  const botId = `${tenant}-bot`;
  const threadId = randomUUID();
  const as = <T>(run: () => Promise<T>) => runAsTenant(tenant, run);
  const goals = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId }),
  });
  await as(async () => {
    await database
      .insert(users)
      .values({ id: tenant, email: `${tenant}@example.test`, name: "Owner" });
    await database
      .insert(agents)
      .values({ id: botId, name: "员工", type: "built_in", configuration: {} });
    await database
      .insert(threads)
      .values({ id: threadId, agentId: botId, messagesSnapshot: [] });
  });

  /** The employee asked something in a turn of its own, whose card waits for the person. */
  const asks = async (
    initiator: AuditInitiator,
    runId: string = randomUUID(),
  ) => {
    const key = randomUUID();
    const taskId = await as(async () => {
      await database
        .insert(threadRuns)
        .values({ id: runId, threadId, agentId: botId });
      const [card] = await database
        .insert(tasks)
        .values({
          title: "发报表",
          source: "routine",
          status: "needs_action",
          executorAgentId: botId,
          threadRef: threadId,
          channelRef: threadId,
          runRef: runId,
          pendingApprovalId: key,
        })
        .returning({ id: tasks.id });
      await database.insert(workItems).values({
        kind: "person.question",
        key,
        payload: {
          mode: "completed_question",
          actorId: tenant,
          botId,
          threadId,
          runId,
          question: "报表发给谁？",
          initiator,
        },
      });
      return card?.id ?? "";
    });
    return {
      key,
      runId,
      taskId,
      answer: (text = ANSWER) => as(() => questions.respond(tenant, key, text)),
      item: async () =>
        (
          await as(() =>
            database
              .select()
              .from(workItems)
              .where(
                and(
                  eq(workItems.kind, "person.response"),
                  eq(workItems.key, key),
                ),
              ),
          )
        )[0],
      card: async () =>
        (
          await as(() =>
            database.select().from(tasks).where(eq(tasks.id, taskId)),
          )
        )[0]?.status,
    };
  };

  const tick = createPersonResponseTick({
    approvalQueue: createWorkQueue(database),
    personResponseOwner: suite,
    database: asking,
    authoriseQuestion: async () => undefined,
    approvalContinuationRunner: async ({ threadId: where, userMessage }) => {
      if (busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      if (where === threadId) ran.push(String(userMessage?.content));
      return { replyText: "好的，已经发了。" };
    },
    responsibilityStore: goals,
    responsibilityAnswerTurn: () => async () => {
      if (busy)
        throw Object.assign(new Error("in use"), { name: "ThreadBusyError" });
      ran.push("the goal's turn");
      return { replyText: "好的，已经发了。" };
    },
    sourceForCoordinationRun: async () => ({ channelId: threadId }),
    channelStore: { recordActivity: async () => undefined } as never,
    actorFor: async (id) => ({ id, role: "user" }),
    notify: async ({ ownerUserId }, { text }) => {
      if (ownerUserId === tenant) told.push(text);
    },
    board,
    say: async ({ tenantId, agentId, threadId: where, id, text }) => {
      if (busy) return false;
      if (unsaid-- > 0) throw new Error("Connection closed");
      expect([tenantId, agentId, where]).toEqual([tenant, botId, threadId]);
      said.push({ id, text });
      return true;
    },
  });
  const by = `user:${tenant}` as const;
  const lifecycle = createBotLifecycleStore(database);
  return {
    tenant,
    botId,
    threadId,
    goals,
    as,
    asks,
    /** The next one due is looked at, whatever it had been put back for. */
    turnComes: async () => {
      await as(() =>
        database
          .update(workItems)
          .set({ runAt: sql`now() - interval '1 day'` })
          .where(eq(workItems.kind, "person.response")),
      );
      await runAsTenant("platform", tick);
    },
    back: {
      stop: () =>
        as(() =>
          database.transaction((transaction) =>
            giveUpWaiting(transaction, tenant, { threadId }),
          ),
        ),
      pause: () => as(() => lifecycle.pause(tenant, botId)),
      pauseAndResume: () =>
        as(async () => {
          await lifecycle.pause(tenant, botId);
          await lifecycle.resume(tenant, botId);
        }),
      cancel: (taskId: string) =>
        as(async () => {
          expect(await delivery.cancelTask(tenant, taskId, by)).not.toBeNull();
        }),
      handOver: (taskId: string) =>
        as(async () => {
          expect(
            await delivery.reassign(tenant, taskId, {
              agentId: `${botId}-2`,
              threadRef: randomUUID(),
              actor: by,
            }),
          ).toMatchObject({ ok: true });
        }),
      routineOff: () =>
        as(() =>
          writeTakenBack(database, tenant, `routine:${ROUTINE.id}`, {
            why: "routine",
          }),
        ),
      /** 「暂不」 on the card that asked for the computer. */
      later: () =>
        as(() =>
          database.transaction((transaction) =>
            giveUpWaiting(transaction, tenant, { cardIn: [threadId] }),
          ),
        ),
      /** Another computer chosen on it. */
      otherComputer: () =>
        as(() =>
          database.transaction((transaction) =>
            giveUpWaiting(transaction, tenant, {
              cardIn: [threadId],
              deviceId: "the-other",
            }),
          ),
        ),
    },
  };
}

const WAYS = {
  stop: "你就按了停止",
  pause: "这位员工就被暂停了",
  pauseAndResume: "这位员工就被暂停了",
  cancel: "这件活就取消或换人接手了",
  handOver: "这件活就取消或换人接手了",
  routineOff: "这个例行任务就停用或删除了",
} as const;

for (const [way, why] of Object.entries(WAYS) as [keyof typeof WAYS, string][])
  test(`answered while the conversation is in use, then ${way}: the turn does not begin, and they are told once`, async () => {
    const here = await world(way);
    const asked = await here.asks(ROUTINE);
    if (way === "cancel" || way === "handOver")
      await here.as(() =>
        database
          .update(tasks)
          .set({ tracked: true })
          .where(eq(tasks.id, asked.taskId)),
      );
    await asked.answer();
    busy = true;
    await here.turnComes();
    expect((await asked.item())?.finishedAt).toBeNull();
    await here.back[way](asked.taskId);
    // The turn in front has not quite ended.
    await here.turnComes();
    expect(said).toEqual([]);
    expect((await asked.item())?.finishedAt).toBeNull();
    busy = false;
    await here.turnComes();
    await here.turnComes();

    expect(ran).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain(why);
    // Nowhere else in the conversation, and wanted there if they have it go on after all.
    expect(said[0]?.text).toContain("报表发给谁？");
    expect(said[0]?.text).toContain(ANSWER);
    expect(told).toEqual([said[0]?.text ?? ""]);
    expect((await asked.item())?.finishedAt).toBeInstanceOf(Date);
    // Not left at 进行中 with nobody on it; handed over, the other employee is.
    if (way !== "handOver") expect(await asked.card()).not.toBe("running");
  });

for (const way of ["cancel", "handOver"] as const)
  test(`asked in a later round of a followed card, and then ${way}: the turn does not begin either`, async () => {
    const here = await world(`round-${way.toLowerCase()}`);
    const asked = await here.asks(ROUTINE);
    // The card is known by the round that took it on; the one that asked is in its history.
    await here.as(async () => {
      const [card] = await database
        .update(tasks)
        .set({ tracked: true, runRef: randomUUID() })
        .where(eq(tasks.id, asked.taskId))
        .returning({ id: tasks.id });
      expect(card).toBeDefined();
      await appendTaskEvent(database, {
        tenantId: here.tenant,
        taskId: asked.taskId,
        kind: "progress",
        actor: `agent:${here.botId}`,
        detail: { runId: asked.runId },
      } as Parameters<typeof appendTaskEvent>[1]);
    });
    await asked.answer();
    await here.back[way](asked.taskId);
    await here.turnComes();
    expect(ran).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain(WAYS[way]);
  });

test("taken back, a long answer is in the conversation in full, also where it could not be written at once", async () => {
  const here = await world("long");
  const asked = await here.asks(ROUTINE);
  const long = "发给财务。".repeat(1_000);
  await asked.answer(long);
  await here.back.stop();
  unsaid = 2;
  await here.turnComes();
  expect(said).toHaveLength(1);
  expect(said[0]?.text).toEndWith(long);
  // On the phone and in WeChat they see that it was taken back, not all they had written.
  expect(told).toHaveLength(1);
  expect(told[0]?.length).toBeLessThan(2_200);
});

for (const way of ["later", "otherComputer"] as const)
  test(`${way === "later" ? "「暂不」" : "another computer"} chosen after the answer is about the computer: the turn goes on`, async () => {
    const here = await world(way);
    const asked = await here.asks(ROUTINE);
    await asked.answer();
    busy = true;
    await here.turnComes();
    await here.back[way]();
    busy = false;
    await here.turnComes();
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain(ANSWER);
    expect(said).toEqual([]);
  });

test("another card of the same conversation cancelled, or given to somebody else: it is not this answer's, which goes on", async () => {
  for (const way of ["cancel", "handOver"] as const) {
    ran = [];
    const here = await world(`other-${way.toLowerCase()}`);
    const asked = await here.asks(ROUTINE);
    const other = await here.asks(ROUTINE);
    await here.as(() =>
      database
        .update(tasks)
        .set({ tracked: true, status: "running", pendingApprovalId: null })
        .where(eq(tasks.id, other.taskId)),
    );
    await asked.answer();
    await here.back[way](other.taskId);
    await here.turnComes();
    expect(ran).toHaveLength(1);
    expect(said).toEqual([]);
  }
});

test("asked by a colleague a routine's work was handed to: switching the routine off holds for them too", async () => {
  const here = await world("handed-on");
  const asked = await here.asks({
    kind: "handoff",
    id: "the-first-bot",
    origin: ROUTINE,
  });
  await asked.answer();
  await here.back.routineOff();
  await here.turnComes();
  expect(ran).toEqual([]);
  expect(said[0]?.text).toContain(WAYS.routineOff);
});

test("taken back before they answered, and still off: what they answered afterwards goes on", async () => {
  const here = await world("before");
  const asked = await here.asks(ROUTINE);
  await here.back.stop();
  await here.back.pauseAndResume();
  await here.back.routineOff();
  await asked.answer();
  await here.turnComes();
  expect(ran).toHaveLength(1);
  expect(said).toEqual([]);
  expect(told).toEqual(["好的，已经发了。"]);
});

test("an answer an earlier version saved does not say when it was given: it goes on", async () => {
  const here = await world("undated");
  const asked = await here.asks(ROUTINE);
  await asked.answer();
  await here.as(() =>
    database
      .update(workItems)
      .set({ payload: sql`${workItems.payload} - 'answeredAt'` })
      .where(
        and(
          eq(workItems.kind, "person.response"),
          eq(workItems.key, asked.key),
        ),
      ),
  );
  await here.back.stop();
  await here.turnComes();
  expect(ran).toHaveLength(1);
  expect(said).toEqual([]);
});

test("stopped, and answered something else since: the later answer goes on", async () => {
  const here = await world("later-answer");
  const first = await here.asks(ROUTINE);
  const second = await here.asks(ROUTINE);
  await first.answer();
  busy = true;
  await here.turnComes();
  await here.back.stop();
  await second.answer();
  busy = false;
  for (let pass = 0; pass < 4; pass++) await here.turnComes();
  expect(ran).toHaveLength(1);
  expect(said).toHaveLength(1);
  expect((await first.item())?.finishedAt).toBeInstanceOf(Date);
  expect((await second.item())?.finishedAt).toBeInstanceOf(Date);
});

test("a goal's question answered, and then stopped, or the goal paused: its run that waits is ended, not left asking for ever", async () => {
  for (const [way, why] of [
    ["stop", "你就按了停止"],
    ["goalOff", "这个长期目标就暂停或删除了"],
    ["goalOffAndOn", "这个长期目标就暂停或删除了"],
    ["goalDone", "这个长期目标已经停下或结束了"],
  ] as const) {
    said = [];
    const here = await world(`goal-${way.toLowerCase()}`);
    const goal = await here.as(() =>
      here.goals.create(here.tenant, {
        agentId: here.botId,
        channelId: here.threadId,
        title: "每周报表",
        instruction: "把报表发出去",
        successCriteria: "发出去了",
        trial: false,
      }),
    );
    const { runIds: [goalRunId = ""] = [] } = await here.as(() =>
      here.goals.ingestEvent({
        ownerUserId: here.tenant,
        responsibilityId: goal.id,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      }),
    );
    const asked = await here.asks(
      { kind: "responsibility", id: goal.id },
      goalRunId,
    );
    // A later run of the goal asked something of its own, and is not this answer's to end.
    await here.as(() =>
      database
        .update(responsibilityRuns)
        .set({
          status: "waiting",
          waiting: {
            kind: PERSON_QUESTION_WAITING,
            continuation: { runId: goalRunId },
          },
        })
        .where(eq(responsibilityRuns.id, goalRunId)),
    );
    const { runIds: [laterRunId = ""] = [] } = await here.as(() =>
      here.goals.ingestEvent({
        ownerUserId: here.tenant,
        responsibilityId: goal.id,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      }),
    );
    expect(laterRunId).not.toBe(goalRunId);
    // Neither is to be begun by whoever sweeps this queue next.
    await here.as(() =>
      database
        .delete(workItems)
        .where(eq(workItems.kind, "responsibility.run")),
    );
    await here.as(() =>
      database
        .update(responsibilityRuns)
        .set({
          status: "waiting",
          waiting: {
            kind: PERSON_QUESTION_WAITING,
            continuation: { runId: laterRunId },
          },
        })
        .where(eq(responsibilityRuns.id, laterRunId)),
    );
    await asked.answer();
    if (way === "stop") await here.back.stop();
    else {
      await here.as(() =>
        here.goals.transition(
          here.tenant,
          goal.id,
          way === "goalDone" ? "completed" : "paused",
        ),
      );
      if (way === "goalOffAndOn")
        await here.as(() =>
          here.goals.transition(here.tenant, goal.id, "active"),
        );
    }
    await here.turnComes();
    expect(ran).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain(why);
    const runs = await here.as(() =>
      database
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.responsibilityId, goal.id)),
    );
    expect(runs.find(({ id }) => id === laterRunId)?.status).toBe("waiting");
    const run = runs.find(({ id }) => id === goalRunId);
    expect(run).toMatchObject({ status: "skipped" });
    expect(run?.error).toContain(why);
    expect(run?.finishedAt).toBeInstanceOf(Date);
  }
});

test("whether it was taken back cannot be asked: nothing begins, and it is asked again", async () => {
  let drops = 2;
  const unsteady = new Proxy(database, {
    get: (whole, name: keyof Database) =>
      name === "execute" && drops-- > 0
        ? () => Promise.reject(new Error("Connection closed"))
        : whole[name],
  });
  const here = await world("unsure", unsteady);
  const asked = await here.asks(ROUTINE);
  await asked.answer();
  await here.back.stop();
  await here.turnComes();
  expect(drops).toBeLessThan(0);
  expect(ran).toEqual([]);
  expect(said).toHaveLength(1);
});

test("nor for as long as one look lasts: the answer is not used up, and goes on later", async () => {
  let down = true;
  const here = await world(
    "down",
    new Proxy(database, {
      get: (whole, name: keyof Database) =>
        name === "execute" && down
          ? () => Promise.reject(new Error("Connection closed"))
          : whole[name],
    }),
  );
  const asked = await here.asks(ROUTINE);
  await asked.answer();
  await here.turnComes();
  expect(ran).toEqual([]);
  expect(await asked.item()).toMatchObject({ finishedAt: null, attempts: 0 });
  expect(await asked.card()).toBe("running");
  down = false;
  await here.turnComes();
  expect(ran).toHaveLength(1);
  expect((await asked.item())?.finishedAt).toBeInstanceOf(Date);
}, 15_000);
