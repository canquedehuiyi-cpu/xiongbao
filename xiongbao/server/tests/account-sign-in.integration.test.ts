import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { firstValueFrom, type Observable, ReplaySubject, toArray } from "rxjs";
import { moveToTeam } from "../src/agents/profile-store";
import { createWakeUpRunner, createWakeUpStore } from "../src/agents/wake-up";
import { createAuth } from "../src/auth";
import { withEntraBearer } from "../src/auth/entra";
import { createAutomationStore } from "../src/automations/store";
import type { DeploymentConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  automations,
  automationTriggers,
  boardCards,
  channelAgents,
  channelMemberships,
  channels,
  groupTaskRuns,
  intelligenceChannelMappings,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routines,
  sessions,
  tasks,
  users,
  wakerGroups,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createHeartbeatRunner } from "../src/heartbeat/runner";
import { createHeartbeatStore } from "../src/heartbeat/store";
import { createPeopleStore } from "../src/people/store";
import { createProactiveStore } from "../src/proactive/store";
import { requireOpenGoal } from "../src/responsibilities/paused-goal";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { heldSinceCut } from "../src/tasks/account-cut";
import { createCardAutonomy } from "../src/tasks/card-autonomy";
import { createBoardCards } from "../src/tasks/claim";
import { createDelivery } from "../src/tasks/delivery";
import { appendTaskEvent } from "../src/tasks/events";
import { NotNudgeable } from "../src/tasks/nudge-run";
import { createTaskProjector } from "../src/tasks/projector";
import { accessHeldSince } from "../src/tenant/access";
import {
  asPlatform,
  runAsClaimedTenant,
  runAsTenant,
} from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { asPersonChat } from "../src/threads/unattended-card";
import { createWorkQueue } from "../src/work/queue";
import type { AccountClient } from "../src/xiongbao-account/client";
import {
  AccountRefusedError,
  AccountUnreachableError,
} from "../src/xiongbao-account/client";
import { accountEmail } from "../src/xiongbao-account/identity";
import {
  accountOnlyBlockers,
  forgetAccountOnly,
  settleAccountOnly,
} from "../src/xiongbao-account/only";
import {
  createPausedWork,
  createPausedWorkRoutes,
} from "../src/xiongbao-account/paused-work";
import { createAccountService } from "../src/xiongbao-account/service";
import { createAccountSessions } from "../src/xiongbao-account/session";
import {
  arrangedNow,
  configureSignIn,
  createSignInOfWork,
  FOLLOW_UP_CUT_REASON,
  hasLiveWork,
  NOT_STARTED_CUT_REASON,
  ownAlsoEnds,
  pauseAccountWork,
  REOPEN_NEEDS_REVIEW,
  REVIEW_CLOSED,
  type SignedInWith,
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
      signUp: "open",
      initialAdminEmails: [],
      allowedEmailDomains: ["signin.test"],
      emailAndPassword: true,
    },
    xiongbaoAccount: {},
    keyEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  } as unknown as DeploymentConfig,
  database,
);
/** 凭公司账号的令牌来的（`auth/entra.ts`）：令牌真假由那边的测试管，这里令牌就是这个人的 id。 */
const withCompanyTokens = withEntraBearer(auth, {
  sessionFrom: async (headers) => {
    const id = headers.get("authorization");
    return id
      ? { user: { id, email: `${id}@signin.test`, name: "", image: null } }
      : null;
  },
});
const accountSessions = createAccountSessions(auth);
const automationStore = createAutomationStore(database);
const routineStore = createRoutineStore(database);
const checkInStore = createProactiveStore(database);
const heartbeatStore = createHeartbeatStore(database, {
  queue: createWorkQueue(database),
});
const cardStore = createBoardCards(database, { maxParallel: () => 9 });
const wakeUpStore = createWakeUpStore(database);
const goalStore = createResponsibilityStore(database, {
  resolveTarget: async (_owner, _bot, channel) => ({
    threadId: `${channel}-thread`,
  }),
});
const people: string[] = [];

const signIns = (accountOnly: boolean, initialAdminEmails: string[] = []) =>
  configureSignIn({
    database,
    accountOnly,
    initialAdminEmails,
    signedIn: (headers) =>
      asPlatform(() => withCompanyTokens.api.getSession({ headers })),
  });

let release: (() => Promise<void>) | undefined;
beforeAll(async () => {
  release = await bindTestRoleWriter(database);
  signIns(false);
});
afterAll(async () => {
  configureSignIn({});
  // 排着队的不跟着人删：留下来会被别的测试领走。
  await asPlatform(() =>
    database.delete(workItems).where(inArray(workItems.tenantId, people)),
  );
  await asPlatform(() =>
    database.delete(agents).where(
      inArray(
        agents.id,
        people.map((id) => `bot-${id}`),
      ),
    ),
  );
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
  asRequest(who, cookie, () => arrangedNow(who.id));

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

  // 旧程序开的会话没记：绑了熊宝的看不出，开得再早也一样；没绑过的只能是邮箱。
  const plain = await person();
  for (const each of [who, plain])
    await asPlatform(() =>
      database
        .update(sessions)
        .set({ signedInWith: null, createdAt: new Date(0) })
        .where(eq(sessions.userId, each.id)),
    );
  expect(await viaOf(who, who.mail)).toBe("unknown");
  expect(await viaOf(plain, plain.mail)).toBe("own");
});

test("别人的登录、没有登录、从队列领来的，都不冒充这个人的邮箱登录", async () => {
  const [who, other] = [await person(), await person()];
  await link(who);
  expect(await viaOf(who, other.mail)).toBe("unknown");
  expect(await viaOf(who, "")).toBe("unknown");
  const claimed = await asRequest(who, who.mail, () =>
    asPlatform(() =>
      runAsClaimedTenant({ tenantId: who.id }, who.id, () =>
        arrangedNow(who.id),
      ),
    ),
  );
  expect(claimed).toEqual({ ran: true, value: "unknown" });
  // 一件活带出来的，跟着那件活。
  expect(await withWorkSignIn(who.id, "own", () => arrangedNow(who.id))).toBe(
    "own",
  );
  // 没绑过熊宝账号的人也一样：没有登录为证的，以后绑了再断开就看不出。
  expect(await arrangedNow(other.id)).toBe("unknown");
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
    routines: 4,
    automations: 2,
    goals: 2,
    checkIns: 0,
    heartbeats: 0,
    cards: 0,
    runs: 1,
  });
  expect(aborted).toEqual([bearRun]);
  // 绑定以前建的，没有记下来源也停：建得早不算证据。
  expect((await row(who, old.id)).enabled).toBe(false);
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
    checkIns: 0,
    heartbeats: 0,
    cards: 0,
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
      during.push(await arrangedNow(who.id));
      return { replyText: "好了" };
    },
    signInOf: createSignInOfWork({ database, abortRun: async () => {} }),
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
  // 没来得及暂停的当场补上，免得换绑或恢复以后没经复核就又跑。
  expect((await row(who, theirs.id)).enabled).toBe(false);
  expect((await row(who, mine.id)).enabled).toBe(true);
  expect((await fire(mine.id))?.status).toBe("succeeded");
  expect(ran).toEqual([mine.id]);
  // 这件活自己再安排的，跟着它。
  expect(during).toEqual(["own"]);
});

class Scripted extends AbstractAgent {
  readonly stream = new ReplaySubject<BaseEvent>();
  ran = false;
  run(): Observable<BaseEvent> {
    this.ran = true;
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

test("凭公司账号的令牌来的人：算原来的登录，熊宝账号断开以后照常对话", async () => {
  const who = await person();
  await link(who);
  await disconnect(who);
  const runner = new PostgresAgentRunner(database);
  const chat = (headers: Record<string, string>) => {
    const threadId = `token-${randomUUID()}`;
    const runId = randomUUID();
    const agent = new Scripted();
    agent.agentId = "worker";
    agent.threadId = threadId;
    const message = { id: runId, role: "user", content: "说" } as Message;
    agent.setMessages([message]);
    agent.stream.next({
      type: EventType.RUN_STARTED,
      threadId,
      runId,
    } as BaseEvent);
    agent.stream.complete();
    return withRequestSignIn(new Headers(headers), () =>
      runAsTenant(who.id, async () => {
        const via = await arrangedNow(who.id);
        const events = await asPersonChat(() =>
          firstValueFrom(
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
              .pipe(toArray()),
          ),
        );
        const said = events.flatMap(
          (event) => (event as { delta?: string }).delta ?? [],
        );
        return { via, ran: agent.ran, said };
      }),
    );
  };
  expect(await chat({ authorization: who.id })).toEqual({
    via: "own",
    ran: true,
    said: [],
  });
  // 登录已经在断开时删掉的，照样不开始，写明没有交给员工。
  expect(await chat({ cookie: "gone" })).toEqual({
    via: "unknown",
    ran: false,
    said: [NOT_STARTED_CUT_REASON],
  });
});

/** 恢复入口，和网页请求走同一条路。 */
const paused = createPausedWork({
  database,
  routines: routineStore,
  automations: automationStore,
  goals: goalStore,
  checkIns: checkInStore,
  heartbeats: heartbeatStore,
  cards: cardStore,
  pause: (userId) =>
    pauseAccountWork({ database, abortRun: async () => {} }, userId),
});
const entry = (who: Person) =>
  createPausedWorkRoutes({
    work: paused,
    requireUser: async (context, next) => {
      context.set("actor", { id: who.id } as never);
      await next();
    },
  });
const look = (who: Person, cookie = who.mail) =>
  asRequest(who, cookie, async () => {
    const answer = await entry(who).request("/");
    expect(answer.status).toBe(200);
    return (await answer.json()) as {
      items: {
        kind: string;
        id: string;
        reason: string;
        pausedAt: string;
        intervalMinutes: number | null;
      }[];
      canResume: boolean;
    };
  });
const resume = (who: Person, kind: string, id: string, cookie = who.mail) =>
  asRequest(who, cookie, async () => {
    const answer = await entry(who).request("/resume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, id }),
    });
    return { status: answer.status, body: await answer.json() };
  });

test("恢复入口：只列断开时停的，只认原来的登录，一件一件恢复，配置和历史都在", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const kept = await asRequest(who, who.mail, () => routineFor(who, "邮箱的"));
  const byHand = await asRequest(who, bear, () => routineFor(who, "自己关的"));
  await asRequest(who, bear, () =>
    routineStore.setEnabled(who.id, byHand.id, false),
  );
  const made = await asRequest(who, bear, async () => ({
    routine: (await routineFor(who, "熊宝的")).id,
    automation: (await automationFor(who)).id,
    goal: (await goalFor(who)).id,
  }));
  const chat = await asRequest(who, "", () => routineFor(who, "聊天里建的"));
  const { runId } = await runAsTenant(who.id, () =>
    routineStore.insertRun(made.routine),
  );
  await asPlatform(() => routineStore.finishRun(runId, "succeeded"));
  const before = await row(who, made.routine);
  await disconnect(who);
  await pause(who);

  const { items, canResume } = await look(who);
  expect(canResume).toBe(true);
  expect(items.map(({ kind, id, reason }) => [kind, id, reason])).toEqual([
    ["routine", made.routine, "xiongbao"],
    ["routine", chat.id, "unknown"],
    ["automation", made.automation, "xiongbao"],
    ["goal", made.goal, "xiongbao"],
  ]);
  expect(items.every(({ pausedAt }) => pausedAt)).toBe(true);
  expect(
    await runAsTenant(who.id, () =>
      routineStore.listRuns(who.id, made.routine, 5),
    ),
  ).toHaveLength(1);

  // 熊宝登录、没有登录的都不行。
  for (const cookie of [bear, ""]) {
    expect((await look(who, cookie)).canResume).toBe(false);
    const refused = await resume(who, "routine", made.routine, cookie);
    expect([refused.status, refused.body.code]).toEqual([403, "own_sign_in"]);
  }
  // 别人的、自己关的、没停的、种类不对的，都当不在列表里。
  const other = await person();
  expect((await look(other)).items).toEqual([]);
  expect((await resume(other, "routine", made.routine)).status).toBe(404);
  for (const [kind, id] of [
    ["routine", byHand.id],
    ["routine", kept.id],
    ["goal", made.routine],
  ] as const)
    expect((await resume(who, kind, id)).body.code).toBe("not_paused");
  expect((await resume(who, "all", made.routine)).status).toBe(400);

  const back = await resume(who, "routine", made.routine);
  expect(back.status).toBe(200);
  expect(new Date(back.body.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  const after = await row(who, made.routine);
  expect(after).toMatchObject({
    enabled: true,
    signedInWith: "own",
    accountPausedAt: null,
    instruction: before.instruction,
    cron: before.cron,
    channelId: before.channelId,
  });
  expect((await row(who, chat.id)).enabled).toBe(false);
  expect((await resume(who, "automation", made.automation)).status).toBe(200);
  expect((await resume(who, "goal", made.goal)).body).toEqual({
    nextRunAt: null,
  });
  expect((await look(who)).items.map(({ id }) => id)).toEqual([chat.id]);
  expect((await resume(who, "routine", made.routine)).status).toBe(404);
});

test("恢复以后再断开、换绑新账号再断开都照跑；中间用熊宝登录改排过的又停", async () => {
  const who = await person();
  const legacy = await runAsTenant(who.id, () => routineFor(who, "旧任务"));
  await link(who);
  const [stays, moved] = await asRequest(who, who.mail, async () => [
    await routineFor(who, "一直是邮箱的"),
    await routineFor(who, "被改排的"),
  ]);
  const on = async () =>
    Promise.all(
      [legacy, stays, moved].map(async (each) =>
        Boolean(each && (await row(who, each.id)).enabled),
      ),
    );
  await disconnect(who);
  await pause(who);
  expect(await on()).toEqual([false, true, true]);
  expect((await resume(who, "routine", legacy.id)).status).toBe(200);

  // 账号恢复，用熊宝登录改了时间；邮箱再改回去也不算证据。
  await disconnect(who, false);
  const bear = await bearSession(who);
  await asRequest(who, bear, () =>
    routineStore.update(who.id, moved?.id ?? "", { cron: "0 10 * * *" }),
  );
  await asRequest(who, who.mail, () =>
    routineStore.update(who.id, moved?.id ?? "", { cron: "0 9 * * *" }),
  );
  await disconnect(who);
  await pause(who);
  expect(await on()).toEqual([true, true, false]);

  // 换绑：旧的那行删掉，新的一行建得更晚。没有记来源的不会因为建得早就算邮箱的。
  await asPlatform(() =>
    database
      .delete(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, who.id)),
  );
  const between = await runAsTenant(who.id, () => routineFor(who, "两次之间"));
  await link(who);
  expect((await look(who)).items.map(({ id }) => id)).toEqual([
    moved?.id ?? "",
  ]);
  await disconnect(who);
  await pause(who);
  expect(await on()).toEqual([true, true, false]);
  expect((await row(who, between.id)).enabled).toBe(false);
});

test("恢复不补跑：排着队的作废，停着时错过的定时和一次性都不再开工", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const queue = createWorkQueue(database);
  const { routine, automation, goal } = await asRequest(
    who,
    bear,
    async () => ({
      routine: await routineFor(who),
      automation: await automationFor(who),
      goal: await goalFor(who),
    }),
  );
  const daily = await asRequest(who, bear, () =>
    automationStore.addTrigger(automation.id, {
      kind: "schedule",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
    }),
  );
  const once = await asRequest(who, bear, () =>
    automationStore.addTrigger(automation.id, {
      kind: "once",
      at: new Date(Date.now() + 60_000).toISOString(),
    }),
  );
  await runAsTenant(who.id, async () => {
    await queue.offer({
      kind: "routine.fire",
      key: `${routine.id}:t`,
      payload: { routineId: routine.id },
    });
    await queue.offer({
      kind: "automation.fire",
      key: `${daily.trigger.id}:t`,
      payload: { automationId: automation.id },
    });
    await goalStore.ingestEvent({
      ownerUserId: who.id,
      responsibilityId: goal.id,
      source: "manual",
      externalId: randomUUID(),
      type: "requested",
      payload: {},
    });
  });
  await disconnect(who);
  await pause(who);
  const waiting = await runAsTenant(who.id, () =>
    database
      .select({ key: workItems.key })
      .from(workItems)
      .where(
        and(
          isNull(workItems.finishedAt),
          inArray(workItems.kind, ["routine.fire", "automation.fire"]),
        ),
      ),
  );
  expect(waiting).toEqual([]);
  const runs = await runAsTenant(who.id, () =>
    database
      .select({ status: responsibilityRuns.status })
      .from(responsibilityRuns)
      .where(eq(responsibilityRuns.responsibilityId, goal.id)),
  );
  expect(runs).toEqual([{ status: "skipped" }]);

  // 停着的时候都到了点，离现在很近，巡查本来会补。
  const missed = new Date(Date.now() - 60_000);
  await runAsTenant(who.id, async () => {
    await database
      .update(routines)
      .set({ nextRunAt: missed })
      .where(eq(routines.id, routine.id));
    await database
      .update(automationTriggers)
      .set({ nextRunAt: missed })
      .where(eq(automationTriggers.automationId, automation.id));
  });
  for (const [kind, id] of [
    ["routine", routine.id],
    ["automation", automation.id],
  ] as const) {
    const back = await resume(who, kind, id);
    expect(back.status).toBe(200);
    expect(new Date(back.body.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  }
  const [left] = await runAsTenant(who.id, () =>
    database
      .select()
      .from(automationTriggers)
      .where(eq(automationTriggers.id, once.trigger.id)),
  );
  expect(left).toMatchObject({ enabled: false, nextRunAt: null });
  expect(left?.lastError).toBeTruthy();
});

test("撞上断开还开着的，也在恢复入口里，恢复后算邮箱的", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id } = await asRequest(who, bear, () => routineFor(who));
  await disconnect(who);
  const { items } = await look(who);
  expect(items.map((item) => [item.id, item.pausedAt])).toEqual([
    [id, null],
  ] as never);
  expect((await resume(who, "routine", id)).status).toBe(200);
  expect(await row(who, id)).toMatchObject({
    enabled: true,
    signedInWith: "own",
  });
  expect((await look(who)).items).toEqual([]);
});

const checkInFor = (who: Person, subject: string) =>
  checkInStore.create(
    who.id,
    { agentId: who.agentId, channelId: who.channelId, subject },
    randomUUID(),
  );
const beatOf = async (who: Person) =>
  (await runAsTenant(who.id, () => heartbeatStore.read(who.agentId)))
    ?.heartbeat;
/** 领走到点的心跳，答有没有真的开一轮，以及那一轮算哪种登录的。 */
async function beat(who: Person) {
  const turns: SignedInWith[] = [];
  await asPlatform(() =>
    database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(
        and(
          eq(workItems.kind, "heartbeat.run"),
          eq(workItems.tenantId, who.id),
          isNull(workItems.finishedAt),
        ),
      ),
  );
  const runner = createHeartbeatRunner({
    queue: createWorkQueue(database),
    store: heartbeatStore,
    owner: "test",
    runTurn: async () => {
      turns.push(await arrangedNow(who.id));
      return { replyText: "HEARTBEAT_OK" } as never;
    },
    mintThreadId: randomUUID,
    actorFor: async () => ({ id: who.id }) as never,
    channels: {} as never,
    dailyRuns: async () => 24,
    signInOf: createSignInOfWork({ database, abortRun: async () => {} }),
  });
  const { skipped } = await asPlatform(() => runner.sweep());
  return { turns, skipped: skipped.map(({ reason }) => reason) };
}

test("主动巡检和员工心跳也按来源停，在恢复入口里能一件一件恢复", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const kept = await asRequest(who, who.mail, () => checkInFor(who, "邮箱的"));
  const bears = await asRequest(who, bear, () => checkInFor(who, "熊宝的"));
  await asRequest(who, bear, () =>
    heartbeatStore.apply(who.id, who.agentId, {
      enabled: true,
      intervalMinutes: 30,
      checklist: "看看新卡",
    }),
  );
  expect((await beatOf(who))?.signedInWith).toBe("xiongbao");
  await runAsTenant(who.id, () =>
    createWorkQueue(database).offer({
      kind: "proactive.run",
      key: `${bears.id}:t`,
      payload: { settingId: bears.id },
    }),
  );

  await disconnect(who);
  // 还没来得及关，就到点了：不开工，顺手关掉。
  expect(await beat(who)).toEqual({ turns: [], skipped: ["dropped"] });
  expect(await beatOf(who)).toMatchObject({
    enabled: false,
    checklist: "看看新卡",
  });
  const setting = (id: string) =>
    runAsTenant(who.id, () => checkInStore.get(who.id, id));
  expect((await setting(kept.id)).enabled).toBe(true);
  expect((await setting(bears.id)).enabled).toBe(false);
  expect(
    await runAsTenant(who.id, () => checkInStore.runQueued(bears.id)),
  ).toBe(false);
  expect(
    (await look(who)).items.map((item) => [
      item.kind,
      item.id,
      item.reason,
      item.intervalMinutes,
    ]),
  ).toEqual([
    ["check_in", bears.id, "xiongbao", bears.intervalMinutes],
    ["heartbeat", who.agentId, "xiongbao", 30],
  ]);

  for (const [kind, id] of [
    ["check_in", bears.id],
    ["heartbeat", who.agentId],
  ] as const) {
    const back = await resume(who, kind, id);
    expect(back.status).toBe(200);
    expect(new Date(back.body.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  }
  expect((await look(who)).items).toEqual([]);
  expect(await setting(bears.id)).toMatchObject({
    enabled: true,
    signedInWith: "own",
    accountPausedAt: null,
  });
  // 还断开着，复核过的照样醒来，那一轮算邮箱的。
  expect(await beat(who)).toEqual({ turns: ["own"], skipped: [] });
});

test("恢复或换绑以后，断开时停下的只有原来的登录能打开；别的登录改了内容也还停着", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const made = await asRequest(who, bear, async () => ({
    routine: (await routineFor(who)).id,
    automation: (await automationFor(who)).id,
    goal: (await goalFor(who)).id,
    checkIn: (await checkInFor(who, "收件箱")).id,
    beat: await heartbeatStore.apply(who.id, who.agentId, { enabled: true }),
  }));
  await disconnect(who);
  await pause(who);
  await disconnect(who, false);
  const again = await bearSession(who);
  const opened = () => [
    () => routineStore.setEnabled(who.id, made.routine, true),
    () => routineStore.update(who.id, made.routine, { enabled: true }),
    () => automationStore.setEnabled(made.automation, true),
    () => goalStore.transition(who.id, made.goal, "active"),
    () => checkInStore.update(who.id, made.checkIn, { enabled: true }),
    // 再答应一次同样的巡检，会把原来那个打开。
    () => checkInFor(who, "收件箱"),
  ];
  // 熊宝登录，和聊天软件里没有登录的，都不行。
  for (const cookie of [again, ""]) {
    for (const open of opened())
      await expect(
        asRequest(who, cookie, open as () => Promise<unknown>),
      ).rejects.toThrow(REOPEN_NEEDS_REVIEW);
    expect(
      await asRequest(who, cookie, () =>
        heartbeatStore.apply(who.id, who.agentId, { enabled: true }),
      ),
    ).toEqual({ ok: false, why: "needs_review" });
  }
  await asRequest(who, again, async () => {
    await routineStore.update(who.id, made.routine, { cron: "0 8 * * *" });
    await automationStore.update(made.automation, { name: "改名" });
    await goalStore.update(who.id, made.goal, { title: "改名" });
    await checkInStore.update(who.id, made.checkIn, { intervalMinutes: 120 });
    await heartbeatStore.apply(who.id, who.agentId, { intervalMinutes: 45 });
  });
  expect((await look(who)).items.map(({ kind }) => kind)).toEqual([
    "routine",
    "automation",
    "goal",
    "check_in",
    "heartbeat",
  ]);
  // 原来的登录用普通开关打开，也算复核。
  await asRequest(who, who.mail, async () => {
    for (const open of opened().slice(0, 5)) await open();
    await heartbeatStore.apply(who.id, who.agentId, { enabled: true });
  });
  expect((await look(who)).items).toEqual([]);
});

test("员工给自己安排的跟进：邮箱那轮安排的照跑，熊宝的和看不出的作废，写明原因", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const later = (reason: string) => () =>
    wakeUpStore.schedule({
      ownerUserId: who.id,
      agentId: who.agentId,
      reason,
      dueAt: new Date(Date.now() + 3_600_000),
    });
  await asRequest(who, who.mail, later("邮箱的"));
  await asRequest(who, bear, later("熊宝的"));
  await asRequest(who, "", later("看不出的"));
  await disconnect(who);
  await pause(who);
  const all = async () =>
    Object.fromEntries(
      (
        await runAsTenant(who.id, () => wakeUpStore.list(who.id, who.agentId))
      ).map(({ reason, state, outcome }) => [
        reason,
        outcome?.detail ?? outcome?.status ?? state,
      ]),
    );
  expect(await all()).toEqual({
    邮箱的: "scheduled",
    熊宝的: FOLLOW_UP_CUT_REASON,
    看不出的: FOLLOW_UP_CUT_REASON,
  });

  // 停完以后才冒出来的，到点也不开工。
  await asRequest(who, "", later("刚好撞上的"));
  await asPlatform(() =>
    database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(
        and(eq(workItems.kind, "bot.wakeup"), eq(workItems.tenantId, who.id)),
      ),
  );
  const turns: SignedInWith[] = [];
  const runner = createWakeUpRunner({
    queue: createWorkQueue(database),
    store: wakeUpStore,
    owner: "test",
    actorFor: async () => ({ id: who.id }) as never,
    channels: {
      get: async () => null,
      direct: async () =>
        ({ id: who.channelId, threadId: `${who.channelId}-thread` }) as never,
      recordActivity: async () => {},
    },
    runTurn: async () => {
      turns.push(await arrangedNow(who.id));
      return { replyText: "看过了" };
    },
    signInOf: createSignInOfWork({ database, abortRun: async () => {} }),
  });
  await asPlatform(() => runner.sweep());
  await asPlatform(() => runner.sweep());
  expect(turns).toEqual(["own"]);
  expect(await all()).toMatchObject({
    邮箱的: "succeeded",
    刚好撞上的: FOLLOW_UP_CUT_REASON,
  });
});

test("只有熊宝账号的人整个停用时不记成要复核：恢复后自己就能打开", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id } = await asRequest(who, bear, () => routineFor(who));
  await asPlatform(() =>
    database
      .update(users)
      .set({ email: accountEmail(randomUUID()) })
      .where(eq(users.id, who.id)),
  );
  await disconnect(who);
  await pause(who);
  expect(await row(who, id)).toMatchObject({ accountPausedAt: null });
});

test("例行任务开满时，提示是中文", async () => {
  const who = await person();
  await runAsTenant(who.id, async () => {
    for (let at = 0; at < 20; at += 1) await routineFor(who);
    await expect(routineFor(who)).rejects.toThrow("最多同时开着 20 个");
  });
});

test("员工自己跑着的时候不能替本人打开断开时停下的，哪怕那一轮是邮箱安排的", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id } = await asRequest(who, bear, () => routineFor(who));
  await disconnect(who);
  await pause(who);
  const reopen = () => routineStore.setEnabled(who.id, id, true);
  await expect(
    withWorkSignIn(who.id, "own", () => runAsTenant(who.id, reopen)),
  ).rejects.toThrow(REOPEN_NEEDS_REVIEW);
  expect(await row(who, id)).toMatchObject({ enabled: false });
  await asRequest(who, who.mail, reopen);
  expect(await row(who, id)).toMatchObject({
    enabled: true,
    signedInWith: "own",
  });
});

test("用熊宝登录换触发密钥，任务的来源跟着降", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id, triggerId } = await asRequest(who, who.mail, async () => {
    const created = await automationFor(who);
    const { trigger } = await automationStore.addTrigger(created.id, {
      kind: "webhook",
    } as never);
    return { id: created.id, triggerId: trigger.id };
  });
  const origin = async () => {
    const [found] = await runAsTenant(who.id, () =>
      database.select().from(automations).where(eq(automations.id, id)),
    );
    return found?.signedInWith;
  };
  const rotate = () => automationStore.rotateTriggerSecret(id, triggerId);
  await asRequest(who, who.mail, rotate);
  expect(await origin()).toBe("own");
  await asRequest(who, bear, rotate);
  expect(await origin()).toBe("xiongbao");
});

test("长期目标因断开停着时，等着它的批准和提问先不能处理；恢复目标以后可以", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const goal = await asRequest(who, bear, () => goalFor(who));
  const approvalId = randomUUID();
  const eventId = randomUUID();
  await runAsTenant(who.id, async () => {
    await database.insert(responsibilityEvents).values({
      id: eventId,
      ownerUserId: who.id,
      source: "manual",
      externalId: eventId,
      type: "manual",
      payload: {},
    });
    await database.insert(responsibilityRuns).values({
      id: randomUUID(),
      responsibilityId: goal.id,
      eventId,
      status: "waiting",
      waiting: { kind: "approval", approvalId },
    });
  });
  const both = [{ approvalId }, { goalId: goal.id }];
  for (const waits of both) await requireOpenGoal(database, who.id, waits);
  await disconnect(who);
  await pause(who);
  for (const waits of both)
    await expect(requireOpenGoal(database, who.id, waits)).rejects.toThrow(
      "请先用原来的登录恢复这个目标",
    );
  await requireOpenGoal(database, who.id, { approvalId: randomUUID() });
  await asRequest(who, who.mail, () =>
    goalStore.transition(who.id, goal.id, "active"),
  );
  for (const waits of both) await requireOpenGoal(database, who.id, waits);
});

test("只留熊宝账号登录：有人会进不来就不切换；切换以后重启不再问 AIGC，但有没绑的人就不算；关掉就是退回", async () => {
  const [bound, unbound, boss] = [
    await person(),
    await person(),
    await person(),
  ];
  await link(bound);
  let state: "正常" | "停用" | "没有" | "连不上" = "停用";
  const client = {
    user: async (id: string) => {
      if (state === "没有") throw new AccountRefusedError("missing");
      if (state === "连不上") throw new AccountUnreachableError();
      return { id, userName: "熊宝用户", disabled: state === "停用" };
    },
  };
  // 库里别的测试留下的人不算。
  const others = (
    await asPlatform(() =>
      database.select({ id: users.id, email: users.email }).from(users),
    )
  )
    .filter(({ id }) => id !== bound.id && id !== unbound.id)
    .map(({ email }) => email.toLowerCase());
  const deps = { database, client, initialAdminEmails: others };
  const of = async () =>
    Object.fromEntries(
      (await accountOnlyBlockers(deps)).map(({ userId, reason }) => [
        userId,
        reason,
      ]),
    );
  expect(others).toContain(boss.email);
  expect(await of()).toEqual({
    [bound.id]: "closed",
    [unbound.id]: "unlinked",
  });
  await link(unbound);
  for (const [next, reason] of [
    ["没有", "closed"],
    ["连不上", "unverified"],
  ] as const) {
    state = next;
    expect((await of())[bound.id]).toBe(reason);
    expect((await settleAccountOnly(deps, true)).only).toBe(false);
  }
  state = "正常";
  // 早就启用了、通知却丢了的：这边还记着停用，切换以后就是整个停着，所以马上重查，不等一天一次的巡查。
  await disconnect(bound);
  const checkedOf = async (who: Person) => {
    const [row] = await asPlatform(() =>
      database
        .select({ at: xiongbaoAccountLinks.checkedAt })
        .from(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, who.id)),
    );
    return row?.at.getTime();
  };
  const checked = await checkedOf(unbound);
  expect(await settleAccountOnly(deps, true)).toEqual({
    only: true,
    blockers: [],
  });
  expect(await checkedOf(bound)).toBe(0);
  expect(await checkedOf(unbound)).toBe(checked as number);
  // 切换以后有人注销，重启也不会把原来的登录又打开。
  state = "停用";
  const before = Date.now();
  await Bun.sleep(2);
  expect((await settleAccountOnly(deps, true)).only).toBe(true);
  expect(await accessHeldSince(database, bound.id, before)).toBe(true);
  // 停着的时候加进应急名单，重启以后原来的登录又进得来：停用前发出去的不能跟着回来。只算这一次。
  const promoted = {
    ...deps,
    initialAdminEmails: [...others, bound.email.toUpperCase()],
  };
  expect((await settleAccountOnly(promoted, true)).only).toBe(true);
  expect(await accessHeldSince(database, bound.id, before)).toBe(false);
  await Bun.sleep(2);
  const since = Date.now();
  await Bun.sleep(2);
  expect((await settleAccountOnly(promoted, true)).only).toBe(true);
  expect(await accessHeldSince(database, bound.id, since)).toBe(true);
  await disconnect(bound, false);
  expect((await settleAccountOnly(deps, true)).only).toBe(true);
  // 中途退回过旧版，有人用邮箱注册了：再升级回来不算切换过，也不用等 AIGC 答。
  const late = await person();
  let asked = 0;
  const counting = {
    ...deps,
    client: {
      user: async (id: string) => {
        asked += 1;
        return client.user(id);
      },
    },
  };
  expect(await settleAccountOnly(counting, true)).toEqual({
    only: false,
    blockers: [{ userId: late.id, reason: "unlinked" }],
  });
  expect(asked).toBe(0);
  await link(late);
  expect((await settleAccountOnly(deps, true)).only).toBe(false);
  state = "正常";
  expect((await settleAccountOnly(deps, true)).only).toBe(true);
  // 整个不配熊宝账号启动过一次，也一样。
  await forgetAccountOnly(database);
  state = "停用";
  expect((await settleAccountOnly(deps, true)).only).toBe(false);
  state = "正常";
  expect((await settleAccountOnly(deps, true)).only).toBe(true);
  // 退回，再切换要重新查。
  state = "停用";
  expect((await settleAccountOnly(deps, false)).only).toBe(false);
  expect((await settleAccountOnly(deps, true)).only).toBe(false);
});

test("只留熊宝账号登录时断开：邮箱安排的也停；退回以后本人用邮箱一件一件恢复", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, who.mail, () => routineFor(who));
  const signInOf = createSignInOfWork({ database, abortRun: async () => {} });
  try {
    signIns(true);
    await disconnect(who);
    expect(await signInOf(who.id, { signedInWith: "own" })).toMatchObject({
      via: "own",
      cut: true,
    });
    const stopped = await row(who, id);
    expect(stopped.enabled).toBe(false);
    expect(stopped.accountPausedAt).not.toBeNull();
    // 恢复入口照实说是原来的登录安排的；打不开时说清要找管理员，不叫他去走一条关着的路。
    expect((await look(who)).items).toMatchObject([{ id, reason: "own" }]);
    const refused = await resume(who, "routine", id, "");
    expect(refused.body).toEqual({ error: REVIEW_CLOSED, code: "own_sign_in" });
    await expect(
      asRequest(who, "", () => routineStore.setEnabled(who.id, id, true)),
    ).rejects.toThrow(REVIEW_CLOSED);
  } finally {
    signIns(false);
  }
  expect((await signInOf(who.id, { signedInWith: "own" })).cut).toBe(false);
  await asRequest(who, who.mail, () =>
    routineStore.setEnabled(who.id, id, true),
  );
  expect(await row(who, id)).toMatchObject({
    enabled: true,
    accountPausedAt: null,
  });
});

test("只留熊宝账号登录时，能应急登录的管理员断开后邮箱安排的照跑", async () => {
  const boss = await person();
  await link(boss);
  const bear = await bearSession(boss);
  const mine = await asRequest(boss, boss.mail, () => routineFor(boss));
  const bears = await asRequest(boss, bear, () => routineFor(boss));
  try {
    signIns(true, [boss.email]);
    await disconnect(boss);
    expect(await ownAlsoEnds(boss.id)).toBe(false);
    await pause(boss);
    expect((await row(boss, mine.id)).enabled).toBe(true);
    expect((await row(boss, bears.id)).enabled).toBe(false);
    signIns(true);
    expect(await ownAlsoEnds(boss.id)).toBe(true);
  } finally {
    signIns(false);
  }
  expect(await ownAlsoEnds(boss.id)).toBe(false);
});

const cardFor = (title: string) =>
  cardStore.create({ title, role: "助理", createdBy: "test" });
const cardOf = async (who: Person, id: string) => {
  const [found] = await runAsTenant(who.id, () =>
    database.select().from(boardCards).where(eq(boardCards.id, id)),
  );
  if (!found) throw new Error("no card");
  return found;
};
const claim = (who: Person) =>
  runAsTenant(who.id, () => cardStore.claimNextCard(who.agentId));

test("看板卡按来源停：熊宝的和看不出的没人领，放回来的也不领；本人复核后才能领", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const doing = await asRequest(who, bear, () => cardFor("领走了的"));
  expect((await claim(who))?.id).toBe(doing.id);
  const bears = await asRequest(who, bear, () => cardFor("熊宝的"));
  const unknown = await asRequest(who, "", () => cardFor("看不出的"));
  const mine = await asRequest(who, who.mail, () => cardFor("邮箱的"));
  expect(mine.signedInWith).toBe("own");

  await disconnect(who);
  // 还没来得及停，就有员工来领：只领得到邮箱的。
  expect((await claim(who))?.id).toBe(mine.id);
  expect(await claim(who)).toBeNull();
  expect((await look(who)).items.map(({ id }) => id)).toEqual([
    bears.id,
    unknown.id,
  ]);
  expect((await pause(who)).cards).toBe(2);
  expect((await pause(who)).cards).toBe(0);
  await runAsTenant(who.id, () => cardStore.release(doing.id));
  expect((await cardOf(who, mine.id)).accountPausedAt).toBeNull();

  // 熊宝账号恢复了，也不自己接着领。
  await disconnect(who, false);
  expect(await claim(who)).toBeNull();
  expect(
    (await look(who)).items.map((item) => [item.kind, item.id, item.reason]),
  ).toEqual([
    ["board_card", doing.id, "xiongbao"],
    ["board_card", bears.id, "xiongbao"],
    ["board_card", unknown.id, "unknown"],
  ]);
  expect((await resume(who, "board_card", bears.id, bear)).status).toBe(403);
  expect(await resume(who, "board_card", bears.id)).toEqual({
    status: 200,
    body: { nextRunAt: null },
  });
  expect((await resume(who, "board_card", bears.id)).status).toBe(404);
  await disconnect(who);
  await pause(who);
  expect((await claim(who))?.id).toBe(bears.id);
  expect(await claim(who)).toBeNull();
});

/** 整个账号停用、再恢复：没人领的卡都停着，等本人看过。 */
async function disabledAndBack(who: Person, how: "熊宝账号" | "管理员") {
  if (how === "管理员") {
    const staff = createPeopleStore(database, []);
    await asPlatform(() => staff.revoke(who.id, "boss"));
    await asPlatform(() => staff.restore(who.id));
    return;
  }
  let disabled = true;
  const account = async (id: string) => ({
    id,
    userName: "熊宝用户",
    disabled,
  });
  const service = createAccountService({
    database,
    client: {
      exchange: account,
      user: account,
      entitlement: async () => ({ plan: "free", expiresAt: null }),
    } as unknown as AccountClient,
    createUser: async () => {
      throw new Error("这里的人都是先建好的");
    },
  });
  const [link] = await asPlatform(() =>
    database
      .select({ accountId: xiongbaoAccountLinks.accountId })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, who.id)),
  );
  await service.check(link?.accountId ?? "");
  disabled = false;
  await service.check(link?.accountId ?? "");
}

test.each(["熊宝账号", "管理员"] as const)(
  "只有熊宝账号的人，%s停用又恢复：没人领的卡停着，他用熊宝登录看过就能恢复，不记成原来的登录",
  async (how) => {
    const who = await person();
    await link(who);
    const [bound] = await asPlatform(() =>
      database
        .select({ accountId: xiongbaoAccountLinks.accountId })
        .from(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, who.id)),
    );
    // 这个工作区是用熊宝账号登录时建的：邮箱是占位的，没有别的登录方式。
    await asPlatform(() =>
      database
        .update(users)
        .set({ email: accountEmail(bound?.accountId ?? "") })
        .where(eq(users.id, who.id)),
    );
    const { id } = await asRequest(who, await bearSession(who), () =>
      cardFor("停用前放的"),
    );
    await disabledAndBack(who, how);
    // 停用前的不自己接着做。
    expect((await cardOf(who, id)).status).toBe("paused");
    expect(await claim(who)).toBeNull();

    // 恢复以后要重新登录。
    const bear = await bearSession(who);
    const { items, canResume } = await look(who, bear);
    expect(items).toMatchObject([
      { kind: "board_card", id, reason: "xiongbao" },
    ]);
    expect(canResume).toBe(true);
    // 他安排的活自己跑着，不算他看过；没有登录的也不算。
    for (const unattended of [
      () => withWorkSignIn(who.id, "xiongbao", () => paused.canResume(who.id)),
      () => paused.canResume(who.id),
    ])
      expect(await unattended()).toBe(false);
    expect(await claim(who)).toBeNull();

    expect(await resume(who, "board_card", id, bear)).toEqual({
      status: 200,
      body: { nextRunAt: null },
    });
    expect(await cardOf(who, id)).toMatchObject({
      status: "open",
      signedInWith: "xiongbao",
      accountPausedAt: null,
    });
    expect((await claim(who))?.id).toBe(id);
  },
);

test("绑定的老用户整个账号停用又恢复：没人领的卡仍只认原来的登录来恢复", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("停用前放的"),
  );
  await disabledAndBack(who, "管理员");
  const bear = await bearSession(who);
  expect((await look(who, bear)).canResume).toBe(false);
  expect(await resume(who, "board_card", id, bear)).toMatchObject({
    status: 403,
    body: { code: "own_sign_in" },
  });
  expect(await claim(who)).toBeNull();
  const mail = cookieOf(
    await post("/sign-in/email", { email: who.email, password: who.password }),
  );
  expect((await resume(who, "board_card", id, mail)).status).toBe(200);
  expect((await cardOf(who, id)).signedInWith).toBe("own");
  expect((await claim(who))?.id).toBe(id);
});

test("领了卡开的那一轮：卡和叫醒员工的都是原来的登录，才算原来的登录", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const rounds: [string, SignedInWith][] = [];
  const autonomy = createCardAutonomy({
    cards: { ...cardStore, markStarted: async () => {} },
    board: { opened: async () => randomUUID() },
    delivery: { track: async () => {} } as never,
    rounds: {
      startNudgeRun: async (_owner: string, _task: string, ask: string) => {
        rounds.push([
          ask.match(/标题：(.*)/)?.[1] ?? "",
          await arrangedNow(who.id),
        ]);
      },
    } as never,
    actorFor: async () => ({ id: who.id }) as never,
    channels: { direct: async () => ({ id: who.channelId }) as never },
    enabled: () => true,
    maxParallel: () => 9,
  });
  const go = (via: SignedInWith) =>
    withWorkSignIn(who.id, via, () =>
      autonomy.claimAndStart(who.id, who.agentId),
    );
  await asRequest(who, who.mail, () => cardFor("邮箱的"));
  await asRequest(who, bear, () => cardFor("熊宝的"));
  expect(await go("own")).toBe(2);
  await asRequest(who, who.mail, () => cardFor("熊宝叫醒的"));
  expect(await go("xiongbao")).toBe(1);
  expect(rounds).toEqual([
    ["邮箱的", "own"],
    ["熊宝的", "xiongbao"],
    ["熊宝叫醒的", "xiongbao"],
  ]);
});

test("发布给团队的员工：断开时心跳也停，恢复以后不自己接着跑，本人复核才打开", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  await asRequest(who, bear, () =>
    heartbeatStore.apply(who.id, who.agentId, {
      enabled: true,
      intervalMinutes: 30,
      checklist: "看看新卡",
    }),
  );
  await runAsTenant(who.id, () =>
    database.transaction((tx) => moveToTeam(tx, who.agentId)),
  );
  const live = async () =>
    (
      await asPlatform(() =>
        database
          .select({ id: xiongbaoAccountLinks.userId })
          .from(xiongbaoAccountLinks)
          .where(
            and(
              eq(xiongbaoAccountLinks.userId, who.id),
              hasLiveWork(database, xiongbaoAccountLinks.userId),
            ),
          ),
      )
    ).length;
  expect(await live()).toBe(1);
  await disconnect(who);
  expect((await pause(who)).heartbeats).toBe(1);
  expect(await live()).toBe(0);
  await disconnect(who, false);
  expect((await beat(who)).turns).toEqual([]);
  expect((await beatOf(who))?.enabled).toBe(false);
  // 别人看得到这位员工，也不在他的列表里。
  expect((await look(await person())).items).toEqual([]);
  expect((await look(who)).items).toMatchObject([
    { kind: "heartbeat", id: who.agentId, reason: "xiongbao" },
  ]);
  expect((await resume(who, "heartbeat", who.agentId)).status).toBe(200);
  expect(await beatOf(who)).toMatchObject({
    enabled: true,
    signedInWith: "own",
  });
});

/**
 * 员工领走一张卡，在 `at` 那一步断开，答那张卡、看板卡和有没有开工。`opened` 是看板卡还没开出来；`tracked` 是
 * 刚跟起来、还没告诉员工，断开的那笔事务先锁了对应、还没提交。
 */
async function cutWhileStarting(
  who: Person,
  cookie: string,
  at: "opened" | "tracked",
) {
  const card = await asRequest(who, cookie, () => cardFor("刚被领走的"));
  const delivery = createDelivery(database);
  let rounds = 0;
  let cutting: Promise<void> | undefined;
  const autonomy = createCardAutonomy({
    cards: cardStore,
    board: {
      opened: async (input) => {
        if (at === "opened") {
          await disconnect(who);
          await pause(who);
        }
        const [task] = await database
          .insert(tasks)
          .values({
            title: input.title,
            executorAgentId: who.agentId,
            status: "running",
            source: "routine",
            tracked: true,
          } as never)
          .returning({ id: tasks.id });
        return task?.id ?? "";
      },
    },
    delivery: {
      cancelTask: delivery.cancelTask,
      track: async () => {
        if (at === "tracked") {
          const locked = Promise.withResolvers<void>();
          cutting = asPlatform(() =>
            database.transaction(async (tx) => {
              await tx
                .update(xiongbaoAccountLinks)
                .set({ disabled: true })
                .where(eq(xiongbaoAccountLinks.userId, who.id));
              locked.resolve();
              await Bun.sleep(200);
            }),
          );
          await locked.promise;
        }
      },
    } as never,
    rounds: {
      startNudgeRun: async () => {
        rounds += 1;
      },
    } as never,
    actorFor: async () => ({ id: who.id }) as never,
    channels: { direct: async () => ({ id: who.channelId }) as never },
    enabled: () => true,
    maxParallel: () => 1,
  });
  const started = await autonomy.claimAndStart(who.id, who.agentId);
  await cutting;
  await pause(who);
  const [task] = await runAsTenant(who.id, () =>
    database.select({ status: tasks.status }).from(tasks),
  );
  return { card, started, rounds, task: task?.status };
}

test.each(["opened", "tracked"] as const)(
  "刚领走熊宝放的卡就断开（%s）：不开工，看板卡取消，卡停着等复核",
  async (at) => {
    const who = await person();
    await link(who);
    const { card, ...after } = await cutWhileStarting(
      who,
      await bearSession(who),
      at,
    );
    expect(after).toEqual({ started: 0, rounds: 0, task: "cancelled" });
    expect(await cardOf(who, card.id)).toMatchObject({
      status: "paused",
      claimedBy: null,
      taskId: null,
    });
    expect((await look(who)).items).toMatchObject([
      { kind: "board_card", id: card.id, reason: "xiongbao" },
    ]);
    await disconnect(who, false);
    expect(await claim(who)).toBeNull();
    expect((await resume(who, "board_card", card.id)).status).toBe(200);
    expect((await claim(who))?.id).toBe(card.id);
  },
);

test("刚领走邮箱放的卡就断开：照常开工", async () => {
  const who = await person();
  await link(who);
  const { card, ...after } = await cutWhileStarting(who, who.mail, "tracked");
  expect(after).toEqual({ started: 1, rounds: 1, task: "running" });
  expect((await cardOf(who, card.id)).status).toBe("claimed");
});

test("停着的卡在旧程序眼里不是等人领的，页面上照样列着、能撤掉", async () => {
  const who = await person();
  await link(who);
  const bear = await bearSession(who);
  const { id } = await asRequest(who, bear, () => cardFor("熊宝的"));
  await disconnect(who);
  await pause(who);
  // 旧程序领的是 `status = 'open'` 的。
  expect((await cardOf(who, id)).status).toBe("paused");
  const listed = await runAsTenant(who.id, () => cardStore.list());
  expect(listed).toMatchObject([{ id, status: "open" }]);
  expect(listed[0]?.accountPausedAt).not.toBeNull();
  expect(await runAsTenant(who.id, () => cardStore.cancelOpen(id))).toBe(true);
});

test("领走以后断开、旧程序又把卡放回来：升级回来照样停着，不经复核领不走，复核过的不再停", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("旧程序放回来的"),
  );
  await claim(who);
  await disconnect(who);
  await pause(who);
  // 旧程序的 recoverStale：只认 `open`，不看记着的断开。
  await runAsTenant(who.id, () =>
    database
      .update(boardCards)
      .set({ status: "open", claimedBy: null, claimedAt: null })
      .where(eq(boardCards.id, id)),
  );
  // 账号先恢复、还没巡查到，也领不走，列表里看得到。
  await disconnect(who, false);
  expect(await claim(who)).toBeNull();
  expect((await look(who)).items).toMatchObject([{ kind: "board_card", id }]);
  await disconnect(who);
  await pause(who);
  expect((await cardOf(who, id)).status).toBe("paused");
  expect((await resume(who, "board_card", id)).status).toBe(200);
  await pause(who);
  expect(await cardOf(who, id)).toMatchObject({
    status: "open",
    accountPausedAt: null,
  });
  expect((await claim(who))?.id).toBe(id);
});

/** 领一张卡到开工，看板任务和交付都是真的，只有起一轮是假的：和真的一样，结束了的任务不给起。 */
async function claimAndStart(
  who: Person,
  whileOpening?: () => Promise<void>,
  whileStarting?: (taskId: string) => Promise<void>,
  cards = cardStore,
) {
  const rounds: string[] = [];
  const autonomy = createCardAutonomy({
    cards,
    board: createTaskProjector(database),
    delivery: createDelivery(database),
    rounds: {
      startNudgeRun: async (_owner: string, taskId: string) => {
        await whileStarting?.(taskId);
        const [task] = await database
          .select({ status: tasks.status, tracked: tasks.tracked })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        if (task?.status !== "running" || !task.tracked)
          throw new NotNudgeable();
        rounds.push(taskId);
      },
    } as never,
    actorFor: async () => ({ id: who.id }) as never,
    channels: {
      direct: async () => {
        await whileOpening?.();
        return { id: who.channelId } as never;
      },
    },
    enabled: () => true,
    maxParallel: () => 1,
  });
  const started = await autonomy.claimAndStart(who.id, who.agentId);
  return { started, rounds };
}

const cut = async (who: Person) => {
  await disconnect(who);
  await pause(who);
};

test("刚领走就断开的卡，复核恢复后员工再领，真的开工", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("复核后要接着做的"),
  );
  expect(await claimAndStart(who, () => cut(who))).toEqual({
    started: 0,
    rounds: [],
  });
  expect((await cardOf(who, id)).status).toBe("paused");
  await disconnect(who, false);
  expect((await resume(who, "board_card", id)).status).toBe(200);
  const { started, rounds } = await claimAndStart(who);
  expect({ started, rounds: rounds.length }).toEqual({ started: 1, rounds: 1 });
  expect((await cardOf(who, id)).taskId).toBe(rounds[0] ?? null);
});

test("员工正要开工，本人把看板任务取消了，紧接着断开：听本人的，恢复以后也不再放出来领", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("本人刚取消的"),
  );
  let cancelled = "";
  const { started } = await claimAndStart(who, undefined, async (taskId) => {
    cancelled = taskId;
    await createDelivery(database).cancelTask(who.id, taskId, `user:${who.id}`);
    await cut(who);
  });
  expect(started).toBe(0);
  const kept = { status: "claimed", taskId: cancelled } as const;
  expect(await cardOf(who, id)).toMatchObject(kept);
  await disconnect(who, false);
  expect((await look(who)).items).toEqual([]);
  expect(await claimAndStart(who)).toEqual({ started: 0, rounds: [] });
  expect(await cardOf(who, id)).toMatchObject(kept);
});

test("断开时看板任务取消了、卡还没放回去，服务就停了：两样要么都做，要么都没做；没做成的也不自己催", async () => {
  const who = await person();
  await link(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("放到一半的"),
  );
  await claimAndStart(who, () => cut(who), undefined, {
    ...cardStore,
    putBackAtCut: async () => async () => {
      throw new Error("服务停了");
    },
  });
  const { status, taskId } = await cardOf(who, id);
  const [task] = await runAsTenant(who.id, () =>
    database
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, taskId ?? "")),
  );
  expect({ card: status, task: task?.status }).toEqual({
    card: "claimed",
    task: "running",
  });
  // 断开时它还没跟起来，自己身上没有记号。本人点「再催」以后才接着做。
  const held = () =>
    runAsTenant(who.id, () => heldSinceCut(database, who.id, taskId ?? ""));
  expect(await held()).toBe(true);
  await runAsTenant(who.id, () =>
    appendTaskEvent(database, {
      tenantId: who.id,
      taskId: taskId ?? "",
      kind: "nudged",
      actor: `user:${who.id}`,
    }),
  );
  expect(await held()).toBe(false);
});

/** 没有原来的登录，只有熊宝账号的人。 */
const onlyBear = (who: Person) =>
  asPlatform(() =>
    database
      .update(users)
      .set({ email: accountEmail(randomUUID()) })
      .where(eq(users.id, who.id)),
  );

test("只有熊宝账号的人，刚领走就停用：卡放回去，停用时领不走，恢复后照常开工", async () => {
  const who = await person();
  await link(who);
  await onlyBear(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("只有熊宝账号的"),
  );
  expect(await claimAndStart(who, () => cut(who))).toEqual({
    started: 0,
    rounds: [],
  });
  expect(await cardOf(who, id)).toMatchObject({
    status: "open",
    accountPausedAt: null,
    taskId: null,
  });
  expect(await claimAndStart(who)).toEqual({ started: 0, rounds: [] });
  await disconnect(who, false);
  expect((await claimAndStart(who)).started).toBe(1);
});

test("只有熊宝账号的人，刚领走就停用，服务又停在放回去之前：看板任务不记着断开，恢复后照常检查", async () => {
  const who = await person();
  await link(who);
  await onlyBear(who);
  const { id } = await asRequest(who, await bearSession(who), () =>
    cardFor("放到一半的"),
  );
  await claimAndStart(who, () => cut(who), undefined, {
    ...cardStore,
    putBackAtCut: async () => async () => {
      throw new Error("服务停了");
    },
  });
  await disconnect(who, false);
  const { taskId } = await cardOf(who, id);
  expect(taskId).toBeTruthy();
  expect(
    await runAsTenant(who.id, () =>
      heldSinceCut(database, who.id, taskId ?? ""),
    ),
  ).toBe(false);
});

test("领卡时遇到旧的看板任务：失败的另开一张，还开着的接着用，本人取消的不再开工", async () => {
  const who = await person();
  const { id } = await asRequest(who, who.mail, () => cardFor("要重领的"));
  const putBack = () =>
    runAsTenant(who.id, () => cardStore.release(id, { clearTask: true }));
  const first = await claimAndStart(who);
  // 开出来了、还没记到卡上进程就没了：接着用那一张。
  await putBack();
  const again = await claimAndStart(who);
  expect(again).toEqual(first);
  const failed = first.rounds[0] ?? "";
  await runAsTenant(who.id, () =>
    database
      .update(tasks)
      .set({ status: "failed", updatedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(tasks.id, failed)),
  );
  const retried = await claimAndStart(who);
  expect(retried.started).toBe(1);
  expect(retried.rounds).not.toEqual([failed]);
  await createDelivery(database).cancelTask(
    who.id,
    retried.rounds[0] ?? "",
    `user:${who.id}`,
  );
  expect(await claimAndStart(who)).toEqual({ started: 0, rounds: [] });
  expect((await cardOf(who, id)).status).toBe("claimed");
});
