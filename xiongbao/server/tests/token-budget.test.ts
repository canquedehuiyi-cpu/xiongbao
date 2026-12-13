import { describe, expect, test } from "bun:test";
import { EventType } from "@ag-ui/client";
import type { LanguageModel } from "ai";
import { Hono } from "hono";
import { firstValueFrom, throwError } from "rxjs";
import { createAgentModelProxy } from "../src/agents/model-proxy/proxy";
import { createAgentModelTokens } from "../src/agents/model-proxy/token";
import type { AppVariables } from "../src/auth/guards";
import {
  appendBudgetNotice,
  type MeteredBinding,
  type ModelTokenCallRow,
  meteredLanguageModel,
  sha256Hex,
  type TokenBudgetGate,
  withinModelRun,
  withModelRun,
} from "../src/models/token-metering";
import {
  createStaleAdminGate,
  QUOTA_ADMIN_PATHS,
} from "../src/plugins/admin-session-gate";
import {
  findTokenBudgetExceeded,
  type QuotaService,
  quotaRefusalAsRunError,
  TOKEN_BUDGET_RUN_ERROR_CODE,
  TokenBudgetExceeded,
} from "../src/quota/limits";
import { createQuotaRoutes } from "../src/quota/routes";
import {
  computeCallCostMicroUsd,
  defaultTokenBudget,
  enforcementRowTokens,
  evaluateTokenBudget,
  formatUsdFromMicroUsd,
  parseBudgetInput,
  parsePricingInput,
  parseSummaryRange,
  summaryWindow,
  type TokenBudgetConfig,
  type TokenBudgetService,
} from "../src/quota/token-budget";

const sampleBinding: MeteredBinding = {
  tenantId: "tenant-alpha",
  agentId: "agent-analyst",
  modelRef: "11111111-1111-4111-8111-111111111111",
  provider: "deepseek",
  modelName: "deepseek-chat",
  credentialId: "22222222-2222-4222-8222-222222222222",
  credentialDigest: sha256Hex("cred-v1"),
  originalModelFingerprint: sha256Hex("fp-v1"),
  originalText: "deepseek/deepseek-chat",
};

describe("computeCallCostMicroUsd", () => {
  const rate = {
    inputMicroUsdPerMtok: 280_000,
    cachedInputMicroUsdPerMtok: 28_000,
    outputMicroUsdPerMtok: 420_000,
  };

  test("splits cached and uncached input tokens using integer rounding", () => {
    const result = computeCallCostMicroUsd(
      {
        inputTokens: 1_000_000,
        cachedInputTokens: 800_000,
        outputTokens: 100_000,
      },
      rate,
    );
    // 200k * 0.28 + 800k * 0.028 + 100k * 0.42 = 0.056 + 0.0224 + 0.042 = $0.1204
    expect(result.costMicroUsd).toBe(120_400);
    // 800k * (0.28 - 0.028) = $0.2016
    expect(result.cacheSavingsMicroUsd).toBe(201_600);
  });

  test("returns null cost when neither input nor output usage is reported", () => {
    const result = computeCallCostMicroUsd(
      { inputTokens: null, cachedInputTokens: null, outputTokens: null },
      rate,
    );
    expect(result).toEqual({ costMicroUsd: null, cacheSavingsMicroUsd: null });
  });

  test("clamps cached tokens above total input so uncached cost never turns negative", () => {
    const result = computeCallCostMicroUsd(
      {
        inputTokens: 100_000,
        cachedInputTokens: 150_000,
        outputTokens: 0,
      },
      rate,
    );
    expect(result.costMicroUsd).toBe(2_800);
    expect(result.cacheSavingsMicroUsd).toBe(25_200);
  });

  test("formats micro-USD values clearly for human-readable warnings", () => {
    expect(formatUsdFromMicroUsd(0)).toBe("$0.00");
    expect(formatUsdFromMicroUsd(1_500_000)).toBe("$1.50");
    expect(formatUsdFromMicroUsd(2_500)).toBe("$0.0025");
  });
});

describe("evaluateTokenBudget", () => {
  const baseConfig = {
    perRunTokenLimit: 100_000,
    dailyTokenLimit: 500_000,
    monthlyTokenLimit: 2_000_000,
    dailyCostMicroUsd: 1_000_000,
    monthlyCostMicroUsd: 10_000_000,
    softWarnPercent: 80,
  };

  const baseSnapshot = {
    dayPeriod: "2026-12-11",
    monthPeriod: "2026-12",
    runId: "run-1",
    runTokens: 10_000,
    dailyTokens: 10_000,
    monthlyTokens: 10_000,
    dailyCostMicroUsd: 10_000,
    monthlyCostMicroUsd: 10_000,
  };

  test("allows calls below the soft threshold or when all limits are zero", () => {
    expect(evaluateTokenBudget(baseConfig, baseSnapshot)).toEqual({
      action: "allow",
    });
    expect(
      evaluateTokenBudget(defaultTokenBudget(), {
        ...baseSnapshot,
        runTokens: 99_999_999,
        monthlyCostMicroUsd: 99_999_999,
      }),
    ).toEqual({ action: "allow" });
  });

  test("returns the highest-ratio soft warning once softWarnPercent is reached", () => {
    const decision = evaluateTokenBudget(baseConfig, {
      ...baseSnapshot,
      runTokens: 82_000,
      dailyCostMicroUsd: 910_000,
    });
    expect(decision.action).toBe("warn");
    if (decision.action !== "warn") throw new Error("expected warn");
    expect(decision.scope).toBe("day");
    expect(decision.dimension).toBe("cost");
    expect(decision.percent).toBe(91);
    expect(decision.message).toContain("今日估算费用已使用约 91%");
  });

  test("blocks hard ceiling hits across run, day, month token and cost dimensions", () => {
    const cases: {
      patch: Partial<typeof baseSnapshot>;
      scope: "run" | "day" | "month";
      dimension: "tokens" | "cost";
    }[] = [
      { patch: { runTokens: 100_000 }, scope: "run", dimension: "tokens" },
      { patch: { dailyTokens: 500_001 }, scope: "day", dimension: "tokens" },
      {
        patch: { monthlyTokens: 2_000_000 },
        scope: "month",
        dimension: "tokens",
      },
      {
        patch: { dailyCostMicroUsd: 1_000_000 },
        scope: "day",
        dimension: "cost",
      },
      {
        patch: { monthlyCostMicroUsd: 12_000_000 },
        scope: "month",
        dimension: "cost",
      },
    ];
    for (const item of cases) {
      const decision = evaluateTokenBudget(baseConfig, {
        ...baseSnapshot,
        ...item.patch,
      });
      expect(decision.action).toBe("block");
      if (decision.action !== "block") throw new Error("expected block");
      expect(decision.refusal).toBeInstanceOf(TokenBudgetExceeded);
      const refusal = decision.refusal as TokenBudgetExceeded;
      expect(refusal.scope).toBe(item.scope);
      expect(refusal.dimension).toBe(item.dimension);
      expect(refusal.code).toBe(TOKEN_BUDGET_RUN_ERROR_CODE);
    }
  });

  test("skips per-run limit when runId is null (external proxy path)", () => {
    const decision = evaluateTokenBudget(baseConfig, {
      ...baseSnapshot,
      runId: null,
      runTokens: 999_999,
    });
    expect(decision).toEqual({ action: "allow" });
  });
});

describe("meteredLanguageModel budget gate (built-in path)", () => {
  test("appends a trailing user notice on soft warn without mutating caller prompt", async () => {
    const seenPrompts: unknown[][] = [];
    const fakeModel = {
      provider: "deepseek",
      modelId: "deepseek-chat",
      async doGenerate(options: { prompt: unknown[] }) {
        seenPrompts.push(options.prompt);
        return { usage: { inputTokens: 10, outputTokens: 5 } };
      },
      async doStream(options: { prompt: unknown[] }) {
        seenPrompts.push(options.prompt);
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({
                type: "finish",
                finishReason: "stop",
                usage: { inputTokens: 10, outputTokens: 5 },
              });
              controller.close();
            },
          }),
        };
      },
    };
    const gate: TokenBudgetGate = {
      async beforeCall() {
        return {
          action: "warn",
          scope: "run",
          dimension: "tokens",
          used: 85_000,
          limit: 100_000,
          percent: 85,
          message: "【预算提醒】请尽快收尾。",
        };
      },
    };
    const wrapped = meteredLanguageModel(
      fakeModel as unknown as LanguageModel,
      sampleBinding,
      async () => {},
      gate,
    ) as unknown as typeof fakeModel;

    const originalPrompt = [
      { role: "system", content: "stable prefix" },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ];
    await withinModelRun({ runId: "run-w", threadId: "th-1" }, () =>
      wrapped.doGenerate({ prompt: originalPrompt }),
    );
    expect(originalPrompt).toHaveLength(2);
    const forwarded = seenPrompts[0];
    expect(forwarded).toHaveLength(3);
    expect(forwarded[0]).toEqual(originalPrompt[0]);
    expect(forwarded[2]).toEqual({
      role: "user",
      content: [{ type: "text", text: "【预算提醒】请尽快收尾。" }],
    });
  });

  test("strictly blocks both doGenerate and doStream before touching the upstream model", async () => {
    let generateCalls = 0;
    let streamCalls = 0;
    const recorded: ModelTokenCallRow[] = [];
    const fakeModel = {
      provider: "deepseek",
      modelId: "deepseek-chat",
      async doGenerate() {
        generateCalls += 1;
        return { usage: { inputTokens: 100, outputTokens: 50 } };
      },
      async doStream() {
        streamCalls += 1;
        return { stream: new ReadableStream() };
      },
    };
    const refusal = new TokenBudgetExceeded(
      "run",
      "tokens",
      100_000,
      100_000,
      "run-stop",
      "单次运行 Token 用量已达预算上限。",
    );
    const gate: TokenBudgetGate = {
      async beforeCall() {
        return { action: "block", refusal };
      },
    };
    const wrapped = meteredLanguageModel(
      fakeModel as unknown as LanguageModel,
      sampleBinding,
      async (row) => {
        recorded.push(row);
      },
      gate,
    ) as unknown as typeof fakeModel;

    await expect(
      withinModelRun({ runId: "run-stop", threadId: "th-1" }, () =>
        wrapped.doGenerate(),
      ),
    ).rejects.toBe(refusal);
    await expect(
      withinModelRun({ runId: "run-stop", threadId: "th-1" }, () =>
        wrapped.doStream(),
      ),
    ).rejects.toBe(refusal);
    expect(generateCalls).toBe(0);
    expect(streamCalls).toBe(0);
    expect(recorded).toHaveLength(0);
  });

  test("maps TokenBudgetExceeded on a turn stream to RUN_ERROR", async () => {
    const refusal = new TokenBudgetExceeded(
      "day",
      "cost",
      1_200_000,
      1_000_000,
      "2026-12-11",
      "今日估算费用已达预算上限。",
    );
    const event = await firstValueFrom(
      quotaRefusalAsRunError(
        withModelRun(
          { runId: "run-err", threadId: "th-err" },
          throwError(() => refusal),
        ),
      ),
    );
    const shaped = event as {
      type: string;
      code: string;
      message: string;
      rawEvent: Record<string, unknown>;
    };
    expect(shaped.type).toBe(EventType.RUN_ERROR);
    expect(shaped.code).toBe(TOKEN_BUDGET_RUN_ERROR_CODE);
    expect(shaped.message).toBe("今日估算费用已达预算上限。");
    expect(shaped.rawEvent.scope).toBe("day");
    expect(shaped.rawEvent.dimension).toBe("cost");
    expect(appendBudgetNotice("raw-options", "msg")).toBe("raw-options");
  });

  test("unwraps TokenBudgetExceeded wrapped in nested cause or lastError chains and tolerates cycles", async () => {
    const refusal = new TokenBudgetExceeded(
      "run",
      "tokens",
      120_000,
      100_000,
      "run-wrapped",
      "单次运行 Token 用量已达预算上限。",
    );
    const wrapped = new Error("BuiltInAgent failed", {
      cause: new Error("stream error", { cause: refusal }),
    });
    const event = await firstValueFrom(
      quotaRefusalAsRunError(throwError(() => wrapped)),
    );
    const shaped = event as {
      type: string;
      code: string;
      message: string;
      rawEvent: Record<string, unknown>;
    };
    expect(shaped.type).toBe(EventType.RUN_ERROR);
    expect(shaped.code).toBe(TOKEN_BUDGET_RUN_ERROR_CODE);
    expect(shaped.rawEvent.used).toBe(120_000);
    expect(shaped.rawEvent.limit).toBe(100_000);

    const retryLike = Object.assign(new Error("retry failed"), {
      lastError: refusal,
    });
    expect(findTokenBudgetExceeded(retryLike)).toBe(refusal);

    const cyclic = new Error("loop") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(findTokenBudgetExceeded(cyclic)).toBeNull();
  });

  test("counts known single-sided partial usage in enforcementRowTokens", () => {
    expect(
      enforcementRowTokens({
        totalTokens: null,
        inputTokens: 120_000,
        outputTokens: null,
      }),
    ).toBe(120_000);
    expect(
      enforcementRowTokens({
        totalTokens: null,
        inputTokens: null,
        outputTokens: 35_000,
      }),
    ).toBe(35_000);
    expect(
      enforcementRowTokens({
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
      }),
    ).toBe(0);
    expect(
      enforcementRowTokens({
        totalTokens: 150_000,
        inputTokens: 100_000,
        outputTokens: 50_000,
      }),
    ).toBe(150_000);
  });
});

describe("external agent model proxy budget hard stop", () => {
  test("returns HTTP 429 on both responses and messages wires without calling upstream", async () => {
    const tokens = createAgentModelTokens({ encryptionKey: "k".repeat(32) });
    const issued = tokens.issue({
      tenantId: "tenant-ext",
      agentId: "agent-codex",
      threadId: "thread-ext",
    });
    let resolveCalls = 0;
    const seenClaims: {
      tenantId: string;
      agentId: string;
      threadId: string;
    }[] = [];
    const proxy = createAgentModelProxy({
      tokens,
      employeeActive: async () => true,
      resolveUpstream: async () => {
        resolveCalls += 1;
        return null;
      },
      quota: async (tenantId, claims) => {
        seenClaims.push({
          tenantId,
          agentId: claims.agentId,
          threadId: claims.threadId,
        });
        return "本月 Token 用量已达预算上限。";
      },
      sink: async () => {},
    });

    for (const wire of ["responses", "messages"] as const) {
      const request = new Request(
        `https://xb.local/api/agent-model/v1/${wire}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${issued.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "any" }),
        },
      );
      const response = await proxy.forward(request, wire);
      expect(response.status).toBe(429);
      const body = (await response.json()) as {
        error: { message: string; type: string };
      };
      expect(body.error.type).toBe("rate_limit_error");
      expect(body.error.message).toContain("本月 Token 用量已达预算上限");
    }
    expect(resolveCalls).toBe(0);
    expect(seenClaims).toEqual([
      {
        tenantId: "tenant-ext",
        agentId: "agent-codex",
        threadId: "thread-ext",
      },
      {
        tenantId: "tenant-ext",
        agentId: "agent-codex",
        threadId: "thread-ext",
      },
    ]);
  });
});

describe("budget parsers, routes, and stale-admin gate", () => {
  test("validates budget, pricing, and range parameters", () => {
    expect(parseBudgetInput({ perRunTokenLimit: -1 }).ok).toBe(false);
    expect(parseBudgetInput({ softWarnPercent: 100 }).ok).toBe(false);
    expect(parseBudgetInput({ softWarnPercent: 0 }).ok).toBe(false);
    expect(parseBudgetInput({ dailyTokenLimit: 1.5 }).ok).toBe(false);
    expect(
      parseBudgetInput({
        perRunTokenLimit: 50_000,
        dailyTokenLimit: 200_000,
        softWarnPercent: 75,
      }),
    ).toEqual({
      ok: true,
      value: {
        perRunTokenLimit: 50_000,
        dailyTokenLimit: 200_000,
        monthlyTokenLimit: 0,
        dailyCostMicroUsd: 0,
        monthlyCostMicroUsd: 0,
        softWarnPercent: 75,
      },
    });
    expect(parsePricingInput({ provider: " ", modelName: "m" }).ok).toBe(false);
    expect(
      parsePricingInput({
        provider: "DeepSeek",
        modelName: " deepseek-chat ",
        inputMicroUsdPerMtok: 280_000,
        cachedInputMicroUsdPerMtok: 28_000,
        outputMicroUsdPerMtok: 420_000,
      }),
    ).toEqual({
      ok: true,
      value: {
        provider: "deepseek",
        modelName: "deepseek-chat",
        inputMicroUsdPerMtok: 280_000,
        cachedInputMicroUsdPerMtok: 28_000,
        outputMicroUsdPerMtok: 420_000,
      },
    });
    expect(parseSummaryRange(undefined)).toBe("month");
    expect(parseSummaryRange("day")).toBe("day");
    expect(parseSummaryRange("week")).toBe("week");
    expect(parseSummaryRange("year")).toBeNull();

    const week = summaryWindow("week", new Date("2026-12-11T08:00:00Z"));
    expect(week.period).toBe("2026-12-05..2026-12-11");
    expect(week.start.toISOString()).toBe("2026-12-05T00:00:00.000Z");
    expect(week.end.toISOString()).toBe("2026-12-12T00:00:00.000Z");
  });

  test("rejects member writes with 403 and protects budget/pricing writes with QUOTA_ADMIN_PATHS", async () => {
    const stubBudget: Pick<
      TokenBudgetService,
      | "getBudget"
      | "upsertBudget"
      | "listPricing"
      | "upsertPricing"
      | "deletePricing"
      | "costSummary"
    > = {
      getBudget: async () => defaultTokenBudget(),
      upsertBudget: async (_t, actor, input): Promise<TokenBudgetConfig> => ({
        ...input,
        updatedBy: actor,
        updatedAt: "2026-12-11T00:00:00.000Z",
      }),
      listPricing: async () => [],
      upsertPricing: async (_t, actor, input) => ({
        ...input,
        updatedBy: actor,
        updatedAt: "2026-12-11T00:00:00.000Z",
      }),
      deletePricing: async () => true,
      costSummary: async (_t, range) => ({
        range,
        period: "2026-12",
        start: "2026-12-01T00:00:00.000Z",
        end: "2027-01-01T00:00:00.000Z",
        scope: "coworker-calls",
        totals: {
          calls: 0,
          reportedCalls: 0,
          partialCalls: 0,
          unknownUsageCalls: 0,
          unsettledCalls: 0,
          complete: true,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          totalTokens: null,
          cacheHitRate: null,
          pricedCalls: 0,
          unpricedCalls: 0,
          estimatedCostMicroUsd: null,
          cacheSavingsMicroUsd: null,
        },
        byAgent: [],
        byThread: [],
        byModel: [],
      }),
    };

    let role: "admin" | "user" = "user";
    const makeActor = () =>
      ({
        id: "u-1",
        email: "u1@example.com",
        name: "User One",
        role,
      }) as AppVariables["actor"];

    const app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/quota",
      createQuotaRoutes(
        {} as never,
        {} as QuotaService,
        async (context, next) => {
          context.set("actor", makeActor());
          await next();
        },
        stubBudget,
      ),
    );

    const readRes = await app.request("/api/quota/budget");
    expect(readRes.status).toBe(200);

    const badRange = await app.request("/api/quota/cost-summary?range=quarter");
    expect(badRange.status).toBe(400);

    const memberPut = await app.request("/api/quota/budget", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dailyTokenLimit: 1000 }),
    });
    expect(memberPut.status).toBe(403);

    const memberPriceDel = await app.request(
      "/api/quota/pricing?provider=openai&modelName=gpt-5",
      { method: "DELETE" },
    );
    expect(memberPriceDel.status).toBe(403);

    role = "admin";
    const adminPut = await app.request("/api/quota/budget", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dailyTokenLimit: 1000, softWarnPercent: 85 }),
    });
    expect(adminPut.status).toBe(200);
    const adminBody = (await adminPut.json()) as { budget: TokenBudgetConfig };
    expect(adminBody.budget.dailyTokenLimit).toBe(1000);
    expect(adminBody.budget.softWarnPercent).toBe(85);

    const adminPricePut = await app.request("/api/quota/pricing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "DeepSeek",
        modelName: "deepseek-chat",
        inputMicroUsdPerMtok: 280_000,
        cachedInputMicroUsdPerMtok: 28_000,
        outputMicroUsdPerMtok: 420_000,
      }),
    });
    expect(adminPricePut.status).toBe(200);

    const gatedApp = new Hono<{ Variables: AppVariables }>();
    let gateHits = 0;
    gatedApp.use(
      "/api/quota/*",
      createStaleAdminGate(async (context, next) => {
        gateHits += 1;
        context.set("actor", makeActor());
        await next();
      }, QUOTA_ADMIN_PATHS),
    );
    gatedApp.all("/api/quota/*", (context) => context.json({ ok: true }));

    expect((await gatedApp.request("/api/quota/budget")).status).toBe(200);
    expect(gateHits).toBe(0);
    expect(
      (await gatedApp.request("/api/quota/budget", { method: "PUT" })).status,
    ).toBe(403);
    expect(
      (await gatedApp.request("/api/quota/pricing", { method: "PUT" })).status,
    ).toBe(403);
    expect(
      (await gatedApp.request("/api/quota/pricing", { method: "DELETE" }))
        .status,
    ).toBe(403);
    expect(gateHits).toBe(3);
  });
});

describe("budget edges (F09)", () => {
  const config = {
    perRunTokenLimit: 0,
    dailyTokenLimit: 100_000,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 0,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
  };
  const at = (dailyTokens: number) =>
    evaluateTokenBudget(config, {
      dayPeriod: "2026-12-13",
      monthPeriod: "2026-12",
      runId: null,
      runTokens: 0,
      dailyTokens,
      monthlyTokens: 0,
      dailyCostMicroUsd: 0,
      monthlyCostMicroUsd: 0,
    });

  test("79% passes quietly, 80% warns", () => {
    expect(at(79_999)).toEqual({ action: "allow" });
    const warned = at(80_000);
    expect(warned.action).toBe("warn");
    if (warned.action !== "warn") throw new Error("expected warn");
    expect(warned.percent).toBe(80);
  });

  test("one token under the ceiling still lets the last call through; reaching it blocks the next", () => {
    const last = at(99_999);
    expect(last.action).toBe("warn");
    if (last.action !== "warn") throw new Error("expected warn");
    // Never shows 100% while a call is still allowed.
    expect(last.percent).toBe(99);
    expect(at(100_000).action).toBe("block");
    expect(at(150_000).action).toBe("block");
  });

  test("day and month windows are UTC and end exactly at midnight", () => {
    const beforeMidnight = summaryWindow(
      "month",
      new Date("2026-12-31T23:59:59.999Z"),
    );
    const afterMidnight = summaryWindow(
      "month",
      new Date("2027-01-01T00:00:00.000Z"),
    );
    expect(beforeMidnight.period).toBe("2026-12");
    expect(afterMidnight.period).toBe("2027-01");
    expect(beforeMidnight.end.toISOString()).toBe(
      afterMidnight.start.toISOString(),
    );
    const day = summaryWindow("day", new Date("2026-12-13T23:59:59.999Z"));
    expect(day.end.toISOString()).toBe("2026-12-14T00:00:00.000Z");
  });
});
