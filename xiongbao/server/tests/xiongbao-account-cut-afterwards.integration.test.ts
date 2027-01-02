/**
 * 熊宝账号断开、停用以后，本人事后看得到的：到了点没做的留得下记录和原因，动作做没做说得清楚，恢复以后不重做，也不会
 * 从此不再来。
 *
 * 真的：数据库、熊宝账号服务、审批、问题、队列、自动任务的巡查、长期目标的循环、心跳、对话运行器。假的：模型、AIGC。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Observable, of } from "rxjs";
import { ATTEMPTS } from "../src/approvals/lines";
import { createPersonResponseTick } from "../src/approvals/person-response-sweep";
import { reopenStoppedAnswer } from "../src/approvals/reopen";
import { createAutomationStore } from "../src/automations/store";
import {
  dispatchClaimedAutomations,
  offerDueAutomations,
} from "../src/automations/sweep";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { createDatabase } from "../src/db/client";
import {
  automationFirings,
  automations,
  automationTriggers,
  computerWaits,
  heartbeatRuns,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createHeartbeatRunner } from "../src/heartbeat/runner";
import { HEARTBEAT_KIND, heartbeatKey } from "../src/heartbeat/schedule";
import { createHeartbeatStore } from "../src/heartbeat/store";
import { configureConsentGate } from "../src/legal/gate";
import { PHONE_TASK_KIND } from "../src/phone-tasks/runner";
import { PHONE_TASK_RUNS } from "../src/phone-tasks/store";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createTurnRunner } from "../src/routines/run-turn";
import { PROACTIVE_TASK_KIND, TASK_RUNS } from "../src/tasks/state";
import { isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { DEFAULT_MAX_ATTEMPTS } from "../src/work/queue";
import {
  ACTION_CUT_REASONS,
  createSignInOfWork,
  WORK_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { ONCE_CUT_REASON } from "../src/xiongbao-account/unfired";
import {
  board,
  database,
  goals,
  person,
  questions,
  queue,
  setUp,
  tearDown,
} from "./support/account-cut-world";
import { testDatabaseUrl } from "./support/database";
import { untilBlockedBy } from "./support/locks";

/** 另一个服务进程的连接：真的两笔事务同时开着。 */
const elsewhere = createDatabase(testDatabaseUrl(), { max: 1 });
beforeAll(() => setUp());
afterAll(async () => {
  await elsewhere.$client.end({ timeout: 5 });
  await tearDown();
});

const signInOf = createSignInOfWork({ database, abortRun: async () => {} });

test.each([
  { how: "只断开熊宝账号", accountOnly: false },
  { how: "只留熊宝账号登录，账号停用", accountOnly: true },
])(
  "$how ：到了点还没开工的一次性自动任务和例行任务，记下没做和原因，恢复以后不补做",
  async ({ accountOnly }) => {
    setUp(accountOnly);
    try {
      const w = await person({ bound: true });
      const signedInWith = accountOnly ? "own" : "xiongbao";
      const store = createAutomationStore(database);
      const at = new Date(Date.now() - 1_000);
      const { automation, trigger } = await runAsTenant(w.id, async () => {
        const [made] = await database
          .insert(automations)
          .values({
            tenantId: w.id,
            name: "发报价",
            target: {
              kind: "waker",
              agentId: w.bot,
              instruction: "发报价",
            } as never,
            enabled: true,
            signedInWith,
          })
          .returning({ id: automations.id });
        const automation = made?.id ?? "";
        const [once] = await database
          .insert(automationTriggers)
          .values({
            tenantId: w.id,
            automationId: automation,
            config: { kind: "once", at: at.toISOString() } as never,
            enabled: true,
            nextRunAt: at,
          })
          .returning({ id: automationTriggers.id });
        await database.insert(routines).values({
          id: `${w.id}-routine`,
          ownerUserId: w.id,
          agentId: w.bot,
          channelId: w.channel,
          instruction: "发日报",
          cron: "0 9 * * *",
          nextRunAt: new Date(Date.now() + 86_400_000),
          signedInWith,
        });
        await queue.offer({
          kind: "routine.fire",
          key: `${w.id}-routine:now`,
          payload: { routineId: `${w.id}-routine` },
        });
        return { automation, trigger: once?.id ?? "" };
      });
      let ran = 0;
      const sweep = {
        store,
        queue,
        owner: `afterwards-${w.id}`,
        executors: {
          waker: async () => {
            ran += 1;
          },
        },
      } as unknown as Parameters<typeof offerDueAutomations>[0] &
        Parameters<typeof dispatchClaimedAutomations>[0];
      // 真的巡查把它排进队里，这时定时器已经用掉了。
      const { offered } = await asPlatform(() => offerDueAutomations(sweep));
      expect(offered).toContain(automation);
      await w.cut();
      await w.uncut();
      await w.own(() => store.setEnabled(automation, true));
      await asPlatform(() => offerDueAutomations(sweep));
      await asPlatform(() => dispatchClaimedAutomations(sweep));
      expect(ran).toBe(0);
      const left = await runAsTenant(w.id, async () => ({
        firings: await database
          .select({
            status: automationFirings.status,
            why: automationFirings.error,
          })
          .from(automationFirings)
          .where(eq(automationFirings.automationId, automation)),
        trigger: await database
          .select({ why: automationTriggers.lastError })
          .from(automationTriggers)
          .where(eq(automationTriggers.id, trigger)),
        runs: await database
          .select({ status: routineRuns.status, why: routineRuns.error })
          .from(routineRuns)
          .where(eq(routineRuns.routineId, `${w.id}-routine`)),
      }));
      expect(left).toEqual({
        firings: [{ status: "skipped", why: ONCE_CUT_REASON }],
        trigger: [{ why: ONCE_CUT_REASON }],
        runs: [{ status: "skipped", why: WORK_CUT_REASON }],
      });
    } finally {
      setUp();
    }
  },
  30_000,
);

const engineOf = (turns: string[]) =>
  createResponsibilityEngine({
    store: goals,
    queue,
    board,
    runTurn: async () => {
      turns.push("开工");
      return { replyText: "好了" };
    },
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
    signInOf,
  } as Parameters<typeof createResponsibilityEngine>[0]);

test.each([
  { word: "allow_once", sent: 1, became: "done" },
  { word: "deny", sent: 0, became: "not_done" },
] as const)(
  "长期目标问过本人（$word ），答完正排着队接着做时断开：说清动作做没做，关掉卡片，恢复以后不接着做",
  async ({ word, sent, became }) => {
    const w = await person({ bound: true });
    const goal = await w.goalAskingToSend("xiongbao");
    await goal.decide(word);
    await goal.settle();
    expect(w.sent()).toBe(sent);
    expect(await goal.run()).toEqual({ status: "queued", why: null });
    await w.cut();
    const turns: string[] = [];
    const engine = engineOf(turns);
    await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
    await w.uncut();
    await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
    expect(turns).toEqual([]);
    expect(await goal.run()).toEqual({
      status: "skipped",
      why: ACTION_CUT_REASONS[became],
    });
    expect(await w.cards()).toEqual(["failed"]);
    expect(w.told).toEqual([ACTION_CUT_REASONS[became]]);
  },
  30_000,
);

test("凭原来的登录安排的长期目标，答完正排着队时断开：照常接着做", async () => {
  const w = await person({ bound: true });
  const goal = await w.goalAskingToSend("own");
  await goal.decide("allow_once");
  await goal.settle();
  await w.cut();
  const turns: string[] = [];
  await asPlatform(() => engineOf(turns).dispatch({ owner: `goal-${w.id}` }));
  expect(turns).toEqual(["开工"]);
  expect(w.told).toEqual([]);
  expect((await goal.run())?.status).toBe("succeeded");
}, 30_000);

test("长期目标批准了的动作正在做时断开，做成了：不接着做，记下动作已经做了", async () => {
  const w = await person({ bound: true });
  const goal = await w.goalAskingToSend("xiongbao");
  await goal.decide("allow_once");
  const [began, held] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  w.sending.began = began.resolve;
  w.sending.held = held.promise;
  const settling = goal.settle();
  await began.promise;
  await w.cut();
  held.resolve();
  await settling;
  const turns: string[] = [];
  const engine = engineOf(turns);
  await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
  await goal.settle();
  await w.uncut();
  await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
  expect({ turns, sent: w.sent() }).toEqual({ turns: [], sent: 1 });
  expect(await goal.run()).toEqual({
    status: "skipped",
    why: ACTION_CUT_REASONS.done,
  });
}, 30_000);

test.each([
  { goalIs: "已经暂停", paused: true },
  { goalIs: "还没来得及暂停", paused: false },
])(
  "长期目标答完要接着做，对话正被占着、放回队里等的时候断开（目标$goalIs ）：再轮到时不开工，说清动作已经做了",
  async ({ paused }) => {
    const w = await person({ bound: true });
    const goal = await w.goalAskingToSend("xiongbao");
    await goal.decide("allow_once");
    await goal.settle();
    let tries = 0;
    const engine = createResponsibilityEngine({
      store: goals,
      queue,
      board,
      busyRetry: { tries: 3, firstMs: 0, maxMs: 0 },
      // 领走以后才断开：收回排着的那一步看不见它，对话空不出来，它又回到队里。
      runTurn: async () => {
        tries += 1;
        if (tries === 1) await w.cut();
        throw Object.assign(new Error("in use"), {
          name: "PlatformRequestError",
          status: 409,
          retryable: true,
          code: "THREAD_LOCK_FAILED",
        });
      },
      accessRevokedOf: (userId) => isAccessRevoked(database, userId),
      signInOf,
    } as Parameters<typeof createResponsibilityEngine>[0]);
    await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
    expect((await goal.run())?.status).toBe("queued");
    if (!paused)
      await runAsTenant(w.id, () =>
        database
          .update(responsibilities)
          .set({ status: "active", accountPausedAt: null })
          .where(eq(responsibilities.ownerUserId, w.id)),
      );
    await asPlatform(() => engine.dispatch({ owner: `goal-${w.id}` }));
    expect(tries).toBe(1);
    expect(await goal.run()).toEqual({
      status: "skipped",
      why: ACTION_CUT_REASONS.done,
    });
    // 已经暂停的，卡由收拾没人做的活的那一步关掉（`tasks/reclaim.ts`）。
    if (!paused) expect(await w.cards()).toEqual(["failed"]);
  },
  30_000,
);

/** 一口气把话说完的员工。 */
class SaysAll extends AbstractAgent {
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    const messageId = `reply-${runId}`;
    return of(
      { type: EventType.RUN_STARTED, threadId, runId } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "已经发给甲了",
      } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent,
      { type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent,
    );
  }
}

test("本人答了问题，员工接着做、话已经说完，只差列留下的文件时断开：算处理完了，不再问一遍", async () => {
  const w = await person({ bound: true });
  const runRef = await w.card(randomUUID());
  const key = randomUUID();
  await runAsTenant(w.id, () =>
    queue.offer({
      kind: "person.question",
      key,
      payload: {
        actorId: w.id,
        botId: w.bot,
        threadId: w.thread,
        runId: runRef,
        channelId: w.channel,
        question: "发给谁？",
        mode: "completed_question",
      } as never,
    }),
  );
  await questions.parkRun({ tenantId: w.id, runRef });
  await w.own(() => questions.respond(w.id, key, "发给甲", { via: "web" }));
  // 一次只领一条最早的：排到最前面，不被别的用例留下的回答占了这一次。
  await runAsTenant(w.id, () =>
    database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(
        and(eq(workItems.kind, "person.response"), eq(workItems.key, key)),
      ),
  );
  const [listing, listed] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  configureTurnArtifacts({
    seatOf: async () => ({ kind: "bot", id: w.bot }) as never,
    gateway: {
      markTurn: async () => ({}),
      turnChanges: async () => {
        listing.resolve();
        await listed.promise;
        return { files: [] };
      },
    } as never,
  });
  try {
    const turn = createTurnRunner({
      admission: async ({ signal }) => signal ?? new AbortController().signal,
      intelligence: {
        getOrCreateThread: async ({ threadId }: { threadId: string }) => ({
          thread: { id: threadId },
          created: false,
        }),
        getThreadMessages: async () => ({ messages: [] }),
        ɵacquireThreadLock: async (held: object) => ({
          ...held,
          joinToken: "test",
        }),
        ɵrenewThreadLock: async () => ({ ttlSeconds: 20 }),
        ɵcleanupThreadLock: async () => undefined,
      } as never,
      runner: new PostgresAgentRunner(database, board) as never,
      buildAgentFor: async () => new SaysAll({ agentId: w.bot }),
      toolsForTurn: async () => [
        {
          definition: { name: "computer", description: "", parameters: {} },
          execute: async () => "",
        },
      ],
    });
    const said: string[] = [];
    const tick = createPersonResponseTick({
      approvalQueue: queue,
      personResponseOwner: `answers-${w.id}`,
      database,
      authoriseQuestion: async () => {},
      approvalContinuationRunner: turn,
      responsibilityStore: goals,
      responsibilityAnswerTurn: () => turn,
      sourceForCoordinationRun: async () => ({ channelId: w.channel }),
      channelStore: { recordActivity: async () => {} } as never,
      actorFor: async () => ({ id: w.id }) as never,
      notify: async (_scope, { text }) => {
        said.push(text);
      },
      board,
      reopen: (item) => reopenStoppedAnswer(database, item, board),
    });
    const running = asPlatform(tick);
    await Promise.race([
      listing.promise,
      Bun.sleep(8_000).then(() => {
        throw new Error("没有列文件");
      }),
    ]);
    await w.cut();
    listed.resolve();
    await running;
    expect(said).toEqual(["已经发给甲了"]);
    expect(await runAsTenant(w.id, () => questions.list(w.id))).toEqual([]);
    const [answer] = await runAsTenant(w.id, () =>
      database
        .select({ over: workItems.finishedAt })
        .from(workItems)
        .where(
          and(eq(workItems.kind, "person.response"), eq(workItems.key, key)),
        ),
    );
    expect(answer?.over).toBeInstanceOf(Date);
  } finally {
    configureTurnArtifacts(undefined);
  }
}, 30_000);

test("只有熊宝账号的人，账号停用时心跳到了点：这一次不做，恢复以后还有下一次", async () => {
  const w = await person({ bound: false });
  const store = createHeartbeatStore(database, { queue });
  const ran: string[] = [];
  const runner = createHeartbeatRunner({
    signInOf,
    queue,
    store,
    owner: `heartbeat-${w.id}`,
    runTurn: async ({ ownerUserId }) => {
      ran.push(ownerUserId);
      return { replyText: "HEARTBEAT_OK" };
    },
    mintThreadId: () => `heartbeat-${randomUUID()}`,
    actorFor: async (id) => ({ id, role: "user" }),
    channels: {
      direct: () => Promise.reject(new Error("没有话要说")),
      recordActivity: async () => {},
    },
    gate: async ({ ownerUserId }) =>
      (await isAccessRevoked(database, ownerUserId)) ? "paused" : null,
    dailyRuns: async () => 100,
  });
  await runAsTenant(w.id, () =>
    store.apply(w.id, w.bot, {
      enabled: true,
      intervalMinutes: 15,
      checklist: "看卡",
    }),
  );
  const waiting = () =>
    runAsTenant(w.id, () =>
      database
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(eq(workItems.kind, HEARTBEAT_KIND), isNull(workItems.finishedAt)),
        ),
    );
  /** 排着的那一次到点了（键、原定时间和到点时间一起挪，和真的等到了那一格一样），巡查到它被领走为止。 */
  const fire = async (at: Date) => {
    const [next] = await waiting();
    const chain = (await runAsTenant(w.id, () => store.read(w.bot)))?.heartbeat
      ?.chain as string;
    const key = heartbeatKey(w.bot, chain, at);
    await runAsTenant(w.id, () =>
      database
        .update(workItems)
        .set({
          key,
          runAt: at,
          payload: {
            ownerUserId: w.id,
            agentId: w.bot,
            chain,
            scheduledFor: at.toISOString(),
          },
        })
        .where(
          and(
            eq(workItems.kind, HEARTBEAT_KIND),
            eq(workItems.key, next?.key as string),
          ),
        ),
    );
    for (let pass = 0; pass < 50; pass += 1) {
      await asPlatform(() => runner.sweep());
      if (!(await waiting()).some((one) => one.key === key)) return;
    }
    throw new Error("一直没领到");
  };
  await w.cut();
  expect(await isAccessRevoked(database, w.id)).toBe(true);
  await fire(new Date(Date.now() - 60_000));
  expect(ran).not.toContain(w.id);
  await w.uncut();
  expect(await waiting()).toHaveLength(1);
  await fire(new Date());
  expect(ran.filter((one) => one === w.id)).toHaveLength(1);
  const runs = await runAsTenant(w.id, () =>
    database
      .select({ outcome: heartbeatRuns.outcome })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.ownerUserId, w.id)),
  );
  expect(runs).toEqual([{ outcome: "quiet" }]);
}, 30_000);

/** 熊宝安排的长期目标，这一次停在电脑前等他；别处的一笔事务正占着这个目标，断开等着它。 */
async function cutBehindGoal(
  whileHeld: (
    other: Parameters<Parameters<typeof elsewhere.transaction>[0]>[0],
    runId: string,
    w: Awaited<ReturnType<typeof person>>,
  ) => Promise<unknown>,
) {
  const w = await person({ bound: true });
  const [runId, waitId] = [randomUUID(), randomUUID()];
  await runAsTenant(w.id, async () => {
    await database.insert(responsibilities).values({
      id: runId,
      ownerUserId: w.id,
      agentId: w.bot,
      channelId: w.channel,
      threadId: w.thread,
      title: "报价",
      instruction: "发报价",
      successCriteria: "发了",
      signedInWith: "xiongbao",
    });
    await database.insert(responsibilityEvents).values({
      id: runId,
      ownerUserId: w.id,
      source: "manual",
      externalId: runId,
      type: "manual",
      payload: {},
    });
    await database.insert(responsibilityRuns).values({
      id: runId,
      responsibilityId: runId,
      eventId: runId,
      status: "waiting",
      waiting: { kind: "handoff", waitId } as never,
    });
    await database.insert(computerWaits).values({
      id: waitId,
      ownerUserId: w.id,
      botId: w.bot,
      kind: "help",
      label: "登录一下",
      toolCallId: randomUUID(),
      threadId: w.thread,
      continuation: {
        runId: randomUUID(),
        initiator: { kind: "responsibility", id: runId },
      },
    });
  });
  const cut = await runAsTenant(w.id, () =>
    elsewhere.transaction(async (other) => {
      await other
        .select({ id: responsibilities.id })
        .from(responsibilities)
        .where(eq(responsibilities.id, runId))
        .for("update");
      const cutting = w.cut();
      await untilBlockedBy(other);
      await whileHeld(other, runId, w);
      return { cutting };
    }),
  );
  await cut.cutting;
  const [link] = await asPlatform(() =>
    database
      .select({ disabled: xiongbaoAccountLinks.disabled })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, w.id)),
  );
  expect(link).toEqual({ disabled: true });
  const [run] = await runAsTenant(w.id, () =>
    database
      .select({ status: responsibilityRuns.status })
      .from(responsibilityRuns)
      .where(eq(responsibilityRuns.id, runId)),
  );
  expect(run?.status).not.toBe("waiting");
}

test("断开等着长期目标的锁时，还没占住它的任何一次运行：和正接着做的不会互相等住", async () => {
  await cutBehindGoal(async (other, runId) => {
    const free = await other
      .select({ id: responsibilityRuns.id })
      .from(responsibilityRuns)
      .where(eq(responsibilityRuns.id, runId))
      .for("update", { skipLocked: true });
    expect(free).toEqual([{ id: runId }]);
  });
}, 30_000);

test("断开还是和别的事务互相等住、被数据库掐掉了：马上重来一次，照样断开", async () => {
  await cutBehindGoal((other, _runId, w) =>
    // 断开先占住了绑定那一行。先等的那一笔先查出互相等住，掐的就是断开。
    other
      .select({ id: xiongbaoAccountLinks.userId })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, w.id))
      .for("update"),
  );
}, 30_000);

test("退回旧版前要等到 0 的那句查询：过几秒再来的也算，没人会再领的不算", async () => {
  const doc = readFileSync(
    join(import.meta.dir, "../../docs/phone-tasks.md"),
    "utf8",
  );
  const count = doc.match(
    /SELECT count\(\*\) FROM work_items\nWHERE finished_at[\s\S]*?(?=;)/,
  )?.[0];
  if (!count) throw new Error("文档里没有这句了");
  const w = await person({ bound: true });
  const left = async () => {
    const [row] = await asPlatform(() =>
      database.execute(sql`${sql.raw(count)} AND tenant_id = ${w.id}`),
    );
    return Number((row as { count: unknown }).count);
  };
  // 记号就是断开时写的那个。
  await runAsTenant(w.id, () =>
    queue.offer({ kind: "bot.message", key: w.id, payload: {} }),
  );
  expect(await left()).toBe(0);
  await w.cut();
  expect(await left()).toBe(1);
  /** 只剩这一条，断开时排着的，十秒后再来。 */
  const queued = (
    kind: string,
    attempts: number,
    held = false,
    claimedBy: string | null = null,
  ) =>
    runAsTenant(w.id, async () => {
      await database.delete(workItems).where(eq(workItems.tenantId, w.id));
      await queue.offer({ kind, key: w.id, payload: { accountCut: true } });
      await database
        .update(workItems)
        .set({
          attempts,
          claimedBy,
          runAt: sql`now() + interval '10 seconds'`,
          ...(held ? { leaseUntil: sql`now() + interval '1 minute'` } : {}),
        })
        .where(eq(workItems.tenantId, w.id));
      return left();
    });
  const tries = {
    ...ATTEMPTS,
    "bot.wakeup": 1,
    "proactive.run": 1,
    "channel.dispatch": 1,
    "responsibility.run": 2,
    "group.turn": 2,
    [PROACTIVE_TASK_KIND]: TASK_RUNS,
    [PHONE_TASK_KIND]: PHONE_TASK_RUNS,
    "heartbeat.run": 3,
    "bot.message": DEFAULT_MAX_ATTEMPTS,
    "routine.fire": DEFAULT_MAX_ATTEMPTS,
    "routine.turn": 1,
    "sign-in.turn": 2,
  };
  for (const [kind, limit] of Object.entries(tries))
    expect({
      kind,
      还会领: await queued(kind, limit - 1),
      用完了: await queued(kind, limit),
      正做着: await queued(kind, limit, true),
    }).toEqual({ kind, 还会领: 1, 用完了: 0, 正做着: 1 });
  expect(await queued("person.decision", 0)).toBe(0);
  // 排给还没上线的电脑的，只有凭原来的登录安排的留到现在：等不到 0，旧程序照做也对。正在电脑上做的要等。
  const device = `runner.action/${w.id}/pc`;
  expect(await queued(device, 0)).toBe(0);
  expect(await queued(device, 0, true)).toBe(1);
  // 服务占着还没发出去就突然没了：旧程序等电脑连上会照做。发出去过的，两边都不再做。
  expect(await queued(device, 0, false, "gone")).toBe(1);
  // 那台电脑不会再来了，照文档收掉；还占着的不动。
  const close = doc.match(
    /UPDATE work_items SET finished_at = now\(\), claimed_by[\s\S]*?(?=;)/,
  )?.[0];
  if (!close) throw new Error("文档里没有收掉的那句了");
  const closed = async () => {
    await asPlatform(() =>
      database.execute(sql`${sql.raw(close)} AND tenant_id = ${w.id}`),
    );
    return left();
  };
  expect(await closed()).toBe(0);
  await queued(device, 0, true, "here");
  expect(await closed()).toBe(1);
  expect(await queued(device, 1, false, "gone")).toBe(0);

  // 本人还没同意现在这一版协议：没人领，数不会到 0。照文档换成 UPDATE 再执行，就都收掉了。
  const claimed = () =>
    queue.claim({
      kind: "group.turn",
      owner: "rollback",
      leaseMs: 1_000,
      keepUntilAgreed: true,
    });
  configureConsentGate({
    version: `rollback-${w.id}`,
    contentDigest: "",
    due: async (id) => id === w.id,
  });
  try {
    expect(await queued("group.turn", 0)).toBe(1);
    await runAsTenant(w.id, () =>
      database
        .update(workItems)
        .set({ runAt: sql`now()` })
        .where(eq(workItems.tenantId, w.id)),
    );
    const mine = (await claimed()).filter(({ key }) => key === w.id);
    expect([mine, await left()]).toEqual([[], 1]);
    const end = count.replace(
      "SELECT count(*) FROM work_items",
      "UPDATE work_items SET finished_at = now()",
    );
    expect(doc).toContain("UPDATE work_items SET finished_at = now()");
    await asPlatform(() =>
      database.execute(sql`${sql.raw(end)} AND tenant_id = ${w.id}`),
    );
    expect(await left()).toBe(0);
  } finally {
    configureConsentGate(undefined);
  }
}, 60_000);
