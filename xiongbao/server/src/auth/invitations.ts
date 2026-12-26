/**
 * Invitations: how somebody new gets an account once public sign-up is closed (`SIGNUP_MODE`).
 *
 * An invitation is for one address. Its link carries a random code, and the code is the proof: a
 * password sign-up verifies no mailbox, so without it anybody who guessed an invited address could take
 * it. Only the code's digest is stored, so reading the table does not let anybody in.
 *
 * USED ONCE, without a claim step. The account is created for the invited address and nothing else, and
 * `users.email` is unique, so two sign-ups racing on one link cannot both succeed. The row is marked
 * after the account exists, which leaves a sign-up that failed half-way free to try again.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  revokedAccess,
  signupInvitations,
  userRoles,
  users,
} from "../db/schema";
import { accountIdOf } from "../xiongbao-account/identity";

/**
 * AN INVITATION FOR A 熊宝 ACCOUNT names it by its number, kept as the dedicated address that number
 * stands for (`xiongbao-account/identity.ts`). Nobody can receive mail there or register it by hand; the
 * account service saying who has arrived is what proves it, so its link needs no code.
 */

/** Who invited, for an invitation made in the server's own shell rather than by a person. */
export const SHELL_INVITER = "server-shell";

/** How long a link works. A week from the screen; a day for the shell's administrator link. */
export const INVITATION_DAYS = 7;
export const ADMIN_INVITATION_DAYS = 1;

/** The most open invitations the screen lists. Far past what one deployment has waiting at once. */
const LIST_LIMIT = 200;

export type InvitationRole = "user" | "admin";

export type OpenInvitation = {
  id: string;
  email: string;
  /** The 熊宝 account it is for, by number and by the name it had when invited; absent for an address. */
  account?: { id: string; name: string };
  role: InvitationRole;
  createdAt: string;
  expiresAt: string;
};

export type InvitationGrant = { id: string; role: InvitationRole };

/** Why an address could not be invited. */
export type InvitationRefusal = "has_account" | "access_removed";

export type InvitationStore = {
  /**
   * Invite an address, and answer the code for its link. The one moment the code is known.
   *
   * An address invited before gets a new link and the old one stops working.
   */
  create(input: {
    email: string;
    /** What the account service calls a 熊宝 account, for whoever reads the list. */
    name?: string;
    role: InvitationRole;
    invitedBy: string;
    days?: number;
  }): Promise<
    | { ok: true; invitation: OpenInvitation; code: string }
    | { ok: false; reason: InvitationRefusal }
  >;
  /** Invitations nobody has used and that still work, newest first. */
  listOpen(): Promise<OpenInvitation[]>;
  /** Withdraw one. False when it is unknown, used or already withdrawn. */
  revoke(id: string): Promise<OpenInvitation | undefined>;
  /** The open invitation this code opens for this address. */
  forCode(email: string, code: string): Promise<InvitationGrant | undefined>;
  /**
   * The open invitation for an address an identity provider has just verified. The provider vouches
   * for the mailbox, which is what the code stands in for, so no code is asked for.
   */
  forVerifiedAddress(email: string): Promise<InvitationGrant | undefined>;
  /**
   * Mark it used, and answer the role it grants. Undefined when it was withdrawn or replaced since it
   * was looked up: then it grants nothing.
   */
  accept(id: string, userId: string): Promise<InvitationRole | undefined>;
};

export const normalizeAddress = (email: string): string =>
  email.trim().toLowerCase();

export const invitationDigest = (code: string): string =>
  createHash("sha256").update(code).digest("hex");

/** The link an invited person opens. The code rides in the fragment, which no server or log is sent. */
export function invitationLink(
  baseUrl: string,
  invitation: { email: string },
  code: string,
): string {
  const link = new URL("/sign", baseUrl);
  link.searchParams.set("invited", invitation.email);
  link.hash = `invitation=${code}`;
  return link.toString();
}

export function createInvitationStore(database: Database): InvitationStore {
  const open = and(
    isNull(signupInvitations.acceptedAt),
    isNull(signupInvitations.revokedAt),
  );
  /**
   * Somebody removed, suspended or no longer an administrator lets nobody in any more, by an invitation
   * they sent earlier either: it could be for an address of their own.
   */
  const inviterStands = or(
    eq(signupInvitations.invitedBy, SHELL_INVITER),
    exists(
      database
        .select({ id: users.id })
        .from(users)
        .innerJoin(
          userRoles,
          and(eq(userRoles.userId, users.id), eq(userRoles.role, "admin")),
        )
        .leftJoin(
          revokedAccess,
          eq(revokedAccess.email, sql`lower(${users.email})`),
        )
        .where(
          and(
            eq(users.id, signupInvitations.invitedBy),
            isNull(revokedAccess.email),
          ),
        ),
    ),
  );
  const working = and(
    open,
    gt(signupInvitations.expiresAt, sql`now()`),
    inviterStands,
  );

  const columns = {
    id: signupInvitations.id,
    email: signupInvitations.email,
    name: signupInvitations.inviteeName,
    role: signupInvitations.role,
    createdAt: signupInvitations.createdAt,
    expiresAt: signupInvitations.expiresAt,
  };
  const shown = ({
    name,
    ...row
  }: {
    id: string;
    email: string;
    name: string | null;
    role: InvitationRole;
    createdAt: Date;
    expiresAt: Date;
  }): OpenInvitation => {
    const accountId = accountIdOf(row.email);
    return {
      ...row,
      ...(accountId ? { account: { id: accountId, name: name ?? "" } } : {}),
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    };
  };

  return {
    async create({ email, name, role, invitedBy, days = INVITATION_DAYS }) {
      const address = normalizeAddress(email);
      const code = randomBytes(32).toString("base64url");
      return database.transaction(async (tx) => {
        // Two administrators inviting one address at once: the second waits and replaces the first.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`xiongbao.invitation:${address}`}, 0))`,
        );
        // First, because removing or closing an account keeps its row: "just sign in" would be wrong.
        const [removed] = await tx
          .select({ email: revokedAccess.email })
          .from(revokedAccess)
          .where(eq(revokedAccess.email, address))
          .limit(1);
        if (removed) return { ok: false, reason: "access_removed" } as const;
        const [account] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(sql`lower(${users.email})`, address))
          .limit(1);
        if (account) return { ok: false, reason: "has_account" } as const;
        await tx
          .update(signupInvitations)
          .set({ revokedAt: new Date() })
          .where(and(eq(signupInvitations.email, address), open));
        const [row] = await tx
          .insert(signupInvitations)
          .values({
            email: address,
            inviteeName: name ?? null,
            role,
            tokenHash: invitationDigest(code),
            invitedBy,
            expiresAt: sql`now() + make_interval(days => ${days}::int)`,
          })
          .returning(columns);
        if (!row) throw new Error("The invitation was not written.");
        return { ok: true, invitation: shown(row), code } as const;
      });
    },

    async listOpen() {
      const rows = await database
        .select(columns)
        .from(signupInvitations)
        .where(working)
        .orderBy(desc(signupInvitations.createdAt))
        .limit(LIST_LIMIT);
      return rows.map(shown);
    },

    async revoke(id) {
      const [row] = await database
        .update(signupInvitations)
        .set({ revokedAt: new Date() })
        .where(and(eq(signupInvitations.id, id), open))
        .returning(columns);
      return row && shown(row);
    },

    async forCode(email, code) {
      const [row] = await database
        .select({ id: signupInvitations.id, role: signupInvitations.role })
        .from(signupInvitations)
        .where(
          and(
            eq(signupInvitations.tokenHash, invitationDigest(code)),
            eq(signupInvitations.email, normalizeAddress(email)),
            working,
          ),
        )
        .limit(1);
      return row;
    },

    async forVerifiedAddress(email) {
      const [row] = await database
        .select({ id: signupInvitations.id, role: signupInvitations.role })
        .from(signupInvitations)
        .where(
          and(eq(signupInvitations.email, normalizeAddress(email)), working),
        )
        .limit(1);
      return row;
    },

    async accept(id, userId) {
      const [row] = await database
        .update(signupInvitations)
        .set({ acceptedAt: new Date(), acceptedUserId: userId })
        .where(and(eq(signupInvitations.id, id), open))
        .returning({ role: signupInvitations.role });
      return row?.role;
    },
  };
}
