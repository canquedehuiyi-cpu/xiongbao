import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { WakerFlowPlan } from "../../shared/wakerflows";
import {
  type AutomationFiring,
  createAutomationStore,
} from "../src/automations/store";
import { ABANDONED_FIRING_MS } from "../src/automations/sweep";
import { createAutomationTargetRegistry } from "../src/automations/types";
import {
  AUTOMATION_BREAKER_LIMIT,
  AUTOMATION_FLOW_ABORTED,
  AUTOMATION_FLOW_WAITING,
  createWakerAutomationExecutor,
  type WakerAutomationExecutorDeps,
  wakerflowAutomationTarget,
} from "../src/automations/waker-executor";
import { NOBODY_CAME } from "../src/computer/nobody-came";
import { createDatabase } from "../src/db/client";
import {
  agents,
  automationFirings,
  automations,
  automationTriggers,
  flowRunEvents,
  groupTaskRuns,
  groupTaskTemplates,
  tasks,
  wakerFlowRequests,
  wakerFlows,
  wakerGroups,
} from "../src/db/schema";
import { reapAbandonedPipelineRuns } from "../src/pipeline/reap";
import {
  createPipelineStore,
  type PipelineStepRunner,
} from "../src/pipeline/store";
import { QuotaExceeded } from "../src/quota/limits";
import { ABANDONED_RUN_MS } from "../src/routines/sweep";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import {
  FLOW_STEP_INTERRUPTED,
  recoverInterruptedFlowRuns,
} from "../src/wakerflows/recovery";
import { createWakerFlowStore } from "../src/wakerflows/store";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * What an automation says about the WakerFlow run it started, on real PostgreSQL under row-level security:
 * the real automation store, run-start path, pipeline and board, with a step runner that is told how each
 * step ends. No model is reached. The start itself is `automation-waker-executor.test.ts`'s.
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const tenants: string[] = [];

afterAll(async () => {
  for (const tenantId of tenants) {
    await runAsTenant(tenantId, async () => {
      for (const table of [
        automationFirings,
        automationTriggers,
        automations,
        flowRunEvents,
        tasks,
        groupTaskRuns,
        groupTaskTemplates,
        wakerFlowRequests,
        wakerFlows,
        wakerGroups,
        agents,
      ])
        await database.delete(table).where(eq(table.tenantId, tenantId));
    });
  }
  await database.$client.close();
});

type StepAnswer = Awaited<ReturnType<PipelineStepRunner>>;
const DONE: StepAnswer = { status: "done", output: "写好了" };
const BROKEN: StepAnswer = { status: "failed", error: "对账的表打不开。" };
const ASKS: StepAnswer = { status: "awaiting_action", question: "发给谁？" };

/** One person with a coworker, a board and the stores a server builds over them. */
async function person() {
  const tenantId = `flowresult-${randomUUID()}`;
  tenants.push(tenantId);
  const agentId = `${tenantId}-writer`;
  const as = <T>(run: () => Promise<T>) => runAsTenant(tenantId, run);
  await as(() =>
    database.insert(agents).values({
      id: agentId,
      tenantId,
      name: "小写",
      type: "built_in",
      configuration: {},
    }),
  );
  const board = createTaskProjector(database);
  const canUse = async (actor: string, id: string) =>
    actor === tenantId && id === agentId;
  /** How the next steps end, by the step's own instruction; `DONE` unless told. */
  const answers = new Map<string, () => Promise<StepAnswer>>();
  const ran: string[] = [];
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    executeStep: async ({ instruction }) => {
      const asked = instruction.split("\n")[0] ?? "";
      ran.push(asked);
      return (await answers.get(asked)?.()) ?? DONE;
    },
  });
  const drives: Promise<unknown>[] = [];
  const flows = createWakerFlowStore({
    database,
    pipeline,
    board,
    canUse,
    drive: (run) => {
      // A driver that died is the restart's to find, as it is for the server.
      drives.push(pipeline.advance(run).catch(() => undefined));
    },
  });
  /** Until every run that is still being driven has ended or stopped. */
  const drained = async () => {
    for (let seen = -1; seen !== drives.length; ) {
      seen = drives.length;
      await Promise.all(drives);
    }
  };
  const registry = createAutomationTargetRegistry();
  registry.register(wakerflowAutomationTarget(flows));
  const store = createAutomationStore(database, { executors: registry });
  const executor = (deps: Partial<WakerAutomationExecutorDeps> = {}) =>
    createWakerAutomationExecutor({
      store,
      channels: {} as WakerAutomationExecutorDeps["channels"],
      actorFor: async (id) => ({ id, role: "user" }),
      runTurn: async () => {
        throw new Error("A WakerFlow firing runs no turn of its own.");
      },
      board,
      wakerflows: flows,
      ...deps,
    });

  const save = async (name: string, steps: WakerFlowPlan["steps"]) => {
    const created = await flows.create(tenantId, { idea: name });
    return await flows.save(tenantId, tenantId, created.id, {
      revision: 0,
      plan: {
        name,
        description: "",
        members: [{ agentId, role: "撰写" }],
        inputs: [],
        steps,
      },
    });
  };
  /** A Flow of steps one after another, each named by what its coworker is told. */
  const flow = (name: string, ...instructions: string[]) =>
    save(
      name,
      instructions.map((instruction, at) => ({
        id: `s${at + 1}`,
        agentId,
        instruction,
        inputKeys: [],
        outputKey: `o${at + 1}`,
      })),
    );
  const automate = async (flowId: string, maxRuns?: number) => {
    const automation = await as(() =>
      store.create({
        name: "每日对账",
        target: { kind: "wakerflow", flowId },
        ...(maxRuns ? { maxRuns } : {}),
      }),
    );
    const { trigger } = await as(() =>
      store.addTrigger(automation.id, {
        kind: "schedule",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      }),
    );
    return { id: automation.id, triggerId: trigger.id };
  };
  const begin = async (automation: { id: string; triggerId: string }) => {
    const begun = await as(() =>
      store.beginFiring({
        automationId: automation.id,
        triggerId: automation.triggerId,
        externalId: `test:${randomUUID()}`,
        fingerprint: "test",
      }),
    );
    if (begun.status !== "started") throw new Error(begun.status);
    return begun.firing;
  };
  /** It fires: the run is started, and driven for as far as it goes. */
  const fire = async (automation: { id: string; triggerId: string }) => {
    const firing = await begin(automation);
    await executor().run(firing);
    return firing;
  };
  const runOf = async (firing: { id: string }) => {
    const [request] = await as(() =>
      database
        .select({ runId: wakerFlowRequests.runId })
        .from(wakerFlowRequests)
        .where(eq(wakerFlowRequests.requestId, firing.id)),
    );
    if (!request?.runId) throw new Error("No run was registered.");
    return request.runId;
  };
  /** Until the run it started has ended or stopped, with others still going. */
  const ended = async (firing: { id: string }) => {
    const runId = await runOf(firing);
    for (;;) {
      const [run] = await as(() =>
        database
          .select({ status: groupTaskRuns.status })
          .from(groupTaskRuns)
          .where(eq(groupTaskRuns.id, runId)),
      );
      if (run && run.status !== "running") return;
      await Bun.sleep(5);
    }
  };
  /** What the page shows of it: the list's row, and its run history. */
  const listed = async (automation: { id: string }) =>
    (await as(() => store.list())).find((row) => row.id === automation.id);
  const history = async (automation: { id: string }) =>
    (await as(() => store.listFirings(automation.id, 50))).map(
      ({ status, error, finishedAt }) => ({
        status,
        error,
        ended: finishedAt !== null,
      }),
    );
  const failures = (automation: { id: string }) =>
    as(() => store.consecutiveFailures(automation.id));
  const cards = (runRef: string) =>
    as(() => database.select().from(tasks).where(eq(tasks.runRef, runRef)));
  const breakerCards = async () =>
    (
      await as(() =>
        database.select().from(tasks).where(eq(tasks.tenantId, tenantId)),
      )
    ).filter(
      (card) =>
        (card.deliverableRef as { kind?: string } | null)?.kind ===
        "circuit_breaker",
    );
  return {
    tenantId,
    agentId,
    as,
    board,
    answers,
    ran,
    pipeline,
    drained,
    store,
    executor,
    settle: () => executor().settleFlows(),
    save,
    flow,
    automate,
    begin,
    fire,
    runOf,
    ended,
    listed,
    history,
    failures,
    cards,
    breakerCards,
  };
}

/** A step that is still at it until it is told how it ends. */
function held() {
  let end: (answer: StepAnswer) => void = () => undefined;
  const answer = new Promise<StepAnswer>((resolve) => {
    end = resolve;
  });
  return { answer: () => answer, end };
}

describe("a firing that started a WakerFlow run ends as the run does", () => {
  test("it is under way for as long as the run is, and only then succeeded", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", step.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    await p.fire(automation);
    await p.settle();
    expect((await p.listed(automation))?.lastRun?.status).toBe("running");
    expect(await p.history(automation)).toEqual([
      { status: "running", error: null, ended: false },
    ]);

    step.end(DONE);
    await p.drained();
    await p.settle();
    expect((await p.listed(automation))?.lastRun?.status).toBe("succeeded");
    expect(await p.history(automation)).toEqual([
      { status: "succeeded", error: null, ended: true },
    ]);
  });

  test("a failed run is a failed firing, with what its step said", async () => {
    const p = await person();
    p.answers.set("对账", async () => BROKEN);
    const automation = await p.automate(
      (await p.flow("对账流程", "取数", "对账", "汇总")).id,
    );
    const firing = await p.fire(automation);
    await p.drained();
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "failed", error: "对账的表打不开。", ended: true },
    ]);
    expect(await p.listed(automation)).toMatchObject({
      enabled: true,
      breakerTripped: false,
      lastRun: { status: "failed" },
    });
    expect(await p.failures(automation)).toBe(1);
    // The run has its card already; one failure opens no other.
    expect(await p.cards(firing.id)).toEqual([]);

    // Written once: another server that read the same end finds it closed, and counts nothing.
    expect(
      await p.as(() => p.store.recordFlowFiring(firing.id, "succeeded")),
    ).toBe(false);
    await p.settle();
    expect(await p.failures(automation)).toBe(1);
  });

  test("ten failed runs in a row switch it off and say so, and switching it back on starts the count again", async () => {
    const p = await person();
    p.answers.set("对账", async () => BROKEN);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    const failOnce = async () => {
      const firing = await p.fire(automation);
      await p.drained();
      await p.settle();
      return firing;
    };
    for (let n = 1; n < AUTOMATION_BREAKER_LIMIT; n += 1) await failOnce();
    expect(await p.listed(automation)).toMatchObject({
      enabled: true,
      breakerTripped: false,
    });
    expect(await p.breakerCards()).toEqual([]);

    const last = await failOnce();
    expect(await p.listed(automation)).toMatchObject({
      enabled: false,
      breakerTripped: true,
      lastRun: { status: "circuit_breaker" },
    });
    expect(await p.breakerCards()).toMatchObject([
      {
        runRef: last.id,
        title: "每日对账",
        status: "failed",
        source: "routine",
        triggerSource: "automation:schedule",
        deliverableRef: {
          kind: "circuit_breaker",
          automationId: automation.id,
          failures: AUTOMATION_BREAKER_LIMIT,
          reason: "对账的表打不开。",
        },
      },
    ]);

    await p.as(() => p.store.setEnabled(automation.id, true));
    await failOnce();
    expect(await p.listed(automation)).toMatchObject({
      enabled: true,
      breakerTripped: false,
    });
    expect(await p.failures(automation)).toBe(1);
  });

  test("runs that overlap and all fail switch it off once, however many end after that", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", step.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    const count = AUTOMATION_BREAKER_LIMIT * 2 + 1;
    for (let n = 0; n < count; n += 1) await p.fire(automation);
    await p.settle();
    expect(await p.failures(automation)).toBe(0);

    step.end(BROKEN);
    await p.drained();
    // Two servers look at the same moment.
    await Promise.all([p.settle(), p.settle()]);
    expect(await p.breakerCards()).toHaveLength(1);
    expect(await p.listed(automation)).toMatchObject({
      enabled: false,
      // The newest run ended after the one that tripped the breaker, and is still why it is off.
      breakerTripped: true,
      lastRun: { status: "failed" },
    });
    const ended = (await p.history(automation)).map((row) => row.status);
    expect(ended.filter((status) => status === "failed")).toHaveLength(
      count - 1,
    );
    expect(ended.filter((status) => status === "circuit_breaker")).toHaveLength(
      1,
    );

    // All of them ended before a person switched it back on, whichever started last: none is counted after.
    await p.as(() => p.store.setEnabled(automation.id, true));
    expect(await p.failures(automation)).toBe(0);
    await p.fire(automation);
    await p.drained();
    await p.settle();
    expect(await p.listed(automation)).toMatchObject({
      enabled: true,
      breakerTripped: false,
      lastRun: { status: "failed" },
    });
    expect(await p.failures(automation)).toBe(1);
    expect(await p.breakerCards()).toHaveLength(1);
  });

  test("one that started first and fails last switches it off, and is not counted again once it is back on", async () => {
    const p = await person();
    const slow = held();
    p.answers.set("对账", slow.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    const first = await p.fire(automation);
    while (!p.ran.includes("对账")) await Bun.sleep(5);
    p.answers.set("对账", async () => BROKEN);
    const failOnce = async () => {
      await p.ended(await p.fire(automation));
      await p.settle();
    };
    for (let n = 1; n < AUTOMATION_BREAKER_LIMIT; n += 1) await failOnce();
    expect(await p.failures(automation)).toBe(AUTOMATION_BREAKER_LIMIT - 1);
    expect((await p.listed(automation))?.enabled).toBe(true);

    slow.end(BROKEN);
    await p.drained();
    await p.settle();
    expect((await p.listed(automation))?.breakerTripped).toBe(true);
    expect((await p.breakerCards()).map((card) => card.runRef)).toEqual([
      first.id,
    ]);

    await p.as(() => p.store.setEnabled(automation.id, true));
    await failOnce();
    expect(await p.listed(automation)).toMatchObject({
      enabled: true,
      breakerTripped: false,
    });
    expect(await p.failures(automation)).toBe(1);
  });

  test("runs that ended between two looks count in the order they ended, whichever started first", async () => {
    const p = await person();
    const slow = held();
    p.answers.set("对账", slow.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    await p.fire(automation);
    while (!p.ran.includes("对账")) await Bun.sleep(5);
    p.answers.set("对账", async () => BROKEN);
    for (let n = 0; n < 3; n += 1) await p.ended(await p.fire(automation));
    // Not in the same millisecond as the last of those.
    await Bun.sleep(5);
    slow.end(DONE);
    await p.drained();
    await p.settle();
    expect((await p.history(automation)).map((row) => row.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "succeeded",
    ]);
    // The last thing that happened is that it worked.
    expect(await p.failures(automation)).toBe(0);
  });

  test("one that its person has switched off is not switched off again by what was still going", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", step.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    for (let n = 0; n < AUTOMATION_BREAKER_LIMIT; n += 1)
      await p.fire(automation);
    await p.as(() => p.store.setEnabled(automation.id, false));
    step.end(BROKEN);
    await p.drained();
    await p.settle();
    expect(await p.listed(automation)).toMatchObject({
      enabled: false,
      breakerTripped: false,
      lastRun: { status: "failed" },
    });
    expect(await p.failures(automation)).toBe(AUTOMATION_BREAKER_LIMIT);
    expect(await p.breakerCards()).toEqual([]);
  });

  test("one whose last run is under way is still said to have failed ten times in a row, once", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", step.answer);
    const count = AUTOMATION_BREAKER_LIMIT * 2 + 1;
    const automation = await p.automate(
      (await p.flow("对账流程", "对账")).id,
      count,
    );
    for (let n = 0; n < count; n += 1) await p.fire(automation);
    // Its runs are used up as the last one starts, and that is what switched it off so far.
    expect(await p.listed(automation)).toMatchObject({
      enabled: false,
      breakerTripped: false,
    });
    step.end(BROKEN);
    await p.drained();
    await p.settle();
    expect((await p.listed(automation))?.breakerTripped).toBe(true);
    expect(await p.breakerCards()).toHaveLength(1);
  });

  test("with the month's cards used up, the run's own card says that it was switched off", async () => {
    const p = await person();
    p.answers.set("对账", async () => BROKEN);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    const firings: AutomationFiring[] = [];
    for (let n = 0; n < AUTOMATION_BREAKER_LIMIT; n += 1)
      firings.push(await p.fire(automation));
    await p.drained();
    await p
      .executor({
        board: {
          opened: async () => {
            throw new QuotaExceeded("tasksPerMonth", 50, 50, "free");
          },
          finished: (input) => p.board.finished(input),
        },
      })
      .settleFlows();
    const told = await p.breakerCards();
    expect(told).toHaveLength(1);
    expect(told[0]?.runRef).toBe(await p.runOf(firings.at(-1) ?? { id: "" }));
    expect((await p.listed(automation))?.breakerTripped).toBe(true);
  });

  test("the last run it may have is written the same, and a run that ends after it was deleted troubles nobody", async () => {
    const p = await person();
    p.answers.set("对账", async () => BROKEN);
    const { id } = await p.flow("对账流程", "对账");
    const spent = await p.automate(id, 1);
    await p.fire(spent);
    await p.drained();
    await p.settle();
    expect(await p.listed(spent)).toMatchObject({
      enabled: false,
      runCount: 1,
      // Its runs are used up; the breaker is not why it is off.
      breakerTripped: false,
      lastRun: { status: "failed" },
    });

    const deleted = await p.automate(id);
    const firing = await p.fire(deleted);
    await p.drained();
    await p.as(() => p.store.softDelete(deleted.id));
    await p.settle();
    const [row] = await p.as(() =>
      database
        .select({ status: automationFirings.status })
        .from(automationFirings)
        .where(eq(automationFirings.id, firing.id)),
    );
    expect(row?.status).toBe("failed");
  });
});

describe("a run that stops for its person", () => {
  test("is neither done nor failed until they answer, and is under way again once they have", async () => {
    const p = await person();
    p.answers.set("问一句", async () => ASKS);
    const after = held();
    p.answers.set("发出去", after.answer);
    const automation = await p.automate(
      (await p.flow("发通知", "问一句", "发出去")).id,
    );
    const firing = await p.fire(automation);
    await p.drained();
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "waiting", error: AUTOMATION_FLOW_WAITING, ended: false },
    ]);
    expect(await p.failures(automation)).toBe(0);

    const runId = await p.runOf(firing);
    const { tenantId } = p;
    await p.pipeline.resume({ tenantId, runId, output: "老王", drive: false });
    const driving = p.pipeline.advance({ tenantId, runId });
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "running", error: null, ended: false },
    ]);
    after.end(DONE);
    await driving;
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "succeeded", error: null, ended: true },
    ]);
  });

  test("and then fails is a failure", async () => {
    const p = await person();
    p.answers.set("问一句", async () => ASKS);
    const automation = await p.automate((await p.flow("发通知", "问一句")).id);
    const firing = await p.fire(automation);
    await p.drained();
    await p.settle();
    await p.pipeline.resume({
      tenantId: p.tenantId,
      runId: await p.runOf(firing),
      error: "你没有同意，这一步没有做。",
    });
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "failed", error: "你没有同意，这一步没有做。", ended: true },
    ]);
    expect(await p.failures(automation)).toBe(1);
  });

  test("a nested WakerFlow: under way while it works, waiting only while it is the one asking", async () => {
    const p = await person();
    const working = held();
    p.answers.set("里面先做", working.answer);
    p.answers.set("里面再问", async () => ASKS);
    const inner = await p.flow("里面的流程", "里面先做", "里面再问");
    const outer = await p.save("外面的流程", [
      {
        id: "nest",
        kind: "flow",
        targetFlowId: inner.id,
        targetRevision: inner.revision,
        inputMap: {},
        outputKey: "inner",
        resultKey: "o2",
      },
    ]);
    const automation = await p.automate(outer.id);
    const firing = await p.fire(automation);
    const runId = await p.runOf(firing);
    const innerRun = async () => {
      const [row] = await p.as(() =>
        database
          .select({ id: groupTaskRuns.id, status: groupTaskRuns.status })
          .from(groupTaskRuns)
          .where(
            and(
              eq(groupTaskRuns.tenantId, p.tenantId),
              eq(groupTaskRuns.parentRunId, runId),
            ),
          ),
      );
      return row;
    };
    while (!p.ran.includes("里面先做")) await Bun.sleep(5);
    // The outer run is stopped for the inner one, which asks nobody anything.
    const [stopped] = await p.as(() =>
      database
        .select({ status: groupTaskRuns.status })
        .from(groupTaskRuns)
        .where(eq(groupTaskRuns.id, runId)),
    );
    expect(stopped?.status).toBe("awaiting_action");
    await p.settle();
    expect((await p.listed(automation))?.lastRun?.status).toBe("running");

    working.end(DONE);
    await p.drained();
    const asking = await innerRun();
    expect(asking?.status).toBe("awaiting_action");
    await p.settle();
    expect((await p.listed(automation))?.lastRun?.status).toBe("waiting");

    // Nobody came to the computer for the inner step: not done, but no step towards the breaker.
    await p.pipeline.resume({
      tenantId: p.tenantId,
      runId: asking?.id ?? "",
      error: NOBODY_CAME,
    });
    await p.drained();
    await p.settle();
    const [ended] = await p.history(automation);
    expect(ended?.status).toBe("failed");
    expect(ended?.error).toContain("里面的流程");
    expect(ended?.error).toContain(NOBODY_CAME);
    expect(await p.failures(automation)).toBe(0);
  });
});

describe("a run that is stopped", () => {
  test("by hand is said to be, and is no failure between two", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", async () => BROKEN);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    await p.fire(automation);
    await p.drained();
    p.answers.set("对账", step.answer);
    const stopped = await p.fire(automation);
    await p.pipeline.abort({
      tenantId: p.tenantId,
      runId: await p.runOf(stopped),
    });
    step.end(DONE);
    await p.drained();
    p.answers.set("对账", async () => BROKEN);
    await p.fire(automation);
    await p.drained();
    await p.settle();
    expect(await p.history(automation)).toEqual([
      { status: "failed", error: "对账的表打不开。", ended: true },
      { status: "aborted", error: AUTOMATION_FLOW_ABORTED, ended: true },
      { status: "failed", error: "对账的表打不开。", ended: true },
    ]);
    expect(await p.failures(automation)).toBe(2);
  });

  test.each([
    ["its own recovery", recoverInterruptedFlowRuns],
    ["the general one", reapAbandonedPipelineRuns],
  ] as const)(
    "by a restart is failed once %s has closed it, and is not run again",
    async (_which, recover) => {
      const p = await person();
      p.answers.set("对账", async () => {
        throw new Error("the process stopped during this turn");
      });
      const automation = await p.automate(
        (await p.flow("对账流程", "对账", "汇总")).id,
      );
      const firing = await p.fire(automation);
      await p.drained();
      // Nobody can tell yet that the one driving it is gone.
      await p.settle();
      expect((await p.listed(automation))?.lastRun?.status).toBe("running");

      const runId = await p.runOf(firing);
      await p.as(() =>
        database
          .update(groupTaskRuns)
          .set({ updatedAt: new Date(Date.now() - 2 * ABANDONED_RUN_MS) })
          .where(eq(groupTaskRuns.id, runId)),
      );
      await recover(database, p.board, { olderThanMs: ABANDONED_RUN_MS });
      await p.settle();
      const [ended] = await p.history(automation);
      expect(ended).toMatchObject({ status: "failed", ended: true });
      if (recover === recoverInterruptedFlowRuns)
        expect(ended?.error).toBe(FLOW_STEP_INTERRUPTED);
      else expect(ended?.error).toBeTruthy();
      expect(await p.failures(automation)).toBe(1);
      expect(p.ran).toEqual(["对账"]);
    },
  );

  test("the reaper of firings nobody comes back for leaves one whose run is still going", async () => {
    const p = await person();
    const step = held();
    p.answers.set("对账", step.answer);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    const going = await p.fire(automation);
    // This one's server died before its run was on record.
    const orphan = await p.begin(automation);
    await p.as(() =>
      database
        .update(automationFirings)
        .set({ updatedAt: new Date(Date.now() - 2 * ABANDONED_FIRING_MS) })
        .where(eq(automationFirings.automationId, automation.id)),
    );
    await p.store.reapAbandonedFirings(ABANDONED_FIRING_MS, "没有跑完。");
    const statuses = async () =>
      new Map(
        (await p.as(() => p.store.listFirings(automation.id))).map((row) => [
          row.id,
          row.status,
        ]),
      );
    expect((await statuses()).get(orphan.id)).toBe("failed");
    expect((await statuses()).get(going.id)).toBe("running");
    step.end(DONE);
    await p.drained();
    await p.settle();
    expect((await statuses()).get(going.id)).toBe("succeeded");
  });
});

describe("whose run it is", () => {
  test("a banned person's is left as it stands until they are back", async () => {
    const p = await person();
    p.answers.set("对账", async () => BROKEN);
    const automation = await p.automate((await p.flow("对账流程", "对账")).id);
    await p.fire(automation);
    await p.drained();
    let banned = true;
    const executor = p.executor({
      accessRevokedOf: async (id) => id === p.tenantId && banned,
    });
    await executor.settleFlows();
    expect((await p.listed(automation))?.lastRun?.status).toBe("running");
    expect(await p.failures(automation)).toBe(0);
    banned = false;
    await executor.settleFlows();
    expect((await p.listed(automation))?.lastRun?.status).toBe("failed");
    // And is counted from then on, like any other failure.
    expect(await p.failures(automation)).toBe(1);
  });

  test("one person's trouble holds up nobody else's, and nobody writes on another's", async () => {
    const mine = await person();
    const theirs = await person();
    const automations = await Promise.all(
      [mine, theirs].map(async (p) => {
        p.answers.set("对账", async () => BROKEN);
        const automation = await p.automate(
          (await p.flow("对账流程", "对账")).id,
        );
        const firing = await p.fire(automation);
        await p.drained();
        return { automation, firing };
      }),
    );
    const [first, second] = automations;
    if (!first || !second) throw new Error("Two people, two automations.");
    expect(
      await theirs.as(() =>
        theirs.store.recordFlowFiring(first.firing.id, "failed", "不是我的"),
      ),
    ).toBe(false);

    await mine
      .executor({
        store: {
          ...mine.store,
          recordFlowFiring: async (id, outcome, error) => {
            if (id === first.firing.id) throw new Error("the database blinked");
            return await mine.store.recordFlowFiring(id, outcome, error);
          },
        },
      })
      .settleFlows();
    expect((await mine.listed(first.automation))?.lastRun?.status).toBe(
      "running",
    );
    expect((await theirs.listed(second.automation))?.lastRun?.status).toBe(
      "failed",
    );
    // And it is not lost: the next look finds it.
    await mine.settle();
    expect((await mine.listed(first.automation))?.lastRun?.status).toBe(
      "failed",
    );
  });
});

test("the server looks on every pass of the automation loop, before anything new fires", () => {
  const source = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf8");
  const looks = source.indexOf("await wakerAutomationExecutor.settleFlows()");
  const fires = source.indexOf("await offerDueAutomations(automationSweep)");
  expect(looks).toBeGreaterThan(-1);
  expect(looks).toBeLessThan(fires);
});
