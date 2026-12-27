import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./core";
import { jsonb } from "./json";

/** What an administrator may conclude about one of them. */
export const DIRECTORY_DECISIONS = ["same", "different"] as const;

/** How the administrator checked. Sharing an address is on purpose not one of the ways. */
export const DIRECTORY_BASES = [
  "in_person",
  "hr_record",
  "known_contact",
] as const;

const theirs = sql`current_setting('app.tenant_id', true) = 'platform' OR (current_setting('app.capability', true) = 'admin' AND EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = current_setting('app.tenant_id', true) AND r.role = 'admin'))`;

/**
 * Somebody the company's directory (SCIM) sent, whose address has an account here that nothing shows
 * to be theirs (0021). One row for each of the directory's ids, for an administrator to settle: see
 * `auth/directory-claims.ts`.
 *
 * Identity data of the whole deployment, so no tenant. The sign-in and the directory reach it as
 * `platform`, an administrator in their own frame while they hold the admin capability, nobody else.
 */
export const directoryClaims = pgTable(
  "directory_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: text("connection_id").notNull(),
    /** The directory's own id for the person. */
    externalId: text("external_id").notNull(),
    /** Whose account stood at the address when the directory last asked. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // What the directory last said of the person.
    email: text("email").notNull(),
    userName: text("user_name").notNull(),
    displayName: text("display_name").notNull(),
    active: boolean("active").notNull(),
    /** `title`, `department` and `employeeNumber`, where it sends them. */
    details: jsonb("details").notNull().default({}),
    /**
     * The directory's own entry for the account (`scim_users`), when what it wants is to give that one
     * this id. Null for somebody it wants to add.
     */
    entryId: text("entry_id"),
    firstAskedAt: timestamp("first_asked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastAskedAt: timestamp("last_asked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decision: text("decision", { enum: DIRECTORY_DECISIONS }),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** A digest of the account and the directory's facts the decision was about. */
    decidedAbout: text("decided_about"),
    basis: text("basis", { enum: DIRECTORY_BASES }),
    note: text("note"),
    /**
     * The accounts an administrator said are not this person's. `userId` follows the address the
     * directory sends; this does not, so a "different" goes on holding for the account it was about.
     */
    notTheirs: text("not_theirs").array().notNull().default(sql`'{}'::text[]`),
    /** When the directory last set out to take the account over on the strength of a "same". */
    actingSince: timestamp("acting_since", { withTimezone: true }),
  },
  (table) => [
    unique("directory_claims_person_unique").on(
      table.connectionId,
      table.externalId,
    ),
    index("directory_claims_user_idx").on(table.userId),
    check(
      "directory_claims_external_id_check",
      sql`btrim(${table.externalId}) <> '' AND position('@' in ${table.externalId}) = 0`,
    ),
    check(
      "directory_claims_decision_check",
      sql`${table.decision} IN ('same', 'different')`,
    ),
    check(
      "directory_claims_basis_check",
      sql`${table.basis} IN ('in_person', 'hr_record', 'known_contact')`,
    ),
    check(
      "directory_claims_decided_whole",
      sql`num_nonnulls(${table.decision}, ${table.decidedBy}, ${table.decidedAt}, ${table.decidedAbout}, ${table.basis}, ${table.note}) IN (0, 6)`,
    ),
    pgPolicy("directory_claims_select", {
      for: "select",
      to: "public",
      using: theirs,
    }),
    pgPolicy("directory_claims_insert", {
      for: "insert",
      to: "public",
      withCheck: sql`current_setting('app.tenant_id', true) = 'platform'`,
    }),
    pgPolicy("directory_claims_update", {
      for: "update",
      to: "public",
      using: theirs,
      withCheck: theirs,
    }),
  ],
);

/**
 * Whom the company's directory has stopped, by the id it had for them then (0021): empty when it had none
 * that is one. It gives entries and addresses to somebody else, and their being active says nothing about
 * the person who had the account. Also whose entry it gave another id without stopping them, when
 * somebody has used the account.
 *
 * Written by the database as `scim_users` changes, so that nothing is missed while an older version runs.
 * One that is still here with the entry active is about somebody else than it names (`auth/scim.ts`).
 */
export const directoryStops = pgTable("directory_stops", {
  // Named as Better Auth names a row's id: it reads this in the transaction of the directory's change.
  id: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  /**
   * What the directory deleted since is an id that their entry was only given once they were out. Null
   * for somebody it did not stop.
   */
  stoppedAt: timestamp("stopped_at", { withTimezone: true }).defaultNow(),
});
