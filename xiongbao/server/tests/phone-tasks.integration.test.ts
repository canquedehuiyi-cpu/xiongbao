import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";
import { createAuditStore } from "../src/audit";
import { createAuth } from "../src/auth";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  accounts,
  channels,
  phoneTasks,
  revokedAccess,
  routines,
  sessions,
  threads,
  usageCounters,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPeopleStore } from "../src/people/store";
import { createPhoneMcpRoutes } from "../src/phone-tasks/mcp-routes";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import { createPhoneTaskStore } from "../src/phone-tasks/store";
import {
  ACCOUNT_REVOKER,
  restoreTenant,
  suspendTenant,
} from "../src/platform/store";
import type { GrantedTool } from "../src/plugins/tools";
import { createQuotaService } from "../src/quota/limits";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, currentTenant, runAsTenant } from "../src/tenant/context";
import { avatarAgentId } from "../src/tenant/provisioning";
import { createWorkQueue } from "../src/work/queue";
import { createAccountClient } from "../src/xiongbao-account/client";
import { phoneTasksConfig } from "../src/xiongbao-account/config";
import {
  accountEmail,
  asAccountProvisioner,
} from "../src/xiongbao-account/identity";
import { createAccountRoutes } from "../src/xiongbao-account/routes";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import {
  createAccountNoticeRoutes,
  NOTICES_PER_MINUTE,
} from "../src/xiongbao-account/status-routes";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * 熊宝账号登录和手机远程派任务，对着真数据库、假的 AIGC 账号服务和假的一轮跑：谁能进、停用多快生效、
 * 重试会不会重复开工、次数和隔离、取消和清空。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
const SERVICE_KEY = "s".repeat(40);
const PHONE_KEY = "p".repeat(40);
const APP = "https://work.example";
const MINUTE = 60_000;

/** 假的 AIGC 账号服务：按约定的接口答。 */
const aigc = {
  down: false,
  /** 设了的话，下一个答复先算好、再等它放行才送到。 */
  slow: undefined as Promise<void> | undefined,
  accounts: new Map<
    string,
    { userName: string; disabled: boolean; expired?: boolean }
  >(),
  tickets: new Map<string, string>(),
  plans: new Map<string, { plan: string; expiresAt: number | null }>(),
  calls: 0,
  paths: new Set<string>(),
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
  aigc.calls += 1;
  if (aigc.down) throw new Error("connect refused");
  const headers = new Headers(init.headers);
  if (headers.get("x-xiongbao-service-key") !== SERVICE_KEY)
    return Response.json({ message: "服务密钥无效" }, { status: 401 });
  const body = JSON.parse(String(init.body)) as Record<string, string>;
  const path = new URL(url).pathname.split("/").at(-1);
  aigc.paths.add(path ?? "");
  let id = body.userId ?? "";
  if (path === "exchange") {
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
      data: aigc.plans.get(id) ?? { plan: "free", expiresAt: null },
    });
  return Response.json({ data: { id, ...account } });
}

let clock = 0;
const now = () => new Date(Date.now() + clock);

const config = {
  auth: {
    baseUrl: APP,
    secret: "x".repeat(40),
    trustedOrigins: [APP],
    signUp: "open",
    initialAdminEmails: ["boss@acme.test"],
    allowedEmailDomains: ["acme.test"],
  },
  xiongbaoAccount: { only: true },
  keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
} as unknown as DeploymentConfig;
const people = createPeopleStore(database, []);
const auth = createAuth(
  config,
  database,
  (email) => people.isRevoked(email),
  auditStore,
);
const accountSessions = createAccountSessions(auth);
/** 设了的话，停人停到一半时等它放行。 */
let stopping: Promise<void> | undefined;
/** 每次去停正在跑的东西时，人是不是停着：没停着的话，正在答的对话不会停。 */
const cuts: boolean[] = [];
const service = createAccountService({
  database,
  client: createAccountClient({
    url: "https://aigc.example",
    serviceKey: SERVICE_KEY,
    fetch: aigcFetch,
  }),
  createUser: accountSessions.createUser,
  auditStore,
  plans: new Map([["vip", "pro"]]),
  onDisabled: async (userId) => {
    await stopping;
    cuts.push(await isAccessRevoked(database, userId));
    await runner.cancel(userId);
  },
  now,
});
const enterRoutes = createAccountRoutes({
  service,
  openSession: accountSessions.openSession,
  loginUrl: "https://aigc.example/?open=employee",
  appUrl: APP,
});

const limits = {
  perDay: new Map([
    ["default", 3],
    ["pro", 5],
  ]),
  maxActive: 2,
  retentionDays: 7,
};
const quota = createQuotaService(database);
const store = createPhoneTaskStore({ database, quota, config: limits, now });

/** 假的一轮：每个测试换成自己要的。 */
let turn: TurnRunner = async () => ({ replyText: "好了" });
const turns: Parameters<TurnRunner>[0][] = [];
let search = async (_query: string) => "";
const searchTool: GrantedTool = {
  name: "web_search",
  ref: "bot/web_search",
  description: "搜",
  parameters: z.object({ query: z.string() }),
  execute: async (args) => search(String((args as { query: string }).query)),
} as GrantedTool;
const { phoneTaskToolsNow } = await import("../src/phone-tasks/turn-scope");
const runnerDeps: Parameters<typeof createPhoneTaskRunner>[0] = {
  store,
  queue: createWorkQueue(database),
  owner: `test-${randomUUID()}`,
  runTurn: async (input) => {
    turns.push(input);
    return turn(input);
  },
  webTools: async () => [searchTool],
  isRevoked: (id) => isAccessRevoked(database, id),
  config: { enabled: true, timeoutMs: 5_000, webCalls: 2 },
  beatMs: 20,
};
const runner = createPhoneTaskRunner(runnerDeps);
const phoneDeps = {
  key: PHONE_KEY,
  enabled: true,
  accounts: service,
  store,
  runner,
};
const phone = createPhoneMcpRoutes(phoneDeps);

const openClients: Client[] = [];
async function clientFor(accountId: string, key = PHONE_KEY, routes = phone) {
  const client = new Client({ name: "phone-server", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://phone.test/"), {
      requestInit: {
        headers: {
          authorization: `Bearer ${key}`,
          "x-xiongbao-user-id": accountId,
        },
      },
      fetch: async (url, init) => routes.request(String(url), init),
    }),
  );
  openClients.push(client);
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })).structuredContent as {
      // biome-ignore lint/suspicious/noExplicitAny: 测试里直接读各工具的答复
      [key: string]: any;
    };
}
const rawCall = (headers: Record<string, string>) =>
  phone.request("http://phone.test/", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const task = (request = "查一下明天北京的天气", kind = "research") => ({
  requestId: randomUUID(),
  kind,
  request,
});
/** 整个人停用时没做完的任务，记成这样。 */
const VOIDED = { status: "failed", errorCode: "account_disabled" };
/** 建好一件，不排队，谁也没开工。 */
const unstarted = async (userId: string) =>
  (
    await store.create(userId, {
      requestId: randomUUID(),
      kind: "research",
      request: "还没开工的",
    })
  ).task.id;
const used = async (userId: string) => {
  const { today, month } = await store.usage(userId);
  return { today: today.used, month: month.used };
};
const linkOf = async (accountId: string) =>
  asPlatform(async () => {
    const [link] = await database
      .select()
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.accountId, accountId));
    return link;
  });
const userOf = async (accountId: string) => {
  const link = await linkOf(accountId);
  if (!link) throw new Error("no link");
  return link.userId;
};
/** 走完一次登录：先 `start` 拿 `state`，再带着票据回来。 */
const begin = async (redirect = "") => {
  const response = await enterRoutes.request(`/start${redirect}`);
  const login = new URL(response.headers.get("location") ?? "");
  return {
    login,
    state: login.searchParams.get("state") ?? "",
    cookie: cookieOf(response),
  };
};
const arrive = (ticket: string, query: string, cookie = "") =>
  enterRoutes.request(`/enter?aigc_ticket=${ticket}${query}`, {
    headers: { cookie },
  });
const enter = async (
  ticket: string,
  query = "&redirect=/",
  started = begin(),
) => {
  const { state, cookie } = await started;
  return arrive(ticket, `${query}&state=${state}`, cookie);
};
const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .filter((each) => !/Max-Age=0/i.test(each))
    .map((each) => each.split(";")[0])
    .join("; ");
const whoIs = (cookie: string) =>
  asPlatform(() => auth.api.getSession({ headers: new Headers({ cookie }) }));

let releaseRoleWriter: (() => Promise<void>) | undefined;
beforeAll(async () => {
  releaseRoleWriter = await bindTestRoleWriter(database);
});
beforeEach(() => {
  clock = 0;
  aigc.down = false;
  turns.length = 0;
  turn = async () => ({ replyText: "好了" });
  search = async () => "";
});
afterAll(async () => {
  await runner.idle();
  for (const client of openClients) await client.close();
  await asPlatform(async () => {
    for (const id of aigc.accounts.keys()) {
      const email = `xb-${id}@account.xiongbao.invalid`;
      await database.delete(users).where(eq(users.email, email));
      await database
        .delete(revokedAccess)
        .where(eq(revokedAccess.email, email));
    }
  });
  await releaseRoleWriter?.();
  await database.$client.end({ timeout: 5 });
});

test("一张票据登录一次，第二次打不开；再来还是同一个人", async () => {
  const id = newAccount("小王");
  const ticket = ticketFor(id);
  const first = await enter(ticket);
  expect(first.status).toBe(302);
  expect(first.headers.get("location")).toBe(`${APP}/`);
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(first.headers.get("referrer-policy")).toBe("no-referrer");
  const session = await whoIs(cookieOf(first));
  expect(session?.user.name).toBe("小王");
  expect(session?.user.id).toBe(await userOf(id));

  const again = await enter(ticket);
  expect(again.headers.get("location")).toBe(`${APP}/sign?account=expired`);
  expect(cookieOf(again)).toBe("");

  const later = await whoIs(cookieOf(await enter(ticketFor(id))));
  expect(later?.user.id).toBe(session?.user.id ?? "");
});

test("登录完回到原来那一页，但不会被带去别的网站", async () => {
  const id = newAccount();
  const started = begin("?redirect=/tasks?x=1");
  const { login, state } = await started;
  expect(state).toMatch(/^[a-f0-9]{64}$/);
  expect(login.toString()).toBe(
    `https://aigc.example/?open=employee&state=${state}`,
  );
  const back = await enter(ticketFor(id), "&redirect=/", started);
  expect(back.headers.get("location")).toBe(`${APP}/tasks?x=1`);
  for (const bad of [
    "//evil.test",
    "/\\evil.test",
    "https://evil.test",
    "/api/x",
  ])
    expect(
      (
        await enter(ticketFor(id), `&redirect=${encodeURIComponent(bad)}`)
      ).headers.get("location"),
    ).toBe(`${APP}/`);
});

test("打开别人带票据的链接，不会登录成那个人", async () => {
  const theirs = newAccount("别人");
  const signedIn = (response: Response) =>
    /session_token/.test(cookieOf(response));
  const at = (response: Response) =>
    new URL(response.headers.get("location") ?? "");
  const ticket = ticketFor(theirs);

  // 直接点开：不用这张票据，改走一趟自己的登录。
  const opened = await arrive(ticket, "&redirect=/tasks");
  expect(signedIn(opened)).toBe(false);
  expect(at(opened).origin).toBe("https://aigc.example");
  expect(aigc.tickets.has(ticket)).toBe(true);

  // 链接里编一个 state，或者用别人自己那次登录的 state：对不上这个浏览器，都拒绝。
  const { state } = await begin();
  const mine = await begin();
  for (const [query, cookie] of [
    [`&state=${state}`, ""],
    [`&state=${state}`, mine.cookie],
    ["&state=", mine.cookie],
    ["&state=x", "xiongbao_account_state=x"],
  ] as const) {
    const refused = await arrive(ticket, query, cookie);
    expect(refused.headers.get("location")).toBe(`${APP}/sign?account=expired`);
    expect(signedIn(refused)).toBe(false);
  }
  expect(aigc.tickets.has(ticket)).toBe(true);

  // 从 AIGC 点进来的人走完补的那一趟，登录成自己，回到要去的那一页。
  const me = newAccount("我");
  const back = await arrive(
    ticketFor(me),
    `&redirect=/&state=${at(opened).searchParams.get("state")}`,
    cookieOf(opened),
  );
  expect(back.headers.get("location")).toBe(`${APP}/tasks`);
  expect((await whoIs(cookieOf(back)))?.user.name).toBe("我");

  // AIGC 没把 state 带回来：补走一趟还是没有就停下，不来回跳。
  const stuck = await arrive(ticketFor(me), "&redirect=/", cookieOf(opened));
  expect(stuck.headers.get("location")).toBe(`${APP}/sign?account=expired`);
});

test("同名邮箱不合并，也没人能用密码占熊宝账号的地址", async () => {
  const id = newAccount();
  const signUp = (email: string) =>
    asPlatform(() =>
      auth.handler(
        new Request(`${APP}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: APP },
          body: JSON.stringify({
            name: "占位",
            email,
            password: "a-passphrase-long-enough",
          }),
        }),
      ),
    );
  const squat = await signUp(`xb-${id}@account.xiongbao.invalid`);
  expect(squat.status).toBe(403);
  // 只留熊宝账号登录时，普通注册也关着。
  const stranger = await signUp("somebody@acme.test");
  expect(stranger.status).toBe(403);
  expect(await stranger.text()).toContain("请用熊宝账号登录");
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(`${APP}/`);
});

test("专用地址早被别人注册过：本人不会登进他的账户", async () => {
  const id = newAccount();
  // 0.2.28 还不拦这种地址，别人可以拿它设密码注册。
  const squatter = await asPlatform(() =>
    asAccountProvisioner(() =>
      accountSessions.createUser({ email: accountEmail(id), name: "占位" }),
    ),
  );
  await asPlatform(() =>
    database.insert(accounts).values({
      id: randomUUID(),
      accountId: squatter,
      providerId: "credential",
      userId: squatter,
      password: "hash",
    }),
  );
  const response = await enter(ticketFor(id));
  expect(response.headers.get("location")).toBe(`${APP}/sign?account=disabled`);
  await expect(service.resolve(id)).rejects.toThrow("disabled");
  expect(await linkOf(id)).toBeUndefined();
});

test("停用前问的「正常」迟到了，不会盖掉停用；真恢复了再问就通", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const late = Promise.withResolvers<void>();
  aigc.slow = late.promise;
  const asking = service.check(id);
  while (aigc.slow) await Bun.sleep(1);
  clock += 1000;
  aigc.accounts.set(id, { userName: "小熊", disabled: true });
  expect(await service.check(id)).toBe("closed");
  late.resolve();
  expect(await asking).toBe("closed");
  expect(await isAccessRevoked(database, userId)).toBe(true);
  expect((await linkOf(id))?.disabled).toBe(true);

  clock += 1000;
  aigc.accounts.set(id, { userName: "小熊", disabled: false });
  expect(await service.check(id)).toBe("active");
  expect(await isAccessRevoked(database, userId)).toBe(false);
});

test("人停到一半时「正常」才到，停完还是停着", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const late = Promise.withResolvers<void>();
  aigc.slow = late.promise;
  const asking = service.check(id);
  while (aigc.slow) await Bun.sleep(1);
  clock += 1000;
  aigc.accounts.set(id, { userName: "小熊", disabled: true });
  const rest = Promise.withResolvers<void>();
  stopping = rest.promise;
  const closing = service.check(id);
  while (!(await isAccessRevoked(database, userId))) await Bun.sleep(1);
  // 会员档位这一问答得出来，迟到的那次才走得到最后。
  aigc.accounts.set(id, { userName: "小熊", disabled: false });
  late.resolve();
  await asking;
  cuts.length = 0;
  rest.resolve();
  stopping = undefined;
  expect(await closing).toBe("closed");
  expect((await linkOf(id))?.disabled).toBe(true);
  expect(await isAccessRevoked(database, userId)).toBe(true);
  // 第一次去停时人被放开了，补停以后还要再停一次正在跑的。
  expect(cuts).toEqual([false, true]);
});

test("停用时没取消成的手机任务，跑着也会自己发现，取消掉", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const call = await clientFor(id);
  const [running, aborted] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  turn = ({ signal }) =>
    new Promise((_, reject) => {
      signal?.addEventListener("abort", () => {
        aborted.resolve();
        reject(new Error("aborted"));
      });
      running.resolve();
    });
  const { taskId } = await call("createTask", task());
  await running.promise;
  const userId = await userOf(id);
  await suspendTenant(database, userId, { id: "admin" });
  await Promise.race([aborted.promise, Bun.sleep(2_000)]);
  expect(await store.get(userId, taskId)).toMatchObject({
    status: "failed",
    errorCode: "account_disabled",
  });
  await runner.idle();
  await restoreTenant(database, userId);
});

test.each([
  ["出错", () => Promise.reject(new Error("ended early"))],
  ["好好地停下，只写了一半", async () => ({ replyText: "# 半篇\n\n只写" })],
] as [string, () => Promise<{ replyText: string }>][])(
  "停用时对话自己先停下（%s），任务还没轮到取消：也记成取消",
  async (_how, end) => {
    const id = newAccount();
    await enter(ticketFor(id));
    const call = await clientFor(id);
    const running = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    turn = async () => {
      running.resolve();
      await stopped.promise;
      return end();
    };
    const { taskId } = await call("createTask", task("写一份", "document"));
    await running.promise;
    const userId = await userOf(id);
    await suspendTenant(database, userId, { id: "admin" });
    stopped.resolve();
    await runner.idle();
    expect(await store.get(userId, taskId)).toMatchObject({
      status: "failed",
      errorCode: "account_disabled",
    });
    await restoreTenant(database, userId);
  },
);

test("账号停用后几分钟内退出登录、停掉任务，重新启用后能再进", async () => {
  const id = newAccount();
  const cookie = cookieOf(await enter(ticketFor(id)));
  const call = await clientFor(id);
  let aborted = false;
  turn = ({ signal }) =>
    new Promise((_, reject) =>
      signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }),
    );
  const { taskId } = await call("createTask", task());
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  await service.sweep();
  expect(await whoIs(cookie)).not.toBeNull();
  clock = 4 * MINUTE;
  await service.sweep();
  expect(await whoIs(cookie)).toBeNull();
  await runner.idle();
  expect(aborted).toBe(true);
  expect(await store.get(await userOf(id), taskId)).toMatchObject(VOIDED);
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(
    `${APP}/sign?account=disabled`,
  );
  expect(
    (
      await rawCall({
        authorization: `Bearer ${PHONE_KEY}`,
        "x-xiongbao-user-id": id,
      })
    ).status,
  ).toBe(403);

  account.disabled = false;
  expect(await whoIs(cookieOf(await enter(ticketFor(id))))).not.toBeNull();
});

const notices = createAccountNoticeRoutes({ key: SERVICE_KEY, service });
const notify = (
  userId: unknown,
  { key = SERVICE_KEY, routes = notices } = {},
) =>
  routes.request("/recheck", {
    method: "POST",
    headers: {
      "x-xiongbao-service-key": key,
      "content-type": "application/json",
    },
    body: JSON.stringify({ userId }),
  });

test("账号注销：收到通知马上退出登录、停掉任务，内容留着；恢复后还是原来的人", async () => {
  const id = newAccount();
  const cookie = cookieOf(await enter(ticketFor(id)));
  const userId = await userOf(id);
  const call = await clientFor(id);
  const { taskId: done } = await call("createTask", task());
  await runner.idle();
  turn = ({ signal }) =>
    new Promise((_, reject) =>
      signal?.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  const { taskId: open } = await call("createTask", task());

  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  Object.assign(account, { userName: "已注销", disabled: true, deleted: true });
  const answer = await notify(id.toUpperCase());
  expect(answer.status).toBe(200);
  expect(await answer.json()).toEqual({ status: "closed" });
  expect(await whoIs(cookie)).toBeNull();
  await runner.idle();
  expect(await store.get(userId, open)).toMatchObject(VOIDED);
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(
    `${APP}/sign?account=disabled`,
  );
  expect(
    (
      await rawCall({
        authorization: `Bearer ${PHONE_KEY}`,
        "x-xiongbao-user-id": id,
      })
    ).status,
  ).toBe(403);
  // 重复通知，结果一样；做完的内容没有删。
  expect(await (await notify(id)).json()).toEqual({ status: "closed" });
  expect((await store.get(userId, done))?.status).toBe("succeeded");

  aigc.accounts.set(id, { userName: "熊宝用户12345678", disabled: false });
  expect(await (await notify(id)).json()).toEqual({ status: "active" });
  const back = await whoIs(cookieOf(await enter(ticketFor(id))));
  expect(back?.user.id).toBe(userId);
});

test("停用时有任务在跑、有任务排着、有定时任务，几个通知一起来：都停下，各停一次，之后再来也不变", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const agentId = avatarAgentId(userId);
  const routine = { id: randomUUID(), channelId: randomUUID() };
  await runAsTenant(userId, async () => {
    await database
      .insert(channels)
      .values({ id: routine.channelId, name: "每天", description: "" });
    await database.insert(routines).values({
      id: routine.id,
      ownerUserId: userId,
      agentId,
      channelId: routine.channelId,
      instruction: "每天看一眼",
      cron: "* * * * *",
      nextRunAt: new Date(),
    });
  });
  const scheduled = () =>
    runAsTenant(userId, async () => {
      const [row] = await database
        .select({ enabled: routines.enabled })
        .from(routines)
        .where(eq(routines.id, routine.id));
      return row?.enabled;
    });
  expect(await scheduled()).toBe(true);

  const call = await clientFor(id);
  let aborted = 0;
  turn = ({ signal }) =>
    new Promise((_, reject) =>
      signal?.addEventListener("abort", () => {
        aborted += 1;
        reject(new Error("aborted"));
      }),
    );
  const before = turns.length;
  const { taskId: open } = await call("createTask", task());
  while (turns.length === before) await Bun.sleep(5);
  // 建好了、还没排进队列的：巡查补排时人已经停用了。
  const { task: waiting } = await store.create(userId, {
    requestId: randomUUID(),
    kind: "research",
    request: "排着的",
  });

  Object.assign(aigc.accounts.get(id) ?? {}, { disabled: true });
  const answers = await Promise.all([notify(id), notify(id), notify(id)]);
  for (const answer of answers)
    expect(await answer.json()).toEqual({ status: "closed" });
  await runner.idle();
  await runner.kick(userId, waiting.id);
  await runner.idle();
  expect(aborted).toBe(1);
  expect(turns.length).toBe(before + 1);
  for (const taskId of [open, waiting.id])
    expect(await store.get(userId, taskId)).toMatchObject(VOIDED);
  expect(await scheduled()).toBe(false);

  expect(await (await notify(id)).json()).toEqual({ status: "closed" });
  expect(await isAccessRevoked(database, userId)).toBe(true);

  // 恢复以后通知再重复，不会又停一次；定时任务要本人自己重新打开。
  Object.assign(aigc.accounts.get(id) ?? {}, { disabled: false });
  for (const _ of [1, 2])
    expect(await (await notify(id)).json()).toEqual({ status: "active" });
  expect(await isAccessRevoked(database, userId)).toBe(false);
  expect(await scheduled()).toBe(false);
});

test("停用时还没开工的手机任务不算次数，写明原因，恢复后当天就能重新派；开了工的照算，只退一次", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const call = await clientFor(id);
  await call("createTask", task());
  await runner.idle();
  turn = ({ signal }) =>
    new Promise((_, reject) =>
      signal?.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  const before = turns.length;
  const { taskId: open } = await call("createTask", task());
  while (turns.length === before) await Bun.sleep(5);
  const waiting = await unstarted(userId);
  expect(await used(userId)).toEqual({ today: 3, month: 3 });

  Object.assign(aigc.accounts.get(id) ?? {}, { disabled: true });
  await Promise.all([notify(id), notify(id)]);
  await runner.idle();
  expect(await used(userId)).toEqual({ today: 2, month: 2 });
  Object.assign(aigc.accounts.get(id) ?? {}, { disabled: false });
  expect(await (await notify(id)).json()).toEqual({ status: "active" });
  expect(await used(userId)).toEqual({ today: 2, month: 2 });
  for (const taskId of [open, waiting])
    expect((await call("getTask", { taskId })).error).toEqual({
      code: "account_disabled",
      message: "账号停用过，这件任务已经作废。需要的话，请重新派一次。",
    });

  // 一天三次：重新派的这件正好补上作废的那件，再多就没有了。
  turn = async () => ({ replyText: "好了" });
  expect((await call("createTask", task())).taskId).toBeString();
  await runner.idle();
  expect((await call("createTask", task())).error.code).toBe("daily_limit");
});

test("停用期间才领到的手机任务：不开工，不算次数，写明原因，恢复时不再退一次", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const kept = await unstarted(userId);
  await runner.kick(userId, kept);
  await runner.idle();
  const waiting = await unstarted(userId);
  expect(await used(userId)).toEqual({ today: 2, month: 2 });
  turns.length = 0;

  await suspendTenant(database, userId, { id: "admin" });
  await runner.kick(userId, waiting);
  await runner.idle();
  await restoreTenant(database, userId);
  expect(turns).toHaveLength(0);
  expect(await store.get(userId, waiting)).toMatchObject(VOIDED);
  expect((await store.get(userId, kept))?.status).toBe("succeeded");
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test("停用收任务的那一刻正好又派来一件：照样按作废收，次数退回，不当成取消", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  await unstarted(userId);
  await suspendTenant(database, userId, { id: "admin" });
  let cancelling: Promise<unknown> = Promise.resolve();
  const late = await runAsTenant(userId, () =>
    database.transaction(async (transaction) => {
      const inside = transaction as unknown as typeof database;
      const { task: made } = await createPhoneTaskStore({
        database: inside,
        quota: createQuotaService(inside),
        config: limits,
        now,
      }).create(userId, {
        requestId: randomUUID(),
        kind: "research",
        request: "停用时正在派的",
      });
      // 收任务的退先前那件的次数，正等着这一件记完次数。
      cancelling = runner.cancel(userId);
      while (
        !(
          await transaction.execute(
            sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`,
          )
        ).length
      )
        await Bun.sleep(5);
      return made.id;
    }),
  );
  await cancelling;
  await restoreTenant(database, userId);
  expect(await store.get(userId, late)).toMatchObject(VOIDED);
  expect(await used(userId)).toEqual({ today: 0, month: 0 });
});

test("管理员停用时对话自己先停下的，记成停用停下的，不是没做成", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const running = await unstarted(userId);
  turn = async () => {
    await suspendTenant(database, userId, { id: "admin" });
    throw new Error("The Bot is paused.");
  };
  await runner.kick(userId, running);
  await runner.idle();
  turn = async () => ({ replyText: "好了" });
  await restoreTenant(database, userId);
  expect(await store.get(userId, running)).toMatchObject(VOIDED);
  // 开过工的照算。
  expect(await used(userId)).toEqual({ today: 1, month: 1 });
});

test("恢复时才作废的手机任务，当天的次数也不占", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  await unstarted(userId);
  await suspendTenant(database, userId, { id: "admin" });
  await restoreTenant(database, userId);
  expect(await used(userId)).toEqual({ today: 0, month: 0 });
});

test("只断开了熊宝登录、人还在的老用户：手机任务照常算取消，次数不退", async () => {
  const userId = randomUUID();
  await asPlatform(() =>
    database
      .insert(users)
      .values({ id: userId, email: `${userId}@acme.test`, name: "老用户" }),
  );
  try {
    await runAsTenant(userId, () =>
      database.insert(xiongbaoAccountLinks).values({
        userId,
        accountId: randomUUID(),
        userName: "老用户",
      }),
    );
    const waiting = await unstarted(userId);
    await runAsTenant(userId, () =>
      database
        .update(xiongbaoAccountLinks)
        .set({ disabled: true })
        .where(eq(xiongbaoAccountLinks.userId, userId)),
    );
    await runner.cancel(userId);
    expect(await store.get(userId, waiting)).toMatchObject({
      status: "cancelled",
      errorCode: null,
    });
    expect(await used(userId)).toEqual({ today: 1, month: 1 });
  } finally {
    await asPlatform(() => database.delete(users).where(eq(users.id, userId)));
  }
});

test("没登录、但手上还有定时任务的人，停用的通知丢了也几分钟内停", async () => {
  const [busy, idle] = [newAccount(), newAccount()];
  for (const id of [busy, idle]) {
    await enter(ticketFor(id));
    const userId = await userOf(id);
    await asPlatform(() =>
      database.delete(sessions).where(eq(sessions.userId, userId)),
    );
  }
  const userId = await userOf(busy);
  const channelId = randomUUID();
  await runAsTenant(userId, async () => {
    await database
      .insert(channels)
      .values({ id: channelId, name: "每天", description: "" });
    await database.insert(routines).values({
      id: randomUUID(),
      ownerUserId: userId,
      agentId: avatarAgentId(userId),
      channelId,
      instruction: "每天看一眼",
      cron: "0 9 * * *",
      nextRunAt: new Date(),
    });
  });
  for (const id of [busy, idle])
    aigc.accounts.set(id, { userName: "已注销", disabled: true });
  clock = 4 * MINUTE;
  await service.sweep();
  expect((await linkOf(busy))?.disabled).toBe(true);
  expect((await linkOf(idle))?.disabled).toBe(false);
  clock = 61 * MINUTE;
  await service.sweep();
  expect((await linkOf(idle))?.disabled).toBe(true);
});

test("注销后通知丢了也能补上：恢复和到期每天查一次，连不上时原样不动", async () => {
  const DAY = 24 * 60 * MINUTE;
  const [back, gone] = [newAccount(), newAccount()];
  for (const id of [back, gone]) {
    await enter(ticketFor(id));
    aigc.accounts.set(id, { userName: "已注销", disabled: true });
    expect(await (await notify(id)).json()).toEqual({ status: "closed" });
  }
  const closed = async (id: string) =>
    isAccessRevoked(database, await userOf(id));
  // 一个恢复了，一个过了期限，两条通知都没到。
  aigc.accounts.set(back, { userName: "熊宝用户12345678", disabled: false });
  aigc.accounts.set(gone, {
    userName: "已注销",
    disabled: true,
    expired: true,
  });
  clock = DAY - MINUTE;
  await service.sweep();
  expect(await closed(back)).toBe(true);
  clock = DAY + MINUTE;
  aigc.down = true;
  await service.sweep();
  expect(await closed(back)).toBe(true);
  aigc.down = false;
  await service.sweep();
  expect(await closed(back)).toBe(false);
  expect(await closed(gone)).toBe(true);
  // 到期的只是一直停着，人和内容都在；重复通知也一样。
  const userId = await userOf(gone);
  expect(await (await notify(gone)).json()).toEqual({ status: "closed" });
  expect(await userOf(gone)).toBe(userId);
});

test("停用和核对撞在一起，标记被盖成好的，恢复后也进得来", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  await suspendTenant(database, await userOf(id), { id: ACCOUNT_REVOKER });
  expect(await (await notify(id)).json()).toEqual({ status: "active" });
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(`${APP}/`);
});

test("通知只是叫这边去回查：账号好好的不停人，没来过的不建人，问不到就答 503", async () => {
  const id = newAccount();
  const cookie = cookieOf(await enter(ticketFor(id)));
  expect(await (await notify(id)).json()).toEqual({ status: "active" });
  const stranger = newAccount();
  const calls = aigc.calls;
  expect(await (await notify(stranger)).json()).toEqual({ status: "unknown" });
  expect(aigc.calls).toBe(calls);
  aigc.down = true;
  const unreachable = await notify(id);
  expect(unreachable.status).toBe(503);
  expect((await unreachable.json()).error.code).toBe("account_unavailable");
  expect(await whoIs(cookie)).not.toBeNull();
});

test("通知入口只认服务密钥，编号不对不查，太频繁就缓一缓", async () => {
  const checked: string[] = [];
  let at = 1_000_000;
  const routes = createAccountNoticeRoutes({
    key: SERVICE_KEY,
    service: {
      check: async (id) => {
        checked.push(id);
        return "active";
      },
    },
    now: () => at,
  });
  const id = randomUUID();
  expect((await notify(id, { key: PHONE_KEY, routes })).status).toBe(401);
  expect((await routes.request("/recheck", { method: "POST" })).status).toBe(
    401,
  );
  expect((await notify("1", { routes })).status).toBe(400);
  expect((await notify(undefined, { routes })).status).toBe(400);
  expect((await notify("x".repeat(5000), { routes })).status).toBe(413);
  expect(checked).toEqual([]);
  for (let n = 0; n < NOTICES_PER_MINUTE; n += 1)
    expect((await notify(id, { routes })).status).toBe(200);
  const over = await notify(id, { routes });
  expect(over.status).toBe(429);
  expect(over.headers.get("retry-after")).toBe("60");
  at += MINUTE;
  expect((await notify(id, { routes })).status).toBe(200);
});

test("管理员在本站停用的人，账号正常也进不来", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const account = aigc.accounts.get(id);
  if (!account) throw new Error("no account");
  account.disabled = true;
  clock = 4 * MINUTE;
  await service.sweep();
  await suspendTenant(database, userId, { id: "an-admin" });
  account.disabled = false;
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(
    `${APP}/sign?account=disabled`,
  );
  await restoreTenant(database, userId);
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(`${APP}/`);
});

test("账号服务连不上：登录着的照用，新登录和新任务等它恢复", async () => {
  const id = newAccount();
  const cookie = cookieOf(await enter(ticketFor(id)));
  const call = await clientFor(id);
  const { taskId } = await call("createTask", task());
  await runner.idle();
  aigc.down = true;
  clock = 4 * MINUTE;
  expect((await service.sweep()).unreachable).toBeGreaterThan(0);
  expect(await whoIs(cookie)).not.toBeNull();
  expect((await enter(ticketFor(id))).headers.get("location")).toBe(
    `${APP}/sign?account=unavailable`,
  );
  expect((await call("getTask", { taskId })).status).toBe("succeeded");
  expect((await call("createTask", task())).error.code).toBe(
    "account_unavailable",
  );
  const stranger = await rawCall({
    authorization: `Bearer ${PHONE_KEY}`,
    "x-xiongbao-user-id": randomUUID(),
  });
  expect(stranger.status).toBe(503);
});

test("会员档位换套餐；问不到时到期就降回免费", async () => {
  const id = newAccount();
  aigc.plans.set(id, { plan: "vip", expiresAt: Date.now() + 10 * MINUTE });
  await enter(ticketFor(id));
  const userId = await userOf(id);
  expect((await quota.planFor(userId)).id).toBe("pro");
  aigc.plans.set(id, { plan: "something-new", expiresAt: null });
  clock = 4 * MINUTE;
  await service.resolve(id);
  expect((await quota.planFor(userId)).id).toBe("free");

  aigc.plans.set(id, { plan: "vip", expiresAt: Date.now() + 10 * MINUTE });
  clock = 8 * MINUTE;
  await service.resolve(id);
  expect((await quota.planFor(userId)).id).toBe("pro");
  aigc.down = true;
  clock = 11 * MINUTE;
  await service.sweep();
  expect((await quota.planFor(userId)).id).toBe("free");
});

test("密钥不对、没写账号、没有这个账号，都进不来", async () => {
  const account = { "x-xiongbao-user-id": newAccount() };
  expect((await rawCall(account)).status).toBe(401);
  expect(
    (await rawCall({ ...account, authorization: `Bearer ${"q".repeat(40)}` }))
      .status,
  ).toBe(401);
  const authorization = `Bearer ${PHONE_KEY}`;
  expect((await rawCall({ authorization })).status).toBe(400);
  expect(
    (await rawCall({ authorization, "x-xiongbao-user-id": "aigc-super-admin" }))
      .status,
  ).toBe(400);
  expect(
    (await rawCall({ authorization, "x-xiongbao-user-id": randomUUID() }))
      .status,
  ).toBe(404);
});

test("查资料：来源只认真的查到过的网址，边查边说的话不给手机", async () => {
  const id = newAccount();
  const call = await clientFor(id);
  search = async () => '{"results":[{"url":"https://real.example/a"}]}';
  const outputs: unknown[] = [];
  turn = async () => {
    const [tool] = phoneTaskToolsNow();
    for (let n = 0; n < 3; n += 1)
      outputs.push(
        await tool?.execute(
          { query: "天气" },
          { toolCallId: `${n}`, signal: new AbortController().signal },
        ),
      );
    return {
      replyText:
        "我先查一下\n\n===答复===\n明天晴。见[天气网](https://real.example/a)和[编的](https://fake.example/b)。",
    };
  };
  const created = await call("createTask", task());
  expect(created.reused).toBe(false);
  await runner.idle();
  const done = await call("getTask", { taskId: created.taskId });
  expect(done.status).toBe("succeeded");
  expect(done.result.content.startsWith("明天晴。")).toBe(true);
  expect(done.sources).toEqual([
    { title: "天气网", url: "https://real.example/a" },
  ]);
  expect(outputs[2]).toContain("次数用完");
  const userId = await userOf(id);
  expect(turns[0]).toMatchObject({
    ownerUserId: userId,
    tenantId: userId,
    agentId: `avatar-${userId}`,
    cardOwnedByCaller: true,
    initiator: { kind: "routine", id: `phone-task:${created.taskId}` },
  });
});

test("写文档：没有工具，答标题和正文", async () => {
  const call = await clientFor(newAccount());
  let tools = -1;
  turn = async () => {
    tools = phoneTaskToolsNow().length;
    return { replyText: "===答复===\n# 请假条\n\n尊敬的【待填：姓名】……" };
  };
  const { taskId } = await call("createTask", task("写张请假条", "document"));
  await runner.idle();
  const done = await call("getTask", { taskId });
  expect(tools).toBe(0);
  expect(done.title).toBe("请假条");
  expect(done.result.format).toBe("markdown");
});

test("同一个请求重试十次只开工一次、只记一次；内容变了就拒绝", async () => {
  const id = newAccount();
  const call = await clientFor(id);
  const input = task();
  const answers = await Promise.all(
    Array.from({ length: 10 }, () => call("createTask", input)),
  );
  await runner.idle();
  expect(new Set(answers.map((each) => each.taskId)).size).toBe(1);
  expect(answers.filter((each) => !each.reused)).toHaveLength(1);
  expect(turns).toHaveLength(1);
  const usage = await call("getQuota");
  expect(usage.today).toMatchObject({ used: 1, limit: 3 });
  expect(usage.month.used).toBe(1);
  expect(
    (await call("createTask", { ...input, request: "别的" })).error.code,
  ).toBe("request_conflict");
});

test("每天、每月和同时进行的上限，几个一起来也不会超", async () => {
  const id = newAccount();
  const call = await clientFor(id);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  turn = async () => {
    await held;
    return { replyText: "好了" };
  };
  const burst = await Promise.all(
    Array.from({ length: 6 }, () => call("createTask", task())),
  );
  expect(burst.filter((each) => each.taskId)).toHaveLength(2);
  expect(
    burst.filter((each) => each.error?.code === "too_many_active"),
  ).toHaveLength(4);
  release();
  await runner.idle();
  expect((await call("createTask", task())).taskId).toBeString();
  await runner.idle();
  expect((await call("createTask", task())).error.code).toBe("daily_limit");
  clock = 24 * 60 * MINUTE;
  const userId = await userOf(id);
  await runAsTenant(userId, () =>
    database
      .update(usageCounters)
      .set({ value: 50 })
      .where(eq(usageCounters.tenantId, userId)),
  );
  expect((await call("createTask", task())).error.code).toBe("monthly_limit");
});

test("看不到、动不了别人的任务", async () => {
  const mine = await clientFor(newAccount());
  const theirs = await clientFor(newAccount());
  const { taskId } = await mine("createTask", task());
  await runner.idle();
  expect((await theirs("getTask", { taskId })).error.code).toBe("not_found");
  expect((await theirs("cancelTask", { taskId })).error.code).toBe("not_found");
  await theirs("deleteTask", { taskId });
  expect((await theirs("listTasks")).tasks).toEqual([]);
  expect((await mine("getTask", { taskId })).status).toBe("succeeded");
});

test("取消正在跑的；迟到的结果不会把它改回完成", async () => {
  const call = await clientFor(newAccount());
  turn = async ({ signal }) => {
    await new Promise<void>((resolve) =>
      signal?.addEventListener("abort", () => resolve()),
    );
    return { replyText: "迟到的结果" };
  };
  const { taskId } = await call("createTask", task());
  expect((await call("cancelTask", { taskId })).status).toBe("cancelled");
  await runner.idle();
  const after = await call("getTask", { taskId });
  expect(after.status).toBe("cancelled");
  expect(after.result).toBeNull();
});

test("失败说得出原因", async () => {
  const call = await clientFor(newAccount());
  turn = async () => {
    throw new Error("model says no: secret detail");
  };
  const { taskId } = await call("createTask", task());
  await runner.idle();
  const failed = await call("getTask", { taskId });
  expect(failed.status).toBe("failed");
  expect(failed.error).toEqual({
    code: "failed",
    message: "没有做成，请稍后再试。",
  });
});

test("说到一半就停下的一轮，不把写了一半的内容当成结果交给手机", async () => {
  const call = await clientFor(newAccount());
  turn = async () => ({ replyText: "先列个提纲", stopped: true });
  const { taskId } = await call("createTask", task());
  await runner.idle();
  expect(await call("getTask", { taskId })).toMatchObject({
    status: "failed",
    error: { code: "no_answer" },
  });
});

test("删除和到期都清空内容和对话，同一编号不会再开工", async () => {
  const id = newAccount();
  const call = await clientFor(id);
  const [first, second] = [task("第一件"), task("第二件")];
  const a = await call("createTask", first);
  await runner.idle();
  const b = await call("createTask", second);
  await runner.idle();
  const userId = await userOf(id);
  await runAsTenant(userId, () =>
    database.insert(threads).values(
      [a, b].map((each) => ({
        id: `phone-task-${each.taskId}-1`,
        agentId: `avatar-${userId}`,
        messagesSnapshot: [{ role: "user", content: "第几件" }],
      })),
    ),
  );
  expect((await call("deleteTask", { taskId: a.taskId })).deleted).toBe(true);
  expect((await call("getTask", { taskId: a.taskId })).error.code).toBe(
    "not_found",
  );
  expect((await call("createTask", first)).error.code).toBe("not_found");
  clock = 8 * 24 * 60 * MINUTE;
  await runner.sweep();
  const rows = await runAsTenant(userId, async () => ({
    tasks: await database
      .select()
      .from(phoneTasks)
      .where(eq(phoneTasks.ownerUserId, userId)),
    threads: await database
      .select()
      .from(threads)
      .where(like(threads.id, "phone-task-%")),
  }));
  expect(rows.threads).toEqual([]);
  expect(rows.tasks).toHaveLength(2);
  for (const row of rows.tasks)
    expect(row).toMatchObject({ request: "", result: null, sources: [] });
  expect(turns).toHaveLength(2);
});

const writing = (request: string) => ({
  ...task(request),
  kind: "document" as const,
});
/** 一件任务的对话都还剩哪几个。 */
const threadsLeft = (userId: string) =>
  runAsTenant(userId, async () =>
    (
      await database
        .select({ id: threads.id })
        .from(threads)
        .where(
          and(eq(threads.tenantId, userId), like(threads.id, "phone-task-%")),
        )
    )
      .map((each) => each.id)
      .sort(),
  );
/** 那一轮停稳时，把对话整段存一遍。 */
const saveThread = (userId: string, threadId: string) =>
  runAsTenant(userId, () =>
    database
      .insert(threads)
      .values({
        id: threadId,
        agentId: avatarAgentId(userId),
        messagesSnapshot: [{ role: "user", content: "要删掉的内容" }],
      })
      .onConflictDoNothing(),
  );
/** 开工以后停在那里，放行才存对话、收尾。`end`：存完以后怎么收尾。 */
function heldTurn(end: () => { replyText: string }) {
  const started = Promise.withResolvers<{ ownerId: string; thread: string }>();
  const release = Promise.withResolvers<void>();
  turn = async ({ ownerUserId, threadId }) => {
    started.resolve({ ownerId: ownerUserId, thread: threadId });
    await release.promise;
    await saveThread(ownerUserId, threadId);
    return end();
  };
  return { started: started.promise, release: () => release.resolve() };
}

const late = () => ({ replyText: "迟到的结果" });
const early = (): { replyText: string } => {
  throw new Error("ended early");
};
test.each([
  ["照常答完", late, false],
  ["出错", early, false],
  // 跑着它的这个进程没人告诉，那一轮自己走完。
  ["在别的进程里删的", late, true],
] as [string, () => { replyText: string }, boolean][])(
  "删掉正在跑的任务，那一轮之后才存对话（%s）：什么都不留，别人的不动",
  async (_how, end, elsewhere) => {
    const [id, other] = [newAccount(), newAccount()];
    const [call, theirs] = [await clientFor(id), await clientFor(other)];
    const kept = await theirs("createTask", task("别人的"));
    await runner.idle();
    const [userId, otherId] = [await userOf(id), await userOf(other)];
    const theirThread = `phone-task-${kept.taskId}-1`;
    await saveThread(otherId, theirThread);

    const held = heldTurn(end);
    let taskId: string;
    if (elsewhere) {
      const here = createPhoneTaskRunner({ ...runnerDeps, beatMs: MINUTE });
      taskId = (await store.create(userId, writing("要删掉的"))).task.id;
      await here.kick(userId, taskId);
      await held.started;
      expect((await call("deleteTask", { taskId })).deleted).toBe(true);
      held.release();
      await here.idle();
      expect(await threadsLeft(userId)).toEqual([]);
    } else {
      taskId = (await call("createTask", task("要删掉的"))).taskId;
      await held.started;
      expect((await call("deleteTask", { taskId })).deleted).toBe(true);
    }
    held.release();
    await runner.idle();
    expect((await call("getTask", { taskId })).error.code).toBe("not_found");
    expect(await threadsLeft(userId)).toEqual([]);

    // 再删、再清几次都一样。
    expect((await call("deleteTask", { taskId })).deleted).toBe(true);
    await store.clearLeftover(userId, taskId);
    await runner.sweep();
    expect(await threadsLeft(userId)).toEqual([]);
    expect(await threadsLeft(otherId)).toEqual([theirThread]);
    // 拿着别人的任务编号也清不到别人的对话。
    await store.clearLeftover(userId, kept.taskId);
    await store.purge(userId, kept.taskId);
    expect(await threadsLeft(otherId)).toEqual([theirThread]);
  },
);

test("存完对话、还没来得及再删，进程就没了或者没删成：重启后和之后的巡查都会清，没删的任务的留着", async () => {
  const id = newAccount();
  const call = await clientFor(id);
  const kept = await call("createTask", task("留着的"));
  await runner.idle();
  const userId = await userOf(id);
  const mine = `phone-task-${kept.taskId}-1`;
  await saveThread(userId, mine);

  // 这个进程没删成，等于收尾之前就没了。
  const broken = createPhoneTaskRunner({
    ...runnerDeps,
    store: {
      ...store,
      clearLeftover: async () => {
        throw new Error("database is gone");
      },
    },
  });
  const held = heldTurn(late);
  const { task: gone } = await store.create(userId, writing("要删掉的"));
  await broken.kick(userId, gone.id);
  const { thread } = await held.started;
  await broken.cancel(userId, gone.id);
  await store.purge(userId, gone.id);
  held.release();
  await broken.idle();
  expect(await threadsLeft(userId)).toEqual([mine, thread].sort());

  // 重启：新的进程第一次巡查不管是什么时候删的都看；没有再开工。
  const before = turns.length;
  const restarted = createPhoneTaskRunner(runnerDeps);
  await runAsTenant(userId, () =>
    database
      .update(phoneTasks)
      .set({ purgedAt: new Date(Date.now() - 3 * 24 * 60 * MINUTE) })
      .where(eq(phoneTasks.id, gone.id)),
  );
  await restarted.sweep();
  await restarted.idle();
  expect(await threadsLeft(userId)).toEqual([mine]);
  expect(turns).toHaveLength(before);

  // 之后每次巡查都看刚删的，两次开工的对话都清。
  await call("deleteTask", { taskId: kept.taskId });
  await saveThread(userId, mine);
  await saveThread(userId, `phone-task-${kept.taskId}-2`);
  await restarted.sweep();
  expect(await threadsLeft(userId)).toEqual([]);
  expect(await store.leftovers()).toEqual([]);
});

test("三天前就删了的任务，之后才存回对话：不重启，下一次巡查就清掉；清不掉的记着，不挡别的，好了再清", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const stuck = new Set<string>();
  const steady = createPhoneTaskRunner({
    ...runnerDeps,
    store: {
      ...store,
      clearLeftover: async (ownerId, taskId) => {
        if (stuck.has(taskId)) throw new Error("not now");
        await store.clearLeftover(ownerId, taskId);
      },
    },
  });
  const deletedLongAgo = async (request: string) => {
    const { task: made } = await store.create(userId, writing(request));
    await store.cancel(userId, made.id);
    await store.purge(userId, made.id);
    await runAsTenant(userId, () =>
      database
        .update(phoneTasks)
        .set({ purgedAt: new Date(Date.now() - 3 * 24 * 60 * MINUTE) })
        .where(eq(phoneTasks.id, made.id)),
    );
    return { id: made.id, thread: `phone-task-${made.id}-1` };
  };
  const swept = async () => {
    await steady.sweep();
    return threadsLeft(userId);
  };
  const [first, second] = [
    await deletedLongAgo("一"),
    await deletedLongAgo("二"),
  ];
  // 巡查已经跑过几次了，对话才存回来。
  expect(await swept()).toEqual([]);
  expect(await swept()).toEqual([]);
  await saveThread(userId, second.thread);
  expect(await threadsLeft(userId)).toEqual([second.thread]);
  expect(await swept()).toEqual([]);

  // 一件一直清不掉：每次都再试，别的照清，好了以后也不用重启。
  stuck.add(first.id);
  await saveThread(userId, first.thread);
  await saveThread(userId, second.thread);
  for (let time = 0; time < 3; time += 1)
    expect(await swept()).toEqual([first.thread]);
  stuck.clear();
  expect(await swept()).toEqual([]);
});

test("到期的两件里一件清不掉：另一件照样清，错误照样报，好了以后下一次巡查就补清", async () => {
  const owners = [newAccount(), newAccount()];
  const users: string[] = [];
  for (const id of owners) {
    await enter(ticketFor(id));
    users.push(await userOf(id));
  }
  let stuck: string | undefined;
  const steady = createPhoneTaskRunner({
    ...runnerDeps,
    store: createPhoneTaskStore({
      database: new Proxy(database, {
        get: (target, key) =>
          key === "transaction" && stuck && currentTenant() === stuck
            ? async () => {
                throw new Error("not now");
              }
            : Reflect.get(target, key, target),
      }),
      quota,
      config: { perDay: new Map(), maxActive: 9, retentionDays: 7 },
      forget: () => undefined,
    }),
  });
  // 先遇到哪一件说不准，所以两个人各卡一次。
  for (const owner of users) {
    const expired = await Promise.all(
      users.map(async (userId) => {
        const { task: made } = await store.create(userId, writing("到期的"));
        await store.cancel(userId, made.id);
        await saveThread(userId, `phone-task-${made.id}-1`);
        await runAsTenant(userId, () =>
          database
            .update(phoneTasks)
            .set({ createdAt: new Date(Date.now() - 9 * 24 * 60 * MINUTE) })
            .where(eq(phoneTasks.id, made.id)),
        );
        return { userId, id: made.id };
      }),
    );
    const left = async () => {
      const kept: string[] = [];
      for (const { userId, id } of expired) {
        const threads = await threadsLeft(userId);
        const task = await store.get(userId, id);
        expect(threads.length > 0).toBe(task !== undefined);
        if (threads.length > 0) kept.push(userId);
      }
      return kept;
    };
    expect(await left()).toEqual(users);
    stuck = owner;
    await expect(steady.sweep()).rejects.toThrow("not now");
    expect(await left()).toEqual([owner]);
    stuck = undefined;
    await steady.sweep();
    expect(await left()).toEqual([]);
  }
});

test("巡查前面一步出错，删了又存回来的照样清，错误也照样报", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const { task: gone } = await store.create(userId, writing("要删掉的"));
  await store.cancel(userId, gone.id);
  await store.purge(userId, gone.id);
  await saveThread(userId, `phone-task-${gone.id}-1`);
  const failing = (step: string) => async () => {
    throw new Error(step);
  };
  const limping = createPhoneTaskRunner({
    ...runnerDeps,
    store: { ...store, quiet: failing("one"), purgeExpired: failing("two") },
  });
  await expect(limping.sweep()).rejects.toThrow("one；two");
  expect(await threadsLeft(userId)).toEqual([]);
});

test("删掉的任务，对话也从本进程的内存里拿掉；没删的不动", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const forgotten: string[] = [];
  const remembering = createPhoneTaskStore({
    database,
    quota,
    config: {
      perDay: new Map([["default", 9]]),
      maxActive: 9,
      retentionDays: 7,
    },
    forget: (thread) => forgotten.push(thread),
  });
  const { task: made } = await remembering.create(userId, writing("一份"));
  const both = [`phone-task-${made.id}-1`, `phone-task-${made.id}-2`];
  // 还在跑的和没删的都不动。
  await remembering.purge(userId, made.id);
  await remembering.clearLeftover(userId, made.id);
  expect(forgotten).toEqual([]);
  await remembering.cancel(userId, made.id);
  await remembering.purge(userId, made.id);
  expect(forgotten.splice(0)).toEqual(both);
  await remembering.clearLeftover(userId, made.id);
  expect(forgotten).toEqual(both);
});

test("服务断在排队之前，巡查会补上；没人管的收成失败", async () => {
  const id = newAccount();
  await enter(ticketFor(id));
  const userId = await userOf(id);
  const { task: lost } = await store.create(userId, {
    requestId: randomUUID(),
    kind: "research",
    request: "没排上队的",
  });
  await runAsTenant(userId, () =>
    database
      .update(phoneTasks)
      .set({ updatedAt: new Date(Date.now() - 2 * MINUTE) })
      .where(eq(phoneTasks.id, lost.id)),
  );
  await runner.sweep();
  await runner.idle();
  expect((await store.get(userId, lost.id))?.status).toBe("succeeded");
  const { task: dead } = await store.create(userId, {
    requestId: randomUUID(),
    kind: "research",
    request: "没人管的",
  });
  await runAsTenant(userId, () =>
    database
      .update(phoneTasks)
      .set({ status: "running", updatedAt: new Date(Date.now() - 20 * MINUTE) })
      .where(eq(phoneTasks.id, dead.id)),
  );
  await runner.sweep();
  expect((await store.get(userId, dead.id))?.errorCode).toBe("interrupted");
});

test("总开关关着：不收新任务、不再开工，仍能查、取、取消和删除", async () => {
  const id = newAccount();
  const open = await clientFor(id);
  const done = await open("createTask", task());
  await runner.idle();
  const userId = await userOf(id);
  const { task: waiting } = await store.create(userId, {
    requestId: randomUUID(),
    kind: "research",
    request: "关之前派的",
  });
  await runAsTenant(userId, () =>
    database
      .update(phoneTasks)
      .set({ updatedAt: new Date(Date.now() - 2 * MINUTE) })
      .where(eq(phoneTasks.id, waiting.id)),
  );
  const stopped = createPhoneTaskRunner({
    ...runnerDeps,
    config: { ...runnerDeps.config, enabled: false },
  });
  const call = await clientFor(
    id,
    PHONE_KEY,
    createPhoneMcpRoutes({ ...phoneDeps, enabled: false, runner: stopped }),
  );
  turns.length = 0;
  expect((await open("getQuota")).enabled).toBe(true);
  const before = await call("getQuota");
  expect(before.enabled).toBe(false);
  expect((await call("createTask", task())).error.code).toBe("paused");
  await stopped.sweep();
  await stopped.idle();
  expect(turns).toHaveLength(0);
  expect((await call("getTask", { taskId: waiting.id })).error.code).toBe(
    "paused",
  );
  expect((await call("getQuota")).today).toEqual(before.today);
  expect((await call("getTask", { taskId: done.taskId })).result.content).toBe(
    "好了",
  );
  expect((await call("cancelTask", { taskId: done.taskId })).status).toBe(
    "succeeded",
  );
  expect((await call("deleteTask", { taskId: done.taskId })).deleted).toBe(
    true,
  );
});

test("默认每人每天 10 次、同时 2 件；总开关写错就不启动", () => {
  const read = (extra: Record<string, string> = {}) =>
    phoneTasksConfig({ PHONE_MCP_KEY: PHONE_KEY, ...extra });
  expect(phoneTasksConfig({})).toBeUndefined();
  expect(read()).toMatchObject({ enabled: true, maxActive: 2 });
  expect([...(read()?.perDay ?? [])]).toEqual([["default", 10]]);
  expect(read({ PHONE_TASKS_ENABLED: "false" })?.enabled).toBe(false);
  expect(() => read({ PHONE_TASKS_ENABLED: "off" })).toThrow(
    "PHONE_TASKS_ENABLED",
  );
});

test("派任务不碰余额：只向账号服务问身份和会员档位", async () => {
  aigc.paths.clear();
  const id = newAccount();
  const call = await clientFor(id);
  await call("createTask", task());
  await call("createTask", task("写一份请假条", "document"));
  await runner.idle();
  expect([...aigc.paths].sort()).toEqual(["entitlement", "user"]);
});
