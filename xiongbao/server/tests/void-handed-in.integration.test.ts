/**
 * 这一轮已经交了成果、也被接受了（看板上「等你验收」），正说最后一两句客套话，或者一句话也不说正要收尾时停用。活已经
 * 交了，不再写成作废、请他重新交代，也不给「再试一次」：照着做一遍，订单就提交了两次。从没停用的也一样：交了成果就不
 * 再说话的一轮是做完了，不是「什么也没说」的失败。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { PUT_TO } from "@xiongbao/shared/handoff-markers";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createWakeUpRunner, createWakeUpStore } from "../src/agents/wake-up";
import { createAutomationStore } from "../src/automations/store";
import { createWakerAutomationExecutor } from "../src/automations/waker-executor";
import { createChannelDispatch } from "../src/channels/dispatch";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import {
  automationFirings,
  channelAgents,
  channels,
  responsibilityRuns,
  routines,
  tasks,
  workItems,
} from "../src/db/schema";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createResponsibilityStore } from "../src/responsibilities/store";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { createTaskRunner } from "../src/tasks/runner";
import { PROACTIVE_TASK_KIND } from "../src/tasks/state";
import { createTaskStore } from "../src/tasks/store";
import { createTaskTurn } from "../src/tasks/turn";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import { createWorkQueue } from "../src/work/queue";
import { HandsIn } from "./support/hands-in";
import {
  board,
  COMPUTER,
  database,
  listingFiles,
  SaysAll,
  setUp,
  tearDown,
  runner as threads,
  until,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);
const queue = createWorkQueue(database);

const MOMENTS = [
  "没有停用（对照）",
  "停用又马上恢复，随后被停下",
  "停用又马上恢复，没被停下、照常说完",
  "停用，停下收尾以后才恢复",
  "停用，一直停着",
] as const;
type Moment = (typeof MOMENTS)[number];
async function closing(
  w: World,
  agent: HandsIn,
  when: Moment,
  done: Promise<unknown>,
) {
  await agent.handedIn.promise;
  if (when !== MOMENTS[0]) await w.ban();
  if (when === MOMENTS[1] || when === MOMENTS[2]) await w.back();
  if (when === MOMENTS[0] || when === MOMENTS[2]) agent.finish();
  else await checkRunningTurnsForTests();
  await done;
  await Bun.sleep(300);
  if (when === MOMENTS[3]) await w.back();
}
const cards = (w: World) =>
  runAsTenant(w.id, () =>
    database
      .select({
        status: tasks.status,
        why: tasks.lastError,
        tracked: tasks.tracked,
      })
      .from(tasks)
      .where(eq(tasks.tenantId, w.id)),
  );
const HANDED_IN = {
  status: "awaiting_review",
  why: null,
  tracked: true,
} as const;
const turnOf = (
  w: World,
  agent: HandsIn,
  more: { abortGraceMs?: number } = {},
) =>
  createTurnRunner({
    ...w.ports,
    ...more,
    buildAgentFor: async () => agent,
    toolsForTurn: async () => [COMPUTER],
  });
type Turn = ReturnType<typeof turnOf>;
const DONE = { status: "succeeded", error: null } as const;
const conversation = (w: World) =>
  runAsTenant(w.id, async () => {
    const channelId = `c-${w.id}`;
    await database
      .insert(channels)
      .values({ id: channelId, name: "对话", description: "" });
    await database.insert(channelAgents).values({ channelId, agentId: w.bot });
    return channelId;
  });

/** 一件例行任务：`fire` 做一次，`last` 是最近一次怎么收的尾，`said` 是往对话里说的话。 */
async function routineOf(w: World, runTurn: Turn) {
  const store = createRoutineStore(database);
  const routineId = `r-${w.id}`;
  const said: string[] = [];
  await runAsTenant(w.id, () =>
    database.insert(routines).values({
      id: routineId,
      ownerUserId: w.id,
      agentId: w.bot,
      channelId: `c-${w.id}`,
      instruction: "每天去商城提交订单",
      cron: "0 9 * * *",
      nextRunAt: new Date(Date.now() + 3_600_000),
      signedInWith: "own",
    }),
  );
  const runner = createRoutineRunner({
    routineStore: store,
    channelStore: {
      get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
      signalBusy: async () => {},
      recordActivity: async (_a: unknown, _c: unknown, m: { text: string }) =>
        void said.push(m.text),
    } as never,
    board,
    accessRevokedOf: (userId: string, since?: number) =>
      accessLost(database, userId, since),
    runTurn,
  } as never);
  const due = () => runAsTenant(w.id, () => store.insertRun(routineId));
  return {
    said,
    fire: async () => {
      const { runId } = await due();
      await asPlatform(() => runner.run(runId));
    },
    /** 一次没做成的。 */
    failed: async () => {
      const { runId } = await due();
      await runAsTenant(w.id, () =>
        store.finishRun(runId, "failed", "商城打不开"),
      );
    },
    last: async () => {
      const [run] = await runAsTenant(w.id, () =>
        store.listRuns(w.id, routineId),
      );
      return { status: run?.status, error: run?.error ?? null };
    },
    enabled: async () => {
      const [row] = await runAsTenant(w.id, () =>
        database
          .select({ enabled: routines.enabled })
          .from(routines)
          .where(eq(routines.id, routineId)),
      );
      return row?.enabled;
    },
  };
}

for (const when of MOMENTS)
  test(`例行任务已经交了成果、正说客套话，${when}`, async () => {
    const w = await world("mail");
    const agent = new HandsIn(w);
    const routine = await routineOf(w, turnOf(w, agent));
    await closing(w, agent, when, routine.fire());
    expect(await routine.last()).toEqual(DONE);
    expect(await cards(w)).toEqual([HANDED_IN]);
  }, 30_000);

type Files = ReturnType<typeof listingFiles>;
/** 停它的不止一处，谁先到不一定；收尾以前还要列这一轮留下的文件。 */
const SILENT: [
  string,
  (w: World, agent: HandsIn, files: Files) => Promise<unknown>,
][] = [
  [
    "停用，对话运行器先停到它",
    async (w) => {
      await w.ban();
      await threads.stopTenant(w.id, { keepOwn: false });
    },
  ],
  [
    "停用，巡查先停到它",
    async (w) => {
      await w.ban();
      await checkRunningTurnsForTests();
    },
  ],
  [
    "自己收了尾、正在列文件时停用",
    async (w, agent, files) => {
      agent.finish();
      await files.listing;
      await w.ban();
      await checkRunningTurnsForTests();
    },
  ],
  [
    "没有停用，本人点了停止",
    (w) =>
      runAsTenant(w.id, () => threads.stop({ threadId: `thread-${w.id}` })),
  ],
];
for (const [when, happens] of SILENT)
  test(`例行任务已经交了成果、一句话也没说，${when}`, async () => {
    const w = await world("mail");
    const agent = new HandsIn(w, "不说话");
    const files = listingFiles();
    try {
      // 停下的宽限只有 20 毫秒，文件列得比它久。
      const turn = turnOf(w, agent, { abortGraceMs: 20 });
      const routine = await routineOf(w, turn);
      const done = routine.fire();
      await agent.handedIn.promise;
      await happens(w, agent, files);
      await files.listing;
      await Bun.sleep(100);
      files.release();
      await done;
      await Bun.sleep(300);
      await w.back();
      expect(await routine.last()).toEqual(DONE);
      expect(routine.said).toEqual([]);
      expect(await cards(w)).toEqual([HANDED_IN]);
    } finally {
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

for (const disabled of [false, true])
  test(`例行任务交了没被收下、一句话也没说，${disabled ? "停用了：作废（对照）" : "没有停用：没做成（对照）"}`, async () => {
    const w = await world("mail");
    const agent = new HandsIn(w, "没收下");
    const routine = await routineOf(w, turnOf(w, agent));
    const done = routine.fire();
    await agent.handedIn.promise;
    if (disabled) {
      await w.ban();
      await threads.stopTenant(w.id, { keepOwn: false });
    } else agent.finish();
    await done;
    await Bun.sleep(300);
    await w.back();
    expect(await routine.last()).toEqual(
      disabled
        ? { status: "skipped", error: VOIDED_REASON }
        : {
            status: "failed",
            error: "The turn finished without saying anything.",
          },
    );
    expect(await cards(w)).toEqual([
      {
        status: "running",
        why: disabled ? VOIDED_REASON : null,
        tracked: true,
      },
    ]);
  }, 30_000);

test("例行任务前九次都没做成，第十次交了成果就不再说话，没有停用：算做成，不会被自动关掉", async () => {
  const w = await world("mail");
  const agent = new HandsIn(w, "不说话");
  const routine = await routineOf(w, turnOf(w, agent));
  for (let n = 0; n < 9; n += 1) await routine.failed();
  await closing(w, agent, MOMENTS[0], routine.fire());
  expect(await routine.enabled()).toBe(true);
  expect(await routine.last()).toEqual(DONE);
  expect(routine.said).toEqual([]);
  expect(await cards(w)).toEqual([HANDED_IN]);
}, 30_000);

/** 从别处来的活：`start` 从领到它做到收尾，`ended` 是它那一条记录怎么收的尾。 */
const ENTRIES: Record<
  string,
  (
    w: World,
    runTurn: Turn,
    say: (text: string) => void,
  ) => Promise<{
    start: () => Promise<unknown>;
    ended: () => Promise<{ status?: string | null; error?: string | null }[]>;
  }>
> = {
  对话里派的活: async (w, runTurn, say) => {
    const dispatch = createChannelDispatch({
      queue,
      owner: `xn-${w.id}`,
      board,
      channel: async (_actor, id) => ({
        id,
        threadId: `thread-${w.id}`,
        agentIds: [w.bot],
      }),
      bot: async (_actor, id) => ({ id, name: "小赵" }),
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn,
      activity: async ({ text }) => say(text),
    });
    const { runId } = await runAsTenant(w.id, () =>
      dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
        id: randomUUID(),
        agentId: w.bot,
        text: "登录商城，把订单提交了",
      }),
    );
    return {
      start: () =>
        asPlatform(async () => {
          while (await dispatch.sweep()) {}
        }),
      // 它没有自己的运行记录，只有队列里的那一行。
      ended: async () => {
        const rows = await runAsTenant(w.id, () =>
          database
            .select({ at: workItems.finishedAt, error: workItems.lastError })
            .from(workItems)
            .where(eq(workItems.key, runId)),
        );
        return rows.map(({ at, error }) => ({
          status: at ? "succeeded" : "queued",
          error,
        }));
      },
    };
  },
  长期目标: async (w, runTurn, say) => {
    const channelId = await conversation(w);
    const store = createResponsibilityStore(database, {
      resolveTarget: async () => ({ threadId: `thread-${w.id}` }),
    });
    const engine = createResponsibilityEngine({
      store,
      queue,
      board,
      onReply: async (_context, text) => say(text),
      runTurn: ({ runId, ownerUserId, agentId, threadId, cardOwnedByCaller }) =>
        runTurn({
          ownerUserId,
          agentId,
          threadId,
          cardOwnedByCaller,
          routineId: runId,
          runRef: runId,
          instruction: "把订单提交了",
        }),
    });
    const runId = await runAsTenant(w.id, async () => {
      const goal = await store.create(w.id, {
        agentId: w.bot,
        channelId,
        title: "订单",
        instruction: "把订单提交了",
        successCriteria: "提交了",
        trial: false,
      });
      const { runIds } = await engine.ingest({
        ownerUserId: w.id,
        responsibilityId: goal.id,
        source: "manual",
        externalId: randomUUID(),
        type: "requested",
        payload: {},
      });
      return runIds[0] as string;
    });
    return {
      start: () =>
        asPlatform(() => engine.dispatch({ owner: `xn-${w.id}`, limit: 1 })),
      ended: () =>
        runAsTenant(w.id, () =>
          database
            .select({
              status: responsibilityRuns.status,
              error: responsibilityRuns.error,
            })
            .from(responsibilityRuns)
            .where(eq(responsibilityRuns.id, runId)),
        ),
    };
  },
  到点的跟进: async (w, runTurn, say) => {
    const store = createWakeUpStore(database);
    await runAsTenant(w.id, () =>
      store.schedule({
        ownerUserId: w.id,
        agentId: w.bot,
        channelId: null,
        reason: "把订单提交了",
        dueAt: new Date(Date.now() + 3_600_000),
      } as never),
    );
    const runner = createWakeUpRunner({
      queue,
      store,
      owner: `xn-${w.id}`,
      actorFor: async (id) => ({ id, role: "user" }) as never,
      channels: {
        get: async () => null,
        direct: async () =>
          ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }) as never,
        recordActivity: async (_actor, _channel, { text }) => say(text),
      },
      notify: async (_to, { text }) => say(text),
      runTurn,
    });
    return {
      start: () => asPlatform(() => runner.sweep()),
      ended: async () => {
        const rows = await runAsTenant(w.id, () => store.list(w.id, w.bot));
        return rows.map(({ outcome }) => ({
          status: outcome?.status,
          error: outcome?.detail ?? null,
        }));
      },
    };
  },
  自动任务: async (w, runTurn, say) => {
    const store = createAutomationStore(database);
    const executor = createWakerAutomationExecutor({
      store,
      board,
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn,
      isBotPaused: async () => false,
      channels: {
        forAutomation: async () =>
          ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }) as never,
        recordActivity: async (_actor, _channel, { text }) => say(text),
      },
    });
    const firing = await runAsTenant(w.id, async () => {
      const automation = await store.create({
        name: "提交订单",
        target: { kind: "waker", agentId: w.bot },
      });
      const { trigger } = await store.addTrigger(automation.id, {
        kind: "schedule",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      });
      const begun = await store.beginFiring({
        automationId: automation.id,
        triggerId: trigger.id,
        externalId: randomUUID(),
        fingerprint: "test",
      });
      if (begun.status !== "started") throw new Error("没有开始");
      return begun.firing;
    });
    return {
      start: () => runAsTenant(w.id, () => executor.run(firing)),
      ended: () =>
        runAsTenant(w.id, () =>
          database
            .select({
              status: automationFirings.status,
              error: automationFirings.error,
            })
            .from(automationFirings)
            .where(eq(automationFirings.id, firing.id)),
        ),
    };
  },
};
for (const [from, taken] of Object.entries(ENTRIES))
  test(`${from}交了成果就不再说话，没有停用：记做完，不往对话里发空话`, async () => {
    const w = await world("mail");
    const agent = new HandsIn(w, "不说话");
    const said: string[] = [];
    const work = await taken(w, turnOf(w, agent), (text) => {
      said.push(text);
    });
    // 排到最前面去：库里可能还有别处留下的。
    await runAsTenant(w.id, () =>
      database
        .update(workItems)
        .set({ runAt: new Date(0) })
        .where(eq(workItems.tenantId, w.id)),
    );
    await closing(w, agent, MOMENTS[0], work.start());
    expect(await work.ended()).toEqual([DONE]);
    expect(said).toEqual(
      from === "对话里派的活" ? ["小赵 已经交付，请到任务看板查收。"] : [],
    );
    expect(agent.ran).toBe(1);
    expect(await cards(w)).toEqual([HANDED_IN]);
  }, 30_000);

/** 把问题交给了本人，别的一句话没说，停在那里。 */
class AsksPerson extends SaysAll {
  #cut = () => {};
  override abortRun = () => this.#cut();
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    this.ran += 1;
    const toolCallId = `ask-${runId}`;
    return new Observable<BaseEvent>((out) => {
      this.#cut = () => out.complete();
      for (const event of [
        { type: EventType.RUN_STARTED, threadId, runId },
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: "ask_person",
        },
        { type: EventType.TOOL_CALL_END, toolCallId },
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: `result-${runId}`,
          toolCallId,
          content: `${PUT_TO}you: 用哪张卡付款？`,
        },
      ])
        out.next(event as BaseEvent);
    });
  }
}
for (const [did, employee, says] of [
  [
    "问了本人",
    (w: World) => new AsksPerson({ agentId: w.bot }),
    "小赵 在等你处理一件事，请到任务看板查看。",
  ],
  [
    "交了成果（对照）",
    (w: World) => new HandsIn(w, "不说话"),
    "小赵 已经交付，请到任务看板查收。",
  ],
] as const)
  test(`对话里派的活${did}、别的一句话没说，本人点了停止：对话里照实说`, async () => {
    const w = await world("mail");
    const agent = employee(w);
    const said: string[] = [];
    const work = await (ENTRIES.对话里派的活 as (typeof ENTRIES)[string])(
      w,
      createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
        toolsForTurn: async () => [COMPUTER],
      }),
      (text) => {
        said.push(text);
      },
    );
    const done = work.start();
    // 它那一步的结果已经到了。
    await until(
      async () => agent.messages.some(({ role }) => role === "tool"),
      Boolean,
    );
    await runAsTenant(w.id, () => threads.stop({ threadId: `thread-${w.id}` }));
    await done;
    expect(said).toEqual([says]);
    expect(agent.ran).toBe(1);
  }, 30_000);

for (const when of MOMENTS.slice(0, 4) as Moment[])
  test(`从巡检结果开的任务已经交了成果、正说客套话，${when}`, async () => {
    const w = await world("mail");
    const store = createTaskStore(database);
    const channelId = await conversation(w);
    const taskId = await runAsTenant(w.id, async () => {
      const task = await database.transaction((tx) =>
        store.create(
          {
            ownerUserId: w.id,
            agentId: w.bot,
            channelId,
            title: "提交订单",
            why: null,
            origin: "check_in",
            suggestionId: null,
            sourceApp: null,
            sourceLink: null,
          },
          tx,
        ),
      );
      await queue.offer({
        kind: PROACTIVE_TASK_KIND,
        key: `task:${task?.id}`,
        payload: {
          ownerUserId: w.id,
          taskId: task?.id,
          text: "把订单提交了",
          runs: 2,
        },
      });
      return task?.id as string;
    });
    const agent = new HandsIn(w);
    const runner = createTaskRunner({
      database,
      store,
      channels: { create: () => Promise.reject(new Error("用不着")) },
      actorFor: async (id: string) => ({ id, role: "user" }),
      queue,
      owner: `xn-${w.id}`,
      scopeFor: async (
        ownerUserId: string,
        channel: string,
        agentId: string,
      ) => ({
        ownerUserId,
        channelId: channel,
        agentId,
        threadId: `thread-${w.id}`,
      }),
      runTask: createTaskTurn({
        channels: {
          recordActivity: async () => {},
          signalBusy: async () => {},
        } as never,
        actorFor: async (id: string) => ({ id, role: "user" }) as never,
        runTurn: turnOf(w, agent),
      } as never),
      retryMs: 0,
    } as never);
    await closing(
      w,
      agent,
      when,
      asPlatform(async () => {
        for (let n = 0; n < 10 && !agent.ran; n += 1)
          await runner.sweep().catch(() => undefined);
        await runner.idle();
      }),
    );
    // 「再试一次」没有可试的。
    await runAsTenant(w.id, () => runner.again(w.id, taskId)).catch(() => {});
    agent.finish();
    await runner.idle();
    const task = await runAsTenant(w.id, () => store.get(w.id, taskId));
    expect(task?.failure).toBeNull();
    expect(agent.ran).toBe(1);
    expect(await cards(w)).toEqual([HANDED_IN]);
  }, 30_000);
