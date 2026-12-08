import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { createAuditStore } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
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
import { sealConnectState } from "../src/plugins/oauth";
import {
  APP_ADDRESS_INSIDE,
  APP_ADDRESS_REDIRECTED,
} from "../src/plugins/outbound-refusal";
import { createPluginRoutes } from "../src/plugins/routes";
import {
  CustomServerRefusedError,
  createPluginStore,
  INVALID_CLIENT,
  TokenRefusedError,
} from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { removePeople, seedPeople } from "./support/people";

/**
 * 成员自己的应用发出去的每一个请求都过外发检查（规格 §5.4）。
 *
 * 成员是互不相识的人，自己的应用可以是自己敲的地址，所以本人行的每一条外发请求都是一处可以被拿来打内网的口子：
 * 添加时列动作、刷新、调用，还有登录方式那几条——自助注册、回调换令牌、刷新令牌。每条路一条测试。
 *
 * 名字指向哪里由注入的 `outboundLookup` 说了算；`fetch` 换成只记下被请求了什么的替身。一条请求被挡住，
 * 就是替身什么都没收到。替身收到了，就是请求出去了。
 *
 * 被挡住时人看到的是说应用的话（`plugins/outbound-refusal.ts`），不是外发检查写给模型接口的原话：
 * 那句话说「本部署」「模型接口」，应用的主人可能是普通用户。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const suite = `oao-${randomUUID().slice(0, 8)}`;
const personA = `${suite}-a`;
const people = [personA];
const botA = `${suite}-bot-a`;

const PUBLIC = "93.184.216.34";
/** 本机、内网、云元数据：三种都不许去。 */
const INSIDE = ["127.0.0.1", "10.0.0.5", "169.254.169.254"];

/** 名字现在解析到哪些地址。每条测试自己设，`beforeEach` 不碰它，所以用完放回 {@link PUBLIC}。 */
let resolvesTo: string[] = [PUBLIC];
/** 替身 `fetch` 收到的每一个地址。 */
const requested: string[] = [];
/** 替身怎么答。默认 500：请求出去了，厂商没答好。 */
let answer: (url: string) => Response = () =>
  new Response("{}", { status: 500 });

const store = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: ENCRYPTION_KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  // 不注入 `callVendor`、`exchangeRefreshToken`、`registerClient`：要的就是真的那几条路。
  outboundLookup: async () =>
    resolvesTo.map((address) => ({ address, family: 4 })),
  redirectUri: "https://xiongbao.example/api/plugins/oauth/callback",
});

const asPlatform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);
const asA = <T>(work: () => Promise<T>) => runAsTenant(personA, work);
const by = `${personA}@example.test`;

const realFetch = globalThis.fetch;

/** 一行服务器的 `lastError`，按平台身份读。 */
const lastErrorOf = (id: string) =>
  asPlatform(async () => {
    const [row] = await database
      .select({ lastError: mcpServers.lastError })
      .from(mcpServers)
      .where(eq(mcpServers.id, id));
    return row?.lastError ?? null;
  });

/** 在 `addresses` 下做一件事，做完放回公网地址；答这期间替身收到了什么。 */
async function resolving(
  addresses: string[],
  work: () => Promise<unknown>,
): Promise<string[]> {
  resolvesTo = addresses;
  requested.length = 0;
  try {
    await work();
  } finally {
    resolvesTo = [PUBLIC];
  }
  return [...requested];
}

/** 成员按地址加一个自己的应用，名字先解析到公网。 */
async function addCustom(name: string): Promise<string> {
  const added = await asA(() =>
    store.addCustomServer({
      id: `${suite}-${name}`,
      title: name,
      url: `https://${name}-${suite}.vendor.example/mcp`,
      by,
    }),
  );
  expect(added.id.startsWith("own-")).toBeTrue();
  return added.id;
}

/** 让员工 A 能调用 `serverId` 上一个只读动作：绕过列动作，直接放一个动作和一条授予。 */
async function callable(serverId: string): Promise<string> {
  await asPlatform(async () => {
    await database.insert(mcpTools).values({
      serverId,
      tenantId: personA,
      name: "LIST",
      description: "Lists.",
      effect: "read",
    });
    await database.insert(pluginGrants).values({
      tenantId: personA,
      kind: "mcp",
      ref: `${serverId}/LIST`,
      agentId: botA,
      grantedBy: personA,
      grantedAs: "owner",
    });
  });
  return `${serverId}/LIST`;
}

/** 以 A 的身份让员工 A 调用一次；答交还给调用的那句话（抛出的错误或结果的正文）。 */
const call = (ref: string) =>
  asA(() =>
    store
      .callTool({
        ref,
        args: {},
        botId: botA,
        actorId: personA,
        initiator: { kind: "person" },
      })
      .then(
        (result) => result.text,
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      ),
  );

/** 人看到的那句话：说应用的原句，不含「部署」「模型接口」。 */
function saysApp(said: string | null, sentence: string) {
  expect(said).toBe(sentence);
  expect(said).not.toContain("部署");
  expect(said).not.toContain("模型接口");
}

beforeAll(async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    requested.push(url);
    return answer(url);
  }) as unknown as typeof fetch;
  await asPlatform(async () => {
    await seedPeople(database, people);
    await database.insert(agents).values({
      id: botA,
      tenantId: personA,
      name: "Desk",
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: botA,
      tenantId: personA,
      ownerUserId: personA,
      title: "Desk",
      roleDescription: "Answers questions.",
      avatarSeed: "seed",
      visibility: "private",
    });
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  try {
    await asPlatform(async () => {
      await database.delete(agents).where(eq(agents.id, botA));
      await database
        .delete(mcpServers)
        .where(inArray(mcpServers.tenantId, people));
      await database
        .delete(credentials)
        .where(or(inArray(credentials.tenantId, people)));
      await removePeople(database, people);
    });
  } finally {
    await database.$client.close();
  }
});

describe("own apps: every outbound request goes through the guard", () => {
  test("own custom server pointing at 127.0.0.1 / 10.0.0.5 / 169.254.169.254 is refused on add and on refresh", async () => {
    for (const address of INSIDE) {
      // 添加：地址本身就是这几个，存之前就拒绝，一行都不写。
      requested.length = 0;
      const refused = await asA(() =>
        store
          .addCustomServer({
            id: `${suite}-literal`,
            title: "Literal",
            url: `https://${address}/mcp`,
            by,
          })
          .catch((error: unknown) => error),
      );
      expect(refused).toBeInstanceOf(CustomServerRefusedError);
      expect(requested).toEqual([]);

      // 刷新：库里的地址就是这几个（比如在这条规则之前存下的），每一次请求照样被挡住。
      const id = await addCustom(`literal-${address.replace(/\./g, "-")}`);
      await asPlatform(() =>
        database
          .update(mcpServers)
          .set({ url: `https://${address}/mcp` })
          .where(eq(mcpServers.id, id)),
      );
      const sent = await resolving([PUBLIC], () =>
        asA(() => store.refreshTools(id, personA)),
      );
      expect(sent).toEqual([]);
      saysApp(await lastErrorOf(id), APP_ADDRESS_INSIDE);
    }
  });

  test("a name resolving to a private address is refused", async () => {
    let lastRef = "";
    for (const address of INSIDE) {
      const name = `inside-${address.replace(/\./g, "-")}`;
      // 添加：添加之后的那次列动作。
      let id = "";
      const onAdd = await resolving([address], async () => {
        id = await addCustom(name);
      });
      expect(onAdd).toEqual([]);
      saysApp(await lastErrorOf(id), APP_ADDRESS_INSIDE);

      // 刷新。
      const onRefresh = await resolving([address], () =>
        asA(() => store.refreshTools(id, personA)),
      );
      expect(onRefresh).toEqual([]);
      saysApp(await lastErrorOf(id), APP_ADDRESS_INSIDE);

      // 调用：交还调用的也是这句话。
      const ref = await callable(id);
      let said = "";
      const onCall = await resolving([address], async () => {
        said = await call(ref);
      });
      expect(onCall).toEqual([]);
      saysApp(said, APP_ADDRESS_INSIDE);
      lastRef = ref;
    }

    // 对照：解析到公网时，同一次调用确实会出去。
    const onPublic = await resolving([PUBLIC], () => call(lastRef));
    expect(onPublic.length).toBeGreaterThan(0);

    // 一个名字解析出好几个地址，只要有一个在里面就整体拒绝。
    const mixed = await addCustom("mixed");
    const sent = await resolving([PUBLIC, "10.0.0.5"], () =>
      asA(() => store.refreshTools(mixed, personA)),
    );
    expect(sent).toEqual([]);
    saysApp(await lastErrorOf(mixed), APP_ADDRESS_INSIDE);
  });

  test("a redirect is refused", async () => {
    const id = await addCustom("redirects");
    const elsewhere = `https://elsewhere-${suite}.vendor.example/mcp`;
    answer = () =>
      new Response(null, { status: 302, headers: { location: elsewhere } });
    try {
      const sent = await resolving([PUBLIC], () =>
        asA(() => store.refreshTools(id, personA)),
      );
      // 问了自己敲的地址一次，答的是跳转；跳去的地方一次都没问。
      expect(sent.length).toBeGreaterThan(0);
      expect(sent).not.toContain(elsewhere);
      saysApp(await lastErrorOf(id), APP_ADDRESS_REDIRECTED);
    } finally {
      answer = () => new Response("{}", { status: 500 });
    }
  });

  test("own row with a catalogue instanceHost is checked", async () => {
    /*
     * 目录里按实例填主机名的条目（`host: null`）现在一个都没有，所以这里钉的是决定它的那条规则：本人行一律过
     * 检查，不论主机是目录写死的还是本人填的。以前有目录条目的行一律直连，名字解析到哪里都去。
     */
    let id = "";
    const onAdd = await resolving(["10.0.0.5"], async () => {
      id = (await asA(() => store.addServer({ key: "deepwiki", by }))).id;
    });
    expect(id.startsWith("own-")).toBeTrue();
    expect(onAdd).toEqual([]);
    saysApp(await lastErrorOf(id), APP_ADDRESS_INSIDE);

    const onRefresh = await resolving(["169.254.169.254"], () =>
      asA(() => store.refreshTools(id, personA)),
    );
    expect(onRefresh).toEqual([]);
    saysApp(await lastErrorOf(id), APP_ADDRESS_INSIDE);

    const ref = await callable(id);
    let said = "";
    const onCall = await resolving(["127.0.0.1"], async () => {
      said = await call(ref);
    });
    expect(onCall).toEqual([]);
    saysApp(said, APP_ADDRESS_INSIDE);

    // 解析到公网时照常去问：挡住的是地址，不是这个应用。
    const onPublic = await resolving([PUBLIC], () =>
      asA(() => store.refreshTools(id, personA)),
    );
    expect(onPublic.length).toBeGreaterThan(0);
    const callOnPublic = await resolving([PUBLIC], () => call(ref));
    expect(callOnPublic.length).toBeGreaterThan(0);
  });

  test("an older catalogue row stamped with a person, not an own row, dials as it always did", async () => {
    /*
     * 团队印记出现之前（G01-E P10），管理员加的目录行印的是管理员本人的租户，个人版上也一样。它不是谁的
     * `own-` 行，所以照旧直连目录写死的主机，不走外发检查（个人版不变）。判断按「是不是本人行」，不按印记。
     */
    const id = `${suite}-legacy-docs`;
    await asPlatform(() =>
      database.insert(mcpServers).values({
        id,
        tenantId: personA,
        catalogueKey: "cloudflare-docs",
        title: "Cloudflare docs",
        vendor: "Cloudflare",
        url: "https://docs.mcp.cloudflare.com/mcp",
        provenance: "catalogue",
      }),
    );
    const sent = await resolving(["10.0.0.5"], () =>
      asA(() => store.refreshTools(id, personA)),
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(await lastErrorOf(id)).not.toBe(APP_ADDRESS_INSIDE);
  });

  describe("OAuth token exchange for an own row goes through the guard", () => {
    const TOKEN_URL = "https://mcp.notion.com/token";
    const REGISTRATION_URL = "https://mcp.notion.com/register";
    let notion = "";

    /** A 登录着的插件接口，带上连接流程要的配置。 */
    const routes = new Hono().route(
      "/api/plugins",
      createPluginRoutes(
        store,
        (async (context, next) => {
          context.set("actor", {
            id: personA,
            email: by,
            role: "user",
          } as never);
          await runAsTenant(personA, () => next());
        }) as MiddlewareHandler<{ Variables: AppVariables }>,
        async () => true,
        {
          publicUrl: "https://xiongbao.example",
          appUrl: "https://app.example",
          encryptionKey: ENCRYPTION_KEY,
          personHasAccess: async () => true,
        },
      ),
    );

    /** 厂商同意之后把人送回来的那一跳；答 `Location`。 */
    const comeBack = async () => {
      const state = await sealConnectState(
        { userId: personA, serverId: notion, verifier: "v".repeat(43) },
        ENCRYPTION_KEY,
      );
      const response = await routes.request(
        `/api/plugins/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`,
      );
      return response.headers.get("location") ?? "";
    };

    /** A 在自己的 Notion 上存一份刷新令牌，不经回调：让每条测试自己备好要用的连接。 */
    const connected = () =>
      asA(() =>
        store.recordConnection({
          serverId: notion,
          userId: personA,
          refreshToken: `rt-${suite}`,
          scope: "read",
        }),
      );

    /** 挡住时写给运维的那一行日志：哪个端点、被外发检查挡住。答记下的类型。 */
    const loggedRefusals = async (work: () => Promise<unknown>) => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        await work();
        return logged.mock.calls.map((args) => {
          const line = JSON.parse(String(args[0])) as {
            type: string;
            error: string;
          };
          expect(line.error).toContain("OutboundRefusedError");
          return line.type;
        });
      } finally {
        logged.mockRestore();
      }
    };

    beforeAll(async () => {
      notion = (await asA(() => store.addServer({ key: "notion", by }))).id;
      expect(notion.startsWith("own-")).toBeTrue();
      answer = (url) =>
        url === TOKEN_URL
          ? Response.json({ refresh_token: "rt-1", access_token: "at-1" })
          : new Response("{}", { status: 500 });
    });
    afterAll(() => {
      answer = () => new Response("{}", { status: 500 });
    });

    test("self-registration of the login method", async () => {
      // 第一次连接时自助注册：连接接口答 409 和说应用的那句话，注册端点一次都没被问。
      let response: Response | undefined;
      const sent = await resolving(["10.0.0.5"], async () => {
        response = await routes.request(
          `/api/plugins/servers/${notion}/connect`,
          { method: "POST" },
        );
      });
      expect(sent).toEqual([]);
      expect(response?.status).toBe(409);
      const body = (await response?.json()) as { error: string };
      saysApp(body.error, APP_ADDRESS_INSIDE);

      // 对照：解析到公网时注册请求确实会出去（替身答 500，所以没注册成）。
      const onPublic = await resolving([PUBLIC], () =>
        asA(() => store.ensureOAuthClient(notion, by)),
      );
      expect(onPublic).toEqual([REGISTRATION_URL]);
    });

    test("the authorization code redeemed at the callback", async () => {
      await asA(() =>
        store.registerOAuthClient({
          serverId: notion,
          client: { clientId: `${suite}-client`, clientSecret: "" },
          by,
        }),
      );
      // 回调本来就只把人送回设置页、不带原因：挡住时和厂商不答一样是「没连上」，原话只进运维日志。
      let location = "";
      let sent: string[] = [];
      const logged = await loggedRefusals(async () => {
        sent = await resolving(["127.0.0.1"], async () => {
          location = await comeBack();
        });
      });
      expect(sent).toEqual([]);
      expect(logged).toEqual(["oauth-token-endpoint-unreachable"]);
      expect(location).toContain("connected=failed");

      // 解析到公网时照常换得令牌：挡住的是地址。
      const onPublic = await resolving([PUBLIC], async () => {
        location = await comeBack();
      });
      expect(onPublic).toContain(TOKEN_URL);
      expect(location).not.toContain("connected=failed");
    });

    test("the refresh token traded for an access token", async () => {
      // 刷新时先拿 A 的刷新令牌换一个访问令牌。
      await connected();
      const sent = await resolving(["169.254.169.254"], () =>
        asA(() => store.refreshTools(notion, personA)),
      );
      expect(sent).toEqual([]);
      saysApp(await lastErrorOf(notion), APP_ADDRESS_INSIDE);

      // 对照：解析到公网时换令牌的请求确实会出去。
      const onPublic = await resolving([PUBLIC], () =>
        asA(() => store.refreshTools(notion, personA)),
      );
      expect(onPublic[0]).toBe(TOKEN_URL);
    });

    test("re-registering after the vendor evicted the login method", async () => {
      /*
       * 厂商说不认识这个登录方式了（`invalid_client`），本人的行由本人的调用重新注册一次。换令牌那一步由
       * 替身答 `invalid_client`：两个端点在同一台主机上，解析到内网时真的换令牌请求先就被挡住，走不到注册。
       */
      const evicting = createPluginStore({
        database,
        auditStore: createAuditStore(database),
        credentials: createCredentialStore(database),
        encryptionKey: ENCRYPTION_KEY,
        policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
        outboundLookup: async () =>
          resolvesTo.map((address) => ({ address, family: 4 })),
        redirectUri: "https://xiongbao.example/api/plugins/oauth/callback",
        exchangeRefreshToken: async () => {
          throw new TokenRefusedError(
            "The vendor would not renew this access (401). (invalid_client)",
            INVALID_CLIENT,
          );
        },
      });
      await connected();
      // 登录方式存下已经超过重新注册的冷却时间，否则不会再注册。
      await asPlatform(async () => {
        const [row] = await database
          .select({ credentialId: mcpServers.credentialId })
          .from(mcpServers)
          .where(eq(mcpServers.id, notion));
        if (!row?.credentialId) throw new Error("no login method stored");
        await database
          .update(credentials)
          .set({ createdAt: new Date(Date.now() - 60 * 60 * 1000) })
          .where(eq(credentials.id, row.credentialId));
      });

      const sent = await resolving(["10.0.0.5"], () =>
        asA(() => evicting.refreshTools(notion, personA)),
      );
      expect(sent).toEqual([]);
      saysApp(await lastErrorOf(notion), APP_ADDRESS_INSIDE);

      // 对照：解析到公网时重新注册的请求确实会出去（替身答 500，所以没注册成）。
      const onPublic = await resolving([PUBLIC], () =>
        asA(() => evicting.refreshTools(notion, personA)),
      );
      expect(onPublic).toEqual([REGISTRATION_URL]);
    });
  });
});
