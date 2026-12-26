import { sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { avatarAgentId, STAFFING_DEFAULT_BY } from "../tenant/provisioning";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * 开通、登录和随手翻看时程序自己写的表，不能一有行就算用过。其余的表一律算：漏列一张只会多拒绝一次绑定，
 * 不会丢下谁的内容。
 */
const AUTOMATIC = [
  "audit_events",
  "legal_acceptances",
  "sessions",
  "xiongbao_account_links",
];

/** 个人设置里程序自己记的：新手引导、填没填过名字、关没关提示条，还有浏览器报的时区。 */
const OWN_PREFERENCES = sql`preferences - '{starterTourChannelId,profileNameSet,selfHostBannerDismissed}'::text[]
  #- '{workHours,timeZone}'`;

/**
 * 程序写了、人又能改的表：和开通时写的不一样才算。开通时 `created_at` 和 `updated_at` 是同一刻。
 *
 * 套餐跟着会员档位走的部署（`XIONGBAO_ACCOUNT_PLANS`），新工作区的套餐是登录时按会员换的，管理员手动换的也会被
 * 盖掉，说明不了用没用过，不看。
 */
const changedSinceProvisioned = (
  userId: string,
  plansFollowMembership: boolean,
) => {
  const avatar = avatarAgentId(userId);
  return {
    users: sql`id = ${userId}
      and (image is not null or ${OWN_PREFERENCES} not in ('{}', '{"workHours":{}}'))`,
    agents: sql`tenant_id = ${userId} and (id <> ${avatar} or updated_at <> created_at)`,
    agent_profiles: sql`(tenant_id = ${userId} or owner_user_id = ${userId})
      and (agent_id <> ${avatar} or tenant_id <> ${userId}
        or updated_at <> created_at or configured_at is not null)`,
    plugin_grants: sql`tenant_id = ${userId} and granted_by <> ${STAFFING_DEFAULT_BY}`,
    subscriptions: plansFollowMembership
      ? sql`false`
      : sql`tenant_id = ${userId} and plan_id <> 'free'`,
    user_roles: sql`user_id = ${userId} and role <> 'user'`,
  };
};

/**
 * 这个人自己的工作区里有没有东西。在他自己的帧里问：有些表连 `platform` 也读不到。
 *
 * 表从数据库的目录里找，不是写死的名单：带 `tenant_id` 的、外键指着用户的，和按名字记着主人的，以后加的
 * 新表也会算进来。
 */
export async function workspaceUsed(
  transaction: Transaction,
  userId: string,
  options: { plansFollowMembership?: boolean } = {},
): Promise<boolean> {
  const listed = (await transaction.execute(sql`
    select c.relname as "table", a.attname as "column"
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace
      and c.relkind in ('r', 'p') and not c.relispartition
      and (a.attname in ('tenant_id', 'user_id', 'owner_user_id', 'created_by')
        or exists (
          select 1 from pg_constraint f
          where f.contype = 'f' and f.conrelid = c.oid
            and f.confrelid = 'public.users'::regclass and a.attnum = any(f.conkey)))
      and format_type(a.atttypid, null) in ('text', 'character varying')
    order by 1, 2`)) as unknown as { table: string; column: string }[];
  const conditions = new Map(
    Object.entries(
      changedSinceProvisioned(userId, options.plansFollowMembership === true),
    ),
  );
  const special = new Set(conditions.keys());
  for (const { table, column } of listed) {
    if (AUTOMATIC.includes(table) || special.has(table)) continue;
    const mine = sql`${sql.identifier(column)} = ${userId}`;
    const before = conditions.get(table);
    conditions.set(table, before ? sql`${before} or ${mine}` : mine);
  }
  const questions = [...conditions].map(
    ([table, condition]) =>
      sql`exists (select 1 from ${sql.identifier(table)} where ${condition})`,
  );
  const [answer] = (await transaction.execute(
    sql`select (${sql.join(questions, sql` or `)}) as used`,
  )) as unknown as { used: boolean }[];
  return answer?.used !== false;
}
