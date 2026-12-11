/*
 * Token 与费用预算硬熔断（0006，路线图 T-08）：每个租户独立的运行/日/月预算上限、模型参考单价，
 * 以及 `model_token_calls` 按 `(tenant_id, run_id)` 汇总单次运行用量的索引。
 *
 * - `token_budgets`：每个租户一行，所有上限默认 0（表示不限），保证存量部署平滑升级；
 *   金额统一以 micro-USD（百万分之一美元，1 USD = 1_000_000）整数存储，避免浮点误差；
 *   `soft_warn_percent` 为软预警阈值（1–99，默认 80），命中后向运行期注入一次尾部收尾提醒。
 * - `model_pricing`：租户级模型参考单价覆盖（`provider` 统一存小写，单价为每百万 token 的
 *   micro-USD 整数），用于估算费用与缓存节省额；未配置单价的模型费用保持未知（null），绝不假报 0。
 * - 两张表均开启并强制行级安全（ENABLE + FORCE ROW LEVEL SECURITY），配置 SELECT / INSERT /
 *   UPDATE / DELETE 四条策略：仅本人租户与显式 `platform` 帧可访问，隔离跨租户与 `system`/`team`。
 * - `model_token_calls_run_idx`：加速 `per_run_token_limit` 在每次模型调用前的按 `run_id` 聚合。
 * - 已有数据：不动。
 *
 * 回滚：
 *   DROP INDEX "public"."model_token_calls_run_idx";
 *   DROP TABLE "public"."model_pricing";
 *   DROP TABLE "public"."token_budgets";
 */
CREATE TABLE public.token_budgets (
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    per_run_token_limit bigint DEFAULT 0 NOT NULL,
    daily_token_limit bigint DEFAULT 0 NOT NULL,
    monthly_token_limit bigint DEFAULT 0 NOT NULL,
    daily_cost_micro_usd bigint DEFAULT 0 NOT NULL,
    monthly_cost_micro_usd bigint DEFAULT 0 NOT NULL,
    soft_warn_percent integer DEFAULT 80 NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT token_budgets_pkey PRIMARY KEY (tenant_id),
    CONSTRAINT token_budgets_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text]))),
    CONSTRAINT token_budgets_limits_range CHECK (((per_run_token_limit >= 0) AND (per_run_token_limit <= '9007199254740991'::bigint) AND (daily_token_limit >= 0) AND (daily_token_limit <= '9007199254740991'::bigint) AND (monthly_token_limit >= 0) AND (monthly_token_limit <= '9007199254740991'::bigint) AND (daily_cost_micro_usd >= 0) AND (daily_cost_micro_usd <= '9007199254740991'::bigint) AND (monthly_cost_micro_usd >= 0) AND (monthly_cost_micro_usd <= '9007199254740991'::bigint))),
    CONSTRAINT token_budgets_soft_warn_range CHECK (((soft_warn_percent >= 1) AND (soft_warn_percent <= 99)))
);
--> statement-breakpoint
ALTER TABLE public.token_budgets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.token_budgets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY token_budgets_owner_select ON public.token_budgets FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY token_budgets_owner_insert ON public.token_budgets FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY token_budgets_owner_update ON public.token_budgets FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY token_budgets_owner_delete ON public.token_budgets FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.token_budgets TO xiongbao_app;
--> statement-breakpoint
CREATE TABLE public.model_pricing (
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    provider text NOT NULL,
    model_name text NOT NULL,
    input_micro_usd_per_mtok bigint DEFAULT 0 NOT NULL,
    cached_input_micro_usd_per_mtok bigint DEFAULT 0 NOT NULL,
    output_micro_usd_per_mtok bigint DEFAULT 0 NOT NULL,
    updated_by text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_pricing_pkey PRIMARY KEY (tenant_id, provider, model_name),
    CONSTRAINT model_pricing_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text]))),
    CONSTRAINT model_pricing_key_nonempty CHECK (((length(btrim(provider)) > 0) AND (length(btrim(model_name)) > 0))),
    CONSTRAINT model_pricing_rates_range CHECK (((input_micro_usd_per_mtok >= 0) AND (input_micro_usd_per_mtok <= '9007199254740991'::bigint) AND (cached_input_micro_usd_per_mtok >= 0) AND (cached_input_micro_usd_per_mtok <= '9007199254740991'::bigint) AND (output_micro_usd_per_mtok >= 0) AND (output_micro_usd_per_mtok <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
ALTER TABLE public.model_pricing ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.model_pricing FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY model_pricing_owner_select ON public.model_pricing FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY model_pricing_owner_insert ON public.model_pricing FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY model_pricing_owner_update ON public.model_pricing FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY model_pricing_owner_delete ON public.model_pricing FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.model_pricing TO xiongbao_app;
--> statement-breakpoint
CREATE INDEX model_token_calls_run_idx ON public.model_token_calls USING btree (tenant_id, run_id);
