import {
  type AnyColumn,
  and,
  eq,
  inArray,
  isNotNull,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import { arrangedBy } from "../approvals/arranged-by";
import type { AuditInitiator } from "../audit";
import { firingOfInitiator } from "../automations/initiator";
import type { Database } from "../db/client";
import {
  automationFirings,
  computerWaits,
  responsibilityRuns,
  routineRuns,
  signInRequests,
} from "../db/schema";
import { crewRunOf, noteOnParkedStep } from "../pipeline/parked";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { carryOnSaid } from "../threads/stopped-runs";
import {
  cutSinceNoted,
  FLOW_WAIT_CUT_REASON,
  ownAlsoEnds,
  QUEUED_CUT_REASON,
  refusedAtCut,
} from "../xiongbao-account/sign-in";

/** 断开时停在电脑前等本人的一轮：等他接管、填一个值，或者登录一个网站。 */
export type EndedWait = {
  id: string;
  tenantId: string;
  botId: string;
  threadId: string | null;
};

/** 等着它的那一次例行任务、那一轮长期目标。 */
const waitedOnBy = (waiting: AnyColumn, ids: string[]): SQL =>
  inArray(
    sql`coalesce(${waiting}->>'waitId', ${waiting}->>'signInRequestId')`,
    ids,
  );

/** 那段对话里正说着别的，隔多久再试；一轮最多跑二十五分钟，半小时还插不上话就算了。 */
const SAY_AGAIN_MS = 5_000;
const SAY_FOR_MS = 30 * 60_000;

/**
 * 断开的那一刻，那段对话里可能正说着别的（这时还没轮到停它），话插不进去：等它说完再说，不然本人交还了电脑，只会白等。
 * `say` 答说没说上；同一句话的编号是固定的，多说一次不会重复。进程没了就不再补，卡上写着没做完。
 */
export async function sayWhenFree(
  say: () => Promise<boolean>,
  { everyMs = SAY_AGAIN_MS, forMs = SAY_FOR_MS } = {},
): Promise<void> {
  const until = Date.now() + forMs;
  while (!(await say())) {
    if (Date.now() >= until) throw new Error("conversation_busy");
    await new Promise((resolve) => setTimeout(resolve, everyMs).unref());
  }
}

/** 停在这里的活是凭哪张卡跟的：续跑过的记着原来那张。 */
export const cardOf = (continuation: unknown): string | undefined => {
  const { cardRef, runId } = (continuation ?? {}) as Record<string, unknown>;
  return [cardRef, runId].find((ref): ref is string => typeof ref === "string");
};

/** 续跑里记着的，是谁叫起来的这一轮。 */
const initiatorOf = (continuation: unknown): AuditInitiator | undefined =>
  (continuation as { initiator?: AuditInitiator } | null)?.initiator;

/**
 * 一轮要停下来等本人，写下「以后接着做」的那笔事务里第一句先问：断开该让它到此为止的，就不写。断开可能正好在工具等完、
 * 还没写下来的时候：没有写下的那一行可收，账号恢复以后更看不出来。
 *
 * 问的时候先锁对应：正在提交的断开等得到，没断开的要等这一行写完才能断开、把它收走，所以两边总有一边管得到。
 */
export async function endsWaitAtCut(
  transaction: Pick<Database, "select">,
  ownerUserId: string,
  continuation: unknown,
): Promise<boolean> {
  const cutNow = await refusedAtCut(transaction, ownerUserId, "unknown");
  const { runId } = (continuation ?? {}) as { runId?: unknown };
  if (
    typeof runId !== "string" ||
    !(await cutSinceNoted(ownerUserId, runId, async () => cutNow, transaction))
  )
    return false;
  const work = await arrangedBy(
    transaction,
    ownerUserId,
    initiatorOf(continuation),
  );
  return (
    work?.signedInWith !== "own" ||
    (await ownAlsoEnds(ownerUserId, transaction))
  );
}

/**
 * 绑着的熊宝账号断开时，停在电脑前等本人的那些轮次到此为止。以后交还了电脑、登录了网站，或者电脑重启打断了接管，都不再
 * 接着做，账号恢复或换绑了也一样。等的时候没记是凭哪种登录要的，所以都算说不清的；`keepOwn`：看得出是凭原来的登录
 * 安排的例行任务、自动任务和长期目标，照旧等着他。
 *
 * 正接着做的那一轮也一样收：停它的是断开，这里只是不让它再来一次。已经说完、只剩收尾的，照它自己的结果记，不说成没做完。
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
  /**
   * 去掉凭原来的登录安排的活在等的。看续跑里是谁叫起来的这一轮，不看那件活记没记着自己在等：它可能还没来得及记，
   * 也可能先等过一次批准，记着的还是那一次。续跑在这里读，不在库里拆：里面有员工读到的原文，半个表情、空字符都会让
   * 数据库拆不开，整个断开就做不成。
   */
  const notForOwn = async <T extends { id: string; continuation: unknown }>(
    open: T[],
  ): Promise<T[]> => {
    if (!keepOwn) return open;
    const ending: T[] = [];
    for (const wait of open) {
      const by = initiatorOf(wait.continuation);
      const work = await arrangedBy(transaction, tenantId, by);
      if (work?.signedInWith !== "own") ending.push(wait);
    }
    return ending;
  };
  const now = new Date();
  const handoffs = await notForOwn(
    await transaction
      .select({
        id: computerWaits.id,
        botId: computerWaits.botId,
        threadId: computerWaits.threadId,
        continuation: computerWaits.continuation,
      })
      .from(computerWaits)
      .where(
        and(
          eq(computerWaits.ownerUserId, tenantId),
          ne(computerWaits.status, "done"),
        ),
      )
      .for("update"),
  );
  // 没有挂着一轮的，是网页上正开着的对话要的：那一轮由断开停下，表单留着没有害处。
  const signIns = await notForOwn(
    await transaction
      .select({
        id: signInRequests.id,
        botId: signInRequests.botId,
        threadId: signInRequests.threadId,
        continuation: signInRequests.continuation,
      })
      .from(signInRequests)
      .where(
        and(
          eq(signInRequests.ownerUserId, tenantId),
          inArray(signInRequests.status, [
            "pending",
            "filling",
            "code_required",
            "taken_over",
          ]),
          isNotNull(signInRequests.continuation),
        ),
      )
      .for("update"),
  );
  if (handoffs.length > 0)
    await transaction
      .update(computerWaits)
      .set({ status: "done", finishedAt: now, leaseUntil: null })
      .where(
        inArray(
          computerWaits.id,
          handoffs.map(({ id }) => id),
        ),
      );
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
  const ended = [...handoffs, ...signIns].filter(({ id }) => !carryOnSaid(id));
  if (ended.length === 0) return () => {};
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
  const fired = ended.flatMap(
    ({ continuation }) => firingOfInitiator(initiatorOf(continuation)) ?? [],
  );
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
  for (const { continuation } of ended) {
    const runId = crewRunOf(initiatorOf(continuation));
    const runRef = cardOf(continuation);
    if (runId && runRef)
      await noteOnParkedStep(transaction, {
        tenantId,
        runId,
        runRef,
        reason: FLOW_WAIT_CUT_REASON,
      });
  }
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
        // 没等到本人时已经记成没做完的卡，这里没有新的可说：再记一次，本人归档过的又会冒出来。
        ?.finished({ tenantId, runRef, stopped: true, keepFailed: true })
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
