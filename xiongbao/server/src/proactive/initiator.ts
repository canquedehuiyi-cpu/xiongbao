/**
 * The initiator a check-in's run carries, and the one question every door asks of it.
 *
 * In a module of its own, importing nothing but a type, so the plugin store's dispatcher can ask it
 * too (a check-in may only read, there as well as in `restriction.ts`) without depending on the
 * rest of the check-in code.
 */
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";

export const PROACTIVE_INITIATOR_PREFIX = "proactive:";

/**
 * A proactive run's initiator. Recorded as an unattended routine-kind run, so every policy written
 * for unattended work applies to it too, with an id that names it as proactive.
 */
export function proactiveInitiator(runId: string): AuditInitiator {
  return { kind: "routine", id: `${PROACTIVE_INITIATOR_PREFIX}${runId}` };
}

export function isProactiveInitiator(
  initiator: AuditInitiator | undefined | null,
): boolean {
  return (
    !!initiator &&
    "id" in initiator &&
    typeof initiator.id === "string" &&
    initiator.id.startsWith(PROACTIVE_INITIATOR_PREFIX)
  );
}

export function proactiveRunIdOf(initiator: AuditInitiator | undefined) {
  return initiator && isProactiveInitiator(initiator) && "id" in initiator
    ? initiator.id.slice(PROACTIVE_INITIATOR_PREFIX.length)
    : null;
}

/** A run of a goal that is on trial (`trial` on the goal): it may only read, and does nothing. */
export function isTrialInitiator(
  initiator: AuditInitiator | undefined | null,
): boolean {
  return (
    !!initiator &&
    initiator.kind === "responsibility" &&
    "trial" in initiator &&
    initiator.trial === true
  );
}

/**
 * A run held to reading: a check-in, or a goal on trial. Every door that keeps a check-in from
 * writing (the tools it is offered, each call, coordination, the computer, a remote Bot's callback)
 * asks this, so a goal's trial is held by the same rule and not by a second copy of it. What only a
 * check-in has (its light model, its own run ledger) still asks `isProactiveInitiator`.
 */
export function isReadOnlyInitiator(
  initiator: AuditInitiator | undefined | null,
): boolean {
  return isProactiveInitiator(initiator) || isTrialInitiator(initiator);
}
