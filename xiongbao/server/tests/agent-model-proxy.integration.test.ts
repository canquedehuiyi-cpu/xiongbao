import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { AGENT_MODEL_ROUTE } from "../src/agents/model-proxy/proxy";
import { AGENT_MODEL_TOKEN_TTL_MS } from "../src/agents/model-proxy/token";
import { createAgentModelService } from "../src/agents/model-proxy/wiring";
import { reconcileDirectoryState } from "../src/auth/scim";
import { createCredentialStore, encryptSecret } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  credentials,
  modelRegistry,
  modelTokenCalls,
  usageCounters,
  users,
  verifications,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import {
  CONSENT_DUE_MESSAGE,
  CONSENT_UNREAD_MESSAGE,
  configureConsentGate,
} from "../src/legal/gate";
import {
  databaseTokenCallSink,
  type ModelTokenCallRow,
} from "../src/models/token-metering";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { billingPeriod, createQuotaService } from "../src/quota/limits";
import { runAsTenant } from "../src/tenant/context";
import type { AccountClient } from "../src/xiongbao-account/client";
import { createAccountService } from "../src/xiongbao-account/service";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 外部员工的模型代理，数据库这一侧是真的：员工和它的模型绑定、凭据库里的真实 key、`acp.open` 签发的令牌、
 * 用量真的写进 model_token_calls、额度读的是真实的套餐和计数、员工删除后令牌作废。上游是假的（注入 fetch）。
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const credentialStore = createCredentialStore(database);
const marker = randomUUID().replaceAll("-", "").slice(0, 10);
const tenantA = `amp-${marker}-a`;
const tenantB = `amp-${marker}-b`;
const LIVE_KEY = `sk-live-${marker}`;
const BASE = "https://xiongbao.test/api/agent-model";
const THREAD = `thread-${marker}`;

type Seen = { url: string; headers: Headers; body: Record<string, unknown> };
const seen: Seen[] = [];
const written: Promise<void>[] = [];
const databaseSink = databaseTokenCallSink(database);
const sink = async (row: ModelTokenCallRow) => {
  const write = databaseSink(row);
  written.push(write);
  await write;
};

const service = createAgentModelService({
  database,
  credentials: credentialStore,
  encryptionKey,
  sink,
  quota: createQuotaService(database),
  outbound: {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    viaProxy: () => false,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return Response.json({
        id: "r1",
        usage: { input_tokens: 21, output_tokens: 9, total_tokens: 30 },
      });
    }) as typeof fetch,
  },
  config: { enabled: true, baseUrl: BASE, perMinute: undefined },
  environment: {},
});

async function person(id: string) {
  await runAsTenant(id, () =>
    database
      .insert(users)
      .values({ id, email: `${id}@example.test`, name: "Proxy Test" }),
  );
}

/** A model in the person's library with a live key in the vault. */
async function connect(tenant: string, provider: string, modelName: string) {
  return runAsTenant(tenant, async () => {
    const credential = await credentialStore.create({
      kind: "model",
      provider,
      keyId: `${tenant}-${modelName}`,
      encryptedValue: await encryptSecret(encryptionKey, LIVE_KEY),
      metadata: {},
    });
    const [row] = await database
      .insert(modelRegistry)
      .values({ provider, modelName, credentialId: credential.id })
      .returning({ id: modelRegistry.id });
    return { modelRef: row?.id as string, credentialId: credential.id };
  });
}

async function employee(
  tenant: string,
  name: string,
  options: { modelRef?: string | null; type?: "device_acp" | "built_in" } = {},
) {
  const id = `amp-${marker}-${name}`;
  const type = options.type ?? "device_acp";
  await runAsTenant(tenant, async () => {
    await database.insert(agents).values({
      id,
      name: id,
      type,
      configuration:
        type === "device_acp"
          ? {
              deviceId: `laptop-${marker}`,
              harness: "codex",
              workdirRef: `fld_${marker}`,
              permissions: {},
            }
          : { systemPrompt: "test" },
    });
    await database.insert(agentProfiles).values({
      agentId: id,
      ownerUserId: tenant,
      title: id,
      roleDescription: "模型代理测试员工",
      avatarSeed: marker,
      visibility: "private",
      modelRef: options.modelRef ?? null,
    });
  });
  return id;
}

async function call(
  claims: { tenantId: string; agentId: string },
  wire: "responses" | "messages" = "responses",
) {
  const { token } = service.tokens.issue({ ...claims, threadId: THREAD });
  return service.proxy.forward(
    new Request(`http://xiongbao.test${AGENT_MODEL_ROUTE}/v1/${wire}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "whatever", input: "hi" }),
    }),
    wire,
  );
}

const callsOf = (tenant: string, agentId: string) =>
  runAsTenant(tenant, () =>
    database
      .select()
      .from(modelTokenCalls)
      .where(eq(modelTokenCalls.agentId, agentId)),
  );

const ids = { codex: "", bare: "", builtIn: "", foreign: "" };
let library = { modelRef: "", credentialId: "" };

afterAll(async () => {
  for (const tenant of [tenantA, tenantB]) {
    await runAsTenant(tenant, async () => {
      await database
        .delete(modelTokenCalls)
        .where(eq(modelTokenCalls.tenantId, tenant));
      await database
        .delete(usageCounters)
        .where(eq(usageCounters.tenantId, tenant));
    });
  }
  await runAsTenant("platform", async () => {
    const mine = Object.values(ids).filter(Boolean);
    if (mine.length) {
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, mine));
      await database.delete(agents).where(inArray(agents.id, mine));
    }
    await database
      .delete(modelRegistry)
      .where(inArray(modelRegistry.tenantId, [tenantA, tenantB]));
    await database
      .delete(credentials)
      .where(inArray(credentials.tenantId, [tenantA, tenantB]));
    await database
      .delete(verifications)
      .where(like(verifications.id, `%${tenantA}`));
    await database.delete(users).where(inArray(users.id, [tenantA, tenantB]));
  });
  await database.$client.end();
});

describe("the model proxy against the real tables", () => {
  test("setup", async () => {
    await person(tenantA);
    await person(tenantB);
    library = await connect(tenantA, "deepseek", "deepseek-chat");
    ids.codex = await employee(tenantA, "codex", {
      modelRef: library.modelRef,
    });
    ids.bare = await employee(tenantA, "bare");
    ids.builtIn = await employee(tenantA, "builtin", {
      type: "built_in",
      modelRef: library.modelRef,
    });
    ids.foreign = await employee(tenantB, "foreign");
    expect(ids.codex).not.toBe("");
  });

  test("acp.open hands an employee with a model a pass that is bound to it; one without gets none", async () => {
    const block = await service.access.issue({
      tenantId: tenantA,
      agentId: ids.codex,
      threadId: THREAD,
      harness: "codex",
    });
    expect(block).toMatchObject({
      baseUrl: BASE,
      model: "deepseek-chat",
      wire: "responses",
    });
    expect(service.tokens.verify(block?.token)).toMatchObject({
      tenantId: tenantA,
      agentId: ids.codex,
      threadId: THREAD,
    });
    // What goes to the device is the pass, never the key.
    expect(JSON.stringify(block)).not.toContain(LIVE_KEY);
    expect(
      await service.access.issue({
        tenantId: tenantA,
        agentId: ids.bare,
        threadId: THREAD,
        harness: "codex",
      }),
    ).toBeNull();
  });

  test("a call goes out on the vault's key and the employee's model, and its usage lands in model_token_calls", async () => {
    const response = await call({ tenantId: tenantA, agentId: ids.codex });
    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(written);
    const last = seen.at(-1);
    expect(last?.url).toBe("https://api.deepseek.com/responses");
    expect(last?.headers.get("authorization")).toBe(`Bearer ${LIVE_KEY}`);
    expect(last?.body.model).toBe("deepseek-chat");
    const rows = await callsOf(tenantA, ids.codex);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: tenantA,
      threadId: THREAD,
      provider: "deepseek",
      modelName: "deepseek-chat",
      modelRef: library.modelRef,
      credentialId: library.credentialId,
      outcome: "completed",
      usageStatus: "reported",
      inputTokens: 21,
      outputTokens: 9,
      totalTokens: 30,
    });
    expect(JSON.stringify(rows)).not.toContain(LIVE_KEY);
  });

  test("another tenant's employee, and an employee that is not an external one, are refused", async () => {
    const before = seen.length;
    // Tenant B's pass naming tenant A's employee, and tenant A's naming tenant B's.
    expect((await call({ tenantId: tenantB, agentId: ids.codex })).status).toBe(
      403,
    );
    expect(
      (await call({ tenantId: tenantA, agentId: ids.foreign })).status,
    ).toBe(403);
    // A built-in coworker of the same tenant is bound to a model too, and is still not this door's.
    expect(
      (await call({ tenantId: tenantA, agentId: ids.builtIn })).status,
    ).toBe(403);
    expect(seen.length).toBe(before);
  });

  test("a tenant over its monthly allowance is 429", async () => {
    await runAsTenant(tenantA, () =>
      database.insert(usageCounters).values({
        tenantId: tenantA,
        period: billingPeriod(),
        metric: "tasks",
        value: 51,
      }),
    );
    const before = seen.length;
    const response = await call({ tenantId: tenantA, agentId: ids.codex });
    expect(response.status).toBe(429);
    expect(JSON.stringify(await response.json())).toContain(
      "本月任务额度已用完",
    );
    expect(seen.length).toBe(before);
    await runAsTenant(tenantA, () =>
      database.delete(usageCounters).where(eq(usageCounters.tenantId, tenantA)),
    );
    expect((await call({ tenantId: tenantA, agentId: ids.codex })).status).toBe(
      200,
    );
  });

  test("a hirer who has yet to agree to the terms in force: the pass already out buys no model until they do", async () => {
    const claims = { tenantId: tenantA, agentId: ids.codex };
    const before = seen.length;
    let agreed = false;
    configureConsentGate({
      version: `amp-${marker}`,
      contentDigest: "",
      due: async (id) => id === tenantA && !agreed,
    });
    try {
      for (const wire of ["responses", "messages"] as const) {
        const response = await call(claims, wire);
        expect(response.ok).toBe(false);
        expect(JSON.stringify(await response.json())).toContain(
          CONSENT_DUE_MESSAGE,
        );
      }
      expect(seen.length).toBe(before);

      // Not knowing is not a yes, though an allowance that can't be read lets a call through.
      configureConsentGate({
        version: `amp-${marker}`,
        contentDigest: "",
        due: async () => {
          throw new Error("the database is away");
        },
      });
      const unread = await call(claims);
      expect(unread.ok).toBe(false);
      expect(JSON.stringify(await unread.json())).toContain(
        CONSENT_UNREAD_MESSAGE,
      );
      expect(seen.length).toBe(before);

      configureConsentGate({
        version: `amp-${marker}`,
        contentDigest: "",
        due: async (id) => id === tenantA && !agreed,
      });
      agreed = true;
      expect((await call(claims)).status).toBe(200);
      expect(seen.length).toBe(before + 1);
    } finally {
      configureConsentGate(undefined);
    }
  });

  test("a model whose key was withdrawn is refused with a sentence, not forwarded", async () => {
    await runAsTenant(tenantA, () =>
      database
        .update(credentials)
        .set({ revokedAt: new Date() })
        .where(eq(credentials.id, library.credentialId)),
    );
    const before = seen.length;
    const response = await call({ tenantId: tenantA, agentId: ids.codex });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("还没有可用的模型");
    expect(seen.length).toBe(before);
    await runAsTenant(tenantA, () =>
      database
        .update(credentials)
        .set({ revokedAt: null })
        .where(eq(credentials.id, library.credentialId)),
    );
  });

  /** One call on a pass already in the agent's hands. */
  const askWith = (token: string, wire: "responses" | "messages") =>
    service.proxy.forward(
      new Request(`http://xiongbao.test${AGENT_MODEL_ROUTE}/v1/${wire}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "whatever", input: "hi" }),
      }),
      wire,
    );
  const passOf = () =>
    service.tokens.issue({
      tenantId: tenantA,
      agentId: ids.codex,
      threadId: THREAD,
    }).token;

  /*
   * The three ways a whole account is taken away and given back. The operator's suspension is the
   * temporary one; removing somebody on the People screen, and the directory's deactivation, also
   * retire what they had connected. None of them may leave an old pass working after the return.
   */
  const people = createPeopleStore(database, []);
  const platform = <T>(work: () => Promise<T>) => runAsTenant("platform", work);
  const operator = { id: marker, email: `${marker}@example.test` };
  const directory = (active: boolean) =>
    platform(() =>
      reconcileDirectoryState(
        { database, initialAdminEmails: [] },
        { userId: tenantA, active },
      ),
    );
  const accounts = createAccountService({
    database,
    client: {
      user: async (id: string) => ({ id, userName: "熊宝", disabled: false }),
    } as unknown as AccountClient,
    createUser: async () => tenantA,
  });
  const disabledAccount = async () => {
    configureSignIn({ database, accountOnly: true });
    await runAsTenant(tenantA, () =>
      database.insert(xiongbaoAccountLinks).values({
        tenantId: tenantA,
        userId: tenantA,
        accountId: tenantA,
        userName: "熊宝",
        disabled: true,
        // Before the account is asked about again.
        checkedAt: new Date(Date.now() - 1_000),
      }),
    );
  };
  const routes = [
    {
      name: "an operator's suspension",
      take: () => suspendTenant(database, tenantA, operator),
      give: () => restoreTenant(database, tenantA),
    },
    {
      name: "a removal on the People screen",
      take: () => platform(() => people.revoke(tenantA, marker)),
      give: () => platform(() => people.restore(tenantA)),
    },
    {
      name: "the directory's deactivation",
      take: () => directory(false),
      give: () => directory(true),
    },
    {
      // Where only 熊宝 accounts sign in, the one they bound is their only way in.
      name: "a disabled 熊宝 account, where nothing else signs in,",
      take: disabledAccount,
      give: async () => {
        await accounts.check(tenantA);
        configureSignIn({});
      },
    },
  ];

  test.each(routes)(
    "$name takes the model from an employee at once, and giving access back does not revive its old pass",
    async ({ take, give }) => {
      const old = passOf();
      expect((await askWith(old, "responses")).status).toBe(200);
      const before = seen.length;
      await take();
      try {
        // Whatever is running on their computer keeps its pass for 12 hours, and the word to stop
        // may never have reached it.
        expect((await askWith(old, "responses")).status).toBe(403);
        expect((await askWith(old, "messages")).status).toBe(403);
      } finally {
        await give();
      }
      const refused = await askWith(old, "responses");
      expect(refused.status).toBe(401);
      expect(JSON.stringify(await refused.json())).toContain("停用之前");
      expect((await askWith(old, "messages")).status).toBe(401);
      expect(seen.length).toBe(before);
      // Restored is restored: the pass of the next conversation works.
      await Bun.sleep(2);
      expect((await askWith(passOf(), "responses")).status).toBe(200);
    },
  );

  test("restoring somebody who was never suspended leaves their passes alone", async () => {
    const held = passOf();
    await restoreTenant(database, tenantA);
    await platform(() => people.restore(tenantA));
    expect((await askWith(held, "responses")).status).toBe(200);
  });

  test("the open after a return tells the computer that earlier passes are void", async () => {
    const issue = () =>
      service.access.issue({
        tenantId: tenantA,
        agentId: ids.codex,
        threadId: THREAD,
        harness: "codex",
      });
    await suspendTenant(database, tenantA, operator);
    const from = Date.now();
    await restoreTenant(database, tenantA);
    const model = await issue();
    const voidBy = model?.voidExpiringBy ?? 0;
    expect(voidBy).toBeGreaterThanOrEqual(from + AGENT_MODEL_TOKEN_TTL_MS);
    expect(voidBy).toBeLessThan(model?.expiresAt ?? 0);
  });

  test("deleting the employee takes its pass away at once", async () => {
    const { token } = service.tokens.issue({
      tenantId: tenantA,
      agentId: ids.codex,
      threadId: THREAD,
    });
    const ask = () =>
      service.proxy.forward(
        new Request(`http://xiongbao.test${AGENT_MODEL_ROUTE}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ input: "hi" }),
        }),
        "responses",
      );
    expect((await ask()).status).toBe(200);
    await runAsTenant(tenantA, () =>
      database
        .update(agentProfiles)
        .set({ deletedAt: new Date() })
        .where(eq(agentProfiles.agentId, ids.codex)),
    );
    const before = seen.length;
    expect((await ask()).status).toBe(403);
    expect(seen.length).toBe(before);
  });
});
