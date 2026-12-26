import { and, desc, eq, sql } from "drizzle-orm";
import { withdrawInvitationsOf } from "../auth/withdraw-invitations";
import type { Database } from "../db/client";
import {
  revokedAccess,
  routines,
  sessions,
  subscriptions,
  users,
} from "../db/schema";
import { runAsTenant } from "../tenant/context";

/**
 * The operator's view of the tenants this deployment serves, and the two
 * levers over one: suspend (sign-in blocked, sessions dropped, scheduled work
 * frozen) and restore. Reads run under the `platform` session tenant, which
 * the RLS policies admit in full; the routes that call these check `admin`
 * first, and nothing else in the product ever sets that scope.
 */
export type TenantRow = {
  id: string;
  email: string;
  name: string | null;
  plan: string;
  wakers: number;
  activeRoutines: number;
  suspended: boolean;
  createdAt: Date;
};

/**
 * `revoked_access.revoked_by` 里的记号：这个人是因为熊宝账号停用而停的，不是管理员停的。账号重新启用时只
 * 解除带这个记号的停用（`xiongbao-account/service.ts`）。
 */
export const ACCOUNT_REVOKER = "xiongbao-account";

const normalize = (email: string) => email.toLowerCase();

export async function listTenants(database: Database): Promise<TenantRow[]> {
  return runAsTenant("platform", async () => {
    const rows = await database
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        createdAt: users.createdAt,
        plan: subscriptions.planId,
        suspended: sql<boolean>`${revokedAccess.email} is not null`,
        // By owner, as the quota counts them: a public or published Bot is stamped `team`
        // (G01-E P8b) and is still its owner's Waker.
        wakers: sql<number>`(select count(*)::int from agent_profiles ap
          where ap.owner_user_id = ${users.id} and ap.deleted_at is null)`,
        activeRoutines: sql<number>`(select count(*)::int from routines r
          where r.tenant_id = ${users.id} and r.enabled)`,
      })
      .from(users)
      .leftJoin(subscriptions, eq(subscriptions.tenantId, users.id))
      .leftJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .orderBy(desc(users.createdAt));
    return rows.map((row) => ({ ...row, plan: row.plan ?? "free" }));
  });
}

export async function suspendTenant(
  database: Database,
  userId: string,
  operator: { id: string; email?: string },
): Promise<boolean> {
  return runAsTenant("platform", async () => {
    const [user] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return false;
    await database
      .insert(revokedAccess)
      .values({ email: normalize(user.email), revokedBy: operator.id })
      // 管理员停用一个已因账号停用而停的人：改记成管理员停的，账号再启用也不会放他进来。
      .onConflictDoUpdate({
        target: revokedAccess.email,
        set: { revokedBy: operator.id },
        setWhere: eq(revokedAccess.revokedBy, ACCOUNT_REVOKER),
      });
    await database.delete(sessions).where(eq(sessions.userId, userId));
    // Frozen here, not merely blocked at sign-in: a suspended tenant's
    // schedule must not keep spending model credit while nobody is watching.
    await database
      .update(routines)
      .set({ enabled: false, updatedAt: new Date() })
      .where(eq(routines.tenantId, userId));
    return true;
  });
}

export async function restoreTenant(
  database: Database,
  userId: string,
  /** 只解除这一方停的；不传就不管是谁停的。 */
  revokedBy?: string,
): Promise<boolean> {
  return runAsTenant("platform", async () => {
    const [user] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) return false;
    await database.transaction(async (tx) => {
      const lifted = await tx
        .delete(revokedAccess)
        .where(
          and(
            eq(revokedAccess.email, normalize(user.email)),
            revokedBy === undefined
              ? undefined
              : eq(revokedAccess.revokedBy, revokedBy),
          ),
        )
        .returning({ email: revokedAccess.email });
      // 停用那一刻正在写的邀请，也不跟着他回来。
      if (lifted.length > 0) await withdrawInvitationsOf(tx, userId);
    });
    return true;
  });
}

export const TENANT_PAGE_MAX = 100;

/**
 * One page of the tenants this deployment serves, newest first, for the operator's per-tenant reads
 * (spec J5). Opens no frame of its own: the caller is `asAdminPlatform`, after the admin capability
 * has been re-checked. In any other frame row-level security narrows it to that frame's own row.
 */
export async function listTenantPage(
  database: Database,
  input: { limit: number; offset: number },
): Promise<{
  tenants: { id: string; email: string; name: string | null }[];
  hasMore: boolean;
}> {
  const rows = await database
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .orderBy(desc(users.createdAt), users.id)
    .limit(input.limit + 1)
    .offset(input.offset);
  return {
    tenants: rows.slice(0, input.limit),
    hasMore: rows.length > input.limit,
  };
}
