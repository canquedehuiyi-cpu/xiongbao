import { afterAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { AGENT_MODEL_TOKEN_TTL_MS } from "../src/agents/model-proxy/token";
import { APPROVAL_ACCESS_REVOKED } from "../src/approvals/lines";
import {
  createApprovalResumeTick,
  GROUP_WAITING_ENDED,
  WAITING_ACCESS_REVOKED,
} from "../src/approvals/resume-sweep";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalAction,
  ApprovalRefusedError,
  approvalAction,
} from "../src/approvals/types";
import { createServerApprovalService } from "../src/approvals/wiring";
import { reconcileDirectoryState } from "../src/auth/scim";
import { automationFiringInitiator } from "../src/automations/waker-executor";
import { MAX_SESSION_AGE_MS } from "../src/content/token";
import { createDatabase } from "../src/db/client";
import {
  agents,
  auditEvents,
  channels,
  registeredDevices,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  revokedAccess,
  routineRuns,
  routines,
  users,
  workItems,
} from "../src/db/schema";
import { createDeliveryStore } from "../src/delivery/store";
import { createDeviceStore } from "../src/devices/store";
import { retireOwnedAccounts } from "../src/identity/retire";
import { createPeopleStore } from "../src/people/store";
import {
  ACCOUNT_REVOKER,
  restoreTenant,
  suspendTenant,
} from "../src/platform/store";
import {
  isAccessRevoked,
  LONGEST_PASS_MS,
  unpairComputers,
} from "../src/tenant/access";
import { liftBan as restoreAccess } from "../src/tenant/bans";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { workingFrom } from "../src/tenant/working-since";
import type { WorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Spec J5's second half: a ban freezes the workspace's task queue and its runner connections.
 *
 * The ban itself has existed for a while — the platform console writes `revoked_access`, and the auth
 * layer and the People screens read it — which is exactly the shape of this gap: everything that
 * arrives with a session was stopped, while a clock and a dialled-out device kept working because
 * neither of them ever asks the session layer anything. A workspace an administrator banned went on
 * claiming queued actions and firing routines, and the only symptom was that its page would not open.
 *
 * Two things are asserted here rather than one, because both were easy to get wrong. The lookup joins
 * on the address rather than the id — `revoked_access` is keyed by email so an administrator can ban
 * somebody who registered and never signed in — and the device refusal answers `null`, the same answer
 * a wrong token gets, so a machine that outlived its owner's ban learns nothing about why.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenant = `w-${suite}`;
const email = `Banned.${suite}@Example.com`;
const token = `obot_dev_${randomUUID()}`;
const devices = createDeviceStore(database);

async function seed() {
  await runAsTenant(tenant, async () => {
    // Idempotent, because both cases need the same account and bun runs them in order: a second insert
    // would otherwise fail on the primary key and every failure after the first would be this one.
    await database
      .insert(users)
      .values({
        id: tenant,
        email,
        name: `Banned owner ${suite}`,
        emailVerified: true,
      })
      .onConflictDoNothing();
    await database
      .insert(registeredDevices)
      .values({
        tenantId: tenant,
        deviceId: `dev-${suite}`,
        name: "Studio desktop",
        // The store stores a hash and compares in constant time, so the test hashes the same way.
        tokenHash: createHash("sha256").update(token).digest("hex"),
      })
      .onConflictDoNothing();
  });
}

const ban = () =>
  runAsTenant("platform", () =>
    database
      .insert(revokedAccess)
      .values({ email: email.toLowerCase(), revokedBy: `admin-${suite}` })
      .onConflictDoNothing(),
  );
const liftBan = () =>
  runAsTenant("platform", () =>
    database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, email.toLowerCase())),
  );

afterAll(async () => {
  await liftBan();
  await runAsTenant(tenant, async () => {
    if (asked.length)
      await database.delete(workItems).where(inArray(workItems.key, asked));
    await database
      .delete(registeredDevices)
      .where(eq(registeredDevices.tenantId, tenant));
    await database.delete(users).where(eq(users.id, tenant));
  });
  await database.$client.close();
});

test("an open account is not banned, and a mixed-case ban still finds it", async () => {
  await seed();
  expect(await isAccessRevoked(database, tenant)).toBe(false);

  // The console stores the normalized address while the row keeps whatever the person typed. A join on
  // the raw column would miss every ban written against a mixed-case address — which is most of them.
  await runAsTenant("platform", async () => {
    await database
      .insert(revokedAccess)
      .values({ email: email.toLowerCase(), revokedBy: `admin-${suite}` });
  });
  expect(await isAccessRevoked(database, tenant)).toBe(true);
});

test("a banned workspace's device token stops being accepted, so its queue cannot be claimed", async () => {
  await seed();
  await runAsTenant("platform", async () => {
    await database
      .insert(revokedAccess)
      .values({ email: email.toLowerCase(), revokedBy: `admin-${suite}` })
      .onConflictDoNothing();
  });

  const refused = await devices.deviceForToken(token);
  expect(refused).toBeNull();

  // Lift the ban, and the same token works again: the freeze is the ban, not a destroyed device.
  await runAsTenant("platform", async () => {
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, email.toLowerCase()));
  });
  const restored = await devices.deviceForToken(token);
  expect(restored?.deviceId).toBe(`dev-${suite}`);
});

/** Back to the token the cases below hold. */
const pairedAgain = () =>
  runAsTenant(tenant, () =>
    database
      .update(registeredDevices)
      .set({ tokenHash: createHash("sha256").update(token).digest("hex") })
      .where(eq(registeredDevices.tenantId, tenant)),
  );

/** What the platform console and the People screen write down beside what they do. */
const told = (eventType: string, payload: Record<string, unknown> = {}) =>
  runAsTenant("platform", () =>
    database.insert(auditEvents).values({
      eventType,
      targetType: "person",
      targetId: tenant,
      payload,
    }),
  );

const suspend = async () => {
  await suspendTenant(database, tenant, { id: `operator-${suite}` });
  await told("platform.tenant_suspended");
};

/*
 * Which of the two it was decides what the return brings back. A suspension is a pause: the computer
 * reconnects by itself. A removal is for good: whoever is let back in pairs the computer again, and
 * finds it as it was.
 */
test("a suspended person's computer comes back with them, a removed person's has to be paired again", async () => {
  await seed();
  const people = createPeopleStore(database, [], async (userId) => {
    const { retired } = await retireOwnedAccounts({
      plugins: async () => ({ retired: 0 }),
      identities: async () => 0,
      devices: () =>
        runAsTenant(userId, () => unpairComputers(database, userId)),
    });
    return { retired };
  });
  const operator = { id: `operator-${suite}`, email: "operator@acme.test" };
  const listed = async () => (await devices.list(tenant)).map((row) => row.id);
  const before = await listed();

  await suspend();
  expect(await devices.deviceForToken(token)).toBeNull();
  await restoreTenant(database, tenant);
  await told("platform.tenant_restored");
  expect((await devices.deviceForToken(token))?.deviceId).toBe(`dev-${suite}`);

  await runAsTenant("platform", () => people.revoke(tenant, operator.id));
  await people.retireOwned(tenant, operator.id);
  await runAsTenant("platform", () => people.restore(tenant));
  expect(await isAccessRevoked(database, tenant)).toBe(false);
  expect(await devices.deviceForToken(token)).toBeNull();
  expect(await listed()).toEqual(before);

  const { code } = await devices.mintPairCode(tenant, tenant);
  const paired = await devices.redeemPairCode({
    code,
    deviceId: `dev-${suite}`,
    name: "Studio desktop",
    platform: null,
  });
  expect(paired?.device.id).toBe(before[0]);
  expect((await devices.deviceForToken(paired?.token ?? ""))?.deviceId).toBe(
    `dev-${suite}`,
  );
  await pairedAgain();
});

/*
 * 0.2.28 left the computers of somebody it removed paired, and its ban says who took their access away and
 * not whether for good. Whoever is let back in by this version is asked about the same: what the trail has
 * since they were last in, and where that does not say, as removed.
 */
const SUSPENDED = ["platform.tenant_suspended"] as const;
const REMOVED = ["person.access_revoked"] as const;
type Told = readonly [event: string, payload?: Record<string, unknown>];
const upgrades: [string, string, Told[], Told[], boolean][] = [
  ["removed them", "admin", [], [REMOVED], false],
  ["took their access away, and the trail is gone", "admin", [], [], false],
  [
    "suspended them and removed them after",
    "admin",
    [],
    [SUSPENDED, REMOVED],
    false,
  ],
  [
    "removed them and suspended them after",
    "admin",
    [],
    [REMOVED, SUSPENDED],
    false,
  ],
  ["had the directory deactivate them", "scim:directory", [], [], false],
  [
    "suspended them, and the directory deactivated them after",
    "admin",
    [],
    [SUSPENDED, ["computer.terminated", { by: "scim:directory" }]],
    false,
  ],
  [
    "took their access away, the trail is gone, and their 熊宝 account was disabled after",
    "admin",
    [],
    [["platform.tenant_suspended", { reason: "xiongbao_account" }]],
    false,
  ],
  ["suspended them", "admin", [], [SUSPENDED], true],
  [
    "suspended them and stopped their computers",
    "admin",
    [],
    [SUSPENDED, ["computer.terminated", { by: "admin@acme.test" }]],
    true,
  ],
  [
    "suspended them, long after a removal that is over",
    "admin",
    [REMOVED, ["person.access_restored"]],
    [SUSPENDED],
    true,
  ],
  [
    // The directory took it back at once: what it did was still being carried out, and written down last.
    "suspended them, after a deactivation written down when it was over",
    "admin",
    [["person.reprovisioned"], ["person.deprovisioned"]],
    [SUSPENDED],
    true,
  ],
];
for (const [how, by, earlier, since, paired] of upgrades)
  test(`0.2.28 ${how}: let back in here, their computer ${paired ? "comes back" : "has to be paired again"}`, async () => {
    await seed();
    for (const event of earlier) await told(...event);
    await runAsTenant("platform", () =>
      database
        .insert(revokedAccess)
        .values({ email: email.toLowerCase(), revokedBy: by }),
    );
    for (const event of since) await told(...event);
    expect(await devices.deviceForToken(token)).toBeNull();
    const back = await runAsTenant("platform", () =>
      restoreAccess(database, tenant, by === "admin" ? "here" : "directory"),
    );
    expect(back).toEqual({ lifted: true, heldBy: null });
    await told("person.access_restored");
    expect((await devices.deviceForToken(token)) !== null).toBe(paired);
    // Still listed, for the pairing that brings it back.
    expect(await devices.list(tenant)).toHaveLength(1);
    if (!paired) await pairedAgain();
  });

test("0.2.28 had the directory deactivate them, and this version suspended them: the computer stays unpaired", async () => {
  await seed();
  await runAsTenant("platform", () =>
    database
      .insert(revokedAccess)
      .values({ email: email.toLowerCase(), revokedBy: "scim:directory" }),
  );
  await told("person.deprovisioned");
  // Written over the directory's, which is then back before the administrator is.
  await suspend();
  await restoreTenant(database, tenant);
  expect(await isAccessRevoked(database, tenant)).toBe(false);
  expect(await devices.deviceForToken(token)).toBeNull();
  await pairedAgain();
});

test("a computer of somebody the directory deactivated stays unpaired, even if nothing after the ban ran", async () => {
  await seed();
  const [row] = await runAsTenant(tenant, () =>
    database
      .select({
        deviceId: registeredDevices.deviceId,
        name: registeredDevices.name,
      })
      .from(registeredDevices)
      .where(eq(registeredDevices.tenantId, tenant)),
  );
  // No enterprise controls here, as after a restart between the two: the ban is all there is.
  const directory = (active: boolean) =>
    runAsTenant("platform", () =>
      reconcileDirectoryState(
        { database, initialAdminEmails: [] },
        { userId: tenant, active },
      ),
    );
  await directory(false);
  expect(await isAccessRevoked(database, tenant)).toBe(true);
  await directory(true);
  expect(await isAccessRevoked(database, tenant)).toBe(false);
  expect(await devices.deviceForToken(token)).toBeNull();
  // Still listed as it was, for the pairing that brings it back.
  expect(await devices.list(tenant)).toMatchObject([row ?? {}]);
  await pairedAgain();
});

test("a pairing code from before a suspension pairs nothing during it nor after it", async () => {
  await seed();
  const pair = (code: string) =>
    devices.redeemPairCode({
      code,
      deviceId: `other-${suite}`,
      name: "Somebody's laptop",
      platform: null,
    });
  const { code } = await devices.mintPairCode(tenant, tenant);
  const tried = await devices.mintPairCode(tenant, tenant);
  await suspend();
  // Typed while the account is off: a computer let in then would come alive with the restore.
  expect(await pair(tried.code)).toBeNull();
  await restoreTenant(database, tenant);
  expect(await pair(tried.code)).toBeNull();
  expect(await pair(code)).toBeNull();
  const fresh = await devices.mintPairCode(tenant, tenant);
  expect(await pair(fresh.code)).not.toBeNull();
});

test("a 熊宝 account disabled and enabled again is a suspension: the computer comes back, what was handed out before does not", async () => {
  await seed();
  const pair = (code: string) =>
    devices.redeemPairCode({
      code,
      deviceId: `later-${suite}`,
      name: "Somebody's laptop",
      platform: null,
    });
  const account = { id: ACCOUNT_REVOKER };
  const { code } = await devices.mintPairCode(tenant, tenant);
  await suspendTenant(database, tenant, account);
  expect(await devices.deviceForToken(token)).toBeNull();
  await restoreTenant(database, tenant, ACCOUNT_REVOKER);
  expect((await devices.deviceForToken(token))?.deviceId).toBe(`dev-${suite}`);
  expect(await pair(code)).toBeNull();

  // An administrator who suspends them meanwhile keeps them out: the account coming back opens nothing.
  const kept = await devices.mintPairCode(tenant, tenant);
  await suspendTenant(database, tenant, account);
  await suspend();
  await restoreTenant(database, tenant, ACCOUNT_REVOKER);
  expect(await isAccessRevoked(database, tenant)).toBe(true);
  expect(await devices.deviceForToken(token)).toBeNull();
  await restoreTenant(database, tenant);
  expect(await pair(kept.code)).toBeNull();
});

test("a chat account's linking code from before a suspension links nothing after it", async () => {
  await seed();
  const deliveries = createDeliveryStore(database);
  const [agentId, channelId] = [`bot-${suite}`, `chat-${suite}`];
  await runAsTenant(tenant, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "Linked",
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(channels)
      .values({ id: channelId, name: "Linked", description: "" });
  });
  const code = () =>
    runAsTenant(tenant, () =>
      deliveries.challenge(
        { ownerUserId: tenant, channelId, agentId, threadId: `th-${suite}` },
        "slack",
        null,
      ),
    );
  const consume = (id: string) =>
    runAsTenant(tenant, () => deliveries.consumeChallenge(id, tenant));
  const before = await code();
  await suspend();
  await restoreTenant(database, tenant);
  expect(await consume(before)).toBe(false);
  expect(await consume(await code())).toBe(true);
});

test("a phone signed in before a suspension is sent nothing until its notifications are switched on again", async () => {
  await seed();
  const deliveries = createDeliveryStore(database);
  const register = () =>
    runAsTenant(tenant, () =>
      deliveries.registerDevice({
        id: `phone-${suite}`,
        ownerUserId: tenant,
        token: `ExponentPushToken[${suite}]`,
        projectId: suite,
        platform: "ios",
      }),
    );
  const phones = async () =>
    (await runAsTenant(tenant, () => deliveries.devices(tenant))).length;
  await register();
  expect(await phones()).toBe(1);
  await suspend();
  await restoreTenant(database, tenant);
  expect(await phones()).toBe(0);
  await register();
  expect(await phones()).toBe(1);
});

test("the moment of a return outlives everything handed out before it", () => {
  expect(LONGEST_PASS_MS).toBeGreaterThanOrEqual(AGENT_MODEL_TOKEN_TTL_MS);
  expect(LONGEST_PASS_MS).toBeGreaterThanOrEqual(MAX_SESSION_AGE_MS);
});

test("an empty id is not a ban", async () => {
  // The callers pass whatever a token or a context resolved to. An empty string means nobody, and
  // reading it as "banned" would freeze the whole deployment rather than one workspace.
  expect(await isAccessRevoked(database, "")).toBe(false);
});

/*
 * An action that waited for the person, approved, and carried out by the server's own loop: a cloud
 * computer, git, or an app an administrator connected, none of which is behind the device token above.
 */
const approvals = createServerApprovalService({
  storedApprovals: createApprovalStore(database),
  config: { keyEncryptionKey: Buffer.alloc(32, 7).toString("base64") },
  database,
  settlement: "database",
  // Telling the person's channel and resuming a call in the browser are not part of this.
} as unknown as Parameters<typeof createServerApprovalService>[0]);
/** Every approval opened here, whose work item the decision left on the shared queue. */
const asked: string[] = [];
/** The approvals whose action was carried out, and the ones whose conversation went on. */
const carriedOut: string[] = [];
const continued: string[] = [];
/** What a group's row, a crew's step and an automation's firing were told when they were closed. */
const closed: unknown[][] = [];

const FIRING = randomUUID();

/** A routine's run and a goal's run, both stopped on this approval. */
async function runsWaitingOn(approvalId: string) {
  const id = randomUUID();
  const waiting = { kind: "approval" as const, approvalId };
  await runAsTenant(tenant, async () => {
    await database
      .insert(agents)
      .values({
        id: `bot-${suite}`,
        name: "Ada",
        type: "built_in",
        configuration: {},
      })
      .onConflictDoNothing();
    await database.insert(routines).values({
      id,
      ownerUserId: tenant,
      agentId: `bot-${suite}`,
      channelId: id,
      instruction: "Book the room",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 86_400_000),
    });
    await database
      .insert(routineRuns)
      .values({ id, routineId: id, status: "waiting", waiting });
    await database.insert(responsibilities).values({
      id,
      ownerUserId: tenant,
      agentId: `bot-${suite}`,
      channelId: id,
      threadId: id,
      title: "Rooms",
      instruction: "Book the room",
      successCriteria: "Booked",
    });
    await database.insert(responsibilityEvents).values({
      id,
      ownerUserId: tenant,
      source: "manual",
      externalId: id,
      type: "manual",
      payload: {},
    });
    await database.insert(responsibilityRuns).values({
      id,
      responsibilityId: id,
      eventId: id,
      status: "waiting",
      waiting,
    });
  });
  return () =>
    runAsTenant(tenant, async () => {
      const [routine] = await database
        .select()
        .from(routineRuns)
        .where(eq(routineRuns.id, id));
      const [goal] = await database
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, id));
      return { routine, goal };
    });
}

async function askFirst(): Promise<string> {
  const call = randomUUID();
  const request = await runAsTenant(tenant, () =>
    createApprovalStore(database).open(
      approvalAction({
        actorId: tenant,
        botId: `bot-${suite}`,
        toolRef: "calendar/create_event",
        effect: "write",
        scope: "Calendar",
        args: { title: call },
        continuation: {
          runId: `run-${call}`,
          threadId: `thread-${call}`,
          toolCallId: call,
          toolName: "create_event",
          args: { title: call },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
          initiator: automationFiringInitiator(FIRING),
        },
      }),
    ),
  );
  asked.push(request.id);
  return request.id;
}
const approve = (id: string) =>
  runAsTenant(tenant, () =>
    approvals.decide(tenant, id, "allow_once", "wechat"),
  );
const approvalOf = (id: string) =>
  runAsTenant(tenant, () => approvals.store.get(tenant, id));

/** The server's loop taking up this one decision, off a queue that holds nothing else. */
async function resumeLoopTakes(id: string): Promise<string[]> {
  const calls: string[] = [];
  let waiting = true;
  await createApprovalResumeTick({
    approvalQueue: {
      claim: async () => {
        if (!waiting) return [];
        waiting = false;
        return [
          {
            kind: "approval.resume",
            key: id,
            tenantId: tenant,
            payload: {
              ownerUserId: tenant,
              approvalId: id,
              threadId: `thread-${id}`,
            },
            attempts: 1,
          },
        ];
      },
      finish: async () => Boolean(calls.push("finish")),
      release: async () => Boolean(calls.push("release")),
    } as unknown as WorkQueue,
    approvalOwner: `ban-${suite}`,
    approvalService: approvals,
    executeApprovedAction: async (action: ApprovalAction) => {
      // As every tool does: the gate is asked first, and the check before the run stops there.
      await approvals.gate(action);
      carriedOut.push(id);
      return "created";
    },
    database,
    groupConversations: {
      continueWaiting: async (approvalId: string) => {
        continued.push(approvalId);
        return { replyText: "" };
      },
      endWaiting: async (...told: unknown[]) => {
        closed.push(["group", ...told]);
      },
    },
    pipeline: {
      actionHoldingApproval: async () => null,
      runHoldingApproval: async () => ({ runId: "crew-run", tenantId: tenant }),
      resume: async (told: unknown) => {
        closed.push(["crew", told]);
        return { status: "completed" };
      },
    },
    automations: {
      settleWaitingFiring: async (...told: unknown[]) =>
        Boolean(closed.push(["firing", ...told])),
    },
  } as unknown as Parameters<typeof createApprovalResumeTick>[0])();
  return calls;
}

test("an open account's approved action is carried out, and its conversation goes on", async () => {
  await seed();
  await liftBan();
  const id = await askFirst();
  await approve(id);

  expect(await resumeLoopTakes(id)).toEqual(["finish"]);

  expect(carriedOut).toContain(id);
  expect(continued).toContain(id);
  expect((await approvalOf(id)).status).toBe("completed");
});

test("an action approved before the ban is not carried out after it, nor once the ban is lifted", async () => {
  await seed();
  await liftBan();
  const id = await askFirst();
  await approve(id);
  await ban();

  expect(await resumeLoopTakes(id)).toEqual(["finish"]);

  expect(carriedOut).not.toContain(id);
  expect(continued).not.toContain(id);
  // Kept, with the reason, for the person to read when they are let back in.
  expect(await approvalOf(id)).toMatchObject({
    status: "completed",
    result: { error: APPROVAL_ACCESS_REVOKED },
  });

  // Nothing is made up for later: an approval this old may no longer be what they want.
  await liftBan();
  await resumeLoopTakes(id);
  expect(carriedOut).not.toContain(id);
  expect(continued).not.toContain(id);
});

test("what waited on an action the ban stopped is closed with the reason, not left waiting", async () => {
  await seed();
  await liftBan();
  const other = await runsWaitingOn(randomUUID());
  const id = await askFirst();
  const runs = await runsWaitingOn(id);
  await approve(id);
  await ban();
  closed.length = 0;

  await resumeLoopTakes(id);

  const ended = {
    status: "skipped",
    error: WAITING_ACCESS_REVOKED,
    waiting: null,
    finishedAt: expect.any(Date),
  };
  expect(await runs()).toMatchObject({ routine: ended, goal: ended });
  expect(closed).toEqual([
    // Everybody in the group reads this one: it does not say whose access was revoked.
    ["group", id, GROUP_WAITING_ENDED],
    [
      "crew",
      {
        tenantId: tenant,
        runId: "crew-run",
        error: WAITING_ACCESS_REVOKED,
        drive: false,
      },
    ],
    ["firing", FIRING, WAITING_ACCESS_REVOKED],
  ]);
  // One that waits on another request still waits: that request is still theirs to answer.
  expect(await other()).toMatchObject({
    routine: { status: "waiting" },
    goal: { status: "waiting" },
  });
  await liftBan();
});

test("a banned person's answer in a chat app decides nothing, and the request is void once they are back", async () => {
  await seed();
  await liftBan();
  const id = await askFirst();
  await ban();

  const refused = await approve(id).catch((error: unknown) => error);

  expect(refused).toBeInstanceOf(ApprovalRefusedError);
  // In Chinese, or the chat app says something vaguer in its place (`delivery/wechat/decisions.ts`).
  expect((refused as Error).message).toMatch(/[\u4e00-\u9fff]/u);
  expect(await approvalOf(id)).toMatchObject({
    status: "pending",
    decision: null,
  });

  // Let back in the way the people page and the operator's do, not by taking the row away.
  await restoreAccess(database, tenant, "here");
  expect(await approvalOf(id)).toMatchObject({
    status: "completed",
    decision: null,
    result: { error: VOIDED_REASON },
  });
  await expect(approve(id)).rejects.toBeInstanceOf(ApprovalRefusedError);
  // Asked for again, it is theirs to answer again.
  const again = await askFirst();
  await approve(again);
  expect((await approvalOf(again)).status).toBe("approved");
});

/*
 * 「总是允许」是给以后的活的：它不替停用以前的旧活、旧审批放行，只对恢复以后重新交代的有效。
 */
test("a standing 'always allow' passes what is asked for after the return, never what is left from before it", async () => {
  await seed();
  await liftBan();
  const asks = () => ({
    actorId: tenant,
    botId: `bot-${suite}`,
    toolRef: "calendar/create_event",
    effect: "write" as const,
    scope: "Calendar",
    args: { title: "Room" },
  });
  const gate = () => runAsTenant(tenant, () => approvals.gate(asks()));
  await runAsTenant(tenant, () =>
    approvals.setPreferences(tenant, { enabled: true }),
  );
  await expect(gate()).rejects.toThrow();
  // The rule is what lets it through.
  const alwaysAllow = () =>
    runAsTenant(tenant, () =>
      approvals.createRule(tenant, {
        behaviour: "allow",
        botId: "*",
        toolRef: "calendar/create_event",
        effect: "*",
        scope: "*",
      }),
    );
  await alwaysAllow();
  const before = Date.now();
  await workingFrom(tenant, before, gate);

  const waiting = await askFirst();
  const allowed = await askFirst();
  await approve(allowed);
  await ban();
  await expect(gate()).rejects.toBeInstanceOf(ApprovalRefusedError);
  await restoreAccess(database, tenant, "here");

  // Saving the rule again answers what still waits for an answer, and none of these does.
  await alwaysAllow();
  // A turn from before that is still going when they are back.
  await expect(workingFrom(tenant, before, gate)).rejects.toBeInstanceOf(
    ApprovalRefusedError,
  );
  for (const id of [waiting, allowed]) {
    await expect(approve(id)).rejects.toBeInstanceOf(ApprovalRefusedError);
    await resumeLoopTakes(id);
    expect(carriedOut).not.toContain(id);
    expect(continued).not.toContain(id);
    expect(await approvalOf(id)).toMatchObject({
      status: "completed",
      result: { error: VOIDED_REASON },
    });
  }

  await Bun.sleep(2);
  await workingFrom(tenant, Date.now(), gate);
});
