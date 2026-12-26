import {
  type AnyColumn,
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  not,
  or,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import { taskEvents, tasks } from "../db/schema";
import { onCard } from "../tenant/void-records";
import { VOIDED_WORDS } from "../tenant/voided";
import { forEveryone } from "../xiongbao-account/sign-in";
import { appendTaskEvent } from "./events";

/** 卡上 `run_failed` 那一行的 `reason`：熊宝账号断开时停在这里的，不再自动催。 */
export const ACCOUNT_CUT = "account_cut";
export const CARD_CUT_REASON =
  "熊宝账号停用或注销了，先不催员工接着做。用原来的登录跟员工说一声，或者点「再催」，就会接着做。";
/** 断开时正跑着的那一轮收尾时，记在卡的经过里。 */
export const ROUND_CUT = "正在做的这一轮停下了，没有做完。";
const isCut = sql<boolean>`coalesce(${taskEvents.detail}->>'reason' = ${ACCOUNT_CUT}, false)`;

/**
 * 卡上写断开的原因，叫本人去催：只写在员工手上的。正等着本人的（许可、回答、验收）照旧等他，那里没有「再催」；断开的事在
 * 卡的经过里有。外部员工要的许可也算在员工手上：它跟着停下的那一轮一起作废，卡随后就回到员工手上。
 */
export const cutOnCardFace = (
  otherwise: AnyColumn | null,
  reason = CARD_CUT_REASON,
) =>
  sql`case when ${tasks.status} = 'running' or (${tasks.status} = 'needs_action' and exists (select 1 from approval_requests ar where ar.tenant_id = "tasks"."tenant_id" and ar.id = "tasks"."pending_approval_id" and ar.action->>'toolRef' like 'acp/%')) then ${onCard(reason)} else ${otherwise} end`;

/**
 * 绑着的熊宝账号断开时，还在员工手上的在跟的活都记一笔，停在等本人许可的也算：那一轮停下以后，它又回到员工手上。活是凭
 * 哪种登录派的没记，看不出就停：卡和内容都不动，只是检查交付的不再自己开新的一轮催它，到点照样提醒本人
 * （{@link heldSinceCut}）。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。`onlyTask`：只记这一件，断开以后才跟起来的（`Delivery.track`）。整个账号停用时
 * 也这样停在这里，`reason` 是那时的原因，`reasons` 里有的卡用它自己的（`tenant/void-waiting.ts`）。协作群组里的卡以后可能
 * 归同事看，连经过里也不写是谁的账号（{@link onCard}）。
 */
export async function holdCards(
  transaction: Pick<Database, "update" | "insert">,
  tenantId: string,
  {
    onlyTask,
    reason = CARD_CUT_REASON,
    reasons,
  }: {
    onlyTask?: string;
    reason?: string;
    reasons?: ReadonlyMap<string, string>;
  } = {},
): Promise<void> {
  const held = await transaction
    .update(tasks)
    .set({ lastError: cutOnCardFace(tasks.lastError, reason) })
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        onlyTask === undefined ? undefined : eq(tasks.id, onlyTask),
      ),
    )
    .returning({
      id: tasks.id,
      round: tasks.activeRunRef,
      source: tasks.source,
    });
  for (const { id, round, source } of held) {
    const own = reasons?.get(id);
    const why = own ?? reason;
    if (own)
      await transaction
        .update(tasks)
        .set({ lastError: onCard(own) })
        .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, id)));
    await appendTaskEvent(transaction, {
      tenantId,
      taskId: id,
      kind: "run_failed",
      actor: "system",
      detail: {
        reason: ACCOUNT_CUT,
        error: source === "group_run" ? forEveryone(why) : why,
        round,
      },
    });
  }
}

/** 卡上不再说停用作废了，别的原因照旧留着：又有一轮接着做它。 */
export const withoutVoid = sql`case when ${inArray(tasks.lastError, [...VOIDED_WORDS])} then null else ${tasks.lastError} end`;

/** 卡的这一行是不是说它停在这里、不再自动催。 */
export const saysHeld = (line: { kind: string; detail: unknown }) =>
  line.kind === "run_failed" &&
  (line.detail as { reason?: unknown } | null)?.reason === ACCOUNT_CUT;

/**
 * 整个账号停用时停在这里、那以后还没人接着做过的卡，停住它时写的原因。`runId`：只问那时正跑着的是不是这一轮，它收尾
 * 时卡上还写那个原因。
 */
export async function voidedRound(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
  runId?: string,
): Promise<string | null> {
  const [held] = await database
    .select({ why: sql<string>`${taskEvents.detail}->>'error'` })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        eq(taskEvents.kind, "run_failed"),
        inArray(sql`${taskEvents.detail}->>'error'`, [...VOIDED_WORDS]),
        runId === undefined
          ? undefined
          : or(
              sql`${taskEvents.detail}->>'round' = ${runId}`,
              // 那一轮在停用以前又接下了另一件活：编号挪到了那张卡上（`Delivery.accept`），停住这张卡时没写是哪一轮。
              sql`(${taskEvents.detail}->>'round' is null and exists (select 1 from task_events moved where moved.tenant_id = ${tenantId} and moved.kind = 'accepted' and moved.detail->>'runId' = ${runId} and moved.created_at <= "task_events"."created_at"))`,
            ),
      ),
    )
    .orderBy(desc(taskEvents.createdAt))
    .limit(1);
  return held && (await heldSinceCut(database, tenantId, taskId))
    ? held.why
    : null;
}

/**
 * 断开停下的那一轮收尾时问：断开记过以后、它停下以前，才接过来的活，断开没看见，在这里补记。断开看见过的（接下或派出以后
 * 已经记过一笔）不再记：本人可能又动过了。本人派的、别的一轮接下的，也不归这一轮记。整个账号停用的，`reason` 是那时的原因。
 */
export async function holdUnseen(
  transaction: Pick<Database, "select" | "update" | "insert">,
  tenantId: string,
  taskId: string,
  runId: string,
  reason?: string,
): Promise<boolean> {
  const [last] = await transaction
    .select({ kind: taskEvents.kind })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.tenantId, tenantId),
        eq(taskEvents.taskId, taskId),
        or(
          and(
            eq(taskEvents.kind, "accepted"),
            sql`${taskEvents.detail}->>'runId' = ${runId}`,
          ),
          and(
            eq(taskEvents.kind, "dispatched"),
            sql`${taskEvents.actor} not like 'user:%'`,
          ),
          and(eq(taskEvents.kind, "run_failed"), isCut),
        ),
      ),
    )
    .orderBy(desc(taskEvents.createdAt))
    .limit(1);
  if (!last || last.kind === "run_failed") return false;
  await holdCards(transaction, tenantId, { onlyTask: taskId, reason });
  return await heldSinceCut(transaction, tenantId, taskId);
}

/**
 * 断开以后，这件活还没人接着做过。断开时正跑着的那一轮被停下，随后收尾不算（它收尾也记这个 `reason`，从最后一笔算起）；
 * 它没被停下、照常跑完了，或者后来自己出错了，是原来的登录安排的，这件活也就是，照常检查交付。本人在卡上做了什么，或者又跑完一轮，也照常检查。
 * 账号恢复或换绑了也一样，不自己接上。
 */
export async function heldSinceCut(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<boolean> {
  const line = and(
    eq(taskEvents.tenantId, tenantId),
    eq(taskEvents.taskId, taskId),
  );
  const [cut] = await database
    .select({ id: taskEvents.id, detail: taskEvents.detail })
    .from(taskEvents)
    .where(and(line, eq(taskEvents.kind, "run_failed"), isCut))
    .orderBy(desc(taskEvents.createdAt))
    .limit(1);
  if (!cut) return false;
  const runId = sql`${taskEvents.detail}->>'runId'`;
  const [since] = await database
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        line,
        // 在库里比：取出来只到毫秒，同一毫秒里先记的那一笔就成了后记的。
        gt(
          taskEvents.createdAt,
          sql`(select cut.created_at from task_events cut where cut.id = ${cut.id})`,
        ),
        or(
          sql`${taskEvents.actor} like 'user:%'`,
          and(
            isNotNull(runId),
            or(
              // 停住这张卡时没写是哪一轮的（同上），它收尾的那一笔认得出：它写的别的行也不算又接着做了。
              and(
                sql`${runId} is distinct from ${cut.detail.round ?? null}::text`,
                sql`not exists (select 1 from task_events ended where ended.tenant_id = ${tenantId} and ended.task_id = ${taskId} and ended.kind in ('run_ended', 'run_failed') and ended.detail->>'reason' = ${ACCOUNT_CUT} and ended.detail->>'runId' = ${runId})`,
              ),
              // 被别的一轮接替的不算：它自己怎么收的尾没人知道。
              and(
                inArray(taskEvents.kind, ["run_ended", "run_failed"]),
                not(isCut),
                sql`${taskEvents.detail}->>'reason' is distinct from 'superseded'`,
              ),
            ),
          ),
        ),
      ),
    )
    .limit(1);
  return !since;
}
