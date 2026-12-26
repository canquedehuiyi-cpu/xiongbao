/**
 * 组合验证：公司目录在一次请求里既重新启用一个人、又改他的邮箱，而他停用前留着没做完的活。只给组合验证用，不合并。
 *
 * 目录的请求自己开着一笔事务，改邮箱锁住了他在 `users` 的那一行。恢复要作废他的旧活（#169），作废里凡是新写一行指着他的，
 * 都要等那把锁；恢复若走另一条连接，就成了请求等作废、作废等请求。没有活要作废，或者邮箱没变，都碰不到。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  channels,
  groupMessages,
  revokedAccess,
  scimIdentityTombstones,
  users,
  workItems,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { isAccessRevoked } from "../src/tenant/access";
import { runAsTenant } from "../src/tenant/context";
import { testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";
import { clearWaitingWork, seedWaitingWork } from "./support/waiting-work";

// 十条连接，和 Bun 默认的一样：不是连接不够。
const database = createDatabase(testDatabaseUrl(), { max: 10 });
const people = createPeopleStore(database, []);
const suite = `dirwork${randomUUID().slice(0, 8)}`;
const token = `scim-${suite}`;
const made: string[] = [];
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
  for (const id of made) await clearWaitingWork(database, id);
  await asPlatform(async () => {
    await database
      .delete(revokedAccess)
      .where(like(revokedAccess.email, `%${suite}%`));
    await database
      .delete(scimIdentityTombstones)
      .where(like(scimIdentityTombstones.externalId, `${suite}%`));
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

/** 他在群里说了一句，员工还没有答。 */
async function oneUnanswered(person: string) {
  const channelId = `channel-${person}`;
  const messageId = `said-${person}`;
  await runAsTenant(person, async () => {
    await database
      .insert(channels)
      .values({
        id: channelId,
        tenantId: person,
        name: "群",
        description: "",
        lastMessage: "",
      } as never);
    await database.insert(groupMessages).values({
      id: messageId,
      tenantId: person,
      channelId,
      ownerUserId: person,
      text: "大家看一下",
      details: { agentIds: ["first"] },
    } as never);
    await database.insert(workItems).values({
      tenantId: person,
      kind: "group.turn",
      key: messageId,
      payload: {
        messageId,
        channelId,
        text: "大家看一下",
        agentIds: ["first"],
      },
      runAt: new Date(Date.now() - 60_000),
    } as never);
  });
}

const LEFT = [
  ["什么都没留", async () => {}],
  ["留着群里一句没人答的话", oneUnanswered],
  [
    "每一种活各留一件",
    async (person: string) => {
      await seedWaitingWork(database, person);
    },
  ],
] as const;

for (const [left, seed] of LEFT)
  for (const move of ["邮箱不变", "同时改邮箱"] as const)
    test(`目录重新启用，${left}，${move}：马上答 200，人进得来`, async () => {
      const name = `p${randomUUID().slice(0, 6)}`;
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
      made.push(row.id);
      const put = (email: string, active: boolean) =>
        scim("PUT", `/Users/${id}`, resource(email, externalId, active));
      await seed(row.id);
      expect((await put(address(name), false)).status).toBe(200);
      expect(await isAccessRevoked(database, row.id)).toBe(true);

      const began = performance.now();
      const answer = await put(
        address(move === "邮箱不变" ? name : `${name}-new`),
        true,
      );
      const ms = Math.round(performance.now() - began);
      console.log("REACTIVATE", left, move, answer.status, `${ms}ms`);
      expect({
        status: answer.status,
        quick: ms < 3_000,
        out: await isAccessRevoked(database, row.id),
      }).toEqual({ status: 200, quick: true, out: false });
    }, 60_000);
