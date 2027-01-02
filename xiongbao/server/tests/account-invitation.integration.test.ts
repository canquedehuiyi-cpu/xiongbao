import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq, sql } from "drizzle-orm";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import { createInvitationStore, SHELL_INVITER } from "../src/auth/invitations";
import { setRole } from "../src/auth/roles";
import { reconcileDirectoryState } from "../src/auth/scim";
import type { DeploymentConfig, SignUpMode } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  auditEvents,
  enterpriseSettings,
  legalAcceptances,
  phoneTasks,
  revokedAccess,
  signupInvitations,
  usageCounters,
  userRoles,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createLegalConsent } from "../src/legal/consent";
import {
  configureConsentGate,
  consentDue,
  consentGiven,
} from "../src/legal/gate";
import { createConsentRoutes } from "../src/legal/routes";
import { createClosureStore } from "../src/people/closure";
import { CLOSED_ACCOUNT_MESSAGE } from "../src/people/self-closure";
import { createPeopleStore } from "../src/people/store";
import { createPhoneMcpRoutes } from "../src/phone-tasks/mcp-routes";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import {
  createPhoneTaskStore,
  type StoppedShort,
} from "../src/phone-tasks/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { billingPeriod, createQuotaService } from "../src/quota/limits";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createWorkQueue } from "../src/work/queue";
import { createAccountClient } from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import {
  createInviteeLookup,
  UNINVITED_MESSAGE,
  UNINVITED_NO_LINK_MESSAGE,
} from "../src/xiongbao-account/invitee";
import {
  ACCOUNT_ONLY_SETTING,
  forgetAccountOnly,
  settleAccountOnly,
} from "../src/xiongbao-account/only";
import { createAccountRoutes } from "../src/xiongbao-account/routes";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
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
function site(
  signUp: SignUpMode,
  { only = false, admins = [] as string[] } = {},
) {
  const auth = createAuth(
    {
      auth: {
        baseUrl: APP,
        secret: "x".repeat(40),
        trustedOrigins: [APP],
        signUp,
        initialAdminEmails: admins,
        allowedEmailDomains: [],
      },
      xiongbaoAccount: { only },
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
  return { auth, service, enter };
}
const invited = site("invite");
const open = site("open");

const invitationStore = createInvitationStore(database);
const tryInvite = (accountId: string, invitedBy: string) =>
  asPlatform(() =>
    invitationStore.create({
      email: accountEmail(accountId),
      name: "小王",
      role: "user",
      invitedBy,
    }),
  );
/** 发邀请的人离开的那一刻正在写的一张：问的时候他还在，写下去时撤回已经做完了。 */
const writtenAsTheyLeft = (accountId: string, invitedBy: string) =>
  asPlatform(() =>
    database.insert(signupInvitations).values({
      email: accountEmail(accountId),
      inviteeName: "小王",
      role: "user",
      tokenHash: randomUUID(),
      invitedBy,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    }),
  );
const invite = async (accountId: string, invitedBy = SHELL_INVITER) => {
  const made = await tryInvite(accountId, invitedBy);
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
const runnerDeps: Parameters<typeof createPhoneTaskRunner>[0] = {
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
};
const runner = createPhoneTaskRunner(runnerDeps);
const VERSION = `v-${suite}`;
const consent = createLegalConsent(database, {
  version: VERSION,
  contentDigest: "d".repeat(64),
});
const TEXTS = {
  termsUrl: `${APP}/legal/terms`,
  privacyUrl: `${APP}/legal/privacy`,
};
/** 手机上看到的那一份：`version` 原样带回来，`label` 写给人看。 */
const SHOWN = {
  version: consent.revision,
  label: VERSION,
  ...TEXTS,
};
/** 本人在手机上勾选并点了同意，手机服务端报来的那一下。 */
const tapped = (sent: Record<string, unknown> = {}) => ({
  version: consent.revision,
  consentRequestId: `req-${randomUUID()}`,
  agreedAt: new Date().toISOString(),
  ...sent,
});
let canLink = true;
const phoneDeps = {
  key: PHONE_KEY,
  enabled: true,
  accounts: invited.service,
  canLink: async () => canLink,
  store,
  runner,
};
const phone = createPhoneMcpRoutes({
  ...phoneDeps,
  legal: { ...consent, ...TEXTS },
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
/** 他的同意记录。 */
const consentsOf = async (accountId: string) => {
  const userId = (await personOf(accountId))?.id ?? "";
  return runAsTenant(userId, () =>
    database
      .select()
      .from(legalAcceptances)
      .where(eq(legalAcceptances.tenantId, userId)),
  );
};
/** 这个人现在绑的是另一个熊宝账号。 */
const relink = (userId: string, accountId: string) =>
  runAsTenant(userId, () =>
    database
      .update(xiongbaoAccountLinks)
      .set({ accountId })
      .where(eq(xiongbaoAccountLinks.userId, userId)),
  );
/** 受邀的这个账号进来过，答他在本站的用户 id。 */
const signedUp = async (accountId: string) => {
  await (await phoneFor(accountId))("getQuota");
  return (await personOf(accountId))?.id ?? "";
};
/** 本人登录网页看到的同意记录。 */
const consentPage = async (userId: string, inForce = consent) =>
  (
    await createConsentRoutes(async (context, next) => {
      context.set("actor", { id: userId } as never);
      await next();
    }, inForce).request("/")
  ).json();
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
    for (const id of ["boss", "caught", "demoted"].map(
      (name) => `${name}-${suite}`,
    )) {
      await database.delete(users).where(eq(users.id, id));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, `${id}@acme.test`));
    }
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

test("受邀的人第一次来就同时来了几个请求：都进得来，只开一个户", async () => {
  const id = newAccount();
  await invite(id);
  const arrived = await Promise.all(
    [1, 2, 3].map(() => invited.enter(id).then(({ at }) => at)),
  );
  expect(arrived).toEqual(["/", "/", "/"]);
  expect((await personOf(id))?.role).toBe("user");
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

test("发邀请的管理员被移除或不再是管理员，他发出的邀请当场撤回，以后恢复了也不回来", async () => {
  const boss = `boss-${suite}`;
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id: boss, name: "Boss", email: `${boss}@acme.test` });
    await setRole(database, boss, "admin");
  });
  const id = newAccount();
  const listed = async (invitation: { id: string }) =>
    (await asPlatform(() => invitationStore.listOpen())).find(
      (each) => each.id === invitation.id,
    );
  const leavings = [
    {
      leave: () => setRole(database, boss, "user"),
      back: () => setRole(database, boss, "admin"),
    },
    {
      leave: () => people.revoke(boss, "another-admin"),
      back: () => people.restore(boss),
    },
  ];
  // 别人发的不受影响。
  const kept = await invite(newAccount());
  for (const { leave, back } of leavings) {
    const invitation = await invite(id, boss);
    // 名单上写明是谁发的。
    expect(await listed(invitation)).toMatchObject({ invitedBy: "Boss" });
    await asPlatform(async () => void (await leave()));
    expect(await listed(invitation)).toBeUndefined();
    expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
    await asPlatform(async () => void (await back()));
    expect(await listed(invitation)).toBeUndefined();
    expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
    expect(await personOf(id)).toBeUndefined();
  }
  expect(await listed(kept)).toMatchObject({ invitedBy: null });

  // 改成管理员时已经是管理员的，不算离开。
  const again = await invite(id, boss);
  await asPlatform(() => setRole(database, boss, "admin"));
  expect(await listed(again)).toBeDefined();
  expect((await invited.enter(id)).at).toBe("/");
});

test("管理员正在发邀请时被停用：恢复以后，那一张也不能用；停着的时候发不出新的", async () => {
  const boss = `caught-${suite}`;
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id: boss, name: "Boss", email: `${boss}@acme.test` });
    await setRole(database, boss, "admin");
  });
  const directory = (active: boolean) =>
    reconcileDirectoryState(
      { database, initialAdminEmails: [] },
      { userId: boss, active },
    );
  const stops = [
    {
      stop: () => people.revoke(boss, "another-admin"),
      back: () => people.restore(boss),
    },
    {
      stop: () => suspendTenant(database, boss, { id: "an-operator" }),
      back: () => restoreTenant(database, boss),
    },
    { stop: () => directory(false), back: () => directory(true) },
  ];
  for (const { stop, back } of stops) {
    await asPlatform(async () => void (await stop()));
    const id = newAccount();
    expect(await tryInvite(id, boss)).toEqual({
      ok: false,
      reason: "sender_out",
    });
    await writtenAsTheyLeft(id, boss);
    expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
    await asPlatform(async () => void (await back()));
    expect(await asPlatform(() => people.isRevoked(`${boss}@acme.test`))).toBe(
      false,
    );
    expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
    expect(await personOf(id)).toBeUndefined();
    // 回来以后发的照常能用，再点一次恢复也不动它。
    await invite(id, boss);
    await asPlatform(async () => void (await back()));
    expect((await invited.enter(id)).at).toBe("/");
  }
  await asPlatform(() => setRole(database, boss, "user"));
  expect(await tryInvite(newAccount(), boss)).toEqual({
    ok: false,
    reason: "sender_out",
  });
});

test("管理员正在发邀请时被改成普通成员：那一张随改动撤回，再当上管理员也不回来", async () => {
  const boss = `demoted-${suite}`;
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id: boss, name: "Boss", email: `${boss}@acme.test` });
    await setRole(database, boss, "admin");
  });
  const id = newAccount();
  const earlier = await invite(id);
  // 问过发的人还在、要写下去的时候，等着一份占着这个地址的旧邀请。
  const free = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const holding = asPlatform(() =>
    database.transaction(async (tx) => {
      await tx
        .select({ id: signupInvitations.id })
        .from(signupInvitations)
        .where(eq(signupInvitations.id, earlier.id))
        .for("update");
      held.resolve();
      await free.promise;
    }),
  );
  await held.promise;
  // 两条连接都占着了，来问的用自己的一条。
  const beside = createDatabase(testDatabaseUrl(), { max: 1 });
  const writing = tryInvite(id, boss);
  // 等到它问过了、占着这个人的角色：这时改角色的只能排在它后面。
  const askedAlready = () =>
    asPlatform(async () => {
      const [row] = await beside.execute<{ free: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`xiongbao.role-authority:${boss}`}, 0)) as "free"`,
      );
      return row?.free === false;
    });
  for (let tries = 0; tries < 100 && !(await askedAlready()); tries += 1)
    await Bun.sleep(20);
  const demoted = asPlatform(() => setRole(database, boss, "user"));
  await Bun.sleep(150);
  free.resolve();
  await holding;
  expect(await writing).toMatchObject({ ok: true });
  await demoted;
  await beside.$client.end({ timeout: 5 });
  await asPlatform(() => setRole(database, boss, "admin"));
  expect((await invited.enter(id)).at).toBe("/sign?account=uninvited");
  expect(await personOf(id)).toBeUndefined();
});

test("只留熊宝账号登录时，管理员的熊宝账号停用、整个人停着：他发出的邀请当场不能用，名单上也没有，恢复了也不回来", async () => {
  const boss = `locked-${suite}`;
  const viewer = `viewer-${suite}`;
  const bossAccount = newAccount("老板");
  await asPlatform(async () => {
    await database.insert(users).values(
      [boss, viewer].map((id) => ({
        id,
        name: id,
        email: `${id}@xb-invite.test`,
      })),
    );
    await setRole(database, boss, "admin");
    await setRole(database, viewer, "admin");
  });
  await runAsTenant(boss, () =>
    database
      .insert(xiongbaoAccountLinks)
      .values({ userId: boss, accountId: bossAccount, userName: "老板" }),
  );
  const newcomer = newAccount();
  // 名单是别的管理员在自己那一帧里看的。
  const listed = async () =>
    (await runAsTenant(viewer, () => invitationStore.listOpen())).some(
      ({ account }) => account?.id === newcomer,
    );
  const link = aigc.accounts.get(bossAccount);
  if (!link) throw new Error("no account");
  configureSignIn({ database, accountOnly: true, initialAdminEmails: [] });
  try {
    await invite(newcomer, boss);
    expect(await listed()).toBe(true);

    link.disabled = true;
    expect(await invited.service.check(bossAccount)).toBe("closed");
    expect(await invited.service.closed(boss)).toBe(true);
    expect(await listed()).toBe(false);
    expect((await invited.enter(newcomer)).at).toBe("/sign?account=uninvited");
    // 这时退回原来的登录，他又进得来了，以前发出的邀请照样作废。
    configureSignIn({ database, accountOnly: false, initialAdminEmails: [] });
    expect(await listed()).toBe(false);
    configureSignIn({ database, accountOnly: true, initialAdminEmails: [] });
    // 停着的时候发不出新的。断开那一刻正在写的，停着的时候一样不能用，他恢复了也不能用。
    const late = newAccount();
    expect(await tryInvite(late, boss)).toEqual({
      ok: false,
      reason: "sender_out",
    });
    await writtenAsTheyLeft(late, boss);
    expect((await invited.enter(late)).at).toBe("/sign?account=uninvited");

    link.disabled = false;
    expect(await invited.service.check(bossAccount)).toBe("active");
    expect(await invited.service.closed(boss)).toBe(false);
    expect(await listed()).toBe(false);
    expect((await invited.enter(newcomer)).at).toBe("/sign?account=uninvited");
    expect((await invited.enter(late)).at).toBe("/sign?account=uninvited");
    expect(await personOf(newcomer)).toBeUndefined();

    // 回来以后重新发的，照常能用。
    await invite(newcomer, boss);
    expect((await invited.enter(newcomer)).at).toBe("/");

    // 原来的登录还开着时，他只是断开熊宝账号，人没有停：发出的邀请不动。
    configureSignIn({ database, accountOnly: false, initialAdminEmails: [] });
    const other = newAccount();
    await invite(other, boss);
    link.disabled = true;
    expect(await invited.service.check(bossAccount)).toBe("closed");
    expect((await invited.enter(other)).at).toBe("/");
  } finally {
    configureSignIn({});
    await asPlatform(async () => {
      for (const id of [boss, viewer]) {
        await database
          .delete(revokedAccess)
          .where(eq(revokedAccess.email, `${id}@xb-invite.test`));
        await database.delete(users).where(eq(users.id, id));
      }
    });
  }
});

test("本人注销以后再用熊宝账号来：说清是注销了，不说成熊宝账号停用；管理员停用的照旧", async () => {
  const id = newAccount();
  await invite(id);
  await invited.enter(id);
  const person = await personOf(id);
  if (!person) throw new Error("no person");
  const refusedAs = async () => {
    const web = (await invited.enter(id)).at;
    const answer = await phoneCall(id);
    expect(answer.status).toBe(403);
    return { web, phone: ((await answer.json()) as { error: unknown }).error };
  };

  await runAsTenant(person.id, () =>
    createClosureStore(database, people, async () => true).close(person.id),
  );
  expect(await refusedAs()).toEqual({
    web: "/sign?account=closed",
    phone: { code: "account_disabled", message: CLOSED_ACCOUNT_MESSAGE },
  });

  await asPlatform(() => people.restore(person.id));
  await asPlatform(() => people.revoke(person.id, "an-admin"));
  expect(await refusedAs()).toEqual({
    web: "/sign?account=disabled",
    phone: { code: "account_disabled", message: "这个熊宝账号不可用。" },
  });
  await asPlatform(() => people.restore(person.id));
  expect((await invited.enter(id)).at).toBe("/");
});

test("熊宝账号停用着、本人又注销的：熊宝那边重新启用，也不算恢复", async () => {
  const id = newAccount();
  await invite(id);
  await invited.enter(id);
  const person = await personOf(id);
  const account = aigc.accounts.get(id);
  if (!person || !account) throw new Error("no person");
  account.disabled = true;
  expect((await invited.enter(id)).at).toBe("/sign?account=disabled");
  // 停用的那一刻，他页面上的「注销」已经点下去了。
  await runAsTenant(person.id, () =>
    createClosureStore(database, people, async () => true).close(person.id),
  );
  account.disabled = false;
  expect((await invited.enter(id)).at).toBe("/sign?account=closed");
  expect(await isAccessRevoked(database, person.id)).toBe(true);
});

test("只留熊宝账号登录：公司的单点登录也关上，配置里的管理员照旧能应急", async () => {
  const boss = `boss-${suite}@xb-invite.test`;
  const validate = (only: boolean) =>
    site("invite", { only, admins: [boss] }).auth.options.user.validateUserInfo;
  const arrive = (only: boolean, email: string, method: "sso-oidc" | "oauth") =>
    validate(only)(
      {
        user: { email, emailVerified: true },
        source: { method, action: "sign-in" },
      } as never,
      null as never,
    );
  const refused = {
    error: "account_only",
    errorDescription: "请用熊宝账号登录。",
  };
  const worker = `worker-${suite}@xb-invite.test`;
  expect(await arrive(false, worker, "sso-oidc")).toBeUndefined();
  expect(await arrive(true, worker, "sso-oidc")).toEqual(refused);
  expect(await arrive(true, worker, "oauth")).toEqual(refused);
  expect(await arrive(true, boss, "sso-oidc")).toBeUndefined();

  // 没受邀的新人也先说这条路关着：要到了邀请，这样登录还是进不来。
  const newcomer = {
    user: { email: `newcomer-${suite}@xb-invite.test`, emailVerified: true },
    source: { method: "oauth", action: "create-user" },
  } as never;
  const asked = (only: boolean) =>
    asPlatform(async () => validate(only)(newcomer, {} as never));
  expect(await asked(true)).toEqual(refused);
  expect(await asked(false)).toMatchObject({ error: "signup_closed" });
});

test("只留熊宝账号登录以后，恢复一个没绑的邮箱用户：重启不会因此放开原来的登录；中途退回时用过原来登录的才算", async () => {
  const old = `old-${suite}`;
  const email = `${old}@xb-invite.test`;
  const past = new Date(Date.now() - 86_400_000);
  await asPlatform(async () => {
    await database
      .insert(users)
      .values({ id: old, name: "老成员", email, createdAt: past });
    await database
      .insert(revokedAccess)
      .values({ email, revokedBy: "an-admin" });
  });
  // 库里别的测试留下的人不算。
  const others = (
    await asPlatform(() => database.select({ email: users.email }).from(users))
  )
    .map((each) => each.email.toLowerCase())
    .filter((each) => each !== email);
  const deps = { database, client, initialAdminEmails: others };
  const settle = () => settleAccountOnly(deps, true);
  try {
    expect((await settle()).only).toBe(true);
    await asPlatform(() => people.restore(old));
    // 他还是进不来，启动日志里点名；别人的登录不受影响。
    expect(await settle()).toEqual({
      only: true,
      blockers: [],
      shutOut: [old],
    });

    // 退回旧版期间他用邮箱登录过：再升级回来，不能把他关在外面。
    await asPlatform(() =>
      database
        .update(users)
        .set({ lastSignedInAt: new Date(Date.now() + 1000) })
        .where(eq(users.id, old)),
    );
    expect(await settle()).toEqual({
      only: false,
      blockers: [{ userId: old, reason: "unlinked" }],
    });
  } finally {
    await forgetAccountOnly(database);
    await asPlatform(() => database.delete(users).where(eq(users.id, old)));
  }
});

test("只留熊宝账号登录以后，公司目录开通过又删掉的人：恢复他再重启，也不会放开原来的登录", async () => {
  const gone = `gone-${suite}`;
  const email = `${gone}@xb-invite.test`;
  const others = (
    await asPlatform(() => database.select({ email: users.email }).from(users))
  ).map((each) => each.email.toLowerCase());
  const settle = () =>
    settleAccountOnly({ database, client, initialAdminEmails: others }, true);
  try {
    expect((await settle()).only).toBe(true);
    // 切换以后目录才开通他，他从没登录过；目录删掉他以后，这边不再有他的目录条目，管理员又恢复了他。
    await asPlatform(() =>
      database.insert(users).values({
        id: gone,
        name: "目录来的",
        email,
        createdAt: new Date(Date.now() + 1000),
      }),
    );
    expect(await settle()).toEqual({
      only: true,
      blockers: [],
      shutOut: [gone],
    });
  } finally {
    await forgetAccountOnly(database);
    await asPlatform(() => database.delete(users).where(eq(users.id, gone)));
  }
});

test("只留熊宝账号登录以后，应急登录过的管理员改了邮箱或不再应急：重启不会因此放开原来的登录；退回期间登录过的照旧算", async () => {
  const email = `emergency-${suite}@xb-invite.test`;
  const signs = async (only: boolean, action: "sign-up" | "sign-in") => {
    const { auth } = site("open", { only, admins: [email] });
    const answer = await asPlatform(() =>
      auth.handler(
        new Request(`${APP}/api/auth/${action}/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP },
          body: JSON.stringify({
            email,
            password: "a-long-passphrase-1",
            name: "应急管理员",
          }),
        }),
      ),
    );
    expect(answer.status).toBe(200);
  };
  await signs(false, "sign-up");
  const [{ id: boss } = { id: "" }] = await asPlatform(() =>
    database.select({ id: users.id }).from(users).where(eq(users.email, email)),
  );
  const named = (
    await asPlatform(() => database.select({ email: users.email }).from(users))
  ).map((each) => each.email.toLowerCase());
  const settle = (initialAdminEmails = named) =>
    settleAccountOnly({ database, client, initialAdminEmails }, true);
  const out = { only: true, blockers: [], shutOut: [boss] };
  try {
    expect((await settle()).only).toBe(true);
    await Bun.sleep(5);
    await signs(true, "sign-in");
    expect(await settle(named.filter((each) => each !== email))).toEqual(out);
    // 公司目录给他换了邮箱，配置里写的还是原来那个。
    await asPlatform(() =>
      database
        .update(users)
        .set({ email: `moved-${email}` })
        .where(eq(users.id, boss)),
    );
    expect(await settle()).toEqual(out);

    // 关掉这个功能的那段时间里用原来的登录进来过：不能把他关在外面。
    await asPlatform(() =>
      database.update(users).set({ email }).where(eq(users.id, boss)),
    );
    await Bun.sleep(5);
    await signs(false, "sign-in");
    expect(await settle(named.filter((each) => each !== email))).toEqual({
      only: false,
      blockers: [{ userId: boss, reason: "unlinked" }],
    });
  } finally {
    await forgetAccountOnly(database);
    await asPlatform(() => database.delete(users).where(eq(users.id, boss)));
  }
});

test("只留熊宝账号登录时，熊宝账号在桌面端换登录不算应急：这期间真的用原来的登录进来过的人，下次重启照旧认得出", async () => {
  const only = site("open", { only: true });
  const { cookies } = await only.enter(newAccount());
  const post = (path: string, body: unknown, cookie = "") =>
    asPlatform(() =>
      only.auth.handler(
        new Request(`${APP}/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP, cookie },
          body: JSON.stringify(body),
        }),
      ),
    );
  const mark = async () =>
    (
      await asPlatform(() =>
        database
          .select({ value: enterpriseSettings.value })
          .from(enterpriseSettings)
          .where(eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING)),
      )
    )[0]?.value;
  const switched = { switchedAt: "2026-01-01T00:00:00.000Z" };
  await asPlatform(() =>
    database
      .insert(enterpriseSettings)
      .values({ key: ACCOUNT_ONLY_SETTING, value: switched })
      .onConflictDoUpdate({
        target: enterpriseSettings.key,
        set: { value: switched },
      }),
  );
  try {
    const verifier = "a".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const grant = await post(
      `/electron/transfer-user?client_id=xiongbao-desktop&state=s&code_challenge=${challenge}`,
      {},
      cookies.map((each) => each.split(";")[0]).join("; "),
    );
    const { electron_authorization_code: token } = await grant.json();
    const exchanged = await post("/electron/token", {
      token,
      state: "s",
      code_verifier: verifier,
    });
    expect(exchanged.status).toBe(200);
    expect(await mark()).toEqual(switched);
  } finally {
    await forgetAccountOnly(database);
  }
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

  // 绑定不了的部署，不叫他先登录原来的账户再绑定。
  canLink = false;
  try {
    expect(await (await phoneCall(id)).json()).toEqual({
      error: {
        code: "invitation_required",
        message: UNINVITED_NO_LINK_MESSAGE,
      },
    });
  } finally {
    canLink = true;
  }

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
  // 绑在原来账户上的，熊宝账号停用时人没有停，可是用它也登录不了。
  await runAsTenant(userId, () =>
    database
      .update(xiongbaoAccountLinks)
      .set({ disabled: true })
      .where(eq(xiongbaoAccountLinks.userId, userId)),
  );
  expect(await lookup(member)).toMatchObject({
    status: 409,
    message: expect.stringContaining("现在停用着"),
  });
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

  expect(await call("acceptTerms", tapped({ version: "old" }))).toMatchObject({
    refused: true,
    error: { code: "consent_outdated", consent: SHOWN },
  });
  expect((await call("getQuota")).consent).toEqual(SHOWN);

  const agreed = await call("acceptTerms", tapped());
  expect(agreed).toMatchObject({
    refused: false,
    accepted: true,
    version: consent.revision,
    recorded: { via: "phone" },
  });
  expect((await call("getQuota")).consent).toBeNull();
  const created = await call("createTask", task());
  expect(created).toMatchObject({ refused: false, status: "queued" });
});

test("手机上的同意带得出处：替哪个熊宝账号、哪次请求、它那边几点；缺一样都不记，什么时候同意的以这边收到为准", async () => {
  configureConsentGate(consent);
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id);
  const sent = tapped({
    consentRequestId: "req-1",
    agreedAt: "2020-01-01T08:00:00+08:00",
  });

  for (const wrong of [
    { ...sent, consentRequestId: undefined },
    { ...sent, consentRequestId: "req 1" },
    { ...sent, agreedAt: undefined },
    { ...sent, agreedAt: "2020-01-01T08:00:00" },
    // 没赋值的时间带上时区，格式是对的，却不是真的几点。
    { ...sent, agreedAt: "0001-01-01T00:00:00+08:00" },
  ]) {
    // 参数错误：没有 `error.code`，更不是「这边出错了，稍后再试」。
    expect(await call("acceptTerms", wrong)).toEqual({ refused: true });
    expect(await consentsOf(id)).toEqual([]);
  }

  const before = Date.now();
  const first = await call("acceptTerms", sent);
  // 他的手机没收到回答，换了编号又报一次：不再记一条，答的是算数的那一条。
  const again = await call(
    "acceptTerms",
    tapped({ consentRequestId: "req-2" }),
  );
  expect(first.recorded).toMatchObject({
    via: "phone",
    consentRequestId: "req-1",
  });
  expect(again.recorded).toEqual(first.recorded);
  const kept = await consentsOf(id);
  expect(kept).toMatchObject([
    {
      version: VERSION,
      contentDigest: consent.contentDigest,
      acceptedVia: "phone",
      reportedAccountId: id,
      reportedRequestId: "req-1",
      reportedAt: new Date("2020-01-01T00:00:00Z"),
    },
  ]);
  expect(kept[0]?.acceptedAt.toISOString()).toBe(first.recorded.at);
  // 数据库和这里是同一台机器的钟，留一秒的余地。
  expect(kept[0]?.acceptedAt.getTime()).toBeGreaterThan(before - 1000);
});

test("这边出错时，手机拿到的是固定的一句，不是数据库的原话；没有记下同意", async () => {
  configureConsentGate(consent);
  const id = newAccount();
  await invite(id);
  const broken = async () => {
    throw new Error("Failed query: insert into legal_acceptances params: 某人");
  };
  const routes = createPhoneMcpRoutes({
    ...phoneDeps,
    store: { ...store, list: broken },
    legal: { ...consent, ...TEXTS, accept: broken },
  });
  const call = await phoneFor(id, routes);
  for (const [tool, args] of [
    ["acceptTerms", tapped()],
    ["listTasks", {}],
  ] as const)
    expect(await call(tool, args)).toEqual({
      refused: true,
      error: { code: "unavailable", message: "没有做成，请稍后再试。" },
    });
  expect(await consentsOf(id)).toEqual([]);
});

test("库里也守着：手机端报来的三样出处一样不能少，不是从手机来的一样也不收", async () => {
  const id = newAccount();
  await invite(id);
  const tenantId = await signedUp(id);
  const refusalOf = (row: Partial<typeof legalAcceptances.$inferInsert>) =>
    runAsTenant(tenantId, () =>
      database.insert(legalAcceptances).values({
        tenantId,
        version: VERSION,
        contentDigest: "x",
        ...row,
      }),
    ).then(
      () => null,
      (error: { cause?: { constraint?: string } }) => error.cause?.constraint,
    );
  const report = {
    reportedAccountId: id,
    reportedRequestId: "req-1",
    reportedAt: new Date(),
  };
  const refused = "legal_acceptances_reported_check";
  expect(await refusalOf({ acceptedVia: "web", ...report })).toBe(refused);
  expect(await refusalOf({ acceptedVia: "phone" })).toBe(refused);
  expect(
    await refusalOf({ acceptedVia: "phone", ...report, reportedAt: null }),
  ).toBe(refused);
  expect(await refusalOf({ acceptedVia: "phone", ...report })).toBeNull();
});

test("在手机上同意过的，同一个人在网页上不用再同意，看得到记录；别人看不到他的", async () => {
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id);
  await call("acceptTerms", tapped({ consentRequestId: "req-web" }));
  const userId = await signedUp(id);
  expect(await consentPage(userId)).toMatchObject({
    published: true,
    version: VERSION,
    due: false,
    records: [
      {
        version: VERSION,
        via: "phone",
        report: { accountId: id, requestId: "req-web" },
        lapsed: null,
      },
    ],
  });

  const other = newAccount();
  await invite(other);
  expect(await consentPage(await signedUp(other))).toMatchObject({
    due: true,
    records: [],
  });
});

test("同时来的两次同意只记一条，两边答的是同一条", async () => {
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id);
  await call("getQuota");
  const answers = await Promise.all(
    ["tap-1", "tap-2", "tap-3"].map((consentRequestId) =>
      call("acceptTerms", tapped({ consentRequestId })),
    ),
  );
  const kept = await consentsOf(id);
  expect(kept).toHaveLength(1);
  for (const answer of answers)
    expect(answer).toMatchObject({
      accepted: true,
      recorded: { consentRequestId: kept[0]?.reportedRequestId },
    });
});

test("手机报来过，本人又在网页上点了同意：两条都留，以后算本人的那条，换绑也不用再问", async () => {
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id);
  await call("acceptTerms", tapped());
  const userId = await signedUp(id);
  await consent.accept(userId, { via: "web" });
  await consent.accept(userId, { via: "web" });
  expect(await consentPage(userId)).toMatchObject({
    due: false,
    records: [
      { via: "web", report: null, lapsed: null },
      { via: "phone", lapsed: null },
    ],
  });
  // 手机再报一次不多记，答的是网页上那一条：没有请求编号，不拿这次的冒充。
  expect((await call("acceptTerms", tapped())).recorded).toMatchObject({
    via: "web",
    consentRequestId: null,
  });
  expect(await consentsOf(id)).toHaveLength(2);

  await relink(userId, newAccount());
  // 换一份来问，不靠它记着的。
  const restarted = createLegalConsent(database, consent);
  expect(await restarted.due(userId)).toBe(false);
});

test("核对完账号、记下同意以前换绑了：不记，也不答「已同意」", async () => {
  configureConsentGate(consent);
  const id = newAccount();
  await invite(id);
  const userId = await signedUp(id);
  // 换绑好了再报来的，进门核对账号那一步就认不出他了；只有这一刻换绑，才轮到记的时候来拦。
  const call = await phoneFor(
    id,
    createPhoneMcpRoutes({
      ...phoneDeps,
      legal: {
        ...consent,
        ...TEXTS,
        accept: async (person, by) => {
          await relink(person, newAccount());
          return consent.accept(person, by);
        },
      },
    }),
  );
  expect(await call("acceptTerms", tapped())).toMatchObject({
    refused: true,
    error: { code: "account_mismatch" },
  });
  expect(await consentPage(userId)).toMatchObject({ due: true, records: [] });
});

test("又要确认一次时，写明为什么；第一次的和不用确认的没有这一句", async () => {
  const [byPhone, byWeb] = [newAccount(), newAccount()];
  await invite(byPhone);
  await invite(byWeb);
  const [phoneUser, webUser] = [await signedUp(byPhone), await signedUp(byWeb)];
  expect(await consentPage(webUser)).toMatchObject({
    due: true,
    because: null,
  });
  await (await phoneFor(byPhone))("acceptTerms", tapped());
  await consent.accept(webUser, { via: "web" });
  expect(await consentPage(webUser)).toMatchObject({
    due: false,
    because: null,
  });

  const next = createLegalConsent(database, {
    version: `${VERSION}-next`,
    contentDigest: "f".repeat(64),
  });
  expect(await consentPage(webUser, next)).toMatchObject({
    due: true,
    because: `你以前同意的是版本 ${VERSION}，现在是版本 ${VERSION}-next，请重新确认。`,
    records: [{ lapsed: "version" }],
  });
  // 手机端报来的，这边没看到本人点：写是谁报的。
  expect((await consentPage(phoneUser, next)).because).toStartWith(
    `熊宝手机端报来过你同意版本 ${VERSION} 的记录`,
  );
  const edited = createLegalConsent(database, {
    version: VERSION,
    contentDigest: "e".repeat(64),
  });
  expect((await consentPage(webUser, edited)).because).toBe(
    "你上次同意以后，《用户协议》或《隐私政策》的内容改过，请重新确认。",
  );
  expect((await consentPage(phoneUser, edited)).because).toBe(
    "熊宝手机端报来过你同意的记录，那以后《用户协议》或《隐私政策》的内容改过，请重新确认。",
  );
  await relink(phoneUser, newAccount());
  expect((await consentPage(phoneUser)).because).toContain("另一个熊宝账号");
});

test("换绑了别的熊宝账号：以前在手机上报来的同意当场不算数，要重新确认；自己在网页上同意的不受影响", async () => {
  const [byPhone, byWeb] = [newAccount(), newAccount()];
  await invite(byPhone);
  await invite(byWeb);
  const phoneUser = await signedUp(byPhone);
  const webUser = await signedUp(byWeb);
  await (await phoneFor(byPhone))("acceptTerms", tapped());
  await consent.accept(webUser);
  configureConsentGate(consent);
  // 先问过一次：答过「同意了」也不能记着不再问。
  expect(await consentDue(phoneUser)).toBe(false);
  expect(await consentDue(webUser)).toBe(false);
  const mayStart = (userId: string) =>
    asPlatform(async () => {
      const [row] = await database
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), consentGiven(users.id)));
      return row !== undefined;
    });
  expect(await mayStart(phoneUser)).toBe(true);

  await relink(phoneUser, newAccount());
  await relink(webUser, newAccount());
  expect(await consentDue(phoneUser)).toBe(true);
  expect(await mayStart(phoneUser)).toBe(false);
  expect(await consentPage(phoneUser)).toMatchObject({
    due: true,
    records: [{ via: "phone", lapsed: "account" }],
  });
  expect(await consentDue(webUser)).toBe(false);
  expect(await mayStart(webUser)).toBe(true);

  // 重新确认：旧的一条留着，另记一条。
  await consent.accept(phoneUser);
  expect(await consentDue(phoneUser)).toBe(false);
  expect(await consentPage(phoneUser)).toMatchObject({
    due: false,
    records: [
      { via: "web", lapsed: null },
      { via: "phone", lapsed: "account" },
    ],
  });
});

test("正文改了、版本号没换：以前的同意不算数，看着旧正文的手机和网页交回来的也不算", async () => {
  const id = newAccount();
  await invite(id);
  await (await phoneFor(id))("acceptTerms", tapped());
  const userId = await signedUp(id);
  // 改了正文要重启，重启以后是另一份。
  const edited = createLegalConsent(database, {
    version: VERSION,
    contentDigest: "e".repeat(64),
  });
  configureConsentGate(edited);
  expect(await consentDue(userId)).toBe(true);
  const call = await phoneFor(
    id,
    createPhoneMcpRoutes({ ...phoneDeps, legal: { ...edited, ...TEXTS } }),
  );
  expect(await call("acceptTerms", tapped())).toMatchObject({
    refused: true,
    error: {
      code: "consent_outdated",
      consent: { ...SHOWN, version: edited.revision },
    },
  });
  expect(await consentDue(userId)).toBe(true);
  expect(await consentPage(userId, edited)).toMatchObject({
    due: true,
    records: [{ version: VERSION, lapsed: "text" }],
  });
  expect(
    await call("acceptTerms", tapped({ version: edited.revision })),
  ).toMatchObject({ refused: false });
  expect(await consentDue(userId)).toBe(false);
  expect(await consentPage(userId, edited)).toMatchObject({
    due: false,
    records: [{ lapsed: null }, { lapsed: "text" }],
  });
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
    error: {
      code: "consent_required",
      counted: false,
      message: expect.stringMatching(/^要重新确认.*次数已经退回/),
    },
  });
  const { today, month } = await call("getQuota");
  expect([today.used, month.used]).toEqual([0, 0]);
  expect(turns).toBe(0);
});

/** 不怪本人、没开工就退次数的两种停下。 */
const STOPS: StoppedShort[] = ["consent_required", "interrupted"];
/** 建好一件，不排队，谁也没开工。 */
const unstarted = async (userId: string) =>
  (await store.create(userId, { ...task(), kind: "research" })).task;
const used = async (userId: string) => {
  const { today, month } = await store.usage(userId);
  return { today: today.used, month: month.used };
};
/** 受邀进来过的人，和替他打手机入口的。 */
const phonePerson = async () => {
  const id = newAccount();
  await invite(id);
  const userId = await signedUp(id);
  return { userId, call: await phoneFor(id) };
};

test("协议改版时还没开工的退回当天和当月的次数，几个进程一起收、收几遍、重试、删除都只退一次；重新派才再算", async () => {
  const { userId, call } = await phonePerson();
  const sent = task();
  const done = await unstarted(userId);
  await runner.kick(userId, done.id);
  await runner.idle();
  const { task: waiting } = await store.create(userId, {
    ...sent,
    kind: "research",
  });
  expect(await used(userId)).toEqual({ today: 2, month: 2 });

  configureConsentGate(consent);
  turns = 0;
  await Promise.all(
    Array.from({ length: 5 }, () =>
      store.stopShort(userId, waiting.id, "consent_required"),
    ),
  );
  await runner.kick(userId, waiting.id);
  await runner.kick(userId, done.id);
  await runner.idle();
  await runner.sweep();
  await runner.idle();
  const back = { today: 1, month: 1 };
  expect(await used(userId)).toEqual(back);
  expect((await store.get(userId, done.id))?.status).toBe("succeeded");
  const quota = await call("getQuota");
  expect([quota.today.used, quota.month.used]).toEqual([1, 1]);

  await call("acceptTerms", tapped());
  expect(await call("createTask", sent)).toMatchObject({
    refused: false,
    reused: true,
    taskId: waiting.id,
    status: "failed",
    error: { code: "consent_required", counted: false },
  });
  await runner.idle();
  expect(await used(userId)).toEqual(back);
  await call("deleteTask", { taskId: waiting.id });
  expect(await used(userId)).toEqual(back);
  expect(turns).toBe(0);

  await call("createTask", task());
  await runner.idle();
  expect(turns).toBe(1);
  expect(await used(userId)).toEqual({ today: 2, month: 2 });
});

test("退回的那一次当天真的能再用：次数用完时作废的一件，同意以后能重新派一件，再多就没有了", async () => {
  const { userId } = await phonePerson();
  const tight = createPhoneTaskStore({
    database,
    quota: createQuotaService(database),
    config: {
      perDay: new Map([["default", 1]]),
      maxActive: 20,
      retentionDays: 7,
    },
  });
  const make = () => tight.create(userId, { ...task(), kind: "research" });
  const { task: first } = await make();
  await expect(make()).rejects.toMatchObject({ code: "daily_limit" });
  await tight.stopShort(userId, first.id, "consent_required");
  expect((await make()).reused).toBe(false);
  await expect(make()).rejects.toMatchObject({ code: "daily_limit" });
});

test("做到一半被重启打断、协议又改了版的：不再开工，仍算一次，写明会再算", async () => {
  const { userId, call } = await phonePerson();
  const { id: taskId } = await unstarted(userId);
  expect((await store.start(userId, taskId))?.status).toBe("running");
  configureConsentGate(consent);
  turns = 0;
  await runner.kick(userId, taskId);
  await runner.idle();
  await store.stopShort(userId, taskId, "consent_required");
  expect(turns).toBe(0);
  expect(await call("getTask", { taskId })).toMatchObject({
    status: "failed",
    error: {
      code: "consent_required",
      counted: true,
      message: expect.stringMatching(/^要重新确认.*仍算一次.*会再算一次/),
    },
  });
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test.each(STOPS)(
  "一边开工、一边收掉：开了工的一定照算，退了次数的一定没开工（%s）",
  async (code) => {
    const { userId } = await phonePerson();
    const outcomes = await Promise.all(
      Array.from({ length: 15 }, async (_, index) => {
        const { id } = await unstarted(userId);
        const start = () => store.start(userId, id);
        const end = () => store.stopShort(userId, id, code);
        const [started] =
          index % 2
            ? await Promise.all([start(), end()])
            : (await Promise.all([end(), start()])).reverse();
        const after = await store.get(userId, id);
        expect(after?.startedAt !== null).toBe(started !== undefined);
        expect(after?.errorCode).toBe(code);
        return started !== undefined;
      }),
    );
    const counted = outcomes.filter(Boolean).length;
    expect(await used(userId)).toEqual({ today: counted, month: counted });
  },
);

test.each(STOPS)(
  "开工先占住、还没提交时来收：等它提交，照算，不误退（%s）",
  async (code) => {
    const { userId } = await phonePerson();
    const { id } = await unstarted(userId);
    let ending: Promise<void> = Promise.resolve();
    await runAsTenant(userId, () =>
      database.transaction(async (transaction) => {
        await createPhoneTaskStore({
          database: transaction as unknown as typeof database,
          quota: createQuotaService(database),
          config: { perDay: new Map(), maxActive: 1, retentionDays: 7 },
        }).start(userId, id);
        ending = store.stopShort(userId, id, code);
        while (
          !(
            await transaction.execute(
              sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
            )
          ).length
        )
          await Bun.sleep(5);
      }),
    );
    await ending;
    expect((await store.get(userId, id))?.startedAt).toBeInstanceOf(Date);
    expect(await used(userId)).toEqual({ today: 1, month: 1 });
  },
);

test.each(STOPS)(
  "隔天、隔月才收的：退在派任务的那个月，今天和这个月的次数都不变多（%s）",
  async (code) => {
    const { userId } = await phonePerson();
    const { id: old } = await unstarted(userId);
    await unstarted(userId);
    const lastMonth = new Date();
    lastMonth.setUTCDate(0);
    const period = billingPeriod(lastMonth);
    await runAsTenant(userId, async () => {
      await database
        .update(phoneTasks)
        .set({ createdAt: lastMonth })
        .where(eq(phoneTasks.id, old));
      await database
        .insert(usageCounters)
        .values({ tenantId: userId, period, metric: "tasks", value: 7 });
    });
    const before = await used(userId);
    expect(before).toEqual({ today: 1, month: 2 });
    await store.stopShort(userId, old, code);
    await store.stopShort(userId, old, code);
    expect(await used(userId)).toEqual(before);
    const [row] = await runAsTenant(userId, () =>
      database
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, userId),
            eq(usageCounters.period, period),
          ),
        ),
    );
    expect(row?.value).toBe(6);
  },
);

test("刚好跨月那一瞬派的：记在派它的那个月，退也退那个月", async () => {
  const { userId } = await phonePerson();
  const today = new Date();
  const month = Date.UTC(today.getUTCFullYear(), today.getUTCMonth());
  const lastInstant = new Date(month - 1);
  const periods = [billingPeriod(lastInstant), billingPeriod(today)];
  await runAsTenant(userId, () =>
    database.insert(usageCounters).values(
      periods.map((period) => ({
        tenantId: userId,
        period,
        metric: "tasks",
        value: 7,
      })),
    ),
  );
  const counted = async () => {
    const rows = await runAsTenant(userId, () =>
      database
        .select({ period: usageCounters.period, value: usageCounters.value })
        .from(usageCounters)
        .where(eq(usageCounters.tenantId, userId)),
    );
    return periods.map((at) => rows.find(({ period }) => period === at)?.value);
  };
  const { task: sent } = await createPhoneTaskStore({
    database,
    quota: createQuotaService(database),
    config: {
      perDay: new Map([["default", 50]]),
      maxActive: 20,
      retentionDays: 7,
    },
    now: () => lastInstant,
  }).create(userId, { ...task(), kind: "research" });
  expect(await counted()).toEqual([8, 7]);
  await store.stopShort(userId, sent.id, "interrupted");
  expect(await counted()).toEqual([7, 7]);
});

test("既碰上协议改版、又碰上整个账号停用：不管谁先收，没开工的只退一次，开过工的都照算", async () => {
  for (const first of ["consent", "disable", "together"] as const) {
    const { userId } = await phonePerson();
    const fresh = await unstarted(userId);
    const cut = await unstarted(userId);
    await store.start(userId, cut.id);
    const consentEnds = () =>
      Promise.all(
        [fresh, cut].map(({ id }) =>
          store.stopShort(userId, id, "consent_required"),
        ),
      );
    const disable = async () => {
      await suspendTenant(database, userId, { id: "admin" });
      await runner.cancel(userId);
    };
    if (first === "consent") await consentEnds();
    if (first === "together") await Promise.all([consentEnds(), disable()]);
    else await disable();
    configureConsentGate(consent);
    for (const { id } of [fresh, cut]) await runner.kick(userId, id);
    await runner.idle();
    await restoreTenant(database, userId);
    await consentEnds();
    configureConsentGate(undefined);
    expect(await used(userId)).toEqual({ today: 1, month: 1 });
    const code = (await store.get(userId, fresh.id))?.errorCode;
    if (first !== "together")
      expect(code).toBe(
        first === "consent" ? "consent_required" : "account_disabled",
      );
  }
});

/** 没人管了多久，由这里定。 */
const quietFor = (userId: string, id: string, ms: number) =>
  runAsTenant(userId, () =>
    database
      .update(phoneTasks)
      .set({ updatedAt: new Date(Date.now() - ms) })
      .where(eq(phoneTasks.id, id)),
  );
const LONG = 16 * 60_000;
const SHORT = 2 * 60_000;
const switchedOff = createPhoneTaskRunner({
  ...runnerDeps,
  config: { ...runnerDeps.config, enabled: false },
});

/** 换了协议以后巡查一次：还没同意的人、已经重新同意的人，没开工和开过工的各一件。 */
const sweptAfterNewTerms = async (
  sweeper: typeof runner,
  quietForMs: number,
) => {
  const [due, agreed] = [await phonePerson(), await phonePerson()];
  await agreed.call("acceptTerms", tapped());
  const swept = [];
  for (const { userId } of [due, agreed]) {
    const fresh = await unstarted(userId);
    const cut = await unstarted(userId);
    await store.start(userId, cut.id);
    for (const { id } of [fresh, cut]) await quietFor(userId, id, quietForMs);
    swept.push({ userId, ids: [fresh.id, cut.id] });
  }
  configureConsentGate(consent);
  turns = 0;
  await sweeper.sweep();
  await sweeper.idle();
  expect(turns).toBe(0);
  const [first, second] = await Promise.all(
    swept.map(async ({ userId, ids }) => ({
      codes: await Promise.all(
        ids.map(async (id) => (await store.get(userId, id))?.errorCode),
      ),
      used: await used(userId),
    })),
  );
  return { due: first, agreed: second };
};
const both = (code: string, counted: number) => ({
  codes: [code, code],
  used: { today: counted, month: counted },
});

test("换协议又停机太久的：没开工的都退回，已经重新同意的也退；开过工的照算", async () => {
  for (const sweeper of [runner, switchedOff])
    expect(await sweptAfterNewTerms(sweeper, LONG)).toEqual({
      due: both("consent_required", 1),
      agreed: both("interrupted", 1),
    });
});

test("换协议时总开关关着、没停多久：还没同意的退回没开工的；已经同意的仍是总开关关了，照算", async () => {
  expect(await sweptAfterNewTerms(switchedOff, SHORT)).toEqual({
    due: both("consent_required", 1),
    agreed: both("paused", 2),
  });
});

test("停了不到 15 分钟的不收：接着做，只算一次", async () => {
  const { userId } = await phonePerson();
  const { id } = await unstarted(userId);
  await quietFor(userId, id, 14 * 60_000);
  await runner.sweep();
  await runner.idle();
  expect((await store.get(userId, id))?.status).toBe("succeeded");
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test("本人取消、删除还没开工的：次数不退", async () => {
  const { userId, call } = await phonePerson();
  const [cancelled, deleted] = [
    await unstarted(userId),
    await unstarted(userId),
  ];
  await call("cancelTask", { taskId: cancelled.id });
  await call("deleteTask", { taskId: deleted.id });
  expect(await used(userId)).toEqual({ today: 2, month: 2 });
});

test("退次数没写成，这件就还没结束：下一次巡查再收，再退", async () => {
  const { userId } = await phonePerson();
  const { id } = await unstarted(userId);
  await quietFor(userId, id, LONG);
  const failing = createPhoneTaskStore({
    database: {
      transaction: (work: (transaction: unknown) => Promise<unknown>) =>
        database.transaction((transaction) =>
          work(
            new Proxy(transaction, {
              get: (target, key) =>
                key === "update"
                  ? (table: typeof phoneTasks) => {
                      if ((table as unknown) === usageCounters)
                        throw new Error("lost the database");
                      return target.update(table);
                    }
                  : Reflect.get(target, key),
            }),
          ),
        ),
    } as unknown as typeof database,
    quota: createQuotaService(database),
    config: { perDay: new Map(), maxActive: 1, retentionDays: 7 },
  });
  await expect(failing.stopShort(userId, id, "interrupted")).rejects.toThrow(
    "lost the database",
  );
  expect((await store.get(userId, id))?.status).toBe("queued");
  await runner.sweep();
  expect((await store.get(userId, id))?.errorCode).toBe("interrupted");
  expect(await used(userId)).toEqual({ today: 0, month: 0 });
});

test("巡查列出来以后才开工的：不收，接着做，照算一次", async () => {
  const { userId } = await phonePerson();
  const { id } = await unstarted(userId);
  await quietFor(userId, id, LONG);
  let started = false;
  const sweeper = createPhoneTaskRunner({
    ...runnerDeps,
    store: {
      ...store,
      quiet: async (quietMs) => {
        const rows = await store.quiet(quietMs);
        if (rows.some((row) => row.id === id))
          started = Boolean(await store.start(userId, id));
        return rows;
      },
    },
  });
  await sweeper.sweep();
  await sweeper.idle();
  expect(started).toBe(true);
  expect(await store.get(userId, id)).toMatchObject({
    status: "running",
    errorCode: null,
  });
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test("没换协议、停机太久：没开工的退回当天和当月的次数，几遍、几个进程一起收也只退一次；写明算没算", async () => {
  const { userId, call } = await phonePerson();
  const sent = task();
  const { task: fresh } = await store.create(userId, {
    ...sent,
    kind: "research",
  });
  const cut = await unstarted(userId);
  await store.start(userId, cut.id);
  for (const { id } of [fresh, cut]) await quietFor(userId, id, LONG);
  turns = 0;
  await Promise.all([runner.sweep(), switchedOff.sweep(), runner.sweep()]);
  await runner.kick(userId, fresh.id);
  await runner.idle();
  await runner.sweep();
  await runner.idle();
  expect(turns).toBe(0);
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
  expect(await call("getTask", { taskId: fresh.id })).toMatchObject({
    status: "failed",
    error: {
      code: "interrupted",
      counted: false,
      message: expect.stringMatching(/^服务中断.*次数已经退回/),
    },
  });
  expect(await call("getTask", { taskId: cut.id })).toMatchObject({
    status: "failed",
    error: {
      code: "interrupted",
      counted: true,
      message: expect.stringMatching(/^服务中断.*仍算一次.*会再算一次/),
    },
  });
  expect(await call("createTask", sent)).toMatchObject({
    reused: true,
    taskId: fresh.id,
    error: { code: "interrupted", counted: false },
  });
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
  await call("deleteTask", { taskId: fresh.id });
  await runner.sweep();
  await runner.idle();
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test("派成了、手机没收到回答，协议又换了版本：同一个 requestId 重试照答原来那件，不开工；同意以后才开工", async () => {
  const id = newAccount();
  await invite(id);
  const kicked: string[] = [];
  const watching = {
    ...runner,
    kick: async (_owner: string, taskId: string) => void kicked.push(taskId),
  };
  const deps = { ...phoneDeps, runner: watching };
  const sent = task();
  const { taskId } = await (await phoneFor(id, createPhoneMcpRoutes(deps)))(
    "createTask",
    sent,
  );
  expect(kicked).toEqual([taskId]);

  configureConsentGate(consent);
  const call = await phoneFor(
    id,
    createPhoneMcpRoutes({ ...deps, legal: { ...consent, ...SHOWN } }),
  );
  const again = { refused: false, taskId, reused: true };
  expect(await call("createTask", sent)).toMatchObject(again);
  expect(kicked).toEqual([taskId]);
  // 新的一件还是要先同意。
  expect(await call("createTask", task())).toMatchObject({
    refused: true,
    error: { code: "consent_required" },
  });
  await call("acceptTerms", tapped());
  expect(await call("createTask", sent)).toMatchObject(again);
  expect(kicked).toEqual([taskId, taskId]);
});

test("没有公布协议的部署：不用同意，也没有可同意的", async () => {
  const id = newAccount();
  await invite(id);
  const call = await phoneFor(id, createPhoneMcpRoutes(phoneDeps));
  expect((await call("getQuota")).consent).toBeNull();
  expect(await call("acceptTerms", tapped())).toMatchObject({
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
