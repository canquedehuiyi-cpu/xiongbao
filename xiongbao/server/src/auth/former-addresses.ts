import { and, eq, ne, type SQL, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { formerAddresses } from "../db/schema";

/** What the sign-in page is told, with `ADDRESS_REFUSAL_MESSAGE` beside it. */
export const ADDRESS_REFUSAL_CODE = "address_not_accepted";

/** Says who can help and not whose the address was: whoever reads this may be anybody. */
export const ADDRESS_REFUSAL_MESSAGE =
  "You can't use this email address here. Ask an admin for access.";

/**
 * Whether somebody else has had this address here, whoever has it now.
 *
 * The deny list holds the address a person has now, so a change of it in the company directory leaves
 * the old one clear, while an outside provider goes on vouching for it as theirs. Asked before such a
 * word opens an account or joins one. Their own old address does not count against anybody.
 *
 * What there is to know is kept by a trigger, from migration 0020 on.
 */
export async function wasSomebodyElses(
  database: Database,
  email: string,
  userId?: string,
): Promise<boolean> {
  const [row] = await database
    .select({ userId: formerAddresses.userId })
    .from(formerAddresses)
    .where(
      and(
        eq(formerAddresses.email, email.trim().toLowerCase()),
        userId === undefined ? undefined : ne(formerAddresses.userId, userId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether somebody else had this person's address before them, in a query over `users`. Whoever had it
 * first and has it back is not one of those, even when it was another's in between.
 *
 * `users` is spelled out: Drizzle leaves the table's name off a column in a query over one table, and
 * the bare name would mean the column of the table searched here.
 */
export const hasSomebodyElsesAddress: SQL<boolean> = sql<boolean>`exists (
  select 1 from former_addresses f
  where f.email = lower(btrim(users.email)) and f.user_id <> users.id
    and not exists (
      select 1 from former_addresses own
      where own.email = f.email and own.user_id = users.id and own.had_at <= f.had_at
    )
)`;
