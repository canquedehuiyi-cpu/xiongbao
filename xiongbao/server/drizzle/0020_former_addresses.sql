/*
 * 谁以前用过哪个邮箱（0020；0019 留给关闭公开注册，0021 留给目录认不出的人）：一张新表。
 *
 * 次序：0019 要和这一条一起发布，或者先发布。它的时间戳比这一条早，先跑过这一条的数据库会拒绝再跑它；发版检查
 * （`scripts/ci/release-tag.mjs`）看到编号缺一个就停下。
 *
 * 停用名单按邮箱记。公司目录给一个人改了邮箱，停用跟着他走，旧邮箱就空出来；别家登录往往还认这个旧邮箱是他的，他凭
 * 它又能开一个新账号，旧邮箱写在 INITIAL_ADMIN_EMAILS 里的还直接是管理员。所以记下来，开新账号以前先查
 * （`src/auth/former-addresses.ts`）。
 *
 * - `former_addresses`：一个人以前用过的一个邮箱，一行。
 *   - `email`：去空格、小写（`former_addresses_email_normal`）。
 *   - `had_at`：最早知道他用着它的时刻：头一次改走的那一刻，或操作记录里最早的一条。先后几个人用过的，凭它看谁在先。
 *   - `user_id`：谁用过，现在又用着它的也在内；同一个邮箱先后几个人用过，就有几行。账号删除时随外键一起删。
 * - 由触发器写（`xiongbao_users_keep_former_address`），不靠程序：不管谁、从哪里改的邮箱都记得到，退回旧程序期间改的也
 *   记得到。
 * - 部署级身份数据，与 `users`、`sessions`、`revoked_access` 一样没有租户列、不开行级安全。应用只能读；先 REVOKE 再
 *   GRANT：0000 的默认权限会把新表的四种权限都给 `xiongbao_app`。
 * - 已有数据：迁移以前就改过的，只补操作记录里写明的：登录、目录新建和停用、管理员移除和改角色时，记下的是这个人当时的
 *   邮箱。操作记录过了保留天数被清掉的，和用旧邮箱时一条都没有的，补不回来，也不猜。一个人现在的邮箱只在别人也用过时
 *   才补：借出去又拿回来的，要有他自己的一行才知道他在先，否则 INITIAL_ADMIN_EMAILS 上的第一位管理员升级后不算名单上的人。
 *
 * 回滚：
 *   DROP TRIGGER "xiongbao_users_keep_former_address" ON "public"."users";
 *   DROP FUNCTION "public"."xiongbao_users_keep_former_address"();
 *   DROP TABLE "public"."former_addresses";
 */
CREATE TABLE public.former_addresses (
    email text NOT NULL,
    user_id text NOT NULL,
    had_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT former_addresses_pkey PRIMARY KEY (email, user_id),
    CONSTRAINT former_addresses_email_normal CHECK (((email = lower(btrim(email))) AND (email <> ''::text))),
    CONSTRAINT former_addresses_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX former_addresses_user_idx ON public.former_addresses USING btree (user_id);
--> statement-breakpoint
REVOKE ALL ON TABLE public.former_addresses FROM xiongbao_app;
--> statement-breakpoint
GRANT SELECT ON TABLE public.former_addresses TO xiongbao_app;
--> statement-breakpoint
-- SECURITY DEFINER：应用角色改得了 users，写不了这张表。
CREATE FUNCTION public.xiongbao_users_keep_former_address() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  INSERT INTO public.former_addresses (email, user_id)
  VALUES (lower(btrim(OLD.email)), NEW.id)
  ON CONFLICT (email, user_id) DO NOTHING;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.xiongbao_users_keep_former_address() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER xiongbao_users_keep_former_address AFTER UPDATE OF email ON public.users FOR EACH ROW WHEN (((lower(btrim(OLD.email)) IS DISTINCT FROM lower(btrim(NEW.email))) AND (btrim(OLD.email) <> ''::text))) EXECUTE FUNCTION public.xiongbao_users_keep_former_address();
--> statement-breakpoint
SELECT set_config('app.tenant_id', 'platform', true);
--> statement-breakpoint
INSERT INTO public.former_addresses (email, user_id, had_at)
SELECT email, user_id, had_at
  FROM (
    SELECT email, user_id, now_at, min(said_at) AS had_at, count(*) OVER (PARTITION BY email) AS holders
      FROM (
        SELECT lower(btrim(e.payload ->> 'email')) AS email, u.id AS user_id,
               lower(btrim(u.email)) AS now_at, e.created_at AS said_at
          FROM public.audit_events e
          JOIN public.users u ON u.id = e.target_id
         WHERE e.target_type = 'person'
           AND e.event_type IN (
             'session.signed_in', 'person.provisioned', 'person.deprovisioned', 'person.reprovisioned',
             'person.access_revoked', 'person.access_restored', 'person.role_changed', 'person.admin_by_configuration'
           )
           AND btrim(e.payload ->> 'email') <> ''
      ) said
     GROUP BY email, user_id, now_at
  ) held
 WHERE email <> now_at OR holders > 1
ON CONFLICT (email, user_id) DO NOTHING;
