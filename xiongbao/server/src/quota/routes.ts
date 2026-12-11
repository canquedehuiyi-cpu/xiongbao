import { and, desc, eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { commitWithAudit, recordAuditEvent } from "../audit";
import { type AppVariables, requireAdmin } from "../auth/guards";
import type { Database } from "../db/client";
import { plans, subscriptions } from "../db/schema";
import { runAsTenant } from "../tenant/context";
import type { QuotaService } from "./limits";
import {
  createTokenBudgetService,
  parseBudgetInput,
  parsePricingInput,
  parseSummaryRange,
  type TokenBudgetService,
} from "./token-budget";
import { tokenUsageFor } from "./token-usage";

type Ctx = { Variables: AppVariables };

/**
 * The tenant's own plan, its ceilings and what has been used (ticket 022, spec K2/K3).
 *
 * Two reads and one write. The write is the manual switch — this product takes no payment — so it is
 * an administrator's act, not a self-service one: anyone signed in can read their plan, only a
 * platform administrator can move it.
 */
export function createQuotaRoutes(
  database: Database,
  quota: QuotaService,
  requireUser: MiddlewareHandler<Ctx>,
  budget: Pick<
    TokenBudgetService,
    | "getBudget"
    | "upsertBudget"
    | "listPricing"
    | "upsertPricing"
    | "deletePricing"
    | "costSummary"
  > = createTokenBudgetService(database),
) {
  const routes = new Hono<Ctx>();

  routes.get("/", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const [plan, usage, tokens] = await Promise.all([
      quota.planFor(tenantId),
      quota.usageFor(tenantId),
      tokenUsageFor(database, tenantId),
    ]);
    // Always a plan: a workspace with no subscription is held to Free, so the panel says Free too —
    // the ceilings it draws are the ones the write paths enforce.
    return context.json({
      plan: { id: plan.id, name: plan.name },
      limits: plan.limits,
      usage,
      // Model tokens through bound models this period; sums stay null when no call reported them.
      tokens,
    });
  });

  /**
   * Both tiers, in the order a comparison page should show them.
   *
   * Read in the caller's own frame. `plans` is the deployment's price list and has no row-level
   * security, so the `platform` frame this used to open bought nothing, and a member's request is
   * not a path that may open it (G01-E I5).
   */
  routes.get("/plans", requireUser, async (context) => {
    const rows = await database.select().from(plans);
    return context.json({
      plans: rows.sort((left, right) =>
        left.id === right.id ? 0 : left.id === "free" ? -1 : 1,
      ),
    });
  });

  /**
   * Switch tier by hand.
   *
   * There is no payment provider behind this, so the only honest framing is a row that moves: the
   * ceilings read here are the ones the write paths enforce, which is what makes "switch to Pro and
   * build the third coworker" a real test rather than a screen change.
   *
   * Administrators only. With no payment behind the row, a switch any signed-in person could make
   * would hand every tenant Pro for free; the role is checked before the body is read.
   */
  routes.post("/plan", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const body = (await context.req
      .json<{ planId?: unknown }>()
      .catch(() => null)) as { planId?: unknown } | null;
    const planId = typeof body?.planId === "string" ? body.planId.trim() : "";
    if (!planId) {
      return context.json({ error: "Choose a plan." }, 400);
    }
    const tenantId = context.var.actor.id;
    const [known] = await runAsTenant("platform", () =>
      database
        .select({ id: plans.id })
        .from(plans)
        .where(eq(plans.id, planId))
        .limit(1),
    );
    if (!known) return context.json({ error: "No such plan." }, 404);

    /*
     * Move the row if the tenant has one, add one if they do not — and write the trail row that says
     * so in the same transaction.
     *
     * An upsert on the tenant's one row (`subscriptions_tenant_unique`, migration 0129): a workspace
     * with no row gets one, an active row is moved, and a canceled row is moved and reactivated, so a
     * repeated or concurrent switch can never leave a second row for the admin list to repeat.
     *
     * Audited, and fail closed. A tier granted with no payment behind it is exactly the act somebody
     * later asks "who did this"; so the `plan.changed` row commits with the move or neither does, and
     * a trail that cannot be written answers 500 with the plan where it was. Everything runs in the
     * tenant's own frame, the one the subscription lives in, so the row is that tenant's to read and
     * no other tenant's.
     *
     * A switch to the plan the workspace is already on is a no-op: nothing is written, the row or
     * the trail, and the answer says `changed: false`. A `from == to` row would read as a grant that
     * never happened.
     */
    const actorUserId = context.var.actor.id;
    const changed = await runAsTenant(tenantId, () =>
      commitWithAudit(database, async (audit, transaction) => {
        const current = await transaction
          .select({ planId: subscriptions.planId })
          .from(subscriptions)
          .where(
            and(
              eq(subscriptions.tenantId, tenantId),
              eq(subscriptions.status, "active"),
            ),
          )
          .orderBy(desc(subscriptions.updatedAt))
          .for("update");
        if (
          current.length > 0 &&
          current.every((row) => row.planId === planId)
        ) {
          return false;
        }
        // The tenant's one row (0129), whatever its status: a canceled row is moved and reactivated
        // rather than joined by a second one, and two first switches racing meet on the conflict.
        await transaction
          .insert(subscriptions)
          .values({ tenantId, planId })
          .onConflictDoUpdate({
            target: subscriptions.tenantId,
            set: { planId, status: "active", updatedAt: new Date() },
          });
        await recordAuditEvent(audit, {
          eventType: "plan.changed",
          targetType: "tenant",
          targetId: tenantId,
          actorUserId,
          payload: {
            fromPlanId: current[0]?.planId ?? null,
            toPlanId: planId,
            tenantId,
          },
        });
        return true;
      }),
    );
    return context.json({ planId, changed });
  });

  /** 读取当前工作区的 Token/费用预算与模型参考单价（路线图 T-08）。 */
  routes.get("/budget", requireUser, async (context) => {
    const tenantId = context.var.actor.id;
    const [config, pricing] = await Promise.all([
      budget.getBudget(tenantId),
      budget.listPricing(tenantId),
    ]);
    return context.json({ budget: config, pricing });
  });

  /** 更新当前工作区的 Token/费用预算硬上限与软提醒阈值（仅平台管理员）。 */
  routes.put("/budget", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const body = await context.req.json<unknown>().catch(() => null);
    const parsed = parseBudgetInput(body);
    if (!parsed.ok) return context.json({ error: parsed.error }, 400);
    const tenantId = context.var.actor.id;
    const saved = await budget.upsertBudget(tenantId, tenantId, parsed.value);
    return context.json({ budget: saved });
  });

  /** 新增或更新单个模型的参考单价（仅平台管理员，单位：micro-USD / 1M tokens）。 */
  routes.put("/pricing", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const body = await context.req.json<unknown>().catch(() => null);
    const parsed = parsePricingInput(body);
    if (!parsed.ok) return context.json({ error: parsed.error }, 400);
    const tenantId = context.var.actor.id;
    const saved = await budget.upsertPricing(tenantId, tenantId, parsed.value);
    return context.json({ pricing: saved });
  });

  /** 删除单个模型的参考单价覆盖（仅平台管理员）。 */
  routes.delete("/pricing", requireUser, async (context) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    const provider = context.req.query("provider")?.trim() ?? "";
    const modelName = context.req.query("modelName")?.trim() ?? "";
    if (!provider || !modelName) {
      return context.json(
        { error: "请通过查询参数提供 provider 与 modelName。" },
        400,
      );
    }
    const tenantId = context.var.actor.id;
    const deleted = await budget.deletePricing(
      tenantId,
      tenantId,
      provider,
      modelName,
    );
    return context.json({ deleted });
  });

  /** 读取当前工作区按日 / 近 7 天 / 本月汇总的 Token、缓存命中率、估算费用与 Top 10 排行。 */
  routes.get("/cost-summary", requireUser, async (context) => {
    const range = parseSummaryRange(context.req.query("range"));
    if (!range) {
      return context.json({ error: "range 仅支持 day、week 或 month。" }, 400);
    }
    const tenantId = context.var.actor.id;
    const summary = await budget.costSummary(tenantId, range);
    return context.json(summary);
  });

  return routes;
}
