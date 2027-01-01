import { eq, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { verifications } from "../db/schema";

/**
 * Passwords typed for one thing since the last right one, in a row of Better Auth's `verifications`:
 * every process counts in the same place, and a restart forgets nothing.
 *
 * Call it before the password is looked at, so that guesses sent all at once are each counted. The wait
 * runs from the first of them and is never made longer by the ones after it: whoever keeps trying does
 * not keep the person whose password it is waiting for longer.
 */
export async function countTry(
  database: Pick<Database, "insert">,
  id: string,
  waitMs: number,
  now = new Date(),
): Promise<{ count: number; until: Date }> {
  const until = new Date(now.getTime() + waitMs);
  const expired = sql`${verifications.expiresAt} <= ${now}`;
  const [tries] = await database
    .insert(verifications)
    .values({ id, identifier: id, value: "1", expiresAt: until })
    .onConflictDoUpdate({
      target: verifications.id,
      set: {
        value: sql`case when ${expired} then '1' else (${verifications.value}::int + 1)::text end`,
        expiresAt: sql`case when ${expired} then excluded.expires_at else ${verifications.expiresAt} end`,
      },
    })
    .returning({
      value: verifications.value,
      expiresAt: verifications.expiresAt,
    });
  return {
    count: Number(tries?.value),
    until: tries?.expiresAt ?? until,
  };
}

export async function forgetTries(
  database: Pick<Database, "delete">,
  id: string,
): Promise<void> {
  await database.delete(verifications).where(eq(verifications.id, id));
}
