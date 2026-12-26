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
import type { DBAdapter } from "better-auth";
import {
  type AnyColumn,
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
import { isDeadlock } from "../db/deadlock";
import {
  accounts,
  type DIRECTORY_BASES,
  type DIRECTORY_DECISIONS,
  directoryClaims,
  directoryStops,
  revokedAccess,
  scimIdentityTombstones,
  scimUsers,
  sessions,
  userRoles,
  users,
  xiongbaoAccountLinks,
} from "../db/schema";
import { sqlState } from "../identity/audit-failure";
import { SELF_CLOSURE } from "../people/self-closure";
import { ACCOUNT_REVOKER } from "../platform/store";
import { SCIM_REVOKED_BY_PREFIX } from "./deny-list";
import {
  asDeployment,
  evict,
  isTheirs,
  joinedAt,
  PERSONAL_PROVIDERS,
} from "./directory-eviction";
import { directoryIdOf } from "./directory-sign-in";

/** How long a "same" waits for the directory to ask again. Entra asks within the hour, Okta when told to. */
const SAME_FOR_MS = 7 * 24 * 3_600_000;

/**
 * How long somebody is on the list after the directory last asked. It says nothing when it stops asking,
 * and asking again puts them back. An account that is not theirs is kept, to be able to take that back.
 */
const LISTED_FOR_MS = 30 * 24 * 3_600_000;

/** How long the directory has for taking an account over before the answer can be changed again. */
const ACTING_FOR_MS = 60_000;

/** How long an administrator's answer waits for a row that something else has hold of. */
const WAITS_FOR = "3s";
const LOCK_NOT_AVAILABLE = "55P03";

/** For how long after putting somebody out nobody can sign in: longer than a sign-in or the answer takes. */
const PUTTING_OUT_MS = 5_000;

/** As many as an administrator is shown at once, those still to be answered first. */
const SHOWN = 100;
/** As many as are looked at for that. Which answers still count is not something to ask in SQL. */
const CONSIDERED = 1_000;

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

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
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

/** Who has somebody out, by what the deny list has down for them. */
const REVOKERS = {
  [SELF_CLOSURE]: "self",
  [ACCOUNT_REVOKER]: "xiongbao",
} as const;
const revokerOf = (revokedBy: string) =>
  revokedBy.startsWith(SCIM_REVOKED_BY_PREFIX)
    ? ("directory" as const)
    : (REVOKERS[revokedBy as keyof typeof REVOKERS] ??
      ("administrator" as const));

const LAPSES = ["changed", "expired", "decider"] as const;
export type DirectoryLapse = (typeof LAPSES)[number];

/**
 * Whether this is an administrator who can get in, asked again whenever an answer of theirs is given,
 * shown or acted on. The database lets answers lapse for good when somebody stops being one (0021), but
 * there are ways to be out that it is not told of: an address that the deny list already had.
 */
const isAdministrator = (userId: AnyColumn | string) => sql<boolean>`exists (
  select 1 from ${users} as administrator
  join ${userRoles} on ${userRoles.userId} = administrator.id and ${userRoles.role} = 'admin'
  where administrator.id = ${userId}
    and not exists (select 1 from ${revokedAccess} where ${revokedAccess.email} = lower(administrator.email)))`;

/** Why a decision on file no longer counts, or null while it does. */
function lapsed(
  row: ClaimRow,
  /** Whether whoever decided could still decide it now. */
  deciderStands: boolean,
  now: Date,
): DirectoryLapse | null {
  // Written in place of the digest once the directory met an answer that no longer counted, or whoever
  // gave it stopped being an administrator (the database does that, 0021): it does not count again
  // because the directory goes back to what it said before, or they to what they were.
  const before = LAPSES.find((lapse) => lapse === row.decidedAbout);
  if (before) return before;
  if (row.decidedAbout !== aboutOf(row)) return "changed";
  if (row.decision !== "same" || !row.decidedAt) return null;
  if (!deciderStands) return "decider";
  return now.getTime() - row.decidedAt.getTime() > SAME_FOR_MS
    ? "expired"
    : null;
}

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
    /**
     * Whether the account has a sign-in from before the company one that carries the directory's id.
     * That is what stays when it is found to be somebody else's; without one, whatever came later does.
     */
    olderSignIn: boolean;
    /** `self`: they closed the account. `xiongbao`: the 熊宝 account they came with was disabled. */
    revokedBy: "directory" | "administrator" | "self" | "xiongbao" | null;
    /** The 熊宝 account that opens it too, by its name there, and since when. */
    xiongbao: { name: string; since: string } | null;
    /**
     * What the directory called them before it deleted or stopped them, for somebody who came back:
     * first whom it stopped. An id that their entry was only given once they were out is none of theirs,
     * least of all the one that is being asked about.
     */
    formerIds: string[];
    /** The directory stopped them without an id that says who it was. */
    stoppedUnnamed: boolean;
  };
  /**
   * The directory still has this account under another id, and can have it only once. Not when it is
   * that very entry that it wants to give the id.
   */
  held: { externalId: string | null; active: boolean } | null;
  /** Whether it is the entry it has for this account that the directory wants to give them. */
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
 * `own`: nobody says of their own account that it is somebody else's. `settled`: somebody has answered,
 * and that has to be taken back first. `acting`: the directory is taking the account over at this moment.
 * `unauthorized`: they were removed, or are no administrator any more, while they were asking. `busy`:
 * something else has had hold of what this has to change for longer than it waits.
 */
export type DirectoryClaimRefusal =
  | "unauthorized"
  | "gone"
  | "stale"
  | "held"
  | "own"
  | "settled"
  | "acting"
  | "undecided"
  | "busy";

export function createDirectoryClaims(
  database: Database,
  /** The SCIM connection this deployment has (`SCIM_CONNECTION_ID`). */
  connectionId: string,
  now: () => Date = () => new Date(),
  /**
   * Stops what was arranged by the 熊宝 account that has just been taken off somebody's account, as its
   * being disabled does (`xiongbao-account/unbound.ts`). Part of the answer's transaction, and what it
   * gives back is for once that has been committed.
   */
  onUnbound?: (
    transaction: Transaction,
    userId: string,
  ) => Promise<() => Promise<void>>,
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

  /**
   * That claim, unless an administrator is answering it at this moment, which then counts as unanswered.
   * Never waited for: the directory's transaction may be waiting for this one, and hold the very person
   * the answer is about. Two that wait for each other over two connections go on for good, since the
   * database sees no more than one of them.
   */
  const free = (id: string) =>
    sql`${directoryClaims.id} = (select id from ${directoryClaims} as free where free.id = ${id} for update skip locked)`;

  /** Whether the directory may act on what was answered, and if so that it is about to. */
  async function actOn(
    /** With what the directory says of the person now. */
    row: ClaimRow,
    executor: Statements,
  ): Promise<{ userId: string; by: string } | "unsettled" | "unknown"> {
    if (row.decision !== "same" || !row.decidedBy) return "unknown";
    const [decider] = await executor
      .select({ stands: isAdministrator(directoryClaims.decidedBy) })
      .from(directoryClaims)
      .where(eq(directoryClaims.id, row.id));
    const lapse = lapsed(row, decider?.stands === true, now());
    if (lapse) {
      await executor
        .update(directoryClaims)
        .set({ decidedAbout: lapse })
        .where(
          and(
            free(row.id),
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
          free(row.id),
          eq(directoryClaims.decision, "same"),
          eq(directoryClaims.decidedBy, row.decidedBy),
          eq(directoryClaims.decidedAbout, aboutOf(row)),
          isAdministrator(directoryClaims.decidedBy),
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
   *
   * Asked in the middle of Better Auth's transactions, and so of its adapter: as many sign-ins at one
   * moment as the pool has connections would each hold one and wait for another (`deny-list.ts`).
   */
  async function settled(
    externalId: string,
    adapter: Pick<DBAdapter, "findOne">,
  ): Promise<{ notTheirs: readonly string[]; theirs: string | undefined }> {
    const row = await adapter.findOne<
      Pick<ClaimRow, "notTheirs" | "decision" | "userId" | "lastAskedAt">
    >({
      model: "directoryClaim",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "externalId", value: externalId },
      ],
    });
    const waiting =
      row?.decision === "same" &&
      now().getTime() - row.lastAskedAt.getTime() <= LISTED_FOR_MS;
    return {
      notTheirs: row?.notTheirs ?? [],
      theirs: waiting ? row.userId : undefined,
    };
  }

  /**
   * Whether an administrator found that somebody the directory has sent is not who has this account.
   * Two people have had its address then, whatever address the directory has for them now.
   */
  async function contested(
    userId: string,
    adapter: Pick<DBAdapter, "findMany">,
  ): Promise<boolean> {
    // The adapter cannot look inside a list. There are as many as administrators have answered so.
    const rows = await adapter.findMany<Pick<ClaimRow, "notTheirs">>({
      model: "directoryClaim",
      where: [
        { field: "connectionId", value: connectionId },
        { field: "notTheirs", operator: "ne", value: [] },
      ],
      limit: 100_000,
    });
    return rows.some(({ notTheirs }) => notTheirs.includes(userId));
  }

  /**
   * Whether this session was being opened while an administrator put somebody out of the account. Whoever
   * it is was let through before that, so it is ended again, and what joined the account with it.
   */
  async function overtaken(session: {
    id: string;
    userId: string;
  }): Promise<boolean> {
    const [answer] = await database
      .select({ at: directoryClaims.decidedAt })
      .from(directoryClaims)
      .where(
        and(
          sql`${session.userId} = any(${directoryClaims.notTheirs})`,
          eq(directoryClaims.decision, "different"),
          gte(
            directoryClaims.decidedAt,
            new Date(now().getTime() - PUTTING_OUT_MS),
          ),
        ),
      )
      .orderBy(directoryClaims.decidedAt)
      .limit(1);
    if (!answer?.at) return false;
    await database.delete(sessions).where(eq(sessions.id, session.id));
    await database
      .delete(accounts)
      .where(
        and(
          eq(accounts.userId, session.userId),
          gte(accounts.createdAt, answer.at),
        ),
      );
    return true;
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

  /** The 熊宝 accounts that open these people's: their own rows, so this is asked as the deployment. */
  async function boundTo(transaction: Transaction, userIds: string[]) {
    const rows = await asDeployment(transaction, () =>
      transaction
        .select({
          userId: xiongbaoAccountLinks.userId,
          name: xiongbaoAccountLinks.userName,
          since: xiongbaoAccountLinks.createdAt,
        })
        .from(xiongbaoAccountLinks)
        .where(inArray(xiongbaoAccountLinks.userId, userIds)),
    );
    return new Map(rows.map((row) => [row.userId, row]));
  }

  const deciders = alias(users, "deciders");
  const taken = alias(scimUsers, "taken");
  const deleted = alias(scimIdentityTombstones, "deleted");

  /** Those the directory does not have yet, both sides of each: one by id, or as many as are shown. */
  async function read(transaction: Transaction, id?: string) {
    const rows = await transaction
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
        former: {
          externalId: directoryStops.externalId,
          stoppedAt: directoryStops.stoppedAt,
        },
        // Without those their entry was only given once they were out.
        formerIds: sql<
          string[]
        >`array(select ${scimIdentityTombstones.externalId} from ${scimIdentityTombstones} where ${scimIdentityTombstones.connectionId} = ${connectionId} and ${scimIdentityTombstones.userId} = ${users.id} and (${directoryStops.stoppedAt} is null or ${scimIdentityTombstones.externalId} = ${directoryStops.externalId} or ${scimIdentityTombstones.deletedAt} < ${directoryStops.stoppedAt}) order by ${scimIdentityTombstones.deletedAt} desc)`,
        held: {
          id: scimUsers.id,
          externalId: scimUsers.externalId,
          active: scimUsers.active,
        },
        deciderStands: isAdministrator(directoryClaims.decidedBy),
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
      .leftJoin(directoryStops, eq(directoryStops.id, users.id))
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
          // Once the directory has the id, or has deleted it since it asked, the question is answered.
          // Not while the entry it gave the id is still somebody else's.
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
              ne(directoryStops.externalId, directoryClaims.externalId),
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
                  gte(deleted.deletedAt, directoryClaims.lastAskedAt),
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
      ? await transaction
          .select({
            userId: accounts.userId,
            providerId: accounts.providerId,
            accountId: accounts.accountId,
            issuer: accounts.issuer,
            idToken: accounts.idToken,
            createdAt: accounts.createdAt,
          })
          .from(accounts)
          .where(
            inArray(
              accounts.userId,
              rows.map(({ claim }) => claim.userId),
            ),
          )
          // Two companies' may carry the same id, and what is shown must not change by itself.
          .orderBy(accounts.accountId, accounts.id)
      : [];
    const accountsBound = await boundTo(
      transaction,
      rows.map(({ claim }) => claim.userId),
    );
    return rows.map(({ claim: row, held: entry, ...rest }): DirectoryClaim => {
      const bound = accountsBound.get(row.userId);
      const theirEntry = entry !== null && entry.id === row.entryId;
      const held = theirEntry ? null : entry;
      const before = rest.former
        ? rest.former.externalId
        : theirEntry && entry.externalId;
      const formerIds = [
        ...new Set([...(before ? [before] : []), ...rest.formerIds]),
      ];
      const own = signIns.filter(({ userId }) => userId === row.userId);
      const theirs = own.filter((one) => isTheirs(one, row.externalId));
      const companySignIns = own
        .filter(({ providerId }) => !PERSONAL_PROVIDERS.has(providerId))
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
          olderSignIn:
            theirs.length > 0 &&
            own.some((one) => one.createdAt < joinedAt(theirs)),
          revokedBy: rest.revokedBy ? revokerOf(rest.revokedBy) : null,
          xiongbao: bound
            ? { name: bound.name, since: bound.since.toISOString() }
            : null,
          formerIds,
          stoppedUnnamed:
            rest.former?.externalId === "" && rest.former.stoppedAt !== null,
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
    const claims = await database.transaction((transaction) =>
      read(transaction),
    );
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

  /**
   * The claim as the administrator saw it, held still for the rest of the transaction. So is whether
   * they are one: whoever is removing them waits for this to be done, and then lets it lapse (0021).
   */
  async function hold(
    transaction: Transaction,
    { id, version }: { id: string; version: string },
    by: string,
  ): Promise<DirectoryClaim | DirectoryClaimRefusal> {
    await transaction.execute(
      sql`select set_config('lock_timeout', ${WAITS_FOR}, true)`,
    );
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`directory-answers:${by}`}, 0))`,
    );
    const [administrator] = await transaction
      .select({ stands: isAdministrator(by) })
      .from(users)
      .where(eq(users.id, by));
    if (!administrator?.stands) return "unauthorized";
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

  /**
   * What an administrator does here, in one transaction with its line on the trail.
   *
   * It does not wait for ever. The directory's request holds the person's row on one connection and puts
   * them out on another, which waits for the administrator's answer (0021). Were that answer waiting for
   * the row, neither would end, and PostgreSQL sees no circle in it.
   */
  const settling = <T extends string>(
    work: Parameters<typeof commitWithAudit<DirectoryClaimRefusal | T>>[1],
  ): Promise<DirectoryClaimRefusal | T> =>
    commitWithAudit(database, work).catch((error) => {
      if (sqlState(error) === LOCK_NOT_AVAILABLE || isDeadlock(error))
        return "busy";
      throw error;
    });

  /** The accounts that are not theirs, with this one among them or no longer. */
  const notTheirsWith = (userId: string) =>
    sql`array_append(array_remove(${directoryClaims.notTheirs}, ${userId}), ${userId})`;
  const notTheirsWithout = (userId: string) =>
    sql`array_remove(${directoryClaims.notTheirs}, ${userId})`;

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

  async function answer(
    given: DirectoryClaimAnswer,
  ): Promise<DirectoryClaimRefusal | "answered"> {
    let stop: (() => Promise<void>) | undefined;
    const done = await settling(async (audit, transaction) => {
      const claim = await hold(transaction, given, given.by);
      if (typeof claim === "string") return claim;
      if (claim.decision && !claim.decision.lapsed) return "settled";
      const same = given.decision === "same";
      if (same && claim.held) return "held";
      // It would put them out themselves, and on a deployment with one administrator everybody.
      if (!same && claim.account.userId === given.by) return "own";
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
      const disconnected = same
        ? []
        : await evict(
            transaction,
            claim.account.userId,
            claim.directory.externalId,
          );
      if (onUnbound && disconnected.includes("xiongbao-account"))
        stop = await asDeployment(transaction, () =>
          onUnbound(transaction, claim.account.userId),
        );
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
          // Every session of the account ended with these (`directory-eviction.ts`).
          ...(disconnected.length > 0 ? { disconnected } : {}),
        },
      });
      return "answered" as const;
    });
    if (done === "answered") await stop?.();
    return done;
  }

  /** Take an answer back, before the directory has acted on it. */
  async function reopen(
    seen: { id: string; version: string },
    by: string,
  ): Promise<DirectoryClaimRefusal | "reopened"> {
    return settling(async (audit, transaction) => {
      const claim = await hold(transaction, seen, by);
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

  return {
    ask,
    returns,
    proves,
    settled,
    contested,
    overtaken,
    confirmed,
    list,
    answer,
    reopen,
  };
}

export type DirectoryClaims = ReturnType<typeof createDirectoryClaims>;
