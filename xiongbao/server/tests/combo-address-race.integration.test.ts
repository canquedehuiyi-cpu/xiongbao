/**
 * 组合验证：公司目录正在改一个人的邮箱，管理员同一刻移除或停用他，这一次停用不能丢。只给组合验证分支用，不合并。
 *
 * 停用名单按邮箱记（#169），邮箱由目录改（#171）：先读了旧邮箱、后写名单，中间邮箱换掉，就停在一个没有人用的地址上。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { revokedAccess, scimIdentityTombstones, users } from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { suspendTenant } from "../src/platform/store";
import { isAccessRevoked } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const people = createPeopleStore(database, []);
const suite = `race${randomUUID().slice(0, 8)}`;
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
        google: { clientId: "id", clientSecret: "secret" },
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
  );
});

afterAll(async () => {
  if (previousToken === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = previousToken;
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`));
    await database
      .delete(scimIdentityTombstones)
      .where(like(scimIdentityTombstones.externalId, `${suite}%`));
    await database.delete(users).where(like(users.email, `%${suite}%`));
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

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

/** 目录建一个人；答他的编号，和给他换邮箱的办法。 */
async function provision(name: string) {
  const externalId = `${suite}-${name}`;
  const created = await scim(
    "POST",
    "/Users",
    resource(address(name), externalId, true),
  );
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const [row] = await asPlatform(() =>
    database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, address(name))),
  );
  if (!row) throw new Error("目录没有建成");
  return {
    userId: row.id,
    moves: async () => {
      const answer = await scim(
        "PUT",
        `/Users/${id}`,
        resource(address(`${name}-new`), externalId, true),
      );
      expect(answer.status).toBe(200);
    },
  };
}

for (const [way, stop] of [
  ["成员页移除", (id: string) => asPlatform(() => people.revoke(id, "boss"))],
  ["运营后台停用", (id: string) => suspendTenant(database, id, { id: "boss" })],
] as const)
  test(`目录改邮箱的同一刻${way}：停用不丢`, async () => {
    const tag = way === "成员页移除" ? "a" : "b";
    const lost: number[] = [];
    // 两边错开 0 到 14 毫秒，各种先后都碰几遍。
    for (let each = 0; each < 45; each += 1) {
      const late = each % 15;
      const { userId, moves } = await provision(`${tag}${each}`);
      await Promise.all([moves(), Bun.sleep(late).then(() => stop(userId))]);
      if (!(await isAccessRevoked(database, userId))) lost.push(late);
    }
    // 列出来的是丢了停用的那几次，管理员比目录晚了多少毫秒动手。
    expect(lost).toEqual([]);
  }, 60_000);
