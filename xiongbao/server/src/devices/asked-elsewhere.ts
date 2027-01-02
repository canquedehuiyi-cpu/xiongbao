/**
 * 熊宝账号断开的人请同事的员工做、还没轮到同事那台电脑的：一步操作等着电脑上线，或者外部员工的一轮还排着。电脑和排的队都是
 * 同事的，断开的那个人自己的帧里看不见，不在这里收回，同事的电脑一连上就照做了。
 *
 * 只收还没开始的。已经在同事电脑上做着的那一步、那一轮，照常做完。
 */
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  acpRunsOf,
  CUT_MARKS,
  cutMark,
  FINAL_ACP_TURN_STATUSES,
  promptMarked,
} from "../agents/acp/turns";
import type { Database } from "../db/client";
import { againIfDeadlocked } from "../db/deadlock";
import { acpTurns, groupBotThreads, tasks, workItems } from "../db/schema";
import { threadRunLiveness } from "../db/schema/thread-run-liveness";
import { RUN_STALE_MS } from "../recovery/interrupted-runs";
import { holdAskedCard, roundOf } from "../tasks/account-cut";
import { isAccessRevoked } from "../tenant/access";
import { asPlatform } from "../tenant/context";
import { deviceLock } from "./queue";

type Handle = Pick<
  Database,
  "select" | "selectDistinct" | "update" | "insert" | "execute"
>;

/** 他在各个群里和员工的对话。 */
const groupThreadsOf = (handle: Pick<Database, "select">, userId: string) =>
  handle
    .select({ id: groupBotThreads.threadId })
    .from(groupBotThreads)
    .where(eq(groupBotThreads.ownerUserId, userId));

/** 他在群里请同事的外部员工做的：那一轮算在招聘人名下，在哪段对话里问的还是他的。 */
const askedInGroups = (handle: Pick<Database, "select">, userId: string) =>
  and(
    ne(acpTurns.tenantId, userId),
    inArray(acpTurns.threadId, groupThreadsOf(handle, userId)),
  );

/**
 * 招聘人自己在卡上交代的（退回、再催）：不是断开的这个人要的。在网页上按的记着他自己的登录；飞书、企业微信里按的没有登录
 * 可记，排进去时另外记着是他按的（`turns.enqueue`）。
 */
const askedByHirer = sql`(coalesce(${acpTurns.prompt}->>'signedInWith', 'unknown') <> 'unknown' or ${acpTurns.prompt} @> '{"byHirer": true}'::jsonb)`;

/**
 * 这一轮算不算这张卡的。同一段对话里可以先后有几张卡：招聘人交代的，只算挂在这张卡上的，做着的记在卡上，完了的记在卡的经过里。
 * 别人在群里说的，是另一张卡的开头就不算，分不清是哪一张的都算。只认排它进去的那一轮：排过队再发给员工的另起了编号
 * （`acpRunsOf`），那个编号会记到这段对话里最新的一张卡上，不一定是它那一张。
 */
const ofCard = (taskId: string) => {
  const run = sql`${acpTurns.prompt}->>'runRef'`;
  const onIt = sql`exists (select 1 from ${tasks} card where card.id = ${taskId} and ${roundOf(sql.raw("card"), run)})`;
  const opensAnother = sql`exists (select 1 from ${tasks} other where other.id <> ${taskId} and other.tenant_id = ${acpTurns.tenantId} and other.run_ref = ${run})`;
  return sql`(${onIt} or not (${askedByHirer} or ${opensAnother}))`;
};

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
      // 系统替招聘人催的一轮也在这段对话里，那句话说给招聘人一个人：不说是谁的账号（`createDroppedTurnNotices`）。
      prompt: sql`${promptMarked(CUT_MARKS.untold)} || '{"askedByOther": true}'::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(acpTurns.status, "queued"),
        askedInGroups(transaction, userId),
        sql`not ${askedByHirer}`,
      ),
    );
  await holdAskedCards(transaction, userId);
}

/** 员工说完了、服务器还在替它交活的那几秒：排的那一轮已经收了，卡上的这一轮还没有。进程没了的不算。 */
async function stillSettling(
  handle: Pick<Database, "select">,
  runId: string,
): Promise<boolean> {
  const [live] = await handle
    .select({ runId: threadRunLiveness.runId })
    .from(threadRunLiveness)
    .where(
      and(
        eq(threadRunLiveness.runId, runId),
        eq(threadRunLiveness.status, "running"),
        sql`${threadRunLiveness.heartbeatAt} > now() - (${RUN_STALE_MS} * interval '1 millisecond')`,
      ),
    )
    .limit(1);
  return live !== undefined;
}

/** 他在这个群里又跟这位员工说的，还没轮到处理就断开了：还没排成一轮，`acp_turns` 里看不见，随后也不会排进去。 */
async function saidNotQueued(
  handle: Pick<Database, "select">,
  userId: string,
  threadId: string,
  agentId: string,
): Promise<boolean> {
  const [said] = await handle
    .select({ key: workItems.key })
    .from(workItems)
    .innerJoin(
      groupBotThreads,
      and(
        eq(groupBotThreads.threadId, threadId),
        sql`${groupBotThreads.channelId} = ${workItems.payload}->>'channelId'`,
      ),
    )
    .where(
      and(
        eq(workItems.tenantId, userId),
        eq(workItems.kind, "group.turn"),
        isNull(workItems.finishedAt),
        sql`${workItems.payload}->'agentIds' ? ${agentId}`,
      ),
    )
    .limit(1);
  return said !== undefined;
}

/** 招聘人那边跟着的卡也停住（`holdAskedCard`）。这张卡最后一轮是招聘人自己交代的不停，做完了没交的也是。 */
async function holdAskedCards(
  transaction: Handle,
  userId: string,
): Promise<void> {
  const followed = await transaction
    .select({
      id: tasks.id,
      tenantId: tasks.tenantId,
      threadId: tasks.threadRef,
      agentId: tasks.executorAgentId,
      runId: tasks.activeRunRef,
    })
    .from(tasks)
    .where(
      and(
        ne(tasks.tenantId, userId),
        eq(tasks.tracked, true),
        inArray(tasks.status, ["running", "needs_action"]),
        isNotNull(tasks.executorAgentId),
        inArray(tasks.threadRef, groupThreadsOf(transaction, userId)),
      ),
    )
    .orderBy(tasks.id)
    .for("update");
  for (const { id, tenantId, threadId, agentId, runId } of followed) {
    if (!threadId || !agentId) continue;
    const lane = and(
      eq(acpTurns.tenantId, tenantId),
      eq(acpTurns.threadId, threadId),
      eq(acpTurns.agentId, agentId),
      ofCard(id),
    );
    const [last] = await transaction
      .select({ byHirer: sql<boolean>`${askedByHirer}` })
      .from(acpTurns)
      .where(
        and(
          lane,
          // 他后来又说的一句，这次断开才作废的，也算最后一轮：员工没收到，照招聘人上一回交代的做就错了。
          or(
            ne(acpTurns.status, "cancelled"),
            and(isNotNull(cutMark), sql`not ${askedByHirer}`),
          ),
        ),
      )
      .orderBy(desc(acpTurns.createdAt))
      .limit(1);
    const open = await transaction
      .select({
        turnId: acpTurns.turnId,
        prompt: acpTurns.prompt,
        byHirer: sql<boolean>`${askedByHirer}`,
      })
      .from(acpTurns)
      .where(
        and(lane, notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES])),
      );
    if (
      last?.byHirer &&
      (open.some(({ byHirer }) => byHirer) ||
        !(await saidNotQueued(transaction, userId, threadId, agentId)))
    )
      continue;
    await holdAskedCard(
      transaction,
      tenantId,
      id,
      [...(runId ? [runId] : []), ...open.flatMap(acpRunsOf)],
      open.length > 0 ||
        (runId !== null && (await stillSettling(transaction, runId))),
    );
  }
}

/** 停下他的对话以前那一刻又排进去的也收回来。答还有哪些招聘人名下的没在群里说过作废了。 */
export async function endAskedElsewhere(
  database: Database,
  userId: string,
  how: { keepOwn: boolean },
): Promise<string[]> {
  return againIfDeadlocked(() =>
    asPlatform(() =>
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
    ),
  );
}
