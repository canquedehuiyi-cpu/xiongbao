import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import { acpTurns } from "../../db/schema";
import { isAccessRevoked } from "../../tenant/access";
import { runAsTenant } from "../../tenant/context";
import { VOIDED_QUEUED, VOIDED_QUEUED_ACTED } from "../../tenant/voided";
import {
  acpPromptOf,
  CUT_MARKS,
  type CutMark,
  cutMark,
  FINAL_ACP_TURN_STATUSES,
  promptMarked,
} from "./turns";

const { stopped, told, untold } = CUT_MARKS;

export const DROPPED_TURN =
  "之前排队的这件活还没开始，熊宝账号就停用或注销了，已经作废，不会自己开始。需要的话请重新交代一次。";
export const TURN_OF_REMOVED_COMPUTER =
  "之前排队的这件活还没开始，那台电脑就被移除、换了账号或换了服务器地址，已经作废，不会自己开始。需要的话请重新交代一次。";

/**
 * 熊宝账号断开或停用时，外部员工手上的活也收回来：还排着队的作废，不然电脑一连上就自己开始；已经交给电脑的记一笔，
 * 由停下对话的那一步去停，没跑起来的、或者重启以后没有哪一轮在跟的，也不再接着做。`keepOwn`：凭原来的登录派的留下，
 * 看不出的不留。重复调用没有副作用。
 *
 * 整个人停着时，还排着队的不在这里收：和管理员停用一样，停着时谁也不会开始，恢复那一刻一起作废，退回没开始的次数、
 * 写明原因，群里说一句不提账号的话（`tenant/void-waiting.ts`）。
 */
export async function takeBackAcpTurns(
  database: Pick<Database, "select" | "update">,
  tenantId: string,
  { keepOwn }: { keepOwn: boolean },
): Promise<void> {
  const out = await isAccessRevoked(database, tenantId);
  const queued = sql`${acpTurns.status} = 'queued'`;
  await database
    .update(acpTurns)
    .set({
      status: sql`case when ${queued} then 'cancelled' else ${acpTurns.status} end`,
      prompt: sql`case when ${queued} then ${promptMarked(untold)} else ${promptMarked(stopped)} end`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(acpTurns.tenantId, tenantId),
        notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
        ...(out ? [ne(acpTurns.status, "queued")] : []),
        ...(keepOwn
          ? [sql`${acpTurns.prompt}->>'signedInWith' is distinct from 'own'`]
          : []),
      ),
    );
}

/**
 * 电脑被移除或换了账号，外部员工排着队等它的活也作废：这台电脑以后重新配对，也不会自己开始（`devices/queue.ts` 的
 * `dropWaiting`）。已经交给它的不在这里管。
 */
export async function dropAcpTurnsOf(
  database: Pick<Database, "update">,
  { tenantId, deviceId }: { tenantId: string; deviceId: string },
): Promise<void> {
  await database
    .update(acpTurns)
    .set({
      status: "cancelled",
      prompt: sql`${promptMarked(untold)} || '{"computerRemoved": true}'::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(acpTurns.tenantId, tenantId),
        eq(acpTurns.deviceId, deviceId),
        eq(acpTurns.status, "queued"),
      ),
    );
}

/** 转交给他的活，第一次没做成、等着再试时电脑变了：可能已经做了一部分，先请本人核对。 */
export const HOP_OF_CHANGED_COMPUTER =
  "转交出去的这件活还没做完，它用的那台电脑就被移除或换了账号，停在这里，不会自己接着做。可能已经做了一部分，请先核对，需要的话再重新交代。";

export type DroppedTurn = {
  tenantId: string;
  agentId: string;
  threadId: string;
  turnId: string;
  /** 让它排队的那一轮的卡（`acpPromptOf`）。 */
  runRef?: string;
  /** 在原来的对话里说的那句话：只断开熊宝的、移除电脑的和整个账号停用的不一样。 */
  text: string;
};

/** 没说成的隔多久再说、最多再试几次。 */
const TELL_AGAIN_MS = 60_000;
const TELL_AGAIN_TIMES = 30;

/**
 * 没开始就作废的，关掉它开着的卡，再在原来的对话里说一声。对话正忙或者没说成的，过一会再说，电脑再连上时也会说。
 */
export function createDroppedTurnNotices(deps: {
  database: Database;
  closeCard: (tenantId: string, runRef: string) => Promise<void>;
  /** 电脑移除而作废的，在跟的卡上也写明（`left-work.ts` 的 `endOnCard`）：`closeCard` 不动在跟的卡。 */
  endOnCard?: (
    turn: DroppedTurn & { runRef: string },
    error: string,
  ) => Promise<void>;
  /** 答说没说成。 */
  tell: (turn: DroppedTurn) => Promise<boolean>;
  tellAgainMs?: number;
}): (tenantId: string) => Promise<void> {
  const { database, tellAgainMs = TELL_AGAIN_MS } = deps;
  const move = (
    tenantId: string,
    from: CutMark,
    to: CutMark,
    turnId?: string,
  ) =>
    runAsTenant(tenantId, () =>
      database
        .update(acpTurns)
        .set({ prompt: promptMarked(to) })
        .where(
          and(
            eq(acpTurns.tenantId, tenantId),
            // 已经领在手里、还没开始就停用又恢复的，记的是中断。
            inArray(acpTurns.status, ["cancelled", "interrupted"]),
            sql`${cutMark} = ${from}`,
            ...(turnId ? [eq(acpTurns.turnId, turnId)] : []),
          ),
        )
        .returning(),
    );
  const waiting = new Set<string>();
  const again = (tenantId: string, times: number) => {
    if (times === 0 || waiting.has(tenantId)) return;
    waiting.add(tenantId);
    setTimeout(() => {
      waiting.delete(tenantId);
      void tellAll(tenantId, times - 1).catch((error: unknown) =>
        console.error("a cancelled turn could not be told", error),
      );
    }, tellAgainMs).unref?.();
  };
  const tellAll = async (tenantId: string, times: number) => {
    let left = false;
    for (const row of await move(tenantId, untold, told)) {
      const { runRef, computerRemoved, voided } = acpPromptOf(row);
      try {
        // 整个账号停用而作废的，它的卡已经和别的活一起收了，写着原因（`tenant/void-waiting.ts`）。
        if (runRef && !voided) await deps.closeCard(tenantId, runRef);
        const text = !voided
          ? computerRemoved
            ? TURN_OF_REMOVED_COMPUTER
            : DROPPED_TURN
          : voided === "acted"
            ? VOIDED_QUEUED_ACTED
            : VOIDED_QUEUED;
        if (runRef && computerRemoved)
          await deps.endOnCard?.({ ...row, text, runRef }, text);
        if (await deps.tell({ ...row, runRef, text })) continue;
      } catch (error) {
        console.error(
          JSON.stringify({
            type: "acp-dropped-turn-untold",
            turnId: row.turnId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      await move(tenantId, told, untold, row.turnId);
      left = true;
    }
    if (left) again(tenantId, times);
  };
  return (tenantId) => tellAll(tenantId, TELL_AGAIN_TIMES);
}
