import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createAutomationRoutes } from "../src/automations/routes";
import { createAutomationStore } from "../src/automations/store";
import { createDatabase } from "../src/db/client";
import { agents, automationFirings } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 验收 08: an automation's runs can be read back. Each firing is already a row in
 * `automation_firings`; the list (and one automation's detail) says when it last ran and how, and
 * `GET /api/automations/:id/firings` lists its firings newest first. Real routes over the real store
 * and PostgreSQL under forced row security, with the same stand-in session guard as
 * `automation-routes.test.ts`.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createAutomationStore(database);
const suite = randomUUID().slice(0, 8);
const alice = `aut-runs-${suite}-a`;
const bob = `aut-runs-${suite}-b`;
const wakerA = `aut-runs-${suite}-waker-a`;
const wakerB = `aut-runs-${suite}-waker-b`;
const created: { tenant: string; id: string }[] = [];
const NOT_FOUND = { error: "找不到这个自动任务。" };

const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
  context,
  next,
) => {
  const user = context.req.header("x-test-user");
  if (!user) return context.json({ error: "Authentication required." }, 401);
  context.set("actor", {
    id: user,
    email: `${user}@example.test`,
    name: user,
    role: "user",
  });
  await runAsTenant(user, () => next());
};
const routes = createAutomationRoutes(store, requireUser);

async function call(
  user: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (user) headers["x-test-user"] = user;
  const response = await routes.request(`http://xiongbao.test${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

async function createAs(user: string, waker: string, extra: object = {}) {
  const response = await call(user, "POST", "/", {
    name: `巡检 ${randomUUID().slice(0, 4)}`,
    target: { kind: "waker", agentId: waker },
    ...extra,
  });
  expect(response.status).toBe(201);
  const automation = response.json.automation as { id: string; name: string };
  created.push({ tenant: user, id: automation.id });
  return automation;
}

async function addTrigger(user: string, automationId: string, body: object) {
  const response = await call(user, "POST", `/${automationId}/triggers`, body);
  expect(response.status).toBe(201);
  return response.json.trigger as { id: string };
}

const DAILY = {
  kind: "schedule",
  cron: "0 9 * * *",
  timezone: "Asia/Shanghai",
};

/** One firing row as the executor leaves it, at a stated moment so the order is the test's. */
async function seedFiring(
  tenant: string,
  input: {
    automationId: string;
    triggerId: string;
    status: string;
    createdAt: Date;
    updatedAt?: Date;
    error?: string | null;
    waitReason?: "device" | null;
  },
) {
  const [row] = await runAsTenant(tenant, () =>
    database
      .insert(automationFirings)
      .values({
        tenantId: tenant,
        automationId: input.automationId,
        triggerId: input.triggerId,
        externalId: `seed:${randomUUID()}`,
        fingerprint: "seed",
        target: { kind: "waker", agentId: wakerA },
        status: input.status,
        error: input.error ?? null,
        waitReason: input.waitReason ?? null,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt ?? input.createdAt,
      })
      .returning({ id: automationFirings.id }),
  );
  if (!row) throw new Error("firing not written");
  return row.id;
}

type Listed = {
  id: string;
  lastRun: { at: string; status: string } | null;
};

async function listed(user: string, id: string) {
  const response = await call(user, "GET", "/");
  expect(response.status).toBe(200);
  return (response.json.automations as Listed[]).find((row) => row.id === id);
}

type Firing = {
  id: string;
  triggerKind: string | null;
  status: string;
  error: string | null;
  at: string;
  finishedAt: string | null;
};

async function firings(user: string | null, id: string, query = "") {
  return call(user, "GET", `/${id}/firings${query}`);
}

beforeAll(async () => {
  for (const [tenant, id] of [
    [alice, wakerA],
    [bob, wakerB],
  ] as const) {
    await runAsTenant(tenant, async () => {
      await database.insert(agents).values({
        id,
        tenantId: tenant,
        name: `${id} 熊宝`,
        type: "built_in",
        configuration: {},
      });
    });
  }
});

afterAll(async () => {
  for (const { tenant, id } of created) {
    await runAsTenant(tenant, () => store.softDelete(id)).catch(() => false);
  }
  await database.$client.close();
});

const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

describe("the last run, on the list and on the detail", () => {
  test("never fired: lastRun is null on both", async () => {
    const automation = await createAs(alice, wakerA);
    expect(await listed(alice, automation.id)).toMatchObject({
      lastRun: null,
    });
    const detail = await call(alice, "GET", `/${automation.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.automation).toMatchObject({ lastRun: null });
  });

  test("the newest firing wins, a running one included, with its start time", async () => {
    const automation = await createAs(alice, wakerA);
    const other = await createAs(alice, wakerA);
    const trigger = await addTrigger(alice, automation.id, DAILY);
    const otherTrigger = await addTrigger(alice, other.id, { kind: "webhook" });
    await seedFiring(alice, {
      automationId: automation.id,
      triggerId: trigger.id,
      status: "failed",
      error: "Notion 授权已过期",
      createdAt: ago(90),
    });
    const newest = ago(30);
    await seedFiring(alice, {
      automationId: automation.id,
      triggerId: trigger.id,
      status: "succeeded",
      createdAt: newest,
    });
    // Another automation's newer firing is its own, not this one's.
    await seedFiring(alice, {
      automationId: other.id,
      triggerId: otherTrigger.id,
      status: "skipped",
      createdAt: ago(5),
    });

    expect((await listed(alice, automation.id))?.lastRun).toEqual({
      at: newest.toISOString(),
      status: "succeeded",
    });
    expect((await listed(alice, other.id))?.lastRun).toEqual({
      at: expect.any(String),
      status: "skipped",
    });

    const started = ago(1);
    await seedFiring(alice, {
      automationId: automation.id,
      triggerId: trigger.id,
      status: "running",
      createdAt: started,
    });
    expect((await listed(alice, automation.id))?.lastRun).toEqual({
      at: started.toISOString(),
      status: "running",
    });
    const detail = await call(alice, "GET", `/${automation.id}`);
    expect(detail.json.automation).toMatchObject({
      lastRun: { at: started.toISOString(), status: "running" },
    });
  });
});

describe("GET /:id/firings", () => {
  test("newest first, with the trigger's kind, the outcome, the reason and when it ended", async () => {
    const automation = await createAs(alice, wakerA);
    const times = {
      failed: [ago(60), ago(58)],
      skipped: [ago(40), ago(40)],
      succeeded: [ago(20), ago(18)],
      running: [ago(2), ago(1)],
    } as const;
    const schedule = await addTrigger(alice, automation.id, DAILY);
    const hook = await addTrigger(alice, automation.id, { kind: "webhook" });
    const once = await addTrigger(alice, automation.id, {
      kind: "once",
      at: new Date(Date.now() + 24 * 60 * MINUTE).toISOString(),
    });
    const failed = await seedFiring(alice, {
      automationId: automation.id,
      triggerId: schedule.id,
      status: "failed",
      error: "Notion 授权已过期",
      createdAt: times.failed[0],
      updatedAt: times.failed[1],
    });
    const skipped = await seedFiring(alice, {
      automationId: automation.id,
      triggerId: hook.id,
      status: "skipped",
      error: "上一次还没跑完，这次跳过。",
      createdAt: times.skipped[0],
      updatedAt: times.skipped[1],
    });
    const succeeded = await seedFiring(alice, {
      automationId: automation.id,
      triggerId: once.id,
      status: "succeeded",
      createdAt: times.succeeded[0],
      updatedAt: times.succeeded[1],
    });
    const running = await seedFiring(alice, {
      automationId: automation.id,
      triggerId: schedule.id,
      status: "running",
      createdAt: times.running[0],
      updatedAt: times.running[1],
    });

    const response = await firings(alice, automation.id);
    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      firings: [
        {
          id: running,
          triggerKind: "schedule",
          status: "running",
          error: null,
          at: times.running[0].toISOString(),
          // Still running: it has not ended, whatever its row last touched.
          finishedAt: null,
        },
        {
          id: succeeded,
          triggerKind: "once",
          status: "succeeded",
          error: null,
          at: times.succeeded[0].toISOString(),
          finishedAt: times.succeeded[1].toISOString(),
        },
        {
          id: skipped,
          triggerKind: "webhook",
          status: "skipped",
          error: "上一次还没跑完，这次跳过。",
          at: times.skipped[0].toISOString(),
          finishedAt: times.skipped[1].toISOString(),
        },
        {
          id: failed,
          triggerKind: "schedule",
          status: "failed",
          error: "Notion 授权已过期",
          at: times.failed[0].toISOString(),
          finishedAt: times.failed[1].toISOString(),
        },
      ],
    });
  });

  test("limit: 20 by default, as asked up to 50, and never more", async () => {
    const automation = await createAs(alice, wakerA);
    const trigger = await addTrigger(alice, automation.id, DAILY);
    for (let index = 0; index < 55; index += 1) {
      await seedFiring(alice, {
        automationId: automation.id,
        triggerId: trigger.id,
        status: "succeeded",
        createdAt: ago(200 - index),
      });
    }
    const byDefault = await firings(alice, automation.id);
    expect((byDefault.json.firings as Firing[]).length).toBe(20);
    const two = await firings(alice, automation.id, "?limit=2");
    const twoRows = two.json.firings as Firing[];
    expect(twoRows.length).toBe(2);
    // The newest two, newest first.
    expect(twoRows.map((row) => row.id)).toEqual(
      (byDefault.json.firings as Firing[]).slice(0, 2).map((row) => row.id),
    );
    expect(Date.parse(twoRows[0]?.at ?? "")).toBeGreaterThan(
      Date.parse(twoRows[1]?.at ?? ""),
    );
    const capped = await firings(alice, automation.id, "?limit=500");
    expect((capped.json.firings as Firing[]).length).toBe(50);
    for (const nonsense of ["?limit=0", "?limit=-3", "?limit=abc"]) {
      const response = await firings(alice, automation.id, nonsense);
      expect({ nonsense, status: response.status }).toEqual({
        nonsense,
        status: 200,
      });
      expect((response.json.firings as Firing[]).length).toBe(20);
    }
  });

  test("a firing's reason is cut to a length a row can show", async () => {
    const automation = await createAs(alice, wakerA);
    const trigger = await addTrigger(alice, automation.id, DAILY);
    await seedFiring(alice, {
      automationId: automation.id,
      triggerId: trigger.id,
      status: "failed",
      error: "失".repeat(1500),
      createdAt: ago(3),
    });
    const [row] = (await firings(alice, automation.id)).json
      .firings as Firing[];
    expect(row?.status).toBe("failed");
    expect(Array.from(row?.error ?? "").length).toBeLessThanOrEqual(500);
    expect(row?.error?.startsWith("失失失")).toBe(true);
    expect(row?.error?.endsWith("…")).toBe(true);
  });

  test("another tenant's automation, an unknown id and a malformed one are the same 404", async () => {
    const automation = await createAs(alice, wakerA);
    const trigger = await addTrigger(alice, automation.id, DAILY);
    await seedFiring(alice, {
      automationId: automation.id,
      triggerId: trigger.id,
      status: "succeeded",
      createdAt: ago(3),
    });
    for (const id of [automation.id, randomUUID(), "not-a-uuid"]) {
      expect(await firings(bob, id)).toEqual({
        status: 404,
        json: NOT_FOUND,
      });
    }
    // Nobody signed in: no answer at all.
    expect((await firings(null, automation.id)).status).toBe(401);
    // A deleted automation is gone here as it is from GET /:id.
    const deleted = await createAs(alice, wakerA);
    expect((await call(alice, "DELETE", `/${deleted.id}`)).status).toBe(204);
    expect(await firings(alice, deleted.id)).toEqual({
      status: 404,
      json: NOT_FOUND,
    });
  });

  test("an automation that switched itself off at its run cap still shows its runs", async () => {
    const automation = await createAs(alice, wakerA, { maxRuns: 1 });
    const trigger = await addTrigger(alice, automation.id, { kind: "webhook" });
    const begun = await runAsTenant(alice, () =>
      store.beginFiring({
        automationId: automation.id,
        triggerId: trigger.id,
        externalId: `cap:${randomUUID()}`,
        fingerprint: "cap",
      }),
    );
    if (begun.status !== "started") {
      throw new Error(`firing not started: ${begun.status}`);
    }
    expect(begun.firing.automation.enabled).toBe(false);
    expect(
      await runAsTenant(alice, () =>
        store.finishFiring(begun.firing.id, "succeeded"),
      ),
    ).toBe(true);

    const response = await firings(alice, automation.id);
    expect(response.status).toBe(200);
    expect(response.json.firings).toEqual([
      {
        id: begun.firing.id,
        triggerKind: "webhook",
        status: "succeeded",
        error: null,
        at: expect.any(String),
        finishedAt: expect.any(String),
      },
    ]);
    expect(await listed(alice, automation.id)).toMatchObject({
      enabled: false,
      runCount: 1,
      lastRun: { status: "succeeded" },
    });
  });
});
