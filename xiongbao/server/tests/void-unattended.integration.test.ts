import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte } from "drizzle-orm";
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
import { createTaskProjector } from "../src/tasks/projector";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { cardOfTurn } from "../src/tenant/void-records";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "../src/tenant/voided";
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
/** 这一轮进门以前，和开始以后、回答以前，要发生的事。 */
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
  /** 群里交代的一件，排在外部员工的电脑前。 */
  async function asked(id: string) {
    const turnId = randomUUID();
    await runAsTenant(id, async () => {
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
    during = async () => {
      await stop(id);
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
    during = async () => {
      await stop(id);
    };
    await sweep(id);
    await back(id);
    const runs = await runAsTenant(id, () => store.runs(setting));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ outcome: "failed", error: VOIDED_REASON });
    expect(await settingOf(id)).toMatchObject({ lastError: VOIDED_REASON });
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
      const cut = async () => {
        await stop(id);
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
    ahead = async () => {
      await runAsTenant(id, () =>
        createBotLifecycleStore(database).pause(id, `${id}-bot`),
      );
    };
    await sweep(id);
    expect(await beats(id)).toEqual([{ outcome: "quiet", error: null }]);
  }, 30_000);
});
