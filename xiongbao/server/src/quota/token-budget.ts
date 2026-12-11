import { and, asc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import { commitWithAudit, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  agents,
  modelPricing,
  modelTokenCalls,
  threads,
  tokenBudgets,
} from "../db/schema";
import {
  type ModelTokenCallRow,
  type ModelTokenCallSink,
  type TokenBudgetDecision,
  type TokenBudgetGate,
  UNSCOPED,
} from "../models/token-metering";
import { isPersonTenant, runAsTenant } from "../tenant/context";
import {
  billingPeriod,
  type TokenBudgetDimension,
  TokenBudgetExceeded,
  type TokenBudgetScope,
} from "./limits";
import { periodRange } from "./token-usage";

const MICRO_USD_PER_MTOK = 1_000_000n;
const HALF_MTOK = 500_000n;
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLOCK_AUDIT_COOLDOWN_MS = 60_000;
const MAX_TRACKED_KEYS = 4_096;
const MAX_LABEL_LENGTH = 200;
const TOP_LIMIT = 10;
const MODEL_BREAKDOWN_LIMIT = 50;

export const DEFAULT_SOFT_WARN_PERCENT = 80;

export type TokenBudgetConfig = {
  /** 单次运行 Token 硬上限（0 表示不限，仅作用于带 `runId` 的内置员工运行）。 */
  perRunTokenLimit: number;
  /** 单日 Token 硬上限（UTC 自然日，0 表示不限）。 */
  dailyTokenLimit: number;
  /** 单月 Token 硬上限（UTC 自然月，0 表示不限）。 */
  monthlyTokenLimit: number;
  /** 单日估算费用硬上限（micro-USD，1 USD = 1_000_000，0 表示不限）。 */
  dailyCostMicroUsd: number;
  /** 单月估算费用硬上限（micro-USD，0 表示不限）。 */
  monthlyCostMicroUsd: number;
  /** 软提醒阈值百分比（1–99，默认 80）。 */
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
  /** 未命中缓存输入单价（micro-USD / 1M tokens）。 */
  inputMicroUsdPerMtok: number;
  /** 命中缓存输入单价（micro-USD / 1M tokens）。 */
  cachedInputMicroUsdPerMtok: number;
  /** 输出单价（micro-USD / 1M tokens）。 */
  outputMicroUsdPerMtok: number;
};

export type ModelPricingRecord = ModelPricingRate & {
  updatedBy: string | null;
  updatedAt: string | null;
};

export type BudgetUsageSnapshot = {
  dayPeriod: string;
  monthPeriod: string;
  runId: string | null;
  runTokens: number;
  dailyTokens: number;
  monthlyTokens: number;
  dailyCostMicroUsd: number;
  monthlyCostMicroUsd: number;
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

export type BudgetCheckRequest = {
  tenantId: string;
  agentId?: string;
  runId?: string;
  threadId?: string;
};

export type TokenBudgetService = {
  gate: TokenBudgetGate;
  wrapSink: (sink: ModelTokenCallSink) => ModelTokenCallSink;
  getBudget: (tenantId: string) => Promise<TokenBudgetConfig>;
  upsertBudget: (
    tenantId: string,
    actorUserId: string,
    input: TokenBudgetInput,
  ) => Promise<TokenBudgetConfig>;
  listPricing: (tenantId: string) => Promise<ModelPricingRecord[]>;
  upsertPricing: (
    tenantId: string,
    actorUserId: string,
    input: ModelPricingRate,
  ) => Promise<ModelPricingRecord>;
  deletePricing: (
    tenantId: string,
    actorUserId: string,
    provider: string,
    modelName: string,
  ) => Promise<boolean>;
  checkCall: (request: BudgetCheckRequest) => Promise<TokenBudgetDecision>;
  costSummary: (
    tenantId: string,
    range: CostSummaryRange,
    at?: Date,
  ) => Promise<CostSummary>;
};

export function defaultTokenBudget(): TokenBudgetConfig {
  return {
    perRunTokenLimit: 0,
    dailyTokenLimit: 0,
    monthlyTokenLimit: 0,
    dailyCostMicroUsd: 0,
    monthlyCostMicroUsd: 0,
    softWarnPercent: DEFAULT_SOFT_WARN_PERCENT,
    updatedBy: null,
    updatedAt: null,
  };
}

export function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

export function pricingKey(provider: string, modelName: string): string {
  return `${normalizeProvider(provider)}\u0000${modelName.trim()}`;
}

export function dayRange(at = new Date()): {
  period: string;
  start: Date;
  end: Date;
} {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  const day = at.getUTCDate();
  const start = new Date(Date.UTC(year, month, day));
  const end = new Date(Date.UTC(year, month, day + 1));
  const period = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { period, start, end };
}

export function summaryWindow(
  range: CostSummaryRange,
  at = new Date(),
): { period: string; start: Date; end: Date } {
  if (range === "day") return dayRange(at);
  if (range === "month") {
    const period = billingPeriod(at);
    return { period, ...periodRange(period) };
  }
  const today = dayRange(at);
  const start = new Date(today.start.getTime() - 6 * 86_400_000);
  const startLabel = dayRange(start).period;
  return { period: `${startLabel}..${today.period}`, start, end: today.end };
}

function clampBigToSafeNumber(value: bigint): number {
  if (value <= 0n) return 0;
  return value >= MAX_SAFE_BIG ? Number.MAX_SAFE_INTEGER : Number(value);
}

/**
 * 以 micro-USD（百万分之一美元）整数计算单次或聚合调用的估算费用与缓存节省额。
 * `inputTokens` 与 `model_token_calls` 语义一致，为包含 `cachedInputTokens` 的总输入量。
 */
export function computeCallCostMicroUsd(
  usage: {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
  },
  pricing: Pick<
    ModelPricingRate,
    | "inputMicroUsdPerMtok"
    | "cachedInputMicroUsdPerMtok"
    | "outputMicroUsdPerMtok"
  >,
): { costMicroUsd: number | null; cacheSavingsMicroUsd: number | null } {
  if (usage.inputTokens === null && usage.outputTokens === null) {
    return { costMicroUsd: null, cacheSavingsMicroUsd: null };
  }
  const input = Math.max(0, Math.trunc(usage.inputTokens ?? 0));
  const cached = Math.min(
    Math.max(0, Math.trunc(usage.cachedInputTokens ?? 0)),
    input,
  );
  const uncached = input - cached;
  const output = Math.max(0, Math.trunc(usage.outputTokens ?? 0));

  const rawCost =
    BigInt(uncached) * BigInt(pricing.inputMicroUsdPerMtok) +
    BigInt(cached) * BigInt(pricing.cachedInputMicroUsdPerMtok) +
    BigInt(output) * BigInt(pricing.outputMicroUsdPerMtok);
  const costMicroUsd = clampBigToSafeNumber(
    (rawCost + HALF_MTOK) / MICRO_USD_PER_MTOK,
  );

  const savedPerMtok = Math.max(
    0,
    pricing.inputMicroUsdPerMtok - pricing.cachedInputMicroUsdPerMtok,
  );
  const rawSavings = BigInt(cached) * BigInt(savedPerMtok);
  const cacheSavingsMicroUsd =
    usage.cachedInputTokens === null
      ? null
      : clampBigToSafeNumber((rawSavings + HALF_MTOK) / MICRO_USD_PER_MTOK);
  return { costMicroUsd, cacheSavingsMicroUsd };
}

export function formatUsdFromMicroUsd(microUsd: number): string {
  const usd = microUsd / 1_000_000;
  if (usd === 0) return "$0.00";
  if (usd >= 0.01) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(4)}`;
}

const SCOPE_LABELS: Record<TokenBudgetScope, string> = {
  run: "单次运行",
  day: "今日",
  month: "本月",
};

function formatAmount(amount: number, dimension: TokenBudgetDimension): string {
  return dimension === "cost"
    ? formatUsdFromMicroUsd(amount)
    : `${amount.toLocaleString("en-US")} tokens`;
}

function blockMessage(
  scope: TokenBudgetScope,
  dimension: TokenBudgetDimension,
  used: number,
  limit: number,
): string {
  const kind = dimension === "cost" ? "估算费用" : "Token 用量";
  const action =
    scope === "run"
      ? "本次运行已暂停继续调用模型，请缩小任务范围、分步执行，或请管理员调高单次运行预算。"
      : "已暂停继续调用模型，请等待下一周期重置，或联系管理员在「套餐与用量」中调高预算上限。";
  return `${SCOPE_LABELS[scope]}${kind}已达预算上限（${formatAmount(used, dimension)} / ${formatAmount(limit, dimension)}）。${action}`;
}

function warnMessage(
  scope: TokenBudgetScope,
  dimension: TokenBudgetDimension,
  used: number,
  limit: number,
  percent: number,
): string {
  const kind = dimension === "cost" ? "估算费用" : "Token 用量";
  return `【预算提醒】${SCOPE_LABELS[scope]}${kind}已使用约 ${percent}%（${formatAmount(used, dimension)} / ${formatAmount(limit, dimension)}）。请立即优先收尾并基于已核实的证据交付结果，避免继续发散检索或重复调用工具。`;
}

export function hasAnyBudgetLimit(
  config: Pick<
    TokenBudgetConfig,
    | "perRunTokenLimit"
    | "dailyTokenLimit"
    | "monthlyTokenLimit"
    | "dailyCostMicroUsd"
    | "monthlyCostMicroUsd"
  >,
): boolean {
  return (
    config.perRunTokenLimit > 0 ||
    config.dailyTokenLimit > 0 ||
    config.monthlyTokenLimit > 0 ||
    config.dailyCostMicroUsd > 0 ||
    config.monthlyCostMicroUsd > 0
  );
}

/**
 * 纯预算评估：先检查所有硬上限（命中任一即返回 `block`），未触顶时在达到 `softWarnPercent` 的规则中
 * 选取占比最高的一条返回 `warn`。
 */
export function evaluateTokenBudget(
  config: TokenBudgetInput,
  snapshot: BudgetUsageSnapshot,
): TokenBudgetDecision {
  const rules: {
    scope: TokenBudgetScope;
    dimension: TokenBudgetDimension;
    used: number;
    limit: number;
    period: string;
  }[] = [
    ...(snapshot.runId
      ? [
          {
            scope: "run" as const,
            dimension: "tokens" as const,
            used: snapshot.runTokens,
            limit: config.perRunTokenLimit,
            period: snapshot.runId,
          },
        ]
      : []),
    {
      scope: "day",
      dimension: "tokens",
      used: snapshot.dailyTokens,
      limit: config.dailyTokenLimit,
      period: snapshot.dayPeriod,
    },
    {
      scope: "month",
      dimension: "tokens",
      used: snapshot.monthlyTokens,
      limit: config.monthlyTokenLimit,
      period: snapshot.monthPeriod,
    },
    {
      scope: "day",
      dimension: "cost",
      used: snapshot.dailyCostMicroUsd,
      limit: config.dailyCostMicroUsd,
      period: snapshot.dayPeriod,
    },
    {
      scope: "month",
      dimension: "cost",
      used: snapshot.monthlyCostMicroUsd,
      limit: config.monthlyCostMicroUsd,
      period: snapshot.monthPeriod,
    },
  ];

  let topWarn: {
    ratio: number;
    percent: number;
    rule: (typeof rules)[number];
  } | null = null;

  for (const rule of rules) {
    if (rule.limit <= 0) continue;
    if (rule.used >= rule.limit) {
      return {
        action: "block",
        refusal: new TokenBudgetExceeded(
          rule.scope,
          rule.dimension,
          rule.used,
          rule.limit,
          rule.period,
          blockMessage(rule.scope, rule.dimension, rule.used, rule.limit),
        ),
      };
    }
    const scaled = BigInt(Math.max(0, Math.trunc(rule.used))) * 100n;
    const threshold = BigInt(rule.limit) * BigInt(config.softWarnPercent);
    if (scaled >= threshold) {
      const ratio = rule.used / rule.limit;
      const percent = Math.min(
        99,
        Math.floor(Number(scaled / BigInt(rule.limit))),
      );
      if (!topWarn || ratio > topWarn.ratio) {
        topWarn = { ratio, percent, rule };
      }
    }
  }

  if (topWarn) {
    const { rule, percent } = topWarn;
    return {
      action: "warn",
      scope: rule.scope,
      dimension: rule.dimension,
      used: rule.used,
      limit: rule.limit,
      percent,
      message: warnMessage(
        rule.scope,
        rule.dimension,
        rule.used,
        rule.limit,
        percent,
      ),
    };
  }
  return { action: "allow" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function parseBudgetInput(
  raw: unknown,
): { ok: true; value: TokenBudgetInput } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "预算配置必须是 JSON 对象。" };
  }
  const perRunTokenLimit = nonNegativeInt(raw.perRunTokenLimit ?? 0);
  const dailyTokenLimit = nonNegativeInt(raw.dailyTokenLimit ?? 0);
  const monthlyTokenLimit = nonNegativeInt(raw.monthlyTokenLimit ?? 0);
  const dailyCostMicroUsd = nonNegativeInt(raw.dailyCostMicroUsd ?? 0);
  const monthlyCostMicroUsd = nonNegativeInt(raw.monthlyCostMicroUsd ?? 0);
  const softWarnPercent = nonNegativeInt(
    raw.softWarnPercent ?? DEFAULT_SOFT_WARN_PERCENT,
  );
  if (
    perRunTokenLimit === null ||
    dailyTokenLimit === null ||
    monthlyTokenLimit === null ||
    dailyCostMicroUsd === null ||
    monthlyCostMicroUsd === null
  ) {
    return {
      ok: false,
      error: "预算上限必须为不小于 0 的安全整数（0 表示不限）。",
    };
  }
  if (softWarnPercent === null || softWarnPercent < 1 || softWarnPercent > 99) {
    return { ok: false, error: "软预警阈值必须是 1 到 99 之间的整数。" };
  }
  return {
    ok: true,
    value: {
      perRunTokenLimit,
      dailyTokenLimit,
      monthlyTokenLimit,
      dailyCostMicroUsd,
      monthlyCostMicroUsd,
      softWarnPercent,
    },
  };
}

export function parsePricingInput(
  raw: unknown,
): { ok: true; value: ModelPricingRate } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "模型单价配置必须是 JSON 对象。" };
  }
  const provider =
    typeof raw.provider === "string" ? normalizeProvider(raw.provider) : "";
  const modelName =
    typeof raw.modelName === "string" ? raw.modelName.trim() : "";
  if (
    !provider ||
    !modelName ||
    provider.length > MAX_LABEL_LENGTH ||
    modelName.length > MAX_LABEL_LENGTH
  ) {
    return {
      ok: false,
      error: "请提供有效的模型提供方（provider）与模型名（modelName）。",
    };
  }
  const inputMicroUsdPerMtok = nonNegativeInt(raw.inputMicroUsdPerMtok ?? 0);
  const cachedInputMicroUsdPerMtok = nonNegativeInt(
    raw.cachedInputMicroUsdPerMtok ?? 0,
  );
  const outputMicroUsdPerMtok = nonNegativeInt(raw.outputMicroUsdPerMtok ?? 0);
  if (
    inputMicroUsdPerMtok === null ||
    cachedInputMicroUsdPerMtok === null ||
    outputMicroUsdPerMtok === null
  ) {
    return {
      ok: false,
      error:
        "模型单价必须为不小于 0 的安全整数（单位：micro-USD / 1M tokens）。",
    };
  }
  return {
    ok: true,
    value: {
      provider,
      modelName,
      inputMicroUsdPerMtok,
      cachedInputMicroUsdPerMtok,
      outputMicroUsdPerMtok,
    },
  };
}

export function parseSummaryRange(
  raw: string | undefined,
): CostSummaryRange | null {
  if (!raw || raw === "month") return "month";
  if (raw === "day" || raw === "week") return raw;
  return null;
}

function parseNullableNumber(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 预算执行下界使用的单行 token 数：若上游给了 totalTokens 则采用之，
 * 否则对仅上报单侧的 `partial` 调用累加已知侧（报表汇总仍保持 `null` 诚实口径）。
 */
export function enforcementRowTokens(row: {
  totalTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
}): number {
  if (typeof row.totalTokens === "number") return row.totalTokens;
  const input = typeof row.inputTokens === "number" ? row.inputTokens : 0;
  const output = typeof row.outputTokens === "number" ? row.outputTokens : 0;
  return input + output;
}

const enforcementTotalSql = () =>
  sql`case when ${modelTokenCalls.totalTokens} is null and ${modelTokenCalls.inputTokens} is null and ${modelTokenCalls.outputTokens} is null then null else coalesce(${modelTokenCalls.totalTokens}, coalesce(${modelTokenCalls.inputTokens}, 0) + coalesce(${modelTokenCalls.outputTokens}, 0)) end`;

function addNullable(
  current: number | null,
  delta: number | null,
): number | null {
  if (delta === null) return current;
  return (current ?? 0) + delta;
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function rememberRun(set: Set<string>, key: string): void {
  set.add(key);
  while (set.size > MAX_TRACKED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

type BucketAccumulator = {
  id: string;
  calls: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCostMicroUsd: number | null;
  cacheSavingsMicroUsd: number | null;
  pricedCalls: number;
  unpricedCalls: number;
};

function createBucket(id: string): BucketAccumulator {
  return {
    id,
    calls: 0,
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    totalTokens: null,
    estimatedCostMicroUsd: null,
    cacheSavingsMicroUsd: null,
    pricedCalls: 0,
    unpricedCalls: 0,
  };
}

function addToBucket(
  bucket: BucketAccumulator,
  delta: {
    calls: number;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    pricedCalls: number;
    costMicroUsd: number | null;
    cacheSavingsMicroUsd: number | null;
  },
): void {
  bucket.calls += delta.calls;
  bucket.inputTokens = addNullable(bucket.inputTokens, delta.inputTokens);
  bucket.cachedInputTokens = addNullable(
    bucket.cachedInputTokens,
    delta.cachedInputTokens,
  );
  bucket.outputTokens = addNullable(bucket.outputTokens, delta.outputTokens);
  bucket.totalTokens = addNullable(bucket.totalTokens, delta.totalTokens);
  bucket.pricedCalls += delta.pricedCalls;
  bucket.unpricedCalls += delta.calls - delta.pricedCalls;
  bucket.estimatedCostMicroUsd = addNullable(
    bucket.estimatedCostMicroUsd,
    delta.costMicroUsd,
  );
  bucket.cacheSavingsMicroUsd = addNullable(
    bucket.cacheSavingsMicroUsd,
    delta.cacheSavingsMicroUsd,
  );
}

function compareRank(
  left: {
    id: string;
    calls: number;
    totalTokens: number | null;
    estimatedCostMicroUsd: number | null;
  },
  right: {
    id: string;
    calls: number;
    totalTokens: number | null;
    estimatedCostMicroUsd: number | null;
  },
): number {
  return (
    (right.estimatedCostMicroUsd ?? 0) - (left.estimatedCostMicroUsd ?? 0) ||
    (right.totalTokens ?? 0) - (left.totalTokens ?? 0) ||
    right.calls - left.calls ||
    left.id.localeCompare(right.id)
  );
}

function assertPerson(tenantId: string): void {
  if (!isPersonTenant(tenantId)) {
    throw new Error("预算与单价配置仅属于具体工作空间租户。");
  }
}

export function createTokenBudgetService(
  database: Database,
  options: { now?: () => Date } = {},
): TokenBudgetService {
  const now = options.now ?? (() => new Date());
  /** 正在异步写入 `model_token_calls` 的记录，避免连续两步调用间出现漏计窗口。 */
  const pending = new Map<string, ModelTokenCallRow>();
  /** 每次 `runId` 最多注入一次软提醒，避免反复改写请求尾部。 */
  const warnedRuns = new Set<string>();
  /** 相同熔断维度在冷却窗口内只落一条审计，防止重试风暴刷爆 `audit_events`。 */
  const auditedBlocks = new Map<string, number>();

  const toBudgetConfig = (
    row: typeof tokenBudgets.$inferSelect | undefined,
  ): TokenBudgetConfig => {
    if (!row) return defaultTokenBudget();
    return {
      perRunTokenLimit: Number(row.perRunTokenLimit),
      dailyTokenLimit: Number(row.dailyTokenLimit),
      monthlyTokenLimit: Number(row.monthlyTokenLimit),
      dailyCostMicroUsd: Number(row.dailyCostMicroUsd),
      monthlyCostMicroUsd: Number(row.monthlyCostMicroUsd),
      softWarnPercent: Number(row.softWarnPercent),
      updatedBy: row.updatedBy ?? null,
      updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
    };
  };

  const toPricingRecord = (
    row: typeof modelPricing.$inferSelect,
  ): ModelPricingRecord => ({
    provider: row.provider,
    modelName: row.modelName,
    inputMicroUsdPerMtok: Number(row.inputMicroUsdPerMtok),
    cachedInputMicroUsdPerMtok: Number(row.cachedInputMicroUsdPerMtok),
    outputMicroUsdPerMtok: Number(row.outputMicroUsdPerMtok),
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  });

  const getBudget = async (tenantId: string): Promise<TokenBudgetConfig> => {
    assertPerson(tenantId);
    const [row] = await runAsTenant(tenantId, () =>
      database
        .select()
        .from(tokenBudgets)
        .where(eq(tokenBudgets.tenantId, tenantId))
        .limit(1),
    );
    return toBudgetConfig(row);
  };

  const listPricing = async (
    tenantId: string,
  ): Promise<ModelPricingRecord[]> => {
    assertPerson(tenantId);
    const rows = await runAsTenant(tenantId, () =>
      database
        .select()
        .from(modelPricing)
        .where(eq(modelPricing.tenantId, tenantId))
        .orderBy(asc(modelPricing.provider), asc(modelPricing.modelName)),
    );
    return rows.map(toPricingRecord);
  };

  const upsertBudget = async (
    tenantId: string,
    actorUserId: string,
    input: TokenBudgetInput,
  ): Promise<TokenBudgetConfig> => {
    assertPerson(tenantId);
    const updatedAt = now();
    const saved = await runAsTenant(tenantId, () =>
      commitWithAudit(database, async (audit, transaction) => {
        const [row] = await transaction
          .insert(tokenBudgets)
          .values({
            tenantId,
            perRunTokenLimit: input.perRunTokenLimit,
            dailyTokenLimit: input.dailyTokenLimit,
            monthlyTokenLimit: input.monthlyTokenLimit,
            dailyCostMicroUsd: input.dailyCostMicroUsd,
            monthlyCostMicroUsd: input.monthlyCostMicroUsd,
            softWarnPercent: input.softWarnPercent,
            updatedBy: actorUserId,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: tokenBudgets.tenantId,
            set: {
              perRunTokenLimit: input.perRunTokenLimit,
              dailyTokenLimit: input.dailyTokenLimit,
              monthlyTokenLimit: input.monthlyTokenLimit,
              dailyCostMicroUsd: input.dailyCostMicroUsd,
              monthlyCostMicroUsd: input.monthlyCostMicroUsd,
              softWarnPercent: input.softWarnPercent,
              updatedBy: actorUserId,
              updatedAt,
            },
          })
          .returning();
        await recordAuditEvent(audit, {
          eventType: "token_budget.updated",
          targetType: "tenant",
          targetId: tenantId,
          actorUserId,
          payload: {
            perRunTokenLimit: input.perRunTokenLimit,
            dailyTokenLimit: input.dailyTokenLimit,
            monthlyTokenLimit: input.monthlyTokenLimit,
            dailyCostMicroUsd: input.dailyCostMicroUsd,
            monthlyCostMicroUsd: input.monthlyCostMicroUsd,
            softWarnPercent: input.softWarnPercent,
          },
        });
        return row;
      }),
    );
    return toBudgetConfig(saved);
  };

  const upsertPricing = async (
    tenantId: string,
    actorUserId: string,
    input: ModelPricingRate,
  ): Promise<ModelPricingRecord> => {
    assertPerson(tenantId);
    const provider = normalizeProvider(input.provider);
    const modelName = input.modelName.trim();
    const updatedAt = now();
    const saved = await runAsTenant(tenantId, () =>
      commitWithAudit(database, async (audit, transaction) => {
        const [row] = await transaction
          .insert(modelPricing)
          .values({
            tenantId,
            provider,
            modelName,
            inputMicroUsdPerMtok: input.inputMicroUsdPerMtok,
            cachedInputMicroUsdPerMtok: input.cachedInputMicroUsdPerMtok,
            outputMicroUsdPerMtok: input.outputMicroUsdPerMtok,
            updatedBy: actorUserId,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: [
              modelPricing.tenantId,
              modelPricing.provider,
              modelPricing.modelName,
            ],
            set: {
              inputMicroUsdPerMtok: input.inputMicroUsdPerMtok,
              cachedInputMicroUsdPerMtok: input.cachedInputMicroUsdPerMtok,
              outputMicroUsdPerMtok: input.outputMicroUsdPerMtok,
              updatedBy: actorUserId,
              updatedAt,
            },
          })
          .returning();
        await recordAuditEvent(audit, {
          eventType: "model_pricing.updated",
          targetType: "tenant",
          targetId: tenantId,
          actorUserId,
          payload: {
            action: "upsert",
            provider,
            modelName,
            inputMicroUsdPerMtok: input.inputMicroUsdPerMtok,
            cachedInputMicroUsdPerMtok: input.cachedInputMicroUsdPerMtok,
            outputMicroUsdPerMtok: input.outputMicroUsdPerMtok,
          },
        });
        return row;
      }),
    );
    if (!saved) {
      throw new Error("保存模型参考单价失败。");
    }
    return toPricingRecord(saved);
  };

  const deletePricing = async (
    tenantId: string,
    actorUserId: string,
    rawProvider: string,
    rawModelName: string,
  ): Promise<boolean> => {
    assertPerson(tenantId);
    const provider = normalizeProvider(rawProvider);
    const modelName = rawModelName.trim();
    if (!provider || !modelName) return false;
    return runAsTenant(tenantId, () =>
      commitWithAudit(database, async (audit, transaction) => {
        const deleted = await transaction
          .delete(modelPricing)
          .where(
            and(
              eq(modelPricing.tenantId, tenantId),
              eq(modelPricing.provider, provider),
              eq(modelPricing.modelName, modelName),
            ),
          )
          .returning({ modelName: modelPricing.modelName });
        if (deleted.length === 0) return false;
        await recordAuditEvent(audit, {
          eventType: "model_pricing.updated",
          targetType: "tenant",
          targetId: tenantId,
          actorUserId,
          payload: { action: "delete", provider, modelName },
        });
        return true;
      }),
    );
  };

  const recordBlockAudit = (
    request: BudgetCheckRequest,
    refusal: TokenBudgetExceeded,
  ): void => {
    const currentMs = now().getTime();
    const key = `${request.tenantId}:${refusal.scope}:${refusal.dimension}:${refusal.period}`;
    const previous = auditedBlocks.get(key);
    if (
      previous !== undefined &&
      currentMs - previous < BLOCK_AUDIT_COOLDOWN_MS
    ) {
      return;
    }
    rememberBounded(auditedBlocks, key, currentMs);
    Promise.resolve(
      runAsTenant(request.tenantId, () =>
        commitWithAudit(database, async (audit) => {
          await recordAuditEvent(audit, {
            eventType: "token_budget.exceeded",
            targetType: "tenant",
            targetId: request.tenantId,
            actorUserId: request.tenantId,
            // 避免使用 `audit.ts` 中会被脱敏的字面键名 `token` / `tokens`。
            payload: {
              scope: refusal.scope,
              dimension: refusal.dimension,
              usedAmount: refusal.used,
              limitAmount: refusal.limit,
              period: refusal.period,
              agentId: request.agentId ?? null,
              runId: request.runId ?? null,
              threadId: request.threadId ?? null,
            },
          });
        }),
      ),
    ).catch(() => {
      console.error({
        error: "token_budget_audit_failed",
        context: {
          tenantId: request.tenantId,
          scope: refusal.scope,
          dimension: refusal.dimension,
        },
        timestamp: new Date().toISOString(),
      });
    });
  };

  const readWindowUsage = async (
    tenantId: string,
    start: Date,
    end: Date,
    pricingMap: Map<string, ModelPricingRecord>,
    tenantPending: ModelTokenCallRow[],
    pendingUuids: string[],
    needCost: boolean,
  ): Promise<{ totalTokens: number; costMicroUsd: number }> => {
    const table = modelTokenCalls;
    const rowTotal = enforcementTotalSql();
    const clampedCached = sql`case when ${table.inputTokens} is null or ${table.cachedInputTokens} is null then null else least(greatest(${table.cachedInputTokens}, 0), ${table.inputTokens}) end`;
    const filter = and(
      eq(table.tenantId, tenantId),
      gte(table.startedAt, start),
      lt(table.startedAt, end),
      pendingUuids.length > 0
        ? notInArray(table.callId, pendingUuids)
        : undefined,
    );

    let totalTokens = 0;
    let costMicroUsd = 0;

    if (!needCost) {
      const [row] = await runAsTenant(tenantId, () =>
        database
          .select({ totalTokens: sql<string | null>`sum(${rowTotal})::text` })
          .from(table)
          .where(filter),
      );
      totalTokens += parseNullableNumber(row?.totalTokens) ?? 0;
    } else {
      const rows = await runAsTenant(tenantId, () =>
        database
          .select({
            provider: table.provider,
            modelName: table.modelName,
            inputTokens: sql<string | null>`sum(${table.inputTokens})::text`,
            cachedInputTokens: sql<string | null>`sum(${clampedCached})::text`,
            outputTokens: sql<string | null>`sum(${table.outputTokens})::text`,
            totalTokens: sql<string | null>`sum(${rowTotal})::text`,
          })
          .from(table)
          .where(filter)
          .groupBy(table.provider, table.modelName),
      );
      for (const row of rows) {
        totalTokens += parseNullableNumber(row.totalTokens) ?? 0;
        const rate = pricingMap.get(pricingKey(row.provider, row.modelName));
        if (!rate) continue;
        const computed = computeCallCostMicroUsd(
          {
            inputTokens: parseNullableNumber(row.inputTokens),
            cachedInputTokens: parseNullableNumber(row.cachedInputTokens),
            outputTokens: parseNullableNumber(row.outputTokens),
          },
          rate,
        );
        costMicroUsd += computed.costMicroUsd ?? 0;
      }
    }

    for (const row of tenantPending) {
      if (row.startedAt < start || row.startedAt >= end) continue;
      totalTokens += enforcementRowTokens(row);
      if (needCost) {
        const rate = pricingMap.get(pricingKey(row.provider, row.modelName));
        if (rate) {
          const computed = computeCallCostMicroUsd(
            {
              inputTokens: row.inputTokens ?? null,
              cachedInputTokens: row.cachedInputTokens ?? null,
              outputTokens: row.outputTokens ?? null,
            },
            rate,
          );
          costMicroUsd += computed.costMicroUsd ?? 0;
        }
      }
    }
    return { totalTokens, costMicroUsd };
  };

  const readRunTokens = async (
    tenantId: string,
    runId: string,
    tenantPending: ModelTokenCallRow[],
    pendingUuids: string[],
  ): Promise<number> => {
    const table = modelTokenCalls;
    const rowTotal = enforcementTotalSql();
    const [row] = await runAsTenant(tenantId, () =>
      database
        .select({ totalTokens: sql<string | null>`sum(${rowTotal})::text` })
        .from(table)
        .where(
          and(
            eq(table.tenantId, tenantId),
            eq(table.runId, runId),
            pendingUuids.length > 0
              ? notInArray(table.callId, pendingUuids)
              : undefined,
          ),
        ),
    );
    let total = parseNullableNumber(row?.totalTokens) ?? 0;
    for (const entry of tenantPending) {
      if (entry.runId === runId) {
        total += enforcementRowTokens(entry);
      }
    }
    return total;
  };

  const checkCall = async (
    request: BudgetCheckRequest,
  ): Promise<TokenBudgetDecision> => {
    if (!isPersonTenant(request.tenantId)) return { action: "allow" };
    try {
      const config = await getBudget(request.tenantId);
      if (!hasAnyBudgetLimit(config)) return { action: "allow" };

      const current = now();
      const day = dayRange(current);
      const monthPeriod = billingPeriod(current);
      const month = periodRange(monthPeriod);
      const activeRunId =
        request.runId && request.runId !== UNSCOPED ? request.runId : null;

      // 在 SQL 读之前抓取在途快照，并在 SQL 里用 `notInArray` 排除，消除重复统计与竞态漏计。
      const tenantPending = [...pending.values()].filter(
        (row) => row.tenantId === request.tenantId,
      );
      const pendingUuids = tenantPending
        .map((row) => row.callId)
        .filter((id) => UUID_RE.test(id));

      const needDailyCost = config.dailyCostMicroUsd > 0;
      const needMonthlyCost = config.monthlyCostMicroUsd > 0;
      const pricingRows =
        needDailyCost || needMonthlyCost
          ? await listPricing(request.tenantId)
          : [];
      const pricingMap = new Map(
        pricingRows.map((row) => [
          pricingKey(row.provider, row.modelName),
          row,
        ]),
      );

      const needDay = config.dailyTokenLimit > 0 || needDailyCost;
      const needMonth = config.monthlyTokenLimit > 0 || needMonthlyCost;
      const needRun = config.perRunTokenLimit > 0 && activeRunId !== null;

      const [runTokens, daily, monthly] = await Promise.all([
        needRun
          ? readRunTokens(
              request.tenantId,
              activeRunId,
              tenantPending,
              pendingUuids,
            )
          : Promise.resolve(0),
        needDay
          ? readWindowUsage(
              request.tenantId,
              day.start,
              day.end,
              pricingMap,
              tenantPending,
              pendingUuids,
              needDailyCost,
            )
          : Promise.resolve({ totalTokens: 0, costMicroUsd: 0 }),
        needMonth
          ? readWindowUsage(
              request.tenantId,
              month.start,
              month.end,
              pricingMap,
              tenantPending,
              pendingUuids,
              needMonthlyCost,
            )
          : Promise.resolve({ totalTokens: 0, costMicroUsd: 0 }),
      ]);

      const decision = evaluateTokenBudget(config, {
        dayPeriod: day.period,
        monthPeriod,
        runId: activeRunId,
        runTokens,
        dailyTokens: daily.totalTokens,
        monthlyTokens: monthly.totalTokens,
        dailyCostMicroUsd: daily.costMicroUsd,
        monthlyCostMicroUsd: monthly.costMicroUsd,
      });

      if (decision.action === "block") {
        if (decision.refusal instanceof TokenBudgetExceeded) {
          recordBlockAudit(request, decision.refusal);
        }
        return decision;
      }
      if (decision.action === "warn" && activeRunId) {
        const warnKey = `${request.tenantId}:${activeRunId}`;
        if (warnedRuns.has(warnKey)) return { action: "allow" };
        rememberRun(warnedRuns, warnKey);
      }
      return decision;
    } catch {
      console.error({
        error: "token_budget_check_failed",
        context: {
          tenantId: request.tenantId,
          agentId: request.agentId ?? null,
        },
        timestamp: new Date().toISOString(),
      });
      return { action: "allow" };
    }
  };

  const wrapSink = (sink: ModelTokenCallSink): ModelTokenCallSink => {
    return async (row) => {
      pending.set(row.callId, row);
      try {
        await sink(row);
      } finally {
        pending.delete(row.callId);
      }
    };
  };

  const costSummary = async (
    tenantId: string,
    range: CostSummaryRange,
    at = now(),
  ): Promise<CostSummary> => {
    assertPerson(tenantId);
    const window = summaryWindow(range, at);
    const table = modelTokenCalls;
    const rowTotal = sql`coalesce(${table.totalTokens}, ${table.inputTokens} + ${table.outputTokens})`;
    const clampedCached = sql`case when ${table.inputTokens} is null or ${table.cachedInputTokens} is null then null else least(greatest(${table.cachedInputTokens}, 0), ${table.inputTokens}) end`;

    const [pricingRows, grouped] = await Promise.all([
      listPricing(tenantId),
      runAsTenant(tenantId, () =>
        database
          .select({
            agentId: table.agentId,
            threadId: table.threadId,
            provider: table.provider,
            modelName: table.modelName,
            calls: sql<number>`count(*)::int`,
            reportedCalls: sql<number>`count(*) filter (where ${table.usageStatus} = 'reported')::int`,
            partialCalls: sql<number>`count(*) filter (where ${table.usageStatus} = 'partial')::int`,
            unknownUsageCalls: sql<number>`count(*) filter (where ${table.usageStatus} = 'unknown')::int`,
            unsettledCalls: sql<number>`count(*) filter (where ${table.outcome} in ('pending', 'unknown'))::int`,
            measurableCalls: sql<number>`count(*) filter (where ${table.inputTokens} is not null or ${table.outputTokens} is not null)::int`,
            inputTokens: sql<string | null>`sum(${table.inputTokens})::text`,
            cachedInputTokens: sql<string | null>`sum(${clampedCached})::text`,
            outputTokens: sql<string | null>`sum(${table.outputTokens})::text`,
            totalTokens: sql<string | null>`sum(${rowTotal})::text`,
          })
          .from(table)
          .where(
            and(
              eq(table.tenantId, tenantId),
              gte(table.startedAt, window.start),
              lt(table.startedAt, window.end),
            ),
          )
          .groupBy(
            table.agentId,
            table.threadId,
            table.provider,
            table.modelName,
          ),
      ),
    ]);

    const pricingMap = new Map(
      pricingRows.map((row) => [pricingKey(row.provider, row.modelName), row]),
    );
    const totalBucket = createBucket("total");
    let reportedCalls = 0;
    let partialCalls = 0;
    let unknownUsageCalls = 0;
    let unsettledCalls = 0;

    const agentBuckets = new Map<string, BucketAccumulator>();
    const threadBuckets = new Map<string, BucketAccumulator>();
    const modelBuckets = new Map<
      string,
      { provider: string; modelName: string; bucket: BucketAccumulator }
    >();

    for (const row of grouped) {
      const calls = Number(row.calls ?? 0);
      reportedCalls += Number(row.reportedCalls ?? 0);
      partialCalls += Number(row.partialCalls ?? 0);
      unknownUsageCalls += Number(row.unknownUsageCalls ?? 0);
      unsettledCalls += Number(row.unsettledCalls ?? 0);

      const inputTokens = parseNullableNumber(row.inputTokens);
      const cachedInputTokens = parseNullableNumber(row.cachedInputTokens);
      const outputTokens = parseNullableNumber(row.outputTokens);
      const totalTokens = parseNullableNumber(row.totalTokens);
      const key = pricingKey(row.provider, row.modelName);
      const rate = pricingMap.get(key);
      const measurableCalls = Number(row.measurableCalls ?? 0);
      const computed = rate
        ? computeCallCostMicroUsd(
            { inputTokens, cachedInputTokens, outputTokens },
            rate,
          )
        : { costMicroUsd: null, cacheSavingsMicroUsd: null };
      const pricedCalls =
        rate && computed.costMicroUsd !== null ? measurableCalls : 0;

      const delta = {
        calls,
        inputTokens,
        cachedInputTokens,
        outputTokens,
        totalTokens,
        pricedCalls,
        costMicroUsd: computed.costMicroUsd,
        cacheSavingsMicroUsd: computed.cacheSavingsMicroUsd,
      };
      addToBucket(totalBucket, delta);

      const agentBucket =
        agentBuckets.get(row.agentId) ?? createBucket(row.agentId);
      addToBucket(agentBucket, delta);
      agentBuckets.set(row.agentId, agentBucket);

      if (row.threadId && row.threadId !== UNSCOPED) {
        const threadBucket =
          threadBuckets.get(row.threadId) ?? createBucket(row.threadId);
        addToBucket(threadBucket, delta);
        threadBuckets.set(row.threadId, threadBucket);
      }

      const existingModel = modelBuckets.get(key) ?? {
        provider: normalizeProvider(row.provider),
        modelName: row.modelName.trim(),
        bucket: createBucket(key),
      };
      addToBucket(existingModel.bucket, delta);
      modelBuckets.set(key, existingModel);
    }

    const topAgents = [...agentBuckets.values()]
      .sort(compareRank)
      .slice(0, TOP_LIMIT);
    const topThreads = [...threadBuckets.values()]
      .sort(compareRank)
      .slice(0, TOP_LIMIT);

    const agentIds = topAgents.map((entry) => entry.id);
    const threadIds = topThreads.map((entry) => entry.id);
    const [agentRows, threadRows] = await Promise.all([
      agentIds.length > 0
        ? runAsTenant(tenantId, () =>
            database
              .select({ id: agents.id, name: agents.name })
              .from(agents)
              .where(inArray(agents.id, agentIds)),
          )
        : Promise.resolve([]),
      threadIds.length > 0
        ? runAsTenant(tenantId, () =>
            database
              .select({ id: threads.id, name: threads.name })
              .from(threads)
              .where(inArray(threads.id, threadIds)),
          )
        : Promise.resolve([]),
    ]);

    const agentNames = new Map(agentRows.map((row) => [row.id, row.name]));
    const threadNames = new Map(threadRows.map((row) => [row.id, row.name]));
    const cacheHitRate =
      totalBucket.inputTokens !== null &&
      totalBucket.inputTokens > 0 &&
      totalBucket.cachedInputTokens !== null
        ? totalBucket.cachedInputTokens / totalBucket.inputTokens
        : null;

    return {
      range,
      period: window.period,
      start: window.start.toISOString(),
      end: window.end.toISOString(),
      scope: "coworker-calls",
      totals: {
        calls: totalBucket.calls,
        reportedCalls,
        partialCalls,
        unknownUsageCalls,
        unsettledCalls,
        complete: unknownUsageCalls + partialCalls + unsettledCalls === 0,
        inputTokens: totalBucket.inputTokens,
        cachedInputTokens: totalBucket.cachedInputTokens,
        outputTokens: totalBucket.outputTokens,
        totalTokens: totalBucket.totalTokens,
        cacheHitRate,
        pricedCalls: totalBucket.pricedCalls,
        unpricedCalls: totalBucket.unpricedCalls,
        estimatedCostMicroUsd: totalBucket.estimatedCostMicroUsd,
        cacheSavingsMicroUsd: totalBucket.cacheSavingsMicroUsd,
      },
      byAgent: topAgents.map((entry) => ({
        id: entry.id,
        name: agentNames.get(entry.id) ?? null,
        calls: entry.calls,
        inputTokens: entry.inputTokens,
        cachedInputTokens: entry.cachedInputTokens,
        outputTokens: entry.outputTokens,
        totalTokens: entry.totalTokens,
        estimatedCostMicroUsd: entry.estimatedCostMicroUsd,
        pricedCalls: entry.pricedCalls,
        unpricedCalls: entry.unpricedCalls,
      })),
      byThread: topThreads.map((entry) => ({
        id: entry.id,
        name: threadNames.get(entry.id) ?? null,
        calls: entry.calls,
        inputTokens: entry.inputTokens,
        cachedInputTokens: entry.cachedInputTokens,
        outputTokens: entry.outputTokens,
        totalTokens: entry.totalTokens,
        estimatedCostMicroUsd: entry.estimatedCostMicroUsd,
        pricedCalls: entry.pricedCalls,
        unpricedCalls: entry.unpricedCalls,
      })),
      byModel: [...modelBuckets.values()]
        .sort((left, right) => compareRank(left.bucket, right.bucket))
        .slice(0, MODEL_BREAKDOWN_LIMIT)
        .map(({ provider, modelName, bucket }) => {
          const rate = pricingMap.get(pricingKey(provider, modelName));
          return {
            provider,
            modelName,
            calls: bucket.calls,
            inputTokens: bucket.inputTokens,
            cachedInputTokens: bucket.cachedInputTokens,
            outputTokens: bucket.outputTokens,
            totalTokens: bucket.totalTokens,
            estimatedCostMicroUsd: bucket.estimatedCostMicroUsd,
            cacheSavingsMicroUsd: bucket.cacheSavingsMicroUsd,
            pricing: rate
              ? {
                  inputMicroUsdPerMtok: rate.inputMicroUsdPerMtok,
                  cachedInputMicroUsdPerMtok: rate.cachedInputMicroUsdPerMtok,
                  outputMicroUsdPerMtok: rate.outputMicroUsdPerMtok,
                }
              : null,
          };
        }),
    };
  };

  return {
    gate: { beforeCall: checkCall },
    wrapSink,
    getBudget,
    upsertBudget,
    listPricing,
    upsertPricing,
    deletePricing,
    checkCall,
    costSummary,
  };
}
