/**
 * Who may become a new account. Existing accounts never pass through here: signing in is not signing up.
 *
 * Asked at the one seam every account goes through, Better Auth's `createUser` (`validateUserInfo` with
 * `action: "create-user"`), so a route called directly answers the same as the screen, and a way in
 * that a later version adds is refused until somebody decides about it here.
 *
 * With `SIGNUP_MODE=invite`, the default, a new account needs one of:
 *  - an invitation (`invitations.ts`), for an address or for a 熊宝 account by its number;
 *  - a directory whoever runs this deployment connected: SCIM, a registered SAML or OIDC provider,
 *    Okta, or Microsoft limited to one directory. Who is in it is their decision already;
 *  - an address the provider verified that INITIAL_ADMIN_EMAILS names, or whose domain
 *    SIGNIN_ALLOWED_EMAIL_DOMAINS names. Verified by the provider, because a password sign-up only
 *    types an address, and a list checked against typed text admits anybody who can read it.
 */
import type { SignUpMode } from "../config";
import { ACCOUNT_METHOD } from "../xiongbao-account/identity";
import { emailDomainAllowed } from "./email-domain";
import type { InvitationGrant, InvitationStore } from "./invitations";
import { isConfiguredAdmin } from "./roles";

export type SignUpArrival = {
  /** Better Auth's `source.method`: `email-password`, `oauth`, `sso-oidc`, `sso-saml`, `scim`, or ours, `xiongbao-account`. */
  method: string;
  /** The OAuth provider, when `method` is `oauth`. */
  providerId?: string | undefined;
  email: string | undefined;
  /** What the provider said about the address. Always false for a password sign-up. */
  emailVerified: boolean;
  /** The code from the invitation link, as the request carried it. */
  invitationCode?: string | undefined;
};

export type SignUpVerdict =
  | { allowed: true; invitation?: InvitationGrant }
  | { allowed: false };

/** Methods where a directory an administrator connected decides who exists. */
const DIRECTORY_METHODS = new Set(["scim", "sso-oidc", "sso-saml"]);

export function createSignUpGate(options: {
  mode: SignUpMode;
  initialAdminEmails: readonly string[];
  allowedEmailDomains: readonly string[];
  /** OAuth providers that are one organization's own directory: Okta, and single-tenant Microsoft. */
  directoryProviders: readonly string[];
  /** Of those, the ones whose word on an address is taken without a verified flag. */
  vouchingProviders: readonly string[];
  invitations: Pick<InvitationStore, "forCode" | "forVerifiedAddress">;
}) {
  /**
   * The invitation this arrival proves it holds: by the code, or by a provider verifying the invited
   * address, or by a directory whoever runs this deployment connected, whose word on an address is
   * theirs (the same rule `applyConfiguredAdmin` follows). A directory lets its people in without an
   * invitation; asking still matters, because an administrator's invitation carries the role.
   *
   * A password sign-up on an invited address without the code proves nothing.
   *
   * A 熊宝 account arrives on the address made from its number, which only this server gives out after
   * the account service has said who it is (`xiongbao-account/identity.ts`). An invitation for that number
   * is therefore for that person and nobody else, however the link travelled.
   */
  async function invitationOf(
    arrival: SignUpArrival,
  ): Promise<InvitationGrant | undefined> {
    if (!arrival.email) return undefined;
    if (arrival.invitationCode)
      return options.invitations.forCode(arrival.email, arrival.invitationCode);
    const vouched =
      DIRECTORY_METHODS.has(arrival.method) ||
      arrival.method === ACCOUNT_METHOD ||
      (arrival.method === "oauth" &&
        (arrival.emailVerified ||
          (arrival.providerId !== undefined &&
            options.vouchingProviders.includes(arrival.providerId))));
    if (vouched) return options.invitations.forVerifiedAddress(arrival.email);
    return undefined;
  }

  /** Whether this arrival would get in with no invitation at all. */
  function admitsUninvited(arrival: SignUpArrival): boolean {
    if (options.mode === "open") return true;
    if (DIRECTORY_METHODS.has(arrival.method)) return true;
    if (arrival.method !== "oauth") return false;
    if (
      arrival.providerId &&
      options.directoryProviders.includes(arrival.providerId)
    )
      return true;
    return (
      arrival.emailVerified &&
      arrival.email !== undefined &&
      (isConfiguredAdmin(arrival.email, options.initialAdminEmails) ||
        (options.allowedEmailDomains.length > 0 &&
          emailDomainAllowed(arrival.email, options.allowedEmailDomains)))
    );
  }

  return {
    admitsUninvited,
    async admit(arrival: SignUpArrival): Promise<SignUpVerdict> {
      const invitation = await invitationOf(arrival);
      if (invitation) return { allowed: true, invitation };
      return { allowed: admitsUninvited(arrival) };
    },
  };
}

export type SignUpGate = ReturnType<typeof createSignUpGate>;
