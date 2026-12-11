/*
 * 企业自建聊天应用通道（0007，路线图 T-11 飞书原生 IM 首期落地，并为 T-12 企业微信 / 钉钉复用底座）：
 *
 * - 为 `credential_kind` 枚举新增 `chat_app`（存放在 `team` 租户下的加密应用密钥），并同步扩展 `credentials`
 *   表的 `team_read` / `team_write_*` 四条管理员 RLS 策略允许读写 `chat_app`。
 * - 扩展 `approval_requests.approval_decided_via_check` 约束，允许记录 `feishu` 审批来源。
 * - 新增 `chat_connections`（部署级平台连接，仅 `platform` 帧读写）、`chat_identities`（人级账号绑定、
 *   最近员工记忆与持久消息去重）、`chat_link_codes`（短期一次性关联码）。
 * - 三张新表均开启并强制行级安全（ENABLE + FORCE ROW LEVEL SECURITY），配置 SELECT / INSERT /
 *   UPDATE / DELETE 四条策略并向 `xiongbao_app` 授权。
 *
 * 回滚：
 *   DROP TABLE "public"."chat_link_codes";
 *   DROP TABLE "public"."chat_identities";
 *   DROP TABLE "public"."chat_connections";
 *   ALTER TABLE "public"."approval_requests" DROP CONSTRAINT "approval_decided_via_check";
 *   ALTER TABLE "public"."approval_requests" ADD CONSTRAINT "approval_decided_via_check" CHECK ((decided_via = ANY (ARRAY['web'::text, 'wechat'::text, 'slack'::text, 'teams'::text])));
 *   DROP POLICY IF EXISTS team_read ON public.credentials;
 *   DROP POLICY IF EXISTS team_write_insert ON public.credentials;
 *   DROP POLICY IF EXISTS team_write_update ON public.credentials;
 *   DROP POLICY IF EXISTS team_write_delete ON public.credentials;
 *   DROP FUNCTION public.xiongbao_team_server_secret(text);
 *   SELECT set_config('app.tenant_id', 'platform', true);
 *   DELETE FROM public.credentials WHERE kind::text = 'chat_app';
 *   ALTER TYPE public.credential_kind RENAME TO credential_kind_old;
 *   CREATE TYPE public.credential_kind AS ENUM ('model', 'connector', 'agent', 'mcp', 'mcp_oauth_client', 'mcp_user_token', 'chat');
 *   ALTER TABLE public.credentials ALTER COLUMN kind TYPE public.credential_kind USING kind::text::public.credential_kind;
 *   DROP TYPE public.credential_kind_old;
 *   CREATE FUNCTION public.xiongbao_team_server_secret(p_server_id text) RETURNS TABLE(id uuid, encrypted_value text, revoked_at timestamp with time zone, tenant_id text, kind public.credential_kind, created_at timestamp with time zone) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog', 'public' AS E'\n  SELECT c.id, c.encrypted_value, c.revoked_at, c.tenant_id, c.kind, c.created_at\n    FROM public.mcp_servers s JOIN public.credentials c ON c.id = s.credential_id\n   WHERE coalesce(current_setting(''app.tenant_id'', true), '''') NOT IN (''system'', ''platform'', ''team'', '''')\n     AND s.id = p_server_id AND s.tenant_id = ''team''\n     AND c.tenant_id = ''team'' AND c.kind::text IN (''mcp'', ''mcp_oauth_client'') ';
 *   REVOKE ALL ON FUNCTION public.xiongbao_team_server_secret(p_server_id text) FROM PUBLIC;
 *   GRANT ALL ON FUNCTION public.xiongbao_team_server_secret(p_server_id text) TO xiongbao_app;
 *   CREATE POLICY team_read ON public.credentials FOR SELECT USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1 FROM public.user_roles r WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
 *   CREATE POLICY team_write_insert ON public.credentials FOR INSERT WITH CHECK (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1 FROM public.user_roles r WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
 *   CREATE POLICY team_write_update ON public.credentials FOR UPDATE USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1 FROM public.user_roles r WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role)))))) WITH CHECK (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1 FROM public.user_roles r WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
 *   CREATE POLICY team_write_delete ON public.credentials FOR DELETE USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1 FROM public.user_roles r WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
 */
ALTER TYPE public.credential_kind ADD VALUE IF NOT EXISTS 'chat_app';
--> statement-breakpoint
DROP POLICY IF EXISTS team_read ON public.credentials;
--> statement-breakpoint
CREATE POLICY team_read ON public.credentials FOR SELECT USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text, 'chat_app'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
DROP POLICY IF EXISTS team_write_insert ON public.credentials;
--> statement-breakpoint
CREATE POLICY team_write_insert ON public.credentials FOR INSERT WITH CHECK (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text, 'chat_app'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
DROP POLICY IF EXISTS team_write_update ON public.credentials;
--> statement-breakpoint
CREATE POLICY team_write_update ON public.credentials FOR UPDATE USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text, 'chat_app'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role)))))) WITH CHECK (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text, 'chat_app'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
DROP POLICY IF EXISTS team_write_delete ON public.credentials;
--> statement-breakpoint
CREATE POLICY team_write_delete ON public.credentials FOR DELETE USING (((tenant_id = 'team'::text) AND ((kind)::text = ANY (ARRAY['mcp'::text, 'mcp_oauth_client'::text, 'chat_app'::text])) AND (current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))));
--> statement-breakpoint
ALTER TABLE public.approval_requests DROP CONSTRAINT IF EXISTS approval_decided_via_check;
--> statement-breakpoint
ALTER TABLE public.approval_requests ADD CONSTRAINT approval_decided_via_check CHECK ((decided_via = ANY (ARRAY['web'::text, 'wechat'::text, 'slack'::text, 'teams'::text, 'feishu'::text])));
--> statement-breakpoint
CREATE TABLE public.chat_connections (
    id text NOT NULL,
    tenant_id text DEFAULT 'platform'::text NOT NULL,
    platform text NOT NULL,
    app_id text NOT NULL,
    app_name text,
    credential_id uuid,
    receive_mode text DEFAULT 'ws'::text NOT NULL,
    status text DEFAULT 'connected'::text NOT NULL,
    last_error text,
    last_connected_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chat_connections_pkey PRIMARY KEY (id),
    CONSTRAINT chat_connections_credential_id_credentials_id_fk FOREIGN KEY (credential_id) REFERENCES public.credentials(id) ON DELETE SET NULL,
    CONSTRAINT chat_connections_scope CHECK ((tenant_id = 'platform'::text)),
    CONSTRAINT chat_connections_platform_check CHECK ((platform = ANY (ARRAY['feishu'::text, 'wecom'::text, 'dingtalk'::text]))),
    CONSTRAINT chat_connections_receive_mode_check CHECK ((receive_mode = ANY (ARRAY['ws'::text, 'webhook'::text]))),
    CONSTRAINT chat_connections_status_check CHECK ((status = ANY (ARRAY['connected'::text, 'error'::text, 'disabled'::text])))
);
--> statement-breakpoint
CREATE UNIQUE INDEX chat_connections_platform_idx ON public.chat_connections USING btree (platform);
--> statement-breakpoint
ALTER TABLE public.chat_connections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.chat_connections FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_connections_owner_select ON public.chat_connections FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_connections_owner_insert ON public.chat_connections FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_connections_owner_update ON public.chat_connections FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_connections_owner_delete ON public.chat_connections FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.chat_connections TO xiongbao_app;
--> statement-breakpoint
CREATE TABLE public.chat_identities (
    id text NOT NULL,
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    connection_id text NOT NULL,
    user_id text NOT NULL,
    platform text NOT NULL,
    platform_user_id text NOT NULL,
    display_name text,
    last_agent_id text,
    recent_message_ids text[] DEFAULT '{}'::text[] NOT NULL,
    bound_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chat_identities_pkey PRIMARY KEY (id),
    CONSTRAINT chat_identities_connection_id_chat_connections_id_fk FOREIGN KEY (connection_id) REFERENCES public.chat_connections(id) ON DELETE CASCADE,
    CONSTRAINT chat_identities_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT chat_identities_last_agent_id_agents_id_fk FOREIGN KEY (last_agent_id) REFERENCES public.agents(id) ON DELETE SET NULL,
    CONSTRAINT chat_identities_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text]))),
    CONSTRAINT chat_identities_platform_check CHECK ((platform = ANY (ARRAY['feishu'::text, 'wecom'::text, 'dingtalk'::text])))
);
--> statement-breakpoint
CREATE UNIQUE INDEX chat_identities_conn_platform_user_idx ON public.chat_identities USING btree (connection_id, platform_user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX chat_identities_conn_user_idx ON public.chat_identities USING btree (connection_id, user_id);
--> statement-breakpoint
ALTER TABLE public.chat_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.chat_identities FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_identities_owner_select ON public.chat_identities FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_identities_owner_insert ON public.chat_identities FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_identities_owner_update ON public.chat_identities FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_identities_owner_delete ON public.chat_identities FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.chat_identities TO xiongbao_app;
--> statement-breakpoint
CREATE TABLE public.chat_link_codes (
    code text NOT NULL,
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    connection_id text NOT NULL,
    user_id text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chat_link_codes_pkey PRIMARY KEY (code),
    CONSTRAINT chat_link_codes_connection_id_chat_connections_id_fk FOREIGN KEY (connection_id) REFERENCES public.chat_connections(id) ON DELETE CASCADE,
    CONSTRAINT chat_link_codes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE,
    CONSTRAINT chat_link_codes_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text])))
);
--> statement-breakpoint
CREATE INDEX chat_link_codes_user_idx ON public.chat_link_codes USING btree (user_id, created_at);
--> statement-breakpoint
ALTER TABLE public.chat_link_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.chat_link_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_link_codes_owner_select ON public.chat_link_codes FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_link_codes_owner_insert ON public.chat_link_codes FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_link_codes_owner_update ON public.chat_link_codes FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY chat_link_codes_owner_delete ON public.chat_link_codes FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.chat_link_codes TO xiongbao_app;
