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
 * - 成员在自己的员工上（规格 §5.2）：个人账号的预置直接装上，不记批准；用站点共用账号的预置只给管理员的
 *   员工，整次 403「这个应用用的是站点的共用账号，只给管理员的员工用。」，什么都不写，不管 `owner_grants`
 *   怎么设、上没上架（上架这个项目里退役了，§5.3）。原先“成员经上架自助安装 Shared 应用、记为管理员批准”
 *   的几条用例随之改成拒绝。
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
  describe("on a Bot an administrator owns", () => {
    /*
     * 规格 §5.2（own-apps 任务 4 修复 1）：共用账号的应用只给主人是管理员的员工，授予时就拒绝。这几条讲的是
     * 管理员随保存记下的批准，所以员工的主人在这里是管理员，结束时还原；成员的员工见下面几条。
     */
    beforeAll(() => asPlatform(() => setRole(database, OWNER, "admin")));
    afterAll(() => asPlatform(() => setRole(database, OWNER, "user")));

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
  });

  test("an app that is not Shared records no approval", async () => {
    const response = await request(ADMIN, "POST", BATCH(GMAIL), {
      add: [ref(GMAIL, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect(await approvalsOf(BOT)).toEqual([]);
  });

  /*
   * 规格 §5.2：用站点共用账号的预置只给管理员的员工。成员在自己的员工上一次保存几个动作，和单个授予一样
   * 拒在这一句上，不管管理员让不让主人决定、上没上架（上架这个项目里不再有意思，§5.3），什么都不写。
   */
  const SHARED_ADMIN_ONLY =
    "这个应用用的是站点的共用账号，只给管理员的员工用。";

  test("a member cannot put a Shared preset on their own Bot, though the admin lets owners decide", async () => {
    // 轨迹行不在用例之间清理，所以比这次请求前后。
    const eventsBefore = (await approvedEvents(BOT)).length;
    const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
      add: [ref(TEAM_APP, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toBe(
      SHARED_ADMIN_ONLY,
    );
    expect(await grantsOf(BOT)).toEqual([]);
    expect(await approvalsOf(BOT)).toEqual([]);
    expect(await approvedEvents(BOT)).toHaveLength(eventsBefore);
  });

  /** 管理员把谁可以给员工留给自己（`owner_grants=admin`）：这个项目里它不再参与（§5.2）。 */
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

  test("a listing no longer lets a member put a Shared preset on their own Bot", async () => {
    await adminKeepsTheDecision();
    await listed(TEAM_APP, true);
    try {
      const response = await request(OWNER, "POST", BATCH(TEAM_APP), {
        add: [ref(TEAM_APP, "LIST"), ref(TEAM_APP, "SEND")],
        remove: [],
      });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toBe(
        SHARED_ADMIN_ONLY,
      );
      expect(await grantsOf(BOT)).toEqual([]);
      expect(await approvalsOf(BOT)).toEqual([]);
      expect(await stateFor(OWNER, BOT)).not.toBe("ready");
      expect(await gateFor(OWNER, BOT)).not.toEqual({ allowed: true });
    } finally {
      await listed(TEAM_APP, false);
    }
  });

  test("a member cannot install a Shared app on somebody else's Bot", async () => {
    await adminKeepsTheDecision();
    const response = await request(OWNER, "POST", BATCH(TEAM_APP, OTHERS_BOT), {
      add: [ref(TEAM_APP, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(403);
    // 拒在员工不是他的那一关，先于应用本身的规则。
    expect(((await response.json()) as { error: string }).error).toBe(
      "只能把应用给你自己的员工。",
    );
    expect(await grantsOf(OTHERS_BOT)).toEqual([]);
    expect(await approvalsOf(OTHERS_BOT)).toEqual([]);
  });

  test("a member's personal-account preset goes straight on their own Bot, with no approval", async () => {
    const response = await request(OWNER, "POST", BATCH(GMAIL), {
      add: [ref(GMAIL, "LIST")],
      remove: [],
    });
    expect(response.status).toBe(200);
    expect(await grantsOf(BOT)).toEqual([
      { ref: ref(GMAIL, "LIST"), grantedAs: "owner" },
    ]);
    expect(await approvalsOf(BOT)).toEqual([]);
  });
});
