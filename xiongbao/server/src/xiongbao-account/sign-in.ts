import {
  type AnyColumn,
  and,
  eq,
  exists,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { HEARTBEAT_KEY } from "../../../shared/heartbeat";
import { justPutOut, lastPutOut, TICKETS_LAST_MS } from "../auth/put-out";
import { isConfiguredAdmin } from "../auth/roles";
import type { Database } from "../db/client";
import { againIfDeadlocked } from "../db/deadlock";
import {
  agentProfiles,
  agents,
  automations,
  boardCards,
  groupTaskRuns,
  proactiveSettings,
  responsibilities,
  responsibilityRuns,
  routines,
  sessions,
  tasks,
  users,
  verifications,
  workItems,
  xiongbaoAccountLinks,
} from "../db/schema";
import { TEAM_TENANT } from "../db/schema/tenant";
import { lockAccess } from "../tenant/access-lock";
import { asPlatform, runAsTenant } from "../tenant/context";
import {
  configureQueuedSignIn,
  currentSignIn,
  NOBODY,
  presentWithOwn,
  type QueuedItem,
  type SignedInWith,
  type SignInFrame,
  signInFrame,
  stoppedInQueue,
  withSignInFrame,
  withWorkSignIn as withSignInOf,
  workSince,
} from "../tenant/sign-in-frame";
import { withoutWhoseAccount } from "../tenant/voided";
import type { WorkQueue } from "../work/queue";
import { accountEmail, isAccountEmail } from "./identity";
import { recordUnfired } from "./unfired";

/**
 * 一件活是凭哪种登录安排的（0015）。
 *
 * 绑了熊宝账号的老用户有两条登录的路。熊宝账号停用或注销时只断开熊宝这条：凭原来的登录（邮箱、公司账号）
 * 安排的活照跑；凭熊宝登录安排的停；看不出来的也停，本人用原来的登录复核后再打开（`paused-work.ts`）。
 *
 * - `own`：原来的登录，要有当时的登录为证。
 * - `xiongbao`：熊宝账号的登录。
 * - `unknown`：没有登录为证的（聊天软件里、0015 以前的、退回旧程序时写的）。
 *
 * 记的是新建和重新打开那一刻的登录；之后的改动只会从 `own` 降下去，不会升上来。建得早不算证据：绑定可以换，
 * 早先建的也可能后来用别的登录改过。
 */
export type { SignedInWith };

/** 一行活自己记的来源。空着的是 0015 以前的，或者退回旧程序时写的。 */
export type Arranged = { signedInWith?: string | null };

/** 给各个开工的地方用的 {@link signInOfWork}。 */
export type SignInOfWork = (
  userId: string,
  work: Arranged,
) => Promise<WorkSignIn & { cut: boolean }>;

/** 一件活凭哪种登录在做。`since`：这一次是什么时候收下的，断开得比它晚的，这一次到此为止（{@link workSince}）。 */
export type WorkSignIn = { via: SignedInWith; since?: number };

const state: {
  database?: Database;
  /** 这个请求是谁。没带登录那一行的，是凭公司账号的令牌来的（`auth/entra.ts`）。 */
  signedIn?: (headers: Headers) => Promise<{
    user: { id: string };
    session?: { id: string } | null;
  } | null>;
  /** 只留了熊宝账号一种登录（`only.ts`）。 */
  accountOnly?: boolean;
  /** 那时仍可用原来的登录应急进来的管理员。 */
  initialAdminEmails?: readonly string[];
} = {};

/** 启动时接上一次。没接的（测试里）一律答 `unknown`。 */
export function configureSignIn(options: typeof state) {
  state.database = options.database;
  state.signedIn = options.signedIn;
  state.accountOnly = options.accountOnly;
  state.initialAdminEmails = options.initialAdminEmails;
  const { database } = options;
  configureQueuedSignIn({
    stoppedAtCut:
      database &&
      (async (item, userId, via) =>
        (via !== "own" || (await ownAlsoEnds(userId))) &&
        stoppedAtCut(database, item)),
  });
}

const emailOf = async (database: Pick<Database, "select">, userId: string) => {
  const [person] = await asPlatform(() =>
    database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  );
  return person?.email;
};

/** 熊宝账号断开时，这个地址的人凭原来的登录安排的也停：只留了熊宝账号登录，他又不是能应急进来的管理员。 */
const ownEndsFor = (email: string) =>
  state.accountOnly === true &&
  !isConfiguredAdmin(email, state.initialAdminEmails ?? []);

/**
 * 熊宝账号断开，这个人就哪边都进不来了：凭原来的登录在做的、安排的也一起停。在事务里问的，`database` 传那笔事务，
 * 不另占一条连接。
 */
export async function ownAlsoEnds(
  userId: string,
  database: Pick<Database, "select"> | undefined = state.database,
): Promise<boolean> {
  if (!state.accountOnly || !database) return false;
  const email = await emailOf(database, userId);
  return email === undefined || ownEndsFor(email);
}

/**
 * {@link ownAlsoEnds} 的人此刻是不是断开着：两头都进不来，就是整个人停着。用在查 `users` 的语句里，问的是那一行的人。
 * 只有熊宝账号的人不在内，他记在停用名单里（`tenant/bans.ts`）。
 */
export const lockedOutByAccount = (): SQL => {
  if (state.accountOnly !== true) return sql`false`;
  const address = sql`lower(${users.email})`;
  const admins = (state.initialAdminEmails ?? []).map((email) =>
    email.trim().toLowerCase(),
  );
  return sql`(
    ${address} not like ${accountEmail("%")} and ${notInArray(address, admins)}
    and exists (
      select 1 from ${xiongbaoAccountLinks}
      where ${xiongbaoAccountLinks.userId} = ${users.id} and ${xiongbaoAccountLinks.disabled}
    )
  )`;
};

const known = (value: string | null | undefined): SignedInWith | null =>
  value === "own" || value === "xiongbao" || value === "unknown" ? value : null;

export async function linkOf(database: Database, userId: string) {
  const [link] = await asPlatform(() =>
    database
      .select({ disabled: xiongbaoAccountLinks.disabled })
      .from(xiongbaoAccountLinks)
      .where(eq(xiongbaoAccountLinks.userId, userId))
      .limit(1),
  );
  return link;
}

/**
 * 熊宝这条路对一件事来说断没断。对应还在，看它停没停用；管理员核实时连对应一起解掉的（`unbound.ts`），凭熊宝登录来的都算断开。
 * 说不清的只算到收完第二遍为止（`goThroughUnbound`）：那时候已经在路上的，和停用时一样拦下；再往后来的是账户的主人。
 */
const roadCut = async (
  database: Pick<Database, "select">,
  userId: string,
  link: { disabled: boolean } | undefined,
  via: SignedInWith,
): Promise<boolean> =>
  link
    ? link.disabled
    : via === "xiongbao"
      ? (await lastPutOut(database, userId)) !== undefined
      : justPutOut(database, userId);

/** 一次登录算哪种。没记的：这个人没有熊宝这条路，就只能是原来的登录；有，就看不出。 */
const readSession = (
  signedInWith: string | null,
  linked: boolean,
): SignedInWith => known(signedInWith) ?? (linked ? "unknown" : "own");

async function frameOf(headers: Headers): Promise<SignInFrame> {
  const { database, signedIn } = state;
  if (!database || !signedIn) return NOBODY;
  try {
    const answer = await signedIn(headers);
    if (!answer) return NOBODY;
    const { user, session } = answer;
    // 公司账号的令牌自己就证明了是谁，不经过熊宝账号，断开也删不掉它。
    if (!session) return { userId: user.id, via: "own", byToken: true };
    const [row] = await asPlatform(() =>
      database
        .select({ signedInWith: sessions.signedInWith })
        .from(sessions)
        .where(eq(sessions.id, session.id))
        .limit(1),
    );
    if (!row) return NOBODY;
    const link = await linkOf(database, user.id);
    return {
      userId: user.id,
      via: readSession(row.signedInWith, link !== undefined),
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "sign-in-unread",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return NOBODY;
  }
}

/** 一个网页请求里做的事，都算这次登录的。 */
export const withRequestSignIn = <T>(headers: Headers, work: () => T): T =>
  withSignInFrame(() => frameOf(headers), work);

/** 新建或重新打开一件活时记下的来源。要在开事务之前问。 */
export const arrangedNow = (userId: string): Promise<SignedInWith> =>
  currentSignIn(userId);

/** 改动一件活以后的来源：只降不升。 */
export const afterEdit = (
  before: Arranged,
  now: SignedInWith,
): { signedInWith?: SignedInWith } =>
  now === "own" || (known(before.signedInWith) ?? "own") !== "own"
    ? {}
    : { signedInWith: now };

/** 这件活的来源，以及它是不是因为熊宝账号断开了而不能跑。 */
export async function signInOfWork(
  database: Database,
  userId: string,
  work: Arranged,
): Promise<WorkSignIn & { cut: boolean }> {
  const since = workSince();
  const link = await linkOf(database, userId);
  const via = known(work.signedInWith) ?? "unknown";
  return {
    via,
    since,
    cut:
      (via !== "own" || (await ownAlsoEnds(userId))) &&
      (await roadCut(database, userId, link, via)),
  };
}

/**
 * 一件安排好的活（例行任务、自动任务这些）跑起来以后做的事，都算它自己的来源。准备开工的那一会儿里断开的，断开找不到
 * 还没开始的它，它进门时又像是断开以后才来的；所以它自己每次现查该不该停。
 */
export const withWorkSignIn = <T>(
  userId: string,
  by: SignedInWith | WorkSignIn,
  work: () => T,
  alsoStopped?: () => Promise<boolean>,
): T => {
  const { via, since }: WorkSignIn = typeof by === "string" ? { via: by } : by;
  const stopped = async () => {
    const { database } = state;
    return (
      (database !== undefined &&
        (await signInOfWork(database, userId, { signedInWith: via })).cut) ||
      (await alsoStopped?.()) === true
    );
  };
  return withSignInOf(userId, via, work, stopped, since);
};

const CUT_AT = "accountCut";

/**
 * 断开时还排着队、没做完的（群聊里等着的员工、派出去的活、转交、续跑），在它自己身上记一笔。没记过是哪种登录派的，
 * 所以都算说不清的：断开以后轮到了也不开新的一轮，恢复以后也不接着重试。断开以后才排进来的不受影响。
 * 自己记着来源的（例行任务、自动任务）照自己的来源，不看这一笔。和断开同一笔事务里调。
 */
export async function stopQueuedTurns(
  transaction: Pick<Database, "update">,
  userId: string,
): Promise<void> {
  // 还没回答的问题：以后由本人来答，答了才排队。
  await markCut(transaction, userId, ne(workItems.kind, "person.question"));
}

const markCut = (
  database: Pick<Database, "update">,
  userId: string,
  which: SQL | undefined,
) =>
  database
    .update(workItems)
    .set({
      payload: sql`${workItems.payload} || jsonb_build_object(${CUT_AT}::text, true)`,
    })
    .where(
      and(eq(workItems.tenantId, userId), isNull(workItems.finishedAt), which),
    );

/**
 * 熊宝账号断开就该停的那些轮次：run id 对着是谁的。没有哪一帧说得出来历的（聊天软件里来的一轮、别处运行的员工
 * 回来叫工具），靠它认。结束以后还留一天，回来得晚的也认得出。
 */
const endingRuns = new Map<
  string,
  { userId: string; since: number; until: number; cut?: true }
>();
const ENDING_RUN_KEPT_MS = 24 * 60 * 60_000;

/**
 * `PostgresAgentRunner` 接下一轮时，这一轮断开就该停的，记下来。`since`：收下它的时刻，要在问断没断开之前取，这个时刻
 * 以后断开的都算它的。
 */
export function noteRunEndsWithAccount(
  runId: string,
  userId: string,
  since = Date.now(),
): void {
  const now = Date.now();
  // 先记的先到期。
  for (const [id, { until }] of endingRuns) {
    if (until > now) break;
    endingRuns.delete(id);
  }
  // 同一个 id 又跑一次的，排到最后去，照记的先后到期。
  endingRuns.delete(runId);
  endingRuns.set(runId, { userId, since, until: now + ENDING_RUN_KEPT_MS });
}

/** 这一轮断开就该停的，答收下它的时刻，写进交给别处运行的员工的凭证里（`agents/run-signing.ts`）。 */
export function runEndsWithAccount(
  runId: string,
  userId: string,
): number | undefined {
  const run = endingRuns.get(runId);
  return run?.userId === userId ? run.since : undefined;
}

/** 这个进程听说过这个人断开几次。 */
const cutsHeard = new Map<string, number>();

/** 一件事开始时记下它，之后变了就是开始以后才断开的：去库里查一趟的工夫里断开，光看查到的分不清先后。 */
export const cutsHeardOf = (userId: string): number =>
  cutsHeard.get(userId) ?? 0;

/**
 * 这个人的熊宝账号刚刚断开，处理它的那个进程一提交就叫它：记着的这些轮次都到此为止，账号很快又恢复了也一样。别的进程
 * 断开的，停止传到这里时叫：断开以后、传到以前才来的也算断开以前的，宁可多停，不能漏停。
 */
export function endRunsAtCut(userId: string): void {
  cutsHeard.set(userId, cutsHeardOf(userId) + 1);
  for (const run of endingRuns.values())
    if (run.userId === userId) run.cut = true;
}

/** 最近一次断开的时刻，每人一行，存在 Better Auth 放临时口令的表里。 */
const cutAtKey = (userId: string) => `xiongbao-account-cut:${userId}`;

/**
 * 断开那笔事务的最后一句：记下时刻。{@link endingRuns} 只在内存里，账号恢复以后才启动的进程靠它。用本进程的钟，和收下
 * 一轮、签凭证用的是同一个，不和数据库的钟比。只往后改，不往前改。
 */
export async function noteCutAt(
  transaction: Pick<Database, "insert">,
  userId: string,
  at = Date.now(),
): Promise<void> {
  const id = cutAtKey(userId);
  const expiresAt = new Date(Date.now() + ENDING_RUN_KEPT_MS);
  await transaction
    .insert(verifications)
    .values({ id, identifier: id, value: String(at), expiresAt })
    .onConflictDoUpdate({
      target: verifications.id,
      set: {
        value: sql`greatest(${verifications.value}::bigint, excluded.value::bigint)::text`,
        expiresAt,
      },
    });
}

/** 这个时刻以后断开过没有，后来又恢复了的也算。 */
async function cutSince(
  database: Pick<Database, "select">,
  userId: string,
  at: number,
): Promise<boolean> {
  const [last] = await runAsTenant(userId, () =>
    database
      .select({ at: verifications.value })
      .from(verifications)
      .where(eq(verifications.id, cutAtKey(userId))),
  );
  return last !== undefined && Number(last.at) >= at;
}

/**
 * 记着的这一轮断开过没有。断开过一次就一直算，账号很快又恢复了也一样，是别的进程断开的也一样；没记着的不算。
 */
export async function cutSinceNoted(
  userId: string,
  runId: string,
  cutNow: () => Promise<boolean | undefined>,
  database: Pick<Database, "select"> | undefined = state.database,
): Promise<boolean> {
  const run = endingRuns.get(runId);
  if (run?.userId !== userId) return false;
  if (
    !run.cut &&
    ((await cutNow()) ||
      (database && (await cutSince(database, userId, run.since))))
  )
    run.cut = true;
  return run.cut === true;
}

/**
 * 等过本人的一轮（`runId`）现在要接着做：从它问起、或者从这一刻起断开的，它到此为止；断开以后才问的不算。答一个随时
 * 可以再问的：准备员工的那一会儿里也会断开。
 */
export async function untilCut(
  database: Database,
  userId: string,
  runId: string,
): Promise<() => Promise<boolean>> {
  const cutNow = () => accountCut(database, userId);
  const since = workSince();
  if (endingRuns.get(runId)?.userId !== userId && (await cutNow()) === false)
    noteRunEndsWithAccount(runId, userId, since);
  return () => cutSinceNoted(userId, runId, cutNow, database);
}

/**
 * 一轮结束时问：它是不是断开时停下的。停下的一轮也照常收尾，交出来的可能只有半句，不能当作答完了。查不到的照旧
 * 算答完。`since`：别处运行的员工拿着凭证回来叫工具，凭证上写着这一轮断开就该停、是什么时候收下的。在别的进程里跑的、
 * 重启以前跑的，这里没记过，照凭证补记；这时查不到的不放行。
 */
export async function endedAtCut(
  userId: string,
  runId: string,
  since?: number,
): Promise<boolean> {
  try {
    if (await stoppedInQueue(userId)) return true;
    const { database } = state;
    if (since !== undefined && !endingRuns.has(runId))
      noteRunEndsWithAccount(runId, userId, since);
    return (
      database !== undefined &&
      (await cutSinceNoted(
        userId,
        runId,
        async () =>
          (await accountCut(database, userId)) ??
          (elsewhere && (await justPutOut(database, userId, TICKETS_LAST_MS))),
      ))
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "account-cut-unread",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return since !== undefined;
  }
}

/**
 * 和断开撞在同一刻排进去的一项，断开没看见它，在这里记上同一笔。排它的那笔事务里、排好以后调；`via` 要在开事务
 * 之前问。
 */
export async function markIfCut(
  transaction: Pick<Database, "select" | "update">,
  userId: string,
  via: SignedInWith,
  { kind, key }: QueuedItem,
): Promise<void> {
  if (await refusedAtCut(transaction, userId, via))
    await markCut(
      transaction,
      userId,
      and(eq(workItems.kind, kind), eq(workItems.key, key)),
    );
}

/**
 * 断开提交以后、在跑的那一轮真正停下之前，它还可能把活再转交出去。用这个队列排进去的，发起它的那一轮要是断开时该停的，
 * 就和断开前排着的一样记一笔。先排进去再问，问的时候等得到正在提交的断开，所以两边总有一边记得上。
 *
 * `fromPage`：只有网页上会排的，答它是谁的。那一刻登录查不到了，就是被断开删掉的。
 */
export const markedAtCut = (
  database: Database,
  queue: WorkQueue,
  fromPage?: (payload: Record<string, unknown>) => unknown,
): WorkQueue => ({
  ...queue,
  async offer(item) {
    const offered = await queue.offer(item);
    if (offered !== "queued") return offered;
    const frame = await signInFrame();
    const { stopped } = frame;
    const payload = item.payload ?? {};
    // 本人在断开以后批准的转交，写着的也是断开前要求它的那一轮。在做的是那次批准，照它自己记的。
    const asker =
      typeof payload.runId === "string" && !frame.queued
        ? endingRuns.get(payload.runId)?.userId
        : undefined;
    const userId = frame.userId || asker || fromPage?.(payload);
    if (typeof userId !== "string" || !userId) return offered;
    const via = asker || (await ownAlsoEnds(userId)) ? "unknown" : frame.via;
    if (via === "own" && !stopped) return offered;
    await runAsTenant(userId, () =>
      database.transaction((transaction) =>
        stopped
          ? markCut(
              transaction,
              userId,
              and(eq(workItems.kind, item.kind), eq(workItems.key, item.key)),
            )
          : markIfCut(transaction, userId, via, item),
      ),
    );
    return offered;
  },
});

async function stoppedAtCut(
  database: Database,
  { kind, key }: QueuedItem,
): Promise<boolean> {
  const [item] = await asPlatform(() =>
    database
      .select({ stopped: sql<boolean>`${workItems.payload} ? ${CUT_AT}` })
      .from(workItems)
      .where(and(eq(workItems.kind, kind), eq(workItems.key, key)))
      .limit(1),
  );
  return item?.stopped === true;
}

/**
 * 在网页上作决定的那笔事务，第一句先问：等得到正在提交的断开，断开以后只认原来的登录。断开先锁对应、再退回决定，
 * 这里也先锁对应，所以要么赶在断开之前、被它退回，要么在它之后、被这里拦下。`via` 要在开事务之前问。
 */
export async function refusedAtCut(
  transaction: Pick<Database, "select">,
  userId: string,
  via: SignedInWith,
): Promise<boolean> {
  if (via === "own") return false;
  const [link] = await transaction
    .select({ disabled: xiongbaoAccountLinks.disabled })
    .from(xiongbaoAccountLinks)
    .where(eq(xiongbaoAccountLinks.userId, userId))
    .for("share");
  return roadCut(transaction, userId, link, via);
}

export const SIGN_IN_AGAIN =
  "熊宝账号已停用或注销，请退出后用原来的登录再来决定。";
/** 同上，要给一件活换人的时候。 */
export const REASSIGN_SIGN_IN_AGAIN =
  "熊宝账号已停用或注销，请退出后用原来的登录再来换人。";

/** 绑着的熊宝账号现在是不是断开的，刚刚连对应一起解掉的也算；没绑过的答 undefined。 */
export const accountCut = async (
  database: Database,
  userId: string,
): Promise<boolean | undefined> => {
  const link = await linkOf(database, userId);
  if (link) return link.disabled;
  return (await justPutOut(database, userId)) || undefined;
};

export const WORK_CUT_REASON =
  "熊宝账号已停用或注销，这个任务已暂停。用原来的登录复核后可以恢复。";

/**
 * 断开时正在做、或者还排着队的一件活，写在它自己的对话里。停下之前可能已经发过邮件、改过文件，所以不能让本人
 * 不看就整件重新交代。
 */
export const QUEUED_CUT_REASON =
  "熊宝账号停用或注销了，这件活停在这里，没有做完，也不会自己接着做。需要的话请重新交代，已经做了的部分就不用再说一遍。";

/** 本人在网页上刚说的一句，员工还没动手就断开了，写在那段对话里：他说的话留着，下面是这一句。 */
export const NOT_STARTED_CUT_REASON =
  "熊宝账号停用或注销了，这句话还没有交给员工，什么都没有做，也不会自己接着做。需要的话请重新交代。";

/**
 * 停在一个等本人决定的动作上的活，按那个动作后来怎样说。做成了的不能说「没有做完，重新交代一次」：本人照做，
 * 发邮件这类动作就做了两遍。键是 `ActionBecame`（`approvals/action-became.ts`）。
 */
export const ACTION_CUT_REASONS = {
  not_done: QUEUED_CUT_REASON,
  done: "熊宝账号停用或注销了，这件活停在这里。等你决定的那个动作已经做了，不用再做一遍；后面的没有接着做，也不会自己接着做。需要的话只交代剩下的。",
  unsure:
    "熊宝账号停用或注销了，这件活停在这里，也不会自己接着做。你允许的那个动作已经开始做，但没有确认做成。请先看看它有没有生效，再决定要不要重新交代。",
};

/** 员工已经接着往下做了才断开的，同样按那个动作后来怎么样了说。后面做了多少说不准，都要本人先看看，别整件重新交代。 */
export const STARTED_TURN_CUT_REASONS = {
  not_done:
    "熊宝账号停用或注销了，这件活停在这里，也不会自己接着做。停下之前员工已经接着往下做了，有的动作可能已经做成了。需要的话请先看看做到哪了，只交代剩下的。",
  done: "熊宝账号停用或注销了，这件活停在这里。等你决定的那个动作已经做了，不用再做一遍；后面的没有做完，也不会自己接着做。需要的话请先看看做到哪了，只交代剩下的。",
  unsure:
    "熊宝账号停用或注销了，这件活停在这里，也不会自己接着做。你允许的那个动作已经开始做，但没有确认做成；员工接着往下做的，也可能已经做成了一些。需要的话请先看看做到哪了，只交代剩下的。",
};

/**
 * 写给大家看的（群里、会话列表的预览和它的实时消息、同事的卡片）去掉「谁的账号停用了」那半句：同事不该从这里知道。
 * 停在哪、已经做了什么、接下来怎么办照留；完整的原因在本人的跟进卡、运行记录和他一对一的对话里。
 */
export const forEveryone = (reason: string): string =>
  withoutWhoseAccount(reason).replace(
    /熊宝账号[就已]?停用或注销了?，|这个账号的访问权限已被收回，/g,
    "",
  );

/** 一轮是断开时停下的，没有答完。 */
export class AccountCutError extends Error {
  override readonly name = "AccountCutError";
  constructor(reason = QUEUED_CUT_REASON) {
    super(reason);
  }
}

/** 断开时退回来的批准和提问，不是本人用原来的登录来答的。 */
export const DECISION_REVIEW_NEEDED =
  "这一项是熊宝账号断开时退回来的，要本人复核。请在网页上用原来的登录（邮箱或公司账号）重新登录后再决定。";

/** 流程的一次运行因此停下时，写在停下的那一步上。 */
export const FLOW_CUT_REASON =
  "熊宝账号已停用或注销，这次运行停在这一步。用原来的登录复核后可以重试。";

/** 流程停在等本人到电脑前的那一步，等着接着做的那一轮断开时收掉了：流程照样停着，写在那一步上。 */
export const FLOW_WAIT_CUT_REASON =
  "熊宝账号已停用或注销，员工不会再回来做这一步。用原来的登录点「我处理完了」，会把这一步当成做完，直接做下一步；要让员工做，请重新开一次。";

/** 停在等本人决定的运行，不是本人用原来的登录来答的。 */
export const FLOW_REVIEW_NEEDED =
  "熊宝账号已停用或注销，这次运行要本人复核。请在网页上用原来的登录（邮箱或公司账号）重新登录后再决定。";

/** 员工给自己安排的一次性跟进，断开后作废：它只跑一次，没有可恢复的配置。 */
export const FOLLOW_UP_CUT_REASON =
  "熊宝账号已停用或注销，这次跟进没有执行。需要的话请再安排一次。";

/** 断开时替本人停下的，用别的登录打开。 */
export const REOPEN_NEEDS_REVIEW =
  "这个任务是熊宝账号断开时暂停的，要本人复核。请用原来的登录（邮箱或公司账号）在网页上重新登录后再打开。";

/** 只留了熊宝账号登录时，上面这些都走不通：原来的登录关着。 */
export const REVIEW_CLOSED =
  "这一项是熊宝账号断开时停下的，要用原来的登录复核，可现在只能用熊宝账号登录。请联系管理员先恢复原来的登录方式。";

/** 要本人用原来的登录复核时说的话；原来的登录关着，就说清要找管理员。 */
export const reviewNeeded = (message: string): string =>
  state.accountOnly ? REVIEW_CLOSED : message;

/**
 * 断开时停下的，恢复或换绑以后也只认本人用原来的登录来打开；别的谁来打开都行。自己跑着的员工替他打开不算。
 * 要在开事务之前问。
 */
export const mayReopen = async (
  userId: string,
): Promise<(work: { accountPausedAt?: Date | string | null }) => boolean> => {
  const reviewed = await presentWithOwn(userId);
  return (work) => !work.accountPausedAt || reviewed;
};

/**
 * 断开时替他停下的，他有没有原来的登录来复核。只有熊宝账号这一种登录的人，整个人都停了，恢复后自己打开；替他记成
 * 要复核，他就再也打不开了。
 */
export async function canReview(
  database: Database,
  userId: string,
): Promise<boolean> {
  return hasOwnSignIn(await emailOf(database, userId));
}

const hasOwnSignIn = (email: string | undefined): email is string =>
  Boolean(email) && !isAccountEmail(email);

/**
  const stops = (arrangedWith: SQL | AnyColumn): SQL =>
    unbound && !unbound.toGoThrough
      ? sql`${arrangedWith} = 'xiongbao'`
      : ownEndsFor(email)
        ? sql`true`
        : sql`${arrangedWith} is distinct from 'own'`;
  const unproven = (table: { signedInWith: AnyColumn }) =>
    stops(table.signedInWith);
  // 和管理员的恢复互相等住、被数据库掐掉的话马上重来：恢复锁这些行的先后不一样。
  const { runs, ...paused } = await runAsTenant(userId, () =>
    againIfDeadlocked(() =>
      database.transaction(async (tx) => {
        await lockAccess(tx, userId);
        const now = new Date();
        const stoppedRoutines = await tx
          .update(routines)
          .set({ enabled: false, accountPausedAt: now, updatedAt: now })
 * 看板上派给岗位的卡没人再领，正在跑的流程中止，排着队还没开工的作废，免得恢复以后又补上，运行记录里写明没做。配置和历史都留着，停的时间记在
 * `account_paused_at`。重复调用没有副作用：本人用原来的登录恢复的，已经是 `own`。
 *
 * 正在跑的对话和单轮任务由 `PostgresAgentRunner.stopTenant` 停。
 */
export async function pauseAccountWork(
  deps: {
    database: Database;
    abortRun: (input: { tenantId: string; runId: string }) => Promise<unknown>;
  },
  userId: string,
): Promise<{
  routines: number;
  automations: number;
  goals: number;
  checkIns: number;
  heartbeats: number;
  cards: number;
  runs: number;
}> {
  const { database } = deps;
  const link = await linkOf(database, userId);
  const unbound = link ? undefined : await lastPutOut(database, userId);
  const email = await emailOf(database, userId);
  if ((!link && !unbound) || !hasOwnSignIn(email))
    return {
      routines: 0,
      automations: 0,
      goals: 0,
      checkIns: 0,
      heartbeats: 0,
      cards: 0,
      runs: 0,
    };
        const dropped = [
          ["routine.fire", "routineId", stoppedRoutines],
          ["automation.fire", "automationId", stoppedAutomations],
          ["proactive.run", "settingId", stoppedCheckIns],
        ] as const;
        for (const [kind, field, stopped] of dropped)
          if (stopped.length > 0) {
            const unfired = await tx
              .update(workItems)
              .set({ finishedAt: now })
              .where(
                and(
                  eq(workItems.kind, kind),
                  isNull(workItems.finishedAt),
                  inArray(
                    sql`${workItems.payload} ->> ${sql.raw(`'${field}'`)}`,
                    stopped.map(({ id }) => id),
                  ),
                ),
              )
              .returning({
                key: workItems.key,
                attempts: workItems.attempts,
                payload: workItems.payload,
              });
            if (kind !== "proactive.run")
              await recordUnfired(tx, unfired, kind, WORK_CUT_REASON);
          }
        if (stoppedGoals.length > 0)
          await tx
            .update(responsibilityRuns)
            .set({ status: "skipped", error: WORK_CUT_REASON, finishedAt: now })
            .where(
              and(
                eq(responsibilityRuns.status, "queued"),
                inArray(
                  responsibilityRuns.responsibilityId,
                  stoppedGoals.map(({ id }) => id),
                ),
              ),
            );
        // 停在等本人决定的不动，只记下断开过：之后要本人用原来的登录来决定，恢复或换绑了也一样。正在跑的也记，下面没能
        // 当场中止的，谁再来接着跑都会停下。
        await tx
          .update(groupTaskRuns)
          .set({ accountPausedAt: now })
          .where(
            and(
              eq(groupTaskRuns.tenantId, userId),
              inArray(groupTaskRuns.status, ["awaiting_action", "running"]),
              isNull(groupTaskRuns.accountPausedAt),
              unproven(groupTaskRuns),
            ),
          );
        const live = await tx
          .select({ id: groupTaskRuns.id })
          .from(groupTaskRuns)
          .where(
            and(
              eq(groupTaskRuns.tenantId, userId),
              eq(groupTaskRuns.status, "running"),
              unproven(groupTaskRuns),
            ),
          );
        return {
          routines: stoppedRoutines.length,
          automations: stoppedAutomations.length,
          goals: stoppedGoals.length,
          checkIns: stoppedCheckIns.length,
          heartbeats: stoppedHeartbeats.length,
          cards: stoppedCards.filter(({ status }) => status === "paused")
            .length,
          runs: live,
        };
      }),
    ),
  );
          .where(
            and(
              eq(routines.ownerUserId, userId),
              eq(routines.enabled, true),
              unproven(routines),
            ),
          )
          .returning({ id: routines.id });
        const stoppedAutomations = await tx
          .update(automations)
          .set({ enabled: false, accountPausedAt: now })
          .where(
            and(
              eq(automations.tenantId, userId),
              eq(automations.enabled, true),
              unproven(automations),
            ),
          )
          .returning({ id: automations.id });
        const activeGoals = and(
          eq(responsibilities.ownerUserId, userId),
          eq(responsibilities.status, "active"),
          unproven(responsibilities),
        );
        // 先按编号锁好，和外面来的一件事同一个先后（`ingestEvent`）。
        await tx
          .select({ id: responsibilities.id })
          .from(responsibilities)
          .where(activeGoals)
          .orderBy(responsibilities.id)
          .for("update");
        const stoppedGoals = await tx
          .update(responsibilities)
          .set({ status: "paused", accountPausedAt: now, updatedAt: now })
          .where(activeGoals)
          .returning({ id: responsibilities.id });
        const stoppedCheckIns = await tx
          .update(proactiveSettings)
          .set({ enabled: false, accountPausedAt: now, updatedAt: now })
          .where(
            and(
              eq(proactiveSettings.ownerUserId, userId),
              eq(proactiveSettings.enabled, true),
              unproven(proactiveSettings),
            ),
          )
          .returning({ id: proactiveSettings.id });
        // 心跳的设置在员工的配置里；排着的那一次醒来时看到关了，自己收掉。
        const heartbeat = sql`${agents.configuration} -> ${HEARTBEAT_KEY}::text`;
        const stoppedHeartbeats = await tx
          .update(agents)
          .set({
            configuration: sql`${agents.configuration} || jsonb_build_object(${HEARTBEAT_KEY}::text, (${heartbeat}) || jsonb_build_object('enabled', false, 'accountPausedAt', ${now.toISOString()}::text))`,
            updatedAt: now,
          })
          .where(
            and(
              ownedAgent(database, userId),
              sql`(${heartbeat}) ->> 'enabled' = 'true'`,
              stops(sql`(${heartbeat}) ->> 'signedInWith'`),
            ),
          )
          .returning({ id: agents.id });
        // 已经领走的也记：没做成、放回来就停着，不会又被领走。
        const stoppedCards = await tx
          .update(boardCards)
          .set({
            accountPausedAt: sql`coalesce(${boardCards.accountPausedAt}, ${now.toISOString()}::timestamptz)`,
            status: sql`case ${boardCards.status} when 'open' then 'paused' else ${boardCards.status} end`,
          })
          .where(
            and(
              eq(boardCards.ownerUserId, userId),
              // 退回旧程序期间放回来的是 `open`，还记着断开，也停回去。
              or(
                isNull(boardCards.accountPausedAt),
                eq(boardCards.status, "open"),
              ),
              unproven(boardCards),
            ),
          )
          .returning({ status: boardCards.status });
        // 员工给自己安排的跟进只跑一次，还没到点的作废，写明原因。
        await tx
          .update(workItems)
          .set({
            finishedAt: now,
            lastError: FOLLOW_UP_CUT_REASON,
            payload: sql`${workItems.payload} || ${{ outcome: { status: "skipped", at: now.toISOString(), detail: FOLLOW_UP_CUT_REASON } }}::jsonb`,
          })
          .where(
            and(
              eq(workItems.kind, "bot.wakeup"),
              isNull(workItems.finishedAt),
              isNull(workItems.claimedBy),
              sql`${workItems.payload} ->> 'ownerUserId' = ${userId}`,
              stops(sql`${workItems.payload} ->> 'signedInWith'`),
            ),
          );
        const dropped = [
          ["routine.fire", "routineId", stoppedRoutines],
          ["automation.fire", "automationId", stoppedAutomations],
          ["proactive.run", "settingId", stoppedCheckIns],
        ] as const;
        for (const [kind, field, stopped] of dropped)
          if (stopped.length > 0) {
            const unfired = await tx
              .update(workItems)
              .set({ finishedAt: now })
              .where(
                and(
                  eq(workItems.kind, kind),
                  isNull(workItems.finishedAt),
                  inArray(
                    sql`${workItems.payload} ->> ${sql.raw(`'${field}'`)}`,
                    stopped.map(({ id }) => id),
                  ),
                ),
              )
              .returning({
                key: workItems.key,
                attempts: workItems.attempts,
                payload: workItems.payload,
              });
            if (kind !== "proactive.run")
              await recordUnfired(tx, unfired, kind, WORK_CUT_REASON);
          }
        if (stoppedGoals.length > 0)
          await tx
            .update(responsibilityRuns)
            .set({ status: "skipped", error: WORK_CUT_REASON, finishedAt: now })
            .where(
              and(
                eq(responsibilityRuns.status, "queued"),
                inArray(
                  responsibilityRuns.responsibilityId,
                  stoppedGoals.map(({ id }) => id),
                ),
              ),
            );
        // 停在等本人决定的不动，只记下断开过：之后要本人用原来的登录来决定，恢复或换绑了也一样。正在跑的也记，下面没能
        // 当场中止的，谁再来接着跑都会停下。
        await tx
          .update(groupTaskRuns)
          .set({ accountPausedAt: now })
          .where(
            and(
              eq(groupTaskRuns.tenantId, userId),
              inArray(groupTaskRuns.status, ["awaiting_action", "running"]),
              isNull(groupTaskRuns.accountPausedAt),
              unproven(groupTaskRuns),
            ),
          );
        const live = await tx
          .select({ id: groupTaskRuns.id })
          .from(groupTaskRuns)
          .where(
            and(
              eq(groupTaskRuns.tenantId, userId),
              eq(groupTaskRuns.status, "running"),
              unproven(groupTaskRuns),
            ),
          );
        return {
          routines: stoppedRoutines.length,
          automations: stoppedAutomations.length,
          goals: stoppedGoals.length,
          checkIns: stoppedCheckIns.length,
          heartbeats: stoppedHeartbeats.length,
          cards: stoppedCards.filter(({ status }) => status === "paused")
            .length,
          runs: live,
        };
      }),
    ),
  );
  for (const { id } of runs)
    await deps
      .abortRun({ tenantId: userId, runId: id })
      .catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "account-run-not-stopped",
            runId: id,
            error: error instanceof Error ? error.name : "UnknownError",
          }),
        ),
      );
  return { ...paused, runs: runs.length };
}

/**
 * 开工前问的 {@link signInOfWork}。断开时服务刚好中断、没来得及暂停的，和断开撞在同一刻才建好的，这里补上：不然换绑或
 * 恢复以后，它们没经本人复核就又跑起来。
 */
export const createSignInOfWork =
  (deps: Parameters<typeof pauseAccountWork>[0]): SignInOfWork =>
  async (userId, work) => {
    const answer = await signInOfWork(deps.database, userId, work);
    if (answer.cut)
      await pauseAccountWork(deps, userId).catch((error: unknown) =>
        console.error(
          JSON.stringify({
            type: "account-work-not-paused",
            error: error instanceof Error ? error.name : "UnknownError",
          }),
        ),
      );
    return answer;
  };

/** 改了长期目标的触发条件，目标的来源跟着降。 */
export async function noteGoalEdit(
  database: Pick<Database, "update">,
  goalId: string,
  via: SignedInWith,
): Promise<void> {
  if (via === "own") return;
  await database
    .update(responsibilities)
    .set({ signedInWith: via })
    .where(
      and(
        eq(responsibilities.id, goalId),
        sql`coalesce(${responsibilities.signedInWith}, 'own') = 'own'`,
      ),
    );
}

/** 改了流程，跑它的自动任务的来源跟着降。 */
export async function noteFlowEdit(
  database: Pick<Database, "update">,
  tenantId: string,
  flowId: string,
  via: SignedInWith,
): Promise<void> {
  if (via === "own") return;
  await database
    .update(automations)
    .set({ signedInWith: via })
    .where(
      and(
        eq(automations.tenantId, tenantId),
        sql`${automations.target} ->> 'kind' = 'wakerflow'`,
        sql`${automations.target} ->> 'flowId' = ${flowId}`,
        sql`coalesce(${automations.signedInWith}, 'own') = 'own'`,
      ),
    );
}

/** 这个人名下的员工，发布给团队的也算：发布以后员工归团队，心跳仍是替他跑的。 */
export const ownedAgent = (database: Database, userId: string) =>
  or(
    eq(agents.tenantId, userId),
    and(
      eq(agents.tenantId, TEAM_TENANT),
      exists(
        database
          .select({ one: sql`1` })
          .from(agentProfiles)
          .where(
            and(
              eq(agentProfiles.agentId, agents.id),
              eq(agentProfiles.ownerUserId, userId),
            ),
          ),
      ),
    ),
  );

/** 没有原来的登录为证的。 */
export const notOwn = (table: { signedInWith: AnyColumn }) =>
  sql`${table.signedInWith} is distinct from 'own'`;

/** 会话开好以后记下是哪种登录开的。桌面端的会话跟着授权它的那次浏览器登录。 */
export async function markSession(
  database: Database,
  session: { id: string; userId: string },
  via: SignedInWith,
): Promise<void> {
  const stored =
    via === "unknown" && !(await linkOf(database, session.userId))
      ? "own"
      : via;
  await asPlatform(() =>
    database
      .update(sessions)
      .set({ signedInWith: stored })
      .where(eq(sessions.id, session.id)),
  );
}

/** 一次浏览器登录现在算哪种。 */
export async function sessionSignIn(
  database: Database,
  sessionId: string,
): Promise<SignedInWith> {
  const [row] = await asPlatform(() =>
    database
      .select({
        signedInWith: sessions.signedInWith,
        userId: sessions.userId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1),
  );
  if (!row) return "unknown";
  return readSession(
    row.signedInWith,
    (await linkOf(database, row.userId)) !== undefined,
  );
}

/** 手上还有会自己跑的活。这样的人没登录也要勤核对，不然账号停用后最长一小时才停。 */
export const hasLiveWork = (database: Database, userId: AnyColumn) =>
  or(
    ...(
      [
        [routines, routines.ownerUserId, eq(routines.enabled, true)],
        [automations, automations.tenantId, eq(automations.enabled, true)],
        [
          responsibilities,
          responsibilities.ownerUserId,
          eq(responsibilities.status, "active"),
        ],
        [
          proactiveSettings,
          proactiveSettings.ownerUserId,
          eq(proactiveSettings.enabled, true),
        ],
        [
          groupTaskRuns,
          groupTaskRuns.tenantId,
          eq(groupTaskRuns.status, "running"),
        ],
        [
          agents,
          agents.tenantId,
          sql`${agents.configuration} -> ${HEARTBEAT_KEY}::text ->> 'enabled' = 'true'`,
        ],
        // 发布给团队的员工归团队，心跳仍替发布的人跑。
        [
          agentProfiles,
          agentProfiles.ownerUserId,
          exists(
            database
              .select({ one: sql`1` })
              .from(agents)
              .where(
                and(
                  eq(agents.id, agentProfiles.agentId),
                  eq(agents.tenantId, TEAM_TENANT),
                  sql`${agents.configuration} -> ${HEARTBEAT_KEY}::text ->> 'enabled' = 'true'`,
                ),
              ),
          ),
        ],
        // 员工给自己安排的跟进。
        [
          workItems,
          workItems.tenantId,
          and(eq(workItems.kind, "bot.wakeup"), isNull(workItems.finishedAt)),
        ],
        // 在跟的活到点会催员工接着做。
        [
          tasks,
          tasks.tenantId,
          and(eq(tasks.tracked, true), eq(tasks.status, "running")),
        ],
      ] as const
    ).map(([table, owner, live]) =>
      exists(
        database
          .select({ one: sql`1` })
          .from(table)
          .where(and(eq(owner, userId), live)),
      ),
    ),
  );
