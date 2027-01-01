import { randomUUID } from "node:crypto";
import {
  type AnyColumn,
  and,
  eq,
  isNotNull,
  isNull,
  like,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { withdrawInvitationsOf } from "../auth/withdraw-invitations";
import type { Database } from "../db/client";
import {
  chatLinkCodes,
  deliveryChallenges,
  devicePairCodes,
  identityLinkChallenges,
  pendingAuthorizations,
  pushDevices,
  registeredDevices,
  revokedAccess,
  sessions,
  teamBotConsents,
  users,
  verifications,
} from "../db/schema";
import { sqlState } from "../identity/audit-failure";
import { lockedOutByAccount } from "../xiongbao-account/sign-in";
import { lockAccess } from "./access-lock";
import { runAsTenant } from "./context";
import { workingSince } from "./working-since";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Whether this person's whole access has been taken away: they are on the deny-list, or their disabled
 * 熊宝 account was the only way in this deployment leaves them (`lockedOutByAccount`).
 *
 * Spec J5 says a ban does more than sign them out: it freezes the workspace's task queue and its
 * runner connections. The ban itself already existed — `revoked_access`, written by the platform
 * console and read by the auth layer and the People screens — but nothing on the device or routine
 * paths consulted it, so a banned workspace kept claiming queued actions and kept firing. A session
 * that cannot be opened is not the same thing as work that stops happening on that account.
 *
 * Keyed by email because that is how the ban is stored: `revoked_access` is a list of normalized
 * addresses rather than a list of user ids, which is what lets an administrator ban somebody who has
 * registered but never signed in. The tenant id IS the user id here (decision D12), so one join answers
 * the question about the person who owns a device or a routine.
 *
 * Read in the `platform` scope for the same reason `authenticateDeviceToken` is: the caller is a
 * machine holding a token, or a clock, and neither arrives inside a session.
 */
export async function isAccessRevoked(
  database: Pick<Database, "select">,
  userId: string,
): Promise<boolean> {
  return (await bansNow(database, userId)).length > 0;
}

/**
 * Since when they have been out, by the database's clock: one row, and none for somebody who is in. Zero
 * where nothing says: an account whose disabling locks out whoever bound it is not written down with a
 * moment (`lockedOutByAccount`), and counts as before anything they did.
 */
async function bansNow(
  database: Pick<Database, "select">,
  userId: string,
): Promise<{ since: number }[]> {
  if (!userId) return [];
  return runAsTenant("platform", () =>
    database
      .select({
        since: sql<number>`case when ${lockedOutByAccount()} then 0
          else extract(epoch from ${revokedAccess.revokedAt}) * 1000 end`.mapWith(
          Number,
        ),
      })
      .from(users)
      .leftJoin(
        revokedAccess,
        eq(revokedAccess.email, sql`lower(${users.email})`),
      )
      .where(
        and(
          eq(users.id, userId),
          or(isNotNull(revokedAccess.email), lockedOutByAccount()),
        ),
      )
      .limit(1),
  );
}

/**
 * The same question inside a query over many people's rows: true for a row whose person, named by
 * this column, still has access. For the platform's own sweeps, and for a person's own frame, which
 * sees their own `users` row; in anybody else's, row-level security hides that row and nobody is found
 * banned.
 */
export const accessNotRevoked = (userId: AnyColumn): SQL =>
  sql`not exists (
    select 1 from ${users}
    left join ${revokedAccess} on ${revokedAccess.email} = lower(${users.email})
    where ${users.id} = ${userId}
      and (${revokedAccess.email} is not null or ${lockedOutByAccount()})
  )`;

/*
 * GIVING ACCESS BACK OPENS THE DOOR, AND NOTHING ELSE.
 *
 * A ban is a row, and lifting it deletes the row, so on its own everything handed out before the ban
 * would work again: the pass an external employee's agent still holds, the page of an employee's work
 * left open in a browser, a code nobody has used yet. Whoever holds one of those has proved nothing
 * since. So the codes and sign-ins there are end with the ban, the moment access was given back is
 * kept, and a pass or a page from before it is refused from then on. The person signs in again, and
 * their employees get new passes with the next turn that starts. Work that was queued or waiting for
 * their decision is void as well (`./void-waiting.ts`): it says so, and they ask for it again.
 *
 * This is the same for every way of taking a whole account away, temporary or for good. What differs
 * between those is what else is lost. A suspension leaves connections and paired computers where they
 * were, and switches the person's routines off for them to switch on again (`suspendTenant`). A removal
 * and a directory's deactivation retire the apps and outside accounts the person had connected, and
 * their computers have to be paired again (`retireOwnedAccounts`, identity/retire.ts); a chat account
 * they had bound to dispatch from stays bound, and is refused only while they are out.
 */

/**
 * How long the moment of a return is kept: as long as the two things compared with it can last, a model
 * pass and a chain of page renewals, both twelve hours.
 */
export const LONGEST_PASS_MS = 12 * 60 * 60 * 1000;

/** The row the moment is kept in, one per person: a value with an expiry, which this table is for. */
const returnedKey = (userId: string) => `access-returned:${userId}`;

/**
 * From when until when they were out, each time that has ended: `access-returned` has the last end alone,
 * which does not tell whether something was done before it began. Another row, as that one is read by
 * servers of an earlier version too.
 */
type Outage = readonly [from: number, until: number];
const outagesKey = (userId: string) => `access-outages:${userId}`;
/** As many of them as are kept. */
const OUTAGES_KEPT = 20;

/** Whether somebody had access all the way from one moment to another. */
export type Held = (from: number, until: number) => boolean;
const heldBut =
  (outages: readonly Outage[]): Held =>
  (from, until) =>
    !outages.some(([began, ended]) => began <= until && from <= ended);

/** Those that have ended, as far back as anything still asks. */
async function outagesOf(
  database: Pick<Database, "select">,
  userId: string,
): Promise<Outage[]> {
  const [row] = await runAsTenant("platform", () =>
    database
      .select({ value: verifications.value })
      .from(verifications)
      .where(eq(verifications.id, outagesKey(userId)))
      .limit(1),
  );
  return row ? (JSON.parse(row.value) as Outage[]) : [];
}

/** One more that has ended, by the database's clock, as the rows it is compared with have it. */
async function keepOutage(
  transaction: Transaction,
  userId: string,
  since: number,
): Promise<number> {
  const earlier = await outagesOf(transaction, userId);
  const [moment] = (await transaction.execute(
    sql`select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as "at"`,
  )) as unknown as { at: number }[];
  const at = Number(moment?.at);
  const outages = [...earlier, [since, at] as const]
    .filter(([, ended]) => ended > at - LONGEST_PASS_MS)
    .slice(-OUTAGES_KEPT);
  await keepFor(transaction, outagesKey(userId), JSON.stringify(outages), at);
  return at;
}

async function keepFor(
  transaction: Transaction,
  key: string,
  value: string,
  from: number,
): Promise<void> {
  const kept = { value, expiresAt: new Date(from + LONGEST_PASS_MS) };
  await transaction
    .insert(verifications)
    .values({ id: key, identifier: key, ...kept })
    .onConflictDoUpdate({ target: verifications.id, set: kept });
}

/** How long a return waits for a row somebody else holds. It fails then, and the person stays out. */
const LOCK_WAIT = "10s";

/** A return, and somebody's event or worker, that took the same rows in another order: tried again. */
const DEADLOCK = "40P01";
const TRIES = 3;

/**
 * Take away what keeps this person out, and with it what is left from before. `change` is the caller's
 * part, answering whether there was anything to take away. Both happen or neither does, so a failure
 * leaves them out rather than half let in, and nothing they do once they are back is taken for old.
 *
 * Whoever lifts a ban goes through here, one at a time for one person: a second return waits for the
 * first, and then finds them in and leaves alone what they have started since. Nothing is ended for
 * somebody who was not out, or whom another ban still keeps out.
 */
export async function letBackIn(
  database: Database,
  userId: string,
  change: (transaction: Transaction) => Promise<boolean>,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1)
    try {
      return await runAsTenant("platform", () =>
        database.transaction(async (transaction) => {
          await transaction.execute(
            sql`select set_config('lock_timeout', ${LOCK_WAIT}, true)`,
          );
          await lockAccess(transaction, userId);
          // Before the ban is gone, which is where it says since when.
          const [out] = await bansNow(transaction, userId);
          if (!(await change(transaction))) return false;
          if (!out) return true;
          const [still] = await bansNow(transaction, userId);
          if (!still) await endHandedOut(transaction, userId, out.since);
          // Another ban keeps them out, and has not done so for as long: nothing says so once this one is gone.
          else if (still.since > out.since)
            await keepOutage(transaction, userId, out.since);
          return true;
        }),
      );
    } catch (error) {
      if (attempt === TRIES || sqlState(error) !== DEADLOCK) throw error;
    }
}

/**
 * What {@link letBackIn} ends, for a caller who lets many in with one change of its own. `since`: when they
 * were put out, where anything says.
 */
export async function endHandedOut(
  database: Database | Transaction,
  userId: string,
  since = 0,
): Promise<void> {
  // Loaded here: it reaches the queue and most of what works from it, and those ask this file.
  const { voidWaitingWork } = await import("./void-waiting");
  await runAsTenant("platform", () =>
    database.transaction(async (transaction) => {
      const earlier = await outagesOf(transaction, userId);
      // First: it takes the locks of queues that workers are at.
      await voidWaitingWork(
        transaction,
        userId,
        heldBut([...earlier, [since, Number.POSITIVE_INFINITY]]),
      );
      // Deleted by the ban too; one written at the same instant, by a sign-in it raced, was not.
      await transaction.delete(sessions).where(eq(sessions.userId, userId));
      // A desktop app's one-time code names the person alone, not the sign-in that made it.
      await transaction
        .delete(verifications)
        .where(
          and(
            like(verifications.identifier, "electron:%"),
            sql`position(${`"userId":${JSON.stringify(userId)}`} in ${verifications.value}) > 0`,
          ),
        );
      // Nor do the codes that pair a computer or bind a chat account: whoever sends one is the other end
      // of it from then on.
      await transaction
        .delete(devicePairCodes)
        .where(
          and(
            eq(devicePairCodes.tenantId, userId),
            isNull(devicePairCodes.usedAt),
          ),
        );
      await transaction
        .delete(chatLinkCodes)
        .where(
          and(
            eq(chatLinkCodes.userId, userId),
            isNull(chatLinkCodes.consumedAt),
          ),
        );
      await transaction
        .delete(deliveryChallenges)
        .where(
          and(
            eq(deliveryChallenges.ownerUserId, userId),
            isNull(deliveryChallenges.consumedAt),
          ),
        );
      await transaction
        .delete(identityLinkChallenges)
        .where(eq(identityLinkChallenges.userId, userId));
      // Nor does an invitation they sent let anybody in once they are back. The deny list withdraws those
      // there were as it was written (migration 0019), not one being written at that instant, nor those of
      // somebody who was out by their 熊宝 account alone.
      await withdrawInvitationsOf(transaction, userId);
      // Nor is an app's consent somebody was in the middle of giving finished by whoever comes back.
      await transaction
        .update(pendingAuthorizations)
        .set({
          completedAt: sql`date_trunc('milliseconds', now())`,
          outcome: "withdrawn",
        })
        .where(
          and(
            eq(pendingAuthorizations.actorId, userId),
            isNull(pendingAuthorizations.completedAt),
          ),
        );
      // An 「允许一次」 for a shared employee that was not used up; the standing ones stay.
      await transaction
        .delete(teamBotConsents)
        .where(
          and(
            eq(teamBotConsents.userId, userId),
            eq(teamBotConsents.decision, "once"),
          ),
        );
      // A phone signed in back then is signed out, and is sent nothing until its notifications are
      // switched on again there.
      await transaction
        .update(pushDevices)
        .set({ enabled: false })
        .where(eq(pushDevices.ownerUserId, userId));
      const at = await keepOutage(transaction, userId, since);
      await keepFor(transaction, returnedKey(userId), String(at), at);
    }),
  );
}

/**
 * Unpair every computer of somebody removed for good: none of the tokens handed out opens anything
 * again, also not once they are let back in, and an open connection is closed by the check it is asked
 * within the second (`validateConnections`, devices/channel.ts). The computers stay listed, with their
 * folders and the employees tied to them, and pairing one again carries on where it was.
 */
export async function unpairComputers(
  database: Pick<Database, "update">,
  userId: string,
): Promise<void> {
  await database
    .update(registeredDevices)
    // Not the hash of any token.
    .set({ tokenHash: `unpaired:${randomUUID()}`, updatedAt: new Date() })
    .where(eq(registeredDevices.tenantId, userId));
}

/** When this person was last let back in, or undefined when nothing handed out can predate it. */
export async function accessReturnedAt(
  database: Database,
  userId: string,
): Promise<number | undefined> {
  const [row] = await runAsTenant("platform", () =>
    database
      .select({ value: verifications.value })
      .from(verifications)
      .where(eq(verifications.id, returnedKey(userId)))
      .limit(1),
  );
  return row ? Number(row.value) : undefined;
}

/** Whether this person has had access without a break since `at`: not banned now, nor in between. */
export async function accessHeldSince(
  database: Database,
  userId: string,
  at: number,
): Promise<boolean> {
  if (await isAccessRevoked(database, userId)) return false;
  const returned = await accessReturnedAt(database, userId);
  return returned === undefined || at > returned;
}

/**
 * Whether work for this person must stop: their access is gone, or it was since the work began waiting.
 * What claims work names that moment (`workingFrom`); without one, only whether they are out now.
 *
 * `until`: only what was up to then counts. For work that was done at that moment and asks afterwards: a
 * ban written while the question is on its way is later than the work, and takes nothing of it back.
 */
export async function accessLost(
  database: Database,
  userId: string,
  since: number | undefined = workingSince(userId),
  until?: number,
): Promise<boolean> {
  if (since !== undefined && until !== undefined) {
    // In this order: a ban lifted in between is among those that have ended by then.
    const now = await bansNow(database, userId);
    const ended = await outagesOf(database, userId);
    return !heldBut([
      ...ended,
      ...now.map(({ since }) => [since, Number.POSITIVE_INFINITY] as const),
    ])(since, until);
  }
  return since === undefined
    ? isAccessRevoked(database, userId)
    : !(await accessHeldSince(database, userId, since));
}
