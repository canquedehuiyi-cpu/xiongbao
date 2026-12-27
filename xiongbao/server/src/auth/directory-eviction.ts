/**
 * Getting somebody out of an account that an administrator found to be another person's
 * (`directory-claims.ts`), once their company sign-in had been joined to it.
 *
 * Taking that sign-in off again is not enough. While they were in they may have left other ways back, or
 * ways to be taken for the owner: a 熊宝 account, a paired computer, a chat account to give work from.
 * Those say whose account it is and not who set them up, so nobody can tell theirs from the owner's. What
 * was there before their sign-in was cannot be theirs, and stays. The rest goes, and the owner, who has
 * the way in they had before, sets up again what was theirs.
 */
import { randomUUID } from "node:crypto";
import { and, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { announceSessionEnded } from "../channels/events";
import type { Database } from "../db/client";
import {
  accounts,
  chatIdentities,
  credentials,
  deliveryBindings,
  identityLinks,
  pendingAuthorizations,
  pushDevices,
  registeredDevices,
  sessions,
  signupInvitations,
  users,
  wechatAccounts,
  wechatBindAttempts,
  xiongbaoAccountLinks,
} from "../db/schema";
import {
  capabilityFor,
  currentTenant,
  TenantContextError,
} from "../tenant/context";
import { voidCodes } from "../xiongbao-account/codes";
import { directoryIdOf } from "./directory-sign-in";
import { notePutOut } from "./put-out";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Part of an administrator's transaction, run as the deployment: most of what belongs to an account is
 * its owner's own row, which the administrator does not see. Only for a request that holds the admin
 * capability, as every other way out of an administrator's own frame (`admin-scope.ts`).
 */
export async function asDeployment<T>(
  transaction: Transaction,
  work: () => Promise<T>,
): Promise<T> {
  const frame = currentTenant();
  if (frame !== "platform" && capabilityFor(frame) !== "admin")
    throw new TenantContextError("the admin capability is not held here");
  const as = (tenant: string) =>
    transaction.execute(
      sql`select set_config('app.tenant_id', ${tenant}, true)`,
    );
  await as("platform");
  const done = await work();
  await as(frame);
  return done;
}

/** Sign-ins that are no company's. What any other calls somebody is worth comparing. */
export const PERSONAL_PROVIDERS = new Set(["credential", "google", "github"]);

/** Whether this is a company sign-in of the directory's person with this id. */
export const isTheirs = (
  signIn: Pick<
    typeof accounts.$inferSelect,
    "providerId" | "accountId" | "issuer" | "idToken"
  >,
  externalId: string,
): boolean =>
  !PERSONAL_PROVIDERS.has(signIn.providerId) &&
  directoryIdOf(signIn) === externalId;

/** When the first of somebody's sign-ins on an account was joined to it. */
export const joinedAt = (signIns: { createdAt: Date }[]): Date =>
  new Date(Math.min(...signIns.map(({ createdAt }) => createdAt.getTime())));

/**
 * What was taken off the account, for the trail: nothing when no company sign-in of theirs is on it.
 *
 * Whoever is at one of the ways in at this very moment either gets there first, and is seen by what
 * follows, or finds it shut. So in the order they go through them: a code before what it pairs or binds,
 * a sign-in before the account it opens. A session waits for the account's row, which this holds, and
 * one that was let through before is looked at again once it is there (`overtaken`).
 */
export async function evict(
  transaction: Transaction,
  userId: string,
  externalId: string,
): Promise<string[]> {
  const signInsOf = () =>
    transaction.select().from(accounts).where(eq(accounts.userId, userId));
  const theirsOf = async () =>
    (await signInsOf()).filter((one) => isTheirs(one, externalId));
  const holdAccount = () =>
    transaction
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
  return asDeployment(transaction, async () => {
    if ((await theirsOf()).length === 0) {
      // Unless it is being joined to the account at this moment, which has to wait for that row too.
      await holdAccount();
      if ((await theirsOf()).length === 0) return [];
    }
    await voidCodes(transaction, userId);
    await transaction
      .delete(wechatBindAttempts)
      .where(eq(wechatBindAttempts.userId, userId));
    // An app's consent somebody is in the middle of giving would connect their account to the owner's.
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
    await signInsOf().for("update");
    // Before the account's own row, as whoever decides something by that sign-in does (`refusedAtCut`).
    await transaction
      .select({ id: xiongbaoAccountLinks.userId })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, userId))
      .for("update");
    await holdAccount();

    const signIns = await signInsOf();
    const theirs = signIns.filter((one) => isTheirs(one, externalId));
    if (theirs.length === 0) return [];
    const since = joinedAt(theirs);
    // Not the last way in: with nothing older, whatever came later is all the owner can have.
    const owners = signIns.some(({ createdAt }) => createdAt < since);
    const going = owners
      ? signIns.filter(({ createdAt }) => createdAt >= since)
      : theirs;
    await transaction.delete(accounts).where(
      inArray(
        accounts.id,
        going.map(({ id }) => id),
      ),
    );
    // A session does not say which sign-in began it, and goes on for as long as it is used.
    await transaction.delete(sessions).where(eq(sessions.userId, userId));
    // Nor does this: the last one known to be the owner's is no later. It is also what tells a start that
    // only 熊宝 accounts may sign in on that somebody without one came in since (`only.ts`).
    await transaction
      .update(users)
      .set({ lastSignedInAt: since })
      .where(and(eq(users.id, userId), gt(users.lastSignedInAt, since)));

    const account = await transaction
      .delete(xiongbaoAccountLinks)
      .where(
        and(
          eq(xiongbaoAccountLinks.userId, userId),
          gte(xiongbaoAccountLinks.createdAt, since),
        ),
      )
      .returning({ id: xiongbaoAccountLinks.userId });
    // They stay listed with what is tied to them, and pairing one again carries on where it was.
    const computers = await transaction
      .update(registeredDevices)
      // Not the hash of any token.
      .set({ tokenHash: `unpaired:${randomUUID()}`, updatedAt: new Date() })
      .where(
        and(
          eq(registeredDevices.tenantId, userId),
          gte(registeredDevices.createdAt, since),
        ),
      )
      .returning({ id: registeredDevices.id });
    const wechat = await transaction
      .update(wechatAccounts)
      .set({
        status: "unbound",
        cursor: null,
        contextToken: null,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(wechatAccounts.userId, userId),
          gte(
            sql`coalesce(${wechatAccounts.boundAt}, ${wechatAccounts.createdAt})`,
            since,
          ),
        ),
      )
      .returning({ credentialId: wechatAccounts.credentialId });
    const chats = [
      ...wechat,
      ...(await transaction
        .delete(chatIdentities)
        .where(
          and(
            eq(chatIdentities.userId, userId),
            gte(chatIdentities.boundAt, since),
          ),
        )
        .returning({ id: chatIdentities.id })),
      ...(await transaction
        .delete(deliveryBindings)
        .where(
          and(
            eq(deliveryBindings.ownerUserId, userId),
            gte(deliveryBindings.createdAt, since),
          ),
        )
        .returning({ id: deliveryBindings.id })),
    ];
    // Not kept to be connected again, as a removed person's are: theirs has to be free for them to link to
    // the account they get.
    const outside = await transaction
      .delete(identityLinks)
      .where(
        and(
          eq(identityLinks.userId, userId),
          gte(identityLinks.createdAt, since),
        ),
      )
      .returning({ credentialId: identityLinks.credentialId });
    const secrets = [...wechat, ...outside].flatMap(
      ({ credentialId }) => credentialId ?? [],
    );
    const revokedAt = new Date();
    await transaction
      .update(credentials)
      .set({ revokedAt, updatedAt: revokedAt })
      .where(
        and(inArray(credentials.id, secrets), isNull(credentials.revokedAt)),
      );
    // As when signing out on that phone: nothing is sent to it until it is switched on again there.
    await transaction
      .update(pushDevices)
      .set({ enabled: false })
      .where(
        and(
          eq(pushDevices.ownerUserId, userId),
          gte(pushDevices.createdAt, since),
        ),
      );
    // Whoever comes in by one gets an account of their own, and it may have been sent to themselves.
    const invited = await transaction
      .update(signupInvitations)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(signupInvitations.invitedBy, userId),
          gte(signupInvitations.createdAt, since),
          isNull(signupInvitations.acceptedAt),
          isNull(signupInvitations.revokedAt),
        ),
      )
      .returning({ id: signupInvitations.id });
    // For what was let through before this, and for the employees' pages they have open.
    await notePutOut(transaction, userId);
    // A page is asked who it is only when it connects, and one of theirs may be open. Sent as this commits.
    await announceSessionEnded(transaction, userId);
    return [
      ...going.map(({ providerId }) => providerId),
      ...(account.length > 0 ? ["xiongbao-account"] : []),
      ...(computers.length > 0 ? ["computers"] : []),
      ...(chats.length > 0 ? ["chat accounts"] : []),
      ...(outside.length > 0 ? ["linked accounts"] : []),
      ...(invited.length > 0 ? ["invitations"] : []),
    ];
  });
}
