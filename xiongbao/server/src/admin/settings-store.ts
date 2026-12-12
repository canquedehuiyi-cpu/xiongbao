/**
 * The enterprise controls, as stored.
 *
 * Every write goes in a transaction with a `pg_notify` on {@link ENTERPRISE_TOPIC}, delivered on
 * commit, so every API server re-reads the same rows the moment one of them saves a change. Same
 * shape as the computer boundary in `computer/policy-store.ts`, and for the same reason: a switch
 * that applies on one replica out of N reads as working while it does not.
 */
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  notExists,
  sql,
} from "drizzle-orm";
import { normalizeOrgGroups } from "../auth/org-groups";
import type { Database } from "../db/client";
import {
  actionRecords,
  capabilitySettings,
  channels,
  enterpriseSettings,
  modelTokenCalls,
  modelUsage,
  networkPolicies,
  revokedAccess,
  scimGroups,
  userRoles,
  users,
} from "../db/schema";
import { currentEdition, PERSONAL_ENTERPRISE_SETTINGS } from "../edition";
import { isPersonTenant, runAsTenant } from "../tenant/context";
import type { CapabilityRow, Member } from "./capabilities";

export const ENTERPRISE_TOPIC = "enterprise_settings_changed";

export type EnterpriseSettings = {
  /** Only a registered enterprise identity provider may sign anybody in. */
  ssoRequired: boolean;
  /** Record scrubbed shell commands Bots run, kept 90 days. */
  actionRecording: boolean;
  /** Stop computers nobody has used for this many days. 0 turns it off. */
  inactiveComputerDays: number;
  modelAllowlist: { enabled: boolean; models: string[] };
  mcpAllowlist: { enabled: boolean; servers: string[] };
  /**
   * How many check-ins each Bot may run for one person in any 24 hours (Admin, Check-ins). Skipped
   * check-ins do not count; one past it is skipped as `capped` before any model call. 24 is hourly,
   * the most often a Bot checks on its own, so the default only stops Run now pressed all day.
   */
  proactiveDailyRuns: number;
  /**
   * People may pick the model a built-in Bot answers on, per conversation (Admin, Models). Off by
   * default: which model a deployment pays for is the admin's call until they hand it over. Off, the
   * picker is hidden and every run uses the configured model; picks already saved are kept for when
   * it is turned back on.
   */
  modelSelection: boolean;
};

export const DEFAULT_ENTERPRISE_SETTINGS: EnterpriseSettings = {
  ssoRequired: false,
  actionRecording: false,
  inactiveComputerDays: 30,
  modelAllowlist: { enabled: false, models: [] },
  mcpAllowlist: { enabled: false, servers: [] },
  proactiveDailyRuns: 24,
  modelSelection: false,
};

const SETTING_KEYS = {
  ssoRequired: "sso_required",
  actionRecording: "action_recording",
  inactiveComputerDays: "inactive_computer_days",
  modelAllowlist: "model_allowlist",
  mcpAllowlist: "mcp_allowlist",
  proactiveDailyRuns: "proactive_daily_runs",
  modelSelection: "model_selection",
} as const satisfies Record<keyof EnterpriseSettings, string>;

export type NetworkPolicyRow = {
  scopeKind: "organization" | "group";
  scopeId: string;
  mode: "allow_all" | "defaults_plus_allowlist" | "allowlist_only";
  rules: unknown[];
  locked: boolean;
  updatedBy: string | null;
  updatedAt: string;
};

export type ModelUsageSummary = {
  model: string;
  source: string;
  runs: number;
  refused: number;
  people: number;
  lastUsedAt: string;
};

/**
 * Settings this deployment fixes whatever is stored. Set once at startup (`fixSettings`).
 */
let fixed: Partial<EnterpriseSettings> = {};

/**
 * One person on their own machine (`XIONGBAO_SINGLE_USER`) is shown every model their credential
 * lists, so nothing stored, by an earlier team deployment or anybody, narrows it: the model
 * allowlist is off for them, as it is for the personal edition.
 */
export function fixSettings(settings: Partial<EnterpriseSettings>) {
  fixed = settings;
}

/** Stored as `{ value }` so every key is a JSON object, which the jsonb column type requires. */
function unwrap<K extends keyof EnterpriseSettings>(
  key: K,
  stored: Record<string, unknown> | undefined,
): EnterpriseSettings[K] {
  const fallback = DEFAULT_ENTERPRISE_SETTINGS[key];
  const value = stored?.value;
  if (value === undefined) return fallback;
  if (typeof fallback === "boolean")
    return (
      typeof value === "boolean" ? value : fallback
    ) as EnterpriseSettings[K];
  if (typeof fallback === "number") {
    return (
      typeof value === "number" && Number.isInteger(value) && value >= 0
        ? value
        : fallback
    ) as EnterpriseSettings[K];
  }
  const list = value as {
    enabled?: unknown;
    models?: unknown;
    servers?: unknown;
  };
  const items = (
    key === "modelAllowlist" ? list.models : list.servers
  ) as unknown;
  return {
    enabled: list.enabled === true,
    [key === "modelAllowlist" ? "models" : "servers"]: Array.isArray(items)
      ? items.filter((item): item is string => typeof item === "string")
      : [],
  } as EnterpriseSettings[K];
}

async function announce(database: Pick<Database, "execute">) {
  await database.execute(sql`select pg_notify(${ENTERPRISE_TOPIC}, '')`);
}

/** One capability switch to write. `allowed: null` removes it. */
export type CapabilitySwitch = Omit<CapabilityRow, "allowed"> & {
  allowed: boolean | null;
};

async function writeCapability(
  tx: Pick<Database, "insert" | "delete">,
  row: CapabilitySwitch,
  by: string,
) {
  const where = and(
    eq(capabilitySettings.scopeKind, row.scopeKind),
    eq(capabilitySettings.scopeId, row.scopeId),
    eq(capabilitySettings.capability, row.capability),
  );
  if (row.allowed === null) {
    await tx.delete(capabilitySettings).where(where);
    return;
  }
  await tx
    .insert(capabilitySettings)
    .values({
      scopeKind: row.scopeKind,
      scopeId: row.scopeId,
      capability: row.capability,
      allowed: row.allowed,
      updatedBy: by,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [
        capabilitySettings.scopeKind,
        capabilitySettings.scopeId,
        capabilitySettings.capability,
      ],
      set: {
        allowed: row.allowed,
        updatedBy: by,
        updatedAt: new Date(),
      },
    });
}

export function createEnterpriseStore(database: Database) {
  return {
    async settings(): Promise<EnterpriseSettings> {
      // Fixed for the personal edition: a value a team deployment left behind is not read.
      if (currentEdition() === "personal") return PERSONAL_ENTERPRISE_SETTINGS;
      const rows = await database.select().from(enterpriseSettings);
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      return {
        ...(Object.fromEntries(
          (Object.keys(SETTING_KEYS) as (keyof EnterpriseSettings)[]).map(
            (key) => [key, unwrap(key, byKey.get(SETTING_KEYS[key]))],
          ),
        ) as EnterpriseSettings),
        ...fixed,
      };
    },

    async setSetting<K extends keyof EnterpriseSettings>(
      key: K,
      value: EnterpriseSettings[K],
      by: string,
    ): Promise<void> {
      await database.transaction(async (tx) => {
        await tx
          .insert(enterpriseSettings)
          .values({
            key: SETTING_KEYS[key],
            value: { value },
            updatedBy: by,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: enterpriseSettings.key,
            set: { value: { value }, updatedBy: by, updatedAt: new Date() },
          });
        await announce(tx);
      });
    },

    async capabilityRows(): Promise<CapabilityRow[]> {
      if (currentEdition() === "personal") return [];
      return database
        .select({
          scopeKind: capabilitySettings.scopeKind,
          scopeId: capabilitySettings.scopeId,
          capability: capabilitySettings.capability,
          allowed: capabilitySettings.allowed,
        })
        .from(capabilitySettings);
    },

    /** `allowed: null` removes the row, returning that scope to whatever sits beneath it. */
    async setCapability(row: CapabilitySwitch, by: string): Promise<void> {
      await database.transaction(async (tx) => {
        await writeCapability(tx, row, by);
        await announce(tx);
      });
    },

    /**
     * Several switches in one transaction, with one NOTIFY. A change written from a description is
     * often "off for everybody, on for these groups", and half of it saved takes the permission from
     * everybody.
     */
    async setCapabilities(
      rows: readonly CapabilitySwitch[],
      by: string,
    ): Promise<void> {
      await database.transaction(async (tx) => {
        for (const row of rows) await writeCapability(tx, row, by);
        await announce(tx);
      });
    },

    /** One person as the capability rules see them. Unknown means a plain user in no group. */
    async member(userId: string): Promise<Member> {
      const roles = await database
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.userId, userId));
      const person = await database
        .select({ groups: users.groups })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return {
        role: roles.some((row) => row.role === "admin") ? "admin" : "user",
        groups: person[0]?.groups ?? [],
      };
    },

    async adminIds(): Promise<Set<string>> {
      const rows = await database
        .select({ userId: userRoles.userId })
        .from(userRoles)
        .where(eq(userRoles.role, "admin"));
      return new Set(rows.map((row) => row.userId));
    },

    /** Members of the named groups, for the in-memory snapshot. Only groups that carry a row. */
    async groupMembers(
      groups: readonly string[],
    ): Promise<Map<string, string[]>> {
      if (groups.length === 0) return new Map();
      const rows = await database
        .select({ id: users.id, groups: users.groups })
        .from(users)
        .where(
          sql`${users.groups} && ARRAY[${sql.join(
            groups.map((group) => sql`${group}`),
            sql`, `,
          )}]::text[]`,
        );
      return new Map(rows.map((row) => [row.id, row.groups]));
    },

    /** Every group this deployment knows: written onto people by SCIM, or provisioned as a group. */
    async groups(): Promise<string[]> {
      const fromPeople = await database.execute(
        sql`select distinct unnest(${users.groups}) as name from ${users} order by 1`,
      );
      const provisioned = await database
        .select({ name: scimGroups.displayName })
        .from(scimGroups);
      const names = new Set<string>();
      for (const row of fromPeople as unknown as { name: string }[]) {
        if (row.name) names.add(row.name);
      }
      for (const row of provisioned) names.add(row.name);
      return [...names].sort((a, b) => a.localeCompare(b));
    },

    async networkPolicies(): Promise<NetworkPolicyRow[]> {
      // No screen edits these in the personal edition, so a team deployment's policy is not read.
      if (currentEdition() === "personal") return [];
      const rows = await database.select().from(networkPolicies);
      return rows.map((row) => ({
        scopeKind: row.scopeKind,
        scopeId: row.scopeId,
        mode: row.mode,
        rules: Array.isArray((row.rules as { entries?: unknown }).entries)
          ? (row.rules as { entries: unknown[] }).entries
          : [],
        locked: row.locked,
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt.toISOString(),
      }));
    },

    async setNetworkPolicy(
      row: Omit<NetworkPolicyRow, "updatedBy" | "updatedAt">,
      by: string,
    ): Promise<void> {
      await database.transaction(async (tx) => {
        const values = {
          scopeKind: row.scopeKind,
          scopeId: row.scopeId,
          mode: row.mode,
          rules: { entries: row.rules },
          locked: row.scopeKind === "organization" ? row.locked : false,
          updatedBy: by,
          updatedAt: new Date(),
        };
        await tx
          .insert(networkPolicies)
          .values(values)
          .onConflictDoUpdate({
            target: [networkPolicies.scopeKind, networkPolicies.scopeId],
            set: values,
          });
        await announce(tx);
      });
    },

    async removeNetworkPolicy(
      scopeKind: NetworkPolicyRow["scopeKind"],
      scopeId: string,
    ): Promise<boolean> {
      return database.transaction(async (tx) => {
        const removed = await tx
          .delete(networkPolicies)
          .where(
            and(
              eq(networkPolicies.scopeKind, scopeKind),
              eq(networkPolicies.scopeId, scopeId),
            ),
          )
          .returning({ scopeId: networkPolicies.scopeId });
        await announce(tx);
        return removed.length > 0;
      });
    },

    async recordAction(input: {
      surface: "cloud" | "local";
      botId?: string | null;
      actorUserId?: string | null;
      toolName: string;
      command: string;
      outcome: string;
    }): Promise<void> {
      await database.insert(actionRecords).values({
        surface: input.surface,
        botId: input.botId ?? null,
        actorUserId: input.actorUserId ?? null,
        toolName: input.toolName,
        command: input.command,
        outcome: input.outcome,
      });
    },

    async actions(limit = 100) {
      const rows = await database
        .select()
        .from(actionRecords)
        .orderBy(desc(actionRecords.createdAt))
        .limit(Math.min(Math.max(limit, 1), 500));
      return rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      }));
    },

    async purgeActions(olderThan: Date): Promise<number> {
      const removed = await database
        .delete(actionRecords)
        .where(lt(actionRecords.createdAt, olderThan))
        .returning({ id: actionRecords.id });
      return removed.length;
    },

    async recordModelUsage(input: {
      userId?: string | null;
      agentId: string;
      threadId?: string | null;
      runId?: string | null;
      model: string;
      source: "configured" | "bound" | "observed" | "unknown";
      allowed: boolean;
    }): Promise<void> {
      await database.insert(modelUsage).values({
        userId: input.userId ?? null,
        agentId: input.agentId,
        threadId: input.threadId ?? null,
        runId: input.runId ?? null,
        model: input.model,
        source: input.source,
        allowed: input.allowed,
      });
    },

    async modelUsageSummary(sinceDays: number): Promise<ModelUsageSummary[]> {
      const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
      const rows = await database
        .select({
          model: modelUsage.model,
          source: modelUsage.source,
          runs: sql<number>`count(*)::int`,
          refused: sql<number>`count(*) filter (where not ${modelUsage.allowed})::int`,
          people: sql<number>`count(distinct ${modelUsage.userId})::int`,
          lastUsedAt: sql<string>`max(${modelUsage.createdAt})`,
        })
        .from(modelUsage)
        .where(gt(modelUsage.createdAt, since))
        .groupBy(modelUsage.model, modelUsage.source)
        .orderBy(sql`count(*) desc`);
      return rows.map((row) => ({
        ...row,
        lastUsedAt: new Date(row.lastUsedAt).toISOString(),
      }));
    },

    async recentModelUsage(limit = 50) {
      const rows = await database
        .select()
        .from(modelUsage)
        .orderBy(desc(modelUsage.createdAt))
        .limit(Math.min(Math.max(limit, 1), 500));
      return rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      }));
    },

    async usersById(ids: string[]) {
      if (ids.length === 0) return new Map<string, string>();
      const rows = await database
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.id, ids));
      return new Map(rows.map((row) => [row.id, row.email]));
    },

    /** 活跃成员总数（剔除已通过 SCIM 停用或管理员封禁在 `revoked_access` 中的账号，路线图 T-17）。 */
    async activeUserCount(): Promise<number> {
      const [row] = await database
        .select({ total: sql<number>`count(*)::int` })
        .from(users)
        .where(
          notExists(
            database
              .select({ one: sql`1` })
              .from(revokedAccess)
              .where(
                sql`lower(btrim(${revokedAccess.email})) = lower(btrim(${users.email}))`,
              ),
          ),
        );
      return Number(row?.total ?? 0);
    },

    /** 管理员同步/更新单个成员的部门群组（`users.groups`），并广播全副本刷新权限快照。 */
    async setMemberGroups(
      userId: string,
      groups: readonly string[],
    ): Promise<{ id: string; email: string; groups: string[] } | null> {
      const normalized = normalizeOrgGroups(groups);
      return database.transaction(async (tx) => {
        const [updated] = await tx
          .update(users)
          .set({ groups: normalized, updatedAt: new Date() })
          .where(eq(users.id, userId))
          .returning({
            id: users.id,
            email: users.email,
            groups: users.groups,
          });
        if (!updated) return null;
        await announce(tx);
        return updated;
      });
    },

    /** 管理员更新频道的允许访问部门列表（`channels.allowed_groups`）。须在 `platform` 帧内调用。 */
    async setChannelAllowedGroups(
      channelId: string,
      allowedGroups: readonly string[],
    ): Promise<{ id: string; name: string; allowedGroups: string[] } | null> {
      const normalized = normalizeOrgGroups(allowedGroups);
      const [updated] = await database
        .update(channels)
        .set({ allowedGroups: normalized })
        .where(and(eq(channels.id, channelId), isNull(channels.deletedAt)))
        .returning({
          id: channels.id,
          name: channels.name,
          allowedGroups: channels.allowedGroups,
        });
      return updated ?? null;
    },

    /**
     * 按组织部门（`users.groups`）归集近 `sinceDays` 天内的模型 Token 用量（路线图 T-17）。
     *
     * 因 `model_token_calls` 强制执行属主 RLS（`tenant_id = current_setting('app.tenant_id', true)`），
     * 按成员租户帧逐一聚合，既满足非特权 `xiongbao_app` 角色隔离约束，又同步产出不重复计数的全组织总计 `totals`。
     * 部门桶键按大小写不敏感归一化（与 RBAC 判定语义保持一致），保留确定性展示标签；
     * 与 `quota/token-usage.ts` 保持同一口径：缺失用量回执时不伪造为 `0`，而是保留 `null` 并返回
     * `reportedCalls` / `partialCalls` / `unknownUsageCalls` / `unsettledCalls` / `complete`。
     */
    async groupCostSummary(sinceDays: number): Promise<GroupCostSummary> {
      const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
      const people = await database
        .select({ id: users.id, groups: users.groups })
        .from(users);

      const nullableCount = (
        value: string | number | null | undefined,
      ): number | null => {
        if (value === null || value === undefined) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const addNullable = (
        acc: number | null,
        next: number | null,
      ): number | null => {
        if (next === null) return acc;
        return (acc ?? 0) + next;
      };

      const rowTotal = sql`coalesce(${modelTokenCalls.totalTokens}, ${modelTokenCalls.inputTokens} + ${modelTokenCalls.outputTokens})`;

      const buckets = new Map<
        string,
        {
          label: string;
          members: Set<string>;
          calls: number;
          reportedCalls: number;
          partialCalls: number;
          unknownUsageCalls: number;
          unsettledCalls: number;
          inputTokens: number | null;
          cachedInputTokens: number | null;
          outputTokens: number | null;
          totalTokens: number | null;
        }
      >();
      const totals = {
        members: 0,
        calls: 0,
        reportedCalls: 0,
        partialCalls: 0,
        unknownUsageCalls: 0,
        unsettledCalls: 0,
        inputTokens: null as number | null,
        cachedInputTokens: null as number | null,
        outputTokens: null as number | null,
        totalTokens: null as number | null,
        complete: true,
      };

      for (const person of people) {
        if (!isPersonTenant(person.id)) continue;
        const [usage] = await runAsTenant(person.id, () =>
          database
            .select({
              calls: sql<number>`count(*)::int`,
              reportedCalls: sql<number>`count(*) filter (where ${modelTokenCalls.usageStatus} = 'reported')::int`,
              partialCalls: sql<number>`count(*) filter (where ${modelTokenCalls.usageStatus} = 'partial')::int`,
              unknownUsageCalls: sql<number>`count(*) filter (where ${modelTokenCalls.usageStatus} = 'unknown')::int`,
              unsettledCalls: sql<number>`count(*) filter (where ${modelTokenCalls.outcome} in ('pending', 'unknown'))::int`,
              inputTokens: sql<
                string | null
              >`sum(${modelTokenCalls.inputTokens})::text`,
              cachedInputTokens: sql<
                string | null
              >`sum(${modelTokenCalls.cachedInputTokens})::text`,
              outputTokens: sql<
                string | null
              >`sum(${modelTokenCalls.outputTokens})::text`,
              totalTokens: sql<string | null>`sum(${rowTotal})::text`,
            })
            .from(modelTokenCalls)
            .where(
              and(
                eq(modelTokenCalls.tenantId, person.id),
                gte(modelTokenCalls.startedAt, since),
              ),
            ),
        );
        const calls = Number(usage?.calls ?? 0);
        const reportedCalls = Number(usage?.reportedCalls ?? 0);
        const partialCalls = Number(usage?.partialCalls ?? 0);
        const unknownUsageCalls = Number(usage?.unknownUsageCalls ?? 0);
        const unsettledCalls = Number(usage?.unsettledCalls ?? 0);
        const inputTokens = nullableCount(usage?.inputTokens);
        const cachedInputTokens = nullableCount(usage?.cachedInputTokens);
        const outputTokens = nullableCount(usage?.outputTokens);
        const totalTokens = nullableCount(usage?.totalTokens);

        if (calls > 0) {
          totals.members += 1;
          totals.calls += calls;
          totals.reportedCalls += reportedCalls;
          totals.partialCalls += partialCalls;
          totals.unknownUsageCalls += unknownUsageCalls;
          totals.unsettledCalls += unsettledCalls;
          totals.inputTokens = addNullable(totals.inputTokens, inputTokens);
          totals.cachedInputTokens = addNullable(
            totals.cachedInputTokens,
            cachedInputTokens,
          );
          totals.outputTokens = addNullable(totals.outputTokens, outputTokens);
          totals.totalTokens = addNullable(totals.totalTokens, totalTokens);
        }

        const memberGroups =
          person.groups.length > 0
            ? normalizeOrgGroups(person.groups)
            : ["(ungrouped)"];
        for (const group of memberGroups) {
          const key = group.toLowerCase();
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = {
              label: group,
              members: new Set<string>(),
              calls: 0,
              reportedCalls: 0,
              partialCalls: 0,
              unknownUsageCalls: 0,
              unsettledCalls: 0,
              inputTokens: null,
              cachedInputTokens: null,
              outputTokens: null,
              totalTokens: null,
            };
            buckets.set(key, bucket);
          } else if (group < bucket.label) {
            bucket.label = group;
          }
          bucket.members.add(person.id);
          bucket.calls += calls;
          bucket.reportedCalls += reportedCalls;
          bucket.partialCalls += partialCalls;
          bucket.unknownUsageCalls += unknownUsageCalls;
          bucket.unsettledCalls += unsettledCalls;
          bucket.inputTokens = addNullable(bucket.inputTokens, inputTokens);
          bucket.cachedInputTokens = addNullable(
            bucket.cachedInputTokens,
            cachedInputTokens,
          );
          bucket.outputTokens = addNullable(bucket.outputTokens, outputTokens);
          bucket.totalTokens = addNullable(bucket.totalTokens, totalTokens);
        }
      }

      totals.complete =
        totals.unknownUsageCalls +
          totals.partialCalls +
          totals.unsettledCalls ===
        0;

      const groups: GroupCostBucket[] = [...buckets.values()]
        .map((entry) => ({
          group: entry.label,
          members: entry.members.size,
          calls: entry.calls,
          reportedCalls: entry.reportedCalls,
          partialCalls: entry.partialCalls,
          unknownUsageCalls: entry.unknownUsageCalls,
          unsettledCalls: entry.unsettledCalls,
          inputTokens: entry.inputTokens,
          cachedInputTokens: entry.cachedInputTokens,
          outputTokens: entry.outputTokens,
          totalTokens: entry.totalTokens,
          complete:
            entry.unknownUsageCalls +
              entry.partialCalls +
              entry.unsettledCalls ===
            0,
        }))
        .sort(
          (a, b) =>
            (b.totalTokens ?? -1) - (a.totalTokens ?? -1) ||
            b.calls - a.calls ||
            a.group.localeCompare(b.group),
        );

      return {
        days: sinceDays,
        multiGroupAttribution: "per_membership",
        totals,
        groups,
      };
    },
  };
}

export type GroupCostBucket = {
  group: string;
  members: number;
  calls: number;
  reportedCalls: number;
  partialCalls: number;
  unknownUsageCalls: number;
  unsettledCalls: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  complete: boolean;
};

export type GroupCostSummary = {
  days: number;
  /** 多部门成员的用量会同时计入其所属的每个部门，`totals` 始终为组织去重总计。 */
  multiGroupAttribution: "per_membership";
  totals: {
    members: number;
    calls: number;
    reportedCalls: number;
    partialCalls: number;
    unknownUsageCalls: number;
    unsettledCalls: number;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    complete: boolean;
  };
  groups: GroupCostBucket[];
};

export type EnterpriseStore = ReturnType<typeof createEnterpriseStore>;
