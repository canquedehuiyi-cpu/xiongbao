import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { type AuditStore, commitWithAudit, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  accounts,
  revokedAccess,
  sessions,
  users,
  verifications,
  xiongbaoAccountLinks,
} from "../db/schema";
import { SELF_CLOSURE } from "../people/self-closure";
import { ACCOUNT_REVOKER } from "../platform/store";
import { letBackIn } from "../tenant/access";
import { asPlatform } from "../tenant/context";
import {
  type AccountClient,
  AccountRefusedError,
  AccountUnreachableError,
  type AccountUser,
} from "./client";
import { voidCodes } from "./codes";
import { isAccountEmail } from "./identity";
import { noteCutAt } from "./sign-in";
import { workspaceUsed } from "./workspace-use";

/**
 * 给原来用邮箱注册的人绑定熊宝账号：绑好以后，用熊宝账号登录就进他原来的工作区。
 *
 * 两边都要证明是本人，缺一不可，从不看邮箱像不像：
 * - 原来的账户：登录着，并且再输一次密码。没有密码的（第三方登录），要刚刚登录过。
 * - 熊宝账号：去 AIGC 登录一次，带回一次性票据，由服务端去换。
 * 换到以后还要本人看清账号名、点一次确认。发起、换票、确认必须是同一次登录；换到票据时口令也换新的，只交给
 * 刚从 AIGC 回来的那个浏览器，所以登录熊宝账号的和点确认的一定是同一个浏览器。
 *
 * 绑定只加一条对应关系：不动原来的密码、数据和套餐。一边已经对应着别人就拒绝，不合并、不改绑。例外有两个：
 * - 用熊宝账号登录时自动建出来、还没用过的空工作区：它让出账号，本身留着不删。
 * - 原来绑着的熊宝账号注销后过了恢复期限：它再也用不了，不换掉的话这个人就永远绑不上新的。停用的和还在期限里的
 *   不算，那还会恢复。
 */

/** 从发起到确认最多多久。 */
export const LINK_MS = 15 * 60_000;
/** 没有密码的人，登录多久以内算刚刚登录过。 */
export const FRESH_SIGN_IN_MS = 10 * 60_000;
const PASSWORD_TRIES = 5;

export type LinkRefusal =
  | "password"
  | "too_many_tries"
  | "sign_in_again"
  | "sso_required"
  | "expired"
  | "account_changed"
  | "already_linked"
  | "account_taken"
  | "account_closed"
  | "account_in_use";

export class LinkRefusedError extends Error {
  override name = "LinkRefusedError";
  constructor(readonly code: LinkRefusal) {
    super(`account link refused: ${code}`);
  }
}

/** 从 AIGC 回来时的结果；`confirm` 是等本人确认，其余是没成的原因。 */
export type LinkArrival =
  | "confirm"
  | "expired"
  | "mismatch"
  | "disabled"
  | "unavailable";
/** `token` 是记下账号后换的新口令，要交给这个浏览器。 */
type Arrived = { result: LinkArrival; token?: string };

export type LinkSession = {
  id: string;
  userId: string;
  email: string;
  createdAt: Date;
};

const attemptValue = z.object({
  sessionId: z.string(),
  account: z.object({ id: z.string(), userName: z.string() }).optional(),
});
type Attempt = z.infer<typeof attemptValue>;
const readAttempt = (value: string) => attemptValue.parse(JSON.parse(value));

/*
 * 没走完的绑定记在 Better Auth 的 `verifications` 里，每人最多一条，新的顶掉旧的。只存口令的摘要，
 * 口令本身在浏览器的 HttpOnly cookie 里。
 */
const attemptId = (userId: string) => `xiongbao-link:${userId}`;
const triesId = (userId: string) => `xiongbao-link-tries:${userId}`;
const identifierOf = (token: string) =>
  `xiongbao-link:${createHash("sha256").update(token).digest("hex")}`;
/**
 * 记下账号后换的新口令。从票据算出来：同一次回来重复几遍，答的都一样；票据只到过登录熊宝账号的那个浏览器，光有
 * 旧口令的人算不出来。
 */
const nextToken = (token: string, ticket: string) =>
  createHmac("sha256", token).update(ticket).digest("hex");

export type AccountLinking = ReturnType<typeof createAccountLinking>;

export function createAccountLinking(deps: {
  database: Database;
  client: Pick<AccountClient, "exchange" | "user">;
  /** 这个请求登录着的人，密码对不对。 */
  passwordMatches: (headers: Headers, password: string) => Promise<boolean>;
  /** 公司要求只走单点登录时不能绑：那会多出一条绕过它的登录。 */
  ssoRequired: () => Promise<boolean>;
  /** 套餐是不是跟着会员档位走（{@link workspaceUsed}）。 */
  plansFollowMembership?: boolean;
  /** 把没有原来的登录为证的任务都停下（`pauseAccountWork`）。 */
  pauseWork?: (userId: string) => Promise<unknown>;
  now?: () => Date;
}) {
  const { database } = deps;
  const now = () => deps.now?.() ?? new Date();

  /** 这个人拿着这个口令（几个里的一个）的那一次绑定，还没过期的。 */
  const live = (userId: string, ...tokens: string[]) =>
    and(
      eq(verifications.id, attemptId(userId)),
      inArray(verifications.identifier, tokens.map(identifierOf)),
      gt(verifications.expiresAt, now()),
    );

  const linkOf = async (userId: string) => {
    const [link] = await database
      .select()
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, userId))
      .limit(1);
    return link;
  };

  /** 绑着的这个账号是不是注销了、再也恢复不了。停用的才去问；问不到就当没有，照旧不让改绑。 */
  async function closedForGood(
    link: Awaited<ReturnType<typeof linkOf>>,
  ): Promise<boolean> {
    if (!link?.disabled) return false;
    try {
      return (await deps.client.user(link.accountId)).expired === true;
    } catch (error) {
      if (
        error instanceof AccountUnreachableError ||
        error instanceof AccountRefusedError
      )
        return false;
      throw error;
    }
  }

  async function hasPassword(userId: string): Promise<boolean> {
    const [credential] = await database
      .select({ password: accounts.password })
      .from(accounts)
      .where(
        and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")),
      )
      .limit(1);
    return !!credential?.password;
  }

  /** 先记一次再核对，同时猜很多个也只算得到几次。 */
  async function countTry(userId: string): Promise<void> {
    const expired = sql`${verifications.expiresAt} <= ${now()}`;
    const [tries] = await database
      .insert(verifications)
      .values({
        id: triesId(userId),
        identifier: triesId(userId),
        value: "1",
        expiresAt: new Date(now().getTime() + LINK_MS),
      })
      .onConflictDoUpdate({
        target: verifications.id,
        set: {
          value: sql`case when ${expired} then '1' else (${verifications.value}::int + 1)::text end`,
          expiresAt: sql`case when ${expired} then excluded.expires_at else ${verifications.expiresAt} end`,
        },
      })
      .returning({ value: verifications.value });
    if (Number(tries?.value) > PASSWORD_TRIES)
      throw new LinkRefusedError("too_many_tries");
  }

  return {
    /** 设置页要画的：绑着哪个账号、现在能不能绑、要不要输密码、有没有等确认的。 */
    status: (session: LinkSession, token: string | undefined) =>
      asPlatform(async () => {
        const link = await linkOf(session.userId);
        const closed = await closedForGood(link);
        const [attempt] = token
          ? await database
              .select({ value: verifications.value })
              .from(verifications)
              .where(live(session.userId, token))
              .limit(1)
          : [];
        const held = attempt && readAttempt(attempt.value);
        return {
          account: link
            ? { userName: link.userName, disabled: link.disabled, closed }
            : null,
          /** 这个工作区本来就是用熊宝账号登录时建的，没有别的登录方式要绑。 */
          native: isAccountEmail(session.email),
          ssoRequired: await deps.ssoRequired(),
          password: await hasPassword(session.userId),
          pending:
            (!link || closed) && held?.account && held.sessionId === session.id
              ? held.account
              : null,
        };
      }),

    /** 证明原来的账户是本人，答这次绑定的口令。 */
    start: (session: LinkSession, headers: Headers, password?: string) =>
      asPlatform(async () => {
        const { userId } = session;
        const link = await linkOf(userId);
        if (
          isAccountEmail(session.email) ||
          (link && !(await closedForGood(link)))
        )
          throw new LinkRefusedError("already_linked");
        if (await deps.ssoRequired())
          throw new LinkRefusedError("sso_required");
        if (await hasPassword(userId)) {
          await countTry(userId);
          if (!password || !(await deps.passwordMatches(headers, password)))
            throw new LinkRefusedError("password");
        } else if (
          session.createdAt.getTime() <
          now().getTime() - FRESH_SIGN_IN_MS
        )
          throw new LinkRefusedError("sign_in_again");
        const token = randomBytes(32).toString("hex");
        const attempt = {
          identifier: identifierOf(token),
          value: JSON.stringify({ sessionId: session.id } satisfies Attempt),
          expiresAt: new Date(now().getTime() + LINK_MS),
        };
        await database
          .insert(verifications)
          .values({ id: attemptId(userId), ...attempt })
          .onConflictDoUpdate({ target: verifications.id, set: attempt });
        await database
          .delete(verifications)
          .where(eq(verifications.id, triesId(userId)));
        return token;
      }),

    /** 这个浏览器手里有没有一次还走得下去的绑定：是这次登录发起的，也没过期。 */
    open: (session: LinkSession, token: string): Promise<boolean> =>
      asPlatform(async () => {
        const [attempt] = await database
          .select({ value: verifications.value })
          .from(verifications)
          .where(live(session.userId, token))
          .limit(1);
        return !!attempt && readAttempt(attempt.value).sessionId === session.id;
      }),

    /**
     * 从 AIGC 带着票据回来：换成账号，记在这次绑定上，等本人确认。不登录、不建用户。
     *
     * 这个浏览器要登录着发起绑定的那一次，不然不去换：不能让别人的熊宝账号记到自己发起的绑定上。记下以后
     * 答一个新口令，旧的作废。
     *
     * 只认第一个账号。后来又来一个不同的，分不清本人要绑哪一个，整次作废。没有可信的票据（undefined）就不去换：
     * 账号已经记下的照常往下走，没有的算过期。
     */
    arrive: (
      session: LinkSession,
      token: string,
      ticket: string | undefined,
    ): Promise<Arrived> =>
      asPlatform(async (): Promise<Arrived> => {
        const next = ticket ? nextToken(token, ticket) : token;
        const [open] = await database
          .select({ value: verifications.value })
          .from(verifications)
          .where(live(session.userId, token, next))
          .limit(1);
        if (!open || readAttempt(open.value).sessionId !== session.id)
          return { result: "expired" };
        let account: AccountUser | undefined;
        try {
          if (ticket) account = await deps.client.exchange(ticket);
        } catch (error) {
          if (error instanceof AccountUnreachableError)
            return { result: "unavailable" };
          if (!(error instanceof AccountRefusedError)) throw error;
          if (error.reason === "disabled") return { result: "disabled" };
          // 同一次回来又走了一遍（刷新、响应丢了重来）：票据用过了，账号已经记下的话照常往下走。
        }
        if (account?.disabled) return { result: "disabled" };
        return database.transaction(async (transaction) => {
          const [attempt] = await transaction
            .select()
            .from(verifications)
            .where(live(session.userId, token, next))
            .for("update");
          if (!attempt) return { result: "expired" };
          const value = readAttempt(attempt.value);
          if (!account) {
            if (!value.account) return { result: "expired" };
            const moved = attempt.identifier === identifierOf(next);
            return { result: "confirm", token: moved ? next : token };
          }
          if (value.account && value.account.id !== account.id) {
            await transaction
              .delete(verifications)
              .where(eq(verifications.id, attempt.id));
            return { result: "mismatch" };
          }
          const { id, userName } = account;
          await transaction
            .update(verifications)
            .set({
              identifier: identifierOf(next),
              value: JSON.stringify({
                ...value,
                account: { id, userName },
              } satisfies Attempt),
            })
            .where(eq(verifications.id, attempt.id));
          return { result: "confirm", token: next };
        });
      }),

    async cancel(session: LinkSession): Promise<void> {
      await asPlatform(() =>
        database
          .delete(verifications)
          .where(eq(verifications.id, attemptId(session.userId))),
      );
    },

    /**
     * 本人确认，绑上。`shown` 是他在页面上看到的那个账号：几个标签页可能停在不同的账号上，对不上就不绑，这次
     * 绑定也留着让他重看。整件事在一笔事务里；重复点、几个标签页一起点，答的都是同一个结果。
     */
    async confirm(
      session: LinkSession,
      token: string | undefined,
      shown: string,
    ): Promise<{ userName: string }> {
      const { userId } = session;
      const bound = await asPlatform(async () => {
        if (await deps.ssoRequired())
          throw new LinkRefusedError("sso_required");
        return linkOf(userId);
      });
      const closed = (await closedForGood(bound))
        ? bound?.accountId
        : undefined;
      // 改绑以后，断开那时该暂停却还开着的又会跑起来：先补停。
      if (closed) await deps.pauseWork?.(userId);
      const outcome = await asPlatform(() =>
        commitWithAudit(database, async (audit, transaction) => {
          const [attempt] = token
            ? await transaction
                .select({ value: verifications.value })
                .from(verifications)
                .where(live(userId, token))
                .for("update")
            : [];
          if (!attempt) {
            const [done] = await transaction
              .select()
              .from(xiongbaoAccountLinks)
              .where(eq(xiongbaoAccountLinks.userId, userId));
            if (!done || done.accountId === closed) return "expired" as const;
            return done.accountId === shown
              ? { userName: done.userName }
              : ("already_linked" as const);
          }
          const { sessionId, account } = readAttempt(attempt.value);
          const mine = sessionId === session.id;
          if (mine && account?.id !== shown) return "account_changed" as const;
          await transaction
            .delete(verifications)
            .where(eq(verifications.id, attemptId(userId)));
          if (!mine || !account) return "expired" as const;
          return claim(audit, transaction, userId, account, {
            ...deps,
            closed,
          });
        }),
      );
      if (typeof outcome === "string") throw new LinkRefusedError(outcome);
      return outcome;
    },
  };
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 接下来这笔事务里的语句换到谁的帧里跑。事务一结束就失效。 */
export const actAs = (transaction: Transaction, tenant: string) =>
  transaction.execute(sql`select set_config('app.tenant_id', ${tenant}, true)`);

/**
 * 把账号对应到这个人。每个人、每个账号都只能有一条对应，由表上的主键和唯一约束把关；抢输了就重看一遍
 * 是谁占着，再决定是同一件事还是冲突。
 */
async function claim(
  audit: AuditStore,
  transaction: Transaction,
  userId: string,
  account: { id: string; userName: string },
  options: {
    plansFollowMembership?: boolean;
    /** 这个人原来绑着、已经注销的账号：换掉它。 */
    closed?: string | undefined;
  },
): Promise<{ userName: string } | LinkRefusal> {
  const { userName } = account;
  let replaced = false;
  for (let round = 0; round < 5; round += 1) {
    const held = await transaction
      .select()
      .from(xiongbaoAccountLinks)
      .where(
        or(
          eq(xiongbaoAccountLinks.userId, userId),
          eq(xiongbaoAccountLinks.accountId, account.id),
        ),
      )
      .for("update");
    const mine = held.find((link) => link.userId === userId);
    if (mine?.accountId === account.id) return { userName };
    if (mine && mine.accountId !== options.closed) return "already_linked";
    const holder = held.find((link) => link !== mine);
    if (holder) {
      const refused = await release(transaction, holder.userId, options);
      if (refused) return refused;
    }
    // 上面都放行了才换，中途拒绝的话原来那条不动。
    if (mine) {
      // 断开它的那个版本还不记时刻的，换掉以前补上，和恢复时一样（`service.ts`）。
      if (mine.disabled)
        await noteCutAt(transaction, userId, mine.checkedAt.getTime());
      await transaction
        .delete(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, userId));
      replaced = true;
    }
    const [linked] = await transaction
      .insert(xiongbaoAccountLinks)
      .values({ tenantId: userId, userId, accountId: account.id, userName })
      .onConflictDoNothing()
      .returning({ userId: xiongbaoAccountLinks.userId });
    if (!linked) continue;
    // 绑定以前他没有熊宝这条路，没记来源的登录（升级前登的）就只能是原来的；绑上以后就分不清了，趁现在记下。
    if (!replaced)
      await transaction
        .update(sessions)
        .set({ signedInWith: "own" })
        .where(and(eq(sessions.userId, userId), isNull(sessions.signedInWith)));
    await actAs(transaction, userId);
    await recordAuditEvent(audit, {
      eventType: "identity.linked",
      targetType: "identity_link",
      targetId: userId,
      actorUserId: userId,
      payload: {
        actor: userId,
        provider: "xiongbao-account",
        ...(holder ? { releasedEmptyWorkspace: holder.userId } : {}),
        ...(replaced ? { replacedClosedAccount: options.closed } : {}),
      },
    });
    return { userName };
  }
  throw new Error("account link kept changing hands");
}

/**
 * 让一个自动建出来、还没用过的工作区把账号让出来。它的用户和内容都留着，只是登录不了；这个账号以后没了
 * 对应，会再回到它。别人的、用过的、管理员停用的都不动，答拒绝的原因。
 *
 * 先锁住那个用户：正在写的内容多半有外键指着他，等它写完再看用没用过。没有外键的表等不到，同一刻在另一个
 * 浏览器里写的可能漏看；内容不会丢，审计里的 `releasedEmptyWorkspace` 记着在哪个工作区。
 */
async function release(
  transaction: Transaction,
  userId: string,
  options: { plansFollowMembership?: boolean },
): Promise<LinkRefusal | undefined> {
  const [holder] = await transaction
    .select({ email: users.email, revokedBy: revokedAccess.revokedBy })
    .from(users)
    .leftJoin(
      revokedAccess,
      eq(revokedAccess.email, sql`lower(${users.email})`),
    )
    .where(eq(users.id, userId))
    .for("update", { of: users });
  if (!holder || !isAccountEmail(holder.email)) return "account_taken";
  const closed = holder.revokedBy === SELF_CLOSURE;
  if (holder.revokedBy && !closed && holder.revokedBy !== ACCOUNT_REVOKER)
    return "account_taken";
  await actAs(transaction, userId);
  const used = await workspaceUsed(transaction, userId, options);
  await actAs(transaction, "platform");
  if (used) return "account_in_use";
  // 本人注销过的只有管理员能恢复。空的才这样说：用过的恢复了也绑不上，不叫人白跑一趟。
  if (closed) return "account_closed";
  await transaction
    .delete(xiongbaoAccountLinks)
    .where(eq(xiongbaoAccountLinks.userId, userId));
  // 账号以前停用过、这边还没来得及恢复的：刚换到票据，说明它好着，别把旧的停用留在这里。
  if (holder.revokedBy)
    // 停用前发出去的、排着的一起作废（`letBackIn`）。
    await letBackIn(
      transaction as unknown as Database,
      userId,
      async (within) => {
        const lifted = await within
          .delete(revokedAccess)
          .where(
            and(
              eq(revokedAccess.email, holder.email.toLowerCase()),
              eq(revokedAccess.revokedBy, ACCOUNT_REVOKER),
            ),
          )
          .returning({ email: revokedAccess.email });
        return lifted.length > 0;
      },
    );
  await transaction.delete(sessions).where(eq(sessions.userId, userId));
  await voidCodes(transaction, userId);
  return undefined;
}
