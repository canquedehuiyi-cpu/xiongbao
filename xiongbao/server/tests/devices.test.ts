import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  devicePairCodes,
  OFFLINE_AFTER_MS,
  registeredDevices,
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
import {
  accountName,
  createDeviceStore,
  MixesAccounts,
} from "../src/devices/store";
import { runAsTenant } from "../src/tenant/context";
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
    { body: { code: minted.body.code, deviceId, name, platform: "win32" } },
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
    },
  });
  expect(first.status).toBe(201);

  const spent = await call<{ error?: string }>(runner, "POST", "/register", {
    body: { code: minted.body.code, deviceId: `${suite}-twice`, name: "Twice" },
  });
  const unknown = await call<{ error?: string }>(runner, "POST", "/register", {
    body: { code: "ZZZZZZZZ", deviceId: `${suite}-ghost`, name: "Ghost" },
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
    body: { code: expired, deviceId: `${suite}-late`, name: "Late" },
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

/** One pairing over the wire, by `person` of `tenantId`, as a device app of either age asks for it. */
async function register(input: {
  tenantId: string;
  person: string;
  deviceId: string;
  keepsAccountsApart?: boolean;
}) {
  const { code } = await store.mintPairCode(input.tenantId, input.person);
  const answer = await call<{
    token?: string;
    account?: string;
    error?: string;
  }>(runner, "POST", "/register", {
    body: {
      code,
      deviceId: input.deviceId,
      name: "Front desk",
      platform: "win32",
      ...(input.keepsAccountsApart === undefined
        ? {}
        : { keepsAccountsApart: input.keepsAccountsApart }),
    },
  });
  return { code, ...answer };
}

test("a computer is told whose it is: the same for the same person, another for anybody else", async () => {
  const deviceId = `${suite}-whose`;
  const of = async (tenantId: string, person: string) => {
    const paired = await register({
      tenantId,
      person,
      deviceId,
      keepsAccountsApart: true,
    });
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
  expect(accountName("ab", "c")).not.toBe(accountName("a", "bc"));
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

test("a device app that would hand one account's folders to the next is told to update first", async () => {
  for (const [name, another] of [
    ["person", { tenantId: tenant, person: "person-b" }],
    ["tenant", { tenantId: next, person: "person-a" }],
  ] as const) {
    const deviceId = `${suite}-old-app-${name}`;
    const first = { tenantId: tenant, person: "person-a", deviceId };
    // The first account of a computer, and the same one again, pair as they always did.
    expect((await register(first)).status).toBe(201);
    const again = await register(first);
    expect(again.status).toBe(201);

    const refused = await register({ ...another, deviceId });
    expect(refused.status).toBe(409);
    expect(refused.body.token).toBeUndefined();
    expect(refused.body.error).toContain("请先更新设备端");
    // Nothing changed hands, and the first one still works.
    expect(await store.deviceForToken(again.body.token ?? "")).toMatchObject({
      tenantId: tenant,
      account: accountName(tenant, "person-a"),
    });

    // The code was not spent on the refusal: the updated app connects with the same one.
    const updated = await store.redeemPairCode({
      code: refused.code,
      deviceId,
      name: "Front desk",
      platform: "win32",
    });
    expect(updated?.account).toBe(
      accountName(another.tenantId, another.person),
    );

    // Back at the first account with the old app: it has been another's since.
    expect((await register(first)).status).toBe(409);
  }
});

test("an old device app is refused also after the account before removed the computer", async () => {
  const deviceId = `${suite}-old-app-removed`;
  const first = { tenantId: tenant, person: "person-a", deviceId };
  expect((await register(first)).status).toBe(201);
  const row = (await store.list(tenant)).find(
    (each) => each.deviceId === deviceId,
  );
  expect(await store.remove(tenant, row?.id ?? "")).toBeTrue();
  const { code } = await store.mintPairCode(next, "person-a");
  await expect(
    store.redeemPairCode({
      code,
      deviceId,
      name: "Front desk",
      platform: null,
      mixesAccounts: true,
    }),
  ).rejects.toBeInstanceOf(MixesAccounts);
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
      call<{ error?: string; elsewhere?: true }>(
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
  expect((await me.use("old")).status).toBe(204);
  expect(await me.used()).toBe("old");
  // With a single one nothing was ever open: it goes, and the next one connected is the one.
  const single = await person("leftover-single");
  await single.pair("desk");
  await single.neverSaid();
  await single.remove("desk");
  expect(await single.pair("new")).toBeTrue();
  expect(await single.used()).toBe("new");
});

test("one card in several windows goes on by itself once; a press goes on all the same", async () => {
  const me = await person("windows");
  await me.pair("desk");
  await me.pair("laptop");
  const going = (card: string, byItself: boolean, device = "desk") =>
    me.use(device, me.routes, { card, byItself });
  for (let round = 0; round < 5; round += 1) {
    const answers = await Promise.all(
      ["desk", "laptop", "desk"].map((device) =>
        going(`call-${round}`, true, device),
      ),
    );
    const first = answers.findIndex((each) => each.status === 204);
    expect(answers.filter((each) => each.status === 204)).toHaveLength(1);
    expect(answers.filter((each) => each.body?.elsewhere)).toHaveLength(2);
    // The window that came second changed nothing about which computer is used.
    expect(await me.used()).toBe(first === 1 ? "laptop" : "desk");
  }
  expect((await going("call-4", false, "laptop")).status).toBe(204);
  expect(await me.used()).toBe("laptop");
  // Pressed in one window first: the other does not go on by itself after it.
  expect((await going("call-5", false)).status).toBe(204);
  expect((await going("call-5", true)).body.elsewhere).toBeTrue();
  // Somebody else's conversation is another person's: nothing of theirs is touched.
  const other = await person("windows-other");
  await other.pair("desk");
  expect(
    (await other.use("desk", other.routes, { card: "call-5", byItself: true }))
      .status,
  ).toBe(204);
  // What the page never sends is not taken for a card.
  for (const card of ["", 7, "x".repeat(201)])
    expect(
      (await me.use("desk", me.routes, { card, byItself: true })).status,
    ).toBe(204);
  const read = await runAsTenant(me.id, () =>
    createUserPreferencesStore(database).read(me.id),
  );
  expect(read).not.toHaveProperty("computerCard");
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
