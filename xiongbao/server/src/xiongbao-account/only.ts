import { asc, eq, isNull, sql } from "drizzle-orm";
import { isConfiguredAdmin } from "../auth/roles";
import type { Database } from "../db/client";
import {
  enterpriseSettings,
  revokedAccess,
  users,
  xiongbaoAccountLinks,
} from "../db/schema";
import { asPlatform } from "../tenant/context";
import {
  type AccountClient,
  AccountRefusedError,
  AccountUnreachableError,
} from "./client";
import { isAccountEmail } from "./identity";

/**
 * 切换到「只留熊宝账号登录」（`XIONGBAO_ACCOUNT_ONLY`）之前的检查。
 *
 * 切换以后原来的登录全关，没绑好熊宝账号的人就再也进不来，他的定时任务却还会跑，没有人管得了。所以有一个这样的
 * 人就不切换：原来的登录照旧开着，日志里写明卡在哪里。查过一次、真的切换了，就记在 `enterprise_settings`，之后
 * 重启不再查：那时有人注销是平常事，不能因此又把原来的登录打开。关掉这个设置重启就是退回，记录跟着清掉，下次再
 * 切换要重新查。
 */
export const ACCOUNT_ONLY_SETTING = "xiongbao_account_only";
const AT_ONCE = 10;

export type AccountOnlyBlocker = {
  userId: string;
  /**
   * - `unlinked`：还没绑熊宝账号。
   * - `closed`：绑着的熊宝账号停用、注销了，或者 AIGC 那边没有。
   * - `unverified`：AIGC 连不上，不知道他进不进得来。
   */
  reason: "unlinked" | "closed" | "unverified";
};

type Deps = {
  database: Database;
  client: Pick<AccountClient, "user">;
  /** 这些地址切换以后仍可应急登录，不用绑。 */
  initialAdminEmails: readonly string[];
};

/** 切换以后会进不来的人。空的才可以切换。 */
export async function accountOnlyBlockers({
  database,
  client,
  initialAdminEmails,
}: Deps): Promise<AccountOnlyBlocker[]> {
  const people = await asPlatform(() =>
    database
      .select({
        userId: users.id,
        email: users.email,
        accountId: xiongbaoAccountLinks.accountId,
      })
      .from(users)
      .leftJoin(xiongbaoAccountLinks, eq(xiongbaoAccountLinks.userId, users.id))
      .leftJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .where(isNull(revokedAccess.email))
      .orderBy(asc(users.id)),
  );
  // 本来就只有熊宝账号一种登录的人，切不切换对他没有区别。
  const affected = people.filter(
    ({ email }) =>
      !isAccountEmail(email) && !isConfiguredAdmin(email, initialAdminEmails),
  );
  const reasonFor = async (
    accountId: string | null,
  ): Promise<AccountOnlyBlocker["reason"] | null> => {
    if (!accountId) return "unlinked";
    try {
      return (await client.user(accountId)).disabled ? "closed" : null;
    } catch (error) {
      if (error instanceof AccountRefusedError) return "closed";
      if (error instanceof AccountUnreachableError) return "unverified";
      throw error;
    }
  };
  const blockers: AccountOnlyBlocker[] = [];
  for (let from = 0; from < affected.length; from += AT_ONCE)
    for (const found of await Promise.all(
      affected
        .slice(from, from + AT_ONCE)
        .map(async ({ userId, accountId }) => ({
          userId,
          reason: await reasonFor(accountId),
        })),
    ))
      if (found.reason)
        blockers.push({ userId: found.userId, reason: found.reason });
  return blockers;
}

/** 启动时问一次：这次能不能只留熊宝账号登录。`requested` 是部署设的。 */
export async function settleAccountOnly(
  deps: Deps,
  requested: boolean,
): Promise<{ only: boolean; blockers: AccountOnlyBlocker[] }> {
  const { database } = deps;
  const row = eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING);
  if (!requested) {
    await asPlatform(() => database.delete(enterpriseSettings).where(row));
    return { only: false, blockers: [] };
  }
  const [switched] = await asPlatform(() =>
    database.select({ one: sql`1` }).from(enterpriseSettings).where(row),
  );
  if (switched) return { only: true, blockers: [] };
  const blockers = await accountOnlyBlockers(deps);
  if (blockers.length > 0) return { only: false, blockers };
  await asPlatform(() =>
    database
      .insert(enterpriseSettings)
      .values({
        key: ACCOUNT_ONLY_SETTING,
        value: { switchedAt: new Date().toISOString() },
      })
      .onConflictDoNothing(),
  );
  return { only: true, blockers: [] };
}
