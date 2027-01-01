/**
 * 组合验证：停用或断开以前发出去的两样东西，恢复以后不能接着用。只给组合验证分支用，不合并。
 *
 * - 停在厂商同意页上的「连接应用」：停用以后又恢复，本人没有重新登录，再点同意也接不上。
 * - 在别处运行的员工拿着那一轮的凭证回来叫工具：停用期间、恢复以后，以及只断开熊宝账号以后，都叫不动。
 *
 * 走的是真的 `createApp`，接线和 `index.ts` 一样；只有厂商是假的。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import {
  mintRunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import { createAgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createRunSigner } from "../src/agents/run-signing";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import { reconcileDirectoryState } from "../src/auth/scim";
import { loadConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  mcpServers,
  mcpTools,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { createPeopleStore } from "../src/people/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { sealConnectState } from "../src/plugins/oauth";
import { createPluginStore } from "../src/plugins/store";
import { accessHeldSince } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  configureSignIn,
  noteRunEndsWithAccount,
} from "../src/xiongbao-account/sign-in";
import { seedAdministrator } from "./support/admin-request";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { testEnvironment } from "./support/environment";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const profiles = createAgentProfileStore(
  database,
  new URL("https://managed.example.test/ag-ui"),
);
const suite = `left-${randomUUID().slice(0, 8)}`;
const owner: AgentActor = { id: `${suite}-owner`, role: "admin" };
const server = `${suite}-server`;
const madeBots: string[] = [];

const connected: string[] = [];
const realPlugins = createPluginStore({
  database,
  auditStore,
  credentials: { readSecret: async () => null } as never,
  encryptionKey: KEY,
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async () => ({ text: "第 42 行", isError: false }),
});
/** 真的应用库，只把「向厂商换令牌、记下连接」换成记一笔。 */
const plugins = new Proxy(realPlugins, {
  get: (target, name) =>
    ({
      serverAddress: async () => undefined,
      oauthClientFor: async () => ({ clientId: "dyn-1", clientSecret: "" }),
      oauthOutboundFor: async () => ({}),
      recordConnection: async ({ userId }: { userId: string }) => {
        connected.push(userId);
      },
      discoverToolsOnConnect: async () => null,
    })[name as string] ?? Reflect.get(target, name),
});
const nothing = (times: number) => Array.from({ length: times }) as never[];
const newApp = () =>
  createApp(
    loadConfig(testEnvironment({ KEY_ENCRYPTION_KEY: KEY })),
    {
      handler: () => new Response(null, { status: 204 }),
      api: { getSession: async () => null },
    } as never,
    ...nothing(7),
    profiles as never,
    ...nothing(2),
    auditStore as never,
    undefined,
    plugins as never,
    ...nothing(2),
    createPeopleStore(database, []) as never,
    ...nothing(15),
    {
      accessHeldSince: (personId: string, at: number) =>
        accessHeldSince(database, personId, at),
    } as never,
  );
const app = newApp();
/** 另一个服务进程，或者重启以后的：这一轮它没经手过，自己内存里什么都没记。 */
const elsewhere = newApp();

let releaseAdmins: (() => Promise<void>) | undefined;
beforeAll(async () => {
  releaseAdmins = await seedAdministrator(database, owner.id);
  await asPlatform(async () => {
    await database.insert(mcpServers).values({
      id: server,
      tenantId: TEAM_TENANT,
      title: "账本",
      vendor: "Test",
      url: "https://mcp.example.invalid/ledger",
      provenance: "custom",
    });
    await database.insert(mcpTools).values({
      serverId: server,
      tenantId: TEAM_TENANT,
      name: "lookup",
      description: "查一行账。",
      effect: "read",
    });
  });
});
afterAll(async () => {
  configureSignIn({});
  await asPlatform(async () => {
    if (madeBots.length > 0) {
      await database
        .delete(agentProfiles)
        .where(inArray(agentProfiles.agentId, madeBots));
      await database.delete(agents).where(inArray(agents.id, madeBots));
    }
    await database.delete(mcpServers).where(eq(mcpServers.id, server));
    await database.delete(users).where(eq(users.id, owner.id));
  });
  await releaseAdmins?.();
  await database.$client.close();
});

/** 本人在厂商那边点了同意，浏览器带着当初的 `state` 回来。连上了答 true。 */
async function consentLands(state: string): Promise<boolean> {
  const before = connected.length;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({
      refresh_token: "rt-1",
      scope: "read",
    })) as unknown as typeof fetch;
  try {
    const answer = await app.request(
      `http://xiongbao.local/api/plugins/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`,
    );
    expect(answer.status).toBe(302);
  } finally {
    globalThis.fetch = realFetch;
  }
  return connected.length > before;
}
const halfWay = () =>
  sealConnectState(
    {
      userId: owner.id,
      serverId: "notion",
      verifier: "v".repeat(43),
      returnTo: "settings",
    },
    KEY,
  );

test("停用前走到一半的「连接应用」，停用期间和恢复以后都接不上；恢复以后重新开始的照常", async () => {
  expect(await consentLands(await halfWay())).toBe(true);
  const state = await halfWay();
  await suspendTenant(database, owner.id, { id: "boss" });
  const during = await consentLands(state);
  await restoreTenant(database, owner.id);
  const after = await consentLands(state);
  expect({ during, after }).toEqual({ during: false, after: false });
  await Bun.sleep(5);
  expect(await consentLands(await halfWay())).toBe(true);
});

async function hire() {
  const { id } = await runAsTenant(owner.id, () =>
    profiles.create(owner, {
      name: "账房",
      title: "财务",
      roleDescription: "查账。",
      visibility: "private",
    }),
  );
  madeBots.push(id);
  return runAsTenant(owner.id, async () => {
    await realPlugins.grant("mcp", `${server}/lookup`, id, owner.id);
    return { id, token: await profiles.issueCallbackToken(owner, id) };
  });
}
/** 叫得动答 200，叫不动答拒绝的状态。 */
async function useTool(
  token: string,
  run: string,
  at: Pick<typeof app, "request"> = app,
): Promise<number> {
  const answer = await at.request(
    "http://xiongbao.local/api/agent-tools/call",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-xiongbao-agent-token": token,
      },
      body: JSON.stringify({ name: `mcp__${server}__lookup`, args: {}, run }),
    },
  );
  const body = (await answer.json()) as { isError?: boolean };
  return answer.status === 200 && body.isError !== false ? 0 : answer.status;
}

const people = createPeopleStore(database, []);
const directory = (active: boolean) =>
  asPlatform(() =>
    reconcileDirectoryState(
      { database, initialAdminEmails: [] },
      { userId: owner.id, active },
    ),
  );
for (const [who, stop, back] of [
  [
    "管理员在运营后台停用",
    () => suspendTenant(database, owner.id, { id: "boss" }),
    () => restoreTenant(database, owner.id),
  ],
  [
    "管理员在成员页移除",
    () => asPlatform(() => people.revoke(owner.id, "boss")),
    () => asPlatform(() => people.restore(owner.id)),
  ],
  ["公司目录停用", () => directory(false), () => directory(true)],
] as [string, () => Promise<unknown>, () => Promise<unknown>][])
  test(`${who}：以前那一轮的凭证，停用期间和恢复以后，在哪个服务进程都叫不动工具`, async () => {
    const { id, token } = await hire();
    const mint = (runId: string) =>
      mintRunAssertion({ botId: id, actorId: owner.id, runId }, KEY);
    const run = mint(`${suite}-old`);
    const both = async (assertion: string) => [
      await useTool(token, assertion),
      await useTool(token, assertion, elsewhere),
    ];
    expect(await both(run)).toEqual([200, 200]);
    await stop();
    const during = await both(run);
    await back();
    const after = await both(run);
    expect({ during, after }).toEqual({
      during: [401, 401],
      after: [401, 401],
    });
    await Bun.sleep(5);
    expect(await both(mint(`${suite}-new`))).toEqual([200, 200]);
  });

test("只断开熊宝账号时停下的那一轮，凭证在哪个服务进程都叫不动工具，账号恢复以后也一样；原来的登录要的照常", async () => {
  const { id, token } = await hire();
  configureSignIn({ database });
  const sign = createRunSigner(KEY)(owner.id);
  const [cut, own] = [`${suite}-cut`, `${suite}-own`];
  // 用熊宝账号要的那一轮：开跑时记下，签在凭证上。
  noteRunEndsWithAccount(cut, owner.id);
  const here = sign(id, cut);
  expect(readRunAssertion(here, KEY)?.endsWithAccount).toBe(cut);
  // 另一个服务进程或者重启以后，手上只有凭证，内存里没有记过这一轮。
  const away = `${suite}-cut-away`;
  const there = mintRunAssertion(
    { botId: id, actorId: owner.id, runId: away, endsWithAccount: away },
    KEY,
  );
  const answers = async () => ({
    断开时该停的: await useTool(token, here),
    换了进程的: await useTool(token, there, elsewhere),
    原来的登录要的: await useTool(token, sign(id, own)),
  });
  const link = (disabled: boolean) =>
    runAsTenant(owner.id, () =>
      database
        .insert(xiongbaoAccountLinks)
        .values({
          tenantId: owner.id,
          userId: owner.id,
          accountId: randomUUID(),
          userName: "熊宝",
          disabled,
        })
        .onConflictDoUpdate({
          target: xiongbaoAccountLinks.userId,
          set: { disabled },
        }),
    );
  await link(false);
  expect(await answers()).toEqual({
    断开时该停的: 200,
    换了进程的: 200,
    原来的登录要的: 200,
  });
  await link(true);
  const stopped = { 断开时该停的: 401, 换了进程的: 401, 原来的登录要的: 200 };
  expect(await answers()).toEqual(stopped);
  await link(false);
  expect(await answers()).toEqual(stopped);
});
