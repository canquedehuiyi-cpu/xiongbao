/*
 * 跨副本模型代理原子频控预留表（0009，路线图 T-15）：
 *
 * - `agent_model_rate_windows`：按 `(tenant_id, agent_id, window_minute)` 记录每分钟固定窗口内
 *   已准入的外部编码代理（Codex / Claude Code）模型请求数。相比统计事后写入的 `model_token_calls`，
 *   代理在转发上游前通过单条原子 `INSERT ... ON CONFLICT DO UPDATE ... WHERE call_count < $limit`
 *   预留额度，消除多副本并发流式请求的 TOCTOU 竞争窗口。
 * - 开启并强制行级安全（ENABLE + FORCE ROW LEVEL SECURITY），仅允许本人租户与显式 `platform` 帧访问，
 *   禁止写入 `system` / `platform` / `team` 非个人租户，并授予 `xiongbao_app` 读写删权限。
 * - 已有数据：不动。
 *
 * 回滚：
 *   DROP TABLE "public"."agent_model_rate_windows";
 */
CREATE TABLE public.agent_model_rate_windows (
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    agent_id text NOT NULL,
    window_minute bigint NOT NULL,
    call_count integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_model_rate_windows_pkey PRIMARY KEY (tenant_id, agent_id, window_minute),
    CONSTRAINT agent_model_rate_windows_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text]))),
    CONSTRAINT agent_model_rate_windows_agent_nonempty CHECK ((length(btrim(agent_id)) > 0)),
    CONSTRAINT agent_model_rate_windows_window_nonneg CHECK ((window_minute >= 0)),
    CONSTRAINT agent_model_rate_windows_count_positive CHECK ((call_count >= 1))
);
--> statement-breakpoint
CREATE INDEX agent_model_rate_windows_prune_idx ON public.agent_model_rate_windows USING btree (tenant_id, window_minute);
--> statement-breakpoint
ALTER TABLE public.agent_model_rate_windows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.agent_model_rate_windows FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY agent_model_rate_windows_owner_select ON public.agent_model_rate_windows FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY agent_model_rate_windows_owner_insert ON public.agent_model_rate_windows FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY agent_model_rate_windows_owner_update ON public.agent_model_rate_windows FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY agent_model_rate_windows_owner_delete ON public.agent_model_rate_windows FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_model_rate_windows TO xiongbao_app;
