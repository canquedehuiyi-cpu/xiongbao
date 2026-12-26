import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { users } from "./core";
import { tenantId } from "./tenant";

/* 主人自己的帧，和平台的帧。 */
const tenantScope = sql`tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.tenant_id', true) = 'platform'`;

const tenantPolicies = () => [
  pgPolicy("tenant_isolation", {
    as: "permissive",
    for: "select",
    to: "public",
    using: tenantScope,
  }),
  pgPolicy("tenant_isolation_insert", {
    as: "permissive",
    for: "insert",
    to: "public",
    withCheck: tenantScope,
  }),
  pgPolicy("tenant_isolation_update", {
    as: "permissive",
    for: "update",
    to: "public",
    using: tenantScope,
    withCheck: tenantScope,
  }),
  pgPolicy("tenant_isolation_delete", {
    as: "permissive",
    for: "delete",
    to: "public",
    using: tenantScope,
  }),
];

/** 熊宝账号对应本站哪个用户（0014）。只按账号 id 认人，从不按邮箱合并。 */
export const xiongbaoAccountLinks = pgTable(
  "xiongbao_account_links",
  {
    tenantId: tenantId(),
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 熊宝 AIGC 里的用户 id。 */
    accountId: text("account_id").notNull(),
    userName: text("user_name").notNull(),
    /** 上次核对时账号服务说它停用了。 */
    disabled: boolean("disabled").notNull().default(false),
    /** 会员到期时间；只在按会员档位换套餐时用。 */
    planExpiresAt: timestamp("plan_expires_at", { withTimezone: true }),
    /** 上次向账号服务核对成功的时间。 */
    checkedAt: timestamp("checked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("xiongbao_account_links_account_unique").on(table.accountId),
    index("xiongbao_account_links_checked_idx").on(table.checkedAt),
    check("xiongbao_account_links_owner", sql`${table.userId} = tenant_id`),
    ...tenantPolicies(),
  ],
).enableRLS();

export type PhoneTaskKind = "research" | "document";
export type PhoneTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";
export type PhoneTaskSource = { title: string; url: string };

/** 熊宝手机端派来的任务（0014）。清空之后留一行空壳，同一编号不会再开工。 */
export const phoneTasks = pgTable(
  "phone_tasks",
  {
    id: text("id").primaryKey(),
    tenantId: tenantId(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 手机给这次请求的编号，重试时不变。 */
    requestId: text("request_id").notNull(),
    inputHash: text("input_hash").notNull(),
    kind: text("kind").$type<PhoneTaskKind>().notNull(),
    request: text("request").notNull(),
    status: text("status").$type<PhoneTaskStatus>().notNull().default("queued"),
    title: text("title"),
    result: text("result"),
    sources: jsonb("sources").$type<PhoneTaskSource[]>().notNull().default([]),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    purgedAt: timestamp("purged_at", { withTimezone: true }),
  },
  (table) => [
    unique("phone_tasks_request_unique").on(table.tenantId, table.requestId),
    index("phone_tasks_owner_created_idx").on(table.tenantId, table.createdAt),
    index("phone_tasks_active_idx")
      .on(table.updatedAt)
      .where(sql`${table.status} in ('queued', 'running')`),
    index("phone_tasks_kept_idx")
      .on(table.createdAt)
      .where(sql`${table.purgedAt} is null`),
    check("phone_tasks_owner", sql`${table.ownerUserId} = tenant_id`),
    check("phone_tasks_kind", sql`${table.kind} in ('research', 'document')`),
    check(
      "phone_tasks_status",
      sql`${table.status} in ('queued', 'running', 'succeeded', 'failed', 'cancelled')`,
    ),
    ...tenantPolicies(),
  ],
).enableRLS();
