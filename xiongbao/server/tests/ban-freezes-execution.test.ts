import { afterAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  BotPausedError,
  checkRunningTurnsForTests,
  configureBotLifecycle,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { FOLLOW_UP_PREFIX, HEARTBEAT_PREFIX } from "../src/agents/light-model";
import { AGENT_MODEL_TOKEN_TTL_MS } from "../src/agents/model-proxy/token";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import { WAKE_UP_KIND } from "../src/agents/wake-up";
import type { ActionBecame } from "../src/approvals/action-became";
import { reopenStoppedApproval, takeBackUndone } from "../src/approvals/reopen";
import {
  createApprovalResumeTick,
  WAITING_ACCESS_REVOKED,
} from "../src/approvals/resume-sweep";
import {
  APPROVAL_OUTCOME_UNKNOWN,
  HANDLED_BY_PERSON,
} from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalAction,
  ApprovalRefusedError,
  approvalAction,
} from "../src/approvals/types";
import { createServerApprovalService } from "../src/approvals/wiring";
import { type AuditInitiator, PERSON_INITIATOR } from "../src/audit";
import { reconcileDirectoryState } from "../src/auth/scim";
import { automationFiringInitiator } from "../src/automations/initiator";
import { MAX_SESSION_AGE_MS } from "../src/content/token";
import { createDatabase } from "../src/db/client";
import {
  agents,
  approvalRequests,
  auditEvents,
  channels,
  groupTaskRuns,
  heartbeatRuns,
  intelligenceChannelMappings,
  registeredDevices,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  revokedAccess,
  routineRuns,
  routines,
  users,
  wakerGroups,
  workItems,
  xiongbaoAccountLinks,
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
import { PRIVATE_SHARE_EFFECT } from "../src/proactive/private-share";
import {
  isAccessRevoked,
  LONGEST_PASS_MS,
  unpairComputers,
} from "../src/tenant/access";
import { liftBan as restoreAccess } from "../src/tenant/bans";
import { runAsTenant } from "../src/tenant/context";
import {
  currentSignIn,
  type SignedInWith,
  withSignInFrame,
} from "../src/tenant/sign-in-frame";
import {
  APPROVAL_ACCESS_REVOKED,
  GROUP_WAITING_ENDED,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { workingFrom } from "../src/tenant/working-since";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../src/work/queue";
import {
  ACTION_CUT_REASONS,
  AccountCutError,
  configureSignIn,
  QUEUED_CUT_REASON,
  STARTED_TURN_CUT_REASONS,
  stopQueuedTurns,
} from "../src/xiongbao-account/sign-in";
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
    // What decisions and follow-ups left on the shared queue.
    await database.delete(workItems).where(eq(workItems.tenantId, tenant));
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

test("no turn starts for a banned person, and one already let through is stopped", async () => {
  // Heartbeats, a Bot's own follow-ups, handoffs: every turn nobody typed passes this guard.
  await seed();
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
  });
  const start = () =>
    runAsTenant(tenant, () =>
      serverTurnAdmission({
        ownerUserId: tenant,
        agentId: `agent-${suite}`,
        threadId: `thread-${suite}`,
      }),
    );
  try {
    const running = await start();
    await ban();
    await expect(start()).rejects.toBeInstanceOf(BotPausedError);
    await checkRunningTurnsForTests();
    expect(running.aborted).toBe(true);
    await liftBan();
    expect((await start()).aborted).toBe(false);
  } finally {
    await liftBan();
    resetBotLifecycleForTests();
  }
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
/** The approvals whose action was carried out, and the ones whose conversation went on. */
const carriedOut: string[] = [];
const continued: string[] = [];
/** Whose sign-in each action was carried out on, and each conversation went on with. */
const carriedOutWith: SignedInWith[] = [];
const continuedWith: SignedInWith[] = [];
/** What a group's row, a crew's step and an automation's firing were told when they were closed. */
const closed: unknown[][] = [];
/** What the loop said in a Bot's own conversation, and whether a group's row waits. */
const saidIn: { threadId: string; text: string }[] = [];
let midRun = false;
let waitsInGroup = false;
/** What was sent on to the channel the person writes from, such as WeChat. */
const sentOn: unknown[] = [];

/** What an approved action does here, past the gate. */
const book = async (): Promise<string> => "created";
let act = book;
/** What happens when the turn that asked is carried on. */
const goOn = async (): Promise<void> => undefined;
let carryOn = goOn;
/** The turn itself, for a test that has the group really run it. */
let turnGoesOn:
  | ((turn: { onStarted?: () => void }) => Promise<void>)
  | undefined;
/** What an item was put back with. */
const putBackWith: unknown[] = [];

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

async function askFirst(
  initiator: AuditInitiator = automationFiringInitiator(FIRING),
): Promise<string> {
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
          initiator,
        },
      }),
    ),
  );
  return request.id;
}
const approve = (id: string) =>
  runAsTenant(tenant, () =>
    approvals.decide(tenant, id, "allow_once", "wechat"),
  );
const deny = (id: string) =>
  runAsTenant(tenant, () => approvals.decide(tenant, id, "deny", "wechat"));
const approvalOf = (id: string) =>
  runAsTenant(tenant, () => approvals.store.get(tenant, id));

/** The server's loop taking up this one decision, off a queue that holds nothing else. */
async function resumeLoopTakes(
  id: string,
  database_ = database,
  attempts = 1,
): Promise<string[]> {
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
            attempts,
          },
        ];
      },
      finish: async () => Boolean(calls.push("finish")),
      release: async ({
        uncounted,
        payload,
      }: {
        uncounted?: boolean;
        payload?: unknown;
      }) => {
        putBackWith.push(payload);
        return Boolean(calls.push(uncounted ? "release uncounted" : "release"));
      },
    } as unknown as WorkQueue,
    approvalOwner: `ban-${suite}`,
    approvalService: approvals,
    executeApprovedAction: async (action: ApprovalAction) => {
      // As every tool does: the gate is asked first, and the check before the run stops there.
      await approvals.gate(action);
      carriedOut.push(id);
      carriedOutWith.push(await currentSignIn(tenant));
      return act();
    },
    database: database_,
    reopen: (approval: { id: string; ownerUserId: string }) =>
      reopenStoppedApproval(database, approval),
    groupConversations: {
      continueWaiting: async (
        approvalId: string,
        run: () => Promise<{ replyText: string }>,
      ) => {
        if (turnGoesOn)
          return run().catch((error: Error) => {
            closed.push(["group", approvalId, error.message]);
            throw error;
          });
        await carryOn();
        continued.push(approvalId);
        continuedWith.push(await currentSignIn(tenant));
        return { replyText: "" };
      },
      endWaiting: async (...told: unknown[]) => {
        closed.push(["group", ...told]);
        return waitsInGroup;
      },
    },
    approvalContinuationRunner: async (turn: { onStarted?: () => void }) => {
      await turnGoesOn?.(turn);
      return { replyText: "" };
    },
    channelStore: {
      recordActivity: async (
        _actor: unknown,
        channelId: string,
        { text }: { text: string },
      ) => {
        saidIn.push({ threadId: channelId, text });
      },
    },
    actorFor: async (id: string) => ({ id, role: "user" }),
    say: async ({ threadId, text }: { threadId: string; text: string }) =>
      !midRun && Boolean(saidIn.push({ threadId, text })),
    notify: async (...told: unknown[]) => {
      sentOn.push(told);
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

  // As the restore would end them, which finds them over by then: void, and not a run that failed.
  const ended = {
    status: "skipped",
    error: VOIDED_REASON,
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

/** The person's 熊宝 account, linked to their original one, is cut; or it is restored. */
const setCut = (disabled: boolean) =>
  runAsTenant(tenant, () =>
    database.transaction(async (tx) => {
      await tx
        .insert(xiongbaoAccountLinks)
        .values({
          userId: tenant,
          accountId: tenant,
          userName: "小王",
          disabled,
        })
        .onConflictDoUpdate({
          target: xiongbaoAccountLinks.userId,
          set: { disabled },
        });
      if (disabled) (await takeBackUndone(tx, tenant))();
    }),
  );

test("denied, then the 熊宝 account is cut before the loop gets to it: no turn starts, what waited is closed, the conversation is told", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    for (const inGroup of [false, true]) {
      await setCut(false);
      const id = await askFirst();
      const runs = await runsWaitingOn(id);
      await deny(id);
      await setCut(true);
      // Restored before its turn comes: still not gone on with.
      if (inGroup) await setCut(false);
      closed.length = 0;
      saidIn.length = 0;
      waitsInGroup = inGroup;

      expect(await resumeLoopTakes(id)).toEqual(["finish"]);

      expect(continued).not.toContain(id);
      const ended = {
        status: "skipped",
        error: QUEUED_CUT_REASON,
        waiting: null,
      };
      expect(await runs()).toMatchObject({ routine: ended, goal: ended });
      expect(closed.map(([who]) => who)).toEqual(["group", "crew", "firing"]);
      expect(closed[0]).toEqual(["group", id, QUEUED_CUT_REASON]);
      // A group reads it on its own row; anywhere else it is said once.
      expect(saidIn.map(({ text }) => text)).toEqual(
        inGroup ? [] : [QUEUED_CUT_REASON],
      );
      expect((await approvalOf(id)).decision).toBe("deny");
    }
  } finally {
    waitsInGroup = false;
    configureSignIn({});
  }
});

test("cut and disabled as a whole: what they had approved is void, not given back to approve again", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    for (const restored of [false, true]) {
      const id = await askFirst();
      await approve(id);
      // Approved in the moment of the cut, which marked the queued work and did not see the approval.
      await runAsTenant(tenant, () =>
        database.transaction((tx) => stopQueuedTurns(tx, tenant)),
      );
      await ban();
      if (restored) await restoreAccess(database, tenant, "here");

      await resumeLoopTakes(id);

      expect(carriedOut).not.toContain(id);
      expect(continued).not.toContain(id);
      expect(await approvalOf(id)).toMatchObject({
        status: "completed",
        result: { error: restored ? VOIDED_REASON : APPROVAL_ACCESS_REVOKED },
      });
      await liftBan();
    }
  } finally {
    configureSignIn({});
  }
});

/*
 * Told that the work was not finished and to ask for it again, a person does it again: a mail that was
 * sent is sent twice. So an action that ran is said to have run, and one nothing vouches for is looked at
 * first.
 */
const cutWhileActing: Record<
  string,
  [became: ActionBecame, act: () => Promise<string>]
> = {
  "the app answered": ["done", book],
  "the command ran": ["done", async () => '{"ok":true,"exitCode":0}'],
  "the command failed": ["unsure", async () => '{"ok":true,"exitCode":1}'],
  "it waits for a computer that is away": [
    "unsure",
    async () => '{"ok":true,"queued":true,"key":"k"}',
  ],
  "the app failed": [
    "unsure",
    async () => {
      throw new Error("The connection was lost.");
    },
  ],
};
for (const [name, [became, acts]] of Object.entries(cutWhileActing))
  test(`the 熊宝 account is cut while an approved action runs, and ${name}: the person is told it is ${became}`, async () => {
    await seed();
    await liftBan();
    configureSignIn({ database });
    try {
      await setCut(false);
      const id = await askFirst();
      const runs = await runsWaitingOn(id);
      await approve(id);
      closed.length = 0;
      saidIn.length = 0;
      act = async () => {
        await setCut(true);
        return acts();
      };

      expect(await resumeLoopTakes(id)).toEqual(["finish"]);

      expect(carriedOut.filter((each) => each === id)).toHaveLength(1);
      expect(continued).not.toContain(id);
      const said = ACTION_CUT_REASONS[became];
      const ended = { status: "skipped", error: said, waiting: null };
      expect(await runs()).toMatchObject({ routine: ended, goal: ended });
      expect(closed[0]).toEqual(["group", id, said]);
      expect(saidIn.map(({ text }) => text)).toEqual([said]);
      expect((await approvalOf(id)).status).toBe("completed");
    } finally {
      act = book;
      configureSignIn({});
    }
  });

test("the 熊宝 account is cut after the person did it themselves, or after the server died doing it: neither is said to be left undone", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    const died = async (id: string) => {
      await approve(id);
      const { action } = await approvalOf(id);
      await runAsTenant(tenant, () =>
        approvals.store.consume(tenant, id, action.actionDigest),
      );
    };
    const byHand = (id: string) =>
      runAsTenant(tenant, () =>
        database
          .update(approvalRequests)
          .set({
            status: "approved",
            decision: "handled",
            decidedAt: new Date(),
          })
          .where(eq(approvalRequests.id, id)),
      );
    const cases = [
      ["done", byHand, { content: HANDLED_BY_PERSON }],
      [
        "unsure",
        died,
        { content: APPROVAL_OUTCOME_UNKNOWN, error: APPROVAL_OUTCOME_UNKNOWN },
      ],
    ] as const;
    for (const [became, decided, result] of cases) {
      await setCut(false);
      const id = await askFirst();
      await decided(id);
      await runAsTenant(tenant, () =>
        database
          .insert(workItems)
          .values({
            kind: "approval.resume",
            key: id,
            tenantId: tenant,
            payload: { ownerUserId: tenant, approvalId: id },
          })
          .onConflictDoNothing(),
      );
      await setCut(true);
      saidIn.length = 0;

      expect(await resumeLoopTakes(id)).toEqual(["finish"]);

      expect(carriedOut).not.toContain(id);
      expect(saidIn.map(({ text }) => text)).toEqual([
        ACTION_CUT_REASONS[became],
      ]);
      expect((await approvalOf(id)).result).toEqual(result);
    }
  } finally {
    configureSignIn({});
  }
});

test("the 熊宝 account is cut while an approved action runs: said once the conversation is free, and where the person writes from", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    await setCut(false);
    const id = await askFirst();
    const { action } = await approvalOf(id);
    const channelId = randomUUID();
    await runAsTenant(tenant, async () => {
      await database
        .insert(channels)
        .values({ id: channelId, name: "Ada", description: "" });
      await database.insert(intelligenceChannelMappings).values({
        userId: tenant,
        channelId,
        threadId: action.threadId,
      });
    });
    await approve(id);
    saidIn.length = 0;
    sentOn.length = 0;
    act = async () => {
      await setCut(true);
      return book();
    };
    midRun = true;
    putBackWith.length = 0;

    // Mid-run, the line would be lost. It is put back to be said later, and costs no try.
    expect(await resumeLoopTakes(id)).toEqual(["release uncounted"]);
    // It has nothing left to do on a computer, so it holds up nobody's there.
    expect(putBackWith).toEqual([{ computer: null }]);
    expect([saidIn, sentOn]).toEqual([[], []]);
    expect((await approvalOf(id)).status).not.toBe("completed");

    midRun = false;
    expect(await resumeLoopTakes(id)).toEqual(["finish"]);
    expect(carriedOut.filter((each) => each === id)).toHaveLength(1);
    const text = ACTION_CUT_REASONS.done;
    expect(saidIn).toEqual([{ threadId: action.threadId, text }]);
    expect(sentOn).toEqual([
      [
        {
          ownerUserId: tenant,
          channelId,
          agentId: action.botId,
          threadId: action.threadId,
        },
        { id: `approval-cut-${id}`, text, kind: "reply" },
      ],
    ]);
  } finally {
    act = book;
    midRun = false;
    configureSignIn({});
  }
});

test("the 熊宝 account is cut on the last try, while the conversation is mid-run: still said once it is free", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    await setCut(false);
    const id = await askFirst();
    await approve(id);
    saidIn.length = 0;
    carryOn = async () => {
      await setCut(true);
      throw new Error("The model provider is unreachable.");
    };
    midRun = true;
    expect(await resumeLoopTakes(id, database, DEFAULT_MAX_ATTEMPTS)).toEqual([
      "release uncounted",
    ]);
    expect(saidIn).toEqual([]);

    midRun = false;
    expect(await resumeLoopTakes(id, database, DEFAULT_MAX_ATTEMPTS)).toEqual([
      "finish",
    ]);
    expect(carriedOut.filter((each) => each === id)).toHaveLength(1);
    expect(saidIn.map(({ text }) => text)).toEqual([ACTION_CUT_REASONS.done]);
    expect((await approvalOf(id)).status).toBe("completed");
  } finally {
    carryOn = goOn;
    midRun = false;
    configureSignIn({});
  }
});

test.each([
  ["before", "group"],
  ["after", "group"],
  ["after", "chat"],
  ["after", "busy chat"],
] as const)(
  "the 熊宝 account is cut once the action is done, just %s the %s's turn goes on from it: the person is told the action was done",
  async (when, where) => {
    await seed();
    await liftBan();
    configureSignIn({ database });
    try {
      await setCut(false);
      const id = await askFirst();
      const { action } = await approvalOf(id);
      const channelId = randomUUID();
      if (where !== "group")
        await runAsTenant(tenant, async () => {
          await database
            .insert(channels)
            .values({ id: channelId, name: "Ada", description: "" });
          await database.insert(intelligenceChannelMappings).values({
            userId: tenant,
            channelId,
            threadId: action.threadId,
          });
        });
      await approve(id);
      [closed, saidIn, sentOn].forEach((each) => {
        each.length = 0;
      });
      turnGoesOn = async (turn) => {
        if (when === "after") turn.onStarted?.();
        midRun = where === "busy chat";
        await setCut(true);
        throw new Error(QUEUED_CUT_REASON);
      };

      expect(await resumeLoopTakes(id)).toEqual([
        when === "after" ? "finish" : "release",
      ]);

      const said =
        when === "after"
          ? STARTED_TURN_CUT_REASONS.done
          : ACTION_CUT_REASONS.done;
      expect(carriedOut.filter((each) => each === id)).toHaveLength(1);
      if (where === "group") expect(closed[0]).toEqual(["group", id, said]);
      else {
        // In the conversation itself. One that is mid-run would lose it, so it is said on the roster.
        const threadId = where === "chat" ? action.threadId : channelId;
        expect(saidIn).toEqual([{ threadId, text: said }]);
        expect(sentOn).toMatchObject([[{}, { text: said }]]);
      }
    } finally {
      midRun = false;
      turnGoesOn = undefined;
      configureSignIn({});
    }
  },
);

test("the only account they have is disabled while the turn goes on from a finished action: they are told the action was done", async () => {
  await seed();
  await liftBan();
  const id = await askFirst();
  await approve(id);
  closed.length = 0;
  // Nothing in the queue is marked for them: that the turn ended so is all there is to tell.
  turnGoesOn = async (turn) => {
    turn.onStarted?.();
    throw new AccountCutError();
  };
  try {
    expect(await resumeLoopTakes(id)).toEqual(["finish"]);
    expect(closed[0]).toEqual(["group", id, STARTED_TURN_CUT_REASONS.done]);
  } finally {
    turnGoesOn = undefined;
  }
});

/*
 * The answer says little about the turn that went on from it: allowed to share something private, it sends
 * the message itself, and after an action nobody can vouch for it may have done more.
 */
test.each([
  ["not_done", PRIVATE_SHARE_EFFECT, book],
  [
    "unsure",
    undefined,
    async () => {
      throw new Error("The connection was lost.");
    },
  ],
] as const)(
  "the 熊宝 account is cut in the middle of the turn that goes on, with the action %s: the person is told to look how far it got",
  async (became, effect, acts) => {
    await seed();
    await liftBan();
    configureSignIn({ database });
    try {
      await setCut(false);
      const id = await askFirst();
      if (effect)
        await runAsTenant(tenant, () =>
          database
            .update(approvalRequests)
            .set({
              action: sql`jsonb_set(${approvalRequests.action}, '{effect}', to_jsonb(${effect}::text))`,
            })
            .where(eq(approvalRequests.id, id)),
        );
      await approve(id);
      closed.length = 0;
      act = acts;
      turnGoesOn = async (turn) => {
        turn.onStarted?.();
        await setCut(true);
        throw new Error(QUEUED_CUT_REASON);
      };

      expect(await resumeLoopTakes(id)).toEqual(["finish"]);

      expect(closed[0]).toEqual([
        "group",
        id,
        STARTED_TURN_CUT_REASONS[became],
      ]);
    } finally {
      act = book;
      turnGoesOn = undefined;
      configureSignIn({});
    }
  },
);

/** Each kind of arranged work: writes one with this source, and answers what its turns are started by. */
const arranged: Record<
  string,
  (id: string, signedInWith: SignedInWith) => Promise<AuditInitiator>
> = {
  routine: async (id, signedInWith) => {
    await database.insert(routines).values({
      id,
      ownerUserId: tenant,
      agentId: `bot-${suite}`,
      channelId: id,
      instruction: "Book the room",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 86_400_000),
      signedInWith,
    });
    return { kind: "routine", id };
  },
  goal: async (id, signedInWith) => {
    await database.insert(responsibilities).values({
      id,
      ownerUserId: tenant,
      agentId: `bot-${suite}`,
      channelId: id,
      threadId: id,
      title: "Rooms",
      instruction: "Book the room",
      successCriteria: "Booked",
      signedInWith,
    });
    return { kind: "responsibility", id };
  },
  heartbeat: async (id, signedInWith) => {
    await database
      .update(agents)
      .set({ configuration: { heartbeat: { signedInWith } } })
      .where(eq(agents.id, `bot-${suite}`));
    await database.insert(heartbeatRuns).values({
      id,
      ownerUserId: tenant,
      agentId: `bot-${suite}`,
      scheduledFor: new Date(),
    });
    return { kind: "routine", id: `${HEARTBEAT_PREFIX}${id}` };
  },
  "follow-up": async (id, signedInWith) => {
    await database.insert(workItems).values({
      kind: WAKE_UP_KIND,
      key: id,
      payload: { ownerUserId: tenant, signedInWith },
    });
    return { kind: "routine", id: `${FOLLOW_UP_PREFIX}${id}` };
  },
  "handed on by a routine": async (id, signedInWith) => ({
    kind: "handoff",
    id: `bot-${suite}`,
    origin: await arranged.routine!(id, signedInWith),
  }),
};

test("what the person's own work asked, with the original sign-in, goes on after the cut", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    for (const [kind, arrange] of Object.entries(arranged))
      for (const signedInWith of ["own", "xiongbao"] as const) {
        await setCut(false);
        const id = await askFirst(
          await runAsTenant(tenant, () => arrange(randomUUID(), signedInWith)),
        );
        await deny(id);
        await setCut(true);
        continuedWith.length = 0;
        await resumeLoopTakes(id);
        expect([kind, signedInWith, continuedWith]).toEqual([
          kind,
          signedInWith,
          signedInWith === "own" ? ["own"] : [],
        ]);
      }
  } finally {
    configureSignIn({});
  }
});

test("a crew's step that waited goes on when its run was started with the original sign-in", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    for (const signedInWith of ["own", "xiongbao"] as const) {
      await setCut(false);
      const id = await askFirst(PERSON_INITIATOR);
      await runAsTenant(tenant, async () => {
        const [group] = await database
          .insert(wakerGroups)
          .values({ name: `Crew ${id}` })
          .returning({ id: wakerGroups.id });
        await database.insert(groupTaskRuns).values({
          groupId: group!.id,
          status: "awaiting_action",
          signedInWith,
          steps: [{ id: "one", approvalId: id }],
        } as unknown as typeof groupTaskRuns.$inferInsert);
      });
      await deny(id);
      await setCut(true);
      continuedWith.length = 0;
      await resumeLoopTakes(id);
      expect(continuedWith).toEqual(signedInWith === "own" ? ["own"] : []);
    }
  } finally {
    configureSignIn({});
  }
});

test("an approved action is carried out as nobody's, and the turn goes on as the work's that asked", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    await setCut(false);
    const id = await askFirst(
      await runAsTenant(tenant, () => arranged.routine!(randomUUID(), "own")),
    );
    await approve(id);
    carriedOutWith.length = 0;
    continuedWith.length = 0;
    await resumeLoopTakes(id);
    expect(carriedOutWith).toEqual(["unknown"]);
    expect(continuedWith).toEqual(["own"]);
  } finally {
    configureSignIn({});
  }
});

test("a decision saved as the 熊宝 account was cut goes back to its person, who approves it again", async () => {
  await seed();
  await liftBan();
  configureSignIn({ database });
  try {
    await setCut(false);
    const id = await askFirst();
    await setCut(true);
    // The cut saw an undecided request; the decision was committed right after, and its line was marked.
    await approve(id);
    await runAsTenant(tenant, () => stopQueuedTurns(database, tenant));
    closed.length = 0;
    saidIn.length = 0;

    // Its line on the queue is gone with the decision, so there is none to finish.
    expect(await resumeLoopTakes(id)).toEqual([]);
    expect(
      await runAsTenant(tenant, () =>
        database.select().from(workItems).where(eq(workItems.key, id)),
      ),
    ).toEqual([]);
    expect(carriedOut).not.toContain(id);
    expect(continued).not.toContain(id);
    // Nothing that waits on it is closed: it is still to be decided.
    expect([closed, saidIn]).toEqual([[], []]);
    expect(await approvalOf(id)).toMatchObject({
      status: "pending",
      decision: null,
    });

    await expect(approve(id)).rejects.toBeInstanceOf(ApprovalRefusedError);
    await withSignInFrame(
      async () => ({ userId: tenant, via: "own" }),
      () => approve(id),
    );
    await resumeLoopTakes(id);
    expect(carriedOut).toContain(id);
  } finally {
    configureSignIn({});
  }
});

test("a decision whose source cannot be read is put back at once, and costs no try", async () => {
  await seed();
  await liftBan();
  const id = await askFirst();
  await deny(id);
  const down = new Proxy(database, {
    get: (target, key) =>
      key === "select"
        ? () => {
            throw new Error("the database is not answering");
          }
        : Reflect.get(target, key),
  });
  expect(await resumeLoopTakes(id, down)).toEqual(["release uncounted"]);
  expect(continued).not.toContain(id);
  expect(await resumeLoopTakes(id)).toEqual(["finish"]);
  expect(continued).toContain(id);
});
