import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { concatMap, defer, lastValueFrom, type Observable, of } from "rxjs";
import {
  authoriseAgentCall,
  mintRunAssertion,
} from "../src/agents/callback-token";
import { signHandoffDeliveryRun } from "../src/agents/handoff-signing";
import { createRunSigner } from "../src/agents/run-signing";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import { createAdminScope } from "../src/auth/admin-scope";
import { createRequireUser } from "../src/auth/guards";
import { reconcileDirectoryState } from "../src/auth/scim";
import { type DeploymentConfig, loadConfig } from "../src/config";
import { createDatabase, type Database } from "../src/db/client";
import {
  auditEvents,
  enterpriseSettings,
  registeredDevices,
  revokedAccess,
  scimUsers,
  tasks,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createDeviceStore } from "../src/devices/store";
import { createPeopleStore } from "../src/people/store";
import { createPlatformRoutes } from "../src/platform/routes";
import { sealConnectState } from "../src/plugins/oauth";
import { createDelivery } from "../src/tasks/delivery";
import { appendTaskEvent } from "../src/tasks/events";
import {
  accessHeldSince,
  accessLost,
  accessNotRevoked,
  isAccessRevoked,
  letBackIn,
} from "../src/tenant/access";
import { banPerson, recordBan } from "../src/tenant/bans";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { workingFrom } from "../src/tenant/working-since";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import {
  type AccountClient,
  AccountRefusedError,
} from "../src/xiongbao-account/client";
import {
  ACCOUNT_ONLY_SETTING,
  forgetAccountOnly,
} from "../src/xiongbao-account/only";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  configureSignIn,
  noteRunEndsWithAccount,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";
import { bindTestRoleWriter } from "./support/role-writer";
import {
  clearWaitingWork,
  readWork,
  seedWaitingWork,
  stillOpen,
} from "./support/waiting-work";

/*
 * 停一个人的有三方：这里的管理员、熊宝账号、公司目录。各停各的，任何一方还停着就不放人（`tenant/bans.ts`）。
 * 真的：数据库、成员页和平台管理的接口、熊宝账号服务、目录的回调、电脑的令牌。假的：AIGC 和管理员的登录。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const suite = randomUUID().slice(0, 8);
const made: string[] = [];

/** AIGC 里的账号，值是停没停用。 */
const aigc = new Map<string, boolean>();
const answer = async (id: string) => ({
  id,
  userName: "熊宝用户",
  disabled: aigc.get(id) ?? true,
});
/** 问会员档位的那一刻，别处发生的事。答 `true` 是说档位在那以前就答了。 */
let asked: (() => Promise<boolean>) | undefined;
const client = {
  exchange: answer,
  user: answer,
  // 和 AIGC 一样，停着的账号问不出档位。
  entitlement: async (id: string) => {
    const answered = await asked?.();
    if (aigc.get(id) && !answered) throw new AccountRefusedError("disabled");
    return { plan: "free", expiresAt: null };
  },
} as unknown as AccountClient;
const service = createAccountService({
  database,
  client,
  plans: new Map([["vip", "pro"]]),
  createUser: async ({ email, name }) => {
    const id = randomUUID();
    await database.insert(users).values({ id, email, name });
    return id;
  },
  auditStore,
});

const adminId = `admin-${suite}`;
const roles = { rolesForUser: async () => ["admin" as const] };
const signedIn = {
  handler: () => new Response(null, { status: 204 }),
  api: {
    getSession: async () => ({
      user: {
        id: adminId,
        email: `${adminId}@acme.test`,
        name: "管理员",
        image: null,
      },
    }),
  },
} as never;
const people = createPeopleStore(database, [], async () => ({ retired: 0 }));
const environment = testEnvironment({
  XIONGBAO_PUBLIC_URL: "https://work.example",
});
/** 接上了的应用。 */
const connected: string[] = [];
const plugins = {
  serverAddress: async () => undefined,
  oauthClientFor: async () => ({ clientId: "dyn-1", clientSecret: "" }),
  oauthOutboundFor: async () => ({}),
  recordConnection: async ({ userId }: { userId: string }) => {
    connected.push(userId);
  },
  discoverToolsOnConnect: async () => null,
};
const app = createApp(
  loadConfig(environment),
  signedIn,
  roles,
  ...(Array.from({ length: 9 }) as never[]),
  auditStore as never,
  undefined,
  plugins as never,
  ...(Array.from({ length: 2 }) as never[]),
  people as never,
  ...(Array.from({ length: 15 }) as never[]),
  {
    accessHeldSince: (personId: string, at: number) =>
      accessHeldSince(database, personId, at),
  } as never,
);
const platform = new Hono().route(
  "/api/platform",
  createPlatformRoutes(
    database,
    createRequireUser(signedIn, roles) as never,
    auditStore,
    { adminScope: createAdminScope({ roleRepository: roles }) },
  ),
);

/** 成员页上的「移除」和「恢复」，答这个人现在的样子。 */
async function access(userId: string, revoked: boolean) {
  const response = await app.request(
    `http://x.test/api/admin/people/${userId}/access`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revoked }),
    },
  );
  expect(response.status).toBe(200);
  return (await response.json()).person;
}
/** 平台管理上的「暂停」和「恢复」。 */
async function operator(userId: string, verb: "suspend" | "restore") {
  const response = await platform.request(
    `http://x.test/api/platform/tenants/${userId}/${verb}`,
    { method: "POST" },
  );
  expect(response.status).toBe(200);
}
async function tenantRow(userId: string) {
  const response = await platform.request("http://x.test/api/platform/tenants");
  const { tenants } = (await response.json()) as { tenants: { id: string }[] };
  return tenants.find(({ id }) => id === userId);
}
const directory = (userId: string, active: boolean) =>
  runAsTenant("platform", () =>
    reconcileDirectoryState(
      { database, initialAdminEmails: [] },
      { userId, active },
    ),
  );
/** 熊宝那边停用或启用，这边核对过一次。 */
async function account(accountId: string, disabled: boolean) {
  aigc.set(accountId, disabled);
  await service.check(accountId);
}
const banned = (userId: string) => isAccessRevoked(database, userId);
const entered = (accountId: string) =>
  service.enter(accountId).then(
    () => true,
    () => false,
  );
const eventsOf = (userId: string) =>
  asPlatform(async () =>
    (
      await database
        .select({ type: auditEvents.eventType, payload: auditEvents.payload })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.targetId, userId),
            ne(auditEvents.eventType, "plan.changed"),
          ),
        )
        .orderBy(auditEvents.createdAt)
    ).map(({ type, payload }) => ({
      type,
      ...(payload as { stillHeldBy?: string }),
    })),
  );

/** 只有熊宝账号的人，和问他的电脑还连不连得上。 */
async function bearPerson() {
  const accountId = randomUUID();
  aigc.set(accountId, false);
  const id = await service.enter(accountId);
  made.push(id);
  return { accountId, id, connects: await computerOf(id) };
}
/** 他配对过的一台电脑，答它现在连不连得上。 */
async function computerOf(id: string) {
  const token = `obot_dev_${randomUUID()}`;
  await runAsTenant(id, () =>
    database.insert(registeredDevices).values({
      tenantId: id,
      deviceId: `dev-${id}`,
      name: "电脑",
      tokenHash: createHash("sha256").update(token).digest("hex"),
    }),
  );
  return async () =>
    (await createDeviceStore(database).deviceForToken(token)) !== null;
}
async function mailPerson(name: string) {
  const id = `${name}-${suite}`;
  made.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@acme.test`, name }),
  );
  return id;
}
/** 公司目录自己建的人，走真实的 SCIM 接口。 */
async function directoryPerson(name: string) {
  const auth = createAuth(
    {
      auth: {
        baseUrl: "https://work.example",
        secret: "x".repeat(40),
        trustedOrigins: [],
        initialAdminEmails: [],
        allowedEmailDomains: [],
        emailAndPassword: true,
      },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
    auditStore,
  );
  const email = `${name}-${suite}@acme.test`;
  const send = async (method: string, path: string, body?: object) => {
    const response = await asPlatform(() =>
      auth.handler(
        new Request(`https://work.example/api/auth/scim/v2${path}`, {
          method,
          headers: {
            authorization: `Bearer ${process.env.SCIM_BEARER_TOKEN}`,
            "content-type": "application/scim+json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      ),
    );
    expect(response.status).toBeLessThan(300);
    return response;
  };
  const created = (await (
    await send("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: email,
      externalId: `${name}-${suite}`,
      name: { givenName: "目录", familyName: "的人" },
      emails: [{ value: email, primary: true, type: "work" }],
      active: true,
    })
  ).json()) as { id: string };
  const [user] = await asPlatform(() =>
    database.select({ id: users.id }).from(users).where(eq(users.email, email)),
  );
  const id = user?.id ?? "";
  made.push(id);
  return {
    id,
    active: (value: boolean) =>
      send("PATCH", `/Users/${created.id}`, {
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: [{ op: "replace", path: "active", value }],
      }),
    remove: () => send("DELETE", `/Users/${created.id}`),
  };
}
/** 同一个人也在目录里：照登录组件存的样子写，再走一次它的回调。 */
async function inDirectory(userId: string, active: boolean) {
  const at = new Date();
  await asPlatform(() =>
    database
      .insert(scimUsers)
      .values({
        id: `scim-${userId}`,
        connectionId: "directory",
        provisioningDomainId: "directory",
        userId,
        connectionUserKey: `key-${userId}`,
        userName: userId,
        userNameKey: `name-${userId}`,
        primaryEmail: `${userId}@acme.test`,
        workEmailValueIndex: "",
        emailValueIndex: "",
        displayName: userId,
        formattedName: userId,
        serializedEmails: "[]",
        active,
        orderKey: userId,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoUpdate({ target: scimUsers.id, set: { active } }),
  );
  await directory(userId, active);
}

/**
 * 别人的事务正拿着这件事要用的一行的时候做它：等它卡在那一行上了，做 `stuck`，那笔事务才提交。
 */
async function meanwhile<T>(
  other: (transaction: Database) => Promise<unknown>,
  act: () => Promise<T>,
  stuck: () => Promise<unknown> = async () => {},
): Promise<T> {
  const holding = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  // 自己的连接：拿着停用记录的占一条，看谁卡住了的占一条。
  const elsewhere = createDatabase(testDatabaseUrl(), TEST_POOL);
  const committed = asPlatform(() =>
    elsewhere.transaction(async (transaction) => {
      await other(transaction as unknown as Database);
      holding.resolve();
      await waiting.promise;
    }),
  );
  await holding.promise;
  const acting = act();
  for (let blocked = false, tries = 0; !blocked && tries < 200; tries += 1) {
    await Bun.sleep(10);
    const rows = await asPlatform(() =>
      elsewhere.execute(
        sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      ),
    );
    blocked = rows.length > 0;
  }
  await stuck();
  waiting.resolve();
  await committed;
  return acting.finally(() => elsewhere.$client.close());
}

let release: (() => Promise<void>) | undefined;
const scimToken = process.env.SCIM_BEARER_TOKEN;
beforeAll(async () => {
  release = await bindTestRoleWriter(database);
  process.env.SCIM_BEARER_TOKEN = "directory-token";
  await mailPerson("admin");
});
afterAll(async () => {
  if (scimToken === undefined) delete process.env.SCIM_BEARER_TOKEN;
  else process.env.SCIM_BEARER_TOKEN = scimToken;
  await asPlatform(async () => {
    const rows = await database
      .select({ email: users.email })
      .from(users)
      .where(inArray(users.id, made));
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        rows.map((row) => row.email.toLowerCase()),
      ),
    );
  });
  for (const id of made) await clearWaitingWork(database, id);
  await release?.();
  await database.$client.close();
});

test("只是熊宝停着的人，管理员点恢复放不开；熊宝启用了才回来", async () => {
  const { accountId, id, connects } = await bearPerson();
  await account(accountId, true);

  expect(await access(id, false)).toMatchObject({
    revoked: true,
    heldBy: "account",
  });
  await operator(id, "restore");
  expect(await tenantRow(id)).toMatchObject({
    suspended: true,
    heldBy: "account",
  });
  expect(await banned(id)).toBe(true);
  expect(await connects()).toBe(false);
  // 什么都没放开，就不记「已恢复」。
  expect((await eventsOf(id)).map(({ type }) => type)).toEqual([
    "platform.tenant_suspended",
  ]);

  await account(accountId, false);
  expect(await banned(id)).toBe(false);
  expect(await connects()).toBe(true);
  expect(await access(id, false)).not.toHaveProperty("heldBy");
});

for (const first of ["管理员", "熊宝"] as const)
  test(`两边都停了，${first}先停的：管理员恢复以后还停着，熊宝启用了才回来`, async () => {
    const { accountId, id, connects } = await bearPerson();
    if (first === "熊宝") await account(accountId, true);
    await operator(id, "suspend");
    if (first === "管理员") await account(accountId, true);
    // 管理员也停了，这里就有东西可以恢复。
    expect(await tenantRow(id)).toEqual(
      expect.not.objectContaining({ heldBy: "account" }),
    );

    await operator(id, "restore");
    expect(await banned(id)).toBe(true);
    expect(await connects()).toBe(false);
    expect(await entered(accountId)).toBe(false);
    expect(await tenantRow(id)).toMatchObject({ heldBy: "account" });
    expect(await eventsOf(id)).toContainEqual({
      type: "platform.tenant_restored",
      stillHeldBy: "account",
    });

    await account(accountId, false);
    expect(await banned(id)).toBe(false);
    expect(await connects()).toBe(true);
  });

test("0.2.28 里移除的人，熊宝也停着：管理员恢复时电脑就解绑，熊宝启用、人回来以后也连不上", async () => {
  const { accountId, id, connects } = await bearPerson();
  // 那一版移除时不解绑电脑，只写下停用和审计。
  await asPlatform(() => banPerson(database, id, adminId));
  await runAsTenant(id, () =>
    auditStore.insert({
      eventType: "person.access_revoked",
      targetType: "person",
      targetId: id,
      actorUserId: adminId,
      payload: {},
    }),
  );
  await account(accountId, true);
  expect(await access(id, false)).toMatchObject({ heldBy: "account" });
  await account(accountId, false);
  expect(await banned(id)).toBe(false);
  expect(await connects()).toBe(false);
});

test("熊宝停着的时候管理员移除了他：记得下来，熊宝启用了也不回来，管理员恢复才回来", async () => {
  const { accountId, id } = await bearPerson();
  await account(accountId, true);

  expect(await access(id, true)).toMatchObject({ revoked: true });
  expect((await eventsOf(id)).map(({ type }) => type)).toContain(
    "person.access_revoked",
  );
  await account(accountId, false);
  expect(await banned(id)).toBe(true);
  expect(await entered(accountId)).toBe(false);
  // 人还停着，审计不写「已恢复」。
  expect((await eventsOf(id)).map(({ type }) => type)).not.toContain(
    "platform.tenant_restored",
  );

  // 已经移除的再移除一次，不多记一条。
  const before = (await eventsOf(id)).length;
  await access(id, true);
  expect(await eventsOf(id)).toHaveLength(before);

  expect(await access(id, false)).toMatchObject({ revoked: false });
  expect(await entered(accountId)).toBe(true);
});

for (const [how, stop] of [
  ["移除", (id: string) => access(id, true)],
  ["暂停", (id: string) => operator(id, "suspend")],
] as const)
  test(`目录停着的时候管理员${how}了他：目录启用了也不回来`, async () => {
    const person = await directoryPerson(how === "移除" ? "gone" : "off");
    await person.active(false);
    await stop(person.id);
    await person.active(true);
    expect(await banned(person.id)).toBe(true);
    await operator(person.id, "restore");
    expect(await banned(person.id)).toBe(false);
  });

test("目录还停着的人，管理员恢复放不开；目录管不着他了才放得开", async () => {
  const { id, active, remove } = await directoryPerson("holds");
  const heldByDirectory = { revoked: true, heldBy: "directory" };
  await active(false);
  expect(await access(id, false)).toMatchObject(heldByDirectory);
  // 管理员也移除过、又恢复：还是目录停着。
  expect(await access(id, true)).not.toHaveProperty("heldBy");
  expect(await access(id, false)).toMatchObject(heldByDirectory);
  await active(true);
  expect(await banned(id)).toBe(false);

  // 目录同步关了，那边再也启用不了他。
  await active(false);
  const token = process.env.SCIM_BEARER_TOKEN;
  delete process.env.SCIM_BEARER_TOKEN;
  try {
    expect(await access(id, false)).toMatchObject({ revoked: false });
  } finally {
    process.env.SCIM_BEARER_TOKEN = token;
  }

  // 从目录里删掉的人也一样。
  await active(true);
  await remove();
  expect(await banned(id)).toBe(true);
  expect(await access(id, false)).toMatchObject({ revoked: false });
});

test("熊宝和目录都停了：先启用哪一边都不放人", async () => {
  for (const first of ["熊宝", "目录"]) {
    const { accountId, id } = await bearPerson();
    if (first === "熊宝") await account(accountId, true);
    await inDirectory(id, false);
    await account(accountId, true);

    if (first === "熊宝") await account(accountId, false);
    else await inDirectory(id, true);
    expect(await banned(id)).toBe(true);

    await inDirectory(id, true);
    await account(accountId, false);
    expect(await banned(id)).toBe(false);
  }
});

test("管理员恢复的同一刻目录停了他：还停着，算目录的", async () => {
  const id = await mailPerson("race-off");
  await inDirectory(id, true);
  await access(id, true);
  const person = await meanwhile(
    async (transaction) => {
      await transaction
        .update(scimUsers)
        .set({ active: false })
        .where(eq(scimUsers.userId, id));
      await reconcileDirectoryState(
        { database: transaction, initialAdminEmails: [] },
        { userId: id, active: false },
      );
    },
    () => access(id, false),
  );
  expect(person).toMatchObject({ revoked: true, heldBy: "directory" });
});

test("管理员恢复的同一刻目录启用了他：人回来，不留一条没人能解的停用", async () => {
  const id = await mailPerson("race-on");
  await inDirectory(id, false);
  await access(id, true);
  const person = await meanwhile(
    async (transaction) => {
      await transaction
        .update(scimUsers)
        .set({ active: true })
        .where(eq(scimUsers.userId, id));
      await reconcileDirectoryState(
        { database: transaction, initialAdminEmails: [] },
        { userId: id, active: true },
      );
    },
    () => access(id, false),
  );
  expect(person).toMatchObject({ revoked: false });
  expect(await banned(id)).toBe(false);
});

test("目录启用了、熊宝还停着：审计不写「重新添加」", async () => {
  const { accountId, id } = await bearPerson();
  await account(accountId, true);
  await inDirectory(id, false);
  const back = async () => {
    await runAsTenant("platform", () =>
      reconcileDirectoryState(
        { database, auditStore, initialAdminEmails: [] },
        { userId: id, active: true },
      ),
    );
    return (await eventsOf(id)).map(({ type }) => type);
  };
  await asPlatform(() =>
    database
      .update(scimUsers)
      .set({ active: true })
      .where(eq(scimUsers.userId, id)),
  );
  expect(await back()).not.toContain("person.reprovisioned");
  expect(await banned(id)).toBe(true);
});

for (const [when, answered] of [
  ["还没答", false],
  ["已经答了", true],
] as const)
  test(`先问的「正常」还没办完，后问的答「停用」（那时会员档位${when}）：最后停着，审计也是`, async () => {
    const { accountId, id, connects } = await bearPerson();
    await account(accountId, true);
    aigc.set(accountId, false);
    asked = async () => {
      asked = undefined;
      aigc.set(accountId, true);
      await service.check(accountId);
      return answered;
    };
    await service.check(accountId).catch(() => undefined);
    expect(await banned(id)).toBe(true);
    expect(await connects()).toBe(false);
    expect((await eventsOf(id)).at(-1)?.type).toBe("platform.tenant_suspended");
  });

test("先后两次询问落在同一毫秒：照样分得出谁先问，停着的不会被放回来，也放得回来", async () => {
  const { accountId, id } = await bearPerson();
  await account(accountId, true);
  const still = new Date();
  const here = createAccountService({
    database,
    client,
    createUser: () => Promise.reject(new Error("nobody new")),
    now: () => still,
  });
  await here.check(accountId).catch(() => undefined);
  // 先问的「正常」还在路上，后问的答「停用」。
  aigc.set(accountId, false);
  const answer = client.user;
  let first = true;
  client.user = async (asking) => {
    if (!first) return answer(asking);
    first = false;
    const normal = await answer(asking);
    aigc.set(accountId, true);
    await here.check(accountId).catch(() => undefined);
    return normal;
  };
  try {
    expect(await here.check(accountId)).toBe("closed");
  } finally {
    client.user = answer;
  }
  expect(await banned(id)).toBe(true);
  // 后来真的启用了，再问就回来，不用等下一毫秒。
  aigc.set(accountId, false);
  await here.check(accountId);
  expect(await banned(id)).toBe(false);
});

test("「正常」刚记下、人还没放，后问的「停用」这时来：不能只当他本来就停着", async () => {
  const { accountId, id, connects } = await bearPerson();
  await account(accountId, true);
  const elsewhere = createDatabase(testDatabaseUrl(), TEST_POOL);
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = asPlatform(() =>
    elsewhere.transaction(async (transaction) => {
      await transaction
        .update(xiongbaoAccountLinks)
        .set({ userName: "熊宝" })
        .where(eq(xiongbaoAccountLinks.accountId, accountId));
      holding.resolve();
      await release.promise;
    }),
  );
  await holding.promise;
  /** 等到有这么多条在等那一行。 */
  const queued = async (count: number) => {
    for (let tries = 0; tries < 200; tries += 1) {
      await Bun.sleep(10);
      const rows = await asPlatform(() =>
        elsewhere.execute(
          sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() and query like 'update "xiongbao_account_links"%'`,
        ),
      );
      if (rows.length >= count) return;
    }
    throw new Error("nothing waits");
  };
  // 不问档位，这样「正常」在等的就是记下它自己的那一步。
  const plain = createAccountService({
    database,
    client,
    createUser: () => Promise.reject(new Error("nobody new")),
  });
  aigc.set(accountId, false);
  const normal = plain.check(accountId).catch(() => undefined);
  await queued(1);
  aigc.set(accountId, true);
  const disabled = plain.check(accountId).catch(() => undefined);
  await queued(2);
  release.resolve();
  await Promise.all([held, normal, disabled]);
  await elsewhere.$client.close();
  expect(await banned(id)).toBe(true);
  expect(await connects()).toBe(false);
  const [link] = await asPlatform(() =>
    database
      .select({ disabled: xiongbaoAccountLinks.disabled })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.accountId, accountId)),
  );
  expect(link?.disabled).toBe(true);
});

test("熊宝和目录前后脚启用：人回来，审计写得出是哪一次", async () => {
  const { accountId, id } = await bearPerson();
  await account(accountId, true);
  await inDirectory(id, false);
  // 熊宝那边先问到「正常」，正在问会员档位；目录这时启用了他。
  asked = async () => {
    asked = undefined;
    await inDirectory(id, true);
    return false;
  };
  await account(accountId, false);
  expect(await banned(id)).toBe(false);
  expect((await eventsOf(id)).at(-1)?.type).toBe("platform.tenant_restored");
});

test("停用前走到一半的「连接应用」：停用时和恢复以后都接不上，恢复后新开始的接得上", async () => {
  const id = await mailPerson("consent");
  const consent = () =>
    sealConnectState(
      { userId: id, serverId: "notion", verifier: "v".repeat(43) },
      environment.KEY_ENCRYPTION_KEY ?? "",
    );
  /** 本人在厂商那边点了同意，厂商把他送回来。 */
  const comesBack = async (state: string) => {
    const fetched = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ refresh_token: "rt", scope: "read" })) as never;
    try {
      const query = new URLSearchParams({ code: "c", state });
      await app.request(`http://x.test/api/plugins/oauth/callback?${query}`);
    } finally {
      globalThis.fetch = fetched;
    }
    return connected.includes(id);
  };
  const before = await consent();
  await operator(id, "suspend");
  expect(await comesBack(before)).toBe(false);
  await operator(id, "restore");
  expect(await comesBack(before)).toBe(false);
  await Bun.sleep(2);
  expect(await comesBack(await consent())).toBe(true);
});

test("本人注销的，熊宝或者目录那边恢复都不解除，哪怕是停着的时候注销的", async () => {
  // `people/closure.ts` 的记号。这里不认识它，不认识的都算本站记的。
  const CLOSED = "self-closure";
  const { accountId, id } = await bearPerson();
  await inDirectory(id, true);
  await account(accountId, true);
  await inDirectory(id, false);
  const [user] = await asPlatform(() =>
    database.select({ email: users.email }).from(users).where(eq(users.id, id)),
  );
  const email = user?.email ?? "";
  expect(await asPlatform(() => recordBan(database, email, CLOSED))).toBe(true);
  await account(accountId, false);
  await inDirectory(id, true);
  expect(await banned(id)).toBe(true);
  // 之后别处再停、再恢复，也盖不掉。
  await account(accountId, true);
  await account(accountId, false);
  const [row] = await asPlatform(() =>
    database
      .select({ by: revokedAccess.revokedBy })
      .from(revokedAccess)
      .where(eq(revokedAccess.email, email)),
  );
  expect(row?.by).toBe(CLOSED);
});

test("以前的版本里管理员把熊宝停着的人放开过：下次核对补停", async () => {
  const { accountId, id, connects } = await bearPerson();
  await account(accountId, true);
  await asPlatform(async () => {
    const [user] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, id));
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, user?.email ?? ""));
  });
  expect(await connects()).toBe(true);
  await service.check(accountId);
  expect(await banned(id)).toBe(true);
  expect(await connects()).toBe(false);
});

/** 绑着熊宝账号的老用户，和他的电脑。绑定、断开时只改对应，不停人（`closeBound`）。 */
async function boundPerson(name: string) {
  const id = await mailPerson(name);
  const accountId = randomUUID();
  aigc.set(accountId, false);
  await runAsTenant(id, () =>
    database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId,
      userName: "熊宝",
    }),
  );
  const cut = async () => {
    aigc.set(accountId, true);
    await runAsTenant(id, () =>
      database
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, id)),
    );
  };
  return { id, accountId, cut, connects: await computerOf(id) };
}
const only = (accountOnly: boolean, initialAdminEmails: string[] = []) =>
  configureSignIn({ database, accountOnly, initialAdminEmails });
afterEach(() => configureSignIn({}));

/** 公司目录改他的邮箱，停用跟着人走；这笔事务还没提交。 */
const renamed = (id: string) => async (transaction: Database) => {
  const [from, to] = [`${id}@acme.test`, `new-${id}@acme.test`];
  await transaction.update(users).set({ email: to }).where(eq(users.id, id));
  await transaction
    .update(revokedAccess)
    .set({ email: to })
    .where(eq(revokedAccess.email, from));
};

for (const [how, stop] of Object.entries({
  移除: (id: string): Promise<unknown> => access(id, true),
  暂停: (id: string): Promise<unknown> => operator(id, "suspend"),
}))
  test(`目录正改着他的邮箱，管理员这一刻${how}了他：停的是改完的邮箱，恢复得了`, async () => {
    const id = await mailPerson(
      `rename-${how === "移除" ? "remove" : "suspend"}`,
    );
    await meanwhile(renamed(id), () => stop(id));
    expect(await banned(id)).toBe(true);
    expect(await access(id, false)).toMatchObject({ revoked: false });
    expect(await banned(id)).toBe(false);
  });

test("停着的人，目录正改着他的邮箱，管理员这一刻恢复了他：真的回来，活也作废", async () => {
  const id = await mailPerson("rename-restore");
  await seedWaitingWork(database, id);
  await access(id, true);
  expect(await meanwhile(renamed(id), () => access(id, false))).toMatchObject({
    revoked: false,
  });
  expect(await banned(id)).toBe(false);
  expect(stillOpen(await readWork(database, id))).toEqual([]);
});

test("两下恢复挤在一起：先的那下放了人，后的那下不动他回来以后新做的事", async () => {
  const id = await mailPerson("twice");
  await access(id, true);
  const gate = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  // 后的那下来的时候，先的那下还没提交。
  const first = letBackIn(database, id, async (transaction) => {
    await transaction
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, `${id}@acme.test`));
    second.resolve();
    await Bun.sleep(100);
    return true;
  });
  await second.promise;
  const late = letBackIn(database, id, async () => {
    await gate.promise;
    return true;
  });
  await first;
  await seedWaitingWork(database, id, `${id}@acme.test`);
  const fresh = await readWork(database, id);
  gate.resolve();
  await late;
  expect(await readWork(database, id)).toEqual(fresh);
});

describe("只留熊宝账号登录", () => {
  test("账号先停用，管理员后停用，账号先恢复：停着的时候才做完的，恢复以后仍算停用过", async () => {
    const { id, accountId, cut } = await boundPerson("only-two");
    only(true);
    const moment = async () => {
      await Bun.sleep(2);
      const at = Date.now();
      await Bun.sleep(2);
      return at;
    };
    const taken = await moment();
    await cut();
    const done = await moment();
    await operator(id, "suspend");
    await account(accountId, false);
    expect(await banned(id)).toBe(true);
    expect(await accessLost(database, id, taken, done)).toBe(true);
    await operator(id, "restore");
    expect(await banned(id)).toBe(false);
    expect(await accessLost(database, id, taken, done)).toBe(true);
    const since = await moment();
    expect(await accessLost(database, id, since, await moment())).toBe(false);
  });

  test("绑着的账号停用，这个人就整个停着；启用以后，停用前发的不能接着用", async () => {
    const { id, accountId, cut, connects } = await boundPerson("only");
    const before = Date.now();
    await Bun.sleep(2);
    const held = () => accessHeldSince(database, id, before);
    const spends = async () =>
      (
        await asPlatform(() =>
          database
            .select({ id: registeredDevices.tenantId })
            .from(registeredDevices)
            .where(
              and(
                eq(registeredDevices.tenantId, id),
                accessNotRevoked(registeredDevices.tenantId),
              ),
            ),
        )
      ).length > 0;

    // 平常只断开熊宝这条路：邮箱还进得来，人没停。
    await cut();
    expect(await banned(id)).toBe(false);
    expect(await held()).toBe(true);
    expect(await connects()).toBe(true);

    only(true);
    expect(await banned(id)).toBe(true);
    expect(await spends()).toBe(false);
    expect(await held()).toBe(false);
    expect(await connects()).toBe(false);

    await account(accountId, false);
    expect(await banned(id)).toBe(false);
    expect(await spends()).toBe(true);
    expect(await connects()).toBe(true);
    expect(await held()).toBe(false);
    await Bun.sleep(2);
    expect(await accessHeldSince(database, id, Date.now())).toBe(true);
  });

  test("熊宝启用的那一下还没办完，又送来一件活：和停用前的一起作废，不留到回来以后做", async () => {
    const { id, accountId, cut } = await boundPerson("only-late");
    only(true);
    await cut();
    const key = `late-${id}`;
    await meanwhile(
      (transaction) =>
        runAsTenant(id, () =>
          transaction
            .select()
            .from(xiongbaoAccountLinks)
            .where(eq(xiongbaoAccountLinks.userId, id))
            .for("update"),
        ),
      () => account(accountId, false),
      () =>
        runAsTenant(id, () =>
          database
            .insert(workItems)
            .values({ tenantId: id, kind: "bot.wakeup", key, payload: {} }),
        ),
    );
    expect(await banned(id)).toBe(false);
    expect(stillOpen(await readWork(database, id))).toEqual([]);
  });

  test("管理员恢复一位熊宝也停着的老用户：本站这边解除了，人还没回来，审计写明；熊宝启用了才写回来", async () => {
    const { id, accountId, cut } = await boundPerson("only-both");
    only(true);
    await cut();
    await access(id, true);
    expect(await access(id, false)).toMatchObject({ revoked: false });
    expect(await banned(id)).toBe(true);
    expect((await eventsOf(id)).at(-1)).toMatchObject({
      type: "person.access_restored",
      stillHeldBy: "account",
    });
    await account(accountId, false);
    expect(await banned(id)).toBe(false);
    expect((await eventsOf(id)).at(-1)?.type).toBe("platform.tenant_restored");
  });

  test("还能用原来的登录应急的管理员，不算停着", async () => {
    const { id, cut } = await boundPerson("boss");
    await cut();
    only(true, [`${id}@ACME.test`]);
    expect(await banned(id)).toBe(false);
  });

  test("关掉这个设置，原来的登录又能进来：停用前发的一样不能接着用，别人的不动", async () => {
    const out = await boundPerson("only-off");
    const boss = await boundPerson("only-off-boss");
    const fine = await boundPerson("only-off-fine");
    // 停着的时候不在应急名单里，这次启动才加进去。
    const promoted = await boundPerson("only-off-promoted");
    const before = Date.now();
    await Bun.sleep(2);
    await asPlatform(() =>
      database
        .insert(enterpriseSettings)
        .values({
          key: ACCOUNT_ONLY_SETTING,
          value: { admins: [`${boss.id}@acme.test`] },
        })
        .onConflictDoNothing(),
    );
    await out.cut();
    await boss.cut();
    await promoted.cut();
    const switchedOff = () =>
      forgetAccountOnly(database, [
        `${boss.id}@acme.test`,
        `${promoted.id}@acme.test`,
      ]);
    await switchedOff();
    const held = ({ id }: { id: string }) =>
      accessHeldSince(database, id, before);
    expect(await Promise.all([out, boss, fine, promoted].map(held))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    // 每次启动都走这里：没有切换过的，什么都不动。
    await Bun.sleep(2);
    const since = Date.now();
    await Bun.sleep(2);
    await switchedOff();
    expect(await accessHeldSince(database, out.id, since)).toBe(true);
  });
});

test("有自己邮箱的老用户，绑着的熊宝账号停用不算整个人停用：管理员恢复就回来", async () => {
  const id = await mailPerson("bound");
  await runAsTenant(id, () =>
    database.insert(xiongbaoAccountLinks).values({
      tenantId: id,
      userId: id,
      accountId: randomUUID(),
      userName: "熊宝",
      disabled: true,
    }),
  );
  await access(id, true);
  expect(await access(id, false)).toMatchObject({ revoked: false });
  expect(await banned(id)).toBe(false);
});

describe("停用以前排着的、等本人批准的旧活，恢复时作废", () => {
  type Way = { id: string; stop: () => unknown; back: () => unknown };
  const ways: Record<string, () => Promise<Way>> = {
    管理员暂停: async () => {
      const id = await mailPerson("void-suspend");
      return {
        id,
        stop: () => operator(id, "suspend"),
        back: () => operator(id, "restore"),
      };
    },
    管理员移除: async () => {
      const id = await mailPerson("void-remove");
      return {
        id,
        stop: () => access(id, true),
        back: () => access(id, false),
      };
    },
    公司目录停用: async () => {
      const { id, active } = await directoryPerson("void-directory");
      return { id, stop: () => active(false), back: () => active(true) };
    },
    熊宝账号停用: async () => {
      const { id, accountId } = await bearPerson();
      return {
        id,
        stop: () => account(accountId, true),
        back: () => account(accountId, false),
      };
    },
    "本人注销、由管理员恢复": async () => {
      const id = await mailPerson("void-closed");
      return {
        id,
        stop: () =>
          asPlatform(() =>
            recordBan(database, `${id}@acme.test`, "self-closure"),
          ),
        back: () => access(id, false),
      };
    },
    "只留熊宝账号登录时，绑着的账号停用": async () => {
      const { id, accountId, cut } = await boundPerson("void-only");
      return {
        id,
        stop: () => {
          only(true);
          return cut();
        },
        back: () => account(accountId, false),
      };
    },
    "只留熊宝账号登录时停着，后来关掉了这个设置": async () => {
      const { id, cut } = await boundPerson("void-only-off");
      return {
        id,
        stop: async () => {
          await asPlatform(() =>
            database
              .insert(enterpriseSettings)
              .values({ key: ACCOUNT_ONLY_SETTING, value: { admins: [] } })
              .onConflictDoNothing(),
          );
          only(true);
          await cut();
        },
        back: async () => {
          only(false);
          await forgetAccountOnly(database, []);
        },
      };
    },
  };
  for (const [name, way] of Object.entries(ways))
    test(name, async () => {
      const { id, stop, back } = await way();
      const other = await mailPerson(`void-other-${randomUUID().slice(0, 4)}`);
      await seedWaitingWork(database, id);
      await seedWaitingWork(database, other);
      const before = await readWork(database, id);
      const theirs = await readWork(database, other);
      expect(stillOpen(before).length).toBeGreaterThan(30);

      await stop();
      expect(await banned(id)).toBe(true);
      expect(stillOpen(await readWork(database, id))).toEqual(
        stillOpen(before),
      );
      await back();
      expect(await banned(id)).toBe(false);
      expect(stillOpen(await readWork(database, id))).toEqual([]);
      expect(await readWork(database, other)).toEqual(theirs);
    });

  test("三方都停了：不管哪一方先放开，旧活都不会回来，停着的时候送来的也一样作废", async () => {
    const sides = ["here", "account", "directory"] as const;
    for (const order of [
      sides,
      [...sides].reverse(),
      ["account", "here", "directory"] as const,
    ]) {
      const { id, accountId } = await bearPerson();
      await inDirectory(id, true);
      const set = {
        here: (out: boolean) => access(id, out),
        account: (out: boolean) => account(accountId, out),
        directory: (out: boolean) => inDirectory(id, !out),
      };
      await seedWaitingWork(database, id);
      for (const side of sides) await set[side](true);
      let open = stillOpen(await readWork(database, id));
      for (const side of order.slice(0, 2)) {
        await set[side](false);
        expect(await banned(id)).toBe(true);
        // 哪一方放开时就作废都行，作废了的不能再打开。
        const left = stillOpen(await readWork(database, id));
        expect(open).toEqual(expect.arrayContaining(left));
        // 人还停着，这时又送来一件。
        const key = `late-${side}-${id}`;
        await runAsTenant(id, () =>
          database.insert(workItems).values({
            tenantId: id,
            kind: "bot.wakeup",
            key,
            payload: {},
          }),
        );
        open = stillOpen(await readWork(database, id));
        expect(open).toContain(`queue bot.wakeup ${key}`);
      }
      await set[order[2] as (typeof sides)[number]](false);
      expect(await banned(id)).toBe(false);
      expect(stillOpen(await readWork(database, id))).toEqual([]);
    }
  });

  test("绑着熊宝账号的老用户只断开熊宝：人没停，活一件也不作废，接上以后也不", async () => {
    const { id, accountId, cut } = await boundPerson("void-bound");
    await seedWaitingWork(database, id);
    const before = await readWork(database, id);
    await cut();
    expect(await banned(id)).toBe(false);
    expect(await readWork(database, id)).toEqual(before);
    await account(accountId, false);
    expect(await readWork(database, id)).toEqual(before);
  });

  test("停用两次、恢复两次：第一次恢复以后新交代的，第二次照样作废；没停用过的核对不动它", async () => {
    const { id, accountId } = await bearPerson();
    await account(accountId, true);
    await account(accountId, false);
    await seedWaitingWork(database, id);
    const fresh = await readWork(database, id);
    await account(accountId, false);
    await access(id, false);
    expect(await readWork(database, id)).toEqual(fresh);
    await account(accountId, true);
    await account(accountId, false);
    expect(stillOpen(await readWork(database, id))).toEqual([]);
  });
});

/*
 * 绑在原有账户上的老用户：熊宝账号停用只断开这条登录，不停人。通知重复来、和「正常」撞在一起、管理员恢复过，都一样。
 */
describe("绑在原有账户上的老用户，熊宝账号停用不停人", () => {
  async function bound(name: string) {
    const id = await mailPerson(name);
    const accountId = randomUUID();
    aigc.set(accountId, false);
    await runAsTenant(id, () =>
      database.insert(xiongbaoAccountLinks).values({
        tenantId: id,
        userId: id,
        accountId,
        userName: "熊宝",
      }),
    );
    const connects = await computerOf(id);
    const before = Date.now();
    await Bun.sleep(2);
    /** 名单里没有他，电脑连得上，早先发出去的照常用，审计里也没有停用、恢复。 */
    const untouched = async () => {
      expect(await banned(id)).toBe(false);
      const rows = await asPlatform(() =>
        database
          .select({ by: revokedAccess.revokedBy })
          .from(revokedAccess)
          .where(eq(revokedAccess.email, `${id}@acme.test`)),
      );
      expect(rows).toEqual([]);
      expect(await connects()).toBe(true);
      expect(await accessHeldSince(database, id, before)).toBe(true);
      expect((await eventsOf(id)).map(({ type }) => type)).not.toContain(
        "platform.tenant_suspended",
      );
      expect((await eventsOf(id)).map(({ type }) => type)).not.toContain(
        "platform.tenant_restored",
      );
    };
    return { id, accountId, untouched };
  }

  test("停用、重复停用、启用", async () => {
    const { accountId, untouched } = await bound("bound-plain");
    for (const disabled of [true, true, false, true]) {
      await account(accountId, disabled);
      await untouched();
    }
  });

  test("「正常」还没办完又停用：拒绝这一次，不停人", async () => {
    const { accountId, untouched } = await bound("bound-late");
    await account(accountId, true);
    let raced = 0;
    const slow = createAccountService({
      database,
      client: { exchange: answer, user: answer } as unknown as AccountClient,
      createUser: async () => {
        throw new Error("nobody new here");
      },
      auditStore,
      // 恢复之前要做的事，这时又停用了，而且先核对完。
      pauseWork: async () => {
        raced += 1;
        await account(accountId, true);
      },
    });
    aigc.set(accountId, false);
    await expect(slow.enter(accountId)).rejects.toThrow(AccountRefusedError);
    expect(raced).toBe(1);
    await untouched();
  });

  test("管理员停过又恢复的，熊宝账号停着也回得来", async () => {
    const { id, accountId } = await bound("bound-admin");
    await account(accountId, true);
    await access(id, true);
    expect(await access(id, false)).toMatchObject({ revoked: false });
    await account(accountId, true);
    expect(await banned(id)).toBe(false);
  });
});

/** 跑在别处的员工，要准备一会儿：准备好了，才签给它这一轮的凭证。 */
class GetsReady extends AbstractAgent {
  readonly began = Promise.withResolvers<void>();
  readonly ready = Promise.withResolvers<void>();
  signed = "";
  constructor(readonly sign: ReturnType<ReturnType<typeof createRunSigner>>) {
    super({ agentId: `bot-${suite}` });
  }
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    return defer(() => {
      this.began.resolve();
      return this.ready.promise;
    }).pipe(
      concatMap(() => {
        this.signed = this.sign(`bot-${suite}`, runId, threadId);
        return of(
          { type: EventType.RUN_STARTED, threadId, runId } as BaseEvent,
          { type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent,
        );
      }),
    );
  }
}

/*
 * 这几条要两边都在才有：熊宝断开时停下的办法（`xiongbao-account/sign-in.ts`）和整个账号停用时作废的办法
 * （`tenant/void-waiting.ts`）用的是同几处。
 */
describe("和熊宝断开的办法合在一起", () => {
  const key = "x".repeat(44);
  /** 停用前签好的转交凭证，恢复以后员工才开始答：重签的还算停用前的。 */
  const calls = (run: string, botId: string) =>
    authoriseAgentCall({
      presented: "deployment-token",
      legacyToken: "deployment-token",
      run,
      encryptionKey: key,
      lookup: async () => null,
      accessHeldSince: (person, at) => accessHeldSince(database, person, at),
    }).then(
      (verdict) => (verdict.ok ? 200 : verdict.status),
      () => botId,
    );

  test("停用前签的转交凭证，恢复以后重签，还是停用前的；恢复以后新签的能用", async () => {
    const id = await mailPerson("hop");
    const botId = `bot-${suite}`;
    const hop = {
      botId,
      actorId: id,
      runId: "asked-in",
      threadId: "asked-in",
      depth: 1,
      handoff: { key: "hop", owner: "worker" },
    };
    const again = (previous: string) =>
      createRunSigner(key)(id)(botId, randomUUID(), "asked-in", previous);
    const before = mintRunAssertion(hop, key);
    expect(await calls(again(before), botId)).toBe(200);
    await Bun.sleep(2);
    await access(id, true);
    expect(await calls(again(before), botId)).toBe(401);
    await access(id, false);
    await Bun.sleep(2);
    expect(await calls(before, botId)).toBe(401);
    expect(await calls(again(before), botId)).toBe(401);
    expect(await calls(again(mintRunAssertion(hop, key)), botId)).toBe(200);
  });

  // 答转交的那一轮断开熊宝就该停时，重签的凭证写着收下它的时刻：不能把停用前的转交写成恢复以后的。
  test("停用前的转交，恢复以后由断开就该停的一轮来答：重签的凭证还是停用前的", async () => {
    const id = await mailPerson("hop-ends");
    const botId = `bot-${suite}`;
    const hop = (acceptedAt?: number) =>
      mintRunAssertion(
        {
          botId,
          actorId: id,
          runId: "asked-in",
          threadId: "asked-in",
          depth: 1,
          handoff: { key: "hop-ends", owner: "worker" },
          ...(acceptedAt === undefined ? {} : { acceptedAt }),
        },
        key,
      );
    const again = (previous: string) => {
      const runId = randomUUID();
      noteRunEndsWithAccount(runId, id);
      return createRunSigner(key)(id)(botId, runId, "asked-in", previous);
    };
    const [plain, queued] = [hop(), Date.now()];
    expect(await calls(again(plain), botId)).toBe(200);
    await Bun.sleep(2);
    await access(id, true);
    await access(id, false);
    await Bun.sleep(2);
    // 停用前签的；停用前排上、恢复以后才签的。
    expect(await calls(again(plain), botId)).toBe(401);
    expect(await calls(again(hop(queued)), botId)).toBe(401);
    expect(await calls(again(hop()), botId)).toBe(200);
  });

  test("停用前收下的活，准备好时已经恢复：这时才签的凭证也不能用；恢复以后收下的能用", async () => {
    const id = await mailPerson("ready");
    const botId = `bot-${suite}`;
    const sign = createRunSigner(key)(id);
    const starts = async () => {
      const [threadId, runId] = [randomUUID(), randomUUID()];
      const agent = new GetsReady(sign);
      const done = runAsTenant(id, () =>
        lastValueFrom(
          new PostgresAgentRunner(database).run({
            threadId,
            agent,
            input: {
              threadId,
              runId,
              messages: [],
              tools: [],
              context: [],
              state: {},
              forwardedProps: {},
            },
          }),
        ),
      );
      await agent.began.promise;
      return async () => {
        agent.ready.resolve();
        await done;
        return calls(agent.signed, botId);
      };
    };
    // 排着的活，从领来的那一行什么时候排上的算起。
    const queued = (since: Date) =>
      workingFrom(id, since, () => calls(sign(botId, randomUUID()), botId));
    // 从前的版本签的没写收下的时刻，照旧按签的时刻算。
    const plain = () =>
      mintRunAssertion({ botId, actorId: id, runId: randomUUID() }, key);

    const running = await starts();
    const before = new Date();
    const old = plain();
    await Bun.sleep(2);
    await access(id, true);
    await access(id, false);
    await Bun.sleep(2);
    expect([
      await running(),
      await queued(before),
      await calls(old, botId),
    ]).toEqual([401, 401, 401]);
    expect([
      await (await starts())(),
      await queued(new Date()),
      await calls(plain(), botId),
    ]).toEqual([200, 200, 200]);
  });

  test("停用前排上的转交，恢复以后才签的凭证不能用，答它的那一轮重签了也一样；恢复以后排上的能用", async () => {
    const id = await mailPerson("late-hop");
    const botId = `bot-${suite}`;
    const signs = (since: Date) => {
      const hop = workingFrom(id, since, () =>
        signHandoffDeliveryRun(
          {
            fromBotId: "asker",
            toBotId: botId,
            actorId: id,
            threadId: "asked-in",
            runId: "asked-in",
            depth: 1,
            task: "查一下",
          },
          key,
          undefined,
          { key: "late-hop", owner: "worker" },
        ),
      );
      const again = createRunSigner(key)(id)(
        botId,
        randomUUID(),
        "asked-in",
        hop,
      );
      return Promise.all([calls(hop, botId), calls(again, botId)]);
    };
    const before = new Date();
    await Bun.sleep(2);
    await access(id, true);
    await access(id, false);
    await Bun.sleep(2);
    expect(await signs(before)).toEqual([401, 401]);
    expect(await signs(new Date())).toEqual([200, 200]);
  });

  test("整个账号停用时正做着的一轮，恢复后才收尾：卡上还写作废的原因，本人说过话以后的照常记", async () => {
    const id = await mailPerson("round");
    const delivery = createDelivery(database);
    const taskId = randomUUID();
    const runId = randomUUID();
    const asPerson = <T>(work: () => Promise<T>) => runAsTenant(id, work);
    await asPerson(() =>
      database.insert(tasks).values({
        id: taskId,
        tenantId: id,
        title: "周报",
        source: "chat",
        status: "running",
        tracked: true,
        runRef: taskId,
        activeRunRef: runId,
      }),
    );
    const card = async () =>
      (
        await asPerson(() =>
          database
            .select({ status: tasks.status, lastError: tasks.lastError })
            .from(tasks)
            .where(eq(tasks.id, taskId)),
        )
      )[0];
    await access(id, true);
    await access(id, false);
    expect(await card()).toEqual({
      status: "running",
      lastError: VOIDED_REASON,
    });
    // 停得慢了一步，收尾时看着像做完了。
    await delivery.runEnded(id, taskId, { runId, failed: false });
    expect(await card()).toEqual({
      status: "running",
      lastError: VOIDED_REASON,
    });
    await asPerson(() =>
      appendTaskEvent(database, {
        tenantId: id,
        taskId,
        kind: "nudged",
        actor: `user:${id}`,
        detail: {},
      }),
    );
    await delivery.runEnded(id, taskId, { runId: randomUUID(), failed: false });
    expect(await card()).toEqual({ status: "running", lastError: null });
  });
});
