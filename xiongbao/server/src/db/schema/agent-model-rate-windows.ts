import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { tenantId } from "./tenant";

const ownerOrPlatform = sql`tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.tenant_id', true) = 'platform'`;

/**
 * 跨副本模型代理原子频控预留表（迁移 0009，路线图 T-15）：
 * 在转发上游模型前，以单条原子 UPSERT 预占 `(tenant_id, agent_id, window_minute)` 配额，
 * 避免多副本并发流式请求绕过每分钟上限。
 */
export const agentModelRateWindows = pgTable(
  "agent_model_rate_windows",
  {
    tenantId: tenantId(),
    agentId: text("agent_id").notNull(),
    windowMinute: bigint("window_minute", { mode: "number" }).notNull(),
    callCount: integer("call_count").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "agent_model_rate_windows_pkey",
      columns: [table.tenantId, table.agentId, table.windowMinute],
    }),
    index("agent_model_rate_windows_prune_idx").on(
      table.tenantId,
      table.windowMinute,
    ),
    check(
      "agent_model_rate_windows_owner",
      sql`"agent_model_rate_windows"."tenant_id" NOT IN ('system', 'platform', 'team')`,
    ),
    check(
      "agent_model_rate_windows_agent_nonempty",
      sql`length(btrim("agent_model_rate_windows"."agent_id")) > 0`,
    ),
    check(
      "agent_model_rate_windows_window_nonneg",
      sql`"agent_model_rate_windows"."window_minute" >= 0`,
    ),
    check(
      "agent_model_rate_windows_count_positive",
      sql`"agent_model_rate_windows"."call_count" >= 1`,
    ),
    pgPolicy("agent_model_rate_windows_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("agent_model_rate_windows_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("agent_model_rate_windows_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("agent_model_rate_windows_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();
