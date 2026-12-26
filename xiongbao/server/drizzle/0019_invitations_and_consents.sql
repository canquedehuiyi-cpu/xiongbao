/*
 * 关闭公开注册与协议留痕（0019；0014 到 0018 留给熊宝账号那一组改动）：两张表。
 *
 * - `signup_invitations`：管理员发出的注册邀请，一行一份。
 *   - `email`：发给谁，去空格、小写（`signup_invitations_email_normal`）；发给熊宝账号的，是它编号对应的专用
 *     地址，`invitee_name` 记着邀请时账号的名字；`role`：注册后是普通成员还是
 *     管理员（`signup_invitations_role_check`），管理员邀请只由服务器命令行发出。
 *   - `token_hash`：链接里随机码的 SHA-256，不存原文；`expires_at`：过期时间。
 *   - `invited_by`：谁发的（人的编号，或 `server-shell`），与 `revoked_access.revoked_by` 一样不设外键。
 *   - `accepted_at`、`accepted_user_id`：谁在什么时候用它注册；`revoked_at`：什么时候撤回。
 *     用过的不能撤回，撤回的不能再用（`signup_invitations_settled_once`）。
 *   - `signup_invitations_one_open`：一个邮箱同时最多一份还没用、没撤回的邀请。
 *   - 发邀请的人被停用、移除、注销（`revoked_access` 多一行）或不再是管理员（`user_roles` 少一行 `admin`），他
 *     还没用掉的邀请当场撤回（`xiongbao_invitations_leave_with_inviter`）；以后恢复了，也要重新邀请。
 *   - 部署级身份数据，与 `users`、`sessions`、`revoked_access` 一样没有租户列、不开行级安全；只有登录流程
 *     和管理员接口读写。不授予 DELETE：邀请只标记，不删除。
 * - `legal_acceptances`：谁在什么时候同意了哪一版用户协议和隐私政策。
 *   - `content_digest`：当时两份文本的 SHA-256，证明同意的是哪份内容。还算不算数在读的时候判断：版本、正文都和现在的
 *     一样，手机端报来的还要求那个熊宝账号仍是他的。不算数的留着不动，重新同意另写一行，所以一人可以有几行。
 *   - `accepted_via`：在网页（`web`）、数字员工的手机应用（`app`），还是在熊宝手机端（`phone`，由它的服务端报来）同意的（`legal_acceptances_via_check`）。
 *   - `reported_account_id`、`reported_request_id`、`reported_at`：熊宝手机的服务端报来的，替哪个熊宝账号、它日志里的
 *     请求编号、它那边的时间，用来和它的日志核对，证明不了是本人点的。手机端报来的三样都要有，别处同意的都没有
 *     （`legal_acceptances_reported_check`）。什么时候同意的以 `accepted_at` 为准。
 *   - 开启并强制行级安全，四条策略都只认本人与 `platform`；不授予 UPDATE、DELETE，写下就不改。
 * - 已有数据：不动。已有的人不需要邀请，照常登录。
 * - 先 REVOKE 再 GRANT：0000 的默认权限会把新表的四种权限都给 `xiongbao_app`。
 *
 * 回滚：
 *   DROP TRIGGER "xiongbao_invitations_leave_with_inviter" ON "public"."revoked_access";
 *   DROP TRIGGER "xiongbao_invitations_leave_with_inviter" ON "public"."user_roles";
 *   DROP FUNCTION "public"."xiongbao_invitations_leave_with_inviter"();
 *   DROP TABLE "public"."legal_acceptances";
 *   DROP TABLE "public"."signup_invitations";
 */
CREATE TABLE public.signup_invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    invitee_name text,
    role text DEFAULT 'user'::text NOT NULL,
    token_hash text NOT NULL,
    invited_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    accepted_at timestamp with time zone,
    accepted_user_id text,
    revoked_at timestamp with time zone,
    CONSTRAINT signup_invitations_pkey PRIMARY KEY (id),
    CONSTRAINT signup_invitations_token_hash_key UNIQUE (token_hash),
    CONSTRAINT signup_invitations_email_normal CHECK (((email = lower(btrim(email))) AND (email <> ''::text))),
    CONSTRAINT signup_invitations_role_check CHECK ((role = ANY (ARRAY['user'::text, 'admin'::text]))),
    CONSTRAINT signup_invitations_settled_once CHECK (((accepted_at IS NULL) OR (revoked_at IS NULL)))
);
--> statement-breakpoint
CREATE UNIQUE INDEX signup_invitations_one_open ON public.signup_invitations USING btree (email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));
--> statement-breakpoint
REVOKE ALL ON TABLE public.signup_invitations FROM xiongbao_app;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON TABLE public.signup_invitations TO xiongbao_app;
--> statement-breakpoint
-- SECURITY DEFINER：改 user_roles 的是 xiongbao_role_writer，它碰不到邀请表。
CREATE FUNCTION public.xiongbao_invitations_leave_with_inviter() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
DECLARE
  gone text[];
BEGIN
  IF TG_TABLE_NAME = 'user_roles' THEN
    gone := ARRAY[OLD.user_id];
  ELSE
    SELECT array_agg(id) INTO gone FROM public.users WHERE lower(email) = NEW.email;
  END IF;
  UPDATE public.signup_invitations
     SET revoked_at = now()
   WHERE accepted_at IS NULL AND revoked_at IS NULL AND invited_by = ANY (gone);
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.xiongbao_invitations_leave_with_inviter() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER xiongbao_invitations_leave_with_inviter AFTER INSERT ON public.revoked_access FOR EACH ROW EXECUTE FUNCTION public.xiongbao_invitations_leave_with_inviter();
--> statement-breakpoint
CREATE TRIGGER xiongbao_invitations_leave_with_inviter AFTER DELETE ON public.user_roles FOR EACH ROW WHEN (OLD.role = 'admin'::public.role) EXECUTE FUNCTION public.xiongbao_invitations_leave_with_inviter();
--> statement-breakpoint
CREATE TABLE public.legal_acceptances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    version text NOT NULL,
    content_digest text NOT NULL,
    accepted_via text DEFAULT 'web'::text NOT NULL,
    accepted_at timestamp with time zone DEFAULT now() NOT NULL,
    reported_account_id text,
    reported_request_id text,
    reported_at timestamp with time zone,
    CONSTRAINT legal_acceptances_pkey PRIMARY KEY (id),
    CONSTRAINT legal_acceptances_via_check CHECK ((accepted_via = ANY (ARRAY['web'::text, 'app'::text, 'phone'::text]))),
    CONSTRAINT legal_acceptances_reported_check CHECK ((num_nonnulls(reported_account_id, reported_request_id, reported_at) =
CASE
    WHEN (accepted_via = 'phone'::text) THEN 3
    ELSE 0
END)),
    CONSTRAINT legal_acceptances_owner CHECK ((tenant_id <> ALL (ARRAY['system'::text, 'platform'::text, 'team'::text])))
);
--> statement-breakpoint
CREATE INDEX legal_acceptances_owner_idx ON public.legal_acceptances USING btree (tenant_id, accepted_at);
--> statement-breakpoint
ALTER TABLE public.legal_acceptances ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.legal_acceptances FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY legal_acceptances_owner_select ON public.legal_acceptances FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY legal_acceptances_owner_insert ON public.legal_acceptances FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY legal_acceptances_owner_update ON public.legal_acceptances FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
CREATE POLICY legal_acceptances_owner_delete ON public.legal_acceptances FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) OR (current_setting('app.tenant_id'::text, true) = 'platform'::text)));
--> statement-breakpoint
REVOKE ALL ON TABLE public.legal_acceptances FROM xiongbao_app;
--> statement-breakpoint
GRANT SELECT,INSERT ON TABLE public.legal_acceptances TO xiongbao_app;
