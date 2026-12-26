import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { signupInvitations } from "../db/schema";

/** Nobody comes in any more by what this person sent, whether or not they come back themselves. */
export async function withdrawInvitationsOf(
  database: Pick<Database, "update">,
  userId: string,
): Promise<void> {
  await database
    .update(signupInvitations)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(signupInvitations.invitedBy, userId),
        isNull(signupInvitations.acceptedAt),
        isNull(signupInvitations.revokedAt),
      ),
    );
}
