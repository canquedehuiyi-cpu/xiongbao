import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { users } from "./core";

/**
 * Addresses people had here before the one they have now (migration 0020). Written by a trigger on
 * `users`, never by the application, which may only read it: `auth/former-addresses.ts`.
 *
 * Deployment-level identity data, like `users` and `revoked_access`: no tenant column, no row security.
 */
export const formerAddresses = pgTable(
  "former_addresses",
  {
    /** Trimmed and lower-cased. */
    email: text("email").notNull(),
    /** Who had it, not whoever has it now. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * The earliest it is known to have been theirs: when they first changed it for another, or the first
     * audit row with it. Says who of several had it first.
     */
    hadAt: timestamp("had_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.email, table.userId] }),
    index("former_addresses_user_idx").on(table.userId),
    check(
      "former_addresses_email_normal",
      sql`${table.email} = lower(btrim(${table.email})) and ${table.email} <> ''`,
    ),
  ],
);
