import { TURN_LIMITS } from "@xiongbao/toolkit/limits";
import {
  DEFAULT_MAX_ATTEMPTS,
  type WorkItem,
  type WorkQueue,
} from "../work/queue";
import { OWN_COMPUTER_TOOLS } from "./policy";
import type { ApprovalAction } from "./types";

/**
 * WHAT CARRIES A PERSON'S DECISION OR ANSWER ON, AND WHAT IT WAITS BEHIND.
 *
 * A decision (`resume-sweep.ts`) and an answer to a Bot's question (`person-response-sweep.ts`) each
 * start a turn in the conversation that asked, so the two kinds stand in one line per conversation:
 * the later one would otherwise find the conversation busy, and an answer has one try. A decision
 * about something on a computer also stands in that person's computer's line: two turns there at once
 * end each other's desktop session, and a command that waits a minute behind another is given up.
 */
export const ATTEMPTS = {
  "approval.resume": DEFAULT_MAX_ATTEMPTS,
  "person.response": 1,
};

/** What the person reads on an approved action that was not carried out because their access was revoked. */
export const APPROVAL_ACCESS_REVOKED =
  "这个账号的访问权限已被收回，这一步没有执行。";

/** How the two loops claim. */
export const claimInLine = (kind: keyof typeof ATTEMPTS) => ({
  kind,
  maxAttempts: ATTEMPTS[kind],
  oneAtATimeBy: ["threadId", "computer"],
  inLineWith: ATTEMPTS,
  // What the person decided is kept, not used up by a refusal, while they have new terms to agree to.
  keepUntilAgreed: true,
});

/**
 * How long a server that stops goes on holding what it was carrying on. For the rest of a 10 or 15
 * minute lease, its lines would stay closed until a desktop action allowed meanwhile is too old to run.
 * A little longer than the dead turn's hold on its conversation: sooner, the retries, ten seconds apart,
 * would use themselves up against it.
 */
export const LEAVE_WITHIN_MS = (TURN_LIMITS.lockTtlSeconds + 10) * 1000;

/**
 * The lines a decision stands in, kept in its work item's payload. The computer's is named after the
 * person: a decision for a Bot with a computer of its own waits behind their own computer too.
 */
export const linesOf = (
  owner: string,
  action: Pick<ApprovalAction, "threadId" | "toolRef">,
) => ({
  threadId: action.threadId,
  ...(OWN_COMPUTER_TOOLS.test(action.toolRef) ? { computer: owner } : {}),
});

/**
 * Work a server before 0.2.29 saved names no line, and in a rolling upgrade one may still be saving it
 * beside this one. The first claim names it and puts it back, for the next claim to keep in line. The
 * queue hands out what has been due longest, so whatever else is unnamed is named before anything put
 * back here, due a second later, is run.
 *
 * KNOWN LIMIT: what an older server is carrying on right now stays unnamed until it lets go, so while the
 * two run side by side, another decision of the same conversation or computer can start beside it.
 *
 * NOBODY'S WORK IS LOOKED FOR ACROSS PEOPLE. The queue's own claim hands the item out, and the loops
 * call this in the frame of the person stamped on the row, after the same checks that let them run it.
 */
export async function putInLine(
  queue: Pick<WorkQueue, "release">,
  item: Pick<WorkItem, "kind" | "key" | "payload">,
  claimedBy: string,
  lines: { threadId: string; computer?: string } | undefined,
): Promise<boolean> {
  if (item.payload.threadId !== undefined || !lines?.threadId) return false;
  await queue.release({
    kind: item.kind,
    key: item.key,
    owner: claimedBy,
    delayMs: 1_000,
    uncounted: true,
    payload: lines,
  });
  return true;
}
