import { and, eq, isNull, sql } from "drizzle-orm";
import type { AuditInitiator } from "../audit";
import type { Database } from "../db/client";
import { groupTaskRuns } from "../db/schema";
import { GROUP_RUN_PREFIX } from "./initiator";

/** 这一轮就是哪次流程运行自己叫起的一步；不是的，没有。 */
export const crewRunOf = (
  initiator: AuditInitiator | null | undefined,
): string | undefined =>
  initiator?.kind === "routine" && initiator.id.startsWith(GROUP_RUN_PREFIX)
    ? initiator.id.slice(GROUP_RUN_PREFIX.length)
    : undefined;

/** 叫起一轮的是哪次流程运行；转交给别的员工做的，看最早是谁。不是流程叫起的，没有。 */
export const runOfInitiator = (
  asked: AuditInitiator | null | undefined,
): string | undefined =>
  crewRunOf(asked?.kind === "handoff" ? asked.origin : asked);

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

/** 流程的一步：哪次运行，这一步的卡叫什么（步骤上的 `runRef`）。 */
export type CrewStep = { tenantId: string; runId: string; runRef: string };

/** 那次运行正停在这一步上。 */
const parkedOn = ({ tenantId, runId, runRef }: CrewStep) =>
  and(
    eq(groupTaskRuns.tenantId, tenantId),
    sql`${groupTaskRuns.id}::text = ${runId}`,
    eq(groupTaskRuns.status, "awaiting_action"),
    sql`${groupTaskRuns.steps} -> ${groupTaskRuns.cursor} ->> 'runRef' = ${runRef}`,
  );

/** 问看板上一步的卡时用：那次运行正停在这一步上。 */
export const stepParked = (step: CrewStep) =>
  sql`exists (select 1 from ${groupTaskRuns} where ${parkedOn(step)})`;

/** 问看板上一步的卡时用：那次运行已经被本人中止，这一步是它的。 */
export const stepCalledOff = ({ tenantId, runId, runRef }: CrewStep) =>
  sql`exists (select 1 from ${groupTaskRuns} where ${and(
    eq(groupTaskRuns.tenantId, tenantId),
    sql`${groupTaskRuns.id}::text = ${runId}`,
    eq(groupTaskRuns.status, "aborted"),
    sql`exists (select 1 from jsonb_array_elements(${groupTaskRuns.steps}) step where step ->> 'runRef' = ${runRef})`,
  )})`;

/**
 * 群组流程停在等本人的那一步，写上员工为什么不会自己接着做。流程照样停着，本人自己决定怎么办；已经往下走了的，停着的
 * 就是另一步，不写。WakerFlow 的一步不这样停着，它记失败，从那一步重试。
 *
 * 不动 `revision`：写的只是一句话，本人这时正好点了「我处理完了」，照他的算。在这个人自己的帧里调。
 */
export async function noteOnParkedStep(
  database: Pick<Database, "select" | "update">,
  { reason, ...step }: CrewStep & { reason: string },
): Promise<void> {
  const parked = and(parkedOn(step), isNull(groupTaskRuns.flowId));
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
        at === run.cursor ? { ...step, error: reason } : step,
      ),
    })
    .where(parked);
}
