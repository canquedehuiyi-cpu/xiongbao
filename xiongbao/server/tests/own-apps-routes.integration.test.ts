import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { MCPMock } from "@copilotkit/aimock/mcp";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import { createAdminScope } from "../src/auth/admin-scope";
import { type AppVariables, createRoleRepository } from "../src/auth/guards";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import { credentials, mcpServers, mcpTools } from "../src/db/schema";
import { setEdition } from "../src/edition";
import { createPluginRoutes } from "../src/plugins/routes";
import { createPluginStore, type OAuthClient } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 每人自己配自己的应用（团队版）的接口：添加、令牌、登录方式、刷新、删除放开给行的主人，团队行仍只给管理员。
 *
 * - 成员从目录添加、按地址添加，加的是自己的；说要加成站点预置被拒绝（403）。目录条目已经是预置时，409 和原话。
 * - 管理员不说就是加给自己，说 `preset` 才是站点预置。个人版不说照旧是预置。
 * - 别人的应用和不存在的应用，在令牌、登录方式、删除、刷新上答的完全一样：404「找不到这个应用。」，库里不变。
 * - 会话还写着管理员、`user_roles` 里已被收回的人，写不了团队行：加预置、换团队行的令牌、登录方式、刷新、删除
 *   都是 403 和那句「你的管理员身份没能确认」。
 * - 主人自己的、靠自助注册登录方式的应用，第一次连接时由主人自己注册；别人不能替他注册。
 *
 * 厂商一个都不连：`fetch` 换成答 500 的替身，添加和刷新时的列工具失败只记在 `lastError` 里。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const suite = `oar-${randomUUID().slice(0, 8)}`;
const personA = `${suite}-a`;
const personB = `${suite}-b`;
const admin = `${suite}-admin`;
/** 会话里还写着管理员、`user_roles` 里没有管理员角色的人。 */
const demoted = `${suite}-demoted`;
const people = [personA, personB, demoted];
/** 一开始就在的团队行（站点预置），按地址加的：成员和角色已被收回的人去写它。 */
const teamCustom = `${suite}-team`;
/** 管理员在测试里按地址加成站点预置的那一行。 */
const presetCustom = `${suite}-preset-custom`;
/** 成员、管理员加给自己的目录条目。 */
const ownEntry = "context7";
/** 管理员加成站点预置的目录条目，成员再加自己的一份被拒绝。 */
const presetEntry = "firecrawl-keyless";
/** 个人版里管理员不说加到哪里时加成预置的目录条目。 */
const personalEntry = "exa";
/** 这一组可能写下的团队行。 */
const teamRows = [
  `team:${presetEntry}`,
  `team:${personalEntry}`,
  teamCustom,
  presetCustom,
];

const NOT_FOUND = { error: "找不到这个应用。" };
const CAPABILITY_UNCONFIRMED = "你的管理员身份没能确认，没有改变任何东西。";

/** 厂商的自助注册端点被问到的每一次。 */
const registrations: string[] = [];
const REGISTERED: OAuthClient = {
  clientId: `${suite}-registered`,
  clientSecret: "registered-secret",
};

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async () => ({ text: "[vendor not reached]", isError: false }),
  // 自定义地址的刷新过外发检查：每个名字都答一个公网地址，让检查留在路上。
  outboundLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  registerClient: async ({ registrationUrl }) => {
    registrations.push(registrationUrl);
    return REGISTERED;
  },
  redirectUri: "https://xiongbao.example/api/plugins/oauth/callback",
});
const adminScope = createAdminScope({
  roleRepository: createRoleRepository(database),
});

/** 以 `actorId` 登录的插件接口。会话自己带着角色：管理员和 `demoted` 说 admin，其他人说 user。 */
function as(actorId: string) {
  const session: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: actorId,
      email: `${actorId}@example.test`,
      role: actorId === admin || actorId === demoted ? "admin" : "user",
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

/** 答了什么：状态和正文。 */
const answer = async (response: Response) => ({
  status: response.status,
  body: (await response.json()) as unknown,
});

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);

/** 一行服务器在库里的样子，按平台身份读。 */
const serverRow = (id: string) =>
  asPlatform(async () => {
    const [row] = await database
      .select({
        id: mcpServers.id,
        tenantId: mcpServers.tenantId,
        catalogueKey: mcpServers.catalogueKey,
        credentialId: mcpServers.credentialId,
      })
      .from(mcpServers)
      .where(eq(mcpServers.id, id));
    return row ?? null;
  });

/** 这一组碰得到的每一行服务器、动作和凭据，按平台身份读，用来比较请求前后。 */
async function everything() {
  const rows = async (query: ReturnType<typeof sql>) =>
    JSON.stringify(
      Array.from(
        (await database.execute(query)) as unknown as ArrayLike<unknown>,
      ),
    );
  const owners = [...people, admin];
  return asPlatform(async () => ({
    servers: await rows(
      sql`select to_jsonb(s) - 'updated_at' as server from mcp_servers s where tenant_id in (${sql.join(
        owners.map((owner) => sql`${owner}`),
        sql`, `,
      )}) or id in (${sql.join(
        teamRows.map((row) => sql`${row}`),
        sql`, `,
      )}) order by id`,
    ),
    tools: await rows(
      sql`select server_id, name from mcp_tools where tenant_id in (${sql.join(
        owners.map((owner) => sql`${owner}`),
        sql`, `,
      )}) or server_id in (${sql.join(
        teamRows.map((row) => sql`${row}`),
        sql`, `,
      )}) order by 1, 2`,
    ),
    secrets: await rows(
      sql`select id, tenant_id, kind, provider, revoked_at from credentials where tenant_id in (${sql.join(
        owners.map((owner) => sql`${owner}`),
        sql`, `,
      )}) or provider in (${sql.join(
        teamRows.map((row) => sql`${row}`),
        sql`, `,
      )}) order by id`,
    ),
  }));
}

/** 一个人名下的应用行。 */
const ownRowsOf = (tenant: string) =>
  asPlatform(() =>
    database
      .select({ id: mcpServers.id })
      .from(mcpServers)
      .where(eq(mcpServers.tenantId, tenant)),
  );

const realFetch = globalThis.fetch;
let releaseAdmin: (() => Promise<void>) | undefined;

beforeAll(async () => {
  globalThis.fetch = (async () =>
    new Response("{}", { status: 500 })) as unknown as typeof fetch;
  releaseAdmin = await seedAdministrator(database, admin);
  await asPlatform(async () => {
    await seedPeople(database, people);
    await database.insert(mcpServers).values({
      id: teamCustom,
      tenantId: "team",
      title: "Team ledger",
      vendor: "Custom",
      url: `https://${teamCustom}.vendor.example/mcp`,
      provenance: "custom",
    });
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  setEdition("team");
  try {
    await asPlatform(async () => {
      await database
        .delete(mcpTools)
        .where(inArray(mcpTools.serverId, teamRows));
      // 名单之外、这一组的人加下的行也清掉：要是哪条添加错写成了预置，别的测试文件不该看到它。
      await database
        .delete(mcpServers)
        .where(
          or(
            inArray(mcpServers.tenantId, [...people, admin]),
            inArray(mcpServers.id, teamRows),
            like(mcpServers.addedBy, `${suite}-%`),
          ),
        );
      await database
        .delete(credentials)
        .where(
          or(
            inArray(credentials.tenantId, [...people, admin]),
            and(
              eq(credentials.tenantId, "team"),
              inArray(credentials.provider, teamRows),
            ),
          ),
        );
      await removePeople(database, people);
    });
    await releaseAdmin?.();
  } finally {
    await database.$client.close();
  }
});

describe("own apps routes: adding", () => {
  test("a member adds from the catalogue and sees it", async () => {
    const added = await answer(
      await request(personA, "POST", "/servers", { key: ownEntry }),
    );
    expect(added.status).toBe(200);
    const id = (added.body as { server: { id: string } }).server.id;
    expect(id.startsWith("own-")).toBeTrue();
    expect(id).not.toContain(personA);
    expect(await serverRow(id)).toMatchObject({
      tenantId: personA,
      catalogueKey: ownEntry,
    });

    const listed = async (actor: string) =>
      (
        (await (await request(actor, "GET", "")).json()) as {
          servers: { id: string }[];
        }
      ).servers.map((server) => server.id);
    expect(await listed(personA)).toContain(id);
    expect(await listed(personB)).not.toContain(id);

    // 页面按服务器的判断分「我的应用」和「站点预置」：自己的行是 mine，连接也是自己连。
    const servers = (
      (await (await request(personA, "GET", "")).json()) as {
        servers: { id: string; mine: boolean; canConnect: boolean }[];
      }
    ).servers;
    const mine = servers.filter((server) => server.mine);
    expect(mine.map((server) => server.id)).toContain(id);
    for (const server of servers.filter((one) => one.id.startsWith("team:")))
      expect(server.mine).toBeFalse();
    for (const server of mine) {
      expect(server.id.startsWith("own-")).toBeTrue();
      expect(server.canConnect).toBeTrue();
    }
  });

  test("a member adds a custom server", async () => {
    const added = await answer(
      await request(personA, "POST", "/servers/custom", {
        id: `${suite}-ledger`,
        title: "Ledger",
        url: "https://ledger.vendor.example/mcp",
      }),
    );
    expect(added.status).toBe(200);
    const id = (added.body as { server: { id: string } }).server.id;
    expect(id.startsWith("own-")).toBeTrue();
    expect((await serverRow(id))?.tenantId).toBe(personA);
  });

  test("a member asking for target preset is refused", async () => {
    const before = await everything();
    for (const [path, body] of [
      ["/servers", { key: "microsoft-learn", target: "preset" }],
      [
        "/servers/custom",
        {
          id: `${suite}-member-preset`,
          title: "Mine",
          url: "https://mine.vendor.example/mcp",
          target: "preset",
        },
      ],
    ] as const) {
      expect(await answer(await request(personB, "POST", path, body))).toEqual({
        status: 403,
        body: { error: "只有管理员能添加站点预置。" },
      });
    }
    expect(await everything()).toEqual(before);
  });

  test("a target that is neither own nor preset is a malformed request", async () => {
    const response = await request(personB, "POST", "/servers", {
      key: ownEntry,
      target: "team",
    });
    expect(response.status).toBe(400);
    expect(await ownRowsOf(personB)).toEqual([]);
  });

  test("an admin adds to themselves unless they say preset", async () => {
    const own = await answer(
      await request(admin, "POST", "/servers", { key: ownEntry }),
    );
    expect(own.status).toBe(200);
    const ownId = (own.body as { server: { id: string } }).server.id;
    expect(ownId.startsWith("own-")).toBeTrue();
    expect((await serverRow(ownId))?.tenantId).toBe(admin);

    const preset = await answer(
      await request(admin, "POST", "/servers", {
        key: presetEntry,
        target: "preset",
      }),
    );
    expect(preset.status).toBe(200);
    expect(await serverRow(`team:${presetEntry}`)).toMatchObject({
      tenantId: "team",
    });

    const custom = await answer(
      await request(admin, "POST", "/servers/custom", {
        id: presetCustom,
        title: "Ledger API",
        url: "https://ledger.vendor.example/mcp",
        target: "preset",
      }),
    );
    expect(custom.status).toBe(200);
    expect((await serverRow(presetCustom))?.tenantId).toBe("team");
  });

  test("adding own over a preset answers 409 with the sentence", async () => {
    // 预置在：上一条加过，再加一次是同一行。
    const preset = await request(admin, "POST", "/servers", {
      key: presetEntry,
      target: "preset",
    });
    expect(preset.status).toBe(200);
    const before = await everything();
    expect(
      await answer(
        await request(personA, "POST", "/servers", { key: presetEntry }),
      ),
    ).toEqual({
      status: 409,
      body: { error: "站点已经提供了这个应用，直接装给员工就行。" },
    });
    expect(await everything()).toEqual(before);
  });

  test("in the personal edition the administrator's add is still a preset", async () => {
    setEdition("personal");
    try {
      const added = await request(admin, "POST", "/servers", {
        key: personalEntry,
      });
      expect(added.status).toBe(200);
    } finally {
      setEdition("team");
    }
    expect(await serverRow(`team:${personalEntry}`)).toMatchObject({
      tenantId: "team",
    });
  });
});

describe("own apps routes: somebody else's app is not there", () => {
  /** A 的应用：一个按地址加的、带令牌的；B 拿它的编号去试。 */
  let rowOfA = "";

  beforeAll(async () => {
    const added = await request(personA, "POST", "/servers/custom", {
      id: `${suite}-a-tokened`,
      title: "Tokened",
      url: "https://tokened.vendor.example/mcp",
    });
    rowOfA = ((await added.json()) as { server: { id: string } }).server.id;
    const stored = await request(personA, "POST", `/servers/${rowOfA}/token`, {
      token: `sk-${suite}-a`,
    });
    expect(stored.status).toBe(200);
  });

  const writes: [string, string, (id: string) => string, unknown][] = [
    ["token", "POST", (id) => `/servers/${id}/token`, { token: "sk-b-token" }],
    [
      "oauth-client",
      "POST",
      (id) => `/servers/${id}/oauth-client`,
      { clientId: "b-client", clientSecret: "b-secret" },
    ],
    ["DELETE", "DELETE", (id) => `/servers/${id}`, undefined],
    ["refresh", "POST", (id) => `/servers/${id}/refresh`, {}],
  ];

  for (const [what, method, path, body] of writes)
    test(`${what}: another person's app and an app that does not exist answer the same 404`, async () => {
      const nobodys = `own-${randomUUID()}`;
      const before = await everything();

      const theirs = await answer(
        await request(personB, method, path(rowOfA), body),
      );
      const missing = await answer(
        await request(personB, method, path(nobodys), body),
      );

      expect(theirs).toEqual({ status: 404, body: NOT_FOUND });
      // 分不出来：不存在和别人的答的一字不差。
      expect(missing).toEqual(theirs);
      expect(await everything()).toEqual(before);
    });

  test("an administrator removing an app that does not exist is told it is not there", async () => {
    expect(
      await answer(await request(admin, "DELETE", `/servers/${suite}-nothing`)),
    ).toEqual({ status: 404, body: NOT_FOUND });
  });

  test("the owner refreshes and removes their own app", async () => {
    const refreshed = await request(
      personA,
      "POST",
      `/servers/${rowOfA}/refresh`,
      {},
    );
    expect(refreshed.status).toBe(200);
    expect(
      ((await refreshed.json()) as { server?: { id: string } }).server?.id,
    ).toBe(rowOfA);

    const removed = await answer(
      await request(personA, "DELETE", `/servers/${rowOfA}`),
    );
    expect(removed).toEqual({ status: 200, body: { ok: true } });
    expect(await serverRow(rowOfA)).toBeNull();
  });
});

describe("own apps routes: team rows stay an administrator's", () => {
  const teamWrites: [string, string, string, unknown][] = [
    [
      "replacing a team row's token",
      "POST",
      `/servers/${teamCustom}/token`,
      { token: "sk-not-yours" },
    ],
    [
      "registering a team row's login",
      "POST",
      `/servers/${teamCustom}/oauth-client`,
      { clientId: "c", clientSecret: "s" },
    ],
    ["refreshing a team row", "POST", `/servers/${teamCustom}/refresh`, {}],
    ["removing a team row", "DELETE", `/servers/${teamCustom}`, undefined],
  ];

  test("an admin's stale session still cannot write team rows", async () => {
    const before = await everything();
    // 加成站点预置：会话说是管理员，store 按这次请求没有能力拒绝。
    for (const [path, body] of [
      ["/servers", { key: "microsoft-learn", target: "preset" }],
      [
        "/servers/custom",
        {
          id: `${suite}-stale-preset`,
          title: "Stale",
          url: "https://stale.vendor.example/mcp",
          target: "preset",
        },
      ],
    ] as const)
      expect(await answer(await request(demoted, "POST", path, body))).toEqual({
        status: 403,
        body: { error: CAPABILITY_UNCONFIRMED },
      });
    for (const [, method, path, body] of teamWrites)
      expect(await answer(await request(demoted, method, path, body))).toEqual({
        status: 403,
        body: { error: CAPABILITY_UNCONFIRMED },
      });
    expect(await everything()).toEqual(before);
  });

  test("a member is told the team row is an administrator's, and nothing changes", async () => {
    const before = await everything();
    for (const [, method, path, body] of teamWrites)
      expect(await answer(await request(personB, method, path, body))).toEqual({
        status: 403,
        body: { error: "站点预置只有管理员能改。" },
      });
    expect(await everything()).toEqual(before);
  });

  test("the stale session adding without a target adds to themselves, as any member would", async () => {
    const added = await answer(
      await request(demoted, "POST", "/servers", { key: ownEntry }),
    );
    expect(added.status).toBe(200);
    const id = (added.body as { server: { id: string } }).server.id;
    expect(id.startsWith("own-")).toBeTrue();
    expect((await serverRow(id))?.tenantId).toBe(demoted);
  });
});

describe("own apps: a login method that registers itself", () => {
  test("a member's own OAuth-only server registers its login on first connect; another member cannot", async () => {
    const added = await request(personA, "POST", "/servers", { key: "notion" });
    expect(added.status).toBe(200);
    const id = ((await added.json()) as { server: { id: string } }).server.id;

    // 别人替他注册：读不到这一行，厂商那边一次都没有问。
    registrations.length = 0;
    const byB = await runAsTenant(personB, () =>
      store.ensureOAuthClient(id, `${personB}@example.test`).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    expect(byB).toBeInstanceOf(Error);
    expect(registrations).toEqual([]);
    expect((await serverRow(id))?.credentialId).toBeNull();

    // 主人自己第一次连接：注册，登录方式存在主人名下。
    const client = await runAsTenant(personA, () =>
      store.ensureOAuthClient(id, `${personA}@example.test`),
    );
    expect(client).toEqual(REGISTERED);
    expect(registrations).toEqual(["https://mcp.notion.com/register"]);
    const credentialId = (await serverRow(id))?.credentialId ?? "";
    const [sealed] = await asPlatform(() =>
      database
        .select({ tenantId: credentials.tenantId, kind: credentials.kind })
        .from(credentials)
        .where(eq(credentials.id, credentialId)),
    );
    expect(sealed).toEqual({ tenantId: personA, kind: "mcp_oauth_client" });
  });
});

describe("own apps: a custom server that needs a token", () => {
  /** 要令牌的厂商：没带对令牌一律 401，带对了交给 MCP 替身回答。 */
  const host = `${suite}-needs-token.vendor.example`;
  const token = `sk-${suite}-needs-token`;
  const mock = new MCPMock();
  mock.addTool({
    name: "list_entries",
    description: "list_entries for the test",
    inputSchema: { type: "object", properties: {} },
  });
  let mockUrl = "";
  let outer: typeof fetch = globalThis.fetch;

  beforeAll(async () => {
    mockUrl = await mock.start();
    outer = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const target = String(input instanceof Request ? input.url : input);
      if (new URL(target).hostname !== host) return outer(input, init);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (headers.get("authorization") !== `Bearer ${token}`)
        return new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      return input instanceof Request
        ? realFetch(new Request(mockUrl, input))
        : realFetch(mockUrl, init);
    }) as typeof fetch;
  });

  afterAll(async () => {
    globalThis.fetch = outer;
    await mock.stop?.();
  });

  type Listed = {
    server: { id: string; lastError: string | null; tools: { name: string }[] };
  };

  test("adding answers 200 with the vendor's refusal in lastError; with the token, refresh lists its actions", async () => {
    // 厂商拒绝（401）不让添加失败：行加上了，原因记在 lastError，没有动作。
    const added = await answer(
      await request(personA, "POST", "/servers/custom", {
        id: `${suite}-needs-token`,
        title: "Needs token",
        url: `https://${host}/mcp`,
      }),
    );
    expect(added.status).toBe(200);
    const server = (added.body as Listed).server;
    expect(server.id.startsWith("own-")).toBeTrue();
    expect(server.lastError ?? "").toContain("401");
    expect(server.tools).toEqual([]);

    // 存上令牌：存令牌时就会再列一次，动作出来、lastError 清掉。
    const stored = await answer(
      await request(personA, "POST", `/servers/${server.id}/token`, { token }),
    );
    expect(stored.status).toBe(200);

    // 再刷新一次也一样有动作。
    const refreshed = await answer(
      await request(personA, "POST", `/servers/${server.id}/refresh`, {}),
    );
    expect(refreshed.status).toBe(200);
    const after = (refreshed.body as Listed).server;
    expect(after.tools.map((tool) => tool.name)).toEqual(["list_entries"]);
    expect(after.lastError).toBeNull();
  });
});
