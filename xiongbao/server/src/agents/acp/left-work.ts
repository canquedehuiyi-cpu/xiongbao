import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import {
  taskEvents,
  tasks,
  threadRunLiveness,
  threadRuns,
} from "../../db/schema";
import type { Delivery } from "../../tasks/delivery";
import { runAsTenant } from "../../tenant/context";
import type { AcpClosedTurn } from "./relay";

/** 卡上写的、对话里说的是同一句。 */
export const LEFT_WORK = {
  removed: "这台电脑已经移除，这件活停了。做没做完请先核对。",
  unstarted:
    "这件活还没开始，这台电脑就移除了，已经作废，不会自己开始。需要的话请重新交代一次。",
  lost: "电脑关机，这件活中断了。做没做完请先核对。",
} as const;

/** 对话正忙或者没说成的，隔多久再说、最多再试几次。 */
const SAY_AGAIN_MS = 60_000;
const SAY_AGAIN_TIMES = 30;

/**
 * 在跟的卡上记一条没做成和 `error`；本人自己取消的不给 `error`，只收住卡上它那一轮，和有一轮在跟时取消的一样。普通的卡
 * 不归这里，由 `TaskProjector.finished` 关。
 */
export async function endOnCard(
  deps: {
    database: Pick<Database, "select">;
    delivery: Pick<Delivery, "runEnded">;
  },
  turn: Pick<AcpClosedTurn, "tenantId" | "agentId" | "turnId" | "runRef">,
  error?: string,
  /**
   * 电脑还没开始做它：已经交了成果、等本人看的卡，不说它没做成。有人接下做过的卡，没开始的只是后来补的那一句，卡上写请先
   * 核对，不说整件活没开始、叫本人重新交代。
   */
  { begun = true }: { begun?: boolean } = {},
): Promise<void> {
  const { database } = deps;
  const { tenantId, runRef } = turn;
  if (!runRef) return;
  // 后来接着跟它的那几轮（`createAcpTurnStarter`）。在群里又交代一句的，卡上挂的只有它们，没有 `runRef`。
  const later = `acp-${turn.turnId}-`;
  await runAsTenant(tenantId, async () => {
    const [card] = await database
      .select({
        id: tasks.id,
        round: tasks.activeRunRef,
        // 不看 `acceptedAt`：换人接手时它会清掉，前一位做过的还在。`${tasks.id}` 在这里会被当成流水自己的编号。
        taken: sql<boolean>`exists (select 1 from ${taskEvents} where ${taskEvents.tenantId} = ${tenantId} and ${taskEvents.taskId} = ${tasks}.id and ${taskEvents.kind} = 'accepted')`,
        live: sql<boolean>`exists (select 1 from ${threadRunLiveness} where ${threadRunLiveness.runId} = ${tasks.activeRunRef} and ${threadRunLiveness.status} = 'running')`,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.tracked, true),
          // 已经换人接手的，不是这位员工的事了。
          eq(tasks.executorAgentId, turn.agentId),
          ...(begun ? [] : [ne(tasks.status, "awaiting_review")]),
          or(
            eq(tasks.runRef, runRef),
            eq(tasks.activeRunRef, runRef),
            sql`starts_with(${tasks.activeRunRef}, ${later})`,
            inArray(
              tasks.id,
              database
                .select({ id: taskEvents.taskId })
                .from(taskEvents)
                .where(
                  and(
                    eq(taskEvents.tenantId, tenantId),
                    sql`${taskEvents.detail}->>'runId' = ${runRef}`,
                  ),
                ),
            ),
          ),
        ),
      )
      .limit(1);
    if (!card) return;
    // 跟到一半走开的那一轮，卡还以为它在做：它自己的，存活行写着在跑也是停掉的服务器留下的。卡上有别的一轮正在跑的，
    // 不动那一轮。
    const own = card.round === runRef || card.round?.startsWith(later);
    if (error === undefined && !own) return;
    await deps.delivery.runEnded(tenantId, card.id, {
      runId:
        card.round && (own || !card.live) ? card.round : endingOf(turn.turnId),
      failed: error !== undefined,
      error: !begun && card.taken ? LEFT_WORK.removed : error,
    });
  });
}

const endingOf = (turnId: string) => `acp-ended-${turnId}`;

/**
 * 电脑上的一件活没做完就结束了，这时却没有哪一轮在跟它：到点时电脑不在线，对话里说的是「电脑连回来以后，做完的会补在
 * 这里，没做完的会停下」，随后电脑被移除，或者连回来时活已经断了。有一轮在跟的由那一轮收尾；没有的，在跟的卡在这里记一条
 * 没做成和原因，再在原来的对话里说一句。普通的卡由 `TaskProjector.finished` 关。
 */
export function createLeftWork(deps: {
  database: Pick<Database, "select">;
  delivery: Pick<Delivery, "runEnded">;
  /** 答说没说成：对话正忙时说不成。 */
  say: (line: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
    /** `DroppedTurn.ownRoundOf`. */
    ownRoundOf?: string;
  }) => Promise<boolean>;
  sayAgainMs?: number;
}): (turn: AcpClosedTurn) => Promise<void> {
  const { sayAgainMs = SAY_AGAIN_MS } = deps;

  const say = async (
    line: Parameters<typeof deps.say>[0],
    times = SAY_AGAIN_TIMES,
  ): Promise<void> => {
    try {
      if (await deps.say(line)) return;
    } catch (error) {
      console.error(
        "the end of an external employee's work was not said",
        error,
      );
    }
    if (times > 0)
      setTimeout(() => void say(line, times - 1), sayAgainMs).unref?.();
  };

  return async (turn) => {
    if (!turn.why) return;
    if (turn.why === "cancelled") return endOnCard(deps, turn);
    const id = endingOf(turn.turnId);
    const text = LEFT_WORK[turn.why];
    const { tenantId, agentId, threadId, runRef } = turn;
    const own = runRef
      ? await runAsTenant(tenantId, () =>
          deps.database
            .select({ id: threadRuns.id })
            .from(threadRuns)
            .where(eq(threadRuns.id, runRef))
            .limit(1),
        )
      : [];
    // 不等它：电脑的连接要等这里做完才关。
    void say({
      tenantId,
      agentId,
      threadId,
      id,
      text,
      ...(own.length > 0 ? { ownRoundOf: tenantId } : {}),
    });
    await endOnCard(deps, turn, text, { begun: turn.why !== "unstarted" });
  };
}
