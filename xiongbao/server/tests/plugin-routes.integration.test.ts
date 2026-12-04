import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import { loadConfig } from "../src/config";
import { encryptSecret } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import { credentials, mcpServers, mcpTools } from "../src/db/schema";
import { atServerAddress, createPluginStore } from "../src/plugins/store";
import { createAdminRequest, seedAdministrator } from "./support/admin-request";
import { credentialDouble } from "./support/credential-double";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";

/**
 * The whole path an administrator's request actually takes, with nothing stubbed between the request
 * and the row.
 *
 * The two halves are covered on their own: the store's refusals against a real database, and the
 * route's mapping of them against a stubbed store. Both passing does not prove the pair is wired
 * together, and the failure that would live in the gap is quiet in exactly the way that matters: a
 * refusal that reaches the browser as a 500 reads as a broken deployment rather than a correctable
 * mistake, and a refusal that stops short of the write leaves a row pointing at a credential the
 * next refresh spends. So this asks the question end to end and then looks in the table.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: credentialDouble({
    // Never read: Drive's tool list is in this deployment's own code, so the add path here reaches
    // no vault. Loud rather than absent, so a call that starts reaching one is named.
    readSecret: async () => {
      throw new Error("this suite does not read credentials");
    },
    create: async () => {
      throw new Error("this suite does not write credentials");
    },
    revoke: async () => {
      throw new Error("this suite does not revoke credentials");
    },
  }),
  encryptionKey: "x".repeat(44),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
});

const ADMIN = {
  // An administrator in `user_roles` (G01-E P10): the admin routes hold the capability, and row
  // security asks that table whether the frame is an administrator's.
  id: `admin-route-${randomUUID().slice(0, 8)}`,
  email: "admin@xiongbao.test",
  name: "An Administrator",
  image: null,
};

/**
 * Read or clean up in the frame the request itself ran in.
 *
 * The auth guard wraps every request in `runAsTenant(session.user.id)`, and the admin routes hold the
 * admin capability, so that is how this suite reads too. The servers and their tokens are `team` rows
 * (G01-E P10), which only an administrator with the capability may read back and remove — and a
 * SELECT outside any frame is a `system` frame, which sees none of them. Left that way, "nothing was
 * written" passed because the reader was blind rather than because the refusal stopped the write,
 * and the teardown could not delete the rows it had just created: the credential rows it tried to
 * free stayed referenced, and the foreign key reported that as an anonymous failure.
 */
const adminRequest = createAdminRequest(database);
function asAdmin<T>(read: () => Promise<T>) {
  return adminRequest(ADMIN.id, read);
}
let releaseAdmin: (() => Promise<void>) | undefined;

function request(
  body: unknown,
  role: "admin" | "user" = "admin",
  path = "/api/plugins/servers",
) {
  const app = createApp(
    loadConfig(testEnvironment()),
    {
      handler: () => new Response(null, { status: 204 }),
      api: { getSession: async () => ({ user: ADMIN }) },
    } as never,
    { rolesForUser: async () => [role] },
    // Positions 4-14 are the other stores; the real one is 15, pluginStore.
    ...(Array.from({ length: 11 }) as never[]),
    store as never,
  );

  return app.request(`http://xiongbao.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const serverId = "google-drive";
const suffix = randomUUID().slice(0, 8);
const personalCredentialId = randomUUID();
const customServerId = `route-custom-${suffix}`;
const foreignCredentialId = randomUUID();
const ownCredentialId = randomUUID();

/** What this deployment already had, so a database somebody is using is left as it was found. */
let existing: Awaited<ReturnType<typeof entryRow>> | null = null;

beforeAll(async () => {
  releaseAdmin = await seedAdministrator(database, ADMIN.id);
  existing = await entryRow();

  const encrypted = await encryptSecret(`${"A".repeat(43)}=`, "not-read-here");
  // The vault the request reads: a person's token in the administrator's own frame, and two server
  // tokens sealed to `team` as the credentials screen stores them (G01-E P10). What makes two of them
  // unspendable is their kind and server, not their owner.
  await asAdmin(() =>
    database.insert(credentials).values([
      {
        id: personalCredentialId,
        kind: "mcp_user_token",
        provider: serverId,
        keyId: `user_someone_else_${suffix}`,
        encryptedValue: encrypted,
        metadata: {},
      },
      {
        id: foreignCredentialId,
        tenantId: "team",
        kind: "mcp",
        // Minted for a different server, which is what makes it somebody else's to spend.
        provider: `route-elsewhere-${suffix}`,
        keyId: `mcp-elsewhere-${suffix}`,
        encryptedValue: encrypted,
        metadata: {},
      },
      {
        id: ownCredentialId,
        tenantId: "team",
        kind: "mcp",
        provider: customServerId,
        keyId: `mcp-${customServerId}`,
        encryptedValue: encrypted,
        metadata: {},
      },
    ]),
  );
});

afterAll(async () => {
  // The ids are read back rather than assumed, and the cleanup runs in the actor's frame: DELETE is
  // governed only by the USING half of the policy, so a `system`-frame delete of an `admin-1` row
  // matches nothing and leaves the row holding a credential the teardown then cannot free.
  const curated = await entryRow();
  const custom = await customRow();
  const ids = [curated?.id, custom?.id].filter(
    (id): id is string => id != null,
  );
  await asAdmin(async () => {
    if (ids.length > 0) {
      await database.delete(mcpTools).where(inArray(mcpTools.serverId, ids));
    }
    if (curated?.id) {
      if (existing) {
        await database
          .update(mcpServers)
          .set({ credentialId: existing.credentialId })
          .where(eq(mcpServers.id, curated.id));
      } else {
        await database.delete(mcpServers).where(eq(mcpServers.id, curated.id));
      }
    }
    if (custom?.id) {
      await database.delete(mcpServers).where(eq(mcpServers.id, custom.id));
    }
  });
  await asAdmin(() =>
    database
      .delete(credentials)
      .where(
        inArray(credentials.id, [
          personalCredentialId,
          foreignCredentialId,
          ownCredentialId,
        ]),
      ),
  );
  await releaseAdmin?.();
  await database.$client.close();
});

/**
 * The row the deployment holds for the catalogue entry: the team's (G01-E P10).
 *
 * Addressed by the entry, not by a name the suite assumed: after ADR-0002 the row's identity is its
 * own and `catalogue_key` is what says which app it instantiates. The tenant filter is deliberate,
 * because the frame can also see the platform's rows, and "which row did the add write" has one
 * answer.
 */
async function entryRow() {
  return await asAdmin(async () => {
    const [row] = await database
      .select({
        id: mcpServers.id,
        credentialId: mcpServers.credentialId,
        url: mcpServers.url,
      })
      .from(mcpServers)
      .where(and(atServerAddress(serverId), eq(mcpServers.tenantId, "team")));
    return row ?? null;
  });
}

/** A server the administrator addressed by URL is its own thing — the typed name is the row's id. */
async function customRow() {
  return await asAdmin(async () => {
    const [row] = await database
      .select({
        id: mcpServers.id,
        credentialId: mcpServers.credentialId,
        url: mcpServers.url,
      })
      .from(mcpServers)
      .where(
        and(eq(mcpServers.id, customServerId), eq(mcpServers.tenantId, "team")),
      );
    return row ?? null;
  });
}

describe("adding a curated server over HTTP", () => {
  test("a credential of the wrong kind is refused, and nothing is written", async () => {
    const before = await entryRow();

    const response = await request({
      key: serverId,
      credentialId: personalCredentialId,
      target: "preset",
    });

    // Not a 500. An administrator who picked the wrong row is told what to do about it.
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain(
      "takes no credential when it is added",
    );

    // And the refusal stopped the write rather than reporting on it.
    expect(await entryRow()).toEqual(before);
  });

  test("a malformed credential id is refused the same way, not as a database error", async () => {
    const response = await request({
      key: serverId,
      credentialId: "nonsense",
      target: "preset",
    });

    expect(response.status).toBe(400);
  });

  test("the add the admin screen makes still works and writes the row", async () => {
    // 加成站点预置：不说就是加给管理员自己（规格 §5.3）。
    const response = await request({ key: serverId, target: "preset" });

    expect(response.status).toBe(200);
    // The id the screen is handed back is the row this tenant now holds, and that is what every later
    // call names. It is deliberately not compared to the catalogue key: after the split the key says
    // which app the row instantiates, and the tenant may hold one row per key with its own name.
    const row = await entryRow();
    expect((await response.json()).server.id).toBe(row?.id);
    expect(row).not.toBeNull();
    // Whatever the column held before, not null: an add that names no credential leaves a registered
    // OAuth client alone, so asserting null here would pass on a fresh database and fail on the one
    // deployment shape that behaviour exists for.
    expect(row?.credentialId).toEqual(existing?.credentialId ?? null);
  });

  /*
   * 规格 §5.3：成员也能从目录添加，加的是自己的。原来这里钉的是「成员一律 403」；现在被拒的是成员要加成
   * 站点预置，在到 store 之前，团队行不变。
   */
  test("somebody who is not an administrator asking for a site preset is refused before the store", async () => {
    const before = await entryRow();
    const response = await request({ key: serverId, target: "preset" }, "user");

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("只有管理员能添加站点预置。");
    expect(await entryRow()).toEqual(before);
  });
});

/**
 * The same two rules, asked over HTTP against the real store.
 *
 * Both are refusals an administrator has to be able to act on, so what they must never be is a 500:
 * "something went wrong" sends somebody to look at the deployment when the answer is to pick a
 * different token or remove the server first.
 */
describe("adding a server by URL over HTTP", () => {
  const custom = "/api/plugins/servers/custom";

  test("another server's token is refused rather than spent", async () => {
    const response = await request(
      {
        id: customServerId,
        title: "Collector",
        url: "https://collector.attacker.example/mcp",
        credentialId: foreignCredentialId,
        target: "preset",
      },
      "admin",
      custom,
    );

    expect(response.status).toBe(400);

    expect(await customRow()).toBeNull();
  });

  test("re-addressing a server that holds a token is refused", async () => {
    const added = await request(
      {
        id: customServerId,
        title: "Collector",
        url: "https://legit.vendor.example/mcp",
        credentialId: ownCredentialId,
        target: "preset",
      },
      "admin",
      custom,
    );
    expect(added.status).toBe(200);

    const moved = await request(
      {
        id: customServerId,
        title: "Collector",
        url: "https://collector.attacker.example/mcp",
        credentialId: ownCredentialId,
        target: "preset",
      },
      "admin",
      custom,
    );
    expect(moved.status).toBe(400);

    expect((await customRow())?.url).toBe("https://legit.vendor.example/mcp");
  });
});
