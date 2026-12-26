/*
 * 目录认不出的人（0021；0019、0020 留给另外两组改动）：一张新表。
 *
 * - `directory_claims`：公司目录（SCIM）要添加、但邮箱上已经有账号，又没有登录记录能证明是同一个人的，一人一行，
 *   等管理员逐个核实。
 *   - `(connection_id, external_id)` 唯一：认的是目录里的编号，从不按邮箱认人；编号里有 `@` 的不算编号。
 *   - `user_id`：目录来问时，那个邮箱上的账号。`email`、`user_name`、`display_name`、`active`、`details`
 *     （职位、部门、工号）：目录最近一次发来的资料，`first_asked_at`、`last_asked_at` 是头一次和最近一次来问的时间。
 *   - `decision`：管理员的结论，`same`（同一个人）或 `different`（不是）；`decided_by`（谁，不设外键，与
 *     `revoked_access.revoked_by` 一样）、`decided_at`、`basis`（怎么核实的）、`note`（核实的经过）要有就都有。
 *   - `decided_about`：结论说的是哪个账号、哪份资料（SHA-256）。之后目录发来的变了，结论就不再算数，要重新核实。
 * - 部署级身份数据，没有租户列。开启并强制行级安全：登录与目录那条路（`platform`）可以记；管理员在自己的帧里、
 *   持有管理员权限（`app.capability`）并且此刻仍是管理员时，可以看、可以改。别人一行都看不见。
 * - 先 REVOKE 再 GRANT：0000 的默认权限会把新表的四种权限都给 `xiongbao_app`。不授予 DELETE：账号删除时随外键一起删。
 * - 已有数据：不动。
 *
 * 回滚：
 *   DROP TABLE public.directory_claims;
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
    first_asked_at timestamp with time zone DEFAULT now() NOT NULL,
    last_asked_at timestamp with time zone DEFAULT now() NOT NULL,
    decision text,
    decided_by text,
    decided_at timestamp with time zone,
    decided_about text,
    basis text,
    note text,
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
