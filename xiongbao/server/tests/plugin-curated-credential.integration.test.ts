import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { encryptSecret } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import { credentials, mcpServers, mcpTools } from "../src/db/schema";
import { CATALOGUE, serverCredentialKind } from "../src/plugins/catalogue";
import {
  CustomServerRefusedError,
  createPluginStore,
} from "../src/plugins/store";
import { createAdminRequest, seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { credentialDouble } from "./support/credential-double";

/**
 * Which credential a curated server is allowed to be pointed at.
 *
 * `addCustomServer` was given this rule and `addServer`, one function above it, was not: it takes the
 * same `credentialId` from the same administrator's request and stored it unread. The two paths are
 * a pair, and a guard on one of them is a guard on the path somebody happened to look at.
 *
 * What is reachable today is narrower than the custom case and worth stating rather than dressing
 * up. `mcp_servers.credential_id` is a real foreign key, so an id naming nothing is refused by the
 * database, and the one entry in the catalogue is `user-oauth`, whose client is registered through
 * `registerOAuthClient` and sent to a pinned vendor address. What is left is a credential of the
 * wrong kind being accepted and spent, a malformed id arriving as a database error where a refusal
 * belongs, and the whole hole reopening the moment a deployment re-adds a `deployment-bearer` vendor,
 * which the catalogue's own comment invites.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);

/**
 * The administrator adding the server. The plugin routes run the store in the request's frame,
 * `runAsTenant(actor.id)`, holding the admin capability (G01-E P10): the server and its token are
 * `team` rows, which only an administrator with the capability writes, reads back and removes. So
 * every step here is such a request, by a person `user_roles` names as an administrator.
 */
const ADMIN = `curated-admin-${randomUUID().slice(0, 8)}`;
const adminRequest = createAdminRequest(database);
function asAdmin<T>(work: () => Promise<T>) {
  return adminRequest(ADMIN, work);
}
let releaseAdmin: (() => Promise<void>) | undefined;

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: credentialDouble({
    readSecret: async () => null,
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

/** The catalogue key under test. Real, because which credential it takes is a property of the entry. */
const serverId = "google-drive";
const suffix = randomUUID().slice(0, 8);
const deploymentCredentialId = randomUUID();
const personalCredentialId = randomUUID();
const oauthClientCredentialId = randomUUID();

/**
 * Whether this deployment already had the server, and what it pointed at.
 *
 * The id is a real catalogue key rather than a suite-scoped one, so on a database somebody is using
 * it is their configured server. It is removed only when this suite is what created it, and left
 * pointing where it pointed before when it is not.
 */
let existing: { credentialId: string | null } | null = null;

/**
 * This suite's row, addressed by which catalogue entry it is.
 *
 * Not by `id`: ticket 028 split the two, and since then `id` is the row's own per-workspace name while
 * `google-drive` names the entry. A predicate on `id` here quietly matches nothing, and an assertion
 * that the returned id equals the key would re-assert the pre-split identity — the wrong reason to go
 * green, which is what the ticket warns about by name.
 */
const entryRow = () => eq(mcpServers.catalogueKey, serverId);

beforeAll(async () => {
  releaseAdmin = await seedAdministrator(database, ADMIN);
  const [row] = await asAdmin(() =>
    database
      .select({ credentialId: mcpServers.credentialId })
      .from(mcpServers)
      .where(entryRow()),
  );
  existing = row ?? null;

  const encrypted = await encryptSecret(`${"A".repeat(43)}=`, "not-read-here");
  await asAdmin(() =>
    database.insert(credentials).values([
      /*
       * The deployment token and the OAuth client are a team server's secrets, sealed to `team`
       * (G01-E P10, Q3). The person's token is that person's, whoever's vault it sits in here.
       */
      {
        id: deploymentCredentialId,
        tenantId: "team",
        kind: "mcp",
        provider: serverId,
        keyId: `mcp-${serverId}-${suffix}`,
        encryptedValue: encrypted,
        metadata: {},
      },
      {
        id: oauthClientCredentialId,
        tenantId: "team",
        kind: "mcp_oauth_client",
        provider: serverId,
        keyId: `oauth-client-${serverId}-${suffix}`,
        encryptedValue: encrypted,
        metadata: {},
      },
      {
        id: personalCredentialId,
        kind: "mcp_user_token",
        provider: serverId,
        // For a user token the key is the person, which is what makes one pickable by name from the
        // administrator's own credential list.
        keyId: `user_someone_else_${suffix}`,
        encryptedValue: encrypted,
        metadata: {},
      },
    ]),
  );
});

afterAll(async () => {
  const before = existing;
  if (before) {
    await asAdmin(() =>
      database
        .update(mcpServers)
        .set({ credentialId: before.credentialId })
        .where(entryRow()),
    );
  } else {
    await asAdmin(() =>
      database
        .delete(mcpTools)
        .where(
          inArray(
            mcpTools.serverId,
            database
              .select({ id: mcpServers.id })
              .from(mcpServers)
              .where(entryRow()),
          ),
        ),
    );
    await asAdmin(() => database.delete(mcpServers).where(entryRow()));
  }
  await asAdmin(() =>
    database
      .delete(credentials)
      .where(
        inArray(credentials.id, [
          deploymentCredentialId,
          oauthClientCredentialId,
          personalCredentialId,
        ]),
      ),
  );
  await releaseAdmin?.();
  await database.$client.close();
});

describe("a curated server may only be pointed at its own kind of credential", () => {
  test("somebody else's connector token is refused, and nothing is written", async () => {
    await expect(
      asAdmin(() =>
        store.addServer({
          key: serverId,
          credentialId: personalCredentialId,
          by: "admin@example.com",
        }),
      ),
    ).rejects.toBeInstanceOf(CustomServerRefusedError);

    // The refusal has to stop the write, not merely report on it: a row here is a pointer the next
    // refresh dereferences.
    const rows = await asAdmin(() =>
      database.select({ id: mcpServers.id }).from(mcpServers).where(entryRow()),
    );
    expect(rows).toHaveLength(existing ? 1 : 0);
  });

  test("a deployment token is refused for a vendor reached as the person asking", async () => {
    // The right kind for a shared-token server and the wrong thing entirely for this one. Drive is
    // answered with each person's own grant, and the deployment's OAuth client is registered through
    // its own call, so there is no credential for this path to be given at all.
    await expect(
      asAdmin(() =>
        store.addServer({
          key: serverId,
          credentialId: deploymentCredentialId,
          by: "admin@example.com",
        }),
      ),
    ).rejects.toBeInstanceOf(CustomServerRefusedError);
  });

  test("a malformed credential id is a refusal rather than a database error", async () => {
    // `credentials.id` is a uuid column, so a value that is not one makes the query itself fail and
    // the administrator gets a 500 where a refusal belongs. The same was true of the custom path
    // before its shape check, and it is the reason that check reads the shape before the lookup.
    const refused = asAdmin(() =>
      store.addServer({
        key: serverId,
        credentialId: "not-a-uuid",
        by: "admin@example.com",
      }),
    ).catch((error: Error) => error);
    expect(await refused).toBeInstanceOf(CustomServerRefusedError);
  });

  test("adding it again leaves the registered OAuth client where it was", async () => {
    /*
     * `registerOAuthClient` keeps the client it minted in this column, and adding the server again
     * to change an instance host says nothing about that client. Clearing it orphaned a credential
     * row that nothing revokes and told everybody who had connected that the deployment has no
     * client registered, and there is no way to hand it back through this call now that a
     * `user-oauth` entry refuses a credential id.
     */
    await asAdmin(() =>
      store.addServer({ key: serverId, by: "admin@example.com" }),
    );
    await asAdmin(() =>
      database
        .update(mcpServers)
        .set({ credentialId: oauthClientCredentialId })
        .where(entryRow()),
    );

    await asAdmin(() =>
      store.addServer({ key: serverId, by: "admin@example.com" }),
    );

    const [row] = await asAdmin(() =>
      database
        .select({ credentialId: mcpServers.credentialId })
        .from(mcpServers)
        .where(entryRow()),
    );
    expect(row?.credentialId).toBe(oauthClientCredentialId);

    // Put it back, so the case below reads the column this suite left rather than this one.
    await asAdmin(() =>
      database.update(mcpServers).set({ credentialId: null }).where(entryRow()),
    );
  });

  test("adding the server without a credential still works", async () => {
    // The case that must keep passing, so the refusals above are a rule and not a wall. This is also
    // how the admin screen adds this vendor: it sends no credential and registers the OAuth client
    // afterwards.
    const added = await asAdmin(() =>
      store.addServer({
        key: serverId,
        by: "admin@example.com",
      }),
    );

    // The record the call handed back IS the row in the library, under the name the library gave it.
    // Asserting the id equalled the catalogue key would have re-asserted the pre-split identity,
    // which is how a wrong implementation still reads green here.
    const [row] = await asAdmin(() =>
      database
        .select({ id: mcpServers.id, credentialId: mcpServers.credentialId })
        .from(mcpServers)
        .where(entryRow()),
    );
    expect(added.id).toBe(row?.id);
    expect(row?.credentialId).toBeNull();
  });
});

/**
 * Every entry the catalogue actually holds, asked the same question.
 *
 * The shared-token branch cannot be reached today: the catalogue is frozen in code and its one entry
 * is reached as the person asking. Rather than add a seam to this store so a test can invent an
 * entry, the check is written over whatever the catalogue contains, so the branch starts being
 * exercised the moment somebody re-adds one of the vendors that were taken out. That is the review
 * where it matters, and this is the test that will be sitting there when it happens.
 */
describe("every curated entry is asked which credential it takes", () => {
  test("the catalogue's own entries decide it, whatever they are", async () => {
    expect(CATALOGUE.length).toBeGreaterThan(0);

    for (const entry of CATALOGUE) {
      const kind = serverCredentialKind(entry);

      if (kind === null) {
        // Takes none from the caller, so any id is refused, including one of the right kind.
        await expect(
          asAdmin(() =>
            store.addServer({
              key: entry.key,
              credentialId: deploymentCredentialId,
              by: "admin@example.com",
            }),
          ),
        ).rejects.toBeInstanceOf(CustomServerRefusedError);
        continue;
      }

      // A shared-token entry takes the deployment's token for that server and nothing else. The
      // fixture credential belongs to a different server, so it is refused on ownership, which is
      // the branch a wrong pointer would take.
      await expect(
        asAdmin(() =>
          store.addServer({
            key: entry.key,
            credentialId: deploymentCredentialId,
            by: "admin@example.com",
          }),
        ),
      ).rejects.toBeInstanceOf(CustomServerRefusedError);
    }
  });
});
