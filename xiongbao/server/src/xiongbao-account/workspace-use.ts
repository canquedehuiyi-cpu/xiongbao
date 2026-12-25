import { sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { avatarAgentId } from "../tenant/provisioning";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * 开通、登录和随手翻看时程序自己写的表，有行也不算用过。其余的表一律算：漏列一张只会多拒绝一次绑定，
 * 不会丢下谁的内容。小管家那两张表另外看，见 {@link workspaceUsed}。
 */
const AUTOMATIC = [
  "audit_events",
  "plugin_grants",
  "sessions",
  "subscriptions",
  "user_roles",
  "xiongbao_account_links",
];
const AVATAR = ["agents", "agent_profiles"];

/**
 * 这个人自己的工作区里有没有东西。在他自己的帧里问：有些表连 `platform` 也读不到。
 *
 * 表从数据库的目录里找，不是写死的名单：带 `tenant_id` 的、外键指着用户的，和按名字记着主人的，以后加的
 * 新表也会算进来。
 */
export async function workspaceUsed(
  transaction: Transaction,
  userId: string,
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
  const columns = new Map<string, string[]>();
  for (const { table, column } of listed)
    if (!AUTOMATIC.includes(table) && !AVATAR.includes(table))
      columns.set(table, [...(columns.get(table) ?? []), column]);

  const avatar = avatarAgentId(userId);
  const questions = [
    sql`exists (select 1 from agents where tenant_id = ${userId} and id <> ${avatar})`,
    sql`exists (select 1 from agent_profiles where (tenant_id = ${userId} or owner_user_id = ${userId})
      and (agent_id <> ${avatar} or configured_at is not null))`,
    ...[...columns].map(
      ([table, names]) =>
        sql`exists (select 1 from ${sql.identifier(table)} where ${sql.join(
          names.map((name) => sql`${sql.identifier(name)} = ${userId}`),
          sql` or `,
        )})`,
    ),
  ];
  const [answer] = (await transaction.execute(
    sql`select (${sql.join(questions, sql` or `)}) as used`,
  )) as unknown as { used: boolean }[];
  return answer?.used !== false;
}
