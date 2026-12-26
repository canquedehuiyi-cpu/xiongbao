import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, lte, ne } from "drizzle-orm";
import { COMMIT_PATTERN } from "../../../shared/projects";
import type { Database } from "../db/client";
import { isDeadlock } from "../db/deadlock";
import { knowledgeNotebooks, projectWikiJobs } from "../db/schema";
import { inActorTenant, KnowledgeNotFoundError } from "../knowledge/store";
import type { Project, SyncChange } from "../projects/store";
import { currentSignIn } from "../tenant/sign-in-frame";
import { AccountCutError, refusedAtCut } from "../xiongbao-account/sign-in";
import { reportedChangedPaths } from "./sanitize";
import type { ProjectWikiStore } from "./store";

/**
 * 生成和更新项目说明书的任务表（规格 §5.3）：排队、领取、放回队里。这里只管行，不跑；跑的是 Task 5 的
 * `kick`。
 *
 * 一本书同时最多一个排队（`queued`）、一个在跑（`running`），由两个部分唯一索引保证。规则：
 *  - `enqueue`：这本已有排队的就并进去（变动文件取并集，任一为 null 则 null；起点留早的，终点取新的；
 *    有 `generate` 就是 `generate`；员工取后来的；计划和进度留早的）。
 *  - 任务在两轮之间一直是 `running`，下一轮直接接着跑，不再 `claim`。`claim` 只用来开始一个排队的，
 *    或者收回一个租约过期（`updated_at` 早于 `leaseMs`）的在跑任务。同一本还有别的在跑且没过期，答
 *    null；别的那个过期了，就把它并进要开始的这个（它的计划和进度留下），自己标 `incomplete`。
 *  - `park`：在跑的放回队里（例如设备离线）。这本已有排队的，就把在跑的并进那个排队的（同上规则），
 *    在跑的那行标 `incomplete`。答现在排着的那个。
 *
 * 每个方法第一个参数是项目主人，在他自己的帧里跑（`inActorTenant`），行安全只让本人读写。
 */

export type PlannedPage = {
  key: string;
  title: string;
  cites: string[];
  importance: number;
  written: boolean;
  sourceId: string | null;
  /** 上次写这页时的修订号，写页时当 `expectRevision` 用；没写过为 null。 */
  revision: number | null;
  unread: string[];
};

export type ProjectWikiPlan = { pages: PlannedPage[] };

export type ProjectWikiJobKind = "generate" | "update";
export type ProjectWikiJobStatus =
  | "queued"
  | "running"
  | "done"
  | "incomplete"
  | "failed";

export type ProjectWikiJob = {
  id: string;
  notebookId: string;
  projectId: string;
  agentId: string;
  kind: ProjectWikiJobKind;
  fromCommit: string | null;
  toCommit: string | null;
  /** 这次变动的文件；null 表示算不出，整本重看。 */
  changedPaths: string[] | null;
  status: ProjectWikiJobStatus;
  round: number;
  plan: ProjectWikiPlan | null;
  filesRead: number;
  tokens: number;
  waitingForDevice: boolean;
  note: string | null;
  updatedAt: string;
};

export type EnqueueInput = Pick<
  ProjectWikiJob,
  | "notebookId"
  | "projectId"
  | "agentId"
  | "kind"
  | "fromCommit"
  | "toCommit"
  | "changedPaths"
> & {
  /** 接着上一次没写完的规划写（只有已写的页标了 `written`）。并进排着的任务时，那一个的规划优先。 */
  plan?: ProjectWikiPlan | null;
};

/** 一轮跑完记下的进度。 */
export type ProjectWikiProgress = Partial<
  Pick<
    ProjectWikiJob,
    "round" | "plan" | "filesRead" | "tokens" | "waitingForDevice" | "note"
  >
>;

/** `update` 能改的：进度，和结束时的状态（排队、开始走 `enqueue`、`claim`、`park`）。 */
export type ProjectWikiJobPatch = ProjectWikiProgress & {
  status?: "done" | "incomplete" | "failed";
};

export type ProjectWikiJobStore = {
  enqueue: (personId: string, input: EnqueueInput) => Promise<ProjectWikiJob>;
  /** 一条任务，不论状态；不是本人的或没有答 null。 */
  get: (personId: string, jobId: string) => Promise<ProjectWikiJob | null>;
  /** 这本排着或在跑的任务；两个都有时答在跑的。 */
  active: (
    personId: string,
    notebookId: string,
  ) => Promise<ProjectWikiJob | null>;
  /** 这本最近建的一条任务，不论状态。 */
  latest: (
    personId: string,
    notebookId: string,
  ) => Promise<ProjectWikiJob | null>;
  /** 这本书在这个任务之前建的最近一条任务，不论状态；没有答 null。 */
  previous: (personId: string, jobId: string) => Promise<ProjectWikiJob | null>;
  /** 开始一个排队的，或收回一个租约过期的在跑任务；领不到答 null。 */
  claim: (
    personId: string,
    jobId: string,
    leaseMs: number,
  ) => Promise<ProjectWikiJob | null>;
  /** 这些项目排着的任务。 */
  queuedFor: (
    personId: string,
    projectIds: string[],
  ) => Promise<ProjectWikiJob[]>;
  /** 这些项目在跑、但租约已经过期（跑它的那条链没了）的任务。 */
  lapsedFor: (
    personId: string,
    projectIds: string[],
    leaseMs: number,
  ) => Promise<ProjectWikiJob[]>;
  /**
   * 记下在跑任务的进度或结束状态，顺带续上租约。任务已经不在跑（被并进别的任务、被收回后结束）就什么
   * 都不改，答 null：跑它的那条链该停下了。
   */
  update: (
    personId: string,
    jobId: string,
    patch: ProjectWikiJobPatch,
  ) => Promise<ProjectWikiJob | null>;
  /** 在跑的放回队里；这本已有排队的就并进去。答现在排着的那个。 */
  park: (
    personId: string,
    jobId: string,
    patch: ProjectWikiProgress,
  ) => Promise<ProjectWikiJob>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 并进下一次更新的那个任务的说明：不是停下的原因，不给人看。 */
export const MERGED_NOTE = "已并入下一次更新。";
const ONE_QUEUED = "project_wiki_jobs_one_queued";
const ONE_RUNNING = "project_wiki_jobs_one_running";
/** 撞上并发的排队或开始时重试几次。 */
const ATTEMPTS = 3;

type Row = typeof projectWikiJobs.$inferSelect;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

const commitOrNull = (value: unknown) =>
  typeof value === "string" && COMMIT_PATTERN.test(value) ? value : null;

const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

/** 存的计划按计划的样子读；不是这个样子当没有。 */
function parsePlan(value: unknown): ProjectWikiPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const pages = (value as { pages?: unknown }).pages;
  if (!Array.isArray(pages)) return null;
  const kept: PlannedPage[] = [];
  for (const page of pages) {
    if (!page || typeof page !== "object") continue;
    const p = page as Record<string, unknown>;
    if (typeof p.key !== "string" || typeof p.title !== "string") continue;
    kept.push({
      key: p.key,
      title: p.title,
      cites: strings(p.cites),
      importance: typeof p.importance === "number" ? p.importance : 3,
      written: p.written === true,
      sourceId: typeof p.sourceId === "string" ? p.sourceId : null,
      revision:
        typeof p.revision === "number" && Number.isSafeInteger(p.revision)
          ? p.revision
          : null,
      unread: strings(p.unread),
    });
  }
  return { pages: kept };
}

function jobOf(row: Row): ProjectWikiJob {
  return {
    id: row.id,
    notebookId: row.notebookId,
    projectId: row.projectId,
    agentId: row.agentId,
    kind: row.kind === "generate" ? "generate" : "update",
    fromCommit: commitOrNull(row.fromCommit),
    toCommit: commitOrNull(row.toCommit),
    changedPaths: reportedChangedPaths(row.changedPaths),
    status: row.status as ProjectWikiJobStatus,
    round: row.round,
    plan: parsePlan(row.plan),
    filesRead: row.filesRead,
    tokens: row.tokens,
    waitingForDevice: row.waitingForDevice,
    note: row.note,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** 变动文件的并集：任一为 null（算不出）就是 null；并完超过上限也当算不出。 */
function unitedPaths(a: string[] | null, b: string[] | null): string[] | null {
  if (a === null || b === null) return null;
  return reportedChangedPaths([...new Set([...a, ...b])]);
}

/**
 * 早的任务并进晚的之后，晚的那行该有的字段：起点和计划、进度留早的，终点和员工取晚的，变动文件取并集，
 * 有 `generate` 就是 `generate`。
 */
function merged(
  earlier: ProjectWikiJob,
  later: Pick<
    ProjectWikiJob,
    "agentId" | "kind" | "toCommit" | "changedPaths"
  > & { plan?: ProjectWikiPlan | null },
) {
  return {
    agentId: later.agentId,
    kind:
      earlier.kind === "generate" || later.kind === "generate"
        ? ("generate" as const)
        : ("update" as const),
    fromCommit: earlier.fromCommit,
    toCommit: later.toCommit ?? earlier.toCommit,
    changedPaths: unitedPaths(earlier.changedPaths, later.changedPaths),
    plan: earlier.plan ?? later.plan ?? null,
    round: earlier.round,
    filesRead: earlier.filesRead,
    tokens: earlier.tokens,
  };
}

/** 数据库拒绝时违反的约束名（Drizzle 把它包在 `cause` 里）。 */
function constraintOf(error: unknown): string | undefined {
  const cause = (error as { cause?: { constraint?: unknown } } | null)?.cause;
  return typeof cause?.constraint === "string" ? cause.constraint : undefined;
}

/** 进度补丁里认得的字段，类型不对的丢掉。 */
function progressOf(patch: ProjectWikiProgress) {
  const set: Partial<Row> = {};
  if (patch.round !== undefined) set.round = count(patch.round);
  if (patch.plan !== undefined) set.plan = parsePlan(patch.plan);
  if (patch.filesRead !== undefined) set.filesRead = count(patch.filesRead);
  if (patch.tokens !== undefined) set.tokens = count(patch.tokens);
  if (patch.waitingForDevice !== undefined)
    set.waitingForDevice = patch.waitingForDevice === true;
  if (patch.note !== undefined)
    set.note = typeof patch.note === "string" ? patch.note : null;
  return set;
}

export function createProjectWikiJobStore(
  database: Database,
): ProjectWikiJobStore {
  const mine = (personId: string) =>
    and(
      eq(projectWikiJobs.tenantId, personId),
      eq(projectWikiJobs.ownerUserId, personId),
    );

  async function jobIn(tx: Tx, personId: string, jobId: string) {
    if (!UUID.test(jobId)) return null;
    const [row] = await tx
      .select()
      .from(projectWikiJobs)
      .where(and(mine(personId), eq(projectWikiJobs.id, jobId)))
      .for("update")
      .limit(1);
    return row ? jobOf(row) : null;
  }

  /**
   * 要动这本书排着的和在跑的两条：照编号的先后一起锁，断开熊宝账号的那笔事务也是（`account-cut.ts`）。各锁各的先后，
   * 两笔就会互相等住。
   */
  async function lockLive(tx: Tx, personId: string, jobId: string) {
    if (!UUID.test(jobId)) return;
    const [job] = await tx
      .select({ notebookId: projectWikiJobs.notebookId })
      .from(projectWikiJobs)
      .where(and(mine(personId), eq(projectWikiJobs.id, jobId)));
    if (!job) return;
    await tx
      .select({ id: projectWikiJobs.id })
      .from(projectWikiJobs)
      .where(
        and(
          mine(personId),
          eq(projectWikiJobs.notebookId, job.notebookId),
          inArray(projectWikiJobs.status, ["queued", "running"]),
        ),
      )
      .orderBy(projectWikiJobs.id)
      .for("update");
  }

  async function withStatus(
    tx: Tx,
    personId: string,
    notebookId: string,
    status: "queued" | "running",
    except?: string,
  ) {
    const [row] = await tx
      .select()
      .from(projectWikiJobs)
      .where(
        and(
          mine(personId),
          eq(projectWikiJobs.notebookId, notebookId),
          eq(projectWikiJobs.status, status),
          ...(except ? [ne(projectWikiJobs.id, except)] : []),
        ),
      )
      .for("update")
      .limit(1);
    return row ? jobOf(row) : null;
  }

  async function write(
    tx: Tx,
    personId: string,
    jobId: string,
    set: Partial<Row>,
  ) {
    const [row] = await tx
      .update(projectWikiJobs)
      .set({ ...set, updatedAt: new Date() })
      .where(and(mine(personId), eq(projectWikiJobs.id, jobId)))
      .returning();
    if (!row) throw new KnowledgeNotFoundError("找不到这个任务。");
    return jobOf(row);
  }

  /** `earlier` 并进 `into`（排着的那行），`earlier` 那行标 incomplete。 */
  async function fold(
    tx: Tx,
    personId: string,
    earlier: ProjectWikiJob,
    into: ProjectWikiJob,
    extra: Partial<Row> = {},
  ) {
    await write(tx, personId, earlier.id, {
      status: "incomplete",
      note: MERGED_NOTE,
      waitingForDevice: false,
    });
    return write(tx, personId, into.id, {
      ...merged(earlier, into),
      ...extra,
    });
  }

  /**
   * 在一个事务里做 `work`；撞上并发的另一个排队或开始（部分唯一索引，或者锁互相等住）就重来，重来时会看到对方那行。
   */
  async function atomically<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await database.transaction(work);
      } catch (error) {
        const constraint = constraintOf(error);
        if (
          attempt >= ATTEMPTS ||
          (constraint !== ONE_QUEUED &&
            constraint !== ONE_RUNNING &&
            !isDeadlock(error))
        )
          throw error;
      }
    }
  }

  /** 书是本人的、没删，且正是这个项目的说明书（外键检查不看行安全，所以先自己问一遍）。 */
  async function assertBookOfProject(
    tx: Tx,
    personId: string,
    notebookId: string,
    projectId: string,
  ) {
    const [row] =
      UUID.test(notebookId) && UUID.test(projectId)
        ? await tx
            .select({ id: knowledgeNotebooks.id })
            .from(knowledgeNotebooks)
            .where(
              and(
                eq(knowledgeNotebooks.id, notebookId),
                eq(knowledgeNotebooks.tenantId, personId),
                eq(knowledgeNotebooks.ownerUserId, personId),
                eq(knowledgeNotebooks.projectId, projectId),
                isNull(knowledgeNotebooks.deletedAt),
              ),
            )
            .limit(1)
        : [];
    if (!row) throw new KnowledgeNotFoundError("找不到这本说明书。");
  }

  async function newest(
    personId: string,
    notebookId: string,
    statuses?: Array<"queued" | "running">,
  ) {
    if (!UUID.test(notebookId)) return null;
    const rows = await database
      .select()
      .from(projectWikiJobs)
      .where(
        and(
          mine(personId),
          eq(projectWikiJobs.notebookId, notebookId),
          ...(statuses ? [inArray(projectWikiJobs.status, statuses)] : []),
        ),
      )
      .orderBy(desc(projectWikiJobs.createdAt), desc(projectWikiJobs.updatedAt))
      .limit(2);
    return rows.map(jobOf);
  }

  return {
    enqueue: async (personId, input) => {
      // 要在开事务之前问。
      const via = await currentSignIn(personId);
      return inActorTenant(personId, () =>
        atomically(async (tx) => {
          // 点它的那次登录刚刚随熊宝账号断开了：断开已经把排着的收走，这里不能再排一个进去。
          if (await refusedAtCut(tx, personId, via))
            throw new AccountCutError();
          await assertBookOfProject(
            tx,
            personId,
            input.notebookId,
            input.projectId,
          );
          const wanted = {
            agentId: input.agentId,
            kind:
              input.kind === "generate"
                ? ("generate" as const)
                : ("update" as const),
            fromCommit: commitOrNull(input.fromCommit),
            toCommit: commitOrNull(input.toCommit),
            changedPaths: reportedChangedPaths(input.changedPaths),
            plan: input.plan ? parsePlan(input.plan) : null,
          };
          const queued = await withStatus(
            tx,
            personId,
            input.notebookId,
            "queued",
          );
          if (queued)
            return write(tx, personId, queued.id, merged(queued, wanted));
          const now = new Date();
          const [row] = await tx
            .insert(projectWikiJobs)
            .values({
              id: randomUUID(),
              tenantId: personId,
              ownerUserId: personId,
              notebookId: input.notebookId,
              projectId: input.projectId,
              ...wanted,
              status: "queued",
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          if (!row) throw new Error("A queued job wrote nothing.");
          return jobOf(row);
        }),
      );
    },

    active: (personId, notebookId) =>
      inActorTenant(personId, async () => {
        const rows =
          (await newest(personId, notebookId, ["queued", "running"])) ?? [];
        return rows.find((job) => job.status === "running") ?? rows[0] ?? null;
      }),

    latest: (personId, notebookId) =>
      inActorTenant(
        personId,
        async () => (await newest(personId, notebookId))?.[0] ?? null,
      ),

    previous: (personId, jobId) =>
      inActorTenant(personId, async () => {
        if (!UUID.test(jobId)) return null;
        const [job] = await database
          .select({
            notebookId: projectWikiJobs.notebookId,
            createdAt: projectWikiJobs.createdAt,
          })
          .from(projectWikiJobs)
          .where(and(mine(personId), eq(projectWikiJobs.id, jobId)))
          .limit(1);
        if (!job) return null;
        const [row] = await database
          .select()
          .from(projectWikiJobs)
          .where(
            and(
              mine(personId),
              eq(projectWikiJobs.notebookId, job.notebookId),
              ne(projectWikiJobs.id, jobId),
              lte(projectWikiJobs.createdAt, job.createdAt),
            ),
          )
          .orderBy(
            desc(projectWikiJobs.createdAt),
            desc(projectWikiJobs.updatedAt),
          )
          .limit(1);
        return row ? jobOf(row) : null;
      }),

    claim: (personId, jobId, leaseMs) =>
      inActorTenant(personId, () =>
        atomically(async (tx) => {
          await lockLive(tx, personId, jobId);
          const job = await jobIn(tx, personId, jobId);
          if (!job) return null;
          const expired = (at: string) =>
            Date.parse(at) < Date.now() - Math.max(0, leaseMs);
          if (job.status === "running")
            return expired(job.updatedAt)
              ? write(tx, personId, job.id, {})
              : null;
          if (job.status !== "queued") return null;
          const other = await withStatus(
            tx,
            personId,
            job.notebookId,
            "running",
            job.id,
          );
          if (other && !expired(other.updatedAt)) return null;
          // The other one was abandoned: its plan and progress carry on in this one.
          if (other)
            return fold(tx, personId, other, job, { status: "running" });
          return write(tx, personId, job.id, { status: "running" });
        }),
      ),

    get: (personId, jobId) =>
      inActorTenant(personId, async () => {
        if (!UUID.test(jobId)) return null;
        const [row] = await database
          .select()
          .from(projectWikiJobs)
          .where(and(mine(personId), eq(projectWikiJobs.id, jobId)))
          .limit(1);
        return row ? jobOf(row) : null;
      }),

    lapsedFor: (personId, projectIds, leaseMs) =>
      inActorTenant(personId, async () => {
        const ids = projectIds.filter((id) => UUID.test(id));
        if (ids.length === 0) return [];
        const rows = await database
          .select()
          .from(projectWikiJobs)
          .where(
            and(
              mine(personId),
              eq(projectWikiJobs.status, "running"),
              inArray(projectWikiJobs.projectId, ids),
              lt(
                projectWikiJobs.updatedAt,
                new Date(Date.now() - Math.max(0, leaseMs)),
              ),
            ),
          )
          .orderBy(projectWikiJobs.createdAt);
        return rows.map(jobOf);
      }),

    queuedFor: (personId, projectIds) =>
      inActorTenant(personId, async () => {
        const ids = projectIds.filter((id) => UUID.test(id));
        if (ids.length === 0) return [];
        const rows = await database
          .select()
          .from(projectWikiJobs)
          .where(
            and(
              mine(personId),
              eq(projectWikiJobs.status, "queued"),
              inArray(projectWikiJobs.projectId, ids),
            ),
          )
          .orderBy(projectWikiJobs.createdAt);
        return rows.map(jobOf);
      }),

    update: (personId, jobId, patch) =>
      inActorTenant(personId, () =>
        database.transaction(async (tx) => {
          const set = progressOf(patch);
          if (patch.status !== undefined) {
            if (
              patch.status !== "done" &&
              patch.status !== "incomplete" &&
              patch.status !== "failed"
            )
              throw new Error(`A job is not moved to ${patch.status} here.`);
            set.status = patch.status;
          }
          const job = await jobIn(tx, personId, jobId);
          if (!job) throw new KnowledgeNotFoundError("找不到这个任务。");
          // Folded into another job, or finished: whoever still runs it stops.
          if (job.status !== "running") return null;
          return write(tx, personId, jobId, set);
        }),
      ),

    park: (personId, jobId, patch) =>
      inActorTenant(personId, () =>
        atomically(async (tx) => {
          await lockLive(tx, personId, jobId);
          const job = await jobIn(tx, personId, jobId);
          if (!job) throw new KnowledgeNotFoundError("找不到这个任务。");
          if (job.status !== "running")
            throw new Error("Only a running job is parked.");
          const progress = progressOf(patch);
          const queued = await withStatus(
            tx,
            personId,
            job.notebookId,
            "queued",
          );
          if (!queued)
            return write(tx, personId, job.id, {
              ...progress,
              status: "queued",
            });
          const current = await write(tx, personId, job.id, progress);
          return fold(tx, personId, current, queued, {
            waitingForDevice: current.waitingForDevice,
            ...(progress.note !== undefined ? { note: progress.note } : {}),
          });
        }),
      ),
  };
}

/**
 * 同步之后（`ProjectRouteHooks.onSynced`）：项目有说明书、书有过任务，就给这本排一次 `update`，员工
 * 取这本最近一条任务的。没有说明书，或书还没跑过（人还没点过「生成」），不排；什么都没变也不排。
 * 只排队，不跑；答排着的那条（没排答 null），由调用处决定要不要开始跑。
 */
export function queueUpdateOnSync(
  wiki: Pick<ProjectWikiStore, "notebookFor">,
  jobs: Pick<ProjectWikiJobStore, "latest" | "enqueue">,
) {
  return async (
    personId: string,
    project: Project,
    change: SyncChange,
  ): Promise<ProjectWikiJob | null> => {
    if (change.changedPaths !== null && change.changedPaths.length === 0)
      return null;
    const book = await wiki.notebookFor(personId, project.id);
    if (!book) return null;
    const last = await jobs.latest(personId, book.id);
    if (!last) return null;
    return jobs.enqueue(personId, {
      notebookId: book.id,
      projectId: project.id,
      agentId: last.agentId,
      kind: "update",
      fromCommit: change.fromCommit,
      toCommit: change.toCommit,
      changedPaths: change.changedPaths,
    });
  };
}
