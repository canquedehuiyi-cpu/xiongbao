import {
  and,
  desc,
  eq,
  exists,
  gt,
  lt,
  lte,
  notExists,
  or,
  type SQL,
} from "drizzle-orm";
import {
  type AuditStore,
  commitWithAudit,
  createAuditStore,
  recordAuditEvent,
} from "../audit";
import { openedBeforePutOut } from "../auth/put-out";
import { withdrawInvitationsOf } from "../auth/withdraw-invitations";
import type { Database } from "../db/client";
import { againIfDeadlocked } from "../db/deadlock";
import {
  accounts,
  pushDevices,
  sessions,
  subscriptions,
  users,
  xiongbaoAccountLinks,
} from "../db/schema";
import { takeBackAskedElsewhere } from "../devices/asked-elsewhere";
import { closedBySelf } from "../people/self-closure";
import {
  ACCOUNT_REVOKER,
  restoreTenant,
  suspendTenant,
} from "../platform/store";
import { endWikiAtCut } from "../project-wiki/account-cut";
import { isAccessRevoked, letBackIn } from "../tenant/access";
import { lockAccess } from "../tenant/access-lock";
import { actAs } from "../tenant/act-as";
import { asPlatform, runAsTenant } from "../tenant/context";
import {
  type AccountClient,
  AccountRefusedError,
  AccountUnreachableError,
  type AccountUser,
} from "./client";
import { voidCodes } from "./codes";
import { accountEmail, asAccountProvisioner, isAccountEmail } from "./identity";
import { endRunsAtCut, hasLiveWork, noteCutAt, ownAlsoEnds } from "./sign-in";

/**
 * 熊宝账号和本站用户的对应：第一次来就建好用户和工作区，之后按账号 id 认人。
 *
 * - 从不按邮箱合并：本站注册不验证邮箱，按邮箱认人等于让别人占号。原来就有账户的人自己来绑（`link.ts`）。
 * - 绑在原有账户上的（`bound`）只多一条登录的路：账号停用就关这条路，原来的登录、数据和套餐都不动。
 * - 停用以账号服务为准。每分钟重查一批（{@link AccountService.sweep}），停用后几分钟内退出登录、停掉任务。
 * - 账号服务连不上时，已登录的人照常用；新登录和手机新任务要等它恢复。
 */

/** 多久没核对就要重查。加上一分钟一次的巡查，停用最多约四分钟生效。 */
export const RECHECK_MS = 3 * 60_000;
/** 没有登录着的人也要查（他可能有定时任务在跑），间隔长一些。 */
const IDLE_RECHECK_MS = 60 * 60_000;
/** 已经停用的每天也查一次：恢复和到期的通知丢了，靠它补上。 */
const DISABLED_RECHECK_MS = 24 * 60 * 60_000;
const SWEEP_BATCH = 200;
const SWEEP_AT_ONCE = 10;
const FREE = "free";

export type LinkedAccount = {
  userId: string;
  /** 这次是不是核对过（或刚核对过）。false 是账号服务连不上，用的是上次的结果。 */
  verified: boolean;
};

/** 这个账号在本站还进不进得来。unknown 是这边没有他。 */
export type AccountStatus = "active" | "closed" | "unknown";

export type AccountService = ReturnType<typeof createAccountService>;

export function createAccountService(deps: {
  database: Database;
  client: AccountClient;
  /** 建一个本站用户，跑完登录那一套开通步骤，答它的 id。 */
  createUser: (user: { email: string; name: string }) => Promise<string>;
  auditStore?: AuditStore;
  /** 会员档位对应的套餐；没有就不动套餐。 */
  plans?: ReadonlyMap<string, string>;
  /** 公司是不是要求只走单点登录；只管绑在原有账户上的人。 */
  ssoRequired?: () => Promise<boolean>;
  /** 一个人刚因账号停用而停：把他手上的手机任务也停掉。 */
  onDisabled?: (userId: string) => Promise<void>;
  /**
   * 绑在原有账户上的人断开时，把不是凭原来的登录安排的活都暂停。重复调用没有副作用：断开时没做成的，下次核对、
   * 通知再来和账号恢复之前都会再做一遍，不然一恢复它们又自己跑起来。
   */
  pauseWork?: (userId: string) => Promise<unknown>;
  /** 断开时还没执行的批准、还没处理的回答退回给本人，排着队的不再开工，和断开在同一笔事务里。答提交以后要做的事。 */
  takeBackUndone?: (
    transaction: Parameters<Parameters<Database["transaction"]>[0]>[0],
    userId: string,
  ) => Promise<() => void>;
  now?: () => Date;
}) {
  const { database, client } = deps;
  const now = () => deps.now?.() ?? new Date();
  let last = 0;
  /**
   * 「什么时候问的、什么时候记下的」用的钟：每次都比上次晚，同一毫秒里的两次也排得出先后。两个进程的还可能
   * 落在同一毫秒，那时以停用为准（见 {@link settle}），下次核对再放。机器的钟被往回拨了就跟着它走。
   */
  const tick = () => {
    const at = now().getTime();
    last = at <= last && last - at < 1_000 ? last + 1 : at;
    return new Date(last);
  };

  const linkOf = (accountId: string) =>
    asPlatform(async () => {
      const [row] = await database
        .select({ link: xiongbaoAccountLinks, email: users.email })
        .from(xiongbaoAccountLinks)
        .innerJoin(users, eq(users.id, xiongbaoAccountLinks.userId))
        .where(eq(xiongbaoAccountLinks.accountId, accountId))
        .limit(1);
      return row && { ...row.link, bound: !isAccountEmail(row.email) };
    });
  type Link = NonNullable<Awaited<ReturnType<typeof linkOf>>>;

  const accountEvent = (
    eventType:
      | "platform.tenant_suspended"
      | "platform.tenant_restored"
      | "auth.sessions_revoked",
    userId: string,
  ) => ({
    eventType,
    targetType: "person" as const,
    targetId: userId,
    initiator: { kind: "deployment" as const },
    payload: { reason: "xiongbao_account" },
  });

  async function audit(
    eventType: Parameters<typeof accountEvent>[0],
    userId: string,
  ) {
    const store = deps.auditStore;
    if (!store) return;
    await runAsTenant(userId, () =>
      recordAuditEvent(store, accountEvent(eventType, userId)),
    );
  }

  async function mark(
    userId: string,
    set: Partial<typeof xiongbaoAccountLinks.$inferInsert>,
    onlyIf?: SQL,
    on: Pick<Database, "update"> = database,
  ): Promise<boolean> {
    const rows = await runAsTenant(userId, () =>
      on
        .update(xiongbaoAccountLinks)
        .set(set)
        .where(and(eq(xiongbaoAccountLinks.userId, userId), onlyIf))
        .returning({ userId: xiongbaoAccountLinks.userId }),
    );
    return rows.length > 0;
  }

  /** 停人，再停他正在跑的东西。 */
  async function halt(userId: string): Promise<void> {
    await suspendTenant(database, userId, { id: ACCOUNT_REVOKER });
    endRunsAtCut(userId);
    await deps.onDisabled?.(userId);
  }

  /** 先停人、再记下已停：中途断了，下次巡查会再来一遍。 */
  async function disable({ userId, bound }: Link): Promise<void> {
    if (bound) return closeBound(userId);
    await halt(userId);
    await audit("platform.tenant_suspended", userId);
    await mark(userId, { disabled: true, checkedAt: tick() });
    // 停到一半时，迟到的「正常」可能又把人放开了（见 settle 末尾）：记下已停以后再补停一次。
    if (!(await isAccessRevoked(database, userId))) await halt(userId);
  }

  /**
   * 绑在原有账户上的只关熊宝账号这条路：标记和退出登录一起提交，之后 {@link closed} 拦住正在开的会话，建任务
   * 和跑任务时也看这个标记。分不清哪次登录走的是熊宝账号，所以都退出，他可以用原来的方式再登录。
   * 几个通知一起来时只有一个去关，别的等它提交完就算了：再关一遍会把刚重新登录的人又退出去。
   */
  async function closeBound(userId: string): Promise<void> {
    // 互相等住被数据库掐掉的话马上重来：不重来，要等下一个通知或巡查才断开。
    const cut = await againIfDeadlocked(() =>
      asPlatform(() =>
        database.transaction(async (transaction) => {
          await lockAccess(transaction, userId);
          const open = await transaction
            .update(xiongbaoAccountLinks)
            .set({ disabled: true, checkedAt: tick() })
            .where(
              and(
                eq(xiongbaoAccountLinks.userId, userId),
                eq(xiongbaoAccountLinks.disabled, false),
              ),
            )
            .returning({ userId: xiongbaoAccountLinks.userId });
          if (open.length === 0) return undefined;
          await transaction.delete(sessions).where(eq(sessions.userId, userId));
          await voidCodes(transaction, userId);
          // 跟在那台手机上退出登录一样：不再往它推送回答的内容，重新登录后可以再开。
          await transaction
            .update(pushDevices)
            .set({ enabled: false })
            .where(eq(pushDevices.ownerUserId, userId));
          // 只留了熊宝账号登录，他就是整个人停着：以前发出的邀请作废，恢复了也不回来。还能用原来的登录的不动。
          if (await ownAlsoEnds(userId, transaction))
            await withdrawInvitationsOf(transaction, userId);
          await actAs(transaction, userId);
          // 和断开一起记下：写在后面的话，写不成就连暂停和停下也不做了。
          if (deps.auditStore)
            await recordAuditEvent(
              createAuditStore(transaction as unknown as Database),
              accountEvent("auth.sessions_revoked", userId),
            );
          await endWikiAtCut(transaction, userId);
          const after = await deps.takeBackUndone?.(transaction, userId);
          await actAs(transaction, "platform");
          await takeBackAskedElsewhere(transaction, userId, {
            keepOwn: !(await ownAlsoEnds(userId, transaction)),
          });
          await noteCutAt(transaction, userId);
          return after ?? (() => {});
        }),
      ),
    );
    // 只有这一次机会做的先做：后面哪一步出错，再来的通知只补暂停。
    if (cut) {
      endRunsAtCut(userId);
      cut();
    }
    try {
      await deps.pauseWork?.(userId);
    } finally {
      if (cut) await deps.onDisabled?.(userId);
    }
  }

  /** 熊宝账号这条路现在通不通：对应没了、账号停用、人被停用都算关。等得到正在提交的那笔改动。 */
  async function closed(userId: string): Promise<boolean> {
    const [link] = await runAsTenant(userId, async () =>
      database
        .select({ disabled: xiongbaoAccountLinks.disabled })
        .from(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, userId))
        .for("share"),
    );
    return (
      link?.disabled !== false || (await isAccessRevoked(database, userId))
    );
  }

  /** 公司后来要求只走单点登录：先前绑上的这条路，网页和手机都关。 */
  async function assertAllowed({ bound }: Link): Promise<void> {
    const { ssoRequired } = deps;
    if (bound && ssoRequired && (await asPlatform(ssoRequired)))
      throw new AccountRefusedError("sso");
  }

  /**
   * 正在给哪些账号建用户。手机一打开就同时问好几件事，第一次进来的人会一下来几个请求，而邀请只认领得到一次：
   * 晚的那个等先来的建好，不能当成没受邀。
   */
  const creating = new Map<string, Promise<string>>();
  function createOnce(account: AccountUser, email: string): Promise<string> {
    const under = creating.get(account.id);
    if (under) return under;
    const made = asAccountProvisioner(() =>
      asPlatform(() => deps.createUser({ email, name: account.userName })),
    ).finally(() => creating.delete(account.id));
    creating.set(account.id, made);
    return made;
  }

  async function linkFor(account: AccountUser): Promise<Link> {
    const email = accountEmail(account.id);
    /**
     * 这个账号上次没建完的用户。专用地址只有这里能建，这样建的人没有别的登录方式；有密码的，是 0.2.28 及更早的
     * 版本还不拦这种地址时别人抢先注册的，不能让本人登进他的账户。
     */
    const existing = () =>
      asPlatform(async () => {
        const [user] = await database
          .select({ id: users.id, otherSignIn: accounts.id })
          .from(users)
          .leftJoin(accounts, eq(accounts.userId, users.id))
          .where(eq(users.email, email))
          .limit(1);
        if (user?.otherSignIn) {
          console.error(
            JSON.stringify({
              type: "xiongbao-account-address-taken",
              userId: user.id,
            }),
          );
          throw new AccountRefusedError("disabled");
        }
        return user?.id;
      });
    let userId = await existing();
    if (!userId) {
      try {
        userId = await createOnce(account, email);
      } catch (error) {
        // 两个请求同时第一次进来：另一个先建好了，就用它的。
        userId = await existing();
        if (!userId) throw error;
      }
    }
    const id = userId;
    await runAsTenant(id, () =>
      database
        .insert(xiongbaoAccountLinks)
        .values({
          tenantId: id,
          userId: id,
          accountId: account.id,
          userName: account.userName,
          checkedAt: now(),
        })
        .onConflictDoNothing(),
    );
    // 正好同时被绑到原有账户上的话，以那条为准。
    const link = await linkOf(account.id);
    if (!link) throw new Error("account link was not written");
    return link;
  }

  async function setPlan(userId: string, planId: string): Promise<void> {
    await runAsTenant(userId, () =>
      commitWithAudit(database, async (store, transaction) => {
        const [current] = await transaction
          .select({ planId: subscriptions.planId })
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.tenantId, userId),
              eq(subscriptions.status, "active"),
            ),
          )
          .orderBy(desc(subscriptions.updatedAt))
          .for("update");
        if (current?.planId === planId) return;
        await transaction
          .insert(subscriptions)
          .values({ tenantId: userId, planId })
          .onConflictDoUpdate({
            target: subscriptions.tenantId,
            set: { planId, status: "active", updatedAt: now() },
          });
        await recordAuditEvent(store, {
          eventType: "plan.changed",
          targetType: "tenant",
          targetId: userId,
          initiator: { kind: "deployment" },
          payload: {
            fromPlanId: current?.planId ?? null,
            toPlanId: planId,
            tenantId: userId,
            reason: "xiongbao_account",
          },
        });
      }),
    );
  }

  /** 按会员档位换套餐。问不到就不动，更不会升档；到期由 {@link lapsePlans} 收。 */
  async function syncPlan(userId: string, accountId: string): Promise<void> {
    if (!deps.plans) return;
    try {
      const held = await client.entitlement(accountId);
      const live = held.expiresAt === null || held.expiresAt > now();
      await setPlan(userId, (live && deps.plans.get(held.plan)) || FREE);
      await mark(userId, { planExpiresAt: held.expiresAt });
    } catch (error) {
      if (!(error instanceof AccountUnreachableError)) throw error;
    }
  }

  /** 会员到期的降回免费档，只看手上记的到期时间，账号服务连不上也照做；续了费的下次核对时会换回来。 */
  async function lapsePlans(): Promise<void> {
    if (!deps.plans) return;
    const lapsed = await asPlatform(() =>
      database
        .select({ userId: xiongbaoAccountLinks.userId })
        .from(xiongbaoAccountLinks)
        .where(lte(xiongbaoAccountLinks.planExpiresAt, now()))
        .limit(SWEEP_BATCH),
    );
    for (const { userId } of lapsed) {
      await setPlan(userId, FREE);
      await mark(userId, { planExpiresAt: null });
    }
  }

  /**
   * 把账号服务刚答的这个人落到本站：停用就停人并抛错，正常就建好或更新，答他的对应。`asked` 是什么时候问的：答复在
   * 路上时账号停用了，以停用为准，不然迟到的「正常」会把它盖掉，过几分钟又把重新登录的人断开一次。
   */
  async function settle(account: AccountUser, asked: Date): Promise<Link> {
    const known = await linkOf(account.id);
    if (account.disabled) {
      if (known) {
        // 只记下「又问过一次」。同时有一个早些问的「正常」刚记下、正在放人：那一行已经不是停用，就从头停一遍。
        const noted =
          known.disabled &&
          (await mark(
            known.userId,
            { checkedAt: tick() },
            eq(xiongbaoAccountLinks.disabled, true),
          ));
        // 人却没停着的也补停一次：以前的版本里，管理员点「恢复」会把这一方停的也放开。绑在原有账户上的从不停人。
        const out =
          noted &&
          (known.bound || (await isAccessRevoked(database, known.userId)));
        if (!out) await disable(known);
        else if (known.bound) await deps.pauseWork?.(known.userId);
      }
      throw new AccountRefusedError("disabled");
    }
    if (known?.disabled && known.checkedAt >= asked)
      throw new AccountRefusedError("disabled");
    const link = known ?? (await linkFor(account));
    const { userId, bound } = link;
    // 只留了熊宝账号登录时，绑着它的人停用名单里可能没有：记下「正常」就回来了，下面没有名单可解除，先记住。
    const wasOut = link.disabled && (await isAccessRevoked(database, userId));
    if (link.disabled && bound) {
      await deps.pauseWork?.(userId);
      // 断开它的那个版本还不记时刻的，恢复以前补上：最近一次核对时还断开着，那以前收下的都到此为止。
      await runAsTenant(userId, () =>
        noteCutAt(database, userId, link.checkedAt.getTime()),
      );
    }
    // 要问账号服务的先问完，下面记下「正常」和作废停用前的是一步，中间不隔着别的。
    if (!bound) await syncPlan(userId, account.id);
    const normal = (on: Pick<Database, "update">) =>
      mark(
        userId,
        { disabled: false, userName: account.userName, checkedAt: tick() },
        or(
          eq(xiongbaoAccountLinks.disabled, false),
          lt(xiongbaoAccountLinks.checkedAt, asked),
        ),
        on,
      );
    // 只留了熊宝账号登录时，绑着它的人也是整个停着，停用名单里却没有他，记下「正常」就放回来了。
    const marked = link.disabled
      ? await letBackIn(database, userId, normal)
      : await normal(database);
    if (!marked) throw new AccountRefusedError("disabled");
    // 记下「正常」以后才放人：更晚问的答「停用」时上面就拒绝了，人一直停着。中途断了，下次核对再放。
    const back = await restoreTenant(database, userId, ACCOUNT_REVOKER);
    // 刚才这一下也可能解开了同时进行的停用：已经记下停用的，停回去；还没记下的，那边记完会自己补停。
    // 绑在原有账户上的从不停人，只拒绝这一次。
    const latest = await linkOf(account.id);
    if (latest?.disabled) {
      if (!latest.bound) await halt(latest.userId);
      throw new AccountRefusedError("disabled");
    }
    // 管理员或者公司目录也停着他、或者本人注销了的，人还没回来，账号正常也不放行。
    await assertNotStopped(userId);
    if (wasOut || back?.lifted) await audit("platform.tenant_restored", userId);
    return link;
  }

  /** 在本站停着的人进不来。本人注销的单独说：他的熊宝账号是好的，说成账号停用会让他去找错人。 */
  async function assertNotStopped(userId: string): Promise<void> {
    if (!(await isAccessRevoked(database, userId))) return;
    const closed = await asPlatform(async () => {
      const [user] = await database
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return user !== undefined && (await closedBySelf(database, user.email));
    });
    throw new AccountRefusedError(closed ? "closed" : "disabled");
  }

  /** 重查一个已经有对应用户的账号。账号没了按停用处理。 */
  async function recheck(accountId: string): Promise<Link> {
    const asked = tick();
    let account: AccountUser;
    try {
      account = await client.user(accountId);
    } catch (error) {
      if (
        error instanceof AccountRefusedError &&
        error.reason === "missing" &&
        (await linkOf(accountId))
      )
        account = { id: accountId, userName: "", disabled: true };
      else throw error;
    }
    return settle(account, asked);
  }

  return {
    /** 用一次性票据换本站用户 id。 */
    async enter(ticket: string): Promise<string> {
      const asked = tick();
      const link = await settle(await client.exchange(ticket), asked);
      await assertAllowed(link);
      return link.userId;
    },

    /** 开好会话、跑任务之前再问一次：同一刻被绑走或停用的不算数。 */
    closed,

    /**
     * 断开之前打开的员工网页，凭自己的票据能看十二小时，不看登录。有熊宝账号这条路的人，那时的登录一个都不在了，就不再
     * 给看，账号很快又恢复了也一样；重新登录后再打开的照常。`byToken`：凭公司账号的令牌打开的，本来就没有登录会话，
     * 断开也不影响那个令牌，只有整个人停用了才不给看。管理员核实时有人从这个账户被请出去过的，那以前打开的都不给看，
     * 怎么打开的都一样。
     */
    async signedOutSince(
      userId: string,
      openedAt: Date,
      byToken = false,
    ): Promise<boolean> {
      if (await openedBeforePutOut(database, userId, openedAt, byToken))
        return true;
      if (byToken) return isAccessRevoked(database, userId);
      const [cut] = await asPlatform(() =>
        database
          .select({ userId: xiongbaoAccountLinks.userId })
          .from(xiongbaoAccountLinks)
          .where(
            and(
              eq(xiongbaoAccountLinks.userId, userId),
              notExists(
                database
                  .select({ id: sessions.id })
                  .from(sessions)
                  .where(
                    and(
                      eq(sessions.userId, userId),
                      lte(sessions.createdAt, openedAt),
                      gt(sessions.expiresAt, now()),
                    ),
                  ),
              ),
            ),
          ),
      );
      return cut !== undefined;
    },

    /** 手机服务端替这个账号来：答他在本站是谁，第一次来就建好。 */
    async resolve(accountId: string): Promise<LinkedAccount> {
      const link = await linkOf(accountId);
      if (link) await assertAllowed(link);
      const fresh =
        link !== undefined &&
        link.checkedAt.getTime() > now().getTime() - RECHECK_MS;
      if (fresh && !link.disabled) {
        await assertNotStopped(link.userId);
        return { userId: link.userId, verified: true };
      }
      try {
        return { userId: (await recheck(accountId)).userId, verified: true };
      } catch (error) {
        if (!(error instanceof AccountUnreachableError) || !link) throw error;
        if (link.disabled) throw new AccountRefusedError("disabled");
        await assertNotStopped(link.userId);
        return { userId: link.userId, verified: false };
      }
    },

    /** 巡查一批该重查的人：登录着的、手上还有活会自己跑的每几分钟，别的每小时，已停用的每天。 */
    async sweep(): Promise<{ checked: number; unreachable: number }> {
      await lapsePlans();
      const at = now().getTime();
      const due = await asPlatform(() =>
        database
          .select({ accountId: xiongbaoAccountLinks.accountId })
          .from(xiongbaoAccountLinks)
          .where(
            or(
              and(
                eq(xiongbaoAccountLinks.disabled, true),
                lt(
                  xiongbaoAccountLinks.checkedAt,
                  new Date(at - DISABLED_RECHECK_MS),
                ),
              ),
              and(
                eq(xiongbaoAccountLinks.disabled, false),
                or(
                  lt(
                    xiongbaoAccountLinks.checkedAt,
                    new Date(at - IDLE_RECHECK_MS),
                  ),
                  and(
                    lt(
                      xiongbaoAccountLinks.checkedAt,
                      new Date(at - RECHECK_MS),
                    ),
                    or(
                      hasLiveWork(database, xiongbaoAccountLinks.userId),
                      exists(
                        database
                          .select({ id: sessions.id })
                          .from(sessions)
                          .where(
                            and(
                              eq(sessions.userId, xiongbaoAccountLinks.userId),
                              gt(sessions.expiresAt, new Date(at)),
                            ),
                          ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )
          .orderBy(xiongbaoAccountLinks.checkedAt)
          .limit(SWEEP_BATCH),
      );
      let unreachable = 0;
      // 一个人没核对成，不耽误别人：都问完了再抛出来。
      let failed: PromiseRejectedResult | undefined;
      for (let from = 0; from < due.length; from += SWEEP_AT_ONCE) {
        const settled = await Promise.allSettled(
          due
            .slice(from, from + SWEEP_AT_ONCE)
            .map(({ accountId }) => recheck(accountId)),
        );
        for (const each of settled) {
          if (each.status === "fulfilled") continue;
          if (each.reason instanceof AccountRefusedError) continue;
          if (each.reason instanceof AccountUnreachableError) unreachable += 1;
          else failed ??= each;
        }
        // 一整批都问不到，就是账号服务不在，别把剩下的也撞一遍。
        if (unreachable >= SWEEP_AT_ONCE) break;
      }
      if (failed) throw failed.reason;
      return { checked: due.length, unreachable };
    },

    /**
     * AIGC 说这个账号变了（注销、停用、重新启用）：现在就去问一遍，按问到的办，不等巡查。通知本身不作数。
     * 这边没有这个人就答 unknown，不为他建。问不到时抛 {@link AccountUnreachableError}，巡查会再来。
     */
    async check(accountId: string): Promise<AccountStatus> {
      if (!(await linkOf(accountId))) return "unknown";
      try {
        await recheck(accountId);
        return "active";
      } catch (error) {
        if (error instanceof AccountRefusedError) return "closed";
        throw error;
      }
    },
  };
}
