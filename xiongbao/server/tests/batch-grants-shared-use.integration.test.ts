import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { setRole } from "../src/auth/roles";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  composioConnections,
  mcpServers,
  mcpTools,
  pluginGrants,
  responsibilities,
  teamBotAudience,
  teamBotPublications,
  users,
} from "../src/db/schema";
import { pluginInstallListings } from "../src/db/schema/plugin-install-listings";
import { sharedUseApprovals } from "../src/db/schema/shared-use";
import type { ComposioBroker } from "../src/plugins/broker";
import { createPluginRoutes } from "../src/plugins/routes";
import {
  createSharedAudience,
  createSharedUseStore,
} from "../src/plugins/shared-use-store";
import { createPluginStore } from "../src/plugins/store";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/**
 * 一次保存员工在一个应用上的几个动作（M5a 的 `/for/:agentId/apps/:app/grants`）也照单个授予那样
 * 记共享应用的使用批准（X3 合入 M5a 后接上的 `sharedGrantApproval` / `approveOwnersSharedUse`）：
 *
 * - 管理员保存一个 Shared 应用的动作：没有批准时记下员工此刻的开放范围；送来了批准就记送来的；读不懂的批准
 *   整次拒绝、什么都不写；管理员之前的批准不被这次保存放宽或改写。不是 Shared 的应用不记批准。
 * - 主人自助安装（D08 上架的应用）一个规则让主人决定的 Shared 应用：设下主人的受众，和 `/give` 一样。
 * - 成员自助安装一个已上架、规则只让管理员决定的 Shared 应用：上架就是管理员同意，记为管理员的批准（批准人
 *   记装的成员，上架的人进轨迹），范围是员工此刻的开放范围但不新放行外部输入，已有更宽的批准就沿用；未上架
 *   时照旧 403，什么都不写。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const id = (name: string) => `bgs-${suite}-${name}`;
const OWNER = id("owner");
const ADMIN = id("admin");
const TEAMMATE = id("teammate");
const STRANGER = id("stranger");
const DEMOTED = id("demoted");
const people = [OWNER, ADMIN, TEAMMATE, STRANGER, DEMOTED];
const BOT = id("bot");
const TEAM_BOT = id("team-bot");
const OTHERS_BOT = id("others-bot");
const bots = [BOT, TEAM_BOT, OTHERS_BOT];
const slug = suite.replace(/-/g, "_");
/** 个人账号应用：每个人连自己的。默认对主人开放。 */
const GMAIL = `bgs_gmail_${slug}`;
/** 管理员留给自己的个人账号应用。 */
const KEPT = `bgs_kept_${slug}`;
/** Shared 应用，已连团队账号。 */
const TEAM_APP = `bgs_team_${slug}`;
const apps = [GMAIL, KEPT, TEAM_APP];
let releaseRoleWriter: (() => Promise<void>) | undefined;

const audit = createAuditStore(database);
const sharedStore = createSharedUseStore(database);
const audience = createSharedAudience(database, sharedStore, audit);
const plugins = createPluginStore({
  database,
  auditStore: audit,
  credentials: { readSecret: async () => null } as never,
  encryptionKey: "x".repeat(44),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  sharedUse: audience.gate,
  sharedAdmits: audience.admitsPerson,
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});

function as(actorId: string) {
  const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: actorId === ADMIN || actorId === DEMOTED ? "admin" : "user",
    } as never);
    await runAsTenant(actorId, () => next());
  };
  return new Hono().route(
    "/api/plugins",
    createPluginRoutes(
      plugins,
      session,
      async (actor, botId) =>
        botId !== OTHERS_BOT || (actor as { id: string }).id === STRANGER,
      {
        publicUrl: "https://xiongbao.example",
        appUrl: "https://app.example",
        encryptionKey: `${"A".repeat(43)}=`,
        personHasAccess: async () => true,
      },
      {
        broker: { listApps: async () => [] } as unknown as ComposioBroker,
        sharedUse: { store: sharedStore, audience },
      },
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
async function grantsOf(botId: string) {
  return asPlatform(() =>
    database
      .select({ ref: pluginGrants.ref, grantedAs: pluginGrants.grantedAs })
      .from(pluginGrants)
      .where(eq(pluginGrants.agentId, botId)),
  );
}

async function approvalsOf(botId: string) {
  return asPlatform(() =>
    database
      .select()
      .from(sharedUseApprovals)
      .where(eq(sharedUseApprovals.agentId, botId)),
  );
}

const gateFor = (actor: string, botId: string, outside = false) =>
  runAsTenant(actor, () =>
    audience.gate({
      botId,
      serverId: TEAM_APP,
      title: "Team Desk",
      actorId: actor,
      initiator: { kind: "person" },
      outside,
    }),
  );

beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  await asPlatform(async () => {
    await database
      .insert(users)
      .values(
        people.map((person) => ({ id: person, email: `${person}@x.test` })),
      );
    await setRole(database, ADMIN, "admin");
    for (const [app, title, mode, ownerGrants] of [
      [GMAIL, "Gmail", "personal", null],
      [KEPT, "Kept", "personal", "admin"],
      [TEAM_APP, "Team Desk", "shared", "any"],
    ] as const) {
      await database.insert(mcpServers).values({
        id: app,
        tenantId: "team",
        title,
        vendor: "Composio",
        url: `composio://${app}`,
        provenance: "composio",
        authScheme: "OAUTH2",
        accountMode: mode,
        ownerGrants,
        ...(mode === "shared"
          ? {
              sharedVendorUserId: `xiongbao-deployment:${suite}:R`,
              sharedConnectedAt: new Date(),
              sharedConnectedBy: ADMIN,
              sharedVerified: true,
            }
          : {}),
      });
      await database.insert(mcpTools).values([
        {
          serverId: app,
          tenantId: "team",
          name: "LIST",
          description: "Lists.",
          effect: "read",
          version: "20260903_00",
        },
        {
          serverId: app,
          tenantId: "team",
          name: "SEND",
          description: "Sends.",
          effect: "write",
          version: "20260903_00",
        },
      ]);
    }
    for (const [bot, tenant, owner, visibility] of [
      [BOT, OWNER, OWNER, "private"],
      [TEAM_BOT, "team", OWNER, "private"],
      [OTHERS_BOT, STRANGER, STRANGER, "private"],
    ] as const) {
      await database.insert(agents).values({
        id: bot,
        tenantId: tenant,
        name: bot,
        type: "built_in",
        configuration: {},
      });
      await database.insert(agentProfiles).values({
        agentId: bot,
        tenantId: tenant,
        ownerUserId: owner,
        title: bot,
        roleDescription: "测试员工",
        avatarSeed: bot,
        visibility,
      });
    }
    await database.insert(teamBotPublications).values({
      agentId: TEAM_BOT,
      tenantId: "team",
      publishedBy: OWNER,
      audience: "team",
    });
  });
  await runAsTenant(OWNER, () =>
    database
      .insert(composioConnections)
      .values({ toolkit: GMAIL, userId: OWNER, verified: true }),
  );
});

beforeEach(async () => {
  await asPlatform(async () => {
    await database
      .delete(pluginGrants)
      .where(inArray(pluginGrants.agentId, bots));
    await database
      .delete(sharedUseApprovals)
      .where(inArray(sharedUseApprovals.agentId, bots));
    await database
      .update(mcpServers)
      .set({ ownerGrants: "any" })
      .where(eq(mcpServers.id, TEAM_APP));
  });
});

afterAll(async () => {
  await asPlatform(async () => {
    await database
      .delete(composioConnections)
      .where(inArray(composioConnections.toolkit, apps));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(mcpServers).where(inArray(mcpServers.id, apps));
    await database.delete(users).where(inArray(users.id, people));
  });
  await releaseRoleWriter?.();
  await database.$client.close();
});

const BATCH = (app: string, botId = BOT) => `/for/${botId}/apps/${app}/grants`;
const ref = (app: string, tool: string) => `${app}/${tool}`;

async function listed(app: string, on: boolean) {
  await asPlatform(async () => {
    if (on)
      await database
        .insert(pluginInstallListings)
        .values({ tenantId: "system", kind: "mcp", ref: app, listedBy: ADMIN })
        .onConflictDoNothing();
    else
      await database
        .delete(pluginInstallListings)
        .where(
          and(
            eq(pluginInstallListings.kind, "mcp"),
            eq(pluginInstallListings.ref, app),
          ),
        );
  });
}

async function approvedEvents(botId: string) {
  return asPlatform(() =>
    database
      .select({
        eventType: auditEvents.eventType,
        payload: auditEvents.payload,
      })
      .from(auditEvents)
      .where(
        and(
          inArray(auditEvents.eventType, [
            "shared_use.approved",
            "shared_use.owner_approved",
          ]),
          sql`${auditEvents.payload} ->> 'bot' = ${botId}`,
        ),
      ),
  );
}

/** 轨迹上带上架人（`listedBy`）的批准行：上架安装写的那些。 */
async function listingTrail(botId: string) {
  const rows = await asPlatform(() =>
    database
      .select({
        id: auditEvents.id,
        eventType: auditEvents.eventType,
        payload: auditEvents.payload,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.eventType, "shared_use.approved"),
          sql`${auditEvents.payload} ->> 'bot' = ${botId}`,
          sql`${auditEvents.payload} ? 'listedBy'`,
        ),
      ),
  );
  return rows.map((row) => {
    const payload = row.payload as { listedBy?: string; audience?: string };
    return {
      id: row.id,
      eventType: row.eventType,
      listedBy: payload.listedBy,
      audience: payload.audience,
    };
  });
}

/**
 * 目录应用的行 id 与目录键不是同一个串（`team:deepwiki` 对 `deepwiki`）：授予、上架、市场都按键叫它，
 * 批量授予也得按键找到那一行，和 `atServerAddress` 一样。
 */
describe("a batch save names the app by its key, not its row id", () => {
  const KEY = "deepwiki";
  const ROW = `team:${KEY}`;
  beforeAll(async () => {
    await asPlatform(async () => {
      await database.delete(mcpServers).where(eq(mcpServers.id, ROW));
      await database.insert(mcpServers).values({
        id: ROW,
        tenantId: "team",
        title: "DeepWiki",
        vendor: "Cognition",
        url: "https://mcp.deepwiki.com/mcp",
        catalogueKey: KEY,
        addedBy: ADMIN,
      });
      await database.insert(mcpTools).values({
        serverId: ROW,
        tenantId: "team",
        name: "ask",
        description: "Asks.",
        effect: "read",
        version: "20260903_00",
      });
    });
  });
  afterAll(async () => {
    await asPlatform(async () => {
      await database.delete(mcpTools).where(eq(mcpTools.serverId, ROW));
      await database.delete(mcpServers).where(eq(mcpServers.id, ROW));
    });
  });

  test("an admin's batch add by key succeeds and the grant is written under the key", async () => {
    const response = await request(ADMIN, "POST", BATCH(KEY), {
      add: [ref(KEY, "ask")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect((await grantsOf(BOT)).map((grant) => grant.ref)).toEqual([
      ref(KEY, "ask"),
    ]);
  });
});

describe("saving several of a Shared app's actions at once records who may use the team account", () => {
  test("an admin's save with no approval sent approves the Bot's exposure as it stands now", async () => {
    const response = await request(ADMIN, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "LIST"), ref(TEAM_APP, "SEND")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect((await grantsOf(BOT)).map((grant) => grant.ref).sort()).toEqual([
      ref(TEAM_APP, "LIST"),
      ref(TEAM_APP, "SEND"),
    ]);
    expect(
      (await approvalsOf(BOT)).map((row) => ({
        audience: row.audience,
        outsideInput: row.outsideInput,
        approvedAs: row.approvedAs,
        approvedBy: row.approvedBy,
      })),
    ).toEqual([
      {
        audience: "owner",
        outsideInput: false,
        approvedAs: "admin",
        approvedBy: ADMIN,
      },
    ]);
    expect(await gateFor(OWNER, BOT)).toEqual({ allowed: true });
    expect((await approvedEvents(BOT)).map((row) => row.eventType)).toEqual([
      "shared_use.approved",
    ]);
  });

  test("an approval sent with the save is the one recorded", async () => {
    const response = await request(ADMIN, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "LIST")],
      remove: [],
      approval: { audience: "team", outsideInput: true },
    });
    expect(response.status).toBe(200);
    expect(
      (await approvalsOf(BOT)).map((row) => [row.audience, row.outsideInput]),
    ).toEqual([["team", true]]);
  });

  test("an approval this deployment cannot read refuses the whole save, and nothing is written", async () => {
    const response = await request(ADMIN, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "LIST")],
      remove: [],
      approval: { audience: "everyone", outsideInput: "yes" },
    });
    expect(response.status).toBe(400);
    expect(await grantsOf(BOT)).toEqual([]);
    expect(await approvalsOf(BOT)).toEqual([]);
  });

  test("an admin's earlier approval is not rewritten by a save that sends none", async () => {
    await runAsTenant(OWNER, () =>
      sharedStore.setApproval({
        botId: BOT,
        serverId: TEAM_APP,
        approval: { audience: "team", outsideInput: false, members: [] },
        by: ADMIN,
      }),
    );
    const response = await request(ADMIN, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "SEND")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect(
      (await approvalsOf(BOT)).map((row) => [row.audience, row.approvedAs]),
    ).toEqual([["team", "admin"]]);
  });

  test("an app that is not Shared records no approval", async () => {
    const response = await request(ADMIN, "POST", BATCH(GMAIL), {
      add: [ref(GMAIL, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect(await approvalsOf(BOT)).toEqual([]);
  });

  test("an owner installing a listed Shared app the admin lets owners decide sets the owner's audience", async () => {
    await listed(TEAM_APP, true);
    try {
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST")],
        remove: [],
      });
      expect(response.status).toBe(200);
      expect(
        (await approvalsOf(BOT)).map((row) => [
          row.audience,
          row.outsideInput,
          row.approvedAs,
        ]),
      ).toEqual([["owner", false, "owner"]]);
      expect((await approvedEvents(BOT)).map((row) => row.eventType)).toContain(
        "shared_use.owner_approved",
      );
    } finally {
      await listed(TEAM_APP, false);
    }
  });

  /** 管理员把谁可以给员工留给自己（`owner_grants=admin`）：成员只能经上架自助安装。 */
  const adminKeepsTheDecision = () =>
    asPlatform(() =>
      database
        .update(mcpServers)
        .set({ ownerGrants: "admin" })
        .where(eq(mcpServers.id, TEAM_APP)),
    );
  /** 一个人在自己的帧里读到的：这个应用在一位员工上对他是什么状态。 */
  const stateFor = async (userId: string, agentId: string) =>
    (
      await runAsTenant(userId, () =>
        plugins.inspectApp({
          app: TEAM_APP,
          agentId,
          userId,
          composioConfigured: true,
        }),
      )
    )?.access.state;

  test("member's listed shared install is usable", async () => {
    await adminKeepsTheDecision();
    await listed(TEAM_APP, true);
    try {
      expect(await stateFor(OWNER, BOT)).toBe("not_granted");
      const listingRowsBefore = (await listingTrail(BOT)).map((row) => row.id);
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST"), ref(TEAM_APP, "SEND")],
        remove: [],
      });
      expect(response.status).toBe(200);
      // 上架就是管理员的决定：记为管理员的批准，范围正是员工此刻的开放范围；批准人记装的成员（用户 id），
      // 上架的人只进轨迹。
      expect(
        (await approvalsOf(BOT)).map((row) => ({
          tenantId: row.tenantId,
          audience: row.audience,
          outsideInput: row.outsideInput,
          approvedAs: row.approvedAs,
          approvedBy: row.approvedBy,
        })),
      ).toEqual([
        {
          tenantId: OWNER,
          audience: "owner",
          outsideInput: false,
          approvedAs: "admin",
          approvedBy: OWNER,
        },
      ]);
      expect(await stateFor(OWNER, BOT)).toBe("ready");
      expect(await gateFor(OWNER, BOT)).toEqual({ allowed: true });
      // 不放宽到员工开放范围之外：别人、外部输入都用不上团队账号。
      expect(await gateFor(TEAMMATE, BOT)).not.toEqual({ allowed: true });
      expect(await gateFor(OWNER, BOT, true)).not.toEqual({ allowed: true });
      // 轨迹上的行动人是装的人，上架的人另记一笔。这个文件的轨迹行不在用例之间清理，所以比这次请求前后：
      // 正好多了一行带上架人的批准。
      const added = (await listingTrail(BOT)).filter(
        (row) => !listingRowsBefore.includes(row.id),
      );
      expect(
        added.map((row) => [row.eventType, row.listedBy, row.audience]),
      ).toEqual([["shared_use.approved", ADMIN, "owner"]]);
    } finally {
      await listed(TEAM_APP, false);
    }
  });

  test("a member's listed install keeps a wider approval the Bot already has", async () => {
    await adminKeepsTheDecision();
    await runAsTenant(OWNER, () =>
      sharedStore.setApproval({
        botId: BOT,
        serverId: TEAM_APP,
        approval: { audience: "team", outsideInput: true, members: [] },
        by: ADMIN,
      }),
    );
    await listed(TEAM_APP, true);
    try {
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST")],
        remove: [],
      });
      expect(response.status).toBe(200);
      expect(
        (await approvalsOf(BOT)).map((row) => [
          row.audience,
          row.outsideInput,
          row.approvedBy,
        ]),
      ).toEqual([["team", true, ADMIN]]);
      expect(await stateFor(OWNER, BOT)).toBe("ready");
    } finally {
      await listed(TEAM_APP, false);
    }
  });

  test("a member's listed install never newly allows outside input, even for a Bot an email drives", async () => {
    await adminKeepsTheDecision();
    const goal = id("mailgoal");
    await runAsTenant(OWNER, () =>
      database.insert(responsibilities).values({
        id: goal,
        ownerUserId: OWNER,
        agentId: BOT,
        title: "x",
        instruction: "x",
        channelId: id("ch"),
        threadId: id("th"),
        successCriteria: "x",
        subscriptions: [{ source: "email", eventType: "*" }] as never,
      }),
    );
    await listed(TEAM_APP, true);
    try {
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST")],
        remove: [],
      });
      expect(response.status).toBe(200);
      // 上架是管理员没看过这位员工就做的笼统决定：只放行人，邮件驾驶团队账号仍要管理员批准。
      expect(
        (await approvalsOf(BOT)).map((row) => [
          row.audience,
          row.outsideInput,
          row.approvedAs,
        ]),
      ).toEqual([["owner", false, "admin"]]);
      expect(await stateFor(OWNER, BOT)).toBe("ready");
      expect(await gateFor(OWNER, BOT)).toEqual({ allowed: true });
      expect(await gateFor(OWNER, BOT, true)).not.toEqual({ allowed: true });
    } finally {
      await listed(TEAM_APP, false);
      await asPlatform(() =>
        database.delete(responsibilities).where(eq(responsibilities.id, goal)),
      );
    }
  });

  test("a member's listed install widens a narrower approval to the union, keeping outside input it already allowed", async () => {
    await adminKeepsTheDecision();
    await runAsTenant(OWNER, () =>
      sharedStore.setApproval({
        botId: BOT,
        serverId: TEAM_APP,
        approval: { audience: "owner", outsideInput: true, members: [] },
        by: ADMIN,
      }),
    );
    // 员工此后发布给了一位队友：旧批准（只有主人）不再覆盖它此刻的开放范围。
    await asPlatform(async () => {
      await database.insert(teamBotPublications).values({
        agentId: BOT,
        tenantId: OWNER,
        publishedBy: OWNER,
        audience: "people",
      });
      await database.insert(teamBotAudience).values({
        agentId: BOT,
        tenantId: OWNER,
        kind: "user",
        value: TEAMMATE,
      });
    });
    await listed(TEAM_APP, true);
    try {
      expect(await gateFor(TEAMMATE, BOT)).not.toEqual({ allowed: true });
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST")],
        remove: [],
      });
      expect(response.status).toBe(200);
      expect(
        await runAsTenant(OWNER, () => sharedStore.approvalFor(BOT, TEAM_APP)),
      ).toEqual({
        audience: "people",
        outsideInput: true,
        members: [{ kind: "user", value: TEAMMATE }],
      });
      expect(
        (await approvalsOf(BOT)).map((row) => [row.approvedAs, row.approvedBy]),
      ).toEqual([["admin", OWNER]]);
      expect(await gateFor(TEAMMATE, BOT)).toEqual({ allowed: true });
      expect(await gateFor(STRANGER, BOT)).not.toEqual({ allowed: true });
    } finally {
      await listed(TEAM_APP, false);
      await asPlatform(async () => {
        await database
          .delete(teamBotAudience)
          .where(eq(teamBotAudience.agentId, BOT));
        await database
          .delete(teamBotPublications)
          .where(eq(teamBotPublications.agentId, BOT));
      });
    }
  });

  test("a member cannot install a listed Shared app on somebody else's Bot", async () => {
    await adminKeepsTheDecision();
    await listed(TEAM_APP, true);
    try {
      const response = await request(
        OWNER,
        "POST",
        BATCH(TEAM_APP, OTHERS_BOT),
        {
          add: [ref(TEAM_APP, "LIST")],
          remove: [],
        },
      );
      expect(response.status).toBe(403);
      // 拒在自助安装那一关（员工不是他的），不是别处。
      expect(((await response.json()) as { error: string }).error).toBe(
        "You can only install apps and skills on Bots you own.",
      );
      expect(await grantsOf(OTHERS_BOT)).toEqual([]);
      expect(await approvalsOf(OTHERS_BOT)).toEqual([]);
    } finally {
      await listed(TEAM_APP, false);
    }
  });

  test("unlisted stays refused", async () => {
    await adminKeepsTheDecision();
    await listed(TEAM_APP, false);
    const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(403);
    expect(await grantsOf(BOT)).toEqual([]);
    expect(await approvalsOf(BOT)).toEqual([]);
    expect(await stateFor(OWNER, BOT)).not.toBe("ready");
  });
});
