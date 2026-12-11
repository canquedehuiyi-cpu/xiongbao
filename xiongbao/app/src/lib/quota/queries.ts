import { queryOptions } from "@tanstack/react-query";
import { client } from "@/lib/client";

/** What the plan allows, as the server reads it from the tenant's own subscription. */
export type PlanLimits = {
  wakers: number;
  tasksPerMonth: number;
  devices: number;
  customModels: boolean;
};

/** What has been used, counted from the rows rather than from a tally that could drift. */
export type QuotaUsage = {
  period: string;
  wakers: number;
  tasks: number;
  devices: number;
  models: number;
};

/**
 * Model tokens this billing period, counted from every model call a coworker's run makes, on a bound
 * model or on the deployment's default model (spec K2). Internal routing and titling calls are not
 * counted.
 *
 * A sum is null when no call reported a number for it: unknown, which is not the same as zero, and
 * nothing on screen may turn one into the other. `complete` is false while any call is unreported,
 * only partly reported, or still unsettled.
 */
export type TokenUsage = {
  period: string;
  scope: "coworker-calls";
  calls: number;
  reportedCalls: number;
  partialCalls: number;
  unknownUsageCalls: number;
  unsettledCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  complete: boolean;
};

export type Quota = {
  /** null means this workspace has no subscription, which means no ceiling is applied to it. */
  plan: { id: string; name: string } | null;
  limits: PlanLimits | null;
  usage: QuotaUsage;
  tokens: TokenUsage;
};

/** What the token meter can see, said wherever its number is shown. */
export const TOKEN_SCOPE_CAPTION =
  "统计员工的全部模型调用（含部署默认模型），不含内部路由与命名调用";

/**
 * The token line as text.
 *
 * Four answers, and none of them is a 0 the meter did not read: no calls at all; calls but no total
 * from any of them; a known total plus calls whose usage is not (yet) known; and a complete total.
 */
export function tokenReadout(tokens: TokenUsage): string {
  if (tokens.calls === 0) return "本月暂无计量调用";
  if (tokens.totalTokens === null) {
    return `Token 用量未知（${tokens.calls} 次调用未上报）`;
  }
  const known = `${tokens.totalTokens.toLocaleString("zh-CN")} tokens`;
  if (tokens.complete) return known;
  // A call still running may already have reported, so it is only counted when nothing else is.
  const missing =
    tokens.unknownUsageCalls + tokens.partialCalls || tokens.unsettledCalls;
  return `已知 ${known}，另有 ${missing} 次调用用量未知`;
}

export type Tier = {
  id: string;
  name: string;
  limits: PlanLimits;
};

export type TokenBudgetConfig = {
  perRunTokenLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  dailyCostMicroUsd: number;
  monthlyCostMicroUsd: number;
  softWarnPercent: number;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type TokenBudgetInput = {
  perRunTokenLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  dailyCostMicroUsd: number;
  monthlyCostMicroUsd: number;
  softWarnPercent: number;
};

export type ModelPricingRate = {
  provider: string;
  modelName: string;
  inputMicroUsdPerMtok: number;
  cachedInputMicroUsdPerMtok: number;
  outputMicroUsdPerMtok: number;
};

export type ModelPricingRecord = ModelPricingRate & {
  updatedBy: string | null;
  updatedAt: string | null;
};

export type TokenBudgetResponse = {
  budget: TokenBudgetConfig;
  pricing: ModelPricingRecord[];
};

export type CostSummaryRange = "day" | "week" | "month";

export type CostSummaryTotals = {
  calls: number;
  reportedCalls: number;
  partialCalls: number;
  unknownUsageCalls: number;
  unsettledCalls: number;
  complete: boolean;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
  pricedCalls: number;
  unpricedCalls: number;
  estimatedCostMicroUsd: number | null;
  cacheSavingsMicroUsd: number | null;
};

export type CostRankingEntry = {
  id: string;
  name: string | null;
  calls: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCostMicroUsd: number | null;
  pricedCalls: number;
  unpricedCalls: number;
};

export type ModelCostEntry = {
  provider: string;
  modelName: string;
  calls: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCostMicroUsd: number | null;
  cacheSavingsMicroUsd: number | null;
  pricing: {
    inputMicroUsdPerMtok: number;
    cachedInputMicroUsdPerMtok: number;
    outputMicroUsdPerMtok: number;
  } | null;
};

export type CostSummary = {
  range: CostSummaryRange;
  period: string;
  start: string;
  end: string;
  scope: "coworker-calls";
  totals: CostSummaryTotals;
  byAgent: CostRankingEntry[];
  byThread: CostRankingEntry[];
  byModel: ModelCostEntry[];
};

export const quotaKeys = {
  all: ["quota"] as const,
  usage: () => ["quota", "usage"] as const,
  tiers: () => ["quota", "tiers"] as const,
  budget: () => ["quota", "budget"] as const,
  costSummary: (range: CostSummaryRange) =>
    ["quota", "cost-summary", range] as const,
};

const readQuota = async (): Promise<Quota> => {
  // The answer is three fields at the top level rather than one wrapped payload, so the
  // envelope-unwrapping form of `client` is not the one that fits here.
  const response = await client("/api/quota", {
    fallback: "读不到你的套餐与用量。",
  });
  return (await response.json()) as Quota;
};

/**
 * The plans screen: asks, and keeps asking while it is open.
 *
 * A quota is read next to a refusal, and a refusal that quotes a stale count is the kind of answer
 * nobody acts on. Ten seconds is shorter than the time it takes to fill a seat.
 */
export function quotaQueryOptions() {
  return queryOptions({
    queryKey: quotaKeys.usage(),
    queryFn: readQuota,
    refetchInterval: 10_000,
  });
}

/**
 * The sidebar footer's readout, which never asks for anything.
 *
 * It renders whatever the plans screen last read, because a number that nobody has asked for is not
 * worth a request every ten seconds from every open tab of every workspace — and the shell's request
 * budget is not a place to spend it. A footer that has nothing cached shows nothing at all rather than
 * a placeholder, so the first read happens where the person is already looking at their plan.
 */
export function quotaSummaryQueryOptions() {
  return queryOptions({
    queryKey: quotaKeys.usage(),
    queryFn: readQuota,
    enabled: false,
    staleTime: Infinity,
  });
}

/**
 * The sidebar footer's plan name: read once when the app opens, then left alone.
 *
 * The footer shows which plan this account is on, as the reference product's sidebar does. A plan
 * name changes about never, so one read per session is all it needs — no polling, no refetch on
 * focus; the plans screen (`quotaQueryOptions`) is where the numbers are kept fresh, into the same
 * cache entry.
 */
export function planSummaryQueryOptions() {
  return queryOptions({
    queryKey: quotaKeys.usage(),
    queryFn: readQuota,
    staleTime: Infinity,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function tiersQueryOptions() {
  return queryOptions({
    queryKey: quotaKeys.tiers(),
    queryFn: async () => {
      const response = await client("/api/quota/plans", {
        fallback: "读不到可选套餐。",
      });
      return (await response.json()) as { plans: Tier[] };
    },
  });
}

export function tokenBudgetQueryOptions() {
  return queryOptions({
    queryKey: quotaKeys.budget(),
    queryFn: async () => {
      const response = await client("/api/quota/budget", {
        fallback: "读不到 Token 预算与模型单价配置。",
      });
      return (await response.json()) as TokenBudgetResponse;
    },
  });
}

export function costSummaryQueryOptions(range: CostSummaryRange) {
  return queryOptions({
    queryKey: quotaKeys.costSummary(range),
    queryFn: async () => {
      const response = await client(
        `/api/quota/cost-summary?range=${encodeURIComponent(range)}`,
        { fallback: "读不到用量与成本统计。" },
      );
      return (await response.json()) as CostSummary;
    },
    refetchInterval: 30_000,
  });
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

/** 按字符串精确把美元金额（最多 6 位小数）转为 micro-USD 整数，避免浮点精度误差。 */
export function parseUsdToMicroUsd(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!match) return null;
  const whole = BigInt(match[1] ?? "0");
  const frac = BigInt((match[2] ?? "").padEnd(6, "0"));
  const total = whole * 1_000_000n + frac;
  if (total > MAX_SAFE_BIG) return null;
  return Number(total);
}

/** 将 micro-USD 整数还原为无尾零的美元输入串。 */
export function microUsdToInputString(microUsd: number): string {
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) return "0";
  const whole = Math.floor(microUsd / 1_000_000);
  const frac = String(microUsd % 1_000_000)
    .padStart(6, "0")
    .replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

/** 精确展示已配置的美元单价或预算上限（保留最多 6 位小数，不四舍五入）。 */
export function formatExactMicroUsd(microUsd: number): string {
  return `$${microUsdToInputString(microUsd)}`;
}

/** 诚实格式化 micro-USD 估算金额：null 保持「未知」，绝不假报 $0.00。 */
export function formatMicroUsd(microUsd: number | null): string {
  if (microUsd === null) return "未知";
  const usd = microUsd / 1_000_000;
  if (usd === 0) return "$0.00";
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(4)}`;
}

/** 精确解析非负安全整数输入（空串按 0 处理）。 */
export function parseNonNegativeIntInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function formatCacheHitRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

/** One row of the panel: what is used, what is allowed, and whether the two have met. */
export function meter(usage: number, limit: number | null): Meter {
  return { used: usage, limit, full: limit !== null && usage >= limit };
}

export type Meter = { used: number; limit: number | null; full: boolean };
