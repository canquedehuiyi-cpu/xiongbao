/**
 * Somebody closing their own account.
 *
 * It stops everything at once and erases no content. The account is refused at sign-in from then on,
 * every session ends, scheduled work is switched off, and whatever asks `revoked_access` before acting
 * (the task queue, devices, every turn nobody typed) stops with it: the same freeze an administrator's
 * suspension is (`platform/store.ts`), under a mark of its own so the two can be told apart.
 *
 * WHAT RESTORING DOES NOT BRING BACK, as when an administrator removes somebody. The outside accounts
 * they connected are disconnected, because nobody is left who could do it. And the database takes them
 * out of the shared groups the moment the address is refused (`xiongbao_team_revoked_leaves`): a group
 * they started goes to another member, and one with nobody else in it is put away. The screen says both.
 *
 * NO ERASURE HAPPENS HERE, and nothing here or on the screen says it does. How long data is kept and how it
 * is erased is the operator's to decide and to write in the privacy policy; until there is such a rule, a
 * closed account is a request an administrator can see on the People screen, act on, or undo.
 */
import { and, eq, isNull, like, or, sql } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import { emailDomainAllowed } from "../auth/email-domain";
import type { AppVariables } from "../auth/guards";
import { isConfiguredAdmin } from "../auth/roles";
import { SCIM_REVOKED_BY_PREFIX } from "../auth/scim";
import type { Database } from "../db/client";
import {
  accounts,
  revokedAccess,
  routines,
  sessions,
  ssoProviders,
  userRoles,
  users,
  xiongbaoAccountLinks,
} from "../db/schema";
import { ACCOUNT_REVOKER } from "../platform/store";
import { asPlatform } from "../tenant/context";
import { ACCOUNT_METHOD, isAccountEmail } from "../xiongbao-account/identity";
import { SELF_CLOSURE } from "./self-closure";
import type { PeopleStore } from "./store";

/** Why an account cannot be closed by its own person. */
export type ClosureRefusal = "configured_admin" | "last_admin";

const REFUSALS: Record<ClosureRefusal, string> = {
  configured_admin:
    "你的邮箱写在部署配置的管理员名单（INITIAL_ADMIN_EMAILS）里，不能在这里注销。请先从名单里去掉它。",
  last_admin:
    "你是这里唯一还能登录的管理员。请先在「团队管理 › 成员」里把另一个能登录的人设为管理员，再注销。",
};

export type ClosureStore = {
  /** What stands in the way, and whether a password has to be typed to go on. */
  status(
    userId: string,
  ): Promise<{ refusal: ClosureRefusal | null; needsPassword: boolean }>;
  passwordMatches(userId: string, password: string): Promise<boolean>;
  /** Close it. Answers the refusal instead when one came up in the meantime. */
  close(userId: string): Promise<ClosureRefusal | null>;
  /** Disconnect what they had connected. After the closure, which stands whether or not this works. */
  retire(userId: string): Promise<void>;
};

export function createClosureStore(
  database: Database,
  people: Pick<PeopleStore, "find" | "retireOwned">,
  verify: (input: { hash: string; password: string }) => Promise<boolean>,
  /** Which ways in are open here, for telling an administrator who can still sign in from one who cannot. */
  ways: {
    /** The domains an address has to be of, except a 熊宝 account's own; none is no opinion. */
    allowedEmailDomains?: readonly string[];
    /** The providers and 熊宝 accounts connected here. Left out, any that somebody once used counts. */
    providers?: readonly string[];
    /** Let in whatever is closed (`decideSignInMethod`). */
    initialAdminEmails?: readonly string[];
    /** Only 熊宝 accounts may sign in. */
    accountOnly?: boolean;
    /** Only the company's own identity provider may. Asked each time: an administrator switches it. */
    ssoRequired?: () => Promise<boolean>;
  } = {},
): ClosureStore {
  const passwordHash = async (userId: string) => {
    const [row] = await database
      .select({ hash: accounts.password })
      .from(accounts)
      .where(
        and(eq(accounts.userId, userId), eq(accounts.providerId, "credential")),
      )
      .limit(1);
    return row?.hash ?? undefined;
  };

  /**
   * An administrator can only go while another one who can still sign in stays. One with no way to sign
   * in is not one: `dev-local-user`, which a deployment that began on one machine still has, is an
   * administrator with no password and no provider; so is one whose address is of a domain not let in any
   * more, or whose provider has been taken out of the configuration. A 熊宝 account that is not disabled
   * (`linked`) is a way in, and where it is the only one, a password is not. While the company's own
   * sign-in is required, only that is, by the rule `sso-required.ts` ends sessions with, and the 熊宝
   * account of somebody who never had another way in (`decideSignInMethod` lets it through).
   */
  const isLastAdmin = async (
    reader: Pick<Database, "select">,
    userId: string,
    { linked, sso }: { linked: ReadonlySet<string>; sso: boolean },
  ): Promise<boolean> => {
    const admins = await reader
      .select({
        id: users.id,
        email: users.email,
        methods: sql<string[]>`array(
          select ${accounts.providerId} from ${accounts} where ${accounts.userId} = ${users.id}
        )`,
        company: sql<boolean>`exists (
          select 1 from ${accounts}
          join ${ssoProviders} on ${ssoProviders.providerId} = ${accounts.providerId}
          where ${accounts.userId} = ${users.id}
        )`,
      })
      .from(users)
      .innerJoin(
        userRoles,
        and(eq(userRoles.userId, users.id), eq(userRoles.role, "admin")),
      )
      .leftJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .where(isNull(revokedAccess.email));
    const connected = (method: string) =>
      ways.providers === undefined || ways.providers.includes(method);
    const signsIn = (admin: (typeof admins)[number]) => {
      if (
        !isAccountEmail(admin.email) &&
        !emailDomainAllowed(admin.email, ways.allowedEmailDomains ?? [])
      )
        return false;
      const ownWay =
        admin.company ||
        admin.methods.some(
          (method) => method === "credential" || connected(method),
        );
      if (
        ownWay &&
        isConfiguredAdmin(admin.email, ways.initialAdminEmails ?? [])
      )
        return true;
      const bear = linked.has(admin.id) && connected(ACCOUNT_METHOD);
      if (sso) return admin.company || (bear && isAccountEmail(admin.email));
      return bear || (ownWay && !ways.accountOnly);
    };
    return (
      admins.some((admin) => admin.id === userId) &&
      !admins.some((admin) => admin.id !== userId && signsIn(admin))
    );
  };

  /** Administrators a 熊宝 account signs in. Links are their person's own rows, so this asks as nobody. */
  const linkedAdmins = async (): Promise<ReadonlySet<string>> =>
    new Set(
      (
        await asPlatform(() =>
          database
            .select({ id: xiongbaoAccountLinks.userId })
            .from(xiongbaoAccountLinks)
            .innerJoin(
              userRoles,
              and(
                eq(userRoles.userId, xiongbaoAccountLinks.userId),
                eq(userRoles.role, "admin"),
              ),
            )
            .where(eq(xiongbaoAccountLinks.disabled, false)),
        )
      ).map(({ id }) => id),
    );

  /** What the last-administrator rule goes by. Asked as nobody, so before the closing transaction. */
  const waysIn = async () => ({
    linked: await linkedAdmins(),
    sso: (await ways.ssoRequired?.()) === true,
  });

  /** Fixed while the server runs, so it is asked before the transaction and not again inside it. */
  const isConfigured = async (userId: string): Promise<boolean> =>
    (await people.find(userId))?.configuredAdmin === true;

  return {
    async status(userId) {
      return {
        refusal: (await isConfigured(userId))
          ? "configured_admin"
          : (await isLastAdmin(database, userId, await waysIn()))
            ? "last_admin"
            : null,
        needsPassword: (await passwordHash(userId)) !== undefined,
      };
    },

    async passwordMatches(userId, password) {
      const hash = await passwordHash(userId);
      return hash !== undefined && (await verify({ hash, password }));
    },

    async close(userId) {
      if (await isConfigured(userId)) return "configured_admin";
      const open = await waysIn();
      return database.transaction(async (tx) => {
        // One at a time, so the last two administrators cannot both leave at once.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended('xiongbao.account-closure', 0))`,
        );
        if (await isLastAdmin(tx, userId, open)) return "last_admin";
        const [user] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        if (!user) return null;
        await tx
          .insert(revokedAccess)
          .values({
            email: user.email.trim().toLowerCase(),
            revokedBy: SELF_CLOSURE,
          })
          // Written over a ban of their 熊宝 account or of the company directory, which that side lifts
          // again by itself and would let them back in. An administrator's stays the administrator's.
          .onConflictDoUpdate({
            target: revokedAccess.email,
            set: { revokedBy: SELF_CLOSURE, revokedAt: sql`now()` },
            setWhere: or(
              eq(revokedAccess.revokedBy, ACCOUNT_REVOKER),
              like(revokedAccess.revokedBy, `${SCIM_REVOKED_BY_PREFIX}%`),
            ),
          });
        await tx.delete(sessions).where(eq(sessions.userId, userId));
        await tx
          .update(routines)
          .set({ enabled: false, updatedAt: new Date() })
          .where(eq(routines.tenantId, userId));
        return null;
      });
    },

    retire: (userId) => people.retireOwned(userId, SELF_CLOSURE),
  };
}

/** Wrong passwords somebody may type here before they have to wait. */
const PASSWORD_TRIES = 5;
const PASSWORD_WAIT_MS = 15 * 60_000;

export function createClosureRoutes(
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  store: ClosureStore | undefined,
  auditStore?: AuditStore,
  now: () => number = Date.now,
) {
  const routes = new Hono<{ Variables: AppVariables }>();
  /*
   * A signed-in browser somebody else sits down at must not become a place to guess the password, which
   * the sign-in form limits and this route is not behind. In this process only: a deployment with
   * several gets a few more tries, which changes nothing about guessing.
   */
  const misses = new Map<string, { count: number; until: number }>();
  const unavailable = {
    error: "这里的账号由你的组织统一管理，请联系管理员注销。",
  };

  routes.get("/", requireUser, async (context) => {
    if (!store) return context.json({ available: false });
    const { refusal, needsPassword } = await store.status(context.var.actor.id);
    return context.json({
      available: true,
      needsPassword,
      refusal: refusal && REFUSALS[refusal],
    });
  });

  routes.post("/", requireUser, async (context) => {
    if (!store) return context.json(unavailable, 409);
    const { actor } = context.var;
    const body = (await context.req.json().catch(() => null)) as {
      email?: unknown;
      password?: unknown;
    } | null;
    if (
      typeof body?.email !== "string" ||
      body.email.trim().toLowerCase() !== actor.email.trim().toLowerCase()
    )
      return context.json({ error: "请输入你登录用的邮箱来确认。" }, 400);

    const { refusal, needsPassword } = await store.status(actor.id);
    if (refusal) return context.json({ error: REFUSALS[refusal] }, 409);
    if (needsPassword) {
      const missed = misses.get(actor.id);
      const count = missed && missed.until > now() ? missed.count : 0;
      if (count >= PASSWORD_TRIES)
        return context.json(
          { error: "密码输错的次数太多，请过 15 分钟再试。" },
          429,
        );
      // Counted before the check and taken back after a right one, so guesses sent all at once are
      // counted as they start rather than all let through before the first has been checked.
      misses.set(actor.id, {
        count: count + 1,
        until: now() + PASSWORD_WAIT_MS,
      });
      if (
        typeof body.password !== "string" ||
        !(await store.passwordMatches(actor.id, body.password))
      )
        return context.json({ error: "密码不对。" }, 403);
      misses.delete(actor.id);
    }

    const late = await store.close(actor.id);
    if (late) return context.json({ error: REFUSALS[late] }, 409);
    // The account is closed by now, and its Bots no longer run. A provider that would not answer is
    // logged for whoever runs this, and is no reason to tell the person that closing did not work.
    await store.retire(actor.id).catch((error: unknown) =>
      console.error(
        JSON.stringify({
          type: "closure-retire-failed",
          userId: actor.id,
          error: String(error),
        }),
      ),
    );
    if (auditStore)
      await recordAuditEvent(auditStore, {
        eventType: "person.closed_account",
        targetType: "person",
        targetId: actor.id,
        actorUserId: actor.id,
        payload: { email: actor.email },
      });
    return context.json({ ok: true });
  });

  return routes;
}
