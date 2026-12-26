import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { createActivityStore } from "../src/activity/activity";
import {
  BotPausedError,
  checkRunningTurnsForTests,
  configureBotLifecycle,
  guardBotTurn,
  resetBotLifecycleForTests,
} from "../src/agents/lifecycle";
import { createApprovalQuestions } from "../src/approvals/questions";
import { createAutomationStore } from "../src/automations/store";
import { dispatchClaimedAutomations } from "../src/automations/sweep";
import { createDatabase } from "../src/db/client";
import { revokedAccess } from "../src/db/schema";
import { createDeviceQueue } from "../src/devices/queue";
import { queuedResultText } from "../src/devices/queued-results";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createRoutineStore } from "../src/routines/store";
import { dispatchClaimedRoutines } from "../src/routines/sweep";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { liftBan, recordBan } from "../src/tenant/bans";
import {
  asPlatform,
  runAsClaimedTenant,
  runAsTenant,
} from "../src/tenant/context";
import {
  ENDED_KINDS,
  ENDED_OTHERWISE,
  LEFT_ALONE,
} from "../src/tenant/void-waiting";
import { VOIDED_IN_GROUP, VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue, type WorkItem } from "../src/work/queue";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import {
  clearWaitingWork,
  readWork,
  seedWaitingWork,
  stillOpen,
  type Waiting,
} from "./support/waiting-work";

/*
 * 停用前排着队、等本人决定的活，恢复以后作废：不接着做，写明原因，本人要就重新交代（`tenant/void-waiting.ts`）。
 * 真的数据库，每一种活各一件，放在各自的表里。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const out = `void-out-${suite}`;
const bystander = `void-by-${suite}`;

const ban = (person: string, by = "admin") =>
  asPlatform(() => recordBan(database, `${person}@example.test`, by));

type Work = Awaited<ReturnType<typeof readWork>>;
const one = (
  rows: Record<string, unknown>[],
  where: Record<string, unknown>,
) => {
  const found = rows.filter((row) =>
    Object.entries(where).every(([key, value]) => row[key] === value),
  );
  expect(found).toHaveLength(1);
  return found[0] as Record<string, unknown>;
};

describe("停用一下马上恢复", () => {
  let seeded: Waiting;
  let work: Work;
  let before: Work;
  let othersBefore: Work;

  beforeAll(async () => {
    seeded = await seedWaitingWork(database, out);
    await seedWaitingWork(database, bystander);
    before = await readWork(database, out);
    othersBefore = await readWork(database, bystander);
    await ban(out);
    expect(await liftBan(database, out, "here")).toMatchObject({
      lifted: true,
    });
    work = await readWork(database, out);
  });
  afterAll(async () => {
    await clearWaitingWork(database, out);
    await clearWaitingWork(database, bystander);
  });

  test("没停用的人，手上的活一件也没动", async () => {
    expect(await readWork(database, bystander)).toEqual(othersBefore);
  });

  test("队列里的每一件都结束了，写着原因，不会再被领走", () => {
    const { id } = seeded;
    const kept = [
      id("begun"),
      id("sending"),
      id("beat"),
      id("beat-later"),
      id("task"),
      id("sent"),
      id("unsent"),
    ];
    for (const row of work.queue.filter(
      ({ key }) => !kept.includes(String(key)),
    ))
      expect(row).toMatchObject({
        finishedAt: expect.any(Date),
        claimedBy: null,
        leaseUntil: null,
        lastError: VOIDED_REASON,
      });
    expect(work.queue).toHaveLength(before.queue.length);
    // 自己约的后续，经过写在它自己这一行里。
    expect(one(work.queue, { key: id("wake") }).payload).toMatchObject({
      text: "过会儿再看",
      outcome: { status: "skipped", detail: VOIDED_REASON },
    });
    // 这一种办完了会显示「等你验收」，所以记成试完了没做成。
    expect(one(work.queue, { key: id("task") })).toMatchObject({
      finishedAt: null,
      attempts: 2,
      claimedBy: null,
      lastError: VOIDED_REASON,
    });
  });

  test("等着电脑上线的一步不发了；已经发给电脑的不动", () => {
    const { id } = seeded;
    expect(one(work.queue, { key: id("unsent") })).toMatchObject({
      finishedAt: expect.any(Date),
      // 队列靠这个词认结果：别的都算「不知道做没做」，会把这台电脑停下来。
      lastError: "failed",
      payload: { action: "files.write", voided: true },
    });
    expect(one(work.queue, { key: id("sent") })).toEqual(
      one(before.queue, { key: id("sent") }),
    );
  });

  test("等本人批准的、批准了还没做的都作废，本人说过什么留着；动过手的和办完的不动", () => {
    const { id } = seeded;
    const reason = { content: VOIDED_REASON, error: VOIDED_REASON };
    expect(one(work.approvals, { id: id("ask") })).toMatchObject({
      status: "completed",
      decision: null,
      result: reason,
      completedAt: expect.any(Date),
    });
    expect(one(work.approvals, { id: id("allowed") })).toMatchObject({
      status: "completed",
      decision: "allow_once",
      decidedAt: seeded.past,
      result: reason,
    });
    expect(one(work.approvals, { id: id("refused") })).toMatchObject({
      status: "completed",
      decision: "deny",
    });
    expect(one(work.approvals, { id: id("acp-allowed") })).toMatchObject({
      status: "completed",
      result: reason,
    });
    for (const left of ["begun", "old", "old-refused"])
      expect(one(work.approvals, { id: id(left) })).toEqual(
        one(before.approvals, { id: id(left) }),
      );
    expect(one(work.queue, { key: id("begun") })).toEqual(
      one(before.queue, { key: id("begun") }),
    );
    expect(work.signIns).toMatchObject([
      { status: "cancelled", outcome: VOIDED_REASON, continuation: null },
    ]);
    expect(work.computerWaits).toMatchObject([
      { status: "done", leaseUntil: null },
    ]);
    expect(work.proposals).toMatchObject([{ status: "discarded" }]);
  });

  test("外部员工排着的一轮不发，正在做的一轮算中断", () => {
    const { id } = seeded;
    expect(one(work.acpTurns, { turnId: id("acp-queued") }).status).toBe(
      "cancelled",
    );
    expect(one(work.acpTurns, { turnId: id("acp-running") }).status).toBe(
      "interrupted",
    );
  });

  test("目标、例行任务、自动任务、心跳、巡检里没做完的都收了尾", () => {
    const { id } = seeded;
    expect(work.goalRuns).toHaveLength(2);
    for (const run of work.goalRuns)
      expect(run).toMatchObject({
        status: "skipped",
        error: VOIDED_REASON,
        waiting: null,
        continuation: null,
      });
    // 原来那一次，加上排着还没开始、本来没有记录的那一次。
    expect(work.routineRuns).toHaveLength(2);
    for (const run of work.routineRuns)
      expect(run).toMatchObject({
        routineId: id("routine"),
        status: "skipped",
        error: VOIDED_REASON,
        finishedAt: expect.any(Date),
      });
    expect(work.automationFirings).toHaveLength(3);
    for (const firing of work.automationFirings)
      expect(firing).toMatchObject({ status: "skipped", error: VOIDED_REASON });
    expect(work.heartbeatRuns).toMatchObject([
      { outcome: "failed", error: VOIDED_REASON },
    ]);
    expect(work.checkIns).toMatchObject([
      { outcome: "failed", error: VOIDED_REASON },
    ]);
  });

  test("停用期间到点的不补：下一次在以后，设置原样，还没到点的不动", () => {
    const { id } = seeded;
    const soon = Date.now();
    const next = (row: Record<string, unknown>) => Number(row.nextRunAt);
    const routine = one(work.routines, { id: id("routine") });
    expect(next(routine)).toBeGreaterThan(soon);
    // 毫秒以下没有零头：排它的那一下按毫秒比对。
    expect(next(routine) % 1000).toBe(0);
    expect(routine).toMatchObject({ enabled: true, cron: "0 9 * * *" });
    expect(one(work.routines, { id: id("routine-later") })).toEqual(
      one(before.routines, { id: id("routine-later") }),
    );
    expect(work.automations).toEqual(before.automations);
    const trigger = one(work.automationTriggers, { id: seeded.triggerId });
    expect(trigger).toMatchObject({ enabled: true, lastError: null });
    expect(next(trigger)).toBeGreaterThan(soon);
    // 一次性的：到点没做的写明错过了，排着没做的写明作废了，还没到点的照旧。
    expect(
      one(work.automationTriggers, { id: seeded.onceMissed }),
    ).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastError: expect.stringContaining("错过了预定时间"),
    });
    expect(
      one(work.automationTriggers, { id: seeded.onceQueued }),
    ).toMatchObject({
      enabled: false,
      lastError: VOIDED_REASON,
    });
    expect(one(work.automationTriggers, { id: seeded.onceLater })).toEqual(
      one(before.automationTriggers, { id: seeded.onceLater }),
    );
    const setting = work.checkInSettings[0] as Record<string, unknown>;
    expect(setting).toMatchObject({
      enabled: true,
      lastStatus: "error",
      lastError: VOIDED_REASON,
    });
    expect(next(setting)).toBeGreaterThan(soon + 50 * 60_000);
    expect(
      Number((work.memorySources[0] as { nextSyncAt: Date }).nextSyncAt),
    ).toBeGreaterThan(soon);
    // 心跳靠这一行接着排下一次：留着，领到时只排下一次，不做事。
    expect(one(work.queue, { key: id("beat") })).toMatchObject({
      finishedAt: null,
      attempts: 1,
    });
    expect(one(work.queue, { key: id("beat-later") })).toEqual(
      one(before.queue, { key: id("beat-later") }),
    );
  });

  test("接力和流程停在做到的那一步，写明原因，可以从那一步重来", () => {
    const crew = one(work.crews, { id: seeded.crewId });
    expect(crew).toMatchObject({ status: "failed", cursor: 1 });
    const [first, second, third] = crew.steps as Record<string, unknown>[];
    expect(first).toMatchObject({ state: "done", output: "做好了" });
    expect(second).toMatchObject({ state: "failed", error: VOIDED_REASON });
    expect(second).not.toHaveProperty("approvalId");
    expect(second).not.toHaveProperty("question");
    expect(third).toMatchObject({ state: "pending" });
    const flow = one(work.crews, { id: seeded.flowRunId });
    expect(flow).toMatchObject({ status: "failed", advanceOwner: null });
    expect(flow.revision).toBe(
      Number(one(before.crews, { id: seeded.flowRunId }).revision) + 1,
    );
  });

  test("群里每位没答的员工都有一句话，不说是谁的账号停了；没给大家看的不留", () => {
    const { messageId, agentId } = seeded;
    for (const agent of [agentId, "second"])
      expect(
        one(work.groupMessages, { id: `${messageId}:${agent}` }),
      ).toMatchObject({
        status: "failed",
        text: VOIDED_IN_GROUP,
        channelId: seeded.channelId,
      });
    expect(VOIDED_IN_GROUP).not.toContain("账号");
    expect(work.groupPrivate).toEqual([]);
    expect(one(work.groupMessages, { id: messageId })).toEqual(
      one(before.groupMessages, { id: messageId }),
    );
  });

  test("收进来的不再答，没发出去的不再发，正在发的由它自己收尾", () => {
    const { id } = seeded;
    expect(work.inbox).toMatchObject([
      { state: "failed", error: VOIDED_REASON },
    ]);
    expect(one(work.outbox, { id: id("out") })).toMatchObject({
      state: "failed",
      error: VOIDED_REASON,
    });
    expect(one(work.outbox, { id: id("sending") })).toEqual(
      one(before.outbox, { id: id("sending") }),
    );
    expect(one(work.queue, { key: id("sending") })).toEqual(
      one(before.queue, { key: id("sending") }),
    );
    expect(work.prompts).toMatchObject([{ state: "done" }]);
    expect(work.bindAttempts).toMatchObject([{ status: "expired" }]);
    expect(work.pings).toMatchObject([{ offeredAt: expect.any(Date) }]);
    expect(work.phoneTasks).toMatchObject([
      { status: "failed", errorCode: "account_disabled" },
    ]);
    expect(work.wikiJobs).toMatchObject([
      { status: "incomplete", note: VOIDED_REASON, waitingForDevice: false },
    ]);
  });

  test("看板：没人跟的记成没做完，在跟的留在员工手上、不再自己催，等人领的收起来", () => {
    const { id } = seeded;
    for (const ref of ["dispatch", "acp-run", "chat-run"])
      expect(one(work.cards, { runRef: id(ref) })).toMatchObject({
        status: "failed",
        lastError: VOIDED_REASON,
        pendingApprovalId: null,
      });
    expect(one(work.cards, { runRef: id("done-run") })).toEqual(
      one(before.cards, { runRef: id("done-run") }),
    );
    for (const followed of [seeded.followed, seeded.followedWaiting])
      expect(one(work.cards, { id: followed })).toMatchObject({
        status: "running",
        lastError: VOIDED_REASON,
        pendingApprovalId: null,
        activeRunRef: null,
      });
    expect(work.taskEvents).toHaveLength(2);
    for (const line of work.taskEvents)
      expect(line).toMatchObject({
        kind: "run_failed",
        actor: "system",
        detail: { reason: "account_cut", error: VOIDED_REASON },
      });
    expect(work.boardCards).toMatchObject([
      { status: "paused", accountPausedAt: expect.any(Date) },
    ]);
  });

  test("本人在动态里、在电脑那边的对话里、再去答的时候，看到的都是作废了和怎么办", async () => {
    const { id, agentId } = seeded;
    const activity = await runAsTenant(out, () =>
      createActivityStore(database).forBot(out, agentId),
    );
    expect(one(activity.completed, { id: id("hop") })).toMatchObject({
      title: "核对发票",
      status: "stopped",
      detail: VOIDED_REASON,
    });
    expect(one(activity.completed, { id: id("wake") })).toMatchObject({
      status: "skipped",
      detail: VOIDED_REASON,
    });
    expect(activity.inProgress).toEqual([]);

    const target = { tenantId: out, deviceId: seeded.device };
    const [notice, ...more] = await createDeviceQueue(database).claimNotices(
      target,
      "teller",
    );
    expect(more).toEqual([]);
    expect(notice && queuedResultText(notice)).toBe(
      `之前排队的操作（files.write）没有执行：${VOIDED_REASON}`,
    );

    const answered = runAsTenant(out, () =>
      createApprovalQuestions(database, async () => {}).respond(
        out,
        id("question"),
        "发给客户",
      ),
    );
    await expect(answered).rejects.toThrow(VOIDED_REASON);
  });

  test("没开始的不占这个月的次数，开始过的照算", () => {
    // 派给员工的一件、外部员工排着的一轮、手机派的一件：都没开始。
    expect(before.usage).toMatchObject([{ value: 10 }]);
    expect(work.usage).toMatchObject([{ value: 7 }]);
    const { id } = seeded;
    expect(one(work.cards, { runRef: id("dispatch") }).quotaUnits).toBe(0);
    expect(one(work.cards, { runRef: id("chat-run") }).quotaUnits).toBe(1);
  });

  test("恢复过的人再点一次恢复，什么都不变，新交代的活也不动", async () => {
    const again = await readWork(database, out);
    await liftBan(database, out, "here");
    expect(await readWork(database, out)).toEqual(again);
  });
});

const people: string[] = [];
const seed = async (name: string) => {
  const person = `void-${name}-${suite}`;
  people.push(person);
  return seedWaitingWork(database, person);
};
const suspend = (person: string) =>
  suspendTenant(database, person, { id: "operator" });
const restore = (person: string) => restoreTenant(database, person);

test("重启过也一样：停用以后换了一个进程，由它恢复，恢复以后再换一个进程来领", async () => {
  const { person } = await seed("restart");
  const before = createDatabase(testDatabaseUrl(), TEST_POOL);
  await suspendTenant(before, person, { id: "operator" });
  await before.$client.close();
  const between = createDatabase(testDatabaseUrl(), TEST_POOL);
  expect(await restoreTenant(between, person)).toMatchObject({ heldBy: null });
  await between.$client.close();

  const after = createDatabase(testDatabaseUrl(), TEST_POOL);
  expect(stillOpen(await readWork(after, person))).toEqual([]);
  const queue = createWorkQueue(after);
  for (const kind of ENDED_KINDS)
    expect(
      (await queue.claim({ kind, owner: "after", leaseMs: 1000, limit: 100 }))
        .filter(({ tenantId }) => tenantId === person)
        .map(({ key }) => key)
        // 动过手的和正在发的，留给它们自己的巡查收尾。
        .filter((key) => !/^(begun|sending)-/.test(key)),
    ).toEqual([]);
  await after.$client.close();
});

test("只停用、还没恢复的时候什么都不改：历史照旧，等恢复那一刻才作废", async () => {
  const { person } = await seed("still-out");
  const before = await readWork(database, person);
  await ban(person);
  expect(await readWork(database, person)).toEqual(before);
});

test("恢复没做成，人就还停着，活也一件没动", async () => {
  const { person } = await seed("failed-lift");
  const before = await readWork(database, person);
  await ban(person);
  // 该作废的都写了，要提交的时候断了。
  const broken = new Proxy(database, {
    get: (target, name) =>
      name === "transaction"
        ? (work: (tx: unknown) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              await work(tx);
              throw new Error("断电了");
            })
        : Reflect.get(target, name, target),
  });
  await expect(liftBan(broken, person, "here")).rejects.toThrow("断电了");
  expect(await isAccessRevoked(database, person)).toBe(true);
  expect(await readWork(database, person)).toEqual(before);
});

describe("恢复的那一刻，有人正领着活", () => {
  const owner = "worker";
  const mine = (items: WorkItem[], person: string) =>
    items.filter(({ tenantId }) => tenantId === person);

  test("停用时就领在手里的：恢复以后续不了、收不了尾、也开不了工；恢复以后新交代的照做", async () => {
    configureBotLifecycle({
      database,
      accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    });
    const { person, agentId } = await seed("in-hand");
    const queue = createWorkQueue(database);
    await suspend(person);
    const held: WorkItem[] = [];
    for (const kind of ENDED_KINDS)
      held.push(
        ...mine(
          await queue.claim({ kind, owner, leaseMs: 60_000, limit: 100 }),
          person,
        ),
      );
    // 等到以后才做的那一件没到点，没人领得到。
    expect(held.length).toBeGreaterThan(ENDED_KINDS.length - 2);
    await restore(person);

    const start = (item: WorkItem) =>
      runAsClaimedTenant(item, person, () =>
        guardBotTurn({ ownerUserId: person, agentId }),
      );
    for (const item of held) {
      const { kind, key } = item;
      if (/^(begun|sending)-/.test(key)) continue;
      expect(await queue.renew({ kind, key, owner, leaseMs: 1000 })).toBe(
        false,
      );
      expect(await queue.finish({ kind, key, owner })).toBe(false);
      expect(
        await queue.release({ kind, key, owner, delayMs: 0, reason: "再试" }),
      ).toBe(false);
      await expect(start(item)).rejects.toThrow(BotPausedError);
    }
    expect(stillOpen(await readWork(database, person))).toEqual([]);

    await Bun.sleep(5);
    await runAsTenant(person, () =>
      queue.offer({
        kind: "channel.dispatch",
        key: `again-${person}`,
        payload: { ownerUserId: person },
      }),
    );
    const again = mine(
      await queue.claim({
        kind: "channel.dispatch",
        owner,
        leaseMs: 60_000,
        limit: 100,
      }),
      person,
    );
    expect(again.map(({ key }) => key)).toEqual([`again-${person}`]);
    expect(await start(again[0] as WorkItem)).toMatchObject({ ran: true });
  });

  test("四个进程一边抢、一边停用又恢复：旧的活没有一件在恢复以后开工", async () => {
    configureBotLifecycle({
      database,
      accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    });
    for (let round = 0; round < 6; round += 1) {
      const { person, agentId } = await seed(`race-${round}`);
      await suspend(person);
      let over = false;
      const started: string[] = [];
      const workers = Array.from({ length: 4 }, async (_, index) => {
        const queue = createWorkQueue(database);
        const me = `${owner}-${index}`;
        while (!over)
          for (const kind of ENDED_KINDS)
            for (const item of mine(
              await queue.claim({
                kind,
                owner: me,
                leaseMs: 60_000,
                limit: 2,
                maxAttempts: 50,
              }),
              person,
            )) {
              await runAsClaimedTenant(item, person, () =>
                guardBotTurn({ ownerUserId: person, agentId }),
              ).then(
                () => started.push(`${item.kind} ${item.key}`),
                () => undefined,
              );
              // 没开工的放回去，一会儿再抢。
              await queue.release({
                kind: item.kind,
                key: item.key,
                owner: me,
                delayMs: 0,
              });
            }
      });
      await Bun.sleep(10 + round * 7);
      await restore(person);
      await Bun.sleep(120);
      over = true;
      await Promise.all(workers);
      expect(started).toEqual([]);
      expect(stillOpen(await readWork(database, person))).toEqual([]);
    }
  }, 60_000);

  test("例行任务：开了记录、还没派出去的一刻恢复了，不派，记录写明作废", async () => {
    const { person, id } = await seed("routine-gap");
    const queue = createWorkQueue(database);
    const store = createRoutineStore(database);
    await ban(person);
    const dispatched: string[] = [];
    const run = (when: "before" | "after") =>
      asPlatform(() =>
        dispatchClaimedRoutines({
          queue,
          owner,
          limit: 100,
          dispatch: async (runId) => void dispatched.push(runId),
          accessLost: (userId, since) => accessLost(database, userId, since),
          routineStore: {
            ...store,
            insertRun: async (routineId) => {
              if (when === "before") await restore(person);
              const made = await store.insertRun(routineId);
              if (when === "after") await restore(person);
              return made;
            },
          },
        }),
      );
    const report = await run("before");
    expect(report.fired).not.toContain(id("routine"));
    expect(dispatched).toEqual([]);

    // 再来一次，这回恢复发生在记录写好以后。
    await runAsTenant(person, () =>
      queue.offer({
        kind: "routine.fire",
        key: id("fire-again"),
        payload: {
          routineId: id("routine"),
          scheduledFor: new Date().toISOString(),
        },
      }),
    );
    await ban(person);
    await run("after");
    expect(dispatched).toEqual([]);
    const { routineRuns } = await readWork(database, person);
    expect(routineRuns.length).toBeGreaterThan(2);
    for (const each of routineRuns)
      expect(each).toMatchObject({ status: "skipped", error: VOIDED_REASON });
  });

  test("自动任务：已经开始记账、还没开工的一刻恢复了，执行的那一步问得到不能做", async () => {
    const { person, automationId } = await seed("automation-gap");
    const queue = createWorkQueue(database);
    const store = createAutomationStore(database);
    await ban(person);
    const lost: boolean[] = [];
    await asPlatform(() =>
      dispatchClaimedAutomations({
        queue,
        owner,
        limit: 100,
        store: {
          ...store,
          beginFiring: async (input) => {
            if (input.automationId === automationId) await restore(person);
            return store.beginFiring(input);
          },
        },
        executors: {
          waker: async (firing) => {
            if (firing.automation.id === automationId)
              lost.push(await accessLost(database, person));
          },
        },
      } as Parameters<typeof dispatchClaimedAutomations>[0]),
    );
    expect(lost.length).toBeGreaterThan(0);
    expect(lost).not.toContain(false);
  });

  test("正在跑的一轮跨过停用又恢复：停下；恢复以后开的一轮和别人的照跑", async () => {
    configureBotLifecycle({
      database,
      accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    });
    const { person, agentId } = await seed("running");
    const other = await seed("running-other");
    const turn = (who: string, agent: string) =>
      runAsTenant(who, () =>
        guardBotTurn({ ownerUserId: who, agentId: agent }),
      );
    const old = await turn(person, agentId);
    const theirs = await turn(other.person, other.agentId);
    await Bun.sleep(5);
    await suspend(person);
    await restore(person);
    await Bun.sleep(5);
    const fresh = await turn(person, agentId);
    await checkRunningTurnsForTests();
    expect(old.aborted).toBe(true);
    expect(fresh.aborted).toBe(false);
    expect(theirs.aborted).toBe(false);
  });
});

test("每一种排队的活都说好了恢复时怎么办，新加的一种漏不掉", async () => {
  const kinds = new Set<string>();
  const root = `${import.meta.dir}/../src`;
  for await (const path of new Bun.Glob("**/*.ts").scan(root)) {
    const text = await Bun.file(`${root}/${path}`).text();
    for (const [, name] of text.matchAll(
      /_KIND(?:: [^=\n]+)? =\s*"([a-z]+(?:\.[a-z-]+)+)"/g,
    ))
      kinds.add(name as string);
    for (const [, name] of text.matchAll(
      /(?:offer|values)\(\{\s*kind: "([a-z]+\.[a-z-]+)"/g,
    ))
      kinds.add(name as string);
  }
  const settled = [...ENDED_KINDS, ...ENDED_OTHERWISE, ...LEFT_ALONE];
  expect(settled).toHaveLength(new Set(settled).size);
  expect([...kinds].filter((kind) => !settled.includes(kind as never))).toEqual(
    [],
  );
  // 找得到的确实是这些：换了写法找不到了，上面那句就什么也没查。
  expect(kinds.size).toBeGreaterThan(12);
});

afterAll(async () => {
  resetBotLifecycleForTests();
  for (const person of people) await clearWaitingWork(database, person);
  await asPlatform(() =>
    database.delete(revokedAccess).where(
      inArray(
        revokedAccess.email,
        [out, ...people].map((person) => `${person}@example.test`),
      ),
    ),
  );
});
