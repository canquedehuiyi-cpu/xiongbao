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
import { appendTaskEvent } from "./events";

/** 卡上 `run_failed` 那一行的 `reason`：熊宝账号断开时停在这里的，不再自动催。 */
export const ACCOUNT_CUT = "account_cut";
export const CARD_CUT_REASON =
  "熊宝账号停用或注销了，先不催员工接着做。用原来的登录跟员工说一声，或者点「再催」，就会接着做。";
/** 断开的人请同事的外部员工做的，记在同事（招聘人）的卡上：停下了，但不说是谁的账号。 */
export const ASKED_CARD_CUT_REASON =
  "这件活先停在这里，不催员工接着做。还要做的话，跟员工说一声，或者点「再催」，就会接着做。";
/** 同上，员工手上正有一轮：那一轮照常做完。 */
const ASKED_ROUND_GOES_ON =
  "员工正在做的这一轮照常做完，之后先不催员工接着做。还要做的话，跟员工说一声，或者点「再催」，就会接着做。";
/** 卡上那句「点「再催」，就会接着做」不再作数：已经催了、取消了。别的原因留着。 */
export const cutLineGone = sql`nullif(nullif(${tasks.lastError}, ${CARD_CUT_REASON}), ${ASKED_CARD_CUT_REASON})`;
/** 同上，只管同事的卡上那一句：又有一轮接着做它了。 */
export const askedLineGone = sql`nullif(${tasks.lastError}, ${ASKED_CARD_CUT_REASON})`;
/** 断开时正跑着的那一轮收尾时，记在卡的经过里。 */
export const ROUND_CUT = "正在做的这一轮停下了，没有做完。";
const isCut = sql<boolean>`coalesce(${taskEvents.detail}->>'reason' = ${ACCOUNT_CUT}, false)`;

/**
 * 卡上写断开的原因，叫本人去催：只写在员工手上的。正等着本人的（许可、回答、验收）照旧等他，那里没有「再催」；断开的事在
 * 卡的经过里有。外部员工要的许可也算在员工手上：它跟着停下的那一轮一起作废，卡随后就回到员工手上。
 */
export const cutOnCardFace = (otherwise: AnyColumn | null) =>
  sql`case when ${tasks.status} = 'running' or (${tasks.status} = 'needs_action' and exists (select 1 from approval_requests ar where ar.tenant_id = "tasks"."tenant_id" and ar.id = "tasks"."pending_approval_id" and ar.action->>'toolRef' like 'acp/%')) then ${CARD_CUT_REASON} else ${otherwise} end`;

/**
 * 绑着的熊宝账号断开时，还在员工手上的在跟的活都记一笔，停在等本人许可的也算：那一轮停下以后，它又回到员工手上。活是凭
 * 哪种登录派的没记，看不出就停：卡和内容都不动，只是检查交付的不再自己开新的一轮催它，到点照样提醒本人
 * （{@link heldSinceCut}）。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。`only`：只记这一件，断开以后才跟起来的（`Delivery.track`）。
 */
export async function holdCards(
  transaction: Pick<Database, "update" | "insert">,
  tenantId: string,
  only?: string,
): Promise<void> {
  const held = await transaction
    .update(tasks)
    .set({ lastError: cutOnCardFace(tasks.lastError) })
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        only === undefined ? undefined : eq(tasks.id, only),
      ),
    )
    .returning({ id: tasks.id, round: tasks.activeRunRef });
  for (const { id, round } of held)
    await appendTaskEvent(transaction, {
      tenantId,
      taskId: id,
      kind: "run_failed",
      actor: "system",
      detail: { reason: ACCOUNT_CUT, error: CARD_CUT_REASON, round },
    });
}

/** 同事的卡上写停住的原因，也只写在员工手上的。 */
export const askedOnCardFace = (otherwise: AnyColumn | null) =>
  sql`case when ${tasks.status} = 'running' then ${ASKED_CARD_CUT_REASON}::text else ${otherwise} end`;

const sayHeld = (
  transaction: Pick<Database, "update">,
  tenantId: string,
  taskId: string,
) =>
  transaction
    .update(tasks)
    .set({ lastError: askedOnCardFace(tasks.lastError) })
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)));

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
  if (held && going.every(known)) return;
  if (!working) await sayHeld(transaction, tenantId, taskId);
  await appendTaskEvent(transaction, {
    tenantId,
    taskId,
    kind: "run_failed",
    actor: "system",
    detail: {
      reason: ACCOUNT_CUT,
      error: working ? ASKED_ROUND_GOES_ON : ASKED_CARD_CUT_REASON,
      going,
    },
  });
}

/**
 * 断开停下的那一轮收尾时问：断开记过以后、它停下以前，才接过来的活，断开没看见，在这里补记。断开看见过的（接下或派出以后
 * 已经记过一笔）不再记：本人可能又动过了。本人派的、别的一轮接下的，也不归这一轮记。
 */
export async function holdUnseen(
  transaction: Pick<Database, "select" | "update" | "insert">,
  tenantId: string,
  taskId: string,
  runId: string,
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
  await holdCards(transaction, tenantId, taskId);
  return await heldSinceCut(transaction, tenantId, taskId);
}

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
    .select({ at: taskEvents.createdAt, detail: taskEvents.detail })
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
        gt(taskEvents.createdAt, cut.at),
        or(
          sql`${taskEvents.actor} like 'user:%'`,
          and(
            isNotNull(runId),
            going
              ? // 那一轮照常做完的不算：还是断开的那个人要的。
                and(
                  ...going.map((run) => sql`not starts_with(${runId}, ${run})`),
                )
              : or(
                  sql`${runId} is distinct from ${cut.detail.round ?? null}::text`,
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

/** 断开时同事的员工正在做的那一轮（`runId`）现在做完了：之后不再催，卡上这时写明。 */
export const askedRoundOver = async (
  transaction: Pick<Database, "select">,
  tenantId: string,
  taskId: string,
  runId: string,
): Promise<boolean> =>
  (await holding(transaction, tenantId, taskId))?.going?.some((run) =>
    runId.startsWith(run),
  ) === true;
