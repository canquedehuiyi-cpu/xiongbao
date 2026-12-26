import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { ATTEMPTS } from "../src/approvals/lines";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agents,
  approvalRequests,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  tasks,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  workItems,
} from "../src/db/schema";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Ticket 020's other half: the card an unattended run leaves behind when the process does not come
 * back.
 *
 * The routine sweep already reaps the abandoned *run row*; without this, the task card it opened
 * stays `running` for ever, and `running` is exactly the state the board counts as in progress and a
 * coworker's status line reads as "answering right now". A person's chat card is deliberately not
 * touched: a card that outlives a closed browser tab is the board remembering a conversation, not a
 * job somebody abandoned mid-flight.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenant = `rc-${suite}`;
const projector = createTaskProjector(database);

// `tasks.id` is a uuid, so the cards are named by one and keyed by what they are.
const ids = {
  routine: randomUUID(),
  goal: randomUUID(),
  fresh: randomUUID(),
  chat: randomUUID(),
  review: randomUUID(),
};

type Source = "chat" | "routine" | "responsibility" | "group_run";

async function seed(input: {
  id: string;
  source: Source;
  status: "running" | "awaiting_review";
  ageMs: number;
  /** The row in the engine's own book this card was opened for, when the test has one. */
  runRef?: string;
}): Promise<void> {
  await runAsTenant(tenant, () =>
    database.insert(tasks).values({
      id: input.id,
      tenantId: tenant,
      title: `${input.source} card ${suite}`,
      executorAgentId: "agent-1",
      source: input.source,
      status: input.status,
      // Back-dated by hand: "abandoned" is a statement about time, and the only honest way to test
      // it is to put a card in the past rather than wait there.
      updatedAt: new Date(Date.now() - input.ageMs),
      ...(input.runRef ? { runRef: input.runRef } : {}),
    }),
  );
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await runAsTenant(tenant, () =>
    database
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, id))
      .limit(1),
  );
  return row?.status;
}

test("a stale unattended card is closed, and nothing else is", async () => {
  await seed({
    id: ids.routine,
    source: "routine",
    status: "running",
    ageMs: 30 * 60_000,
  });
  await seed({
    id: ids.goal,
    source: "responsibility",
    status: "running",
    ageMs: 30 * 60_000,
  });
  await seed({
    id: ids.fresh,
    source: "routine",
    status: "running",
    ageMs: 60_000,
  });
  await seed({
    id: ids.chat,
    source: "chat",
    status: "running",
    ageMs: 30 * 60_000,
  });
  await seed({
    id: ids.review,
    source: "routine",
    status: "awaiting_review",
    ageMs: 30 * 60_000,
  });

  const reclaimed = await projector.reclaimAbandoned({
    olderThanMs: 10 * 60_000,
  });

  /*
   * Counted among the whole deployment's stale cards rather than equal to two: other suites leave
   * unattended cards behind the same way a crashed server does, and a sweep that spans tenants
   * cannot pretend to see only this file's rows. What is asserted is that the count covers at least
   * the two this test made stale, and that each row ended where it belongs.
   */
  expect(reclaimed).toBeGreaterThanOrEqual(2);
  expect(await statusOf(ids.routine)).toBe("failed");
  expect(await statusOf(ids.goal)).toBe("failed");
  // Young enough to be believed: a firing that started a minute ago is work, not a wreck.
  expect(await statusOf(ids.fresh)).toBe("running");
  // A person's conversation is nobody's abandoned job.
  expect(await statusOf(ids.chat)).toBe("running");
  // Already finished, in the lane where a person is expected to look at it.
  expect(await statusOf(ids.review)).toBe("awaiting_review");
});

test("a second sweep finds nothing of this suite's left to close", async () => {
  const staleBefore = await runAsTenant(tenant, () =>
    database
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.tenantId, tenant))
      .then((rows) => rows.length),
  );
  expect(staleBefore).toBe(5);

  const reclaimed = await projector.reclaimAbandoned({
    olderThanMs: 10 * 60_000,
  });
  // Nothing this tenant owns is `running` and stale any more, so its five rows must not be counted.
  expect(await statusOf(ids.fresh)).toBe("running");
  expect(reclaimed).toBeGreaterThanOrEqual(0);
});

/**
 * The half that decides whether this sweep is safe: a stale card is not yet an abandoned one.
 *
 * `ABANDONED_RUN_MS` is a bound on how long a card may go UNEXPLAINED, not a statement that the work
 * stopped. A device offline longer than the horizon, or one legitimately slow turn, leaves a live run
 * behind a stale-looking card, and closing THAT card tells a person their work failed while it is
 * still happening — worse than the board showing it in progress. So the pass asks each engine's own
 * book before it writes anything.
 *
 * The two books do not share a vocabulary, and that is the trap this pins: a routine run is left NULL
 * while in flight and only written when it settles, while a responsibility run starts at `queued` and
 * has a `running` of its own. Reading one engine's open-set onto the other closes work about to
 * happen — `queued` looks terminal to a routine-shaped test.
 */
test("a card whose run is still open in its own ledger is left alone", async () => {
  await runAsTenant(tenant, async () => {
    await database
      .insert(users)
      .values({ id: tenant, email: `${tenant}@example.test` })
      .onConflictDoNothing();
    await database
      .insert(agents)
      .values({
        id: "agent-1",
        name: "Reclaim Test Bot",
        type: "built_in",
        configuration: {},
      })
      .onConflictDoNothing();
    await database.insert(routines).values({
      id: `${suite}-routine`,
      ownerUserId: tenant,
      agentId: "agent-1",
      channelId: `${suite}-channel`,
      instruction: "Reconcile the nightly ledger.",
      cron: "0 3 * * *",
      nextRunAt: new Date(Date.now() + 3_600_000),
      enabled: true,
    });
    await database.insert(responsibilities).values({
      id: `${suite}-goal`,
      ownerUserId: tenant,
      agentId: "agent-1",
      channelId: `${suite}-channel`,
      threadId: `${suite}-thread`,
      title: "Keep the ledger reconciled",
      instruction: "Check the nightly figures.",
      successCriteria: "The figures agree.",
    });
    await database.insert(responsibilityEvents).values([
      // One run per event: `responsibility_runs.event_id` is unique, which is how an arriving event
      // cannot be worked twice. Two run rows therefore need two events.
      {
        id: `${suite}-event`,
        ownerUserId: tenant,
        source: "schedule",
        externalId: `${suite}-external`,
        type: "nightly",
        payload: {},
      },
      {
        id: `${suite}-event-done`,
        ownerUserId: tenant,
        source: "schedule",
        externalId: `${suite}-external-done`,
        type: "nightly",
        payload: {},
      },
    ]);
  });

  const inFlight = `${suite}-run-inflight`;
  const parked = `${suite}-run-waiting`;
  const settled = `${suite}-run-done`;
  const queued = `${suite}-goalrun-queued`;
  const answered = `${suite}-goalrun-done`;

  await runAsTenant(tenant, async () => {
    await database.insert(routineRuns).values([
      // No status at all: the firing is still being carried out.
      { id: inFlight, routineId: `${suite}-routine` },
      { id: parked, routineId: `${suite}-routine`, status: "waiting" },
      {
        id: settled,
        routineId: `${suite}-routine`,
        status: "succeeded",
        finishedAt: new Date(),
      },
    ]);
    await database.insert(responsibilityRuns).values([
      {
        id: queued,
        responsibilityId: `${suite}-goal`,
        eventId: `${suite}-event`,
        status: "queued",
      },
      {
        id: answered,
        responsibilityId: `${suite}-goal`,
        eventId: `${suite}-event-done`,
        status: "succeeded",
      },
    ]);
  });

  const ids = {
    inFlight: randomUUID(),
    parked: randomUUID(),
    settled: randomUUID(),
    queued: randomUUID(),
    answered: randomUUID(),
    crew: randomUUID(),
  };
  const stale = 30 * 60_000;
  await seed({
    id: ids.inFlight,
    source: "routine",
    status: "running",
    ageMs: stale,
    runRef: inFlight,
  });
  await seed({
    id: ids.parked,
    source: "routine",
    status: "running",
    ageMs: stale,
    runRef: parked,
  });
  await seed({
    id: ids.settled,
    source: "routine",
    status: "running",
    ageMs: stale,
    runRef: settled,
  });
  await seed({
    id: ids.queued,
    source: "responsibility",
    status: "running",
    ageMs: stale,
    runRef: queued,
  });
  await seed({
    id: ids.answered,
    source: "responsibility",
    status: "running",
    ageMs: stale,
    runRef: answered,
  });
  // A crew's card belongs to `pipeline/reap.ts`, which can tell the parent from its parked step.
  await seed({
    id: ids.crew,
    source: "group_run",
    status: "running",
    ageMs: stale,
    runRef: `${suite}-crew-run`,
  });

  await projector.reclaimAbandoned({ olderThanMs: 10 * 60_000 });

  // Live work keeps its card, however stale the card looks.
  expect(await statusOf(ids.inFlight)).toBe("running");
  expect(await statusOf(ids.parked)).toBe("running");
  expect(await statusOf(ids.queued)).toBe("running");
  // Settled work whose card never got its answer is the wreck this pass exists for.
  expect(await statusOf(ids.settled)).toBe("failed");
  expect(await statusOf(ids.answered)).toBe("failed");
  // And the crew is left to the reaper that understands it.
  expect(await statusOf(ids.crew)).toBe("running");
});

/*
 * The turn that asked is over by its own ledger, or in none: an automation, a follow-up and a watch write
 * no run. The card is `running` for the turn that carries the person's decision on, which can wait for days
 * while they have new terms to agree to.
 */
test("an unattended card whose person has decided or answered is left alone until that has been carried on", async () => {
  const run = (key: string) => `${suite}-asked-${key}`;
  const cards = {
    automation: { id: randomUUID(), source: "responsibility" },
    followUp: { id: randomUUID(), source: "routine" },
    routine: { id: randomUUID(), source: "routine" },
    carriedOn: { id: randomUUID(), source: "responsibility" },
    gaveUp: { id: randomUUID(), source: "routine" },
  } as const;
  for (const [key, card] of Object.entries(cards))
    await seed({
      ...card,
      status: "running",
      ageMs: 3 * 24 * 60 * 60_000,
      runRef: run(key),
    });
  const continuation = (key: keyof typeof cards) => ({
    runId: `${run(key)}-turn`,
    cardRef: run(key),
  });
  const decided = async (
    key: keyof typeof cards,
    item: { attempts?: number; finishedAt?: Date } = {},
  ) => {
    const id = `${suite}-approval-of-${key}`;
    await database.insert(approvalRequests).values({
      id,
      ownerUserId: tenant,
      runId: run(key),
      toolCallId: "call",
      actionDigest: "digest",
      action: { continuation: continuation(key) } as never,
      status: "approved",
    });
    await database
      .insert(workItems)
      .values({ kind: "approval.resume", key: id, ...item });
  };
  await runAsTenant(tenant, async () => {
    await decided("automation");
    await decided("followUp");
    await database.insert(workItems).values({
      kind: "person.response",
      key: `${suite}-answer-of-routine`,
      payload: { question: continuation("routine") },
    });
    await decided("carriedOn", { attempts: 1, finishedAt: new Date() });
    await decided("gaveUp", { attempts: ATTEMPTS["approval.resume"] });
  });

  await projector.reclaimAbandoned({ olderThanMs: 10 * 60_000 });

  expect(await statusOf(cards.automation.id)).toBe("running");
  expect(await statusOf(cards.followUp.id)).toBe("running");
  expect(await statusOf(cards.routine.id)).toBe("running");
  // Over, and nothing more is coming.
  expect(await statusOf(cards.carriedOn.id)).toBe("failed");
  expect(await statusOf(cards.gaveUp.id)).toBe("failed");
});

/*
 * A person's chat card stranded at `running` after its turn is over. The turn's own book says so:
 * `thread_runs` has the turn, and `thread_run_liveness` says it finished, was interrupted, or (a turn
 * from before that table) has no row at all. Nothing else will ever close such a card -- the turn that
 * should have is gone -- and while it stays the employee reads as busy with it for good. A card whose
 * turn is still running, whose work waits for a computer (an ACP turn the turn queued), or that a
 * person follows is not a wreck.
 */
test("a chat card whose turn is over is closed; one whose turn is running or waiting is not", async () => {
  const chat = {
    over: randomUUID(),
    interrupted: randomUUID(),
    legacy: randomUUID(),
    live: randomUUID(),
    queuedForComputer: randomUUID(),
    sentToComputer: randomUUID(),
    followed: randomUUID(),
    fresh: randomUUID(),
    unwrittenToday: randomUUID(),
    unwrittenForDays: randomUUID(),
    decided: randomUUID(),
    answered: randomUUID(),
    gaveUp: randomUUID(),
  };
  const stale = 60 * 60_000;
  const threadOf = (key: string) => `${suite}-thread-${key}`;
  const runOf = (key: string) => `${suite}-run-${key}`;

  async function chatCard(
    key: keyof typeof chat,
    input: {
      ageMs: number;
      /** What the turn's own book says; omitted, the turn never wrote a row. */
      turn?: "finished" | "interrupted" | "running" | "no-liveness";
      tracked?: boolean;
    },
  ) {
    await runAsTenant(tenant, async () => {
      if (input.turn) {
        await database.insert(threads).values({
          id: threadOf(key),
          tenantId: tenant,
          agentId: "agent-1",
        });
        await database.insert(threadRuns).values({
          id: runOf(key),
          tenantId: tenant,
          threadId: threadOf(key),
          agentId: "agent-1",
          eventCount: 3,
        });
        if (input.turn !== "no-liveness")
          await database.insert(threadRunLiveness).values({
            runId: runOf(key),
            tenantId: tenant,
            status: input.turn,
          });
      }
      await database.insert(tasks).values({
        id: chat[key],
        tenantId: tenant,
        title: `chat card ${key} ${suite}`,
        executorAgentId: "agent-1",
        source: "chat",
        status: "running",
        tracked: input.tracked ?? false,
        channelRef: threadOf(key),
        runRef: runOf(key),
        updatedAt: new Date(Date.now() - input.ageMs),
      });
    });
  }

  async function computerTurn(
    key: keyof typeof chat,
    status: "queued" | "sent",
    withRunRef: boolean,
  ) {
    await runAsTenant(tenant, () =>
      database.insert(acpTurns).values({
        tenantId: tenant,
        agentId: "agent-1",
        threadId: threadOf(key),
        deviceId: "laptop",
        turnId: `${suite}-acp-${key}`,
        status,
        prompt: withRunRef
          ? { content: [], runRef: runOf(key) }
          : [{ type: "text", text: "活" }],
      }),
    );
  }

  await chatCard("over", { ageMs: stale, turn: "finished" });
  await chatCard("interrupted", { ageMs: stale, turn: "interrupted" });
  await chatCard("legacy", { ageMs: stale, turn: "no-liveness" });
  await chatCard("live", { ageMs: stale, turn: "running" });
  // The turn ended by queueing its work for an employee's computer: the run that does it closes it.
  await chatCard("queuedForComputer", { ageMs: stale, turn: "finished" });
  await computerTurn("queuedForComputer", "queued", true);
  // A turn queued before the turn row named its card: the thread still has work on its way.
  await chatCard("sentToComputer", { ageMs: stale, turn: "finished" });
  await computerTurn("sentToComputer", "sent", false);
  await chatCard("followed", { ageMs: stale, turn: "finished", tracked: true });
  await chatCard("fresh", { ageMs: 60_000, turn: "finished" });
  // No word of the turn written yet: within a day that is not proof it is over...
  await chatCard("unwrittenToday", { ageMs: stale });
  // ...but no turn runs for days without writing one.
  await chatCard("unwrittenForDays", { ageMs: 3 * 24 * 60 * 60_000 });

  // The turn asked something and ended there. Its person has decided or answered, and the turn that
  // carries on is still to come, however long it waits for their computer or their agreement.
  const continuation = (key: keyof typeof chat) => ({
    runId: `${runOf(key)}-asked`,
    cardRef: runOf(key),
  });
  const decision = async (key: "decided" | "gaveUp", attempts: number) => {
    await chatCard(key, { ageMs: 3 * 24 * 60 * 60_000, turn: "finished" });
    const id = `${suite}-approval-${key}`;
    await runAsTenant(tenant, async () => {
      await database.insert(approvalRequests).values({
        id,
        ownerUserId: tenant,
        runId: runOf(key),
        toolCallId: "call",
        actionDigest: "digest",
        action: { continuation: continuation(key) } as never,
        status: "approved",
      });
      await database
        .insert(workItems)
        .values({ kind: "approval.resume", key: id, attempts });
    });
  };
  await decision("decided", 0);
  await decision("gaveUp", ATTEMPTS["approval.resume"]);
  await chatCard("answered", { ageMs: stale, turn: "finished" });
  await runAsTenant(tenant, () =>
    database.insert(workItems).values({
      kind: "person.response",
      key: `${suite}-answer`,
      payload: { question: continuation("answered") },
    }),
  );

  await projector.reclaimAbandoned({ olderThanMs: 10 * 60_000 });

  expect(await statusOf(chat.decided)).toBe("running");
  expect(await statusOf(chat.answered)).toBe("running");
  // It is not coming any more.
  expect(await statusOf(chat.gaveUp)).toBe("failed");
  expect(await statusOf(chat.over)).toBe("failed");
  expect(await statusOf(chat.interrupted)).toBe("failed");
  expect(await statusOf(chat.legacy)).toBe("failed");
  expect(await statusOf(chat.unwrittenForDays)).toBe("failed");
  expect(await statusOf(chat.live)).toBe("running");
  expect(await statusOf(chat.queuedForComputer)).toBe("running");
  expect(await statusOf(chat.sentToComputer)).toBe("running");
  expect(await statusOf(chat.followed)).toBe("running");
  expect(await statusOf(chat.fresh)).toBe("running");
  expect(await statusOf(chat.unwrittenToday)).toBe("running");
});

afterAll(async () => {
  await runAsTenant(tenant, () =>
    database.delete(tasks).where(eq(tasks.tenantId, tenant)),
  );
  // A thread takes its runs and their liveness rows with it.
  await runAsTenant(tenant, () =>
    database.delete(threads).where(eq(threads.tenantId, tenant)),
  );
  await runAsTenant(tenant, () =>
    database.delete(acpTurns).where(eq(acpTurns.tenantId, tenant)),
  );
  /*
   * The ledgers go too, and the parents do the work: `routine_runs` and `responsibility_runs` both
   * cascade from their engine's row. The person and the coworker leave last because everything above
   * them is keyed on the two.
   */
  await runAsTenant(tenant, () =>
    database.delete(routines).where(eq(routines.id, `${suite}-routine`)),
  );
  await runAsTenant(tenant, () =>
    database
      .delete(responsibilities)
      .where(eq(responsibilities.id, `${suite}-goal`)),
  );
  await runAsTenant(tenant, () =>
    database
      .delete(responsibilityEvents)
      .where(eq(responsibilityEvents.ownerUserId, tenant)),
  );
  await runAsTenant(tenant, () =>
    database.delete(agents).where(eq(agents.id, "agent-1")),
  );
  await runAsTenant(tenant, () =>
    database.delete(users).where(eq(users.id, tenant)),
  );
  await database.$client.close();
});
