import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like, notLike } from "drizzle-orm";
import { HANDOFF_KIND } from "../src/agents/handoff";
import { createHandoffDelivery } from "../src/agents/handoff-delivery";
import { createHandoffRunner } from "../src/agents/handoff-runner";
import { serverTurnAdmission } from "../src/agents/turn-admission";
import {
  createWakeUpRunner,
  createWakeUpStore,
  WAKE_UP_KIND,
} from "../src/agents/wake-up";
import {
  CHANNEL_DISPATCH_KIND,
  createChannelDispatch,
  dispatchStillWanted,
} from "../src/channels/dispatch";
import {
  routineRuns,
  routines,
  usageCounters,
  workItems,
} from "../src/db/schema";
import { createQuotaService } from "../src/quota/limits";
import { createTurnRunner } from "../src/routines/run-turn";
import { createRoutineRunner } from "../src/routines/runner";
import { createRoutineStore } from "../src/routines/store";
import { createWaitingFirings } from "../src/routines/waiting";
import { createTaskProjector } from "../src/tasks/projector";
import { accessLost } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { voidPutBack } from "../src/tenant/void-records";
import { VOIDED_REASON } from "../src/tenant/voided";
import { heldLock } from "../src/threads/one-at-a-time";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { endingInTime } from "../src/threads/stopped-runs";
import { createWorkQueue } from "../src/work/queue";
import {
  database,
  lastWords,
  runner,
  SaysAll,
  SaysHalf,
  setUp,
  tearDown,
  until,
  type World,
  world,
} from "./support/parked-world";

/**
 * 停用落在一轮的两头：话都说完了、结果还在记，照实记做完；卡开了、员工还没开工，写作废，这个月的次数退回，恢复以后
 * 再交代一遍也只算一次。真的：数据库、队列、看板和次数、对话运行器、停用和恢复。假的：员工说的话。
 */
beforeAll(setUp);
afterAll(tearDown);

const queue = createWorkQueue(database);
/** 开一张卡就算这个月的一次。 */
const board = createTaskProjector(
  database,
  undefined,
  createQuotaService(database),
);
const DONE = "订单都提交了";

/** 一轮里停用、恢复插进去的那几处。 */
type Moments = {
  /** 门进了，员工还没组装好。 */
  building?: () => Promise<void>;
  /** 员工正要开口。 */
  saying?: () => void;
  /** 员工说完了，流还没关。 */
  closing?: () => Promise<void>;
  /** 流关了，领活的那一处正在记结果。 */
  recording?: () => Promise<void>;
};
/** 说完了，收尾时停在 `closing` 里。 */
class Closes extends SaysAll {
  constructor(
    w: World,
    private readonly moments: Moments,
  ) {
    super({ agentId: w.bot });
  }
  override async runAgent(...asked: Parameters<SaysAll["runAgent"]>) {
    this.moments.saying?.();
    const result = await super.runAgent(...asked);
    await this.moments.closing?.();
    return result;
  }
}
const employee = (w: World, moments: Moments) => {
  const agent = new Closes(w, moments);
  const build = async () => {
    await moments.building?.();
    return agent;
  };
  return {
    agent,
    build,
    turn: createTurnRunner({ ...w.ports, buildAgentFor: build }),
  };
};

const itemOf = (w: World, kind: string) =>
  runAsTenant(w.id, async () => {
    const [row] = await database
      .select({
        over: workItems.finishedAt,
        why: workItems.lastError,
        attempts: workItems.attempts,
      })
      .from(workItems)
      .where(
        and(
          eq(workItems.tenantId, w.id),
          eq(workItems.kind, kind),
          notLike(workItems.key, "relay:%"),
        ),
      );
    return row;
  });
/** 轮到他排着的那一件，排在别处留下的前面。 */
const turnTo = (w: World, sweep: () => Promise<unknown>) =>
  asPlatform(async () => {
    await database
      .update(workItems)
      .set({ runAt: new Date(0) })
      .where(eq(workItems.tenantId, w.id));
    await sweep();
  });
/** 他的卡，和这个月算了他几次。 */
const boardOf = async (w: World) => {
  const [month] = await runAsTenant(w.id, () =>
    database
      .select({ value: usageCounters.value })
      .from(usageCounters)
      .where(
        and(
          eq(usageCounters.tenantId, w.id),
          eq(usageCounters.metric, "tasks"),
        ),
      ),
  );
  return { cards: await w.cards(), counted: Number(month?.value ?? 0) };
};

/** 对话里派给他的一件。 */
function dispatched(w: World, moments: Moments) {
  const { agent, turn } = employee(w, moments);
  const said: string[] = [];
  const dispatch = createChannelDispatch({
    queue,
    owner: `late-${w.id}`,
    board,
    channel: async (_actor, id) => ({
      id,
      threadId: `thread-${w.id}`,
      agentIds: [w.bot],
    }),
    bot: async (_actor, id) => ({ id, name: "小赵" }),
    actorFor: async (id) => ({ id, role: "user" }),
    runTurn: turn,
    hold: (on) => runner.hold(on),
    stillWanted: dispatchStillWanted(database),
    activity: async ({ text }) => void said.push(text.replace("小赵：", "")),
    workspaceFilesOf: async () => [],
    eventsPersisted: async () => {
      await moments.recording?.();
      return true;
    },
  });
  return {
    agent,
    said: async () => said,
    why: async () => (await itemOf(w, CHANNEL_DISPATCH_KIND))?.why,
    ask: async () => {
      await runAsTenant(w.id, () =>
        dispatch.submit({ id: w.id, role: "user" }, `c-${w.id}`, {
          id: randomUUID(),
          agentId: w.bot,
          text: "把订单提交了",
        }),
      );
      await turnTo(w, dispatch.sweep);
    },
  };
}

/** 他的一次例行任务。`queued`：到点时对话正忙，排着等到了才做。 */
function fired(w: World, moments: Moments, queued = false) {
  const { agent, turn } = employee(w, moments);
  const said: string[] = [];
  const store = createRoutineStore(database);
  const firings = createWaitingFirings({
    database,
    queue,
    owner: `late-${w.id}`,
    attempt: (firing, since) => runs.attempt(firing, since),
  });
  const runs = createRoutineRunner({
    routineStore: store,
    channelStore: {
      get: async () => ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }),
      signalBusy: async () => {},
      recordActivity: async (
        _o: unknown,
        _c: unknown,
        line: { text: string },
      ) => {
        await moments.recording?.();
        said.push(line.text);
      },
    } as never,
    board,
    accessRevokedOf: (userId) => accessLost(database, userId),
    conversation: { hold: (on) => runner.hold(on), keep: firings.keep },
    runTurn: turn,
  });
  const routineId = `r-${w.id}`;
  let runId = "";
  return {
    agent,
    said: async () => said,
    why: () =>
      runAsTenant(w.id, async () => {
        const [run] = await database
          .select({ why: routineRuns.error })
          .from(routineRuns)
          .where(eq(routineRuns.id, runId));
        return run?.why;
      }),
    ask: async () => {
      await runAsTenant(w.id, async () => {
        await database
          .insert(routines)
          .values({
            id: routineId,
            ownerUserId: w.id,
            agentId: w.bot,
            channelId: `c-${w.id}`,
            instruction: "每天去商城提交订单",
            cron: "0 9 * * *",
            nextRunAt: new Date(Date.now() + 3_600_000),
            signedInWith: "own",
          })
          // 管理员停用时关掉的，恢复以后由本人自己打开。
          .onConflictDoUpdate({ target: routines.id, set: { enabled: true } });
        ({ runId } = await store.insertRun(routineId));
      });
      const others = queued
        ? await runAsTenant(w.id, () =>
            runner.hold({
              threadId: `thread-${w.id}`,
              runId: randomUUID(),
              agentId: w.bot,
            }),
          )
        : undefined;
      await asPlatform(() => runs.run(runId));
      if (!others) return;
      await others.release();
      await turnTo(w, async () => Promise.all(await firings.tick()));
    },
  };
}

/** 别的员工转给他的一件，答案要带回问的那段对话。 */
function handedOver(w: World, moments: Moments) {
  const { agent, build } = employee(w, moments);
  const hops = hopsOf(w, {
    agentFor: build,
    runner,
    board,
    released: moments.recording,
  });
  return {
    agent,
    said: () =>
      runAsTenant(w.id, async () =>
        (
          await database
            .select({ payload: workItems.payload })
            .from(workItems)
            .where(
              and(eq(workItems.tenantId, w.id), like(workItems.key, "relay:%")),
            )
        ).map(({ payload }) => String(payload.answer)),
      ),
    why: async () => (await itemOf(w, HANDOFF_KIND))?.why,
    ask: async () => {
      await hops.offer({
        fromBotId: `${w.id}-asker`,
        threadId: `asking-${w.id}`,
      });
      await turnTo(w, hops.sweep);
    },
  };
}
function hopsOf(
  w: World,
  {
    released,
    sayStopped,
    queue: from = queue,
    ...deps
  }: {
    agentFor: () => Promise<SaysAll>;
    queue?: typeof queue;
    runner: PostgresAgentRunner;
    board: typeof board;
    released?: () => Promise<void>;
    sayStopped?: () => Promise<boolean>;
  },
) {
  const hops = createHandoffRunner({
    queue: from,
    ...(sayStopped ? { sayStopped, busyRetryFirstMs: 10 } : {}),
    putBackIsVoid: (userId, ref) => voidPutBack(database, userId, ref),
    owner: `late-${w.id}`,
    limit: 1,
    sign: () => "signed",
    auditStore: { insert: async () => {} } as never,
    delivery: createHandoffDelivery({
      admission: serverTurnAdmission,
      history: async () => [],
      newRunId: () => randomUUID(),
      mintThreadId: () => `answering-${randomUUID()}`,
      lock: heldLock(
        {
          acquire: async ({ runId }: { runId: string }) => ({ runId }),
          renew: async () => {},
          release: async () => released?.(),
        },
        (on) => deps.runner.hold(on),
      ),
      busyWaitMs: 0,
      ...deps,
    } as never),
  });
  return {
    sweep: hops.sweep,
    offer: async (work: Record<string, unknown>) => {
      const key = `asked-${randomUUID()}:${w.bot}`;
      await runAsTenant(w.id, () =>
        queue.offer({
          kind: HANDOFF_KIND,
          key,
          payload: {
            toBotId: w.bot,
            actorId: w.id,
            runId: key,
            depth: 1,
            task: "把订单提交了",
            ...work,
          },
        }),
      );
    },
  };
}

const ENTRIES = [
  ["派活", dispatched],
  ["例行任务", fired],
  ["等到对话空了才做的例行任务", (w, m) => fired(w, m, true)],
  ["转交", handedOver],
] as const satisfies [string, (w: World, moments: Moments) => unknown][];

for (const [what, entry] of ENTRIES)
  for (const early of [false, true])
    test(`${what}的一轮说完了，${early ? "收尾时停用，正在记结果时恢复" : "正在记结果时停用又恢复"}：照实记做完，不叫人重做`, async () => {
      const w = await world("mail");
      const work = entry(w, {
        closing: async () => {
          if (!early) return;
          // 说完的那一刻问的「停用过没有」答了，才算停用以前就说完的。
          await until(
            async () => endingInTime().refs,
            (refs) => refs.length > 0,
          );
          await w.ban();
        },
        recording: async () => {
          if (!early) await w.ban();
          await w.back();
        },
      });
      await work.ask();
      expect(await boardOf(w)).toEqual({
        cards: [{ status: "awaiting_review", why: null }],
        counted: 1,
      });
      expect({ said: await work.said(), why: await work.why() }).toEqual({
        said: [DONE],
        why: null,
      });
    }, 30_000);

for (const [what, entry] of ENTRIES)
  for (const dropped of [false, true])
    test(`${what}的一轮说完了，${dropped ? "那一刻问的正好断线没问成，停用又马上恢复" : "停用又马上恢复，说完时问的这才查到"}：照实记做完，不叫人重做`, async () => {
      const w = await world("mail");
      const work = entry(w, {
        saying: lastWords.ask,
        closing: async () => {
          if (dropped) {
            lastWords.drop();
            await Bun.sleep(0);
          }
          await w.ban();
          await w.back();
          lastWords.answer();
        },
      });
      await work.ask();
      expect(await boardOf(w)).toEqual({
        cards: [{ status: "awaiting_review", why: null }],
        counted: 1,
      });
      expect({ said: await work.said(), why: await work.why() }).toEqual({
        said: [DONE],
        why: null,
      });
    }, 30_000);

for (const [what, entry] of ENTRIES)
  for (const back of ["马上恢复", "过后才恢复"] as const)
    test(`${what}的卡开了，正在组装员工时停用，${back}：没开工，次数退回，写明作废；再交代一遍只算一次`, async () => {
      const w = await world("mail");
      let first = true;
      const work = entry(w, {
        building: async () => {
          if (!first) return;
          first = false;
          await w.ban();
          if (back === "马上恢复") await w.back();
        },
      });
      await work.ask();
      if (back === "过后才恢复") await w.back();
      const voided = { status: "failed", why: VOIDED_REASON } as const;
      expect(work.agent.ran).toBe(0);
      expect(await work.why()).toBe(VOIDED_REASON);
      expect(await boardOf(w)).toEqual({ cards: [voided], counted: 0 });
      await work.ask();
      expect(work.agent.ran).toBe(1);
      const { cards, counted } = await boardOf(w);
      expect(cards).toContainEqual({ status: "awaiting_review", why: null });
      expect(cards).toContainEqual(voided);
      expect(counted).toBe(1);
    }, 30_000);

/** 卡开了、正要开始，本人先在这段对话里说了一句：让他先说，这一轮放回去等，卡先收了。 */
function interrupted(w: World) {
  const person = new SaysHalf({ agentId: w.bot });
  const agent = new SaysAll({ agentId: w.bot });
  let theirs: Promise<unknown> | undefined;
  const watched: typeof board = {
    ...board,
    opened: async (card) => {
      const id = await board.opened(card);
      if (theirs) return id;
      theirs = turnOf(async () => person)({
        ownerUserId: w.id,
        routineId: "chat",
        agentId: w.bot,
        threadId: `thread-${w.id}`,
        instruction: "先帮我看这个",
        cardOwnedByCaller: true,
      });
      await person.half;
      return id;
    },
  };
  const here = new PostgresAgentRunner(database, watched);
  const turnOf = (buildAgentFor: () => Promise<SaysAll>) =>
    createTurnRunner({ ...w.ports, runner: here as never, buildAgentFor });
  /** 队列把这件活交出来的那一刻，只插一次手。 */
  const claimed: { once?: () => Promise<void> } = {};
  /** 组装员工的那一刻，只插一次手。 */
  const building: { once?: () => Promise<void> } = {};
  const build = async () => {
    const now = building.once;
    building.once = undefined;
    await now?.();
    return agent;
  };
  return {
    agent,
    build,
    claimed,
    building,
    queue: {
      ...queue,
      claim: async (input: Parameters<typeof queue.claim>[0]) => {
        const items = await queue.claim(input);
        const now = claimed.once;
        claimed.once = undefined;
        await now?.();
        return items;
      },
    },
    board: watched,
    runner: here,
    turn: turnOf(build),
    /** 本人那一轮说完了。 */
    theySpoke: async () => {
      person.goOn();
      await theirs;
    },
  };
}
type Interrupted = ReturnType<typeof interrupted>;
type Sweep = () => Promise<unknown>;
const PUT_BACK = [
  [
    "到点的跟进",
    WAKE_UP_KIND,
    async (w: World, { runner, turn, queue }: Interrupted) => {
      const store = createWakeUpStore(database);
      await runAsTenant(w.id, () =>
        store.schedule({
          ownerUserId: w.id,
          agentId: w.bot,
          channelId: null,
          reason: "看看订单",
          dueAt: new Date(Date.now() + 3_600_000),
        } as never),
      );
      const followUps = createWakeUpRunner({
        queue,
        store,
        owner: `late-${w.id}`,
        actorFor: async (id) => ({ id, role: "user" }) as never,
        channels: {
          get: async () => null,
          direct: async () =>
            ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }) as never,
          recordActivity: async () => {},
        },
        hold: (on) => runner.hold(on),
        putBackIsVoid: (userId, ref) => voidPutBack(database, userId, ref),
        runTurn: turn,
      });
      return followUps.sweep;
    },
  ],
  [
    "转交没有回音、要说给本人听的一句",
    HANDOFF_KIND,
    async (w: World, { build, ...deps }: Interrupted) => {
      const hops = hopsOf(w, { ...deps, agentFor: build });
      await hops.offer({
        fromBotId: `${w.id}-asked`,
        threadId: `thread-${w.id}`,
        answerIn: `thread-${w.id}`,
      });
      return hops.sweep;
    },
  ],
] as const;

const PUT_BACK_VOID = [
  [
    "等的时候停用又恢复",
    async (w: World) => {
      await w.ban();
      await w.back();
    },
  ],
  [
    "停用期间又轮到它，过后才恢复",
    async (w: World, sweep: Sweep) => {
      await w.ban();
      await turnTo(w, sweep);
      await w.back();
    },
  ],
  [
    "刚被领走，还没开始，停用又恢复",
    async (w: World, sweep: Sweep, work: Interrupted) => {
      work.claimed.once = async () => {
        await w.ban();
        await w.back();
      };
      await turnTo(w, sweep);
    },
  ],
  ...(
    [
      ["又恢复", false],
      ["过后才恢复", false],
      ["又恢复", true],
      ["过后才恢复", true],
    ] as const
  ).map(
    ([back, busy]) =>
      [
        `又轮到它，${busy ? "本人那边还没说完，" : ""}员工还没开口就停用，${back}`,
        async (w: World, sweep: Sweep, work: Interrupted) => {
          work.building.once = async () => {
            await w.ban();
            if (back === "又恢复") await w.back();
          };
          await turnTo(w, sweep);
          if (back !== "又恢复") await w.back();
        },
        busy,
      ] as const,
  ),
] as const;

for (const [what, kind, start] of PUT_BACK)
  for (const [how, off, busy] of PUT_BACK_VOID) {
    // 跟进先占住对话才组装员工，占不到又放回去，走不到这里。
    if (busy && kind === WAKE_UP_KIND) continue;
    test(`${what}，卡开了又放回去等对话空出来，${how}：次数退回，收了的卡写明作废`, async () => {
      const w = await world("mail");
      const work = interrupted(w);
      const sweep = await start(w, work);
      await turnTo(w, sweep);
      if (!busy) await work.theySpoke();
      // 放回去等，不算试过；卡收了，先没写原因。
      expect(await itemOf(w, kind)).toMatchObject({ over: null, attempts: 0 });
      expect(await boardOf(w)).toEqual({
        cards: [{ status: "failed", why: null }],
        counted: 1,
      });
      await off(w, sweep, work);
      // 本人那一轮碰上这次停用，说完没有都行。
      if (busy) await work.theySpoke().catch(() => {});
      expect((await itemOf(w, kind))?.over).toBeInstanceOf(Date);
      expect(work.agent.ran).toBe(0);
      expect(await boardOf(w)).toEqual({
        cards: [{ status: "failed", why: VOIDED_REASON }],
        counted: 0,
      });
    }, 30_000);
  }

for (const [what, kind, start] of PUT_BACK)
  test(`${what}，卡开了，正给本人让路时停用又恢复：次数退回，收了的卡写明作废`, async () => {
    const w = await world("mail");
    const work = interrupted(w);
    const sweep = await start(w, work);
    const { opened } = work.board;
    work.board.opened = async (card) => {
      const id = await opened(card);
      await w.ban();
      await w.back();
      return id;
    };
    await turnTo(w, sweep);
    // 本人那一轮也停在这次停用上。
    await expect(work.theySpoke()).rejects.toThrow("cancelled");
    expect((await itemOf(w, kind))?.over).toBeInstanceOf(Date);
    expect(work.agent.ran).toBe(0);
    expect(await boardOf(w)).toEqual({
      cards: [{ status: "failed", why: VOIDED_REASON }],
      counted: 0,
    });
  }, 30_000);

for (const how of ["停用期间又轮到它", "没轮到就恢复了"] as const)
  test(`转交正做着时熊宝账号断开，那段对话正忙，还没说给本人听，整个账号又停用，${how}：员工做过了，次数不退`, async () => {
    const w = await world("bound");
    const agent = new SaysHalf({ agentId: w.bot });
    agent.abortRun = () => agent.goOn();
    const hops = hopsOf(w, {
      agentFor: async () => agent,
      runner,
      board,
      sayStopped: async () => false,
    });
    await hops.offer({
      fromBotId: `${w.id}-asker`,
      threadId: `asking-${w.id}`,
    });
    const swept = turnTo(w, hops.sweep);
    await agent.half;
    await w.bear(true);
    await runner.stopTenant(w.id, { keepOwn: true });
    await swept;
    expect(await itemOf(w, HANDOFF_KIND)).toMatchObject({ over: null });
    await w.ban();
    if (how === "停用期间又轮到它") await turnTo(w, hops.sweep);
    await w.back();
    expect((await itemOf(w, HANDOFF_KIND))?.over).toBeInstanceOf(Date);
    expect(agent.ran).toBe(1);
    expect((await boardOf(w)).counted).toBe(1);
  }, 30_000);
