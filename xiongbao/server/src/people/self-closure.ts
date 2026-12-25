import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { revokedAccess } from "../db/schema";

/** `revoked_access.revoked_by` for an account its own person closed: no person's id reads like this. */
export const SELF_CLOSURE = "self-closure";

/** What signing in to a closed account answers, once the password was right. */
export const CLOSED_ACCOUNT_MESSAGE =
  "这个账号已由本人注销。要恢复请联系管理员。";

/** Whether an address that is refused is one whose person closed the account themselves. */
export async function closedBySelf(
  database: Pick<Database, "select">,
  email: string,
): Promise<boolean> {
  const [row] = await database
    .select({ email: revokedAccess.email })
    .from(revokedAccess)
    .where(
      and(
        eq(revokedAccess.email, email.trim().toLowerCase()),
        eq(revokedAccess.revokedBy, SELF_CLOSURE),
      ),
    )
    .limit(1);
  return row !== undefined;
}
