/*
 * 目录认不出的人（0021；0019、0020 留给另外两组改动）：两张新表，和两个跟着数据走的触发器。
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
 *   - 核实的管理员被停用、移除、注销（`revoked_access` 多一行），不再是管理员（`user_roles` 少一行 `admin`），或者只留
 *     熊宝账号登录时他的熊宝账号停用，他答过的「是同一个人」当场作废（`xiongbao_directory_answers_leave`）；以后
 *     恢复了，也要重新核实。
 * - `directory_stops`：公司目录停着谁，停的时候他在目录里是哪个编号（目录没给能用的编号就是空串），一人一行。目录以后说
 *   「在职」的是另一个编号，就不是解除停用，要等管理员核实。
 *   - `stopped_at`：什么时候停的。停了以后条目才换上的编号不是他的，核实页面不把它当成他以前的编号。空着的是没停过、目录就
 *     给他的条目换了编号，也要等核实：新编号的主人凭公司登录就能进这个账号。账号从来没人登录过就不记，换编号只是在改正对应关系。
 *     这种行平时留不下来：换编号的请求被拒绝，会连同这一行一起撤销；留下来的，是退回 0.2.28 期间换的。
 *   - 由触发器 `xiongbao_directory_stops` 跟着 `scim_users` 记：停用、删除时记下头一次的编号，同一个编号重新在职时
 *     去掉。写在库里，退回 0.2.28 期间目录停的人也记得下来。
 *   - 目录里还在职、这边却停着的人（管理员停的，或者从备份恢复后补回停用名单的），目录给他换编号时，记下原来的编号。
 *   - 不碰 `revoked_access`：退回的 0.2.28 用另一条连接改它，触发器要是锁着那一行，两边会一直等下去。
 * - 都是部署级身份数据，没有租户列。`directory_stops` 与 `scim_users` 一样不开行级安全；`directory_claims` 开启并强制：
 *   登录与目录那条路（`platform`）可以记；管理员在自己的帧里、持有管理员权限（`app.capability`）并且此刻仍是管理员时，
 *   可以看、可以改。别人一行都看不见。
 * - 先 REVOKE 再 GRANT：0000 的默认权限会把新表的四种权限都给 `xiongbao_app`。`directory_claims` 不授予 DELETE：账号
 *   删除时随外键一起删。
 * - 已有数据：目录现在停着的人，按现在的编号补进 `directory_stops`，不管停用名单上写的是谁停的。
 *
 * 回滚：
 *   DROP TRIGGER xiongbao_directory_stops ON public.scim_users;
 *   DROP TRIGGER xiongbao_directory_answers_leave ON public.revoked_access;
 *   DROP TRIGGER xiongbao_directory_answers_leave ON public.user_roles;
 *   DROP TRIGGER xiongbao_directory_answers_leave ON public.xiongbao_account_links;
 *   DROP FUNCTION public.xiongbao_directory_stops();
 *   DROP FUNCTION public.xiongbao_directory_answers_leave();
 *   DROP TABLE public.directory_stops;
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
-- SECURITY DEFINER：改 user_roles 的是 xiongbao_role_writer，它碰不到这张表。帧换成 platform，行级安全才放行。
-- pg_temp 写在最后：不写就排在最前面，谁都能在自己的临时表空间里放一个同名的类型，借这个函数的权限跑自己的代码。
CREATE FUNCTION public.xiongbao_directory_answers_leave() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET "app.tenant_id" TO 'platform'
    AS $$
DECLARE
  gone text[];
BEGIN
  IF TG_TABLE_NAME = 'revoked_access' THEN
    SELECT array_agg(id) INTO gone FROM public.users WHERE lower(email) = NEW.email;
  ELSIF TG_TABLE_NAME = 'user_roles' THEN
    gone := ARRAY[OLD.user_id];
  ELSIF EXISTS (SELECT 1 FROM public.enterprise_settings WHERE key = 'xiongbao_account_only') THEN
    gone := ARRAY[NEW.user_id];
  END IF;
  -- 他正在答的那一次还没提交，这里看不见：等它做完再作废。反过来，它会看到这个人已经不是管理员了（directory-claims.ts）。
  PERFORM pg_advisory_xact_lock(hashtextextended('directory-answers:' || id, 0)) FROM unnest(gone) AS id;
  UPDATE public.directory_claims SET decided_about = 'decider'
   WHERE decision = 'same' AND decided_by = ANY (gone);
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.xiongbao_directory_answers_leave() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER xiongbao_directory_answers_leave AFTER INSERT ON public.revoked_access FOR EACH ROW EXECUTE FUNCTION public.xiongbao_directory_answers_leave();
--> statement-breakpoint
CREATE TRIGGER xiongbao_directory_answers_leave AFTER DELETE ON public.user_roles FOR EACH ROW WHEN (OLD.role = 'admin'::public.role) EXECUTE FUNCTION public.xiongbao_directory_answers_leave();
--> statement-breakpoint
CREATE TRIGGER xiongbao_directory_answers_leave AFTER UPDATE OF disabled ON public.xiongbao_account_links FOR EACH ROW WHEN (NEW.disabled AND NOT OLD.disabled) EXECUTE FUNCTION public.xiongbao_directory_answers_leave();
--> statement-breakpoint
CREATE TABLE public.directory_stops (
    user_id text NOT NULL,
    external_id text NOT NULL,
    stopped_at timestamp with time zone DEFAULT now(),
    CONSTRAINT directory_stops_pkey PRIMARY KEY (user_id),
    CONSTRAINT directory_stops_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
--> statement-breakpoint
REVOKE ALL ON TABLE public.directory_stops FROM xiongbao_app;
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.directory_stops TO xiongbao_app;
--> statement-breakpoint
CREATE FUNCTION public.xiongbao_directory_stops() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    SET "app.tenant_id" TO 'platform'
    AS $$
DECLARE
  person text := coalesce(NEW.user_id, OLD.user_id);
  was text;
  is_now text;
  theirs text;
  since timestamptz := now();
BEGIN
  -- 邮箱会换人，不算编号。
  IF TG_OP <> 'INSERT' THEN
    was := CASE WHEN btrim(OLD.external_id) <> '' AND POSITION('@' IN OLD.external_id) = 0 THEN OLD.external_id ELSE '' END;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    is_now := CASE WHEN btrim(NEW.external_id) <> '' AND POSITION('@' IN NEW.external_id) = 0 THEN NEW.external_id ELSE '' END;
  END IF;
  -- 停用和换编号可以是同一次请求：停的是原来那个人，不是新换上的。
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NOT NEW.active) THEN
    theirs := was;
  ELSIF TG_OP = 'INSERT' AND NOT NEW.active THEN
    theirs := is_now;
  ELSIF TG_OP = 'UPDATE' AND was <> is_now THEN
    -- 换编号和换邮箱也可以是同一次请求：这时 users 已经是新邮箱，停用名单上还是旧的。
    IF EXISTS (SELECT 1 FROM public.users u JOIN public.revoked_access r ON r.email IN (lower(u.email), lower(OLD.primary_email)) WHERE u.id = person) THEN
      theirs := was;
    -- 没停着，账号有人用过：记下原来是谁的，时间留空。没人用过的，换编号只是在改正对应关系。
    ELSIF is_now <> '' AND (
        EXISTS (SELECT 1 FROM public.users u WHERE u.id = person AND u.last_signed_in_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM public.accounts a WHERE a.user_id = person)
        OR EXISTS (SELECT 1 FROM public.xiongbao_account_links l WHERE l.user_id = person)) THEN
      theirs := was;
      since := NULL;
    END IF;
  END IF;
  -- 头一次记的是谁，就一直是谁，直到他回来。账号整个删掉的不用再记；换过连接、另一条还在职的也不算停，除非这一条换了编号。
  IF theirs IS NOT NULL THEN
    INSERT INTO public.directory_stops AS s (user_id, external_id, stopped_at)
    SELECT u.id, theirs, since FROM public.users u
     WHERE u.id = person
       AND ((TG_OP = 'UPDATE' AND was <> is_now)
         OR NOT EXISTS (SELECT 1 FROM public.scim_users a WHERE a.user_id = u.id AND a.active AND a.id <> coalesce(NEW.id, OLD.id)))
    ON CONFLICT (user_id) DO UPDATE SET stopped_at = EXCLUDED.stopped_at WHERE s.stopped_at IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.active THEN
    DELETE FROM public.directory_stops WHERE user_id = NEW.user_id AND external_id = is_now;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER xiongbao_directory_stops AFTER INSERT OR DELETE OR UPDATE OF external_id, active ON public.scim_users FOR EACH ROW EXECUTE FUNCTION public.xiongbao_directory_stops();
--> statement-breakpoint
INSERT INTO public.directory_stops (user_id, external_id, stopped_at)
SELECT DISTINCT ON (s.user_id) s.user_id,
       CASE WHEN btrim(s.external_id) <> '' AND POSITION('@' IN s.external_id) = 0 THEN s.external_id ELSE '' END,
       s.updated_at
  FROM public.scim_users s
 WHERE NOT s.active
   AND NOT EXISTS (SELECT 1 FROM public.scim_users a WHERE a.user_id = s.user_id AND a.active)
 ORDER BY s.user_id, s.updated_at DESC;
