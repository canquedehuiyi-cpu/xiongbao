import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  integer,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { tenantId } from "./tenant";

const ownerOrPlatform = sql`tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.tenant_id', true) = 'platform'`;

/**
 * 租户级 Token 与费用预算规则（迁移 0006，路线图 T-08）。
 * 所有上限默认 0（不限），费用以 micro-USD（1 USD = 1_000_000）整数表示。
 */
export const tokenBudgets = pgTable(
  "token_budgets",
  {
    tenantId: tenantId(),
    perRunTokenLimit: bigint("per_run_token_limit", { mode: "number" })
      .notNull()
      .default(0),
    dailyTokenLimit: bigint("daily_token_limit", { mode: "number" })
      .notNull()
      .default(0),
    monthlyTokenLimit: bigint("monthly_token_limit", { mode: "number" })
      .notNull()
      .default(0),
    dailyCostMicroUsd: bigint("daily_cost_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    monthlyCostMicroUsd: bigint("monthly_cost_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    softWarnPercent: integer("soft_warn_percent").notNull().default(80),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ name: "token_budgets_pkey", columns: [table.tenantId] }),
    check(
      "token_budgets_owner",
      sql`"token_budgets"."tenant_id" NOT IN ('system', 'platform', 'team')`,
    ),
    check(
      "token_budgets_limits_range",
      sql`"token_budgets"."per_run_token_limit" BETWEEN 0 AND 9007199254740991 AND "token_budgets"."daily_token_limit" BETWEEN 0 AND 9007199254740991 AND "token_budgets"."monthly_token_limit" BETWEEN 0 AND 9007199254740991 AND "token_budgets"."daily_cost_micro_usd" BETWEEN 0 AND 9007199254740991 AND "token_budgets"."monthly_cost_micro_usd" BETWEEN 0 AND 9007199254740991`,
    ),
    check(
      "token_budgets_soft_warn_range",
      sql`"token_budgets"."soft_warn_percent" BETWEEN 1 AND 99`,
    ),
    pgPolicy("token_budgets_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("token_budgets_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("token_budgets_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("token_budgets_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();

/**
 * 租户级模型参考单价（每百万 token 的 micro-USD 整数，迁移 0006，路线图 T-08）。
 * `provider` 统一按小写归一化存储；未登记单价的模型估算费用保持 null。
 */
export const modelPricing = pgTable(
  "model_pricing",
  {
    tenantId: tenantId(),
    provider: text("provider").notNull(),
    modelName: text("model_name").notNull(),
    inputMicroUsdPerMtok: bigint("input_micro_usd_per_mtok", { mode: "number" })
      .notNull()
      .default(0),
    cachedInputMicroUsdPerMtok: bigint("cached_input_micro_usd_per_mtok", {
      mode: "number",
    })
      .notNull()
      .default(0),
    outputMicroUsdPerMtok: bigint("output_micro_usd_per_mtok", {
      mode: "number",
    })
      .notNull()
      .default(0),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "model_pricing_pkey",
      columns: [table.tenantId, table.provider, table.modelName],
    }),
    check(
      "model_pricing_owner",
      sql`"model_pricing"."tenant_id" NOT IN ('system', 'platform', 'team')`,
    ),
    check(
      "model_pricing_key_nonempty",
      sql`length(btrim("model_pricing"."provider")) > 0 AND length(btrim("model_pricing"."model_name")) > 0`,
    ),
    check(
      "model_pricing_rates_range",
      sql`"model_pricing"."input_micro_usd_per_mtok" BETWEEN 0 AND 9007199254740991 AND "model_pricing"."cached_input_micro_usd_per_mtok" BETWEEN 0 AND 9007199254740991 AND "model_pricing"."output_micro_usd_per_mtok" BETWEEN 0 AND 9007199254740991`,
    ),
    pgPolicy("model_pricing_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("model_pricing_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("model_pricing_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("model_pricing_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();
