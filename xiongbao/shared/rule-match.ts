/**
 * How an approval rule's patterns match, in one place for the gate and for the page that lists what a
 * person has allowed.
 *
 * The gate (`ruleMatches` in server/src/approvals/policy.ts) asks whether a rule covers one action. The
 * page asks something the gate never has to: whether two answers allow the same thing, so that taking
 * one back does not promise a question the other one still answers.
 */

/** `*` matches any run of characters; everything else is literal and the whole value must match. */
export function globMatches(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "s").test(value);
}

/**
 * The coding tools stand beside an older tool and follow its rules (期五): a rule or a switch that
 * disables saving files disables replacing a passage of one, a rule about reading covers a content
 * search, a rule about listing covers a search by name.
 */
export const CODING_TOOL_GOVERNED_LIKE: Readonly<Record<string, string>> = {
  computer_edit_file: "computer_write_file",
  computer_grep: "computer_read_file",
  computer_glob: "computer_list_files",
};

/**
 * Whether a rule's tool names this call's tool: itself, or the older tool a coding tool stands beside
 * and follows (期五). A rule about saving files is a rule about replacing a passage of one.
 */
export function toolRefMatches(ruleRef: string, toolRef: string): boolean {
  const like = CODING_TOOL_GOVERNED_LIKE[toolRef];
  return (
    globMatches(ruleRef, toolRef) ||
    (like !== undefined && globMatches(ruleRef, like))
  );
}

/** What an allow covers: a saved rule, a team rule, or an answer for one conversation. */
export type Allowed = {
  botId: string;
  toolRef: string;
  effect: string;
  scope: string;
  /** The one account at the app it is for, where the person holds several. */
  account?: string | null;
};

/**
 * Whether `wide` allows everything `narrow` does. A pattern is compared as text: a `*` in `narrow` is
 * only ever matched by a `*` in `wide`, so this never says yes too much.
 */
export function coversAllowed(wide: Allowed, narrow: Allowed): boolean {
  return (
    sameAccount(wide, narrow) &&
    globMatches(wide.botId, narrow.botId) &&
    toolRefMatches(wide.toolRef, narrow.toolRef) &&
    globMatches(wide.effect, narrow.effect) &&
    globMatches(wide.scope, narrow.scope)
  );
}

/** Whether there is an action both allow, field by field: one pattern reaches into the other. */
export function bothAllow(one: Allowed, other: Allowed): boolean {
  const meet = (
    reaches: (pattern: string, value: string) => boolean,
    left: string,
    right: string,
  ) => reaches(left, right) || reaches(right, left);
  return (
    sameAccount(one, other) &&
    meet(globMatches, one.botId, other.botId) &&
    meet(toolRefMatches, one.toolRef, other.toolRef) &&
    meet(globMatches, one.effect, other.effect) &&
    meet(globMatches, one.scope, other.scope)
  );
}

/** An allow for one account never covers another, nor a call that names none (`ruleMatches`, X1). */
function sameAccount(one: Allowed, other: Allowed): boolean {
  const account = (allowed: Allowed) =>
    allowed.account?.trim().toLowerCase() || null;
  return account(one) === account(other);
}
