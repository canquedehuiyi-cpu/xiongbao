/**
 * The initiator an automation firing's turn carries. In a module of its own, importing nothing but a
 * type, so what settles approvals and waits can ask it without depending on the executor.
 */
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";

const FIRING_INITIATOR_PREFIX = "automation-firing:";

/**
 * Who a firing's turn acts as, for the audit trail and for an approval it stops for: a `routine`
 * initiator naming this firing. The approval snapshot keeps it, so the approval-resume path finds the
 * one firing it settles without a column of its own.
 */
export function automationFiringInitiator(firingId: string): AuditInitiator {
  return { kind: "routine", id: `${FIRING_INITIATOR_PREFIX}${firingId}` };
}

/** The firing an initiator names, or null when it is not an automation firing's. */
export function firingOfInitiator(
  initiator: AuditInitiator | null | undefined,
): string | null {
  if (initiator?.kind !== "routine") return null;
  if (!initiator.id.startsWith(FIRING_INITIATOR_PREFIX)) return null;
  const id = initiator.id.slice(FIRING_INITIATOR_PREFIX.length);
  return id === "" ? null : id;
}
