/**
 * The deny list, asked inside a transaction of Better Auth's.
 *
 * What runs in there is handed an adapter that knows Better Auth's tables and no others. Asking the pool
 * instead (`isAccessRevoked`) takes a second connection while the transaction holds one, and as many
 * sign-ins at the same moment as the pool has connections would each wait for one that none gives
 * back, and the whole server with them. So the list is made known to Better Auth as a table of its own.
 * Nothing but this reads it that way, and nothing writes it.
 */
import type { BetterAuthPlugin, DBAdapter } from "better-auth";

/** `revoked_access`, under the name the adapter is given it by (`removals`: it adds the plural). */
const TABLE = "removal";

/** What `revoked_by` starts with when the company's directory put somebody there, and no administrator. */
export const SCIM_REVOKED_BY_PREFIX = "scim:";

/**
 * And in full, for an account stopped because the directory stopped the same person under another one
 * (`alsoTheirs`). It is lifted when that one is active again, also where the directory had this account
 * itself once and deleted it.
 */
export const STOPPED_WITH_ANOTHER = `${SCIM_REVOKED_BY_PREFIX}directory:with-another`;

export const denyListTable = {
  id: "deny-list",
  schema: {
    [TABLE]: {
      fields: {
        email: { type: "string", required: true },
        revokedBy: { type: "string", required: true },
        revokedAt: { type: "date", required: true },
      },
      disableMigration: true,
    },
  },
} satisfies BetterAuthPlugin;

/** This person's entry on the deny list, whoever put them there, or undefined when they are not on it. */
export async function removalOf(
  userId: string,
  database: Pick<DBAdapter, "findOne">,
): Promise<{ email: string; revokedBy: string; revokedAt: Date } | undefined> {
  const person = await database.findOne<{ email: string }>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  const removal =
    person &&
    (await database.findOne<{
      email: string;
      revokedBy: string;
      revokedAt: Date;
    }>({
      model: TABLE,
      where: [{ field: "email", value: person.email.toLowerCase() }],
    }));
  return removal ?? undefined;
}
