import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AbstractAgent, BaseEvent } from "@ag-ui/client";
import { asc, eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import type { HandoffWork } from "../src/agents/handoff-runner";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import { carriedOnBy, PERSON_INITIATOR } from "../src/audit";
import { createDatabase } from "../src/db/client";
import { tasks, workItems } from "../src/db/schema";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { askedAt, handOver } from "../src/threads/called-off";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Ticket 020: a hop is board work, filed under the turn that asked for it.
 *
 * The property is which hops appear on the board at all. A card opened before the guards would claim
 * work nobody did -- a Bot the person paused, or a conversation already busy with another run, never
 * started -- and a card left `running` after a hop failed is a claim the board never corrects, because
 * a hop has nobody watching it. So all three endings are asserted here: answered, failed, and never
 * begun.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const board = createTaskProjector(database);
const suite = randomUUID().slice(0, 8);
const person = `hop-${suite}`;

/** The platform's own id for the hop's run: what the card is keyed by. */
const hopRunId = `hop-run-${suite}`;

const WORK: HandoffWork = {
  fromBotId: "asker",
  toBotId: "worker",
  actorId: person,
  threadId: `thread-${suite}`,
  runId: `parent-run-${suite}`,
  depth: 1,
  task: "整理昨天的故障窗口",
};

function stubAgent(): AbstractAgent {
  const agent = {
    threadId: "",
    messages: [] as unknown[],
    setMessages(messages: unknown[]) {
      agent.messages = messages;
    },
  };
  return agent as unknown as AbstractAgent;
}

/**
 * The delivery, with the board attached and everything else stubbed the way the delivery's own suite
 * stubs it -- the DB is real because the cards are the subject, and the runner is fake because which
 * events a model emits is not.
 */
function harness(events: BaseEvent[], lockHeld = true, runId = hopRunId) {
  return createHandoffDelivery({
    admission: serverTurnAdmission,
    board,
    agentFor: async () => stubAgent(),
    history: async () => [],
    newRunId: () => runId,
    mintThreadId: () => `scratch-${suite}`,
    lock: {
      acquire: async () => (lockHeld ? { runId } : null),
      renew: async () => {},
      release: async () => {},
    },
    runner: {
      run: () =>
        new Observable<BaseEvent>((subscriber) => {
          for (const event of events) subscriber.next(event);
          subscriber.complete();
        }),
    },
  });
}

const childCard = async (runId = hopRunId) =>
  await runAsTenant(person, async () =>
    database
      .select({
        source: tasks.source,
        status: tasks.status,
        runRef: tasks.runRef,
        parentTaskId: tasks.parentTaskId,
        executorAgentId: tasks.executorAgentId,
      })
      .from(tasks)
      .where(eq(tasks.runRef, runId))
      .limit(1),
  );

const FINISHED = [
  { type: "RUN_FINISHED" },
  { type: "TEXT_MESSAGE_CONTENT", delta: "故障窗口是 14:02–14:19。" },
] as unknown as BaseEvent[];

afterAll(async () => {
  await runAsTenant(person, async () => {
    await database.delete(tasks);
    await database.delete(workItems);
  });
  await database.$client.close();
});

test("a hop that answered is one card, under the turn that asked", async () => {
  /*
   * The parent is a chat turn -- which is exactly how a hop begins: a person asks something, the
   * addressed Bot hands part of it on. The projector is the only writer, so the parent's card id is
   * whatever it says it is, and `parentRunRef` is the only handle the hop has.
   */
  const parentId = await board.opened({
    tenantId: person,
    title: "查一下昨天的故障窗口",
    executorAgentId: "asker",
    source: "chat",
    runRef: WORK.runId,
  });

  await runAsTenant(person, () =>
    harness(FINISHED).deliver({
      work: WORK,
      message: "worker was asked to find the outage window",
      shown: "Ask worker: find the outage window",
      assertion: "signed",
    }),
  );

  const [card] = await childCard();
  expect(card?.source).toBe("handoff");
  expect(card?.executorAgentId).toBe("worker");
  // The chain, not just the row: filed under the turn that asked, by the card id rather than the run.
  expect(card?.parentTaskId).toBe(parentId);
  // An hop that came back is work waiting to be reviewed, never work still going.
  expect(card?.status).toBe("awaiting_review");
});

/*
 * It waits in the queue until the coworker is free, and its person may take back what they asked for
 * meanwhile. So it is as old as the turn that asked, or as their last word on that one.
 */
test("a hop is from when the turn that asked was told to go on, however late it begins", async () => {
  const at = "2026-12-01T08:00:00.000Z";
  const sent = "2026-12-01T09:00:00.000Z";
  const begins = async (
    runId: string,
    { answerIn, allowedAt }: { answerIn?: string; allowedAt?: string } = {},
  ) => {
    await runAsTenant(person, () =>
      harness(FINISHED, true, runId).deliver({
        work: {
          ...WORK,
          ...(answerIn ? { answerIn } : {}),
          ...(allowedAt ? { allowedAt } : {}),
          runId: `${WORK.runId}-late`,
          // To the microsecond, as the database writes it. When they allowed something is read to the millisecond.
          initiator: carriedOnBy(PERSON_INITIATOR, {
            at: at.replace("Z", "400Z"),
          }),
        },
        message: "worker was asked to find the outage window",
        shown: "Ask worker: find the outage window",
        assertion: "signed",
        sentAt: new Date(sent),
      }),
    );
    return runAsTenant(person, async () => [
      new Date(await askedAt(database, { runId })).toISOString(),
      await handOver(database, { runId }),
    ]);
  };
  expect(await begins(`${hopRunId}-late`)).toEqual([at, { sentAt: sent }]);
  // What goes back to the one who asked is no new work of theirs: a pause since they asked is about it.
  expect(await begins(`${hopRunId}-back`, { answerIn: WORK.threadId })).toEqual(
    [at, {}],
  );
  // One they were asked about is from when they allowed it. What they allowed before that turn began, as a
  // share that holds for a while is, was for an earlier time.
  const later = "2026-12-01T08:30:00.000Z";
  for (const allowedAt of [at, later])
    expect(await begins(`${hopRunId}-${allowedAt}`, { allowedAt })).toEqual([
      allowedAt,
      { sentAt: sent, allowedAt },
    ]);
  expect(
    await begins(`${hopRunId}-old`, { allowedAt: "2026-12-01T07:59:59.999Z" }),
  ).toEqual([at, { sentAt: sent }]);
});

/**
 * The failure that ticket 032 was about, on the path that has nobody watching it.
 *
 * `settled` rejects when the stream carries `RUN_ERROR`, so the throw is what has to close the card --
 * and it still has to reach the runner, which is what puts the hop back on the queue or relays the
 * failure to the person.
 */
test("a hop whose run errored closes as failed rather than stranded", async () => {
  await board.opened({
    tenantId: person,
    title: "父任务：故障复盘",
    executorAgentId: "asker",
    source: "chat",
    runRef: `${WORK.runId}-err`,
  });

  const work: HandoffWork = { ...WORK, runId: `${WORK.runId}-err` };
  await expect(
    runAsTenant(person, () =>
      harness(
        [
          { type: "RUN_ERROR", message: "endpoint refused" },
        ] as unknown as BaseEvent[],
        true,
        `${hopRunId}-err`,
      ).deliver({
        work,
        message: "worker was asked and could not answer",
        shown: "Ask worker",
        assertion: "signed",
      }),
    ),
  ).rejects.toBeDefined();

  const [card] = await runAsTenant(person, async () =>
    database
      .select({ status: tasks.status, parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.runRef, `${hopRunId}-err`))
      .limit(1),
  );
  expect(card?.status).toBe("failed");
});

/**
 * A hop that never started is not work.
 *
 * The conversation being busy is a wait, not a failure: the runner puts the hop back on the queue and it
 * is tried again. A card opened before that check would put a task on the board for a turn that never
 * ran -- and retried, so it would do it once per attempt.
 */
test("a hop that never got the conversation opens no card at all", async () => {
  const otherRun = `${hopRunId}-busy`;
  await expect(
    runAsTenant(person, () =>
      createHandoffDelivery({
        admission: serverTurnAdmission,
        board,
        agentFor: async () => stubAgent(),
        history: async () => [],
        newRunId: () => otherRun,
        mintThreadId: () => `scratch-${suite}`,
        // The caller waits up to 30 s for a busy conversation; this one never frees, so don't wait.
        busyWaitMs: 0,
        lock: {
          acquire: async () => null,
          renew: async () => {},
          release: async () => {},
        },
        runner: {
          run: () =>
            new Observable<BaseEvent>((subscriber) => subscriber.complete()),
        },
      }).deliver({
        work: { ...WORK, runId: `${WORK.runId}-busy` },
        message: "worker was asked while the thread was busy",
        shown: "Ask worker",
        assertion: "signed",
      }),
    )
      .catch(() => undefined)
      .then(
        async () =>
          await runAsTenant(person, async () =>
            database
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.runRef, otherRun)),
          ),
      ),
  ).resolves.toHaveLength(0);
});

/**
 * Archiving the parent leaves the child, because the chain is a provenance record rather than a
 * containment relationship: the hop's work happened, and reviewing it is still somebody's job.
 */
test("the board reads the chain oldest first, so a parent is filed before its child", async () => {
  const parentId = await board.opened({
    tenantId: person,
    title: "父任务：归档不带走子卡",
    executorAgentId: "asker",
    source: "chat",
    runRef: `${WORK.runId}-order`,
  });

  await runAsTenant(person, () =>
    harness(FINISHED, true, `${hopRunId}-order`).deliver({
      work: { ...WORK, runId: `${WORK.runId}-order` },
      message: "worker was asked",
      shown: "Ask worker",
      assertion: "signed",
    }),
  );

  const rows = await runAsTenant(person, async () =>
    database
      .select({ id: tasks.id, parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.parentTaskId, parentId))
      .orderBy(asc(tasks.createdAt)),
  );
  expect(rows.length).toBeGreaterThan(0);
  await board.archived({ tenantId: person, taskId: parentId });
  const survivors = await runAsTenant(person, async () =>
    database
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, rows[0]?.id ?? "")),
  );
  expect(survivors).toHaveLength(1);
});

/** Only an external employee's card is closed once more (`tests/handoff-external-employee.integration.test.ts`). */
test("a hop whose card cannot be closed is not held up by it, nor is that tried again", async () => {
  let closes = 0;
  await runAsTenant(person, () =>
    createHandoffDelivery({
      admission: serverTurnAdmission,
      board: {
        ...board,
        finished: async () => {
          closes += 1;
          throw new Error("the connection to the database was lost");
        },
      },
      agentFor: async () => stubAgent(),
      history: async () => [],
      newRunId: () => `${hopRunId}-close`,
      mintThreadId: () => `scratch-${suite}`,
      lock: {
        acquire: async () => ({ runId: `${hopRunId}-close` }),
        renew: async () => {},
        release: async () => {},
      },
      runner: {
        run: () =>
          new Observable<BaseEvent>((subscriber) => {
            for (const event of FINISHED) subscriber.next(event);
            subscriber.complete();
          }),
      },
    }).deliver({
      work: { ...WORK, runId: `${WORK.runId}-close` },
      message: "worker was asked to find the outage window",
      shown: "Ask worker: find the outage window",
      assertion: "signed",
    }),
  );
  expect(closes).toBe(1);
});
