import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import { and, eq, inArray, lte } from "drizzle-orm";
import { createDroppedTurnNotices } from "../src/agents/acp/account-cut";
import { createAcpTurnStarter } from "../src/agents/acp/agent";
import { type AcpTurnRow, createAcpTurnStore } from "../src/agents/acp/turns";
import {
  checkRunningTurnsForTests,
  configureBotLifecycle,
  createBotLifecycleStore,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  channelAgents,
  channels,
  groupBotThreads,
  groupMessages,
  heartbeatRuns,
  proactiveSettings,
  responsibilityRuns,
  revokedAccess,
  tasks,
  usageCounters,
  users,
  workItems,
} from "../src/db/schema";
import { createHeartbeatRunner } from "../src/heartbeat/runner";
import { HEARTBEAT_KIND } from "../src/heartbeat/schedule";
import { createHeartbeatStore } from "../src/heartbeat/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createProactiveEngine } from "../src/proactive/engine";
import { createProactiveStore } from "../src/proactive/store";
import { createQuotaService } from "../src/quota/limits";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTaskProjector } from "../src/tasks/projector";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { cardOfTurn } from "../src/tenant/void-records";
import {
  VOIDED_IN_GROUP,
  VOIDED_QUEUED,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { ThreadUnavailableError } from "../src/threads/postgres-runner";
import { runErrorCode } from "../src/wire-codes";
import { createWorkQueue } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/*
 * 没人在场的几种活，停用期间被领走、或做到一半停用：和从对话里派的一样写明是作废
 * （`void-while-out.integration.test.ts`），不说成「这个对话已经不在了」「没事」。
 * 真的：数据库、各自的存储、队列、看板、停用和恢复。假的：模型和外部员工的电脑。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `unattended-${randomUUID()}`;
const queue = createWorkQueue(database);
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const people: string[] = [];
const stop = (id: string) => suspendTenant(database, id, { id: "boss" });
const back = (id: string) => restoreTenant(database, id);

type Moment = (user: string) => Promise<void>;
/** 这一轮进门以前，和开始以后、回答以前，要发生的事。一轮里也会领到别的文件留下的，所以带着是谁的。 */
let ahead: Moment = async () => {};
let during: Moment = async () => {};
const ran: string[] = [];
/** 中途停用的一轮，外面收到的就是这一句（toolkit/run-turn.ts），看不出是谁停的。 */
const turn = async (input: { ownerUserId: string; agentId: string }) => {
  await ahead(input.ownerUserId);
  const signal = await guardBotTurn(input);
  ran.push(input.ownerUserId);
  await during(input.ownerUserId);
  await checkRunningTurnsForTests();
  if (signal.aborted) throw new Error("The headless turn was cancelled.");
  return { replyText: "HEARTBEAT_OK" };
};

/** 停着的人没有对话可用，和 index.ts 的 `deliveryScopeFor` 一样。 */
const scopeFor = async (
  ownerUserId: string,
  channelId: string,
  agentId: string,
) =>
  (await isAccessRevoked(database, ownerUserId))
    ? null
    : { ownerUserId, channelId, agentId, threadId: `${channelId}-thread` };

beforeAll(() =>
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
  }),
);
afterEach(() => {
  ahead = async () => {};
  during = async () => {};
});
afterAll(async () => {
  resetBotLifecycleForTests();
  await asPlatform(async () => {
    const bots = people.map((id) => `${id}-bot`);
    await database.delete(workItems).where(inArray(workItems.tenantId, people));
    await database.delete(tasks).where(inArray(tasks.tenantId, people));
    await database.delete(acpTurns).where(inArray(acpTurns.tenantId, people));
    await database.delete(channels).where(
      inArray(
        channels.id,
        people.map((id) => `${id}-channel`),
      ),
    );
    await database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        people.map((id) => `${id}@example.test`),
      ),
    );
    await database
      .delete(agentProfiles)
      .where(inArray(agentProfiles.agentId, bots));
    await database.delete(agents).where(inArray(agents.id, bots));
    await database.delete(users).where(inArray(users.id, people));
  });
  await database.$client.close();
});

/** 一个人，他的员工，和他们的对话。 */
async function person() {
  const id = `${prefix}-${people.length}`;
  people.push(id);
  await asPlatform(() =>
    database.insert(users).values({ id, email: `${id}@example.test` }),
  );
  await runAsTenant(id, async () => {
    await database.insert(agents).values({
      id: `${id}-bot`,
      name: "小赵",
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(channels)
      .values({ id: `${id}-channel`, name: "对话", description: "" });
    await database
      .insert(channelAgents)
      .values({ channelId: `${id}-channel`, agentId: `${id}-bot` });
  });
  return id;
}
/** 一轮只领一条，库里还有别处留下的：转到这个人的领过了为止。 */
async function until(id: string, kind: string, sweep: () => Promise<unknown>) {
  for (let pass = 0; pass < 50; pass += 1) {
    await sweep();
    const [waiting] = await runAsTenant(id, () =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(
            eq(workItems.tenantId, id),
            eq(workItems.kind, kind),
            eq(workItems.attempts, 0),
            lte(workItems.runAt, new Date()),
          ),
        ),
    );
    if (!waiting) return;
  }
  throw new Error("一直没领到");
}
const items = (id: string, kind: string) =>
  runAsTenant(id, () =>
    database
      .select({ finishedAt: workItems.finishedAt, why: workItems.lastError })
      .from(workItems)
      .where(and(eq(workItems.tenantId, id), eq(workItems.kind, kind))),
  );

describe("外部员工排着的一轮", () => {
  const turns = createAcpTurnStore(database);
  /** 真去找这位员工的，才算开始。 */
  const looked: string[] = [];
  const start = createAcpTurnStarter({
    database,
    turns,
    runner: {
      hydrate: async () => {},
      isRunning: async () => false,
      getThreadMessages: () => [],
      run: () => {
        throw new Error("不该跑起来");
      },
    },
    employeeFor: async (row) => {
      looked.push(row.tenantId);
      return null;
    },
    accessLost: (userId, since) => accessLost(database, userId, since),
    abandoned: (row, runRef, why) =>
      board.finished({
        tenantId: row.tenantId,
        runRef: cardOfTurn(row.turnId, runRef),
        failed: true,
        onlyUnsettled: true,
        ...(why === "void" ? { voided: "not begun" as const } : {}),
      }),
    log: () => {},
  });
  /** 群里交代的一件，排在外部员工的电脑前；`alone` 是单聊里交代的。 */
  async function asked(id: string, { alone = false } = {}) {
    const turnId = randomUUID();
    await runAsTenant(id, async () => {
      if (!alone)
        await database.insert(groupBotThreads).values({
          ownerUserId: id,
          channelId: `${id}-channel`,
          agentId: `${id}-bot`,
          threadId: `${id}-thread`,
        });
      await board.opened({
        tenantId: id,
        title: "改一下说明",
        executorAgentId: `${id}-bot`,
        source: "chat",
        runRef: `run-${id}`,
      });
      await turns.enqueue({
        tenantId: id,
        agentId: `${id}-bot`,
        threadId: `${id}-thread`,
        deviceId: "laptop",
        turnId,
        prompt: { content: [], runRef: `run-${id}` },
      });
    });
    return turnId;
  }
  const left = (id: string, turnId: string) =>
    runAsTenant(id, async () => ({
      turn: (await turns.get(id, turnId))?.status,
      card: await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.tenantId, id)),
      counted: (
        await database
          .select({ value: usageCounters.value })
          .from(usageCounters)
          .where(
            and(
              eq(usageCounters.tenantId, id),
              eq(usageCounters.metric, "tasks"),
            ),
          )
      ).map(({ value }) => Number(value)),
      group: await database
        .select({ text: groupMessages.text, status: groupMessages.status })
        .from(groupMessages)
        .where(eq(groupMessages.channelId, `${id}-channel`)),
    }));
  const voided = {
    card: [{ status: "failed" as const, why: VOIDED_REASON }],
    counted: [0],
    group: [{ text: VOIDED_IN_GROUP, status: "failed" as const }],
  };

  test("停用期间轮到它：不开始，卡上写着作废，次数退回，群里说没接着做", async () => {
    const id = await person();
    const other = await person();
    const turnId = await asked(id);
    const others = await asked(other);
    await stop(id);
    const claimed = (await turns.claim(id, turnId)) as AcpTurnRow;
    await start(claimed);
    expect(looked).not.toContain(id);
    expect(await left(id, turnId)).toEqual({ turn: "cancelled", ...voided });
    await back(id);
    expect(await left(id, turnId)).toEqual({ turn: "cancelled", ...voided });

    // 没停用的人照常去找他的员工。
    await start((await turns.claim(other, others)) as AcpTurnRow);
    expect(looked).toContain(other);
  }, 30_000);

  test("领在手里、还没开始，停用又恢复：一样不开始，也只说一次、只退一次", async () => {
    const id = await person();
    const turnId = await asked(id);
    const claimed = (await turns.claim(id, turnId)) as AcpTurnRow;
    await stop(id);
    await back(id);
    await start(claimed);
    expect(looked).not.toContain(id);
    expect(await left(id, turnId)).toEqual({ turn: "interrupted", ...voided });
  }, 30_000);

  for (const when of ["停用期间轮到它", "领在手里、还没开始，停用又恢复"])
    test(`单聊里排着的，${when}：恢复以后对话里说明它作废了、没有做，只说一次`, async () => {
      const id = await person();
      const turnId = await asked(id, { alone: true });
      const said: string[] = [];
      const tell = createDroppedTurnNotices({
        database,
        closeCard: async () => {
          throw new Error("卡已经收了");
        },
        tell: async ({ threadId, text }) => {
          if (await isAccessRevoked(database, id)) throw new Error("写不进去");
          return said.push(`${threadId}: ${text}`) > 0;
        },
      });
      const claim = async () => (await turns.claim(id, turnId)) as AcpTurnRow;
      const early = when.startsWith("领在") ? await claim() : undefined;
      await stop(id);
      if (!early) await start(await claim());
      await tell(id);
      await back(id);
      if (early) await start(early);
      expect(said).toEqual([]);
      await tell(id);
      await tell(id);
      expect(said).toEqual([`${id}-thread: ${VOIDED_QUEUED}`]);
      expect(await left(id, turnId)).toMatchObject({
        card: voided.card,
        counted: [0],
        group: [],
      });
    }, 30_000);
});

describe("长期目标", () => {
  const store = createResponsibilityStore(database, {
    // 停着的人已经不在共用的群里，目标的对话就找不到，和 index.ts 的一样。
    resolveTarget: async (owner, _agentId, channelId) =>
      (await isAccessRevoked(database, owner))
        ? null
        : { threadId: `${channelId}-thread` },
  });
  let happens: Moment = async () => {};
  const engine = createResponsibilityEngine({
    store,
    queue,
    board,
    quota: createQuotaService(database),
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    failedRetry: { firstMs: 0, maxMs: 0, tries: 3 },
    tryAgain: (error) => String(error).includes("rate limited"),
    busyRetry: { firstMs: 0, maxMs: 0, tries: 3 },
    runTurn: async (input) => {
      await happens(input.ownerUserId);
      return turn(input);
    },
  });
  afterEach(() => {
    happens = async () => {};
  });
  const offline: Moment = () =>
    Promise.reject(
      Object.assign(new Error("员工的电脑不在线"), {
        code: runErrorCode("ACP_NOT_STARTED"),
      }),
    );
  const busy: Moment = () =>
    Promise.reject(
      Object.assign(new Error("Intelligence platform error 409"), {
        name: "PlatformRequestError",
        status: 409,
        retryable: true,
        code: "THREAD_LOCK_FAILED",
      }),
    );
  /** 门已经进了，组装员工的时候停用：对话运行器不让它开始。 */
  const refused: Moment = () => Promise.reject(new ThreadUnavailableError());
  /** 供应商那边忙，员工已经开过口。 */
  const limited: Moment = () => Promise.reject(new Error("rate limited"));

  async function goal(id: string) {
    const made = await runAsTenant(id, () =>
      store.create(id, {
        agentId: `${id}-bot`,
        channelId: `${id}-channel`,
        title: "盯着仓库",
        instruction: "看一眼",
        successCriteria: "看过",
        trial: false,
      }),
    );
    return made.id;
  }
  async function asked(id: string, goalId: string) {
    const { runIds } = await runAsTenant(id, () =>
      engine.ingest({
        ownerUserId: id,
        responsibilityId: goalId,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      }),
    );
    return runIds[0] as string;
  }
  /** 转到这一次的领过了为止，答引擎对它说了什么。 */
  async function sweep(runId: string) {
    for (let pass = 0; pass < 50; pass += 1) {
      const report = await asPlatform(() =>
        engine.dispatch({ owner: `${prefix}-goals` }),
      );
      for (const [what, of] of Object.entries(report))
        if (
          (of as (string | { runId: string })[]).some(
            (one) => (typeof one === "string" ? one : one.runId) === runId,
          )
        )
          return what;
    }
    throw new Error("一直没领到");
  }
  const left = (id: string, runId: string) =>
    runAsTenant(id, async () => ({
      run: await database
        .select({
          status: responsibilityRuns.status,
          why: responsibilityRuns.error,
        })
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId)),
      card: await database
        .select({ status: tasks.status, why: tasks.lastError })
        .from(tasks)
        .where(eq(tasks.runRef, runId)),
      counted: (
        await database
          .select({ value: usageCounters.value })
          .from(usageCounters)
          .where(
            and(
              eq(usageCounters.tenantId, id),
              eq(usageCounters.metric, "tasks"),
            ),
          )
      ).map(({ value }) => Number(value)),
    }));
  const voided = {
    run: [{ status: "skipped" as const, why: VOIDED_REASON }],
    card: [{ status: "failed" as const, why: VOIDED_REASON }],
  };

  for (const [name, reason, says] of [
    ["员工的电脑不在线", offline, "retrying"],
    ["对话一直忙", busy, "busy"],
  ] as const)
    for (const meanwhile of ["停用又恢复", "停用期间轮到它"] as const)
      test(`${name}，还没开过工，${meanwhile}：作废，次数退回，重新运行只算一次`, async () => {
        const id = await person();
        const goalId = await goal(id);
        const runId = await asked(id, goalId);
        happens = reason;
        expect(await sweep(runId)).toBe(says);
        expect((await left(id, runId)).counted).toEqual([1]);
        await stop(id);
        if (meanwhile === "停用期间轮到它") {
          expect(await sweep(runId)).toBe("skipped");
          expect(await left(id, runId)).toEqual({ ...voided, counted: [0] });
        }
        await back(id);
        expect(await left(id, runId)).toEqual({ ...voided, counted: [0] });
        happens = async () => {};
        const again = await asked(id, goalId);
        expect(again).not.toBe(runId);
        expect(await sweep(again)).toBe("succeeded");
        expect((await left(id, again)).counted).toEqual([1]);
      }, 30_000);

  test("领在手里、员工还没开工，停用又恢复：作废，次数退回，不放回去再等", async () => {
    for (const reason of [offline, busy, refused, undefined]) {
      const id = await person();
      const runId = await asked(id, await goal(id));
      happens = async (user) => {
        await stop(user);
        await back(user);
        await reason?.(user);
      };
      expect(await sweep(runId)).toBe("skipped");
      expect(ran).not.toContain(id);
      expect(await left(id, runId)).toEqual({ ...voided, counted: [0] });
      expect(await items(id, "responsibility.run")).toMatchObject([
        { finishedAt: expect.any(Date), why: VOIDED_REASON },
      ]);
    }
  }, 30_000);

  test("做到一半停用：写作废，次数不退，不算目标失败；别人的照常", async () => {
    const id = await person();
    const other = await person();
    const goalId = await goal(id);
    const runId = await asked(id, goalId);
    const others = await asked(other, await goal(other));
    during = async (user) => {
      if (user === id) await stop(user);
    };
    expect(await sweep(runId)).toBe("skipped");
    expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
    await back(id);
    expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
    expect((await left(other, others)).run).toEqual([
      { status: "succeeded", why: null },
    ]);
  }, 30_000);

  /** 员工停下来等一件事：等的是什么不要紧，引擎这时把卡收到了待查收。 */
  const asks: Moment = () =>
    Promise.reject(
      new HeadlessToolSuspension("等本人登录网站", {
        kind: "sign_in",
        requestId: randomUUID(),
      }),
    );
  const answered = (id: string, runId: string) =>
    runAsTenant(id, () => store.resumeWaiting(id, runId, { ok: true }));

  test("停下来等本人时停用又恢复：卡也写作废，不留在待查收；开过工的次数不退", async () => {
    const id = await person();
    const runId = await asked(id, await goal(id));
    happens = asks;
    expect(await sweep(runId)).toBe("waiting");
    expect((await left(id, runId)).card).toEqual([
      { status: "awaiting_review", why: null },
    ]);
    await stop(id);
    await back(id);
    expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
  }, 30_000);

  for (const [name, meets] of [
    ["还没领", null],
    ["对话忙过一次", busy],
  ] as const)
    for (const meanwhile of ["停用又恢复", "停用期间轮到它"] as const)
      test(`本人答过了、等着接着做，${name}，${meanwhile}：开过工的次数不退，卡写作废`, async () => {
        const id = await person();
        const runId = await asked(id, await goal(id));
        happens = asks;
        await sweep(runId);
        expect(await answered(id, runId)).toBe(true);
        if (meets) {
          happens = meets;
          expect(await sweep(runId)).toBe("busy");
        }
        await stop(id);
        if (meanwhile === "停用期间轮到它") {
          expect(await sweep(runId)).toBe("skipped");
          expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
        }
        await back(id);
        expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
      }, 30_000);

  test("本人答过了、又领在手里，进门以前停用又恢复：次数不退", async () => {
    const id = await person();
    const runId = await asked(id, await goal(id));
    happens = asks;
    await sweep(runId);
    await answered(id, runId);
    happens = async (user) => {
      await stop(user);
      await back(user);
    };
    expect(await sweep(runId)).toBe("skipped");
    expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
  }, 30_000);

  test("开过工、因为供应商忙在等着再试，停用又恢复：作废，次数不退", async () => {
    const id = await person();
    const runId = await asked(id, await goal(id));
    happens = limited;
    expect(await sweep(runId)).toBe("retrying");
    await stop(id);
    await back(id);
    expect(await left(id, runId)).toEqual({ ...voided, counted: [1] });
  }, 30_000);
});

describe("从巡检结果开的任务", () => {
  const store = createTaskStore(database);
  const runner = createTaskRunner({
    database,
    store,
    channels: { create: () => Promise.reject(new Error("用不着")) },
    actorFor: async (id) => ({ id, role: "user" }),
    queue,
    owner: `${prefix}-tasks`,
    scopeFor,
    runTask: async (scope) => {
      await turn(scope);
      return {};
    },
    retryMs: 0,
  });
  async function queued(id: string) {
    return runAsTenant(id, async () => {
      const task = await database.transaction((tx) =>
        store.create(
          {
            ownerUserId: id,
            agentId: `${id}-bot`,
            channelId: `${id}-channel`,
            title: "回复小王",
            why: null,
            origin: "check_in",
            suggestionId: null,
            sourceApp: null,
            sourceLink: null,
          },
          tx,
        ),
      );
      if (!task) throw new Error("没开出来");
      await queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: `task:${task.id}`,
        payload: { ownerUserId: id, taskId: task.id, text: "回复", runs: 2 },
      });
      return task.id;
    });
  }
  const loop = (id: string) =>
    until(id, PROACTIVE_TASK_KIND, async () => {
      await asPlatform(() => runner.sweep()).catch(() => undefined);
      await runner.idle();
    });
  const reads = async (id: string, taskId: string) => {
    const task = await runAsTenant(id, () => store.get(id, taskId));
    return { status: task?.status, failure: task?.failure };
  };

  test("停用期间被领走：说作废，不说对话已经不在了；恢复以后不补做，可以自己再试一次", async () => {
    const id = await person();
    const taskId = await queued(id);
    await stop(id);
    await loop(id);
    expect(await items(id, PROACTIVE_TASK_KIND)).toEqual([
      { finishedAt: null, why: VOIDED_REASON },
    ]);
    await back(id);
    await loop(id);
    expect(ran).not.toContain(id);
    expect(await reads(id, taskId)).toEqual({
      status: "failed",
      failure: VOIDED_REASON,
    });
    await runAsTenant(id, () => runner.again(id, taskId));
    await loop(id);
    expect(ran.filter((one) => one === id)).toHaveLength(1);
    expect(await reads(id, taskId)).toMatchObject({ failure: null });
  }, 30_000);

  test("做到一半停用：说作废，不再试第二次", async () => {
    const id = await person();
    const taskId = await queued(id);
    during = async (user) => {
      if (user === id) await stop(id);
    };
    await loop(id);
    await back(id);
    await loop(id);
    expect(ran.filter((one) => one === id)).toHaveLength(1);
    expect(await reads(id, taskId)).toEqual({
      status: "failed",
      failure: VOIDED_REASON,
    });
  }, 30_000);
});

describe("巡检", () => {
  const store = createProactiveStore(database);
  const engine = createProactiveEngine({
    store,
    queue,
    board,
    owner: `${prefix}-check-in`,
    runTurn: turn,
    resolveScope: scopeFor,
    attention: {} as never,
    catalogue: { listServers: async () => [] },
    mintThreadId: () => `${prefix}-${randomUUID()}`,
  });
  async function arranged(id: string) {
    return runAsTenant(id, () =>
      store.create(
        id,
        {
          agentId: `${id}-bot`,
          channelId: `${id}-channel`,
          subject: "邮件",
        },
        randomUUID(),
      ),
    );
  }
  const settingOf = async (id: string) => {
    const [row] = await runAsTenant(id, () =>
      database
        .select()
        .from(proactiveSettings)
        .where(eq(proactiveSettings.ownerUserId, id)),
    );
    return row;
  };
  const sweep = (id: string) =>
    until(id, "proactive.run", () => asPlatform(() => engine.sweep()));

  test("停用期间被领走：说作废，不说员工或对话已经不可用", async () => {
    const id = await person();
    const { id: setting } = await arranged(id);
    await runAsTenant(id, () => engine.runNow(id, setting));
    await stop(id);
    await sweep(id);
    await back(id);
    await sweep(id);
    expect(ran).not.toContain(id);
    expect(await settingOf(id)).toMatchObject({
      enabled: true,
      lastStatus: "error",
      lastError: VOIDED_REASON,
    });
  }, 30_000);

  test("做到一半停用：这一次记的是作废", async () => {
    const id = await person();
    const { id: setting } = await arranged(id);
    await runAsTenant(id, () => engine.runNow(id, setting));
    during = async (user) => {
      if (user === id) await stop(id);
    };
    await sweep(id);
    await back(id);
    const runs = await runAsTenant(id, () => store.runs(setting));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: "failed", error: VOIDED_REASON });
    expect(await settingOf(id)).toMatchObject({ lastError: VOIDED_REASON });
  }, 30_000);

  test("报过一条以后停用：那张卡写明作废，不是没有原因的失败", async () => {
    const id = await person();
    const { id: settingId } = await arranged(id);
    await runAsTenant(id, () => engine.runNow(id, settingId));
    during = async (user) => {
      if (user !== id) return;
      const [run] = await store.runs(settingId);
      await store.raise(
        {
          tenantId: id,
          ownerUserId: id,
          agentId: `${id}-bot`,
          settingId,
          runId: run?.id as string,
          title: "小王在等回复",
          detail: "他昨天问的",
        } as never,
        () => null,
      );
      await stop(id);
    };
    await sweep(id);
    const cards = () =>
      runAsTenant(id, () =>
        database
          .select({ status: tasks.status, why: tasks.lastError })
          .from(tasks)
          .where(eq(tasks.tenantId, id)),
      );
    expect(await cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
    await back(id);
    expect(await cards()).toEqual([{ status: "failed", why: VOIDED_REASON }]);
  }, 30_000);

  test("停用期间才到点的：不排队，也不写成作废，恢复以后从下一次算起", async () => {
    const id = await person();
    await arranged(id);
    await stop(id);
    await asPlatform(() =>
      database
        .update(proactiveSettings)
        .set({ nextRunAt: new Date(Date.now() - 60_000) })
        .where(eq(proactiveSettings.ownerUserId, id)),
    );
    await sweep(id);
    expect(await items(id, "proactive.run")).toEqual([]);
    await back(id);
    const setting = await settingOf(id);
    expect(setting?.lastError).toBeNull();
    expect(setting?.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  }, 30_000);
});

describe("心跳", () => {
  const store = createHeartbeatStore(database, { queue });
  const runner = createHeartbeatRunner({
    queue,
    store,
    owner: `${prefix}-heartbeat`,
    runTurn: turn,
    mintThreadId: () => `${prefix}-${randomUUID()}`,
    actorFor: async (id) => ({ id, role: "user" }),
    channels: {
      direct: () => Promise.reject(new Error("没有话要说")),
      recordActivity: async () => {},
    },
    dailyRuns: async () => 100,
  });
  async function due(id: string) {
    await runAsTenant(id, () =>
      store.apply(id, `${id}-bot`, {
        enabled: true,
        intervalMinutes: 15,
        checklist: "看卡",
      }),
    );
    await asPlatform(() =>
      database
        .update(workItems)
        .set({ runAt: new Date(Date.now() - 1_000) })
        .where(
          and(eq(workItems.tenantId, id), eq(workItems.kind, HEARTBEAT_KIND)),
        ),
    );
  }
  const beats = (id: string) =>
    runAsTenant(id, () =>
      database
        .select({ outcome: heartbeatRuns.outcome, error: heartbeatRuns.error })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.ownerUserId, id)),
    );
  const sweep = (id: string) =>
    until(id, HEARTBEAT_KIND, () => asPlatform(() => runner.sweep()));

  test("进门以前、和做到一半停用：都写作废，不写成没事", async () => {
    for (const when of ["进门以前", "做到一半"]) {
      const id = await person();
      await due(id);
      const cut: Moment = async (user) => {
        if (user === id) await stop(id);
      };
      if (when === "进门以前") ahead = cut;
      else during = cut;
      await sweep(id);
      expect([when, await beats(id)]).toEqual([
        when,
        [{ outcome: "failed", error: VOIDED_REASON }],
      ]);
      ahead = during = async () => {};
    }
  }, 30_000);

  test("只是把员工暂停了：还是没事", async () => {
    const id = await person();
    await due(id);
    ahead = async (user) => {
      if (user === id)
        await runAsTenant(id, () =>
          createBotLifecycleStore(database).pause(id, `${id}-bot`),
        );
    };
    await sweep(id);
    expect(await beats(id)).toEqual([{ outcome: "quiet", error: null }]);
  }, 30_000);
});
