/*
 * 目录认不出的人（0021；0019、0020 留给另外两组改动）：一张新表。
 *
 * 次序：0019、0020 要先于这一条发布，或者和它一起发布。它们的时间戳比这一条早，先跑过这一条的数据库会拒绝再跑它们；
 * 真要让这一条先走，就把它们的编号和时间戳改到这一条后面。
 *
 * - `directory_claims`：公司目录（SCIM）要添加、但邮箱上已经有账号，又没有登录记录能证明是同一个人的，一人一行，
 *   等管理员逐个核实。
 *   - `(connection_id, external_id)` 唯一：认的是目录里的编号，从不按邮箱认人；编号里有 `@` 的不算编号。
 *   - `user_id`：目录来问时，那个邮箱上的账号。`email`、`user_name`、`display_name`、`active`、`details`
 *     （职位、部门、工号）：目录最近一次发来的资料，`first_asked_at`、`last_asked_at` 是头一次和最近一次来问的时间。
 *   - `decision`：管理员的结论，`same`（同一个人）或 `different`（不是）；`decided_by`（谁，不设外键，与
 *     `revoked_access.revoked_by` 一样）、`decided_at`、`basis`（怎么核实的）、`note`（核实的经过）要有就都有。
 *   - `decided_about`：结论说的是哪个账号、哪份资料（SHA-256）。之后目录发来的变了，结论就不再算数，要重新核实。
 *   - `entry_id`：目录要给自己已有的条目（`scim_users.id`）换成这个编号时，是哪个条目；要新添一个人时为空。
 *   - `not_theirs`：管理员说过「不是这个人的」账号。`user_id` 会跟着目录发来的邮箱换，这里不换：只有对同一个账号
 *     撤回，或改答「是同一个人」，才去掉。
 *   - `acting_since`：目录凭「是同一个人」来接管的时刻。接管要几十毫秒，这时撤回会落空，所以一分钟内不能改结论。
 * - `revoked_access.directory_id`：目录停用一个人时，记下他在目录里的编号。目录以后说「在职」的如果是另一个编号，就不是
 *   解除停用，要等管理员核实。目录自己停用、现在还有编号的，这里补上；别的留空，照以前的办法处理。
 * - 部署级身份数据，没有租户列。开启并强制行级安全：登录与目录那条路（`platform`）可以记；管理员在自己的帧里、
 *   持有管理员权限（`app.capability`）并且此刻仍是管理员时，可以看、可以改。别人一行都看不见。
 * - 先 REVOKE 再 GRANT：0000 的默认权限会把新表的四种权限都给 `xiongbao_app`。不授予 DELETE：账号删除时随外键一起删。
 * - 已有数据：只补上面说的 `directory_id`。
 *
 * 回滚：
 *   DROP TABLE public.directory_claims;
 *   ALTER TABLE public.revoked_access DROP COLUMN directory_id;
 */
CREATE TABLE public.directory_claims (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connection_id text NOT NULL,
    external_id text NOT NULL,
    user_id text NOT NULL,
    email text NOT NULL,
    user_name text NOT NULL,
    display_name text NOT NULL,
    active boolean NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    entry_id text,
    first_asked_at timestamp with time zone DEFAULT now() NOT NULL,
    last_asked_at timestamp with time zone DEFAULT now() NOT NULL,
    decision text,
    decided_by text,
    decided_at timestamp with time zone,
    decided_about text,
    basis text,
    note text,
    not_theirs text[] DEFAULT '{}'::text[] NOT NULL,
    acting_since timestamp with time zone,
    CONSTRAINT directory_claims_pkey PRIMARY KEY (id),
    CONSTRAINT directory_claims_person_unique UNIQUE (connection_id, external_id),
    CONSTRAINT directory_claims_external_id_check CHECK (((btrim(external_id) <> ''::text) AND (POSITION(('@'::text) IN (external_id)) = 0))),
    CONSTRAINT directory_claims_decision_check CHECK ((decision = ANY (ARRAY['same'::text, 'different'::text]))),
    CONSTRAINT directory_claims_basis_check CHECK ((basis = ANY (ARRAY['in_person'::text, 'hr_record'::text, 'known_contact'::text]))),
    CONSTRAINT directory_claims_decided_whole CHECK ((num_nonnulls(decision, decided_by, decided_at, decided_about, basis, note) = ANY (ARRAY[0, 6]))),
    CONSTRAINT directory_claims_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX directory_claims_user_idx ON public.directory_claims USING btree (user_id);
--> statement-breakpoint
ALTER TABLE public.directory_claims ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE ONLY public.directory_claims FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY directory_claims_select ON public.directory_claims FOR SELECT USING (((current_setting('app.tenant_id'::text, true) = 'platform'::text) OR ((current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role)))))));
--> statement-breakpoint
CREATE POLICY directory_claims_insert ON public.directory_claims FOR INSERT WITH CHECK ((current_setting('app.tenant_id'::text, true) = 'platform'::text));
--> statement-breakpoint
CREATE POLICY directory_claims_update ON public.directory_claims FOR UPDATE USING (((current_setting('app.tenant_id'::text, true) = 'platform'::text) OR ((current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role))))))) WITH CHECK (((current_setting('app.tenant_id'::text, true) = 'platform'::text) OR ((current_setting('app.capability'::text, true) = 'admin'::text) AND (EXISTS ( SELECT 1
   FROM public.user_roles r
  WHERE ((r.user_id = current_setting('app.tenant_id'::text, true)) AND (r.role = 'admin'::public.role)))))));
--> statement-breakpoint
REVOKE ALL ON TABLE public.directory_claims FROM xiongbao_app;
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON TABLE public.directory_claims TO xiongbao_app;
--> statement-breakpoint
ALTER TABLE public.revoked_access ADD COLUMN directory_id text;
--> statement-breakpoint
UPDATE public.revoked_access AS r
   SET directory_id = s.external_id
  FROM public.users u
  JOIN public.scim_users s ON s.user_id = u.id AND NOT s.active
 WHERE lower(u.email) = r.email AND r.revoked_by LIKE 'scim:%' AND btrim(s.external_id) <> '' AND POSITION(('@'::text) IN (s.external_id)) = 0;
