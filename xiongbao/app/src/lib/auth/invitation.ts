/**
 * The invitation an address was opened with: `/sign?invited=<email>#invitation=<code>`.
 *
 * The code sits in the fragment, which the browser sends to no server, so it is in no access log and no
 * referrer. The address is only what the link says; the server checks that the two belong together.
 */
export type Invitation = { email: string; code: string };

export function invitationFrom(
  invited: string | undefined,
  hash: string,
): Invitation | null {
  const code = new URLSearchParams(hash.replace(/^#/, "")).get("invitation");
  return invited && code ? { email: invited, code } : null;
}

const KEPT_AS = "xiongbao.invitation";

/**
 * Kept in this tab while somebody is away at a provider's own sign-in page, which comes back to `/sign`
 * without the invitation when the sign-in is refused. Going there without one drops an earlier one.
 */
export function keepInvitation(invitation: Invitation | null): void {
  try {
    if (invitation) sessionStorage.setItem(KEPT_AS, JSON.stringify(invitation));
    else sessionStorage.removeItem(KEPT_AS);
  } catch {
    // A browser that stores nothing loses only this: the link still opens it again.
  }
}

/** The invitation {@link keepInvitation} kept, or null. */
export function keptInvitation(): Invitation | null {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(KEPT_AS) ?? "null");
    if (typeof kept !== "object" || kept === null) return null;
    const { email, code } = kept as Partial<Record<string, unknown>>;
    return typeof email === "string" && typeof code === "string"
      ? { email, code }
      : null;
  } catch {
    return null;
  }
}
