/**
 * SCIM 2.0 provisioning and deprovisioning, through Better Auth's own `@better-auth/scim` plugin.
 *
 * A directory (Okta, Entra, OneLogin, JumpCloud) is given `<BETTER_AUTH_URL>/api/auth/scim/v2` and
 * the bearer token in `SCIM_BEARER_TOKEN`. From then on:
 *
 * - Creating a user there creates the XiongBao user, with the `user` role (or `admin` for an address
 *   in INITIAL_ADMIN_EMAILS). They still sign in through the company's SSO, which is matched to them
 *   in `directory-sign-in.ts`; SCIM never creates a password or any other way in. Somebody who has an
 *   account here already is taken over, when their company sign-in proves it (`directory-takeover.ts`).
 * - Group membership there becomes `users.groups` here, which is what per-group capability switches
 *   and per-group network policies read (and what `channels.allowed_groups` was always waiting for).
 * - Deactivating or deleting the user there ends their sessions (the plugin does that) and, here,
 *   deny-lists the address, retires every connector credential they granted, and stops their Bots'
 *   computers. Reactivating them lifts a deny-list entry SCIM wrote, never one an administrator did.
 *
 * `SCIM_BEARER_TOKEN_NEXT` is accepted alongside the current token for rotation. Off entirely when
 * `SCIM_BEARER_TOKEN` is unset.
 */
import type { SCIMOptions } from "@better-auth/scim";
import { and, eq } from "drizzle-orm";
import { enterpriseControls } from "../admin/controls";
import { type AuditStore, recordPersonAuditEvent } from "../audit";
import type { Database } from "../db/client";
import { revokedAccess, userRoles, users } from "../db/schema";
import { assertPersonTenant, runAsTenant } from "../tenant/context";
import { SCIM_REVOKED_BY_PREFIX, STOPPED_WITH_ANOTHER } from "./deny-list";
import { createDirectoryTakeover } from "./directory-takeover";
import { roleForEmail } from "./roles";
import { withdrawInvitationsOf } from "./withdraw-invitations";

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

async function personOf(database: Database, userId: string) {
  const [row] = await database
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row;
}

/**
 * React to a person becoming inactive or active in the directory.
 *
 * Called inside the plugin's transaction, so nothing here touches the rows that transaction holds
 * (`users`, `sessions`, the SCIM tables): the deny-list is its own table, and everything slower runs
 * after the hook returns. Deny-listing before the transaction commits errs toward refusing; a
 * rolled-back deactivation is undone by the directory's next retry setting them active again.
 */
export async function reconcileDirectoryState(
  deps: ScimDeps,
  state: { userId: string; active: boolean },
  /** Written down as who stopped them. */
  revokedBy = `${SCIM_REVOKED_BY_PREFIX}directory`,
): Promise<void> {
  const person = await personOf(deps.database, state.userId);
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
  const normalized = email.trim().toLowerCase();
  const by = `${SCIM_REVOKED_BY_PREFIX}directory`;

  if (!state.active) {
    const inserted = await deps.database
      .insert(revokedAccess)
      .values({ email: normalized, revokedBy })
      .onConflictDoNothing()
      .returning({ email: revokedAccess.email });
    // Out on its own account from now on, so that the other one being active again does not undo it.
    if (revokedBy !== STOPPED_WITH_ANOTHER)
      await deps.database
        .update(revokedAccess)
        .set({ revokedBy })
        .where(
          and(
            eq(revokedAccess.email, normalized),
            eq(revokedAccess.revokedBy, STOPPED_WITH_ANOTHER),
          ),
        );
    setTimeout(() => {
      void runAsTenant(tenant, async () => {
        await enterpriseControls()?.offboard(tenant, by);
        if (deps.auditStore && inserted.length > 0) {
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

  const [entry] = await deps.database
    .select({ revokedBy: revokedAccess.revokedBy })
    .from(revokedAccess)
    .where(eq(revokedAccess.email, normalized))
    .limit(1);
  // An administrator's removal stands until an administrator lifts it.
  if (entry?.revokedBy.startsWith(SCIM_REVOKED_BY_PREFIX)) {
    await deps.database.transaction(async (tx) => {
      await tx.delete(revokedAccess).where(eq(revokedAccess.email, normalized));
      // One they were sending as the directory stopped them.
      await withdrawInvitationsOf(tx, person.id);
    });
    if (deps.auditStore) {
      await recordPersonAuditEvent(deps.auditStore, tenant, {
        eventType: "person.reprovisioned",
        targetType: "person",
        targetId: state.userId,
        payload: { email, via: "SCIM" },
      }).catch(() => undefined);
    }
  }
}

/** The plugin's options, and what goes with it, or undefined when SCIM is not configured. */
export function scimOptions(
  deps: ScimDeps,
  env: Record<string, string | undefined> = process.env,
) {
  const token = env.SCIM_BEARER_TOKEN?.trim();
  if (!token) return undefined;
  const next = env.SCIM_BEARER_TOKEN_NEXT?.trim();
  const { connectionId, signInProvider } = scimStatus(env);
  const takeover = createDirectoryTakeover({
    connectionId,
    signInProvider,
    environment: deps.signIns ?? {},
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
        await reconcileDirectoryState(deps, state);
        const { active } = state;
        // Whoever the directory means is stopped, whatever a sign-in set up wrongly does to the rest.
        const others = await takeover
          .alsoTheirs(state, database)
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
          await reconcileDirectoryState(
            deps,
            { userId, active },
            STOPPED_WITH_ANOTHER,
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
  return { options, recorder: takeover.recorder };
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
