import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { tenantId } from "./tenant";

/**
 * Who has been invited to make an account (migration 0019).
 *
 * Identity data of the deployment, like `users` and `revoked_access`: no tenant column and no
 * row-level security, read and written only by the sign-in hooks, the administrator's routes and the
 * server's shell. A row is never deleted, only accepted or revoked, so who let whom in stays on record.
 */
export const signupInvitations = pgTable(
  "signup_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Trimmed and lower-cased, as `revoked_access.email` is. */
    email: text("email").notNull(),
    /** A 熊宝 account's name when it was invited, for the administrator's list. Null for an address. */
    inviteeName: text("invitee_name"),
    /** `admin` only from the server's shell (`scripts/grant-admin.ts`); the screen invites `user`. */
    role: text("role").$type<"user" | "admin">().notNull().default("user"),
    /** SHA-256 of the code in the link. The code itself is shown once and stored nowhere. */
    tokenHash: text("token_hash").notNull().unique(),
    /** A person's id, or `server-shell`. Not a foreign key, for the reason `revoked_by` is not. */
    invitedBy: text("invited_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedUserId: text("accepted_user_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("signup_invitations_one_open")
      .on(table.email)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    check(
      "signup_invitations_email_normal",
      sql`${table.email} = lower(btrim(${table.email})) AND ${table.email} <> ''`,
    ),
    check(
      "signup_invitations_role_check",
      sql`${table.role} IN ('user', 'admin')`,
    ),
    check(
      "signup_invitations_settled_once",
      sql`${table.acceptedAt} IS NULL OR ${table.revokedAt} IS NULL`,
    ),
  ],
);

const ownerOrPlatform = sql`tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.tenant_id', true) = 'platform'`;

/**
 * Which version of the terms and the privacy policy each person agreed to, when, and where (migration 0019).
 *
 * Evidence, so it is insert-only: there is no policy and no grant to change or delete a row. Which rows
 * still count is decided when they are read (`legal/consent.ts`), so one person can have several, and one
 * that stopped counting stays as it was written. `content_digest` is the digest of the two texts as they
 * stood, which says what was agreed to even if somebody later edits a text without giving it a new version.
 */
export const legalAcceptances = pgTable(
  "legal_acceptances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    version: text("version").notNull(),
    contentDigest: text("content_digest").notNull(),
    /** Where they agreed (`ConsentBy`): the web page, this product's phone app, or 熊宝接话, which reports it. */
    acceptedVia: text("accepted_via")
      .$type<"web" | "app" | "phone">()
      .notNull()
      .default("web"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * What 熊宝接话's server said about the tap: the 熊宝 account it spoke for, its own number for that request
     * and its own clock. All three for a report and none otherwise. When somebody agreed is `accepted_at`.
     */
    reportedAccountId: text("reported_account_id"),
    reportedRequestId: text("reported_request_id"),
    reportedAt: timestamp("reported_at", { withTimezone: true }),
  },
  (table) => [
    index("legal_acceptances_owner_idx").on(table.tenantId, table.acceptedAt),
    check(
      "legal_acceptances_via_check",
      sql`${table.acceptedVia} IN ('web', 'app', 'phone')`,
    ),
    check(
      "legal_acceptances_reported_check",
      sql`num_nonnulls(${table.reportedAccountId}, ${table.reportedRequestId}, ${table.reportedAt}) = CASE WHEN ${table.acceptedVia} = 'phone' THEN 3 ELSE 0 END`,
    ),
    check(
      "legal_acceptances_owner",
      sql`${table.tenantId} NOT IN ('system', 'platform', 'team')`,
    ),
    pgPolicy("legal_acceptances_owner_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: ownerOrPlatform,
    }),
    pgPolicy("legal_acceptances_owner_insert", {
      as: "permissive",
      for: "insert",
      to: "public",
      withCheck: ownerOrPlatform,
    }),
    // The table's grants leave these two out: an agreement is written once and never changed.
    pgPolicy("legal_acceptances_owner_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: ownerOrPlatform,
      withCheck: ownerOrPlatform,
    }),
    pgPolicy("legal_acceptances_owner_delete", {
      as: "permissive",
      for: "delete",
      to: "public",
      using: ownerOrPlatform,
    }),
  ],
).enableRLS();
