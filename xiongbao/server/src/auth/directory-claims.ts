/**
 * The people the company's directory (SCIM) sends whom nothing here recognises, for an administrator to
 * settle one by one.
 *
 * The directory takes over an account when a company sign-in shows whose it is (`directory-takeover.ts`).
 * Somebody who only ever had a password or a GitHub or Google sign-in, or left and came back under a new
 * id, has shown nothing: all that is known is that an account stands at their address, and an address is
 * nobody's proof. The directory is refused, and who they are is a question only a person can answer. So
 * it is kept here, by the directory's own id, and an administrator who has checked answers it.
 *
 * The answer is about one id, one account, and what the directory said of the person at the time. When
 * any of that changes it no longer counts and the question is open again, and a "same" has to be given
 * again when the directory has not acted on it within a week, or whoever gave it is no administrator any
 * more. That an account is somebody else's goes on holding for that account whatever changes.
 *
 * It answers who somebody is and nothing else. It signs nobody in, and lifts no ban: the directory lifts
 * its own when it takes the account over with the person active, and an administrator's stands.
 */
import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { commitWithAudit, recordAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  accounts,
  type DIRECTORY_BASES,
  type DIRECTORY_DECISIONS,
  directoryClaims,
  revokedAccess,
  scimIdentityTombstones,
  scimUsers,
  sessions,
  userRoles,
  users,
} from "../db/schema";
import { directoryIdOf } from "./directory-sign-in";
import { SCIM_REVOKED_BY_PREFIX } from "./scim";

/** How long a "same" waits for the directory to ask again. Entra asks within the hour, Okta when told to. */
const SAME_FOR_MS = 7 * 24 * 3_600_000;

/**
 * How long somebody is on the list after the directory last asked. It says nothing when it stops asking,
 * and asking again puts them back. An account that is not theirs is kept, to be able to take that back.
 */
const LISTED_FOR_MS = 30 * 24 * 3_600_000;

/** How long the directory has for taking an account over before the answer can be changed again. */
const ACTING_FOR_MS = 60_000;

/** As many as an administrator is shown at once, those still to be answered first. */
const SHOWN = 100;
/** As many as are looked at for that. Which answers still count is not something to ask in SQL. */
const CONSIDERED = 1_000;

/** Sign-ins that are no company's. What any other calls somebody is worth comparing. */
const PERSONAL_PROVIDERS = new Set(["credential", "google", "github"]);

export type DirectoryDecision = (typeof DIRECTORY_DECISIONS)[number];
export type DirectoryBasis = (typeof DIRECTORY_BASES)[number];

/** What the directory says of somebody, as far as it helps tell who they are. */
export type DirectoryPerson = {
  /** The directory's own id for them. Never an address. */
  externalId: string;
  email: string;
  userName: string;
  displayName: string;
  active: boolean;
  details: DirectoryDetails;
};

const DETAILS = ["title", "department", "employeeNumber"] as const;
export type DirectoryDetails = {
  [Detail in (typeof DETAILS)[number]]?: string;
};

type Executor = Pick<Database, "select" | "insert" | "update">;
type ClaimRow = typeof directoryClaims.$inferSelect;

const digest = (facts: unknown): string =>
  createHash("sha256").update(JSON.stringify(facts)).digest("hex");

/**
 * What a decision was about. `active` is left out: it changes on the day somebody starts or leaves,
 * and not who they are.
 */
const aboutOf = (
  row: Pick<
    ClaimRow,
    "userId" | "email" | "userName" | "displayName" | "details"
  >,
): string =>
  digest([
    row.userId,
    row.email,
    row.userName,
    row.displayName,
    ...DETAILS.map((detail) => row.details[detail] ?? null),
  ]);

const LAPSES = ["changed", "expired", "decider"] as const;
export type DirectoryLapse = (typeof LAPSES)[number];

/** Why a decision on file no longer counts, or null while it does. */
function lapsed(
  row: ClaimRow,
  /** Whether whoever decided could still decide it now. */
  deciderStands: boolean,
  now: Date,
): DirectoryLapse | null {
  // Written in place of the digest once the directory met an answer that no longer counted: it does
  // not count again because the directory goes back to what it said before.
  const before = LAPSES.find((lapse) => lapse === row.decidedAbout);
  if (before) return before;
  if (row.decidedAbout !== aboutOf(row)) return "changed";
  if (row.decision !== "same" || !row.decidedAt) return null;
  if (!deciderStands) return "decider";
  return now.getTime() - row.decidedAt.getTime() > SAME_FOR_MS
    ? "expired"
    : null;
}

/** Whether whoever gave the answer is an administrator now, and has not been removed since. */
const deciderStands = sql<boolean>`exists (
  select 1 from ${users} as decider
  join ${userRoles} on ${userRoles.userId} = decider.id and ${userRoles.role} = 'admin'
  where decider.id = ${directoryClaims.decidedBy}
    and not exists (select 1 from ${revokedAccess} where ${revokedAccess.email} = lower(decider.email)))`;

/** One of them, with both sides an administrator has to compare. */
export type DirectoryClaim = {
  id: string;
  /** Of everything below. An answer names the one it was given to, and is refused when it has changed. */
  version: string;
  firstAskedAt: string;
  lastAskedAt: string;
  directory: DirectoryPerson;
  account: {
    userId: string;
    email: string;
    name: string | null;
    createdAt: string;
    lastSignedInAt: string | null;
    /** Whether anybody ever proved the address is theirs. A password sign-up does not. */
    emailVerified: boolean;
    admin: boolean;
    /** How they sign in: `credential` is a password. */
    providers: string[];
    /**
     * What their company sign-ins call them, in the directory's own form. Another id than the
     * directory sent speaks against its being the same person. The same one speaks for it, though not
     * much: had it come by the directory's own sign-in, nobody would have to be asked. Whichever they
     * are, they go on opening the account once it is confirmed.
     */
    companySignIns: { providerId: string; id: string }[];
    revokedBy: "directory" | "administrator" | null;
    /** What the directory called them before it deleted or stopped them, for somebody who came back. */
    formerIds: string[];
  };
  /**
   * The directory still has this account under another id, and can have it only once. Not when it is
   * that very entry that it wants to give the id.
   */
  held: { externalId: string | null; active: boolean } | null;
  /** Whether it is that entry of somebody it stopped that the directory wants to give them. */
  inherits: boolean;
  decision: {
    answer: DirectoryDecision;
    by: { id: string; name: string | null };
    at: string;
    basis: DirectoryBasis;
    note: string;
    /** Until when the directory can act on a "same". */
    until: string | null;
    /** Why it no longer counts and is to be answered again. */
    lapsed: DirectoryLapse | null;
  } | null;
};

export type DirectoryClaimAnswer = {
  id: string;
  version: string;
  decision: DirectoryDecision;
  basis: DirectoryBasis;
  note: string;
  /** The administrator. */
  by: string;
};

/**
 * `gone`: taken over meanwhile, or never there. `stale`: not what the administrator was looking at.
 * `settled`: somebody has answered, and that has to be taken back first. `acting`: the directory is
 * taking the account over at this moment.
 */
export type DirectoryClaimRefusal =
  | "gone"
  | "stale"
  | "held"
  | "settled"
  | "acting"
  | "undecided";

export function createDirectoryClaims(
  database: Database,
  /** The SCIM connection this deployment has (`SCIM_CONNECTION_ID`). */
  connectionId: string,
  now: () => Date = () => new Date(),
) {
  /** The database, or the transaction a caller has open. */
  type Statements = Pick<Database, "select" | "update">;

  const theClaim = (externalId: string) =>
    and(
      eq(directoryClaims.connectionId, connectionId),
      eq(directoryClaims.externalId, externalId),
    );

  /**
   * Somebody nothing here recognises was sent by the directory. Kept for an administrator, and
   * answered with whose account it is when one has settled that.
   *
   * `unsettled`: an administrator found them here once, and has to look again. `declined`: the account
   * at their address is somebody else's. `unknown`: no such word, which with nobody at their address
   * makes them somebody new.
   */
  async function ask(
    person: DirectoryPerson,
    /** Whose account stands at their address, if anybody's. */
    holderId: string | undefined,
    /** The directory's own entry for that account, when it wants to give that the id (`returns`). */
    entryId: string | null = null,
  ): Promise<
    { userId: string; by: string } | "unsettled" | "declined" | "unknown"
  > {
    const said = {
      email: person.email,
      userName: person.userName,
      displayName: person.displayName,
      active: person.active,
      details: person.details,
      entryId,
      lastAskedAt: now(),
    };
    // One statement, so that an answer given at this very moment is neither lost nor overwritten.
    const [row] = holderId
      ? await database
          .insert(directoryClaims)
          .values({
            connectionId,
            externalId: person.externalId,
            userId: holderId,
            firstAskedAt: said.lastAskedAt,
            ...said,
          })
          .onConflictDoUpdate({
            target: [directoryClaims.connectionId, directoryClaims.externalId],
            set: { userId: holderId, ...said },
          })
          .returning()
      : await database
          .update(directoryClaims)
          .set(said)
          .where(theClaim(person.externalId))
          .returning();
    if (holderId && row?.notTheirs.includes(holderId)) return "declined";
    return row ? actOn(row, database) : "unknown";
  }

  /** Whether the directory may act on what was answered, and if so that it is about to. */
  async function actOn(
    /** With what the directory says of the person now. */
    row: ClaimRow,
    executor: Statements,
  ): Promise<{ userId: string; by: string } | "unsettled" | "unknown"> {
    if (row.decision !== "same" || !row.decidedBy) return "unknown";
    const [decider] = await executor
      .select({ stands: deciderStands })
      .from(directoryClaims)
      .where(eq(directoryClaims.id, row.id));
    const lapse = lapsed(row, decider?.stands === true, now());
    if (lapse) {
      await executor
        .update(directoryClaims)
        .set({ decidedAbout: lapse })
        .where(
          and(
            eq(directoryClaims.id, row.id),
            eq(directoryClaims.decidedAt, row.decidedAt as Date),
          ),
        );
      return "unsettled";
    }
    /*
     * From here the directory takes the account over, in a transaction of its own that has not begun.
     * Said here, in one statement with a last look at the answer, so that an administrator taking it
     * back meanwhile is told that it is too late, and one who already has is heeded.
     */
    const [acting] = await executor
      .update(directoryClaims)
      .set({ actingSince: now() })
      .where(
        and(
          eq(directoryClaims.id, row.id),
          eq(directoryClaims.decision, "same"),
          eq(directoryClaims.decidedBy, row.decidedBy),
          eq(directoryClaims.decidedAbout, aboutOf(row)),
        ),
      )
      .returning({ id: directoryClaims.id });
    return acting ? { userId: row.userId, by: row.decidedBy } : "unsettled";
  }

  /**
   * Whether the directory's person may have this account back, whom it had stopped under another id:
   * an administrator found them to be one person. For inside the directory's own transaction, so
   * nothing is written that could wait for it: what it asks is put down by `ask`, afterwards.
   */
  async function returns(
    person: DirectoryPerson,
    userId: string,
    executor: Statements,
  ): Promise<{ by: string } | "unsettled" | "unknown"> {
    const [row] = await executor
      .select()
      .from(directoryClaims)
      .where(theClaim(person.externalId))
      .limit(1);
    if (row?.userId !== userId) return "unknown";
    const answered = await actOn({ ...row, ...person }, executor);
    return typeof answered === "object" ? { by: answered.by } : answered;
  }

  /**
   * That the directory is about to take this account over because the company sign-in on it carries
   * their id, unless an administrator found that it is somebody else's. An answer given from now on
   * would come too late.
   */
  async function proves(externalId: string, userId: string): Promise<boolean> {
    const theirs = sql`${userId} = any(${directoryClaims.notTheirs})`;
    const [row] = await database
      .update(directoryClaims)
      .set({
        actingSince: sql`case when ${theirs} then ${directoryClaims.actingSince} else ${now().toISOString()}::timestamptz end`,
      })
      .where(theClaim(externalId))
      .returning({ notTheirs: directoryClaims.notTheirs });
    return !row?.notTheirs.includes(userId);
  }

  /**
   * What administrators have said about the directory's person with this id: whose accounts are not
   * theirs, and which one is, as long as the directory has yet to act on that and still asks.
   */
  async function settled(
    externalId: string,
    executor: Statements = database,
  ): Promise<{ notTheirs: readonly string[]; theirs: string | undefined }> {
    const [row] = await executor
      .select({
        notTheirs: directoryClaims.notTheirs,
        decision: directoryClaims.decision,
        userId: directoryClaims.userId,
        lastAskedAt: directoryClaims.lastAskedAt,
      })
      .from(directoryClaims)
      .where(theClaim(externalId))
      .limit(1);
    const waiting =
      row?.decision === "same" &&
      now().getTime() - row.lastAskedAt.getTime() <= LISTED_FOR_MS;
    return {
      notTheirs: row?.notTheirs ?? [],
      theirs: waiting ? row.userId : undefined,
    };
  }

  /**
   * Whether an administrator confirmed that this account is the directory's person with this id, and
   * the directory has taken it over since.
   */
  async function confirmed(
    userId: string,
    externalId: string,
  ): Promise<boolean> {
    const [row] = await database
      .select({ id: directoryClaims.id })
      .from(directoryClaims)
      .innerJoin(
        scimUsers,
        and(
          eq(scimUsers.connectionId, directoryClaims.connectionId),
          eq(scimUsers.externalId, directoryClaims.externalId),
          eq(scimUsers.userId, directoryClaims.userId),
        ),
      )
      .where(
        and(
          theClaim(externalId),
          eq(directoryClaims.userId, userId),
          eq(directoryClaims.decision, "same"),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  const deciders = alias(users, "deciders");
  const taken = alias(scimUsers, "taken");
  const deleted = alias(scimIdentityTombstones, "deleted");

  /** Those the directory does not have yet, both sides of each: one by id, or as many as are shown. */
  async function read(executor: Executor, id?: string) {
    const rows = await executor
      .select({
        claim: directoryClaims,
        account: {
          email: users.email,
          name: users.name,
          createdAt: users.createdAt,
          lastSignedInAt: users.lastSignedInAt,
          emailVerified: users.emailVerified,
        },
        admin: sql<boolean>`exists (select 1 from ${userRoles} where ${userRoles.userId} = ${users.id} and ${userRoles.role} = 'admin')`,
        providers: sql<
          string[]
        >`array(select distinct ${accounts.providerId} from ${accounts} where ${accounts.userId} = ${users.id} order by 1)`,
        revokedBy: revokedAccess.revokedBy,
        stoppedAs: revokedAccess.directoryId,
        formerIds: sql<
          string[]
        >`array(select ${scimIdentityTombstones.externalId} from ${scimIdentityTombstones} where ${scimIdentityTombstones.connectionId} = ${connectionId} and ${scimIdentityTombstones.userId} = ${users.id} order by ${scimIdentityTombstones.deletedAt} desc)`,
        held: {
          id: scimUsers.id,
          externalId: scimUsers.externalId,
          active: scimUsers.active,
        },
        deciderStands,
        deciderName: sql<
          string | null
        >`coalesce(${deciders.name}, ${deciders.email})`,
      })
      .from(directoryClaims)
      .innerJoin(users, eq(users.id, directoryClaims.userId))
      .leftJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .leftJoin(
        scimUsers,
        and(
          eq(scimUsers.connectionId, connectionId),
          eq(scimUsers.userId, users.id),
        ),
      )
      .leftJoin(deciders, eq(deciders.id, directoryClaims.decidedBy))
      .where(
        and(
          eq(directoryClaims.connectionId, connectionId),
          ...(id
            ? [eq(directoryClaims.id, id)]
            : [
                or(
                  gte(
                    directoryClaims.lastAskedAt,
                    new Date(now().getTime() - LISTED_FOR_MS),
                  ),
                  eq(directoryClaims.decision, "different"),
                ),
              ]),
          // Once the directory has the id, or had it and deleted it, the question is answered. Not
          // while the entry it gave the id is still stopped as somebody else.
          or(
            notExists(
              database
                .select({ one: sql`1` })
                .from(taken)
                .where(
                  and(
                    eq(taken.connectionId, directoryClaims.connectionId),
                    eq(taken.externalId, directoryClaims.externalId),
                  ),
                ),
            ),
            and(
              eq(scimUsers.id, directoryClaims.entryId),
              ne(revokedAccess.directoryId, directoryClaims.externalId),
            ),
          ),
          notExists(
            database
              .select({ one: sql`1` })
              .from(deleted)
              .where(
                and(
                  eq(deleted.connectionId, directoryClaims.connectionId),
                  eq(deleted.externalId, directoryClaims.externalId),
                ),
              ),
          ),
        ),
      )
      .orderBy(
        sql`${directoryClaims.decision} is not distinct from 'different'`,
        desc(directoryClaims.lastAskedAt),
        directoryClaims.id,
      )
      .limit(CONSIDERED);
    const signIns = rows.length
      ? await executor
          .select({
            userId: accounts.userId,
            providerId: accounts.providerId,
            accountId: accounts.accountId,
            issuer: accounts.issuer,
            idToken: accounts.idToken,
          })
          .from(accounts)
          .where(
            inArray(
              accounts.userId,
              rows.map(({ claim }) => claim.userId),
            ),
          )
          .orderBy(accounts.accountId)
      : [];
    return rows.map(({ claim: row, held: entry, ...rest }): DirectoryClaim => {
      const theirEntry = entry !== null && entry.id === row.entryId;
      const held = theirEntry ? null : entry;
      const formerId = theirEntry && (rest.stoppedAs ?? entry.externalId);
      const formerIds = [...(formerId ? [formerId] : []), ...rest.formerIds];
      const companySignIns = signIns
        .filter(
          (one) =>
            one.userId === row.userId &&
            !PERSONAL_PROVIDERS.has(one.providerId),
        )
        .map((one) => ({
          providerId: one.providerId,
          id: directoryIdOf(one),
        }));
      const shown = {
        directory: {
          externalId: row.externalId,
          email: row.email,
          userName: row.userName,
          displayName: row.displayName,
          active: row.active,
          details: row.details as DirectoryDetails,
        },
        account: {
          userId: row.userId,
          email: rest.account.email,
          name: rest.account.name,
          createdAt: rest.account.createdAt.toISOString(),
          lastSignedInAt: rest.account.lastSignedInAt?.toISOString() ?? null,
          emailVerified: rest.account.emailVerified,
          admin: rest.admin,
          providers: rest.providers,
          companySignIns,
          revokedBy: !rest.revokedBy
            ? null
            : rest.revokedBy.startsWith(SCIM_REVOKED_BY_PREFIX)
              ? ("directory" as const)
              : ("administrator" as const),
          formerIds,
        },
        held: held && { externalId: held.externalId, active: held.active },
        inherits: theirEntry,
        decision:
          row.decision && row.decidedBy && row.decidedAt && row.basis
            ? {
                answer: row.decision,
                by: { id: row.decidedBy, name: rest.deciderName },
                at: row.decidedAt.toISOString(),
                basis: row.basis,
                note: row.note ?? "",
                until:
                  row.decision === "same"
                    ? new Date(
                        row.decidedAt.getTime() + SAME_FOR_MS,
                      ).toISOString()
                    : null,
                lapsed: lapsed(row, rest.deciderStands, now()),
              }
            : null,
      };
      // Signing in again is not a change to who they are, and must not undo an answer being typed.
      const { lastSignedInAt: _, ...account } = shown.account;
      return {
        id: row.id,
        version: digest([
          shown.directory,
          account,
          shown.held,
          shown.inherits,
          shown.decision,
        ]),
        firstAskedAt: row.firstAskedAt.toISOString(),
        lastAskedAt: row.lastAskedAt.toISOString(),
        ...shown,
      };
    });
  }

  async function list(): Promise<{ claims: DirectoryClaim[]; more: boolean }> {
    const claims = await read(database);
    const open = ({ decision }: DirectoryClaim) =>
      !decision || decision.lapsed !== null;
    return {
      claims: [
        ...claims.filter(open),
        ...claims.filter((claim) => !open(claim)),
      ].slice(0, SHOWN),
      more: claims.length > SHOWN,
    };
  }

  /** The claim as the administrator saw it, held still for the rest of the transaction. */
  async function hold(
    transaction: Executor,
    { id, version }: { id: string; version: string },
  ): Promise<DirectoryClaim | DirectoryClaimRefusal> {
    const [row] = await transaction
      .select({ actingSince: directoryClaims.actingSince })
      .from(directoryClaims)
      .where(eq(directoryClaims.id, id))
      .for("update");
    const [claim] = row ? await read(transaction, id) : [];
    if (!claim) return "gone";
    const acting =
      row?.actingSince &&
      now().getTime() - row.actingSince.getTime() < ACTING_FOR_MS;
    if (acting) return "acting";
    return claim.version === version ? claim : "stale";
  }

  /** The accounts that are not theirs, with this one among them or no longer. */
  const notTheirsWith = (userId: string) =>
    sql`array_append(array_remove(${directoryClaims.notTheirs}, ${userId}), ${userId})`;
  const notTheirsWithout = (userId: string) =>
    sql`array_remove(${directoryClaims.notTheirs}, ${userId})`;

  /**
   * Take the person out of an account that is somebody else's: their company sign-in, which would go on
   * naming this account whichever one becomes theirs, and with it every session there, since a session
   * does not say which sign-in began it and goes on for as long as it is used.
   */
  async function disconnect(
    transaction: Pick<Database, "select" | "delete">,
    { account, directory }: DirectoryClaim,
  ): Promise<string[]> {
    const theirs = (
      await transaction
        .select()
        .from(accounts)
        .where(eq(accounts.userId, account.userId))
    ).filter(
      (one) =>
        !PERSONAL_PROVIDERS.has(one.providerId) &&
        directoryIdOf(one) === directory.externalId,
    );
    if (theirs.length === 0) return [];
    await transaction.delete(accounts).where(
      inArray(
        accounts.id,
        theirs.map(({ id }) => id),
      ),
    );
    await transaction
      .delete(sessions)
      .where(eq(sessions.userId, account.userId));
    return theirs.map(({ providerId }) => providerId);
  }

  const onTheTrail = (claim: DirectoryClaim, by: string) => ({
    targetType: "person" as const,
    targetId: claim.account.userId,
    actorUserId: by,
    payload: {
      email: claim.account.email,
      externalId: claim.directory.externalId,
      // What was compared, because the rows it was read from go on changing.
      directory: claim.directory,
      account: claim.account,
      ...(claim.account.userId === by ? { own: true } : {}),
    },
  });

  /** An administrator's answer, in one transaction with its line on the trail. */
  async function answer(
    given: DirectoryClaimAnswer,
  ): Promise<DirectoryClaimRefusal | "answered"> {
    return commitWithAudit(database, async (audit, transaction) => {
      const claim = await hold(transaction, given);
      if (typeof claim === "string") return claim;
      if (claim.decision && !claim.decision.lapsed) return "settled";
      const same = given.decision === "same";
      if (same && claim.held) return "held";
      await transaction
        .update(directoryClaims)
        .set({
          decision: given.decision,
          decidedBy: given.by,
          decidedAt: now(),
          decidedAbout: aboutOf({
            userId: claim.account.userId,
            ...claim.directory,
          }),
          basis: given.basis,
          note: given.note,
          notTheirs: (same ? notTheirsWithout : notTheirsWith)(
            claim.account.userId,
          ),
          actingSince: null,
        })
        .where(eq(directoryClaims.id, claim.id));
      const disconnected = same ? [] : await disconnect(transaction, claim);
      const event = onTheTrail(claim, given.by);
      await recordAuditEvent(audit, {
        eventType: same
          ? "person.directory_confirmed"
          : "person.directory_declined",
        ...event,
        payload: {
          ...event.payload,
          basis: given.basis,
          note: given.note,
          // Every session of the account ended with these.
          ...(disconnected.length > 0 ? { disconnected } : {}),
        },
      });
      return "answered";
    });
  }

  /** Take an answer back, before the directory has acted on it. */
  async function reopen(
    seen: { id: string; version: string },
    by: string,
  ): Promise<DirectoryClaimRefusal | "reopened"> {
    return commitWithAudit(database, async (audit, transaction) => {
      const claim = await hold(transaction, seen);
      if (typeof claim === "string") return claim;
      if (!claim.decision) return "undecided";
      await transaction
        .update(directoryClaims)
        .set({
          decision: null,
          decidedBy: null,
          decidedAt: null,
          decidedAbout: null,
          basis: null,
          note: null,
          notTheirs: notTheirsWithout(claim.account.userId),
          actingSince: null,
        })
        .where(eq(directoryClaims.id, claim.id));
      const event = onTheTrail(claim, by);
      await recordAuditEvent(audit, {
        eventType: "person.directory_reopened",
        ...event,
        payload: { ...event.payload, was: claim.decision },
      });
      return "reopened";
    });
  }

  return { ask, returns, proves, settled, confirmed, list, answer, reopen };
}

export type DirectoryClaims = ReturnType<typeof createDirectoryClaims>;
