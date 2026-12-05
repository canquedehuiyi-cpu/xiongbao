/*
 * 每人自己配自己的应用（0003，团队版）：本人印记的应用行、平台额度计数、站点额度设置。
 *
 * - `mcp_servers`、`mcp_tools` 的 `connector_stamp_insert`（RESTRICTIVE INSERT）放宽：原来只放行
 *   `team` 印记的行和 system/platform 身份；现在当前身份是本人（不是 `team`、不是空）时，也放行
 *   印记等于本人的行。印记别人仍被原有的 `tenant_isolation_insert` 拒绝，印记 `team` 仍要
 *   `team_write_insert`（管理员能力）。本人的行只受原有的 `tenant_isolation*` 约束，别人读不到。
 *   策略名不变。
 *   - 本人的服务器行，编号必须以 `own-` 开头（存储层用 `own-<随机 UUID>`）。`mcp_servers.id` 是全局主键，
 *     不加这一条，成员就能先占下管理员以后要用的编号（`team:<key>`、`composio-<slug>`、自定义地址的
 *     slug）；`plugins-mcp-admin` 的「a member's squat on a server id is refused」钉着这一点。
 *     `mcp_tools` 没有编号，工具的印记必须等于它的服务器（`xiongbao_mcp_tool_stamp_guard`），
 *     所以本人只能给自己的 `own-` 服务器挂工具。
 *   - 编号写下就不变：`mcp_servers` 的 `xiongbao_team_row_guard` 换成带 `'id'` 参数的同名触发器。
 *     否则成员可以先插一行 `own-x`，再用 UPDATE（`tenant_isolation_update` 允许本人改自己的行）把编号
 *     改成 `team:notion`，绕过上面那一条；引用它的外键都是 ON UPDATE NO ACTION，没有工具的行挡不住。
 *     现有代码没有一处改 `mcp_servers.id`；`platform` 身份照旧不受这个守卫约束。
 * - `plugin_broker_usage`：每人每天通过平台调用（`call`）、浏览平台应用目录（`browse`）的次数，
 *   存在本人租户，四条 `tenant_isolation*` 策略与 `mcp_user_credentials` 的写法相同，不建跨租户的门。
 * - `plugin_broker_quota`：站点的每人每天上限，只有一行 `team`（CHECK）。成员读（`team_read`），
 *   只有带能力的管理员写（`team_write_*`），拒绝 `team` 身份（`team_frame_refused_*`），印记冻结
 *   （`xiongbao_team_row_guard`）：与 `mcp_servers` 那一组相同。0 表示不限。
 *   默认那一行（2000 次调用、200 次浏览）在开行安全之前插入，所以不论迁移用什么角色跑都写得进。
 * - 已有数据：不动。旧的、管理员本人印记的应用行照旧是管理员自己的。
 *
 * 回滚：
 *   DROP TRIGGER xiongbao_team_row_guard ON public.mcp_servers;
 *   CREATE TRIGGER xiongbao_team_row_guard BEFORE UPDATE ON public.mcp_servers FOR EACH ROW EXECUTE FUNCTION public.xiongbao_team_row_guard();
 *   DROP TABLE "public"."plugin_broker_quota";
 *   DROP TABLE "public"."plugin_broker_usage";
 *   DROP POLICY connector_stamp_insert ON public.mcp_servers;
 *   CREATE POLICY connector_stamp_insert ON public.mcp_servers AS RESTRICTIVE FOR INSERT WITH CHECK (((tenant_id = 'team'::text) OR (((current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text, ''::text])) IS FALSE) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text])))));
 *   DROP POLICY connector_stamp_insert ON public.mcp_tools;
 *   CREATE POLICY connector_stamp_insert ON public.mcp_tools AS RESTRICTIVE FOR INSERT WITH CHECK (((tenant_id = 'team'::text) OR (((current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text, ''::text])) IS FALSE) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text])))));
 */
DROP POLICY connector_stamp_insert ON public.mcp_servers;
--> statement-breakpoint
CREATE POLICY connector_stamp_insert ON public.mcp_servers AS RESTRICTIVE FOR INSERT WITH CHECK (((tenant_id = 'team'::text) OR (((current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text, ''::text])) IS FALSE) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text]))) OR ((tenant_id = current_setting('app.tenant_id'::text, true)) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text])) AND starts_with(id, 'own-'::text))));
--> statement-breakpoint
DROP POLICY connector_stamp_insert ON public.mcp_tools;
--> statement-breakpoint
CREATE POLICY connector_stamp_insert ON public.mcp_tools AS RESTRICTIVE FOR INSERT WITH CHECK (((tenant_id = 'team'::text) OR (((current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text, ''::text])) IS FALSE) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text]))) OR ((tenant_id = current_setting('app.tenant_id'::text, true)) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['team'::text, ''::text])))));
--> statement-breakpoint
DROP TRIGGER xiongbao_team_row_guard ON public.mcp_servers;
--> statement-breakpoint
CREATE TRIGGER xiongbao_team_row_guard BEFORE UPDATE ON public.mcp_servers FOR EACH ROW EXECUTE FUNCTION public.xiongbao_team_row_guard('id');
--> statement-breakpoint
CREATE TABLE public.plugin_broker_usage (
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    count integer DEFAULT 0 NOT NULL,
    CONSTRAINT plugin_broker_usage_pkey PRIMARY KEY (tenant_id, day, kind),
    CONSTRAINT plugin_broker_usage_kind_check CHECK ((kind = ANY (ARRAY['call'::text, 'browse'::text])))
);
--> statement-breakpoint
ALTER TABLE public.plugin_broker_usage ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.plugin_broker_usage FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON public.plugin_broker_usage FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (tenant_id = 'system'::text) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_insert ON public.plugin_broker_usage FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_update ON public.plugin_broker_usage FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY tenant_isolation_delete ON public.plugin_broker_usage FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.plugin_broker_usage TO xiongbao_app;
--> statement-breakpoint
CREATE TABLE public.plugin_broker_quota (
    tenant_id text NOT NULL,
    calls_per_day integer DEFAULT 2000 NOT NULL,
    browses_per_day integer DEFAULT 200 NOT NULL,
    updated_by text,
    updated_at timestamp with time zone,
    CONSTRAINT plugin_broker_quota_pkey PRIMARY KEY (tenant_id),
    CONSTRAINT plugin_broker_quota_team_check CHECK ((tenant_id = 'team'::text)),
    CONSTRAINT plugin_broker_quota_limits_check CHECK (((calls_per_day >= 0) AND (browses_per_day >= 0)))
);
--> statement-breakpoint
INSERT INTO public.plugin_broker_quota (tenant_id, calls_per_day, browses_per_day) VALUES ('team', 2000, 200);
--> statement-breakpoint
ALTER TABLE public.plugin_broker_quota ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.plugin_broker_quota FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY team_frame_refused_select ON public.plugin_broker_quota AS RESTRICTIVE FOR SELECT USING ((current_setting('app.tenant_id'::text, true) IS DISTINCT FROM 'team'::text));
--> statement-breakpoint
CREATE POLICY team_frame_refused_insert ON public.plugin_broker_quota AS RESTRICTIVE FOR INSERT WITH CHECK ((current_setting('app.tenant_id'::text, true) IS DISTINCT FROM 'team'::text));
--> statement-breakpoint
CREATE POLICY team_frame_refused_update ON public.plugin_broker_quota AS RESTRICTIVE FOR UPDATE USING ((current_setting('app.tenant_id'::text, true) IS DISTINCT FROM 'team'::text)) WITH CHECK ((current_setting('app.tenant_id'::text, true) IS DISTINCT FROM 'team'::text));
--> statement-breakpoint
CREATE POLICY team_frame_refused_delete ON public.plugin_broker_quota AS RESTRICTIVE FOR DELETE USING ((current_setting('app.tenant_id'::text, true) IS DISTINCT FROM 'team'::text));
--> statement-breakpoint
CREATE POLICY team_read ON public.plugin_broker_quota FOR SELECT USING (((tenant_id = 'team'::text) AND (current_setting('app.tenant_id'::text, true) <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text, ''::text]))));
--> statement-breakpoint
CREATE POLICY team_write_insert ON public.plugin_broker_quota FOR INSERT WITH CHECK (((tenant_id = 'team'::text) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
CREATE POLICY team_write_update ON public.plugin_broker_quota FOR UPDATE USING (((tenant_id = 'team'::text) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role)))))) WITH CHECK (((tenant_id = 'team'::text) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
CREATE POLICY team_write_delete ON public.plugin_broker_quota FOR DELETE USING (((tenant_id = 'team'::text) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
CREATE TRIGGER xiongbao_team_row_guard BEFORE UPDATE ON public.plugin_broker_quota FOR EACH ROW EXECUTE FUNCTION public.xiongbao_team_row_guard();
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.plugin_broker_quota TO xiongbao_app;
