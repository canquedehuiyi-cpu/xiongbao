/*
 * 熊宝账号与手机任务（0014）：两张新表。
 *
 * - `xiongbao_account_links`：熊宝账号（由熊宝 AIGC 提供）对应本站哪个用户。一个熊宝账号只对应一个
 *   用户，只按账号 id 认人，从不按邮箱合并。`checked_at` 是上次向账号服务核对的时间，停用靠它定期重查。
 * - `phone_tasks`：熊宝手机端派来的任务。`(tenant_id, request_id)` 唯一，手机重试不会重复开工；
 *   到期或用户删除后清空要求、结果和来源（`purged_at`），留一行空壳防止同一编号再开工。
 * - 已有数据：不动。
 *
 * 回滚：
 *   DROP TABLE public.phone_tasks;
 *   DROP TABLE public.xiongbao_account_links;
 */
CREATE TABLE public.xiongbao_account_links (
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    user_id text NOT NULL,
    account_id text NOT NULL,
    user_name text NOT NULL,
    disabled boolean DEFAULT false NOT NULL,
    plan_expires_at timestamp with time zone,
    checked_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT xiongbao_account_links_pkey PRIMARY KEY (user_id),
    CONSTRAINT xiongbao_account_links_account_unique UNIQUE (account_id),
    CONSTRAINT xiongbao_account_links_owner CHECK ((user_id = tenant_id)),
    CONSTRAINT xiongbao_account_links_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX xiongbao_account_links_checked_idx ON public.xiongbao_account_links USING btree (checked_at);
--> statement-breakpoint
ALTER TABLE public.xiongbao_account_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.xiongbao_account_links FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON public.xiongbao_account_links FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_insert ON public.xiongbao_account_links FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_update ON public.xiongbao_account_links FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_delete ON public.xiongbao_account_links FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.xiongbao_account_links TO xiongbao_app;
--> statement-breakpoint
CREATE TABLE public.phone_tasks (
    id text NOT NULL,
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    owner_user_id text NOT NULL,
    request_id text NOT NULL,
    input_hash text NOT NULL,
    kind text NOT NULL,
    request text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    title text,
    result text,
    sources jsonb DEFAULT '[]'::jsonb NOT NULL,
    error_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    purged_at timestamp with time zone,
    CONSTRAINT phone_tasks_pkey PRIMARY KEY (id),
    CONSTRAINT phone_tasks_request_unique UNIQUE (tenant_id, request_id),
    CONSTRAINT phone_tasks_owner CHECK ((owner_user_id = tenant_id)),
    CONSTRAINT phone_tasks_kind CHECK ((kind = ANY (ARRAY['research'::text, 'document'::text]))),
    CONSTRAINT phone_tasks_status CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT phone_tasks_owner_user_id_users_id_fk FOREIGN KEY (owner_user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX phone_tasks_owner_created_idx ON public.phone_tasks USING btree (tenant_id, created_at);
--> statement-breakpoint
CREATE INDEX phone_tasks_active_idx ON public.phone_tasks USING btree (updated_at) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));
--> statement-breakpoint
CREATE INDEX phone_tasks_kept_idx ON public.phone_tasks USING btree (created_at) WHERE (purged_at IS NULL);
--> statement-breakpoint
ALTER TABLE public.phone_tasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.phone_tasks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON public.phone_tasks FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_insert ON public.phone_tasks FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_update ON public.phone_tasks FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_delete ON public.phone_tasks FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.phone_tasks TO xiongbao_app;
