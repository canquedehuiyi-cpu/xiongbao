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

export const denyListTable = {
  id: "deny-list",
  schema: {
    [TABLE]: {
      fields: { email: { type: "string", required: true } },
      disableMigration: true,
    },
  },
} satisfies BetterAuthPlugin;

/** Whether this person is on the deny list, whoever put them there, and the address they are on it by. */
export async function removedAt(
  userId: string,
  database: Pick<DBAdapter, "findOne">,
): Promise<string | undefined> {
  const person = await database.findOne<{ email: string }>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  if (!person) return undefined;
  const email = person.email.toLowerCase();
  const removed = await database.findOne({
    model: TABLE,
    where: [{ field: "email", value: email }],
  });
  return removed ? email : undefined;
}
