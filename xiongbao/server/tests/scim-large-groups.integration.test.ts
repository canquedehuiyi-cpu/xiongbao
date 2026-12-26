import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { like, sql } from "drizzle-orm";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { scimGroups, scimIdentityTombstones, users } from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * Better Auth reads a hundred rows when a query names no limit, and the SCIM plugin names none where it
 * reads a group's members and people's memberships. So the hundred and first was nobody: a group of more
 * was refused, and people quietly lost groups, or kept a deleted one. Through the plugin's own handler on
 * a real PostgreSQL, because the limit is applied between the two.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = `scimgroups${randomUUID().slice(0, 8)}`;
const token = `scim-${suite}`;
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
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
  );
});

afterAll(async () => {
  if (previousToken === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = previousToken;
  await asPlatform(async () => {
    await database
      .delete(scimIdentityTombstones)
      .where(like(scimIdentityTombstones.externalId, `${suite}%`));
    await database
      .delete(scimGroups)
      .where(like(scimGroups.displayName, `${suite}%`));
    await database.delete(users).where(like(users.email, `%${suite}%`));
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

const scim = async (method: string, path: string, body?: unknown) => {
  const response = await asPlatform(() =>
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
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
};

/** Somebody the directory creates: the id it knows them by. */
const provision = async (name: string): Promise<string> => {
  const email = `${name}.${suite}@acme.test`;
  const created = await scim("POST", "/Users", {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
    userName: email,
    externalId: `${suite}-${name}`,
    name: { givenName: "Scim", familyName: name },
    emails: [{ value: email, primary: true, type: "work" }],
    active: true,
  });
  expect(created.status).toBe(201);
  return created.json.id;
};

const group = (name: string, ids: readonly string[]) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
  displayName: `${suite}-${name}`,
  members: ids.map((value) => ({ value })),
});

/** How many people have a group of this name, as capabilities and channels read it. */
const having = async (name: string): Promise<number> =>
  asPlatform(() =>
    database.$count(users, sql`${`${suite}-${name}`} = any(${users.groups})`),
  );

/** A hundred and five people the directory created, some at a time so that no one hook takes long. */
const everybody: string[] = [];
for (const part of ["a", "b", "c"])
  beforeAll(async () => {
    for (let n = 0; n < 35; n += 1)
      everybody.push(await provision(`${part}${n}`));
  });

test("everybody keeps every group they are in, when that is more than a hundred together", async () => {
  const forty = everybody.slice(0, 40);
  for (const name of ["one", "two", "three"])
    expect((await scim("POST", "/Groups", group(name, forty))).status).toBe(
      201,
    );
  expect([
    await having("one"),
    await having("two"),
    await having("three"),
  ]).toEqual([40, 40, 40]);
});

test("a group of more than a hundred arrives in one piece, is renamed for everybody, and is gone for everybody", async () => {
  const created = await scim("POST", "/Groups", group("all", everybody));
  expect([created.status, created.json.detail]).toEqual([201, undefined]);
  expect(await having("all")).toBe(105);

  const path = `/Groups/${created.json.id}`;
  const renamed = await scim("PUT", path, group("renamed", everybody));
  expect(renamed.status).toBe(200);
  expect([await having("all"), await having("renamed")]).toEqual([0, 105]);

  expect((await scim("DELETE", path)).status).toBe(204);
  expect(await having("renamed")).toBe(0);
});

test("a group that grew past a hundred is gone for everybody when it is deleted", async () => {
  const created = await scim(
    "POST",
    "/Groups",
    group("grown", everybody.slice(0, 100)),
  );
  const path = `/Groups/${created.json.id}`;
  const added = await scim("PATCH", path, {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: [
      {
        op: "add",
        path: "members",
        value: everybody.slice(100).map((value) => ({ value })),
      },
    ],
  });
  expect(added.status).toBeLessThan(300);
  expect(await having("grown")).toBe(105);
  expect((await scim("DELETE", path)).status).toBe(204);
  expect(await having("grown")).toBe(0);
});
