/**
 * 不用问本人就做了的动作（没有审批记录，只在步骤里），做在没人在场的活里：自己约的跟进、转交给别的员工的、清单上的任务、
 * 例行任务、长期目标、自动任务、跟进中的卡、外部员工。整个账号停用又恢复以后，每一种都说前面的动作可能做了，不只说
 * 「请重新交代」；只看过、没改过的照旧。
 *
 * 真的：数据库、队列、看板、停用和恢复、各自的存储和巡查。假的：员工说的话。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import {
  checkRunningTurnsForTests,
  configureBotLifecycle,
  guardBotTurn,
} from "../src/agents/lifecycle";
import { WAKE_UP_KIND } from "../src/agents/light-model";
import { createWakeUpRunner } from "../src/agents/wake-up";
import { createAutomationStore } from "../src/automations/store";
import { createWakerAutomationExecutor } from "../src/automations/waker-executor";
import {
  CHANNEL_DISPATCH_KIND,
  createChannelDispatch,
} from "../src/channels/dispatch";
import {
  automationFirings,
  channels,
  groupBotThreads,
  groupMessages,
  heartbeatRuns,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  routineRuns,
  routines,
  tasks,
  workItems,
} from "../src/db/schema";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { createTaskRunner, taskExecutionId } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { reasonOfRun } from "../src/tenant/void-actions";
import { cardOfTurn } from "../src/tenant/void-records";
import {
  GROUP_WAITING_ENDED,
  VOIDED_ACTION_REASONS,
  VOIDED_IN_GROUP,
  VOIDED_REASON,
} from "../src/tenant/voided";
import { steadyRunId } from "../src/threads/one-at-a-time";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  database,
  setUp,
  talks,
  tearDown,
  type World,
  world,
} from "./support/parked-world";
import { callOf, storeSteps } from "./support/stored-steps";

const queue = createWorkQueue(database);
const rooms: string[] = [];
beforeAll(() => {
  setUp();
  // 和 index.ts 一样接上。
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    voidedReasonOf: (userId, runRef) =>
      runAsTenant(userId, () =>
        reasonOfRun(database, userId, runRef, undefined),
      ),
  });
});
afterAll(async () => {
  await asPlatform(async () => {
    for (const id of rooms)
      await database.delete(channels).where(eq(channels.id, id));
  });
  await tearDown();
});

const { maybe } = VOIDED_ACTION_REASONS;
const CASES = [
  ["建了日程", callOf("calendar_create", "建好了"), maybe],
  ["只看了网页", callOf("web_fetch", "页面上写着"), VOIDED_REASON],
] as const;
type Steps = ReturnType<typeof callOf>;

const own = <T>(w: World, work: () => Promise<T>) => runAsTenant(w.id, work);
const did = (w: World, runId: string, steps: Steps) =>
  storeSteps(database, {
    person: w.id,
    bot: w.bot,
    threadId: `thread-${w.id}`,
    runId,
    steps,
  });
async function room(w: World) {
  rooms.push(`c-${w.id}`);
  await talks(w);
  return `c-${w.id}`;
}
const inQueue = (
  w: World,
  kind: string,
  key: string,
  payload: Record<string, unknown>,
  attempts: number,
  held = true,
) =>
  own(w, () =>
    database.insert(workItems).values({
      kind,
      key,
      payload,
      attempts,
      ...(held
        ? {
            claimedBy: "没了的那台",
            leaseUntil: new Date(Date.now() + 60_000),
          }
        : {}),
    } as never),
  );
const row = (w: World, kind: string) =>
  own(w, async () => {
    const [found] = await database
      .select()
      .from(workItems)
      .where(and(eq(workItems.tenantId, w.id), eq(workItems.kind, kind)));
    return found;
  });
const card = (w: World, runRef: string, more: Record<string, unknown> = {}) =>
  own(w, () =>
    database.insert(tasks).values({
      title: "建一个客户会",
      status: "running",
      source: "routine",
      runRef,
      executorAgentId: w.bot,
      quotaUnits: 1,
      ...more,
    } as never),
  );
const onCards = async (w: World) => (await w.cards()).map(({ why }) => why);

const followUp = (w: World) => ({
  ownerUserId: w.id,
  agentId: w.bot,
  reason: "把客户会建了",
  dueAt: new Date().toISOString(),
  scheduledAt: new Date().toISOString(),
});
const handed = (w: World) => ({
  fromBotId: "first",
  toBotId: w.bot,
  actorId: w.id,
  threadId: `thread-${w.id}`,
  runId: "run",
  depth: 1,
  task: "建一个客户会",
});

/** 各种活开工以后，这台服务器没了：记录还开着，步骤存下了。`leave` 答恢复以后怎么读它说的原因。 */
type Left = (w: World, steps: Steps) => Promise<() => Promise<unknown>>;
const KINDS: Record<string, Left> = {
  自己约的跟进: async (w, steps) => {
    const key = `wake-${w.id}`;
    await inQueue(w, WAKE_UP_KIND, key, followUp(w), 1);
    await did(w, steadyRunId(WAKE_UP_KIND, key), steps);
    return async () => {
      const payload = (await row(w, WAKE_UP_KIND))?.payload as
        | { outcome?: { detail?: string } }
        | undefined;
      return payload?.outcome?.detail;
    };
  },
  转交给别的员工的: async (w, steps) => {
    const key = `hop-${w.id}`;
    await inQueue(w, HANDOFF_KIND, key, handed(w), 2);
    // 第一次做的时候建的，第二次还没走到那里。
    await did(w, steadyRunId(HANDOFF_KIND, key, 1), steps);
    return async () => (await row(w, HANDOFF_KIND))?.lastError;
  },
  清单上的任务: async (w, steps) => {
    const taskId = randomUUID();
    const key = `task:${taskId}`;
    await inQueue(
      w,
      PROACTIVE_TASK_KIND,
      key,
      { ownerUserId: w.id, taskId, text: "建一个客户会", runs: 2 },
      1,
    );
    await did(w, taskExecutionId({ taskId, workKey: key, attempt: 1 }), steps);
    return async () => (await row(w, PROACTIVE_TASK_KIND))?.lastError;
  },
  例行任务: async (w, steps) => {
    const runId = randomUUID();
    const channelId = await room(w);
    await own(w, async () => {
      await database.insert(routines).values({
        id: `r-${w.id}`,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId,
        instruction: "建一个客户会",
        cron: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 3_600_000),
      });
      await database
        .insert(routineRuns)
        .values({ id: runId, routineId: `r-${w.id}` });
    });
    // 先占住对话，再开卡：那一轮的开头比卡早一点。
    await did(w, randomUUID(), steps);
    await card(w, runId, { channelRef: channelId });
    return async () => {
      const [run] = await own(w, () =>
        database
          .select({ why: routineRuns.error })
          .from(routineRuns)
          .where(eq(routineRuns.id, runId)),
      );
      return same([run?.why, ...(await onCards(w))]);
    };
  },
  长期目标: async (w, steps) => {
    const runId = randomUUID();
    const channelId = await room(w);
    await own(w, async () => {
      await database.insert(responsibilities).values({
        id: `g-${w.id}`,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId,
        threadId: `thread-${w.id}`,
        title: "管客户会",
        instruction: "建一个客户会",
        successCriteria: "建好了",
      } as never);
      const eventId = randomUUID();
      await database.insert(responsibilityEvents).values({
        id: eventId,
        ownerUserId: w.id,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      } as never);
      await database.insert(responsibilityRuns).values({
        id: runId,
        responsibilityId: `g-${w.id}`,
        eventId,
        status: "running",
        startedAt: new Date(),
      } as never);
    });
    await did(w, randomUUID(), steps);
    await card(w, runId, { source: "responsibility", channelRef: channelId });
    return async () => {
      const [run] = await own(w, () =>
        database
          .select({ why: responsibilityRuns.error })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runId)),
      );
      return same([run?.why, ...(await onCards(w))]);
    };
  },
  自动任务: async (w, steps) => {
    const channelRef = await room(w);
    const firing = await fired(w);
    await did(w, randomUUID(), steps);
    await card(w, firing.id, { channelRef });
    return async () => same([await whyOf(w, firing.id), ...(await onCards(w))]);
  },
  跟进中的卡: async (w, steps) => {
    const runId = randomUUID();
    await card(w, runId, {
      source: "chat",
      tracked: true,
      threadRef: `thread-${w.id}`,
      activeRunRef: runId,
    });
    await did(w, runId, steps);
    return async () => same(await onCards(w));
  },
};
/** 同一件活的几处说法一样。 */
const same = (reasons: readonly unknown[]) =>
  new Set(reasons).size === 1 ? reasons[0] : reasons;

const automations = createAutomationStore(database);
const fired = (w: World) =>
  own(w, async () => {
    const automation = await automations.create({
      name: "每天建客户会",
      target: { kind: "waker", agentId: w.bot, instruction: "建一个客户会" },
    } as never);
    const { trigger } = await automations.addTrigger(automation.id, {
      kind: "schedule",
      cron: "0 9 * * *",
      timezone: "Asia/Shanghai",
    });
    const begun = await automations.beginFiring({
      automationId: automation.id,
      triggerId: trigger.id,
      externalId: randomUUID(),
      fingerprint: "test",
    });
    if (begun.status !== "started") throw new Error("没有开始");
    return begun.firing;
  });
const whyOf = (w: World, id: string) =>
  own(w, async () => {
    const [found] = await database
      .select({ why: automationFirings.error })
      .from(automationFirings)
      .where(eq(automationFirings.id, id));
    return found?.why;
  });

describe("做着的时候服务器没了，停用又恢复", () => {
  for (const [kind, leave] of Object.entries(KINDS))
    for (const [name, steps, why] of CASES)
      test(`${kind}，${name}`, async () => {
        const w = await world();
        const says = await leave(w, steps);
        await w.ban();
        await w.back();
        expect(await says()).toBe(why);
      }, 30_000);

  for (const [name, steps, why] of CASES)
    test(`群里交代给外部员工的一轮，${name}`, async () => {
      const w = await world();
      const channelId = await room(w);
      const turns = createAcpTurnStore(database);
      const turnId = randomUUID();
      const runRef = randomUUID();
      await own(w, async () => {
        await database.insert(groupBotThreads).values({
          ownerUserId: w.id,
          channelId,
          agentId: w.bot,
          threadId: `thread-${w.id}`,
        });
        await turns.enqueue({
          tenantId: w.id,
          agentId: w.bot,
          threadId: `thread-${w.id}`,
          deviceId: "laptop",
          turnId,
          prompt: { content: [], runRef },
        });
        await turns.claim(w.id, turnId);
      });
      await card(w, cardOfTurn(turnId, runRef), { source: "chat" });
      await did(w, runRef, steps);
      await w.ban();
      await w.back();
      const lines = await own(w, () =>
        database
          .select({ text: groupMessages.text })
          .from(groupMessages)
          .where(like(groupMessages.id, `${turnId}:%`)),
      );
      expect(lines).toEqual([
        { text: why === maybe ? GROUP_WAITING_ENDED : VOIDED_IN_GROUP },
      ]);
      expect(await onCards(w)).toEqual([why]);
    }, 30_000);
});

/** 一轮做了 `steps`，接着说到一半，账号停用了（`backAtOnce`：又马上恢复），这一轮被停下。 */
const cutMidway =
  (w: World, steps: Steps, backAtOnce: boolean) =>
  async (input: { ownerUserId: string; agentId: string; runId?: string }) => {
    const signal = await guardBotTurn(input);
    await did(w, input.runId as string, steps);
    await w.ban();
    if (backAtOnce) await w.back();
    await checkRunningTurnsForTests();
    if (!signal.aborted) throw new Error("没有停下来");
    throw new Error("The headless turn was cancelled.");
  };
/** 只有这一件的队列。 */
const only = (
  w: World,
  kind: string,
  payload: Record<string, unknown>,
  attempts = 1,
) => {
  const finished: (string | undefined)[] = [];
  const key = `${kind}:${w.id}`;
  return {
    finished,
    queue: {
      ...queue,
      claim: async () =>
        finished.length
          ? []
          : [
              {
                kind,
                key,
                tenantId: w.id,
                payload,
                attempts,
                createdAt: new Date(),
              },
            ],
      renew: async () => true,
      finish: async ({ reason }: { reason?: string }) => {
        finished.push(reason);
        return true;
      },
    } as never,
  };
};
const actorFor = async (id: string) => ({ id, role: "user" as const });

/** 各种活由它自己的巡查做着，做到一半被停下；答它说的原因。 */
type Runs = (
  w: World,
  turn: ReturnType<typeof cutMidway>,
) => Promise<() => Promise<unknown>>;
const RUNNERS: Record<string, Runs> = {
  自己约的跟进: async (w, turn) => {
    const settled: (string | undefined)[] = [];
    const runner = createWakeUpRunner({
      queue: only(w, WAKE_UP_KIND, followUp(w)).queue,
      owner: w.id,
      store: {
        settle: async (_key: string, { detail }: { detail?: string }) => {
          settled.push(detail);
        },
      } as never,
      actorFor,
      channels: {
        get: async () => null,
        direct: async () => ({ id: "c", threadId: `thread-${w.id}` }) as never,
        recordActivity: async () => {},
      },
      runTurn: turn as never,
    });
    await asPlatform(() => runner.sweep());
    return async () => same(settled);
  },
  转交给别的员工的: async (w, turn) => {
    const held = only(w, HANDOFF_KIND, handed(w));
    const runner = createHandoffRunner({
      queue: held.queue,
      owner: w.id,
      sign: () => "signed",
      auditStore: { insert: async () => {} },
      delivery: {
        deliver: ((work: { runId: string }) =>
          turn({
            ownerUserId: w.id,
            agentId: w.bot,
            runId: work.runId,
          })) as never,
      },
    });
    await asPlatform(() => runner.sweep());
    return async () => same(held.finished);
  },
  对话里派的活: async (w, turn) => {
    const said: string[] = [];
    const dispatch = createChannelDispatch({
      queue: only(w, CHANNEL_DISPATCH_KIND, {
        ownerUserId: w.id,
        channelId: "c",
        agentId: w.bot,
        text: "建一个客户会",
        messageId: randomUUID(),
      }).queue,
      owner: w.id,
      board,
      channel: async (_actor, id) => ({
        id,
        threadId: `thread-${w.id}`,
        agentIds: [w.bot],
      }),
      bot: async (_actor, id) => ({ id, name: "小赵" }),
      actorFor,
      runTurn: turn as never,
      activity: async ({ text }) => {
        said.push(text);
      },
    });
    await asPlatform(() => dispatch.sweep());
    return async () => {
      // 对话列表里的这一句别人也可能看得到。
      expect(said.at(-1)).toContain(
        (await onCards(w))[0] === VOIDED_REASON
          ? VOIDED_IN_GROUP
          : GROUP_WAITING_ENDED,
      );
      if ((await onCards(w))[0] !== VOIDED_REASON)
        expect(said.at(-1)).not.toContain("重新说一遍");
      return same(await onCards(w));
    };
  },
  自动任务: async (w, turn) => {
    const id = await room(w);
    const firing = await fired(w);
    const executor = createWakerAutomationExecutor({
      store: automations,
      board,
      channels: {
        forAutomation: async () =>
          ({ id, threadId: `thread-${w.id}` }) as never,
        recordActivity: async () => {},
      },
      actorFor,
      accessRevokedOf: (userId, since) => accessLost(database, userId, since),
      runTurn: turn as never,
    });
    await own(w, () => executor.run(firing as never));
    return async () => same([await whyOf(w, firing.id), ...(await onCards(w))]);
  },
  例行任务: async (w, turn) => {
    const store = createRoutineStore(database);
    const id = await room(w);
    const routineId = `r-${w.id}`;
    await own(w, () =>
      database.insert(routines).values({
        id: routineId,
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: id,
        instruction: "建一个客户会",
        cron: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 3_600_000),
      }),
    );
    const { runId } = await own(w, () => store.insertRun(routineId));
    const runner = createRoutineRunner({
      routineStore: store,
      channelStore: {
        get: async () => ({ id, threadId: `thread-${w.id}` }),
        signalBusy: async () => {},
        recordActivity: async () => {},
      } as never,
      board,
      accessRevokedOf: (userId: string, since?: number) =>
        accessLost(database, userId, since),
      runTurn: turn as never,
    });
    await asPlatform(() => runner.run(runId));
    return async () => {
      const [run] = await own(w, () => store.listRuns(w.id, routineId));
      return same([run?.error, ...(await onCards(w))]);
    };
  },
  长期目标: async (w, turn) => {
    const threadId = `thread-${w.id}`;
    const store = createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId }),
    });
    const channelId = await room(w);
    const goal = await own(w, () =>
      store.create(w.id, {
        agentId: w.bot,
        channelId,
        title: "管客户会",
        instruction: "建一个客户会",
        successCriteria: "建好了",
        trial: false,
      }),
    );
    const engine = createResponsibilityEngine({
      store,
      queue,
      board,
      accessRevokedOf: (userId, since) => accessLost(database, userId, since),
      // 和 responsibilities/wiring.ts 一样。
      voidedReasonOf: ({ ownerUserId, runId }) =>
        runAsTenant(ownerUserId, () =>
          reasonOfRun(database, ownerUserId, runId, undefined),
        ),
      runTurn: turn as never,
    });
    const { runIds } = await own(w, () =>
      engine.ingest({
        ownerUserId: w.id,
        responsibilityId: goal.id,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      }),
    );
    const read = () =>
      own(w, async () => {
        const [run] = await database
          .select({ why: responsibilityRuns.error })
          .from(responsibilityRuns)
          .where(eq(responsibilityRuns.id, runIds[0] as string));
        return run?.why;
      });
    for (let pass = 0; pass < 50 && !(await read()); pass += 1)
      await asPlatform(() => engine.dispatch({ owner: w.id }));
    return async () => same([await read(), ...(await onCards(w))]);
  },
  清单上的任务: async (w, turn) => {
    const store = createTaskStore(database);
    const channelId = await room(w);
    const runner = createTaskRunner({
      database,
      store,
      channels: { create: () => Promise.reject(new Error("用不着")) },
      actorFor,
      queue,
      owner: w.id,
      scopeFor: async (ownerUserId, id, agentId) => ({
        ownerUserId,
        channelId: id,
        agentId,
        threadId: `thread-${w.id}`,
      }),
      runTask: async (scope, { runId }) => {
        await turn({ ...scope, runId });
        return {};
      },
      retryMs: 0,
    });
    const task = await own(w, () =>
      database.transaction((tx) =>
        store.create(
          {
            ownerUserId: w.id,
            agentId: w.bot,
            channelId,
            title: "建一个客户会",
            why: null,
            origin: "check_in",
            suggestionId: null,
            sourceApp: null,
            sourceLink: null,
          },
          tx,
        ),
      ),
    );
    const taskId = task?.id as string;
    await inQueue(
      w,
      PROACTIVE_TASK_KIND,
      `task:${taskId}`,
      { ownerUserId: w.id, taskId, text: "建一个客户会", runs: 2 },
      0,
      false,
    );
    const why = async () => (await row(w, PROACTIVE_TASK_KIND))?.lastError;
    for (let pass = 0; pass < 50 && !(await why()); pass += 1) {
      await asPlatform(() => runner.sweep()).catch(() => undefined);
      await runner.idle();
    }
    return async () =>
      same([
        await why(),
        (await own(w, () => store.get(w.id, taskId)))?.failure,
      ]);
  },
};

describe("做着的时候停用，由做它的那一处收尾", () => {
  for (const [kind, run] of Object.entries(RUNNERS))
    for (const backAtOnce of [true, false])
      for (const [name, steps, why] of CASES)
        test(`${kind}，${name}，${backAtOnce ? "停用又马上恢复" : "停用以后才恢复"}`, async () => {
          const w = await world();
          const says = await run(w, cutMidway(w, steps, backAtOnce));
          expect(await says()).toBe(why);
          if (!backAtOnce) await w.back();
          expect(await says()).toBe(why);
        }, 30_000);
});

test("转交给别的员工的，第一次建了日程，第二次轮到它时账号已经停用：不叫人重新交代", async () => {
  const w = await world();
  const held = only(w, HANDOFF_KIND, handed(w), 2);
  await did(w, steadyRunId(HANDOFF_KIND, `${HANDOFF_KIND}:${w.id}`, 1), [
    ...CASES[0][1],
  ]);
  await w.ban();
  const runner = createHandoffRunner({
    queue: held.queue,
    owner: w.id,
    sign: () => "signed",
    auditStore: { insert: async () => {} },
    delivery: { deliver: () => Promise.reject(new Error("送出去了")) },
  });
  await asPlatform(() => runner.sweep());
  expect(held.finished).toEqual([maybe]);
}, 30_000);

test("心跳里建了日程，没收尾，停用又恢复：那一次的记录不说重新交代", async () => {
  for (const [, steps, why] of CASES) {
    const w = await world();
    const id = randomUUID();
    await own(w, () =>
      database.insert(heartbeatRuns).values({
        id,
        ownerUserId: w.id,
        agentId: w.bot,
        outcome: "running",
        scheduledFor: new Date(),
      } as never),
    );
    await did(w, id, steps);
    await w.ban();
    await w.back();
    const [beat] = await own(w, () =>
      database
        .select({ error: heartbeatRuns.error })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, id)),
    );
    expect(beat?.error).toBe(why);
  }
}, 30_000);
