import { type RunAssertion, runAssertionIn } from "../agents/callback-token";
import type { ApprovalAction } from "./types";

/** Reads a statement this deployment signed; null when it is not one. */
type ReadRun = (carried: unknown) => RunAssertion | null;

/** The run this deployment signed for the turn an action was asked in, when it is this Bot's and person's. */
export function signedRunOf(
  action: Pick<ApprovalAction, "actorId" | "botId" | "continuation">,
  readRun: ReadRun | undefined,
): RunAssertion | null {
  const carried = runAssertionIn(action.continuation?.forwardedProps);
  const run = carried === undefined ? null : (readRun?.(carried) ?? null);
  return run && run.actorId === action.actorId && run.botId === action.botId
    ? run
    : null;
}

/**
 * The same, when the turn was a colleague's, in a thread of its own that no conversation shows. Its
 * `threadId` is the conversation the work was handed on from, which only the signature vouches for: the
 * thread itself says nothing of where it belongs.
 */
export function handedOnRun(
  action: Pick<
    ApprovalAction,
    "actorId" | "botId" | "threadId" | "continuation"
  >,
  readRun: ReadRun | undefined,
): RunAssertion | null {
  const run = signedRunOf(action, readRun);
  return run?.handoff && run.threadId && run.threadId !== action.threadId
    ? run
    : null;
}
