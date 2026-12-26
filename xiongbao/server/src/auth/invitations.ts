/**
 * Invitations: how somebody new gets an account once public sign-up is closed (`SIGNUP_MODE`).
 *
 * An invitation is for one address. Its link carries a random code, and the code is the proof: a
 * password sign-up verifies no mailbox, so without it anybody who guessed an invited address could take
 * it. Only the code's digest is stored, so reading the table does not let anybody in.
 *
 * USED ONCE. It is claimed as the last step before the account is written, in one statement that also asks
 * again whether it still works: one withdrawn, or whose sender was suspended, while its sign-up was on the
 * way makes no account, and of two sign-ups racing on one link only one gets past. An account that then
 * cannot be written leaves the invitation used, and an administrator invites again.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  revokedAccess,
  signupInvitations,
  userRoles,
  users,
} from "../db/schema";
import { accessNotRevoked } from "../tenant/access";
import { asPlatform } from "../tenant/context";
import { accountIdOf } from "../xiongbao-account/identity";
import { lockedOutByAccount } from "../xiongbao-account/sign-in";
import { lockRoleAuthority } from "./roles";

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

/** One as the administrator's list shows it: with who sent it, or null for the server's own shell. */
export type ListedInvitation = OpenInvitation & { invitedBy: string | null };

export type InvitationGrant = { id: string; role: InvitationRole };

/** Why an invitation could not be sent: whom it is for, or who sends it. */
export type InvitationRefusal = "has_account" | "access_removed" | "sender_out";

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
  listOpen(): Promise<ListedInvitation[]>;
  /** Withdraw one. False when it is unknown, used or already withdrawn. */
  revoke(id: string): Promise<OpenInvitation | undefined>;
  /** The open invitation this code opens for this address. */
  forCode(email: string, code: string): Promise<InvitationGrant | undefined>;
  /**
   * The open invitation for an address an identity provider has just verified. The provider vouches
   * for the mailbox, which is what the code stands in for, so no code is asked for.
   */
  forVerifiedAddress(email: string): Promise<InvitationGrant | undefined>;
  /** Take it for the account about to be written. False when it stopped working since it was looked up. */
  claim(id: string): Promise<boolean>;
  /** Write down whose account a claimed one became. */
  accept(id: string, userId: string): Promise<void>;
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
   * they sent earlier either: it could be for an address of their own. The database withdraws those as
   * they leave (`xiongbao_invitations_leave_with_inviter`, migration 0019), so that coming back does not
   * bring them back. One who is out by their 熊宝 account alone is not on the deny list, and theirs are
   * withdrawn with the cut (`withdrawInvitationsOf`). One written while its sender was being removed
   * or cut off is missed by both: it lets nobody in while they are out, and is withdrawn as they are let
   * back in. Written out for each question: whether a 熊宝 account is the only way in is settled after this
   * store is made.
   */
  const inviterStands = () =>
    or(
      eq(signupInvitations.invitedBy, SHELL_INVITER),
      sql`exists (
      select 1 from ${users}
      join ${userRoles} on ${userRoles.userId} = ${users.id} and ${userRoles.role} = 'admin'
      where ${users.id} = ${signupInvitations.invitedBy}
        and ${accessNotRevoked(signupInvitations.invitedBy)}
        and not ${lockedOutByAccount()}
    )`,
    );
  const working = () =>
    and(open, gt(signupInvitations.expiresAt, sql`now()`), inviterStands());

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
        // Asked again here: finding out whom a 熊宝 account belongs to takes seconds. Under the lock a
        // change of role takes, so that one either sees this invitation and withdraws it, or is seen here.
        if (invitedBy !== SHELL_INVITER) {
          await lockRoleAuthority(tx, invitedBy);
          const [sender] = await tx
            .select({ id: users.id })
            .from(userRoles)
            .innerJoin(users, eq(users.id, userRoles.userId))
            .where(
              and(
                eq(userRoles.userId, invitedBy),
                eq(userRoles.role, "admin"),
                accessNotRevoked(userRoles.userId),
                sql`not ${lockedOutByAccount()}`,
              ),
            )
            .limit(1);
          if (!sender) return { ok: false, reason: "sender_out" } as const;
        }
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
      // Whether each sender still has access is not the reading administrator's own row to see.
      const rows = await asPlatform(() =>
        database
          .select({ row: columns, inviter: users.name, address: users.email })
          .from(signupInvitations)
          .leftJoin(users, eq(users.id, signupInvitations.invitedBy))
          .where(working())
          .orderBy(desc(signupInvitations.createdAt))
          .limit(LIST_LIMIT),
      );
      return rows.map(({ row, inviter, address }) => ({
        ...shown(row),
        invitedBy: inviter?.trim() || address,
      }));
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
            working(),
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
          and(eq(signupInvitations.email, normalizeAddress(email)), working()),
        )
        .limit(1);
      return row;
    },

    async claim(id) {
      const taken = await database
        .update(signupInvitations)
        .set({ acceptedAt: sql`now()` })
        .where(and(eq(signupInvitations.id, id), working()))
        .returning({ id: signupInvitations.id });
      return taken.length > 0;
    },

    async accept(id, userId) {
      await database
        .update(signupInvitations)
        .set({ acceptedUserId: userId })
        .where(
          and(
            eq(signupInvitations.id, id),
            isNotNull(signupInvitations.acceptedAt),
            isNull(signupInvitations.acceptedUserId),
          ),
        );
    },
  };
}
