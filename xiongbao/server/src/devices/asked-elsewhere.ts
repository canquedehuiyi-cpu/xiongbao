/**
 * 熊宝账号断开的人请同事的员工做、还没轮到同事那台电脑的：一步操作等着电脑上线，或者外部员工的一轮还排着。电脑和排的队都是
 * 同事的，断开的那个人自己的帧里看不见，不在这里收回，同事的电脑一连上就照做了。
 *
 * 只收还没开始的。已经在同事电脑上做着的那一步、那一轮，照常做完。
 */
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { CUT_MARKS, cutMark, promptMarked } from "../agents/acp/turns";
import type { Database } from "../db/client";
import { acpTurns, groupBotThreads, workItems } from "../db/schema";
import { isAccessRevoked } from "../tenant/access";
import { asPlatform } from "../tenant/context";
import { deviceLock } from "./queue";

type Handle = Pick<
  Database,
  "select" | "selectDistinct" | "update" | "execute"
>;

/** 他在群里请同事的外部员工做的：那一轮算在招聘人名下，在哪段对话里问的还是他的。 */
const askedInGroups = (handle: Pick<Database, "select">, userId: string) =>
  and(
    ne(acpTurns.tenantId, userId),
    inArray(
      acpTurns.threadId,
      handle
        .select({ id: groupBotThreads.threadId })
        .from(groupBotThreads)
        .where(eq(groupBotThreads.ownerUserId, userId)),
    ),
  );

/**
 * 在平台帧的一笔事务里调。`keepOwn`：凭他原来的登录请的照做，看不出的不做；群里问的从来不记是凭哪种登录，都算看不出
 * （和他自己排着队的群聊一样，`stopQueuedTurns`）。重复调用没有副作用。
 *
 * 整个人停着时，排着的外部员工那一轮不在这里收（和 `agents/acp/account-cut.ts` 一样）：停着时不会开始，恢复那一刻或者轮到它时
 * 作废，群里说一次，招聘人没用掉的次数也在那里退（`tenant/void-asked.ts`）。在这里先收了，那边就不再退。
 */
export async function takeBackAskedElsewhere(
  transaction: Handle,
  userId: string,
  { keepOwn }: { keepOwn: boolean },
): Promise<void> {
  const waiting = and(
    ne(workItems.tenantId, userId),
    sql`starts_with(${workItems.kind}, 'runner.action/')`,
    sql`${workItems.payload}->'origin'->>'actorId' = ${userId}`,
    isNull(workItems.finishedAt),
    eq(workItems.attempts, 0),
    isNull(workItems.claimedBy),
    keepOwn
      ? sql`${workItems.payload}->>'askedWith' is distinct from 'own'`
      : undefined,
  );
  const devices = await transaction
    .selectDistinct({ kind: workItems.kind })
    .from(workItems)
    .where(waiting)
    .orderBy(workItems.kind);
  // 先拿每台电脑的锁，才不会和刚连上、正在领活的撞上。
  for (const { kind } of devices) await transaction.execute(deviceLock(kind));
  if (devices.length > 0)
    await transaction
      .update(workItems)
      // 和他自己排着的一样记（`dropWaitingActions`），对话里说明没有做。
      .set({
        finishedAt: sql`now()`,
        updatedAt: sql`now()`,
        lastError: "failed",
        payload: sql`${workItems.payload} || '{"droppedAtCut": true}'::jsonb`,
      })
      .where(
        and(
          waiting,
          // 只动拿着锁的：刚刚又排给别的电脑的，可能正要发出去。
          inArray(
            workItems.kind,
            devices.map(({ kind }) => kind),
          ),
        ),
      );
  if (await isAccessRevoked(transaction, userId)) return;
  await transaction
    .update(acpTurns)
    .set({
      status: "cancelled",
      prompt: promptMarked(CUT_MARKS.untold),
      updatedAt: sql`now()`,
    })
    .where(
      and(eq(acpTurns.status, "queued"), askedInGroups(transaction, userId)),
    );
}

/** 停下他的对话以前那一刻又排进去的也收回来。答还有哪些招聘人名下的没在群里说过作废了。 */
export async function endAskedElsewhere(
  database: Database,
  userId: string,
  how: { keepOwn: boolean },
): Promise<string[]> {
  return asPlatform(() =>
    database.transaction(async (transaction) => {
      await takeBackAskedElsewhere(transaction, userId, how);
      const untold = await transaction
        .selectDistinct({ hirer: acpTurns.tenantId })
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.status, "cancelled"),
            sql`${cutMark} = ${CUT_MARKS.untold}`,
            askedInGroups(transaction, userId),
          ),
        );
      return untold.map(({ hirer }) => hirer);
    }),
  );
}
