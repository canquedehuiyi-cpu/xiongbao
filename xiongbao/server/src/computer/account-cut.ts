import {
  type AnyColumn,
  and,
  eq,
  inArray,
  isNotNull,
  ne,
  notExists,
  type SQL,
  sql,
} from "drizzle-orm";
import { FIRING_INITIATOR_PREFIX } from "../automations/types";
import type { Database } from "../db/client";
import {
  automationFirings,
  automations,
  computerWaits,
  responsibilities,
  responsibilityRuns,
  routineRuns,
  routines,
  signInRequests,
} from "../db/schema";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { QUEUED_CUT_REASON } from "../xiongbao-account/sign-in";

/** 断开时停在电脑前等本人的一轮：等他接管、填一个值，或者登录一个网站。 */
export type EndedWait = {
  id: string;
  tenantId: string;
  botId: string;
  threadId: string | null;
};

/** 等着它的那一次例行任务、那一轮长期目标。 */
const waitedOnBy = (waiting: AnyColumn, id: AnyColumn | string[]): SQL => {
  const on = sql`coalesce(${waiting}->>'waitId', ${waiting}->>'signInRequestId')`;
  return Array.isArray(id) ? inArray(on, id) : sql`${on} = ${id}::text`;
};

/**
 * 停在这里的是哪一次自动任务：它的等待没有自己记着，记在续跑里。电脑那张表的续跑存成了一整段字符串，登录那张是对象，
 * `#>>'{}'` 两种都取得出来。
 */
const firedBy = (continuation: AnyColumn): SQL =>
  sql`(${continuation}#>>'{}')::jsonb->'initiator'->>'id' = ${FIRING_INITIATOR_PREFIX}::text || ${automationFirings.id}::text`;

/** 停在这里的活是凭哪张卡跟的：续跑过的记着原来那张。 */
const cardOf = (continuation: unknown): string | undefined => {
  const { cardRef, runId } = (continuation ?? {}) as Record<string, unknown>;
  return [cardRef, runId].find((ref): ref is string => typeof ref === "string");
};

/** 续跑里记着的，是哪一次自动任务的一轮；不是就没有。 */
const firingOf = (continuation: unknown): string[] => {
  const { initiator } = (continuation ?? {}) as {
    initiator?: { id?: unknown };
  };
  const id = initiator?.id;
  return typeof id === "string" && id.startsWith(FIRING_INITIATOR_PREFIX)
    ? [id.slice(FIRING_INITIATOR_PREFIX.length)]
    : [];
};

/**
 * 绑着的熊宝账号断开时，停在电脑前等本人的那些轮次到此为止。以后交还了电脑、登录了网站，或者电脑重启打断了接管，都不再
 * 接着做，账号恢复或换绑了也一样。等的时候没记是凭哪种登录要的，所以都算说不清的；`keepOwn`：看得出是凭原来的登录
 * 安排的例行任务、自动任务和长期目标，照旧等着他。
 *
 * 正接着做的那一轮也一样收：停它的是断开，这里只是不让它再来一次。
 *
 * 在这个人自己的帧里、和断开同一笔事务里调。答提交以后要做的事：关掉看板上的卡，在原来的对话里说一声。
 */
export async function takeBackWaits(
  transaction: Pick<Database, "select" | "update">,
  tenantId: string,
  {
    keepOwn,
    board,
    tell,
  }: {
    keepOwn: boolean;
    board?: Pick<TaskProjector, "finished">;
    tell?: (wait: EndedWait, reason: string) => Promise<unknown>;
  },
): Promise<() => void> {
  /** 没有哪件凭原来的登录安排的活在等它。 */
  const notForOwn = (id: AnyColumn, continuation: AnyColumn) =>
    keepOwn
      ? and(
          notExists(
            transaction
              .select({ one: sql`1` })
              .from(automationFirings)
              .innerJoin(
                automations,
                eq(automations.id, automationFirings.automationId),
              )
              .where(
                and(
                  eq(automationFirings.status, "waiting"),
                  firedBy(continuation),
                  eq(automations.signedInWith, "own"),
                ),
              ),
          ),
          notExists(
            transaction
              .select({ one: sql`1` })
              .from(routineRuns)
              .innerJoin(routines, eq(routines.id, routineRuns.routineId))
              .where(
                and(
                  eq(routineRuns.status, "waiting"),
                  waitedOnBy(routineRuns.waiting, id),
                  eq(routines.signedInWith, "own"),
                ),
              ),
          ),
          notExists(
            transaction
              .select({ one: sql`1` })
              .from(responsibilityRuns)
              .innerJoin(
                responsibilities,
                eq(responsibilities.id, responsibilityRuns.responsibilityId),
              )
              .where(
                and(
                  eq(responsibilityRuns.status, "waiting"),
                  waitedOnBy(responsibilityRuns.waiting, id),
                  eq(responsibilities.signedInWith, "own"),
                ),
              ),
          ),
        )
      : undefined;
  const now = new Date();
  const handoffs = await transaction
    .update(computerWaits)
    .set({ status: "done", finishedAt: now, leaseUntil: null })
    .where(
      and(
        eq(computerWaits.ownerUserId, tenantId),
        ne(computerWaits.status, "done"),
        notForOwn(computerWaits.id, computerWaits.continuation),
      ),
    )
    .returning({
      id: computerWaits.id,
      botId: computerWaits.botId,
      threadId: computerWaits.threadId,
      continuation: computerWaits.continuation,
    });
  // 没有挂着一轮的，是网页上正开着的对话要的：那一轮由断开停下，表单留着没有害处。
  const waiting = and(
    eq(signInRequests.ownerUserId, tenantId),
    inArray(signInRequests.status, [
      "pending",
      "filling",
      "code_required",
      "taken_over",
    ]),
    isNotNull(signInRequests.continuation),
    notForOwn(signInRequests.id, signInRequests.continuation),
  );
  const signIns = await transaction
    .select({
      id: signInRequests.id,
      botId: signInRequests.botId,
      threadId: signInRequests.threadId,
      continuation: signInRequests.continuation,
    })
    .from(signInRequests)
    .where(waiting)
    .for("update");
  const ended = [...handoffs, ...signIns];
  if (ended.length === 0) return () => {};
  if (signIns.length > 0)
    await transaction
      .update(signInRequests)
      .set({
        status: "cancelled",
        outcome: QUEUED_CUT_REASON,
        resolvedAt: now,
        fillingUntil: null,
        // 接着做要用的那一段。
        continuation: null,
      })
      .where(
        inArray(
          signInRequests.id,
          signIns.map(({ id }) => id),
        ),
      );
  const over = {
    status: "failed" as const,
    error: QUEUED_CUT_REASON,
    finishedAt: now,
    waiting: null,
  };
  const ids = ended.map(({ id }) => id);
  const firings = await transaction
    .update(routineRuns)
    .set(over)
    .where(
      and(
        eq(routineRuns.status, "waiting"),
        waitedOnBy(routineRuns.waiting, ids),
      ),
    )
    .returning({ id: routineRuns.id });
  const goalRuns = await transaction
    .update(responsibilityRuns)
    .set(over)
    .where(
      and(
        eq(responsibilityRuns.status, "waiting"),
        waitedOnBy(responsibilityRuns.waiting, ids),
      ),
    )
    .returning({ id: responsibilityRuns.id });
  const fired = ended.flatMap(({ continuation }) => firingOf(continuation));
  const automated = fired.length
    ? await transaction
        .update(automationFirings)
        .set({ status: "failed", error: QUEUED_CUT_REASON, updatedAt: now })
        .where(
          and(
            eq(automationFirings.status, "waiting"),
            inArray(sql`${automationFirings.id}::text`, fired),
          ),
        )
        .returning({ id: automationFirings.id })
    : [];
  const cards = new Set(
    [
      ...firings.map(({ id }) => id),
      ...goalRuns.map(({ id }) => id),
      ...automated.map(({ id }) => id),
      ...ended.map(({ continuation }) => cardOf(continuation)),
    ].filter((ref) => ref !== undefined),
  );
  return () => {
    for (const runRef of cards)
      void board
        ?.finished({ tenantId, runRef, stopped: true })
        .catch((error) => console.error("task projection failed", error));
    for (const { id, botId, threadId } of ended)
      void runAsTenant(tenantId, async () =>
        tell?.({ id, tenantId, botId, threadId }, QUEUED_CUT_REASON),
      ).catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "account-cut-wait-untold",
            waitId: id,
            error: error instanceof Error ? error.name : "UnknownError",
          }),
        ),
      );
  };
}
