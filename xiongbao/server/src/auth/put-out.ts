/**
 * When somebody was last put out of an account that an administrator found not to be theirs
 * (`directory-eviction.ts`).
 *
 * What was theirs there is deleted, and so is all that would say later that it is over: the link of their
 * 熊宝 account, their sessions. What was already on its way at that moment, and a page that goes by a
 * ticket of its own, have only this to ask. One row for each account, where Better Auth keeps what is
 * to expire. It stays when the answer is taken back: the ticket is no more the owner's for that.
 *
 * By this process's clock, as those tickets are, and not the database's.
 */
import { and, eq, gt, lte } from "drizzle-orm";
import type { Database } from "../db/client";
import { sessions, verifications } from "../db/schema";
import { asPlatform } from "../tenant/context";

/**
 * Work of theirs that got into a queue at that very moment can wait there for as long as a computer stays
 * switched off.
 */
const KEPT_MS = 365 * 24 * 60 * 60_000;

/** Longer than any ticket or credential made before it lasts (`MAX_SESSION_AGE_MS` in `content/token.ts`). */
export const TICKETS_LAST_MS = 24 * 60 * 60_000;

/** How long something that was let through before may take to get where it is asked about. */
const ON_ITS_WAY_MS = 10 * 60_000;

const keyOf = (userId: string) => `put-out:${userId}`;

/**
 * What such a row is called while the account has to be gone through a second time
 * (`xiongbao-account/unbound.ts`): the administrator's transaction did not see what somebody let through
 * just before it was still setting up.
 */
const TO_GO_THROUGH = "put-out:to-go-through";

/** In the transaction that puts them out. */
export async function notePutOut(
  transaction: Pick<Database, "insert">,
  userId: string,
  at = Date.now(),
): Promise<void> {
  const id = keyOf(userId);
  const value = String(at);
  const expiresAt = new Date(at + KEPT_MS);
  await transaction
    .insert(verifications)
    .values({ id, identifier: id, value, expiresAt })
    .onConflictDoUpdate({
      target: verifications.id,
      set: { value, expiresAt },
    });
}

/** In the same transaction, after it. */
export async function noteToGoThrough(
  transaction: Pick<Database, "update">,
  userId: string,
): Promise<void> {
  await transaction
    .update(verifications)
    .set({ identifier: TO_GO_THROUGH })
    .where(eq(verifications.id, keyOf(userId)));
}

/** Whose accounts can be gone through now: what was on its way there has arrived. */
export async function dueToGoThrough(
  database: Pick<Database, "select">,
): Promise<{ userId: string; at: number }[]> {
  const rows = await asPlatform(() =>
    database
      .select({ id: verifications.id, value: verifications.value })
      .from(verifications)
      .where(eq(verifications.identifier, TO_GO_THROUGH)),
  );
  return rows
    .map(({ id, value }) => ({
      userId: id.slice(keyOf("").length),
      at: Number(value),
    }))
    .filter(({ at }) => at + ON_ITS_WAY_MS <= Date.now());
}

/** Unless somebody has been put out of it again since `at`. */
export async function noteGoneThrough(
  database: Pick<Database, "update">,
  { userId, at }: { userId: string; at: number },
): Promise<void> {
  const id = keyOf(userId);
  await asPlatform(() =>
    database
      .update(verifications)
      .set({ identifier: id })
      .where(
        and(eq(verifications.id, id), eq(verifications.value, String(at))),
      ),
  );
}

/** Nothing once it is too long ago to matter to anything. `toGoThrough`: {@link noteToGoThrough}. */
export async function lastPutOut(
  database: Pick<Database, "select">,
  userId: string,
): Promise<{ at: number; toGoThrough: boolean } | undefined> {
  const [last] = await asPlatform(() =>
    database
      .select({ at: verifications.value, state: verifications.identifier })
      .from(verifications)
      .where(
        and(
          eq(verifications.id, keyOf(userId)),
          gt(verifications.expiresAt, new Date()),
        ),
      ),
  );
  return (
    last && { at: Number(last.at), toGoThrough: last.state === TO_GO_THROUGH }
  );
}

/**
 * Whether it is so short ago that what arrives now may have been let through before, or what arrived then
 * has not been gone through yet.
 */
export async function justPutOut(
  database: Pick<Database, "select">,
  userId: string,
  within = ON_ITS_WAY_MS,
): Promise<boolean> {
  const last = await lastPutOut(database, userId);
  return (
    last !== undefined && (last.toGoThrough || Date.now() < last.at + within)
  );
}

/**
 * Whether a page of this person's employees was opened before somebody was put out of the account, or by a
 * request let through before that. Nobody can tell whose it is, so the owner opens theirs again.
 *
 * Every session there was is gone since, so one that is as old as the page is the owner's. A page opened
 * with a company token (`byToken`) has none to ask about.
 */
export async function openedBeforePutOut(
  database: Pick<Database, "select">,
  userId: string,
  openedAt: Date,
  byToken = false,
): Promise<boolean> {
  const last = await lastPutOut(database, userId);
  if (!last || openedAt.getTime() > last.at + ON_ITS_WAY_MS) return false;
  if (byToken) return true;
  const [session] = await asPlatform(() =>
    database
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          lte(sessions.createdAt, openedAt),
          gt(sessions.expiresAt, new Date()),
        ),
      )
      .limit(1),
  );
  return session === undefined;
}
