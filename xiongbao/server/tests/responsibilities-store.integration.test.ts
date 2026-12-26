import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import { agents, users } from "../src/db/schema/core";
import {
  responsibilityEvents,
  responsibilityRuns,
} from "../src/db/schema/responsibilities";
import { workItems } from "../src/db/schema/work";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import {
  createResponsibilityEngine,
  NEVER_STARTED,
} from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import {
  ResponsibilityNotFoundError,
  ResponsibilityRefusedError,
} from "../src/responsibilities/types";
import { runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `responsibilities-${randomUUID()}`;
const ownerId = `${prefix}-owner`;
const strangerId = `${prefix}-stranger`;
const botId = `${prefix}-bot`;
const channelId = `${prefix}-channel`;
const store = createResponsibilityStore(database, {
  async resolveTarget(owner, bot, channel) {
    const [actor] = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, owner));
    return owner === ownerId && bot === botId && channel === channelId && actor
      ? { threadId: `${prefix}-thread` }
      : null;
  },
});
const keys: string[] = [];

/*
 * A responsibility, its events and its runs are the owner's, so each case runs inside the owner's
 * tenant, as their request and the queue worker that runs their item do (G01). The stranger's
 * attempts run there too, so what refuses them is the store's own owner check, not the row policy.
 * The people and the teardown are the deployment's, so they run as `platform`.
 */
function asOwner<T>(work: () => T): T {
  return runAsTenant(ownerId, work);
}
function asDeployment<T>(work: () => T): T {
  return runAsTenant("platform", work);
}

beforeAll(() =>
  asDeployment(async () => {
    await database.insert(users).values([
      { id: ownerId, email: `${ownerId}@example.test` },
      { id: strangerId, email: `${strangerId}@example.test` },
    ]);
    // The owner's own Bot, stamped as theirs.
    await asOwner(() =>
      database.insert(agents).values({
        id: botId,
        name: "Responsibility test Bot",
        type: "built_in",
        configuration: {},
      }),
    );
  }),
);
afterAll(() =>
  asDeployment(async () => {
    if (keys.length)
      await database
        .delete(workItems)
        .where(
          and(
            eq(workItems.kind, "responsibility.run"),
            inArray(workItems.key, keys),
          ),
        );
    await database
      .delete(users)
      .where(inArray(users.id, [ownerId, strangerId]));
    await database.delete(agents).where(eq(agents.id, botId));
    await database.$client.close();
  }),
);
async function goal() {
  return store.create(ownerId, {
    agentId: botId,
    channelId,
    title: "Quarterly graph",
    instruction: "Produce a graphical report",
    successCriteria: "The report has the quarterly graph",
    subscriptions: [{ source: "github", eventType: "issues.opened" }],
  });
}
async function event(id: string, externalId = randomUUID()) {
  const result = await store.ingestEvent({
    ownerUserId: ownerId,
    source: "manual",
    externalId,
    type: "requested",
    responsibilityId: id,
    payload: {},
  });
  keys.push(...result.runIds);
  return result;
}

test("owned lifecycle survives reads and rejects another owner", () =>
  asOwner(async () => {
    const value = await goal();
    await expect(store.get(strangerId, value.id)).rejects.toBeInstanceOf(
      ResponsibilityNotFoundError,
    );
    await expect(
      store.update(strangerId, value.id, { title: "stolen" }),
    ).rejects.toBeInstanceOf(ResponsibilityNotFoundError);
    expect((await store.transition(ownerId, value.id, "paused")).status).toBe(
      "paused",
    );
    expect((await store.transition(ownerId, value.id, "active")).status).toBe(
      "active",
    );
    expect(
      (await store.update(ownerId, value.id, { title: "Annual graph" })).title,
    ).toBe("Annual graph");
    await store.transition(ownerId, value.id, "completed");
    await expect(
      store.transition(ownerId, value.id, "active"),
    ).rejects.toBeInstanceOf(ResponsibilityRefusedError);
  }));

test("competing deliveries atomically produce one event, run and queue item", () =>
  asOwner(async () => {
    const value = await goal();
    const externalId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => event(value.id, externalId)),
    );
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    const runId = results[0]?.runIds[0];
    if (!runId) throw new Error("Expected a queued run.");
    expect(new Set(results.map((result) => result.eventId)).size).toBe(1);
    expect(
      await database
        .select()
        .from(responsibilityEvents)
        .where(eq(responsibilityEvents.externalId, externalId)),
    ).toHaveLength(1);
    expect(
      await database
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId)),
    ).toHaveLength(1);
    expect(
      await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "responsibility.run"),
            eq(workItems.key, runId),
          ),
        ),
    ).toHaveLength(1);
    const contexts = await Promise.all([
      store.beginRun(runId),
      store.beginRun(runId),
    ]);
    expect(contexts.filter(Boolean)).toHaveLength(1);
  }));

test("pause before dispatch prevents the selected Bot from being run", () =>
  asOwner(async () => {
    const value = await goal();
    const result = await event(value.id);
    const runId = result.runIds[0];
    if (!runId) throw new Error("Expected a queued run.");
    await store.transition(ownerId, value.id, "paused");
    expect(await store.beginRun(runId)).toBeNull();
    expect((await store.listRuns(ownerId, value.id))[0]?.status).toBe(
      "skipped",
    );
  }));

test("waiting response resumes the same run once with stored pending tool context", () =>
  asOwner(async () => {
    const value = await goal();
    const result = await event(value.id);
    const runId = result.runIds[0];
    if (!runId) throw new Error("Expected a queued run.");
    await store.beginRun(runId);
    const waiting = {
      kind: "approval",
      requestId: "approval-1",
      continuation: {
        toolCallId: "call-1",
        runId: "agui-run-1",
        threadId: `${prefix}-thread`,
        args: { target: "save" },
      },
    };
    await store.settleRun(runId, {
      status: "waiting",
      waiting,
      error: "Approval required",
    });
    await expect(
      store.resumeWaiting(strangerId, runId, "yes"),
    ).rejects.toBeInstanceOf(ResponsibilityNotFoundError);
    const resumed = await Promise.all([
      store.resumeWaiting(ownerId, runId, { approved: true }),
      store.resumeWaiting(ownerId, runId, { approved: true }),
    ]);
    expect(resumed.filter(Boolean)).toHaveLength(1);
    const queued = await database
      .select()
      .from(workItems)
      .where(eq(workItems.kind, "responsibility.run"));
    keys.push(
      ...queued
        .filter((row) => row.payload.runId === runId)
        .map((row) => row.key),
    );
    const context = await store.beginRun(runId);
    expect(context?.runId).toBe(runId);
    expect(context?.continuation).toEqual({
      waiting,
      response: { approved: true },
    });
    await store.settleRun(runId, {
      status: "succeeded",
      replyText: "Graph rendered.",
    });
    expect((await store.get(ownerId, value.id)).lastResult).toBe(
      "Graph rendered.",
    );
  }));

test("a new goal starts on trial, its run says so, and the person can turn it on for real", () =>
  asOwner(async () => {
    const value = await goal();
    expect(value.trial).toBe(true);
    const [runId] = (await event(value.id)).runIds;
    if (!runId) throw new Error("no run");
    expect((await store.beginRun(runId))?.trial).toBe(true);

    expect(
      (await store.update(ownerId, value.id, { trial: false })).trial,
    ).toBe(false);
    const [liveRunId] = (await event(value.id)).runIds;
    if (!liveRunId) throw new Error("no run");
    expect((await store.beginRun(liveRunId))?.trial).toBe(false);
  }));

/*
 * 同一对象的事件合并成一轮（借鉴 agent-autoloop）：a burst of events about one issue while its goal's
 * run waits to start is that one run, not a run each.
 */
async function issueEvent(
  number: number,
  extra: Record<string, unknown> = {},
  externalId = randomUUID(),
) {
  const result = await store.ingestEvent({
    ownerUserId: ownerId,
    source: "github",
    externalId,
    type: "issues.opened",
    payload: {
      repository: { full_name: "Acme/App" },
      issue: { number, title: `Issue ${number}` },
      ...extra,
    },
  });
  keys.push(...result.runIds);
  return result;
}
/** A goal that is the only active one, so an event's runs are all its own. */
async function onlyGoal() {
  for (const other of await store.list(ownerId))
    if (other.status === "active")
      await store.transition(ownerId, other.id, "paused");
  return goal();
}
async function runRow(runId: string) {
  const [row] = await database
    .select()
    .from(responsibilityRuns)
    .where(eq(responsibilityRuns.id, runId));
  return row;
}

test("events about one issue while its run waits are folded into that run, oldest first", () =>
  asOwner(async () => {
    const value = await onlyGoal();
    const first = await issueEvent(7, { step: 1 });
    const [runId] = first.runIds;
    if (!runId) throw new Error("Expected a queued run.");
    const second = await issueEvent(7, { step: 2 });
    const third = await issueEvent(7, { step: 3 });
    expect(second.runIds).toEqual([runId]);
    expect(third.runIds).toEqual([runId]);
    expect((await runRow(runId))?.mergedEventIds).toEqual([
      second.eventId,
      third.eventId,
    ]);
    // One run, one queue item.
    expect(await store.listRuns(ownerId, value.id)).toHaveLength(1);
    expect(
      await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "responsibility.run"),
            eq(workItems.key, runId),
          ),
        ),
    ).toHaveLength(1);
    // A delivery sent again finds the run it was folded into.
    const again = await store.ingestEvent({
      ownerUserId: ownerId,
      source: "github",
      externalId: (
        await database
          .select({ externalId: responsibilityEvents.externalId })
          .from(responsibilityEvents)
          .where(eq(responsibilityEvents.id, second.eventId))
      )[0]?.externalId as string,
      type: "issues.opened",
      payload: {},
    });
    expect(again).toEqual({
      eventId: second.eventId,
      duplicate: true,
      runIds: [runId],
    });

    const context = await store.beginRun(runId);
    expect(context?.event.payload.step).toBe(1);
    expect(context?.laterEvents?.map((each) => each.payload.step)).toEqual([
      2, 3,
    ]);
    expect(context?.laterEvents?.[0]).toMatchObject({
      source: "github",
      type: "issues.opened",
    });
  }));

test("another issue, a run under way, and a manual run are never folded", () =>
  asOwner(async () => {
    const value = await onlyGoal();
    const [first] = (await issueEvent(8)).runIds;
    const [other] = (await issueEvent(9)).runIds;
    expect(other).not.toBe(first);
    if (!first) throw new Error("Expected a queued run.");
    await store.beginRun(first);
    // Started: what arrives now is a run of its own.
    const [later] = (await issueEvent(8)).runIds;
    expect(later).not.toBe(first);
    expect((await runRow(first))?.mergedEventIds).toEqual([]);
    // Each manual run is somebody asking, and is its own.
    const [manualA] = (await event(value.id)).runIds;
    const [manualB] = (await event(value.id)).runIds;
    expect(manualA).not.toBe(manualB);
  }));

test("a run takes at most ten events, and no more payload than it can carry", () =>
  asOwner(async () => {
    await onlyGoal();
    const runs = new Set<string>();
    for (let index = 0; index < 11; index += 1)
      for (const id of (await issueEvent(10)).runIds) runs.add(id);
    expect(runs.size).toBe(2);
    const [full] = [...runs];
    if (!full) throw new Error("Expected a run.");
    expect((await runRow(full))?.mergedEventIds).toHaveLength(9);

    const big = "x".repeat(30_000);
    const [heavy] = (await issueEvent(11, { body: big })).runIds;
    const [second] = (await issueEvent(11, { body: big })).runIds;
    // Two of them still fit; a third would take the run past 64 KiB.
    expect(second).toBe(heavy);
    const [third] = (await issueEvent(11, { body: big })).runIds;
    expect(third).not.toBe(heavy);
    // What follows goes to the newer run, not each to a run of its own.
    const [small] = (await issueEvent(11)).runIds;
    expect(small).toBe(third);
  }));

test("an event folded into a run waiting for its conversation gives it its wait back", () =>
  asOwner(async () => {
    await onlyGoal();
    const [runId] = (await issueEvent(13)).runIds;
    if (!runId) throw new Error("Expected a queued run.");
    const item = and(
      eq(workItems.kind, "responsibility.run"),
      eq(workItems.key, runId),
    );
    await database
      .update(workItems)
      .set({ payload: { runId, busyRetries: 11 } })
      .where(item);
    expect((await issueEvent(13)).runIds).toEqual([runId]);
    const [row] = await database
      .select({ payload: workItems.payload })
      .from(workItems)
      .where(item);
    expect(row?.payload).toEqual({ runId, busyRetries: 0 });
  }));

test("an ingress's subject read off the whole delivery folds a payload too large to keep it", () =>
  asOwner(async () => {
    await onlyGoal();
    const ingest = async () => {
      const result = await store.ingestEvent({
        ownerUserId: ownerId,
        source: "github",
        externalId: randomUUID(),
        type: "issues.opened",
        // What `fitPayload` leaves of a large delivery: no repository, no issue.
        payload: { truncated: true, excerpt: "" },
        subject: "acme/app#12",
      });
      keys.push(...result.runIds);
      return result.runIds;
    };
    const [first] = await ingest();
    const [second] = await ingest();
    expect(second).toBe(first);
    await expect(
      store.ingestEvent({
        ownerUserId: ownerId,
        source: "github",
        externalId: randomUUID(),
        type: "issues.opened",
        payload: {},
        subject: "not a subject",
      }),
    ).rejects.toBeInstanceOf(ResponsibilityRefusedError);
  }));

test("an event never folds into a run waiting to be tried again after its model failed", () =>
  asOwner(async () => {
    await onlyGoal();
    const [runId] = (await issueEvent(14)).runIds;
    if (!runId) throw new Error("Expected a queued run.");
    await database
      .update(workItems)
      .set({ payload: { runId, failedRetries: 1 } })
      .where(
        and(eq(workItems.kind, "responsibility.run"), eq(workItems.key, runId)),
      );
    const [later] = (await issueEvent(14)).runIds;
    expect(later).not.toBe(runId);
    expect((await runRow(runId))?.mergedEventIds).toEqual([]);
  }));

test("a goal whose runs fail ten times since it last changed is paused, and a resume counts afresh", () =>
  asOwner(async () => {
    const value = await onlyGoal();
    const fail = async (times: number) => {
      for (let index = 0; index < times; index += 1) {
        const [runId] = (await event(value.id)).runIds;
        if (!runId) throw new Error("Expected a queued run.");
        await store.beginRun(runId);
        await store.settleRun(runId, { status: "failed", error: "broken" });
      }
    };
    await fail(9);
    // A run that never started because its conversation stayed busy spent nothing, and is not counted.
    const [busy] = (await event(value.id)).runIds;
    if (!busy) throw new Error("Expected a queued run.");
    await store.beginRun(busy);
    await store.settleRun(busy, {
      status: "failed",
      error: `${NEVER_STARTED} for about 9 minutes, so the run never started.`,
    });
    expect(await store.pauseAfterFailures(value.id, 10)).toEqual({
      failures: 9,
      paused: false,
    });
    await fail(1);
    expect(await store.pauseAfterFailures(value.id, 10)).toEqual({
      failures: 10,
      paused: true,
    });
    expect((await store.get(ownerId, value.id)).status).toBe("paused");
    // Paused already: nothing more to do.
    expect(await store.pauseAfterFailures(value.id, 10)).toMatchObject({
      paused: false,
    });

    // The person turns it back on, and it starts counting again.
    await store.transition(ownerId, value.id, "active");
    await fail(1);
    expect(await store.pauseAfterFailures(value.id, 10)).toEqual({
      failures: 1,
      paused: false,
    });
    expect((await store.get(ownerId, value.id)).status).toBe("active");
  }));

test("an event that comes before its person agrees to the terms keeps its run queued, and it runs once they agree", async () => {
  // Queued by the cases above, and not what this one dispatches.
  await asDeployment(() =>
    database.delete(workItems).where(inArray(workItems.key, keys)),
  );
  const legal = createLegalConsent(database, {
    version: `goals-${randomUUID()}`,
    contentDigest: "digest",
  });
  const ran: string[] = [];
  const engine = createResponsibilityEngine({
    store,
    queue: createWorkQueue(database),
    runTurn: async ({ runId }) => {
      ran.push(runId);
      return { replyText: "The graph is ready." };
    },
  });
  const dispatch = () =>
    asDeployment(() => engine.dispatch({ owner: `${prefix}-replica` }));
  const [value, runId] = await asOwner(async () => {
    const created = await goal();
    return [created, (await event(created.id)).runIds[0]] as const;
  });
  if (!runId) throw new Error("Expected a queued run.");
  const status = async () =>
    (await asOwner(() => store.listRuns(ownerId, value.id)))[0]?.status;

  configureConsentGate(legal);
  try {
    expect(await dispatch()).toMatchObject({ succeeded: [], skipped: [] });
    expect(ran).toEqual([]);
    expect(await status()).toBe("queued");

    await legal.accept(ownerId);
    expect(await dispatch()).toMatchObject({ succeeded: [runId], skipped: [] });
    expect(ran).toEqual([runId]);
    expect(await status()).toBe("succeeded");
  } finally {
    configureConsentGate(undefined);
  }
});
