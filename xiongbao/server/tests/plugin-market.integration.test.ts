import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MarketItem, MarketPage } from "@xiongbao/shared/plugin-market";
import { eq, inArray } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import * as controls from "../src/admin/controls";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  appAccessRequests,
  deploymentPackages,
  mcpServers,
  mcpTools,
  pluginGrants,
  skills,
  users,
} from "../src/db/schema";
import { teamBotPublications } from "../src/db/schema/team-bots";
import type { ComposioBroker } from "../src/plugins/broker";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore } from "../src/plugins/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 能力市场的汇总接口 `GET /api/plugins/market`（规格 5.6 第 1 条）。
 *
 * 照 `plugin-self-install.integration.test.ts` 搭：真实的路由、真实的 store、真实的租户帧和应用角色；租户照
 * 生产一人一个，管理员带能力（`adminScope`）。管理员、成员甲、成员乙：甲有私有员工 A、自己是主人的公开员工 P，
 * 还有一位包里带来的系统员工 S（主人写着甲，谁也不能改）；乙有员工 B 和自己写的技能；管理员有自己的员工 M。一个不用凭据的站点
 * 预置、一个共用账号（`owner_grants=admin`）的站点预置、一个团队技能；甲和管理员各有一个自己添加的应用。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: {
    readSecret: async () => null,
    create: async () => {
      throw new Error("this suite does not write credentials");
    },
    revoke: async () => {
      throw new Error("this suite does not revoke credentials");
    },
  } as never,
  encryptionKey: "x".repeat(44),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});

const suite = randomUUID().slice(0, 8);
const alice = `user_mk_alice_${suite}`;
const bob = `user_mk_bob_${suite}`;
const adminUser = `user_mk_admin_${suite}`;
const members = [alice, bob];
const emailOf = (id: string) => `${id}@example.test`;
/** 甲的私有员工、甲做主人的公开员工、乙的员工、甲名下的系统员工、管理员的员工；名字按字母序是 A、B、M、P、S。 */
const botA = `agent_mk_a_${suite}`;
const botM = `agent_mk_m_${suite}`;
const botP = `agent_mk_p_${suite}`;
const botB = `agent_mk_b_${suite}`;
const botS = `agent_mk_s_${suite}`;
/** 甲的分身：只出现在甲自己的列表里。 */
const botV = `avatar-${alice}`;
/** 管理员发布出去的员工：只认站点预置（最后一条测试才建）。 */
const botT = `agent_mk_t_${suite}`;
const bots = [botA, botP, botB, botS, botV, botM, botT];
const nameOf: Record<string, string> = {
  [botA]: `A ${suite}`,
  [botB]: `B ${suite}`,
  [botM]: `M ${suite}`,
  [botP]: `P ${suite}`,
  [botS]: `S ${suite}`,
  [botV]: `V ${suite}`,
  [botT]: `T ${suite}`,
};
/** 不用凭据的站点预置：成员自己装（`owner_grants` 不再拦，规格 §5.2）。 */
const listedApp = `mk-listed-${suite}`;
/** 共用账号（Shared）的站点预置，`owner_grants=admin`：只给管理员的员工。 */
const teamSlug = `mkteam_${suite}`;
const teamApp = `composio-${teamSlug}`;
/** 甲自己添加的应用（按地址加的那种）、管理员自己添加的应用。 */
const aliceOwn = `own-${randomUUID()}`;
const adminOwn = `own-${randomUUID()}`;
/** 乙在共用账号的站点预置旁边另加的自己那一份（同一个平台应用，编号 `own-` 排在 `composio-` 后面）。 */
const bobOwnPlatform = `own-${randomUUID()}`;
const apps = [listedApp, teamApp, aliceOwn, adminOwn, bobOwnPlatform];
const toolName = "search";
const teamSkill = `mk-team-skill-${suite}`;
/** 乙自己写的技能：别人的市场里没有它。 */
const bobSkill = `mk-bob-skill-${suite}`;
let packageId = "";
let releaseAdmin: (() => Promise<void>) | undefined;

/** 一个 broker：只为让部署读作「已配置连接应用」，这里不会问它什么。 */
const broker = { listApps: async () => [] } as unknown as ComposioBroker;

/** 请求照生产那样放在这个人自己的帧里（一人一个租户）；管理员的能力由 `adminScope` 按角色表给。 */
function routesAs(actor: { id: string; role: "admin" | "user" } | null) {
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    if (!actor) return context.json({ error: "请先登录。" }, 401);
    context.set("actor", { ...actor, email: emailOf(actor.id) } as never);
    await runAsTenant(actor.id, () => next());
  };
  return createPluginRoutes(
    store,
    requireUser,
    async () => true,
    undefined,
    { broker },
    adminScope,
  );
}

const asAlice = () => routesAs({ id: alice, role: "user" });
const asBob = () => routesAs({ id: bob, role: "user" });
const asAdmin = () => routesAs({ id: adminUser, role: "admin" });

const send = (
  app: ReturnType<typeof routesAs>,
  path: string,
  init?: RequestInit,
): Promise<Response> => Promise.resolve(app.request(path, init));

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function marketOf(app: ReturnType<typeof routesAs>): Promise<MarketPage> {
  const response = await send(app, "/market");
  expect(response.status).toBe(200);
  return (await response.json()) as MarketPage;
}

function itemOf(page: MarketPage, ref: string): MarketItem {
  const found = page.items.find((item) => item.ref === ref);
  if (!found) throw new Error(`no market item ${ref}`);
  return found;
}

/**
 * 还没人加的目录条目（第一个）：站点没有预置、看的人也没加。用站点账号的预置对成员也是「先添加」，所以按
 * 「库里有没有这个应用」挑，不按动作挑。
 */
async function firstAbsent(
  app: ReturnType<typeof routesAs>,
  page: MarketPage,
): Promise<MarketItem | undefined> {
  const listed = (await (await send(app, "")).json()) as {
    servers: { id: string; catalogueKey: string | null }[];
  };
  const present = new Set(
    listed.servers.map((server) => server.catalogueKey ?? server.id),
  );
  return page.items.find(
    (item) => item.action.kind === "add-first" && !present.has(item.ref),
  );
}

/** 一项在一位员工身上的那一格。 */
function onBot(item: MarketItem, agentId: string) {
  return item.bots.find((bot) => bot.agentId === agentId);
}

beforeAll(async () => {
  releaseAdmin = await seedAdministrator(database, adminUser);
  await asPlatform(async () => {
    for (const id of members)
      await database
        .insert(users)
        .values({ id, email: emailOf(id), name: id })
        .onConflictDoNothing();
    // 甲那一份部署包：S 属于它，所以是系统员工。
    const [deploymentPackage] = await database
      .insert(deploymentPackages)
      .values({
        tenantId: alice,
        sourcePath: "test/plugin-market",
        checksum: randomUUID(),
      })
      .returning({ id: deploymentPackages.id });
    packageId = deploymentPackage?.id ?? "";

    // 每位员工在它主人的租户里。
    for (const [id, owner, visibility, fromPackage] of [
      [botA, alice, "private", false],
      [botP, alice, "public", false],
      [botB, bob, "private", false],
      [botS, alice, "private", true],
      [botV, alice, "private", false],
      [botM, adminUser, "private", false],
    ] as const) {
      await database.insert(agents).values({
        id,
        tenantId: owner,
        name: nameOf[id] ?? id,
        type: "built_in",
        configuration: {},
        ...(fromPackage ? { packageId } : {}),
      });
      await database.insert(agentProfiles).values({
        agentId: id,
        tenantId: owner,
        ownerUserId: owner,
        title: "助理",
        roleDescription: "测试用。",
        avatarSeed: id,
        visibility,
      });
    }

    // 团队技能是部署的（`system`），谁的帧都看得见。
    await database.insert(skills).values({
      tenantId: "system",
      id: teamSkill,
      slug: teamSkill,
      ownerUserId: null,
      title: `团队技能 ${suite}`,
      summary: "团队的技能。",
      instructions: "照做。",
      origin: "catalogue",
    });

    // 团队的应用和工具，管理员添加时就是这样盖章的（G01-E P10）。
    await database.insert(mcpServers).values([
      {
        tenantId: "team",
        id: listedApp,
        title: `已上架 ${suite}`,
        vendor: "test",
        url: "https://example.invalid/mcp",
        provenance: "custom",
        addedBy: emailOf(adminUser),
      },
      {
        tenantId: "team",
        id: teamApp,
        title: `团队账号 ${suite}`,
        vendor: "composio",
        url: `composio://${teamSlug}`,
        provenance: "composio",
        authScheme: "OAUTH2",
        accountMode: "shared",
        sharedVendorUserId: `xiongbao-deployment:test:${suite}`,
        sharedConnectedAt: new Date(),
        sharedConnectedBy: adminUser,
        sharedVerified: true,
        ownerGrants: "admin",
        ownerGrantsChosenAt: new Date(),
        addedBy: emailOf(adminUser),
      },
      {
        tenantId: alice,
        id: aliceOwn,
        title: `甲自己的 ${suite}`,
        vendor: "test",
        url: "https://alice.example.invalid/mcp",
        provenance: "custom",
      },
      {
        tenantId: adminUser,
        id: adminOwn,
        title: `管理员自己的 ${suite}`,
        vendor: "test",
        url: "https://admin.example.invalid/mcp",
        provenance: "custom",
      },
    ]);
    await database.insert(mcpTools).values(
      (
        [
          [listedApp, "team"],
          [teamApp, "team"],
          [aliceOwn, alice],
          [adminOwn, adminUser],
        ] as const
      ).map(([serverId, tenantId]) => ({
        tenantId,
        serverId,
        name: toolName,
        description: "搜索。",
        effect: "read",
      })),
    );
  });

  await runAsTenant(bob, () =>
    store.installSkill({
      slug: bobSkill,
      title: `乙的技能 ${suite}`,
      summary: "乙自己写的。",
      instructions: "照我的做。",
      ownerUserId: bob,
      by: emailOf(bob),
    }),
  );
});

afterAll(async () => {
  await asPlatform(async () => {
    await database
      .delete(appAccessRequests)
      .where(inArray(appAccessRequests.botId, bots));
    await database
      .delete(pluginGrants)
      .where(inArray(pluginGrants.agentId, bots));
    await database.delete(mcpTools).where(inArray(mcpTools.serverId, apps));
    await database.delete(mcpServers).where(inArray(mcpServers.id, apps));
    await database
      .delete(skills)
      .where(inArray(skills.slug, [teamSkill, bobSkill]));
    await database.delete(agents).where(inArray(agents.id, bots));
    if (packageId)
      await database
        .delete(deploymentPackages)
        .where(eq(deploymentPackages.id, packageId));
    await database.delete(users).where(inArray(users.id, members));
  });
  await releaseAdmin?.();
  await database.$client.close();
});

describe("GET /market", () => {
  test("refuses somebody who is not signed in", async () => {
    const response = await send(routesAs(null), "/market");
    expect(response.status).toBe(401);
  });

  test("member never sees others' bots", async () => {
    const page = await marketOf(asAlice());
    expect(page.isAdmin).toBe(false);
    expect(page.bots).toEqual([
      { id: botA, name: nameOf[botA] ?? "", avatar: botA },
      { id: botP, name: nameOf[botP] ?? "", avatar: botP },
      // 自己的分身照样列。
      { id: botV, name: nameOf[botV] ?? "", avatar: botV },
    ]);
    // 每一项的员工格与 `bots` 同序，也没有别人的员工。
    for (const item of page.items)
      expect(item.bots.map((bot) => bot.agentId)).toEqual([botA, botP, botV]);

    const bobs = await marketOf(asBob());
    expect(bobs.bots.map((bot) => bot.id)).toEqual([botB]);
  });

  test("admin sees only the bots he owns, like everybody else", async () => {
    // 每个人完全独立（用户 2026-12-04 选甲）：管理员的市场也只列他自己是主人的员工，别人的员工在设置页里管。
    const page = await marketOf(asAdmin());
    expect(page.isAdmin).toBe(true);
    expect(page.bots).toEqual([
      { id: botM, name: nameOf[botM] ?? "", avatar: botM },
    ]);
    for (const item of page.items)
      expect(item.bots.map((bot) => bot.agentId)).toEqual([botM]);
  });

  test("a member's avatar is listed for that member only, not for the admin", async () => {
    expect((await marketOf(asAlice())).bots.map((bot) => bot.id)).toContain(
      botV,
    );
    expect((await marketOf(asAdmin())).bots.map((bot) => bot.id)).not.toContain(
      botV,
    );
  });

  test("a system bot is listed for nobody, not even the member it names as owner", async () => {
    expect((await marketOf(asAlice())).bots.map((bot) => bot.id)).not.toContain(
      botS,
    );
    expect((await marketOf(asAdmin())).bots.map((bot) => bot.id)).not.toContain(
      botS,
    );
  });

  test("another member's own skill is not in a member's market", async () => {
    const refs = (await marketOf(asAlice())).items.map((item) => item.ref);
    expect(refs).toContain(teamSkill);
    expect(refs).not.toContain(bobSkill);
    // 乙自己看得见、算「我写的」。
    expect(itemOf(await marketOf(asBob()), bobSkill).category).toBe("my-skill");
  });

  test("a preset installs for a member; a shared-account preset is add-first for a member and an install for an admin", async () => {
    const page = await marketOf(asAlice());
    expect(itemOf(page, listedApp)).toMatchObject({
      tab: "plugins",
      category: "custom",
      action: { kind: "install", via: "give" },
      status: "未安装",
      readOnlyOnly: true,
    });
    expect(itemOf(page, teamApp)).toMatchObject({
      tab: "connectors",
      category: "team",
      // 成员装不上站点的共用账号，先加自己的一份（用户 2026-12-04 定）。
      action: { kind: "add-first", appKey: teamApp, besideSitePreset: true },
      status: "未安装",
    });

    const admins = await marketOf(asAdmin());
    expect(itemOf(admins, teamApp).action).toEqual({
      kind: "install",
      via: "admin",
    });
    expect(itemOf(admins, listedApp).action).toEqual({
      kind: "install",
      via: "admin",
    });
  });

  test("a member's own copy beside a shared-account platform preset is their own item, not folded into the preset", async () => {
    await asPlatform(() =>
      database.insert(mcpServers).values({
        tenantId: bob,
        id: bobOwnPlatform,
        title: `乙自己的团队账号应用 ${suite}`,
        vendor: "composio",
        url: `composio://${teamSlug}`,
        provenance: "composio",
        authScheme: "OAUTH2",
      }),
    );
    try {
      const bobs = await marketOf(asBob());
      // 这个应用在乙这里是他自己那一份：不再叫他「先加自己的一份」，按他自己的账号走（还没连，先去连）。
      expect(itemOf(bobs, bobOwnPlatform)).toMatchObject({
        source: "我",
        action: { kind: "connect-first", appKey: bobOwnPlatform },
      });
      expect(bobs.items.map((item) => item.ref)).not.toContain(teamApp);
      // 别人那里照旧是站点预置：甲还是「先加自己的一份」。
      expect(itemOf(await marketOf(asAlice()), teamApp).action).toEqual({
        kind: "add-first",
        appKey: teamApp,
        besideSitePreset: true,
      });
    } finally {
      await asPlatform(() =>
        database.delete(mcpServers).where(eq(mcpServers.id, bobOwnPlatform)),
      );
    }
  });

  test("a member's own app is in their market, from 我, and in nobody else's", async () => {
    const alices = await marketOf(asAlice());
    expect(itemOf(alices, aliceOwn)).toMatchObject({
      source: "我",
      action: { kind: "install", via: "give" },
      toolRefs: [`${aliceOwn}/${toolName}`],
    });
    const refs = async (app: ReturnType<typeof routesAs>) =>
      (await marketOf(app)).items.map((item) => item.ref);
    expect(await refs(asBob())).not.toContain(aliceOwn);
    expect(await refs(asAdmin())).not.toContain(aliceOwn);
    expect(await refs(asAlice())).not.toContain(adminOwn);
  });

  test("an added app carries all its action refs; a skill and an unadded catalogue entry carry none", async () => {
    const page = await marketOf(asAlice());
    expect(itemOf(page, listedApp).toolRefs).toEqual([
      `${listedApp}/${toolName}`,
    ]);
    expect(itemOf(page, teamSkill).toolRefs).toEqual([]);
    const absent = await firstAbsent(asAlice(), page);
    expect(absent).toBeDefined();
    expect(absent?.toolRefs).toEqual([]);
  });

  test("a skill granted to A reads as installed on A", async () => {
    const before = itemOf(await marketOf(asAlice()), teamSkill);
    expect(before).toMatchObject({
      tab: "skills",
      category: "team-skill",
      action: { kind: "install", via: "skill" },
      status: "未安装",
    });

    const granted = await send(
      asAlice(),
      "/grants",
      post({ kind: "skill", ref: teamSkill, agentId: botA }),
    );
    expect(granted.status).toBe(200);

    const after = itemOf(await marketOf(asAlice()), teamSkill);
    expect(after.status).toBe("已安装");
    expect(onBot(after, botA)).toEqual({ agentId: botA, installed: true });
    expect(onBot(after, botP)?.installed).toBe(false);
  });

  test("a pending request for A changes nothing in the market", async () => {
    const asked = await send(
      asAlice(),
      "/access-requests",
      post({ agentId: botA, app: teamApp }),
    );
    expect(asked.status).toBe(201);
    const { request } = (await asked.json()) as {
      request: { id: string; kind: string };
    };
    expect(request.kind).toBe("grant");

    const item = itemOf(await marketOf(asAlice()), teamApp);
    // 市场不做申请与审批（用户 2026-12-04）：员工的 request_app_access 留下的申请不进市场，状态照实写。
    expect(item.status).toBe("未安装");
    expect(onBot(item, botA)).toEqual({ agentId: botA, installed: false });

    // 申请是甲的：乙的市场里这一项照旧。
    expect(itemOf(await marketOf(asBob()), teamApp).status).toBe("未安装");
  });

  test("a catalogue entry nobody added is add-first for a member and an admin", async () => {
    const page = await marketOf(asAlice());
    const absent = await firstAbsent(asAlice(), page);
    expect(absent).toBeDefined();
    expect(absent?.action).toEqual({
      kind: "add-first",
      appKey: absent?.ref ?? "",
    });
    // 市场不再给「请管理员先配好」。
    expect(
      page.items.filter((item) => (item.action.kind as string) === "request"),
    ).toEqual([]);
    const admins = await marketOf(asAdmin());
    expect(itemOf(admins, absent?.ref ?? "").action).toEqual({
      kind: "add-first",
      appKey: absent?.ref ?? "",
    });
  });

  test("with ownerApps closed, a catalogue entry nobody added tells the member why", async () => {
    // 开着：先添加。
    const open = await marketOf(asAlice());
    const absent = await firstAbsent(asAlice(), open);
    expect(absent).toBeDefined();
    const ref = absent?.ref ?? "";

    const real = controls.enterpriseControls();
    const spy = spyOn(controls, "enterpriseControls").mockReturnValue({
      ...real,
      capabilityFor: async (userId: string, capability: string) =>
        !(userId === alice && capability === "ownerApps"),
    } as never);
    try {
      // 关掉：同一项不再叫他先添加，写管理员关掉的原话。
      expect(itemOf(await marketOf(asAlice()), ref).action).toEqual({
        kind: "unavailable",
        reason: "管理员关掉了你自己添加和安装应用。",
      });
      // 只关了甲：管理员照旧先添加。
      expect(itemOf(await marketOf(asAdmin()), ref).action).toEqual({
        kind: "add-first",
        appKey: ref,
      });
    } finally {
      spy.mockRestore();
    }
    expect(itemOf(await marketOf(asAlice()), ref).action).toEqual({
      kind: "add-first",
      appKey: ref,
    });
  });

  test("on a published bot, an own app is offered with the reason it cannot go there; a preset is not", async () => {
    // 管理员发布出去的员工：在 `team` 里，带发布行。
    await asPlatform(async () => {
      await database.insert(agents).values({
        id: botT,
        tenantId: "team",
        name: nameOf[botT] ?? botT,
        type: "built_in",
        configuration: {},
      });
      await database.insert(agentProfiles).values({
        agentId: botT,
        tenantId: "team",
        ownerUserId: adminUser,
        title: "助理",
        roleDescription: "测试用。",
        avatarSeed: botT,
        visibility: "private",
      });
      await database.insert(teamBotPublications).values({
        agentId: botT,
        tenantId: "team",
        publishedBy: adminUser,
        audience: "team",
      });
    });
    const page = await marketOf(asAdmin());
    expect(page.bots.map((bot) => bot.id)).toEqual([botM, botT]);
    expect(onBot(itemOf(page, adminOwn), botT)).toEqual({
      agentId: botT,
      installed: false,
      refusal: "发布出去的员工和别人的公开员工只能用站点预置的应用。",
    });
    expect(onBot(itemOf(page, adminOwn), botM)).toEqual({
      agentId: botM,
      installed: false,
    });
    expect(onBot(itemOf(page, listedApp), botT)).toEqual({
      agentId: botT,
      installed: false,
    });
  });
});
