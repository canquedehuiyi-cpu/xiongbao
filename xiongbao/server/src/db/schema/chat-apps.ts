import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents, credentials, users } from "./core";
import { tenantId } from "./tenant";

/**
 * 企业自建聊天应用通道表（迁移 0007，路线图 T-11 / T-12）：
 * - `chat_connections`：部署级应用连接（飞书 / 企业微信 / 钉钉），每个平台一条，仅在 `platform` 帧读写；
 *   应用密钥以 `kind = 'chat_app'` 加密保存在 `credentials` 表，这里仅存引用。
 * - `chat_identities`：人级身份绑定（一个聊天账号绑一个熊宝用户）与最近对话员工记忆、持久消息去重窗口。
 * - `chat_link_codes`：短期一次性绑定码（10 分钟有效），用户在聊天里发 `绑定 <code>` 或 `link <code>` 完成本人认领。
 */

export type ChatAppPlatform = "feishu" | "wecom" | "dingtalk";
export type ChatReceiveMode = "ws" | "webhook";
export type ChatConnectionStatus = "connected" | "error" | "disabled";

const ownerOrPlatform = sql`tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.tenant_id', true) = 'platform'`;

export const chatConnections = pgTable(
  "chat_connections",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull().default("platform"),
    platform: text("platform").$type<ChatAppPlatform>().notNull(),
    appId: text("app_id").notNull(),
    appName: text("app_name"),
    credentialId: uuid("credential_id").references(() => credentials.id, {
      onDelete: "set null",
    }),
    receiveMode: text("receive_mode")
      .$type<ChatReceiveMode>()
      .notNull()
      .default("ws"),
    status: text("status")
      .$type<ChatConnectionStatus>()
      .notNull()
      .default("connected"),
    lastError: text("last_error"),
    lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_connections_platform_idx").on(table.platform),
    check("chat_connections_scope", sql`${table.tenantId} = 'platform'`),
    check(
      "chat_connections_platform_check",
      sql`${table.platform} IN ('feishu', 'wecom', 'dingtalk')`,
    ),
    check(
      "chat_connections_receive_mode_check",
      sql`${table.receiveMode} IN ('ws', 'webhook')`,
    ),
    check(
      "chat_connections_status_check",
      sql`${table.status} IN ('connected', 'error', 'disabled')`,
    ),
    pgPolicy("chat_connections_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("chat_connections_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_connections_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_connections_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();

export const chatIdentities = pgTable(
  "chat_identities",
  {
    id: text("id").primaryKey(),
    tenantId: tenantId(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => chatConnections.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: text("platform").$type<ChatAppPlatform>().notNull(),
    platformUserId: text("platform_user_id").notNull(),
    displayName: text("display_name"),
    lastAgentId: text("last_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    recentMessageIds: text("recent_message_ids").array().notNull().default([]),
    boundAt: timestamp("bound_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_identities_conn_platform_user_idx").on(
      table.connectionId,
      table.platformUserId,
    ),
    uniqueIndex("chat_identities_conn_user_idx").on(
      table.connectionId,
      table.userId,
    ),
    check(
      "chat_identities_owner",
      sql`${table.tenantId} NOT IN ('system', 'platform', 'team')`,
    ),
    check(
      "chat_identities_platform_check",
      sql`${table.platform} IN ('feishu', 'wecom', 'dingtalk')`,
    ),
    pgPolicy("chat_identities_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("chat_identities_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_identities_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_identities_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();

export const chatLinkCodes = pgTable(
  "chat_link_codes",
  {
    code: text("code").primaryKey(),
    tenantId: tenantId(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => chatConnections.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("chat_link_codes_user_idx").on(table.userId, table.createdAt),
    check(
      "chat_link_codes_owner",
      sql`${table.tenantId} NOT IN ('system', 'platform', 'team')`,
    ),
    pgPolicy("chat_link_codes_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("chat_link_codes_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_link_codes_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("chat_link_codes_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();

export type ChatConnection = typeof chatConnections.$inferSelect;
export type ChatIdentity = typeof chatIdentities.$inferSelect;
export type ChatLinkCode = typeof chatLinkCodes.$inferSelect;
