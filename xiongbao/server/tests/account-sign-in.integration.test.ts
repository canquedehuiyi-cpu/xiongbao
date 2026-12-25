import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { type Observable, ReplaySubject } from "rxjs";
import { createAuth } from "../src/auth";
import { createAutomationStore } from "../src/automations/store";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  automations,
  channelAgents,
  channelMemberships,
  channels,
  groupTaskRuns,
  intelligenceChannelMappings,
  responsibilities,
  routines,
  sessions,
  users,
  wakerGroups,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import {
  asPlatform,
  runAsClaimedTenant,
  runAsTenant,
} from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createAccountSessions } from "../src/xiongbao-account/session";
import {
  type Arranged,
  arrangedNow,
  configureSignIn,
  pauseAccountWork,
  type SignedInWith,
  signInOfWork,
  WORK_CUT_REASON,
  withRequestSignIn,
  withWorkSignIn,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { bindTestRoleWriter } from "./support/role-writer";

/*
 * 绑了熊宝账号的老用户只断开熊宝这条登录时，哪些活照跑、哪些停（`xiongbao-account/sign-in.ts`）。
 * 真的：数据库、登录、桌面端换码、各个任务的存取、对话运行器。假的：那一轮模型。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const APP = "https://work.example";
const auth = createAuth(
  {
    auth: {
      baseUrl: APP,
      secret: "x".repeat(40),
      trustedOrigins: [APP],
      initialAdminEmails: [],
      allowedEmailDomains: ["signin.test"],
      emailAndPassword: true,
    },
    xiongbaoAccount: {},
    keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  } as unknown as DeploymentConfig,
  database,
);
const accountSessions = createAccountSessions(auth);
const automationStore = createAutomationStore(database);
const routineStore = createRoutineStore(database);
const goalStore = createResponsibilityStore(database, {
  resolveTarget: async (_owner, _bot, channel) => ({
    threadId: `${channel}-thread`,
  }),
});
const people: string[] = [];

let release: (() => Promise<void>) | undefined;
beforeAll(async () => {
  release = await bindTestRoleWriter(database);
  configureSignIn({
    database,
    sessionOf: async (headers) =>
      (await asPlatform(() => auth.api.getSession({ headers })))?.session ??
      null,
  });
});
afterAll(async () => {
  configureSignIn({});
  for (const id of people)
    await asPlatform(() => database.delete(users).where(eq(users.id, id)));
  await release?.();
  await database.$client.end({ timeout: 5 });
});

const cookieOf = (response: Response | { headers: Headers }) =>
  response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
const post = (path: string, body: unknown, cookie = "") =>
  asPlatform(() =>
    auth.handler(
      new Request(`${APP}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, cookie },
        body: JSON.stringify(body),
      }),
    ),
  );

/** 一个用邮箱注册的人，带一个自己的员工和对话。 */
async function person() {
  const email = `${randomUUID().slice(0, 12)}@signin.test`;
  const password = "a-passphrase-long-enough";
  const signedUp = await post("/sign-up/email", {
    name: "老用户",
    email,
    password,
  });
  expect(signedUp.status).toBe(200);
  const mail = cookieOf(signedUp);
  const id = (await signedUp.json()).user.id as string;
  people.push(id);
  const agentId = `bot-${id}`;
  const channelId = `channel-${id}`;
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId,
      ownerUserId: id,
      title: "助理",
      roleDescription: "帮忙",
      avatarSeed: "a",
      visibility: "private",
    } as never);
    await database.insert(channels).values({
      id: channelId,
      name: "对话",
      description: "",
    } as never);
    await database.insert(channelMemberships).values({ channelId, userId: id });
    await database.insert(channelAgents).values({ channelId, agentId });
    await database
      .insert(intelligenceChannelMappings)
      .values({ userId: id, channelId, threadId: `${channelId}-thread` });
  });
  return { id, email, password, mail, agentId, channelId };
}
type Person = Awaited<ReturnType<typeof person>>;

const link = (who: Person) =>
  runAsTenant(who.id, () =>
    database.insert(xiongbaoAccountLinks).values({
      userId: who.id,
      accountId: randomUUID(),
      userName: "熊宝用户",
    }),
  );
const disconnect = async (who: Person, disabled = true) => {
  await asPlatform(() =>
    database
      .update(xiongbaoAccountLinks)
      .set({ disabled })
      .where(eq(xiongbaoAccountLinks.userId, who.id)),
  );
};
const bearSession = async (who: Person) =>
  (await accountSessions.openSession(who.id, new Request(APP)))
    .map((each) => each.split(";")[0])
    .join("; ");
/** 像网页请求那样，用这个 cookie 做一件事。 */
const asRequest = <T>(who: Person, cookie: string, work: () => Promise<T>) =>
  withRequestSignIn(new Headers({ cookie }), () => runAsTenant(who.id, work));
const viaOf = (who: Person, cookie: string) =>
  asRequest(who, cookie, () => arrangedNow(database, who.id));

const routineFor = (who: Person, instruction = "看一眼") =>
  routineStore.create({
    ownerUserId: who.id,
    agentId: who.agentId,
    channelId: who.channelId,
    instruction,
    cron: "0 9 * * *",
  });
const automationFor = (who: Person) =>
  automationStore.create({
    name: "日报",
    target: { kind: "waker", agentId: who.agentId, instruction: "写日报" },
  } as never);
const goalFor = (who: Person) =>
  goalStore.create(who.id, {
    agentId: who.agentId,
    channelId: who.channelId,
    title: "盯着",
    instruction: "盯着",
    successCriteria: "盯住了",
    subscriptions: [],
  } as never);
const row = async (who: Person, id: string) => {
  const [found] = await runAsTenant(who.id, () =>
    database.select().from(routines).where(eq(routines.id, id)),
  );
  if (!found) throw new Error("no routine");
  return found;
};
const pause = (who: Person, aborted: string[] = []) =>
  pauseAccountWork(
    {
      database,
      abortRun: async ({ runId }) => {
        aborted.push(runId);
      },
    },
    who.id,
  );

test("会话认得出是邮箱还是熊宝登录，桌面端跟着授权它的那次浏览器登录", async () => {
  const who = await person();
  expect(await viaOf(who, who.mail)).toBe("own");
  await link(who);
  const bear = await bearSession(who);
  expect(await viaOf(who, who.mail)).toBe("own");
  expect(await viaOf(who, bear)).toBe("xiongbao");
  const again = await post("/sign-in/email", {
    email: who.email,
    password: who.password,
  });
  expect(await viaOf(who, cookieOf(again))).toBe("own");

  const desktop = async (browser: string) => {
    const verifier = "a".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const grant = await post(
      `/electron/transfer-user?client_id=xiongbao-desktop&state=s&code_challenge=${challenge}`,
      {},
      browser,
    );
    const { electron_authorization_code: token } = await grant.json();
    return cookieOf(
      await post("/electron/token", {
        token,
        state: "s",
        code_verifier: verifier,
      }),
    );
  };
  expect(await viaOf(who, await desktop(who.mail))).toBe("own");
  expect(await viaOf(who, await desktop(bear))).toBe("xiongbao");

  // 旧程序开的会话没记：绑定以前的算邮箱，绑定以后的看不出。
  const forget = (createdAt: Date) =>
    asPlatform(() =>
      database
        .update(sessions)
        .set({ signedInWith: null, createdAt })
        .where(eq(sessions.userId, who.id)),
    );
  await forget(new Date(Date.now() - 60_000));
  expect(await viaOf(who, bear)).toBe("own");
  await forget(new Date(Date.now() + 1_000));
  expect(await viaOf(who, who.mail)).toBe("unknown");
});

test("别人的登录、没有登录、从队列领来的，都不冒充这个人的邮箱登录", async () => {
  const [who, other] = [await person(), await person()];
  await link(who);
  expect(await viaOf(who, other.mail)).toBe("unknown");
  expect(await viaOf(who, "")).toBe("unknown");
  const claimed = await asRequest(who, who.mail, () =>
    asPlatform(() =>
      runAsClaimedTenant({ tenantId: who.id }, who.id, () =>
        arrangedNow(database, who.id),
      ),
    ),
  );
  expect(claimed).toEqual({ ran: true, value: "unknown" });
  // 一件活带出来的，跟着那件活。
  expect(
    await withWorkSignIn(who.id, "own", () => arrangedNow(database, who.id)),
  ).toBe("own");
  // 没绑定过熊宝账号的人，只有原来的登录。
  expect(await arrangedNow(database, other.id)).toBe("own");
});

test("断开熊宝账号：邮箱的照跑，熊宝的和看不出的停；重复通知不再动本人重新打开的", async () => {
  const who = await person();
  const old = await runAsTenant(who.id, () => routineFor(who, "绑定以前的"));
  await asPlatform(() =>
    database
      .update(routines)
      .set({ signedInWith: null })
      .where(eq(routines.id, old.id)),
  );
  await link(who);
  const bear = await bearSession(who);
  const make = async (cookie: string) =>
    asRequest(who, cookie, async () => ({
      routine: (await routineFor(who)).id,
      automation: (await automationFor(who)).id,
      goal: (await goalFor(who)).id,
    }));
  const made = {
    own: await make(who.mail),
    xiongbao: await make(bear),
    unknown: await make(""),
  };
  const unrecorded = await runAsTenant(who.id, () =>
    routineFor(who, "旧程序建的"),
  );
  await asPlatform(() =>
    database
      .update(routines)
      .set({ signedInWith: null })
      .where(eq(routines.id, unrecorded.id)),
  );
  const [crew] = await runAsTenant(who.id, () =>
    database
      .insert(wakerGroups)
      .values({ name: `组-${who.id}` })
      .returning(),
  );
  const run = async (signedInWith: SignedInWith, status = "running") => {
    const [made] = await runAsTenant(who.id, () =>
      database
        .insert(groupTaskRuns)
        .values({ groupId: crew?.id ?? "", steps: [], signedInWith, status })
        .returning({ id: groupTaskRuns.id }),
    );
    return made?.id ?? "";
  };
  await run("own");
  const bearRun = await run("xiongbao");
  await run("xiongbao", "awaiting_action");

  await disconnect(who);
  const aborted: string[] = [];
  expect(await pause(who, aborted)).toEqual({
    routines: 3,
    automations: 2,
    goals: 2,
    runs: 1,
  });
  expect(aborted).toEqual([bearRun]);
  expect((await row(who, old.id)).enabled).toBe(true);
  expect((await row(who, unrecorded.id)).enabled).toBe(false);
  for (const [via, ids] of Object.entries(made)) {
    const on = via === "own";
    expect((await row(who, ids.routine)).enabled).toBe(on);
    const [automation] = await runAsTenant(who.id, () =>
      database
        .select()
        .from(automations)
        .where(eq(automations.id, ids.automation)),
    );
    expect(automation?.enabled).toBe(on);
    const [goal] = await runAsTenant(who.id, () =>
      database
        .select()
        .from(responsibilities)
        .where(eq(responsibilities.id, ids.goal)),
    );
    expect(goal?.status).toBe(on ? "active" : "paused");
  }

  // 本人用邮箱登录重新打开，就是邮箱授权的了：同一条通知再来也不动。
  await asRequest(who, who.mail, async () => {
    await routineStore.setEnabled(who.id, made.xiongbao.routine, true);
    await automationStore.setEnabled(made.xiongbao.automation, true);
    await goalStore.transition(who.id, made.xiongbao.goal, "active");
  });
  expect(await pause(who)).toEqual({
    routines: 0,
    automations: 0,
    goals: 0,
    runs: 1,
  });
  expect((await row(who, made.xiongbao.routine)).enabled).toBe(true);
});

test("改动只会把来源降下去；关掉和改名不算", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id } = await asRequest(who, who.mail, () => routineFor(who));
  const via = async () => (await row(who, id)).signedInWith;
  await asRequest(who, bear, () =>
    routineStore.update(who.id, id, { title: "新名字" }),
  );
  await asRequest(who, bear, () => routineStore.setEnabled(who.id, id, false));
  expect(await via()).toBe("own");
  await asRequest(who, who.mail, () =>
    routineStore.setEnabled(who.id, id, true),
  );
  await asRequest(who, bear, () =>
    routineStore.update(who.id, id, { instruction: "换个内容" }),
  );
  expect(await via()).toBe("xiongbao");
  await asRequest(who, who.mail, () =>
    routineStore.update(who.id, id, { instruction: "再换" }),
  );
  expect(await via()).toBe("xiongbao");

  // 换熊宝登录来加触发条件，自动任务也跟着降。
  const automation = await asRequest(who, who.mail, () => automationFor(who));
  await asRequest(who, bear, () =>
    automationStore.addTrigger(automation.id, {
      kind: "schedule",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
    }),
  );
  const [changed] = await runAsTenant(who.id, () =>
    database
      .select()
      .from(automations)
      .where(eq(automations.id, automation.id)),
  );
  expect(changed?.signedInWith).toBe("xiongbao");
});

test("刚好撞上断开、没来得及关掉的，到点也不开工；邮箱的照跑", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const mine = await asRequest(who, who.mail, () => routineFor(who));
  const theirs = await asRequest(who, bear, () => routineFor(who));
  const ran: string[] = [];
  const during: SignedInWith[] = [];
  const runner = createRoutineRunner({
    routineStore,
    channelStore: {
      get: async () => ({ id: who.channelId, threadId: "t" }),
      signalBusy: async () => {},
      recordActivity: async () => {},
    } as never,
    runTurn: async (input: { routineId: string }) => {
      ran.push(input.routineId);
      during.push(await arrangedNow(database, who.id));
      return { replyText: "好了" };
    },
    signInOf: (userId: string, work: Arranged) =>
      signInOfWork(database, userId, work),
  } as never);
  const fire = async (id: string) => {
    const { runId } = await runAsTenant(who.id, () =>
      routineStore.insertRun(id),
    );
    await asPlatform(() => runner.run(runId));
    const [last] = await runAsTenant(who.id, () =>
      routineStore.listRuns(who.id, id, 1),
    );
    return last;
  };
  await disconnect(who);
  expect((await fire(theirs.id))?.error).toBe(WORK_CUT_REASON);
  expect((await fire(mine.id))?.status).toBe("succeeded");
  expect(ran).toEqual([mine.id]);
  // 这件活自己再安排的，跟着它。
  expect(during).toEqual(["own"]);
  // 恢复以后没关掉的可以再跑。
  await disconnect(who, false);
  expect((await fire(theirs.id))?.status).toBe("succeeded");
});

class Scripted extends AbstractAgent {
  readonly stream = new ReplaySubject<BaseEvent>();
  run(): Observable<BaseEvent> {
    return this.stream.asObservable();
  }
  override abortRun(): void {
    this.stream.complete();
  }
}

test("正在答的：凭邮箱登录的留下，熊宝的和看不出的停", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const runner = new PostgresAgentRunner(database);
  const start = (label: string, cookie: string) => {
    const threadId = `${label}-${who.id}`;
    const runId = randomUUID();
    const agent = new Scripted();
    agent.agentId = "worker";
    agent.threadId = threadId;
    const message = { id: runId, role: "user", content: "说" } as Message;
    agent.setMessages([message]);
    const state = { events: 0, ended: false, agent };
    void asRequest(who, cookie, async () => {
      runner
        .run({
          threadId,
          agent,
          input: {
            runId,
            threadId,
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
            messages: [message],
          } as unknown as RunAgentInput,
        })
        .subscribe({
          next: () => {
            state.events += 1;
          },
          complete: () => {
            state.ended = true;
          },
        });
    });
    agent.stream.next({
      type: EventType.RUN_STARTED,
      threadId,
      runId,
    } as BaseEvent);
    return state;
  };
  const turns = {
    mail: start("mail", who.mail),
    bear: start("bear", bear),
    none: start("none", ""),
  };
  const until = async (check: () => boolean) => {
    for (let n = 0; n < 250 && !check(); n += 1) await Bun.sleep(20);
    expect(check()).toBe(true);
  };
  await until(() => Object.values(turns).every(({ events }) => events > 0));
  expect(await runner.stopTenant(who.id, { keepOwn: true })).toBe(2);
  await until(() => turns.bear.ended && turns.none.ended);
  expect(turns.mail.ended).toBe(false);
  expect(await runner.stopTenant(who.id)).toBe(1);
  await until(() => turns.mail.ended);
});
