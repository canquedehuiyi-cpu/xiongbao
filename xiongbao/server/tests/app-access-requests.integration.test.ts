import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { MarketPage } from "@xiongbao/shared/plugin-market";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { readAppAccessRequestAnswer } from "../../shared/app-access-request";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import type {
  CredentialSecretReader,
  CredentialStore,
} from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  appAccessRequests,
  mcpServers,
  mcpTools,
  pluginGrants,
  teamBotPublications,
  users,
} from "../src/db/schema";
import { pluginInstallListings } from "../src/db/schema/plugin-install-listings";
import { sharedUseApprovals } from "../src/db/schema/shared-use";
import {
  appAccessTools,
  REQUEST_APP_ACCESS_REF,
} from "../src/plugins/app-access-tool";
import type { ComposioBroker } from "../src/plugins/broker";
import { createPluginRoutes } from "../src/plugins/routes";
import {
  createSharedAudience,
  createSharedUseStore,
} from "../src/plugins/shared-use-store";
import { createPluginStore } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 申请访问（迁移 0153）：员工在对话里用不了某个应用时，调用 `request_app_access` 替对方向管理员申请。
 *
 * 用真实的表、真实的行安全和应用角色跑：申请属于申请人的租户，另一个人的帧既读不到也改不了，这是数据库
 * 的性质，所以在数据库上断言。类型（enable / grant）由服务端按应用当前状态判定，应用已就绪时不建申请，
 * 重复申请拿到已有的那条。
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
  } as unknown as CredentialSecretReader & CredentialStore,
  encryptionKey: "x".repeat(44),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
});

const suite = randomUUID().slice(0, 8);
const alice = `aar-${suite}-alice`;
const bob = `aar-${suite}-bob`;
const people = [alice, bob];
const aliceBot = `aar-${suite}-alice-bot`;
const bobBot = `aar-${suite}-bob-bot`;
const bots = [aliceBot, bobBot];
/** 还没上架的应用：申请类型是 enable。 */
const unlistedApp = `aar-${suite}-unlisted`;
/** 已上架、但 aliceBot 没被授予：申请类型是 grant。 */
const listedApp = `aar-${suite}-listed`;
/** 已授予 aliceBot：已就绪，不建申请。 */
const readyApp = `aar-${suite}-ready`;
const apps = [unlistedApp, listedApp, readyApp];
const toolName = "search";

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

/** 被拒绝的语句的全部消息，不管查询构造器把驱动的错误包在哪一层。 */
async function refusal(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    const messages: string[] = [];
    for (
      let current: unknown = error;
      current instanceof Error;
      current = (current as Error & { cause?: unknown }).cause
    )
      messages.push(current.message);
    return messages.join(" / ");
  }
  return "not refused";
}

function toolFor(actorId: string, botId: string) {
  const [tool] = appAccessTools({ store, botId, actorId });
  if (!tool) throw new Error("no request_app_access tool");
  return tool;
}

/** 以 `actorId` 的身份、在其帧内调用工具，就像对话里的一次工具调用。 */
const ask = (
  actorId: string,
  botId: string,
  args: { app: string; reason: string },
) => runAsTenant(actorId, () => toolFor(actorId, botId).execute(args));

const rowsFor = (scope: string) =>
  runAsTenant(scope, () =>
    database
      .select({
        id: appAccessRequests.id,
        tenantId: appAccessRequests.tenantId,
        serverId: appAccessRequests.serverId,
        botId: appAccessRequests.botId,
        requesterUserId: appAccessRequests.requesterUserId,
        kind: appAccessRequests.kind,
        status: appAccessRequests.status,
        note: appAccessRequests.note,
      })
      .from(appAccessRequests)
      .where(inArray(appAccessRequests.serverId, apps)),
  );

beforeAll(async () => {
  await asPlatform(async () => {
    await database
      .insert(users)
      .values(people.map((id) => ({ id, email: `${id}@example.test` })));
    await database.insert(agents).values(
      [
        [aliceBot, alice],
        [bobBot, bob],
      ].map(([id, owner]) => ({
        id: id as string,
        tenantId: owner as string,
        name: `${id} 的员工`,
        type: "built_in" as const,
        configuration: {},
      })),
    );
    await database.insert(agentProfiles).values(
      [
        [aliceBot, alice],
        [bobBot, bob],
      ].map(([id, owner]) => ({
        agentId: id as string,
        tenantId: owner as string,
        ownerUserId: owner as string,
        title: "助理",
        roleDescription: "测试用。",
        avatarSeed: id as string,
        visibility: "private" as const,
      })),
    );
    // 团队的应用和工具，管理员添加时就是这样盖章的（G01-E P10）。
    for (const app of apps) {
      await database.insert(mcpServers).values({
        tenantId: "team",
        id: app,
        title: `应用${app.slice(-6)}`,
        vendor: "test",
        url: "https://example.invalid/mcp",
        provenance: "custom",
      });
      await database.insert(mcpTools).values({
        tenantId: "team",
        serverId: app,
        name: toolName,
        description: "搜索。",
        effect: "read",
      });
    }
    // 已就绪的应用授予了 aliceBot，盖的是 Bot 主人的章。
    await database.insert(pluginGrants).values({
      tenantId: alice,
      kind: "mcp",
      ref: `${readyApp}/${toolName}`,
      agentId: aliceBot,
      grantedBy: "admin@example.test",
    });
  });
  await asPlatform(async () => {
    await store.addInstallListing("mcp", listedApp, "admin@example.test");
    await store.addInstallListing("mcp", readyApp, "admin@example.test");
  });
});

afterAll(async () => {
  await asPlatform(async () => {
    await database
      .delete(appAccessRequests)
      .where(inArray(appAccessRequests.serverId, apps));
    await database
      .delete(pluginInstallListings)
      .where(
        and(
          eq(pluginInstallListings.tenantId, "system"),
          inArray(pluginInstallListings.ref, apps),
        ),
      );
    await database
      .delete(pluginGrants)
      .where(inArray(pluginGrants.agentId, bots));
    await database.delete(mcpTools).where(inArray(mcpTools.serverId, apps));
    await database.delete(mcpServers).where(inArray(mcpServers.id, apps));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, people));
  });
});

describe("the table (0153)", () => {
  test("row security is enabled and forced, with one policy per command", async () => {
    const [table] = await asPlatform(() =>
      database.execute<{ enabled: boolean; forced: boolean }>(sql`
        select relrowsecurity as enabled, relforcerowsecurity as forced
        from pg_class where oid = 'public.app_access_requests'::regclass
      `),
    );
    expect(table).toEqual({ enabled: true, forced: true });
    const policies = await asPlatform(() =>
      database.execute<{ cmd: string }>(sql`
        select cmd from pg_policies where tablename = 'app_access_requests' order by cmd
      `),
    );
    expect(Array.from(policies).map((row) => row.cmd)).toEqual([
      "DELETE",
      "INSERT",
      "SELECT",
      "UPDATE",
    ]);
  });

  test("a kind outside enable and grant is refused, connect_shared included", async () => {
    expect(
      await refusal(() =>
        runAsTenant(alice, async () => {
          await database.insert(appAccessRequests).values({
            serverId: unlistedApp,
            botId: aliceBot,
            requesterUserId: alice,
            kind: "connect_shared",
          });
        }),
      ),
    ).toContain("app_access_requests_kind_check");
  });
});

describe("request_app_access", () => {
  test("is a tool every Bot holds, under its own ref", () => {
    const tool = toolFor(alice, aliceBot);
    expect(tool.name).toBe("request_app_access");
    expect(tool.ref).toBe(REQUEST_APP_ACCESS_REF);
  });

  test("an app nobody listed is asked to be listed (enable), in the asker's tenant", async () => {
    const answer = await ask(alice, aliceBot, {
      app: unlistedApp,
      reason: "要查一下上周的工单",
    });
    const read = readAppAccessRequestAnswer(answer);
    expect(read?.card).toMatchObject({
      appKey: unlistedApp,
      title: `应用${unlistedApp.slice(-6)}`,
      kind: "enable",
      status: "created",
    });
    expect(read?.sentence).toContain("已向管理员申请访问");
    expect(await rowsFor(alice)).toEqual([
      {
        id: read?.card.requestId as string,
        tenantId: alice,
        serverId: unlistedApp,
        botId: aliceBot,
        requesterUserId: alice,
        kind: "enable",
        status: "pending",
        note: "要查一下上周的工单",
      },
    ]);
  });

  test("asking again answers with the pending request already there, and files nothing new", async () => {
    const [first] = await rowsFor(alice);
    const answer = await ask(alice, aliceBot, {
      app: unlistedApp,
      reason: "再问一次",
    });
    const read = readAppAccessRequestAnswer(answer);
    expect(read?.card).toMatchObject({
      requestId: first?.id,
      status: "existing",
    });
    expect(read?.sentence).toContain("已有待处理的申请");
    expect(await rowsFor(alice)).toHaveLength(1);
  });

  test("an app that is listed but not on this Bot is asked to be granted (grant), found by its name", async () => {
    const answer = await ask(alice, aliceBot, {
      app: `应用${listedApp.slice(-6)}`,
      reason: "需要它",
    });
    expect(readAppAccessRequestAnswer(answer)?.card).toMatchObject({
      appKey: listedApp,
      kind: "grant",
      status: "created",
    });
  });

  test("an app this Bot already holds is ready: said in words, and nothing is filed", async () => {
    const answer = await ask(alice, aliceBot, {
      app: readyApp,
      reason: "需要它",
    });
    expect(readAppAccessRequestAnswer(answer)).toBeNull();
    expect(answer).toContain("已经可以使用");
    expect(
      (await rowsFor(alice)).filter((row) => row.serverId === readyApp),
    ).toEqual([]);
  });

  test("an app this deployment does not have is said plainly, and nothing is filed", async () => {
    const answer = await ask(alice, aliceBot, {
      app: `no-such-app-${suite}`,
      reason: "需要它",
    });
    expect(readAppAccessRequestAnswer(answer)).toBeNull();
    expect(answer).toContain("没有叫");
    expect(await rowsFor(alice)).toHaveLength(2);
  });

  test("arguments that name no app are refused without filing anything", async () => {
    const answer = await runAsTenant(alice, () =>
      toolFor(alice, aliceBot).execute({ app: "", reason: "" }),
    );
    expect(answer.startsWith("Refused.")).toBe(true);
    expect(await rowsFor(alice)).toHaveLength(2);
  });
});

describe("one person's requests are theirs (tenant frame)", () => {
  test("another person's frame reads none of them", async () => {
    expect(await rowsFor(bob)).toEqual([]);
    const [first] = await rowsFor(alice);
    expect(
      await runAsTenant(bob, () => store.appAccessRequest(first?.id ?? "")),
    ).toBeNull();
    expect(
      await runAsTenant(bob, () => store.pendingAppAccessRequests()),
    ).toEqual([]);
  });

  test("another person cannot withdraw one, and nothing changes", async () => {
    const [first] = await rowsFor(alice);
    expect(
      await runAsTenant(bob, () =>
        store.cancelAppAccessRequest({
          id: first?.id ?? "",
          requesterUserId: bob,
        }),
      ),
    ).toBeNull();
    expect(
      (await rowsFor(alice)).every((row) => row.status === "pending"),
    ).toBe(true);
  });

  test("a row stamped with somebody else's tenant cannot be written", async () => {
    expect(
      await refusal(() =>
        runAsTenant(bob, async () => {
          await database.insert(appAccessRequests).values({
            tenantId: alice,
            serverId: unlistedApp,
            botId: bobBot,
            requesterUserId: bob,
            kind: "enable",
          });
        }),
      ),
    ).toContain("row-level security");
  });

  test("a second person asking about the same app files their own request", async () => {
    const answer = await ask(bob, bobBot, {
      app: unlistedApp,
      reason: "我也要",
    });
    expect(readAppAccessRequestAnswer(answer)?.card.status).toBe("created");
    expect(await rowsFor(bob)).toHaveLength(1);
    expect(await rowsFor(alice)).toHaveLength(2);
  });

  test("the platform frame sees every pending request, with the app, the Bot and who asked", async () => {
    const pending = (await asPlatform(() => store.pendingAppAccessRequests()))
      .filter((request) => apps.includes(request.serverId))
      .map((request) => ({
        requester: request.requesterUserId,
        appKey: request.appKey,
        kind: request.kind,
        tenantId: request.tenantId,
      }))
      .sort((a, b) =>
        `${a.requester}${a.appKey}`.localeCompare(`${b.requester}${b.appKey}`),
      );
    expect(pending).toEqual([
      { requester: alice, appKey: listedApp, kind: "grant", tenantId: alice },
      {
        requester: alice,
        appKey: unlistedApp,
        kind: "enable",
        tenantId: alice,
      },
      { requester: bob, appKey: unlistedApp, kind: "enable", tenantId: bob },
    ]);
  });
});

describe("withdrawing and deciding", () => {
  test("the person who asked withdraws their own pending request", async () => {
    const [first] = (await rowsFor(alice)).filter(
      (row) => row.serverId === unlistedApp,
    );
    const cancelled = await runAsTenant(alice, () =>
      store.cancelAppAccessRequest({
        id: first?.id ?? "",
        requesterUserId: alice,
      }),
    );
    expect(cancelled).toMatchObject({ id: first?.id, status: "cancelled" });
    // 已撤回的不能再撤回一次。
    expect(
      await runAsTenant(alice, () =>
        store.cancelAppAccessRequest({
          id: first?.id ?? "",
          requesterUserId: alice,
        }),
      ),
    ).toBeNull();
  });

  test("once withdrawn, asking again files a new request", async () => {
    const answer = await ask(alice, aliceBot, {
      app: unlistedApp,
      reason: "还是需要",
    });
    expect(readAppAccessRequestAnswer(answer)?.card.status).toBe("created");
  });

  test("a decision closes a pending request once, in the asker's frame", async () => {
    const [grant] = (await rowsFor(alice)).filter(
      (row) => row.serverId === listedApp,
    );
    const decided = await runAsTenant(alice, () =>
      store.decideAppAccessRequest({
        id: grant?.id ?? "",
        status: "dismissed",
        by: "admin@example.test",
      }),
    );
    expect(decided).toMatchObject({
      status: "dismissed",
      decidedBy: "admin@example.test",
    });
    expect(decided?.decidedAt).not.toBeNull();
    expect(
      await runAsTenant(alice, () =>
        store.decideAppAccessRequest({
          id: grant?.id ?? "",
          status: "approved",
          by: "admin@example.test",
        }),
      ),
    ).toBeNull();
    // 别人的帧里决定不了它。
    const [bobs] = await rowsFor(bob);
    expect(
      await runAsTenant(alice, () =>
        store.decideAppAccessRequest({
          id: bobs?.id ?? "",
          status: "approved",
          by: "admin@example.test",
        }),
      ),
    ).toBeNull();
    expect((await rowsFor(bob))[0]?.status).toBe("pending");
  });
});

/*
 * 评审补充（I-2、M-4、M-5、M-9）：每项自备数据，不依赖上面用例的顺序。
 */
describe("guards that stand on their own", () => {
  const carol = `aar-${suite}-carol`;
  const dave = `aar-${suite}-dave`;
  const carolBot = `aar-${suite}-carol-bot`;
  const daveBot = `aar-${suite}-dave-bot`;
  /** 20 个应用，给 carol 造满 20 条 pending。 */
  const capApps = Array.from(
    { length: 20 },
    (_, index) => `aar-${suite}-cap-${index}`,
  );
  const extraApp = `aar-${suite}-extra`;
  const raceApp = `aar-${suite}-race`;
  /** dave 自己添加的私有应用：不是本部署的，不该向管理员申请。 */
  const daveOwnApp = `aar-${suite}-dave-own`;
  const teamApps = [...capApps, extraApp, raceApp];

  beforeAll(async () => {
    await asPlatform(async () => {
      await database
        .insert(users)
        .values(
          [carol, dave].map((id) => ({ id, email: `${id}@example.test` })),
        );
      for (const [id, owner] of [
        [carolBot, carol],
        [daveBot, dave],
      ] as const) {
        await database.insert(agents).values({
          id,
          tenantId: owner,
          name: `${owner} 的员工`,
          type: "built_in",
          configuration: {},
        });
        await database.insert(agentProfiles).values({
          agentId: id,
          tenantId: owner,
          ownerUserId: owner,
          title: "助理",
          roleDescription: "测试用。",
          avatarSeed: id,
          visibility: "private",
        });
      }
      await database.insert(mcpServers).values([
        ...teamApps.map((id) => ({
          tenantId: "team",
          id,
          title: `应用${id.slice(-8)}`,
          vendor: "test",
          url: "https://example.invalid/mcp",
          provenance: "custom",
        })),
        {
          tenantId: dave,
          id: daveOwnApp,
          title: `私有应用${suite}`,
          vendor: "test",
          url: "https://example.invalid/mcp",
          provenance: "custom",
        },
      ]);
    });
  });

  afterAll(async () => {
    await asPlatform(async () => {
      await database
        .delete(appAccessRequests)
        .where(inArray(appAccessRequests.requesterUserId, [carol, dave]));
      await database
        .delete(mcpServers)
        .where(inArray(mcpServers.id, [...teamApps, daveOwnApp]));
      await database
        .delete(agents)
        .where(inArray(agents.id, [carolBot, daveBot]));
      await database.delete(users).where(inArray(users.id, [carol, dave]));
    });
  });

  const pendingOf = (person: string) =>
    runAsTenant(person, () =>
      database
        .select({
          id: appAccessRequests.id,
          serverId: appAccessRequests.serverId,
        })
        .from(appAccessRequests)
        .where(
          and(
            eq(appAccessRequests.requesterUserId, person),
            eq(appAccessRequests.status, "pending"),
          ),
        ),
    );

  test("a person with 20 requests waiting is refused a 21st, and may ask again once one is withdrawn", async () => {
    await runAsTenant(carol, () =>
      database.insert(appAccessRequests).values(
        capApps.map((serverId) => ({
          serverId,
          botId: carolBot,
          requesterUserId: carol,
          kind: "enable",
        })),
      ),
    );
    const refused = await ask(carol, carolBot, {
      app: extraApp,
      reason: "第 21 条",
    });
    expect(refused.startsWith("Refused.")).toBe(true);
    expect(refused).toContain("20 条申请");
    expect(await pendingOf(carol)).toHaveLength(20);

    const [first] = await pendingOf(carol);
    await runAsTenant(carol, () =>
      store.cancelAppAccessRequest({
        id: first?.id ?? "",
        requesterUserId: carol,
      }),
    );
    const again = await ask(carol, carolBot, {
      app: extraApp,
      reason: "撤回一条之后",
    });
    expect(readAppAccessRequestAnswer(again)?.card.status).toBe("created");
    expect(await pendingOf(carol)).toHaveLength(20);
  });

  test("two filings at the same moment leave one request: one created, one handed the existing", async () => {
    const file = () =>
      runAsTenant(dave, () =>
        store.fileAppAccessRequest({
          serverId: raceApp,
          botId: daveBot,
          requesterUserId: dave,
          kind: "enable",
          note: "并发",
          maxPending: 20,
        }),
      );
    const outcomes = await Promise.all([file(), file()]);
    expect(outcomes.map((outcome) => outcome.outcome).sort()).toEqual([
      "created",
      "existing",
    ]);
    const ids = outcomes.map((outcome) =>
      outcome.outcome === "limited" ? null : outcome.request.id,
    );
    expect(ids[0]).toBe(ids[1]);
    expect(
      (await pendingOf(dave)).filter((row) => row.serverId === raceApp),
    ).toHaveLength(1);
  });

  test("withdrawing names nobody as the decider: the asker's own withdrawal is the status itself", async () => {
    const [request] = (await pendingOf(dave)).filter(
      (row) => row.serverId === raceApp,
    );
    const cancelled = await runAsTenant(dave, () =>
      store.cancelAppAccessRequest({
        id: request?.id ?? "",
        requesterUserId: dave,
      }),
    );
    expect(cancelled).toMatchObject({ status: "cancelled", decidedBy: null });
    expect(cancelled?.decidedAt).not.toBeNull();
  });

  test("an app the person added for themselves is theirs: nothing is filed for an administrator", async () => {
    const answer = await ask(dave, daveBot, {
      app: daveOwnApp,
      reason: "需要它",
    });
    expect(readAppAccessRequestAnswer(answer)).toBeNull();
    expect(answer).toContain("你自己添加的应用");
    expect(
      (await pendingOf(dave)).filter((row) => row.serverId === daveOwnApp),
    ).toEqual([]);
  });

  test("an enable request tells the model the Bot's owner installs the app after it is listed", async () => {
    const answer = await ask(dave, daveBot, {
      app: extraApp,
      reason: "需要它",
    });
    expect(readAppAccessRequestAnswer(answer)?.sentence).toContain(
      "员工的主人",
    );
  });
});

/*
 * 能力市场（规格 5.4、5.6 第 2–3 条）：员工持有一个团队账号应用、但还没批准共享使用时，成员也能申请授予；
 * 管理员批准时授予只读动作、同时为这位员工记共享使用批准（装上就能用），可选地对所有成员开放（上架）。
 *
 * 经真实的路由、真实的共享使用 store 与闸门；租户照生产一人一个：员工在主人的租户里，请求在这个人自己的帧里，
 * 管理员带能力（`adminScope`）。所以批准写下的东西要落在员工主人能读到的地方，这里用主人的读法断言。
 */
describe("approving a grant on a team-account app (capability market)", () => {
  const alice2 = `aar-${suite}-mk-alice`;
  const bob2 = `aar-${suite}-mk-bob`;
  const admin2 = `aar-${suite}-mk-admin`;
  const members = [alice2, bob2];
  const botA = `aar-${suite}-mk-bot-a`;
  const botB = `aar-${suite}-mk-bot-b`;
  /** 甲的 Team Bot：以前私有时管理员批准过「只有主人」，后来发布给全队。 */
  const teamBotT = `aar-${suite}-mk-team-t`;
  /** 甲的另一位 Team Bot：乙申请之后又被收回发布。 */
  const teamBotU = `aar-${suite}-mk-team-u`;
  /** 没有主人的员工（目录里的系统员工）。 */
  const orphan = `aar-${suite}-mk-orphan`;
  const marketBots = [botA, botB, teamBotT, teamBotU, orphan];
  const slug = suite.replace(/-/g, "_");
  /** 已连接团队账号、`owner_grants=admin`、没上架的 Shared 应用；A 持有它的写动作、没有共享使用批准。 */
  const teamApp = `composio-aarteam_${slug}`;
  /** 同样的另一个应用：批准时对所有成员开放。 */
  const openApp = `composio-aaropen_${slug}`;
  const sharedApps = [teamApp, openApp];
  let releaseAdmin: (() => Promise<void>) | undefined;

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
  const broker = { listApps: async () => [] } as unknown as ComposioBroker;

  function as(actorId: string) {
    const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
      context,
      next,
    ) => {
      context.set("actor", {
        id: actorId,
        email: `${actorId}@example.test`,
        role: actorId === admin2 ? "admin" : "user",
      } as never);
      await runAsTenant(actorId, () => next());
    };
    return createPluginRoutes(
      plugins,
      session,
      async () => true,
      undefined,
      { broker, sharedUse: { store: sharedStore, audience } },
      adminScope,
    );
  }
  const send = (actorId: string, path: string, body?: unknown) =>
    Promise.resolve(
      as(actorId).request(
        path,
        body === undefined
          ? undefined
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      ),
    );

  /** 甲为 A 申请一个应用，答回申请。 */
  async function fileForA(app: string) {
    const filed = await send(alice2, "/access-requests", {
      agentId: botA,
      app,
    });
    expect([200, 201]).toContain(filed.status);
    return ((await filed.json()) as { request: { id: string; kind: string } })
      .request;
  }

  /** 一个人在自己的帧里读到的：这个应用在一位员工上对他是什么状态。 */
  const stateFor = async (userId: string, agentId: string, app: string) =>
    (
      await runAsTenant(userId, () =>
        plugins.inspectApp({
          app,
          agentId,
          userId,
          composioConfigured: true,
        }),
      )
    )?.access.state;
  /** 员工的主人读到的：这个应用在 A 上对甲是什么状态。 */
  const stateForAlice = (app: string) => stateFor(alice2, botA, app);

  const grantsOf = (agentId: string) =>
    asPlatform(async () =>
      (
        await database
          .select({ ref: pluginGrants.ref })
          .from(pluginGrants)
          .where(eq(pluginGrants.agentId, agentId))
      )
        .map((grant) => grant.ref)
        .sort(),
    );
  const grantsOfA = () => grantsOf(botA);

  const listedRefs = async () => {
    const response = await send(admin2, "/listings");
    expect(response.status).toBe(200);
    return (
      (await response.json()) as { listings: { kind: string; ref: string }[] }
    ).listings
      .filter((listing) => listing.kind === "mcp")
      .map((listing) => listing.ref);
  };

  const statusOf = async (requestId: string) =>
    (
      await asPlatform(() =>
        database
          .select({ status: appAccessRequests.status })
          .from(appAccessRequests)
          .where(eq(appAccessRequests.id, requestId)),
      )
    )[0]?.status;

  beforeAll(async () => {
    releaseAdmin = await seedAdministrator(database, admin2);
    await asPlatform(async () => {
      await database
        .insert(users)
        .values(
          members.map((who) => ({ id: who, email: `${who}@example.test` })),
        );
      for (const [bot, owner] of [
        [botA, alice2],
        [botB, bob2],
      ] as const) {
        await database.insert(agents).values({
          id: bot,
          tenantId: owner,
          name: `员工 ${bot}`,
          type: "built_in",
          configuration: {},
        });
        await database.insert(agentProfiles).values({
          agentId: bot,
          tenantId: owner,
          ownerUserId: owner,
          title: "助理",
          roleDescription: "测试用。",
          avatarSeed: bot,
          visibility: "private",
        });
      }
      for (const app of sharedApps) {
        await database.insert(mcpServers).values({
          tenantId: "team",
          id: app,
          title: `团队账号 ${app.slice(-8)}`,
          vendor: "composio",
          url: `composio://${app.slice("composio-".length)}`,
          provenance: "composio",
          authScheme: "OAUTH2",
          accountMode: "shared",
          sharedVendorUserId: `xiongbao-deployment:test:${app}`,
          sharedConnectedAt: new Date(),
          sharedConnectedBy: admin2,
          sharedVerified: true,
          ownerGrants: "admin",
          ownerGrantsChosenAt: new Date(),
        });
        await database.insert(mcpTools).values([
          {
            tenantId: "team",
            serverId: app,
            name: "read",
            description: "读。",
            effect: "read",
          },
          {
            tenantId: "team",
            serverId: app,
            name: "send",
            description: "发。",
            effect: "write",
          },
        ]);
        // A 已经持有写动作（管理员以前给的），只是团队账号还没批准它用：shared_not_approved。
        await database.insert(pluginGrants).values({
          tenantId: alice2,
          kind: "mcp",
          ref: `${app}/send`,
          agentId: botA,
          grantedBy: `${admin2}@example.test`,
        });
      }

      // 甲的两位 Team Bot（在 team 租户、主人是甲，发布给全队），各自已持有 teamApp 的写动作。
      for (const bot of [teamBotT, teamBotU]) {
        await database.insert(agents).values({
          id: bot,
          tenantId: "team",
          name: `员工 ${bot}`,
          type: "built_in",
          configuration: {},
        });
        await database.insert(agentProfiles).values({
          agentId: bot,
          tenantId: "team",
          ownerUserId: alice2,
          title: "助理",
          roleDescription: "测试用。",
          avatarSeed: bot,
          visibility: "private",
        });
        await database.insert(teamBotPublications).values({
          tenantId: "team",
          agentId: bot,
          publishedBy: alice2,
          audience: "team",
        });
        await database.insert(pluginGrants).values({
          tenantId: "team",
          kind: "mcp",
          ref: `${teamApp}/send`,
          agentId: bot,
          grantedBy: `${admin2}@example.test`,
        });
      }
      // 没有主人的员工，也持有 teamApp 的写动作。
      await database.insert(agents).values({
        id: orphan,
        tenantId: "system",
        name: `员工 ${orphan}`,
        type: "built_in",
        configuration: {},
      });
      await database.insert(pluginGrants).values({
        tenantId: "system",
        kind: "mcp",
        ref: `${teamApp}/send`,
        agentId: orphan,
        grantedBy: `${admin2}@example.test`,
      });
    });
    // T 私有时管理员批准过「只有主人，允许外部输入」：记在主人甲名下。受众比现在窄，外部输入比现在宽。
    await runAsTenant(alice2, () =>
      sharedStore.setApproval({
        botId: teamBotT,
        serverId: teamApp,
        approval: { audience: "owner", outsideInput: true, members: [] },
        by: admin2,
      }),
    );
  });

  afterAll(async () => {
    await asPlatform(async () => {
      await database
        .delete(sharedUseApprovals)
        .where(inArray(sharedUseApprovals.agentId, marketBots));
      await database
        .delete(pluginInstallListings)
        .where(
          and(
            eq(pluginInstallListings.tenantId, "system"),
            inArray(pluginInstallListings.ref, sharedApps),
          ),
        );
      await database
        .delete(appAccessRequests)
        .where(inArray(appAccessRequests.botId, marketBots));
      await database
        .delete(pluginGrants)
        .where(inArray(pluginGrants.agentId, marketBots));
      await database
        .delete(mcpTools)
        .where(inArray(mcpTools.serverId, sharedApps));
      await database
        .delete(mcpServers)
        .where(inArray(mcpServers.id, sharedApps));
      await database
        .delete(teamBotPublications)
        .where(inArray(teamBotPublications.agentId, marketBots));
      await database.delete(agents).where(inArray(agents.id, marketBots));
      await database.delete(users).where(inArray(users.id, members));
    });
    await releaseAdmin?.();
  });

  test("shared app grant approval admits shared use", async () => {
    expect(await stateForAlice(teamApp)).toBe("shared_not_approved");
    const request = await fileForA(teamApp);
    expect(request.kind).toBe("grant");

    const approved = await send(
      admin2,
      `/access-requests/${request.id}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { granted: string[] }).granted).toEqual([
      `${teamApp}/read`,
    ]);

    // 只读动作授予了 A；共享使用批准落在甲读得到的地方，A 对甲就绪。
    expect(await grantsOfA()).toEqual(
      expect.arrayContaining([`${teamApp}/read`, `${teamApp}/send`]),
    );
    expect(await stateForAlice(teamApp)).toBe("ready");
    expect(await statusOf(request.id)).toBe("approved");
    // 不带 openToMembers：不上架。
    expect(await listedRefs()).not.toContain(teamApp);
  });

  test("openToMembers that is not true or false is refused, and the request stays pending", async () => {
    const request = await fileForA(openApp);
    const refused = await send(
      admin2,
      `/access-requests/${request.id}/approve`,
      { openToMembers: "yes" },
    );
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "openToMembers 必须是真或假。",
    );
    expect(await statusOf(request.id)).toBe("pending");
    expect(await listedRefs()).not.toContain(openApp);
  });

  test("openToMembers lists the app", async () => {
    const request = await fileForA(openApp);
    const approved = await send(
      admin2,
      `/access-requests/${request.id}/approve`,
      { openToMembers: true },
    );
    expect(approved.status).toBe(200);
    expect(await stateForAlice(openApp)).toBe("ready");
    expect(await listedRefs()).toContain(openApp);

    // 乙以后装它不用再申请。
    const market = await send(bob2, "/market");
    expect(market.status).toBe(200);
    const item = ((await market.json()) as MarketPage).items.find(
      (entry) => entry.ref === openApp,
    );
    expect(item?.action).toEqual({ kind: "install", via: "listed" });
  });

  test("approving widens a narrower approval to the Team Bot's audience, keeping what it already allowed, so the teammate who asked can use it", async () => {
    // 乙是队友、不是主人：旧的「只有主人」不放他进团队账号。
    expect(await stateFor(bob2, teamBotT, teamApp)).toBe("shared_not_approved");
    const filed = await send(bob2, "/access-requests", {
      agentId: teamBotT,
      app: teamApp,
    });
    expect(filed.status).toBe(201);
    const { request } = (await filed.json()) as {
      request: { id: string; kind: string };
    };
    expect(request.kind).toBe("grant");

    const approved = await send(
      admin2,
      `/access-requests/${request.id}/approve`,
      {},
    );
    expect(approved.status).toBe(200);
    expect(await stateFor(bob2, teamBotT, teamApp)).toBe("ready");
    // 并集：受众放宽到全队，原来允许的外部输入不收回。
    const [approval] = await asPlatform(() =>
      database
        .select({
          audience: sharedUseApprovals.audience,
          outsideInput: sharedUseApprovals.outsideInput,
          tenantId: sharedUseApprovals.tenantId,
        })
        .from(sharedUseApprovals)
        .where(eq(sharedUseApprovals.agentId, teamBotT)),
    );
    expect(approval).toEqual({
      audience: "team",
      outsideInput: true,
      tenantId: alice2,
    });
  });

  test("a Bot with no owner: nothing to request, and an older request is not approved", async () => {
    const filed = await send(alice2, "/access-requests", {
      agentId: orphan,
      app: teamApp,
    });
    expect(filed.status).toBe(409);
    expect(((await filed.json()) as { error: string }).error).toContain(
      "没有主人",
    );

    // 这次改动之前提的申请：批准答 409，申请保持待处理，什么授予都不留。
    const older = await runAsTenant(alice2, () =>
      plugins.fileAppAccessRequest({
        serverId: teamApp,
        botId: orphan,
        requesterUserId: alice2,
        kind: "grant",
        note: null,
        maxPending: 20,
      }),
    );
    if (older.outcome === "limited") throw new Error("limited");
    const refused = await send(
      admin2,
      `/access-requests/${older.request.id}/approve`,
      {},
    );
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe(
      `这位员工没有主人，「团队账号 ${teamApp.slice(-8)}」的团队账号只给有主人的员工用，所以没法批准。申请保持待处理，可以驳回它。`,
    );
    expect(await statusOf(older.request.id)).toBe("pending");
    expect(await grantsOf(orphan)).toEqual([`${teamApp}/send`]);
  });

  test("a teammate who can no longer use the Bot is not approved, and nothing is granted", async () => {
    const filed = await send(bob2, "/access-requests", {
      agentId: teamBotU,
      app: teamApp,
    });
    expect(filed.status).toBe(201);
    const { request } = (await filed.json()) as { request: { id: string } };
    // 主人在管理员处理之前收回了发布：员工又只开放给主人。
    await asPlatform(() =>
      database
        .delete(teamBotPublications)
        .where(eq(teamBotPublications.agentId, teamBotU)),
    );

    const refused = await send(
      admin2,
      `/access-requests/${request.id}/approve`,
      {},
    );
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe(
      `申请人现在不在这位员工的使用范围里，批准了也用不上「团队账号 ${teamApp.slice(-8)}」的团队账号。申请保持待处理，可以驳回它。`,
    );
    expect(await statusOf(request.id)).toBe("pending");
    expect(await grantsOf(teamBotU)).toEqual([`${teamApp}/send`]);
    const approvals = await asPlatform(() =>
      database
        .select({ agentId: sharedUseApprovals.agentId })
        .from(sharedUseApprovals)
        .where(eq(sharedUseApprovals.agentId, teamBotU)),
    );
    expect(approvals).toEqual([]);
  });
});

// The pool closes last, after every cleanup above has run its queries (database-pool-closing).
afterAll(async () => {
  await database.$client.close();
});
