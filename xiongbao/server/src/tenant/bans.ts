/**
 * WHO TOOK SOMEBODY'S ACCESS AWAY, AND WHEN THEY ARE LET BACK IN.
 *
 * Three sides can: this deployment (an administrator, or the person closing their own account), the
 * person's 熊宝 account when it is disabled, and the company directory. Each lifts its own ban only, and
 * nobody comes back while another side still has them out.
 *
 * `revoked_access` has one row per address, so it names one side at a time: this deployment before the
 * directory, the directory before the 熊宝 account. That loses nothing. Whether the other two still have
 * somebody out is read where each of them keeps it (`xiongbao_account_links.disabled`,
 * `scim_users.active`), and a ban lifted while one of them does becomes that side's.
 */
import { and, eq, gte, inArray, like, or, type SQL, sql } from "drizzle-orm";
import { SCIM_REVOKED_BY_PREFIX } from "../auth/deny-list";
import { endLiveConnections } from "../channels/events";
import type { Database } from "../db/client";
import {
  auditEvents,
  revokedAccess,
  scimConnectionBindings,
  scimUsers,
  users,
  xiongbaoAccountLinks,
} from "../db/schema";
import { accountEmail } from "../xiongbao-account/identity";
import { lockedOutByAccount } from "../xiongbao-account/sign-in";
import { letBackIn, unpairComputers } from "./access";
import { runAsTenant } from "./context";

/**
 * `revoked_access.revoked_by` 里的记号：这个人是因为熊宝账号停用而停的，不是管理员停的。账号重新启用时只
 * 解除带这个记号的停用（`xiongbao-account/service.ts`）。
 */
export const ACCOUNT_REVOKER = "xiongbao-account";
export const DIRECTORY_REVOKER = `${SCIM_REVOKED_BY_PREFIX}directory`;

/** The sides an administrator here cannot speak for. */
export type OutsideSide = "account" | "directory";
export type BanSide = "here" | OutsideSide;

const REVOKERS = {
  account: ACCOUNT_REVOKER,
  directory: DIRECTORY_REVOKER,
} as const;

export const banSide = (revokedBy: string): BanSide =>
  revokedBy === ACCOUNT_REVOKER
    ? "account"
    : revokedBy.startsWith(SCIM_REVOKED_BY_PREFIX)
      ? "directory"
      : "here";

/** A query's own handle, so that a ban can be written in the transaction its reason is written in. */
type Statements = Pick<
  Database,
  "select" | "insert" | "update" | "delete" | "execute"
>;

const normalize = (email: string) => email.trim().toLowerCase();

/**
 * Whether the 熊宝 account of somebody has them out. Only for a person who has no other way in: for one
 * who bound it to an account they already had it is one of their sign-ins, and disabling it takes
 * nothing else away.
 */
const accountHolds = (): SQL => sql`(
  lower(${users.email}) like ${accountEmail("%")} and exists (
    select 1 from ${xiongbaoAccountLinks}
    where ${xiongbaoAccountLinks.userId} = ${users.id} and ${xiongbaoAccountLinks.disabled}
  )
)`;

/**
 * Whether the company directory has them deactivated. Not where it could never say otherwise again:
 * SCIM switched off since, its connection given up, or the person deleted there. Nobody but an
 * administrator is left to let them in then.
 */
const directoryHolds = (): SQL => {
  if (!process.env.SCIM_BEARER_TOKEN?.trim()) return sql`false`;
  const connection = process.env.SCIM_CONNECTION_ID?.trim() || "directory";
  return sql`coalesce((
    select not bool_or(${scimUsers.active}) from ${scimUsers}
    where ${scimUsers.userId} = ${users.id} and ${scimUsers.connectionId} = ${connection}
      and not exists (
        select 1 from ${scimConnectionBindings}
        where ${scimConnectionBindings.connectionId} = ${connection}
          and ${scimConnectionBindings.decommissionedAt} is not null
      )
  ), false)`;
};

/** Which banned people an administrator here cannot let in, and which side has them out. */
export async function heldOutside(
  database: Database,
  userIds: readonly string[],
): Promise<Map<string, OutsideSide>> {
  if (userIds.length === 0) return new Map();
  const rows = await runAsTenant("platform", () =>
    database
      .select({
        id: users.id,
        revokedBy: revokedAccess.revokedBy,
        account: sql<boolean>`${accountHolds()}`,
        directory: sql<boolean>`${directoryHolds()}`,
      })
      .from(users)
      .innerJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .where(inArray(users.id, [...userIds])),
  );
  const held = new Map<string, OutsideSide>();
  for (const row of rows) {
    if (banSide(row.revokedBy) === "here") continue;
    if (row.directory) held.set(row.id, "directory");
    else if (row.account) held.set(row.id, "account");
  }
  return held;
}

/**
 * Write a ban down, and answer whether it is a new one. The side that names the row gives way to one
 * that goes before it, and to no other: written over an administrator's, a directory's or a 熊宝
 * account's would let the person back in when that one ends.
 *
 * A row left as it was is locked all the same until the caller's transaction ends, so a ban being
 * lifted at that moment waits, and then finds what this one was about (`liftBan`).
 *
 * What they have open is closed as the ban commits, on every instance: their pages, an answer being
 * written, a Bot's screen or terminal. Each was let in when it opened, and is not asked again until the
 * next look at who is still signed in (`recheckSignIns`), a minute away and after a quick restore.
 *
 * By address, for a caller who has just written it or reads it locked; for anybody else `banPerson`.
 */
export async function recordBan(
  database: Statements,
  email: string,
  revokedBy: string,
): Promise<boolean> {
  const side = banSide(revokedBy);
  const byAccount = eq(revokedAccess.revokedBy, ACCOUNT_REVOKER);
  const givesWay =
    side === "here"
      ? or(
          byAccount,
          like(revokedAccess.revokedBy, `${SCIM_REVOKED_BY_PREFIX}%`),
        )
      : side === "directory"
        ? byAccount
        : sql`false`;
  const written = await database
    .insert(revokedAccess)
    .values({ email: normalize(email), revokedBy })
    .onConflictDoUpdate({
      target: revokedAccess.email,
      // `revoked_at` stays: they have been out since then, whoever has them out now (`wasRemoval`).
      set: { revokedBy },
      setWhere: givesWay,
    })
    .returning({ email: revokedAccess.email });
  if (written.length === 0) return false;
  const banned = await database
    .select({ id: users.id })
    .from(users)
    .where(eq(sql`lower(${users.email})`, normalize(email)));
  for (const { id } of banned) await endLiveConnections(database, id);
  return true;
}

/**
 * The same for whoever this is now, in the caller's transaction. Their address is locked while the ban is
 * written: the company directory may be changing it at this moment, and a ban on the old one would keep
 * nobody out. Null when there is no such person.
 */
export async function banPerson(
  transaction: Statements,
  userId: string,
  revokedBy: string,
): Promise<boolean | null> {
  const [person] = await transaction
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .for("share");
  return person ? recordBan(transaction, person.email, revokedBy) : null;
}

/** What the trail has when somebody was removed for good, and when they were only stopped for a while. */
const GONE = or(
  inArray(auditEvents.eventType, [
    "person.access_revoked",
    "person.deprovisioned",
  ]),
  // The directory deactivated somebody who was suspended already: 0.2.28 wrote down no more than this.
  and(
    eq(auditEvents.eventType, "computer.terminated"),
    sql`starts_with(${auditEvents.payload}->>'by', ${SCIM_REVOKED_BY_PREFIX})`,
  ),
);
const PAUSED = and(
  eq(auditEvents.eventType, "platform.tenant_suspended"),
  // Of a 熊宝 account that was disabled, whoever's ban stood then.
  sql`${auditEvents.payload}->>'reason' is distinct from 'xiongbao_account'`,
);

/**
 * Whether a ban was, or may have been, for good, so that no computer paired before it connects again.
 *
 * Whoever removes somebody unpairs their computers there and then (`unpairComputers`). 0.2.28 and older did
 * not, and a deployment can have such a ban from before its upgrade, or from while it was rolled back. The
 * row does not tell a removal from a suspension, what the trail has since it was written does; where that
 * does not say, because it is not kept that long, it counts as a removal. Pairing a computer again puts
 * everything back, and a computer that connects by itself for somebody who had been removed cannot be
 * taken back.
 */
async function wasRemoval(
  database: Database,
  userId: string,
  ban: { email: string; revokedBy: string },
): Promise<boolean> {
  const side = banSide(ban.revokedBy);
  // A deactivation in the directory is always for good, and a disabled 熊宝 account never is.
  if (side !== "here") return side === "directory";
  const [told] = await database
    .select({
      gone: sql<boolean>`coalesce(bool_or(${GONE}), false)`,
      paused: sql<boolean>`coalesce(bool_or(${PAUSED}), false)`,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.targetType, "person"),
        eq(auditEvents.targetId, userId),
        gte(
          auditEvents.createdAt,
          database
            .select({ since: revokedAccess.revokedAt })
            .from(revokedAccess)
            .where(eq(revokedAccess.email, ban.email)),
        ),
      ),
    );
  return !told || told.gone || !told.paused;
}

export type Lifted = {
  /** Whether this side had them out, and does not any more. */
  lifted: boolean;
  /** Who has them out now, or null when they are back in. */
  heldBy: BanSide | null;
};

/**
 * Lift one side's ban. `here` is an administrator's word, which also clears away one that is written
 * down for another side and that side no longer means.
 *
 * A caller already in a transaction that changed the deny-list or the person's address passes that as
 * `database`. Null when there is no such person.
 */
export async function liftBan(
  database: Database,
  userId: string,
  side: BanSide,
): Promise<Lifted | null> {
  return runAsTenant("platform", async () => {
    const addressNow = async () => {
      const [user] = await database
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return user && normalize(user.email);
    };

    /** The other side that has them out, asked now. The one speaking says it does not. */
    const others = async (): Promise<OutsideSide | null> => {
      const [held] = await database
        .select({
          // Nested, or drizzle drops the table names of a query over one table.
          account: sql<boolean>`${accountHolds()}`,
          directory: sql<boolean>`${directoryHolds()}`,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (side !== "directory" && held?.directory) return "directory";
      if (side !== "account" && held?.account) return "account";
      return null;
    };

    /**
     * With only the 熊宝 sign-in left here, a disabled account keeps out whoever bound it too. Not written
     * on the deny-list (they are back the day the deployment has their own sign-in again), but said.
     */
    const lockedOut = async (): Promise<OutsideSide | null> => {
      const [out] = await database
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), lockedOutByAccount()));
      return out ? "account" : null;
    };

    /** The side this one's ban was written over to, once it was. */
    let handed: OutsideSide | null = null;
    for (;;) {
      const address = await addressNow();
      if (address === undefined) return null;
      const theirs = eq(revokedAccess.email, address);
      // Locked, so that this waits for a side that is at the same row in a transaction of its own, and
      // a side that finds a row which is not its own keeps the next one waiting until it has committed.
      const [ban] = await database
        .select({
          email: revokedAccess.email,
          revokedBy: revokedAccess.revokedBy,
        })
        .from(revokedAccess)
        .where(theirs)
        .limit(1)
        .for("update");
      if (!ban) {
        // The directory changed their address in between, and took the ban along.
        if ((await addressNow()) !== address) continue;
        return {
          lifted: handed !== null,
          heldBy: handed ? await lockedOut() : null,
        };
      }
      const now = banSide(ban.revokedBy);
      if (side !== "here" && now !== side && now !== handed)
        return { lifted: handed !== null, heldBy: now };

      const asRead = and(theirs, eq(revokedAccess.revokedBy, ban.revokedBy));
      const left = await others();
      if (left === now) return { lifted: handed !== null, heldBy: left };
      // Before this ban is gone, or another side's: nothing tells afterwards what it was.
      if (await wasRemoval(database, userId, ban))
        await unpairComputers(database, userId);
      if (left) {
        const passed = await database
          .update(revokedAccess)
          .set({ revokedBy: REVOKERS[left] })
          .where(asRead)
          .returning({ email: revokedAccess.email });
        // Asked again: that side may have let them back in since, and left alone a row that was not its.
        if (passed.length > 0) handed = left;
        continue;
      }
      // With what was handed out before it, so that none of that works again.
      const gone = await letBackIn(database, userId, async (transaction) => {
        const rows = await transaction
          .delete(revokedAccess)
          .where(asRead)
          .returning({ email: revokedAccess.email });
        return rows.length > 0;
      });
      // Somebody else wrote the row meanwhile: look again.
      if (!gone) continue;
      // One of the other sides may have taken their access away in between, and left the row as it was
      // because there was one.
      const since = await others();
      if (since)
        await database.transaction((transaction) =>
          banPerson(transaction, userId, REVOKERS[since]),
        );
      return { lifted: true, heldBy: since ?? (await lockedOut()) };
    }
  });
}
