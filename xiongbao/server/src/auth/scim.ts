/**
 * SCIM 2.0 provisioning and deprovisioning, through Better Auth's own `@better-auth/scim` plugin.
 *
 * A directory (Okta, Entra, OneLogin, JumpCloud) is given `<BETTER_AUTH_URL>/api/auth/scim/v2` and
 * the bearer token in `SCIM_BEARER_TOKEN`. From then on:
 *
 * - Creating a user there creates the XiongBao user, with the `user` role (or `admin` for an address
 *   in INITIAL_ADMIN_EMAILS). They still sign in through the company's SSO, which is matched to them
 *   in `directory-sign-in.ts`; SCIM never creates a password or any other way in. Somebody who has an
 *   account here already is taken over, when their company sign-in proves it (`directory-takeover.ts`)
 *   or an administrator has confirmed it (`directory-claims.ts`).
 * - Group membership there becomes `users.groups` here, which is what per-group capability switches
 *   and per-group network policies read (and what `channels.allowed_groups` was always waiting for).
 * - Deactivating or deleting the user there ends their sessions (the plugin does that) and, here,
 *   deny-lists the address, unpairs their own computers, retires every connector credential they
 *   granted, and stops their Bots' computers. Reactivating them lifts a deny-list entry SCIM wrote,
 *   never one an administrator did. Saying that somebody else is active in their place does not:
 *   see `directory-takeover.ts`.
 * - Changing the address there changes it here, and a deny-list entry goes along, whoever wrote it.
 *
 * `SCIM_BEARER_TOKEN_NEXT` is accepted alongside the current token for rotation. Off entirely when
 * `SCIM_BEARER_TOKEN` is unset.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SCIMOptions } from "@better-auth/scim";
import type { BetterAuthPlugin } from "better-auth";
import { and, eq, inArray, sql } from "drizzle-orm";
import { enterpriseControls, installedControls } from "../admin/controls";
import { type AuditStore, recordPersonAuditEvent } from "../audit";
import type { Database } from "../db/client";
import {
  directoryStops,
  revokedAccess,
  scimSubjects,
  scimUsers,
  sessions,
  userRoles,
  users,
} from "../db/schema";
import { unpairComputers } from "../tenant/access";
import { lockAccess } from "../tenant/access-lock";
import { type BanSide, banSide, liftBan, recordBan } from "../tenant/bans";
import { asPlatform, assertPersonTenant, runAsTenant } from "../tenant/context";
import { SCIM_REVOKED_BY_PREFIX, STOPPED_WITH_ANOTHER } from "./deny-list";
import type { DirectoryClaims } from "./directory-claims";
import {
  createDirectoryTakeover,
  DIRECTORY_TABLES,
  type DirectoryEntry,
} from "./directory-takeover";
import { roleForEmail } from "./roles";

export { SCIM_REVOKED_BY_PREFIX };

export function scimStatus(env: Record<string, string | undefined>) {
  const configured = Boolean(env.SCIM_BEARER_TOKEN?.trim());
  const base = env.BETTER_AUTH_URL?.trim().replace(/\/$/, "");
  return {
    configured,
    connectionId: env.SCIM_CONNECTION_ID?.trim() || "directory",
    /** Which company sign-in the directory's people use, when there are several. */
    signInProvider: env.SCIM_SIGN_IN_PROVIDER?.trim() || undefined,
    baseUrl: base ? `${base}/api/auth/scim/v2` : null,
    rotating: Boolean(env.SCIM_BEARER_TOKEN_NEXT?.trim()),
  };
}

export type ScimDeps = {
  database: Database;
  auditStore?: AuditStore;
  initialAdminEmails: readonly string[];
  /** The company sign-ins set in the environment (`directory-takeover.ts`). */
  signIns?: { okta?: string | undefined; microsoft?: string | undefined };
};

type Statements = Pick<
  Database,
  "select" | "insert" | "update" | "delete" | "execute"
>;

/** The transaction Better Auth is writing a directory's change in. */
const directoryChange = new AsyncLocalStorage<{
  database: Statements;
  /** Settled when that transaction ends: whether the change stands. */
  committed: Promise<boolean>;
  /** Whom it is about, and their address before it wrote that (`keepAddress`). */
  before?: { userId: string; email: string }[];
}>();

/**
 * The database as Better Auth's adapter is given it when SCIM is on, so that `reconcileDirectoryState`
 * can join the transaction it is called in. The plugin hands its hook an adapter that knows Better
 * Auth's own tables only, and any other connection still sees the person as they were before.
 *
 * One transaction at a time, because a directory changes many people at the same moment. Creating
 * somebody asks a second connection while the transaction holds one, so a pool's worth of them together
 * would each wait for a connection that none gives back, and the whole server with them. And whoever
 * leaves hands their shared groups to a member who still has access, which two people leaving together
 * cannot see of each other: the groups would go to somebody just deactivated.
 *
 * One that takes longer than `turnMs` goes on, and the next starts beside it: when the database stops
 * answering on the connection it holds, everybody who signs up and every deactivation would wait for it.
 */
export function withDirectoryChanges(
  database: Database,
  turnMs = 5_000,
): Database {
  const open: Database["transaction"] = async (work, config) => {
    const { promise: committed, resolve } = Promise.withResolvers<boolean>();
    try {
      const result = await database.transaction(
        (opened) =>
          directoryChange.run({ database: opened, committed }, () =>
            work(opened),
          ),
        config,
      );
      resolve(true);
      return result;
    } catch (error) {
      resolve(false);
      throw error;
    }
  };
  let last: Promise<unknown> = Promise.resolve();
  const transaction: Database["transaction"] = (work, config) => {
    const { promise: over, resolve: next } = Promise.withResolvers<void>();
    const turn = last.then(async () => {
      // From when it starts, not from when it was asked for: a long line would come through all at once.
      const limit = setTimeout(next, turnMs);
      try {
        return await open(work, config);
      } finally {
        clearTimeout(limit);
        next();
      }
    });
    last = over;
    return turn;
  };
  return new Proxy(database, {
    get: (target, property) =>
      property === "transaction" ? transaction : Reflect.get(target, property),
  });
}

/**
 * Keep the address of whoever the directory's change is about, just before Better Auth writes their row
 * (`user.update.before`).
 *
 * This early because nothing in the transaction can read the old address afterwards, and asking another
 * connection then can hang the server: a new address locks the person's row, whatever is being written
 * for them waits for that with a connection in hand, and those may be all the connections there are.
 *
 * Better Auth does not say whom it is about to write. The plugin does: it marks the person as being
 * changed (`scim_subjects`) first, so theirs is the row there from this very transaction. All that match
 * are kept: transaction numbers start over after four billion, and an old row may carry this one's.
 */
export async function keepAddress(): Promise<void> {
  const change = directoryChange.getStore();
  if (!change) return;
  change.before = await change.database
    .select({ userId: users.id, email: users.email })
    .from(scimSubjects)
    .innerJoin(users, eq(users.id, scimSubjects.userId))
    .where(sql`${scimSubjects}.xmin = pg_current_xact_id()::xid`);
  // Before their row is held, as whoever lets them back in takes the two: a ban written or lifted further
  // on needs it, and the two would wait for each other.
  for (const { userId } of change.before)
    await lockAccess(change.database, userId);
}

async function personOf(database: Statements, userId: string) {
  const [row] = await database
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row;
}

const normalize = (email: string) => email.trim().toLowerCase();

/** Whose ban is written down when several sides have somebody out, the first of these (`tenant/bans.ts`). */
const SIDES: readonly BanSide[] = ["here", "directory", "account"];
const rank = (entry: { revokedBy: string }) =>
  SIDES.indexOf(banSide(entry.revokedBy));

/**
 * Take somebody's deny-list entry along to the address they have from now on. Moved, not copied: the
 * old address is nobody's any more, and an entry left on it would refuse whoever is given it next. An
 * update rather than a new row, because a new row is what makes a person leave their shared groups.
 */
async function carryRevocation(
  database: Statements,
  from: string,
  to: string,
  active: boolean,
): Promise<void> {
  const entries = await database
    .select()
    .from(revokedAccess)
    .where(inArray(revokedAccess.email, [from, to]));
  const theirs = entries.find((entry) => entry.email === from);
  const already = entries.find((entry) => entry.email === to);
  if (!theirs) {
    // Left by whoever had the address before. Lifted as theirs (`liftBan`), it would end the work and the
    // sign-ins of somebody who was never out.
    if (active && already && banSide(already.revokedBy) === "directory")
      await database.delete(revokedAccess).where(eq(revokedAccess.email, to));
    return;
  }
  // One entry per address, and the one of the side that goes first must not be lost.
  const keepsAlready = already !== undefined && rank(already) <= rank(theirs);
  if (already)
    await database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, keepsAlready ? from : to));
  if (!keepsAlready)
    await database
      .update(revokedAccess)
      .set({ email: to })
      .where(eq(revokedAccess.email, from));
}

/**
 * React to a person becoming inactive or active in the directory, or getting another address there.
 *
 * Called inside the plugin's transaction, and the deny-list is written in that same one
 * (`withDirectoryChanges`). The list is keyed on the address and the same update may have changed it,
 * which no other connection can see yet: asked outside, it was the old address that got denied. It
 * also means the two stand or fall together. What either sets off waits for the commit.
 */
export async function reconcileDirectoryState(
  deps: ScimDeps,
  state: { userId: string; active: boolean },
  {
    onFile,
    controls = enterpriseControls,
    revokedBy = `${SCIM_REVOKED_BY_PREFIX}directory`,
  }: {
    /** What the directory has on file for them, to tell whether they are whom it stopped. */
    onFile?: DirectoryEntry | undefined;
    /** What stops the rest of theirs. */
    controls?: () =>
      | ReturnType<typeof enterpriseControls>
      | ReturnType<typeof installedControls>;
    /** Written down as who stopped them. */
    revokedBy?: string;
  } = {},
): Promise<void> {
  const change = directoryChange.getStore();
  const database = change?.database ?? deps.database;
  const person = await personOf(database, state.userId);
  if (!person) return;
  const { email } = person;
  /*
   * Whose work the rest of this is (G01): the person's own tenant, which is their user row's id, read
   * back from that row rather than taken from the directory's request. Retiring their credentials,
   * stopping their computers and the trail rows about it all run as them. The deferred half below
   * used to run in whatever frame the timer inherited — none at all, or the auth handler's — and
   * filed `person.deprovisioned`, address included, where every tenant's trail could read it.
   */
  const tenant = assertPersonTenant(person.id);
  const normalized = normalize(email);
  const by = `${SCIM_REVOKED_BY_PREFIX}directory`;

  const before = change?.before?.find(({ userId }) => userId === person.id);
  if (before && normalize(before.email) !== normalized)
    await carryRevocation(
      database,
      normalize(before.email),
      normalized,
      state.active,
    );

  if (!state.active) {
    const inserted = await recordBan(database, normalized, revokedBy);
    // Out on its own account from now on, so that the other one being active again does not undo it.
    if (revokedBy !== STOPPED_WITH_ANOTHER)
      await database
        .update(revokedAccess)
        .set({ revokedBy })
        .where(
          and(
            eq(revokedAccess.email, normalized),
            eq(revokedAccess.revokedBy, STOPPED_WITH_ANOTHER),
          ),
        );
    // Not left to the part below, which a restart loses: a reactivation would find them as they were.
    await runAsTenant(tenant, () => unpairComputers(database, tenant));
    setTimeout(() => {
      void runAsTenant(tenant, async () => {
        if (change && !(await change.committed)) return;
        // Again, for a sign-in let through just before the deny-list row could be seen. One that is
        // written only after this finds that row itself (`session.create.after`).
        await deps.database.delete(sessions).where(eq(sessions.userId, tenant));
        await (await controls())?.offboard(tenant, by);
        if (deps.auditStore && inserted) {
          await recordPersonAuditEvent(deps.auditStore, tenant, {
            eventType: "person.deprovisioned",
            targetType: "person",
            targetId: state.userId,
            payload: {
              email,
              via: "SCIM",
              note: "Sessions ended, address deny-listed, connector credentials retired, computers stopped.",
            },
          });
        }
      }).catch((error) =>
        console.error(
          JSON.stringify({
            type: "scim-offboard-failed",
            error: String(error),
          }),
        ),
      );
    }, 0);
    return;
  }

  await onFile?.isTheirs();
  const confirmedBy = await onFile?.comesBack(database);
  // An administrator's removal stands until an administrator lifts it, and a disabled 熊宝 account's
  // until that is enabled. All of it in the plugin's transaction: no second connection (`keepAddress`).
  const back = await liftBan(database as Database, state.userId, "directory");
  const lifted = back?.lifted === true && !back.heldBy;
  const { auditStore } = deps;
  if (!auditStore || (!lifted && !confirmedBy)) return;
  const record = () =>
    recordPersonAuditEvent(auditStore, tenant, {
      eventType: lifted ? "person.reprovisioned" : "person.provisioned",
      targetType: "person",
      targetId: state.userId,
      payload: {
        email,
        via: "SCIM",
        ...(confirmedBy ? { confirmedBy } : {}),
        ...(lifted
          ? {}
          : {
              note: "The directory gave their entry another id: an administrator confirmed they are the same person.",
            }),
      },
    }).catch(() => undefined);
  if (!change) await record();
  else void change.committed.then((stands) => (stands ? record() : undefined));
}

/**
 * Put right, as the server starts, what the directory did while an older version ran (0.2.28).
 *
 * That one takes the directory's word that somebody is active as being about whoever it stopped, and
 * lets them back in. The database went on writing down whom it stopped, so they are found here and dealt
 * with as they would have been: stopped again and put to an administrator, unless something shows that
 * it is the same person. Their entry is left as refusing the directory would have left it, not active.
 * Otherwise every start would find them again, whoever has let them back in since, and a directory that
 * sends no more than what differs would have nothing to send once they are confirmed.
 *
 * Whoever it had not stopped goes on using the account, and only the new id is kept out of it
 * (`directory-sign-in.ts`). An administrator is asked at every start, and the answer acted on at the next
 * one, or as soon as the directory sends the entry again.
 */
function catchUp(
  deps: ScimDeps,
  connectionId: string,
  takeover: ReturnType<typeof createDirectoryTakeover>,
): BetterAuthPlugin {
  const { database } = deps;
  return {
    id: "directory-stops",
    schema: DIRECTORY_TABLES,
    init: async ({ adapter }) => {
      await asPlatform(async () => {
        const passedOn = await database
          .select({
            userId: scimUsers.userId,
            stoppedAt: directoryStops.stoppedAt,
          })
          .from(scimUsers)
          .innerJoin(directoryStops, eq(directoryStops.id, scimUsers.userId))
          .where(
            and(eq(scimUsers.connectionId, connectionId), scimUsers.active),
          );
        for (const { userId, stoppedAt } of passedOn) {
          const onFile = await takeover.entryOf(userId, adapter);
          try {
            await reconcileDirectoryState(
              deps,
              { userId, active: true },
              { onFile },
            );
          } catch {
            if (!stoppedAt) continue;
            await reconcileDirectoryState(
              deps,
              { userId, active: false },
              { controls: installedControls },
            );
            await database.delete(sessions).where(eq(sessions.userId, userId));
            await database
              .update(scimUsers)
              .set({ active: false, updatedAt: new Date() })
              .where(
                and(
                  eq(scimUsers.connectionId, connectionId),
                  eq(scimUsers.userId, userId),
                ),
              );
          }
        }
      }).catch((error) =>
        // Whoever has the entry now is refused at the sign-in all the same (`directory-sign-in.ts`).
        console.error(
          JSON.stringify({
            type: "directory-catch-up-failed",
            error: String(error),
          }),
        ),
      );
    },
  };
}

/** The plugin's options, and the one that goes with it. Undefined when SCIM is not configured. */
export function scimOptions(
  deps: ScimDeps & {
    /** What administrators have settled about the people nothing here recognises. */
    claims: Pick<DirectoryClaims, "ask" | "proves" | "returns" | "settled">;
  },
  env: Record<string, string | undefined> = process.env,
):
  | {
      options: SCIMOptions;
      catchUp: BetterAuthPlugin;
      recorder: BetterAuthPlugin;
    }
  | undefined {
  const token = env.SCIM_BEARER_TOKEN?.trim();
  if (!token) return undefined;
  const next = env.SCIM_BEARER_TOKEN_NEXT?.trim();
  const { connectionId, signInProvider } = scimStatus(env);
  const takeover = createDirectoryTakeover({
    connectionId,
    signInProvider,
    environment: deps.signIns ?? {},
    claims: deps.claims,
    auditStore: deps.auditStore,
  });

  const options: SCIMOptions = {
    connections: [
      {
        id: connectionId,
        credentials: [
          { type: "bearer", id: `${connectionId}-primary`, token },
          ...(next
            ? [
                {
                  type: "bearer" as const,
                  id: `${connectionId}-next`,
                  token: next,
                },
              ]
            : []),
        ],
      },
    ],
    identity: {
      resolveUser: takeover.resolveUser,
      reconcileUser: async (state, { database }) => {
        await reconcileDirectoryState(deps, state, {
          onFile: await takeover.entryOf(state.userId, database),
        });
        const { active } = state;
        // Whoever the directory means is stopped, whatever a sign-in set up wrongly does to the rest.
        const others = await takeover
          .alsoTheirs(state, database, async (userId) => {
            const change = directoryChange.getStore();
            if (change) await lockAccess(change.database, userId);
          })
          .catch((error): string[] => {
            console.error(
              JSON.stringify({
                type: "scim-second-account-not-looked-up",
                error: String(error),
              }),
            );
            return [];
          });
        for (const userId of others) {
          // Their sign-in with this very id is what found them, so there is nobody to ask.
          await reconcileDirectoryState(
            deps,
            { userId, active },
            { revokedBy: STOPPED_WITH_ANOTHER },
          );
          // The plugin ends the sessions of the person it is about, and knows of no other.
          if (!active)
            await database.deleteMany({
              model: "session",
              where: [{ field: "userId", value: userId }],
            });
        }
      },
    },
    /*
     * Groups become `users.groups`. The role projection maps each SCIM Group to its display name as
     * an opaque "role" slug, which is the plugin's supported way to hand group membership to the
     * application; `reconcileUser` then writes the complete set, so a removal from a group removes it
     * here too. The XiongBao role (admin/user) is never taken from the directory.
     */
    projection: {
      roles: {
        map: ({ source }) => [source.displayName],
        exists: () => true,
      },
      reconcileUser: async (projected, { database }) => {
        const groups = [
          ...new Set(projected.grants.map((grant) => grant.role)),
        ].sort();
        await database.update({
          model: "user",
          where: [{ field: "id", value: projected.userId }],
          update: { groups },
        });
      },
    },
    compatibility: { microsoftEntra: { acceptLegacyGroupSchema: true } },
  };
  return {
    options,
    catchUp: catchUp(deps, connectionId, takeover),
    recorder: takeover.recorder,
  };
}

/**
 * A person SCIM just created: give them their role, and say so.
 *
 * Better Auth's `user.create.after` hook seeds the role for every new user, SCIM ones included; this
 * only writes the trail row, called from that hook when the user arrived with no provider account.
 */
export async function recordProvisioned(
  deps: ScimDeps,
  user: { id: string; email: string },
): Promise<void> {
  if (!deps.auditStore) return;
  const [role] = await deps.database
    .select({ role: userRoles.role })
    .from(userRoles)
    .where(eq(userRoles.userId, user.id))
    .limit(1);
  // Filed in the new person's own tenant, their user row's id, like the rest of their trail (G01).
  await recordPersonAuditEvent(deps.auditStore, user.id, {
    eventType: "person.provisioned",
    targetType: "person",
    targetId: user.id,
    payload: {
      email: user.email,
      via: "SCIM",
      role: role?.role ?? roleForEmail(user.email, deps.initialAdminEmails),
    },
  }).catch(() => undefined);
}
