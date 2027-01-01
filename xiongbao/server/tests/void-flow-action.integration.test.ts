/**
 * 流程里直接调用应用的一步（发一封邮件）：没有员工的轮次，也不用问本人，所以既没有步骤可查，也没有审批记录。邮件发了以后账号停用
 * 又恢复，流程和这一步不能只说「请重新交代」，再起一遍就会再发一封。套在里面的流程发的，外面的也要说。
 *
 * 真的：流程、动作步骤、对话运行器、数据库、看板、停用和恢复。假的：应用那头（只数发了几次）和员工说的话。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { checkRunningTurnsForTests } from "../src/agents/lifecycle";
import { mcpServers, mcpTools, tasks } from "../src/db/schema";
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
  app: () => Promise<Answer> = async () => ({ text: "好了", isError: false }),
) {
  const agent = new SaysHalf({ agentId: w.bot });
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
      callTool: async ({ ref }) => {
        sent.push(ref);
        return app();
      },
    }),
    executeStep: createPipelineStepRunner({
      runTurn: createTurnRunner({
        ...w.ports,
        buildAgentFor: async () => agent,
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
    return {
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
  return { agent, save, start, over, sent };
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
    const outer = await save("接单", [
      {
        id: "nest",
        kind: "flow",
        targetFlowId: inner.id,
        targetRevision: inner.revision,
        inputMap: { customer: "customer" },
        outputKey: "quoted",
        resultKey: "logged",
      },
      noted(w),
    ]);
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
