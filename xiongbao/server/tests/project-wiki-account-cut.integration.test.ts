import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq, inArray } from "drizzle-orm";
import { Observable } from "rxjs";
import {
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { DEFAULT_EMPLOYEE_SECURITY } from "../src/approvals/types";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  projectWikiJobs,
  registeredDevices,
  sessions,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createDeviceStore } from "../src/devices/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createProjectWikiJobStore } from "../src/project-wiki/jobs";
import { createProjectWikiRunner } from "../src/project-wiki/runner";
import { createProjectWikiStore } from "../src/project-wiki/store";
import { projectWikiTurnNow } from "../src/project-wiki/turn-scope";
import { writersFor } from "../src/project-wiki/writers";
import { createProjectStore } from "../src/projects/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  type SignedInWith,
  withSignInFrame,
} from "../src/tenant/sign-in-frame";
import { VOIDED_REASON } from "../src/tenant/voided";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { createAccountService } from "../src/xiongbao-account/service";
import {
  AccountCutError,
  configureSignIn,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { untilBlockedBy } from "./support/locks";

/*
 * 熊宝账号断开以后，项目说明书的活到此为止：排着等电脑的不再开工，写到一半的停下，也不自己再来一轮。说明书
 * 不记凭哪种登录点的，证明不了是原来的登录，所以哪种登录点的都停；本人再点一次就接着写。
 *
 * 真的：数据库、说明书的任务表和跑法、对话运行器、断开（`createAccountService`）。假的：模型、电脑、AIGC。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
/** 另一个服务进程的连接：真的两笔事务同时开着。 */
const elsewhere = createDatabase(testDatabaseUrl(), { max: 1 });
const people: string[] = [];
const projects = createProjectStore(database);
const devices = createDeviceStore(database);
const wiki = createProjectWikiStore(database);
const jobs = createProjectWikiJobStore(database);
beforeAll(() => {
  configureSignIn({ database });
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  });
});
afterAll(async () => {
  configureSignIn({});
  resetBotLifecycleForTests();
  await asPlatform(() =>
    database.delete(workItems).where(inArray(workItems.tenantId, people)),
  );
  await asPlatform(() =>
    database.delete(users).where(inArray(users.id, people)),
  );
  await elsewhere.$client.end({ timeout: 5 });
  await database.$client.end({ timeout: 5 });
});

const PAGES = ["overview", "architecture", "run-and-test", "flows"];
type Turn = { instruction: string; at: string };

/** 按说明书的指令规划、写页；`hold` 时第一步停住，等放行或被停下。 */
class WikiBot extends AbstractAgent {
  #next = 0;
  readonly #stop = Promise.withResolvers<void>();
  constructor(
    private readonly instruction: string,
    private readonly hold: Promise<void> | undefined,
    private readonly began: () => void,
  ) {
    super({ agentId: "wiki" });
  }
  override abortRun(): void {
    this.#stop.resolve();
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    const step = this.#next;
    this.#next += 1;
    const calls = this.instruction.includes("这一轮只做规划")
      ? [
          {
            name: "plan_project_wiki",
            args: {
              pages: PAGES.map((key, index) => ({
                key,
                title: key,
                cites: ["README.md"],
                importance: index + 1,
              })),
            },
          },
        ]
      : [...this.instruction.matchAll(/"key":"([^"]+)"/g)].map(([, key]) => ({
          name: "write_project_wiki_page",
          args: { key, summary: "摘要", body: `# ${key}\n\n内容` },
        }));
    return new Observable((out) => {
      void (async () => {
        const { threadId, runId } = input;
        out.next({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);
        if (step === 0) {
          this.began();
          await Promise.race([
            this.hold ?? Promise.resolve(),
            this.#stop.promise,
          ]);
          const parentMessageId = randomUUID();
          for (const { name, args } of calls) {
            const toolCallId = randomUUID();
            for (const event of [
              {
                type: EventType.TOOL_CALL_START,
                toolCallId,
                toolCallName: name,
                parentMessageId,
              },
              {
                type: EventType.TOOL_CALL_ARGS,
                toolCallId,
                delta: JSON.stringify(args),
              },
              { type: EventType.TOOL_CALL_END, toolCallId },
            ])
              out.next(event as BaseEvent);
          }
        } else {
          const messageId = randomUUID();
          for (const event of [
            {
              type: EventType.TEXT_MESSAGE_START,
              messageId,
              role: "assistant",
            },
            {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId,
              delta: "写好了。",
            },
            { type: EventType.TEXT_MESSAGE_END, messageId },
          ])
            out.next(event as BaseEvent);
        }
        out.next({
          type: EventType.RUN_FINISHED,
          threadId,
          runId,
        } as BaseEvent);
        out.complete();
      })();
    });
  }
}

async function setUp() {
  const id = randomUUID();
  const botId = `bot-${id}`;
  const accountId = randomUUID();
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@wiki.test` }),
  );
  const [device] = await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: botId,
      name: "小助理",
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: botId,
      tenantId: id,
      ownerUserId: id,
      title: "小助理",
      roleDescription: "测试",
      avatarSeed: botId,
      visibility: "private",
    });
    await database.insert(xiongbaoAccountLinks).values({
      userId: id,
      accountId,
      userName: "熊宝用户",
    });
    return database
      .insert(registeredDevices)
      .values({
        tenantId: id,
        deviceId: `runner-${id}`,
        name: "书房电脑",
        platform: "linux",
        tokenHash: randomUUID(),
        lastSeenAt: new Date(),
      } as never)
      .returning();
  });
  if (!device) throw new Error("no device");
  const made = await projects.create(id, {
    deviceId: device.id,
    scope: "public",
    agentId: null,
    name: "后端",
    description: "后端代码",
    source: {
      kind: "git",
      url: `https://git.example.test/${id}.git`,
      branch: "main",
      writable: false,
    },
  });
  const project = await projects.recordSync(id, made.id, {
    rootRef: `fld_${"a".repeat(22)}`,
    commit: "a".repeat(40),
  });
  const runner = new PostgresAgentRunner(database);
  const state = {
    online: true,
    turns: [] as Turn[],
    hold: undefined as Promise<void> | undefined,
    phase: "断开前",
    began: Promise.withResolvers<void>(),
    /** 每一轮开工以前先列一次目录备料，做到这里时调。 */
    preparing: async () => {},
    /** 备好料、这一轮还没到对话运行器手里时调。 */
    starting: async () => {},
  };
  let bot: WikiBot | undefined;
  const turn = createTurnRunner({
    admission: ({ ownerUserId, agentId, signal }) =>
      guardBotTurn({ ownerUserId, agentId, signal }),
    intelligence: {
      getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
        thread: { id: threadId },
        created: false,
      }),
      getThreadMessages: async () => ({ messages: [] }),
      ɵacquireThreadLock: async (lock: object) => ({
        ...lock,
        joinToken: "test",
      }),
      ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
      ɵcleanupThreadLock: async () => undefined,
    } as never,
    runner: runner as never,
    buildAgentFor: async () => {
      if (!bot) throw new Error("no bot");
      return bot;
    },
    toolsForTurn: async () => [...(projectWikiTurnNow()?.tools ?? [])],
  });
  const wikis = createProjectWikiRunner({
    wiki,
    jobs,
    projects,
    devices,
    runTurn: async (input) => {
      const { instruction } = input;
      await state.starting();
      bot = new WikiBot(instruction, state.hold, () => {
        state.turns.push({
          at: state.phase,
          instruction: instruction.includes("这一轮只做规划") ? "规划" : "写页",
        });
        state.began.resolve();
      });
      return turn(input);
    },
    readTools: async () =>
      [
        {
          definition: {
            name: "computer_list_files",
            description: "",
            parameters: {},
          },
          execute: async () => {
            await state.preparing();
            return { entries: [] };
          },
        },
        {
          definition: {
            name: "computer_read_file",
            description: "",
            parameters: {},
          },
          execute: async () => ({ text: "" }),
        },
      ] as never,
    isReachable: () => state.online,
    securityOf: async () => structuredClone(DEFAULT_EMPLOYEE_SECURITY),
    tokensOfThread: async () => 10,
    isWriter: async (owner, each, agentId) =>
      (await writersFor(database, owner, each)).agents.some(
        (agent) => agent.id === agentId,
      ),
  });
  /** AIGC 那边这个账号停没停。 */
  let disabled = false;
  const service = createAccountService({
    database,
    client: {
      exchange: async () => {
        throw new Error("unused");
      },
      user: async (account) => ({
        id: account,
        userName: "熊宝用户",
        disabled,
      }),
      entitlement: async () => ({ plan: "free", expiresAt: null }),
    },
    createUser: async () => {
      throw new Error("unused");
    },
    onDisabled: async (userId) => {
      await runner.stopTenant(userId, { keepOwn: true });
    },
  });
  const set = async (value: boolean) => {
    disabled = value;
    return service.check(accountId);
  };
  const pages = async () => {
    const book = await wiki.notebookFor(id, project.id);
    return book ? (await wiki.listPages(id, book.id)).length : 0;
  };
  const target = { tenantId: id, deviceId: `runner-${id}` };
  return { id, botId, project, wikis, state, set, pages, target, accountId };
}

/** 一次网页登录里做的事：登录行真的在库里，断开会删掉它。 */
async function onPage<T>(
  userId: string,
  via: SignedInWith,
  work: () => Promise<T>,
): Promise<T> {
  const id = randomUUID();
  await asPlatform(() =>
    database.insert(sessions).values({
      id,
      userId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
      signedInWith: via,
    } as never),
  );
  return withSignInFrame(
    async () => {
      const [row] = await asPlatform(() =>
        database.select().from(sessions).where(eq(sessions.id, id)),
      );
      return row ? { userId, via } : { userId: "", via: "unknown" as const };
    },
    () => runAsTenant(userId, work),
  );
}

/** 断开以后轮到员工说话的那几轮。 */
const after = (turns: Turn[]) => turns.filter(({ at }) => at === "断开后");

/** 说明书停在这里，说清楚是为什么，本人自己再点。 */
const ENDED = {
  state: "incomplete",
  waitingForDevice: false,
  note: expect.stringContaining("熊宝账号停用或注销了"),
};

test.each(["xiongbao", "own"] as const)(
  "%s 登录点了「生成说明书」，电脑不在线排着；断开以后电脑连上，不开工，本人用原来的登录再点一次才写",
  async (via) => {
    const who = await setUp();
    who.state.online = false;
    await onPage(who.id, via, () =>
      who.wikis.start(who.id, who.project.id, who.botId),
    );
    await who.wikis.idle();
    expect(await who.set(true)).toBe("closed");
    who.state.online = true;
    await who.wikis.resume(who.target);
    await who.wikis.idle();
    expect(who.state.turns).toEqual([]);
    expect(await who.wikis.status(who.id, who.project.id)).toMatchObject(ENDED);
    await onPage(who.id, "own", () =>
      who.wikis.start(who.id, who.project.id, who.botId),
    );
    await who.wikis.idle();
    expect(who.state.turns.map(({ instruction }) => instruction)).toEqual([
      "规划",
      "写页",
    ]);
    expect(await who.pages()).toBe(PAGES.length);
  },
  60_000,
);

test("用熊宝登录点「生成说明书」的那一刻正好断开：不排进去", async () => {
  const who = await setUp();
  await expect(
    onPage(who.id, "xiongbao", async () => {
      expect(await who.set(true)).toBe("closed");
      return who.wikis.start(who.id, who.project.id, who.botId);
    }),
  ).rejects.toThrow(AccountCutError);
  await who.wikis.idle();
  expect(who.state.turns).toEqual([]);
  expect((await who.wikis.status(who.id, who.project.id)).state).toBe("none");
}, 60_000);

test.each([
  { from: "网页上点了就开工", waited: false },
  { from: "电脑重连以后接着写", waited: true },
])(
  "$from的说明书，正写着时断开：停下，不自己再来一轮，恢复以后也不接着写",
  async ({ waited }) => {
    const who = await setUp();
    const hold = Promise.withResolvers<void>();
    who.state.online = !waited;
    if (!waited) who.state.hold = hold.promise;
    await onPage(who.id, "xiongbao", () =>
      who.wikis.start(who.id, who.project.id, who.botId),
    );
    if (waited) {
      await who.wikis.idle();
      who.state.online = true;
      who.state.hold = hold.promise;
      await who.wikis.resume(who.target);
    }
    await who.state.began.promise;
    who.state.phase = "断开后";
    who.state.hold = undefined;
    expect(await who.set(true)).toBe("closed");
    await who.wikis.idle();
    await who.set(false);
    await who.wikis.resume(who.target);
    await who.wikis.idle();
    hold.resolve();
    expect(after(who.state.turns)).toEqual([]);
    expect(await who.wikis.status(who.id, who.project.id)).toMatchObject(ENDED);
    expect(await who.pages()).toBe(0);
  },
  60_000,
);

test.each([1, 2])(
  "电脑重连以后接着写，第 %i 轮开工以前正在备料时断开：这一轮不开工，一页也不再写",
  async (nth) => {
    const who = await setUp();
    who.state.online = false;
    await onPage(who.id, "xiongbao", () =>
      who.wikis.start(who.id, who.project.id, who.botId),
    );
    await who.wikis.idle();
    let prepared = 0;
    let written = -1;
    who.state.preparing = async () => {
      prepared += 1;
      if (prepared !== nth) return;
      written = await who.pages();
      who.state.phase = "断开后";
      expect(await who.set(true)).toBe("closed");
    };
    who.state.online = true;
    await who.wikis.resume(who.target);
    await who.wikis.idle();
    expect(prepared).toBe(nth);
    expect(after(who.state.turns)).toEqual([]);
    expect(await who.pages()).toBe(written);
    expect(await who.wikis.status(who.id, who.project.id)).toMatchObject(ENDED);
  },
  60_000,
);

test("写页那一轮刚要开工、还没有什么可停的时候断开：一页也不写", async () => {
  const who = await setUp();
  let started = 0;
  who.state.starting = async () => {
    started += 1;
    if (started === 2) expect(await who.set(true)).toBe("closed");
  };
  await onPage(who.id, "own", () =>
    who.wikis.start(who.id, who.project.id, who.botId),
  );
  await who.wikis.idle();
  expect(started).toBe(2);
  expect(await who.pages()).toBe(0);
  expect(await who.wikis.status(who.id, who.project.id)).toMatchObject(ENDED);
}, 60_000);

test.each([
  { what: "断开", act: "cut" },
  { what: "电脑掉线，放回队里", act: "park" },
  { what: "电脑重连，来领排着的", act: "claim" },
] as const)(
  "同一本书正写着和排着的两条，照编号的先后占，不会和别的互相等住：$what",
  async ({ act }) => {
    const who = await setUp();
    const book = await wiki.ensureNotebook(who.id, who.project);
    const input = {
      notebookId: book.id,
      projectId: who.project.id,
      agentId: who.botId,
      kind: "update" as const,
      fromCommit: null,
      toCommit: null,
      changedPaths: null,
    };
    const running = await jobs.enqueue(who.id, input);
    await jobs.claim(who.id, running.id, 60_000);
    const queued = await jobs.enqueue(who.id, input);
    // 编号大的先放：照编号占和照存放的先后占，头一条不一样。要动的是大的那条，先占的也得是小的。
    const [low, high] = [
      `0${randomUUID().slice(1)}`,
      `f${randomUUID().slice(1)}`,
    ];
    const [mine, other] =
      act === "claim" ? [queued.id, running.id] : [running.id, queued.id];
    const rename = (from: string, to: string) =>
      runAsTenant(who.id, () =>
        database
          .update(projectWikiJobs)
          .set({ id: to })
          .where(eq(projectWikiJobs.id, from)),
      );
    await rename(mine, high);
    await rename(other, low);
    let doing: Promise<unknown> = Promise.resolve();
    const free = await runAsTenant(who.id, () =>
      elsewhere.transaction(async (held) => {
        await held
          .select({ id: projectWikiJobs.id })
          .from(projectWikiJobs)
          .where(eq(projectWikiJobs.id, low))
          .for("update");
        doing =
          act === "cut"
            ? who.set(true)
            : act === "park"
              ? jobs.park(who.id, high, { waitingForDevice: true })
              : jobs.claim(who.id, high, 60_000);
        await untilBlockedBy(held);
        return held
          .select({ id: projectWikiJobs.id })
          .from(projectWikiJobs)
          .where(eq(projectWikiJobs.id, high))
          .for("update", { skipLocked: true });
      }),
    );
    await doing;
    expect(free).toEqual([{ id: high }]);
  },
  60_000,
);

test("整个账号在两轮之间停用，电脑一秒后才断线，过一阵恢复：不再接着写，说明书说清楚为什么", async () => {
  const who = await setUp();
  let started = 0;
  who.state.starting = async () => {
    started += 1;
    if (started !== 2) return;
    await suspendTenant(database, who.id, { id: "boss" });
    who.state.phase = "断开后";
    // 停用的人的电脑一秒内断线（`validateConnections`，devices/channel.ts）。
    setTimeout(() => {
      who.state.online = false;
    }, 1_000);
  };
  await who.wikis.start(who.id, who.project.id, who.botId);
  await who.wikis.idle();
  await restoreTenant(database, who.id);
  who.state.online = true;
  await who.wikis.resume(who.target);
  await who.wikis.idle();
  expect(after(who.state.turns)).toEqual([]);
  expect(await who.pages()).toBe(0);
  expect(await who.wikis.status(who.id, who.project.id)).toMatchObject({
    state: "incomplete",
    waitingForDevice: false,
    note: VOIDED_REASON,
  });
}, 30_000);
