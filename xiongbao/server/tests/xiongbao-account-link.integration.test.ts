import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  BotPausedError,
  checkRunningTurnsForTests,
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { createApprovalQuestions } from "../src/approvals/questions";
import {
  REOPENED_REASON,
  reopenStoppedAnswer,
  takeBackUndone,
} from "../src/approvals/reopen";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { type ApprovalDecision, approvalAction } from "../src/approvals/types";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import {
  type AuthService,
  createRequireUser,
  createRoleRepository,
} from "../src/auth/guards";
import { notePutOut, noteToGoThrough } from "../src/auth/put-out";
import { setRole } from "../src/auth/roles";
import {
  announceSessionEnded,
  createChannelEventHub,
  notifyChannelActivity,
  startChannelActivityListener,
} from "../src/channels/events";
import { type ChannelStore, createChannelRoutes } from "../src/channels/routes";
import { websocket } from "../src/channels/socket";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  agents,
  approvalConversationGrants,
  approvalRequests,
  approvalRules,
  auditEvents,
  channels,
  identityLinkChallenges,
  phoneTasks,
  pushDevices,
  revokedAccess,
  routines,
  sessions,
  subscriptions,
  tasks as taskCards,
  userInstructions,
  users,
  verifications,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { chatConnections } from "../src/db/schema/chat-apps";
import { createChatAppStore } from "../src/delivery/feishu/store";
import { createDeliveryStore } from "../src/delivery/store";
import { createDeviceChannel } from "../src/devices/channel";
import { createDeviceQueue } from "../src/devices/queue";
import { createDeviceStore } from "../src/devices/store";
import { createProfileStore } from "../src/people/profile";
import { SELF_CLOSURE } from "../src/people/self-closure";
import { createPeopleStore } from "../src/people/store";
import { createPhoneMcpRoutes } from "../src/phone-tasks/mcp-routes";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import { createPhoneTaskStore } from "../src/phone-tasks/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import { heldSinceCut } from "../src/tasks/account-cut";
import type { TaskProjector } from "../src/tasks/projector";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import {
  asPlatform,
  runAsClaimedTenant,
  runAsTenant,
} from "../src/tenant/context";
import { avatarAgentId } from "../src/tenant/provisioning";
import {
  type SignedInWith,
  stoppedInQueue,
  withSignInFrame,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createUserPreferencesStore } from "../src/user-preferences";
import { createWorkQueue } from "../src/work/queue";
import { createAccountClient } from "../src/xiongbao-account/client";
import { asAccountProvisioner } from "../src/xiongbao-account/identity";
import { createAccountLinking } from "../src/xiongbao-account/link";
import {
  createLinkArrival,
  createLinkProof,
  createLinkRoutes,
} from "../src/xiongbao-account/link-routes";
import {
  ACCOUNT_ROUTE,
  createAccountRoutes,
} from "../src/xiongbao-account/routes";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import {
  configureSignIn,
  endedAtCut,
  markedAtCut,
  noteRunEndsWithAccount,
  pauseAccountWork,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * 给原来用邮箱注册的人绑定熊宝账号，对着真数据库和假的 AIGC：两边都要证明是本人，冲突就拒绝，重复和同时来
 * 只有一个结果，原来的数据、登录和套餐都不动。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const SERVICE_KEY = "s".repeat(40);
const APP = "https://work.example";
const PASSWORD = "a-passphrase-long-enough";
const MINUTE = 60_000;
/** 要来回很多轮的几个，机器慢时五秒不够。 */
const SLOW_MS = 30_000;

const aigc = {
  down: false,
  /** 设了的话，下一个答复先算好、再等它放行才送到。 */
  slow: undefined as Promise<void> | undefined,
  exchanges: 0,
  accounts: new Map<
    string,
    {
      userName: string;
      disabled: boolean;
      deleted?: boolean;
      expired?: boolean;
    }
  >(),
  tickets: new Map<string, string>(),
  members: new Set<string>(),
};
function newAccount(userName = "熊宝用户12345678") {
  const id = randomUUID();
  aigc.accounts.set(id, { userName, disabled: false });
  return id;
}
function ticketFor(id: string) {
  const ticket = randomUUID().replaceAll("-", "").repeat(2);
  aigc.tickets.set(ticket, id);
  return ticket;
}
async function aigcFetch(url: string, init: RequestInit): Promise<Response> {
  if (aigc.down) throw new Error("connect refused");
  const body = JSON.parse(String(init.body)) as Record<string, string>;
  const path = new URL(url).pathname.split("/").at(-1);
  let id = body.userId ?? "";
  if (path === "exchange") {
    aigc.exchanges += 1;
    id = aigc.tickets.get(body.ticket ?? "") ?? "";
    aigc.tickets.delete(body.ticket ?? "");
    if (!id) return Response.json({ message: "票据无效" }, { status: 401 });
  }
  const account = structuredClone(aigc.accounts.get(id));
  const slow = aigc.slow;
  aigc.slow = undefined;
  await slow;
  if (!account) return Response.json({ message: "没有" }, { status: 404 });
  if (account.disabled && path !== "user")
    return Response.json({ message: "停用" }, { status: 403 });
  if (path === "entitlement")
    return Response.json({
      data: { plan: aigc.members.has(id) ? "vip" : "free", expiresAt: null },
    });
  return Response.json({ data: { id, ...account } });
}

let clock = 0;
let ssoRequired = false;
let plansFollowMembership = false;
/** 设了的话，暂停任务那一步出错。 */
let pauseBroken = false;
/** 「登录被收回了」的通知发不发得出去。 */
let noticesSent = true;
const now = () => new Date(Date.now() + clock);
const pauseWork = async (userId: string) => {
  if (pauseBroken) throw new Error("数据库忙");
  await pauseAccountWork({ database, abortRun: async () => {} }, userId);
};

const config = {
  auth: {
    baseUrl: APP,
    secret: "x".repeat(40),
    trustedOrigins: [APP],
    initialAdminEmails: ["boss@acme.test"],
    allowedEmailDomains: ["acme.test"],
    signUp: "open",
  },
  xiongbaoAccount: { only: false },
  keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
} as unknown as DeploymentConfig;
const people = createPeopleStore(database, []);
const auth = createAuth(
  config,
  database,
  (email) => people.isRevoked(email),
  auditStore,
);
const client = createAccountClient({
  url: "https://aigc.example",
  serviceKey: SERVICE_KEY,
  fetch: aigcFetch,
});
const accountSessions = createAccountSessions(auth);
const cancelled: string[] = [];
/** 看板收到的「又在等本人了」。 */
const parked: string[] = [];
const board = {
  needsAction: async ({ approvalId }: { approvalId: string }) => {
    parked.push(approvalId);
  },
  resumed: async () => {},
  finished: async () => {},
} as unknown as TaskProjector;
/** 要真的跑手机任务的那几个测试用。 */
let tasks: ReturnType<typeof createPhoneTaskRunner> | undefined;
const serviceDeps: Parameters<typeof createAccountService>[0] = {
  database,
  client,
  createUser: accountSessions.createUser,
  auditStore,
  plans: new Map([["vip", "pro"]]),
  ssoRequired: async () => ssoRequired,
  onDisabled: async (userId) => {
    cancelled.push(userId);
    if (noticesSent) await announceSessionEnded(database, userId);
    await (tasks ?? store).cancel(userId);
  },
  pauseWork,
  takeBackUndone: (transaction, userId) =>
    takeBackUndone(transaction, userId, board),
  now,
};
const service = createAccountService(serviceDeps);
const proof = createLinkProof(auth);
const linking = createAccountLinking({
  database,
  client,
  passwordMatches: proof.passwordMatches,
  ssoRequired: async () => ssoRequired,
  get plansFollowMembership() {
    return plansFollowMembership;
  },
  pauseWork,
  now,
});
const app = new Hono()
  .route(
    ACCOUNT_ROUTE,
    createAccountRoutes({
      service,
      openSession: accountSessions.openSession,
      loginUrl: "https://aigc.example/?open=employee",
      appUrl: APP,
      linking: createLinkArrival({
        linking,
        sessionOf: proof.sessionOf,
        appUrl: APP,
      }),
    }),
  )
  .route(
    `${ACCOUNT_ROUTE}/link`,
    createLinkRoutes({
      linking,
      requireUser: (context, next) => requireUser(context, next),
      sessionOf: proof.sessionOf,
      appUrl: APP,
    }),
  );
const requireUser = createRequireUser(
  auth as unknown as AuthService,
  createRoleRepository(database),
);
/** 开着的页面，照 `index.ts` 的接法：真的登录、真的数据库通知。 */
const hub = createChannelEventHub(async (signIn, userId) => {
  const session = await asPlatform(() =>
    auth.api.getSession({
      headers: signIn,
      query: { disableCookieCache: true, disableRefresh: true },
    }),
  );
  return session?.user.id === userId;
});
const pages = new Hono<{ Bindings: { server: unknown } }>().route(
  "/api/channels",
  createChannelRoutes({} as ChannelStore, requireUser, hub),
);
const site = Bun.serve({
  port: 0,
  fetch: (request, server) => pages.fetch(request, { server }),
  websocket,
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

const stateOf = (response: Response) =>
  new URL(response.headers.get("location") ?? "").searchParams.get("state");

const preferences = createUserPreferencesStore(database);

/** 本人在网页上，用这种登录在操作。 */
const present = <T>(
  userId: string,
  via: SignedInWith,
  work: () => Promise<T>,
): Promise<T> =>
  withSignInFrame(
    async () => ({ userId, via }),
    () => runAsTenant(userId, work),
  );

/** 一个浏览器：自己的 cookie，自己的登录。 */
function browser() {
  const jar = new Map<string, string>();
  /** 页面上写着要绑的那个账号。 */
  let shown = "none";
  const keep = (response: Response) => {
    for (const each of response.headers.getSetCookie()) {
      const [pair = "", ...rest] = each.split(";");
      const at = pair.indexOf("=");
      const gone = rest.some((part) => /^\s*max-age=0$/i.test(part));
      if (gone) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  };
  const headers = () => ({
    cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    origin: APP,
    "content-type": "application/json",
  });
  const auths = async (path: string, body: unknown) =>
    keep(
      await asPlatform(async () =>
        auth.handler(
          new Request(`${APP}/api/auth${path}`, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify(body),
          }),
        ),
      ),
    );
  const call = async (path: string, body?: unknown) =>
    keep(
      await app.request(`${ACCOUNT_ROUTE}${path}`, {
        headers: headers(),
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
      }),
    );
  const json = async (path: string, body?: unknown) => {
    const response = await call(path, body);
    const text = await response.text();
    return { status: response.status, ...(text ? JSON.parse(text) : {}) };
  };
  const arrive = async (ticket: string, query = "") => {
    const account = aigc.tickets.get(ticket) ?? shown;
    const response = await call(
      `/enter?aigc_ticket=${ticket}&redirect=/${query}`,
    );
    if (!aigc.tickets.has(ticket)) shown = account;
    return response.headers.get("location");
  };
  return {
    jar,
    json,
    call,
    auths,
    signUp: (email: string) =>
      auths("/sign-up/email", { name: "老用户", email, password: PASSWORD }),
    signIn: (email: string) =>
      auths("/sign-in/email", { email, password: PASSWORD }),
    signOut: () => auths("/sign-out", {}),
    whoAmI: async () =>
      (
        await asPlatform(() =>
          auth.api.getSession({ headers: new Headers(headers()) }),
        )
      )?.user.id,
    /** 去 AIGC 登录一趟，带着票据和 `state` 回来，答落到哪一页。 */
    enter: async (ticket: string) => {
      const linking = jar.has("xiongbao_account_link") ? "?link=1" : "";
      const state = stateOf(await call(`/start${linking}`));
      return arrive(ticket, `&state=${state}`);
    },
    /** 直接打开一个带票据的地址，不管是谁给的。 */
    arrive,
    /** 打开一个页面，一直收新消息；答它现在的样子。 */
    open: async () => {
      const page = { got: [] as string[], open: false };
      const socket = new WebSocket(
        `ws://localhost:${site.port}/api/channels/events`,
        { headers: headers() } as unknown as string[],
      );
      const settled = Promise.withResolvers<void>();
      socket.onopen = () => {
        page.open = true;
        settled.resolve();
      };
      socket.onmessage = ({ data }) => {
        page.got.push(JSON.parse(String(data)).lastMessage);
      };
      socket.onclose = () => {
        page.open = false;
        settled.resolve();
      };
      await settled.promise;
      return page;
    },
    start: (password: string | null = PASSWORD) =>
      json("/link/start", password === null ? {} : { password }),
    confirm: (account = shown) => json("/link/confirm", { account }),
    status: async () => (await json("/link")).link,
  };
}
const CONFIRM_PAGE = `${APP}/settings#xiongbao-account`;
const backWith = (problem: string) =>
  `${APP}/settings?link=${problem}#xiongbao-account`;

const made: string[] = [];
async function oldUser() {
  const email = `old-${randomUUID()}@acme.test`;
  const own = browser();
  expect((await own.signUp(email)).status).toBe(200);
  const id = await own.whoAmI();
  if (!id) throw new Error("not signed in");
  made.push(id);
  return { ...own, id, email };
}
/** 走到「等本人确认」这一步。 */
async function ready(accountId: string) {
  const user = await oldUser();
  expect((await user.start()).status).toBe(200);
  expect(await user.enter(ticketFor(accountId))).toBe(CONFIRM_PAGE);
  return user;
}
const holderOf = async (accountId: string) =>
  asPlatform(async () => {
    const [link] = await database
      .select()
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.accountId, accountId));
    return link?.userId;
  });
const autoUserOf = async (accountId: string) =>
  asPlatform(async () => {
    const [user] = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, `xb-${accountId}@account.xiongbao.invalid`));
    return user?.id;
  });
const phoneTask = async (ownerId: string) =>
  (
    await store.create(ownerId, {
      requestId: randomUUID(),
      kind: "research",
      request: "查一下明天北京的天气",
    })
  ).task;
const linkedEvents = (userId: string) =>
  runAsTenant(userId, async () =>
    database
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.tenantId, userId),
          eq(auditEvents.eventType, "identity.linked"),
        ),
      ),
  );

/** 他原来的账户里有什么：人、登录方式、员工、套餐、要求。 */
const belongingsOf = (userId: string) =>
  asPlatform(async () => ({
    user: await database.select().from(users).where(eq(users.id, userId)),
    login: await database
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId)),
    agents: await runAsTenant(userId, async () =>
      database.select().from(agents).where(eq(agents.tenantId, userId)),
    ),
    plan: await database
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, userId)),
    instructions: await database
      .select()
      .from(userInstructions)
      .where(eq(userInstructions.userId, userId)),
  }));

let releaseRoleWriter: (() => Promise<void>) | undefined;
const signInDeps: Parameters<typeof configureSignIn>[0] = {
  database,
  signedIn: (headers) => asPlatform(() => auth.api.getSession({ headers })),
};
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
  configureSignIn(signInDeps);
});
beforeEach(() => {
  clock = 0;
  ssoRequired = false;
  plansFollowMembership = false;
  noticesSent = true;
  pauseBroken = false;
  aigc.down = false;
  cancelled.length = 0;
  parked.length = 0;
  tasks = undefined;
});
afterAll(async () => {
  configureSignIn({});
  await site.stop(true);
  await asPlatform(async () => {
    const emails = [...aigc.accounts.keys()].map(
      (id) => `xb-${id}@account.xiongbao.invalid`,
    );
    if (made.length > 0)
      await database.delete(users).where(inArray(users.id, made));
    await database.delete(users).where(inArray(users.email, emails));
    await database
      .delete(revokedAccess)
      .where(inArray(revokedAccess.email, emails));
    await database
      .delete(verifications)
      .where(sql`${verifications.id} like 'xiongbao-link%'`);
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

test("绑好后用熊宝账号进的就是原来的工作区，原来的数据、密码和套餐都没动", async () => {
  const id = newAccount("小王");
  const user = await oldUser();
  await runAsTenant(user.id, async () => {
    await database
      .update(subscriptions)
      .set({ planId: "pro" })
      .where(eq(subscriptions.tenantId, user.id));
    await database
      .insert(userInstructions)
      .values({ userId: user.id, instructions: "一直用中文" });
  });
  const snapshot = () => belongingsOf(user.id);
  const before = await snapshot();
  expect(await user.status()).toEqual({
    account: null,
    native: false,
    password: true,
    pending: null,
    ssoRequired: false,
  });

  const started = await user.start();
  expect(started).toEqual({
    status: 200,
    next: "/api/xiongbao-account/start?link=1",
  });
  const login = await user.call("/start?link=1");
  expect(login.headers.get("location")).toBe(
    `https://aigc.example/?open=employee&state=${stateOf(login)}`,
  );
  expect(await user.enter(ticketFor(id))).toBe(CONFIRM_PAGE);
  // 带票据回来只是记下账号：没有绑上，没有换人登录，也没有建新用户。
  expect((await user.status()).pending).toEqual({ id, userName: "小王" });
  expect(await user.whoAmI()).toBe(user.id);
  expect(await holderOf(id)).toBeUndefined();
  expect(await autoUserOf(id)).toBeUndefined();

  expect(await user.confirm()).toEqual({
    status: 200,
    account: { userName: "小王" },
  });
  expect(await snapshot()).toEqual(before);
  expect(await user.status()).toMatchObject({
    account: { userName: "小王", disabled: false },
    pending: null,
  });
  expect(await linkedEvents(user.id)).toHaveLength(1);

  // 两种登录进的是同一个人；套餐不会被会员档位改回免费。
  const elsewhere = browser();
  expect(await elsewhere.enter(ticketFor(id))).toBe(`${APP}/`);
  expect(await elsewhere.whoAmI()).toBe(user.id);
  const again = browser();
  await again.signIn(user.email);
  expect(await again.whoAmI()).toBe(user.id);
  const after = await snapshot();
  expect({ ...after, user: [] }).toEqual({ ...before, user: [] });
  expect(await autoUserOf(id)).toBeUndefined();
  // 手机那边认的也是原来的人。
  expect((await service.resolve(id)).userId).toBe(user.id);
  expect((await phoneTask(user.id)).ownerUserId).toBe(user.id);
});

test("同名同邮箱不会自动关联，不绑就是两个人", async () => {
  const user = await oldUser();
  const id = newAccount(user.email);
  const other = browser();
  await other.enter(ticketFor(id));
  expect(await other.whoAmI()).not.toBe(user.id);
  expect((await user.status()).account).toBeNull();
});

test("原来的账户要登录着、密码要对；少一样都开始不了", async () => {
  expect((await browser().start()).status).toBe(401);
  expect((await browser().confirm()).status).toBe(401);
  const user = await oldUser();
  for (const wrong of ["not-the-password", "", null])
    expect(await user.start(wrong)).toMatchObject({
      status: 403,
      code: "password",
    });
  // 没拿到口令，回来的票据就是平常登录，不会记到谁头上。
  expect(user.jar.has("xiongbao_account_link")).toBe(false);
  expect(await user.confirm()).toMatchObject({ status: 409, code: "expired" });
  expect((await user.status()).account).toBeNull();
});

test("猜密码最多五次，同时猜也一样；过了时限才能再试", async () => {
  const user = await oldUser();
  const guesses = await Promise.all(
    Array.from({ length: 12 }, () => user.start("not-the-password")),
  );
  expect(guesses.filter((each) => each.code === "password")).toHaveLength(5);
  expect(guesses.filter((each) => each.status === 429)).toHaveLength(7);
  expect((await user.start()).status).toBe(429);
  clock = 16 * MINUTE;
  expect((await user.start()).status).toBe(200);
});

test("没有密码的人要刚刚登录过", async () => {
  const user = await oldUser();
  await asPlatform(() =>
    database.delete(accounts).where(eq(accounts.userId, user.id)),
  );
  expect((await user.status()).password).toBe(false);
  expect((await user.start(null)).status).toBe(200);
  clock = 11 * MINUTE;
  expect(await user.start(null)).toMatchObject({
    status: 403,
    code: "sign_in_again",
  });
});

test("没去 AIGC 证明熊宝账号的，确认不了", async () => {
  const user = await oldUser();
  await user.start();
  expect(await user.confirm()).toMatchObject({
    status: 409,
    code: "account_changed",
  });
  // 编的、用过的票据一样不算。
  await user.start();
  expect(await user.enter("f".repeat(64))).toBe(backWith("expired"));
  await user.start();
  expect(await user.enter("short")).toBe(backWith("expired"));
  expect((await user.status()).account).toBeNull();
});

test("发起、换票、确认必须是同一次登录，别人拿到口令也没用", async () => {
  const id = newAccount();
  const user = await ready(id);
  const token = user.jar.get("xiongbao_account_link") ?? "";
  expect(token).toHaveLength(64);

  const thief = await oldUser();
  thief.jar.set("xiongbao_account_link", token);
  expect((await thief.status()).pending).toBeNull();
  expect((await thief.confirm()).code).toBe("expired");
  expect(await holderOf(id)).toBeUndefined();

  // 同一个人的另一次登录也不行，而且这次绑定就此作废。
  const second = browser();
  await second.signIn(user.email);
  second.jar.set("xiongbao_account_link", token);
  expect((await second.status()).pending).toBeNull();
  const ticket = ticketFor(id);
  expect(await second.enter(ticket)).toBe(backWith("expired"));
  expect(aigc.tickets.has(ticket)).toBe(true);
  second.jar.set("xiongbao_account_link", token);
  expect((await second.confirm()).code).toBe("expired");
  expect((await user.confirm()).code).toBe("expired");

  // 发起以后退出登录，旧口令就没用了。
  const left = await ready(id);
  await left.signOut();
  await left.signIn(left.email);
  expect((await left.confirm()).code).toBe("expired");
  expect(await holderOf(id)).toBeUndefined();
});

test("把自己的绑定口令放进别人的浏览器，得不到别人的熊宝账号", async () => {
  const id = newAccount("受害者");
  const attacker = await oldUser();
  await attacker.start();
  const token = attacker.jar.get("xiongbao_account_link") ?? "";
  const untouched = async (ticket: string) => {
    expect(aigc.tickets.has(ticket)).toBe(true);
    expect((await attacker.status()).pending).toBeNull();
    expect((await attacker.confirm(id)).status).toBe(409);
    expect(await holderOf(id)).toBeUndefined();
  };

  // 没登录的，点开绑定那一步：回登录页，不去 AIGC。
  const visitor = browser();
  visitor.jar.set("xiongbao_account_link", token);
  expect((await visitor.call("/start?link=1")).headers.get("location")).toBe(
    `${APP}/sign?account=link`,
  );
  // 登录着别的账户的，点开绑定那一步：说已经过期，也不去 AIGC。
  const victim = await oldUser();
  victim.jar.set("xiongbao_account_link", token);
  expect((await victim.call("/start?link=1")).headers.get("location")).toBe(
    backWith("expired"),
  );
  // 去绑定的 cookie 也一起放：带着对得上的 state 回来，还是不换票。
  const state = "a".repeat(64);
  victim.jar.set("xiongbao_account_state", `link.${state}`);
  const ticket = ticketFor(id);
  expect(await victim.arrive(ticket, `&state=${state}`)).toBe(
    backWith("expired"),
  );
  expect(await victim.whoAmI()).toBe(victim.id);
  await untouched(ticket);

  // 连登录也一起放进去：账号记下了，但新口令只在登录过熊宝账号的那个浏览器里，别处确认不了。
  const planted = browser();
  for (const [name, value] of attacker.jar) planted.jar.set(name, value);
  expect(await planted.enter(ticketFor(id))).toBe(CONFIRM_PAGE);
  expect((await attacker.status()).pending).toBeNull();
  expect((await attacker.confirm(id)).code).toBe("expired");
  expect(await holderOf(id)).toBeUndefined();
});

test("两个标签页停在不同的账号上：点哪个页面，就只认那个页面写着的账号", async () => {
  const [first, second] = [newAccount("甲"), newAccount("乙")];
  const user = await ready(first);
  await user.start();
  // 另一个标签页刚重新开始，还没回来。
  expect((await user.confirm(first)).code).toBe("account_changed");
  expect(await user.enter(ticketFor(second))).toBe(CONFIRM_PAGE);
  expect((await user.confirm(first)).code).toBe("account_changed");
  expect(await user.json("/link/confirm", {})).toMatchObject({
    code: "account_changed",
  });
  expect(await holderOf(first)).toBeUndefined();
  expect(await holderOf(second)).toBeUndefined();
  // 没有作废，看清以后还能确认。
  expect((await user.status()).pending).toEqual({ id: second, userName: "乙" });
  expect((await user.confirm(second)).status).toBe(200);
  expect(await holderOf(second)).toBe(user.id);
  expect((await user.confirm(first)).code).toBe("already_linked");
});

test("去绑定的那一趟回来，绑不成也不会登录成别的用户", async () => {
  const id = newAccount();
  const user = await ready(newAccount("选错的"));
  // 一个标签页重新开始、去了 AIGC，另一个标签页点了取消。
  await user.start();
  const state = stateOf(await user.call("/start?link=1"));
  await user.call("/link/cancel", {});
  expect(await user.arrive(ticketFor(id), `&state=${state}`)).toBe(
    backWith("expired"),
  );
  expect(await user.whoAmI()).toBe(user.id);
  // 没有发起过的，也不当成登录。
  expect((await user.call("/start?link=1")).headers.get("location")).toBe(
    backWith("expired"),
  );

  // 去了 AIGC，原来的账户在别处退出了。
  await user.start();
  const other = stateOf(await user.call("/start?link=1"));
  await user.signOut();
  expect(await user.arrive(ticketFor(id), `&state=${other}`)).toBe(
    `${APP}/sign?account=link`,
  );
  expect(await user.whoAmI()).toBeUndefined();
  expect(await autoUserOf(id)).toBeUndefined();
});

test("回来那一步重复几遍、响应丢了重来，都还等着确认", async () => {
  const id = newAccount("小王");
  const user = await oldUser();
  await user.start();
  const query = `&state=${stateOf(await user.call("/start?link=1"))}`;
  const cookies = new Map(user.jar);
  const ticket = ticketFor(id);
  const again = async () => {
    for (const [name, value] of cookies) user.jar.set(name, value);
    return user.arrive(ticket, query);
  };
  expect(await again()).toBe(CONFIRM_PAGE);
  const token = user.jar.get("xiongbao_account_link");
  expect(token).not.toBe(cookies.get("xiongbao_account_link"));
  // 响应没收到，浏览器手里还是原来的 cookie。
  expect(await again()).toBe(CONFIRM_PAGE);
  expect(user.jar.get("xiongbao_account_link")).toBe(token);
  expect((await user.confirm(id)).status).toBe(200);

  // 同时回来好几个：不管哪个最后答，都还能确认。
  for (let round = 0; round < 6; round += 1) {
    const account = newAccount();
    const each = await oldUser();
    await each.start();
    const own = `&state=${stateOf(await each.call("/start?link=1"))}`;
    const one = ticketFor(account);
    await Promise.all([1, 2, 3].map(() => each.arrive(one, own)));
    expect((await each.status()).pending).toMatchObject({ id: account });
    expect((await each.confirm(account)).status).toBe(200);
  }
});

test("没绑成以后留下的 cookie，不耽误再从 AIGC 点进来登录", async () => {
  /** 从 AIGC 直接点进来：没有 state，自己补走一趟。 */
  const direct = async (user: ReturnType<typeof browser>, account: string) => {
    const login = new URL((await user.arrive(ticketFor(account))) ?? "");
    return user.arrive(
      ticketFor(account),
      `&state=${login.searchParams.get("state")}`,
    );
  };
  // 被拒绝以后，去那个账号自己的工作区。
  const taken = newAccount();
  const other = browser();
  await other.enter(ticketFor(taken));
  const otherId = (await other.whoAmI()) ?? "";
  await phoneTask(otherId);
  const refused = await ready(taken);
  expect((await refused.confirm()).code).toBe("account_in_use");
  expect(refused.jar.has("xiongbao_account_link")).toBe(false);
  expect(await direct(refused, taken)).toBe(`${APP}/`);
  expect(await refused.whoAmI()).toBe(otherId);

  // 绑到一半退出，又用邮箱登录；或者换了另一个人登录。
  for (const same of [true, false]) {
    const user = await oldUser();
    await user.start();
    await user.signOut();
    await user.signIn(same ? user.email : (await oldUser()).email);
    const id = newAccount();
    expect(await direct(user, id)).toBe(`${APP}/`);
    expect(await user.whoAmI()).toBe((await holderOf(id)) ?? "");
  }
});

test("绑到一半不要了、也退出了登录，再从 AIGC 点进来就是平常登录", async () => {
  const id = newAccount();
  const user = await oldUser();
  await user.start();
  await user.call("/start?link=1");
  await user.signOut();
  const login = new URL((await user.arrive(ticketFor(id))) ?? "");
  expect(
    await user.arrive(
      ticketFor(id),
      `&state=${login.searchParams.get("state")}`,
    ),
  ).toBe(`${APP}/`);
  expect(await user.whoAmI()).toBe((await holderOf(id)) ?? "");
  expect(await user.whoAmI()).not.toBe(user.id);
});

test("超时才回来或才确认的，不绑也不悄悄登录成新用户", async () => {
  const id = newAccount();
  const user = await ready(id);
  clock = 16 * MINUTE;
  expect((await user.status()).pending).toBeNull();
  expect((await user.confirm()).code).toBe("expired");

  const late = await oldUser();
  await late.start();
  clock = 32 * MINUTE;
  const before = aigc.exchanges;
  expect(await late.enter(ticketFor(id))).toBe(backWith("expired"));
  expect(aigc.exchanges).toBe(before);
  expect(await late.whoAmI()).toBe(late.id);
  expect(await holderOf(id)).toBeUndefined();
  expect(await autoUserOf(id)).toBeUndefined();
  // 从登录页再来，就是平常登录了。
  await late.call("/start");
  await late.enter(ticketFor(id));
  expect(await late.whoAmI()).toBe((await holderOf(id)) ?? "");
});

test("同一个账号再来一趟没事；中途换成另一个账号就整次作废", async () => {
  const [mine, theirs] = [newAccount("我的"), newAccount("别人的")];
  const user = await oldUser();
  await user.start();
  const ticket = ticketFor(mine);
  expect(await user.enter(ticket)).toBe(CONFIRM_PAGE);
  expect(await user.enter(ticket)).toBe(CONFIRM_PAGE);
  expect(await user.enter(ticketFor(mine))).toBe(CONFIRM_PAGE);
  expect(await user.enter(ticketFor(theirs))).toBe(backWith("mismatch"));
  expect((await user.confirm()).code).toBe("expired");
  expect(await holderOf(mine)).toBeUndefined();
  expect(await holderOf(theirs)).toBeUndefined();
});

test("绑定途中打开别人带票据的链接，绑不上他的账号，也打不断自己的", async () => {
  const [mine, theirs] = [newAccount("我的"), newAccount("别人的")];
  const bait = ticketFor(theirs);
  const foreign = stateOf(await browser().call("/start")) ?? "";
  const user = await oldUser();
  await user.start();
  const state = stateOf(await user.call("/start?link=1"));

  // 链接里没有 state：不用那张票据，自己再走一趟，还是在绑定。
  const again = new URL((await user.arrive(bait)) ?? "");
  expect(again.origin).toBe("https://aigc.example");
  expect(again.searchParams.get("state")).not.toBe(state);
  expect((await user.status()).pending).toBeNull();
  const query = `&state=${again.searchParams.get("state")}`;
  const ticket = ticketFor(mine);
  expect(await user.arrive(ticket, query)).toBe(CONFIRM_PAGE);
  // 刷新回来那一页，或者这时再点开那个链接：等确认的还是自己的账号。
  for (const [each, with_] of [
    [ticket, query],
    [bait, `&state=${foreign}`],
    [bait, "&state="],
  ] as const) {
    expect(await user.arrive(each, with_)).toBe(CONFIRM_PAGE);
    expect((await user.status()).pending).toMatchObject({ id: mine });
  }
  expect((await user.confirm()).account).toEqual({ userName: "我的" });
  expect(await holderOf(mine)).toBe(user.id);

  // 还没有记下账号时，带着别人的 state 来：不绑，也不登录成他。
  const other = await oldUser();
  await other.start();
  await other.call("/start?link=1");
  expect(await other.arrive(bait, `&state=${foreign}`)).toBe(
    backWith("expired"),
  );
  expect(await other.whoAmI()).toBe(other.id);
  expect(await holderOf(theirs)).toBeUndefined();
  expect(await autoUserOf(theirs)).toBeUndefined();
  // 那张票据从头到尾没有拿去换。
  expect(aigc.tickets.has(bait)).toBe(true);
});

test("AIGC 没把 state 带回来：补走一趟还是没有，就回设置页说过期", async () => {
  const id = newAccount();
  const user = await oldUser();
  await user.start();
  await user.call("/start?link=1");
  const ticket = ticketFor(id);
  expect(new URL((await user.arrive(ticket)) ?? "").origin).toBe(
    "https://aigc.example",
  );
  expect(await user.arrive(ticket)).toBe(backWith("expired"));
  expect(await user.whoAmI()).toBe(user.id);
  expect(aigc.tickets.has(ticket)).toBe(true);
  expect(await autoUserOf(id)).toBeUndefined();
});

test("账号停用或 AIGC 连不上，回设置页说明原因，不绑", async () => {
  const id = newAccount();
  const user = await oldUser();
  await user.start();
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  expect(await user.enter(ticketFor(id))).toBe(backWith("disabled"));
  account.disabled = false;
  // 退回 AIGC 那一页换个账号再来：还是说绑定的事，不说登录的事。
  expect(await user.arrive(ticketFor(id), `&state=${"a".repeat(64)}`)).toBe(
    backWith("expired"),
  );
  await user.start();
  aigc.down = true;
  expect(await user.enter(ticketFor(id))).toBe(backWith("unavailable"));
  expect((await user.confirm()).status).toBe(409);
  expect(await holderOf(id)).toBeUndefined();
});

test("取消，或中途改成平常登录，都放下这次绑定", async () => {
  const id = newAccount();
  const user = await ready(id);
  expect((await user.call("/link/cancel", {})).status).toBe(204);
  expect((await user.status()).pending).toBeNull();
  expect((await user.confirm()).code).toBe("expired");

  const other = await oldUser();
  await other.start();
  await other.call("/start");
  await other.enter(ticketFor(id));
  expect(await other.whoAmI()).toBe((await holderOf(id)) ?? "");
  expect(await other.whoAmI()).not.toBe(other.id);
});

test("一边已经对应着别人就拒绝，两边都不变", async () => {
  const [first, second] = [newAccount(), newAccount()];
  const owner = await ready(first);
  await owner.confirm();
  // 账号已经是别人的。
  const late = await ready(first);
  expect(await late.confirm()).toMatchObject({
    status: 409,
    code: "account_taken",
  });
  expect(await holderOf(first)).toBe(owner.id);
  expect((await late.status()).account).toBeNull();
  // 人已经绑了别的账号。
  expect((await owner.start()).code).toBe("already_linked");
  // 用熊宝账号登录建的工作区没有原来的登录可绑。
  const native = browser();
  await native.enter(ticketFor(second));
  expect(await native.status()).toMatchObject({ native: true });
  expect((await native.start(null)).code).toBe("already_linked");
});

test("先用熊宝账号登录过、还没用的空工作区让出账号，人和内容都留着", async () => {
  const id = newAccount();
  const empty = browser();
  await empty.enter(ticketFor(id));
  const emptyId = (await empty.whoAmI()) ?? "";
  // 手机只查过次数，也不算用过。
  await store.usage(emptyId);
  const user = await ready(id);
  expect((await user.confirm()).status).toBe(200);
  expect(await holderOf(id)).toBe(user.id);
  expect(await empty.whoAmI()).toBeUndefined();
  expect(await autoUserOf(id)).toBe(emptyId);
  expect(
    await runAsTenant(emptyId, async () =>
      database.select().from(agents).where(eq(agents.tenantId, emptyId)),
    ),
  ).toHaveLength(1);
  await empty.enter(ticketFor(id));
  expect(await empty.whoAmI()).toBe(user.id);

  // 原来的账户以后删掉了，这个账号还能回到让出来的那个工作区。
  await asPlatform(() => database.delete(users).where(eq(users.id, user.id)));
  const back = browser();
  expect(await back.enter(ticketFor(id))).toBe(`${APP}/`);
  expect(await back.whoAmI()).toBe(emptyId);
});

test(
  "新工作区里已经有东西就不绑，那边照常能用",
  async () => {
    const uses: ((userId: string) => Promise<unknown>)[] = [
      (userId) => phoneTask(userId),
      (userId) =>
        asPlatform(() =>
          database
            .insert(userInstructions)
            .values({ userId, instructions: "叫我老王" }),
        ),
      // 只改过小管家的设定。
      (userId) =>
        runAsTenant(userId, () =>
          database
            .update(agents)
            .set({ name: "老王的分身", updatedAt: new Date() })
            .where(eq(agents.id, `avatar-${userId}`)),
        ),
      // 管理员给过权限，或换过套餐。
      (userId) => asPlatform(() => setRole(database, userId, "admin")),
      (userId) =>
        asPlatform(() =>
          database
            .update(subscriptions)
            .set({ planId: "pro" })
            .where(eq(subscriptions.tenantId, userId)),
        ),
      // 改过个人设置。
      (userId) =>
        runAsTenant(userId, () =>
          preferences.patch(userId, { proactive: "off" }),
        ),
      (userId) =>
        runAsTenant(userId, () =>
          preferences.patch(userId, { workHours: { start: "10:00" } }),
        ),
      // 给这个人另外设了登录方式。
      (userId) =>
        asPlatform(() =>
          database.insert(accounts).values({
            id: randomUUID(),
            accountId: userId,
            providerId: "google",
            userId,
          }),
        ),
    ];
    for (const use of uses) {
      const id = newAccount();
      const other = browser();
      await other.enter(ticketFor(id));
      const otherId = (await other.whoAmI()) ?? "";
      await use(otherId);
      const user = await ready(id);
      expect(await user.confirm()).toMatchObject({
        status: 409,
        code: "account_in_use",
      });
      expect((await user.status()).account).toBeNull();
      expect(await holderOf(id)).toBe(otherId);
      expect(await other.whoAmI()).toBe(otherId);
    }
  },
  SLOW_MS,
);

test("程序自己记的不算用过：时区、名字、引导，跟着会员换的套餐", async () => {
  plansFollowMembership = true;
  const id = newAccount();
  aigc.members.add(id);
  const other = browser();
  await other.enter(ticketFor(id));
  const otherId = (await other.whoAmI()) ?? "";
  await asPlatform(async () => {
    await preferences.patch(otherId, { browserTimeZone: "Asia/Shanghai" });
    await preferences.claimStarterTour(otherId, "a-channel");
    await createProfileStore(database).save(otherId, "小王");
  });
  const [plan] = await runAsTenant(otherId, async () =>
    database
      .select({ id: subscriptions.planId })
      .from(subscriptions)
      .where(eq(subscriptions.tenantId, otherId)),
  );
  expect(plan?.id).toBe("pro");
  const user = await ready(id);
  expect((await user.confirm()).status).toBe(200);
  expect(await holderOf(id)).toBe(user.id);
});

test("那边正在写的内容，等它写完再看，不会丢在进不去的工作区里", async () => {
  const id = newAccount();
  const other = browser();
  await other.enter(ticketFor(id));
  const otherId = (await other.whoAmI()) ?? "";
  const user = await ready(id);
  const written = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const writing = asPlatform(() =>
    database.transaction(async (transaction) => {
      await transaction
        .insert(userInstructions)
        .values({ userId: otherId, instructions: "叫我老王" });
      written.resolve();
      await finish.promise;
    }),
  );
  await written.promise;
  const confirming = user.confirm();
  await Bun.sleep(150);
  finish.resolve();
  await writing;
  expect((await confirming).code).toBe("account_in_use");
  expect(await holderOf(id)).toBe(otherId);
  expect(await other.whoAmI()).toBe(otherId);
});

test("管理员停用的新工作区不会借绑定绕过去", async () => {
  const id = newAccount();
  await browser().enter(ticketFor(id));
  const stopped = (await holderOf(id)) ?? "";
  await suspendTenant(database, stopped, { id: "an-admin" });
  const user = await ready(id);
  expect((await user.confirm()).code).toBe("account_taken");
  expect(await holderOf(id)).toBe(stopped);
});

test("本人注销过的工作区用过的：说清已经有内容、绑不了，不叫他去请管理员恢复", async () => {
  const id = newAccount();
  await browser().enter(ticketFor(id));
  const closed = (await holderOf(id)) ?? "";
  await asPlatform(() =>
    database
      .insert(userInstructions)
      .values({ userId: closed, instructions: "叫我老王" }),
  );
  await suspendTenant(database, closed, { id: SELF_CLOSURE });
  const user = await ready(id);
  expect((await user.confirm()).code).toBe("account_in_use");
  expect(await holderOf(id)).toBe(closed);
});

test("本人注销过的空工作区不让出账号，说清要请管理员恢复；恢复以后照常绑", async () => {
  const id = newAccount();
  await browser().enter(ticketFor(id));
  const closed = (await holderOf(id)) ?? "";
  await suspendTenant(database, closed, { id: SELF_CLOSURE });
  const user = await ready(id);
  expect(await user.confirm()).toMatchObject({
    status: 409,
    code: "account_closed",
  });
  expect(await holderOf(id)).toBe(closed);
  // 这次绑定就此结束，不留着反复点。
  expect((await user.status()).pending).toBeNull();

  await restoreTenant(database, closed);
  await user.start();
  await user.enter(ticketFor(id));
  expect((await user.confirm()).status).toBe(200);
  expect(await holderOf(id)).toBe(user.id);
});

test("重复点、几个请求一起确认，只绑一次，答的都一样", async () => {
  const id = newAccount("小李");
  const user = await ready(id);
  const cookie = new Map(user.jar);
  const answers = await Promise.all(
    Array.from({ length: 8 }, () => {
      const tab = { ...user };
      return tab.confirm();
    }),
  );
  for (const each of answers)
    expect(each).toEqual({ status: 200, account: { userName: "小李" } });
  // 响应丢了，用原来的 cookie 再点一次也还是成功。
  for (const [name, value] of cookie) user.jar.set(name, value);
  expect((await user.confirm()).status).toBe(200);
  expect(await linkedEvents(user.id)).toHaveLength(1);
});

test(
  "两个人同时绑同一个账号，只有一个成",
  async () => {
    for (let round = 0; round < 6; round += 1) {
      const id = newAccount();
      // 一半的回合里账号还占着一个空工作区。
      if (round % 2 === 0) await browser().enter(ticketFor(id));
      const rivals = await Promise.all([ready(id), ready(id), ready(id)]);
      const answers = await Promise.all(rivals.map((each) => each.confirm()));
      const won = answers.findIndex((each) => each.status === 200);
      expect(answers.filter((each) => each.status === 200)).toHaveLength(1);
      expect(
        answers.filter((each) => each.code === "account_taken"),
      ).toHaveLength(2);
      expect(await holderOf(id)).toBe(rivals[won]?.id ?? "");
    }
  },
  SLOW_MS,
);

test(
  "绑定、第一次登录和手机派任务撞在一起：账号只归一个人，任务不会丢在没人进得去的地方",
  async () => {
    const seen = new Set<string>();
    for (let round = 0; round < 12; round += 1) {
      const id = newAccount();
      const user = await ready(id);
      const visitor = browser();
      const fromPhone = async () => {
        const { userId } = await service.resolve(id);
        return phoneTask(userId);
      };
      const [bound, , task] = await Promise.allSettled([
        Bun.sleep(round % 4).then(() => user.confirm()),
        visitor.enter(ticketFor(id)),
        Bun.sleep(round % 3).then(fromPhone),
      ]);
      if (bound.status !== "fulfilled") throw bound.reason;
      const holder = await holderOf(id);
      const { status, code } = bound.value;
      seen.add(code ?? "ok");
      if (status === 200) expect(holder).toBe(user.id);
      else expect(code).toBe("account_in_use");
      // 派成了的任务一定在账号现在对应的人那里。
      const auto = await autoUserOf(id);
      const tasks = await asPlatform(async () =>
        database
          .select({ owner: phoneTasks.ownerUserId })
          .from(phoneTasks)
          .where(inArray(phoneTasks.ownerUserId, [user.id, auto ?? "none"])),
      );
      for (const { owner } of tasks) expect(owner).toBe(holder ?? "");
      if (task.status === "fulfilled") expect(tasks).toHaveLength(1);
      // 同时在登录的那个浏览器，要么进了账号现在对应的人，要么没进去，不会落在让出来的空工作区里。
      expect([holder, undefined]).toContain(await visitor.whoAmI());
      // 不管谁先谁后，再来一次都进同一个地方。
      const later = browser();
      await later.enter(ticketFor(id));
      expect(await later.whoAmI()).toBe(holder ?? "");
    }
    expect(seen.has("ok")).toBe(true);
  },
  SLOW_MS,
);

test("绑定后熊宝账号停用：退出登录、停任务，但原来的登录照常；恢复后两边都能进", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  clock = 4 * MINUTE;
  await service.sweep();
  expect(await user.whoAmI()).toBeUndefined();
  expect(cancelled).toEqual([user.id]);
  const visitor = browser();
  expect(await visitor.enter(ticketFor(id))).toBe(
    `${APP}/sign?account=disabled`,
  );
  await expect(service.resolve(id)).rejects.toThrow("disabled");

  await user.signIn(user.email);
  expect(await user.whoAmI()).toBe(user.id);
  expect((await user.status()).account).toMatchObject({ disabled: true });
  // 后面的巡查不会反复把他踢出去。
  clock = 8 * MINUTE;
  await service.sweep();
  expect(await user.whoAmI()).toBe(user.id);

  account.disabled = false;
  expect(await visitor.enter(ticketFor(id))).toBe(`${APP}/`);
  expect(await visitor.whoAmI()).toBe(user.id);
  expect((await user.status()).account).toMatchObject({ disabled: false });
});

test.each([
  ["停用", {}],
  ["注销，还能恢复", { deleted: true }],
  ["注销，过了恢复期限", { deleted: true, expired: true }],
])(
  "绑着的熊宝账号断开（%s）：断开前的登录全部作废，原邮箱账户、密码和内容都在",
  async (_how, state) => {
    const id = newAccount();
    const user = await ready(id);
    await user.confirm();
    await runAsTenant(user.id, async () =>
      database
        .insert(userInstructions)
        .values({ userId: user.id, instructions: "一直用中文" }),
    );
    const task = await phoneTask(user.id);
    // 断开前：两台用邮箱登录着，一台用熊宝账号登录着，还有一张没用的票据。
    const [byEmail, byAccount] = [browser(), browser()];
    await byEmail.signIn(user.email);
    await byAccount.enter(ticketFor(id));
    const unused = ticketFor(id);
    const olds = [user, byEmail, byAccount];
    for (const old of olds) expect(await old.whoAmI()).toBe(user.id);
    const before = await belongingsOf(user.id);

    aigc.accounts.set(id, { userName: "已注销", disabled: true, ...state });
    expect(await service.check(id)).toBe("closed");

    const rows = await asPlatform(async () =>
      database.select().from(sessions).where(eq(sessions.userId, user.id)),
    );
    expect(rows).toEqual([]);
    expect(await belongingsOf(user.id)).toEqual(before);
    for (const old of olds) {
      expect(await old.whoAmI()).toBeUndefined();
      expect((await old.call("/link")).status).toBe(401);
    }
    const late = browser();
    expect(await late.enter(unused)).toBe(`${APP}/sign?account=disabled`);
    expect(await late.whoAmI()).toBeUndefined();
    await expect(service.resolve(id)).rejects.toThrow("disabled");
    expect((await store.get(user.id, task.id))?.status).toBe("cancelled");

    // 原来的邮箱和密码照常登录，进的还是原来的账户；断开前的登录不会跟着活过来，再来的通知也不会把他踢出去。
    const back = browser();
    expect((await back.signIn(user.email)).status).toBe(200);
    expect(await service.check(id)).toBe("closed");
    expect(await back.whoAmI()).toBe(user.id);
    for (const old of olds) expect(await old.whoAmI()).toBeUndefined();
    // 登录会记一笔上次登录的时间，别的都没动。
    const after = await belongingsOf(user.id);
    expect({ ...after, user: [] }).toEqual({ ...before, user: [] });
  },
);

/** 员工回了一句，像 `recordActivity` 那样告诉这些人开着的页面。 */
const reply = (memberIds: string[], lastMessage: string) =>
  asPlatform(() =>
    notifyChannelActivity(database, {
      channelId: "channel",
      memberIds,
      lastMessage,
      lastMessageAt: new Date().toISOString(),
      lastMessageAgentId: "agent",
    }),
  );
async function until(done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("等不到");
    await Bun.sleep(10);
  }
}

test.each([
  ["通知送到了", true],
  ["通知丢了，靠自己再查一遍", false],
])(
  "断开前就开着的页面，断开后一条新消息也收不到（%s）",
  async (_how, sent) => {
    const id = newAccount();
    const user = await ready(id);
    await user.confirm();
    await runAsTenant(user.id, async () =>
      database.insert(pushDevices).values({
        id: randomUUID(),
        ownerUserId: user.id,
        token: `ExponentPushToken[${randomUUID()}]`,
        projectId: randomUUID(),
        platform: "android",
      }),
    );
    const byAccount = browser();
    await byAccount.enter(ticketFor(id));
    const other = await oldUser();
    const listener = await startChannelActivityListener(testDatabaseUrl(), hub);
    try {
      const olds = [await user.open(), await byAccount.open()];
      const others = await other.open();
      expect(olds.map(({ open }) => open)).toEqual([true, true]);
      await reply([user.id, other.id], "断开前");
      await until(() => [...olds, others].every(({ got }) => got.length === 1));

      noticesSent = sent;
      aigc.accounts.set(id, { userName: "小王", disabled: true });
      expect(await service.check(id)).toBe("closed");
      if (!sent) await hub.recheckSignIns();
      await until(() => olds.every(({ open }) => !open));

      // 旧页面自己会重连：凭原来的登录连不上。
      expect((await user.open()).open).toBe(false);
      expect((await byAccount.open()).open).toBe(false);
      // 用邮箱重新登录的页面照常收，别人的页面一直没断。
      const back = browser();
      await back.signIn(user.email);
      const fresh = await back.open();
      await reply([user.id, other.id], "断开后");
      await until(() =>
        [fresh, others].every(({ got }) => got.at(-1) === "断开后"),
      );
      await hub.recheckSignIns();
      expect([fresh.open, others.open]).toEqual([true, true]);
      expect(others.got).toEqual(["断开前", "断开后"]);
      expect(olds.map(({ got }) => got)).toEqual([["断开前"], ["断开前"]]);
      // 手机上的推送也停了，跟在手机上退出登录一样。
      expect(
        await runAsTenant(user.id, async () =>
          database
            .select({ enabled: pushDevices.enabled })
            .from(pushDevices)
            .where(eq(pushDevices.ownerUserId, user.id)),
        ),
      ).toEqual([{ enabled: false }]);
    } finally {
      await listener.stop();
    }
  },
  SLOW_MS,
);

/** 桌面端登录：浏览器里发码，桌面端拿码换登录。 */
function desktopApp() {
  const verifier = randomUUID() + randomUUID();
  return {
    code: async (from: ReturnType<typeof browser>) => {
      const asked = new URLSearchParams({
        client_id: "xiongbao-desktop",
        state: "desktop",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      });
      const answer = await from.auths(`/electron/transfer-user?${asked}`, {});
      expect(answer.status).toBe(200);
      return (await answer.json()).electron_authorization_code as string;
    },
    redeem: async (token: string) => {
      const desktop = browser();
      const answer = await desktop.auths("/electron/token", {
        token,
        state: "desktop",
        code_verifier: verifier,
      });
      return [answer.ok, await desktop.whoAmI()];
    },
  };
}

test("让出账号的空工作区，以前发的桌面端登录码登不进去", async () => {
  const id = newAccount();
  const empty = browser();
  await empty.enter(ticketFor(id));
  const emptyId = (await empty.whoAmI()) ?? "";
  const { code, redeem } = desktopApp();
  const [first, second] = [await code(empty), await code(empty)];
  expect(await redeem(first)).toEqual([true, emptyId]);
  const user = await ready(id);
  expect((await user.confirm()).status).toBe(200);
  expect(await redeem(second)).toEqual([false, undefined]);
});

test("断开前开的配对码和绑定码，断开后都不能用；别人的照常，本人再开的也照常", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const other = await oldUser();
  const devices = createDeviceStore(database);
  const chats = createChatAppStore(database);
  const deliveries = createDeliveryStore(database);
  const connectionId = await asPlatform(async () => {
    await database
      .insert(chatConnections)
      .values({ id: randomUUID(), platform: "dingtalk", appId: "cut-codes" })
      .onConflictDoNothing();
    const [connection] = await database
      .select({ id: chatConnections.id })
      .from(chatConnections)
      .where(eq(chatConnections.platform, "dingtalk"));
    return connection?.id ?? "";
  });
  const open = async (userId: string) => {
    const agentId = avatarAgentId(userId);
    const channelId = `cut-codes-${randomUUID()}`;
    return runAsTenant(userId, async () => {
      await database
        .insert(channels)
        .values({ id: channelId, name: "绑定", description: "" });
      await database.insert(identityLinkChallenges).values({
        tokenHash: randomUUID(),
        provider: "slack",
        userId,
        expiresAt: new Date(Date.now() + 5 * MINUTE),
      });
      return {
        userId,
        pair: (await devices.mintPairCode(userId, userId)).code,
        chat: (await chats.createLinkCode({ connectionId, userId })).code,
        delivery: await deliveries.challenge(
          { ownerUserId: userId, channelId, agentId, threadId: channelId },
          "slack",
          null,
        ),
      };
    });
  };
  /** 每种码还能不能用。 */
  const use = async (codes: Awaited<ReturnType<typeof open>>) => {
    const paired = await devices.redeemPairCode({
      code: codes.pair,
      deviceId: randomUUID(),
      name: "电脑",
      platform: null,
    });
    const chat = await chats.redeemLinkCode({
      code: codes.chat,
      connectionId,
      platform: "dingtalk",
      platformUserId: randomUUID(),
    });
    return runAsTenant(codes.userId, async () => [
      paired !== null,
      chat.ok,
      await deliveries.consumeChallenge(codes.delivery, codes.userId),
      (
        await database
          .select()
          .from(identityLinkChallenges)
          .where(eq(identityLinkChallenges.userId, codes.userId))
      ).length > 0,
    ]);
  };
  const [mine, theirs] = [await open(user.id), await open(other.id)];
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  expect(await use(mine)).toEqual([false, false, false, false]);
  expect(await use(theirs)).toEqual([true, true, true, true]);
  expect(await use(await open(user.id))).toEqual([true, true, true, true]);
});

test("断开前拿到的桌面端登录码，断开后换不出新的登录；别人的照常", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const other = await oldUser();
  const { code, redeem } = desktopApp();
  const [first, second, others] = [
    await code(user),
    await code(user),
    await code(other),
  ];
  expect(await redeem(first)).toEqual([true, user.id]);

  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  expect(await redeem(second)).toEqual([false, undefined]);
  expect(await redeem(others)).toEqual([true, other.id]);
});

test("停用前问的「正常」迟到了，不会盖掉停用，也不会把重新登录的人再断开一次", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const late = Promise.withResolvers<void>();
  aigc.slow = late.promise;
  const asking = service.check(id);
  await until(() => aigc.slow === undefined);

  clock += 1000;
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  expect((await user.signIn(user.email)).status).toBe(200);
  late.resolve();
  expect(await asking).toBe("closed");

  clock += 10 * MINUTE;
  await service.sweep();
  expect(await user.whoAmI()).toBe(user.id);
  // 真的恢复了，再问就通。
  aigc.accounts.set(id, { userName: "小王", disabled: false });
  expect(await service.check(id)).toBe("active");
});

test("没绑定过、整个停用的人：迟到的「正常」也放不回来", async () => {
  const id = newAccount();
  const userId = await service.enter(ticketFor(id));
  const late = Promise.withResolvers<void>();
  aigc.slow = late.promise;
  const asking = service.check(id);
  await until(() => aigc.slow === undefined);
  clock += 1000;
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  late.resolve();
  expect(await asking).toBe("closed");
  expect(await isAccessRevoked(database, userId)).toBe(true);
});

test("绑定的老用户停用时撞上迟到的「正常」：只关熊宝账号这条路，人不停，邮箱照常登录", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  // 占着停用名单：核对已经写回「正常」、正要去名单里解开时，停在那里等。
  const list = new Bun.SQL(testDatabaseUrl(), { max: 1 });
  let asking: Promise<string> | undefined;
  await list.begin(async (held) => {
    await held`LOCK TABLE revoked_access IN EXCLUSIVE MODE`;
    asking = service.check(id);
    for (let round = 0; ; round += 1) {
      if (round > 500) throw new Error("核对没有走到解开那一步");
      const [{ waiting }] = await held`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE relation = 'revoked_access'::regclass AND NOT granted`;
      if (waiting > 0) break;
      await Bun.sleep(5);
    }
    clock += 1000;
    aigc.accounts.set(id, { userName: "小王", disabled: true });
    expect(await service.check(id)).toBe("closed");
  });
  await list.close();
  expect(await asking).toBe("closed");
  expect(await isAccessRevoked(database, user.id)).toBe(false);
  expect((await user.signIn(user.email)).status).toBe(200);
  expect(await user.whoAmI()).toBe(user.id);
  expect((await user.status()).account).toMatchObject({ disabled: true });
});

/** 一个每分钟跑的定时任务，记着是用哪种登录安排的。 */
async function routineOf(userId: string, signedInWith: string | null) {
  const id = randomUUID();
  await runAsTenant(userId, () =>
    database.insert(routines).values({
      id,
      ownerUserId: userId,
      agentId: avatarAgentId(userId),
      channelId: randomUUID(),
      instruction: "每天看一眼",
      cron: "* * * * *",
      nextRunAt: new Date(),
      signedInWith,
    }),
  );
  return id;
}
const enabledOf = async (userId: string) =>
  Object.fromEntries(
    (
      await runAsTenant(userId, async () =>
        database
          .select({ id: routines.id, enabled: routines.enabled })
          .from(routines)
          .where(eq(routines.ownerUserId, userId)),
      )
    ).map(({ id, enabled }) => [id, enabled]),
  );

/** 一个等批准的动作；答它的编号。 */
const openAction = async (owner: string) => {
  const runId = randomUUID();
  const args = { path: "说明.txt", contents: "写" };
  const { id } = await runAsTenant(owner, () =>
    createApprovalStore(database).open(
      approvalAction({
        actorId: owner,
        botId: avatarAgentId(owner),
        toolRef: "write_note",
        effect: "write",
        scope: "project",
        args,
        target: { filePath: args.path },
        continuation: {
          runId,
          threadId: `thread-${owner}`,
          toolCallId: randomUUID(),
          toolName: "write_note",
          args,
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      }),
    ),
  );
  return id;
};
const approvedAction = async (owner: string) => {
  const id = await openAction(owner);
  await runAsTenant(owner, () =>
    createApprovalStore(database).decide(owner, id, "allow_once", "web"),
  );
  return id;
};

test("断开时暂停任务那一步出错：通知再来会补上；一直没补上的，账号恢复之前也先暂停，不会自己又跑起来", async () => {
  for (const next of ["通知再来", "账号恢复"]) {
    const id = newAccount();
    const user = await ready(id);
    await user.confirm();
    const byEmail = await routineOf(user.id, "own");
    const byAccount = await routineOf(user.id, "xiongbao");
    const allowed = await approvedAction(user.id);
    pauseBroken = true;
    aigc.accounts.set(id, { userName: "小王", disabled: true });
    await expect(service.check(id)).rejects.toThrow("数据库忙");
    // 出错也不耽误断开。
    expect(await user.whoAmI()).toBeUndefined();
    expect(cancelled).toContain(user.id);
    // 看板上的卡回到等本人，退出登录也记了审计：以后的通知不会再补这两样。
    expect(parked).toContain(allowed);
    expect(
      await runAsTenant(user.id, async () =>
        database
          .select({ type: auditEvents.eventType })
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.tenantId, user.id),
              eq(auditEvents.eventType, "auth.sessions_revoked"),
            ),
          ),
      ),
    ).toHaveLength(1);
    expect(await enabledOf(user.id)).toEqual({
      [byEmail]: true,
      [byAccount]: true,
    });
    pauseBroken = false;
    if (next === "账号恢复")
      aigc.accounts.set(id, { userName: "小王", disabled: false });
    await service.check(id);
    expect(await enabledOf(user.id)).toEqual({
      [byEmail]: true,
      [byAccount]: false,
    });
    // 本人复核以后重新打开的，恢复、再断开都不再动它。
    await runAsTenant(user.id, () =>
      database
        .update(routines)
        .set({ enabled: true, signedInWith: "own" })
        .where(eq(routines.id, byAccount)),
    );
    for (const disabled of [false, true]) {
      aigc.accounts.set(id, { userName: "小王", disabled });
      await service.check(id);
    }
    expect(await enabledOf(user.id)).toEqual({
      [byEmail]: true,
      [byAccount]: true,
    });
  }
});

test("断开时已经批准、还没执行的动作退回重批：原动作和记录都在，写明原因，重新批准才执行；用不到这条的不动", async () => {
  const approvals = createApprovalStore(database);
  const words = createApprovalService(approvals);
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const other = await oldUser();
  const ask = async (owner: string, toolRef: string) => {
    const runId = randomUUID();
    const args = { path: `${toolRef}.txt`, contents: "写" };
    return runAsTenant(owner, () =>
      approvals.open(
        approvalAction({
          actorId: owner,
          botId: avatarAgentId(owner),
          toolRef,
          effect: "write",
          scope: "project",
          args,
          target: { filePath: args.path },
          continuation: {
            runId,
            threadId: `thread-${owner}`,
            toolCallId: randomUUID(),
            toolName: toolRef,
            args,
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
        }),
      ),
    );
  };
  const approve = async (
    owner: string,
    toolRef: string,
    decision: ApprovalDecision,
  ) => {
    const request = await ask(owner, toolRef);
    await runAsTenant(owner, () =>
      approvals.decide(owner, request.id, decision, "web"),
    );
    return request;
  };
  const once = await approve(user.id, "write_once", "allow_once");
  const talk = await approve(user.id, "write_talk", "allow_conversation");
  const always = await approve(user.id, "write_always", "allow_always");
  // 不该动的：已经开始执行的、拒绝的、还没决定的、以前就存着的规则、别人的。
  const started = await approve(user.id, "write_started", "allow_once");
  await runAsTenant(user.id, async () => {
    expect(
      await approvals.consume(user.id, started.id, started.action.actionDigest),
    ).toBe(true);
  });
  const denied = await approve(user.id, "write_denied", "deny");
  const waiting = await ask(user.id, "write_waiting");
  const theirs = await approve(other.id, "write_once", "allow_once");
  const earlier = randomUUID();
  await runAsTenant(user.id, () =>
    database.insert(approvalRules).values({
      id: earlier,
      ownerUserId: user.id,
      botId: always.action.botId,
      toolRef: "write_always",
      effect: "write",
      scope: "elsewhere",
    }),
  );
  const statusOf = async (owner: string, request: { id: string }) =>
    (await runAsTenant(owner, () => approvals.get(owner, request.id))).status;
  const queued = (owner: string, request: { id: string }) =>
    runAsTenant(owner, async () =>
      database
        .select({ attempts: workItems.attempts })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "approval.resume"),
            eq(workItems.key, request.id),
          ),
        ),
    );

  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");

  for (const request of [once, talk, always]) {
    const now = await runAsTenant(user.id, () =>
      approvals.get(user.id, request.id),
    );
    expect(now).toMatchObject({ status: "pending", decision: null });
    expect(now.action).toEqual(request.action);
    expect(await queued(user.id, request)).toEqual([]);
    // 正拿着它要执行的那个副本领不走。
    expect(
      await runAsTenant(user.id, () =>
        approvals.consume(user.id, request.id, request.action.actionDigest),
      ),
    ).toBe(false);
  }
  expect(await statusOf(user.id, started)).toBe("consumed");
  expect(await statusOf(user.id, denied)).toBe("denied");
  expect(await statusOf(user.id, waiting)).toBe("pending");
  expect(await statusOf(other.id, theirs)).toBe("approved");
  expect(await queued(other.id, theirs)).toHaveLength(1);
  // 那次「总是允许」「这次对话里都允许」一起收回，以前存的规则还在。
  const standing = await runAsTenant(user.id, async () => ({
    rules: await database
      .select({ id: approvalRules.id })
      .from(approvalRules)
      .where(
        and(
          eq(approvalRules.ownerUserId, user.id),
          sql`${approvalRules.revokedAt} is null`,
        ),
      ),
    grants: await database
      .select({ id: approvalConversationGrants.id })
      .from(approvalConversationGrants)
      .where(
        and(
          eq(approvalConversationGrants.ownerUserId, user.id),
          sql`${approvalConversationGrants.revokedAt} is null`,
        ),
      ),
  }));
  expect(standing).toEqual({ rules: [{ id: earlier }], grants: [] });
  // 原来那次批准和这次收回都在审计里。
  const trail = await runAsTenant(user.id, async () =>
    database
      .select({ type: auditEvents.eventType, payload: auditEvents.payload })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.tenantId, user.id),
          eq(auditEvents.targetId, once.id),
          inArray(auditEvents.eventType, [
            "approval.person_decided",
            "approval.withdrawn",
          ]),
        ),
      ),
  );
  expect(trail.map(({ type }) => type).sort()).toEqual([
    "approval.person_decided",
    "approval.withdrawn",
  ]);

  // 用邮箱登录回来：看得到原因，重新批准才重新排队；通知再来不会又退回。
  await user.signIn(user.email);
  const card = async (request: { id: string }) =>
    (await runAsTenant(user.id, () => words.request(user.id, request.id)))
      .action.policy?.reason;
  // 没有策略的请求（私密内容的分享）也写原因。
  expect(await card(talk)).toBe(REOPENED_REASON);
  expect(await card(waiting)).toBeUndefined();
  await runAsTenant(user.id, () =>
    database
      .update(approvalRequests)
      .set({
        action: sql`jsonb_set(${approvalRequests.action}, '{policy}', '{"behaviour":"ask","source":"default","reason":"要改文件。"}')`,
      })
      .where(inArray(approvalRequests.id, [once.id, waiting.id])),
  );
  expect(await card(once)).toBe(
    "你之前批准过，但还没执行，熊宝账号就停用或注销了，那次批准已作废。看过没问题就重新批准，不会自己执行。要改文件。",
  );
  expect(await card(waiting)).toBe("要改文件。");
  const again = (via: SignedInWith) =>
    present(user.id, via, () =>
      approvals.decide(user.id, once.id, "allow_once", "web"),
    );
  // 断开那一下还没走完的熊宝登录批不了，要原来的登录。
  for (const via of ["xiongbao", "unknown"] as const)
    await expect(again(via)).rejects.toThrow("请退出后用原来的登录再来决定");
  // 聊天软件里点的、他原来的登录安排的活替他点的，都不算本人复核。
  for (const via of ["feishu", "wechat"] as const)
    await expect(
      runAsTenant(user.id, () =>
        approvals.decide(user.id, once.id, "allow_once", via),
      ),
    ).rejects.toThrow("要本人复核");
  await expect(
    withWorkSignIn(user.id, "own", () =>
      runAsTenant(user.id, () =>
        approvals.decide(user.id, once.id, "allow_once", "web"),
      ),
    ),
  ).rejects.toThrow("要本人复核");
  // 账号恢复了也一样。拒绝不用复核。
  aigc.accounts.set(id, { userName: "小王", disabled: false });
  expect(await service.check(id)).toBe("active");
  await expect(again("xiongbao")).rejects.toThrow("要本人复核");
  await runAsTenant(user.id, () =>
    approvals.decide(user.id, talk.id, "deny", "feishu"),
  );
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  // 断开前领走它的那一次跑完了，也不能替本人结掉。
  await runAsTenant(user.id, () =>
    approvals.saveResult(user.id, once.id, { content: "做完了" }),
  );
  expect(
    await runAsTenant(user.id, () => approvals.get(user.id, once.id)),
  ).toMatchObject({ status: "pending", result: null });
  await again("own");
  expect(await queued(user.id, once)).toEqual([{ attempts: 0 }]);
  expect(await service.check(id)).toBe("closed");
  expect(await statusOf(user.id, once)).toBe("approved");
  expect(await card(once)).toBe("要改文件。");
});

test("和断开撞在一起的批准：不管谁先提交，断开以后都不会自己执行", async () => {
  const approvals = createApprovalStore(database);
  await using watch = {
    database: createDatabase(testDatabaseUrl(), TEST_POOL),
    [Symbol.asyncDispose]: () => watch.database.$client.end({ timeout: 5 }),
  };
  for (const first of ["批准", "断开"]) {
    const id = newAccount();
    const user = await ready(id);
    await user.confirm();
    const request = await openAction(user.id);
    const [held, go] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    // 先提交的那一边先拿住对应这一行，另一边等它。
    const holder = runAsTenant(user.id, () =>
      watch.database.transaction(async (tx) => {
        await tx
          .select()
          .from(xiongbaoAccountLinks)
          .where(eq(xiongbaoAccountLinks.userId, user.id))
          .for("update");
        held.resolve();
        await go.promise;
      }),
    );
    await held.promise;
    const decide = () =>
      withWorkSignIn(user.id, "xiongbao", () =>
        runAsTenant(user.id, () =>
          approvals.decide(user.id, request, "allow_once", "web"),
        ),
      ).then(
        () => "approved",
        (error: Error) => error.message,
      );
    const cut = () => {
      aigc.accounts.set(id, { userName: "小王", disabled: true });
      return service.check(id);
    };
    const waitingFor = (locks: number) =>
      until(async () => {
        const [row] = await asPlatform(() =>
          watch.database.execute(
            sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          ),
        );
        return (row as { n: number }).n >= locks;
      });
    const pair = first === "批准" ? [decide, cut] : [cut, decide];
    const running: Promise<unknown>[] = [];
    for (const [at, start] of pair.entries()) {
      running.push(start());
      await waitingFor(at + 1);
    }
    go.resolve();
    await holder;
    await Promise.all(running);
    const now = await runAsTenant(user.id, () =>
      approvals.get(user.id, request),
    );
    expect(now).toMatchObject({ status: "pending", decision: null });
    expect(
      await runAsTenant(user.id, async () =>
        database
          .select({ key: workItems.key })
          .from(workItems)
          .where(
            and(
              eq(workItems.kind, "approval.resume"),
              eq(workItems.key, request),
            ),
          ),
      ),
    ).toEqual([]);
  }
}, 20_000);

const questions = createApprovalQuestions(database, async () => {}, board);

/** 员工问了一句，本人答了，还没轮到接着做。 */
async function answerQuestion(userId: string): Promise<string> {
  const key = randomUUID();
  await runAsTenant(userId, async () => {
    await database.insert(workItems).values({
      kind: "person.question",
      key,
      payload: {
        actorId: userId,
        botId: avatarAgentId(userId),
        threadId: `thread-${key}`,
        runId: `run-${key}`,
        question: "发给谁？",
        why: "名单里有两位小李。",
        mode: "completed_question",
        initiator: { kind: "routine", id: "weekly" },
      },
    });
    await questions.respond(userId, key, "发给财务的小李");
  });
  return key;
}
const answerRow = (
  userId: string,
  key: string,
  set: Partial<typeof workItems.$inferInsert>,
) =>
  runAsTenant(userId, () =>
    database
      .update(workItems)
      .set(set)
      .where(and(eq(workItems.kind, "person.response"), eq(workItems.key, key)))
      .returning(),
  );

test("断开时已经回答、还没轮到处理的问题退回再答：原来答的写在说明里；已经在处理的不退", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const answered = await answerQuestion(user.id);
  const underWay = await answerQuestion(user.id);
  await answerRow(user.id, underWay, { attempts: 1, claimedBy: "这台" });
  // 早先试过、没成的，和这次断开无关：不翻出来再问一遍。
  const failed = await answerQuestion(user.id);
  await answerRow(user.id, failed, { attempts: 1 });
  expect(
    await runAsTenant(user.id, () => questions.list(user.id)),
  ).toHaveLength(0);

  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");

  const open = await runAsTenant(user.id, () => questions.list(user.id));
  expect(open.map((each) => [each.id, each.why])).toEqual([
    [
      answered,
      "你之前答过「发给财务的小李」，还没处理完，熊宝账号就停用或注销了。请再答一次，不会自己接着做。名单里有两位小李。",
    ],
  ]);
  expect(parked).toEqual([answered]);
  const queued = () =>
    runAsTenant(user.id, async () =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "person.response"),
            eq(workItems.tenantId, user.id),
            isNull(workItems.finishedAt),
          ),
        ),
    );
  expect((await queued()).map(({ key }) => key).sort()).toEqual(
    [underWay, failed].sort(),
  );
  await answerRow(user.id, failed, { finishedAt: new Date() });
  // 聊天软件里答的不算本人复核。
  await expect(
    runAsTenant(user.id, () =>
      questions.respond(user.id, answered, "发给行政的小李"),
    ),
  ).rejects.toThrow("要本人复核");
  await present(user.id, "own", () =>
    questions.respond(user.id, answered, "发给行政的小李", { via: "web" }),
  );
  expect((await queued()).map(({ key }) => key).sort()).toEqual(
    [answered, underWay].sort(),
  );

  // 断开时正在处理的被停下了，再轮到它时也退回去；只有还拿着它的那个副本能退。
  const giveBack = (claimedBy: string) =>
    reopenStoppedAnswer(
      database,
      { key: underWay, tenantId: user.id, claimedBy },
      board,
    );
  await giveBack("别台");
  expect(await queued()).toHaveLength(2);
  await giveBack("这台");
  expect(await queued()).toEqual([{ key: answered }]);
  expect(
    (await runAsTenant(user.id, () => questions.list(user.id))).map((each) => [
      each.id,
      each.why?.includes("你之前答过「发给财务的小李」"),
    ]),
  ).toEqual([[underWay, true]]);
  expect(parked).toEqual([answered, underWay]);
});

test("正在处理一次回答时断开：停下以后退回再答，说了一半的不当作处理完", async () => {
  for (const ending of [
    "一句没说",
    "说了一半",
    "没断开",
    "说了一半，整个账号也停用过",
  ]) {
    const id = newAccount();
    const user = await ready(id);
    await user.confirm();
    const key = await answerQuestion(user.id);
    const [said, finishedCards]: string[][] = [[], []];
    const queue = createWorkQueue(database);
    let claimed = false;
    let cuts = ending !== "没断开";
    /** 每一轮交给员工的那条回答：消息 id 和文字。 */
    const heard: [string, string][] = [];
    const tick = createPersonResponseTick({
      approvalQueue: {
        ...queue,
        // 只领这一条，不碰别的测试排着的。
        claim: async ({ owner }) => {
          if (claimed) return [];
          claimed = true;
          const [row] = await answerRow(user.id, key, {
            attempts: 1,
            claimedBy: owner,
            leaseUntil: new Date(Date.now() + MINUTE),
          });
          return row ? [row] : [];
        },
      },
      personResponseOwner: "test",
      database,
      authoriseQuestion: async () => {},
      approvalContinuationRunner: async ({ userMessage }) => {
        heard.push([userMessage?.id ?? "", String(userMessage?.content)]);
        if (cuts) {
          cuts = false;
          aigc.accounts.set(id, { userName: "小王", disabled: true });
          expect(await service.check(id)).toBe("closed");
          if (ending === "说了一半，整个账号也停用过") {
            await suspendTenant(database, user.id, { id: "boss" });
            await restoreTenant(database, user.id);
          }
          if (ending === "一句没说") throw new Error("这一轮没有说话");
          return { replyText: "我先看看", stopped: true };
        }
        return { replyText: "我先看看" };
      },
      sourceForCoordinationRun: async () => ({ channelId: "channel" }),
      channelStore: { recordActivity: async () => {} } as never,
      actorFor: async () => ({ id: user.id, role: "user" }),
      notify: async (_scope, { text }) => void said.push(text),
      board: {
        finished: async ({ runRef }: { runRef: string }) =>
          void finishedCards.push(runRef),
      } as never,
      reopen: (item) => reopenStoppedAnswer(database, item, board),
      accessLost: (userId) => accessLost(database, userId),
    } as Partial<Parameters<typeof createPersonResponseTick>[0]> as Parameters<
      typeof createPersonResponseTick
    >[0]);
    await tick();
    const open = (
      await runAsTenant(user.id, () => questions.list(user.id))
    ).map((each) => each.id);
    const [row] = await answerRow(user.id, key, { updatedAt: new Date() });
    if (ending === "没断开") {
      expect(said).toEqual(["我先看看"]);
      expect(open).toEqual([]);
      expect(row?.finishedAt).toBeInstanceOf(Date);
    } else if (ending === "说了一半，整个账号也停用过") {
      // 先看整个账号：停用前的作废，不退回来让他再答。
      expect([said, finishedCards]).toEqual([[], []]);
      expect(open).toEqual([]);
      expect(row).toMatchObject({
        finishedAt: expect.any(Date),
        lastError: VOIDED_REASON,
      });
    } else {
      expect([said, finishedCards]).toEqual([[], []]);
      expect(open).toEqual([key]);
      expect(parked).toContain(key);
      expect(row).toBeUndefined();
      // 再答的另记一条：停下的那一轮可能已经把旧的回答记进对话，同一个 id 只认先记的那条。
      await present(user.id, "own", () =>
        questions.respond(user.id, key, "发给行政的小李", { via: "web" }),
      );
      claimed = false;
      await tick();
      expect(said).toEqual(["我先看看"]);
      expect(heard.map(([, text]) => text.split("\n\n").at(-1))).toEqual([
        "发给财务的小李",
        "发给行政的小李",
      ]);
      const [first, again] = heard.map(([messageId]) => messageId);
      expect(first).toBe(`person-response:${key}`);
      expect(again).toStartWith(`person-response:${key}:`);
    }
  }
});

test("断开那一刻还在跑的那一轮又转交出去的，也算断开前的；断开以后本人交代的不算", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const queue = markedAtCut(database, createWorkQueue(database));
  const kind = `test.${randomUUID()}`;
  const offer = (
    key: string,
    via?: SignedInWith,
    stopped?: () => Promise<boolean>,
  ) =>
    runAsTenant(user.id, () => {
      const work = () => queue.offer({ kind, key, payload: { key } });
      return via ? withWorkSignIn(user.id, via, work, stopped) : work();
    });
  await offer("before", "xiongbao");
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await service.check(id)).toBe("closed");
  await offer("late", "xiongbao");
  await offer("unsure", "unknown");
  await offer("next in the group", "unknown", async () => true);
  await offer("own", "own");
  // 断开以后从聊天软件里来的，没有登录可查。
  await offer("chat app");
  aigc.accounts.set(id, { userName: "小王", disabled: false });
  await service.check(id);
  await offer("restored", "xiongbao");

  const stopped = async (key: string) =>
    runAsClaimedTenant({ tenantId: user.id, kind, key }, user.id, (tenant) =>
      stoppedInQueue(tenant),
    ).then((claimed) => claimed.ran && claimed.value);
  const found: Record<string, boolean> = {};
  for (const key of [
    "before",
    "late",
    "unsure",
    "next in the group",
    "own",
    "chat app",
    "restored",
  ])
    found[key] = await stopped(key);
  expect(found).toEqual({
    before: true,
    late: true,
    unsure: true,
    "next in the group": true,
    own: false,
    "chat app": false,
    restored: false,
  });
});

/** 手机任务走到哪一步时停用。 */
const MOMENTS = [
  ["刚问完能不能开工", "asked"],
  ["已经开工，工具还没备好", "started"],
  ["正在跑", "running"],
] as const;
test.each([
  ...MOMENTS.map((each) => ["绑定的老用户", ...each, true] as const),
  ...MOMENTS.map((each) => ["只有熊宝账号的人", ...each, false] as const),
])(
  "%s停用时有手机任务（%s）、有定时任务，几个通知一起来：该停的停一次，绑定的别的照常",
  async (_who, _when, moment, bound) => {
    const id = newAccount();
    const user = bound ? await ready(id) : { ...browser(), email: "", id: "" };
    if (bound) await user.confirm();
    else {
      await user.enter(ticketFor(id));
      user.id = (await holderOf(id)) ?? "";
    }
    const agentId = avatarAgentId(user.id);
    const [reached, stopped] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const pause = async (at: typeof moment) => {
      if (at !== moment) return;
      reached.resolve();
      await stopped.promise;
    };
    /** 真的在跑、没被停下的轮数。 */
    const turns = { ran: 0, stopped: 0 };
    tasks = createPhoneTaskRunner({
      store,
      queue: createWorkQueue(database),
      owner: `test-${randomUUID()}`,
      isRevoked: async (ownerId) => {
        const revoked = await service.closed(ownerId);
        await pause("asked");
        return revoked;
      },
      webTools: async () => {
        await pause("started");
        return [];
      },
      runTurn: async ({ signal }) => {
        if (moment === "running") reached.resolve();
        await until(() => signal?.aborted === true).catch(() => {});
        if (signal?.aborted) turns.stopped += 1;
        else turns.ran += 1;
        signal?.throwIfAborted();
        return { replyText: "不该写出来" };
      },
      config: { enabled: true, timeoutMs: MINUTE, webCalls: 2 },
      beatMs: 20,
    });
    const byEmail = await routineOf(user.id, "own");
    const byAccount = await routineOf(user.id, "xiongbao");
    const guard = () =>
      runAsTenant(user.id, () =>
        guardBotTurn({ ownerUserId: user.id, agentId }),
      );
    configureBotLifecycle({
      database,
      accessRevokedOf: (userId) => isAccessRevoked(database, userId),
    });
    try {
      const scheduled = await guard();
      const task = await phoneTask(user.id);
      await tasks.kick(user.id, task.id);
      await reached.promise;

      aigc.accounts.set(id, { userName: "小王", disabled: true });
      expect(await Promise.all([1, 2, 3].map(() => service.check(id)))).toEqual(
        ["closed", "closed", "closed"],
      );
      stopped.resolve();
      await tasks.idle();
      // 手机任务停了，也只停一次。
      expect(turns).toEqual({ ran: 0, stopped: moment === "asked" ? 0 : 1 });
      // 绑定的只是断开，算取消；只有熊宝账号的整个人停用，算作废，写明原因。
      expect(await store.get(user.id, task.id)).toMatchObject(
        bound
          ? { status: "cancelled", errorCode: null }
          : { status: "failed", errorCode: "account_disabled" },
      );

      // 绑定的：定时任务和他自己的对话照跑，已经开始的不断，新的开得了。只有熊宝账号的：都停，也开不了新的。
      await checkRunningTurnsForTests();
      expect(scheduled.aborted).toBe(!bound);
      if (bound) expect((await guard()).aborted).toBe(false);
      else await expect(guard()).rejects.toBeInstanceOf(BotPausedError);
      // 用熊宝账号安排的，两种人都停。
      expect(await enabledOf(user.id)).toEqual({
        [byEmail]: bound,
        [byAccount]: false,
      });
      expect(await isAccessRevoked(database, user.id)).toBe(!bound);

      // 重新登录以后通知又来：不再把他退出去。
      if (bound) {
        expect(cancelled).toEqual([user.id]);
        await user.signIn(user.email);
      }
      expect(await service.check(id)).toBe("closed");
      expect(await user.whoAmI()).toBe(bound ? user.id : undefined);
      if (bound) expect(cancelled).toEqual([user.id]);
      // 恢复以后，停用时在跑的那件也不会自己接着跑。
      aigc.accounts.set(id, { userName: "小王", disabled: false });
      expect(await service.check(id)).toBe("active");
      await tasks.sweep();
      await tasks.idle();
      expect((await store.get(user.id, task.id))?.status).toBe(
        bound ? "cancelled" : "failed",
      );
      expect(await user.whoAmI()).toBe(bound ? user.id : undefined);
    } finally {
      stopped.resolve();
      resetBotLifecycleForTests();
    }
  },
  SLOW_MS,
);

test("断开时还没发给电脑的操作作废，还在做的活不再自动催；断开那一刻才要排的也排不进去", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const target = { tenantId: user.id, deviceId: randomUUID() };
  const channel = createDeviceChannel({ queue: createDeviceQueue(database) });
  const command = (via: "own" | "xiongbao" | "unknown", key: string) =>
    runAsTenant(user.id, () =>
      withWorkSignIn(user.id, via, () =>
        channel.dispatch(
          target,
          "exec",
          { command: `echo ${key}` },
          undefined,
          key,
        ),
      ),
    );
  // 账号好好的时候，电脑不在线就排着，和以前一样。
  for (const via of ["own", "xiongbao", "unknown"] as const)
    expect(await command(via, via)).toMatchObject({ queued: true });
  const [card] = await runAsTenant(user.id, () =>
    database
      .insert(taskCards)
      .values({
        title: "核对发票",
        source: "chat",
        status: "running",
        tracked: true,
        executorAgentId: avatarAgentId(user.id),
        threadRef: `thread-${user.id}`,
      })
      .returning({ id: taskCards.id }),
  );
  if (!card) throw new Error("no card");
  const held = () =>
    runAsTenant(user.id, () => heldSinceCut(database, user.id, card.id));
  expect(await held()).toBe(false);

  aigc.accounts.set(id, { userName: "小王", disabled: true });
  await service.check(id);
  await expect(command("xiongbao", "late")).rejects.toThrow(
    "熊宝账号已停用或注销，这一步没有执行",
  );
  // 本人用原来的登录要的，照常排着。
  expect(await command("own", "after")).toMatchObject({ queued: true });
  const ran: string[] = [];
  channel.attach(target, {
    send(raw) {
      const { type, id: frame, payload } = JSON.parse(raw);
      if (type !== "action") return;
      ran.push(payload.command);
      queueMicrotask(() =>
        channel.settle(target, { id: frame, ok: true, result: {} }),
      );
    },
  });
  await until(() => ran.length === 2);
  await Bun.sleep(100);
  expect(ran).toEqual(["echo own", "echo after"]);
  expect(await held()).toBe(true);
  // 账号恢复了也不自己接上。
  aigc.accounts.set(id, { userName: "小王", disabled: false });
  await service.check(id);
  expect(await held()).toBe(true);
});

test("断开前的登录不会复活：账号恢复、注销后改绑新的，旧的登录都进不来，要重新登录；那时跑着的一轮也不算又能用", async () => {
  for (const next of ["恢复", "改绑"]) {
    const [id, other] = [newAccount(), newAccount()];
    const user = await ready(id);
    await user.confirm();
    const page = browser();
    await page.enter(ticketFor(id));
    const phone = browser();
    await phone.signIn(user.email);
    for (const open of [user, page, phone])
      expect(await open.whoAmI()).toBe(user.id);
    const run = randomUUID();
    noteRunEndsWithAccount(run, user.id);
    const accepted = Date.now();
    expect(await endedAtCut(user.id, run)).toBe(false);
    await Bun.sleep(5);
    // 断开它的是旧版本：没有记下时刻。
    const unnoted = () =>
      asPlatform(() =>
        database
          .delete(verifications)
          .where(eq(verifications.id, `xiongbao-account-cut:${user.id}`)),
      );
    if (next === "恢复") {
      aigc.accounts.set(id, { userName: "小王", disabled: true });
      await service.check(id);
      await unnoted();
      aigc.accounts.set(id, { userName: "小王", disabled: false });
      expect(await service.check(id)).toBe("active");
    } else {
      const back = browser();
      aigc.accounts.set(id, {
        userName: "已注销",
        disabled: true,
        deleted: true,
        expired: true,
      });
      await service.check(id);
      await unnoted();
      await back.signIn(user.email);
      expect((await back.start()).status).toBe(200);
      expect(await back.enter(ticketFor(other))).toBe(CONFIRM_PAGE);
      expect((await back.confirm()).status).toBe(200);
      expect(await holderOf(other)).toBe(user.id);
    }
    // 三种登录都是断开前的：绑定时那次、熊宝账号进的、邮箱在别处登的。
    for (const old of [user, page, phone])
      expect(await old.whoAmI()).toBeUndefined();
    expect(await endedAtCut(user.id, run)).toBe(true);
    // 别的进程不认得这一轮，只能照凭证上收下的时刻问。
    expect(await endedAtCut(user.id, randomUUID(), accepted)).toBe(true);
    await phone.signIn(user.email);
    expect(await phone.whoAmI()).toBe(user.id);
  }
});

test("只有熊宝账号的人，停用时跑着的一轮，账号恢复后也不算又能用", async () => {
  const id = newAccount();
  const userId = await service.enter(ticketFor(id));
  const run = randomUUID();
  noteRunEndsWithAccount(run, userId);
  expect(await endedAtCut(userId, run)).toBe(false);
  // 停着的那会儿没有人问过它。
  for (const disabled of [true, false]) {
    aigc.accounts.set(id, { userName: "小王", disabled });
    expect(await service.check(id)).toBe(disabled ? "closed" : "active");
  }
  expect(await endedAtCut(userId, run)).toBe(true);
});

test("断开之前打开的员工网页认得出来：没断开、重新登录后打开的都不算", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const before = new Date();
  expect(await service.signedOutSince(user.id, before)).toBe(false);
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  await service.check(id);
  expect(await service.signedOutSince(user.id, before)).toBe(true);
  await Bun.sleep(5);
  await user.signIn(user.email);
  expect(await service.signedOutSince(user.id, before)).toBe(true);
  expect(await service.signedOutSince(user.id, new Date())).toBe(false);
  // 账号很快又恢复了，断开之前打开的也不再给看。
  aigc.accounts.set(id, { userName: "小王", disabled: false });
  expect(await service.check(id)).toBe("active");
  expect(await service.signedOutSince(user.id, before)).toBe(true);
  expect(await service.signedOutSince(user.id, new Date())).toBe(false);
  const other = await oldUser();
  expect(await service.signedOutSince(other.id, before)).toBe(false);
});

test("凭公司账号的令牌打开的员工网页：没有登录会话也照常给看，断开也不影响，整个人停用了才不给看", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  await asPlatform(() =>
    database.delete(sessions).where(eq(sessions.userId, user.id)),
  );
  const seen = async (byToken?: boolean) =>
    !(await service.signedOutSince(user.id, new Date(), byToken));
  expect([await seen(), await seen(true)]).toEqual([false, true]);
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  await service.check(id);
  expect(await seen(true)).toBe(true);

  const only = newAccount();
  const person = await service.enter(ticketFor(only));
  aigc.accounts.set(only, { userName: "小李", disabled: true });
  await service.check(only);
  expect(await service.signedOutSince(person, new Date(), true)).toBe(true);
});

test("升级前登的、没记来源的登录：绑定时记成原来的登录，绑好以后安排的照样算本人的；换绑时不补记", async () => {
  const id = newAccount();
  const user = await ready(id);
  const sourcesOf = async () =>
    (
      await asPlatform(() =>
        database
          .select({ via: sessions.signedInWith })
          .from(sessions)
          .where(eq(sessions.userId, user.id)),
      )
    ).map(({ via }) => via);
  const forget = () =>
    asPlatform(() =>
      database
        .update(sessions)
        .set({ signedInWith: null })
        .where(eq(sessions.userId, user.id)),
    );
  await forget();
  await user.confirm();
  expect(await holderOf(id)).toBe(user.id);
  expect(await sourcesOf()).toEqual(["own"]);

  await closeAccount(id, user);
  await forget();
  const next = newAccount();
  expect((await user.start()).status).toBe(200);
  expect(await user.enter(ticketFor(next))).toBe(CONFIRM_PAGE);
  expect((await user.confirm()).status).toBe(200);
  expect(await sourcesOf()).toEqual([null]);
});

test("断开时记审计的地方出了错，任务照样暂停、手上的活照样停", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const byAccount = await routineOf(user.id, "xiongbao");
  const broken = createAccountService({
    ...serviceDeps,
    auditStore: {
      ...auditStore,
      insert: async () => {
        throw new Error("审计写不进去");
      },
    } as typeof auditStore,
  });
  aigc.accounts.set(id, { userName: "小王", disabled: true });
  expect(await broken.check(id)).toBe("closed");
  expect(await enabledOf(user.id)).toEqual({ [byAccount]: false });
  expect(cancelled).toEqual([user.id]);
  // 这一条和断开一起记下了，也只记一次。
  await service.check(id);
  const ended = await runAsTenant(user.id, async () =>
    database
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.targetId, user.id),
          eq(auditEvents.eventType, "auth.sessions_revoked"),
        ),
      ),
  );
  expect(ended).toHaveLength(1);
});

test("断开正在提交时才要排的操作：等它提交，然后排不进去", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const target = { tenantId: user.id, deviceId: randomUUID() };
  const queue = createDeviceQueue(database);
  const [held, go] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const cutting = runAsTenant(user.id, () =>
    database.transaction(async (tx) => {
      await tx
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, user.id));
      held.resolve();
      await go.promise;
    }),
  );
  await held.promise;
  let settled = false;
  const late = queue
    .enqueue(target, {
      key: randomUUID(),
      action: "exec",
      payload: { command: "echo late" },
      signedInWith: "xiongbao",
    })
    .then(
      () => "queued",
      (error: Error) => error.message,
    )
    .finally(() => {
      settled = true;
    });
  await Bun.sleep(100);
  expect(settled).toBe(false);
  go.resolve();
  await cutting;
  expect(await late).toContain("熊宝账号已停用或注销，这一步没有执行");
  expect(await queue.pending(target)).toBe(0);
});

test("只留熊宝账号一种登录时，断开后凭原来的登录要做的也作废", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const target = { tenantId: user.id, deviceId: randomUUID() };
  const queue = createDeviceQueue(database);
  await queue.enqueue(target, {
    key: randomUUID(),
    action: "exec",
    payload: { command: "echo own" },
    signedInWith: "own",
  });
  configureSignIn({ database, accountOnly: true });
  try {
    aigc.accounts.set(id, { userName: "小王", disabled: true });
    expect(await service.check(id)).toBe("closed");
  } finally {
    configureSignIn(signInDeps);
  }
  expect(await queue.pending(target)).toBe(0);
});

/** 本人在 AIGC 注销，恢复期限也过了，AIGC 说了一声；之后用原来的登录回来。 */
async function closeAccount(
  id: string,
  user: Awaited<ReturnType<typeof ready>>,
) {
  aigc.accounts.set(id, {
    userName: "已注销",
    disabled: true,
    deleted: true,
    expired: true,
  });
  expect(await service.check(id)).toBe("closed");
  expect(await user.whoAmI()).toBeUndefined();
  await user.signIn(user.email);
}

test("绑着的熊宝账号注销了，能改绑新的，内容和手机任务都跟着；绑不成时原来那条不动", async () => {
  const [old, taken, next] = [
    newAccount("旧号"),
    newAccount(),
    newAccount("新号"),
  ];
  const user = await ready(old);
  await user.confirm();
  const task = await phoneTask(user.id);
  await closeAccount(old, user);
  // 断开以后退回过旧程序，那时建的没记来源，也还开着：改绑时停下，不会跟着新账号又跑起来。
  const byEmail = await routineOf(user.id, "own");
  const unrecorded = await routineOf(user.id, null);
  expect((await user.status()).account).toEqual({
    userName: "旧号",
    disabled: true,
    closed: true,
  });
  // 新账号已经有人在用：照样拒绝。
  const other = browser();
  await other.enter(ticketFor(taken));
  await phoneTask((await holderOf(taken)) ?? "");
  expect((await user.start()).status).toBe(200);
  expect(await user.enter(ticketFor(taken))).toBe(CONFIRM_PAGE);
  expect((await user.confirm()).code).toBe("account_in_use");
  expect(await holderOf(old)).toBe(user.id);

  expect((await user.start()).status).toBe(200);
  // 去了一趟还没确认，绑着的还是原来那条。
  expect(await user.enter(ticketFor(next))).toBe(CONFIRM_PAGE);
  expect((await user.status()).pending).toEqual({ id: next, userName: "新号" });
  expect(await holderOf(old)).toBe(user.id);
  const answers = await Promise.all([user.confirm(), user.confirm()]);
  for (const answer of answers)
    expect(answer).toMatchObject({
      status: 200,
      account: { userName: "新号" },
    });
  expect(await holderOf(next)).toBe(user.id);
  expect(await holderOf(old)).toBeUndefined();
  expect(await enabledOf(user.id)).toEqual({
    [byEmail]: true,
    [unrecorded]: false,
  });
  const events = await linkedEvents(user.id);
  expect(events.map(({ payload }) => payload)).toContainEqual(
    expect.objectContaining({ replacedClosedAccount: old }),
  );
  expect(events).toHaveLength(2);

  // 旧号迟来的通知不碰新的；手机换新号登录，看得到以前的任务。
  expect(await service.check(old)).toBe("unknown");
  const visitor = browser();
  expect(await visitor.enter(ticketFor(next))).toBe(`${APP}/`);
  expect(await visitor.whoAmI()).toBe(user.id);
  const { userId } = await service.resolve(next);
  expect((await store.get(userId, task.id))?.id).toBe(task.id);
});

for (const [when, left] of [
  ["从没有过这回事", { xiongbao: true, unrecorded: true }],
  ["刚刚", { xiongbao: false, unrecorded: false }],
  ["早就收过第二遍了", { xiongbao: false, unrecorded: true }],
] as const)
  test(`管理员把别人从这个账户请出去过（${when}）：主人绑上自己的熊宝账号，那人漏下的不会跟着又跑起来`, async () => {
    const account = newAccount();
    const user = await ready(account);
    await asPlatform(async () => {
      if (when !== "从没有过这回事") await notePutOut(database, user.id);
      if (when === "刚刚") await noteToGoThrough(database, user.id);
    });
    const ids = {
      own: await routineOf(user.id, "own"),
      xiongbao: await routineOf(user.id, "xiongbao"),
      unrecorded: await routineOf(user.id, null),
    };
    expect((await user.confirm()).status).toBe(200);
    expect(await holderOf(account)).toBe(user.id);
    expect(await enabledOf(user.id)).toEqual({
      [ids.own]: true,
      [ids.xiongbao]: left.xiongbao,
      [ids.unrecorded]: left.unrecorded,
    });
  });

test("只是停用、注销了还能恢复，或问不到的，都不能改绑", async () => {
  const id = newAccount();
  const user = await ready(id);
  await user.confirm();
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  await service.check(id);
  await user.signIn(user.email);
  expect((await user.status()).account).toMatchObject({ closed: false });
  expect((await user.start()).code).toBe("already_linked");

  // 注销了，但还在能恢复的期限里。
  account.deleted = true;
  expect(await service.check(id)).toBe("closed");
  expect((await user.status()).account).toMatchObject({ closed: false });
  expect((await user.start()).code).toBe("already_linked");

  account.expired = true;
  aigc.down = true;
  expect((await user.status()).account).toMatchObject({ closed: false });
  expect((await user.start()).code).toBe("already_linked");
  aigc.down = false;
  // 开始时已经到期，确认时又问不到：不换，原来那条留着。
  const next = newAccount();
  expect((await user.start()).status).toBe(200);
  expect(await user.enter(ticketFor(next))).toBe(CONFIRM_PAGE);
  aigc.down = true;
  expect((await user.confirm()).code).toBe("already_linked");
  expect(await holderOf(id)).toBe(user.id);
  expect(await holderOf(next)).toBeUndefined();
});

test("公司要求单点登录时不能绑，先前绑的那条路也关上", async () => {
  const [bound, fresh] = [newAccount(), newAccount()];
  const user = await ready(bound);
  await user.confirm();
  const waiting = await ready(fresh);
  ssoRequired = true;
  expect((await waiting.confirm()).code).toBe("sso_required");
  expect((await waiting.start()).code).toBe("sso_required");
  const visitor = browser();
  expect(await visitor.enter(ticketFor(bound))).toBe(`${APP}/sign?account=sso`);
  expect(await user.whoAmI()).toBe(user.id);
  expect((await user.status()).ssoRequired).toBe(true);
  expect(await visitor.whoAmI()).toBeUndefined();
  // 手机那条路也一样。
  const phone = createPhoneMcpRoutes({
    key: "phone-key-phone-key-phone-key-123",
    enabled: true,
    accounts: service,
    store,
    runner: { kick: async () => {}, cancel: async () => {} },
  });
  const refused = await phone.request("/", {
    method: "POST",
    headers: {
      authorization: "Bearer phone-key-phone-key-phone-key-123",
      "x-xiongbao-user-id": bound,
    },
  });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    error: { code: "sso_required" },
  });
  // 只管绑在原有账户上的；本来就用熊宝账号建的人没有别的登录。
  const native = newAccount();
  expect(await browser().enter(ticketFor(native))).toBe(`${APP}/`);
  expect((await service.resolve(native)).userId).toBe(
    (await holderOf(native)) ?? "",
  );
});

test(
  "停用正好撞上登录和手机派任务：停用之后没有留下会话和没做完的任务",
  async () => {
    for (let round = 0; round < 12; round += 1) {
      const id = newAccount();
      const user = await ready(id);
      await user.confirm();
      const account = aigc.accounts.get(id);
      if (!account) throw new Error("no account");
      const visitor = browser();
      const ticket = ticketFor(id);
      clock = 0;
      const entering = visitor.enter(ticket);
      const sending = Bun.sleep(round % 4).then(() => phoneTask(user.id));
      await Bun.sleep(round % 6);
      account.disabled = true;
      clock = 4 * MINUTE;
      await Promise.allSettled([entering, sending, service.sweep()]);
      // 登录要是抢在后面记成了「刚核对过、没停用」，下一次巡查会改回来；巡查只看还没停用的。
      clock = 8 * MINUTE;
      await service.sweep();
      expect(await service.closed(user.id)).toBe(true);
      expect(await visitor.whoAmI()).toBeUndefined();
      expect(await user.whoAmI()).toBeUndefined();
      const tasks = await runAsTenant(user.id, async () =>
        database
          .select({ status: phoneTasks.status })
          .from(phoneTasks)
          .where(eq(phoneTasks.ownerUserId, user.id)),
      );
      for (const { status } of tasks) expect(status).toBe("cancelled");
      await expect(phoneTask(user.id)).rejects.toThrow("account_unavailable");
    }
  },
  SLOW_MS,
);

test("巡查时一个人没断开成，排在后面的人照常断开，最后仍报出来", async () => {
  // 比一批多一个：没断开成的在头一批，另一个停用的排到下一批。
  const ids = Array.from({ length: 11 }, () => newAccount());
  const people: string[] = [];
  for (const [at, id] of ids.entries()) {
    people.push((await service.resolve(id)).userId);
    await asPlatform(() =>
      database
        .update(xiongbaoAccountLinks)
        .set({ checkedAt: new Date(at) })
        .where(eq(xiongbaoAccountLinks.accountId, id)),
    );
  }
  const [stuck, last] = [people[0], people.at(-1)];
  for (const id of [ids[0], ids.at(-1)]) {
    const account = aigc.accounts.get(id ?? "");
    if (!account) throw new Error("no account");
    account.disabled = true;
  }
  const sweeping = createAccountService({
    ...serviceDeps,
    onDisabled: async (userId) => {
      if (userId === stuck) throw new Error("数据库忙");
      await serviceDeps.onDisabled?.(userId);
    },
  });
  await expect(sweeping.sweep()).rejects.toThrow("数据库忙");
  expect(cancelled).toContain(last ?? "");
  expect(cancelled).not.toContain(stuck ?? "");
});

test("专用地址早被别人注册过：本人不会登进他的账户，仍能绑到自己原来的账户", async () => {
  const id = newAccount();
  const squatter = browser();
  // 0.2.28 还不拦这种地址。
  await asAccountProvisioner(() =>
    squatter.signUp(`xb-${id}@account.xiongbao.invalid`),
  );
  const theirs = await squatter.whoAmI();
  expect(theirs).toBe((await autoUserOf(id)) ?? "none");
  const visitor = browser();
  expect(await visitor.enter(ticketFor(id))).toBe(
    `${APP}/sign?account=disabled`,
  );
  expect(await visitor.whoAmI()).toBeUndefined();
  await expect(service.resolve(id)).rejects.toThrow("disabled");
  expect(await holderOf(id)).toBeUndefined();
  const user = await ready(id);
  expect((await user.confirm()).status).toBe(200);
  await visitor.enter(ticketFor(id));
  expect(await visitor.whoAmI()).toBe(user.id);
});

test("停用以后对应丢了（撤过那张表）：账号恢复了还进得来，管理员停用的仍进不来", async () => {
  for (const byAdmin of [false, true]) {
    const id = newAccount();
    await browser().enter(ticketFor(id));
    const userId = (await holderOf(id)) ?? "";
    const account = aigc.accounts.get(id);
    if (!account) throw new Error("no account");
    if (byAdmin) await suspendTenant(database, userId, { id: "boss" });
    else {
      account.disabled = true;
      expect(await service.check(id)).toBe("closed");
      account.disabled = false;
    }
    await asPlatform(() =>
      database
        .delete(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.accountId, id)),
    );
    const visitor = browser();
    await visitor.enter(ticketFor(id));
    expect(await visitor.whoAmI()).toBe(byAdmin ? undefined : userId);
  }
});

test("停用过又恢复的空工作区也能让出账号，以后还回得去", async () => {
  const id = newAccount();
  await browser().enter(ticketFor(id));
  const emptyId = (await holderOf(id)) ?? "";
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  clock = 4 * MINUTE;
  await service.sweep();
  account.disabled = false;
  const user = await ready(id);
  expect((await user.confirm()).status).toBe(200);
  await asPlatform(() => database.delete(users).where(eq(users.id, user.id)));
  const back = browser();
  expect(await back.enter(ticketFor(id))).toBe(`${APP}/`);
  expect(await back.whoAmI()).toBe(emptyId);
});
