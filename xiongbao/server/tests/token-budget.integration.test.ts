import { afterAll, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "../src/db/client";
import {
  agents,
  auditEvents,
  modelPricing,
  modelTokenCalls,
  threads,
  tokenBudgets,
} from "../src/db/schema";
import { TokenBudgetExceeded } from "../src/quota/limits";
import { createTokenBudgetService } from "../src/quota/token-budget";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 路线图 T-08 数据库集成测试：以非特权 `xiongbao_app` 角色验证 `token_budgets` 与 `model_pricing`
 * 的行级租户隔离、软预警去重、单次/日/月 Token 与估算费用硬熔断、`wrapSink` 在途调用防竞态、
 * `costSummary` Top 排行及 `token_budget.updated` / `model_pricing.updated` / `token_budget.exceeded` 审计落盘。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenantA = `tbud-a-${suite}`;
const tenantB = `tbud-b-${suite}`;
const tenantConcurrent = `tbud-c-${suite}`;
const tenantUnpriced = `tbud-d-${suite}`;
const tenantMonth = `tbud-e-${suite}`;
const fixedNow = new Date("2026-12-11T10:00:00.000Z");
const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

function makeCallRow(input: {
  tenantId: string;
  agentId: string;
  threadId: string;
  runId: string;
  provider: string;
  modelName: string;
  inputTokens: number;
  cachedInputTokens?: number | null;
  outputTokens: number;
  startedAt?: Date;
}) {
  const callId = randomUUID();
  const originalText = `${input.provider}/${input.modelName} ${callId}`;
  const receiptText = JSON.stringify({ callId });
  const startedAt = input.startedAt ?? fixedNow;
  return {
    tenantId: input.tenantId,
    callId,
    runId: input.runId,
    threadId: input.threadId,
    agentId: input.agentId,
    executionEpoch: 1,
    modelRef: randomUUID(),
    provider: input.provider,
    modelName: input.modelName,
    credentialId: randomUUID(),
    credentialDigest: sha256(`cred-${input.tenantId}`),
    originalModelFingerprint: sha256(`fp-${input.tenantId}`),
    sdkProvider: input.provider,
    sdkModelId: input.modelName,
    originalText,
    originalDigest: sha256(originalText),
    outcome: "completed" as const,
    usageStatus: "reported" as const,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    totalTokens: input.inputTokens + input.outputTokens,
    reasoningTokens: null,
    cachedInputTokens: input.cachedInputTokens ?? null,
    cacheWriteTokens: null,
    receiptText,
    receiptDigest: sha256(receiptText),
    startedAt,
    observedAt: startedAt,
  };
}

afterAll(async () => {
  for (const tenant of [
    tenantA,
    tenantB,
    tenantConcurrent,
    tenantUnpriced,
    tenantMonth,
  ]) {
    await runAsTenant(tenant, async () => {
      await database
        .delete(modelTokenCalls)
        .where(eq(modelTokenCalls.tenantId, tenant));
      await database
        .delete(modelPricing)
        .where(eq(modelPricing.tenantId, tenant));
      await database
        .delete(tokenBudgets)
        .where(eq(tokenBudgets.tenantId, tenant));
      await database.delete(threads).where(eq(threads.tenantId, tenant));
      await database.delete(agents).where(eq(agents.tenantId, tenant));
    });
  }
  await database.$client.close();
});

test("enforces tenant RLS isolation on token_budgets and model_pricing", async () => {
  const service = createTokenBudgetService(database, { now: () => fixedNow });
  await service.upsertBudget(tenantA, tenantA, {
    perRunTokenLimit: 100_000,
    dailyTokenLimit: 500_000,
    monthlyTokenLimit: 1_000_000,
    dailyCostMicroUsd: 200_000,
    monthlyCostMicroUsd: 2_000_000,
    softWarnPercent: 80,
  });
  await service.upsertPricing(tenantA, tenantA, {
    provider: "DeepSeek",
    modelName: "deepseek-chat",
    inputMicroUsdPerMtok: 280_000,
    cachedInputMicroUsdPerMtok: 28_000,
    outputMicroUsdPerMtok: 420_000,
  });

  const budgetB = await service.getBudget(tenantB);
  expect(budgetB.perRunTokenLimit).toBe(0);
  expect(budgetB.dailyCostMicroUsd).toBe(0);
  expect(await service.listPricing(tenantB)).toEqual([]);

  const leaked = await runAsTenant(tenantB, () =>
    database
      .select({ tenantId: tokenBudgets.tenantId })
      .from(tokenBudgets)
      .where(eq(tokenBudgets.tenantId, tenantA)),
  );
  expect(leaked).toEqual([]);
});

test("warns once per run, blocks at ceiling with audit, accounts for pending sink calls, and summarizes cost", async () => {
  const service = createTokenBudgetService(database, { now: () => fixedNow });
  const agentMain = `agent-main-${suite}`;
  const threadMain = `thread-main-${suite}`;
  const runId = `run-budget-${suite}`;

  await runAsTenant(tenantA, async () => {
    await database.insert(agents).values({
      id: agentMain,
      name: "财务分析师",
      type: "built_in",
      configuration: {},
    });
    await database.insert(threads).values({
      id: threadMain,
      agentId: agentMain,
      name: "12月订单对账",
    });
    await database.insert(modelTokenCalls).values(
      makeCallRow({
        tenantId: tenantA,
        agentId: agentMain,
        threadId: threadMain,
        runId,
        provider: "deepseek",
        modelName: "deepseek-chat",
        inputTokens: 70_000,
        cachedInputTokens: 50_000,
        outputTokens: 15_000,
      }),
    );
  });

  // 85,000 / 100,000 = 85% >= 80%，同一 runId 只发一次软提醒。
  const first = await service.checkCall({
    tenantId: tenantA,
    agentId: agentMain,
    threadId: threadMain,
    runId,
  });
  expect(first.action).toBe("warn");
  const second = await service.checkCall({
    tenantId: tenantA,
    agentId: agentMain,
    threadId: threadMain,
    runId,
  });
  expect(second.action).toBe("allow");

  // 模拟尚在异步落盘中的下一笔 20,000 tokens 调用（合计 105,000 >= 100,000）。
  let releaseInsert: (() => void) | null = null;
  const gatePromise = new Promise<void>((resolve) => {
    releaseInsert = resolve;
  });
  const pendingRow = makeCallRow({
    tenantId: tenantA,
    agentId: agentMain,
    threadId: threadMain,
    runId,
    provider: "deepseek",
    modelName: "deepseek-chat",
    inputTokens: 15_000,
    cachedInputTokens: 10_000,
    outputTokens: 5_000,
  });
  const wrappedSink = service.wrapSink(async (row) => {
    await gatePromise;
    await runAsTenant(row.tenantId, () =>
      database.insert(modelTokenCalls).values(row),
    );
  });
  const writePromise = wrappedSink(pendingRow);

  const blocked = await service.checkCall({
    tenantId: tenantA,
    agentId: agentMain,
    threadId: threadMain,
    runId,
  });
  expect(blocked.action).toBe("block");
  if (blocked.action !== "block") throw new Error("expected block");
  expect(blocked.refusal).toBeInstanceOf(TokenBudgetExceeded);
  expect((blocked.refusal as TokenBudgetExceeded).used).toBe(105_000);

  if (releaseInsert) (releaseInsert as () => void)();
  await writePromise;

  // 加入一条未配置单价的模型调用，验证 pricedCalls / unpricedCalls 诚实拆分。
  await runAsTenant(tenantA, () =>
    database.insert(modelTokenCalls).values(
      makeCallRow({
        tenantId: tenantA,
        agentId: agentMain,
        threadId: threadMain,
        runId: `run-unpriced-${suite}`,
        provider: "openai",
        modelName: "unpriced-model",
        inputTokens: 10_000,
        outputTokens: 2_000,
      }),
    ),
  );

  const summary = await service.costSummary(tenantA, "day", fixedNow);
  expect(summary.totals.calls).toBe(3);
  expect(summary.totals.totalTokens).toBe(117_000);
  expect(summary.totals.pricedCalls).toBe(2);
  expect(summary.totals.unpricedCalls).toBe(1);
  // deepseek 合计 input=85k (cached=60k, uncached=25k), output=20k
  // 25k*0.28 + 60k*0.028 + 20k*0.42 = 7000 + 1680 + 8400 = 17080 micro-USD
  expect(summary.totals.estimatedCostMicroUsd).toBe(17_080);
  // cache savings = 60k * (0.28 - 0.028) = 15120 micro-USD
  expect(summary.totals.cacheSavingsMicroUsd).toBe(15_120);
  expect(summary.byAgent).toHaveLength(1);
  expect(summary.byThread).toHaveLength(1);
  const topAgent = summary.byAgent[0] as (typeof summary.byAgent)[number];
  const topThread = summary.byThread[0] as (typeof summary.byThread)[number];
  expect(topAgent.name).toBe("财务分析师");
  expect(topThread.name).toBe("12月订单对账");

  const deleted = await service.deletePricing(
    tenantA,
    tenantA,
    "deepseek",
    "deepseek-chat",
  );
  expect(deleted).toBe(true);
  expect(await service.listPricing(tenantA)).toEqual([]);

  let types: string[] = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const trail = await runAsTenant(tenantA, () =>
      database
        .select({ eventType: auditEvents.eventType })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.tenantId, tenantA),
            eq(auditEvents.targetId, tenantA),
          ),
        ),
    );
    types = trail.map((entry) => entry.eventType);
    if (types.includes("token_budget.exceeded")) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(types).toContain("token_budget.updated");
  expect(types).toContain("model_pricing.updated");
  expect(types).toContain("token_budget.exceeded");
});

test("counts partial input-only usage toward enforcement while keeping costSummary totalTokens null", async () => {
  const service = createTokenBudgetService(database, { now: () => fixedNow });
  await service.upsertBudget(tenantB, tenantB, {
    perRunTokenLimit: 100_000,
    dailyTokenLimit: 100_000,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 0,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
  });
  const callId = randomUUID();
  const originalText = `openai/partial-model ${callId}`;
  const runId = `run-partial-${suite}`;
  const threadId = `thread-partial-${suite}`;
  const agentId = `agent-partial-${suite}`;
  await runAsTenant(tenantB, () =>
    database.insert(modelTokenCalls).values({
      tenantId: tenantB,
      callId,
      runId,
      threadId,
      agentId,
      executionEpoch: 1,
      modelRef: randomUUID(),
      provider: "openai",
      modelName: "partial-model",
      credentialId: randomUUID(),
      credentialDigest: sha256(`cred-${tenantB}`),
      originalModelFingerprint: sha256(`fp-${tenantB}`),
      sdkProvider: "openai",
      sdkModelId: "partial-model",
      originalText,
      originalDigest: sha256(originalText),
      outcome: "completed",
      usageStatus: "partial",
      inputTokens: 120_000,
      outputTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      receiptText: JSON.stringify({ callId }),
      receiptDigest: sha256(JSON.stringify({ callId })),
      startedAt: fixedNow,
      observedAt: fixedNow,
    }),
  );

  const runBlocked = await service.checkCall({
    tenantId: tenantB,
    agentId,
    threadId,
    runId,
  });
  expect(runBlocked.action).toBe("block");
  if (runBlocked.action !== "block") throw new Error("expected run block");
  const runRefusal = runBlocked.refusal as TokenBudgetExceeded;
  expect(runRefusal.scope).toBe("run");
  expect(runRefusal.used).toBe(120_000);

  const dayBlocked = await service.checkCall({
    tenantId: tenantB,
    agentId,
    threadId,
  });
  expect(dayBlocked.action).toBe("block");
  if (dayBlocked.action !== "block") throw new Error("expected day block");
  const dayRefusal = dayBlocked.refusal as TokenBudgetExceeded;
  expect(dayRefusal.scope).toBe("day");
  expect(dayRefusal.used).toBe(120_000);

  const summary = await service.costSummary(tenantB, "day", fixedNow);
  expect(summary.totals.partialCalls).toBe(1);
  expect(summary.totals.inputTokens).toBe(120_000);
  expect(summary.totals.totalTokens).toBeNull();
  expect(summary.totals.complete).toBe(false);
});

/*
 * F09 boundary checks (2026-12-12 delivery audit). The gate is a pre-call check against recorded usage:
 * it promises "no new call once the ceiling is reached", not "the provider bill never passes the
 * ceiling". These pin the edges of that promise so a change to either side is a visible decision.
 */
async function seedAgentThread(tenantId: string, label: string) {
  const agentId = `agent-${label}-${suite}`;
  const threadId = `thread-${label}-${suite}`;
  await runAsTenant(tenantId, async () => {
    await database.insert(agents).values({
      id: agentId,
      name: `边界测试 ${label}`,
      type: "built_in",
      configuration: {},
    });
    await database
      .insert(threads)
      .values({ id: threadId, agentId, name: `边界测试 ${label}` });
  });
  return { agentId, threadId };
}

test("two calls checked concurrently just under the ceiling both pass; the next one is blocked", async () => {
  const service = createTokenBudgetService(database, { now: () => fixedNow });
  await service.upsertBudget(tenantConcurrent, tenantConcurrent, {
    perRunTokenLimit: 0,
    dailyTokenLimit: 100_000,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 0,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
  });
  const { agentId, threadId } = await seedAgentThread(tenantConcurrent, "c");
  await runAsTenant(tenantConcurrent, () =>
    database.insert(modelTokenCalls).values(
      makeCallRow({
        tenantId: tenantConcurrent,
        agentId,
        threadId,
        runId: `run-c0-${suite}`,
        provider: "deepseek",
        modelName: "deepseek-chat",
        inputTokens: 98_000,
        outputTokens: 1_000,
      }),
    ),
  );

  // 99% used: two parallel runs both see room, because neither call's usage exists until it returns.
  const [first, second] = await Promise.all([
    service.checkCall({ tenantId: tenantConcurrent, runId: `run-c1-${suite}` }),
    service.checkCall({ tenantId: tenantConcurrent, runId: `run-c2-${suite}` }),
  ]);
  expect(first.action).not.toBe("block");
  expect(second.action).not.toBe("block");

  // Both calls finish and are recorded: the day ends over the ceiling by what was in flight.
  for (const runId of [`run-c1-${suite}`, `run-c2-${suite}`]) {
    await runAsTenant(tenantConcurrent, () =>
      database.insert(modelTokenCalls).values(
        makeCallRow({
          tenantId: tenantConcurrent,
          agentId,
          threadId,
          runId,
          provider: "deepseek",
          modelName: "deepseek-chat",
          inputTokens: 4_000,
          outputTokens: 1_000,
        }),
      ),
    );
  }
  const after = await service.checkCall({
    tenantId: tenantConcurrent,
    runId: `run-c3-${suite}`,
  });
  expect(after.action).toBe("block");
  if (after.action !== "block") throw new Error("expected block");
  const refusal = after.refusal as TokenBudgetExceeded;
  expect(refusal.used).toBe(109_000);
  expect(refusal.limit).toBe(100_000);
});

test("a model with no price counts toward token ceilings but not toward cost ceilings", async () => {
  const service = createTokenBudgetService(database, { now: () => fixedNow });
  await service.upsertBudget(tenantUnpriced, tenantUnpriced, {
    perRunTokenLimit: 0,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 1_000_000,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
  });
  await service.upsertPricing(tenantUnpriced, tenantUnpriced, {
    provider: "deepseek",
    modelName: "deepseek-chat",
    inputMicroUsdPerMtok: 280_000,
    cachedInputMicroUsdPerMtok: 28_000,
    outputMicroUsdPerMtok: 420_000,
  });
  const { agentId, threadId } = await seedAgentThread(tenantUnpriced, "d");
  await runAsTenant(tenantUnpriced, () =>
    database.insert(modelTokenCalls).values(
      makeCallRow({
        tenantId: tenantUnpriced,
        agentId,
        threadId,
        runId: `run-d-${suite}`,
        provider: "other",
        modelName: "unpriced-model",
        inputTokens: 50_000_000,
        outputTokens: 5_000_000,
      }),
    ),
  );

  // 55M tokens on a model with no price: the cost ceiling cannot see them and does not stop the next call.
  const decision = await service.checkCall({ tenantId: tenantUnpriced });
  expect(decision.action).toBe("allow");

  // The cost summary is where the gap shows: the call is listed as unpriced, with no estimated cost.
  const summary = await service.costSummary(tenantUnpriced, "day", fixedNow);
  expect(summary.totals.unpricedCalls).toBe(1);
  expect(summary.totals.pricedCalls).toBe(0);
});

test("the monthly ceiling resets at the UTC month boundary", async () => {
  const lastMoment = new Date("2026-11-30T23:59:59.000Z");
  const nextMonth = new Date("2026-12-01T00:00:01.000Z");
  const november = createTokenBudgetService(database, {
    now: () => lastMoment,
  });
  await november.upsertBudget(tenantMonth, tenantMonth, {
    perRunTokenLimit: 0,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 1_000_000,
    dailyCostMicroUsd: 0,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
  });
  const { agentId, threadId } = await seedAgentThread(tenantMonth, "e");
  await runAsTenant(tenantMonth, () =>
    database.insert(modelTokenCalls).values(
      makeCallRow({
        tenantId: tenantMonth,
        agentId,
        threadId,
        runId: `run-e-${suite}`,
        provider: "deepseek",
        modelName: "deepseek-chat",
        inputTokens: 1_000_000,
        outputTokens: 0,
        startedAt: new Date("2026-11-30T23:00:00.000Z"),
      }),
    ),
  );

  expect((await november.checkCall({ tenantId: tenantMonth })).action).toBe(
    "block",
  );
  const december = createTokenBudgetService(database, { now: () => nextMonth });
  expect((await december.checkCall({ tenantId: tenantMonth })).action).toBe(
    "allow",
  );
});
