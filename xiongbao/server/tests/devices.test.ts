import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { createBotLifecycleStore } from "../src/agents/lifecycle";
import { type AppVariables, createRequireUser } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  agents,
  channels,
  devicePairCodes,
  intelligenceChannelMappings,
  OFFLINE_AFTER_MS,
  registeredDevices,
  tasks,
  threadRuns,
  threads,
  users,
} from "../src/db/schema";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceRoutes, createRunnerRoutes } from "../src/devices/routes";
import { createPersonDeviceSelector } from "../src/devices/selection";
import {
  type RunnerSocketLike,
  runnerMessage,
  runnerOpen,
} from "../src/devices/socket";
import { accountName, createDeviceStore } from "../src/devices/store";
import {
  CONSENT_DUE_CODE,
  CONSENT_DUE_MESSAGE,
  configureConsentGate,
} from "../src/legal/gate";
import { createDelivery } from "../src/tasks/delivery";
import {
  EXPECTED_USER_HEADER,
  SESSION_ACCOUNT_CHANGED_CODE,
} from "../src/team-bots/routes";
import { runAsTenant } from "../src/tenant/context";
import { createLastTurnRoutes } from "../src/threads/last-turn";
import { createUserPreferencesStore } from "../src/user-preferences";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * Ticket 016 acceptance: a machine of the tenant's own, admitted by a code and kept present by a beat.
 *
 * The runner arrives with no session — that is the design, since the machine being set up is in
 * somebody's study and has nothing to log in with — so these tests mount the routes exactly the way
 * `index.ts` does and speak as a runner does: a code, then a bearer token, and nothing else.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenant = `dev-${suite}`;
const other = `dev-other-${suite}`;
/** One more, for a computer that goes from one tenant to another. */
const next = `dev-next-${suite}`;
const store = createDeviceStore(database);
/** The socket handler takes the dispatch channel; these frames only need one that is empty. */
const channel = createDeviceChannel();
beforeAll(async () => {
  for (const id of [tenant, other, next])
    await runAsTenant(id, () =>
      database
        .insert(users)
        .values({ id, email: `${id}@example.test`, name: id }),
    );
});

const actor =
  (id: string): MiddlewareHandler<{ Variables: AppVariables }> =>
  async (context, next) => {
    context.set("actor", {
      id,
      email: `${id}@example.test`,
      role: "user" as const,
    });
    await next();
  };

const mine = createDeviceRoutes(store, actor(tenant));
const theirs = createDeviceRoutes(store, actor(other));
const runner = createRunnerRoutes(store);

async function call<T>(
  app: { request: (input: Request) => Response | Promise<Response> },
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const response = await app.request(
    new Request(`http://xiongbao.test${path}`, {
      method,
      headers: {
        ...(options.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as T,
  };
}

type DeviceRow = {
  id: string;
  deviceId: string;
  name: string;
  platform: string | null;
  lastSeenAt: string | null;
  online: boolean;
  pairedByUserId: string | null;
};

/** Pair a machine end to end, the way the runner does it: mint, then spend. */
async function pair(deviceId: string, name = "Studio desktop") {
  const minted = await call<{ code: string }>(mine, "POST", "/pair");
  expect(minted.status).toBe(201);
  const claimed = await call<{ token: string; device: DeviceRow }>(
    runner,
    "POST",
    "/register",
    {
      body: {
        code: minted.body.code,
        deviceId,
        name,
        platform: "win32",
        keepsAccountsApart: true,
      },
    },
  );
  expect(claimed.status).toBe(201);
  if (!claimed.body.token) throw new Error("The pairing returned no token.");
  return { token: claimed.body.token, device: claimed.body.device };
}

test("a pairing code admits one machine, and its token is shown once", async () => {
  const { token, device } = await pair(`${suite}-studio`);
  expect(device.name).toBe("Studio desktop");
  expect(device.online).toBeTrue();

  const listed = await call<{ devices: DeviceRow[] }>(mine, "GET", "/");
  const row = listed.body.devices.find((d) => d.deviceId === `${suite}-studio`);
  expect(row?.online).toBeTrue();
  expect(row?.platform).toBe("win32");

  // What the deployment kept is a hash, and the token appears in no stored column.
  const [stored] = await runAsTenant(tenant, () =>
    database
      .select({ tokenHash: registeredDevices.tokenHash })
      .from(registeredDevices)
      .where(eq(registeredDevices.id, device.id)),
  );
  expect(stored!.tokenHash).not.toContain(token);
  expect(stored!.tokenHash.length).toBe(64);
  expect(JSON.stringify(listed.body).includes(stored!.tokenHash)).toBeFalse();
});

test("a spent, an unknown and an expired code are refused identically", async () => {
  const minted = await call<{ code: string }>(mine, "POST", "/pair");
  const first = await call<{ token: string }>(runner, "POST", "/register", {
    body: {
      code: minted.body.code,
      deviceId: `${suite}-twice`,
      name: "Twice",
      keepsAccountsApart: true,
    },
  });
  expect(first.status).toBe(201);

  const spent = await call<{ error?: string }>(runner, "POST", "/register", {
    body: {
      code: minted.body.code,
      deviceId: `${suite}-twice`,
      name: "Twice",
      keepsAccountsApart: true,
    },
  });
  const unknown = await call<{ error?: string }>(runner, "POST", "/register", {
    body: {
      code: "ZZZZZZZZ",
      deviceId: `${suite}-ghost`,
      name: "Ghost",
      keepsAccountsApart: true,
    },
  });

  // Expired, minted directly because the live window is ten minutes and a test should not wait out.
  const expired = `${suite}-expired`;
  await runAsTenant(tenant, () =>
    database.insert(devicePairCodes).values({
      code: expired,
      tenantId: tenant,
      expiresAt: new Date(Date.now() - 1_000),
    }),
  );
  const stale = await call<{ error?: string }>(runner, "POST", "/register", {
    body: {
      code: expired,
      deviceId: `${suite}-late`,
      name: "Late",
      keepsAccountsApart: true,
    },
  });

  expect(spent.status).toBe(403);
  expect(unknown.status).toBe(403);
  expect(stale.status).toBe(403);
  // Same sentence for all three: which one it was is only useful to somebody trying codes.
  expect(spent.body.error).toBe(unknown.body.error);
  expect(stale.body.error).toBe(spent.body.error);

  const listed = await call<{ devices: DeviceRow[] }>(mine, "GET", "/");
  expect(
    listed.body.devices.some((d) => d.deviceId === `${suite}-late`),
  ).toBeFalse();
});

test("a missing or wrong required field is a refusal, not a half-registration", async () => {
  const minted = await call<{ code: string }>(mine, "POST", "/pair");
  const noName = await call(runner, "POST", "/register", {
    body: { code: minted.body.code, deviceId: `${suite}-nameless` },
  });
  expect(noName.status).toBe(400);
  const notJson = await runner.request(
    new Request("http://xiongbao.test/register", {
      method: "POST",
      body: "code",
    }),
  );
  expect(notJson.status).toBe(400);
});

test("presence is the last beat: a silent machine goes offline inside a minute", async () => {
  const { token, device } = await pair(`${suite}-beat`);

  const beat = await call<{ ok: boolean }>(runner, "POST", "/heartbeat", {
    token,
  });
  expect(beat.status).toBe(200);
  expect(beat.body.ok).toBeTrue();

  const fresh = (await store.list(tenant)).find(
    (row) => row.deviceId === `${suite}-beat`,
  );
  expect(fresh?.online).toBeTrue();

  // A machine switched off at the wall sends no goodbye, so time alone has to turn it offline.
  await runAsTenant(tenant, () =>
    database
      .update(registeredDevices)
      .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
      .where(eq(registeredDevices.id, device.id)),
  );
  const quiet = (await store.list(tenant)).find(
    (row) => row.deviceId === `${suite}-beat`,
  );
  expect(quiet?.online).toBeFalse();

  await call(runner, "POST", "/heartbeat", { token });
  const back = (await store.list(tenant)).find(
    (row) => row.deviceId === `${suite}-beat`,
  );
  expect(back?.online).toBeTrue();
});

test("no token and a token that is not a device both get 401", async () => {
  const anonymous = await call(runner, "POST", "/heartbeat", {});
  expect(anonymous.status).toBe(401);
  const forged = await call(runner, "POST", "/heartbeat", {
    token: "obot_dev_not-a-real-device-token",
  });
  expect(forged.status).toBe(401);
  const wrongShape = await call(runner, "POST", "/heartbeat", {
    token: "sk-somebody-elses-key",
  });
  expect(wrongShape.status).toBe(401);
});

test("a device remembers who minted its pair code", async () => {
  const { device } = await pair(`${suite}-owned`);
  expect(device.pairedByUserId).toBe(tenant);
  const listed = await store.list(tenant);
  expect(
    listed.find((row) => row.deviceId === `${suite}-owned`)?.pairedByUserId,
  ).toBe(tenant);
});

test("re-pairing by another person moves the owner", async () => {
  const deviceId = `${suite}-moved`;
  for (const person of ["person-a", "person-b"]) {
    const minted = await store.mintPairCode(tenant, person);
    const paired = await store.redeemPairCode({
      code: minted.code,
      deviceId,
      name: "Shared box",
      platform: null,
    });
    expect(paired?.device.pairedByUserId).toBe(person);
  }
  const listed = await store.list(tenant);
  const rows = listed.filter((row) => row.deviceId === deviceId);
  expect(rows.length).toBe(1);
  expect(rows[0]?.pairedByUserId).toBe("person-b");
});

test("what somebody else shared on a computer is not on it for the next person, not even before it reports", async () => {
  const deviceId = `${suite}-handed-on`;
  const pairedBy = async (person: string) => {
    const { code } = await store.mintPairCode(tenant, person);
    const paired = await store.redeemPairCode({
      code,
      deviceId,
      name: "Shared box",
      platform: null,
    });
    if (!paired) throw new Error("The computer was not paired.");
    return paired;
  };
  const row = async () =>
    (await store.list(tenant)).find((each) => each.deviceId === deviceId);
  await pairedBy("person-a");
  await store.heartbeat(
    tenant,
    deviceId,
    [{ ref: "fld_AAAAAAAAAAAAAAAAAAAAAA", name: "A 的账本" }],
    [{ ref: "app_AAAAAAAAAAAAAAAAAAAAAA", name: "A 的数据库" }],
  );
  expect((await row())?.roots).toHaveLength(1);

  // Its own person pairs it again: nothing goes missing.
  await pairedBy("person-a");
  expect((await row())?.roots).toHaveLength(1);
  expect((await row())?.apps).toHaveLength(1);

  await pairedBy("person-b");
  expect((await row())?.roots).toEqual([]);
  expect((await row())?.apps).toEqual([]);
});

/** One pairing over the wire, by `person` of `tenantId`. `saying` is what the device app adds of itself. */
async function register(
  input: { tenantId: string; person: string; deviceId: string },
  saying: Record<string, unknown> = { keepsAccountsApart: true },
  spending?: string,
) {
  const code =
    spending ?? (await store.mintPairCode(input.tenantId, input.person)).code;
  const answer = await call<{
    token?: string;
    account?: string;
    error?: string;
    otherAccount?: boolean;
  }>(runner, "POST", "/register", {
    body: {
      code,
      deviceId: input.deviceId,
      name: "Front desk",
      platform: "win32",
      ...saying,
    },
  });
  return { code, ...answer };
}

test("a computer is told whose it is: the same for the same person, another for anybody else", async () => {
  const deviceId = `${suite}-whose`;
  const of = async (tenantId: string, person: string) => {
    const paired = await register({ tenantId, person, deviceId });
    expect(paired.status).toBe(201);
    const owner = await store.deviceForToken(paired.body.token ?? "");
    if (!owner) throw new Error("The token opens no socket.");
    // The socket says the same, for a computer that was paired before the server said it at all.
    const sent: string[] = [];
    const socket: RunnerSocketLike = {
      data: { runner: owner },
      send: (value) => sent.push(value),
    };
    await runnerOpen(socket, store, createDeviceChannel());
    expect(JSON.parse(sent[0] ?? "null")).toEqual({
      type: "welcome",
      account: paired.body.account,
    });
    return paired.body.account;
  };
  const a = await of(tenant, "person-a");
  expect(a).toMatch(/^[\w-]{43}$/);
  expect(await of(tenant, "person-b")).not.toBe(a);
  expect(await of(next, "person-a")).not.toBe(a);
  expect(await of(tenant, "person-a")).toBe(a);
  // It names nobody.
  expect(a).not.toContain("person-a");
  // Two ids that read the same when put together are still two people.
  expect(accountName("ab", "c", null)).not.toBe(accountName("a", "bc", null));
});

test("without a sign-in everybody has one id: another server at the same address is still another account", async () => {
  const deviceId = `${suite}-single`;
  const person = `${suite}-local`;
  const made = async (createdAt: Date) => {
    await runAsTenant("platform", async () => {
      await database.delete(users).where(eq(users.id, person));
      await database.insert(users).values({
        id: person,
        email: `${person}@example.test`,
        name: "Local",
        createdAt,
      });
    });
    const paired = await register({ tenantId: tenant, person, deviceId });
    expect(paired.status).toBe(201);
    const { account, token = "" } = paired.body;
    // Told the same when it is paired and whenever it connects.
    expect((await store.deviceForToken(token))?.account).toBe(account ?? "");
    return account;
  };
  const one = new Date("2026-03-01T08:00:00.123Z");
  const first = await made(one);
  expect(await made(new Date("2026-04-02T09:30:00.456Z"))).not.toBe(first);
  // The first one's database, restored: the same account.
  expect(await made(one)).toBe(first);
  await runAsTenant("platform", () =>
    database.delete(users).where(eq(users.id, person)),
  );
});

test("a computer paired by nobody known is told nothing, so it shares nothing on a guess", async () => {
  const deviceId = `${suite}-nobody`;
  const { token } = await pair(deviceId);
  await runAsTenant(tenant, () =>
    database
      .update(registeredDevices)
      .set({ pairedByUserId: null })
      .where(eq(registeredDevices.deviceId, deviceId)),
  );
  const owner = await store.deviceForToken(token);
  if (!owner) throw new Error("The token opens no socket.");
  expect(owner.account).toBeNull();
  const sent: string[] = [];
  await runnerOpen(
    {
      data: { runner: owner },
      send: (value) => sent.push(value),
    },
    store,
    createDeviceChannel(),
  );
  expect(JSON.parse(sent[0] ?? "null")).toEqual({ type: "welcome" });
});

test("a device app that would hand one account's folders to the next is told to update, whoever pairs it", async () => {
  const first = {
    tenantId: tenant,
    person: "person-a",
    deviceId: `${suite}-old-app`,
  };
  // From here it cannot be told whether the computer was ever another account's.
  for (const saying of [{}, { keepsAccountsApart: "yes" }]) {
    const refused = await register(first, saying);
    expect(refused.status).toBe(409);
    expect(refused.body.token).toBeUndefined();
    expect(refused.body.error).toContain("请先更新设备端");
    expect(
      (await store.list(tenant)).some((row) => row.deviceId === first.deviceId),
    ).toBeFalse();
    // The code was not spent on the refusal: the updated app connects with the same one.
    const updated = await register(first, undefined, refused.code);
    expect(updated.status).toBe(201);
    // One that is refused takes nothing from the one that is connected.
    expect((await register(first, saying)).status).toBe(409);
    expect(await store.deviceForToken(updated.body.token ?? "")).toMatchObject({
      account: accountName(tenant, "person-a", null),
    });
    await runAsTenant(tenant, () =>
      database
        .delete(registeredDevices)
        .where(eq(registeredDevices.deviceId, first.deviceId)),
    );
  }
});

test("a computer whose files are in use is connected again to their account, and to no other", async () => {
  const deviceId = `${suite}-in-use`;
  const mine = { tenantId: tenant, person: "person-a", deviceId };
  const first = await register(mine);
  const stuck = {
    keepsAccountsApart: true,
    openAccount: first.body.account,
    onlyOpenAccount: true,
  };
  for (const other of [
    { ...mine, person: "person-b" },
    { ...mine, tenantId: next },
  ]) {
    const refused = await register(other, stuck);
    expect(refused.status).toBe(409);
    expect(refused.body.otherAccount).toBe(true);
    expect(refused.body.token).toBeUndefined();
    // Nothing changed for the account it is connected to, and the code is still good.
    expect(await store.deviceForToken(first.body.token ?? "")).toMatchObject({
      account: first.body.account,
    });
    expect(await store.tenantForCode(refused.code)).toBe(other.tenantId);
  }
  expect((await register(mine, stuck)).status).toBe(201);
});

test("re-pairing the same machine replaces its token rather than adding a device", async () => {
  const first = await pair(`${suite}-replaced`, "Before");
  const again = await pair(`${suite}-replaced`, "After");

  const listed = await store.list(tenant);
  const rows = listed.filter((row) => row.deviceId === `${suite}-replaced`);
  expect(rows.length).toBe(1);
  expect(rows[0]?.name).toBe("After");

  // The old token is dead: a laptop reinstalled must not leave two working credentials behind.
  const retired = await call(runner, "POST", "/heartbeat", {
    token: first.token,
  });
  expect(retired.status).toBe(401);
  const current = await call<{ ok: boolean }>(runner, "POST", "/heartbeat", {
    token: again.token,
  });
  expect(current.status).toBe(200);
});

test("another tenant cannot see, name or evict this machine", async () => {
  const { device } = await pair(`${suite}-private`, "Private laptop");

  const listed = await call<{ devices: DeviceRow[] }>(theirs, "GET", "/");
  expect(listed.body.devices).toEqual([]);
  expect((await store.list(other)).length).toBe(0);

  const stolen = await call(theirs, "DELETE", `/${device.id}`);
  expect(stolen.status).toBe(404);
  // Refused from the wrong tenant, and still there for the right one.
  expect(
    (await store.list(tenant)).some((row) => row.id === device.id),
  ).toBeTrue();

  // A device id that collides across tenants is two machines, not one shared row.
  await runAsTenant(other, () =>
    database.insert(registeredDevices).values({
      tenantId: other,
      deviceId: `${suite}-private`,
      name: "Their laptop",
      tokenHash: "x".repeat(64),
    }),
  );
  const shared = await store.list(other);
  expect(shared.length).toBe(1);
  expect(shared[0]?.name).toBe("Their laptop");
  // Their write to the same device id did not become this tenant's row.
  const untouched = (await store.list(tenant)).find(
    (row) => row.deviceId === `${suite}-private`,
  );
  expect(untouched?.name).toBe("Private laptop");
  expect(untouched?.id).toBe(device.id);
});

test("the owner trusts one local app's read-only claims, and nobody else can", async () => {
  const { device } = await pair(`${suite}-apps`, "App machine");
  const excel = "app_AAAAAAAAAAAAAAAAAAAAAA";
  const blender = "app_BBBBBBBBBBBBBBBBBBBBBB";
  await runAsTenant(tenant, () =>
    database
      .update(registeredDevices)
      .set({
        apps: [
          { ref: excel, name: "Excel" },
          { ref: blender, name: "Blender" },
        ],
      })
      .where(eq(registeredDevices.id, device.id)),
  );
  type Listed = {
    devices: (DeviceRow & {
      apps?: { ref: string; name: string; trustReadOnly: boolean }[];
    })[];
  };
  const apps = async () =>
    (await call<Listed>(mine, "GET", "/")).body.devices.find(
      (row) => row.id === device.id,
    )?.apps;

  // A newly reported app is not trusted: its read-only claims count for nothing yet.
  expect(await apps()).toEqual([
    { ref: excel, name: "Excel", trustReadOnly: false },
    { ref: blender, name: "Blender", trustReadOnly: false },
  ]);

  const on = await call<{ app: { trustReadOnly: boolean } }>(
    mine,
    "PUT",
    `/${device.id}/apps/${excel}/trust`,
    { body: { trusted: true } },
  );
  expect(on.status).toBe(200);
  expect(on.body.app.trustReadOnly).toBeTrue();
  // Only that app.
  expect((await apps())?.map((app) => app.trustReadOnly)).toEqual([
    true,
    false,
  ]);

  // Another tenant cannot reach the switch, nor learn the machine is there.
  const stolen = await call(
    theirs,
    "PUT",
    `/${device.id}/apps/${blender}/trust`,
    {
      body: { trusted: true },
    },
  );
  expect(stolen.status).toBe(404);
  expect((await apps())?.[1]?.trustReadOnly).toBeFalse();

  // An app the machine does not report, a malformed id, or a body without a yes or no: refused.
  const unknown = await call(
    mine,
    "PUT",
    `/${device.id}/apps/app_CCCCCCCCCCCCCCCCCCCCCC/trust`,
    { body: { trusted: true } },
  );
  expect(unknown.status).toBe(404);
  const malformed = await call(mine, "PUT", `/not-a-uuid/apps/${excel}/trust`, {
    body: { trusted: true },
  });
  expect(malformed.status).toBe(404);
  const vague = await call(mine, "PUT", `/${device.id}/apps/${excel}/trust`, {
    body: { trusted: "yes" },
  });
  expect(vague.status).toBe(400);

  const off = await call<{ app: { trustReadOnly: boolean } }>(
    mine,
    "PUT",
    `/${device.id}/apps/${excel}/trust`,
    { body: { trusted: false } },
  );
  expect(off.body.app.trustReadOnly).toBeFalse();
  expect((await apps())?.every((app) => !app.trustReadOnly)).toBeTrue();
});

test("removing a device retires its credential", async () => {
  const { token, device } = await pair(`${suite}-removed`, "To be removed");

  const gone = await call(mine, "DELETE", `/${device.id}`);
  expect(gone.status).toBe(200);
  expect(
    (await store.list(tenant)).some((row) => row.id === device.id),
  ).toBeFalse();

  const beat = await call(runner, "POST", "/heartbeat", { token });
  expect(beat.status).toBe(401);
});

/**
 * The socket frames, with no session and no tenant context on the call stack.
 *
 * A websocket callback runs outside any request's async scope, which is exactly the state a runner's
 * heartbeat arrives in. Driving `runnerMessage` from a bare test frame asserts the store carries its
 * own tenant rather than inheriting one that is not there.
 */
async function fakeSocket(tenantId: string, deviceId: string) {
  const [device] = await runAsTenant(tenantId, () =>
    database
      .select()
      .from(registeredDevices)
      .where(eq(registeredDevices.deviceId, deviceId)),
  );
  if (!device) throw new Error("Missing paired test device.");
  const sent: string[] = [];
  return {
    sent,
    socket: {
      data: {
        runner: {
          tenantId,
          deviceId,
          id: device.id,
          account: null,
          credentialVersion: device.tokenHash,
        },
      },
      send: (value: string) => sent.push(value),
    },
  };
}

test("a heartbeat over the socket marks the machine alive and is acknowledged", async () => {
  const { device } = await pair(`${suite}-socket`, "Socket machine");
  const { sent, socket } = await fakeSocket(tenant, `${suite}-socket`);

  await runnerMessage(
    socket,
    store,
    channel,
    JSON.stringify({ type: "heartbeat" }),
  );
  expect(sent).toEqual([JSON.stringify({ type: "ack" })]);

  await runAsTenant(tenant, () =>
    database
      .update(registeredDevices)
      .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
      .where(eq(registeredDevices.id, device.id)),
  );
  await runnerMessage(
    socket,
    store,
    channel,
    JSON.stringify({ type: "heartbeat" }),
  );
  expect(
    (await store.list(tenant)).find((row) => row.id === device.id)?.online,
  ).toBeTrue();
});

/** Somebody of their own with their computers, on a server where a person's coworkers share one. */
async function person(name: string) {
  const id = `dev-${name}-${suite}`;
  await runAsTenant(id, () =>
    database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name: id }),
  );
  const routes = createDeviceRoutes(
    store,
    actor(id),
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  const list = async () =>
    (
      await call<{ devices: (DeviceRow & { inUse: boolean })[] }>(
        routes,
        "GET",
        "/",
      )
    ).body.devices;
  const row = async (device: string) => {
    const found = (await list()).find((each) => each.name === device);
    if (!found) throw new Error(`${device} is not on the list.`);
    return found;
  };
  return {
    id,
    routes,
    row,
    pair: async (device: string) => {
      const { code } = await store.mintPairCode(id, id);
      const claimed = await store.redeemPairCode({
        code,
        deviceId: `${suite}-${name}-${device}`,
        name: device,
        platform: "win32",
      });
      return claimed?.device.inUse;
    },
    use: async (device: string, by = routes, body?: unknown) =>
      call<{ error?: string; not?: "gone" | "theirs" }>(
        by,
        "POST",
        `/${(await row(device)).id}/use`,
        body === undefined ? {} : { body },
      ),
    remove: async (device: string) =>
      call(routes, "DELETE", `/${(await row(device)).id}`),
    away: async (device: string) =>
      runAsTenant(id, () =>
        database
          .update(registeredDevices)
          .set({ lastSeenAt: new Date(Date.now() - OFFLINE_AFTER_MS - 1_000) })
          .where(eq(registeredDevices.deviceId, `${suite}-${name}-${device}`)),
      ),
    /** As a row written before the choice was kept. */
    neverSaid: () =>
      runAsTenant(id, () =>
        database
          .update(users)
          .set({ preferences: sql`${users.preferences} - 'computer'` })
          .where(eq(users.id, id)),
      ),
    /** The one that is used, or what a coworker is told. The page and the coworker never disagree. */
    used: async () => {
      const shown = (await list())
        .filter((device) => device.inUse)
        .map((device) => device.deviceId);
      // A server that has just started: nothing but the database is asked.
      const restarted = createDeviceStore(database);
      const target = await createPersonDeviceSelector({
        ownerOf: async () => id,
        devicesOf: (tenantId) => restarted.list(tenantId),
      })
        .forBot("bot")
        .catch((error: Error) => error.message);
      if (typeof target === "string") {
        expect(shown).toEqual([]);
        return target;
      }
      expect(shown).toEqual([target.deviceId]);
      return target.deviceId.replace(`${suite}-${name}-`, "");
    },
  };
}

test("the computer employees use is the one the person said, also away, also after a restart, and no other by itself", async () => {
  const me = await person("chooser");
  expect(await me.used()).toContain("还没有连接电脑");
  expect(await me.pair("desk")).toBeTrue();
  expect(await me.used()).toBe("desk");
  // One more is there. It does not take the work, not even while the first one is off.
  expect(await me.pair("laptop")).toBeFalse();
  expect(await me.used()).toBe("desk");
  await me.away("desk");
  expect(await me.used()).toBe("desk");
  expect((await me.use("laptop")).status).toBe(204);
  expect(await me.used()).toBe("laptop");
  // Paired again, for a lost credential say: that is no change of mind.
  expect(await me.pair("desk")).toBeFalse();
  expect(await me.used()).toBe("laptop");
  // One that has gone since the page was drawn is refused by name, and nothing changes.
  await me.away("desk");
  const gone = await me.use("desk");
  expect(gone.status).toBe(409);
  expect(gone.body.error).toContain("「desk」刚刚断开了");
  expect(await me.used()).toBe("laptop");
});

test("only the person says it: somebody else's session does not, nor learns that the computer exists", async () => {
  const me = await person("mine");
  await me.pair("desk");
  await me.pair("laptop");
  expect((await me.use("laptop", theirs)).status).toBe(404);
  expect(await me.used()).toBe("desk");
});

test("removing the one in use leaves none: the work does not turn up on what is left", async () => {
  const me = await person("remover");
  await me.pair("desk");
  await me.pair("laptop");
  await me.remove("desk");
  expect(await me.used()).toContain("还没有选员工用哪一台");
  // Not on another new one either, until it is said.
  expect(await me.pair("tablet")).toBeFalse();
  expect(await me.used()).toContain("还没有选员工用哪一台");
  expect((await me.use("tablet")).status).toBe(204);
  expect(await me.used()).toBe("tablet");
  // With nothing left there is nothing to mix up: the next one connected is the one.
  for (const device of ["laptop", "tablet"]) await me.remove(device);
  expect(await me.used()).toContain("还没有连接电脑");
  expect(await me.pair("new")).toBeTrue();
  expect(await me.used()).toBe("new");
});

test("computers from before this was kept: a single one is used, of several none is until the person says", async () => {
  const me = await person("before");
  await me.pair("desk");
  await me.neverSaid();
  expect(await me.used()).toBe("desk");
  // From here on it is written down, so pairing one more moves nothing.
  await me.pair("laptop");
  expect(await me.used()).toBe("desk");
  await me.neverSaid();
  expect(await me.used()).toContain("还没有选员工用哪一台");
  // Pairing one of them again, or a third, does not say it.
  expect(await me.pair("desk")).toBeFalse();
  expect(await me.pair("tablet")).toBeFalse();
  expect(await me.used()).toContain("还没有选员工用哪一台");
  await me.use("laptop");
  expect(await me.used()).toBe("laptop");
});

test("several and none said, one is removed: the one that is left is not used until the person says", async () => {
  const me = await person("leftover");
  await me.pair("desk");
  await me.pair("old");
  await me.neverSaid();
  await me.remove("desk");
  expect(await me.used()).toContain("还没有选员工用哪一台");
  // Nor is the one that was removed, once it is paired again: they never said it was the one.
  expect(await me.pair("desk")).toBeFalse();
  expect(await me.used()).toContain("还没有选员工用哪一台");
  expect((await me.use("old")).status).toBe(204);
  expect(await me.used()).toBe("old");
  // All of them gone before it was ever said: the next one connected is the one, as for anybody.
  const cleared = await person("leftover-cleared");
  await cleared.pair("desk");
  await cleared.pair("old");
  await cleared.neverSaid();
  await cleared.remove("desk");
  await cleared.remove("old");
  expect(await cleared.pair("new")).toBeTrue();
  expect(await cleared.used()).toBe("new");
  // With a single one nothing was ever open: it goes, and the next one connected is the one.
  const single = await person("leftover-single");
  await single.pair("desk");
  await single.neverSaid();
  await single.remove("desk");
  expect(await single.pair("new")).toBeTrue();
  expect(await single.used()).toBe("new");
});

/** A conversation of theirs, with the runs that have started in it: the last is the newest. */
async function conversationOf(me: { id: string }, runs = 1, agentId = "bot") {
  const threadId = randomUUID();
  await runAsTenant(me.id, () =>
    database.insert(threads).values({ id: threadId, agentId }),
  );
  const spoken = async () => {
    const id = randomUUID();
    await runAsTenant(me.id, () =>
      database.insert(threadRuns).values({ id, threadId, agentId }),
    );
    return { threadId, runId: id };
  };
  let after = await spoken();
  for (let run = 1; run < runs; run += 1) after = await spoken();
  return { conversation: `chat-${threadId}`, after, spoken };
}

/** They pressed 「连接」 on this card; nothing goes on by itself without that. */
const pressed = (me: { id: string }, card: string, conversation?: string) =>
  store.sayOnCard(me.id, { card, conversation, said: "connect" });

type Card = {
  card: unknown;
  conversation?: string;
  byItself?: boolean;
  press?: number;
  after?: unknown;
  again?: boolean;
};

test("one card in several windows goes on by itself once, also when they answer at the same moment", async () => {
  const me = await person("windows");
  await me.pair("desk");
  await me.pair("laptop");
  for (let round = 0; round < 5; round += 1) {
    const { spoken: _, ...chat } = await conversationOf(me);
    await pressed(me, `call-${round}`, chat.conversation);
    const answers = await Promise.all(
      ["desk", "laptop", "desk"].map((device) =>
        me.use(device, me.routes, {
          card: `call-${round}`,
          ...chat,
          byItself: true,
        }),
      ),
    );
    const first = answers.findIndex((each) => each.status === 204);
    expect(answers.filter((each) => each.status === 204)).toHaveLength(1);
    expect(answers.filter((each) => each.body?.not === "gone")).toHaveLength(2);
    // The window that came second changed nothing about which computer is used.
    expect(await me.used()).toBe(first === 1 ? "laptop" : "desk");
  }
});

test("a card that went on already does not go on again: not after another card, not on a press that does not know", async () => {
  const me = await person("again");
  await me.pair("desk");
  const chat = await conversationOf(me);
  const other = await conversationOf(me);
  const say = async (body: Card) => {
    const answer = await me.use("desk", me.routes, body);
    return answer.status === 204 ? "yes" : answer.body.not;
  };
  const first = { card: "a", conversation: chat.conversation };
  await pressed(me, "a", chat.conversation);
  await pressed(me, "b", other.conversation);
  expect(await say({ ...first, byItself: true, after: chat.after })).toBe(
    "yes",
  );
  expect(
    await say({
      card: "b",
      conversation: other.conversation,
      byItself: true,
      after: other.after,
    }),
  ).toBe("yes");
  // A window that slept through all that.
  expect(await say({ ...first, byItself: true, after: chat.after })).toBe(
    "gone",
  );
  expect(await say({ ...first, byItself: false })).toBe("gone");
  // They were told, and say it once more.
  expect(await say({ ...first, byItself: false, again: true })).toBe("yes");
  // What they pressed was used up with it: by itself it says nothing a second time, whatever the page says.
  const alone = { ...first, byItself: true, after: chat.after, again: true };
  expect(await say(alone)).toBe("theirs");
});

test("a page asks whether the turn it watched is still the last one, before a card of any app speaks", async () => {
  const me = await person("last-turn");
  const chat = await conversationOf(me);
  let taken: string | undefined;
  const asks = async (
    { threadId, runId }: { threadId: string; runId: string },
    as = me.id,
  ) => {
    const answer = await call<{ last?: boolean }>(
      createLastTurnRoutes(database, actor(as), () => taken),
      "GET",
      `/${encodeURIComponent(threadId)}/last-turn?runId=${encodeURIComponent(runId)}`,
    );
    return answer.status === 200 ? answer.body.last : answer.status;
  };
  expect(await asks(chat.after)).toBeTrue();
  taken = chat.after.runId;
  expect(await asks(chat.after)).toBeTrue();
  // Taken in by this server and nothing written of it yet: a word typed in another window just now.
  taken = randomUUID();
  expect(await asks(chat.after)).toBeFalse();
  taken = undefined;
  const newer = await chat.spoken();
  expect(await asks(chat.after)).toBeFalse();
  expect(await asks(newer)).toBeTrue();
  // Another person learns nothing of it, not even that there is such a conversation.
  const stranger = await person("last-turn-other");
  expect(await asks(newer, stranger.id)).toBeFalse();
  expect(await asks({ ...newer, threadId: randomUUID() })).toBeFalse();
  for (const runId of ["", "x".repeat(201), "a\u0000b"])
    expect(await asks({ ...newer, runId })).toBe(400);
});

test("by itself: only after a press on this card, and the turn it was asked in still the last one", async () => {
  const me = await person("watched");
  await me.pair("desk");
  await me.pair("laptop");
  const theirs = async (body: Card) => {
    const answer = await me.use("laptop", me.routes, {
      byItself: true,
      ...body,
    });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ not: "theirs" });
    // Refused is refused: the computer is not changed either.
    expect(await me.used()).toBe("desk");
  };
  const { conversation, after, spoken } = await conversationOf(me, 2);
  // Nobody pressed on this card: an old computer that comes online is not leave to go on.
  await theirs({ card: "c", conversation, after });
  await pressed(me, "d", conversation);
  await theirs({ card: "c", conversation, after });
  await pressed(me, "c", conversation);
  await theirs({ card: "c", conversation });
  await theirs({ card: "c", conversation, after: { threadId: 7 } });
  await theirs({
    card: "c",
    conversation,
    after: { ...after, runId: randomUUID() },
  });
  // They typed "go on" themselves in another window.
  const newer = await spoken();
  await theirs({ card: "c", conversation, after });
  // No card at all, or one Postgres could not keep, is not leave to go on.
  await theirs({ card: undefined, after: newer });
  for (const card of ["", 7, "x".repeat(201), "a\u0000b", "\ud83d"])
    await theirs({ card, conversation, after: newer });
  // Another person's conversation says nothing about theirs.
  const stranger = await conversationOf(await person("watched-other"));
  await theirs({ card: "c", conversation, after: stranger.after });
  expect(
    (
      await me.use("laptop", me.routes, {
        card: "c",
        conversation,
        byItself: true,
        after: newer,
      })
    ).status,
  ).toBe(204);
  expect(await me.used()).toBe("laptop");
  // A press is their own word, and needs none of it.
  expect(
    (
      await me.use("desk", me.routes, {
        card: "d",
        conversation,
        byItself: false,
      })
    ).status,
  ).toBe(204);
  expect(await me.used()).toBe("desk");
});

test("after a press: not once the employee is paused, the task cancelled or handed over, in either answer", async () => {
  const me = await person("called-off");
  await me.pair("desk");
  const bot = `called-off-${suite}`;
  await runAsTenant(me.id, () =>
    database
      .insert(agents)
      .values({ id: bot, name: "员工", type: "built_in", configuration: {} }),
  );
  const delivery = createDelivery(database);
  const lifecycle = createBotLifecycleStore(database);
  const by = `user:${me.id}` as const;
  const cardIn = async (threadId: string) => {
    const [row] = await runAsTenant(me.id, () =>
      database
        .insert(tasks)
        .values({
          tenantId: me.id,
          title: "整理桌面上的发票",
          source: "chat",
          executorAgentId: bot,
          tracked: true,
          threadRef: threadId,
        })
        .returning({ id: tasks.id }),
    );
    if (!row) throw new Error("no card");
    return row.id;
  };
  let cards = 0;
  /** What a card about to go on is told, first by the conversation and then by the computer. */
  const alone = async (chat: Awaited<ReturnType<typeof conversationOf>>) => {
    const { body } = await call<{ last: boolean }>(
      createLastTurnRoutes(database, actor(me.id)),
      "GET",
      `/${chat.after.threadId}/last-turn?runId=${chat.after.runId}`,
    );
    const card = `called-off-${cards++}`;
    await pressed(me, card, chat.conversation);
    const used = await me.use("desk", me.routes, {
      card,
      conversation: chat.conversation,
      byItself: true,
      after: chat.after,
    });
    expect(used.status === 204).toBe(body.last);
    return body.last;
  };
  const taken = {
    cancelled: async (threadId: string) =>
      void (await delivery.cancelTask(me.id, await cardIn(threadId), by)),
    reassigned: async (threadId: string) =>
      void (await delivery.reassign(me.id, await cardIn(threadId), {
        agentId: `${bot}-new`,
        threadRef: randomUUID(),
        actor: by,
      })),
  };
  for (const takeBack of [taken.cancelled, taken.reassigned]) {
    const chat = await conversationOf(me, 1, bot);
    const beside = await conversationOf(me, 1, bot);
    expect(await alone(chat)).toBeTrue();
    await takeBack(chat.after.threadId);
    expect(await alone(chat)).toBeFalse();
    // Another conversation of the same employee is another matter.
    expect(await alone(beside)).toBeTrue();
    // They went on in it themselves since: that is what counts now.
    await Bun.sleep(5);
    expect(await alone({ ...chat, after: await chat.spoken() })).toBeTrue();
  }
  const chat = await conversationOf(me, 1, bot);
  const other = await conversationOf(me);
  await pressed(me, "before-pause", chat.conversation);
  await runAsTenant(me.id, () => lifecycle.pause(me.id, bot));
  expect(await alone(chat)).toBeFalse();
  expect(await alone(other)).toBeTrue();
  // Paused before that turn, too: what they type is answered, but nothing begins without them.
  expect(await alone(await conversationOf(me, 1, bot))).toBeFalse();
  // A press of their own is theirs to make.
  expect(
    (
      await me.use("desk", me.routes, {
        card: "called-off-press",
        conversation: chat.conversation,
        byItself: false,
      })
    ).status,
  ).toBe(204);
  await runAsTenant(me.id, () => lifecycle.resume(me.id, bot));
  // Resumed, what was asked for or pressed before the pause stays with them. A new press is a new word.
  const resumed = (card: string) =>
    me.use("desk", me.routes, {
      card,
      conversation: chat.conversation,
      byItself: true,
      after: chat.after,
    });
  expect(await resumed("before-pause")).toMatchObject({
    status: 200,
    body: { not: "theirs" },
  });
  await pressed(me, "after-resume", chat.conversation);
  expect((await resumed("after-resume")).status).toBe(204);
  // The conversation is not told of the press, and answers from when the turn began.
  const { body } = await call<{ last: boolean }>(
    createLastTurnRoutes(database, actor(me.id)),
    "GET",
    `/${chat.after.threadId}/last-turn?runId=${chat.after.runId}`,
  );
  expect(body.last).toBeFalse();
});

test("after a press: another computer picked since is not changed back", async () => {
  const me = await person("picked-since");
  await me.pair("desk");
  await me.pair("laptop");
  const { conversation, after } = await conversationOf(me);
  const alone = async (device: string, card: string) => {
    const answer = await me.use(device, me.routes, {
      card,
      conversation,
      byItself: true,
      after,
    });
    return answer.status === 204 ? "yes" : answer.body.not;
  };
  await pressed(me, "a", conversation);
  expect((await me.use("laptop")).status).toBe(204);
  expect(await alone("desk", "a")).toBe("theirs");
  expect(await me.used()).toBe("laptop");
  expect(await alone("laptop", "a")).toBe("yes");
  // The same by a press on another card; and a press on this one after it is the newer word.
  await pressed(me, "b", conversation);
  await pressed(me, "c", conversation);
  expect((await me.use("desk", me.routes, { card: "d" })).status).toBe(204);
  expect(await alone("laptop", "b")).toBe("theirs");
  expect(await me.used()).toBe("desk");
  await pressed(me, "c", conversation);
  expect(await alone("laptop", "c")).toBe("yes");
  expect(await me.used()).toBe("laptop");
});

test("「停止」 names the conversation, and is the person's own", async () => {
  const me = await person("stopped");
  const given: unknown[][] = [];
  const routes = createLastTurnRoutes(
    database,
    actor(me.id),
    undefined,
    async (...of) => void given.push(of),
  );
  const { after } = await conversationOf(me);
  expect(
    (await call(routes, "POST", `/${after.threadId}/stopped`)).status,
  ).toBe(204);
  expect(given).toEqual([[me.id, { threadId: after.threadId, ago: 0 }]]);
  // Sent once more it says how long ago, so that it takes back nothing asked for since.
  expect(
    (
      await call(routes, "POST", `/${after.threadId}/stopped`, {
        body: { ago: 10_000 },
      })
    ).status,
  ).toBe(204);
  expect(given.at(-1)).toEqual([
    me.id,
    { threadId: after.threadId, ago: 10_000 },
  ]);
  // However late it gets through it is as old as the page says, never younger. Older than a day: too late.
  for (const ago of [50 * 60_000, 25 * 60 * 60_000, Number.MAX_VALUE])
    expect(
      (
        await call(routes, "POST", `/${after.threadId}/stopped`, {
          body: { ago },
        })
      ).status,
    ).toBe(204);
  expect(given.slice(2)).toEqual([
    [me.id, { threadId: after.threadId, ago: 50 * 60_000 }],
  ]);
  expect(
    (await call(routes, "POST", `/${"x".repeat(201)}/stopped`)).status,
  ).toBe(400);
  expect(given).toHaveLength(3);
});

test("「暂不」 in one window holds in the others, for the whole conversation, until they connect one there", async () => {
  const me = await person("later");
  await me.pair("desk");
  const chat = await conversationOf(me);
  const elsewhere = await conversationOf(me);
  await pressed(me, "a", chat.conversation);
  await pressed(me, "c", elsewhere.conversation);
  await pressed(me, "z", elsewhere.conversation);
  const tell = async (body: unknown, by = me.routes) =>
    (await call(by, "POST", "/cards", { body })).status;
  const alone = async (card: string, { conversation, after } = chat) => {
    const answer = await me.use("desk", me.routes, {
      card,
      conversation,
      byItself: true,
      after,
    });
    return answer.status === 204 ? "yes" : answer.body.not;
  };
  expect(
    await tell({ card: "a", conversation: chat.conversation, said: "later" }),
  ).toBe(204);
  expect(await alone("a")).toBe("theirs");
  // The next card of the same conversation, too; another conversation is another matter.
  expect(await alone("b")).toBe("theirs");
  expect(await alone("c", elsewhere)).toBe("yes");
  expect(
    await tell({ card: "b", conversation: chat.conversation, said: "connect" }),
  ).toBe(204);
  expect(await alone("b")).toBe("yes");
  // The one they said it on stays as they left it.
  expect(await alone("a")).toBe("theirs");
  // Somebody else's word is not theirs.
  expect(
    await tell(
      { card: "z", conversation: elsewhere.conversation, said: "later" },
      theirs,
    ),
  ).toBe(204);
  expect(await alone("z", elsewhere)).toBe("yes");
  for (const body of [
    null,
    {},
    { card: "a" },
    { card: "a", said: "gone" },
    { card: "a\u0000", said: "later" },
    { card: { a: 1 }, said: "later" },
  ])
    expect(await tell(body)).toBe(400);
});

test("「连接」 pressed in one window and again in another: only the one pressed last goes on by itself", async () => {
  const me = await person("two-presses");
  await me.pair("desk");
  const { conversation, after } = await conversationOf(me);
  const going = { card: "a", conversation, byItself: true, after };
  const tell = async (press: unknown) => {
    const body = { card: "a", conversation, said: "connect", press };
    expect((await call(me.routes, "POST", "/cards", { body })).status).toBe(
      204,
    );
  };
  const alone = async (press?: number) =>
    (await me.use("desk", me.routes, { ...going, press })).body?.not;
  await tell(1);
  // Going to connect another one there: the old computer waking up here is not what they wait for.
  await tell(2);
  expect(await alone(1)).toBe("theirs");
  expect(await alone()).toBe("theirs");
  expect(await alone(2)).toBeUndefined();
  expect(await alone(2)).toBe("gone");
});

test("a conversation's computer and what waits in it are read by its own person", async () => {
  const me = await person("asked-in");
  const { conversation, after } = await conversationOf(me);
  await runAsTenant(me.id, async () => {
    await database
      .insert(channels)
      .values({ id: conversation, name: "对话", description: "" });
    await database.insert(intelligenceChannelMappings).values({
      userId: me.id,
      channelId: conversation,
      threadId: after.threadId,
    });
  });
  const asked = (who: typeof me) =>
    call(who.routes, "GET", `/conversations/${conversation}`);
  const nothing = { status: 200, body: { uses: null, waiting: {} } };
  expect(await asked(me)).toEqual(nothing);
  expect(await asked(await person("asked-nosy"))).toEqual(nothing);
  await me.pair("desk");
  const { id, deviceId } = await me.row("desk");
  await store.goesOn(me.id, {
    card: "card",
    conversation,
    deviceId,
    choose: false,
    byItself: false,
  });
  expect(await asked(me)).toEqual({
    status: 200,
    body: { uses: id, waiting: {} },
  });
  expect(await asked(await person("asked-nosy-too"))).toEqual(nothing);
});

test("a turn just taken in from another window, with nothing written yet, is not broken off", async () => {
  const me = await person("entering");
  await me.pair("desk");
  const { conversation, after } = await conversationOf(me);
  for (const card of ["a", "b", "c"]) await pressed(me, card, conversation);
  let last: string | undefined;
  const routes = createDeviceRoutes(
    store,
    actor(me.id),
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    (threadId) => (threadId === after.threadId ? last : undefined),
  );
  const say = async (card: string, byItself: boolean) => {
    const answer = await me.use("desk", routes, {
      card,
      conversation,
      byItself,
      ...(byItself ? { after } : {}),
    });
    return answer.status === 204 ? "yes" : answer.body.not;
  };
  last = randomUUID();
  expect(await say("a", true)).toBe("theirs");
  // A press is theirs to make whatever runs.
  expect(await say("a", false)).toBe("yes");
  // The turn the page watched is the last one here, or this server has not run the conversation.
  last = after.runId;
  expect(await say("b", true)).toBe("yes");
  last = undefined;
  expect(await say("c", true)).toBe("yes");
});

test("what was said on cards: one word to a card, the newest kept beside the other preferences, and not shown", async () => {
  const me = await person("kept");
  await me.pair("desk");
  await me.pair("laptop");
  expect((await me.use("laptop")).status).toBe(204);
  const preferences = createUserPreferencesStore(database);
  await runAsTenant(me.id, () =>
    preferences.patch(me.id, { proactive: "off" }),
  );
  const cards = async () => {
    const [row] = await runAsTenant(me.id, () =>
      database
        .select({ preferences: users.preferences })
        .from(users)
        .where(eq(users.id, me.id)),
    );
    const saved = row?.preferences as
      | { computerCards?: { card: string }[] }
      | undefined;
    return saved?.computerCards ?? [];
  };
  for (let index = 0; index < 25; index += 1)
    await store.sayOnCard(me.id, { card: `card-${index}`, said: "connect" });
  expect((await cards()).map((each) => each.card)).toEqual(
    Array.from({ length: 20 }, (_, index) => `card-${index + 5}`),
  );
  await store.sayOnCard(me.id, { card: "card-10", said: "later" });
  expect((await cards()).filter((each) => each.card === "card-10")).toEqual([
    { card: "card-10", said: "later", at: expect.any(String) },
  ] as never);
  // Several windows at once lose none of it.
  await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      store.sayOnCard(me.id, { card: `at-once-${index}`, said: "connect" }),
    ),
  );
  expect(
    (await cards()).filter((each) => each.card.startsWith("at-once-")),
  ).toHaveLength(10);
  expect(await me.used()).toBe("laptop");
  const read = await runAsTenant(me.id, () => preferences.read(me.id));
  expect(read).toMatchObject({ proactive: "off" });
  expect(read).not.toHaveProperty("computerCards");
});

test("「暂不」 is not forgotten for many other cards since, and is lifted by connecting in the same conversation", async () => {
  const me = await person("no-kept");
  await me.pair("desk");
  const chat = await conversationOf(me);
  const { conversation } = chat;
  const alone = async (card: string) => {
    const answer = await me.use("desk", me.routes, {
      card,
      conversation,
      after: chat.after,
      byItself: true,
    });
    return answer.status === 204 ? "yes" : answer.body.not;
  };
  const elsewhere = async () => {
    for (let index = 0; index < 30; index += 1)
      await store.sayOnCard(me.id, {
        card: `other-${index}`,
        conversation: `chat-${index}`,
        said: "connect",
      });
  };
  await store.sayOnCard(me.id, { card: "a", conversation, said: "later" });
  await elsewhere();
  expect(await alone("a")).toBe("theirs");
  expect(await alone("b")).toBe("theirs");
  await store.sayOnCard(me.id, { card: "b", conversation, said: "connect" });
  await elsewhere();
  // A press that many others came after is not kept, and takes a second one; the no does not come back.
  expect(await alone("b")).toBe("theirs");
  await store.sayOnCard(me.id, { card: "b", conversation, said: "connect" });
  expect(await alone("b")).toBe("yes");
  // The card they said the no on stays as it was left.
  expect(await alone("a")).toBe("theirs");
});

test("two computers paired at the same moment: one of them is used, and both know which", async () => {
  for (let round = 0; round < 5; round += 1) {
    const me = await person(`twins-${round}`);
    const said = await Promise.all([me.pair("desk"), me.pair("laptop")]);
    expect(said.filter(Boolean)).toHaveLength(1);
    expect(await me.used()).toBe(said[0] ? "desk" : "laptop");
  }
});

test("the choice lives beside the preferences: neither overwrites the other, and settings do not answer it", async () => {
  const me = await person("settings");
  await me.pair("desk");
  await me.pair("laptop");
  const preferences = createUserPreferencesStore(database);
  const save = (patch: Parameters<typeof preferences.patch>[1]) =>
    runAsTenant(me.id, () => preferences.patch(me.id, patch));
  await Promise.all([
    me.use("laptop"),
    save({ skin: "xiongbao" }),
    save({ workHours: { start: "08:00" } }),
  ]);
  expect(await me.used()).toBe("laptop");
  const read = await runAsTenant(me.id, () => preferences.read(me.id));
  expect(read).toMatchObject({
    skin: "xiongbao",
    workHours: { start: "08:00" },
  });
  expect(read).not.toHaveProperty("computer");
});

test("where every task picks its own computer, the list names none", async () => {
  const { body } = await call<{ devices: Record<string, unknown>[] }>(
    mine,
    "GET",
    "/",
  );
  expect(body.devices.length).toBeGreaterThan(0);
  expect(body.devices.some((device) => "inUse" in device)).toBeFalse();
});

test("an unknown frame is answered by name and rubbish is refused", async () => {
  const { socket, sent } = await fakeSocket(tenant, `${suite}-socket`);

  await runnerMessage(
    socket,
    store,
    channel,
    JSON.stringify({ type: "claim_work" }),
  );
  expect(sent[0]).toContain("claim_work");
  expect(sent[0]).toContain("error");

  await runnerMessage(socket, store, channel, "not json at all");
  expect(sent[1]).toContain("Frames must be JSON objects");

  await runnerMessage(socket, store, channel, JSON.stringify([1, 2]));
  expect(sent[2]).toContain("Frames must be JSON objects");

  // A byte frame arrives as a Uint8Array off the socket, not a string.
  await runnerMessage(
    socket,
    store,
    channel,
    new Uint8Array(Buffer.from(JSON.stringify({ type: "heartbeat" }))),
  );
  expect(sent[3]).toEqual(JSON.stringify({ type: "ack" }));

  /*
   * A `result` frame answers something the channel asked. It is consumed quietly — replying to it
   * would be a second answer to a request that already has one, and treating it as unknown would tell
   * the runner a thing nobody here understands.
   */
  await runnerMessage(
    socket,
    store,
    channel,
    JSON.stringify({ type: "result", id: "no-such-request", ok: true }),
  );
  expect(sent.length).toBe(4);
});

async function rawCancel(
  app: { request: (input: Request) => Response | Promise<Response> },
  path: string,
  init: { body?: string; contentType?: string } = {},
) {
  const response = await app.request(
    new Request(`http://xiongbao.test${path}`, {
      method: "POST",
      headers:
        init.contentType === undefined
          ? {}
          : { "content-type": init.contentType },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
  );
  return { status: response.status, text: await response.text() };
}

test("POST /pair/cancel enforces authentication and rejects malformed payloads without echoing input", async () => {
  const unauthed = createDeviceRoutes(store, async (context) =>
    context.json({ error: "Unauthorized." }, 401),
  );
  const minted = await call<{ code: string }>(mine, "POST", "/pair");
  expect(minted.status).toBe(201);
  const code = minted.body.code;

  const denied = await rawCancel(unauthed, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code }),
  });
  expect(denied.status).toBe(401);

  // Code supplied only in the URL query string is never read or accepted.
  const queryOnly = await rawCancel(
    mine,
    `/pair/cancel?code=${encodeURIComponent(code)}`,
  );
  expect(queryOnly.status).toBe(400);
  expect(queryOnly.text).not.toContain(code);

  const badBodies = [
    "{not-json",
    "null",
    "[]",
    JSON.stringify("ABCD2345"),
    JSON.stringify(123),
    JSON.stringify({}),
    JSON.stringify({ code: null }),
    JSON.stringify({ code: 12345678 }),
    JSON.stringify({ code: "" }),
    JSON.stringify({ code: "   " }),
    JSON.stringify({ code: "ABCD234" }),
    JSON.stringify({ code: "ABCD23456" }),
    JSON.stringify({ code: "ABCDI234" }),
    JSON.stringify({ code: "ABCDL234" }),
    JSON.stringify({ code: "ABCDO234" }),
    JSON.stringify({ code: "ABCD0234" }),
    JSON.stringify({ code: "ABCD1234" }),
    JSON.stringify({ code: "ABCD-234" }),
    JSON.stringify({ code: "ABCD 234" }),
  ];
  for (const body of badBodies) {
    const res = await rawCancel(mine, "/pair/cancel", {
      contentType: "application/json",
      body,
    });
    expect(res.status).toBe(400);
    // Error replies must never echo invalid inputs or candidate codes back.
    if (body.includes("ABCD")) expect(res.text).not.toContain("ABCD");
  }

  // The valid code minted before the rejected calls must still be live.
  expect(await store.tenantForCode(code)).toBe(tenant);
});

test("POST /pair/cancel atomically expires only the specified unused own code and leaves rows, siblings, and devices intact", async () => {
  const existing = await pair(`${suite}-cancel-keep-device`, "Keep me");
  const [existingBefore] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(registeredDevices)
      .where(eq(registeredDevices.id, existing.device.id)),
  );
  const [usedCodeBefore] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.deviceId, existing.device.deviceId)),
  );

  const target = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const sibling = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const [siblingBefore] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.code, sibling)),
  );

  // Lowercase with surrounding whitespace normalizes to the same code.
  const cancelled = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: `  ${target.toLowerCase()}  ` }),
  });
  expect(cancelled.status).toBe(204);
  expect(cancelled.text).toBe("");

  // Row is retained (not deleted) with used_at still NULL and expires_at set to epoch.
  const [targetRow] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.code, target)),
  );
  expect(targetRow).toBeDefined();
  expect(targetRow!.usedAt).toBeNull();
  expect(targetRow!.deviceId).toBeNull();
  expect(targetRow!.expiresAt.getTime()).toBe(0);
  expect(await store.tenantForCode(target)).toBeNull();

  const redeemedAfterCancel = await call(runner, "POST", "/register", {
    body: {
      code: target,
      deviceId: `${suite}-cancel-blocked`,
      name: "Blocked",
      keepsAccountsApart: true,
    },
  });
  expect(redeemedAfterCancel.status).toBe(403);

  // Duplicate cancel returns the identical empty 204.
  const repeated = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: target }),
  });
  expect(repeated.status).toBe(204);
  expect(repeated.text).toBe("");

  // Sibling unused code for the same account is untouched and still redeemable.
  const [siblingAfter] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.code, sibling)),
  );
  expect(siblingAfter!.expiresAt.getTime()).toBe(
    siblingBefore!.expiresAt.getTime(),
  );
  expect(siblingAfter!.usedAt).toBeNull();
  const siblingRedeemed = await call(runner, "POST", "/register", {
    body: {
      code: sibling,
      deviceId: `${suite}-cancel-sibling`,
      name: "Sibling",
      keepsAccountsApart: true,
    },
  });
  expect(siblingRedeemed.status).toBe(201);

  // Cancelling a valid-format nonexistent code returns the identical empty 204.
  const missing = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: "ZZZZZZZZ" }),
  });
  expect(missing.status).toBe(204);
  expect(missing.text).toBe("");

  // Cancelling an already-used code returns identical empty 204 and preserves metadata and device.
  const usedCancel = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: usedCodeBefore!.code }),
  });
  expect(usedCancel.status).toBe(204);
  expect(usedCancel.text).toBe("");

  const [usedCodeAfter] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.code, usedCodeBefore!.code)),
  );
  expect(usedCodeAfter!.usedAt?.getTime()).toBe(
    usedCodeBefore!.usedAt?.getTime(),
  );
  expect(usedCodeAfter!.deviceId).toBe(usedCodeBefore!.deviceId);
  expect(usedCodeAfter!.expiresAt.getTime()).toBe(
    usedCodeBefore!.expiresAt.getTime(),
  );

  const [existingAfter] = await runAsTenant(tenant, () =>
    database
      .select()
      .from(registeredDevices)
      .where(eq(registeredDevices.id, existing.device.id)),
  );
  expect(existingAfter!.tokenHash).toBe(existingBefore!.tokenHash);

  // An already-expired (non-epoch) code is not overwritten with epoch.
  const naturalExpired = "AAAA2222";
  const expiredAt = new Date(Date.now() - 60_000);
  await runAsTenant(tenant, () =>
    database.insert(devicePairCodes).values({
      code: naturalExpired,
      tenantId: tenant,
      mintedByUserId: tenant,
      expiresAt: expiredAt,
    }),
  );
  try {
    const expiredCancel = await rawCancel(mine, "/pair/cancel", {
      contentType: "application/json",
      body: JSON.stringify({ code: naturalExpired }),
    });
    expect(expiredCancel.status).toBe(204);
    expect(expiredCancel.text).toBe("");
    const [expiredRow] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.code, naturalExpired)),
    );
    expect(expiredRow!.expiresAt.getTime()).toBe(expiredAt.getTime());
  } finally {
    await runAsTenant(tenant, () =>
      database
        .delete(devicePairCodes)
        .where(eq(devicePairCodes.code, naturalExpired)),
    );
  }
});

test("POST /pair/cancel isolates cross-tenant, different-minter, and unattributed codes with identical 204", async () => {
  const theirsCode = (await call<{ code: string }>(theirs, "POST", "/pair"))
    .body.code;
  const crossAttempt = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: theirsCode }),
  });
  expect(crossAttempt.status).toBe(204);
  expect(crossAttempt.text).toBe("");
  expect(await store.tenantForCode(theirsCode)).toBe(other);

  const theirsRedeemed = await call(runner, "POST", "/register", {
    body: {
      code: theirsCode,
      deviceId: `${suite}-cancel-theirs`,
      name: "Theirs",
      keepsAccountsApart: true,
    },
  });
  expect(theirsRedeemed.status).toBe(201);

  const otherMinterCode = "BBBB3333";
  const legacyCode = "CCCC4444";
  const future = new Date(Date.now() + 10 * 60_000);
  await runAsTenant(tenant, () =>
    database.insert(devicePairCodes).values([
      {
        code: otherMinterCode,
        tenantId: tenant,
        mintedByUserId: other,
        expiresAt: future,
      },
      {
        code: legacyCode,
        tenantId: tenant,
        mintedByUserId: null,
        expiresAt: future,
      },
    ]),
  );
  try {
    for (const protectedCode of [otherMinterCode, legacyCode]) {
      const res = await rawCancel(mine, "/pair/cancel", {
        contentType: "application/json",
        body: JSON.stringify({ code: protectedCode }),
      });
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      const [row] = await runAsTenant(tenant, () =>
        database
          .select()
          .from(devicePairCodes)
          .where(eq(devicePairCodes.code, protectedCode)),
      );
      expect(row!.usedAt).toBeNull();
      expect(row!.expiresAt.getTime()).toBe(future.getTime());
    }
  } finally {
    for (const protectedCode of [otherMinterCode, legacyCode]) {
      await runAsTenant(tenant, () =>
        database
          .delete(devicePairCodes)
          .where(eq(devicePairCodes.code, protectedCode)),
      );
    }
  }
});

test("POST /pair/cancel and redeemPairCode serialize so only the first commit wins, including earlier-started redeems", async () => {
  const observer = createDatabase(testDatabaseUrl(), { max: 1 });
  const waitForLock = async () => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const rows = await runAsTenant(tenant, () =>
        observer.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'`,
        ),
      );
      if (Number(rows[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("Timed out waiting for PostgreSQL row lock contention.");
  };

  let releaseCancel: (() => void) | undefined;
  let releaseRedeem: (() => void) | undefined;
  try {
    // Case 1: Cancel acquires the row lock first and commits epoch expiry while a redeem
    // started before cancellation (with an earlier timestamp) is blocked on the row lock.
    const earlierNow = new Date(Date.now() - 5_000);
    const raceCancelFirst = (
      await call<{ code: string }>(mine, "POST", "/pair")
    ).body.code;
    const cancelFirstDeviceId = `${suite}-race-cancel-first`;
    let cancelLocked!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const cancelAcquired = new Promise<void>((resolve) => {
      cancelLocked = resolve;
    });

    const cancelTx = runAsTenant(tenant, () =>
      database.transaction(async (transaction) => {
        await transaction
          .update(devicePairCodes)
          .set({ expiresAt: new Date(0) })
          .where(eq(devicePairCodes.code, raceCancelFirst));
        cancelLocked();
        await cancelGate;
      }),
    );
    await cancelAcquired;

    const earlierRedeem = (async () =>
      runAsTenant("platform", async () =>
        database
          .update(devicePairCodes)
          .set({ usedAt: earlierNow, deviceId: cancelFirstDeviceId })
          .where(
            sql`${devicePairCodes.code} = ${raceCancelFirst} and ${devicePairCodes.usedAt} is null and ${devicePairCodes.expiresAt} > ${earlierNow.toISOString()}::timestamptz`,
          )
          .returning({ code: devicePairCodes.code }),
      ))();
    // Wait until the earlier-started UPDATE is genuinely blocked on the row lock.
    // Note: Drizzle builders are lazy until awaited; wrapping inside async starts it immediately.
    await waitForLock();
    releaseCancel?.();
    releaseCancel = undefined;
    await cancelTx;
    expect(await earlierRedeem).toHaveLength(0);

    // Real store.redeemPairCode after the epoch expiry also refuses and registers nothing.
    expect(
      await store.redeemPairCode({
        code: raceCancelFirst,
        deviceId: cancelFirstDeviceId,
        name: "Should fail",
        platform: null,
      }),
    ).toBeNull();
    const [cancelFirstRow] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.code, raceCancelFirst)),
    );
    expect(cancelFirstRow!.usedAt).toBeNull();
    expect(cancelFirstRow!.expiresAt.getTime()).toBe(0);
    const [ghost] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(registeredDevices)
        .where(eq(registeredDevices.deviceId, cancelFirstDeviceId)),
    );
    expect(ghost).toBeUndefined();

    // Case 2: Redeem acquires the row lock first and commits used_at; blocked cancel
    // wakes up, sees used_at IS NOT NULL, returns 204, and leaves the spent row untouched.
    const raceRedeemFirst = (
      await call<{ code: string }>(mine, "POST", "/pair")
    ).body.code;
    const redeemFirstDeviceId = `${suite}-race-redeem-first`;
    const [redeemFirstBefore] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.code, raceRedeemFirst)),
    );
    let redeemLocked!: () => void;
    const redeemGate = new Promise<void>((resolve) => {
      releaseRedeem = resolve;
    });
    const redeemAcquired = new Promise<void>((resolve) => {
      redeemLocked = resolve;
    });

    const redeemTx = runAsTenant("platform", () =>
      database.transaction(async (transaction) => {
        await transaction
          .update(devicePairCodes)
          .set({ usedAt: new Date(), deviceId: redeemFirstDeviceId })
          .where(eq(devicePairCodes.code, raceRedeemFirst));
        redeemLocked();
        await redeemGate;
      }),
    );
    await redeemAcquired;

    const blockedCancel = rawCancel(mine, "/pair/cancel", {
      contentType: "application/json",
      body: JSON.stringify({ code: raceRedeemFirst }),
    });
    await waitForLock();
    releaseRedeem?.();
    releaseRedeem = undefined;
    await redeemTx;
    const cancelRes = await blockedCancel;
    expect(cancelRes.status).toBe(204);
    expect(cancelRes.text).toBe("");

    const [redeemFirstAfter] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.code, raceRedeemFirst)),
    );
    expect(redeemFirstAfter!.usedAt).not.toBeNull();
    expect(redeemFirstAfter!.deviceId).toBe(redeemFirstDeviceId);
    expect(redeemFirstAfter!.expiresAt.getTime()).toBe(
      redeemFirstBefore!.expiresAt.getTime(),
    );

    // Case 3: True parallel cancel vs redeem bursts always yield exactly one winner.
    for (let i = 0; i < 6; i++) {
      const code = (await call<{ code: string }>(mine, "POST", "/pair")).body
        .code;
      const deviceId = `${suite}-race-burst-${i}`;
      const [cancelResBurst, redeemResBurst] = await Promise.all([
        rawCancel(mine, "/pair/cancel", {
          contentType: "application/json",
          body: JSON.stringify({ code }),
        }),
        store.redeemPairCode({
          code,
          deviceId,
          name: `Burst ${i}`,
          platform: null,
        }),
      ]);
      expect(cancelResBurst.status).toBe(204);
      expect(cancelResBurst.text).toBe("");
      const [row] = await runAsTenant(tenant, () =>
        database
          .select()
          .from(devicePairCodes)
          .where(eq(devicePairCodes.code, code)),
      );
      if (redeemResBurst) {
        expect(row!.usedAt).not.toBeNull();
        expect(row!.deviceId).toBe(deviceId);
        expect(row!.expiresAt.getTime()).toBeGreaterThan(0);
      } else {
        expect(row!.usedAt).toBeNull();
        expect(row!.deviceId).toBeNull();
        expect(row!.expiresAt.getTime()).toBe(0);
      }
    }
  } finally {
    releaseCancel?.();
    releaseRedeem?.();
    await observer.$client.end({ timeout: 5 });
  }
});

async function rawStatus(
  app: { request: (input: Request) => Response | Promise<Response> },
  path: string,
  init: { body?: string; contentType?: string } = {},
) {
  const response = await app.request(
    new Request(`http://xiongbao.test${path}`, {
      method: "POST",
      headers:
        init.contentType === undefined
          ? {}
          : { "content-type": init.contentType },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
  );
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    text,
    json,
  };
}

test("POST /pair/status enforces auth, no-store, and strict body validation without echoing input", async () => {
  const unauthed = createDeviceRoutes(store, async (context) =>
    context.json({ error: "Unauthorized." }, 401),
  );
  const minted = await call<{ code: string }>(mine, "POST", "/pair");
  const code = minted.body.code;

  const denied = await rawStatus(unauthed, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code }),
  });
  expect(denied.status).toBe(401);
  expect(denied.cacheControl).toBe("no-store");
  expect(denied.text).not.toContain(code);

  // Query-only code is rejected and never accepted from URL.
  const queryOnly = await rawStatus(
    mine,
    `/pair/status?code=${encodeURIComponent(code)}`,
  );
  expect(queryOnly.status).toBe(400);
  expect(queryOnly.cacheControl).toBe("no-store");
  expect(queryOnly.text).not.toContain(code);

  const badBodies = [
    "{not-json",
    "null",
    "[]",
    JSON.stringify("ABCD2345"),
    JSON.stringify(123),
    JSON.stringify({}),
    JSON.stringify({ code: null }),
    JSON.stringify({ code: 12345678 }),
    JSON.stringify({ code: "" }),
    JSON.stringify({ code: "   " }),
    JSON.stringify({ code: "ABCD234" }),
    JSON.stringify({ code: "ABCD23456" }),
    JSON.stringify({ code: "ABCDI234" }),
    JSON.stringify({ code: "ABCDL234" }),
    JSON.stringify({ code: "ABCDO234" }),
    JSON.stringify({ code: "ABCD0234" }),
    JSON.stringify({ code: "ABCD1234" }),
    JSON.stringify({ code: "ABCD-234" }),
    JSON.stringify({ code: "ABCD 234" }),
  ];
  for (const body of badBodies) {
    const res = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body,
    });
    expect(res.status).toBe(400);
    expect(res.cacheControl).toBe("no-store");
    if (body.includes("ABCD")) expect(res.text).not.toContain("ABCD");
  }
});

test("POST /pair/status distinguishes two same-account windows and preserves 204 cancel compatibility and replay semantics", async () => {
  const codeA = (await call<{ code: string }>(mine, "POST", "/pair")).body.code;
  const codeB = (await call<{ code: string }>(mine, "POST", "/pair")).body.code;

  for (const c of [codeA, codeB]) {
    const initial = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code: `  ${c.toLowerCase()}  ` }),
    });
    expect(initial.status).toBe(200);
    expect(initial.cacheControl).toBe("no-store");
    expect(initial.json).toEqual({ state: "waiting" });
    expect(initial.text).not.toContain(c);
  }

  // Redeeming window B marks ONLY code B as used; window A stays waiting and cancellable.
  const deviceIdB = `${suite}-status-window-b`;
  const redeemedB = await call<{ token: string }>(runner, "POST", "/register", {
    body: {
      code: codeB,
      deviceId: deviceIdB,
      name: "Window B",
      keepsAccountsApart: true,
    },
  });
  expect(redeemedB.status).toBe(201);

  const statusA = await rawStatus(mine, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code: codeA }),
  });
  expect(statusA.status).toBe(200);
  expect(statusA.cacheControl).toBe("no-store");
  expect(statusA.json).toEqual({ state: "waiting" });
  expect(statusA.text).not.toContain(codeA);
  expect(statusA.text).not.toContain(deviceIdB);

  const statusB = await rawStatus(mine, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code: codeB }),
  });
  expect(statusB.status).toBe(200);
  expect(statusB.cacheControl).toBe("no-store");
  expect(statusB.json).toEqual({ state: "used", deviceId: deviceIdB });
  expect(statusB.text).not.toContain(codeB);
  expect(statusB.text).not.toContain(redeemedB.body.token);

  // Cancelling code A still returns empty 204 and transitions A (and replays) to unavailable.
  const cancelA = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: codeA }),
  });
  expect(cancelA.status).toBe(204);
  expect(cancelA.text).toBe("");

  for (let i = 0; i < 2; i++) {
    const afterCancelA = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code: codeA }),
    });
    expect(afterCancelA.status).toBe(200);
    expect(afterCancelA.cacheControl).toBe("no-store");
    expect(afterCancelA.json).toEqual({ state: "unavailable" });
    expect(afterCancelA.text).not.toContain(codeA);
  }

  // Cancelling already-used code B returns empty 204 and replay status stays used with deviceIdB.
  const cancelB = await rawCancel(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: codeB }),
  });
  expect(cancelB.status).toBe(204);
  expect(cancelB.text).toBe("");

  for (let i = 0; i < 2; i++) {
    const replayB = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code: codeB }),
    });
    expect(replayB.status).toBe(200);
    expect(replayB.cacheControl).toBe("no-store");
    expect(replayB.json).toEqual({ state: "used", deviceId: deviceIdB });
  }
});

test("POST /pair/status collapses foreign, different-minter, missing, expired, and malformed-used rows to unavailable", async () => {
  const ownWaiting = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const ownUsed = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  await call(runner, "POST", "/register", {
    body: {
      code: ownUsed,
      deviceId: `${suite}-status-own-used`,
      name: "Own Used",
      keepsAccountsApart: true,
    },
  });

  // Another tenant must never learn waiting vs used vs deviceId.
  for (const foreignCode of [ownWaiting, ownUsed, "ZZZZZZZZ"]) {
    const res = await rawStatus(theirs, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code: foreignCode }),
    });
    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe("no-store");
    expect(res.json).toEqual({ state: "unavailable" });
    expect(res.text).not.toContain(foreignCode);
    expect(res.text).not.toContain(`${suite}-status-own-used`);
  }

  const expiredCode = "DDDD5555";
  const otherMinterCode = "EEEE6666";
  const legacyCode = "FFFF7777";
  const usedNoDeviceCode = "GGGG8888";
  const future = new Date(Date.now() + 10 * 60_000);
  const past = new Date(Date.now() - 60_000);
  await runAsTenant(tenant, () =>
    database.insert(devicePairCodes).values([
      {
        code: expiredCode,
        tenantId: tenant,
        mintedByUserId: tenant,
        expiresAt: past,
      },
      {
        code: otherMinterCode,
        tenantId: tenant,
        mintedByUserId: other,
        expiresAt: future,
      },
      {
        code: legacyCode,
        tenantId: tenant,
        mintedByUserId: null,
        expiresAt: future,
      },
      {
        code: usedNoDeviceCode,
        tenantId: tenant,
        mintedByUserId: tenant,
        expiresAt: future,
        usedAt: new Date(),
        deviceId: null,
      },
    ]),
  );
  try {
    for (const unavailableCode of [
      expiredCode,
      otherMinterCode,
      legacyCode,
      usedNoDeviceCode,
    ]) {
      const res = await rawStatus(mine, "/pair/status", {
        contentType: "application/json",
        body: JSON.stringify({ code: unavailableCode }),
      });
      expect(res.status).toBe(200);
      expect(res.cacheControl).toBe("no-store");
      expect(res.json).toEqual({ state: "unavailable" });
      expect(res.text).not.toContain(unavailableCode);
    }
  } finally {
    for (const c of [
      expiredCode,
      otherMinterCode,
      legacyCode,
      usedNoDeviceCode,
    ]) {
      await runAsTenant(tenant, () =>
        database.delete(devicePairCodes).where(eq(devicePairCodes.code, c)),
      );
    }
  }
});

test("POST /pair/status sees only committed state under concurrent redeem and cancel", async () => {
  // Uncommitted redeem must not leak as "used" before commit.
  const code = (await call<{ code: string }>(mine, "POST", "/pair")).body.code;
  const deviceId = `${suite}-status-tx-device`;
  let releaseTx: (() => void) | undefined;
  let txLocked!: () => void;
  const txGate = new Promise<void>((resolve) => {
    releaseTx = resolve;
  });
  const txAcquired = new Promise<void>((resolve) => {
    txLocked = resolve;
  });
  const pendingTx = runAsTenant("platform", () =>
    database.transaction(async (transaction) => {
      await transaction
        .update(devicePairCodes)
        .set({ usedAt: new Date(), deviceId })
        .where(eq(devicePairCodes.code, code));
      txLocked();
      await txGate;
    }),
  );
  try {
    await txAcquired;
    const whileUncommitted = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code }),
    });
    expect(whileUncommitted.status).toBe(200);
    expect(whileUncommitted.cacheControl).toBe("no-store");
    expect(whileUncommitted.json).toEqual({ state: "waiting" });
  } finally {
    releaseTx?.();
    await pendingTx;
  }

  const afterCommit = await rawStatus(mine, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code }),
  });
  expect(afterCommit.status).toBe(200);
  expect(afterCommit.cacheControl).toBe("no-store");
  expect(afterCommit.json).toEqual({ state: "used", deviceId });

  // Concurrent cancel + redeem + status polling always agrees with the single committed winner.
  for (let i = 0; i < 6; i++) {
    const raceCode = (await call<{ code: string }>(mine, "POST", "/pair")).body
      .code;
    const raceDeviceId = `${suite}-status-race-${i}`;
    const [statusDuring, cancelRes, redeemRes] = await Promise.all([
      rawStatus(mine, "/pair/status", {
        contentType: "application/json",
        body: JSON.stringify({ code: raceCode }),
      }),
      rawCancel(mine, "/pair/cancel", {
        contentType: "application/json",
        body: JSON.stringify({ code: raceCode }),
      }),
      store.redeemPairCode({
        code: raceCode,
        deviceId: raceDeviceId,
        name: `Status Race ${i}`,
        platform: null,
      }),
    ]);
    expect(cancelRes.status).toBe(204);
    expect(statusDuring.status).toBe(200);
    expect(statusDuring.cacheControl).toBe("no-store");
    const finalStatus = await rawStatus(mine, "/pair/status", {
      contentType: "application/json",
      body: JSON.stringify({ code: raceCode }),
    });
    expect(finalStatus.status).toBe(200);
    expect(finalStatus.cacheControl).toBe("no-store");
    if (redeemRes) {
      expect(finalStatus.json).toEqual({
        state: "used",
        deviceId: raceDeviceId,
      });
      expect(["waiting", "used"]).toContain(
        (statusDuring.json as { state: string }).state,
      );
      if ((statusDuring.json as { state: string }).state === "used")
        expect(statusDuring.json).toEqual({
          state: "used",
          deviceId: raceDeviceId,
        });
    } else {
      expect(finalStatus.json).toEqual({ state: "unavailable" });
      expect(["waiting", "unavailable"]).toContain(
        (statusDuring.json as { state: string }).state,
      );
    }
  }
});

async function rawPairRequest(
  app: { request: (input: Request) => Response | Promise<Response> },
  path: string,
  init: {
    method?: string;
    body?: string;
    contentType?: string;
    headers?: Headers | Record<string, string>;
  } = {},
) {
  const headers = new Headers(init.headers);
  if (init.contentType !== undefined)
    headers.set("content-type", init.contentType);
  const response = await app.request(
    new Request(`http://xiongbao.test${path}`, {
      method: init.method ?? "POST",
      headers,
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
  );
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    text,
    json,
  };
}

test("POST /pair, /pair/status, and /pair/cancel reject mismatched or invalid expected-user headers with no-store and zero side effects", async () => {
  const countCodes = async (scope: string) =>
    (
      await runAsTenant(scope, () =>
        database
          .select({ code: devicePairCodes.code })
          .from(devicePairCodes)
          .where(eq(devicePairCodes.tenantId, scope)),
      )
    ).length;

  const liveA = (await call<{ code: string }>(mine, "POST", "/pair")).body.code;
  const usedA = (await call<{ code: string }>(mine, "POST", "/pair")).body.code;
  const deviceIdA = `${suite}-expected-user-device-a`;
  const redeemedA = await call<{ token: string }>(runner, "POST", "/register", {
    body: {
      code: usedA,
      deviceId: deviceIdA,
      name: "Expected User A",
      keepsAccountsApart: true,
    },
  });
  expect(redeemedA.status).toBe(201);

  const countABefore = await countCodes(tenant);
  const countBBefore = await countCodes(other);

  // Both canonical x-xiongbao-expected-user-id and X-Expected-User-Id must fail closed with 409.
  for (const headerName of [EXPECTED_USER_HEADER, "X-Expected-User-Id"]) {
    // Mismatched on /pair: B's session expects A -> 409, no code minted for A or B, no identity leak.
    const mintRefused = await rawPairRequest(theirs, "/pair", {
      headers: { [headerName]: tenant },
    });
    expect(mintRefused.status).toBe(409);
    expect(mintRefused.cacheControl).toBe("no-store");
    expect(mintRefused.json).toEqual({
      error: "当前登录账号已变化，请刷新页面后重试。",
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
    expect(mintRefused.text).not.toContain(tenant);
    expect(mintRefused.text).not.toContain(other);
    expect(await countCodes(tenant)).toBe(countABefore);
    expect(await countCodes(other)).toBe(countBBefore);

    // Mismatched on /pair/status (including malformed body): 409, never reads or leaks code/deviceId.
    for (const targetCode of [liveA, usedA, "bad-code"]) {
      const statusRefused = await rawPairRequest(mine, "/pair/status", {
        contentType: "application/json",
        headers: { [headerName]: other },
        body: JSON.stringify({ code: targetCode }),
      });
      expect(statusRefused.status).toBe(409);
      expect(statusRefused.cacheControl).toBe("no-store");
      expect(statusRefused.json).toEqual({
        error: "当前登录账号已变化，请刷新页面后重试。",
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });
      expect(statusRefused.text).not.toContain(tenant);
      expect(statusRefused.text).not.toContain(other);
      expect(statusRefused.text).not.toContain(targetCode);
      expect(statusRefused.text).not.toContain(deviceIdA);
    }

    // Mismatched on /pair/cancel: A's session expects B (and B's session expects A) -> 409, liveA stays waiting.
    for (const [app, expected] of [
      [mine, other],
      [theirs, tenant],
    ] as const) {
      const cancelRefused = await rawPairRequest(app, "/pair/cancel", {
        contentType: "application/json",
        headers: { [headerName]: expected },
        body: JSON.stringify({ code: liveA }),
      });
      expect(cancelRefused.status).toBe(409);
      expect(cancelRefused.cacheControl).toBe("no-store");
      expect(cancelRefused.json).toEqual({
        error: "当前登录账号已变化，请刷新页面后重试。",
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });
      expect(cancelRefused.text).not.toContain(tenant);
      expect(cancelRefused.text).not.toContain(other);
      expect(cancelRefused.text).not.toContain(liveA);
    }

    // Confirm liveA is still waiting and uncancelled in PostgreSQL.
    const [rowA] = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.code, liveA)),
    );
    expect(rowA!.usedAt).toBeNull();
    expect(rowA!.expiresAt.getTime()).toBeGreaterThan(Date.now());

    // Blank / oversized header -> 400 with no-store and zero side effects.
    for (const badHeader of ["", "   ", "a".repeat(201)]) {
      for (const [path, body] of [
        ["/pair", undefined],
        ["/pair/status", JSON.stringify({ code: liveA })],
        ["/pair/cancel", JSON.stringify({ code: liveA })],
      ] as const) {
        const badRes = await rawPairRequest(mine, path, {
          ...(body === undefined
            ? {}
            : { contentType: "application/json", body }),
          headers: { [headerName]: badHeader },
        });
        expect(badRes.status).toBe(400);
        expect(badRes.cacheControl).toBe("no-store");
        expect(badRes.text).not.toContain(liveA);
        expect(badRes.text).not.toContain(tenant);
        expect(await countCodes(tenant)).toBe(countABefore);
      }
    }

    // Duplicate header values fail closed with 409.
    const dupHeaders = new Headers();
    dupHeaders.append(headerName, tenant);
    dupHeaders.append(headerName, other);
    const dupRes = await rawPairRequest(mine, "/pair", { headers: dupHeaders });
    expect(dupRes.status).toBe(409);
    expect(dupRes.cacheControl).toBe("no-store");
    expect(await countCodes(tenant)).toBe(countABefore);
  }

  // Conflicting canonical + alias headers fail closed (even if one matches or the other is blank).
  const mismatchAndMatch = await rawPairRequest(mine, "/pair", {
    headers: {
      [EXPECTED_USER_HEADER]: tenant,
      "X-Expected-User-Id": other,
    },
  });
  expect(mismatchAndMatch.status).toBe(409);
  expect(mismatchAndMatch.cacheControl).toBe("no-store");
  expect(await countCodes(tenant)).toBe(countABefore);

  const blankAndMismatch = await rawPairRequest(mine, "/pair", {
    headers: {
      [EXPECTED_USER_HEADER]: "   ",
      "X-Expected-User-Id": other,
    },
  });
  expect(blankAndMismatch.status).toBe(409);
  expect(blankAndMismatch.cacheControl).toBe("no-store");
  expect(await countCodes(tenant)).toBe(countABefore);

  const matchAndBlank = await rawPairRequest(mine, "/pair/cancel", {
    contentType: "application/json",
    headers: {
      [EXPECTED_USER_HEADER]: tenant,
      "X-Expected-User-Id": "   ",
    },
    body: JSON.stringify({ code: liveA }),
  });
  expect(matchAndBlank.status).toBe(400);
  expect(matchAndBlank.cacheControl).toBe("no-store");

  // Unauthenticated callers cannot use either header to bypass auth.
  const unauthed = createDeviceRoutes(store, async (context) =>
    context.json({ error: "Unauthorized." }, 401),
  );
  for (const headerName of [EXPECTED_USER_HEADER, "X-Expected-User-Id"]) {
    for (const [path, body] of [
      ["/pair", undefined],
      ["/pair/status", JSON.stringify({ code: liveA })],
      ["/pair/cancel", JSON.stringify({ code: liveA })],
    ] as const) {
      const denied = await rawPairRequest(unauthed, path, {
        ...(body === undefined
          ? {}
          : { contentType: "application/json", body }),
        headers: { [headerName]: tenant },
      });
      expect(denied.status).toBe(401);
      expect(denied.cacheControl).toBe("no-store");
      expect(denied.text).not.toContain(liveA);
      expect(denied.text).not.toContain(tenant);
    }
  }
  expect(await countCodes(tenant)).toBe(countABefore);

  // Matching header for B still cannot read or cancel A's code.
  const crossStatus = await rawPairRequest(theirs, "/pair/status", {
    contentType: "application/json",
    headers: { "X-Expected-User-Id": other },
    body: JSON.stringify({ code: liveA }),
  });
  expect(crossStatus.status).toBe(200);
  expect(crossStatus.cacheControl).toBe("no-store");
  expect(crossStatus.json).toEqual({ state: "unavailable" });
  expect(crossStatus.text).not.toContain(liveA);

  const crossCancel = await rawPairRequest(theirs, "/pair/cancel", {
    contentType: "application/json",
    headers: { [EXPECTED_USER_HEADER]: other },
    body: JSON.stringify({ code: liveA }),
  });
  expect(crossCancel.status).toBe(204);
  expect(crossCancel.cacheControl).toBe("no-store");
  expect(crossCancel.text).toBe("");

  const stillWaiting = await rawPairRequest(mine, "/pair/status", {
    contentType: "application/json",
    headers: { [EXPECTED_USER_HEADER]: `  ${tenant}  ` },
    body: JSON.stringify({ code: liveA }),
  });
  expect(stillWaiting.status).toBe(200);
  expect(stillWaiting.cacheControl).toBe("no-store");
  expect(stillWaiting.json).toEqual({ state: "waiting" });
});

test("POST /pair, /pair/status, and /pair/cancel work for matching headers and legacy callers without headers with no-store", async () => {
  // Matching canonical and alias headers follow the normal lifecycle.
  for (const headerName of [EXPECTED_USER_HEADER, "X-Expected-User-Id"]) {
    const minted = await rawPairRequest(mine, "/pair", {
      headers: { [headerName]: tenant },
    });
    expect(minted.status).toBe(201);
    expect(minted.cacheControl).toBe("no-store");
    const { code } = minted.json as { code: string };

    const waiting = await rawPairRequest(mine, "/pair/status", {
      contentType: "application/json",
      headers: { [headerName]: tenant },
      body: JSON.stringify({ code }),
    });
    expect(waiting.status).toBe(200);
    expect(waiting.cacheControl).toBe("no-store");
    expect(waiting.json).toEqual({ state: "waiting" });

    const cancelled = await rawPairRequest(mine, "/pair/cancel", {
      contentType: "application/json",
      headers: { [headerName]: tenant },
      body: JSON.stringify({ code }),
    });
    expect(cancelled.status).toBe(204);
    expect(cancelled.cacheControl).toBe("no-store");
    expect(cancelled.text).toBe("");

    const unavailable = await rawPairRequest(mine, "/pair/status", {
      contentType: "application/json",
      headers: { [headerName]: tenant },
      body: JSON.stringify({ code }),
    });
    expect(unavailable.status).toBe(200);
    expect(unavailable.cacheControl).toBe("no-store");
    expect(unavailable.json).toEqual({ state: "unavailable" });
  }

  // Legacy callers omitting the header keep working and receive Cache-Control: no-store.
  const legacyMinted = await rawPairRequest(mine, "/pair");
  expect(legacyMinted.status).toBe(201);
  expect(legacyMinted.cacheControl).toBe("no-store");
  const { code: legacyCode } = legacyMinted.json as { code: string };

  const legacyWaiting = await rawPairRequest(mine, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code: legacyCode }),
  });
  expect(legacyWaiting.status).toBe(200);
  expect(legacyWaiting.cacheControl).toBe("no-store");
  expect(legacyWaiting.json).toEqual({ state: "waiting" });

  const legacyCancel = await rawPairRequest(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: legacyCode }),
  });
  expect(legacyCancel.status).toBe(204);
  expect(legacyCancel.cacheControl).toBe("no-store");
  expect(legacyCancel.text).toBe("");
});

test("GET /pair/pending and POST /pair/cancel-pending enforce auth, no-store, confirmAll validation, and expected-user guards", async () => {
  const unauthed = createDeviceRoutes(store, async (context) =>
    context.json({ error: "Unauthorized." }, 401),
  );
  const { code: ownLive } = await call<{ code: string }>(
    mine,
    "POST",
    "/pair",
  ).then((r) => r.body);

  // Unauthenticated -> 401 with no-store.
  const deniedGet = await rawPairRequest(unauthed, "/pair/pending", {
    method: "GET",
  });
  expect(deniedGet.status).toBe(401);
  expect(deniedGet.cacheControl).toBe("no-store");
  const deniedPost = await rawPairRequest(unauthed, "/pair/cancel-pending", {
    contentType: "application/json",
    body: JSON.stringify({ confirmAll: true }),
  });
  expect(deniedPost.status).toBe(401);
  expect(deniedPost.cacheControl).toBe("no-store");

  // Strict confirmAll body validation: never echoes input and never cancels codes.
  for (const body of [
    undefined,
    "{not json",
    JSON.stringify({}),
    JSON.stringify({ confirmAll: false }),
    JSON.stringify({ code: ownLive }),
    JSON.stringify({ confirmAll: true, code: ownLive }),
    JSON.stringify([true]),
  ]) {
    const bad = await rawPairRequest(mine, "/pair/cancel-pending", {
      ...(body === undefined ? {} : { contentType: "application/json", body }),
    });
    expect(bad.status).toBe(400);
    expect(bad.cacheControl).toBe("no-store");
    expect(bad.text).not.toContain(ownLive);
  }

  // Expected-user mismatch on both GET and POST -> 409 with no-store and zero side effects.
  for (const headerName of [EXPECTED_USER_HEADER, "X-Expected-User-Id"]) {
    const getMismatch = await rawPairRequest(mine, "/pair/pending", {
      method: "GET",
      headers: { [headerName]: other },
    });
    expect(getMismatch.status).toBe(409);
    expect(getMismatch.cacheControl).toBe("no-store");
    expect(getMismatch.json).toEqual({
      error: "当前登录账号已变化，请刷新页面后重试。",
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
    expect(getMismatch.text).not.toContain(tenant);
    expect(getMismatch.text).not.toContain(other);
    expect(getMismatch.text).not.toContain(ownLive);

    const postMismatch = await rawPairRequest(mine, "/pair/cancel-pending", {
      contentType: "application/json",
      headers: { [headerName]: other },
      body: JSON.stringify({ confirmAll: true }),
    });
    expect(postMismatch.status).toBe(409);
    expect(postMismatch.cacheControl).toBe("no-store");
    expect(postMismatch.json).toEqual({
      error: "当前登录账号已变化，请刷新页面后重试。",
      code: SESSION_ACCOUNT_CHANGED_CODE,
    });
    expect(postMismatch.text).not.toContain(tenant);
    expect(postMismatch.text).not.toContain(other);
    expect(postMismatch.text).not.toContain(ownLive);
  }

  // Code is still waiting and untouched.
  const still = await rawStatus(mine, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code: ownLive }),
  });
  expect(still.json).toEqual({ state: "waiting" });

  // Cleanup own code.
  const cleaned = await rawPairRequest(mine, "/pair/cancel", {
    contentType: "application/json",
    body: JSON.stringify({ code: ownLive }),
  });
  expect(cleaned.status).toBe(204);
});

test("GET /pair/pending and POST /pair/cancel-pending isolate own live unused codes without leaking codes or harming devices/used/foreign rows", async () => {
  await runAsTenant(tenant, async () => {
    await database
      .delete(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, tenant));
  });
  await runAsTenant(other, async () => {
    await database
      .delete(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, other));
  });

  // Two own live codes.
  const first = (
    await call<{ code: string; expiresAt: string }>(mine, "POST", "/pair")
  ).body;
  const second = (
    await call<{ code: string; expiresAt: string }>(mine, "POST", "/pair")
  ).body;
  // One own used code + paired device.
  const usedCode = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const deviceId = `${suite}-keep-device-pending`;
  const redeemed = await call<{ token: string }>(runner, "POST", "/register", {
    body: {
      code: usedCode,
      deviceId,
      name: "Paired Machine",
      keepsAccountsApart: true,
    },
  });
  expect(redeemed.status).toBe(201);
  // One other-tenant live code.
  const foreignCode = (await call<{ code: string }>(theirs, "POST", "/pair"))
    .body.code;
  // One own expired code, one same-tenant different-minter live code, one unattributed live code.
  const expiredCode = "EXPPEND2";
  const otherMinterCode = "OTHMINT2";
  const unattributedCode = "UNATTRB2";
  await runAsTenant(tenant, async () => {
    await database.insert(devicePairCodes).values([
      {
        code: expiredCode,
        tenantId: tenant,
        mintedByUserId: tenant,
        expiresAt: new Date(Date.now() - 60_000),
      },
      {
        code: otherMinterCode,
        tenantId: tenant,
        mintedByUserId: other,
        expiresAt: new Date(Date.now() + 600_000),
      },
      {
        code: unattributedCode,
        tenantId: tenant,
        mintedByUserId: null,
        expiresAt: new Date(Date.now() + 600_000),
      },
    ]);
  });

  // Pending count sees ONLY first and second, never leaks code values.
  const pendingRes = await rawPairRequest(mine, "/pair/pending", {
    method: "GET",
    headers: { [EXPECTED_USER_HEADER]: tenant },
  });
  expect(pendingRes.status).toBe(200);
  expect(pendingRes.cacheControl).toBe("no-store");
  const pendingBody = pendingRes.json as {
    count: number;
    latestExpiresAt: string | null;
  };
  expect(pendingBody.count).toBe(2);
  expect(pendingBody.latestExpiresAt).toBe(
    new Date(
      Math.max(Date.parse(first.expiresAt), Date.parse(second.expiresAt)),
    ).toISOString(),
  );
  for (const secret of [
    first.code,
    second.code,
    usedCode,
    foreignCode,
    expiredCode,
    otherMinterCode,
    unattributedCode,
    deviceId,
  ]) {
    expect(pendingRes.text).not.toContain(secret);
  }

  // Cancel all pending codes for mine.
  const cancelRes = await rawPairRequest(mine, "/pair/cancel-pending", {
    contentType: "application/json",
    headers: { [EXPECTED_USER_HEADER]: tenant },
    body: JSON.stringify({ confirmAll: true }),
  });
  expect(cancelRes.status).toBe(200);
  expect(cancelRes.cacheControl).toBe("no-store");
  expect(cancelRes.json).toEqual({ cancelled: 2 });
  expect(cancelRes.text).not.toContain(first.code);
  expect(cancelRes.text).not.toContain(second.code);

  // Replay returns cancelled: 0.
  const replay = await rawPairRequest(mine, "/pair/cancel-pending", {
    contentType: "application/json",
    body: JSON.stringify({ confirmAll: true }),
  });
  expect(replay.status).toBe(200);
  expect(replay.cacheControl).toBe("no-store");
  expect(replay.json).toEqual({ cancelled: 0 });

  // Pending is now 0 / null.
  const afterPending = await rawPairRequest(mine, "/pair/pending", {
    method: "GET",
  });
  expect(afterPending.status).toBe(200);
  expect(afterPending.json).toEqual({ count: 0, latestExpiresAt: null });

  // Own live rows remain on disk with epoch expiry; used, expired, foreign, other-minter, unattributed stay intact.
  const rows = await runAsTenant(tenant, () =>
    database
      .select()
      .from(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, tenant)),
  );
  const byCode = new Map(rows.map((r) => [r.code, r]));
  expect(byCode.get(first.code)?.expiresAt.getTime()).toBe(0);
  expect(byCode.get(second.code)?.expiresAt.getTime()).toBe(0);
  expect(byCode.get(usedCode)?.usedAt).not.toBeNull();
  expect(byCode.get(usedCode)?.deviceId).toBe(deviceId);
  expect(byCode.get(expiredCode)?.expiresAt.getTime()).toBeGreaterThan(0);
  expect(byCode.get(otherMinterCode)?.expiresAt.getTime()).toBeGreaterThan(
    Date.now(),
  );
  expect(byCode.get(unattributedCode)?.expiresAt.getTime()).toBeGreaterThan(
    Date.now(),
  );

  // Foreign code is untouched.
  const foreignStatus = await rawStatus(theirs, "/pair/status", {
    contentType: "application/json",
    body: JSON.stringify({ code: foreignCode }),
  });
  expect(foreignStatus.json).toEqual({ state: "waiting" });

  // Paired device stays registered and its token remains valid.
  expect(await store.deviceForToken(redeemed.body.token)).toEqual(
    expect.objectContaining({ tenantId: tenant, deviceId }),
  );
});

test("POST /pair/cancel-pending serializes cleanly against concurrent redeemPairCode", async () => {
  await runAsTenant(tenant, async () => {
    await database
      .delete(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, tenant));
  });
  const { code } = (await call<{ code: string }>(mine, "POST", "/pair")).body;
  const [cancelled, redeemed] = await Promise.all([
    rawPairRequest(mine, "/pair/cancel-pending", {
      contentType: "application/json",
      body: JSON.stringify({ confirmAll: true }),
    }),
    store.redeemPairCode({
      code,
      deviceId: `${suite}-race-cancel-pending`,
      name: "Race Machine",
      platform: "linux",
    }),
  ]);
  expect(cancelled.status).toBe(200);
  const cancelledCount = (cancelled.json as { cancelled: number }).cancelled;
  if (redeemed) {
    expect(cancelledCount).toBe(0);
    expect((await store.pairCodeStatus(tenant, tenant, code)).state).toBe(
      "used",
    );
  } else {
    expect(cancelledCount).toBe(1);
    expect(await store.pairCodeStatus(tenant, tenant, code)).toEqual({
      state: "unavailable",
    });
  }
});

test("pending legal consent allows cancelling own unused pair codes without loosening minting, status, other writes, or account guards", async () => {
  await runAsTenant(tenant, async () => {
    await database
      .delete(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, tenant));
  });
  await runAsTenant(other, async () => {
    await database
      .delete(devicePairCodes)
      .where(eq(devicePairCodes.tenantId, other));
  });

  const singleCode = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const bulkOne = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const bulkTwo = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const usedCode = (await call<{ code: string }>(mine, "POST", "/pair")).body
    .code;
  const deviceId = `${suite}-consent-keep-device`;
  const redeemed = await call<{ token: string }>(runner, "POST", "/register", {
    body: {
      code: usedCode,
      deviceId,
      name: "Consent Paired Machine",
      keepsAccountsApart: true,
    },
  });
  expect(redeemed.status).toBe(201);
  const foreignCode = (await call<{ code: string }>(theirs, "POST", "/pair"))
    .body.code;
  const otherMinterCode = "OTHMNTC1";
  const unattributedCode = "UNATTRC1";
  await runAsTenant(tenant, async () => {
    await database.insert(devicePairCodes).values([
      {
        code: otherMinterCode,
        tenantId: tenant,
        mintedByUserId: other,
        expiresAt: new Date(Date.now() + 600_000),
      },
      {
        code: unattributedCode,
        tenantId: tenant,
        mintedByUserId: null,
        expiresAt: new Date(Date.now() + 600_000),
      },
    ]);
  });

  let agreed = false;
  const bannedId = `${suite}-banned`;
  const auth = {
    handler: () => new Response(null, { status: 204 }),
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const who = headers.get("x-test-session-user");
        if (!who) return null;
        return { user: { id: who, email: `${who}@example.test`, name: who } };
      },
    },
  };
  const guardedApp = new Hono<{ Variables: AppVariables }>();
  guardedApp.route(
    "/api/devices",
    createDeviceRoutes(
      store,
      createRequireUser(auth, {
        rolesForUser: async (userId) => (userId === bannedId ? [] : ["user"]),
      }),
    ),
  );
  const ask = async (
    who: string | null,
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const response = await guardedApp.request(`http://xiongbao.local${path}`, {
      method,
      headers: {
        ...(who ? { "x-test-session-user": who } : {}),
        ...(options.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...options.headers,
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      text,
      json,
    };
  };

  configureConsentGate({
    version: "consent-cancel-pair-test",
    contentDigest: "",
    due: async (id) => id === tenant && !agreed,
  });

  try {
    // Unauthenticated and banned callers remain refused before consent checks.
    const unauthSingle = await ask(null, "POST", "/api/devices/pair/cancel", {
      body: { code: singleCode },
    });
    expect(unauthSingle.status).toBe(401);
    expect(unauthSingle.cacheControl).toBe("no-store");
    const unauthBulk = await ask(
      null,
      "POST",
      "/api/devices/pair/cancel-pending",
      { body: { confirmAll: true } },
    );
    expect(unauthBulk.status).toBe(401);
    expect(unauthBulk.cacheControl).toBe("no-store");
    const bannedCancel = await ask(
      bannedId,
      "POST",
      "/api/devices/pair/cancel-pending",
      { body: { confirmAll: true } },
    );
    expect(bannedCancel.status).toBe(403);
    expect(bannedCancel.json).toEqual({ error: "Authorization required." });

    // Reads stay open and expose only count / latest expiry.
    const pendingBefore = await ask(
      tenant,
      "GET",
      "/api/devices/pair/pending",
      {
        headers: { [EXPECTED_USER_HEADER]: tenant },
      },
    );
    expect(pendingBefore.status).toBe(200);
    expect(pendingBefore.cacheControl).toBe("no-store");
    expect((pendingBefore.json as { count: number }).count).toBe(3);
    for (const secret of [
      singleCode,
      bulkOne,
      bulkTwo,
      foreignCode,
      usedCode,
    ]) {
      expect(pendingBefore.text).not.toContain(secret);
    }

    // Minting, status checks, device actions, and unconfirmed bulk cancels stay blocked.
    for (const [method, path, body] of [
      ["POST", "/api/devices/pair", undefined],
      ["POST", "/api/devices/pair/status", { code: singleCode }],
      ["POST", `/api/devices/${deviceId}/use`, undefined],
      ["PUT", `/api/devices/${deviceId}/apps/notes/trust`, { trusted: false }],
      ["POST", "/api/devices/pair/cancel-pending", undefined],
      ["POST", "/api/devices/pair/cancel-pending", {}],
      ["POST", "/api/devices/pair/cancel-pending", { confirmAll: false }],
      ["POST", "/api/devices/pair/cancel-pending", { confirmAll: "true" }],
      [
        "POST",
        "/api/devices/pair/cancel-pending",
        { confirmAll: true, code: singleCode },
      ],
      ["POST", "/api/devices/pair/cancel-pending", [true]],
    ] as const) {
      const blocked = await ask(tenant, method, path, { body });
      expect([method, path, body, blocked.status]).toEqual([
        method,
        path,
        body,
        403,
      ]);
      expect(blocked.json).toEqual({
        error: CONSENT_DUE_MESSAGE,
        code: CONSENT_DUE_CODE,
      });
    }

    // Another consented user is unaffected.
    const otherMint = await ask(other, "POST", "/api/devices/pair");
    expect(otherMint.status).toBe(201);

    // Expected-user mismatches still fail closed with 409 and zero writes.
    for (const headerName of [EXPECTED_USER_HEADER, "x-expected-user-id"]) {
      const mismatchSingle = await ask(
        tenant,
        "POST",
        "/api/devices/pair/cancel",
        {
          headers: { [headerName]: other },
          body: { code: singleCode },
        },
      );
      expect(mismatchSingle.status).toBe(409);
      expect(mismatchSingle.cacheControl).toBe("no-store");
      expect(mismatchSingle.json).toMatchObject({
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });

      const mismatchBulk = await ask(
        tenant,
        "POST",
        "/api/devices/pair/cancel-pending",
        {
          headers: { [headerName]: other },
          body: { confirmAll: true },
        },
      );
      expect(mismatchBulk.status).toBe(409);
      expect(mismatchBulk.cacheControl).toBe("no-store");
      expect(mismatchBulk.json).toMatchObject({
        code: SESSION_ACCOUNT_CHANGED_CODE,
      });
    }
    expect(await store.pairCodeStatus(tenant, tenant, singleCode)).toEqual({
      state: "waiting",
    });

    // Malformed single-code cancel returns 400 and touches nothing.
    const malformed = await ask(tenant, "POST", "/api/devices/pair/cancel", {
      body: { code: "bad" },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.cacheControl).toBe("no-store");

    // Cross-user single cancel cannot revoke foreign code while consent is due.
    const crossCancel = await ask(tenant, "POST", "/api/devices/pair/cancel", {
      body: { code: foreignCode },
    });
    expect(crossCancel.status).toBe(204);
    expect(await store.pairCodeStatus(other, other, foreignCode)).toEqual({
      state: "waiting",
    });

    // Single-code cancel revokes only the named own unused code, and replay is idempotent.
    const singleCancel = await ask(tenant, "POST", "/api/devices/pair/cancel", {
      headers: { [EXPECTED_USER_HEADER]: tenant },
      body: { code: singleCode },
    });
    expect(singleCancel.status).toBe(204);
    expect(singleCancel.cacheControl).toBe("no-store");
    expect(await store.pairCodeStatus(tenant, tenant, singleCode)).toEqual({
      state: "unavailable",
    });
    const singleReplay = await ask(tenant, "POST", "/api/devices/pair/cancel", {
      body: { code: singleCode },
    });
    expect(singleReplay.status).toBe(204);
    expect(await store.pairCodeStatus(tenant, tenant, bulkOne)).toEqual({
      state: "waiting",
    });

    // Bulk cancel revokes the remaining 2 own unused live codes; replay returns 0.
    const bulkCancel = await ask(
      tenant,
      "POST",
      "/api/devices/pair/cancel-pending",
      {
        headers: { [EXPECTED_USER_HEADER]: tenant },
        body: { confirmAll: true },
      },
    );
    expect(bulkCancel.status).toBe(200);
    expect(bulkCancel.cacheControl).toBe("no-store");
    expect(bulkCancel.json).toEqual({ cancelled: 2 });
    const bulkReplay = await ask(
      tenant,
      "POST",
      "/api/devices/pair/cancel-pending",
      { body: { confirmAll: true } },
    );
    expect(bulkReplay.status).toBe(200);
    expect(bulkReplay.json).toEqual({ cancelled: 0 });
    expect((await store.pendingPairCodes(tenant, tenant)).count).toBe(0);

    // Foreign, other-minter, unattributed, used codes, and paired device stay intact.
    expect(await store.pairCodeStatus(other, other, foreignCode)).toEqual({
      state: "waiting",
    });
    expect(await store.pairCodeStatus(tenant, tenant, usedCode)).toEqual({
      state: "used",
      deviceId,
    });
    expect(await store.deviceForToken(redeemed.body.token)).toEqual(
      expect.objectContaining({ tenantId: tenant, deviceId }),
    );
    const tenantRows = await runAsTenant(tenant, () =>
      database
        .select()
        .from(devicePairCodes)
        .where(eq(devicePairCodes.tenantId, tenant)),
    );
    const byCode = new Map(tenantRows.map((row) => [row.code, row]));
    expect(byCode.get(singleCode)?.expiresAt.getTime()).toBe(0);
    expect(byCode.get(bulkOne)?.expiresAt.getTime()).toBe(0);
    expect(byCode.get(bulkTwo)?.expiresAt.getTime()).toBe(0);
    expect(byCode.get(otherMinterCode)?.expiresAt.getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect(byCode.get(unattributedCode)?.expiresAt.getTime()).toBeGreaterThan(
      Date.now(),
    );

    // After consent, normal minting, status inspection, single cancel, and bulk cancel all work.
    agreed = true;
    const afterMintOne = await ask(tenant, "POST", "/api/devices/pair");
    expect(afterMintOne.status).toBe(201);
    const codeOne = (afterMintOne.json as { code: string }).code;
    const statusOne = await ask(tenant, "POST", "/api/devices/pair/status", {
      body: { code: codeOne },
    });
    expect(statusOne.status).toBe(200);
    expect(statusOne.json).toEqual({ state: "waiting" });
    expect(
      (
        await ask(tenant, "POST", "/api/devices/pair/cancel", {
          body: { code: codeOne },
        })
      ).status,
    ).toBe(204);
    const afterMintTwo = await ask(tenant, "POST", "/api/devices/pair");
    expect(afterMintTwo.status).toBe(201);
    const afterBulk = await ask(
      tenant,
      "POST",
      "/api/devices/pair/cancel-pending",
      { body: { confirmAll: true } },
    );
    expect(afterBulk.status).toBe(200);
    expect(afterBulk.json).toEqual({ cancelled: 1 });
  } finally {
    configureConsentGate(undefined);
  }
});

afterAll(async () => {
  for (const scope of [tenant, other]) {
    await runAsTenant(scope, async () => {
      await database
        .delete(registeredDevices)
        .where(eq(registeredDevices.tenantId, scope));
      await database
        .delete(devicePairCodes)
        .where(eq(devicePairCodes.tenantId, scope));
      await database.delete(users).where(eq(users.id, scope));
    });
  }
  await database.$client.end({ timeout: 5 });
});
