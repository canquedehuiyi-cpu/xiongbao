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
  deliveryBindings,
  identityLinks,
  pendingAuthorizations,
  pushDevices,
  registeredDevices,
  sessions,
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

/** When the first of somebody's sign-ins on an account was joined to it. */
export const joinedAt = (signIns: { createdAt: Date }[]): Date =>
  new Date(Math.min(...signIns.map(({ createdAt }) => createdAt.getTime())));

/** What was taken off the account, for the trail. */
export async function evict(
  transaction: Transaction,
  userId: string,
  /** Their company sign-ins on it. */
  theirs: (typeof accounts.$inferSelect)[],
): Promise<string[]> {
  const since = joinedAt(theirs);
  const signIns = await transaction
    .select()
    .from(accounts)
    .where(eq(accounts.userId, userId));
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

  return asDeployment(transaction, async () => {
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
    const chats = [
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
      ...(await transaction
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
        .returning({ id: wechatAccounts.id })),
    ];
    const outside = await transaction
      .update(identityLinks)
      .set({ status: "needs_reconnect", updatedAt: new Date() })
      .where(
        and(
          eq(identityLinks.userId, userId),
          gte(identityLinks.createdAt, since),
        ),
      )
      .returning({ id: identityLinks.id });
    // As when signing out on that phone: nothing is sent to it until it is switched on again there.
    await transaction
      .update(pushDevices)
      .set({ enabled: false })
      .where(eq(pushDevices.ownerUserId, userId));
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
    // A page is asked who it is only when it connects, and one of theirs may be open. Sent as this commits.
    await announceSessionEnded(transaction, userId);
    return [
      ...going.map(({ providerId }) => providerId),
      ...(account.length > 0 ? ["xiongbao-account"] : []),
      ...(computers.length > 0 ? ["computers"] : []),
      ...(chats.length > 0 ? ["chat accounts"] : []),
      ...(outside.length > 0 ? ["linked accounts"] : []),
    ];
  });
}
