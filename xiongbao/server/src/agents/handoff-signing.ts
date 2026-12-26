import { randomUUID } from "node:crypto";
import { workingSince } from "../tenant/working-since";
import { mintRunAssertion, type RunAssertion } from "./callback-token";
import type { HandoffWork } from "./handoff-runner";

/**
 * The signed run identity for a queued handoff delivery.
 *
 * Kept outside index.ts so tests can exercise the same production boundary without booting the
 * server. The queue already carries the original run context; this function is the single place that
 * turns that queued context into the assertion the addressed Bot receives.
 */
export function handoffDeliveryRunAssertion(
  work: HandoffWork,
  runId: string,
  claim?: RunAssertion["handoff"],
): RunAssertion {
  const acceptedAt = workingSince(work.actorId);
  return {
    botId: work.toBotId,
    actorId: work.actorId,
    runId,
    threadId: work.threadId,
    depth: work.depth,
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
    ...(work.initiator ? { initiator: work.initiator } : {}),
    ...(claim ? { handoff: claim } : {}),
  };
}

export function signHandoffDeliveryRun(
  work: HandoffWork,
  encryptionKey: string,
  runId: string = randomUUID(),
  claim?: RunAssertion["handoff"],
): string {
  return mintRunAssertion(
    handoffDeliveryRunAssertion(work, runId, claim),
    encryptionKey,
  );
}
