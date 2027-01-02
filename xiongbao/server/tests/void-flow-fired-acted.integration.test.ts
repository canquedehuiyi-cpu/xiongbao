/**
 * 自动任务到点起的流程，前面已经做过动作，还没做完就停用又恢复：运行记录照实说做到了哪，不叫他从头重新交代。
 *
 * 真的：数据库、事件入队和派活、自动任务的执行器、流程、审批、看板、停用和恢复；读的是页面读的那一份运行记录。
 * 假的：应用那头和员工说的话。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, eq, like, sql } from "drizzle-orm";
import { concat, type Observable, of, throwError } from "rxjs";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import { currentApprovalContext } from "../src/approvals/types";
import { createAutomationStore } from "../src/automations/store";
import {
  dispatchClaimedAutomations,
  offerAutomationEvent,
} from "../src/automations/sweep";
import { createAutomationTargetRegistry } from "../src/automations/types";
import {
  AUTOMATION_FLOW_WAITING,
  createWakerAutomationExecutor,
  wakerflowAutomationTarget,
} from "../src/automations/waker-executor";
import {
  groupTaskRuns,
  mcpServers,
  mcpTools,
  tasks,
  wakerFlowRequests,
} from "../src/db/schema";
import { createActionStepRunner } from "../src/pipeline/action-step";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { createTurnRunner } from "../src/routines/run-turn";
import { accessLost, isAccessRevoked } from "../src/tenant/access";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  withoutWhoseAccount,
} from "../src/tenant/voided";
import {
  createWakerFlowStore,
  flowRunEventWriter,
} from "../src/wakerflows/store";
import { createWorkQueue } from "../src/work/queue";
import {
  board,
  database,
  SaysHalf,
  setUp,
  tearDown,
  until,
  type World,
  world,
} from "./support/parked-world";

const SERVER = `mail-${randomUUID().slice(0, 8)}`;
const SEND = `${SERVER}/send_email`;
const LOOK = `${SERVER}/list_emails`;
const POST = `${SERVER}/post_notice`;
beforeAll(async () => {
  await setUp();
  await asPlatform(async () => {
    await database.insert(mcpServers).values({
      id: SERVER,
      tenantId: "team",
      title: "邮件",
      vendor: "邮件",
      url: "https://mail.example.test/mcp",
      provenance: "custom",
    } as never);
    await database.insert(mcpTools).values(
      [
        { name: "send_email", effect: "write" },
        { name: "post_notice", effect: "write" },
        { name: "list_emails", effect: "read" },
      ].map((tool) => ({
        tenantId: "team",
        serverId: SERVER,
        description: "",
        inputSchema: { type: "object", properties: {} },
        ...tool,
      })) as never,
    );
  });
});
afterAll(async () => {
  await asPlatform(() =>
    database.delete(mcpServers).where(like(mcpServers.id, SERVER)),
  );
  await tearDown();
});

/** 没问本人就建了一个日程，说完就好，或者随后出错。 */
class Creates extends AbstractAgent {
  constructor(
    w: World,
    private readonly breaks: boolean,
  ) {
    super({ agentId: w.bot });
  }
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    const toolCallId = `make-${runId}`;
    const messageId = `reply-${runId}`;
    return concat(
      of(
        { type: EventType.RUN_STARTED, threadId, runId },
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: "calendar_create",
        },
        { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: "{}" },
        { type: EventType.TOOL_CALL_END, toolCallId },
        {
          type: EventType.TOOL_CALL_RESULT,
          toolCallId,
          messageId: `made-${runId}`,
          role: "tool",
          content: JSON.stringify({ ok: true, id: "evt-1" }),
        },
      ),
      this.breaks
        ? throwError(() => new Error("模型那头出错了"))
        : of(
            {
              type: EventType.TEXT_MESSAGE_START,
              messageId,
              role: "assistant",
            },
            { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "好了" },
            { type: EventType.TEXT_MESSAGE_END, messageId },
            { type: EventType.RUN_FINISHED, threadId, runId },
          ),
    ) as Observable<BaseEvent>;
  }
}

const approvalStore = createApprovalStore(database);
const approvals = createApprovalService(approvalStore);

const app = (w: World, id: string, tool: string) => ({
  id,
  kind: "action",
  agentId: w.bot,
  tool,
  args: { to: "{{customer}}" },
  inputKeys: ["customer"],
  outputKey: `${id}_out`,
});
const says = (w: World, id: string) => ({
  id,
  agentId: w.bot,
  instruction: "记到表里",
  inputKeys: ["customer"],
  outputKey: `${id}_out`,
});

async function fired(
  w: World,
  first: AbstractAgent[],
  asked: string[],
  vendor: () => Promise<void> = async () => {},
) {
  const agent = new SaysHalf({ agentId: w.bot });
  const canUse = async (who: string) => !(await isAccessRevoked(database, who));
  const sent: string[] = [];
  await runAsTenant(w.id, () => approvalStore.setEnabled(w.id, true));
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    events: flowRunEventWriter,
    actions: createActionStepRunner({
      guardTurn: async () => undefined,
      refusal: async () => null,
      granted: async () => true,
      callTool: async ({ ref, ...input }) => {
        const permit = asked.includes(ref)
          ? await approvals.gate({
              ...input,
              toolRef: ref,
              effect: "write",
              scope: SERVER,
              continuation: currentApprovalContext(),
            } as never)
          : undefined;
        if (permit && "replay" in permit) return permit.replay as never;
        sent.push(ref);
        await vendor();
        const answer = { text: "好了", isError: false };
        await permit?.complete(answer);
        return answer;
      },
    }),
    executeStep: createPipelineStepRunner({
      runTurn: createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => first.shift() ?? agent,
        toolsForTurn: async () => [],
      }),
    }),
  });
  const drives: Promise<unknown>[] = [];
  const flows = createWakerFlowStore({
    database,
    pipeline,
    board,
    canUse,
    actionTool: async () => null,
    drive: (run) =>
      void drives.push(pipeline.advance(run).catch((e: unknown) => e)),
  });
  const executors = createAutomationTargetRegistry();
  executors.register(wakerflowAutomationTarget(flows));
  const store = createAutomationStore(database, { executors });
  const executor = createWakerAutomationExecutor({
    store,
    board,
    channels: {} as never,
    actorFor: async (id) => ({ id, role: "user" }),
    runTurn: async () => {
      throw new Error("用不到");
    },
    accessRevokedOf: (id, since) => accessLost(database, id, since),
    wakerflows: flows,
  });
  const over = async () => {
    for (let seen = -1; seen !== drives.length; ) {
      seen = drives.length;
      await Promise.all(drives);
    }
  };
  const save = (name: string, steps: readonly object[]) =>
    runAsTenant(w.id, async () => {
      const made = await flows.create(w.id, { idea: name });
      return flows.save(w.id, w.id, made.id, {
        revision: 0,
        plan: {
          name,
          description: "",
          members: [{ agentId: w.bot, role: "销售" }],
          inputs: [{ key: "customer", label: "客户", required: true }],
          steps,
        } as never,
      });
    });
  const fire = async (flowId: string) => {
    const queue = createWorkQueue(database);
    const made = await runAsTenant(w.id, async () => {
      const automation = await store.create({
        name: "每天报价",
        target: {
          kind: "wakerflow",
          flowId,
          inputs: { customer: "a@example.test" },
        },
      });
      const { trigger } = await store.addTrigger(automation.id, {
        kind: "schedule",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      });
      return { automationId: automation.id, triggerId: trigger.id };
    });
    await offerAutomationEvent(queue, {
      tenantId: w.id,
      ...made,
      source: "api",
      deliveryId: randomUUID(),
      payload: {},
      receivedAt: new Date(),
    });
    await asPlatform(() =>
      dispatchClaimedAutomations({
        store,
        queue,
        owner: `test-${w.id}`,
        executors: { wakerflow: (one, event) => executor.run(one, event) },
      }),
    );
    return made.automationId;
  };
  /** 页面上「运行记录」读的那一行。 */
  const shown = async (automationId: string) => {
    await executor.settleFlows();
    const [one] = await runAsTenant(w.id, () =>
      store.listFirings(automationId),
    );
    return one && { status: one.status, why: one.error };
  };
  const card = async (automationId: string) => {
    const [one] = await runAsTenant(w.id, async () => {
      const firings = await store.listFirings(automationId);
      return database
        .select({ steps: groupTaskRuns.steps, why: tasks.lastError })
        .from(wakerFlowRequests)
        .innerJoin(groupTaskRuns, eq(groupTaskRuns.id, wakerFlowRequests.runId))
        .leftJoin(
          tasks,
          and(
            eq(tasks.tenantId, w.id),
            sql`${tasks.runRef} = ${groupTaskRuns.id}::text`,
          ),
        )
        .where(eq(wakerFlowRequests.requestId, firings[0]?.id as string));
    });
    return {
      why: one?.why,
      steps: (one?.steps as { state: string; error?: string }[])?.map(
        ({ state, error }) => [state, error ?? null],
      ),
    };
  };
  /** 本人批准停着的那一步。 */
  const approve = (automationId: string) =>
    runAsTenant(w.id, async () => {
      const [firing] = await store.listFirings(automationId);
      const [run] = await database
        .select({ id: groupTaskRuns.id, steps: groupTaskRuns.steps })
        .from(groupTaskRuns)
        .innerJoin(
          wakerFlowRequests,
          eq(groupTaskRuns.id, wakerFlowRequests.runId),
        )
        .where(eq(wakerFlowRequests.requestId, firing?.id as string));
      const steps = (run?.steps ?? []) as { approvalId?: string }[];
      const approvalId = steps.find((step) => step.approvalId)?.approvalId;
      if (!run || !approvalId) throw new Error("没有在等批准");
      await approvals.decide(w.id, approvalId, "allow_once", "web");
      return pipeline
        .resumeAction({ tenantId: w.id, runId: run.id, approvalId })
        .catch((e: unknown) => e);
    });
  return { agent, sent, over, save, fire, shown, card, approve };
}

const { maybe } = VOIDED_ACTION_REASONS;
const MOMENTS = ["停用又马上恢复", "停下以后才恢复"] as const;

for (const when of MOMENTS)
  for (const [name, steps, first, sent, why] of [
    [
      "流程直接发了邮件",
      (w) => [app(w, "a", SEND), says(w, "b")],
      () => [],
      [SEND],
      maybe,
    ],
    [
      "第一步员工建了日程",
      (w) => [says(w, "a"), says(w, "b")],
      (w) => [new Creates(w, false)],
      [],
      maybe,
    ],
    [
      "对照：只查了查邮件",
      (w) => [app(w, "a", LOOK), says(w, "b")],
      () => [],
      [LOOK],
      VOIDED_REASON,
    ],
    [
      "对照：第一步还在说，什么都没做",
      (w) => [says(w, "a"), says(w, "b")],
      () => [],
      [],
      VOIDED_REASON,
    ],
  ] as [
    string,
    (w: World) => object[],
    (w: World) => AbstractAgent[],
    string[],
    string,
  ][])
    test(`${name}，下一步正在做，${when}`, async () => {
      const w = await world();
      const flows = await fired(w, first(w), []);
      const { id } = await flows.save("报价", steps(w));
      const automation = await flows.fire(id);
      await flows.agent.half;
      expect((await flows.shown(automation))?.status).toBe("running");
      await w.ban();
      if (when === MOMENTS[0]) await w.back();
      await checkRunningTurnsForTests();
      flows.agent.goOn();
      await flows.over();
      // 停用期间每半分钟照样看一遍：不写。
      await flows.shown(automation);
      if (when === MOMENTS[1]) await w.back();
      expect(flows.sent).toEqual(sent);
      const seen = await flows.shown(automation);
      expect(seen).toEqual({ status: "skipped", why });
    }, 30_000);

test("流程直接发了邮件，第二步停下来等本人批准（可以等几天），停用又恢复", async () => {
  const w = await world();
  const flows = await fired(w, [], [POST]);
  const { id } = await flows.save("报价", [
    app(w, "a", SEND),
    app(w, "b", POST),
  ]);
  const automation = await flows.fire(id);
  await flows.over();
  expect(await flows.shown(automation)).toEqual({
    status: "waiting",
    why: AUTOMATION_FLOW_WAITING,
  });
  await w.ban();
  await flows.shown(automation);
  await w.back();
  expect(flows.sent).toEqual([SEND]);
  const seen = await flows.shown(automation);
  expect(seen).toEqual({ status: "skipped", why: maybe });
}, 30_000);

test("对照：什么都没做，第一步就停下来等本人批准，停用又恢复", async () => {
  const w = await world();
  const flows = await fired(w, [], [POST]);
  const { id } = await flows.save("报价", [app(w, "a", POST)]);
  const automation = await flows.fire(id);
  await flows.over();
  await w.ban();
  await w.back();
  expect(flows.sent).toEqual([]);
  expect(await flows.shown(automation)).toEqual({
    status: "skipped",
    why: VOIDED_REASON,
  });
}, 30_000);

test("里面的流程发了邮件，停用又恢复", async () => {
  const w = await world();
  const flows = await fired(w, [], []);
  const inner = await flows.save("发报价", [app(w, "a", SEND), says(w, "b")]);
  const outer = await flows.save("接单", [
    {
      id: "nest",
      kind: "flow",
      targetFlowId: inner.id,
      targetRevision: inner.revision,
      inputMap: { customer: "customer" },
      outputKey: "quoted",
      resultKey: "b_out",
    },
    says(w, "c"),
  ]);
  const automation = await flows.fire(outer.id);
  await flows.agent.half;
  await w.ban();
  await w.back();
  await checkRunningTurnsForTests();
  flows.agent.goOn();
  await flows.over();
  expect(flows.sent).toEqual([SEND]);
  const seen = await until(
    () => flows.shown(automation),
    (one) => one?.status !== "running",
  );
  expect(seen).toEqual({ status: "skipped", why: maybe });
}, 30_000);

/** 批准那一步，接着做；`vendor` 不答时停在动作上。 */
for (const [name, hangs] of [
  ["本人批准以后发了公告，下一步正在做", false],
  ["本人批准以后正在发公告，还没答复", true],
] as const)
  test(`${name}，停用又恢复：运行记录和流程的卡说得一样`, async () => {
    const w = await world();
    const posting = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const flows = await fired(w, [], [POST], async () => {
      posting.resolve();
      if (hangs) await answer.promise;
    });
    const { id } = await flows.save("公告", [app(w, "a", POST), says(w, "b")]);
    const automation = await flows.fire(id);
    await flows.over();
    expect((await flows.shown(automation))?.status).toBe("waiting");
    const going = flows.approve(automation);
    await (hangs ? posting.promise : flows.agent.half);
    expect((await flows.shown(automation))?.status).toBe("running");
    await w.ban();
    await w.back();
    await checkRunningTurnsForTests();
    answer.resolve();
    flows.agent.goOn();
    await going;
    expect(flows.sent).toEqual([POST]);
    const seen = await flows.shown(automation);
    const { why } = await flows.card(automation);
    expect(seen?.why).not.toBe(VOIDED_REASON);
    expect(withoutWhoseAccount(seen?.why ?? "")).toBe(why as string);
  }, 30_000);
