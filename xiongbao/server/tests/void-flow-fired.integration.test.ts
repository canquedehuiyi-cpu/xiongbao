/**
 * 到点起一个 WakerFlow：这一次到点，流程起来了就记好了，各步在后台接着做。还没做完的那一步仍算正在跑，停用过没有问得到，
 * 恢复以后不能再替他接活、交付；整个流程做完，哪一步都不再留着。
 *
 * 真的：数据库、自动任务和它的执行器、流程、对话运行器、停用和恢复。假的：员工说的话。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createAutomationStore } from "../src/automations/store";
import { createAutomationTargetRegistry } from "../src/automations/types";
import {
  createWakerAutomationExecutor,
  wakerflowAutomationTarget,
} from "../src/automations/waker-executor";
import { configureTurnArtifacts } from "../src/computer/turn-artifacts";
import { automationFirings, groupTaskRuns } from "../src/db/schema";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { createTurnRunner } from "../src/routines/run-turn";
import { runAsTenant } from "../src/tenant/context";
import { VOIDED_REASON } from "../src/tenant/voided";
import {
  accessLostSince,
  endingInTime,
  recording,
} from "../src/threads/stopped-runs";
import { createWakerFlowStore } from "../src/wakerflows/store";
import {
  board,
  COMPUTER,
  database,
  listingFiles,
  SaysAll,
  SaysHalf,
  setUp,
  tearDown,
  type World,
  world,
} from "./support/parked-world";

beforeAll(setUp);
afterAll(tearDown);

const turnOf = (w: World, agent: SaysAll) =>
  createTurnRunner({
    ...w.ports,
    buildAgentFor: async () => agent,
    toolsForTurn: async () => [COMPUTER],
  });
/** 这些轮次里，还算停用以前就做完、正在收尾的。 */
const ending = (runs: readonly string[]) =>
  endingInTime().refs.filter((ref) => runs.includes(ref));
type Executor = Parameters<typeof createWakerAutomationExecutor>[0];
type Moment = () => unknown;

/** 自动任务到了点，从头做到这一次记好，答它怎么收的尾。`recording`：正要记好。 */
async function fires(
  w: World,
  target: Parameters<
    ReturnType<typeof createAutomationStore>["create"]
  >[0]["target"],
  { recording, ...does }: { recording?: Moment } & Partial<Executor>,
) {
  const executors = createAutomationTargetRegistry();
  if (does.wakerflows)
    executors.register(wakerflowAutomationTarget(does.wakerflows));
  const store = createAutomationStore(database, { executors });
  const executor = createWakerAutomationExecutor({
    store: {
      ...store,
      finishFiring: async (...firing) => {
        await recording?.();
        return store.finishFiring(...firing);
      },
    },
    board,
    channels: {
      forAutomation: async () =>
        ({ id: `c-${w.id}`, threadId: `thread-${w.id}` }) as never,
      recordActivity: async () => {},
    },
    actorFor: async (id) => ({ id, role: "user" }),
    runTurn: async () => {
      throw new Error("起流程用不到这里");
    },
    ...does,
  });
  return runAsTenant(w.id, async () => {
    const automation = await store.create({ name: "每天提交订单", target });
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
    await executor.run(begun.firing);
    const [firing] = await database
      .select({
        status: automationFirings.status,
        why: automationFirings.error,
      })
      .from(automationFirings)
      .where(eq(automationFirings.id, begun.firing.id));
    return firing;
  });
}

/** 到点起的一个两步流程。`recording`：流程起来了，正要记好这一次到点；`starting`：一步正要开始。 */
async function scheduled(
  w: World,
  agent: SaysAll,
  { recording, starting }: { recording?: Moment; starting?: Moment },
) {
  const { id, bot } = w;
  const own = <T>(work: () => Promise<T>) => runAsTenant(id, work);
  const canUse = async () => true;
  const steps: string[] = [];
  const speak = createPipelineStepRunner({ runTurn: turnOf(w, agent) });
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    executeStep: async (call) => {
      steps.push(call.stepRunRef);
      await starting?.();
      return speak(call);
    },
  });
  const driven = Promise.withResolvers<{ runId: string }>();
  const flows = createWakerFlowStore({
    database,
    pipeline,
    board,
    canUse,
    drive: (run) => {
      const done = pipeline.advance(run);
      driven.resolve(done.then(() => run));
    },
  });
  const step = { agentId: bot, instruction: "把订单提交了" };
  const flow = await own(async () => {
    const made = await flows.create(id, { idea: "订单" });
    return flows.save(id, id, made.id, {
      revision: 0,
      plan: {
        name: "订单",
        description: "",
        members: [{ agentId: bot, role: "销售" }],
        inputs: [],
        steps: [
          { ...step, id: "a", inputKeys: [], outputKey: "x" },
          { ...step, id: "b", inputKeys: ["x"], outputKey: "y" },
        ],
      },
    });
  });
  return {
    steps,
    fire: () =>
      fires(
        w,
        { kind: "wakerflow", flowId: flow.id },
        { recording, wakerflows: flows },
      ),
    /** 流程从头做到停下，每一步怎么样了。 */
    over: async () => {
      const { runId } = await driven.promise;
      const run = await own(() => flows.run(id, flow.id, runId));
      return {
        status: run.status,
        steps: run.steps.map(({ state, error }) => [state, error ?? null]),
      };
    },
  };
}

for (const when of ["还在说", "说完了、正在收尾"] as const)
  test(`这一次到点记好的时候，第一步${when}，随后停用又恢复：仍算正在跑，流程作废，不往下做`, async () => {
    const w = await world("mail");
    const half = new SaysHalf({ agentId: w.bot });
    const files = listingFiles();
    const speaking = when === "还在说";
    if (!speaking) half.goOn();
    const there = speaking ? half.half : files.listing;
    try {
      const flow = await scheduled(w, half, {});
      await flow.fire();
      await there;
      await w.ban();
      await w.back();
      const [step = ""] = flow.steps;
      expect({
        lost: await accessLostSince(step),
        ending: ending(flow.steps),
      }).toEqual({ lost: true, ending: speaking ? [] : [step] });
      half.goOn();
      files.release();
      expect(await flow.over()).toEqual({
        status: "failed",
        steps: [
          ["failed", VOIDED_REASON],
          ["pending", null],
        ],
      });
      expect(ending(flow.steps)).toEqual([]);
      expect(half.ran).toBe(1);
    } finally {
      half.goOn();
      files.release();
      configureTurnArtifacts(undefined);
    }
  }, 30_000);

test("这一次到点先记好了，各步才开始，没有停用：整个流程做完，哪一步都不再算正在跑", async () => {
  const w = await world("mail");
  const fired = Promise.withResolvers<void>();
  const flow = await scheduled(w, new SaysAll({ agentId: w.bot }), {
    starting: () => fired.promise,
  });
  await flow.fire();
  fired.resolve();
  expect(await flow.over()).toEqual({
    status: "done",
    steps: [
      ["done", null],
      ["done", null],
    ],
  });
  expect(flow.steps).toHaveLength(2);
  expect(ending(flow.steps)).toEqual([]);
}, 30_000);

test("到点的是一位员工，话说完了，正要记好这一次到点时停用又恢复：照实记做完（对照）", async () => {
  const w = await world("mail");
  const fired = await fires(
    w,
    { kind: "waker", agentId: w.bot },
    {
      recording: async () => {
        await w.ban();
        await w.back();
      },
      runTurn: turnOf(w, new SaysAll({ agentId: w.bot })),
    },
  );
  expect({ fired, cards: await w.cards() }).toEqual({
    fired: { status: "succeeded", why: null },
    cards: [{ status: "awaiting_review", why: null }],
  });
}, 30_000);

for (const late of [false, true])
  test(`领来的一件活${late ? "都记好以后，它又叫起来的一轮：自己收了尾就不再算正在跑" : "自己的那一轮：收了尾还算，到都记好为止（对照）"}`, async () => {
    const w = await world("mail");
    const runId = randomUUID();
    const go = Promise.withResolvers<void>();
    const { during, recorded } = recording();
    const turn = turnOf(w, new SaysAll({ agentId: w.bot }));
    // 在领活的那一处里叫起来，放开了才开始。
    const start = async () => {
      await go.promise;
      await turn({
        ownerUserId: w.id,
        routineId: "work",
        agentId: w.bot,
        threadId: `thread-${w.id}`,
        instruction: "把订单提交了",
        runId,
        cardOwnedByCaller: true,
      });
    };
    const said = runAsTenant(w.id, () => during(start));
    if (late) recorded();
    go.resolve();
    await said;
    expect(ending([runId])).toEqual(late ? [] : [runId]);
    recorded();
    expect(ending([runId])).toEqual([]);
  }, 30_000);

for (const [when, became] of [
  ["流程已经做完、还没记到这一次上", { status: "succeeded", why: null }],
  ["第一步还在说", { status: "skipped", why: VOIDED_REASON }],
] as const)
  test(`${when}，随后停用又恢复：这一次记成 ${became.status}，不多算一次失败`, async () => {
    const w = await world("mail");
    const half = new SaysHalf({ agentId: w.bot });
    const over = became.status === "succeeded";
    if (over) half.goOn();
    try {
      const flow = await scheduled(w, half, {});
      await flow.fire();
      await (over ? flow.over() : half.half);
      await w.ban();
      await w.back();
      const store = createAutomationStore(database);
      const only: Partial<Executor> = { store };
      await createWakerAutomationExecutor(only as Executor).settleFlows();
      await runAsTenant(w.id, async () => {
        const firings = await database
          .select({
            automationId: automationFirings.automationId,
            status: automationFirings.status,
            why: automationFirings.error,
          })
          .from(automationFirings)
          .where(eq(automationFirings.tenantId, w.id));
        expect(firings.map(({ status, why }) => ({ status, why }))).toEqual([
          became,
        ]);
        expect(
          await store.consecutiveFailures(firings[0]?.automationId ?? ""),
        ).toBe(0);
      });
    } finally {
      half.goOn();
    }
  }, 30_000);

test("流程的最后一步正好在恢复的那一刻写完：这一次记成做完，不算作废", async () => {
  const w = await world("mail");
  const half = new SaysHalf({ agentId: w.bot });
  try {
    const flow = await scheduled(w, half, {});
    await flow.fire();
    await half.half;
    await w.ban();
    const written = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    // 和 `writeRun` 一样在一笔事务里写完，还没提交，恢复就进来了：它等的正是这一行。
    const last = runAsTenant(w.id, () =>
      database.transaction(async (tx) => {
        await tx
          .update(groupTaskRuns)
          .set({ status: "done", updatedAt: new Date() })
          .where(eq(groupTaskRuns.tenantId, w.id));
        written.resolve();
        await commit.promise;
      }),
    );
    await written.promise;
    const back = w.back();
    await Bun.sleep(300);
    commit.resolve();
    await last;
    await back;
    const store = createAutomationStore(database);
    const only: Partial<Executor> = { store };
    await createWakerAutomationExecutor(only as Executor).settleFlows();
    const firings = await runAsTenant(w.id, () =>
      database
        .select({
          status: automationFirings.status,
          why: automationFirings.error,
        })
        .from(automationFirings)
        .where(eq(automationFirings.tenantId, w.id)),
    );
    expect(firings).toEqual([{ status: "succeeded", why: null }]);
  } finally {
    half.goOn();
  }
}, 30_000);
