import { and, eq, isNull, sql } from "drizzle-orm";
import type { ActionBecame } from "../approvals/action-became";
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

/** 中止以后本人才批准、才答的，不再接着做：等他决定的那个动作后来怎么样了，照实说。 */
export const CALLED_OFF_REASONS: Record<ActionBecame, string> = {
  not_done:
    "这次流程已经中止了，这个动作没有做，员工也不会接着做。还要做的话，请重新交代。",
  done: "这次流程已经中止了，员工不会接着做。这个动作已经做了，不用再做一遍。",
  unsure:
    "这次流程已经中止了，员工不会接着做。这个动作已经开始做，但没有确认做成，请先看看它有没有生效。",
};

/** 等本人的这一轮是一次流程叫起的，而他已经中止了那次运行：本人后来再答，也不接着做。在这个人自己的帧里调。 */
export async function runCalledOff(
  database: Pick<Database, "select">,
  tenantId: string,
  initiator: AuditInitiator | null | undefined,
): Promise<boolean> {
  const runId = runOfInitiator(initiator);
  return runId !== undefined && runAborted(database, tenantId, runId);
}

/** 本人已经中止了这次流程运行。在这个人自己的帧里调。 */
export async function runAborted(
  database: Pick<Database, "select">,
  tenantId: string,
  runId: string,
): Promise<boolean> {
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

/** 群组流程停着的这一步，本人已经点了「我处理完了」，或者跳过了：他后来再交还电脑，也不接着做。在这个人自己的帧里调。 */
export async function handledByPerson(
  database: Pick<Database, "select">,
  { tenantId, runId, runRef }: CrewStep,
): Promise<boolean> {
  const [run] = await database
    .select({ id: groupTaskRuns.id })
    .from(groupTaskRuns)
    .where(
      and(
        eq(groupTaskRuns.tenantId, tenantId),
        sql`${groupTaskRuns.id}::text = ${runId}`,
        isNull(groupTaskRuns.flowId),
        sql`exists (select 1 from jsonb_array_elements(${groupTaskRuns.steps}) step where step ->> 'runRef' = ${runRef} and step ->> 'state' in ('done', 'skipped'))`,
      ),
    )
    .limit(1);
  return run !== undefined;
}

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

/** 前面有做过的步骤，接在后面说：流程重新开是从第一步来，会再做一遍。 */
export const STEPS_BEFORE = "前面做过的步骤，从头重新开会再做一遍。";
type AtStep = {
  cursor: number;
  steps: readonly { state: string }[];
  flowId: string | null | undefined;
};
/** 停在第 `cursor` 步（从 0 数）时写的话。WakerFlow 的从停下的那一步重试，不用说；前面的都被跳过了，也不用说。 */
export const noteAtStep = (
  note: string,
  { cursor, steps, flowId }: AtStep,
): string =>
  !flowId && steps.slice(0, cursor).some(({ state }) => state === "done")
    ? `${note}${STEPS_BEFORE}`
    : note;
/** 这一步没做成时写的话：叫他重来的，才接上那一句。 */
export const errorAtStep = (error: string, at: AtStep): string =>
  /重试|重新/.test(error) ? noteAtStep(error, at) : error;

/**
 * 群组流程停在等本人的那一步，写上员工为什么不会自己接着做。流程照样停着，本人自己决定怎么办；已经往下走了的，停着的
 * 就是另一步，不写。WakerFlow 的一步不这样停着，它记失败，从那一步重试。
 *
 * 只写这一步的这句话，别的都不碰，也不动 `revision`：本人这时正好点了「我处理完了」、跳过了后面哪一步，照他的算。
 * 在这个人自己的帧里调。
 */
export async function noteOnParkedStep(
  database: Pick<Database, "update">,
  { reason, ...step }: CrewStep & { reason: string },
): Promise<void> {
  const { steps, cursor } = groupTaskRuns;
  await database
    .update(groupTaskRuns)
    .set({
      steps: sql`jsonb_set(${steps}, array[${cursor}::text, 'error'], to_jsonb(${reason}::text || case when exists (select 1 from jsonb_array_elements(${steps}) with ordinality before(step, nth) where nth <= ${cursor} and step ->> 'state' = 'done') then ${STEPS_BEFORE}::text else '' end))`,
    })
    .where(and(parkedOn(step), isNull(groupTaskRuns.flowId)));
}
