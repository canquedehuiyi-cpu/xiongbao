/**
 * 看板自主认领（期 3·3.3）：员工在看板上自己领派给自己岗位、还没人领的卡，领了就开工，走现有的接活、交付、验收。
 *
 * 分两层：
 *  - `createBoardCards`：卡的账（`board_cards`）和 `claimNextCard(employeeId)`，用 `for update skip locked` 原子地领；
 *  - `createCardAutonomy`：领到之后把它变成一张跟着走的看板卡（`tasks`，`tracked`），并让员工开工。
 *
 * 为什么放在心跳上，又在卡创建时踢一下：心跳本来就是员工「醒来看一眼有没有事」的机制，认领挂在醒来上，员工不用
 * 为此另开一个定时器；而一张新卡放进来，开了心跳的同岗位员工不该等到下一次醒来才知道，所以创建时也踢一下。
 * 两处都只对开了心跳的员工生效（开心跳就是同意它自己找活干）。
 *
 * 在本人的租户帧里做，别人的卡看不到；不开新的跨租户的门。
 */
import {
  and,
  asc,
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
import { acceptWithReadsOn } from "../agents/step-hints";
import type { Database } from "../db/client";
import { type BoardCardStatus, boardCards } from "../db/schema/board-cards";
import { agents } from "../db/schema/core";
import { agentProfiles } from "../db/schema/coworker";
import { xiongbaoAccountLinks } from "../db/schema/phone-tasks";
import { tasks } from "../db/schema/tasks";
import { currentTenant } from "../tenant/context";
import { VOIDED_WORDS } from "../tenant/voided";
import {
  arrangedNow,
  canReview,
  ownAlsoEnds,
  signInOfWork,
} from "../xiongbao-account/sign-in";

export type BoardCard = typeof boardCards.$inferSelect;

/** 领了超过这么久还没开出看板卡，或看板卡失败了这么久，就放回去。 */
export const STALE_CLAIM_MS = 10 * 60_000;
/** 一张卡最多被领几次：领了却做失败的卡放回去重领，到这个数就留着等人处理。 */
export const MAX_CLAIMS = 3;

/** 每位员工同时最多在做几张自己领的卡，没设置时用的数。 */
export const DEFAULT_MAX_PARALLEL_CARDS = 2;

/** `XIONGBAO_MAX_PARALLEL_CARDS`：正整数才算，别的都用默认。 */
export function maxParallelCards(
  environment: Record<string, string | undefined> = process.env,
): number {
  const raw = environment.XIONGBAO_MAX_PARALLEL_CARDS?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(value) && value >= 1 && value <= 50
    ? value
    : DEFAULT_MAX_PARALLEL_CARDS;
}

/** `XIONGBAO_CARD_AUTOCLAIM=off`：整个关掉自己认领，卡照常能放能看。 */
export function cardAutoclaimOn(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  return environment.XIONGBAO_CARD_AUTOCLAIM?.trim().toLowerCase() !== "off";
}

export type NewBoardCard = {
  title: string;
  detail?: string;
  role: string;
  priority?: number;
  urgent?: boolean;
  createdBy: string;
};

/** 领走的卡放回来：断开时记过的停着，别的等人领。 */
const putBack = {
  status: sql<BoardCardStatus>`case when ${boardCards.accountPausedAt} is null then 'open' else 'paused' end`,
  claimedBy: null,
  claimedAt: null,
  taskId: null,
};

export type BoardCardsStore = ReturnType<typeof createBoardCards>;

/** 卡的账和原子认领。调用者要在本人的租户帧里。 */
export function createBoardCards(
  database: Database,
  options: { maxParallel?: () => number } = {},
) {
  const maxParallel = options.maxParallel ?? (() => maxParallelCards());
  return {
    async create(input: NewBoardCard): Promise<BoardCard> {
      const owner = currentTenant();
      const signedInWith = await arrangedNow(owner);
      const [row] = await database
        .insert(boardCards)
        .values({
          ownerUserId: owner,
          title: input.title,
          detail: input.detail ?? "",
          role: input.role,
          priority: input.priority ?? 0,
          urgent: input.urgent ?? false,
          createdBy: input.createdBy,
          signedInWith,
        })
        .returning();
      if (!row) throw new Error("The card could not be saved.");
      return row;
    },

    /** 本人的卡，新的在前，带上领它的员工开出来的看板卡现在的状态。 */
    async list(limit = 200) {
      return database
        .select({
          id: boardCards.id,
          title: boardCards.title,
          detail: boardCards.detail,
          role: boardCards.role,
          priority: boardCards.priority,
          urgent: boardCards.urgent,
          /** 停着的也还在等人领，只是要本人先复核（`accountPausedAt`）。 */
          status: sql<
            "open" | "claimed"
          >`case ${boardCards.status} when 'claimed' then 'claimed' else 'open' end`,
          claimedBy: boardCards.claimedBy,
          claimedAt: boardCards.claimedAt,
          taskId: boardCards.taskId,
          taskStatus: tasks.status,
          createdAt: boardCards.createdAt,
          /** 熊宝账号断开时停下的，本人复核以前没人来领。 */
          accountPausedAt: boardCards.accountPausedAt,
        })
        .from(boardCards)
        .leftJoin(tasks, eq(tasks.id, boardCards.taskId))
        .orderBy(desc(boardCards.createdAt))
        .limit(limit);
    },

    /** 撤掉一张还没人领的卡；已被领走的不动（要停它走看板卡的取消）。 */
    async cancelOpen(id: string): Promise<boolean> {
      const rows = await database
        .delete(boardCards)
        .where(and(eq(boardCards.id, id), ne(boardCards.status, "claimed")))
        .returning({ id: boardCards.id });
      return rows.length > 0;
    },

    /**
     * 这位员工领下一张：派给自己岗位（员工头衔）、还没人领的卡里，优先级最高、同级最早放进来的那张；
     * 在做的卡已经到并行上限就不领。一步做完：
     *  - 按员工加一把事务锁，同一位员工同时来领，数「在做几张」不会都看到旧数；
     *  - 挑卡用 `for update skip locked`，别的员工同时在领，各领各的，绝不领到同一张。
     * 熊宝账号断开时停下的不领；断开着的时候，只领凭原来的登录放的。
     * 没有可领的、到上限、员工没有岗位，答 null。`onlyUrgent` 只在安静时段里用：只领紧急的。
     */
    async claimNextCard(
      employeeId: string,
      claim: { onlyUrgent?: boolean } = {},
    ): Promise<BoardCard | null> {
      const owner = currentTenant();
      const cut = async (signedInWith: string) =>
        (await signInOfWork(database, owner, { signedInWith })).cut;
      if (await cut("own")) return null;
      const onlyOwn = await cut("unknown");
      return database.transaction(async (transaction) => {
        await transaction.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`board-claim\u001f${owner}\u001f${employeeId}`}, 0))`,
        );
        const [profile] = await transaction
          .select({ title: agentProfiles.title })
          .from(agentProfiles)
          // 员工必须归卡的主人：别人发布给你的团队员工，头衔相同也领不到你的卡。
          .where(
            and(
              eq(agentProfiles.agentId, employeeId),
              eq(agentProfiles.ownerUserId, owner),
            ),
          )
          .limit(1);
        if (!profile?.title) return null;
        // 在做的：领了还没开出看板卡的，和看板卡还在做、在等人处理的。交出去等验收的不占名额；账号停用时停住、本人还没
        // 叫人接着做的也不占：叫他重新交代，重新放的那张却没有人领。
        const [busy] = await transaction
          .select({ count: sql<number>`count(*)::int` })
          .from(boardCards)
          .leftJoin(tasks, eq(tasks.id, boardCards.taskId))
          .where(
            and(
              eq(boardCards.claimedBy, employeeId),
              eq(boardCards.status, "claimed"),
              or(
                isNull(boardCards.taskId),
                and(
                  inArray(tasks.status, ["running", "needs_action"]),
                  notInArray(sql`coalesce(${tasks.lastError}, '')`, [
                    ...VOIDED_WORDS,
                  ]),
                ),
              ),
            ),
          );
        if ((busy?.count ?? 0) >= maxParallel()) return null;
        const [next] = await transaction
          .select()
          .from(boardCards)
          .where(
            and(
              eq(boardCards.ownerUserId, owner),
              eq(boardCards.status, "open"),
              eq(boardCards.role, profile.title),
              // 旧程序放回来的会是 `open` 又记着断开，照样要先复核。
              isNull(boardCards.accountPausedAt),
              ...(onlyOwn ? [eq(boardCards.signedInWith, "own")] : []),
              ...(claim.onlyUrgent ? [eq(boardCards.urgent, true)] : []),
            ),
          )
          .orderBy(desc(boardCards.priority), asc(boardCards.createdAt))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!next) return null;
        const [claimed] = await transaction
          .update(boardCards)
          .set({
            status: "claimed",
            claimedBy: employeeId,
            claimedAt: sql`now()`,
            claimCount: sql`${boardCards.claimCount} + 1`,
          })
          .where(eq(boardCards.id, next.id))
          .returning();
        return claimed ?? null;
      });
    },

    /** 停下、还没人领的一张，本人复核过了：算他这次登录放的，等员工下次来领。答有没有这一张。 */
    async reopen(id: string): Promise<boolean> {
      const owner = currentTenant();
      const signedInWith = await arrangedNow(owner);
      const rows = await database
        .update(boardCards)
        .set({ status: "open", signedInWith, accountPausedAt: null })
        .where(
          and(
            eq(boardCards.id, id),
            eq(boardCards.ownerUserId, owner),
            ne(boardCards.status, "claimed"),
            isNotNull(boardCards.accountPausedAt),
          ),
        )
        .returning({ id: boardCards.id });
      return rows.length > 0;
    },

    /**
     * 这张卡领走以后，熊宝账号是不是断开了，它又该停。看板卡跟起来以后问（`cut`）：断开先锁对应再收在跟的活，这里
     * 等得到正在提交的断开，所以要么这里看见，要么那边收得到。
     *
     * `holds`：跟起来的那笔事务里问，要不要一跟起来就记着断开。没有原来的登录来复核的人不记，恢复后照常接着做。
     */
    async cutSinceClaim({
      id,
      signedInWith,
    }: Pick<BoardCard, "id" | "signedInWith">): Promise<{
      cut: () => Promise<boolean>;
      holds: (transaction: Pick<Database, "select">) => Promise<boolean>;
    }> {
      const owner = currentTenant();
      const ends = signedInWith !== "own" || (await ownAlsoEnds(owner));
      const reviewed = await canReview(database, owner);
      const ask = async (transaction: Pick<Database, "select">) => {
        const [link] = await transaction
          .select({ disabled: xiongbaoAccountLinks.disabled })
          .from(xiongbaoAccountLinks)
          .where(eq(xiongbaoAccountLinks.userId, owner))
          .for("share");
        if (ends && link?.disabled) return true;
        // 断开又恢复了，也要本人先复核。
        const [card] = await transaction
          .select({ pausedAt: boardCards.accountPausedAt })
          .from(boardCards)
          .where(eq(boardCards.id, id));
        return Boolean(card?.pausedAt);
      };
      return {
        cut: () => database.transaction(ask),
        holds: async (transaction) => reviewed && ask(transaction),
      };
    },

    /** 领到之后开出的看板卡记在这张卡上。 */
    async markStarted(id: string, taskId: string): Promise<void> {
      await database
        .update(boardCards)
        .set({ taskId })
        .where(eq(boardCards.id, id));
    },

    /**
     * 领了却没能开出、或没能跟起来看板卡（比如超了本月额度）：放回去，让别人、或下一次再领。`clearTask` 是连已经记下的
     * 看板卡一起丢掉（开出来了却没跟起来）；不带时只放回还没记看板卡的。
     */
    async release(
      id: string,
      options: { clearTask?: boolean } = {},
    ): Promise<void> {
      await database
        .update(boardCards)
        .set(putBack)
        .where(
          and(
            eq(boardCards.id, id),
            eq(boardCards.status, "claimed"),
            ...(options.clearTask ? [] : [isNull(boardCards.taskId)]),
          ),
        );
    },

    /**
     * 领走以后断开了：放回来就停着，等本人复核。没有原来的登录来复核的人照旧放回去，他停用时本来就没人领，恢复时
     * 还等人领的一起停下（`tenant/void-waiting.ts`）。答的那一步要和取消看板任务在同一笔事务里做。
     */
    async putBackAtCut(
      id: string,
    ): Promise<(transaction: Pick<Database, "update">) => Promise<void>> {
      const paused = await canReview(database, currentTenant());
      return async (transaction) => {
        await transaction
          .update(boardCards)
          .set({
            ...putBack,
            ...(paused
              ? {
                  status: "paused" as const,
                  accountPausedAt: sql`coalesce(${boardCards.accountPausedAt}, now())`,
                }
              : {}),
          })
          .where(and(eq(boardCards.id, id), eq(boardCards.status, "claimed")));
      };
    },

    /**
     * 回收卡死在「已领」的卡，放回 open：领了超过一段时间还没有看板卡（开卡中途进程没了），或开出的看板卡已经失败
     * 好一会儿了（最多重领 `MAX_CLAIMS` 次，再失败就留着等人处理）。被清掉的看板卡由外键置空，落进第一种。
     * 被本人取消的看板卡不回收：那是人的决定。答放回了几张。
     */
    async recoverStale(staleMs = STALE_CLAIM_MS): Promise<number> {
      const rows = await database
        .update(boardCards)
        .set(putBack)
        .where(
          and(
            eq(boardCards.ownerUserId, currentTenant()),
            eq(boardCards.status, "claimed"),
            or(
              and(
                isNull(boardCards.taskId),
                sql`${boardCards.claimedAt} < now() - make_interval(secs => ${staleMs / 1000})`,
              ),
              and(
                sql`${boardCards.claimCount} < ${MAX_CLAIMS}`,
                inArray(
                  boardCards.taskId,
                  database
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(
                      and(
                        eq(tasks.status, "failed"),
                        sql`${tasks.updatedAt} < now() - make_interval(secs => ${staleMs / 1000})`,
                      ),
                    ),
                ),
              ),
            ),
          ),
        )
        .returning({ id: boardCards.id });
      return rows.length;
    },

    /** 这个岗位上，本人名下开了心跳、可以自己领活的员工。 */
    async heartbeatEmployees(role: string): Promise<string[]> {
      const rows = await database
        .select({ id: agentProfiles.agentId })
        .from(agentProfiles)
        .innerJoin(agents, eq(agents.id, agentProfiles.agentId))
        .where(
          and(
            eq(agentProfiles.title, role),
            // 只点名归本人的员工：别人发布给你的团队员工不算。
            eq(agentProfiles.ownerUserId, currentTenant()),
            sql`${agents.configuration} #>> '{heartbeat,enabled}' = 'true'`,
          ),
        );
      return rows.map((row) => row.id);
    },
  };
}

/** 领到的卡给员工的话：要做什么，做完怎么交。 */
export function cardAsk(card: Pick<BoardCard, "title" | "detail">): string {
  return [
    "【看板派活】看板上有一张派给你这个岗位的卡，你领下来了：",
    `标题：${card.title}`,
    ...(card.detail ? [`说明：${card.detail}`] : []),
    acceptWithReadsOn()
      ? "照常用 accept_task 回执（写清楚你怎么做、什么算做完），和第一批读取放在同一步一起发；做完用 deliver_task 交成果，等本人验收。"
      : "照常先用 accept_task 回执（写清楚你怎么做、什么算做完），做完用 deliver_task 交成果，等本人验收。",
  ].join("\n");
}
