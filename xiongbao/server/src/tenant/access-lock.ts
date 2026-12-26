import { sql } from "drizzle-orm";
import type { Database } from "../db/client";

/**
 * Held to the end of the transaction by whoever ends a person's waiting work: their return (`letBackIn`,
 * ./access.ts), the cut of their linked 熊宝 account and the pause of its work. Each goes through the same
 * rows in an order of its own, and would wait for the other.
 */
export const lockAccess = (
  transaction: Pick<Database, "execute">,
  userId: string,
) =>
  transaction.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`access:${userId}`}, 0))`,
  );
