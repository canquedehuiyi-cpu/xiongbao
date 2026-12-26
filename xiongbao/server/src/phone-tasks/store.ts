import { createHash, randomUUID } from "node:crypto";
import {
  and,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  not,
  or,
  sql,
} from "drizzle-orm";
import type { Database } from "../db/client";
import {
  type PhoneTaskKind,
  type PhoneTaskSource,
  phoneTasks,
  threads,
  usageCounters,
} from "../db/schema";
import {
  billingPeriod,
  QuotaExceeded,
  type QuotaService,
  type QuotaTransaction,
} from "../quota/limits";
import { accessNotRevoked } from "../tenant/access";
import { asPlatform, runAsTenant } from "../tenant/context";
import type { PhoneTasksConfig } from "../xiongbao-account/config";
import { phoneTaskThread } from "./turn-scope";

/** 一件任务最多开工几次：第二次只在服务重启打断第一次时用。 */
export const PHONE_TASK_RUNS = 2;
export type PhoneTask = typeof phoneTasks.$inferSelect;
export type PhoneTaskRefusal =
  | "request_conflict"
  | "too_many_active"
  | "daily_limit"
  | "monthly_limit";

export class PhoneTaskRefusedError extends Error {
  override name = "PhoneTaskRefusedError";
  constructor(readonly code: PhoneTaskRefusal) {
    super(code);
  }
}

const DAY_MS = 24 * 60 * 60_000;
/** 每天的次数按北京时间零点重算。 */
const CHINA_OFFSET_MS = 8 * 60 * 60_000;
export function dayStart(at: Date): Date {
  const local = at.getTime() + CHINA_OFFSET_MS;
  return new Date(local - (local % DAY_MS) - CHINA_OFFSET_MS);
}

const ACTIVE = ["queued", "running"] as const;

/** 占今天次数的：账号停用时还没开工就作废的不算，重新派才不会又占一次。 */
const countsSince = (from: Date) =>
  and(
    gte(phoneTasks.createdAt, from),
    sql`(${phoneTasks.errorCode} is distinct from 'account_disabled' or ${phoneTasks.startedAt} is not null)`,
  );

/** 退回一次当月的次数，记在建任务的那个月上。 */
const uncount = (tx: QuotaTransaction, ownerId: string, countedAt: Date) =>
  tx
    .update(usageCounters)
    .set({
      value: sql`greatest(${usageCounters.value} - 1, 0)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(usageCounters.tenantId, ownerId),
        eq(usageCounters.metric, "tasks"),
        eq(usageCounters.period, billingPeriod(countedAt)),
      ),
    );

export type PhoneTaskStore = ReturnType<typeof createPhoneTaskStore>;

/** 手机任务的数据。除了巡查那几个跨人的查询，每条都在主人自己的帧里读写。 */
export function createPhoneTaskStore(deps: {
  database: Database;
  quota: QuotaService;
  config: Pick<PhoneTasksConfig, "perDay" | "maxActive" | "retentionDays">;
  now?: () => Date;
}) {
  const { database, quota, config } = deps;
  const now = () => deps.now?.() ?? new Date();
  const dailyLimit = (planId: string) =>
    config.perDay.get(planId) ?? config.perDay.get("default") ?? 0;

  const mine = (ownerId: string, id: string) =>
    and(eq(phoneTasks.id, id), eq(phoneTasks.ownerUserId, ownerId));

  async function byRequest(ownerId: string, requestId: string) {
    return runAsTenant(ownerId, async () => {
      const [task] = await database
        .select()
        .from(phoneTasks)
        .where(
          and(
            eq(phoneTasks.ownerUserId, ownerId),
            eq(phoneTasks.requestId, requestId),
          ),
        )
        .limit(1);
      return task;
    });
  }

  async function get(ownerId: string, id: string) {
    return runAsTenant(ownerId, async () => {
      const [task] = await database
        .select()
        .from(phoneTasks)
        .where(and(mine(ownerId, id), isNull(phoneTasks.purgedAt)))
        .limit(1);
      return task;
    });
  }

  /** 清空内容和对话，留一行空壳。只清已经结束的。 */
  async function purge(ownerId: string, id: string): Promise<void> {
    await runAsTenant(ownerId, () =>
      database.transaction(async (transaction) => {
        const [gone] = await transaction
          .update(phoneTasks)
          .set({
            request: "",
            title: null,
            result: null,
            sources: [],
            purgedAt: now(),
            updatedAt: now(),
          })
          .where(
            and(
              mine(ownerId, id),
              sql`${phoneTasks.status} not in ('queued', 'running')`,
            ),
          )
          .returning({ id: phoneTasks.id });
        if (!gone) return;
        await transaction.delete(threads).where(
          inArray(
            threads.id,
            Array.from({ length: PHONE_TASK_RUNS }, (_, index) =>
              phoneTaskThread(id, index + 1),
            ),
          ),
        );
      }),
    );
  }

  return {
    get,
    purge,

    async list(ownerId: string, limit: number): Promise<PhoneTask[]> {
      return runAsTenant(ownerId, async () =>
        database
          .select()
          .from(phoneTasks)
          .where(
            and(
              eq(phoneTasks.ownerUserId, ownerId),
              isNull(phoneTasks.purgedAt),
            ),
          )
          .orderBy(desc(phoneTasks.createdAt))
          .limit(limit),
      );
    },

    /**
     * 建一件任务。同一个 `requestId`、同样的内容答原来那件（`reused`），内容不同就拒绝。次数在同一笔事务里、
     * 在这个人的额度锁下面检查和记上，同时来几个也不会超。
     */
    async create(
      ownerId: string,
      input: { requestId: string; kind: PhoneTaskKind; request: string },
    ): Promise<{ task: PhoneTask; reused: boolean }> {
      const inputHash = createHash("sha256")
        .update(JSON.stringify([input.kind, input.request]))
        .digest("hex");
      const reuse = (task: PhoneTask) => {
        if (task.inputHash !== inputHash)
          throw new PhoneTaskRefusedError("request_conflict");
        return { task, reused: true };
      };
      const before = await byRequest(ownerId, input.requestId);
      if (before) return reuse(before);
      const plan = await quota.planFor(ownerId);
      try {
        return await runAsTenant(ownerId, () =>
          database.transaction(async (transaction) => {
            await quota.assertCapacityWithin(
              transaction,
              ownerId,
              "tasksPerMonth",
            );
            const [raced] = await transaction
              .select()
              .from(phoneTasks)
              .where(
                and(
                  eq(phoneTasks.ownerUserId, ownerId),
                  eq(phoneTasks.requestId, input.requestId),
                ),
              )
              .limit(1);
            if (raced) return reuse(raced);
            const [used] = await transaction
              .select({
                today: sql<number>`count(*) filter (where ${countsSince(dayStart(now()))})::int`,
                active: sql<number>`count(*) filter (where ${inArray(phoneTasks.status, [...ACTIVE])})::int`,
              })
              .from(phoneTasks)
              .where(eq(phoneTasks.ownerUserId, ownerId));
            if ((used?.active ?? 0) >= config.maxActive)
              throw new PhoneTaskRefusedError("too_many_active");
            if ((used?.today ?? 0) >= dailyLimit(plan.id))
              throw new PhoneTaskRefusedError("daily_limit");
            const [task] = await transaction
              .insert(phoneTasks)
              .values({
                id: randomUUID(),
                ownerUserId: ownerId,
                ...input,
                inputHash,
                createdAt: now(),
                updatedAt: now(),
              })
              .returning();
            if (!task) throw new Error("phone task was not written");
            await quota.recordTaskWithin(transaction, ownerId);
            return { task, reused: false };
          }),
        );
      } catch (error) {
        if (!(error instanceof QuotaExceeded)) throw error;
        // 同一请求的另一次重试刚好用掉最后一次：那就答它建的那件。
        const raced = await byRequest(ownerId, input.requestId);
        if (raced) return reuse(raced);
        throw new PhoneTaskRefusedError("monthly_limit");
      }
    },

    /** 今天和这个月各用了几次、还剩几次。 */
    async usage(ownerId: string) {
      const plan = await quota.planFor(ownerId);
      const month = await quota.usageFor(ownerId);
      const from = dayStart(now());
      const [today] = await runAsTenant(ownerId, async () =>
        database
          .select({ used: count() })
          .from(phoneTasks)
          .where(and(eq(phoneTasks.ownerUserId, ownerId), countsSince(from))),
      );
      return {
        plan: plan.id,
        today: {
          used: today?.used ?? 0,
          limit: dailyLimit(plan.id),
          resetsAt: new Date(from.getTime() + DAY_MS),
        },
        month: { used: month.tasks, limit: plan.limits.tasksPerMonth },
      };
    },

    /** 开工：排着的，或上次被打断的。已取消、已结束的答 undefined。 */
    async start(ownerId: string, id: string): Promise<PhoneTask | undefined> {
      return runAsTenant(ownerId, async () => {
        const [task] = await database
          .update(phoneTasks)
          .set({ status: "running", startedAt: now(), updatedAt: now() })
          .where(
            and(mine(ownerId, id), inArray(phoneTasks.status, [...ACTIVE])),
          )
          .returning();
        return task;
      });
    },

    /** 报个活：巡查靠它分清在跑的和被打断的。答还在跑不在跑（可能已被取消）。 */
    async beat(ownerId: string, id: string): Promise<boolean> {
      return runAsTenant(ownerId, async () => {
        const rows = await database
          .update(phoneTasks)
          .set({ updatedAt: now() })
          .where(and(mine(ownerId, id), eq(phoneTasks.status, "running")))
          .returning({ id: phoneTasks.id });
        return rows.length > 0;
      });
    },

    /** 记下结局；已经取消的不改。 */
    async finish(
      ownerId: string,
      id: string,
      outcome:
        | {
            status: "succeeded";
            title: string;
            result: string;
            sources: PhoneTaskSource[];
          }
        | { status: "failed"; errorCode: string },
    ): Promise<boolean> {
      return runAsTenant(ownerId, async () => {
        const rows = await database
          .update(phoneTasks)
          .set({ ...outcome, finishedAt: now(), updatedAt: now() })
          .where(
            and(mine(ownerId, id), inArray(phoneTasks.status, [...ACTIVE])),
          )
          .returning({ id: phoneTasks.id });
        return rows.length > 0;
      });
    },

    /**
     * 停下没结束的，答停了哪几件。`id` 是本人取消的那一件；不传就是人进不来了，他的全部停下：整个人停用的算作废，
     * 写明原因，还没开工的退回次数；只断开了熊宝登录、人还在的，照常算取消。
     *
     * 作废的和恢复时收的一样（`tenant/void-waiting.ts`）：谁先收到谁退，只退一次。
     */
    async cancel(ownerId: string, id?: string): Promise<string[]> {
      return runAsTenant(ownerId, () =>
        database.transaction(async (transaction) => {
          const open = and(
            eq(phoneTasks.ownerUserId, ownerId),
            id === undefined ? undefined : eq(phoneTasks.id, id),
            inArray(phoneTasks.status, [...ACTIVE]),
          );
          const over = { finishedAt: now(), updatedAt: now() };
          const voided =
            id === undefined
              ? await transaction
                  .update(phoneTasks)
                  .set({
                    ...over,
                    status: "failed",
                    errorCode: "account_disabled",
                  })
                  .where(
                    and(open, not(accessNotRevoked(phoneTasks.ownerUserId))),
                  )
                  .returning({
                    id: phoneTasks.id,
                    startedAt: phoneTasks.startedAt,
                    createdAt: phoneTasks.createdAt,
                  })
              : [];
          for (const { startedAt, createdAt } of voided)
            if (!startedAt) await uncount(transaction, ownerId, createdAt);
          const cancelled = await transaction
            .update(phoneTasks)
            .set({ ...over, status: "cancelled" })
            .where(
              and(
                open,
                // 停着的人名下，这中间才建好的一件不算取消：领到它的，或恢复时，按作废收，退回次数。
                id === undefined
                  ? accessNotRevoked(phoneTasks.ownerUserId)
                  : undefined,
              ),
            )
            .returning({ id: phoneTasks.id });
          return [...voided, ...cancelled].map((row) => row.id);
        }),
      );
    },

    /** 没结束、又有 `quietMs` 没动静的，跨所有人。 */
    async quiet(quietMs: number) {
      return asPlatform(async () =>
        database
          .select({
            id: phoneTasks.id,
            ownerId: phoneTasks.ownerUserId,
            updatedAt: phoneTasks.updatedAt,
          })
          .from(phoneTasks)
          .where(
            and(
              or(
                eq(phoneTasks.status, "queued"),
                eq(phoneTasks.status, "running"),
              ),
              lt(phoneTasks.updatedAt, new Date(now().getTime() - quietMs)),
            ),
          )
          .orderBy(phoneTasks.updatedAt)
          .limit(100),
      );
    },

    /** 清掉过了保留期的，跨所有人找、在各自主人的帧里清。 */
    async purgeExpired(): Promise<number> {
      const due = await asPlatform(async () =>
        database
          .select({ id: phoneTasks.id, ownerId: phoneTasks.ownerUserId })
          .from(phoneTasks)
          .where(
            and(
              isNull(phoneTasks.purgedAt),
              lt(
                phoneTasks.createdAt,
                new Date(now().getTime() - config.retentionDays * DAY_MS),
              ),
              sql`${phoneTasks.status} not in ('queued', 'running')`,
            ),
          )
          .limit(200),
      );
      for (const task of due) await purge(task.ownerId, task.id);
      return due.length;
    },

    expiresAt: (task: PhoneTask) =>
      new Date(task.createdAt.getTime() + config.retentionDays * DAY_MS),
  };
}
