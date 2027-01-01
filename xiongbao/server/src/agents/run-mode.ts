import type { RunMode } from "@xiongbao/shared/bot-prompt";
import { currentApprovalContext } from "@xiongbao/toolkit/continuation";
import { approvedDecisionUnderway } from "../approvals/service";
import type { AuditInitiator } from "../audit";
import { isProactiveInitiator } from "../proactive/initiator";

/**
 * Whether anybody is watching a run, read from what started it.
 *
 * A person's own turn is attended. A routine-kind run is not: a routine firing, on its schedule or
 * from Run now (`routines/runner.ts`), and a follow-up the Bot set for itself (`agents/wake-up.ts`).
 * A proactive check-in carries a routine-kind initiator too, named as one (`proactive/initiator.ts`),
 * and gets its own mode because its instruction already says how it finishes. A goal's run
 * (`responsibility`) runs with nobody watching as well. A handoff runs as whatever started the chain.
 *
 * Absent means a run nobody said anything about, which is a person's run in the browser: the
 * runtime's own request path passes no initiator.
 */
export function runModeOf(
  initiator: AuditInitiator | undefined | null,
): RunMode {
  if (!initiator) return "attended";
  if (isProactiveInitiator(initiator)) return "check-in";
  switch (initiator.kind) {
    case "routine":
    case "responsibility":
      return "routine";
    case "handoff":
      return runModeOf(initiator.origin);
    default:
      return "attended";
  }
}

/** Whether nobody is watching a run of this mode, so it has to finish on its own. */
export function isUnattended(mode: RunMode | undefined): boolean {
  return mode !== undefined && mode !== "attended";
}

/**
 * Whose doing it is when the tool being called switches off what arranges work. `byItself`: an employee's
 * own, in a turn nobody is watching, which takes back nothing for the person (`threads/called-off.ts`).
 * Otherwise it is the person's, and `before` is when they said so where that was not just now: they have
 * approved it, or answered the turn. What the turn does on that word of theirs is not taken back with it.
 */
export type SwitchedOff = { byItself?: boolean; before?: string };
export function switchedOffBy(): SwitchedOff {
  const initiator = currentApprovalContext()?.initiator;
  if (!isUnattended(runModeOf(initiator))) return {};
  const approved = approvedDecisionUnderway()?.decidedAt.toISOString();
  if (approved) return { before: approved };
  if (!initiator?.resumed?.said) return { byItself: true };
  const before = initiator.resumed.saidAt ?? initiator.resumed.at;
  return before ? { before } : {};
}
