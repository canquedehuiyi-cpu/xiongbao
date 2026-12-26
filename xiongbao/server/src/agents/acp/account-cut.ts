import { and, eq, ne, notInArray, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import { acpTurns } from "../../db/schema";
import { isAccessRevoked } from "../../tenant/access";
import { runAsTenant } from "../../tenant/context";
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

export type DroppedTurn = {
  tenantId: string;
  agentId: string;
  threadId: string;
  turnId: string;
  /** 在对话里说的那一句。 */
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
            eq(acpTurns.status, "cancelled"),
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
      const { runRef, computerRemoved } = acpPromptOf(row);
      const text = computerRemoved ? TURN_OF_REMOVED_COMPUTER : DROPPED_TURN;
      try {
        if (runRef) await deps.closeCard(tenantId, runRef);
        if (await deps.tell({ ...row, text })) continue;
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
