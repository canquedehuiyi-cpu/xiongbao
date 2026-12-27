import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, like, sql } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import {
  reconcileDirectoryState,
  withDirectoryChanges,
} from "../src/auth/scim";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  auditEvents,
  channelMemberships,
  channels,
  revokedAccess,
  scimIdentityTombstones,
  sessions,
  users,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { suspendTenant } from "../src/platform/store";
import { isAccessRevoked } from "../src/tenant/access";
import { lockAccess } from "../src/tenant/access-lock";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";
import {
  clearWaitingWork,
  readWork,
  seedWaitingWork,
} from "./support/waiting-work";

/*
 * The deny list is keyed on the address, and a directory can change somebody's address. Whoever is
 * shut out has to stay shut out under the new one, in whatever order the directory says the two
 * things, and lifting it must not leave the old address refused for good. Through Better Auth's own
 * SCIM handler on a real PostgreSQL, because what went wrong here was which connection was asked.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const people = createPeopleStore(database, []);
const suite = `scimaddr${randomUUID().slice(0, 8)}`;
const token = `scim-${suite}`;
const admin = `${suite}-admin`;
let auth: ReturnType<typeof createAuth>;
let releaseRoleWriter: (() => Promise<void>) | undefined;
let previousToken: string | undefined;

const asPlatform = <T>(work: () => T): T => runAsTenant("platform", work);

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  previousToken = process.env.SCIM_BEARER_TOKEN;
  process.env.SCIM_BEARER_TOKEN = token;
  auth = createAuth(
    {
      auth: {
        baseUrl: "http://127.0.0.1:3000",
        secret: "x".repeat(40),
        trustedOrigins: [],
        initialAdminEmails: [],
        allowedEmailDomains: [],
        google: { clientId: "id", clientSecret: "secret" },
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    // As index.ts wires it.
    (email) => people.isRevoked(email),
    auditStore,
  );
});

afterAll(async () => {
  if (previousToken === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = previousToken;
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`));
    await database.delete(channels).where(like(channels.id, `${suite}%`));
    await database
      .delete(scimIdentityTombstones)
      .where(like(scimIdentityTombstones.externalId, `${suite}%`));
    await database.delete(users).where(like(users.email, `%${suite}%`));
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

// The Better Auth handler runs as the identity layer (`platform`), as app.ts mounts it.
const scim = (method: string, path: string, body?: unknown) =>
  asPlatform(() =>
    auth.handler(
      new Request(`http://127.0.0.1:3000/api/auth/scim/v2${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/scim+json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    ),
  );

const address = (name: string) => `${name}.${suite}@acme.test`;

const resource = (email: string, externalId: string, active: boolean) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
  userName: email,
  externalId,
  name: { givenName: "Scim", familyName: "Person" },
  emails: [{ value: email, primary: true, type: "work" }],
  active,
});

/** What a directory sends when it changes the address, the state, or both at once. */
const patch = (change: { email?: string; active?: boolean }) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  Operations: [
    ...(change.email
      ? [
          {
            op: "replace",
            value: {
              userName: change.email,
              emails: [{ value: change.email, primary: true, type: "work" }],
            },
          },
        ]
      : []),
    ...(change.active === undefined
      ? []
      : [{ op: "replace", path: "active", value: change.active }]),
  ],
});

/** Somebody the directory provisioned, and their three answers: address, deny list, sign-in. */
async function provision(name: string, active = true) {
  const externalId = `${suite}-${name}`;
  const created = await scim(
    "POST",
    "/Users",
    resource(address(name), externalId, active),
  );
  const body = (await created.json()) as { id: string };
  expect(created.status, JSON.stringify(body)).toBe(201);
  const [row] = await asPlatform(() =>
    database
      .select()
      .from(users)
      .where(eq(users.email, address(name))),
  );
  if (!row) throw new Error("not provisioned");
  const userId = row.id;

  const change = async (path: string, method: string, sent?: unknown) => {
    const answer = await scim(method, path, sent);
    expect(answer.status, await answer.clone().text()).toBeLessThan(300);
  };
  return {
    userId,
    externalId,
    patch: (next: { email?: string; active?: boolean }) =>
      change(`/Users/${body.id}`, "PATCH", patch(next)),
    put: (email: string, state: boolean) =>
      change(`/Users/${body.id}`, "PUT", resource(email, externalId, state)),
    remove: () => change(`/Users/${body.id}`, "DELETE"),
    email: async () => {
      const [now] = await asPlatform(() =>
        database
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId)),
      );
      return now?.email;
    },
    revoked: () => isAccessRevoked(database, userId),
    /** Better Auth's own way to a session, every sign-in's last step, hooks included. */
    signIn: () =>
      asPlatform(async () => {
        const context = await auth.$context;
        return context.internalAdapter.createSession(userId).then(
          () => "in" as const,
          () => "refused" as const,
        );
      }),
    sessions: () =>
      asPlatform(() =>
        database
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.userId, userId)),
      ),
  };
}

/** The deny-list rows about these addresses: address and who wrote it. */
async function denied(...names: string[]) {
  const rows = await asPlatform(() =>
    database
      .select({ email: revokedAccess.email, by: revokedAccess.revokedBy })
      .from(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`)),
  );
  const asked = names.map(address);
  return Object.fromEntries(
    rows
      .filter((row) => asked.includes(row.email))
      .map((row) => [row.email.split(".")[0], row.by]),
  );
}

async function trail(userId: string, eventType: string) {
  const rows = await runAsTenant(userId, () =>
    database
      .select({ type: auditEvents.eventType, payload: auditEvents.payload })
      .from(auditEvents)
      .where(eq(auditEvents.targetId, userId)),
  );
  return rows.filter((row) => row.type === eventType);
}

/** A group shared by these people, who joined in this order; the first started it. */
async function sharedGroup(...memberIds: string[]) {
  const channelId = `${suite}-${randomUUID()}`;
  await asPlatform(async () => {
    await database.execute(
      sql`insert into channels (id, name, description, tenant_id, created_by) values (${channelId}, 'Shared', '', 'team', ${memberIds[0]})`,
    );
    for (const userId of memberIds)
      await database.execute(
        sql`insert into channel_memberships (channel_id, user_id, tenant_id) values (${channelId}, ${userId}, 'team')`,
      );
  });
  return channelId;
}

async function groupOf(channelId: string) {
  const members = await asPlatform(() =>
    database
      .select({ userId: channelMemberships.userId })
      .from(channelMemberships)
      .where(eq(channelMemberships.channelId, channelId)),
  );
  const [row] = (await asPlatform(() =>
    database.execute(
      sql`select created_by from channels where id = ${channelId}`,
    ),
  )) as unknown as { created_by: string }[];
  return {
    owner: row?.created_by,
    members: members.map((member) => member.userId),
  };
}

/** The deferred half has run once its trail row is there. */
async function eventually<T>(read: () => Promise<T[]>): Promise<T[]> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const rows = await read();
    if (rows.length > 0 || Date.now() > deadline) return rows;
    await Bun.sleep(20);
  }
}

describe("deactivated and renamed in one update", () => {
  test("PATCH: shut out under the new address, and the old one is free", async () => {
    const who = await provision("patch-old");
    expect(await who.signIn()).toBe("in");

    await who.patch({ email: address("patch-new"), active: false });

    expect(await who.email()).toBe(address("patch-new"));
    expect(await who.revoked()).toBe(true);
    expect(await who.signIn()).toBe("refused");
    expect(await who.sessions()).toEqual([]);
    expect(await denied("patch-old", "patch-new")).toEqual({
      "patch-new": "scim:directory",
    });
    const [row] = await eventually(() =>
      trail(who.userId, "person.deprovisioned"),
    );
    expect(row?.payload).toMatchObject({ email: address("patch-new") });
  });

  test("PUT: the same", async () => {
    const who = await provision("put-old");
    expect(await who.signIn()).toBe("in");

    await who.put(address("put-new"), false);

    expect(await who.email()).toBe(address("put-new"));
    expect(await who.revoked()).toBe(true);
    expect(await who.signIn()).toBe("refused");
    expect(await who.sessions()).toEqual([]);
    expect(await denied("put-old", "put-new")).toEqual({
      "put-new": "scim:directory",
    });
  });

  test("their shared groups are handed over, as by any other deactivation", async () => {
    const who = await provision("group-old");
    const heir = await provision("group-heir");
    const channelId = await sharedGroup(who.userId, heir.userId);

    await who.patch({ email: address("group-new"), active: false });

    expect(await groupOf(channelId)).toEqual({
      owner: heir.userId,
      members: [heir.userId],
    });
  });

  test("of two who leave together, neither inherits the other's group", async () => {
    // The outcome of a race: one round proves little, and a round takes no time.
    for (const round of ["one", "two", "three", "four", "five", "six"]) {
      const first = await provision(`first-${round}`);
      const second = await provision(`second-${round}`);
      const stays = await provision(`stays-${round}`);
      const channelId = await sharedGroup(
        first.userId,
        second.userId,
        stays.userId,
      );

      await Promise.all(
        [first, second].map((who, at) =>
          who.patch({ email: address(`left-${round}-${at}`), active: false }),
        ),
      );

      expect(await groupOf(channelId)).toEqual({
        owner: stays.userId,
        members: [stays.userId],
      });
    }
  });
});

describe("reactivated and renamed in one update", () => {
  test("PATCH: let back in, and neither address stays refused", async () => {
    const who = await provision("back-old");
    await who.patch({ active: false });
    expect(await who.revoked()).toBe(true);

    await who.patch({ email: address("back-new"), active: true });

    expect(await who.email()).toBe(address("back-new"));
    expect(await who.revoked()).toBe(false);
    expect(await who.signIn()).toBe("in");
    expect(await denied("back-old", "back-new")).toEqual({});
    expect(
      await eventually(() => trail(who.userId, "person.reprovisioned")),
    ).toHaveLength(1);
  });

  test("deleted in the directory, then provisioned again under a new address", async () => {
    const who = await provision("again-old");
    await who.remove();
    expect(await who.revoked()).toBe(true);

    const again = await scim(
      "POST",
      "/Users",
      resource(address("again-new"), who.externalId, true),
    );

    expect(again.status, await again.clone().text()).toBe(201);
    expect(await who.email()).toBe(address("again-new"));
    expect(await who.revoked()).toBe(false);
    expect(await denied("again-old", "again-new")).toEqual({});
  });
});

test("given an address somebody else left refused, a person who works here is not taken for one who comes back", async () => {
  const who = await provision("heir-old");
  expect(await who.signIn()).toBe("in");
  await seedWaitingWork(database, who.userId);
  const before = await readWork(database, who.userId);
  // As 0.2.28 left it, when it was told of a new address and a deactivation at once.
  await asPlatform(() =>
    database.insert(revokedAccess).values({
      email: address("heir-new"),
      revokedBy: "scim:directory",
    }),
  );

  await who.patch({ email: address("heir-new") });

  expect(await who.revoked()).toBe(false);
  expect(await denied("heir-new")).toEqual({});
  // Not one of the marks of a return: signed out, and what was waiting ended.
  expect(await who.sessions()).toHaveLength(1);
  expect(await readWork(database, who.userId)).toEqual(before);
  expect(await trail(who.userId, "person.reprovisioned")).toEqual([]);
  await clearWaitingWork(database, who.userId);
}, 30_000);

test("an administrator lets them back in just as the directory changes their address: neither waits for the other", async () => {
  const who = await provision("both-old");
  await suspendTenant(database, who.userId, { id: "boss" });
  let renamed: Promise<void> | undefined;
  // What a return does (`letBackIn`): this lock, then the ban, then rows that belong to the person's own.
  await asPlatform(() =>
    database.transaction(async (tx) => {
      await lockAccess(tx, who.userId);
      await tx
        .select({ email: revokedAccess.email })
        .from(revokedAccess)
        .where(eq(revokedAccess.email, address("both-old")))
        .for("update");
      renamed = who.patch({ email: address("both-new") });
      renamed.catch(() => {});
      for (let waits = 0; waits === 0; ) {
        await Bun.sleep(20);
        const [row] = (await tx.execute(
          sql`select count(*)::int as waits from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
        )) as unknown as { waits: number }[];
        waits = row?.waits ?? 0;
      }
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, who.userId))
        .for("key share");
    }),
  );
  await renamed;
  expect(await who.email()).toBe(address("both-new"));
  expect(await who.revoked()).toBe(true);
}, 30_000);

describe("renamed while shut out", () => {
  test("a deactivated person stays out, and reactivating them later lifts it", async () => {
    const who = await provision("later-old");
    await who.patch({ active: false });

    await who.patch({ email: address("later-new") });

    expect(await who.revoked()).toBe(true);
    expect(await who.signIn()).toBe("refused");
    expect(await denied("later-old", "later-new")).toEqual({
      "later-new": "scim:directory",
    });

    await who.patch({ active: true });
    expect(await who.revoked()).toBe(false);
    expect(await denied("later-old", "later-new")).toEqual({});
  });

  test("the new address is on the list already: an administrator's entry is the one kept", async () => {
    const directory = "scim:directory";
    for (const [held, already, kept] of [
      [directory, directory, directory],
      [directory, admin, admin],
      [admin, directory, admin],
      [admin, admin, admin],
    ] as const) {
      const from = `held-${randomUUID().slice(0, 8)}`;
      const to = `already-${randomUUID().slice(0, 8)}`;
      const who = await provision(from);
      await asPlatform(() =>
        database.insert(revokedAccess).values([
          { email: address(from), revokedBy: held },
          { email: address(to), revokedBy: already },
        ]),
      );

      await who.patch({ email: address(to), active: false });

      expect(await denied(from, to)).toEqual({ [to]: kept });
    }
  });

  test("an administrator's removal goes along, and only an administrator lifts it", async () => {
    const who = await provision("admin-old");
    await asPlatform(() => people.revoke(who.userId, admin));

    // The directory still has them active, and renames them.
    await who.patch({ email: address("admin-new") });
    expect(await who.revoked()).toBe(true);
    expect(await who.signIn()).toBe("refused");
    expect(await denied("admin-old", "admin-new")).toEqual({
      "admin-new": admin,
    });

    await who.patch({ email: address("admin-next"), active: false });
    await who.patch({ email: address("admin-last"), active: true });
    expect(await who.revoked()).toBe(true);
    expect(
      await denied("admin-old", "admin-new", "admin-next", "admin-last"),
    ).toEqual({ "admin-last": admin });

    await asPlatform(() => people.restore(who.userId));
    expect(await who.revoked()).toBe(false);
    expect(await who.signIn()).toBe("in");
  });
});

test("several people deactivated at the same moment do not run the pool dry", async () => {
  // More at once than this pool has connections, and each change asks a second one along the way.
  const leaving = [];
  for (const name of ["bulk-one", "bulk-two", "bulk-three", "bulk-four"])
    leaving.push({ name, who: await provision(name) });

  await Promise.all(
    leaving.map(({ name, who }) =>
      who.patch({ email: address(`${name}-new`), active: false }),
    ),
  );

  for (const { who } of leaving) expect(await who.revoked()).toBe(true);
});

test("a rename does not wait for the sign-ins that are waiting for it", async () => {
  // A new address locks the person's row, and every session being written for them waits for it with a
  // connection in hand. There are more of them here than this pool has connections.
  for (const name of ["busy-one", "busy-two", "busy-three"]) {
    const who = await provision(name);
    const arriving = Array.from({ length: 8 }, async (_, turn) => {
      await Bun.sleep(turn * 1.5);
      return who.signIn();
    });

    await who.patch({ email: address(`${name}-new`) });

    expect(await Promise.all(arriving)).toEqual(Array(8).fill("in"));
    expect(await who.email()).toBe(address(`${name}-new`));
  }
});

test("no sign-in slips past a ban that is moving to a new address", async () => {
  // Each asks for the address, then whether it is denied, and the change may land between the two.
  const arriving = (who: Awaited<ReturnType<typeof provision>>) =>
    Array.from({ length: 10 }, async (_, turn) => {
      await Bun.sleep(turn * 1.5);
      return who.signIn();
    });
  for (const name of ["slip-one", "slip-two", "slip-three", "slip-four"]) {
    const leaving = await provision(name);
    const removed = await provision(`${name}-removed`);
    await asPlatform(() => people.revoke(removed.userId, admin));

    const late = arriving(leaving);
    await leaving.patch({ email: address(`${name}-new`), active: false });
    await Promise.all(late);
    const refused = arriving(removed);
    await removed.patch({ email: address(`${name}-removed-new`) });

    expect(await Promise.all(refused)).toEqual(Array(10).fill("refused"));
    expect(await removed.sessions()).toEqual([]);
    expect(
      await eventually(() => trail(leaving.userId, "person.deprovisioned")),
    ).toHaveLength(1);
    expect(await leaving.sessions()).toEqual([]);
  }
});

test("somebody provisioned as inactive is shut out until the directory activates them", async () => {
  const who = await provision("starts-inactive", false);
  expect(await who.revoked()).toBe(true);
  expect(await who.signIn()).toBe("refused");

  await who.patch({ active: true });
  expect(await who.revoked()).toBe(false);
  expect(await who.signIn()).toBe("in");
});

describe("the deny list and the directory's change stand or fall together", () => {
  const deps = { database, auditStore, initialAdminEmails: [] };
  const changing = withDirectoryChanges(database);

  test("a change that is rolled back denies nobody and stops nothing", async () => {
    const who = await provision("undone");
    expect(await who.signIn()).toBe("in");

    const failed = asPlatform(() =>
      changing.transaction(async (transaction) => {
        await transaction
          .update(users)
          .set({ email: address("undone-new") })
          .where(eq(users.id, who.userId));
        await reconcileDirectoryState(deps, {
          userId: who.userId,
          active: false,
        });
        throw new Error("undone");
      }),
    );

    expect(await failed.catch((error) => String(error))).toContain("undone");
    // Longer than the deferred half needs once it is let go.
    await Bun.sleep(200);
    expect(await who.email()).toBe(address("undone"));
    expect(await who.revoked()).toBe(false);
    expect(await denied("undone", "undone-new")).toEqual({});
    expect(await who.sessions()).toHaveLength(1);
    expect(await trail(who.userId, "person.deprovisioned")).toEqual([]);
  });

  test("a reactivation that is rolled back lifts nothing and is not on the trail", async () => {
    const who = await provision("still-out");
    await who.patch({ active: false });

    const failed = asPlatform(() =>
      changing.transaction(async () => {
        await reconcileDirectoryState(deps, {
          userId: who.userId,
          active: true,
        });
        throw new Error("undone");
      }),
    );

    expect(await failed.catch((error) => String(error))).toContain("undone");
    await Bun.sleep(200);
    expect(await who.revoked()).toBe(true);
    expect(await trail(who.userId, "person.reprovisioned")).toEqual([]);
  });

  test("a sign-in let through just before the commit does not outlive it", async () => {
    const who = await provision("racing");

    await asPlatform(() =>
      changing.transaction(async () => {
        await reconcileDirectoryState(deps, {
          userId: who.userId,
          active: false,
        });
        // Another connection, which cannot see the deny-list row yet.
        expect(await who.signIn()).toBe("in");
      }),
    );

    expect(
      await eventually(() => trail(who.userId, "person.deprovisioned")),
    ).toHaveLength(1);
    expect(await who.sessions()).toEqual([]);
    expect(await who.signIn()).toBe("refused");
  });
});

describe("the changes take turns", () => {
  test("one the database never answers holds the others up for a while, not for good", async () => {
    const changing = withDirectoryChanges(database, 300);
    const answer = Promise.withResolvers<void>();
    const silent = asPlatform(() => changing.transaction(() => answer.promise));
    const next = asPlatform(() =>
      changing.transaction(async (transaction) => {
        await transaction.select({ id: users.id }).from(users).limit(1);
        return "through";
      }),
    );
    try {
      expect(
        await Promise.race([
          next,
          Bun.sleep(3_000).then(() => "still waiting"),
        ]),
      ).toBe("through");
    } finally {
      answer.resolve();
      await Promise.all([silent, next]);
    }
  });

  test("a line longer than that is still one at a time, as long as each is answered", async () => {
    const changing = withDirectoryChanges(database, 1_000);
    let open = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        asPlatform(() =>
          changing.transaction(async () => {
            open += 1;
            most = Math.max(most, open);
            await Bun.sleep(300);
            open -= 1;
          }),
        ),
      ),
    );
    expect(most).toBe(1);
  });
});
