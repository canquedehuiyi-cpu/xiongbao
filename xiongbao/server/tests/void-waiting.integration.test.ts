import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { HANDLED_BY_PERSON } from "@xiongbao/shared/approval-outcomes";
import { eq, inArray, sql } from "drizzle-orm";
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
import {
  acpTurns,
  channelMemberships,
  channels,
  groupBotThreads,
  groupMessages,
  responsibilities,
  responsibilityRuns,
  revokedAccess,
  teamBotConsents,
  workItems,
} from "../src/db/schema";
import { TEAM_TENANT } from "../src/db/schema/tenant";
import { createDeviceQueue } from "../src/devices/queue";
import { queuedResultText } from "../src/devices/queued-results";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createResponsibilityStore } from "../src/responsibilities/store";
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
import {
  VOIDED_IN_GROUP,
  VOIDED_REASON,
  VOIDED_STEP,
} from "../src/tenant/voided";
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
const KINDS = Object.keys(ENDED_KINDS) as (keyof typeof ENDED_KINDS)[];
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
      ({ key }) =>
        !kept.includes(String(key)) && !String(key).startsWith("spent-"),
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

  test("早就试完了没做成的一件也不动：原来的原因和时间就是历史", () => {
    const spent = (from: Work) =>
      from.queue.filter(({ key }) => String(key).startsWith("spent-"));
    expect(spent(work)).toHaveLength(KINDS.length + 1);
    expect(spent(work)).toEqual(spent(before));
    // 早就没做成的一轮群聊，也不在群里再补一句。
    expect(
      work.groupMessages.filter(({ id }) => String(id).startsWith("spent-")),
    ).toEqual([]);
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
    // 结果留着，但也办完了，不会一直显示员工还在做。
    for (const [name, result] of [
      ["handled", { content: "本人自己做了" }],
      // 本人自己做成了的，不说成作废、请重新交代。
      ["handled-just-now", { content: HANDLED_BY_PERSON }],
      ["not-let-through", { content: "没有放行", error: "没有放行" }],
    ] as const)
      expect(one(work.approvals, { id: id(name) })).toMatchObject({
        status: "completed",
        result,
        completedAt: expect.any(Date),
      });
    expect(one(work.approvals, { id: id("acp-allowed") })).toMatchObject({
      status: "completed",
      result: reason,
    });
    for (const left of ["begun", "old", "old-refused"])
      expect(one(work.approvals, { id: id(left) })).toEqual(
        one(before.approvals, { id: id(left) }),
      );
    // 恢复了才说得出口，所以马上轮到它。
    expect(one(work.queue, { key: id("begun") })).toEqual({
      ...one(before.queue, { key: id("begun") }),
      runAt: expect.any(Date),
    });
    expect(work.signIns).toMatchObject([
      { status: "cancelled", outcome: VOIDED_REASON, continuation: null },
    ]);
    expect(work.computerWaits).toMatchObject([
      { status: "done", leaseUntil: null },
    ]);
    // 作废的提案看得到原因；做过的几步留着。
    const why = { step: "作废", outcome: "failed", message: VOIDED_REASON };
    expect(work.proposals.map(({ status }) => status)).toEqual([
      "discarded",
      "discarded",
      "discarded",
    ]);
    expect(work.proposals.map(({ result }) => result)).toContainEqual([why]);
    for (const step of ["写说明", "建员工"])
      expect(work.proposals.map(({ result }) => result)).toContainEqual([
        { step, outcome: "done" },
        why,
      ]);
    // 对话列表里那句「在等你批准」不再叫人去批。
    expect(work.channels).toMatchObject([{ lastMessage: VOIDED_REASON }]);
  });

  test("外部员工排着的一轮不发，正在做的一轮算中断，群里各有一句话", () => {
    const { id } = seeded;
    for (const turn of ["acp-queued", "acp-running"])
      expect(
        one(work.groupMessages, { id: `${id(turn)}:voided` }),
      ).toMatchObject({
        channelId: seeded.channelId,
        agentId: seeded.agentId,
        threadId: seeded.threadId,
        status: "failed",
        text: VOIDED_IN_GROUP,
      });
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
    // 本地学习每天一次，花的也是本人的额度。
    expect(
      Number((work.learning[0] as { nextRunAt: Date }).nextRunAt),
    ).toBeGreaterThan(soon + 23 * 60 * 60_000);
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
    // 员工在群里交给另一位员工的那一件，也有一句。
    expect(
      one(work.groupMessages, { id: `${seeded.id("reply")}>third:third` }),
    ).toMatchObject({ status: "failed", text: VOIDED_IN_GROUP });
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
    // 回「1」还认得出是在答哪一条，才说得出它作废了；拿着一句旧话等着选员工的收掉。
    expect(one(work.prompts, { kind: "approval" }).state).toBe("open");
    expect(one(work.prompts, { kind: "pick_agent" }).state).toBe("done");
    expect(work.bindAttempts).toMatchObject([{ status: "expired" }]);
    // 写好没发的通知，和还没轮到通知的一件：都不再发给本人，事情还在列表里。
    expect(work.pings).toHaveLength(2);
    for (const ping of work.pings)
      expect(ping).toMatchObject({ offeredAt: expect.any(Date) });
    expect(work.suggestions).toMatchObject([
      { status: "open", pingId: expect.any(String), deliveredAt: null },
    ]);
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
    for (const followed of [
      seeded.followed,
      seeded.followedWaiting,
      String(one(before.cards, { runRef: id("followed-queued") }).id),
    ])
      expect(one(work.cards, { id: followed })).toMatchObject({
        status: "running",
        lastError: VOIDED_REASON,
        pendingApprovalId: null,
        activeRunRef: null,
      });
    expect(work.taskEvents).toHaveLength(3);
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
      `之前排队的操作（files.write）没有执行：${VOIDED_STEP}`,
    );

    const answered = runAsTenant(out, () =>
      createApprovalQuestions(database, async () => {}).respond(
        out,
        id("question"),
        "发给客户",
      ),
    );
    await expect(answered).rejects.toThrow(VOIDED_STEP);
  });

  test("没开始的不占这个月的次数，开始过的照算", () => {
    // 派给员工的一件、外部员工排着的一轮、手机派的一件：都没开始。
    expect(before.usage).toMatchObject([{ value: 10 }]);
    expect(work.usage).toMatchObject([{ value: 7 }]);
    const { id } = seeded;
    expect(one(work.cards, { runRef: id("dispatch") }).quotaUnits).toBe(0);
    expect(one(work.cards, { runRef: id("chat-run") }).quotaUnits).toBe(1);
    // 在跟的卡还开着，接着做它不再另算一次，所以不退。
    expect(one(work.cards, { runRef: id("followed-queued") }).quotaUnits).toBe(
      1,
    );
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
  for (const kind of KINDS)
    expect(
      (
        await queue.claim({
          kind,
          owner: "after",
          leaseMs: 1000,
          limit: 100,
          maxAttempts: ENDED_KINDS[kind],
        })
      )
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

test("同事在公用的群里问了停用的人雇的外部员工：群里说得出这一轮没接着做，不说是谁停用了", async () => {
  const { person, agentId, device } = await seed("hirer");
  const { person: colleague } = await seed("colleague");
  const channelId = `team-${suite}`;
  const threadId = `team-thread-${suite}`;
  await asPlatform(async () => {
    await database.insert(channels).values({
      id: channelId,
      tenantId: TEAM_TENANT,
      name: "大家的群",
      description: "",
    });
    await database
      .insert(channelMemberships)
      .values({ channelId, userId: colleague, tenantId: TEAM_TENANT });
  });
  try {
    await runAsTenant(colleague, () =>
      database.insert(groupBotThreads).values({
        ownerUserId: colleague,
        channelId,
        agentId,
        threadId,
      }),
    );
    // 排在雇它的人名下，等他的电脑上线。
    await runAsTenant(person, () =>
      database.insert(acpTurns).values({
        agentId,
        threadId,
        deviceId: device,
        turnId: `asked-${suite}`,
        status: "queued",
        prompt: { content: [] },
      } as never),
    );
    const theirs = await readWork(database, colleague);
    await suspend(person);
    await restore(person);
    const said = await asPlatform(() =>
      database
        .select()
        .from(groupMessages)
        .where(eq(groupMessages.channelId, channelId)),
    );
    expect(said).toMatchObject([
      {
        tenantId: TEAM_TENANT,
        ownerUserId: colleague,
        agentId,
        threadId,
        status: "failed",
        text: VOIDED_IN_GROUP,
      },
    ]);
    const { groupMessages: now, ...rest } = await readWork(database, colleague);
    const { groupMessages: then, ...untouched } = theirs;
    expect(rest).toEqual(untouched);
    expect(now).toHaveLength(then.length + 1);
  } finally {
    await asPlatform(() =>
      database.delete(channels).where(eq(channels.id, channelId)),
    );
  }
});

test("「允许一次」没用掉的作废，「总是允许」留着", async () => {
  const { person, agentId } = await seed("consent");
  const consents = () =>
    runAsTenant(person, () =>
      database
        .select({ decision: teamBotConsents.decision })
        .from(teamBotConsents)
        .where(eq(teamBotConsents.userId, person)),
    );
  await runAsTenant(person, () =>
    database.insert(teamBotConsents).values([
      { userId: person, agentId, serverId: "mail", decision: "once" },
      { userId: person, agentId, serverId: "drive", decision: "always" },
    ]),
  );
  await suspend(person);
  expect(await consents()).toHaveLength(2);
  await restore(person);
  expect(await consents()).toEqual([{ decision: "always" }]);
});

test("服务器和数据库的钟差一小时：恢复以后新交代的照做，停用前的照样算停用前的", async () => {
  const real = Date.now;
  for (const off of [60, -60]) {
    const { person } = await seed(`clock-${off}`);
    const moment = async () => {
      const [row] = (await asPlatform(() =>
        database.execute(
          sql`select extract(epoch from clock_timestamp()) * 1000 as "at"`,
        ),
      )) as unknown as { at: number }[];
      return Number(row?.at);
    };
    const before = await moment();
    await suspend(person);
    Date.now = () => real() + off * 60_000;
    try {
      await restore(person);
    } finally {
      Date.now = real;
    }
    await Bun.sleep(2);
    expect(await accessLost(database, person, before)).toBe(true);
    expect(await accessLost(database, person, await moment())).toBe(false);
  }
});

test("做完的活过后才问停用过没有：只看做完以前的，停用过几次都分得清", async () => {
  const { person } = await seed("until");
  /** 停用以前收下、以前做完的，中间停用过的，恢复以后才收下的，各是什么时候。 */
  const moments: number[] = [];
  const moment = async () => {
    await Bun.sleep(2);
    moments.push(Date.now());
    await Bun.sleep(2);
  };
  const lost = () =>
    Promise.all(
      moments.flatMap((from, n) =>
        moments
          .slice(n)
          .map((until) => accessLost(database, person, from, until)),
      ),
    );
  await moment();
  await suspend(person);
  expect(await lost()).toEqual([false]);
  await moment();
  // 停着的时候才做完的，哪怕已经恢复了，也算停用过。
  expect(await lost()).toEqual([false, true, true]);
  await restore(person);
  expect(await lost()).toEqual([false, true, true]);
  await moment();
  await suspend(person);
  // 又停用了一次：第一次停用以前做完的，和第一次恢复以后收下、这次停用以前做完的，都算数。
  expect(await lost()).toEqual([false, true, true, true, true, false]);
  await restore(person);
  expect(await lost()).toEqual([false, true, true, true, true, false]);
  // 不说到什么时候为止的，照旧问到现在。
  expect(await accessLost(database, person, moments[2])).toBe(true);
});

/** 等到有人在等别人手里的行。 */
const somebodyWaits = async () => {
  const watch = createDatabase(testDatabaseUrl(), TEST_POOL);
  for (let stuck = false, tries = 0; !stuck && tries < 200; tries += 1) {
    await Bun.sleep(10);
    stuck =
      (
        await asPlatform(() =>
          watch.execute(
            sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          ),
        )
      ).length > 0;
  }
  await watch.$client.close();
};

test("一个人有好几个目标：收事和恢复按同一个先后拿它们，不会互相等住", async () => {
  const { person, agentId, channelId } = await seed("goal-order");
  const store = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: "t" }),
  });
  const [low, high] = ["a", "z"].map((at) => `${at}-${person}`) as [
    string,
    string,
  ];
  // 后面的那个先写下来：不说先后的话，数据库就先拿它。
  for (const goalId of [high, low]) {
    const { id: made } = await runAsTenant(person, () =>
      store.create(person, {
        agentId,
        channelId,
        title: "盯着仓库",
        instruction: "看一眼",
        successCriteria: "看过",
        subscriptions: [{ source: "github", eventType: "*" }],
      }),
    );
    await runAsTenant(person, () =>
      database
        .update(responsibilities)
        .set({ id: goalId })
        .where(eq(responsibilities.id, made)),
    );
  }
  const holding = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const taking = runAsTenant(person, () =>
    database.transaction(async (tx) => {
      const take = (goalId: string) =>
        tx
          .select({ id: responsibilities.id })
          .from(responsibilities)
          .where(eq(responsibilities.id, goalId))
          .for("update");
      await take(low);
      holding.resolve();
      await waiting.promise;
      await take(high);
    }),
  );
  await holding.promise;
  const told = runAsTenant(person, () =>
    store.ingestEvent({
      ownerUserId: person,
      source: "github",
      externalId: randomUUID(),
      type: "issues.edited",
      subject: "issue-1",
      payload: {},
    }),
  );
  await somebodyWaits();
  waiting.resolve();
  const settled = await Promise.allSettled([taking, told]);
  expect(settled.map(({ status }) => status)).toEqual([
    "fulfilled",
    "fulfilled",
  ]);
});

test("目标正收着一件新的事、要并进排着的那一次：恢复等它写完，两边都不出错", async () => {
  const { person, id } = await seed("goal-lock");
  const goalId = id("goal");
  const runId = id("goal-queued");
  await suspend(person);
  const holding = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  // 收一件事（`ingestEvent`）时拿行的先后：目标，那一次，再是队列里的那一件。
  const folding = runAsTenant(person, () =>
    database.transaction(async (tx) => {
      await tx
        .select()
        .from(responsibilities)
        .where(eq(responsibilities.id, goalId))
        .for("update");
      await tx
        .select()
        .from(responsibilityRuns)
        .where(eq(responsibilityRuns.id, runId))
        .for("update");
      holding.resolve();
      await waiting.promise;
      await tx
        .update(workItems)
        .set({ payload: { runId, folded: true } })
        .where(eq(workItems.key, runId));
    }),
  );
  await holding.promise;
  const restoring = restore(person);
  await somebodyWaits();
  waiting.resolve();
  const settled = await Promise.allSettled([folding, restoring]);
  expect(settled.map(({ status }) => status)).toEqual([
    "fulfilled",
    "fulfilled",
  ]);
  expect(stillOpen(await readWork(database, person))).toEqual([]);
});

test("停用着的人，外面还不停地有事送给他的目标：恢复和收事都不出错", async () => {
  const { person, agentId, channelId } = await seed("goal-busy");
  const store = createResponsibilityStore(database, {
    resolveTarget: async () => ({ threadId: "t" }),
  });
  const goal = await runAsTenant(person, () =>
    store.create(person, {
      agentId,
      channelId,
      title: "盯着仓库",
      instruction: "看一眼",
      successCriteria: "看过",
      subscriptions: [{ source: "github", eventType: "*" }],
    }),
  );
  const send = () =>
    runAsTenant(person, () =>
      store.ingestEvent({
        ownerUserId: person,
        source: "github",
        externalId: randomUUID(),
        type: "issues.edited",
        subject: "issue-1",
        payload: {},
      }),
    );
  await send();
  let over = false;
  const refused: unknown[] = [];
  const senders = Array.from({ length: 2 }, async () => {
    while (!over) await send().catch((error) => void refused.push(error));
  });
  for (let round = 0; round < 8; round += 1) {
    await suspend(person);
    await restore(person);
  }
  over = true;
  await Promise.all(senders);
  expect(refused).toEqual([]);
  expect(goal.status).toBe("active");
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
    for (const kind of KINDS)
      held.push(
        ...mine(
          await queue.claim({
            kind,
            owner,
            leaseMs: 60_000,
            limit: 100,
            maxAttempts: ENDED_KINDS[kind],
          }),
          person,
        ),
      );
    // 等到以后才做的那一件没到点，没人领得到。
    expect(held.length).toBeGreaterThan(KINDS.length - 2);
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
        maxAttempts: ENDED_KINDS["channel.dispatch"],
      }),
      person,
    );
    expect(again.map(({ key }) => key)).toEqual([`again-${person}`]);
    expect(await start(again[0] as WorkItem)).toMatchObject({ ran: true });
  });

  test("领到手、还没开记录的一刻恢复了：两种到点的活都不做，历史里各有一条写着作废", async () => {
    const { person, automationId } = await seed("claimed-gap");
    const real = createWorkQueue(database);
    await ban(person);
    const before = await readWork(database, person);
    // 领活和确认还是自己的之间，正好恢复：两边都领到手才恢复，恢复好了才去确认。
    const claimed = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const restored = Promise.all(claimed.map(({ promise }) => promise)).then(
      () => restore(person),
    );
    const handedOut = (which: number) => ({
      ...real,
      claim: async (input: Parameters<typeof real.claim>[0]) => {
        const items = await real.claim(input);
        expect(mine(items, person).length).toBeGreaterThan(0);
        claimed[which]?.resolve();
        return items;
      },
      renew: async (input: Parameters<typeof real.renew>[0]) => {
        await restored;
        return real.renew(input);
      },
    });
    const started: string[] = [];
    await asPlatform(() =>
      Promise.all([
        dispatchClaimedRoutines({
          queue: handedOut(0),
          owner,
          limit: 100,
          dispatch: async (runId) => void started.push(runId),
          accessLost: (userId, since) => accessLost(database, userId, since),
          routineStore: createRoutineStore(database),
        }),
        dispatchClaimedAutomations({
          queue: handedOut(1),
          owner,
          limit: 100,
          store: createAutomationStore(database),
          executors: { waker: async () => void started.push(automationId) },
        } as unknown as Parameters<typeof dispatchClaimedAutomations>[0]),
      ]),
    );
    expect(started).toEqual([]);
    const after = await readWork(database, person);
    const fresh = (table: "routineRuns" | "automationFirings") =>
      after[table].filter(
        (row) => !before[table].some((old) => old.id === row.id),
      );
    // 排着的是一次例行任务、两次自动任务（一次到点的，一次只做一回的）。
    const wrote = {
      例行任务: fresh("routineRuns").map(({ status, error }) => [
        status,
        error,
      ]),
      自动任务: fresh("automationFirings").map(({ status, error }) => [
        status,
        error,
      ]),
    };
    expect(wrote).toEqual({
      例行任务: [["skipped", VOIDED_REASON]],
      自动任务: [
        ["skipped", VOIDED_REASON],
        ["skipped", VOIDED_REASON],
      ],
    });
  });

  test("派发失败又放回去的例行任务，恢复时把开着的那条写成作废，不另添一条", async () => {
    const { person, id } = await seed("released");
    const before = await readWork(database, person);
    const queue = createWorkQueue(database);
    await asPlatform(() =>
      dispatchClaimedRoutines({
        queue,
        owner,
        limit: 100,
        dispatch: async () => {
          throw new Error("服务器没接住");
        },
        accessLost: (userId, since) => accessLost(database, userId, since),
        routineStore: createRoutineStore(database),
      }),
    );
    await ban(person);
    await restore(person);
    const { routineRuns } = await readWork(database, person);
    expect(
      routineRuns
        .filter((row) => !before.routineRuns.some((old) => old.id === row.id))
        .map(({ routineId, status, error }) => [routineId, status, error]),
    ).toEqual([[id("routine"), "skipped", VOIDED_REASON]]);
  });

  test("例行任务：确认还是自己的以后、写记录以前恢复了，历史里只有一条", async () => {
    const { person } = await seed("one-line");
    const before = await readWork(database, person);
    const store = createRoutineStore(database);
    await ban(person);
    await asPlatform(() =>
      dispatchClaimedRoutines({
        queue: createWorkQueue(database),
        owner,
        limit: 100,
        dispatch: async () => {
          throw new Error("不该派出去");
        },
        accessLost: (userId, since) => accessLost(database, userId, since),
        routineStore: {
          ...store,
          insertRun: async (...input: Parameters<typeof store.insertRun>) => {
            await restore(person);
            return store.insertRun(...input);
          },
        },
      }),
    );
    const { routineRuns } = await readWork(database, person);
    expect(
      routineRuns
        .filter((row) => !before.routineRuns.some((old) => old.id === row.id))
        .map(({ status, error }) => [status, error]),
    ).toEqual([["skipped", VOIDED_REASON]]);
  });

  test("例行任务：停用期间被领走的，记一条就结束，不会过一分钟再记一条", async () => {
    const { person, id } = await seed("out-twice");
    const before = await readWork(database, person);
    await ban(person);
    const pass = () =>
      asPlatform(() =>
        dispatchClaimedRoutines({
          queue: createWorkQueue(database),
          owner,
          limit: 100,
          leaseMs: 1,
          dispatch: async () => {
            throw new Error("不该派出去");
          },
          accessLost: (userId, since) => accessLost(database, userId, since),
          routineStore: createRoutineStore(database),
        }),
      );
    await pass();
    await Bun.sleep(20);
    await pass();
    await restore(person);
    const { routineRuns, queue } = await readWork(database, person);
    expect(
      routineRuns
        .filter((row) => !before.routineRuns.some((old) => old.id === row.id))
        .map(({ status, error }) => [status, error]),
    ).toEqual([["skipped", VOIDED_REASON]]);
    expect(one(queue, { kind: "routine.fire", key: id("fire") })).toMatchObject(
      {
        finishedAt: expect.any(Date),
        lastError: VOIDED_REASON,
      },
    );
  });

  test("例行任务：停用把它关了，停用期间被领走的照样记一条已作废", async () => {
    const { person, id } = await seed("switched-off");
    const before = await readWork(database, person);
    await suspend(person);
    await asPlatform(() =>
      dispatchClaimedRoutines({
        queue: createWorkQueue(database),
        owner,
        limit: 100,
        dispatch: async () => {
          throw new Error("不该派出去");
        },
        accessLost: (userId, since) => accessLost(database, userId, since),
        routineStore: createRoutineStore(database),
      }),
    );
    await restore(person);
    const { routineRuns, queue } = await readWork(database, person);
    expect(
      routineRuns
        .filter((row) => !before.routineRuns.some((old) => old.id === row.id))
        .map(({ status, error }) => [status, error]),
    ).toEqual([["skipped", VOIDED_REASON]]);
    expect(one(queue, { kind: "routine.fire", key: id("fire") })).toMatchObject(
      {
        finishedAt: expect.any(Date),
        lastError: VOIDED_REASON,
      },
    );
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
          for (const kind of KINDS)
            for (const item of mine(
              await queue.claim({
                kind,
                owner: me,
                leaseMs: 60_000,
                limit: 2,
                maxAttempts: ENDED_KINDS[kind],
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
                uncounted: true,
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
            const begun = await store.beginFiring(input);
            if (input.automationId === automationId) await restore(person);
            return begun;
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
  const settled = [...KINDS, ...ENDED_OTHERWISE, ...LEFT_ALONE];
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
