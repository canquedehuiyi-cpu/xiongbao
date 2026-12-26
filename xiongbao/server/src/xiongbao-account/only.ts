import { asc, eq, isNull, sql } from "drizzle-orm";
import { isConfiguredAdmin } from "../auth/roles";
import type { Database } from "../db/client";
import {
  enterpriseSettings,
  revokedAccess,
  scimUsers,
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
 * 重启不再问 AIGC：那时有人注销是平常事，不能因此又把原来的登录打开。但每次都看有没有没绑的人在切换以后注册过、
 * 或者用原来的登录进来过：切换着的时候两样都做不到，有就是中途退回过旧版或关过这个功能，这时不算切换过，要重新查。
 * 别的没绑的人是切换以后管理员恢复的，或者公司目录开通的：他们从没进来过，不能为了他们把所有人原来的登录放开，
 * 只在日志里点名（`shutOut`）。关掉这个设置，或者整个不配熊宝账号，重启就是退回，记录跟着清掉。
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

/** 切换前靠原来的登录进来的人，和他们绑的熊宝账号。 */
async function affectedPeople({
  database,
  initialAdminEmails,
}: Pick<Deps, "database" | "initialAdminEmails">) {
  const people = await asPlatform(() =>
    database
      .select({
        userId: users.id,
        email: users.email,
        accountId: xiongbaoAccountLinks.accountId,
        createdAt: users.createdAt,
        lastSignedInAt: users.lastSignedInAt,
        fromDirectory: sql<boolean>`exists (
          select 1 from ${scimUsers} where ${scimUsers.userId} = ${users.id}
        )`,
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
  return people.filter(
    ({ email }) =>
      !isAccountEmail(email) && !isConfiguredAdmin(email, initialAdminEmails),
  );
}

type Affected = Awaited<ReturnType<typeof affectedPeople>>[number];

/** 切换以后，这个人靠原来的登录来过没有。 */
const cameInSince = (person: Affected, switchedAt: Date) =>
  (person.lastSignedInAt !== null && person.lastSignedInAt > switchedAt) ||
  (person.createdAt > switchedAt && !person.fromDirectory);

/** 上一次切换是什么时候；没有切换过，或者记录看不懂，就没有。 */
async function switchedSince(database: Database): Promise<Date | undefined> {
  const [row] = await asPlatform(() =>
    database
      .select({ value: enterpriseSettings.value })
      .from(enterpriseSettings)
      .where(eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING)),
  );
  const at = new Date(
    String((row?.value as { switchedAt?: unknown } | undefined)?.switchedAt),
  );
  return Number.isNaN(at.getTime()) ? undefined : at;
}

const unlinkedOf = (people: Affected[]): AccountOnlyBlocker[] =>
  people
    .filter(({ accountId }) => !accountId)
    .map(({ userId }) => ({ userId, reason: "unlinked" }));

/**
 * 切换以后会进不来的人。空的才可以切换。
 *
 * 一批里有 AIGC 没答上来的，后面的就不再问了，都算不知道：启动时不能一个个等到超时。
 */
export async function accountOnlyBlockers(
  deps: Deps,
): Promise<AccountOnlyBlocker[]> {
  const { client } = deps;
  const affected = await affectedPeople(deps);
  const reasonFor = async (
    accountId: string,
  ): Promise<AccountOnlyBlocker["reason"] | null> => {
    try {
      return (await client.user(accountId)).disabled ? "closed" : null;
    } catch (error) {
      if (error instanceof AccountRefusedError) return "closed";
      if (error instanceof AccountUnreachableError) return "unverified";
      throw error;
    }
  };
  const blockers = unlinkedOf(affected);
  const linked = affected.flatMap(({ userId, accountId }) =>
    accountId ? [{ userId, accountId }] : [],
  );
  let silent = false;
  for (let from = 0; from < linked.length; from += AT_ONCE) {
    const batch = await Promise.all(
      linked.slice(from, from + AT_ONCE).map(async ({ userId, accountId }) => ({
        userId,
        reason: silent ? ("unverified" as const) : await reasonFor(accountId),
      })),
    );
    for (const { userId, reason } of batch)
      if (reason) blockers.push({ userId, reason });
    silent ||= batch.some(({ reason }) => reason === "unverified");
  }
  return blockers;
}

/** 当作没有切换过。没有配熊宝账号的部署，启动时也清一次。 */
export async function forgetAccountOnly(database: Database): Promise<void> {
  await asPlatform(() =>
    database
      .delete(enterpriseSettings)
      .where(eq(enterpriseSettings.key, ACCOUNT_ONLY_SETTING)),
  );
}

/** 启动时问一次：这次能不能只留熊宝账号登录。`requested` 是部署设的。 */
export async function settleAccountOnly(
  deps: Deps,
  requested: boolean,
): Promise<{
  only: boolean;
  blockers: AccountOnlyBlocker[];
  /** 切换着，却没绑、也进不来的人。 */
  shutOut?: string[];
}> {
  const { database } = deps;
  if (!requested) {
    await forgetAccountOnly(database);
    return { only: false, blockers: [] };
  }
  // 有没绑的人就一定不切换，不用再等 AIGC 答别的人。
  const switchedAt = await switchedSince(database);
  const affected = await affectedPeople(deps);
  const unlinked = unlinkedOf(
    switchedAt
      ? affected.filter((person) => cameInSince(person, switchedAt))
      : affected,
  );
  if (unlinked.length > 0) {
    await forgetAccountOnly(database);
    return { only: false, blockers: unlinked };
  }
  if (switchedAt) {
    const shutOut = unlinkedOf(affected).map(({ userId }) => userId);
    return {
      only: true,
      blockers: [],
      ...(shutOut.length > 0 ? { shutOut } : {}),
    };
  }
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
