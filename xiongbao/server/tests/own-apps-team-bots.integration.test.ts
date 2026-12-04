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
  auditEvents,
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
  TEAM_BOT_CONSENT_MARKER,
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
 * - 别人的公开员工按发布员工处理（用户 2026-12-04 定）：别人用时只认站点预置、用调用人自己的账号、第一次
 *   用某个应用先弹同意卡片；调用人只有自己的一份、没有预置就找不到。主人给自己的公开员工装自己的应用照常
 *   可以，只对主人自己生效；主人用自己的公开员工，本人行优先。
 * - 上线时普通用户已经发布的员工退回主人，只做一次：再跑什么都不变；第一次有退回失败的也记下「做过」。之后
 *   被降级的管理员发布过的员工不动，他只是不能再发布新的。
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
/** 上线前普通用户发布、退回时失败的员工。 */
const memberStuck = `${suite}-member-stuck`;
/** 普通用户自己的公开员工（没有发布）。 */
const memberPublic = `${suite}-member-public`;
const bots = [
  adminBot,
  formerBot,
  formerSecondBot,
  memberBot,
  memberPublished,
  memberStuck,
  memberPublic,
];

/** 管理员自己的应用（按地址加的那种）。 */
const ownOfAdmin = `own-${randomUUID()}`;
/** 站点预置：不用凭据。 */
const preset = `${suite}-preset`;
/** 队友自己有一份、站点也有预置的目录条目：要令牌，令牌分得出是谁的。 */
const sharedKey = "bailian-websearch";
/** 普通用户的公开员工上用的目录条目：免登录（站点账号的预置只给管理员的员工用）。站点有预置。 */
const docsKey = "cloudflare-docs";
const docsRef = `${docsKey}/search_cloudflare_documentation`;
/** 只有队友自己一份、站点没有预置的目录条目。 */
const wikiKey = "deepwiki";
const wikiRef = `${wikiKey}/read_wiki_structure`;
/** 普通用户自己的应用（按地址加的那种）。 */
const ownOfMember = `own-${randomUUID()}`;
const teamRows = [preset, `team:${sharedKey}`, `team:${docsKey}`];
/** 这一组存过的站点令牌（凭据编号），清理时删掉。 */
const teamCredentials: string[] = [];

const ADMIN_ONLY = "只有管理员能把员工发布给大家。";
const PRESETS_ONLY = "发布出去的员工和别人的公开员工只能用站点预置的应用。";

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
  [teammate, new Set([docsKey])],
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

/** 一位已经在 `team` 里的员工，主人是普通用户：`published` 时带发布行，否则是公开员工。 */
async function memberTeamBot(id: string, published: boolean) {
  await database.insert(agents).values({
    id,
    tenantId: "team",
    name: `Researcher ${id}`,
    type: "built_in",
    configuration: {},
  });
  await database.insert(agentProfiles).values({
    agentId: id,
    tenantId: "team",
    ownerUserId: member,
    title: id,
    roleDescription: published ? "普通用户发布过的员工" : "普通用户的公开员工",
    avatarSeed: id,
    visibility: published ? "private" : "public",
  });
  if (published)
    await database.insert(teamBotPublications).values({
      agentId: id,
      publishedBy: member,
      audience: "team",
      tenantId: "team",
    });
}

/** 加一份自己的目录应用，并把地址改成分得出是谁的（`own-` 行连自己存的地址）。 */
async function addOwnCopy(actor: string, key: string, url: string) {
  const added = await pluginRequest(actor, "POST", "/servers", { key });
  expect(added.status).toBe(200);
  const id = ((await added.json()) as { server: { id: string } }).server.id;
  expect(id.startsWith("own-")).toBeTrue();
  await asPlatform(() =>
    database.update(mcpServers).set({ url }).where(eq(mcpServers.id, id)),
  );
  return id;
}

/** 一位员工上的这个动作，`actor` 看得到时的说明。 */
const offeredTo = async (actor: string, bot: string, ref: string) =>
  (await runAsTenant(actor, () => store.listForAgent(bot))).tools
    .filter((tool) => tool.ref === ref)
    .map((tool) => tool.description);

/** `actor` 在自己的帧里调用这位员工的这个动作，用他自己的账号。 */
const callAs = (actor: string, bot: string, ref: string) =>
  runAsTenant(actor, () =>
    store.callTool({
      ref,
      args: {},
      botId: bot,
      actorId: actor,
      credentialActorId: actor,
      initiator: { kind: "person" },
    }),
  );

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
    await memberTeamBot(memberPublished, true);
    await memberTeamBot(memberPublic, false);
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
      {
        id: ownOfMember,
        tenantId: member,
        title: "Member's ledger",
        vendor: "Custom",
        url: "https://ledger-member.vendor.example/mcp",
        provenance: "custom",
      },
    ]);
    for (const [serverId, tenantId] of [
      [ownOfAdmin, admin],
      [preset, "team"],
      [ownOfMember, member],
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
      const ours = or(
        inArray(mcpServers.tenantId, everyone),
        inArray(mcpServers.id, teamRows),
        like(mcpServers.addedBy, `${suite}-%`),
      );
      /*
       * 团队行存的令牌按目录键记（`provider` 是 `bailian-websearch`，不是行的编号 `team:bailian-websearch`），
       * 所以按行指着的凭据和存令牌时记下的编号删，删行之前先读出来。不然每跑一次就在共用的测试库里留一条
       * 没有主人的团队令牌。
       */
      const held = (
        await database
          .select({ credentialId: mcpServers.credentialId })
          .from(mcpServers)
          .where(ours)
      )
        .flatMap((row) => (row.credentialId ? [row.credentialId] : []))
        .concat(teamCredentials);
      await database.delete(mcpServers).where(ours);
      await database
        .delete(credentials)
        .where(
          or(
            inArray(credentials.tenantId, everyone),
            and(
              eq(credentials.tenantId, "team"),
              inArray(credentials.provider, teamRows),
            ),
            ...(held.length ? [inArray(credentials.id, held)] : []),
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
    // 撤掉的那条和别处撤授予一样留一行轨迹（`plugin_revoked`），说是谁、哪位员工、哪个动作。
    const trail = await asPlatform(() =>
      database
        .select({
          payload: auditEvents.payload,
          tenantId: auditEvents.tenantId,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.eventType, "configuration.changed"),
            eq(auditEvents.targetId, `${ownOfAdmin}/LIST`),
          ),
        ),
    );
    expect(
      trail
        .map((row) => row.payload as Record<string, unknown>)
        .filter((payload) => payload.change === "plugin_revoked"),
    ).toEqual([
      {
        actor: admin,
        change: "plugin_revoked",
        kind: "mcp",
        ref: `${ownOfAdmin}/LIST`,
        bot: adminBot,
        reason: "published",
      },
    ]);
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
    // 记下这条站点令牌：之后的测试可能把它换掉或撤掉，行就不再指着它了，清理时按这里记的删。
    const [teamToken] = await asPlatform(() =>
      database
        .select({ credentialId: mcpServers.credentialId })
        .from(mcpServers)
        .where(eq(mcpServers.id, `team:${sharedKey}`)),
    );
    if (teamToken?.credentialId) teamCredentials.push(teamToken.credentialId);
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

describe("another person's public bot is used like a published one", () => {
  test("a teammate gets the site preset, their own account, and a consent card first", async () => {
    // 队友自己有一份，站点也有预置（管理员后加的）；队友连过这个应用。主人也有自己的一份（最后一条测试用）。
    const teammateCopy = await addOwnCopy(
      teammate,
      docsKey,
      `https://docs-${suite}-teammate.vendor.example/mcp`,
    );
    const memberCopy = await addOwnCopy(
      member,
      docsKey,
      `https://docs-${suite}-member.vendor.example/mcp`,
    );
    expect(
      (
        await pluginRequest(admin, "POST", "/servers", {
          key: docsKey,
          target: "preset",
        })
      ).status,
    ).toBe(200);
    const tool = docsRef.split("/")[1] ?? "";
    await asPlatform(() =>
      database.insert(mcpTools).values([
        {
          serverId: teammateCopy,
          tenantId: teammate,
          name: tool,
          description: "The teammate's own docs.",
          effect: "read",
        },
        {
          serverId: memberCopy,
          tenantId: member,
          name: tool,
          description: "The member's own docs.",
          effect: "read",
        },
        {
          serverId: `team:${docsKey}`,
          tenantId: "team",
          name: tool,
          description: "The site's docs.",
          effect: "read",
        },
      ]),
    );
    // 主人把预置装给自己的公开员工。
    const granted = await pluginRequest(member, "POST", "/grants", {
      kind: "mcp",
      ref: docsRef,
      agentId: memberPublic,
    });
    expect(granted.status).toBe(200);

    // 队友看到的是预置那一行。
    expect(await offeredTo(teammate, memberPublic, docsRef)).toEqual([
      "The site's docs.",
    ]);

    // 第一次用：先弹同意卡片，什么都不发。同意一次以后，用的是队友自己的账号。
    const whose = () =>
      runAsTenant(teammate, () =>
        teamBots.credentialActorFor(teammate, memberPublic)(docsRef),
      );
    await expect(whose()).rejects.toThrow(TEAM_BOT_CONSENT_MARKER);
    await runAsTenant(teammate, () =>
      teamBots.consent(
        { id: teammate, role: "user" },
        memberPublic,
        docsKey,
        "allow_once",
      ),
    );
    expect(await whose()).toBe(teammate);

    // 调用解析到预置：连目录的地址，不是队友自己那一份的地址。
    reached.length = 0;
    expect((await callAs(teammate, memberPublic, docsRef)).isError).toBe(false);
    expect(reached.map((call) => call.url)).toEqual([
      "https://docs.mcp.cloudflare.com/mcp",
    ]);
  });

  test("a caller with only their own copy and no site preset is told it is not found", async () => {
    const [existing] = await asPlatform(() =>
      database
        .select({ id: mcpServers.id })
        .from(mcpServers)
        .where(eq(mcpServers.id, `team:${wikiKey}`)),
    );
    expect(existing).toBeUndefined();
    const teammateCopy = await addOwnCopy(
      teammate,
      wikiKey,
      `https://wiki-${suite}-teammate.vendor.example/mcp`,
    );
    await asPlatform(async () => {
      await database.insert(mcpTools).values({
        serverId: teammateCopy,
        tenantId: teammate,
        name: wikiRef.split("/")[1] ?? "",
        description: "The teammate's own wiki.",
        effect: "read",
      });
      // 授予直接在员工身上：主人的公开员工、管理员发布的员工各一条。
      await database.insert(pluginGrants).values([
        {
          tenantId: "team",
          kind: "mcp",
          ref: wikiRef,
          agentId: memberPublic,
          grantedBy: member,
          grantedAs: "owner",
        },
        {
          tenantId: "team",
          kind: "mcp",
          ref: wikiRef,
          agentId: adminBot,
          grantedBy: admin,
          grantedAs: "admin",
        },
      ]);
    });

    for (const bot of [memberPublic, adminBot]) {
      expect(await offeredTo(teammate, bot, wikiRef)).toEqual([]);
      reached.length = 0;
      await expect(callAs(teammate, bot, wikiRef)).rejects.toThrow(
        `${wikiKey} is not a server this deployment will connect to.`,
      );
      expect(reached).toEqual([]);
    }
  });

  test("the owner's own app on their public bot works for the owner only", async () => {
    const ref = `${ownOfMember}/LIST`;
    // 主人给自己的公开员工装自己的应用：不拒绝。
    expect((await grantOne(member, ownOfMember, memberPublic)).status).toBe(
      200,
    );

    reached.length = 0;
    expect((await callAs(member, memberPublic, ref)).isError).toBe(false);
    expect(reached.map((call) => call.url)).toEqual([
      "https://ledger-member.vendor.example/mcp",
    ]);
    expect(await offeredTo(member, memberPublic, ref)).toEqual(["Lists."]);

    // 别人用：找不到，什么都不发。
    expect(await offeredTo(teammate, memberPublic, ref)).toEqual([]);
    reached.length = 0;
    await expect(callAs(teammate, memberPublic, ref)).rejects.toThrow(
      `${ownOfMember} is not a server this deployment will connect to.`,
    );
    expect(reached).toEqual([]);

    // 管理员给它装管理员自己的应用：装不上（在主人的帧里做，管理员自己的应用那里读不到）。
    const before = await grantsOn(memberPublic);
    expect((await grantOne(admin, ownOfAdmin, memberPublic)).status).toBe(403);
    expect(await grantsOn(memberPublic)).toEqual(before);
  });

  test("the owner using their own public bot gets their own row first", async () => {
    expect(await offeredTo(member, memberPublic, docsRef)).toEqual([
      "The member's own docs.",
    ]);
    expect(
      await runAsTenant(member, () =>
        teamBots.credentialActorFor(member, memberPublic)(docsRef),
      ),
    ).toBe(member);
    reached.length = 0;
    expect((await callAs(member, memberPublic, docsRef)).isError).toBe(false);
    expect(reached.map((call) => call.url)).toEqual([
      `https://docs-${suite}-member.vendor.example/mcp`,
    ]);
    // 队友仍是预置。
    expect(await offeredTo(teammate, memberPublic, docsRef)).toEqual([
      "The site's docs.",
    ]);
  });
});

describe("going live", () => {
  test("members' published bots are returned to their owners, twice is a no-op", async () => {
    await forgetMarker();
    const info = spyOn(console, "info").mockImplementation(() => {});
    let first: { returned: string[]; failed: string[] };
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
          failed: first.failed,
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
      failed: [],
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

  test("a demoted administrator's published bots stay, even after a run where a return failed", async () => {
    await publishAs(former, formerBot);
    // 普通用户发布的又一位员工，这次退回会失败。
    await asPlatform(() => memberTeamBot(memberStuck, true));
    await forgetMarker();
    // 每一次退回都在事务里做：这一回事务都开不成。
    const failing = new Proxy(database, {
      get: (target, property) =>
        property === "transaction"
          ? () => Promise.reject(new Error("boom"))
          : Reflect.get(target, property),
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const info = spyOn(console, "info").mockImplementation(() => {});
    let first: { returned: string[]; failed: string[] };
    let warned: unknown[][];
    try {
      first = await asPlatform(() => returnMembersTeamBots(failing));
      warned = [...warn.mock.calls];
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
    expect(first.returned).toEqual([]);
    expect(first.failed).toContain(memberStuck);
    expect(first.failed).not.toContain(formerBot);
    expect(warned).toContainEqual([
      JSON.stringify({
        type: "team-bots-return-failed",
        bot: memberStuck,
        errorType: "Error",
      }),
    ]);
    // 失败的那位还发布着，等人处理；记号照样记下了，失败的编号也在里面。
    expect((await stateOf(memberStuck)).published).toBeTrue();
    const [marker] = await asPlatform(() =>
      database
        .select({ value: enterpriseSettings.value })
        .from(enterpriseSettings)
        .where(eq(enterpriseSettings.key, MEMBERS_RETURNED_SETTING)),
    );
    expect(
      (marker?.value as { failed?: string[] } | undefined)?.failed,
    ).toContain(memberStuck);

    // 退回之后把一位管理员降级、再跑一次：他发布的员工不动。
    await asPlatform(() => setRole(database, former, "user"));
    expect(await asPlatform(() => returnMembersTeamBots(database))).toEqual({
      returned: [],
      failed: [],
    });
    expect(await stateOf(formerBot)).toEqual({
      agent: "team",
      profile: "team",
      published: true,
    });
    expect((await stateOf(memberStuck)).published).toBeTrue();
    await expect(publishAs(former, formerSecondBot)).rejects.toThrow(
      ADMIN_ONLY,
    );
    expect((await stateOf(formerSecondBot)).published).toBeFalse();
  });
});

describe("installing a preset on a published bot when the caller also owns the key", () => {
  test("the card and /give answer with the preset, not the caller's own copy", async () => {
    // 反向冲突：管理员自己先有一份（站点预置是后来加的，所以直接写行），站点也有预置（上一组测试加的）。
    const ownCopy = `own-${randomUUID()}`;
    await asPlatform(async () => {
      await database.insert(mcpServers).values({
        id: ownCopy,
        tenantId: admin,
        catalogueKey: docsKey,
        title: "Admin's own docs",
        vendor: "Cloudflare",
        url: `https://docs-${suite}-admin.vendor.example/mcp`,
        provenance: "first-party",
      });
      await database.insert(mcpTools).values({
        serverId: ownCopy,
        tenantId: admin,
        name: docsRef.split("/")[1] ?? "",
        description: "The admin's own docs.",
        effect: "read",
      });
    });
    expect((await stateOf(adminBot)).published).toBeTrue();

    // 卡片在发布出去的员工上读的是预置那一行，和调用一样。
    const inspected = await runAsTenant(admin, () =>
      store.inspectApp({
        app: docsKey,
        agentId: adminBot,
        userId: admin,
        composioConfigured: false,
      }),
    );
    expect(inspected?.answeringId).toBe(`team:${docsKey}`);
    expect(inspected?.preset).toBeTrue();
    expect(inspected?.own).toBeFalse();

    // 主人自己装：装的是预置，不因为他自己也有一份而被拒。
    const given = await give(admin, docsKey, adminBot);
    expect(given.status).toBe(200);
    expect(await grantsOn(adminBot)).toContainEqual([docsRef, "team"]);
  });
});
