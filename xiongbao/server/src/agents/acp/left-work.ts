import { and, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import type { Database } from "../../db/client";
import {
  acpTurns,
  agents,
  taskEvents,
  tasks,
  threadRunLiveness,
  threadRuns,
} from "../../db/schema";
import type { Delivery } from "../../tasks/delivery";
import type { TaskProjector } from "../../tasks/projector";
import { runAsTenant } from "../../tenant/context";
import type { AcpClosedTurn, AcpRelayDeps } from "./relay";
import type { AcpTurnRow, AcpTurnStore } from "./turns";

/** 卡上写的、对话里说的是同一句。 */
export const LEFT_WORK = {
  removed: "这台电脑已经移除，这件活停了。做没做完请先核对。",
  unstarted:
    "这件活还没开始，这台电脑就移除了，已经作废，不会自己开始。需要的话请重新交代一次。",
  lost: "电脑关机，这件活中断了。做没做完请先核对。",
  gone: "这件活还没开始就取消了，不会自己开始。需要的话请重新交代一次。",
  paused: "这件活没有做完，员工暂停了。可能已经做了一部分，请先核对。",
  left: "这件活停了，员工已经不在，或者换了电脑。做没做完请先核对。",
  stopped:
    "这件活在电脑上停下了，没有做完，不会自己接着做。可能已经做了一部分，请先核对，需要的话再重新交代。",
  failed:
    "这件活在电脑上出错停下了，没有做完。可能已经做了一部分，请先核对，需要的话再重新交代。",
} as const;
/** 出了错，又没留下别的话：派的人读到的那一句。 */
export const couldNotFinish = (name: string) => `${name}没能完成这件活。`;
/** 没开始的只是后来补的那一句，这件活本身有人接下做过。 */
const LATER_GONE =
  "这件活后来补的那一句还没开始就取消了。做没做完请先核对，需要的话请再说一次。";

/** 一轮被停掉的服务器留下的活，电脑上还在做、还在排队的，不在这里关卡：接着跟它的那一轮，或者它结束时，再关。 */
export const closeInterruptedCard =
  (deps: {
    turns: Pick<AcpTurnStore, "openFor">;
    board: Pick<TaskProjector, "finished">;
  }) =>
  async (run: { tenantId: string; runId: string }): Promise<void> => {
    const { tenantId, runId: runRef } = run;
    if ((await deps.turns.openFor(tenantId, runRef)).length > 0) return;
    // Not one the work has settled since: an external employee's goes on without the server.
    await deps.board.finished({
      tenantId,
      runRef,
      failed: true,
      onlyUnsettled: true,
    });
  };

/**
 * 外部员工的一件活在这里结束了（`AcpRelayDeps.closed`）：没答的审批作废；没有哪一轮在跟它的，它那张卡在这里关（没做成，除非是
 * 后一句话接手的那一刻刚好做完），再交给 `createLeftWork`。
 */
export const closesTurns =
  (deps: {
    board: Pick<TaskProjector, "finished">;
    expire: (turn: AcpClosedTurn) => Promise<unknown> | undefined;
    leftWork: (turn: AcpClosedTurn) => Promise<void> | undefined;
  }): NonNullable<AcpRelayDeps["closed"]> =>
  async (turn, { followed }) => {
    await deps.expire(turn);
    if (followed) return;
    const { tenantId, runRef } = turn;
    if (runRef)
      await deps.board.finished({
        tenantId,
        runRef,
        failed: turn.status !== "done" || turn.failed === true,
        onlyUnsettled: true,
      });
    await deps.leftWork(turn);
  };

/** 轮到它时已经没有地方做了（`createAcpTurnStarter` 的 `abandoned`）：和在这里结束的一样收尾。 */
export const closesAbandoned =
  (closed: NonNullable<AcpRelayDeps["closed"]>) =>
  (row: AcpTurnRow, runRef: string | undefined): Promise<void> =>
    closed(
      {
        tenantId: row.tenantId,
        deviceId: row.deviceId,
        agentId: row.agentId,
        threadId: row.threadId,
        turnId: row.turnId,
        ...(runRef ? { runRef } : {}),
        status: "cancelled",
        why: "gone",
      },
      { followed: false },
    );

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
   * 核对（`taken`），不说整件活没开始、叫本人重新交代。
   */
  {
    begun = true,
    taken = LEFT_WORK.removed,
  }: { begun?: boolean; taken?: string } = {},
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
        // 也看别的轮次：转交的活重试时跟着同一张卡走，前一次做到一半才有人跟进的，没有「接下」这一条。
        taken: sql<boolean>`exists (select 1 from ${taskEvents} where ${taskEvents.tenantId} = ${tenantId} and ${taskEvents.taskId} = ${tasks}.id and ${taskEvents.kind} = 'accepted') or ${begunOnCard(tenantId, { besides: turn.turnId })} or ${begunByAnother(tenantId)} or ${triedOnAnotherCard(tenantId)}`,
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
      error: !begun && card.taken ? taken : error,
    });
  });
}

const ENDING = "acp-ended-";
const endingOf = (turnId: string) => `${ENDING}${turnId}`;

/**
 * 这张卡（查询里的 `tasks`）的流水里，或者开这张卡的那一轮，有没有电脑已经接过手的：有就是活可能做过一部分。开卡的那一轮要单独
 * 看：排过队才开工、后来才跟进的，换人接手时流水里没有它。只在排队、没开始过的不算：后来又补的几句也挂在卡上。`besides` 是正在
 * 说的这一轮，它自己开始没有由调用的人判断：认领了又退回排队的，留着认领的时间。`by`：只看这位员工的。流水先收成一份再找：
 * 一条一条去对，这个人有多少轮就要从头看多少遍。
 */
export const begunOnCard = (
  tenantId: string,
  { besides, by }: { besides?: string | undefined; by?: string } = {},
) => {
  const runs = sql`array(select ${taskEvents.detail}->>'runId' from ${taskEvents}
      where ${taskEvents.tenantId} = ${tenantId} and ${taskEvents.taskId} = ${tasks}.id and ${taskEvents.detail} ? 'runId')`;
  return sql<boolean>`exists (
    select 1 from ${acpTurns}
    where ${acpTurns.tenantId} = ${tenantId}
      and (${acpTurns.prompt}->>'runRef' = ${tasks}.run_ref
        or ${acpTurns.prompt}->>'runRef' = any(${runs})
        or ${ENDING} || ${acpTurns.turnId} = any(${runs}))
      and ${and(
        besides === undefined ? undefined : ne(acpTurns.turnId, besides),
        by === undefined ? undefined : eq(acpTurns.agentId, by),
        or(
          sql`${acpTurns.prompt} ? 'claimedAt'`,
          notInArray(acpTurns.status, ["queued", "cancelled"]),
        ),
      )})`;
};

/**
 * 转交的活重试时另开一张卡（上一次没有人跟进）：这张卡（查询里的 `tasks`）以前，是不是还有一次没做成的。对话里也这样认
 * （`handoff-wiring.ts` 的 `failedBefore`），卡上和对话里说的才是一回事。
 */
const triedOnAnotherCard = (tenantId: string) =>
  sql<boolean>`exists (
    select 1 from ${tasks} earlier
    where ${tasks}.source = 'handoff' and earlier.tenant_id = ${tenantId} and earlier.source = 'handoff'
      and earlier.status = 'failed' and earlier.title = ${tasks}.title
      and earlier.executor_agent_id is not distinct from ${tasks}.executor_agent_id
      and earlier.channel_ref is not distinct from ${tasks}.channel_ref
      and earlier.parent_task_id is not distinct from ${tasks}.parent_task_id
      and earlier.created_at < ${tasks}.created_at)`;

/** 这张卡（查询里的 `tasks`）换人接手以前，是不是由不在电脑上干活的员工做过：它的轮次不在 `acp_turns` 里。 */
const begunByAnother = (tenantId: string) =>
  sql<boolean>`exists (
    select 1 from ${taskEvents} given
      where given.tenant_id = ${tenantId} and given.task_id = ${tasks}.id and given.kind = 'reassigned'
        and not exists (select 1 from ${agents} where ${agents.id} = given.detail->>'from' and ${agents.type} = 'device_acp')
        and exists (select 1 from ${taskEvents} round
          where round.tenant_id = ${tenantId} and round.task_id = given.task_id
            and round.kind in ('run_ended', 'run_failed') and round.created_at <= given.created_at
            and not exists (select 1 from ${taskEvents} before
              where before.tenant_id = ${tenantId} and before.task_id = given.task_id and before.kind = 'reassigned'
                and before.created_at < given.created_at and before.created_at >= round.created_at)
            and not exists (select 1 from ${acpTurns}
              where ${acpTurns.tenantId} = ${tenantId} and ${acpTurns.prompt}->>'runRef' = round.detail->>'runId')))`;

/**
 * 电脑上的一件活没做完就结束了，这时却没有哪一轮在跟它：到点时电脑不在线，对话里说的是「电脑连回来以后，做完的会补在
 * 这里，没做完的会停下」，随后电脑被移除，或者连回来时活已经断了；员工暂停了（`paused`）、不在了（`left`），轮到它时已经没有地方
 * 做了（`gone`）；它在电脑上停下或出错的那一刻，跟它的那一轮正好给后一句话让开了（`stopped`、`failed`）。有一轮在跟的由那一轮
 * 收尾；没有的，在跟的卡在这里记一条没做成和原因，再在原来的对话里说一句。普通的卡由 `TaskProjector.finished` 关。
 */
export function createLeftWork(deps: {
  database: Pick<Database, "select">;
  delivery: Pick<Delivery, "runEnded">;
  /**
   * 别的员工转交给它的活，由它带回原来的对话（`handoff-wiring.ts`），那里等着结果；这段对话没有人看，不在这里说。答 `false`：
   * 不是转交的。怎么结束的都问它，做完了、本人自己取消的也算；只有跟它的那一轮听到做完才走开的不问（`handedIn`），那一轮自己
   * 带回去，它知道做完时说了什么。卡两种都照记：转交的卡也会有人在跟（退回、催过的）。
   */
  bringBack?: (turn: AcpClosedTurn) => Promise<boolean>;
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
    const { tenantId, agentId, threadId, runRef } = turn;
    const why = turn.why ?? (turn.failed ? "failed" : undefined);
    if (turn.handedIn) return;
    const home = await deps.bringBack?.(turn).catch((error: unknown) => {
      // 带不回去的，卡上照样要记；对话里也说，不悄悄没了。
      console.error("handed-over work could not be brought home", error);
      return false;
    });
    if (!why) return;
    if (why === "cancelled") return endOnCard(deps, turn);
    const id = endingOf(turn.turnId);
    const text = LEFT_WORK[why];
    const own =
      runRef && !home
        ? await runAsTenant(tenantId, () =>
            deps.database
              .select({ id: threadRuns.id })
              .from(threadRuns)
              .where(eq(threadRuns.id, runRef))
              .limit(1),
          )
        : [];
    // 不等它：电脑的连接要等这里做完才关。
    if (!home)
      void say({
        tenantId,
        agentId,
        threadId,
        id,
        text,
        ...(own.length > 0 ? { ownRoundOf: tenantId } : {}),
      });
    await endOnCard(deps, turn, text, {
      begun: why !== "unstarted" && why !== "gone",
      ...(why === "gone" ? { taken: LATER_GONE } : {}),
    });
  };
}
