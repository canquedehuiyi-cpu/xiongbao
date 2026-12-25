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
