import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import {
  type ActionBecame,
  actionBecame,
  takenBackSince,
} from "../approvals/action-became";
import type { ApprovalRecord } from "../approvals/types";
import type { EndedWait } from "../computer/account-cut";
import type { Database } from "../db/client";
import {
  approvalRequests,
  responsibilities,
  responsibilityRuns,
} from "../db/schema";
import type { TaskProjector } from "../tasks/projector";
import { runAsTenant } from "../tenant/context";
import { type CalledOff, notGoneOn } from "../threads/called-off";
import {
  ACTION_CUT_REASONS,
  notOwn,
  QUEUED_CUT_REASON,
  WORK_CUT_REASON,
} from "../xiongbao-account/sign-in";
import type { ResponsibilityContinuation } from "./types";

/** 答完正要接着做的一轮，等的是不是一次批准，批准的动作后来做了没有。 */
async function stepBecame(
  database: Pick<Database, "select">,
  { waiting: { approvalId } }: ResponsibilityContinuation,
): Promise<ActionBecame | undefined> {
  if (typeof approvalId !== "string") return undefined;
  const [request] = await database
    .select({
      action: approvalRequests.action,
      status: approvalRequests.status,
      decision: approvalRequests.decision,
      result: approvalRequests.result,
      consumedAt: approvalRequests.consumedAt,
    })
    .from(approvalRequests)
    .where(eq(approvalRequests.id, approvalId));
  return (
    request &&
    actionBecame({
      ...(request as Pick<ApprovalRecord, "action" | "decision" | "result">),
      // 交给这一轮接着做的时候，这次批准已经了结；动手做过没有，看它用掉的时间。
      status: request.consumedAt ? "consumed" : "approved",
    })
  );
}

/**
 * 断开以后没再往下做的一轮长期目标，写什么原因。还没开过工的，说已暂停；停下来等过本人、答完正要接着做的，前面已经做了
 * 一些：本人批准的动作做成了的要说清楚，不然他恢复以后照着再交代一遍，发邮件这类动作就做了两遍。
 */
export async function goalCutReason(
  database: Pick<Database, "select">,
  continuation: ResponsibilityContinuation | null,
): Promise<string> {
  if (!continuation) return WORK_CUT_REASON;
  const became = await stepBecame(database, continuation);
  return became ? ACTION_CUT_REASONS[became] : QUEUED_CUT_REASON;
}

/** 本人答完以后、还没轮到接着做，自己又收回的一轮长期目标，写什么原因：同样说清楚批准的动作做了没有。 */
export async function goalTakenBackReason(
  database: Pick<Database, "select">,
  continuation: ResponsibilityContinuation,
  why: CalledOff,
): Promise<string> {
  const became = await stepBecame(database, continuation);
  return became ? takenBackSince(became, why) : notGoneOn(why);
}

/**
 * 断开的那笔事务动这个人的任何一次运行、任何一张卡以前，先把他的目标都锁住：接着做、收下一轮、记结果和暂停都是先锁
 * 目标，再动运行和卡。反过来就会互相等住，数据库掐掉一笔，掐的是断开的话，熊宝账号就没断开。
 */
export async function lockGoals(
  transaction: Pick<Database, "select">,
  ownerUserId: string,
): Promise<void> {
  await transaction
    .select({ id: responsibilities.id })
    .from(responsibilities)
    .where(eq(responsibilities.ownerUserId, ownerUserId))
    .orderBy(responsibilities.id)
    .for("update");
}

/**
 * 本人已经答完，答案还没交给那一轮，熊宝账号就断开了，或者他自己收回了（`reason`）：它既不算在等，也没排着队，没人收。
 * 在这里收，断开的原因同上。答这一轮是不是这样收掉的，上次收到一半再来也算：等的是哪一件留着不清，再来才认得出是它。
 * 在这个人自己的帧里调。
 */
export async function endAnsweredRun(
  database: Pick<Database, "update">,
  runId: string,
  reason: string = QUEUED_CUT_REASON,
): Promise<boolean> {
  const ended = await database
    .update(responsibilityRuns)
    .set({
      status: "skipped",
      error: reason,
      finishedAt: sql`coalesce(${responsibilityRuns.finishedAt}, now())`,
    })
    .where(
      and(
        eq(responsibilityRuns.id, runId),
        isNotNull(responsibilityRuns.waiting),
        or(
          eq(responsibilityRuns.status, "waiting"),
          and(
            eq(responsibilityRuns.status, "skipped"),
            eq(responsibilityRuns.error, reason),
          ),
        ),
      ),
    )
    .returning({ id: responsibilityRuns.id });
  return ended.length > 0;
}

/**
 * 绑着的熊宝账号断开时，本人已经答过、正排着队要接着做的那些轮长期目标到此为止，写明原因。`keepOwn`：凭原来的登录
 * 安排的照常接着做。在这个人自己的帧里、和断开同一笔事务里调；答提交以后要做的事：关掉看板上的卡，在原来的对话里说一声。
 */
export async function endCarriedOnGoals(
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
  // 先锁目标，再动它的运行：和收下一轮、记结果是同一个先后（`store.ts`）。
  const goals = await transaction
    .select({
      id: responsibilities.id,
      botId: responsibilities.agentId,
      threadId: responsibilities.threadId,
    })
    .from(responsibilities)
    .where(
      and(
        eq(responsibilities.ownerUserId, tenantId),
        keepOwn ? notOwn(responsibilities) : undefined,
      ),
    )
    // 外面来的一件事也按这个先后锁（`store.ts` 的 `ingestEvent`），不然两边互相等住。
    .orderBy(responsibilities.id)
    .for("update");
  if (goals.length === 0) return () => {};
  const queued = await transaction
    .select({
      id: responsibilityRuns.id,
      goalId: responsibilityRuns.responsibilityId,
      continuation: responsibilityRuns.continuation,
    })
    .from(responsibilityRuns)
    .where(
      and(
        eq(responsibilityRuns.status, "queued"),
        isNotNull(responsibilityRuns.continuation),
        inArray(
          responsibilityRuns.responsibilityId,
          goals.map(({ id }) => id),
        ),
      ),
    )
    .for("update");
  const ended: { id: string; goalId: string; reason: string }[] = [];
  for (const { id, goalId, continuation } of queued) {
    const reason = await goalCutReason(transaction, continuation);
    await transaction
      .update(responsibilityRuns)
      .set({
        status: "skipped",
        error: reason,
        finishedAt: new Date(),
        waiting: null,
        continuation: null,
      })
      .where(eq(responsibilityRuns.id, id));
    ended.push({ id, goalId, reason });
  }
  return () => {
    for (const { id, goalId, reason } of ended) {
      void board
        ?.finished({ tenantId, runRef: id, stopped: true })
        .catch((error) => console.error("task projection failed", error));
      const goal = goals.find((one) => one.id === goalId);
      if (goal)
        void runAsTenant(tenantId, async () =>
          tell?.(
            { id, tenantId, botId: goal.botId, threadId: goal.threadId },
            reason,
          ),
        ).catch((error: unknown) =>
          console.error(
            JSON.stringify({
              type: "account-cut-goal-untold",
              runId: id,
              error: error instanceof Error ? error.name : "UnknownError",
            }),
          ),
        );
    }
  };
}
