import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  composioConnections,
  mcpServers,
  mcpTools,
  pluginBrokerUsage,
  pluginGrants,
} from "../src/db/schema";
import { setEdition } from "../src/edition";
import type { BrokerApp, ComposioBroker } from "../src/plugins/broker";
import { createBrokerQuota } from "../src/plugins/broker-quota";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 平台额度按人限量（规格 §5.5）：每人每天通过平台的调用、浏览平台应用目录各有上限，默认 2000 和 200，
 * 0 表示不限；计数存在本人租户；只有管理员改上限。
 *
 * 这一组会改站点那一行额度，开头和结尾都用管理员接口把它放回默认；每个人的用量行在结尾清掉。
 * 厂商一个都不连：平台换成记账的替身。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const hex = randomUUID().slice(0, 8);
const suite = `obq-${hex}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
const personC = `${suite}-c`;
/** 会话里还写着管理员、`user_roles` 里没有管理员角色的人。 */
const demoted = `${suite}-demoted`;
const admin = `${suite}-admin`;
const people = [personA, personB, personC, demoted];
const botC = `${suite}-bot-c`;
const TOOLKIT = `obq_${hex}_gmail`;

const CALLS_REFUSED = "你今天的第三方应用调用次数用完了，明天会恢复。";
const BROWSES_REFUSED = "你今天浏览第三方应用目录的次数用完了，明天会恢复。";
const NOT_ADMIN_CAPABILITY = "你的管理员身份没能确认，没有改变任何东西。";

const directoryEntry = (slug: string): BrokerApp => ({
  slug,
  name: slug,
  description: "",
  logo: null,
  categories: [],
  actionCount: 1,
  connection: { kind: "consent" },
});

const vendor: string[] = [];
const composio = {
  listApps: async () => {
    vendor.push("listApps");
    return [directoryEntry(TOOLKIT)];
  },
  ensureAuthConfig: async () => {
    vendor.push("ensureAuthConfig");
    return "created";
  },
  standingScheme: async () => null,
  isConnected: async () => true,
} as unknown as ComposioBroker;

const sent: string[] = [];
const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce" as const, deny: [], allow: ["true"] }),
  broker: composio,
  callVendor: async (connection, tool) => {
    sent.push(`${connection.actorId}:${tool}`);
    return { text: "[]", isError: false, truncated: false };
  },
});
/** 审批放行的那一份：记下批准之后这次调用怎么了结（`complete` 交回的答复）。 */
const completed: unknown[] = [];
const gatedStore = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce" as const, deny: [], allow: ["true"] }),
  broker: composio,
  approvalGate: async () => ({
    complete: async (result: unknown) => {
      completed.push(result);
    },
  }),
  callVendor: async (connection, tool) => {
    sent.push(`${connection.actorId}:${tool}`);
    return { text: "[]", isError: false, truncated: false };
  },
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});

/** 以 `actorId` 登录的插件接口，会话自己带着角色：管理员和 `demoted` 说 admin。 */
function request(actor: string, method: string, path: string, body?: unknown) {
  const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actor,
      email: `${actor}@example.test`,
      role: actor === admin || actor === demoted ? "admin" : "user",
    } as never);
    await runAsTenant(actor, () => next());
  };
  return new Hono()
    .route(
      "/api/plugins",
      createPluginRoutes(
        store,
        session,
        async () => true,
        undefined,
        { broker: composio },
        adminScope,
      ),
    )
    .request(`/api/plugins${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

const answer = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as unknown,
});

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

const setQuota = async (callsPerDay: number, browsesPerDay: number) =>
  expect(
    (await request(admin, "PUT", "/quota", { callsPerDay, browsesPerDay }))
      .status,
  ).toBe(200);

const quotaNow = async () =>
  (await answer(await request(personA, "GET", "/quota"))).body;

/** 一个人今天某一类已经用了几次：直接写在他自己的帧里，不用真的调两千次。 */
const used = (
  person: string,
  day: string,
  kind: "call" | "browse",
  n: number,
) =>
  runAsTenant(person, () =>
    database
      .insert(pluginBrokerUsage)
      .values({ tenantId: person, day, kind, count: n })
      .onConflictDoUpdate({
        target: [
          pluginBrokerUsage.tenantId,
          pluginBrokerUsage.day,
          pluginBrokerUsage.kind,
        ],
        set: { count: n },
      }),
  );

/** 一个人在库里记着的用量（在他自己的帧里读）。 */
const countOf = (person: string, day: string, kind: "call" | "browse") =>
  runAsTenant(person, async () => {
    const [row] = await database
      .select({ count: pluginBrokerUsage.count })
      .from(pluginBrokerUsage)
      .where(
        and(eq(pluginBrokerUsage.day, day), eq(pluginBrokerUsage.kind, kind)),
      );
    return row?.count ?? 0;
  });

const clearUsage = () =>
  Promise.all(
    people.map((person) =>
      runAsTenant(person, () => database.delete(pluginBrokerUsage)),
    ),
  );

const DAY_ONE = "2031-03-10";
const DAY_TWO = "2031-03-11";
let clock = new Date("2031-03-10T10:00:00Z");
const quota = createBrokerQuota(database, { now: () => clock });

let releaseAdmin: (() => Promise<void>) | undefined;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmin = await seedAdministrator(database, admin);
  await asPlatform(async () => {
    await seedPeople(database, people);
    await database.insert(agents).values({
      id: botC,
      tenantId: personC,
      name: "Desk",
      type: "built_in" as const,
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: botC,
      tenantId: personC,
      ownerUserId: personC,
      title: "Desk",
      roleDescription: "Answers questions.",
      avatarSeed: "seed",
      visibility: "private" as const,
    });
  });
  await setQuota(2000, 200);
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  setEdition("team");
  try {
    await setQuota(2000, 200);
    await clearUsage();
    await asPlatform(async () => {
      await database.delete(pluginGrants).where(eq(pluginGrants.agentId, botC));
      const marked = like(mcpServers.url, `%${TOOLKIT}%`);
      const rows = await database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(marked);
      if (rows.length > 0)
        await database.delete(mcpTools).where(
          inArray(
            mcpTools.serverId,
            rows.map((row) => row.id),
          ),
        );
      await database.delete(mcpServers).where(marked);
      await database
        .delete(composioConnections)
        .where(
          or(
            like(composioConnections.toolkit, `${TOOLKIT}%`),
            inArray(composioConnections.userId, people),
          ),
        );
      await database
        .delete(agentProfiles)
        .where(eq(agentProfiles.agentId, botC));
      await database.delete(agents).where(eq(agents.id, botC));
      await removePeople(database, people);
    });
    await releaseAdmin?.();
  } finally {
    await database.$client.close();
  }
});

describe("the per-person daily quota", () => {
  test("the 2001st call of the day is refused and the next day is fine", async () => {
    clock = new Date("2031-03-10T10:00:00Z");
    expect(await runAsTenant(personA, () => quota.settings())).toEqual({
      callsPerDay: 2000,
      browsesPerDay: 200,
    });
    await used(personA, DAY_ONE, "call", 1999);
    // 第 2000 次还在额度里，第 2001 次被拒绝，原话，而且不再往上加。
    expect(await quota.take(personA, "call")).toEqual({ ok: true });
    expect(await quota.take(personA, "call")).toEqual({
      ok: false,
      message: CALLS_REFUSED,
    });
    expect(await countOf(personA, DAY_ONE, "call")).toBe(2000);

    // 第二天从头数。
    clock = new Date("2031-03-11T00:30:00Z");
    expect(await quota.take(personA, "call")).toEqual({ ok: true });
    expect(await countOf(personA, DAY_TWO, "call")).toBe(1);
  });

  test("another person's quota is unaffected", async () => {
    clock = new Date("2031-03-10T10:00:00Z");
    await used(personA, DAY_ONE, "call", 2000);
    expect((await quota.take(personA, "call")).ok).toBeFalse();
    expect(await quota.take(personB, "call")).toEqual({ ok: true });
    expect(await countOf(personB, DAY_ONE, "call")).toBe(1);
    // 计数在各自的租户里：B 的帧里看不到 A 的用量，反过来也一样。
    expect(await countOf(personA, DAY_ONE, "call")).toBe(2000);
    // 用量行的编号就是本人，不是什么共用的名字。
    const rows = await asPlatform(() =>
      database
        .select({ tenantId: pluginBrokerUsage.tenantId })
        .from(pluginBrokerUsage)
        .where(inArray(pluginBrokerUsage.tenantId, people)),
    );
    expect(new Set(rows.map((row) => row.tenantId))).toEqual(
      new Set([personA, personB]),
    );
  });

  test("0 means unlimited", async () => {
    clock = new Date("2031-03-10T10:00:00Z");
    await setQuota(0, 0);
    try {
      await used(personA, DAY_ONE, "call", 5000);
      await used(personA, DAY_ONE, "browse", 5000);
      expect(await quota.take(personA, "call")).toEqual({ ok: true });
      expect(await quota.take(personA, "browse")).toEqual({ ok: true });
      expect(await quotaNow()).toEqual({ callsPerDay: 0, browsesPerDay: 0 });
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("browsing counts separately with 200", async () => {
    clock = new Date("2031-03-10T10:00:00Z");
    await used(personA, DAY_ONE, "call", 0);
    await used(personA, DAY_ONE, "browse", 199);
    expect(await quota.take(personA, "browse")).toEqual({ ok: true });
    expect(await quota.take(personA, "browse")).toEqual({
      ok: false,
      message: BROWSES_REFUSED,
    });
    // 浏览用完了，调用的次数不受影响。
    expect(await quota.take(personA, "call")).toEqual({ ok: true });
    expect(await countOf(personA, DAY_ONE, "call")).toBe(1);
    expect(await countOf(personA, DAY_ONE, "browse")).toBe(200);
  });

  test("only an admin changes the quota", async () => {
    expect(await quotaNow()).toEqual({ callsPerDay: 2000, browsesPerDay: 200 });
    const change = { callsPerDay: 5, browsesPerDay: 6 };
    // 成员、会话还写着管理员而角色已被收回的人：都改不了，额度原样。
    for (const actor of [personA, demoted]) {
      const refused = await answer(
        await request(actor, "PUT", "/quota", change),
      );
      expect(refused.status).toBe(403);
      expect(await quotaNow()).toEqual({
        callsPerDay: 2000,
        browsesPerDay: 200,
      });
    }
    expect(
      (await answer(await request(demoted, "PUT", "/quota", change))).body,
    ).toEqual({ error: NOT_ADMIN_CAPABILITY });
    // 所有登录的人都读得到。
    expect((await answer(await request(personB, "GET", "/quota"))).status).toBe(
      200,
    );

    const changed = await answer(await request(admin, "PUT", "/quota", change));
    expect(changed).toEqual({ status: 200, body: change });
    expect(await quotaNow()).toEqual(change);
    await setQuota(2000, 200);
  });

  test("negative or non-integer quota is 400", async () => {
    for (const bad of [
      { callsPerDay: -1, browsesPerDay: 200 },
      { callsPerDay: 2000, browsesPerDay: 1.5 },
      { callsPerDay: "10", browsesPerDay: 200 },
      { callsPerDay: 2000 },
      { callsPerDay: null, browsesPerDay: null },
    ]) {
      const refused = await answer(await request(admin, "PUT", "/quota", bad));
      expect(refused.status).toBe(400);
    }
    expect((await request(admin, "PUT", "/quota", undefined)).status).toBe(400);
    expect(await quotaNow()).toEqual({ callsPerDay: 2000, browsesPerDay: 200 });
  });
});

describe("the quota where it is spent", () => {
  test("browsing the platform directory is counted per person and refused with 429", async () => {
    await setQuota(2000, 2);
    try {
      vendor.length = 0;
      expect((await request(personB, "GET", "/composio/apps")).status).toBe(
        200,
      );
      expect((await request(personB, "GET", "/composio/apps")).status).toBe(
        200,
      );
      const refused = await answer(
        await request(personB, "GET", "/composio/apps"),
      );
      expect(refused).toEqual({
        status: 429,
        body: { error: BROWSES_REFUSED },
      });
      // 被拒绝的这一次没有去问平台；另一个人照常。
      expect(vendor).toEqual(["listApps", "listApps"]);
      expect((await request(personC, "GET", "/composio/apps")).status).toBe(
        200,
      );
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("a call through the platform is counted against the asker and refused over the limit", async () => {
    const added = await answer(
      await request(personC, "POST", "/composio/apps", { slug: TOOLKIT }),
    );
    expect(added.status).toBe(201);
    const serverId = (added.body as { server: { id: string } }).server.id;
    await runAsTenant(personC, async () => {
      await database.insert(composioConnections).values({
        toolkit: TOOLKIT,
        userId: personC,
        verified: true,
        provider: "composio",
      });
      await database.insert(mcpTools).values({
        serverId,
        tenantId: personC,
        name: "FETCH",
        description: "",
        inputSchema: { type: "object", properties: {} },
        effect: "read",
      });
      await store.grant("mcp", `${serverId}/FETCH`, botC, personC);
    });
    const call = () =>
      runAsTenant(personC, () =>
        store.callTool({
          ref: `${serverId}/FETCH`,
          args: {},
          botId: botC,
          actorId: personC,
        }),
      );

    await setQuota(2, 200);
    try {
      sent.length = 0;
      expect((await call()).isError).toBeFalse();
      expect((await call()).isError).toBeFalse();
      // 第三次：平台没被问，提问人看到原话。
      await expect(call()).rejects.toThrow(CALLS_REFUSED);
      expect(sent).toEqual([`${personC}:FETCH`, `${personC}:FETCH`]);
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("a call refused for the quota after it was approved ends that approval as failed", async () => {
    // 上一条测试给 C 加了自己的平台应用、连好了账号、把 FETCH 装给了员工 C。
    const [row] = await runAsTenant(personC, () =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(
          and(
            eq(mcpServers.tenantId, personC),
            like(mcpServers.url, `%${TOOLKIT}%`),
          ),
        ),
    );
    const serverId = row?.id ?? "";
    expect(serverId.startsWith("own-")).toBeTrue();
    await setQuota(1, 200);
    try {
      await used(personC, new Date().toISOString().slice(0, 10), "call", 1);
      completed.length = 0;
      sent.length = 0;
      await expect(
        runAsTenant(personC, () =>
          gatedStore.callTool({
            ref: `${serverId}/FETCH`,
            args: {},
            botId: botC,
            actorId: personC,
          }),
        ),
      ).rejects.toThrow(CALLS_REFUSED);
      // 平台没被问；批准过的那一条以失败了结，不悬着。
      expect(sent).toEqual([]);
      expect(completed).toEqual([{ text: CALLS_REFUSED, isError: true }]);
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("re-adding a platform app one already has asks the platform for nothing and costs nothing", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const first = await answer(
      await request(personB, "POST", "/composio/apps", { slug: TOOLKIT }),
    );
    expect(first.status).toBe(201);
    const id = (first.body as { server: { id: string } }).server.id;
    const browsed = await countOf(personB, today, "browse");

    vendor.length = 0;
    const again = await answer(
      await request(personB, "POST", "/composio/apps", { slug: TOOLKIT }),
    );
    expect(again.status).toBe(201);
    expect((again.body as { server: { id: string } }).server.id).toBe(id);
    // 认证配置不再问，动作也不再列：同一个应用再加一次就是原来那一行。
    expect(vendor).not.toContain("ensureAuthConfig");
    expect(await countOf(personB, today, "browse")).toBe(browsed);
  });

  test("adding a platform app of one's own counts as a browse, and over the limit the platform is not asked", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await used(personA, today, "browse", 1);
    await setQuota(2000, 1);
    try {
      vendor.length = 0;
      const refused = await answer(
        await request(personA, "POST", "/composio/apps", { slug: TOOLKIT }),
      );
      expect(refused).toEqual({
        status: 429,
        body: { error: BROWSES_REFUSED },
      });
      expect(vendor).not.toContain("ensureAuthConfig");
      const mine = await runAsTenant(personA, () =>
        database
          .select({ id: mcpServers.id })
          .from(mcpServers)
          .where(
            and(
              eq(mcpServers.tenantId, personA),
              like(mcpServers.url, `%${TOOLKIT}%`),
            ),
          ),
      );
      expect(mine).toEqual([]);
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("refreshing one's own platform app counts as a browse and is refused over the limit", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const added = await answer(
      await request(personB, "POST", "/composio/apps", { slug: TOOLKIT }),
    );
    const id = (added.body as { server: { id: string } }).server.id;
    await used(personB, today, "browse", 0);
    await setQuota(2000, 1);
    try {
      expect(
        (await request(personB, "POST", `/servers/${id}/refresh`)).status,
      ).toBe(200);
      expect(await countOf(personB, today, "browse")).toBe(1);
      const refused = await answer(
        await request(personB, "POST", `/servers/${id}/refresh`),
      );
      expect(refused).toEqual({
        status: 429,
        body: { error: BROWSES_REFUSED },
      });
    } finally {
      await setQuota(2000, 200);
    }
  });

  test("the personal edition is not limited", async () => {
    await setQuota(2000, 1);
    setEdition("personal");
    try {
      expect((await request(personB, "GET", "/composio/apps")).status).toBe(
        200,
      );
      expect((await request(personB, "GET", "/composio/apps")).status).toBe(
        200,
      );
    } finally {
      setEdition("team");
      await setQuota(2000, 200);
    }
  });
});
