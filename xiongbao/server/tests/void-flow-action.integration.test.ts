/**
 * 流程里直接调用应用的一步（发一封邮件）：没有员工的轮次，也不用问本人，所以既没有步骤可查，也没有审批记录。邮件发了以后账号停用
 * 又恢复，流程和这一步不能只说「请重新交代」，再起一遍就会再发一封。套在里面的流程发的，外面的也要说；从没做成的那一步
 * 重来的，上一次做过的也要说。
 *
 * 真的：流程、动作步骤、对话运行器、数据库、看板、停用和恢复。假的：应用那头（只数发了几次）和员工说的话。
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
import {
  type ApprovalDecision,
  currentApprovalContext,
} from "../src/approvals/types";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import {
  approvalRequests,
  groupTaskRuns,
  mcpServers,
  mcpTools,
  tasks,
} from "../src/db/schema";
import { createActionStepRunner } from "../src/pipeline/action-step";
import { createPipelineStore } from "../src/pipeline/store";
import { createPipelineStepRunner } from "../src/pipeline/turn-channel";
import { PluginRefusedError } from "../src/plugins/store-types";
import { createTurnRunner } from "../src/routines/run-turn";
import { isAccessRevoked } from "../src/tenant/access";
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

/** 流程的卡，将来可能归同事看，不提账号。 */
const maybe = withoutWhoseAccount(VOIDED_ACTION_REASONS.maybe);
const notDone = withoutWhoseAccount(VOIDED_REASON);
const SERVER = `mail-${randomUUID().slice(0, 8)}`;
const SEND = `${SERVER}/send_email`;
const LOOK = `${SERVER}/list_emails`;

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

type Answer = { text: string; isError: boolean; outcomeUnknown?: true };
type Called = { ref: string; botId: string; actorId: string; args: unknown };
const mail = (w: World, tool = SEND) => ({
  id: "send",
  kind: "action",
  agentId: w.bot,
  tool,
  args: { to: "{{customer}}" },
  inputKeys: ["customer"],
  outputKey: "sent",
});
const noted = (w: World) => ({
  id: "log",
  agentId: w.bot,
  instruction: "记到表里",
  inputKeys: ["customer"],
  outputKey: "logged",
});

async function flowsOf(
  w: World,
  app: (input: Called) => Promise<Answer> = async () => ({
    text: "好了",
    isError: false,
  }),
) {
  const agent = new SaysHalf({ agentId: w.bot });
  /** 头几轮由谁做；用完以后都是说到一半停住的那位。 */
  const first: AbstractAgent[] = [];
  const canUse = async (who: string) => !(await isAccessRevoked(database, who));
  const sent: string[] = [];
  const pipeline = createPipelineStore({
    database,
    board,
    canUse,
    events: flowRunEventWriter,
    actions: createActionStepRunner({
      guardTurn: async () => undefined,
      refusal: async () => null,
      granted: async () => true,
      callTool: async (input) => {
        sent.push(input.ref);
        return app(input as Called);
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
      void drives.push(pipeline.advance(run).catch((error: unknown) => error)),
  });
  const save = async (name: string, steps: readonly object[]) => {
    const { id } = await flows.create(w.id, { idea: name });
    return flows.save(w.id, w.id, id, {
      revision: 0,
      plan: {
        name,
        description: "",
        members: [{ agentId: w.bot, role: "销售" }],
        inputs: [{ key: "customer", label: "客户", required: true }],
        steps,
      } as never,
    });
  };
  const start = async (flow: { id: string; revision: number }) => {
    const { runId } = await flows.start(w.id, w.id, flow.id, {
      requestId: randomUUID(),
      revision: flow.revision,
      inputs: { customer: "a@example.test" },
    });
    return seen(flow, runId as string);
  };
  /** 从没做成的那一步重来。 */
  const again = async (flow: { id: string }, runId: string) => {
    const { newRunId } = await flows.retry(w.id, w.id, flow.id, runId, {
      requestId: randomUUID(),
    });
    return seen(flow, newRunId as string);
  };
  const seen = (flow: { id: string }, runId: string) => {
    return {
      runId,
      steps: async () =>
        (await flows.run(w.id, flow.id, runId as string)).steps.map(
          ({ state, error }) => ({ state, error }),
        ),
      card: async () => {
        const [card] = await runAsTenant(w.id, () =>
          database
            .select({ status: tasks.status, why: tasks.lastError })
            .from(tasks)
            .where(
              and(eq(tasks.tenantId, w.id), eq(tasks.runRef, runId as string)),
            ),
        );
        return card;
      },
    };
  };
  const over = async () => {
    for (let seen = -1; seen !== drives.length; ) {
      seen = drives.length;
      await Promise.all(drives);
    }
  };
  return { agent, first, save, start, again, over, sent, pipeline };
}
/** 起里面那个流程的一步。 */
const nest = (
  inner: { id: string; revision: number },
  resultKey: "sent" | "logged",
) => ({
  id: "nest",
  kind: "flow",
  targetFlowId: inner.id,
  targetRevision: inner.revision,
  inputMap: { customer: "customer" },
  outputKey: "quoted",
  resultKey,
});
/** 里面那次运行。 */
async function insideOf(w: World, runId: string) {
  const [inside] = await runAsTenant(w.id, () =>
    database
      .select({ id: groupTaskRuns.id, why: tasks.lastError })
      .from(groupTaskRuns)
      .innerJoin(tasks, sql`${tasks.runRef} = ${groupTaskRuns.id}::text`)
      .where(eq(groupTaskRuns.parentRunId, runId)),
  );
  if (!inside) throw new Error("nothing was started inside");
  return inside;
}

const MOMENTS = ["停用又马上恢复", "停下以后才恢复"] as const;
/**
 * 停用期间自己停下的流程不归作废管：哪一步没做成写在那一步上，本人从那一步重试，前面发过的不会再发。卡上没有「请重新交代」。
 */
const says = (when: (typeof MOMENTS)[number], why: string) =>
  ({ status: "failed", why: when === MOMENTS[0] ? why : null }) as const;
/** 停用，让卡着的那一步走完，恢复：先走完还是先恢复，看 `when`。 */
async function outAndBack(
  w: World,
  when: (typeof MOMENTS)[number],
  goOn: () => void,
  over: () => Promise<void>,
) {
  await w.ban();
  if (when === MOMENTS[0]) await w.back();
  await checkRunningTurnsForTests();
  goOn();
  await over();
  if (when === MOMENTS[1]) await w.back();
}

for (const when of MOMENTS) {
  for (const [name, tool, why] of [
    ["邮件发了", SEND, maybe],
    ["只查了查邮件", LOOK, notDone],
  ] as const)
    test(`${name}，下一步正在做，${when}`, async () => {
      const w = await world();
      const { agent, save, start, over, sent } = await flowsOf(w);
      const run = await start(await save("报价", [mail(w, tool), noted(w)]));
      await agent.half;
      await outAndBack(w, when, agent.goOn, over);
      expect(sent).toEqual([tool]);
      expect(await run.card()).toEqual(says(when, why));
    }, 30_000);

  test(`邮件正在发、还没答复，${when}：流程和这一步都请本人先看看`, async () => {
    const w = await world();
    const sending = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const { save, start, over, sent } = await flowsOf(w, async () => {
      sending.resolve();
      await answer.promise;
      return { text: "好了", isError: false };
    });
    const run = await start(await save("报价", [mail(w), noted(w)]));
    await sending.promise;
    await outAndBack(w, when, answer.resolve, over);
    expect(sent).toEqual([SEND]);
    expect(await run.card()).toEqual(says(when, maybe));
    // 一步一张的卡也一样：哪张都不只说请重新交代。
    const cards = await w.cards();
    expect(cards.map((card) => card.why)).not.toContain(notDone);
  }, 30_000);

  test(`套在里面的流程发了邮件，${when}：外面的流程也请本人先看看`, async () => {
    const w = await world();
    const { agent, save, start, over, sent } = await flowsOf(w);
    const inner = await save("发报价", [mail(w), noted(w)]);
    const outer = await save("接单", [nest(inner, "logged"), noted(w)]);
    const run = await start(outer);
    await agent.half;
    await outAndBack(w, when, agent.goOn, over);
    expect(sent).toEqual([SEND]);
    expect(await run.card()).toEqual(says(when, maybe));
    // 里面那次运行的卡也一样；没做成的那一步自己什么都没做，照旧。
    const cards = await w.cards();
    expect(cards.filter((card) => card.why === maybe).length).toBe(
      when === MOMENTS[0] ? 3 : 0,
    );
  }, 30_000);
}

/** 没问本人就建了一个日程（`creates`），说完就好，或者随后出错。 */
class Once extends AbstractAgent {
  constructor(
    w: World,
    private readonly creates: boolean,
    private readonly breaks: boolean,
  ) {
    super({ agentId: w.bot });
  }
  override run({ threadId, runId }: RunAgentInput): Observable<BaseEvent> {
    const toolCallId = `make-${runId}`;
    const messageId = `reply-${runId}`;
    const made = [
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
    ];
    const said = [
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "好了" },
      { type: EventType.TEXT_MESSAGE_END, messageId },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ];
    const begun = of(
      { type: EventType.RUN_STARTED, threadId, runId },
      ...(this.creates ? made : []),
    );
    return concat(
      begun,
      this.breaks ? throwError(() => new Error("模型那头出错了")) : of(...said),
    ) as Observable<BaseEvent>;
  }
}

/** 第二步没做成，从这一步重来；做到一半停用又恢复。`before`：重来以前的每一轮由谁做，重来几次。 */
async function againAndOut(
  steps: (w: World, flows: Awaited<ReturnType<typeof flowsOf>>) => unknown,
  before: (w: World) => AbstractAgent[],
  times = 1,
) {
  const w = await world();
  const flows = await flowsOf(w);
  const { agent, first, save, start, again, over, sent } = flows;
  const plan = (await steps(w, flows)) as object[];
  first.push(...before(w));
  const flow = await save("报价", plan);
  let run = await start(flow);
  for (let at = 0; at < times; at += 1) {
    await over();
    run = await again(flow, run.runId);
  }
  await agent.half;
  await outAndBack(w, MOMENTS[0], agent.goOn, over);
  const { steps: seen, card } = run;
  return { sent, card: await card(), last: (await seen()).at(-1) };
}
const broke = (w: World) => new Once(w, false, true);
const MADE = { id: "make", instruction: "建日程", outputKey: "made" };

for (const [name, steps, before, times, sent, whole, step] of [
  [
    "第一步发了邮件",
    (w) => [mail(w), noted(w)],
    (w) => [broke(w)],
    1,
    [SEND],
    maybe,
    notDone,
  ],
  [
    "第一步发了邮件，重来了两次",
    (w) => [mail(w), noted(w)],
    (w) => [broke(w), broke(w)],
    2,
    [SEND],
    maybe,
    notDone,
  ],
  [
    "第一步员工建了日程",
    (w) => [{ ...noted(w), ...MADE }, noted(w)],
    (w) => [new Once(w, true, false), broke(w)],
    1,
    [],
    maybe,
    notDone,
  ],
  [
    "没做成的那一步自己建过日程",
    (w) => [noted(w)],
    (w) => [new Once(w, true, true)],
    1,
    [],
    maybe,
    maybe,
  ],
  [
    "里面的流程发了邮件",
    async (w, { save }) => {
      const inner = await save("发报价", [mail(w)]);
      return [nest(inner, "sent"), noted(w)];
    },
    (w) => [broke(w)],
    1,
    [SEND],
    maybe,
    notDone,
  ],
  [
    "前面只查了查",
    (w) => [mail(w, LOOK), noted(w)],
    (w) => [broke(w)],
    1,
    [LOOK],
    notDone,
    notDone,
  ],
] as [
  string,
  Parameters<typeof againAndOut>[0],
  Parameters<typeof againAndOut>[1],
  number,
  string[],
  string,
  string,
][])
  test(`从没做成的那一步重来，停用又恢复：${name}`, async () => {
    const seen = await againAndOut(steps, before, times);
    expect(seen.sent).toEqual(sent);
    expect(seen.card).toEqual({ status: "failed", why: whole });
    expect(seen.last?.state).toBe("failed");
    expect(withoutWhoseAccount(seen.last?.error ?? "")).toBe(step);
  }, 30_000);

/** 外面的流程只有一步：起里面那个流程。里面的发了邮件，下一步没做成。 */
test("从外面起里面那个流程的一步重来，里面又从头做时停用又恢复：里面那次的卡和那一步也说上一次发过", async () => {
  const w = await world();
  const { agent, first, save, start, again, over, sent } = await flowsOf(w);
  const inner = await save("发报价", [
    { ...noted(w), id: "look", outputKey: "looked" },
    mail(w),
    noted(w),
  ]);
  const outer = await save("接单", [nest(inner, "logged")]);
  first.push(new Once(w, false, false), broke(w));
  const one = await start(outer);
  await over();
  const two = await again(outer, one.runId);
  await agent.half;
  await outAndBack(w, MOMENTS[0], agent.goOn, over);
  expect(sent).toEqual([SEND]);
  expect(await two.card()).toEqual({ status: "failed", why: maybe });
  expect((await insideOf(w, two.runId)).why).toBe(maybe);
}, 30_000);

/** 先看一看（员工做），再发邮件。 */
const looksThenMails = (w: World) => [
  { ...noted(w), id: "look", outputKey: "looked" },
  mail(w),
];

test("里面那次没做成，本人在里面的流程上重来、邮件发了；再从外面重来，停用又恢复：里外都说上一次发过", async () => {
  const w = await world();
  const { agent, first, save, start, again, over, sent } = await flowsOf(w);
  const inner = await save("发报价", looksThenMails(w));
  const outer = await save("接单", [nest(inner, "sent")]);
  first.push(broke(w), new Once(w, false, false));
  const one = await start(outer);
  await over();
  await again(inner, (await insideOf(w, one.runId)).id);
  await over();
  const two = await again(outer, one.runId);
  await agent.half;
  await outAndBack(w, MOMENTS[0], agent.goOn, over);
  expect(sent).toEqual([SEND]);
  expect(await two.card()).toEqual({ status: "failed", why: maybe });
  expect((await insideOf(w, two.runId)).why).toBe(maybe);
}, 30_000);

/** 发邮件那一步停下来，等本人批准。 */
const asks = (w: World) => async (): Promise<Answer> => {
  const id = randomUUID();
  const runId = currentApprovalContext()?.runId as string;
  await runAsTenant(w.id, () =>
    database.insert(approvalRequests).values({
      id,
      ownerUserId: w.id,
      runId,
      toolCallId: "send",
      actionDigest: id,
      status: "pending",
      action: {
        kind: "tool",
        toolRef: SEND,
        effect: "write",
        args: {},
        threadId: runId,
        botId: w.bot,
      },
    } as never),
  );
  throw new HeadlessToolSuspension("等你批准", {
    kind: "approval",
    approvalId: id,
  } as never);
};

for (const [name, before] of [
  ["停在批准上就停用了", asks],
  [
    "被我们自己挡下",
    () => async () => {
      throw new PluginRefusedError("这个工具没有授权。", null);
    },
  ],
] as const)
  test(`头一次${name}，从这一步重来又停在批准上，停用又恢复：什么都没发过，不说可能做过`, async () => {
    const w = await world();
    let app: () => Promise<Answer> = before(w);
    const { save, start, again, over } = await flowsOf(w, () => app());
    const flow = await save("报价", [mail(w)]);
    const one = await start(flow);
    await over();
    if (before === asks) {
      await w.ban();
      await w.back();
      expect(await one.card()).toEqual({ status: "failed", why: notDone });
    }
    app = asks(w);
    const two = await again(flow, one.runId);
    await over();
    expect((await two.steps())[0]?.state).toBe("awaiting_action");
    await w.ban();
    await w.back();
    expect(await two.card()).toEqual({ status: "failed", why: notDone });
  }, 30_000);

const approvalStore = createApprovalStore(database);
const approvals = createApprovalService(approvalStore);
/** 先过真的审批门，再到应用；`reached`：应用收到了几次。本人要先看，批准时怎么选由每条测试定。 */
async function approvedFlows(w: World, vendor: () => Promise<Answer>) {
  await runAsTenant(w.id, () => approvalStore.setEnabled(w.id, true));
  const reached: string[] = [];
  const flows = await flowsOf(w, async ({ ref, ...input }) => {
    const permit = await approvals.gate({
      ...input,
      toolRef: ref,
      effect: "write",
      scope: SERVER,
      continuation: currentApprovalContext(),
    } as never);
    if (permit && "replay" in permit) return permit.replay as Answer;
    reached.push(ref);
    const answer = await vendor();
    await permit?.complete(answer);
    return answer;
  });
  const decides = async (runId: string, decision: ApprovalDecision) => {
    const [run] = await runAsTenant(w.id, () =>
      database.select().from(groupTaskRuns).where(eq(groupTaskRuns.id, runId)),
    );
    const steps = (run?.steps ?? []) as { approvalId?: string }[];
    const approvalId = steps.find((step) => step.approvalId)?.approvalId;
    if (!approvalId) throw new Error("nothing waits for an approval");
    await runAsTenant(w.id, () =>
      approvals.decide(w.id, approvalId, decision, "web"),
    );
    await runAsTenant(w.id, () =>
      flows.pipeline.resumeAction({ tenantId: w.id, runId, approvalId }),
    );
  };
  return { ...flows, reached, decides };
}
const unanswered = async (): Promise<Answer> => {
  throw new Error("The vendor answered 504");
};

/** 选了「都允许」，那一次批准就不再用掉：它看着像从没用过，做没做过要看那一步自己。 */
test("批准时选了「这个对话里都允许」，应用收到了没有答复；重来又停在批准上，停用又恢复：请本人先看看", async () => {
  const w = await world();
  const { save, start, again, over, reached, decides } = await approvedFlows(
    w,
    unanswered,
  );
  const flow = await save("报价", [mail(w)]);
  const one = await start(flow);
  await over();
  await decides(one.runId, "allow_conversation");
  const two = await again(flow, one.runId);
  await over();
  expect((await two.steps())[0]?.state).toBe("awaiting_action");
  await w.ban();
  await w.back();
  expect(reached).toEqual([SEND]);
  expect(await two.card()).toEqual({ status: "failed", why: maybe });
}, 30_000);

test("里面那一步选了「总是允许」，应用收到了没有答复；从外面重来，里面又从头做时停用又恢复：请本人先看看", async () => {
  const w = await world();
  const { agent, first, save, start, again, over, reached, decides } =
    await approvedFlows(w, unanswered);
  const inner = await save("发报价", looksThenMails(w));
  const outer = await save("接单", [nest(inner, "sent")]);
  first.push(new Once(w, false, false));
  const one = await start(outer);
  await over();
  await decides((await insideOf(w, one.runId)).id, "allow_always");
  await over();
  const two = await again(outer, one.runId);
  await agent.half;
  await outAndBack(w, MOMENTS[0], agent.goOn, over);
  expect(reached).toEqual([SEND]);
  expect(await two.card()).toEqual({ status: "failed", why: maybe });
}, 30_000);

test("选了「这个对话里都允许」，邮件正在发时停用又恢复；重来又停在批准上，再停用又恢复：还是请本人先看看", async () => {
  const w = await world();
  const sending = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const { save, start, again, over, reached, decides } = await approvedFlows(
    w,
    async () => {
      sending.resolve();
      await answer.promise;
      return { text: "好了", isError: false };
    },
  );
  const flow = await save("报价", [mail(w)]);
  const one = await start(flow);
  await over();
  const carried = decides(one.runId, "allow_conversation").catch(
    (error: unknown) => error,
  );
  await sending.promise;
  await w.ban();
  await w.back();
  answer.resolve();
  await carried;
  await over();
  const two = await again(flow, one.runId);
  await over();
  await w.ban();
  await w.back();
  expect(reached).toEqual([SEND]);
  expect(await two.card()).toEqual({ status: "failed", why: maybe });
}, 30_000);

test("里面那一步没有答复，还没告诉外面进程就没了，停用又恢复：外面也请本人先看看", async () => {
  const w = await world();
  const { save, start, over, reached, decides } = await approvedFlows(
    w,
    unanswered,
  );
  const inner = await save("发报价", [mail(w)]);
  const one = await start(await save("接单", [nest(inner, "sent")]));
  await over();
  const its = eq(groupTaskRuns.id, one.runId);
  const ofCard = eq(tasks.runRef, one.runId);
  const [run, card] = await runAsTenant(w.id, async () => [
    (await database.select().from(groupTaskRuns).where(its))[0],
    (await database.select().from(tasks).where(ofCard))[0],
  ]);
  if (!run || !card) throw new Error("the outer run is not there");
  expect(run.status).toBe("awaiting_action");
  await decides((await insideOf(w, one.runId)).id, "allow_always");
  await over();
  // 外面那次还是它原来等着的样子。
  await runAsTenant(w.id, async () => {
    const { status, steps, cursor } = run;
    await database
      .update(groupTaskRuns)
      .set({ status, steps, cursor, advanceOwner: null })
      .where(its);
    await database
      .update(tasks)
      .set({ status: card.status, lastError: null })
      .where(ofCard);
  });
  await w.ban();
  await w.back();
  expect(reached).toEqual([SEND]);
  expect(await one.card()).toEqual({ status: "failed", why: maybe });
}, 30_000);

test("没有停用：应用没有答复，不说没有执行；被我们自己挡下的才这样说", async () => {
  const w = await world();
  const errorOf = async (app: () => Promise<Answer>) => {
    const { save, start, over } = await flowsOf(w, app);
    const run = await start(await save("报价", [mail(w)]));
    await over();
    return until(
      async () => (await run.steps())[0]?.error,
      (error) => error !== undefined,
    );
  };
  const lost = await errorOf(async () => {
    throw new Error("The vendor answered 504");
  });
  expect(lost).toContain("可能已经执行了");
  expect(lost).not.toContain("没有执行");
  expect(
    await errorOf(async () => ({
      text: "没有收到结果",
      isError: true,
      outcomeUnknown: true,
    })),
  ).toContain("可能已经执行了");
  expect(
    await errorOf(async () => {
      throw new PluginRefusedError("这个工具没有授权。", null);
    }),
  ).toContain("没有执行：这个工具没有授权。");
}, 30_000);
