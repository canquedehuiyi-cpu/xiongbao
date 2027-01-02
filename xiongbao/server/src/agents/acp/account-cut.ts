import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { Database } from "../../db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  channelMemberships,
  groupBotThreads,
  threadRuns,
} from "../../db/schema";
import type { Delivery } from "../../tasks/delivery";
import { isAccessRevoked } from "../../tenant/access";
import { asPlatform, runAsTenant } from "../../tenant/context";
import { VOIDED_QUEUED, VOIDED_QUEUED_ACTED } from "../../tenant/voided";
import { forEveryone } from "../../xiongbao-account/sign-in";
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

export const TURN_OF_ANOTHERS_EMPLOYEE =
  "之前排队的这件活一直没有开始，已经作废：外部员工只归招它的人用，现在不再公开给团队。";

export const TURN_WITHOUT_ITS_HIRER =
  "之前排队的这件活一直没有开始，已经作废：外部员工只归招它的人用，招它的人不在这个群里。";

/** 转交给它的活，第一次没做成、第二次才排下的：可能已经做了一部分，先请本人核对。 */
export const HOP_OF_ANOTHERS_EMPLOYEE =
  "转交出去的这件活还没做完，停在这里，不会自己接着做：外部员工只归招它的人用，现在不再公开给团队。可能已经做了一部分，请先核对，需要的话再重新交代。";

/**
 * 外部员工以前能公开给团队（`team-bots/return-members-bots.ts`），同事找它、还排着的活作废，答哪些人名下有要说的，上次没
 * 说完的也算。单独找它的排在同事名下，谁的电脑都不会来接；招它的人不在的群里问的（没公开过、他后来退了群的也一样）排在
 * 招它的人名下，做完了回答也没有人收得到。招它的人自己催的、系统替他催的也在那个对话里，是他的，留着：那是对话里的一轮，
 * 群里问的不是。
 */
export async function dropTurnsOfOthers(database: Database): Promise<string[]> {
  const hirer = agentProfiles.ownerUserId;
  const waiting = await asPlatform(() =>
    database
      .select({
        tenantId: acpTurns.tenantId,
        turnId: acpTurns.turnId,
        askedInGroupBy: groupBotThreads.ownerUserId,
      })
      .from(acpTurns)
      .innerJoin(agents, eq(agents.id, acpTurns.agentId))
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, acpTurns.agentId))
      .leftJoin(
        groupBotThreads,
        eq(groupBotThreads.threadId, acpTurns.threadId),
      )
      .leftJoin(
        channelMemberships,
        and(
          eq(channelMemberships.channelId, groupBotThreads.channelId),
          eq(channelMemberships.userId, hirer),
        ),
      )
      .where(
        and(
          eq(agents.type, "device_acp"),
          isNotNull(hirer),
          or(
            and(
              eq(acpTurns.status, "queued"),
              or(
                ne(acpTurns.tenantId, hirer),
                and(
                  ne(groupBotThreads.ownerUserId, hirer),
                  isNull(channelMemberships.userId),
                  notExists(
                    database
                      .select({ id: threadRuns.id })
                      .from(threadRuns)
                      .where(
                        sql`${threadRuns.id} = ${acpTurns.prompt}->>'runRef'`,
                      ),
                  ),
                ),
              ),
            ),
            and(
              eq(cutMark, untold),
              sql`${acpTurns.prompt} @> '{"notTheirs": {}}'::jsonb`,
            ),
          ),
        ),
      ),
  );
  for (const { tenantId, turnId, askedInGroupBy } of waiting) {
    const notTheirs = sql`jsonb_build_object('notTheirs', jsonb_build_object('askedBy', ${askedInGroupBy ?? tenantId}::text))`;
    await runAsTenant(tenantId, () =>
      database
        .update(acpTurns)
        .set({
          status: "cancelled",
          prompt: sql`${promptMarked(untold)} || ${notTheirs}`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(acpTurns.tenantId, tenantId),
            eq(acpTurns.turnId, turnId),
            eq(acpTurns.status, "queued"),
          ),
        ),
    );
  }
  return [...new Set(waiting.map(({ tenantId }) => tenantId))];
}

/** 没开始就作废的这一轮，在原来的对话里说哪一句。 */
export const whyDropped = (
  tenantId: string,
  {
    computerRemoved,
    voided,
    notTheirs,
  }: Pick<
    ReturnType<typeof acpPromptOf>,
    "computerRemoved" | "voided" | "notTheirs"
  >,
): string => {
  if (notTheirs)
    return notTheirs.askedBy === tenantId
      ? TURN_OF_ANOTHERS_EMPLOYEE
      : TURN_WITHOUT_ITS_HIRER;
  if (voided) return voided === "acted" ? VOIDED_QUEUED_ACTED : VOIDED_QUEUED;
  return computerRemoved ? TURN_OF_REMOVED_COMPUTER : DROPPED_TURN;
};

/** `runRef` 这一轮没开始就作废了，而且记着说过。 */
const toldOf = (tenantId: string, runRef: string) =>
  and(
    eq(acpTurns.tenantId, tenantId),
    inArray(acpTurns.status, ["cancelled", "interrupted"]),
    sql`${acpTurns.prompt}->>'runRef' = ${runRef}`,
    sql`${cutMark} = ${told}`,
  );

export const toldOfDropped = async (
  database: Pick<Database, "select">,
  tenantId: string,
  runRef: string,
): Promise<boolean> =>
  (
    await database
      .select({ turnId: acpTurns.turnId })
      .from(acpTurns)
      .where(toldOf(tenantId, runRef))
      .limit(1)
  ).length > 0;

/**
 * 记着说过、其实没说成的（说之前服务器就没了），改回没说，`createDroppedTurnNotices` 再说一次。真说过的再说也只有一条：
 * 那一句的编号是这一轮的。
 */
export async function untellDropped(
  database: Pick<Database, "update">,
  tenantId: string,
  runRef: string,
): Promise<void> {
  await database
    .update(acpTurns)
    .set({ prompt: promptMarked(untold) })
    .where(toldOf(tenantId, runRef));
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
  /** 他自己在卡上催的、系统替他催的那一轮，不是谁在对话里问的。 */
  ownRoundOf?: string;
  /** 这位员工在这个对话里最近一件真的开始过的活，是什么时候排下的。 */
  begunAt?: Date;
};

/** `createDroppedTurnNotices` 的 `giveUpCard`。已经换人接手的卡不动，已经接下、做过一些的也不动。 */
export const endFollowedCard =
  (
    delivery: Pick<Delivery, "cardOfExternalTurn" | "runEnded" | "cancelTask">,
  ) =>
  async (
    {
      tenantId,
      agentId,
      threadId,
      turnId,
      runRef,
      begunAt,
    }: DroppedTurn & { runRef: string },
    why: string,
  ): Promise<void> => {
    // 换人接手给它的，排上队的那一轮一结束，卡上就没有记着它了：按对话找，和它的每一轮一样。
    const card = await delivery.cardOfExternalTurn(tenantId, {
      runId: runRef,
      agentId,
      threadId,
    });
    if (!card?.tracked || card.acceptedAt || card.status === "awaiting_review")
      return;
    // 招它的人不在的群里，活在他名下做，问的人这张卡记不下「接下」：开卡以后开始过的，就是做过一些。
    if (begunAt && begunAt >= card.createdAt) return;
    await delivery.runEnded(tenantId, card.id, {
      // 排上队的那一轮已经记过一次结束，再记它就写不上原因了。
      runId: `acp-dropped-${turnId}`,
      failed: true,
      error: why,
    });
    await delivery.cancelTask(tenantId, card.id, "system");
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
  /** 这位员工不再归他用了：在跟的那张卡（`closeCard` 不动它）也写明原因，结束。 */
  giveUpCard?: (
    turn: DroppedTurn & { runRef: string },
    why: string,
  ) => Promise<void>;
  /** 答说没说成。 */
  tell: (turn: DroppedTurn) => Promise<boolean>;
  tellAgainMs?: number;
}): (tenantId: string) => Promise<void> {
  const { database, tellAgainMs = TELL_AGAIN_MS } = deps;
  const move = (tenantId: string, from: CutMark, to: CutMark, turnId: string) =>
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
            eq(acpTurns.turnId, turnId),
          ),
        )
        .returning(),
    );
  const untoldOf = (tenantId: string) =>
    runAsTenant(tenantId, () =>
      database
        .select({ turnId: acpTurns.turnId })
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.tenantId, tenantId),
            inArray(acpTurns.status, ["cancelled", "interrupted"]),
            sql`${cutMark} = ${untold}`,
          ),
        )
        .orderBy(asc(acpTurns.createdAt)),
    );
  /** 同一个对话里它还有没结束的活：那张卡是两件共用的（后一句话只找到前一件的卡）。 */
  const stillAtIt = ({
    tenantId,
    agentId,
    threadId,
  }: Pick<DroppedTurn, "tenantId" | "agentId" | "threadId">) =>
    runAsTenant(tenantId, async () => {
      const open = await database
        .select({ turnId: acpTurns.turnId })
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.tenantId, tenantId),
            eq(acpTurns.agentId, agentId),
            eq(acpTurns.threadId, threadId),
            notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
          ),
        )
        .limit(1);
      return open.length > 0;
    });
  const lastBegun = ({
    tenantId,
    agentId,
    threadId,
  }: Pick<DroppedTurn, "tenantId" | "agentId" | "threadId">) =>
    runAsTenant(tenantId, async () => {
      const [begun] = await database
        .select({ at: acpTurns.createdAt })
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.tenantId, tenantId),
            eq(acpTurns.agentId, agentId),
            eq(acpTurns.threadId, threadId),
            // 做到一半被停下的也是 cancelled，电脑那边来过内容。
            or(
              notInArray(acpTurns.status, ["queued", "cancelled"]),
              gt(acpTurns.lastSeq, 0),
            ),
          ),
        )
        .orderBy(desc(acpTurns.createdAt))
        .limit(1);
      return begun ? { begunAt: begun.at } : {};
    });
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
    // 说到哪一件才记哪一件：进程这时停下，没说的下次还会说。
    for (const { turnId } of await untoldOf(tenantId)) {
      const [row] = await move(tenantId, untold, told, turnId);
      if (!row) continue;
      const prompt = acpPromptOf(row);
      const { runRef, computerRemoved, voided, notTheirs, askedByOther } =
        prompt;
      // 对话是问它的那个人的。
      const askedBy = notTheirs?.askedBy ?? tenantId;
      const text = whyDropped(tenantId, prompt);
      // 对话里的一轮；群里问的不是（`dropTurnsOfOthers`）。
      const own =
        runRef && !notTheirs
          ? await runAsTenant(tenantId, () =>
              database
                .select({ id: threadRuns.id })
                .from(threadRuns)
                .where(eq(threadRuns.id, runRef))
                .limit(1),
            )
          : [];
      const turn = {
        ...row,
        tenantId: askedBy,
        runRef,
        // 说给招聘人一个人的，断开的是别人：不说是谁的账号。群里的另外去掉（`sayFixed`）。
        text: askedByOther && own.length > 0 ? forEveryone(text) : text,
        ...(own.length > 0 ? { ownRoundOf: tenantId } : {}),
      };
      try {
        // 群里问的，卡在问的人那里，招它的人当时在群里的就在他那里。
        const over =
          notTheirs && !(await stillAtIt(row)) && (await lastBegun(row));
        // 整个账号停用而作废的，它的卡已经和别的活一起收了，写着原因（`tenant/void-waiting.ts`）。
        if (runRef && !voided)
          for (const holder of new Set([askedBy, tenantId])) {
            await deps.closeCard(holder, runRef);
            if (over)
              await deps.giveUpCard?.(
                { ...turn, ...over, tenantId: holder, runRef },
                text,
              );
          }
        if (runRef && computerRemoved)
          await deps.endOnCard?.({ ...turn, runRef }, text);
        if (await deps.tell(turn)) continue;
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
