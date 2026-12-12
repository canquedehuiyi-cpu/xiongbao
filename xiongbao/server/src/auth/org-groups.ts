import { sql } from "drizzle-orm";
import { channels, users } from "../db/schema";

/**
 * 组织 / 部门群组权限归一化与频道准入判断（路线图 T-17）：
 *
 * 将既有 `users.groups`（由 SCIM 2.0、OIDC/IM 同步或管理员配置写入）与 `channels.allowed_groups`
 * 真正打通，使团队/组织级频道可按部门隔离访问：
 * - 管理员（`role === "admin"`）始终可访问其所属频道；
 * - `allowed_groups` 为空数组，或包含通配标识 `all` / `*`（不区分大小写）时，对所有频道成员开放（向后兼容存量频道）；
 * - `allowed_groups` 指定具体部门/群组列表时，非管理员成员须至少命中其中一个群组（去首尾空白、大小写不敏感）。
 */

const MAX_GROUPS = 200;
const MAX_GROUP_NAME_LENGTH = 128;

/** 归一化群组/部门名称：去首尾空白、过滤空串、截断上限、大小写保留首次出现并排序去重。 */
export function normalizeOrgGroups(raw: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_GROUP_NAME_LENGTH) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, trimmed);
      if (seen.size >= MAX_GROUPS) break;
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** 频道 `allowed_groups` 是否对全员开放（空数组或含 `all` / `*`）。 */
export function isWildcardAllowedGroups(
  allowedGroups: readonly string[],
): boolean {
  if (allowedGroups.length === 0) return true;
  return allowedGroups.some((group) => {
    const normalized = group.trim().toLowerCase();
    return normalized === "all" || normalized === "*";
  });
}

/** 判断指定成员是否满足频道 `allowed_groups` 部门隔离策略。 */
export function isAllowedByChannelGroups(
  allowedGroups: readonly string[],
  actor: { role: "admin" | "user"; groups?: readonly string[] },
): boolean {
  if (actor.role === "admin") return true;
  if (isWildcardAllowedGroups(allowedGroups)) return true;
  const memberSet = new Set(
    (actor.groups ?? [])
      .map((group) => group.trim().toLowerCase())
      .filter(Boolean),
  );
  if (memberSet.size === 0) return false;
  return allowedGroups.some((group) =>
    memberSet.has(group.trim().toLowerCase()),
  );
}

/**
 * 在 PostgreSQL 查询 `channels` 时直接下推 `allowed_groups` 过滤条件，保证游标分页总数与单条读取一致：
 * - 管理员返回 `undefined`（不做额外部门过滤）；
 * - 普通成员：当 `allowed_groups` 为空、含 `all`/`*`，或与 `users.groups` 存在大小写不敏感交集时放行。
 */
export function channelGroupAccessSql(actor: {
  id: string;
  role: "admin" | "user";
}) {
  if (actor.role === "admin") return undefined;
  return sql`(
    cardinality(${channels.allowedGroups}) = 0
    or exists (
      select 1
      from unnest(${channels.allowedGroups}) as ag(val)
      where lower(btrim(ag.val)) in ('all', '*')
    )
    or exists (
      select 1
      from ${users} as u
      cross join lateral unnest(${channels.allowedGroups}) as ag(val)
      cross join lateral unnest(u.groups) as ug(val)
      where u.id = ${actor.id}
        and lower(btrim(ag.val)) = lower(btrim(ug.val))
    )
  )`;
}

/**
 * 从 OIDC / SAML / 企业 IM（飞书、企微、钉钉）身份声明中提取并归一化组织/部门群组列表。
 * 支持字符串数组、逗号/分号分隔字符串、以及 `{ name | department_name | displayName }` 对象数组。
 */
export function extractDirectoryGroups(
  claims: Readonly<Record<string, unknown>>,
  claimNames: readonly string[] = [
    "groups",
    "departments",
    "department_names",
    "org_groups",
  ],
): string[] {
  const collected: string[] = [];
  for (const claim of claimNames) {
    const value = claims[claim];
    if (typeof value === "string") {
      for (const part of value.split(/[,;]/)) {
        if (part.trim()) collected.push(part);
      }
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") {
          collected.push(entry);
        } else if (entry && typeof entry === "object") {
          const obj = entry as Record<string, unknown>;
          const label =
            typeof obj.name === "string"
              ? obj.name
              : typeof obj.department_name === "string"
                ? obj.department_name
                : typeof obj.displayName === "string"
                  ? obj.displayName
                  : null;
          if (label) collected.push(label);
        }
      }
    }
  }
  return normalizeOrgGroups(collected);
}
