import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { PageSection } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  deleteModelPricingMutationOptions,
  saveModelPricingMutationOptions,
  saveTokenBudgetMutationOptions,
} from "@/lib/quota/mutations";
import {
  type CostRankingEntry,
  type CostSummaryRange,
  type CostSummaryTotals,
  costSummaryQueryOptions,
  formatCacheHitRate,
  formatExactMicroUsd,
  formatMicroUsd,
  microUsdToInputString,
  parseNonNegativeIntInput,
  parseUsdToMicroUsd,
  TOKEN_SCOPE_CAPTION,
  type TokenBudgetConfig,
  tokenBudgetQueryOptions,
} from "@/lib/quota/queries";
import { cn } from "@/lib/utils";

const PANEL =
  "rounded-[14px] border border-border bg-card shadow-[inset_0_1px_0_rgb(255_255_255/0.03)]";

const RANGE_OPTIONS: { value: CostSummaryRange; label: string }[] = [
  { value: "day", label: "今日" },
  { value: "week", label: "近 7 天" },
  { value: "month", label: "本月" },
];

type BudgetDraft = {
  perRunTokenLimit: string;
  dailyTokenLimit: string;
  monthlyTokenLimit: string;
  dailyCostUsd: string;
  monthlyCostUsd: string;
  softWarnPercent: string;
};

type PricingDraft = {
  provider: string;
  modelName: string;
  inputUsd: string;
  cachedInputUsd: string;
  outputUsd: string;
};

const EMPTY_PRICING_DRAFT: PricingDraft = {
  provider: "",
  modelName: "",
  inputUsd: "0",
  cachedInputUsd: "0",
  outputUsd: "0",
};

function toBudgetDraft(config: TokenBudgetConfig): BudgetDraft {
  return {
    perRunTokenLimit: String(config.perRunTokenLimit),
    dailyTokenLimit: String(config.dailyTokenLimit),
    monthlyTokenLimit: String(config.monthlyTokenLimit),
    dailyCostUsd: microUsdToInputString(config.dailyCostMicroUsd),
    monthlyCostUsd: microUsdToInputString(config.monthlyCostMicroUsd),
    softWarnPercent: String(config.softWarnPercent),
  };
}

function formatTokenTotal(totals: CostSummaryTotals): {
  primary: string;
  detail: string;
} {
  if (totals.calls === 0) {
    return { primary: "暂无调用", detail: "该周期内尚未产生计量调用" };
  }
  if (totals.totalTokens === null) {
    return {
      primary: "未知",
      detail: `${totals.calls} 次调用未完整上报总量`,
    };
  }
  const primary = totals.totalTokens.toLocaleString("zh-CN");
  if (totals.complete) {
    return { primary, detail: `共 ${totals.calls} 次调用，全部已完整上报` };
  }
  const missing =
    totals.unknownUsageCalls + totals.partialCalls || totals.unsettledCalls;
  return {
    primary,
    detail: `共 ${totals.calls} 次调用，另有 ${missing} 次未完整上报`,
  };
}

function formatCostCard(totals: CostSummaryTotals): {
  primary: string;
  detail: string;
} {
  if (totals.calls === 0) {
    return { primary: "—", detail: "按已配置参考单价估算" };
  }
  const primary = formatMicroUsd(totals.estimatedCostMicroUsd);
  if (totals.pricedCalls === 0) {
    return { primary, detail: "请先在下方配置对应模型的参考单价" };
  }
  if (totals.unpricedCalls > 0) {
    return {
      primary,
      detail: `已计价 ${totals.pricedCalls} 次，另有 ${totals.unpricedCalls} 次未计价`,
    };
  }
  return { primary, detail: `已计价 ${totals.pricedCalls} 次调用` };
}

function formatLimitTokens(value: number): string {
  return value === 0 ? "不限" : `${value.toLocaleString("zh-CN")} tokens`;
}

function formatLimitUsd(microUsd: number): string {
  return microUsd === 0 ? "不限" : formatExactMicroUsd(microUsd);
}

function RankingCard({
  emptyText,
  entries,
  title,
}: {
  emptyText: string;
  entries: CostRankingEntry[];
  title: string;
}) {
  return (
    <div className={cn("p-4", PANEL)}>
      <h3 className="font-semibold text-[14px]">{title}</h3>
      {entries.length === 0 ? (
        <p className="mt-3 text-[12px] text-muted-foreground">{emptyText}</p>
      ) : (
        <ol className="mt-3 divide-y divide-border">
          {entries.map((entry, index) => (
            <li
              className="flex items-center justify-between gap-3 py-2 text-[12px]"
              key={entry.id}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="w-4 shrink-0 text-right text-faint tabular-nums">
                  {index + 1}
                </span>
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">
                    {entry.name?.trim() || entry.id}
                  </p>
                  <p className="text-[11px] text-muted-foreground tabular-nums">
                    {entry.calls} 次调用 ·{" "}
                    {entry.totalTokens === null
                      ? "Token 未知"
                      : `${entry.totalTokens.toLocaleString("zh-CN")} tokens`}
                  </p>
                </div>
              </div>
              <span className="shrink-0 font-medium tabular-nums">
                {entry.pricedCalls > 0
                  ? formatMicroUsd(entry.estimatedCostMicroUsd)
                  : "未定价"}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * 套餐与用量页内的 Token 成本看板、预算熔断规则与模型参考单价区块（路线图 T-08 第 2 部分）。
 * 所有读取按登录租户隔离；预算与单价写操作仅对平台管理员展示表单（服务端同口径校验）。
 */
export function TokenBudgetSection({ isAdmin }: { isAdmin: boolean }) {
  const idPrefix = useId();
  const queryClient = useQueryClient();
  const [range, setRange] = useState<CostSummaryRange>("month");

  const summaryQuery = useQuery(costSummaryQueryOptions(range));
  const budgetQuery = useQuery(tokenBudgetQueryOptions());
  const saveBudget = useMutation(saveTokenBudgetMutationOptions(queryClient));
  const savePricing = useMutation(saveModelPricingMutationOptions(queryClient));
  const deletePricing = useMutation(
    deleteModelPricingMutationOptions(queryClient),
  );

  const [budgetDraft, setBudgetDraft] = useState<BudgetDraft | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [budgetSaved, setBudgetSaved] = useState<string | null>(null);

  const [pricingDraft, setPricingDraft] =
    useState<PricingDraft>(EMPTY_PRICING_DRAFT);
  const [pricingError, setPricingError] = useState<string | null>(null);
  const [pricingSaved, setPricingSaved] = useState<string | null>(null);

  const currentBudget = budgetQuery.data?.budget ?? null;
  const pricingRows = Array.isArray(budgetQuery.data?.pricing)
    ? budgetQuery.data.pricing
    : [];
  const formValues =
    budgetDraft ?? (currentBudget ? toBudgetDraft(currentBudget) : null);

  const handleBudgetSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!formValues) return;
    setBudgetError(null);
    setBudgetSaved(null);

    const perRunTokenLimit = parseNonNegativeIntInput(
      formValues.perRunTokenLimit,
    );
    const dailyTokenLimit = parseNonNegativeIntInput(
      formValues.dailyTokenLimit,
    );
    const monthlyTokenLimit = parseNonNegativeIntInput(
      formValues.monthlyTokenLimit,
    );
    const dailyCostMicroUsd = parseUsdToMicroUsd(formValues.dailyCostUsd);
    const monthlyCostMicroUsd = parseUsdToMicroUsd(formValues.monthlyCostUsd);
    const softWarnPercent = parseNonNegativeIntInput(
      formValues.softWarnPercent,
    );

    if (
      perRunTokenLimit === null ||
      dailyTokenLimit === null ||
      monthlyTokenLimit === null
    ) {
      setBudgetError("Token 上限必须为不小于 0 的整数（0 表示不限）。");
      return;
    }
    if (dailyCostMicroUsd === null || monthlyCostMicroUsd === null) {
      setBudgetError(
        "费用上限必须为不小于 0 的美元数字，最多保留 6 位小数（0 表示不限）。",
      );
      return;
    }
    if (
      softWarnPercent === null ||
      softWarnPercent < 1 ||
      softWarnPercent > 99
    ) {
      setBudgetError("软预警阈值必须是 1 到 99 之间的整数。");
      return;
    }

    saveBudget.mutate(
      {
        perRunTokenLimit,
        dailyTokenLimit,
        monthlyTokenLimit,
        dailyCostMicroUsd,
        monthlyCostMicroUsd,
        softWarnPercent,
      },
      {
        onSuccess: () => {
          setBudgetDraft(null);
          setBudgetSaved("预算上限已保存，后续模型调用立即生效。");
        },
        onError: (thrown: Error) => setBudgetError(thrown.message),
      },
    );
  };

  const handlePricingSubmit = (event: FormEvent) => {
    event.preventDefault();
    setPricingError(null);
    setPricingSaved(null);

    const provider = pricingDraft.provider.trim().toLowerCase();
    const modelName = pricingDraft.modelName.trim();
    if (!provider || !modelName) {
      setPricingError("请填写模型厂商与模型名。");
      return;
    }
    const inputMicroUsdPerMtok = parseUsdToMicroUsd(pricingDraft.inputUsd);
    const cachedInputMicroUsdPerMtok = parseUsdToMicroUsd(
      pricingDraft.cachedInputUsd,
    );
    const outputMicroUsdPerMtok = parseUsdToMicroUsd(pricingDraft.outputUsd);
    if (
      inputMicroUsdPerMtok === null ||
      cachedInputMicroUsdPerMtok === null ||
      outputMicroUsdPerMtok === null
    ) {
      setPricingError(
        "模型单价必须为不小于 0 的美元数字，最多保留 6 位小数（单位：USD / 1M tokens）。",
      );
      return;
    }

    savePricing.mutate(
      {
        provider,
        modelName,
        inputMicroUsdPerMtok,
        cachedInputMicroUsdPerMtok,
        outputMicroUsdPerMtok,
      },
      {
        onSuccess: () => {
          setPricingDraft(EMPTY_PRICING_DRAFT);
          setPricingSaved(`已保存 ${provider}/${modelName} 参考单价。`);
        },
        onError: (thrown: Error) => setPricingError(thrown.message),
      },
    );
  };

  const rawSummary = summaryQuery.data;
  const summary = rawSummary?.totals ? rawSummary : null;
  const byAgent = Array.isArray(summary?.byAgent) ? summary.byAgent : [];
  const byThread = Array.isArray(summary?.byThread) ? summary.byThread : [];
  const byModel = Array.isArray(summary?.byModel) ? summary.byModel : [];
  const tokenCard = summary ? formatTokenTotal(summary.totals) : null;
  const costCard = summary ? formatCostCard(summary.totals) : null;
  const deletingKey =
    deletePricing.isPending && deletePricing.variables
      ? `${deletePricing.variables.provider}\u0000${deletePricing.variables.modelName}`
      : null;

  return (
    <>
      <PageSection
        action={
          <fieldset
            aria-label="统计周期"
            className="m-0 inline-flex items-center gap-1 rounded-full border border-border bg-card p-[2px]"
          >
            {RANGE_OPTIONS.map((option) => {
              const active = range === option.value;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-full px-3 py-1 text-[12px] transition-colors",
                    active
                      ? "bg-foreground font-medium text-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={option.value}
                  onClick={() => setRange(option.value)}
                  type="button"
                >
                  {option.label}
                </button>
              );
            })}
          </fieldset>
        }
        className="mt-10"
        title="用量与成本看板"
      >
        <p className="mt-1 text-[12px] text-muted-foreground">
          {summary
            ? `统计窗口（UTC）：${summary.period}。${TOKEN_SCOPE_CAPTION}。`
            : `${TOKEN_SCOPE_CAPTION}。`}
        </p>

        {summaryQuery.isPending ? (
          <p className="mt-3 text-muted-foreground text-sm" role="status">
            正在汇总用量与成本…
          </p>
        ) : summaryQuery.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {summaryQuery.error.message}
          </p>
        ) : summary && tokenCard && costCard ? (
          <div className="mt-4 flex flex-col gap-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div className={cn("p-4", PANEL)}>
                <p className="text-[12px] text-muted-foreground">总 Token</p>
                <p className="mt-1 font-bold text-[20px] tabular-nums">
                  {tokenCard.primary}
                </p>
                <p className="mt-1 text-[11px] text-faint">
                  {tokenCard.detail}
                </p>
              </div>
              <div className={cn("p-4", PANEL)}>
                <p className="text-[12px] text-muted-foreground">缓存命中率</p>
                <p className="mt-1 font-bold text-[20px] tabular-nums">
                  {formatCacheHitRate(summary.totals.cacheHitRate)}
                </p>
                <p className="mt-1 text-[11px] text-faint tabular-nums">
                  {summary.totals.cachedInputTokens === null
                    ? "未上报缓存读取量"
                    : `命中 ${summary.totals.cachedInputTokens.toLocaleString("zh-CN")} input tokens`}
                </p>
              </div>
              <div className={cn("p-4", PANEL)}>
                <p className="text-[12px] text-muted-foreground">估算费用</p>
                <p className="mt-1 font-bold text-[20px] tabular-nums">
                  {costCard.primary}
                </p>
                <p className="mt-1 text-[11px] text-faint">{costCard.detail}</p>
              </div>
              <div className={cn("p-4", PANEL)}>
                <p className="text-[12px] text-muted-foreground">缓存节省</p>
                <p className="mt-1 font-bold text-[20px] tabular-nums">
                  {summary.totals.calls === 0
                    ? "—"
                    : formatMicroUsd(summary.totals.cacheSavingsMicroUsd)}
                </p>
                <p className="mt-1 text-[11px] text-faint">
                  相对未命中缓存输入单价的估算节省
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <RankingCard
                emptyText="该周期内暂无员工调用记录。"
                entries={byAgent}
                title="按员工排行 Top 10"
              />
              <RankingCard
                emptyText="该周期内暂无会话调用记录。"
                entries={byThread}
                title="按会话排行 Top 10"
              />
            </div>

            {byModel.length > 0 ? (
              <div className={cn("overflow-x-auto p-4", PANEL)}>
                <h3 className="font-semibold text-[14px]">按模型明细</h3>
                <table className="mt-3 w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr className="border-border border-b text-muted-foreground">
                      <th className="py-2 pr-3 font-medium">模型</th>
                      <th className="px-3 py-2 text-right font-medium">调用</th>
                      <th className="px-3 py-2 text-right font-medium">
                        总 Token
                      </th>
                      <th className="px-3 py-2 text-right font-medium">
                        缓存读取
                      </th>
                      <th className="py-2 pl-3 text-right font-medium">
                        估算费用
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border tabular-nums">
                    {byModel.map((row) => (
                      <tr key={`${row.provider}/${row.modelName}`}>
                        <td className="py-2 pr-3 font-medium">
                          {row.provider}/{row.modelName}
                        </td>
                        <td className="px-3 py-2 text-right">{row.calls}</td>
                        <td className="px-3 py-2 text-right">
                          {row.totalTokens === null
                            ? "未知"
                            : row.totalTokens.toLocaleString("zh-CN")}
                        </td>
                        <td className="px-3 py-2 text-right">
                          {row.cachedInputTokens === null
                            ? "—"
                            : row.cachedInputTokens.toLocaleString("zh-CN")}
                        </td>
                        <td className="py-2 pl-3 text-right">
                          {row.pricing
                            ? formatMicroUsd(row.estimatedCostMicroUsd)
                            : "未定价"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : null}
      </PageSection>

      <PageSection className="mt-10" title="预算与熔断上限">
        <p className="mt-1 max-w-[76ch] text-[12px] text-muted-foreground leading-relaxed">
          所有上限填 0
          表示不限。单次运行上限作用于内置员工单轮执行；每日与每月上限按 UTC
          周期同时约束内置员工与外部编码员工模型代理。达到软预警阈值时会向模型尾部追加一次收尾提醒，达到硬上限后立即停止后续模型调用。
        </p>

        {budgetQuery.isPending ? (
          <p className="mt-3 text-muted-foreground text-sm" role="status">
            正在读取预算配置…
          </p>
        ) : budgetQuery.error ? (
          <p className="mt-3 text-destructive text-sm" role="alert">
            {budgetQuery.error.message}
          </p>
        ) : currentBudget ? (
          <div className="mt-4 flex flex-col gap-4">
            <div className={cn("p-4", PANEL)}>
              {isAdmin && formValues ? (
                <form
                  className="flex flex-col gap-4"
                  onSubmit={handleBudgetSubmit}
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-per-run`}>
                        单次运行 Token 上限
                      </Label>
                      <Input
                        id={`${idPrefix}-per-run`}
                        inputMode="numeric"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            perRunTokenLimit: event.target.value,
                          })
                        }
                        value={formValues.perRunTokenLimit}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-daily-tokens`}>
                        每日 Token 上限
                      </Label>
                      <Input
                        id={`${idPrefix}-daily-tokens`}
                        inputMode="numeric"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            dailyTokenLimit: event.target.value,
                          })
                        }
                        value={formValues.dailyTokenLimit}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-monthly-tokens`}>
                        每月 Token 上限
                      </Label>
                      <Input
                        id={`${idPrefix}-monthly-tokens`}
                        inputMode="numeric"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            monthlyTokenLimit: event.target.value,
                          })
                        }
                        value={formValues.monthlyTokenLimit}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-daily-cost`}>
                        每日费用上限（USD）
                      </Label>
                      <Input
                        id={`${idPrefix}-daily-cost`}
                        inputMode="decimal"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            dailyCostUsd: event.target.value,
                          })
                        }
                        value={formValues.dailyCostUsd}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-monthly-cost`}>
                        每月费用上限（USD）
                      </Label>
                      <Input
                        id={`${idPrefix}-monthly-cost`}
                        inputMode="decimal"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            monthlyCostUsd: event.target.value,
                          })
                        }
                        value={formValues.monthlyCostUsd}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-soft-warn`}>
                        软预警阈值（%）
                      </Label>
                      <Input
                        id={`${idPrefix}-soft-warn`}
                        inputMode="numeric"
                        onChange={(event) =>
                          setBudgetDraft({
                            ...formValues,
                            softWarnPercent: event.target.value,
                          })
                        }
                        value={formValues.softWarnPercent}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      disabled={saveBudget.isPending}
                      size="sm"
                      type="submit"
                    >
                      {saveBudget.isPending ? "正在保存…" : "保存预算"}
                    </Button>
                    {budgetDraft ? (
                      <Button
                        disabled={saveBudget.isPending}
                        onClick={() => {
                          setBudgetDraft(null);
                          setBudgetError(null);
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        还原
                      </Button>
                    ) : null}
                  </div>
                  {budgetError ? (
                    <p className="text-destructive text-sm" role="alert">
                      {budgetError}
                    </p>
                  ) : null}
                  {budgetSaved ? (
                    <p className="text-muted-foreground text-sm" role="status">
                      {budgetSaved}
                    </p>
                  ) : null}
                </form>
              ) : (
                <div className="flex flex-col gap-3">
                  <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-2 lg:grid-cols-3">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">单次运行 Token</dt>
                      <dd className="tabular-nums">
                        {formatLimitTokens(currentBudget.perRunTokenLimit)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">每日 Token</dt>
                      <dd className="tabular-nums">
                        {formatLimitTokens(currentBudget.dailyTokenLimit)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">每月 Token</dt>
                      <dd className="tabular-nums">
                        {formatLimitTokens(currentBudget.monthlyTokenLimit)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">每日费用上限</dt>
                      <dd className="tabular-nums">
                        {formatLimitUsd(currentBudget.dailyCostMicroUsd)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">每月费用上限</dt>
                      <dd className="tabular-nums">
                        {formatLimitUsd(currentBudget.monthlyCostMicroUsd)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">软预警阈值</dt>
                      <dd className="tabular-nums">
                        {currentBudget.softWarnPercent}%
                      </dd>
                    </div>
                  </dl>
                  <p className="text-[12px] text-faint">
                    预算上限与参考单价由平台管理员维护。
                  </p>
                </div>
              )}
            </div>

            <div className={cn("p-4", PANEL)}>
              <h3 className="font-semibold text-[14px]">
                模型参考单价（USD / 1M tokens）
              </h3>
              <p className="mt-1 text-[12px] text-muted-foreground">
                用于费用估算、缓存节省额计算及费用维度硬熔断；未配置单价的模型费用保持「未知」。
              </p>

              {pricingRows.length === 0 ? (
                <p className="mt-3 text-[12px] text-faint">
                  尚未配置模型参考单价。
                </p>
              ) : (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[12px]">
                    <thead>
                      <tr className="border-border border-b text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">模型</th>
                        <th className="px-3 py-2 text-right font-medium">
                          输入
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          缓存读取
                        </th>
                        <th className="px-3 py-2 text-right font-medium">
                          输出
                        </th>
                        {isAdmin ? (
                          <th className="py-2 pl-3 text-right font-medium">
                            操作
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border tabular-nums">
                      {pricingRows.map((row) => {
                        const rowKey = `${row.provider}\u0000${row.modelName}`;
                        const isDeleting = deletingKey === rowKey;
                        return (
                          <tr key={rowKey}>
                            <td className="py-2 pr-3 font-medium">
                              {row.provider}/{row.modelName}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {formatExactMicroUsd(row.inputMicroUsdPerMtok)}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {formatExactMicroUsd(
                                row.cachedInputMicroUsdPerMtok,
                              )}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {formatExactMicroUsd(row.outputMicroUsdPerMtok)}
                            </td>
                            {isAdmin ? (
                              <td className="py-2 pl-3 text-right">
                                <div className="inline-flex items-center gap-1.5">
                                  <Button
                                    onClick={() => {
                                      setPricingError(null);
                                      setPricingSaved(null);
                                      setPricingDraft({
                                        provider: row.provider,
                                        modelName: row.modelName,
                                        inputUsd: microUsdToInputString(
                                          row.inputMicroUsdPerMtok,
                                        ),
                                        cachedInputUsd: microUsdToInputString(
                                          row.cachedInputMicroUsdPerMtok,
                                        ),
                                        outputUsd: microUsdToInputString(
                                          row.outputMicroUsdPerMtok,
                                        ),
                                      });
                                    }}
                                    size="sm"
                                    type="button"
                                    variant="ghost"
                                  >
                                    编辑
                                  </Button>
                                  <Button
                                    aria-label={`删除 ${row.provider}/${row.modelName} 单价`}
                                    disabled={isDeleting}
                                    onClick={() => {
                                      setPricingError(null);
                                      setPricingSaved(null);
                                      deletePricing.mutate(
                                        {
                                          provider: row.provider,
                                          modelName: row.modelName,
                                        },
                                        {
                                          onError: (thrown: Error) =>
                                            setPricingError(thrown.message),
                                        },
                                      );
                                    }}
                                    size="sm"
                                    type="button"
                                    variant="ghost"
                                  >
                                    {isDeleting ? "删除中…" : "删除"}
                                  </Button>
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {isAdmin ? (
                <form
                  className="mt-4 flex flex-col gap-3 border-border border-t pt-4"
                  onSubmit={handlePricingSubmit}
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-provider`}>提供方</Label>
                      <Input
                        id={`${idPrefix}-provider`}
                        onChange={(event) =>
                          setPricingDraft({
                            ...pricingDraft,
                            provider: event.target.value,
                          })
                        }
                        placeholder="如 deepseek"
                        value={pricingDraft.provider}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-model`}>模型名</Label>
                      <Input
                        id={`${idPrefix}-model`}
                        onChange={(event) =>
                          setPricingDraft({
                            ...pricingDraft,
                            modelName: event.target.value,
                          })
                        }
                        placeholder="如 deepseek-chat"
                        value={pricingDraft.modelName}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-input-usd`}>
                        输入单价（USD）
                      </Label>
                      <Input
                        id={`${idPrefix}-input-usd`}
                        inputMode="decimal"
                        onChange={(event) =>
                          setPricingDraft({
                            ...pricingDraft,
                            inputUsd: event.target.value,
                          })
                        }
                        value={pricingDraft.inputUsd}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-cached-usd`}>
                        缓存读取单价（USD）
                      </Label>
                      <Input
                        id={`${idPrefix}-cached-usd`}
                        inputMode="decimal"
                        onChange={(event) =>
                          setPricingDraft({
                            ...pricingDraft,
                            cachedInputUsd: event.target.value,
                          })
                        }
                        value={pricingDraft.cachedInputUsd}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={`${idPrefix}-output-usd`}>
                        输出单价（USD）
                      </Label>
                      <Input
                        id={`${idPrefix}-output-usd`}
                        inputMode="decimal"
                        onChange={(event) =>
                          setPricingDraft({
                            ...pricingDraft,
                            outputUsd: event.target.value,
                          })
                        }
                        value={pricingDraft.outputUsd}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      disabled={savePricing.isPending}
                      size="sm"
                      type="submit"
                      variant="outline"
                    >
                      {savePricing.isPending ? "正在保存…" : "保存单价"}
                    </Button>
                  </div>
                  {pricingError ? (
                    <p className="text-destructive text-sm" role="alert">
                      {pricingError}
                    </p>
                  ) : null}
                  {pricingSaved ? (
                    <p className="text-muted-foreground text-sm" role="status">
                      {pricingSaved}
                    </p>
                  ) : null}
                </form>
              ) : null}
            </div>
          </div>
        ) : null}
      </PageSection>
    </>
  );
}
