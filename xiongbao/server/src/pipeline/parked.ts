import { and, eq, sql } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import type { Database } from "../db/client";
import { groupTaskRuns } from "../db/schema";
import { GROUP_RUN_PREFIX } from "./initiator";

/** 叫起一轮的是哪次流程运行；转交给别的员工做的，看最早是谁。不是流程叫起的，没有。 */
export function runOfInitiator(
  asked: AuditInitiator | null | undefined,
): string | undefined {
  const initiator = asked?.kind === "handoff" ? asked.origin : asked;
  return initiator?.kind === "routine" &&
    initiator.id.startsWith(GROUP_RUN_PREFIX)
    ? initiator.id.slice(GROUP_RUN_PREFIX.length)
    : undefined;
}

/** 等本人的这一轮是一次流程叫起的，而他已经中止了那次运行：本人后来再答，也不接着做。在这个人自己的帧里调。 */
export async function runCalledOff(
  database: Pick<Database, "select">,
  tenantId: string,
  initiator: AuditInitiator | null | undefined,
): Promise<boolean> {
  const runId = runOfInitiator(initiator);
  if (!runId) return false;
  const [run] = await database
    .select({ id: groupTaskRuns.id })
    .from(groupTaskRuns)
    .where(
      and(
        eq(groupTaskRuns.tenantId, tenantId),
        sql`${groupTaskRuns.id}::text = ${runId}`,
        eq(groupTaskRuns.status, "aborted"),
      ),
    )
    .limit(1);
  return run !== undefined;
}

/**
 * 流程停在等本人的那一步，写上员工为什么不会自己接着做。流程照样停着，本人自己决定怎么办；已经往下走了的不写。
 * 在这个人自己的帧里调。
 */
export async function noteOnParkedStep(
  database: Pick<Database, "select" | "update">,
  input: { tenantId: string; runId: string; reason: string },
): Promise<void> {
  const parked = and(
    eq(groupTaskRuns.tenantId, input.tenantId),
    sql`${groupTaskRuns.id}::text = ${input.runId}`,
    eq(groupTaskRuns.status, "awaiting_action"),
  );
  const [run] = await database
    .select({ steps: groupTaskRuns.steps, cursor: groupTaskRuns.cursor })
    .from(groupTaskRuns)
    .where(parked)
    .limit(1)
    .for("update");
  if (!run) return;
  await database
    .update(groupTaskRuns)
    .set({
      steps: run.steps.map((step, at) =>
        at === run.cursor ? { ...step, error: input.reason } : step,
      ),
      revision: sql`${groupTaskRuns.revision} + 1`,
    })
    .where(parked);
}
