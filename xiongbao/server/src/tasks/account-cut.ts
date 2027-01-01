import {
  type AnyColumn,
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import { acpTurns, taskEvents, tasks } from "../db/schema";
import { cardSays, onCard } from "../tenant/void-records";
import { VOIDED_WORDS } from "../tenant/voided";
import { forEveryone } from "../xiongbao-account/sign-in";
import { appendTaskEvent } from "./events";

/** 卡上 `run_failed` 那一行的 `reason`：熊宝账号断开时停在这里的，不再自动催。 */
export const ACCOUNT_CUT = "account_cut";
export const CARD_CUT_REASON =
  "熊宝账号停用或注销了，先不催员工接着做。用原来的登录跟员工说一声，或者点「再催」，就会接着做。";
/** 断开的人请同事的外部员工做的，记在同事（招聘人）的卡上：停下了，但不说是谁的账号。 */
export const ASKED_CARD_CUT_REASON =
  "这件活先停在这里，不催员工接着做。还要做的话，跟员工说一声，或者点「再催」，就会接着做。";
/** 同上，员工还没接下过：原话随那一轮作废了，「再催」只带得上卡上的标题。 */
export const ASKED_CARD_UNHEARD_REASON =
  "这件活先停在这里，不催员工接着做。员工还没收到原来的要求，点「再催」只会带上这张卡的标题；要做的话，请把要求再跟员工说一遍，再取消这张卡。";
const ASKED_WORDS = [ASKED_CARD_CUT_REASON, ASKED_CARD_UNHEARD_REASON];
/** 同上，员工手上正有一轮：那一轮照常做完。 */
const ASKED_ROUND_GOES_ON =
  "员工正在做的这一轮照常做完，之后先不催员工接着做。还要做的话，跟员工说一声，或者点「再催」，就会接着做。";
/** 卡上那句「点「再催」，就会接着做」不再作数：已经催了、取消了。别的原因留着。 */
export const cutLineGone = sql`case when ${cardSays([CARD_CUT_REASON, ...ASKED_WORDS])} then null else ${tasks.lastError} end`;
/** 同上，只管同事的卡上那一句：又有一轮排着要接着做它了。 */
export const askedLineGone = sql`case when ${inArray(tasks.lastError, ASKED_WORDS)} then null else ${tasks.lastError} end`;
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

/** 卡上不再说停用作废了、同事的卡不再说停在这里，别的原因照旧留着：又有一轮接着做它。 */
export const withoutVoid = sql`case when ${inArray(tasks.lastError, [...VOIDED_WORDS, ...ASKED_WORDS])} then null else ${tasks.lastError} end`;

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

/** 同事的卡上写停住的原因，也只写在员工手上的。 */
export const askedOnCardFace = (otherwise: AnyColumn | null) =>
  sql`case when ${tasks.status} <> 'running' then ${otherwise} when ${tasks.acceptedAt} is null then ${ASKED_CARD_UNHEARD_REASON}::text else ${ASKED_CARD_CUT_REASON}::text end`;

/** 卡上写明停住了，答写了哪一句。 */
async function sayHeld(
  transaction: Pick<Database, "update">,
  tenantId: string,
  taskId: string,
  only?: SQL,
): Promise<string> {
  const [card] = await transaction
    .update(tasks)
    .set({ lastError: askedOnCardFace(tasks.lastError) })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId), only))
    .returning({ said: tasks.lastError });
  return card?.said === ASKED_CARD_UNHEARD_REASON
    ? ASKED_CARD_UNHEARD_REASON
    : ASKED_CARD_CUT_REASON;
}

/**
 * 断开的人在群里请同事的外部员工做的，卡在同事那里跟着。只收排着的那一轮，检查交付的过几分钟又会自己开一轮去做它，所以卡
 * 也停住。员工正在做的一轮不停（`going`：它可能用的各种 run id 的开头），照常做完，它交了东西、出了错都照记，只是之后不催。
 *
 * 已经停着的不再记：同一次断开会收两遍。恢复以后他又交代了一轮、正在做时再断开的，那一轮前一笔里没有，要再记一笔，不然它
 * 一收尾就算又有人接着做了。在平台帧里、和断开同一笔事务里调。
 *
 * `working`：那一轮真的还没完。卡上记着的一轮可能早就停了、只是没人来收尾，那时当场就写明停住了。
 */
export async function holdAskedCard(
  transaction: Pick<Database, "select" | "update" | "insert">,
  tenantId: string,
  taskId: string,
  going: string[],
  working: boolean,
): Promise<void> {
  const held = await holding(transaction, tenantId, taskId);
  const known = (run: string) =>
    held?.going?.some((before) => run.startsWith(before)) === true;
  if (held && going.every(known)) {
    // 又排了一轮，还没开始就又断开：那时擦掉的这一句写回去。别的原因留着。
    if (!working)
      await sayHeld(transaction, tenantId, taskId, isNull(tasks.lastError));
    return;
  }
  const said = working
    ? ASKED_ROUND_GOES_ON
    : await sayHeld(transaction, tenantId, taskId);
  await appendTaskEvent(transaction, {
    tenantId,
    taskId,
    kind: "run_failed",
    actor: "system",
    detail: {
      reason: ACCOUNT_CUT,
      error: said,
      going,
      // 网页的接活回执凭它分：还在做着，还是已经停在这里（`app/src/lib/tasks/delivery-chat.ts`）。
      ...(working ? { goesOn: true } : {}),
    },
  });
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

/** 这一轮是不是这张卡的（`card` 是它在查询里的名字）：开卡的那一轮，正做着的，和经过里记着的。 */
export const roundOf = (card: SQL, run: SQL) =>
  sql`(coalesce(${run} in (${card}.run_ref, ${card}.active_run_ref), false) or exists (select 1 from ${taskEvents} line where line.tenant_id = ${card}.tenant_id and line.task_id = ${card}.id and line.detail->>'runId' = ${run}))`;

/**
 * 外部员工的一轮轮到时另起了编号（`acp-<turnId>-…`，`acpRunsOf`），记在这段对话里最新的一张卡上。排它进去的那一轮是别的卡
 * 的，就不算有人接着做这张卡。
 */
const queuedForAnother = (taskId: string, run: SQL) =>
  sql`exists (select 1 from ${acpTurns} turn join ${tasks} other on other.tenant_id = turn.tenant_id and other.thread_ref = turn.thread_id and other.id <> ${taskId} where ${run} like 'acp-%' and turn.turn_id = left(substr(${run}, 5), -9) and ${roundOf(sql.raw("other"), sql`turn.prompt->>'runRef'`)})`;

/** 一直停着的那一笔，没有的答 undefined。`going`：断开时同事的员工正在做的那一轮。 */
async function holding(
  database: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
): Promise<{ going?: string[] } | undefined> {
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
  if (!cut) return undefined;
  const runId = sql`${taskEvents.detail}->>'runId'`;
  const going = Array.isArray(cut.detail.going)
    ? (cut.detail.going as string[])
    : undefined;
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
          and(
            sql`${taskEvents.actor} like 'user:%'`,
            // 同事的卡上写着要点「再催」才接着做：只改了时间、标准的，批了、没批延期的不算。
            going
              ? notInArray(taskEvents.kind, [
                  "edited",
                  "extension_granted",
                  "extension_denied",
                ])
              : undefined,
          ),
          and(
            isNotNull(runId),
            going
              ? // 那一轮照常做完的不算：还是断开的那个人要的。
                and(
                  ...going.map((run) => sql`not starts_with(${runId}, ${run})`),
                  not(queuedForAnother(taskId, runId)),
                )
              : or(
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
  return since ? undefined : { ...(going ? { going } : {}) };
}

/**
 * 断开以后，这件活还没人接着做过。断开时正跑着的那一轮被停下，随后收尾不算（它收尾也记这个 `reason`，从最后一笔算起）；
 * 它没被停下、照常跑完了，或者后来自己出错了，是原来的登录安排的，这件活也就是，照常检查交付。本人在卡上做了什么，或者又跑完一轮，也照常检查。
 * 账号恢复或换绑了也一样，不自己接上。断开的人请同事做的（{@link holdAskedCard}），同事动过、或者又交代了一轮才算。
 */
export const heldSinceCut = async (
  ...card: Parameters<typeof holding>
): Promise<boolean> => (await holding(...card)) !== undefined;

/**
 * 检查交付的看到一张没人在做的卡时问：还停着吗。断开时正在做的那一轮没有收尾就没了的，停住的原因还没写在卡上，补上。
 */
export async function heldNobodyAtIt(
  transaction: Pick<Database, "select" | "update">,
  tenantId: string,
  taskId: string,
  lastError: string | null,
): Promise<boolean> {
  const held = await holding(transaction, tenantId, taskId);
  if (held?.going && lastError === null)
    await sayHeld(transaction, tenantId, taskId);
  return held !== undefined;
}

/**
 * 断开时同事的员工正在做的那一轮（`runId`）现在做完了：之后不再催，卡上这时写明。为别的卡排的一轮记到这张卡上来，做完了也
 * 一样：它开工时擦掉的那一句写回去。
 */
export async function askedRoundOver(
  transaction: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<boolean> {
  const held = await holding(transaction, tenantId, taskId);
  if (!held?.going) return false;
  if (held.going.some((run) => runId.startsWith(run))) return true;
  const [other] = await transaction
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.id, taskId),
        queuedForAnother(taskId, sql`${runId}::text`),
      ),
    );
  return other !== undefined;
}
