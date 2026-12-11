import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TokenBudgetSection } from "@/components/quota/token-budget-section";
import {
  type CostSummary,
  formatCacheHitRate,
  formatExactMicroUsd,
  formatMicroUsd,
  microUsdToInputString,
  parseNonNegativeIntInput,
  parseUsdToMicroUsd,
  type TokenBudgetResponse,
} from "@/lib/quota/queries";

let registeredHere = false;
beforeAll(() => {
  if (!("document" in globalThis)) {
    GlobalRegistrator.register();
    registeredHere = true;
  }
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister();
});

const sampleBudgetResponse: TokenBudgetResponse = {
  budget: {
    perRunTokenLimit: 100_000,
    dailyTokenLimit: 500_000,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 1_500_000,
    monthlyCostMicroUsd: 0,
    softWarnPercent: 80,
    updatedBy: "admin-1",
    updatedAt: "2026-12-11T08:00:00.000Z",
  },
  pricing: [
    {
      provider: "deepseek",
      modelName: "deepseek-chat",
      inputMicroUsdPerMtok: 280_000,
      cachedInputMicroUsdPerMtok: 28_000,
      outputMicroUsdPerMtok: 420_000,
      updatedBy: "admin-1",
      updatedAt: "2026-12-11T08:00:00.000Z",
    },
  ],
};

function makeSummary(range: "day" | "week" | "month"): CostSummary {
  return {
    range,
    period:
      range === "day"
        ? "2026-12-11"
        : range === "week"
          ? "2026-12-05..2026-12-11"
          : "2026-12",
    start: "2026-12-01T00:00:00.000Z",
    end: "2027-01-01T00:00:00.000Z",
    scope: "coworker-calls",
    totals: {
      calls: 4,
      reportedCalls: 4,
      partialCalls: 0,
      unknownUsageCalls: 0,
      unsettledCalls: 0,
      complete: true,
      inputTokens: 1_000_000,
      cachedInputTokens: 850_000,
      outputTokens: 200_000,
      totalTokens: 1_200_000,
      cacheHitRate: 0.85,
      pricedCalls: 3,
      unpricedCalls: 1,
      estimatedCostMicroUsd: 149_800,
      cacheSavingsMicroUsd: 214_200,
    },
    byAgent: [
      {
        id: "agent-fin",
        name: "财务分析师",
        calls: 3,
        inputTokens: 900_000,
        cachedInputTokens: 800_000,
        outputTokens: 150_000,
        totalTokens: 1_050_000,
        estimatedCostMicroUsd: 149_800,
        pricedCalls: 3,
        unpricedCalls: 0,
      },
    ],
    byThread: [
      {
        id: "thread-orders",
        name: "12月订单对账",
        calls: 3,
        inputTokens: 900_000,
        cachedInputTokens: 800_000,
        outputTokens: 150_000,
        totalTokens: 1_050_000,
        estimatedCostMicroUsd: 149_800,
        pricedCalls: 3,
        unpricedCalls: 0,
      },
    ],
    byModel: [
      {
        provider: "deepseek",
        modelName: "deepseek-chat",
        calls: 3,
        inputTokens: 900_000,
        cachedInputTokens: 800_000,
        outputTokens: 150_000,
        totalTokens: 1_050_000,
        estimatedCostMicroUsd: 149_800,
        cacheSavingsMicroUsd: 214_200,
        pricing: {
          inputMicroUsdPerMtok: 280_000,
          cachedInputMicroUsdPerMtok: 28_000,
          outputMicroUsdPerMtok: 420_000,
        },
      },
    ],
  };
}

function renderSection(isAdmin: boolean) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TokenBudgetSection isAdmin={isAdmin} />
    </QueryClientProvider>,
  );
}

describe("micro-USD decimal helpers", () => {
  test("converts decimal USD strings without floating-point drift", () => {
    expect(parseUsdToMicroUsd("")).toBe(0);
    expect(parseUsdToMicroUsd("0")).toBe(0);
    expect(parseUsdToMicroUsd("0.28")).toBe(280_000);
    expect(parseUsdToMicroUsd("0.028")).toBe(28_000);
    expect(parseUsdToMicroUsd("19.99")).toBe(19_990_000);
    expect(parseUsdToMicroUsd("0.000001")).toBe(1);
    expect(parseUsdToMicroUsd("0.0000001")).toBeNull();
    expect(parseUsdToMicroUsd("-1")).toBeNull();
    expect(parseUsdToMicroUsd("1e3")).toBeNull();

    expect(microUsdToInputString(0)).toBe("0");
    expect(microUsdToInputString(280_000)).toBe("0.28");
    expect(microUsdToInputString(1_500_000)).toBe("1.5");
    expect(formatExactMicroUsd(28_000)).toBe("$0.028");
    expect(formatExactMicroUsd(1)).toBe("$0.000001");
    expect(formatMicroUsd(null)).toBe("未知");
    expect(formatMicroUsd(0)).toBe("$0.00");
    expect(formatMicroUsd(149_800)).toBe("$0.15");
    expect(formatMicroUsd(2_500)).toBe("$0.0025");

    expect(parseNonNegativeIntInput("")).toBe(0);
    expect(parseNonNegativeIntInput("50000")).toBe(50_000);
    expect(parseNonNegativeIntInput("-5")).toBeNull();
    expect(parseNonNegativeIntInput("12.3")).toBeNull();

    expect(formatCacheHitRate(null)).toBe("—");
    expect(formatCacheHitRate(0.9234)).toBe("92.3%");
  });
});

describe("TokenBudgetSection", () => {
  test("renders metrics, rankings, unpriced disclosure, and switches summary range", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/api/quota/budget")) {
        return new Response(JSON.stringify(sampleBudgetResponse), {
          status: 200,
        });
      }
      const range = url.includes("range=day")
        ? "day"
        : url.includes("range=week")
          ? "week"
          : "month";
      return new Response(JSON.stringify(makeSummary(range)), { status: 200 });
    }) as typeof fetch;

    const view = renderSection(false);
    expect(await view.findByText("85.0%")).toBeTruthy();
    expect(view.getByText("1,200,000")).toBeTruthy();
    expect(view.getAllByText("$0.15").length).toBeGreaterThan(0);
    expect(view.getByText("$0.21")).toBeTruthy();
    expect(view.getByText("$0.28")).toBeTruthy();
    expect(view.getByText("$0.028")).toBeTruthy();
    expect(view.getByText("$0.42")).toBeTruthy();
    expect(view.getByText("$1.5")).toBeTruthy();
    expect(view.getByText(/已计价 3 次，另有 1 次未计价/)).toBeTruthy();
    expect(view.getByText("财务分析师")).toBeTruthy();
    expect(view.getByText("12月订单对账")).toBeTruthy();

    // 非管理员仅可读，不显示任何写入按钮。
    expect(view.getAllByText("不限").length).toBeGreaterThan(0);
    expect(view.queryByRole("button", { name: "保存预算" })).toBeNull();
    expect(view.queryByRole("button", { name: "保存单价" })).toBeNull();

    const user = userEvent.setup({ document: view.baseElement.ownerDocument });
    await user.click(view.getByRole("button", { name: "今日" }));
    await waitFor(() =>
      expect(
        requestedUrls.some((url) =>
          url.includes("/api/quota/cost-summary?range=day"),
        ),
      ).toBe(true),
    );
    expect(view.getByText(/2026-12-11/)).toBeTruthy();
  });

  test("validates input and submits admin budget, pricing upsert, and pricing delete", async () => {
    const writes: { method: string; url: string; body: unknown }[] = [];
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        writes.push({
          method,
          url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        });
      }
      if (url.includes("/api/quota/budget") && method === "GET") {
        return new Response(JSON.stringify(sampleBudgetResponse), {
          status: 200,
        });
      }
      if (url.includes("/api/quota/budget") && method === "PUT") {
        return new Response(
          JSON.stringify({
            budget: {
              ...sampleBudgetResponse.budget,
              dailyTokenLimit: 800_000,
              dailyCostMicroUsd: 2_500_000,
              softWarnPercent: 85,
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/quota/pricing") && method === "PUT") {
        return new Response(
          JSON.stringify({
            pricing: {
              provider: "openai",
              modelName: "gpt-5",
              inputMicroUsdPerMtok: 1_250_000,
              cachedInputMicroUsdPerMtok: 125_000,
              outputMicroUsdPerMtok: 10_000_000,
              updatedBy: "admin-1",
              updatedAt: "2026-12-11T09:00:00.000Z",
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/quota/pricing") && method === "DELETE") {
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify(makeSummary("month")), {
        status: 200,
      });
    }) as typeof fetch;

    const view = renderSection(true);
    const dailyTokenInput = await view.findByLabelText("每日 Token 上限");
    const dailyCostInput = view.getByLabelText("每日费用上限（USD）");
    const softWarnInput = view.getByLabelText("软预警阈值（%）");
    const user = userEvent.setup({ document: view.baseElement.ownerDocument });

    // 非法阈值在客户端直接拦截，不发写请求。
    await user.clear(softWarnInput);
    await user.type(softWarnInput, "100");
    await user.click(view.getByRole("button", { name: "保存预算" }));
    expect(view.getByRole("alert").textContent).toContain("1 到 99");
    expect(writes).toHaveLength(0);

    await user.clear(dailyTokenInput);
    await user.type(dailyTokenInput, "800000");
    await user.clear(dailyCostInput);
    await user.type(dailyCostInput, "2.5");
    await user.clear(softWarnInput);
    await user.type(softWarnInput, "85");
    await user.click(view.getByRole("button", { name: "保存预算" }));

    await waitFor(() => expect(writes).toHaveLength(1));
    const budgetWrite = writes[0] as (typeof writes)[number];
    expect(budgetWrite.method).toBe("PUT");
    expect(budgetWrite.url).toContain("/api/quota/budget");
    expect(budgetWrite.body).toEqual({
      perRunTokenLimit: 100_000,
      dailyTokenLimit: 800_000,
      monthlyTokenLimit: 0,
      dailyCostMicroUsd: 2_500_000,
      monthlyCostMicroUsd: 0,
      softWarnPercent: 85,
    });

    await user.type(view.getByLabelText("提供方"), "OpenAI");
    await user.type(view.getByLabelText("模型名"), "gpt-5");
    await user.clear(view.getByLabelText("输入单价（USD）"));
    await user.type(view.getByLabelText("输入单价（USD）"), "1.25");
    await user.clear(view.getByLabelText("缓存读取单价（USD）"));
    await user.type(view.getByLabelText("缓存读取单价（USD）"), "0.125");
    await user.clear(view.getByLabelText("输出单价（USD）"));
    await user.type(view.getByLabelText("输出单价（USD）"), "10");
    await user.click(view.getByRole("button", { name: "保存单价" }));

    await waitFor(() => expect(writes).toHaveLength(2));
    const pricingWrite = writes[1] as (typeof writes)[number];
    expect(pricingWrite.method).toBe("PUT");
    expect(pricingWrite.url).toContain("/api/quota/pricing");
    expect(pricingWrite.body).toEqual({
      provider: "openai",
      modelName: "gpt-5",
      inputMicroUsdPerMtok: 1_250_000,
      cachedInputMicroUsdPerMtok: 125_000,
      outputMicroUsdPerMtok: 10_000_000,
    });

    await user.click(
      view.getByRole("button", { name: "删除 deepseek/deepseek-chat 单价" }),
    );
    await waitFor(() => expect(writes).toHaveLength(3));
    const deleteWrite = writes[2] as (typeof writes)[number];
    expect(deleteWrite.method).toBe("DELETE");
    expect(deleteWrite.url).toContain(
      "/api/quota/pricing?provider=deepseek&modelName=deepseek-chat",
    );
  });
});
