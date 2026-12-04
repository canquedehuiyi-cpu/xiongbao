import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import * as controls from "../src/admin/controls";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  auditEvents,
  brokeredAccounts,
  composioConnections,
  mcpServers,
  mcpTools,
  pluginGrants,
} from "../src/db/schema";
import { setEdition } from "../src/edition";
import { createAccountModeSwitch } from "../src/plugins/account-mode";
import { asComposioBroker } from "../src/plugins/arcade-adapter";
import type {
  ArcadeBroker,
  BrokerApp,
  ComposioBroker,
} from "../src/plugins/broker";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore, refFromToolName } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 通过第三方平台添加的「我的应用」（规格 §5.3a）。
 *
 * - 成员经 `POST /composio/apps` 加的是自己名下的一行（`own-<随机>`），指向站点那份认证配置；第一次有人用
 *   这个工具包时才建那份配置，之后一律复用。两个人加同一个工具包各得一行，互相看不见。
 * - 同一个工具包已经是站点预置：409 和原话，厂商那边什么都不建。`ownerApps` 关掉的人加不了。
 * - 删自己的平台应用：只撤本人员工的授予和本人的连接，不删站点的认证配置，不碰别人的连接。本人名下还有别的
 *   应用在用同一个连接（Arcade 是同一个认证提供商）时，连接留着。
 * - 同一个工具包上有一行旧的团队行（`composio-<slug>`，按编号排在前面）时，成员自己那一行照旧应答他自己的
 *   员工，不会被当成站点共用账号的预置拒绝。
 *
 * 厂商一个都不连：平台换成记账的替身，调用经 `callVendor` 记下用的是谁的账号。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const hex = randomUUID().slice(0, 8);
const suite = `oab-${hex}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
/** 只用站点预置、自己没有加过的人。 */
const personC = `${suite}-c`;
const admin = `${suite}-admin`;
const people = [personA, personB, personC];
const botA = `${suite}-bot-a`;
const botB = `${suite}-bot-b`;
/** 管理员的公开员工：别人用时只认站点预置（规格 §5.2a）。 */
const botT = `${suite}-bot-t`;
const allBots = [botA, botB, botT];

/** Composio 目录里的应用。名字都带这一组的标记，清理时按它找。 */
const GMAIL = `oab_${hex}_gmail`;
const PRESET = `oab_${hex}_preset`;
const REMOVED = `oab_${hex}_removed`;
const LEGACY = `oab_${hex}_legacy`;
const OFF = `oab_${hex}_off`;
/** 站点那份配置是 key，目录却答 OAuth。 */
const KEYED = `oab_${hex}_keyed`;
/** 成员先加成自己的，管理员后加成预置。 */
const KEPT = `oab_${hex}_kept`;
const SWITCHED = `oab_${hex}_switched`;
const ADMIN_OWN = `oab_${hex}_adminown`;
const PERSONAL = `oab_${hex}_personal`;
/** 动作名很长的平台应用：`mcp__own-<编号>__<动作>` 超过 64 个字符。 */
const SHEETS = `oab_${hex}_sheets`;
const LONG_ACTION =
  "GOOGLESHEETS_SPREADSHEETS_VALUES_BATCH_CLEAR_BY_DATA_FILTER";
/** 站点预置用共用账号；成员自己也加了一份（没连自己的账号）。 */
const SHARED = `oab_${hex}_shared`;
const SHARED_ACCOUNT = `xiongbao-deployment:${suite}:shared`;
/** Arcade 目录里的两个应用，同一个认证提供商（Google）。 */
const ARCADE_GMAIL = `Oab${hex}Gmail`;
const ARCADE_CALENDAR = `Oab${hex}Calendar`;
/** 同一个提供商：成员自己加的是 Drive，管理员的预置是 Docs。 */
const ARCADE_DRIVE = `Oab${hex}Drive`;
const ARCADE_DOCS = `Oab${hex}Docs`;

const PRESET_EXISTS = "站点已经提供了这个应用，直接装给员工就行。";
const OWNER_APPS_OFF = "管理员关掉了你自己添加和安装应用。";

const directoryEntry = (slug: string): BrokerApp => ({
  slug,
  name: slug,
  description: "",
  logo: null,
  categories: [],
  actionCount: 1,
  connection: { kind: "consent" },
});

/** 厂商那边被问到的每一件事，按顺序。 */
const vendor: string[] = [];
/** 站点在厂商那边已有认证配置的工具包。 */
const configs = new Set<string>();
/** 已有的那份配置建的时候是哪种认证方式（没记的答 null）。 */
const schemes = new Map<string, string>();
const composio = {
  listApps: async () => {
    vendor.push("listApps");
    return [
      GMAIL,
      PRESET,
      REMOVED,
      LEGACY,
      OFF,
      KEYED,
      KEPT,
      SWITCHED,
      ADMIN_OWN,
      PERSONAL,
      SHEETS,
    ].map(directoryEntry);
  },
  ensureAuthConfig: async ({ toolkit }: { toolkit: string }) => {
    if (configs.has(toolkit)) {
      vendor.push(`ensureAuthConfig:${toolkit}:standing`);
      return "standing";
    }
    configs.add(toolkit);
    vendor.push(`ensureAuthConfig:${toolkit}:created`);
    return "created";
  },
  standingScheme: async (toolkit: string) => schemes.get(toolkit) ?? null,
  deleteAuthConfig: async (toolkit: string) => {
    vendor.push(`deleteAuthConfig:${toolkit}`);
  },
  revoke: async ({ userId, toolkit }: { userId: string; toolkit: string }) => {
    vendor.push(`revoke:${userId}:${toolkit}`);
    return true;
  },
  isConnected: async () => true,
} as unknown as ComposioBroker;

/** Arcade 的替身：两个应用同一个提供商，撤销按「人 + 提供商」记。 */
const arcadeVendor: string[] = [];
const arcade: ArcadeBroker = {
  grantIsLocal: true,
  authorizations: {
    status: async () => ({ status: "pending", userId: null, scopes: [] }),
    confirmReturn: async () => ({ mismatch: true }),
  },
  grantsFor: async () => [],
  authProviderOf: async () => "google",
  listApps: async () =>
    [ARCADE_GMAIL, ARCADE_CALENDAR, ARCADE_DRIVE, ARCADE_DOCS].map(
      directoryEntry,
    ),
  ensureAuthConfig: async () => "not-needed",
  deleteAuthConfig: async (toolkit) => {
    arcadeVendor.push(`deleteAuthConfig:${toolkit}`);
  },
  authorize: async () => ({
    redirectUrl: "https://vendor.example/consent",
    authorizationId: "never",
  }),
  accountsOf: async () => [],
  isConnected: async () => true,
  revoke: async ({ toolkit }) => {
    arcadeVendor.push(`revoke:${toolkit}`);
    return true;
  },
  connectionFields: async () => [],
  connectWithFields: async () => ({ accountId: "never" }),
  revokeAccount: async () => {},
  accountName: async () => null,
};

/** 每次调用用的是哪个账号：`actorId` 是平台那边的身份。 */
const sent: { url: string; actorId?: string; tool: string }[] = [];
const storeOptions = {
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce" as const, deny: [], allow: ["true"] }),
};
const composioStore = createPluginStore({
  ...storeOptions,
  broker: composio,
  callVendor: async (connection, tool) => {
    sent.push({ url: connection.url, actorId: connection.actorId, tool });
    return { text: "[]", isError: false, truncated: false };
  },
});
/** 共用账号的批准一律放行：这里问的是调用用了哪一行、哪个账号。 */
const sharedStore = createPluginStore({
  ...storeOptions,
  broker: composio,
  sharedUse: async () => ({ allowed: true }),
  callVendor: async (connection, tool) => {
    sent.push({ url: connection.url, actorId: connection.actorId, tool });
    return { text: "[]", isError: false, truncated: false };
  },
});
const arcadeStore = createPluginStore({
  ...storeOptions,
  brokerProvider: "arcade",
  broker: asComposioBroker(arcade),
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});
const accountModes = createAccountModeSwitch({
  store: composioStore,
  teamRules: undefined,
  deploymentId: `dep-${suite}`,
  audit: createAuditStore(database),
});

/** 以 `actorId` 登录的插件接口，会话自己带着角色。 */
function routesFor(actorId: string, provider: "composio" | "arcade") {
  const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: actorId === admin ? "admin" : "user",
    } as never);
    await runAsTenant(actorId, () => next());
  };
  return new Hono().route(
    "/api/plugins",
    provider === "composio"
      ? createPluginRoutes(
          composioStore,
          session,
          async () => true,
          undefined,
          { broker: composio },
          adminScope,
          accountModes,
        )
      : createPluginRoutes(
          arcadeStore,
          session,
          async () => true,
          undefined,
          { broker: asComposioBroker(arcade), provider: "arcade", arcade },
          adminScope,
        ),
  );
}

const request = (
  actor: string,
  method: string,
  path: string,
  body?: unknown,
  provider: "composio" | "arcade" = "composio",
) =>
  routesFor(actor, provider).request(`/api/plugins${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const answer = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as unknown,
});

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

/** 加一个平台应用（不说加到哪里），答它的编号。 */
async function add(
  actor: string,
  slug: string,
  provider: "composio" | "arcade" = "composio",
) {
  const added = await answer(
    await request(actor, "POST", "/composio/apps", { slug }, provider),
  );
  expect(added.status).toBe(201);
  return (added.body as { server: { id: string } }).server.id;
}

/** 某个应用地址上的每一行，按平台身份读。 */
const rowsAt = (url: string) =>
  asPlatform(() =>
    database
      .select({
        id: mcpServers.id,
        tenantId: mcpServers.tenantId,
        provenance: mcpServers.provenance,
      })
      .from(mcpServers)
      .where(eq(mcpServers.url, url))
      .orderBy(mcpServers.id),
  );

/** 谁在某个工具包上有连接。 */
const connectedTo = (toolkit: string) =>
  asPlatform(async () =>
    (
      await database
        .select({ userId: composioConnections.userId })
        .from(composioConnections)
        .where(eq(composioConnections.toolkit, toolkit))
    )
      .map((row) => row.userId)
      .sort(),
  );

async function connect(
  person: string,
  toolkit: string,
  provider: "composio" | "arcade" = "composio",
) {
  await runAsTenant(person, () =>
    database
      .insert(composioConnections)
      .values({ toolkit, userId: person, verified: true, provider }),
  );
}

const grantsOn = (agentId: string) =>
  asPlatform(async () =>
    (
      await database
        .select({ ref: pluginGrants.ref })
        .from(pluginGrants)
        .where(eq(pluginGrants.agentId, agentId))
    )
      .map((row) => row.ref)
      .sort(),
  );

/** 给一个人自己的平台行挂一个动作，再装给他的员工。 */
async function grantAction(
  person: string,
  bot: string,
  serverId: string,
  tool: string,
) {
  await runAsTenant(person, async () => {
    await database
      .insert(mcpTools)
      .values({
        serverId,
        tenantId: person,
        name: tool,
        description: "",
        inputSchema: { type: "object", properties: {} },
        effect: "read",
      })
      .onConflictDoNothing();
    await composioStore.grant("mcp", `${serverId}/${tool}`, bot, person);
  });
}

const realFetch = globalThis.fetch;
let releaseAdmin: (() => Promise<void>) | undefined;

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmin = await seedAdministrator(database, admin);
  await asPlatform(async () => {
    await seedPeople(database, people);
    await database.insert(agents).values(
      [
        [botA, personA],
        [botB, personB],
      ].map(([id, owner]) => ({
        id: id as string,
        tenantId: owner as string,
        name: "Desk",
        type: "built_in" as const,
        configuration: {},
      })),
    );
    await database.insert(agentProfiles).values(
      [
        [botA, personA],
        [botB, personB],
      ].map(([agentId, owner]) => ({
        agentId: agentId as string,
        tenantId: owner as string,
        ownerUserId: owner as string,
        title: "Desk",
        roleDescription: "Answers questions.",
        avatarSeed: "seed",
        visibility: "private" as const,
      })),
    );
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  try {
    await asPlatform(async () => {
      await database
        .delete(pluginGrants)
        .where(inArray(pluginGrants.agentId, allBots));
      const marked = or(
        like(mcpServers.url, `%oab_${hex}_%`),
        like(mcpServers.url, `%Oab${hex}%`),
      );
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
            like(composioConnections.toolkit, `oab_${hex}_%`),
            like(composioConnections.toolkit, `Oab${hex}%`),
          ),
        );
      await database
        .delete(brokeredAccounts)
        .where(inArray(brokeredAccounts.userId, people));
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, allBots));
      await database.delete(agents).where(inArray(agents.id, allBots));
      await removePeople(database, people);
    });
    await releaseAdmin?.();
  } finally {
    await database.$client.close();
  }
});

describe("adding a platform app as one's own", () => {
  test("a member adds a Composio toolkit as their own", async () => {
    vendor.length = 0;
    const ofA = await add(personA, GMAIL);
    expect(ofA.startsWith("own-")).toBeTrue();
    expect(ofA).not.toContain(personA);
    expect(await rowsAt(`composio://${GMAIL}`)).toEqual([
      { id: ofA, tenantId: personA, provenance: "composio" },
    ]);
    // 站点那份认证配置是第一次有人用这个工具包时建的。
    expect(vendor).toEqual(["listApps", `ensureAuthConfig:${GMAIL}:created`]);

    // 再加一次是同一行，平台那边什么都不再问（认证配置、列动作都不做，规格 §5.5）。
    vendor.length = 0;
    expect(await add(personA, GMAIL)).toBe(ofA);
    expect(vendor).toEqual(["listApps"]);

    // B 加同一个工具包，得他自己的一行，同样指向站点那份配置；两人互相看不见。
    vendor.length = 0;
    const ofB = await add(personB, GMAIL);
    expect(ofB).not.toBe(ofA);
    expect(vendor).toEqual(["listApps", `ensureAuthConfig:${GMAIL}:standing`]);
    expect(
      (await rowsAt(`composio://${GMAIL}`)).map((row) => row.tenantId).sort(),
    ).toEqual([personA, personB].sort());
    const seenBy = async (person: string) =>
      (await runAsTenant(person, () => composioStore.listServers())).map(
        (server) => server.id,
      );
    expect(await seenBy(personA)).toContain(ofA);
    expect(await seenBy(personA)).not.toContain(ofB);
    expect(await seenBy(personB)).toContain(ofB);
    expect(await seenBy(personB)).not.toContain(ofA);
  });

  test("the directory is open to every signed-in person", async () => {
    const listed = await answer(
      await request(personA, "GET", "/composio/apps"),
    );
    expect(listed.status).toBe(200);
    const apps = (listed.body as { apps: { slug: string; enabled: boolean }[] })
      .apps;
    expect(apps.map((app) => app.slug)).toContain(GMAIL);
  });

  test("adding a toolkit that is a preset is refused", async () => {
    // 管理员加成站点预置。
    const preset = await answer(
      await request(admin, "POST", "/composio/apps", {
        slug: PRESET,
        target: "preset",
      }),
    );
    expect(preset.status).toBe(201);
    const before = await rowsAt(`composio://${PRESET}`);
    expect(before.map((row) => row.tenantId)).toEqual(["team"]);

    vendor.length = 0;
    expect(
      await answer(
        await request(personA, "POST", "/composio/apps", { slug: PRESET }),
      ),
    ).toEqual({ status: 409, body: { error: PRESET_EXISTS } });
    expect(await rowsAt(`composio://${PRESET}`)).toEqual(before);
    // 目录是读过的；在厂商那边建东西的那一步没有走到。
    expect(vendor).toEqual(["listApps"]);

    // 成员说要加成站点预置：不是他能做的。
    vendor.length = 0;
    expect(
      (
        await request(personA, "POST", "/composio/apps", {
          slug: GMAIL,
          target: "preset",
        })
      ).status,
    ).toBe(403);
    expect(vendor).toEqual([]);
  });

  test("a person whose ownerApps is off cannot add a platform app", async () => {
    const real = controls.enterpriseControls();
    const spy = spyOn(controls, "enterpriseControls").mockReturnValue({
      ...real,
      capabilityFor: async (userId: string, capability: string) =>
        !(userId === personA && capability === "ownerApps"),
    } as never);
    try {
      vendor.length = 0;
      expect(
        await answer(
          await request(personA, "POST", "/composio/apps", { slug: OFF }),
        ),
      ).toEqual({ status: 403, body: { error: OWNER_APPS_OFF } });
      expect(await rowsAt(`composio://${OFF}`)).toEqual([]);
      expect(vendor).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("removing one's own platform app", () => {
  test("removing it revokes only the member's connection", async () => {
    const ofA = await add(personA, REMOVED);
    const ofB = await add(personB, REMOVED);
    await connect(personA, REMOVED);
    await connect(personB, REMOVED);
    await grantAction(personA, botA, ofA, "REMOVED_FETCH");
    await grantAction(personB, botB, ofB, "REMOVED_FETCH");

    vendor.length = 0;
    const removed = await request(personA, "DELETE", `/servers/${ofA}`);
    expect(removed.status).toBe(200);

    // 只撤了 A 的连接；站点的认证配置没删。
    expect(vendor).toEqual([`revoke:${personA}:${REMOVED}`]);
    expect(await connectedTo(REMOVED)).toEqual([personB]);
    // A 的行和 A 员工的授予没了；B 的都在。
    expect(
      (await rowsAt(`composio://${REMOVED}`)).map((row) => row.id),
    ).toEqual([ofB]);
    expect(await grantsOn(botA)).not.toContain(`${ofA}/REMOVED_FETCH`);
    expect(await grantsOn(botB)).toContain(`${ofB}/REMOVED_FETCH`);
  });

  test("another own app on the same provider keeps the connection", async () => {
    const gmail = await add(personA, ARCADE_GMAIL, "arcade");
    const calendar = await add(personA, ARCADE_CALENDAR, "arcade");
    expect(gmail.startsWith("own-")).toBeTrue();
    await connect(personA, ARCADE_GMAIL, "arcade");
    await connect(personA, ARCADE_CALENDAR, "arcade");

    // 删 Gmail：日历还在用同一个 Google 连接，厂商那边什么都不撤，日历的连接照旧。
    arcadeVendor.length = 0;
    expect(
      (
        await request(
          personA,
          "DELETE",
          `/servers/${gmail}`,
          undefined,
          "arcade",
        )
      ).status,
    ).toBe(200);
    expect(arcadeVendor).toEqual([]);
    expect(await connectedTo(ARCADE_CALENDAR)).toEqual([personA]);
    expect(await connectedTo(ARCADE_GMAIL)).toEqual([]);

    // 再删日历：名下没有别的应用在用这个连接了，才撤，而且只撤本人的；认证配置照旧不删。
    expect(
      (
        await request(
          personA,
          "DELETE",
          `/servers/${calendar}`,
          undefined,
          "arcade",
        )
      ).status,
    ).toBe(200);
    expect(arcadeVendor).toEqual([`revoke:${ARCADE_CALENDAR}`]);
    expect(await connectedTo(ARCADE_CALENDAR)).toEqual([]);
  });
});

describe("the caller's own platform row answers for their app", () => {
  test("a legacy team row at the same app, sorting first, does not take over a member's own app", async () => {
    const ofA = await add(personA, LEGACY);
    // 一行旧的团队行，按编号排在 `own-` 前面，账号方式是站点共用账号。
    await asPlatform(() =>
      database.insert(mcpServers).values({
        id: `composio-${LEGACY}`,
        tenantId: "team",
        title: "Legacy",
        vendor: "Composio",
        url: `composio://${LEGACY}`,
        provenance: "composio",
        authScheme: "OAUTH2",
        accountMode: "shared",
        sharedVendorUserId: `xiongbao-deployment:${suite}`,
        sharedConnectedAt: new Date(),
        sharedConnectedBy: admin,
      }),
    );
    await connect(personA, LEGACY);
    await grantAction(personA, botA, ofA, "LEGACY_FETCH");

    sent.length = 0;
    const called = await runAsTenant(personA, () =>
      composioStore.callTool({
        ref: `${ofA}/LEGACY_FETCH`,
        args: {},
        botId: botA,
        actorId: personA,
      }),
    );
    expect(called.isError).toBe(false);
    // 用的是 A 自己连的账号，不是站点的共用账号。
    expect(sent).toEqual([
      { url: `composio://${LEGACY}`, actorId: personA, tool: "LEGACY_FETCH" },
    ]);

    // 删 A 自己的那一行：团队行还在同一个工具包上，A 的连接留着，厂商那边什么都不撤。
    vendor.length = 0;
    expect((await request(personA, "DELETE", `/servers/${ofA}`)).status).toBe(
      200,
    );
    expect(vendor).toEqual([]);
    expect(await connectedTo(LEGACY)).toEqual([personA]);
    expect((await rowsAt(`composio://${LEGACY}`)).map((row) => row.id)).toEqual(
      [`composio-${LEGACY}`],
    );
  });
});

describe("a member's own row on an app the site already has a config for", () => {
  test("records the scheme the standing config was made with, not the directory's", async () => {
    // 站点那份配置早就有了（谁加的、那些行还在不在都不知道），建的时候是 key；目录现在答 OAuth。
    configs.add(KEYED);
    schemes.set(KEYED, "API_KEY");
    const ofB = await add(personB, KEYED);
    const [row] = await asPlatform(() =>
      database
        .select({ authScheme: mcpServers.authScheme })
        .from(mcpServers)
        .where(eq(mcpServers.id, ofB)),
    );
    expect(row?.authScheme).toBe("API_KEY");
  });
});

/** 以 `person` 的员工调他自己平台行上的一个动作，答厂商被问到的那一次。 */
async function callAs(person: string, bot: string, ref: string) {
  sent.length = 0;
  const called = await runAsTenant(person, () =>
    composioStore.callTool({ ref, args: {}, botId: bot, actorId: person }),
  );
  return { isError: called.isError, sent: [...sent] };
}

/** 管理员把一个工具包加成站点预置，答预置行的编号。 */
async function addPreset(
  slug: string,
  provider: "composio" | "arcade" = "composio",
) {
  const added = await answer(
    await request(
      admin,
      "POST",
      "/composio/apps",
      { slug, target: "preset" },
      provider,
    ),
  );
  expect(added.status).toBe(201);
  return (added.body as { server: { id: string } }).server.id;
}

describe("a preset added after a member's own row", () => {
  test("removing the preset keeps the member's connection and the site config", async () => {
    const ofA = await add(personA, KEPT);
    const preset = await addPreset(KEPT);
    expect(preset.startsWith("own-")).toBeFalse();
    await connect(personA, KEPT);
    await connect(personC, KEPT);
    await grantAction(personA, botA, ofA, "KEPT_FETCH");

    vendor.length = 0;
    const removed = await request(admin, "DELETE", `/servers/${preset}`);
    expect(removed.status).toBe(200);
    // 不向管理员说出还有谁在用。
    expect(JSON.stringify(await removed.json())).not.toContain(personA);

    // 只撤了只用预置的 C；A 的本人行还指着这个应用，站点的认证配置留着。
    expect(vendor).toEqual([`revoke:${personC}:${KEPT}`]);
    expect(await connectedTo(KEPT)).toEqual([personA]);
    expect((await rowsAt(`composio://${KEPT}`)).map((row) => row.id)).toEqual([
      ofA,
    ]);

    // A 照常调用，用的是他自己的账号。
    expect(await callAs(personA, botA, `${ofA}/KEPT_FETCH`)).toEqual({
      isError: false,
      sent: [
        { url: `composio://${KEPT}`, actorId: personA, tool: "KEPT_FETCH" },
      ],
    });
  });

  test("switching the preset to the shared account keeps the member's connection", async () => {
    const ofA = await add(personA, SWITCHED);
    const preset = await addPreset(SWITCHED);
    await connect(personA, SWITCHED);
    await connect(personC, SWITCHED);
    await grantAction(personA, botA, ofA, "SWITCHED_FETCH");

    vendor.length = 0;
    const switched = await answer(
      await request(admin, "PUT", `/servers/${preset}/account-mode`, {
        mode: "shared",
        confirm: true,
      }),
    );
    expect(switched.status).toBe(200);
    expect(JSON.stringify(switched.body)).not.toContain(personA);
    expect(vendor).toEqual([`revoke:${personC}:${SWITCHED}`]);
    expect(await connectedTo(SWITCHED)).toEqual([personA]);
    expect(vendor).not.toContain(`deleteAuthConfig:${SWITCHED}`);

    expect(await callAs(personA, botA, `${ofA}/SWITCHED_FETCH`)).toEqual({
      isError: false,
      sent: [
        {
          url: `composio://${SWITCHED}`,
          actorId: personA,
          tool: "SWITCHED_FETCH",
        },
      ],
    });
  });

  test("an own row on another app of the same provider keeps the vendor connection", async () => {
    // B 自己加了 Drive；管理员的预置是 Docs，同一个 Google 提供商。
    await add(personB, ARCADE_DRIVE, "arcade");
    const preset = await addPreset(ARCADE_DOCS, "arcade");
    await connect(personB, ARCADE_DRIVE, "arcade");
    await connect(personB, ARCADE_DOCS, "arcade");
    await connect(personC, ARCADE_DOCS, "arcade");

    arcadeVendor.length = 0;
    expect(
      (
        await request(
          admin,
          "DELETE",
          `/servers/${preset}`,
          undefined,
          "arcade",
        )
      ).status,
    ).toBe(200);
    // 厂商那边只撤了一次（C 的）：撤 B 的会连他 Drive 的 Google 连接一起断。没有人的本人行指着 Docs，
    // 站点的配置照常删。
    expect(arcadeVendor).toEqual([
      `revoke:${ARCADE_DOCS}`,
      `deleteAuthConfig:${ARCADE_DOCS}`,
    ]);
    expect(await connectedTo(ARCADE_DOCS)).toEqual([]);
    expect(await connectedTo(ARCADE_DRIVE)).toEqual([personB]);
  });
});

describe("account mode on an own row", () => {
  test("another person's own row is not found", async () => {
    const ofA = await add(personA, GMAIL);
    const notFound = { error: "找不到这个应用。" };
    expect(
      await answer(
        await request(admin, "PUT", `/servers/${ofA}/account-mode`, {
          mode: "shared",
          confirm: true,
        }),
      ),
    ).toEqual({ status: 404, body: notFound });
    expect(
      await answer(
        await request(admin, "GET", `/servers/${ofA}/account-mode?mode=shared`),
      ),
    ).toEqual({ status: 404, body: notFound });
  });

  test("the admin's own row is refused and the preset of the same app is untouched", async () => {
    const own = await add(admin, ADMIN_OWN);
    expect(own.startsWith("own-")).toBeTrue();
    const preset = await addPreset(ADMIN_OWN);
    const modeOf = async () =>
      (
        await asPlatform(() =>
          database
            .select({ accountMode: mcpServers.accountMode })
            .from(mcpServers)
            .where(eq(mcpServers.id, preset)),
        )
      )[0]?.accountMode;
    const before = await modeOf();

    const refused = await answer(
      await request(admin, "PUT", `/servers/${own}/account-mode`, {
        mode: "shared",
        confirm: true,
      }),
    );
    expect(refused).toEqual({
      status: 400,
      body: {
        error: "这是你自己连接的应用，一直用你自己的账号，没有账号模式可切换。",
      },
    });
    expect(await modeOf()).toBe(before);
    expect(await modeOf()).not.toBe("shared");
  });
});

describe("an own platform app with a long action name", () => {
  test("the model is offered a name of at most 64 characters, and calling it by that name runs the real action", async () => {
    const own = await add(personA, SHEETS);
    expect(own.startsWith("own-")).toBeTrue();
    await connect(personA, SHEETS);
    await grantAction(personA, botA, own, LONG_ACTION);

    const offered = (
      await runAsTenant(personA, () => composioStore.listForAgent(botA))
    ).tools.find((tool) => tool.ref === `${own}/${LONG_ACTION}`);
    expect(offered).toBeDefined();
    const name = offered?.toolName ?? "";
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);

    // 外部框架的员工回调时只带名字：按名字换回来的引用照样调得到真正的那个动作。
    const ref = refFromToolName(name) ?? "";
    sent.length = 0;
    const called = await runAsTenant(personA, () =>
      composioStore.callTool({
        ref,
        args: {},
        botId: botA,
        actorId: personA,
      }),
    );
    expect(called.isError).toBe(false);
    expect(sent).toEqual([
      { url: `composio://${SHEETS}`, actorId: personA, tool: LONG_ACTION },
    ]);
  });
});

describe("a platform preset on another person's public Bot", () => {
  test("the call reads the site preset's row: the shared account, a truthful trail, and the caller's own copy left alone", async () => {
    const preset = `composio-${SHARED}`;
    const own = `own-${randomUUID()}`;
    await asPlatform(async () => {
      await database.insert(mcpServers).values([
        {
          id: preset,
          tenantId: "team",
          title: "Shared",
          vendor: "Composio",
          url: `composio://${SHARED}`,
          provenance: "composio",
          authScheme: "OAUTH2",
          accountMode: "shared",
          sharedVendorUserId: SHARED_ACCOUNT,
          sharedConnectedAt: new Date(),
          sharedConnectedBy: admin,
          sharedVerified: true,
        },
        // B 自己也加了一份同一个工具包（按编号排在团队行后面，但调用人自己的行先应答），没连自己的账号。
        {
          id: own,
          tenantId: personB,
          title: "Shared (mine)",
          vendor: "Composio",
          url: `composio://${SHARED}`,
          provenance: "composio",
          authScheme: "OAUTH2",
        },
      ]);
      await database.insert(mcpTools).values({
        serverId: preset,
        tenantId: "team",
        name: "SHARED_FETCH",
        description: "",
        inputSchema: { type: "object", properties: {} },
        effect: "read",
      });
      // 管理员的公开员工，在 `team` 里，装着站点预置的这个动作。
      await database.insert(agents).values({
        id: botT,
        tenantId: "team",
        name: "Desk",
        type: "built_in",
        configuration: {},
      });
      await database.insert(agentProfiles).values({
        agentId: botT,
        tenantId: "team",
        ownerUserId: admin,
        title: "Desk",
        roleDescription: "Answers questions.",
        avatarSeed: "seed",
        visibility: "public",
      });
      await database.insert(pluginGrants).values({
        tenantId: "team",
        kind: "mcp",
        ref: `${preset}/SHARED_FETCH`,
        agentId: botT,
        grantedBy: admin,
      });
    });

    sent.length = 0;
    const called = await runAsTenant(personB, () =>
      sharedStore.callTool({
        ref: `${preset}/SHARED_FETCH`,
        args: {},
        botId: botT,
        actorId: personB,
        credentialActorId: personB,
        initiator: { kind: "person" },
      }),
    );
    expect(called.isError).toBe(false);
    // 进的是站点的共用账号，不是 B 自己那一份（B 没连，也不该被要求去连）。
    expect(sent).toEqual([
      {
        url: `composio://${SHARED}`,
        actorId: SHARED_ACCOUNT,
        tool: "SHARED_FETCH",
      },
    ]);
    // 轨迹说的就是这次真用的：站点的共用账号。
    const trail = await asPlatform(() =>
      database
        .select({
          eventType: auditEvents.eventType,
          payload: auditEvents.payload,
        })
        .from(auditEvents)
        .where(eq(auditEvents.targetId, `${preset}/SHARED_FETCH`)),
    );
    expect(trail.map((row) => row.eventType)).toEqual(["mcp.call_succeeded"]);
    expect(trail[0]?.payload).toMatchObject({
      bot: botT,
      reachedAccount: "shared",
    });
  });
});

describe("the personal edition", () => {
  test("adding without saying where still writes a site row", async () => {
    setEdition("personal");
    try {
      const id = await add(admin, PERSONAL);
      expect(id.startsWith("own-")).toBeFalse();
      expect(
        (await rowsAt(`composio://${PERSONAL}`)).map((row) => row.tenantId),
      ).toEqual(["team"]);
    } finally {
      setEdition("team");
    }
  });
});
