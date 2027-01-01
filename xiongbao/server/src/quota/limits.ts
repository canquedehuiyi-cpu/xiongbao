import { type BaseEvent, EventType } from "@ag-ui/client";
import { and, count, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { catchError, type Observable, of, throwError } from "rxjs";
import type { Database } from "../db/client";
import {
  agentProfiles,
  modelRegistry,
  plans,
  registeredDevices,
  subscriptions,
  usageCounters,
} from "../db/schema";
import { LegalConsentRequiredError } from "../legal/gate";
import { ModelNotConnectedError } from "../models/model-not-connected";
import { runAsTenant } from "../tenant/context";
import { avatarAgentId } from "../tenant/provisioning";
import { conversationBusy, stillAtWork } from "../threads/one-at-a-time";
import { runErrorCode } from "../wire-codes";

/**
 * What a tenant's plan allows, and what they have used (ticket 022, spec K1/K4).
 *
 * The counts come from the rows themselves rather than from a tally kept beside them: a coworker that
 * was deleted must stop costing a slot, and a counter that is not decremented on every path is a
 * second answer to "how many Wakers has this person got" — the one question a refusal has to get right
 * because it is the question the person is asking when they read it.
 *
 * The monthly task count is the exception, and deliberately so. Tasks are a projection of runs that
 * happened, and a projection is allowed to be archived; the plan limit is about work the tenant asked
 * for this month, so it is tallied in `usage_counters` at the moment of opening and does not move when
 * a card is filed away.
 */
export type PlanLimits = {
  wakers: number;
  tasksPerMonth: number;
  devices: number;
  /** Whether this person may connect a model with their own key at all. */
  customModels: boolean;
};

export type QuotaMetric = keyof PlanLimits;
export type QuotaTransaction = Parameters<
  Parameters<Database["transaction"]>[0]
>[0];
type QuotaReader = Pick<Database, "select"> | Pick<QuotaTransaction, "select">;

export type Plan = { id: string; name: string; limits: PlanLimits };

/**
 * The Free tier as migration 0068 seeds it, used only when the catalogue row itself is missing.
 *
 * A tenant with no active subscription is held to Free (fail closed, audit #7); this constant keeps
 * that true even on a database whose `plans` table was never seeded, so no path reads as unlimited.
 */
export const FREE_PLAN_FALLBACK: Plan = {
  id: "free",
  name: "Free",
  limits: { wakers: 2, tasksPerMonth: 50, devices: 1, customModels: false },
};

export type QuotaUsage = {
  period: string;
  wakers: number;
  tasks: number;
  devices: number;
  models: number;
};

/** The billing period a month-limited metric is counted in: `2026-10`. */
export function billingPeriod(at = new Date()): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * A refusal that carries its own arithmetic.
 *
 * `used` and `limit` travel with it because the screen cannot recompute them: a person told "too many"
 * needs to see 2 of 2 to know whether to delete something or to upgrade, and one number without the
 * other is a complaint rather than an answer.
 */
export class QuotaExceeded extends Error {
  readonly code = "quota_exceeded";

  constructor(
    readonly metric: QuotaMetric,
    readonly used: number,
    readonly limit: number,
    readonly plan: string,
  ) {
    super(
      `The ${plan} plan allows ${limit} ${METRIC_WORDS[metric]}; this workspace is using ${used}.`,
    );
    this.name = "QuotaExceeded";
  }

  /** The shape the browser gets: the same numbers, in the field names the panel reads. */
  get body() {
    return {
      error: this.message,
      code: this.code,
      metric: this.metric,
      used: this.used,
      limit: this.limit,
      plan: this.plan,
      upgradeUrl: "/plans" as const,
    };
  }
}

/**
 * The `code` a chat turn refused for quota carries on its run stream (story K4).
 *
 * A turn is not a JSON request: the runtime answers it with an event stream, and a runner that fails
 * that stream with `QuotaExceeded` reaches the browser as a stream that simply closes, because the
 * runtime logs the error and ends the response without writing an event. The person saw the composer
 * unlock and nothing else. The refusal therefore goes on the stream as the event every chat surface
 * already reads, `RUN_ERROR`, with this stable code and the same 402 body the JSON routes send in
 * `rawEvent`, so the browser can show the same guidance it shows for a refused request.
 */
export const QUOTA_RUN_ERROR_CODE = "quota_exceeded";

export type TokenBudgetScope = "run" | "day" | "month";
export type TokenBudgetDimension = "tokens" | "cost";

/**
 * 预算硬熔断在对话事件流上使用的稳定错误码（路线图 T-08），与套餐额度 `quota_exceeded` 区分，
 * 便于前端和审计准确展示是单次/按日/按月的 Token 或估算费用触顶。
 */
export const TOKEN_BUDGET_RUN_ERROR_CODE = "token_budget_exceeded";

export class TokenBudgetExceeded extends Error {
  readonly code = TOKEN_BUDGET_RUN_ERROR_CODE;

  constructor(
    readonly scope: TokenBudgetScope,
    readonly dimension: TokenBudgetDimension,
    readonly used: number,
    readonly limit: number,
    readonly period: string,
    message: string,
  ) {
    super(message);
    this.name = "TokenBudgetExceeded";
  }

  get body() {
    return {
      error: this.message,
      code: this.code,
      scope: this.scope,
      dimension: this.dimension,
      used: this.used,
      limit: this.limit,
      period: this.period,
    };
  }
}

/** One refused turn as the `RUN_ERROR` that says so: message, stable code, and the 402 body. */
export function quotaRunError(refusal: QuotaExceeded): BaseEvent {
  return {
    type: EventType.RUN_ERROR,
    message: refusal.message,
    code: QUOTA_RUN_ERROR_CODE,
    rawEvent: refusal.body,
  } as BaseEvent;
}

/** 将预算硬熔断转为流式 `RUN_ERROR` 事件，避免对话静默中断。 */
export function tokenBudgetRunError(refusal: TokenBudgetExceeded): BaseEvent {
  return {
    type: EventType.RUN_ERROR,
    message: refusal.message,
    code: TOKEN_BUDGET_RUN_ERROR_CODE,
    rawEvent: refusal.body,
  } as BaseEvent;
}

/** 沿 `cause` / `lastError` 链查找被 `BuiltInAgent` 或重试封装包裹的 `TokenBudgetExceeded`。 */
export function findTokenBudgetExceeded(
  value: unknown,
  seen: Set<unknown> = new Set(),
  depth = 0,
): TokenBudgetExceeded | null {
  if (depth > 8 || !(value instanceof Error) || seen.has(value)) return null;
  if (value instanceof TokenBudgetExceeded) return value;
  seen.add(value);
  const wrapped = value as Error & { cause?: unknown; lastError?: unknown };
  return (
    findTokenBudgetExceeded(wrapped.cause, seen, depth + 1) ??
    findTokenBudgetExceeded(wrapped.lastError, seen, depth + 1)
  );
}

/** A quota refusal on a turn's stream becomes a `RUN_ERROR` and a normal close; anything else passes. */
export function quotaRefusalAsRunError(
  stream: Observable<BaseEvent>,
): Observable<BaseEvent> {
  return stream.pipe(
    catchError((error: unknown) => {
      // 本人交代的上一件还在做，这一句没有开始：说清楚，页面把话放回输入框，由他决定等还是停。
      if (conversationBusy(error))
        return of({
          type: EventType.RUN_ERROR,
          message: stillAtWork((error as { said?: string }).said),
          code: runErrorCode("CONVERSATION_BUSY"),
        } as BaseEvent);
      if (error instanceof QuotaExceeded) return of(quotaRunError(error));
      // F03：开卡前就因为没有模型可调而拒绝的一轮，同样要在对话里说出来，而不是一条静悄悄关掉的流。
      // 还没同意协议的一轮也是在开卡前拒绝的，同样要在对话里说出来。
      if (
        error instanceof ModelNotConnectedError ||
        error instanceof LegalConsentRequiredError
      )
        return of({
          type: EventType.RUN_ERROR,
          message: error.message,
          code: error.code,
        } as BaseEvent);
      // 这段对话以前的内容读不出来而没有开始的一轮（`threads/postgres-runner.ts`），原因也要说出来。
      if (error instanceof Error && error.name === "ThreadUnreadError")
        return of({
          type: EventType.RUN_ERROR,
          message: error.message,
        } as BaseEvent);
      const budgetRefusal = findTokenBudgetExceeded(error);
      if (budgetRefusal) return of(tokenBudgetRunError(budgetRefusal));
      return throwError(() => error);
    }),
  );
}

/**
 * The runner as the chat runtime is given it: every `run` it answers says a quota refusal on the
 * stream. Everything else (thread endpoints, hydration, the runner's own methods) is the runner's.
 *
 * Only the runtime the browser talks to gets this. A hop or an unattended turn drives the runner
 * directly and still sees `QuotaExceeded` thrown, which is how those callers record a skipped turn.
 */
export function withQuotaRunErrors<
  T extends { run: (request: never) => Observable<BaseEvent> },
>(runner: T): T {
  return new Proxy(runner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "run")
        return (request: Parameters<T["run"]>[0]) =>
          quotaRefusalAsRunError(target.run(request));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const METRIC_WORDS: Record<QuotaMetric, string> = {
  wakers: "coworkers",
  tasksPerMonth: "tasks per month",
  devices: "machines",
  customModels: "models of your own",
};

export type QuotaService = {
  /** Always a plan: a tenant with no active subscription is on Free, never unlimited. */
  planFor: (tenantId: string) => Promise<Plan>;
  usageFor: (tenantId: string) => Promise<QuotaUsage>;
  /** Throws `QuotaExceeded` when the tenant is at the plan's ceiling for one metric. */
  assertCapacity: (
    tenantId: string,
    metric: QuotaMetric,
    units?: number,
  ) => Promise<void>;
  /** The monthly tally, moved at the moment the work is asked for. */
  recordTask: (tenantId: string) => Promise<void>;
  /** The caller holds the lock until its write commits or rolls back, on this same connection. */
  assertCapacityWithin: (
    transaction: QuotaTransaction,
    tenantId: string,
    metric: QuotaMetric,
    units?: number,
  ) => Promise<void>;
  recordTaskWithin: (
    transaction: QuotaTransaction,
    tenantId: string,
    units?: number,
    /** When the work was created; a later give-back must land in the same period. Defaults to now. */
    at?: Date,
  ) => Promise<void>;
};

export function createQuotaService(database: Database): QuotaService {
  const readPlan = (executor: QuotaReader, tenantId: string): Promise<Plan> =>
    runAsTenant(tenantId, async () => {
      const [row] = await executor
        .select({
          id: plans.id,
          name: plans.name,
          limits: plans.limits,
        })
        .from(subscriptions)
        .innerJoin(plans, eq(plans.id, subscriptions.planId))
        .where(
          and(
            eq(subscriptions.tenantId, tenantId),
            eq(subscriptions.status, "active"),
          ),
        )
        // One row per tenant since 0129 (`subscriptions_tenant_unique`). The order is kept so the
        // read stays deterministic whatever the table holds, and it is the order 0129 de-duplicated
        // by, so the row it kept is the row this read had already been answering with.
        .orderBy(
          desc(subscriptions.updatedAt),
          desc(subscriptions.createdAt),
          desc(subscriptions.id),
        )
        .limit(1);
      if (row) return { id: row.id, name: row.name, limits: row.limits };
      // No active subscription fails closed to Free (audit #7). A workspace whose provisioning failed,
      // one older than the catalogue, or one signed in by a path that does not provision, is still a
      // tenant — and an absent row read as "no limit" would let it past every ceiling.
      const [free] = await executor
        .select({ id: plans.id, name: plans.name, limits: plans.limits })
        .from(plans)
        .where(eq(plans.id, FREE_PLAN_FALLBACK.id))
        .limit(1);
      return free
        ? { id: free.id, name: free.name, limits: free.limits }
        : FREE_PLAN_FALLBACK;
    });

  const readUsage = (
    executor: QuotaReader,
    tenantId: string,
  ): Promise<QuotaUsage> =>
    runAsTenant(tenantId, async () => {
      const period = billingPeriod();
      const coworkers = await executor
        .select({ value: count() })
        .from(agentProfiles)
        .where(
          and(
            isNull(agentProfiles.deletedAt),
            eq(agentProfiles.ownerUserId, tenantId),
            // The 分身 is not a seat: it is the person's own voice, issued to every workspace by
            // provisioning, and charging it would leave a new tenant one slot short at sign-up.
            ne(agentProfiles.agentId, avatarAgentId(tenantId)),
          ),
        );
      const machines = await executor
        .select({ value: count() })
        .from(registeredDevices)
        .where(eq(registeredDevices.tenantId, tenantId));
      const models = await executor
        .select({ value: count() })
        .from(modelRegistry)
        .where(eq(modelRegistry.tenantId, tenantId));
      const counters = await executor
        .select({ value: usageCounters.value })
        .from(usageCounters)
        .where(
          and(
            eq(usageCounters.tenantId, tenantId),
            eq(usageCounters.period, period),
            eq(usageCounters.metric, "tasks"),
          ),
        );
      return {
        period,
        wakers: coworkers[0]?.value ?? 0,
        devices: machines[0]?.value ?? 0,
        models: models[0]?.value ?? 0,
        tasks: counters[0]?.value ?? 0,
      };
    });

  const planFor = (tenantId: string) => readPlan(database, tenantId);
  const usageFor = (tenantId: string) => readUsage(database, tenantId);
  async function check(
    executor: QuotaReader,
    tenantId: string,
    metric: QuotaMetric,
    units = 1,
  ) {
    if (!Number.isSafeInteger(units) || units < 1)
      throw new TypeError("Quota units must be a positive integer");
    const plan = await readPlan(executor, tenantId);
    const used = USED_BY[metric](await readUsage(executor, tenantId));
    const limit = plan.limits[metric];
    const ceiling =
      typeof limit === "boolean"
        ? limit
          ? Number.POSITIVE_INFINITY
          : 0
        : limit;
    if (used + units <= ceiling) return;
    throw new QuotaExceeded(metric, used, ceiling, plan.name);
  }
  async function lock(transaction: QuotaTransaction, tenantId: string) {
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`quota:${tenantId}`}, 0))`,
    );
  }
  async function recordTaskWithin(
    transaction: QuotaTransaction,
    tenantId: string,
    units = 1,
    at = new Date(),
  ) {
    await transaction
      .insert(usageCounters)
      .values({
        tenantId,
        period: billingPeriod(at),
        metric: "tasks",
        value: units,
      })
      .onConflictDoUpdate({
        target: [
          usageCounters.tenantId,
          usageCounters.period,
          usageCounters.metric,
        ],
        set: {
          value: sql`${usageCounters.value} + ${units}`,
          updatedAt: new Date(),
        },
      });
  }
  return {
    planFor,
    usageFor,

    async assertCapacity(tenantId, metric, units = 1) {
      await check(database, tenantId, metric, units);
    },

    async assertCapacityWithin(transaction, tenantId, metric, units = 1) {
      await lock(transaction, tenantId);
      await check(transaction, tenantId, metric, units);
    },
    recordTaskWithin,

    async recordTask(tenantId) {
      await runAsTenant(tenantId, () =>
        database.transaction(async (transaction) => {
          await lock(transaction, tenantId);
          await check(transaction, tenantId, "tasksPerMonth");
          await recordTaskWithin(transaction, tenantId);
        }),
      );
    },
  };
}

/** Which number a metric is measured by. */
const USED_BY: Record<QuotaMetric, (usage: QuotaUsage) => number> = {
  wakers: (usage) => usage.wakers,
  devices: (usage) => usage.devices,
  tasksPerMonth: (usage) => usage.tasks,
  customModels: (usage) => usage.models,
};
