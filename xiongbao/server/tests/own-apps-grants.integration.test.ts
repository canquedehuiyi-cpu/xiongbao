import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import * as controls from "../src/admin/controls";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { setRole } from "../src/auth/roles";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  credentials,
  mcpServers,
  mcpTools,
  pluginGrants,
} from "../src/db/schema";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 授予（规格 §5.2）：员工的主人把自己的应用和站点预置直接装给自己的员工，不经任何人批准。
 *
 * - 自己的应用、预置（不管管理员当初把 `owner_grants` 选成什么）都能装；别人的员工不能装。
 * - 别人的应用和不存在的应用答的一字不差：404「找不到这个应用。」，库里不变。
 * - 用站点账号的预置（共用账号的应用，或团队行存了令牌的服务器）只给管理员的员工：成员装不上；已经装上的在
 *   调用时拒绝；管理员被降级之后立刻拒绝，再装也被拒绝。没有主人的员工是站点自己的，照常用；不需要凭据的
 *   预置成员照常用。
 * - 管理员对一个人关掉 `ownerApps`，他添加和装都被拒绝。
 * - 授予按目录键记：成员已有自己的一份之后管理员再加同一个键的预置，成员员工上的授予照旧由他自己的行应答，
 *   用他自己的令牌；没有自己那份的成员装不上这个带站点令牌的预置，管理员的员工照常用。
 * - 主人从自己的员工上拿掉一个应用，管理员给的那几条一起拿掉，「已拿掉」才是真的。
 *
 * 厂商一个都不连：`fetch` 答 500，`callVendor` 只记下这次调用要带什么出去。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const suite = `oag-${randomUUID().slice(0, 8)}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
const admin = `${suite}-admin`;
/** 一开始是管理员，测试里被降级。 */
const former = `${suite}-former`;
const members = [personA, personB];

const botOf = (person: string) => `${person}-bot`;
/** 没有主人的公开员工：站点自己的，算作管理员的员工。 */
const siteBot = `${suite}-site-bot`;
const bots = [...[personA, personB, admin, former].map(botOf), siteBot];

/** A 自己的应用（按地址加的那种，编号是 `own-`）。 */
const ownOfA = `own-${randomUUID()}`;
/** 站点预置，管理员当初选了「只有管理员能给」。 */
const presetAdminOnly = `${suite}-preset`;
/** 用站点共用账号的预置（连接应用，账号模式 shared）。 */
const sharedToolkit = `${suite.replace(/-/g, "_")}_desk`;
/** 成员和预置都有的目录条目：要令牌的那种，令牌分得出是谁的。 */
const sharedKey = "parallel-authenticated";
const teamRows = [presetAdminOnly, sharedToolkit, `team:${sharedKey}`];

const NOT_FOUND = { error: "找不到这个应用。" };
const SHARED_ADMIN_ONLY = "这个应用用的是站点的共用账号，只给管理员的员工用。";
const OWNER_APPS_OFF = "管理员关掉了你自己添加和安装应用。";

/** `callVendor` 被问到的每一次：去哪、带什么令牌、以谁的身份。 */
const reached: { url: string; token?: string; actorId?: string }[] = [];

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async (connection) => {
    reached.push({
      url: connection.url,
      ...(connection.token ? { token: connection.token } : {}),
      ...(connection.actorId ? { actorId: connection.actorId } : {}),
    });
    return { text: "ok", isError: false };
  },
  outboundLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  // 共用账号的批准不是这里要测的：放行，好让被拒绝的只可能是「员工的主人不是管理员」。
  sharedUse: async () => ({ allowed: true }),
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});

/** 以 `actorId` 登录的插件接口；管理员和被降级的人会话里都说 admin。 */
function as(actorId: string) {
  const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: actorId === admin || actorId === former ? "admin" : "user",
    } as never);
    await runAsTenant(actorId, () => next());
  };
  return new Hono().route(
    "/api/plugins",
    createPluginRoutes(
      store,
      session,
      async () => true,
      undefined,
      undefined,
      adminScope,
    ),
  );
}

const request = (actor: string, method: string, path: string, body?: unknown) =>
  as(actor).request(`/api/plugins${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const answer = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as unknown,
});

/** 被拒绝时答了什么：状态和那句话（整个应用一次保存时另有逐条的 `problems`，这里不比）。 */
const refusal = async (response: Response) => ({
  status: response.status,
  body: { error: ((await response.json()) as { error?: string }).error },
});

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

/** 一条授予，三条路：单条、整个应用一次保存、一按「给」。 */
const grantOne = (actor: string, app: string, bot: string) =>
  request(actor, "POST", "/grants", {
    kind: "mcp",
    ref: `${app}/LIST`,
    agentId: bot,
  });
const grantBatch = (actor: string, app: string, bot: string) =>
  request(actor, "POST", `/for/${bot}/apps/${app}/grants`, {
    add: [`${app}/LIST`],
    remove: [],
  });
const give = (actor: string, app: string, bot: string) =>
  request(actor, "POST", `/for/${bot}/apps/${app}/give`);

/** 一位员工持有的授予：[ref, 谁做的]。 */
const grantsOn = (bot: string) =>
  asPlatform(async () =>
    (
      await database
        .select({ ref: pluginGrants.ref, grantedAs: pluginGrants.grantedAs })
        .from(pluginGrants)
        .where(eq(pluginGrants.agentId, bot))
    )
      .map((row) => [row.ref, row.grantedAs])
      .sort(),
  );

/** 这些编号里库里有的行。 */
const serverIds = async (ids: string[]) =>
  (
    await database
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(inArray(mcpServers.id, ids))
  ).map((row) => row.id);

/** 这一组的每一条授予和每一行应用，比较请求前后。 */
async function everything() {
  const rows = async (query: ReturnType<typeof sql>) =>
    JSON.stringify(
      Array.from(
        (await database.execute(query)) as unknown as ArrayLike<unknown>,
      ),
    );
  return asPlatform(async () => ({
    grants: await rows(
      sql`select tenant_id, kind, ref, agent_id, granted_as from plugin_grants where agent_id in (${sql.join(
        bots.map((bot) => sql`${bot}`),
        sql`, `,
      )}) order by agent_id, ref`,
    ),
    servers: await rows(
      sql`select id, tenant_id from mcp_servers where tenant_id in (${sql.join(
        [...members, admin, former].map((person) => sql`${person}`),
        sql`, `,
      )}) order by id`,
    ),
  }));
}

/** 往库里放一位员工持有一个动作（绕过接口：已有的授予，或管理员当初给的）。 */
const holdDirectly = (
  bot: string,
  tenant: string,
  ref: string,
  grantedAs: "admin" | "owner",
) =>
  asPlatform(() =>
    database
      .insert(pluginGrants)
      .values({
        tenantId: tenant,
        kind: "mcp",
        ref,
        agentId: bot,
        grantedBy: "someone",
        grantedAs,
      })
      .onConflictDoNothing(),
  );

const callAs = (actor: string, bot: string, ref: string) =>
  runAsTenant(actor, () =>
    store.callTool({
      ref,
      args: {},
      botId: bot,
      actorId: actor,
      initiator: { kind: "person" },
    }),
  );

const realFetch = globalThis.fetch;
let releaseAdmins: (() => Promise<void>) | undefined;

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmins = await seedAdministrator(database, admin, former);
  await asPlatform(async () => {
    await seedPeople(database, members);
    for (const person of [...members, admin, former]) {
      await database.insert(agents).values({
        id: botOf(person),
        tenantId: person,
        name: botOf(person),
        type: "built_in",
        configuration: {},
      });
      await database.insert(agentProfiles).values({
        agentId: botOf(person),
        tenantId: person,
        ownerUserId: person,
        title: botOf(person),
        roleDescription: "测试员工",
        avatarSeed: botOf(person),
        visibility: "private",
      });
    }
    await database.insert(agents).values({
      id: siteBot,
      tenantId: "team",
      name: siteBot,
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: siteBot,
      tenantId: "team",
      title: siteBot,
      roleDescription: "站点的公开员工",
      avatarSeed: siteBot,
      visibility: "public",
    });
    await database.insert(mcpServers).values([
      {
        id: ownOfA,
        tenantId: personA,
        title: "A's ledger",
        vendor: "Custom",
        url: "https://ledger-a.vendor.example/mcp",
        provenance: "custom",
      },
      {
        id: presetAdminOnly,
        tenantId: "team",
        title: "Team ledger",
        vendor: "Custom",
        url: "https://ledger-team.vendor.example/mcp",
        provenance: "custom",
        ownerGrants: "admin",
      },
      {
        id: sharedToolkit,
        tenantId: "team",
        title: "Team desk",
        vendor: "Composio",
        url: `composio://${sharedToolkit}`,
        provenance: "composio",
        authScheme: "OAUTH2",
        accountMode: "shared",
        sharedVendorUserId: `xiongbao-deployment:${suite}:R`,
        sharedConnectedAt: new Date(),
        sharedConnectedBy: admin,
        sharedVerified: true,
      },
    ]);
    for (const [serverId, tenantId] of [
      [ownOfA, personA],
      [presetAdminOnly, "team"],
      [sharedToolkit, "team"],
    ] as const)
      await database.insert(mcpTools).values({
        serverId,
        tenantId,
        name: "LIST",
        description: "Lists.",
        effect: "read",
        version: "20260903_00",
      });
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  try {
    await asPlatform(async () => {
      await database.delete(agents).where(inArray(agents.id, bots));
      await database
        .delete(mcpTools)
        .where(
          or(
            inArray(mcpTools.serverId, teamRows),
            inArray(mcpTools.tenantId, [...members, admin, former]),
          ),
        );
      // 团队行的令牌记在目录键名下（不是行编号），按行上的 `credential_id` 一起删，不留在共享库里。
      const teamSecrets = (
        await database
          .select({ id: mcpServers.credentialId })
          .from(mcpServers)
          .where(inArray(mcpServers.id, teamRows))
      ).flatMap((row) => (row.id ? [row.id] : []));
      await database
        .delete(mcpServers)
        .where(
          or(
            inArray(mcpServers.tenantId, [...members, admin, former]),
            inArray(mcpServers.id, teamRows),
            like(mcpServers.addedBy, `${suite}-%`),
          ),
        );
      await database
        .delete(credentials)
        .where(
          or(
            inArray(credentials.tenantId, [...members, admin, former]),
            and(
              eq(credentials.tenantId, "team"),
              inArray(credentials.provider, teamRows),
            ),
            ...(teamSecrets.length
              ? [inArray(credentials.id, teamSecrets)]
              : []),
          ),
        );
      await removePeople(database, members);
    });
    await releaseAdmins?.();
  } finally {
    await database.$client.close();
  }
});

describe("a member installs on their own bot", () => {
  test("a member installs their own app on their own bot", async () => {
    const bot = botOf(personA);
    expect((await grantOne(personA, ownOfA, bot)).status).toBe(200);
    expect(await grantsOn(bot)).toEqual([[`${ownOfA}/LIST`, "owner"]]);

    // 整个应用一次保存，同样不要谁批准。
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    expect(await answer(await grantBatch(personA, ownOfA, bot))).toEqual({
      status: 200,
      body: { ok: true, added: [`${ownOfA}/LIST`], removed: [] },
    });
    expect(await grantsOn(bot)).toEqual([[`${ownOfA}/LIST`, "owner"]]);

    // 员工真的拿到了，调用进 A 自己的应用。
    reached.length = 0;
    expect((await callAs(personA, bot, `${ownOfA}/LIST`)).isError).toBe(false);
    expect(reached.map((call) => call.url)).toEqual([
      "https://ledger-a.vendor.example/mcp",
    ]);
  });

  test("a member installs a preset whose owner_grants is admin", async () => {
    const bot = botOf(personB);
    expect(await answer(await give(personB, presetAdminOnly, bot))).toEqual({
      status: 200,
      body: { granted: [`${presetAdminOnly}/LIST`] },
    });
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    expect((await grantOne(personB, presetAdminOnly, bot)).status).toBe(200);
    expect(await grantsOn(bot)).toEqual([[`${presetAdminOnly}/LIST`, "owner"]]);
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    expect((await grantBatch(personB, presetAdminOnly, bot)).status).toBe(200);
    expect(await grantsOn(bot)).toEqual([[`${presetAdminOnly}/LIST`, "owner"]]);
  });

  test("a member cannot install on another member's bot", async () => {
    const before = await everything();
    for (const app of [ownOfA, presetAdminOnly])
      for (const attempt of [grantOne, grantBatch, give])
        expect(
          await refusal(await attempt(personA, app, botOf(personB))),
        ).toEqual({
          status: 403,
          body: { error: "只能把应用给你自己的员工。" },
        });
    expect(await everything()).toEqual(before);
  });

  test("a member cannot grant another member's app", async () => {
    const nobodys = `own-${randomUUID()}`;
    const before = await everything();
    for (const attempt of [grantOne, grantBatch, give]) {
      const theirs = await refusal(
        await attempt(personB, ownOfA, botOf(personB)),
      );
      const missing = await refusal(
        await attempt(personB, nobodys, botOf(personB)),
      );
      expect(theirs).toEqual({ status: 404, body: NOT_FOUND });
      // 分不出来：别人的和不存在的答的一字不差。
      expect(missing).toEqual({ status: 404, body: NOT_FOUND });
    }
    expect(await everything()).toEqual(before);
  });
});

describe("a preset on the site's shared account is for administrators' bots", () => {
  test("a shared-account preset is refused for a member's bot", async () => {
    const before = await everything();
    for (const attempt of [grantOne, grantBatch, give])
      expect(
        await refusal(await attempt(personA, sharedToolkit, botOf(personA))),
      ).toEqual({ status: 403, body: { error: SHARED_ADMIN_ONLY } });
    expect(await everything()).toEqual(before);

    // 管理员装给自己的员工照常。
    expect(
      await answer(await give(admin, sharedToolkit, botOf(admin))),
    ).toEqual({ status: 200, body: { granted: [`${sharedToolkit}/LIST`] } });
  });

  test("an administrator cannot put a shared-account preset on a member's bot either", async () => {
    const before = await everything();
    for (const attempt of [grantOne, grantBatch])
      expect(
        await refusal(await attempt(admin, sharedToolkit, botOf(personA))),
      ).toEqual({ status: 403, body: { error: SHARED_ADMIN_ONLY } });
    expect(await everything()).toEqual(before);
  });

  test("an existing shared-account grant on a member's bot is refused at call time", async () => {
    const bot = botOf(personB);
    const ref = `${sharedToolkit}/LIST`;
    await holdDirectly(bot, personB, ref, "admin");
    reached.length = 0;
    const refused = callAs(personB, bot, ref);
    await expect(refused).rejects.toBeInstanceOf(PluginRefusedError);
    await expect(refused).rejects.toThrow(SHARED_ADMIN_ONLY);
    expect(reached).toEqual([]);
    // 授予不删，只是调用时拒绝。
    expect(await grantsOn(bot)).toContainEqual([ref, "admin"]);
  });

  test("after demotion the former admin's bot is refused at call time", async () => {
    const bot = botOf(former);
    const ref = `${sharedToolkit}/LIST`;
    await holdDirectly(bot, former, ref, "admin");

    reached.length = 0;
    expect((await callAs(former, bot, ref)).isError).toBe(false);
    expect(reached).toHaveLength(1);

    await asPlatform(() => setRole(database, former, "user"));
    reached.length = 0;
    const refused = callAs(former, bot, ref);
    await expect(refused).rejects.toThrow(SHARED_ADMIN_ONLY);
    expect(reached).toEqual([]);

    // 再装一次也被拒绝，什么都不写：会话里还写着 admin 也一样，问的是此刻的 `user_roles`。整个应用一次保存
    // 在入口就被「管理员身份没能确认」拦下，另外两条路答的是共用账号那一句。
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    const before = await everything();
    for (const attempt of [grantOne, give])
      expect(await refusal(await attempt(former, sharedToolkit, bot))).toEqual({
        status: 403,
        body: { error: SHARED_ADMIN_ONLY },
      });
    expect(await refusal(await grantBatch(former, sharedToolkit, bot))).toEqual(
      {
        status: 403,
        body: { error: "你的管理员身份没能确认，没有改变任何东西。" },
      },
    );
    expect(await everything()).toEqual(before);
  });

  test("a public Bot nobody owns is the site's own, and uses the shared-account preset", async () => {
    const ref = `${sharedToolkit}/LIST`;
    await holdDirectly(siteBot, "team", ref, "admin");
    reached.length = 0;
    expect((await callAs(personA, siteBot, ref)).isError).toBe(false);
    expect(reached).toHaveLength(1);
  });

  test("a preset that needs no credential goes on a member's bot and is called as usual", async () => {
    const bot = botOf(personB);
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    expect((await give(personB, presetAdminOnly, bot)).status).toBe(200);
    reached.length = 0;
    expect(
      (await callAs(personB, bot, `${presetAdminOnly}/LIST`)).isError,
    ).toBe(false);
    expect(reached).toEqual([
      { url: "https://ledger-team.vendor.example/mcp", actorId: personB },
    ]);
  });
});

describe("ownerApps", () => {
  test("ownerApps off refuses adding and installing", async () => {
    const real = controls.enterpriseControls();
    const spy = spyOn(controls, "enterpriseControls").mockReturnValue({
      ...real,
      capabilityFor: async (userId: string, capability: string) =>
        !(userId === personA && capability === "ownerApps"),
    } as never);
    try {
      const before = await everything();
      for (const [path, body] of [
        ["/servers", { key: "deepwiki" }],
        [
          "/servers/custom",
          {
            id: `${suite}-off`,
            title: "Off",
            url: "https://off.vendor.example/mcp",
          },
        ],
      ] as const)
        expect(
          await answer(await request(personA, "POST", path, body)),
        ).toEqual({ status: 403, body: { error: OWNER_APPS_OFF } });
      for (const app of [ownOfA, presetAdminOnly])
        for (const attempt of [grantOne, grantBatch, give])
          expect(
            await refusal(await attempt(personA, app, botOf(personA))),
          ).toEqual({ status: 403, body: { error: OWNER_APPS_OFF } });
      expect(await everything()).toEqual(before);

      // 只关了 A：B 照常装。
      await asPlatform(() =>
        database
          .delete(pluginGrants)
          .where(eq(pluginGrants.agentId, botOf(personB))),
      );
      expect(
        (await grantOne(personB, presetAdminOnly, botOf(personB))).status,
      ).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("grants are keyed by catalogue key", () => {
  test("a member's own row keeps winning after a preset with the same key appears", async () => {
    const botA = botOf(personA);
    const botB = botOf(personB);
    const ref = `${sharedKey}/web_search`;

    // A 先加了自己的一份，存了自己的令牌，装给自己的员工。
    const added = await request(personA, "POST", "/servers", {
      key: sharedKey,
    });
    expect(added.status).toBe(200);
    const ownId = ((await added.json()) as { server: { id: string } }).server
      .id;
    expect(ownId.startsWith("own-")).toBeTrue();
    expect(
      (
        await request(personA, "POST", `/servers/${ownId}/token`, {
          token: `sk-${suite}-a`,
        })
      ).status,
    ).toBe(200);
    await asPlatform(() =>
      database.insert(mcpTools).values({
        serverId: ownId,
        tenantId: personA,
        name: "web_search",
        description: "A's search.",
        effect: "read",
      }),
    );
    expect(
      (
        await request(personA, "POST", "/grants", {
          kind: "mcp",
          ref,
          agentId: botA,
        })
      ).status,
    ).toBe(200);

    // 管理员看不到 A 的行，把同一个目录条目加成站点预置：不被拒绝。
    const preset = await request(admin, "POST", "/servers", {
      key: sharedKey,
      target: "preset",
    });
    expect(preset.status).toBe(200);
    expect(
      (
        await request(admin, "POST", `/servers/team:${sharedKey}/token`, {
          token: `sk-${suite}-team`,
        })
      ).status,
    ).toBe(200);
    await asPlatform(() =>
      database.insert(mcpTools).values({
        serverId: `team:${sharedKey}`,
        tenantId: "team",
        name: "web_search",
        description: "The site's search.",
        effect: "read",
      }),
    );

    // A 的授予照旧由 A 自己的行应答：员工只拿到一份动作，是 A 那一行的，调用带 A 自己的令牌。
    expect(await grantsOn(botA)).toContainEqual([ref, "owner"]);
    const offered = await runAsTenant(personA, () => store.listForAgent(botA));
    expect(
      offered.tools
        .filter((tool) => tool.ref === ref)
        .map((tool) => tool.description),
    ).toEqual(["A's search."]);
    reached.length = 0;
    expect((await callAs(personA, botA, ref)).isError).toBe(false);
    expect(reached.map((call) => call.token)).toEqual([`sk-${suite}-a`]);

    // 再装一次也还是 A 自己的那一行（批量保存按那一行的动作核对）。
    expect(
      (
        await request(
          personA,
          "POST",
          `/for/${botA}/apps/${sharedKey}/grants`,
          {
            add: [ref],
            remove: [],
          },
        )
      ).status,
    ).toBe(200);
    reached.length = 0;
    expect((await callAs(personA, botA, ref)).isError).toBe(false);
    expect(reached.map((call) => call.token)).toEqual([`sk-${suite}-a`]);

    // 别人读不到 A 的行，应答他们的是预置。预置带的是站点的令牌，所以只给管理员的员工（规格 §5.2）：
    // 成员 B 装不上，已经装上的在调用时拒绝，令牌不出站。
    const before = await everything();
    for (const attempt of [grantOne, grantBatch, give])
      expect(await refusal(await attempt(personB, sharedKey, botB))).toEqual({
        status: 403,
        body: { error: SHARED_ADMIN_ONLY },
      });
    expect(await everything()).toEqual(before);
    await holdDirectly(botB, personB, ref, "admin");
    reached.length = 0;
    await expect(callAs(personB, botB, ref)).rejects.toThrow(SHARED_ADMIN_ONLY);
    expect(reached).toEqual([]);

    // 管理员的员工照常用，带站点的令牌。
    const botAdmin = botOf(admin);
    expect(
      (
        await request(admin, "POST", "/grants", {
          kind: "mcp",
          ref,
          agentId: botAdmin,
        })
      ).status,
    ).toBe(200);
    reached.length = 0;
    expect((await callAs(admin, botAdmin, ref)).isError).toBe(false);
    expect(reached.map((call) => call.token)).toEqual([`sk-${suite}-team`]);
  });
});

describe("a member's own copy beside a preset", () => {
  /** 预置存的是站点令牌：成员装不上，就另加自己的一份（用户 2026-12-04 定）。 */
  test("over a preset on the site's token, a member adds their own copy and their Bot calls with their own token", async () => {
    const botB = botOf(personB);
    const ref = `${sharedKey}/web_search`;
    // 站点令牌的预置在（上一节加的；单独跑这一条时在这里补上）。
    if (!(await asPlatform(() => serverIds([`team:${sharedKey}`]))).length) {
      expect(
        (
          await request(admin, "POST", "/servers", {
            key: sharedKey,
            target: "preset",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(admin, "POST", `/servers/team:${sharedKey}/token`, {
            token: `sk-${suite}-team`,
          })
        ).status,
      ).toBe(200);
    }

    // 市场：B 还没有自己的一份，这一项是「先添加」，不是「只给管理员的员工用」。
    const market = (await (
      await request(personB, "GET", "/market")
    ).json()) as {
      items: { ref: string; action: unknown }[];
    };
    expect(market.items.find((item) => item.ref === sharedKey)?.action).toEqual(
      { kind: "add-first", appKey: sharedKey, besideSitePreset: true },
    );

    // 列表上这一行标着用站点账号，页面据此让成员加自己的一份。
    const listed = (await (await request(personB, "GET", "")).json()) as {
      servers: { id: string; siteAccount: boolean }[];
    };
    expect(
      listed.servers.find((server) => server.id === `team:${sharedKey}`)
        ?.siteAccount,
    ).toBeTrue();

    // 加自己的一份：不再 409，写的是 B 名下的 own- 行。
    const added = await answer(
      await request(personB, "POST", "/servers", { key: sharedKey }),
    );
    expect(added.status).toBe(200);
    const ownId = (added.body as { server: { id: string } }).server.id;
    expect(ownId.startsWith("own-")).toBeTrue();
    expect(
      (
        await request(personB, "POST", `/servers/${ownId}/token`, {
          token: `sk-${suite}-b`,
        })
      ).status,
    ).toBe(200);
    await asPlatform(() =>
      database.insert(mcpTools).values({
        serverId: ownId,
        tenantId: personB,
        name: "web_search",
        description: "B's search.",
        effect: "read",
      }),
    );

    // B 自己装给自己的员工，调用走 B 自己的令牌，站点令牌不出站。
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, botB)),
    );
    expect(
      (
        await request(personB, "POST", "/grants", {
          kind: "mcp",
          ref,
          agentId: botB,
        })
      ).status,
    ).toBe(200);
    reached.length = 0;
    expect((await callAs(personB, botB, ref)).isError).toBe(false);
    expect(reached.map((call) => call.token)).toEqual([`sk-${suite}-b`]);

    // 加了以后市场按他自己那份读：能装。
    const after = (await (await request(personB, "GET", "/market")).json()) as {
      items: { ref: string; action: { kind: string } }[];
    };
    expect(
      after.items.find((item) => item.ref === sharedKey)?.action.kind,
    ).toBe("install");
  });

  test("over a preset anyone can install, adding one's own copy is still 409 with the sentence", async () => {
    const key = "deepwiki";
    const before = await asPlatform(() => serverIds([`team:${key}`]));
    if (!before.length)
      expect(
        (await request(admin, "POST", "/servers", { key, target: "preset" }))
          .status,
      ).toBe(200);
    try {
      expect(
        await answer(await request(personB, "POST", "/servers", { key })),
      ).toEqual({
        status: 409,
        body: { error: "站点已经提供了这个应用，直接装给员工就行。" },
      });
    } finally {
      if (!before.length)
        await asPlatform(() =>
          database.delete(mcpServers).where(eq(mcpServers.id, `team:${key}`)),
        );
    }
  });
});

describe("taking an app off one's own bot", () => {
  test("takes the administrator's grant on the same app too", async () => {
    const bot = botOf(personA);
    await asPlatform(() =>
      database.delete(pluginGrants).where(eq(pluginGrants.agentId, bot)),
    );
    await asPlatform(() =>
      database.insert(mcpTools).values({
        serverId: presetAdminOnly,
        tenantId: "team",
        name: "SEND",
        description: "Sends.",
        effect: "write",
      }),
    );
    // 主人自己装的只读动作，和管理员当初给的写动作，在同一个应用上。
    expect((await give(personA, presetAdminOnly, bot)).status).toBe(200);
    await holdDirectly(bot, personA, `${presetAdminOnly}/SEND`, "admin");

    const taken = await answer(
      await request(
        personA,
        "DELETE",
        `/for/${bot}/apps/${presetAdminOnly}/give`,
      ),
    );
    expect(taken.status).toBe(200);
    expect(
      ((taken.body as { revoked: string[] }).revoked ?? []).sort(),
    ).toEqual([`${presetAdminOnly}/LIST`, `${presetAdminOnly}/SEND`]);
    expect(await grantsOn(bot)).toEqual([]);
  });
});
