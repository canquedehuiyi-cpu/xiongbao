import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AgentSubscriber,
  type BaseEvent,
  EventType,
  type RunAgentInput,
  type RunAgentParameters,
  type RunAgentResult,
} from "@ag-ui/client";
import { and, eq } from "drizzle-orm";
import type { Observable } from "rxjs";
import { createDatabase } from "../src/db/client";
import {
  agents,
  tasks,
  threadRunEvents,
  threadRuns,
  threads,
  usageCounters,
  users,
} from "../src/db/schema";
import { createThreadResultPoster } from "../src/devices/queued-results";
import {
  CONSENT_DUE_CODE,
  CONSENT_DUE_MESSAGE,
  configureConsentGate,
  consentDue,
  LegalConsentRequiredError,
} from "../src/legal/gate";
import { createUnboundModelOf } from "../src/models/model-picks";
import {
  type DeploymentCredential,
  MODEL_NOT_CONNECTED_CODE,
  MODEL_NOT_CONNECTED_MESSAGE,
  ModelNotConnectedError,
  modelNotConnected,
} from "../src/models/run-credential";
import { createQuotaService, withQuotaRunErrors } from "../src/quota/limits";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { PostgresAgentRunner } from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * F03 第 3 条：新部署没有任何模型密钥时，第一条消息在运行里才失败，却已经开了任务卡、扣了一次本月任务额度。
 * 现在开卡之前先问 `modelNotConnected`（与就绪检查同一个判断）：没有模型可调就拒绝这一轮，不写任务、
 * 不动 `usage_counters`，对话里收到一条带稳定代码的中文 `RUN_ERROR`。真实 PostgreSQL、真实任务投影和额度。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const quota = createQuotaService(database);
// As index.ts builds it: the board's projector records the month's task in the same transaction.
const projector = createTaskProjector(database, undefined, quota);
const suite = randomUUID().slice(0, 8);
const tenantId = `mnc-${suite}`;
const builtIn = `mnc-builtin-${suite}`;
const remote = `mnc-remote-${suite}`;

let deploymentKey: string | null = null;
const deployment: DeploymentCredential = {
  plan: () => false,
  apiKey: async () => deploymentKey,
};
const preflight = (agentId: string) =>
  modelNotConnected(database, agentId, deployment);

/** 一位被调到就记一笔、正常结束的员工。 */
class Answers extends AbstractAgent {
  calls = 0;
  constructor(agentId: string) {
    super({ agentId });
  }
  override async runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    this.calls += 1;
    const input = parameters as RunAgentInput;
    for (const event of [
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      },
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      },
    ])
      await subscriber?.onEvent?.({
        event: event as unknown as BaseEvent,
      } as Parameters<NonNullable<AgentSubscriber["onEvent"]>>[0]);
    return { result: undefined, newMessages: [] };
  }
  override run(): Observable<BaseEvent> {
    throw new Error("runAgent is the only entry used here");
  }
  override clone(): Answers {
    return this;
  }
}

type Outcome = { events: BaseEvent[]; error: unknown };

async function turn(
  agent: Answers,
  options: {
    wrapped?: boolean;
    withPreflight?: boolean;
    preflight?: ConstructorParameters<typeof PostgresAgentRunner>[5];
  } = {},
): Promise<Outcome & { threadId: string }> {
  const threadId = `mnc-thread-${randomUUID()}`;
  const runner = new PostgresAgentRunner(
    database,
    projector,
    quota,
    undefined,
    undefined,
    options.withPreflight === false
      ? undefined
      : (options.preflight ?? preflight),
  );
  const target = options.wrapped ? withQuotaRunErrors(runner) : runner;
  const outcome = await runAsTenant(
    tenantId,
    () =>
      new Promise<Outcome>((resolve) => {
        const events: BaseEvent[] = [];
        target
          .run({
            threadId,
            agent,
            input: {
              runId: `mnc-run-${randomUUID()}`,
              threadId,
              state: {},
              tools: [],
              context: [],
              forwardedProps: {},
              messages: [
                { id: `m-${randomUUID()}`, role: "user", content: "你好" },
              ],
            } as unknown as RunAgentInput,
          })
          .subscribe({
            next: (event) => events.push(event),
            complete: () => resolve({ events, error: undefined }),
            error: (error) => resolve({ events, error }),
          });
      }),
  );
  return { ...outcome, threadId };
}

const charged = () =>
  runAsTenant(tenantId, async () => {
    const [counter] = await database
      .select({ value: usageCounters.value })
      .from(usageCounters)
      .where(
        and(
          eq(usageCounters.tenantId, tenantId),
          eq(usageCounters.metric, "tasks"),
        ),
      );
    const cards = await database
      .select({ quotaUnits: tasks.quotaUnits })
      .from(tasks)
      .where(eq(tasks.tenantId, tenantId));
    return {
      counter: counter?.value ?? 0,
      units: cards.reduce((sum, card) => sum + card.quotaUnits, 0),
      cards: cards.length,
    };
  });

/** 投影是「开卡之后才往下走」的异步写入：等它落地再读。 */
async function settle(expected: number) {
  for (let i = 0; i < 50; i += 1) {
    if ((await charged()).cards >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  await runAsTenant(tenantId, async () => {
    await database
      .insert(users)
      .values({ id: tenantId, email: `${tenantId}@example.test` });
    await database.insert(agents).values([
      {
        id: builtIn,
        tenantId,
        name: "我的分身",
        type: "built_in",
        configuration: { systemPrompt: "test" },
      },
      {
        id: remote,
        tenantId,
        name: "远程员工",
        type: "remote_ag_ui",
        configuration: { endpoint: "https://elsewhere.example.test/ag-ui" },
      },
    ]);
  });
});

afterAll(async () => {
  try {
    await runAsTenant(tenantId, async () => {
      await database
        .delete(threadRunEvents)
        .where(eq(threadRunEvents.tenantId, tenantId));
      await database.delete(threads).where(eq(threads.tenantId, tenantId));
      await database.delete(tasks).where(eq(tasks.tenantId, tenantId));
      await database
        .delete(usageCounters)
        .where(eq(usageCounters.tenantId, tenantId));
      await database.delete(agents).where(eq(agents.tenantId, tenantId));
      await database.delete(users).where(eq(users.id, tenantId));
    });
  } catch {
    // A leftover row is another suite's noise, not this suite's failure.
  }
  await database.$client.close();
});

describe("没有模型可调的一轮不开卡、不扣额度", () => {
  test("预检：内置员工没绑定、部署没有密钥时拒绝；有密钥、或是远程员工时放行", async () => {
    deploymentKey = null;
    const refusal = await runAsTenant(tenantId, () => preflight(builtIn));
    expect(refusal).toBeInstanceOf(ModelNotConnectedError);
    expect(refusal?.message).toBe(MODEL_NOT_CONNECTED_MESSAGE);
    expect(await runAsTenant(tenantId, () => preflight(remote))).toBeNull();
    deploymentKey = "sk-env";
    try {
      expect(await runAsTenant(tenantId, () => preflight(builtIn))).toBeNull();
    } finally {
      deploymentKey = null;
    }
  });

  test("对话里选了自带密钥的模型（自己模型库的一条）：没有部署密钥也放行，按谁的哪个对话问", async () => {
    deploymentKey = null;
    const usable = (answer: boolean) =>
      runAsTenant(tenantId, () =>
        modelNotConnected(database, builtIn, deployment, async () => answer),
      );
    expect(await usable(true)).toBeNull();
    expect(await usable(false)).toBeInstanceOf(ModelNotConnectedError);

    const asked: unknown[] = [];
    const agent = new Answers(builtIn);
    const { error, threadId } = await turn(agent, {
      preflight: async (agentId, run) => {
        asked.push([agentId, run]);
        return null;
      },
    });
    expect(error).toBeUndefined();
    expect(agent.calls).toBe(1);
    expect(asked).toEqual([[builtIn, { ownerUserId: tenantId, threadId }]]);
  });

  test("员工设置里选了部署的模型、对话里又选了自带密钥的：按运行的顺序看员工设置里的，拒绝", async () => {
    deploymentKey = null;
    const ask = (state: { setting?: string; opens: boolean }) => {
      const unboundModelOf = createUnboundModelOf({
        asActor: (actorId, work) => runAsTenant(actorId, work),
        employeeModel: async () => state.setting,
        forRun: async () => ({
          model: "deployment-default",
          binding: {
            pick: { kind: "library", modelRef: randomUUID(), by: "person" },
          },
        }),
        resolve: async () =>
          state.opens ? { name: "openai/own-cheap" } : null,
      });
      return runAsTenant(tenantId, () =>
        modelNotConnected(
          database,
          builtIn,
          deployment,
          async () =>
            typeof (await unboundModelOf(tenantId, "mnc-thread", builtIn, {
              strict: true,
            })) === "object",
        ),
      );
    };
    expect(await ask({ opens: true })).toBeNull();
    // 运行只读员工设置里的，对话里选的那把密钥用不上。
    expect(
      await ask({ setting: "deepseek-flash", opens: true }),
    ).toBeInstanceOf(ModelNotConnectedError);
    // 选的那一条密钥取不出来：运行会退回部署的，同样没有密钥。
    expect(await ask({ opens: false })).toBeInstanceOf(ModelNotConnectedError);
  });

  test("运行器直接拒绝：员工没被调用，tasks 和 usage_counters 都不增加", async () => {
    deploymentKey = null;
    const before = await charged();
    const agent = new Answers(builtIn);
    const { error } = await turn(agent);
    expect(error).toBeInstanceOf(ModelNotConnectedError);
    expect(agent.calls).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await charged()).toEqual(before);
  });

  test("对话运行时拿到的是一条中文 RUN_ERROR（稳定代码），流正常结束，也不扣额度", async () => {
    deploymentKey = null;
    const before = await charged();
    const { events, error } = await turn(new Answers(builtIn), {
      wrapped: true,
    });
    expect(error).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({
        type: EventType.RUN_ERROR,
        message: MODEL_NOT_CONNECTED_MESSAGE,
        code: MODEL_NOT_CONNECTED_CODE,
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await charged()).toEqual(before);
  });

  test("还没同意协议的人：对话里收到「先同意协议」的 RUN_ERROR，不开卡、不扣额度；同意以后照常", async () => {
    let agreed = false;
    configureConsentGate({
      version: `mnc-${suite}`,
      contentDigest: "",
      due: async (id) => id === tenantId && !agreed,
    });
    try {
      // As index.ts asks it, before the model is looked for.
      const asked: ConstructorParameters<typeof PostgresAgentRunner>[5] =
        async (_agentId, run) =>
          (await consentDue(run.ownerUserId))
            ? new LegalConsentRequiredError()
            : null;
      const before = await charged();
      const agent = new Answers(builtIn);
      const refused = await turn(agent, { wrapped: true, preflight: asked });
      expect(refused.error).toBeUndefined();
      expect(refused.events).toEqual([
        expect.objectContaining({
          type: EventType.RUN_ERROR,
          message: CONSENT_DUE_MESSAGE,
          code: CONSENT_DUE_CODE,
        }),
      ]);
      expect(agent.calls).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await charged()).toEqual(before);

      agreed = true;
      const { error } = await turn(agent, { wrapped: true, preflight: asked });
      expect(error).toBeUndefined();
      expect(agent.calls).toBe(1);
      await settle(before.cards + 1);
      expect((await charged()).cards).toBe(before.cards + 1);
    } finally {
      configureConsentGate(undefined);
    }
  });

  test("不调模型的回帖照常写进对话：设备结果（FixedReply）不受预检拦截（Codex 复审）", async () => {
    deploymentKey = null;
    const threadId = `mnc-device-${randomUUID()}`;
    const runId = `mnc-device-run-${randomUUID()}`;
    await runAsTenant(tenantId, () =>
      database
        .insert(threads)
        .values({ id: threadId, tenantId, agentId: builtIn }),
    );
    const runner = new PostgresAgentRunner(
      database,
      projector,
      quota,
      undefined,
      undefined,
      preflight,
    );
    // 预检本身仍然拒绝这位员工：这一轮若要调模型就会被挡下。
    expect(
      await runAsTenant(tenantId, () => preflight(builtIn)),
    ).toBeInstanceOf(ModelNotConnectedError);
    const post = createThreadResultPoster({ database, runner });
    const outcome = await post({
      tenantId,
      origin: { botId: builtIn, actorId: tenantId, threadId },
      runId,
      text: "设备上的命令跑完了：退出码 0。",
    });
    expect(outcome).toBe("posted");
    const recorded = await runAsTenant(tenantId, async () => {
      for (let i = 0; i < 50; i += 1) {
        const rows = await database
          .select({ id: threadRuns.id })
          .from(threadRuns)
          .where(eq(threadRuns.id, runId));
        if (rows.length > 0) return rows.length;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return 0;
    });
    expect(recorded).toBe(1);
  });

  test("对照：有密钥时照常开卡、记一次任务", async () => {
    deploymentKey = "sk-env";
    try {
      const before = await charged();
      const agent = new Answers(builtIn);
      const { error } = await turn(agent);
      expect(error).toBeUndefined();
      expect(agent.calls).toBe(1);
      await settle(before.cards + 1);
      expect(await charged()).toEqual({
        counter: before.counter + 1,
        units: before.units + 1,
        cards: before.cards + 1,
      });
    } finally {
      deploymentKey = null;
    }
  });
});
