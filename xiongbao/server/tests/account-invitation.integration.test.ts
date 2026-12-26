import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import { createInvitationStore, SHELL_INVITER } from "../src/auth/invitations";
import { setRole } from "../src/auth/roles";
import type { DeploymentConfig, SignUpMode } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  auditEvents,
  legalAcceptances,
  phoneTasks,
  revokedAccess,
  signupInvitations,
  userRoles,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import { configureConsentGate } from "../src/legal/gate";
import { createPeopleStore } from "../src/people/store";
import { createPhoneMcpRoutes } from "../src/phone-tasks/mcp-routes";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import { createPhoneTaskStore } from "../src/phone-tasks/store";
import { createQuotaService } from "../src/quota/limits";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { createAccountClient } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import {
  createInviteeLookup,
  UNINVITED_MESSAGE,
} from "../src/xiongbao-account/invitee";
import { createAccountRoutes } from "../src/xiongbao-account/routes";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * 只许邀请时的熊宝账号，对着真数据库和假的 AIGC：没受邀的不开户，受邀的核对编号才进得来，早就在的照常用；
 * 从手机来的也一样，而且没同意协议就派不了任务。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const APP = "https://work.example";
const SERVICE_KEY = "s".repeat(40);
const PHONE_KEY = "p".repeat(40);
const suite = randomUUID().slice(0, 8);

const aigc = {
  down: false,
  accounts: new Map<string, { userName: string; disabled: boolean }>(),
  tickets: new Map<string, string>(),
};
const newAccount = (userName = "小王") => {
  const id = randomUUID();
  aigc.accounts.set(id, { userName, disabled: false });
  return id;
};
const client = createAccountClient({
  url: "https://aigc.example",
  serviceKey: SERVICE_KEY,
  fetch: async (url: string, init: RequestInit) => {
    if (aigc.down) throw new Error("connect refused");
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    const exchange = url.endsWith("/exchange");
    const id = exchange
      ? aigc.tickets.get(body.ticket ?? "")
      : (body.userId ?? "");
    const account = aigc.accounts.get(id ?? "");
    if (!account) return Response.json({}, { status: exchange ? 401 : 404 });
    return Response.json({ data: { id, ...account } });
  },
});

const people = createPeopleStore(database, []);
/** 同一个库，按登记方式配的一套登录：网页入口和认人的服务。 */
function site(signUp: SignUpMode) {
  const auth = createAuth(
    {
      auth: {
        baseUrl: APP,
        secret: "x".repeat(40),
        trustedOrigins: [APP],
        signUp,
        initialAdminEmails: [],
        allowedEmailDomains: [],
      },
      xiongbaoAccount: { only: false },
      keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as DeploymentConfig,
    database,
    (email) => people.isRevoked(email),
    auditStore,
  );
  const sessions = createAccountSessions(auth);
  const service = createAccountService({
    database,
    client,
    createUser: sessions.createUser,
    auditStore,
  });
  const routes = createAccountRoutes({
    service,
    openSession: sessions.openSession,
    loginUrl: "https://aigc.example/?open=employee",
    appUrl: APP,
  });
  /** 用这个熊宝账号走完一次登录：落到哪一页，留下哪些 cookie。 */
  const enter = async (accountId: string) => {
    const started = await routes.request("/start");
    const state = new URL(
      started.headers.get("location") ?? "",
    ).searchParams.get("state");
    const ticket = randomUUID().replaceAll("-", "").repeat(2);
    aigc.tickets.set(ticket, accountId);
    const back = await routes.request(
      `/enter?aigc_ticket=${ticket}&redirect=/&state=${state}`,
      {
        headers: {
          cookie: started.headers
            .getSetCookie()
            .map((each) => each.split(";")[0])
            .join("; "),
        },
      },
    );
    return {
      at: (back.headers.get("location") ?? "").replace(APP, ""),
      cookies: back.headers.getSetCookie(),
    };
  };
  return { service, enter };
}
const invited = site("invite");
const open = site("open");

const invitationStore = createInvitationStore(database);
const invite = async (accountId: string, invitedBy = SHELL_INVITER) => {
  const made = await asPlatform(() =>
    invitationStore.create({
      email: accountEmail(accountId),
      name: "小王",
      role: "user",
      invitedBy,
    }),
  );
  if (!made.ok) throw new Error(`not invited: ${made.reason}`);
  return made.invitation;
};
const personOf = async (accountId: string) =>
  asPlatform(async () => {
    const [row] = await database
      .select({ id: users.id, role: userRoles.role })
      .from(users)
      .leftJoin(userRoles, eq(userRoles.userId, users.id))
      .where(eq(users.email, accountEmail(accountId)));
    return row;
  });

const store = createPhoneTaskStore({
  database,
  quota: createQuotaService(database),
  config: {
    perDay: new Map([["default", 50]]),
    maxActive: 20,
    retentionDays: 7,
  },
});
let turns = 0;
const runner = createPhoneTaskRunner({
  store,
  queue: createWorkQueue(database),
  owner: `test-${suite}`,
  runTurn: async () => {
    turns += 1;
    return { replyText: "好了" };
  },
  webTools: async () => [],
  isRevoked: (id) => isAccessRevoked(database, id),
  config: { enabled: true, timeoutMs: 5_000, webCalls: 2 },
  beatMs: 20,
});
const VERSION = `v-${suite}`;
const consent = createLegalConsent(database, {
  version: VERSION,
  contentDigest: "d".repeat(64),
});
const SHOWN = {
  version: VERSION,
  termsUrl: `${APP}/legal/terms`,
  privacyUrl: `${APP}/legal/privacy`,
};
const phoneDeps = {
  key: PHONE_KEY,
  enabled: true,
  accounts: invited.service,
  store,
  runner,
};
const phone = createPhoneMcpRoutes({
  ...phoneDeps,
  legal: { ...consent, ...SHOWN },
});
const phoneCall = (accountId: string) =>
  phone.request("http://phone.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${PHONE_KEY}`,
      "x-xiongbao-user-id": accountId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const clients: Client[] = [];
async function phoneFor(accountId: string, routes = phone) {
  const mcp = new Client({ name: "phone-server", version: "1" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL("http://phone.test/"), {
      requestInit: {
        headers: {
          authorization: `Bearer ${PHONE_KEY}`,
          "x-xiongbao-user-id": accountId,
        },
      },
      fetch: async (url, init) => routes.request(String(url), init),
    }),
  );
  clients.push(mcp);
  return async (
    name: string,
    args: Record<string, unknown> = {},
    // biome-ignore lint/suspicious/noExplicitAny: 测试里直接读各工具的答复
  ): Promise<{ refused: boolean; [key: string]: any }> => {
    const answer = await mcp.callTool({ name, arguments: args });
    return {
      refused: answer.isError === true,
      ...(answer.structuredContent as object),
    };
  };
}
const task = () => ({
  requestId: randomUUID(),
  kind: "research",
  request: "查一下明天北京的天气",
});

let releaseRoleWriter: (() => Promise<void>) | undefined;
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
});
afterEach(() => {
  aigc.down = false;
  configureConsentGate(undefined);
});
afterAll(async () => {
  await runner.idle();
  for (const mcp of clients) await mcp.close();
  await asPlatform(async () => {
    for (const id of aigc.accounts.keys()) {
      const email = accountEmail(id);
      await database.delete(users).where(eq(users.email, email));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, email));
    }
    await database.delete(users).where(eq(users.id, `boss-${suite}`));
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

test("没受到邀请的熊宝账号：不开户，登录页拿得到他自己的编号", async () => {
  const id = newAccount();
  const back = await invited.enter(id);
  expect(back.at).toBe("/sign?account=uninvited");
  const shown = back.cookies.find((each) =>
    each.startsWith("xiongbao_account_uninvited="),
  );
  expect(shown).toStartWith(`xiongbao_account_uninvited=${id};`);
  expect(shown).toContain("Path=/sign");
  expect(shown).not.toContain("HttpOnly");
  expect(back.cookies.some((each) => /session_token/.test(each))).toBe(false);
  expect(await personOf(id)).toBeUndefined();
});

test("邀请只放编号对得上的那一个账号进来，只用一次，不会是管理员", async () => {
  const id = newAccount();
  const invitation = await invite(id);
  expect(invitation.account).toEqual({ id, name: "小王" });

  const someoneElse = newAccount("小王");
  expect((await invited.enter(someoneElse)).at).toBe("/sign?account=uninvited");
  expect(await personOf(someoneElse)).toBeUndefined();

  expect((await invited.enter(id)).at).toBe("/");
  const person = await personOf(id);
  expect(person?.role).toBe("user");
  const [used] = await asPlatform(() =>
    database
      .select()
      .from(signupInvitations)
      .where(eq(signupInvitations.id, invitation.id)),
  );
  expect(used?.acceptedUserId).toBe(person?.id ?? "");
  // 以后照常登录，不再需要邀请。
  expect((await invited.enter(id)).at).toBe("/");
});

test("撤回的、过期的邀请不算数", async () => {
  const withdrawn = newAccount();
  const { id } = await invite(withdrawn);
  await asPlatform(() => invitationStore.revoke(id));
  const late = newAccount();
  const { id: lateId } = await invite(late);
  await asPlatform(() =>
    database
      .update(signupInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(signupInvitations.id, lateId)),
  );
  for (const accountId of [withdrawn, late]) {
    expect((await invited.enter(accountId)).at).toBe("/sign?account=uninvited");
    expect(await personOf(accountId)).toBeUndefined();
  }
});

test("发邀请的管理员被移除或不再是管理员以后，他发出的邀请不算数", async () => {
  const boss = `boss-${suite}`;
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id: boss, name: "Boss", email: `${boss}@acme.test` });
    await setRole(database, boss, "admin");
  });
  const id = newAccount();
  const invitation = await invite(id, boss);
  const listed = async () =>
    (await asPlatform(() => invitationStore.listOpen())).some(
      (each) => each.id === invitation.id,
    );
  expect(await listed()).toBe(true);

  await asPlatform(() => setRole(database, boss, "user"));
  expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
  await asPlatform(() => setRole(database, boss, "admin"));
  await asPlatform(() => people.revoke(boss, "another-admin"));
  expect(await listed()).toBe(false);
  expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
  expect(await personOf(id)).toBeUndefined();

  await asPlatform(() => people.restore(boss));
  expect((await invited.enter(id)).at).toBe("/");
});

test("关上公开注册以前就来过的熊宝账号照常登录、照常派任务", async () => {
  const id = newAccount();
  expect((await open.enter(id)).at).toBe("/");
  const before = await personOf(id);
  expect((await invited.enter(id)).at).toBe("/");
  expect((await personOf(id))?.id).toBe(before?.id ?? "");
  expect((await phoneCall(id)).status).toBe(200);
});

test("从手机来的一样：没受邀答不用重试的 403，反复问只记一条；受邀的开户", async () => {
  const id = newAccount();
  for (let i = 0; i < 4; i += 1) {
    const refused = await phoneCall(id);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: { code: "invitation_required", message: UNINVITED_MESSAGE },
    });
  }
  expect(await personOf(id)).toBeUndefined();
  const rows = await asPlatform(() =>
    database
      .select({ payload: auditEvents.payload })
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "session.refused")),
  );
  expect(
    rows.filter(
      ({ payload }) =>
        (payload as { email?: string }).email === accountEmail(id),
    ),
  ).toHaveLength(1);

  await invite(id);
  expect((await phoneCall(id)).status).toBe(200);
  expect((await personOf(id))?.role).toBe("user");
});

test("按编号邀请前先问清楚是谁，不能邀请的说明原因", async () => {
  const lookup = createInviteeLookup({ database, client });
  const id = newAccount("小李");
  expect(await lookup(` ${id.toUpperCase()} `)).toEqual({
    ok: true,
    accountId: id,
    name: "小李",
  });
  const status = async (given: string) => {
    const found = await lookup(given);
    return found.ok ? 200 : found.status;
  };
  expect(await status("小李")).toBe(400);
  expect(await status(randomUUID())).toBe(404);
  const closed = newAccount();
  aigc.accounts.set(closed, { userName: "停用的", disabled: true });
  expect(await status(closed)).toBe(409);
  const member = newAccount();
  await open.enter(member);
  expect(await lookup(member)).toMatchObject({
    status: 409,
    message: expect.stringContaining("已经是成员"),
  });
  const userId = (await personOf(member))?.id ?? "";
  await asPlatform(() => people.revoke(userId, "admin"));
  expect(await lookup(member)).toMatchObject({
    status: 409,
    message: expect.stringContaining("已经停用"),
  });
  aigc.down = true;
  expect(await status(id)).toBe(503);
});

test("手机上没同意协议：派不了任务，也不算次数；本人同意看到的那一版以后就能派", async () => {
  configureConsentGate(consent);
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id);
  const quota = await call("getQuota");
  expect(quota.consent).toEqual(SHOWN);

  const refused = await call("createTask", task());
  expect(refused).toMatchObject({
    refused: true,
    error: { code: "consent_required", consent: SHOWN },
  });
  expect((await call("getQuota")).today.used).toBe(0);
  expect((await call("listTasks")).tasks).toEqual([]);

  expect(await call("acceptTerms", { version: "old" })).toMatchObject({
    refused: true,
    error: { code: "consent_outdated", consent: SHOWN },
  });
  expect((await call("getQuota")).consent).toEqual(SHOWN);

  expect(await call("acceptTerms", { version: VERSION })).toMatchObject({
    refused: false,
    accepted: true,
    version: VERSION,
  });
  expect((await call("getQuota")).consent).toBeNull();
  const created = await call("createTask", task());
  expect(created).toMatchObject({ refused: false, status: "queued" });

  const userId = (await personOf(id))?.id ?? "";
  const [kept] = await runAsTenant(userId, () =>
    database
      .select()
      .from(legalAcceptances)
      .where(eq(legalAcceptances.tenantId, userId)),
  );
  expect(kept).toMatchObject({ version: VERSION, acceptedVia: "phone" });
});

test("排着队时协议换了版本：任务不开工、不花钱，写明还没有同意", async () => {
  const id = newAccount();
  await invite(id);
  const paused = { ...runner, kick: async () => {} };
  const call = await phoneFor(
    id,
    createPhoneMcpRoutes({ ...phoneDeps, runner: paused }),
  );
  const { taskId } = await call("createTask", task());
  configureConsentGate(consent);
  turns = 0;
  await runner.kick((await personOf(id))?.id ?? "", taskId);
  await runner.idle();
  expect(await call("getTask", { taskId })).toMatchObject({
    status: "failed",
    error: { code: "consent_required" },
  });
  expect(turns).toBe(0);
});

test("没有公布协议的部署：不用同意，也没有可同意的", async () => {
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id, createPhoneMcpRoutes(phoneDeps));
  expect((await call("getQuota")).consent).toBeNull();
  expect(await call("acceptTerms", { version: VERSION })).toMatchObject({
    refused: true,
    error: { code: "consent_not_needed" },
  });
  expect((await call("createTask", task())).refused).toBe(false);
  const link = await asPlatform(() =>
    database
      .select({ tasks: phoneTasks.id })
      .from(phoneTasks)
      .innerJoin(
        xiongbaoAccountLinks,
        and(
          eq(xiongbaoAccountLinks.userId, phoneTasks.ownerUserId),
          eq(xiongbaoAccountLinks.accountId, id),
        ),
      ),
  );
  expect(link).toHaveLength(1);
});
