import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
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
  enterpriseSettings,
  mcpServers,
  mcpTools,
  pluginGrants,
} from "../src/db/schema";
import { teamBotPublications } from "../src/db/schema/team-bots";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";
import {
  MEMBERS_RETURNED_SETTING,
  returnMembersTeamBots,
} from "../src/team-bots/return-members-bots";
import { createTeamBotRoutes } from "../src/team-bots/routes";
import {
  createTeamBots,
  TeamBotForbiddenError,
} from "../src/team-bots/team-bots";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 团队员工只给管理员发布（规格 §5.2a，用户选甲）：
 *
 * - 普通用户发布被拒绝，发布列表里也没有可发布的员工。
 * - 管理员发布时，员工身上指向本人应用（`own-` 行）的授予撤掉，站点预置的留着；发布出去以后，本人应用
 *   装不上去（三条路一样）。
 * - 队友调用管理员发布的员工：应用只按站点预置解析，不用队友自己同一目录键的那一行；用的是队友自己的账号
 *   （`credentialActorFor` 答调用人），不是发布者的。
 * - 上线时普通用户已经发布的员工退回主人，只做一次：再跑什么都不变。之后被降级的管理员发布过的员工不动，
 *   他只是不能再发布新的。
 *
 * 厂商一个都不连：`fetch` 答 500，`callVendor` 只记下这次调用带了什么令牌。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const suite = `oatb-${randomUUID().slice(0, 8)}`;
const admin = `${suite}-admin`;
/** 一开始是管理员，测试里被降级。 */
const former = `${suite}-former`;
const member = `${suite}-member`;
const teammate = `${suite}-teammate`;
const people = [member, teammate];

const adminBot = `${suite}-admin-bot`;
const formerBot = `${suite}-former-bot`;
const formerSecondBot = `${suite}-former-bot-2`;
const memberBot = `${suite}-member-bot`;
/** 上线前普通用户已经发布出去的员工。 */
const memberPublished = `${suite}-member-published`;
const bots = [adminBot, formerBot, formerSecondBot, memberBot, memberPublished];

/** 管理员自己的应用（按地址加的那种）。 */
const ownOfAdmin = `own-${randomUUID()}`;
/** 站点预置：不用凭据。 */
const preset = `${suite}-preset`;
/** 队友自己有一份、站点也有预置的目录条目：要令牌，令牌分得出是谁的。 */
const sharedKey = "bailian-websearch";
const teamRows = [preset, `team:${sharedKey}`];

const ADMIN_ONLY = "只有管理员能把员工发布给大家。";
const PRESETS_ONLY = "发布出去的员工只能用站点预置的应用。";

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
  sharedUse: async () => ({ allowed: true }),
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});
/** 每人自己连了账号的应用，给 `credentialActorFor` 读。发布者连了，队友没连。 */
const connected = new Map<string, Set<string>>([
  [admin, new Set([sharedKey, preset])],
]);
const teamBots = createTeamBots({
  database,
  connectedServers: async (userId) => connected.get(userId) ?? new Set(),
});

const roleOf = (actorId: string) =>
  actorId === admin || actorId === former ? "admin" : "user";

function session(actorId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (context, next) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: roleOf(actorId),
    } as never);
    await runAsTenant(actorId, () => next());
  };
}

const pluginRequest = (
  actor: string,
  method: string,
  path: string,
  body?: unknown,
) =>
  new Hono()
    .route(
      "/api/plugins",
      createPluginRoutes(
        store,
        session(actor),
        async () => true,
        undefined,
        undefined,
        adminScope,
      ),
    )
    .request(`/api/plugins${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

const teamBotRequest = (
  actor: string,
  method: string,
  path: string,
  body?: unknown,
) =>
  new Hono()
    .route(
      "/api/team-bots",
      createTeamBotRoutes(teamBots, session(actor), adminScope),
    )
    .request(`/api/team-bots${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

const toTeam = { audience: "team" as const, emails: [], groups: [] };
const publishAs = (actor: string, bot: string) =>
  runAsTenant(actor, () =>
    teamBots.publish({ id: actor, role: roleOf(actor) }, bot, toTeam),
  );

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

const grantOne = (actor: string, app: string, bot: string) =>
  pluginRequest(actor, "POST", "/grants", {
    kind: "mcp",
    ref: `${app}/LIST`,
    agentId: bot,
  });
const grantBatch = (actor: string, app: string, bot: string) =>
  pluginRequest(actor, "POST", `/for/${bot}/apps/${app}/grants`, {
    add: [`${app}/LIST`],
    remove: [],
  });
const give = (actor: string, app: string, bot: string) =>
  pluginRequest(actor, "POST", `/for/${bot}/apps/${app}/give`);

const refusal = async (response: Response) => ({
  status: response.status,
  error: ((await response.json()) as { error?: string }).error,
});

/** 一位员工持有的授予：[ref, 印记]。 */
const grantsOn = (bot: string) =>
  asPlatform(async () =>
    (
      await database
        .select({ ref: pluginGrants.ref, tenantId: pluginGrants.tenantId })
        .from(pluginGrants)
        .where(eq(pluginGrants.agentId, bot))
    )
      .map((row) => [row.ref, row.tenantId])
      .sort(),
  );

/** 员工的印记（`agents`、`agent_profiles`）和它有没有发布。 */
const stateOf = (bot: string) =>
  asPlatform(async () => {
    const [agent] = await database
      .select({ tenantId: agents.tenantId })
      .from(agents)
      .where(eq(agents.id, bot));
    const [profile] = await database
      .select({ tenantId: agentProfiles.tenantId })
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, bot));
    const published = await database
      .select({ agentId: teamBotPublications.agentId })
      .from(teamBotPublications)
      .where(eq(teamBotPublications.agentId, bot));
    return {
      agent: agent?.tenantId,
      profile: profile?.tenantId,
      published: published.length === 1,
    };
  });

/** 一位私人员工，主人是 `owner`，有名字和说明，能发布。 */
async function privateBot(id: string, owner: string) {
  await database.insert(agents).values({
    id,
    tenantId: owner,
    name: `Researcher ${id}`,
    type: "built_in",
    configuration: {},
  });
  await database.insert(agentProfiles).values({
    agentId: id,
    tenantId: owner,
    ownerUserId: owner,
    title: id,
    roleDescription: "测试员工",
    avatarSeed: id,
    visibility: "private",
  });
}

const forgetMarker = () =>
  asPlatform(() =>
    database
      .delete(enterpriseSettings)
      .where(eq(enterpriseSettings.key, MEMBERS_RETURNED_SETTING)),
  );

const realFetch = globalThis.fetch;
let releaseAdmins: (() => Promise<void>) | undefined;

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmins = await seedAdministrator(database, admin, former);
  await asPlatform(async () => {
    await seedPeople(database, people);
    await privateBot(adminBot, admin);
    await privateBot(formerBot, former);
    await privateBot(formerSecondBot, former);
    await privateBot(memberBot, member);
    // 上线前普通用户发布出去的员工：已经在 `team` 里，带一条授予。
    await database.insert(agents).values({
      id: memberPublished,
      tenantId: "team",
      name: `Researcher ${memberPublished}`,
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: memberPublished,
      tenantId: "team",
      ownerUserId: member,
      title: memberPublished,
      roleDescription: "普通用户发布过的员工",
      avatarSeed: memberPublished,
      visibility: "private",
    });
    await database.insert(teamBotPublications).values({
      agentId: memberPublished,
      publishedBy: member,
      audience: "team",
      tenantId: "team",
    });
    await database.insert(pluginGrants).values({
      tenantId: "team",
      kind: "mcp",
      ref: `${preset}/LIST`,
      agentId: memberPublished,
      grantedBy: member,
      grantedAs: "owner",
    });
    await database.insert(mcpServers).values([
      {
        id: ownOfAdmin,
        tenantId: admin,
        title: "Admin's ledger",
        vendor: "Custom",
        url: "https://ledger-admin.vendor.example/mcp",
        provenance: "custom",
      },
      {
        id: preset,
        tenantId: "team",
        title: "Team ledger",
        vendor: "Custom",
        url: "https://ledger-team.vendor.example/mcp",
        provenance: "custom",
      },
    ]);
    for (const [serverId, tenantId] of [
      [ownOfAdmin, admin],
      [preset, "team"],
    ] as const)
      await database.insert(mcpTools).values({
        serverId,
        tenantId,
        name: "LIST",
        description: "Lists.",
        effect: "read",
      });
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  try {
    await forgetMarker();
    await asPlatform(async () => {
      await database.delete(agents).where(inArray(agents.id, bots));
      const everyone = [...people, admin, former];
      await database
        .delete(mcpTools)
        .where(
          or(
            inArray(mcpTools.serverId, teamRows),
            inArray(mcpTools.tenantId, everyone),
          ),
        );
      await database
        .delete(mcpServers)
        .where(
          or(
            inArray(mcpServers.tenantId, everyone),
            inArray(mcpServers.id, teamRows),
            like(mcpServers.addedBy, `${suite}-%`),
          ),
        );
      await database
        .delete(credentials)
        .where(
          or(
            inArray(credentials.tenantId, everyone),
            and(
              eq(credentials.tenantId, "team"),
              inArray(credentials.provider, teamRows),
            ),
          ),
        );
      await removePeople(database, people);
    });
    await releaseAdmins?.();
  } finally {
    await database.$client.close();
  }
});

describe("only an administrator publishes", () => {
  test("a member cannot publish", async () => {
    expect(
      await refusal(
        await teamBotRequest(member, "PUT", `/${memberBot}/publication`, {
          audience: "team",
        }),
      ),
    ).toEqual({ status: 403, error: ADMIN_ONLY });
    await expect(publishAs(member, memberBot)).rejects.toBeInstanceOf(
      TeamBotForbiddenError,
    );
    expect(await stateOf(memberBot)).toEqual({
      agent: member,
      profile: member,
      published: false,
    });

    // 发布入口：普通用户没有可发布的员工，管理员有。
    const listed = async (actor: string) =>
      (
        (await (await teamBotRequest(actor, "GET", "")).json()) as {
          publishable: { id: string }[];
        }
      ).publishable.map((bot) => bot.id);
    expect(await listed(member)).toEqual([]);
    expect(await listed(admin)).toContain(adminBot);
  });

  test("an admin publishes and own-app grants are removed", async () => {
    for (const app of [ownOfAdmin, preset])
      expect((await grantOne(admin, app, adminBot)).status).toBe(200);
    expect(await grantsOn(adminBot)).toEqual(
      [
        [`${ownOfAdmin}/LIST`, admin],
        [`${preset}/LIST`, admin],
      ].sort(),
    );

    await publishAs(admin, adminBot);

    expect(await stateOf(adminBot)).toEqual({
      agent: "team",
      profile: "team",
      published: true,
    });
    // 本人应用的那条撤掉了，预置的跟着员工进了 `team`；管理员自己的应用本身还在。
    expect(await grantsOn(adminBot)).toEqual([[`${preset}/LIST`, "team"]]);
    expect(
      await runAsTenant(admin, () => store.ownsServer(ownOfAdmin)),
    ).toBeTrue();
  });

  test("an own app cannot be granted to a published bot", async () => {
    const before = await grantsOn(adminBot);
    for (const attempt of [grantOne, grantBatch, give])
      expect(await refusal(await attempt(admin, ownOfAdmin, adminBot))).toEqual(
        { status: 403, error: PRESETS_ONLY },
      );
    expect(await grantsOn(adminBot)).toEqual(before);
    // 预置照常装得上。
    expect((await grantOne(admin, preset, adminBot)).status).toBe(200);
  });
});

describe("a published bot carries site presets only", () => {
  test("a teammate calling an admin's published bot uses their own account", async () => {
    const ref = `${sharedKey}/web_search`;

    // 队友在站点预置出现之前就加了自己的一份，存了自己的令牌（规格 §5.2 的「反向冲突」）。
    const added = await pluginRequest(teammate, "POST", "/servers", {
      key: sharedKey,
    });
    expect(added.status).toBe(200);
    const ownId = ((await added.json()) as { server: { id: string } }).server
      .id;
    expect(ownId.startsWith("own-")).toBeTrue();
    expect(
      (
        await pluginRequest(teammate, "POST", `/servers/${ownId}/token`, {
          token: `sk-${suite}-teammate`,
        })
      ).status,
    ).toBe(200);

    // 之后管理员把同一个目录条目加成站点预置，存站点的令牌。
    expect(
      (
        await pluginRequest(admin, "POST", "/servers", {
          key: sharedKey,
          target: "preset",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await pluginRequest(admin, "POST", `/servers/team:${sharedKey}/token`, {
          token: `sk-${suite}-team`,
        })
      ).status,
    ).toBe(200);
    await asPlatform(() =>
      database.insert(mcpTools).values([
        {
          serverId: ownId,
          tenantId: teammate,
          name: "web_search",
          description: "The teammate's own search.",
          effect: "read",
        },
        {
          serverId: `team:${sharedKey}`,
          tenantId: "team",
          name: "web_search",
          description: "The site's search.",
          effect: "read",
        },
      ]),
    );

    // 管理员把预置装给他发布出去的员工。
    expect(
      (
        await pluginRequest(admin, "POST", "/grants", {
          kind: "mcp",
          ref,
          agentId: adminBot,
        })
      ).status,
    ).toBe(200);

    // 用谁的账号：调用人自己的，不是发布者的（发布者连过这个应用）。
    const whose = await runAsTenant(teammate, () =>
      teamBots.credentialActorFor(teammate, adminBot)(ref),
    );
    expect(whose).toBe(teammate);

    // 队友看到的动作是预置那一行的，调用解析到预置那一行，带站点的令牌，不是队友自己那一行。
    const offered = await runAsTenant(teammate, () =>
      store.listForAgent(adminBot),
    );
    expect(
      offered.tools
        .filter((tool) => tool.ref === ref)
        .map((tool) => tool.description),
    ).toEqual(["The site's search."]);
    reached.length = 0;
    const answer = await runAsTenant(teammate, () =>
      store.callTool({
        ref,
        args: {},
        botId: adminBot,
        actorId: teammate,
        credentialActorId: whose,
        initiator: { kind: "person" },
      }),
    );
    expect(answer.isError).toBe(false);
    expect(reached.map((call) => call.token)).toEqual([`sk-${suite}-team`]);
  });
});

describe("going live", () => {
  test("members' published bots are returned to their owners, twice is a no-op", async () => {
    await forgetMarker();
    const info = spyOn(console, "info").mockImplementation(() => {});
    let first: { returned: string[] };
    let logged: unknown[][];
    try {
      first = await asPlatform(() => returnMembersTeamBots(database));
      logged = [...info.mock.calls];
    } finally {
      info.mockRestore();
    }
    expect(first.returned).toContain(memberPublished);
    expect(first.returned).not.toContain(adminBot);
    // 退回的员工编号写进日志。
    expect(logged).toEqual([
      [
        JSON.stringify({
          type: "team-bots-returned-to-owners",
          bots: first.returned,
        }),
      ],
    ]);

    // 退回主人，变回私人员工：印记、授予都回到主人名下，发布没了。管理员发布的不动。
    expect(await stateOf(memberPublished)).toEqual({
      agent: member,
      profile: member,
      published: false,
    });
    expect(await grantsOn(memberPublished)).toEqual([
      [`${preset}/LIST`, member],
    ]);
    expect((await stateOf(adminBot)).published).toBeTrue();

    // 再跑一次：什么都不变。忘掉「已经做过」再跑，也没有可退回的。
    expect(await asPlatform(() => returnMembersTeamBots(database))).toEqual({
      returned: [],
    });
    await forgetMarker();
    const third = await asPlatform(() => returnMembersTeamBots(database));
    expect(third.returned).not.toContain(memberPublished);
    expect(third.returned).not.toContain(adminBot);
    expect(await stateOf(memberPublished)).toEqual({
      agent: member,
      profile: member,
      published: false,
    });
  });

  test("a demoted administrator's published bots stay; they cannot publish new ones", async () => {
    await publishAs(former, formerBot);
    // 上线那一次已经做过（上一条测试留下了记号）。
    await asPlatform(() => returnMembersTeamBots(database));
    await asPlatform(() => setRole(database, former, "user"));

    expect(await asPlatform(() => returnMembersTeamBots(database))).toEqual({
      returned: [],
    });
    expect(await stateOf(formerBot)).toEqual({
      agent: "team",
      profile: "team",
      published: true,
    });
    await expect(publishAs(former, formerSecondBot)).rejects.toThrow(
      ADMIN_ONLY,
    );
    expect((await stateOf(formerSecondBot)).published).toBeFalse();
  });
});
