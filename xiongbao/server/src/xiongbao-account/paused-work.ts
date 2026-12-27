import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { HEARTBEAT_KEY, heartbeatOf } from "../../../shared/heartbeat";
import type { AppVariables } from "../auth/guards";
import { lastPutOut } from "../auth/put-out";
import type { AutomationStore } from "../automations/store";
import {
  AutomationNotFoundError,
  AutomationRefusedError,
} from "../automations/types";
import type { Database } from "../db/client";
import {
  agents,
  automations,
  automationTriggers,
  boardCards,
  proactiveSettings,
  responsibilities,
  routines,
} from "../db/schema";
import type { HeartbeatStore } from "../heartbeat/store";
import type { ProactiveStore } from "../proactive/store";
import {
  ProactiveNotFoundError,
  ProactiveRefusedError,
} from "../proactive/types";
import {
  ResponsibilityNotFoundError,
  ResponsibilityRefusedError,
  type ResponsibilityStore,
} from "../responsibilities/types";
import {
  RoutineLimitError,
  RoutineNotFoundError,
  RoutineRefusedError,
  type RoutineStore,
} from "../routines/store";
import type { BoardCardsStore } from "../tasks/claim";
import { runAsTenant } from "../tenant/context";
import {
  linkOf,
  notOwn,
  ownAlsoEnds,
  ownedAgent,
  presentToReview,
  reviewNeeded,
} from "./sign-in";

/**
 * 熊宝账号断开时停下的任务（{@link pauseAccountWork}），由本人看过以后一件一件恢复。
 *
 * 只认原来的登录：恢复就是给这件活补上原来登录的授权，以后熊宝账号再断开也不停它。恢复以后等下一次，停着的
 * 时候错过的不补。只有熊宝账号一种登录的人，用熊宝登录恢复，来源也照实记（{@link presentToReview}）。
 */
export const PAUSED_WORK_ROUTE = "/api/xiongbao-account/paused-work";

export type PausedKind =
  | "routine"
  | "automation"
  | "goal"
  /** 主动巡检，按一个个设置算。 */
  | "check_in"
  /** 员工心跳，id 就是员工的 id。 */
  | "heartbeat"
  /** 看板上派给岗位、还没人领的卡。 */
  | "board_card";
export type PausedWork = {
  kind: PausedKind;
  id: string;
  title: string;
  instruction: string | null;
  agentId: string | null;
  schedule: { cron: string; timezone: string } | null;
  /** 主动巡检和员工心跳隔多少分钟一次；别的没有。 */
  intervalMinutes: number | null;
  /** 熊宝登录安排的、看不出是谁安排的，还是原来的登录安排、因为整个账号停用（或者只留了熊宝账号登录）才一起停的。 */
  reason: "xiongbao" | "unknown" | "own";
  /** 空着的是刚好撞上断开、还没来得及关掉的：它到点也不会开工。 */
  pausedAt: Date | null;
};

export class NotPausedError extends Error {}

const TITLE_LENGTH = 60;
const reasonOf = (signedInWith: string | null) =>
  signedInWith === "xiongbao" || signedInWith === "own"
    ? signedInWith
    : "unknown";

export function createPausedWork(deps: {
  database: Database;
  routines: Pick<RoutineStore, "setEnabled">;
  automations: Pick<AutomationStore, "setEnabled">;
  goals: Pick<ResponsibilityStore, "transition">;
  checkIns: Pick<ProactiveStore, "update">;
  heartbeats: Pick<HeartbeatStore, "apply">;
  cards: Pick<BoardCardsStore, "reopen">;
  /** 把断开以后还开着的停掉，见 {@link pauseAccountWork}。 */
  pause: (userId: string) => Promise<unknown>;
}) {
  const { database } = deps;

  async function list(userId: string): Promise<PausedWork[]> {
    const link = await linkOf(database, userId);
    const cut = link
      ? link.disabled
      : (await lastPutOut(database, userId))?.toGoThrough === true;
    const ownEnds = cut && (await ownAlsoEnds(userId));
    const unproven = ownEnds ? () => sql`true` : notOwn;
    /** 停下的，加上断开了却还开着的。 */
    const held = (
      stopped: SQL | undefined,
      on: SQL | undefined,
      unproven: SQL,
    ) => or(stopped, cut ? and(on, unproven) : undefined);
    return runAsTenant(userId, async () => {
      const routineRows = await database
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.ownerUserId, userId),
            held(
              and(
                eq(routines.enabled, false),
                isNotNull(routines.accountPausedAt),
              ),
              eq(routines.enabled, true),
              unproven(routines),
            ),
          ),
        )
        .orderBy(asc(routines.createdAt), asc(routines.id));
      const automationRows = await database
        .select()
        .from(automations)
        .where(
          and(
            eq(automations.tenantId, userId),
            isNull(automations.deletedAt),
            held(
              and(
                eq(automations.enabled, false),
                isNotNull(automations.accountPausedAt),
              ),
              eq(automations.enabled, true),
              unproven(automations),
            ),
          ),
        )
        .orderBy(asc(automations.createdAt), asc(automations.id));
      const goalRows = await database
        .select()
        .from(responsibilities)
        .where(
          and(
            eq(responsibilities.ownerUserId, userId),
            held(
              and(
                eq(responsibilities.status, "paused"),
                isNotNull(responsibilities.accountPausedAt),
              ),
              eq(responsibilities.status, "active"),
              unproven(responsibilities),
            ),
          ),
        )
        .orderBy(asc(responsibilities.createdAt), asc(responsibilities.id));
      const checkInRows = await database
        .select()
        .from(proactiveSettings)
        .where(
          and(
            eq(proactiveSettings.ownerUserId, userId),
            held(
              and(
                eq(proactiveSettings.enabled, false),
                isNotNull(proactiveSettings.accountPausedAt),
              ),
              eq(proactiveSettings.enabled, true),
              unproven(proactiveSettings),
            ),
          ),
        )
        .orderBy(asc(proactiveSettings.createdAt), asc(proactiveSettings.id));
      const cardRows = await database
        .select()
        .from(boardCards)
        .where(
          and(
            eq(boardCards.ownerUserId, userId),
            held(
              and(
                isNotNull(boardCards.accountPausedAt),
                ne(boardCards.status, "claimed"),
              ),
              and(
                isNull(boardCards.accountPausedAt),
                eq(boardCards.status, "open"),
              ),
              unproven(boardCards),
            ),
          ),
        )
        .orderBy(asc(boardCards.createdAt), asc(boardCards.id));
      const agentRows = await database
        .select({
          id: agents.id,
          name: agents.name,
          configuration: agents.configuration,
        })
        .from(agents)
        .where(
          and(
            ownedAgent(database, userId),
            sql`${agents.configuration} -> ${HEARTBEAT_KEY}::text is not null`,
          ),
        )
        .orderBy(asc(agents.id));
      const items: PausedWork[] = routineRows.map((row) => ({
        kind: "routine",
        id: row.id,
        title:
          row.title || [...row.instruction].slice(0, TITLE_LENGTH).join(""),
        instruction: row.instruction,
        agentId: row.agentId,
        schedule: { cron: row.cron, timezone: row.timezone },
        intervalMinutes: null,
        reason: reasonOf(row.signedInWith),
        pausedAt: row.enabled ? null : row.accountPausedAt,
      }));
      for (const row of automationRows) {
        const target = row.target as {
          instruction?: string;
          agentId?: string;
        };
        const triggers = await database
          .select({ config: automationTriggers.config })
          .from(automationTriggers)
          .where(
            and(
              eq(automationTriggers.automationId, row.id),
              eq(automationTriggers.enabled, true),
            ),
          )
          .orderBy(asc(automationTriggers.id));
        const timed = triggers
          .map(({ config }) => config as Record<string, unknown>)
          .find(({ kind }) => kind === "schedule");
        items.push({
          kind: "automation",
          id: row.id,
          title: row.name,
          instruction: target.instruction ?? null,
          agentId: target.agentId ?? null,
          schedule: timed
            ? { cron: String(timed.cron), timezone: String(timed.timezone) }
            : null,
          intervalMinutes: null,
          reason: reasonOf(row.signedInWith),
          pausedAt: row.enabled ? null : row.accountPausedAt,
        });
      }
      for (const row of goalRows)
        items.push({
          kind: "goal",
          id: row.id,
          title: row.title,
          instruction: row.instruction,
          agentId: row.agentId,
          schedule: null,
          intervalMinutes: null,
          reason: reasonOf(row.signedInWith),
          pausedAt: row.status === "active" ? null : row.accountPausedAt,
        });
      for (const row of checkInRows)
        items.push({
          kind: "check_in",
          id: row.id,
          title: row.subject || "主动巡检",
          instruction: row.focus || null,
          agentId: row.agentId,
          schedule: null,
          intervalMinutes: row.intervalMinutes,
          reason: reasonOf(row.signedInWith),
          pausedAt: row.enabled ? null : row.accountPausedAt,
        });
      for (const row of agentRows) {
        const beat = heartbeatOf(row.configuration);
        if (!beat) continue;
        const stopped = !beat.enabled && beat.accountPausedAt;
        const stillOn =
          cut && beat.enabled && (ownEnds || beat.signedInWith !== "own");
        if (!stopped && !stillOn) continue;
        items.push({
          kind: "heartbeat",
          id: row.id,
          title: `${row.name}的心跳`,
          instruction: beat.checklist || null,
          agentId: row.id,
          schedule: null,
          intervalMinutes: beat.intervalMinutes,
          reason: reasonOf(beat.signedInWith ?? null),
          pausedAt: stopped ? new Date(stopped) : null,
        });
      }
      for (const row of cardRows)
        items.push({
          kind: "board_card",
          id: row.id,
          title: row.title,
          instruction: row.detail || null,
          agentId: null,
          schedule: null,
          intervalMinutes: null,
          reason: reasonOf(row.signedInWith),
          pausedAt: row.accountPausedAt,
        });
      return items;
    });
  }

  async function nextRunOf(
    kind: "routine" | "automation" | "goal",
    id: string,
  ): Promise<Date | null> {
    if (kind === "goal") return null;
    const [row] =
      kind === "routine"
        ? await database
            .select({ at: routines.nextRunAt })
            .from(routines)
            .where(eq(routines.id, id))
        : await database
            .select({ at: automationTriggers.nextRunAt })
            .from(automationTriggers)
            .where(
              and(
                eq(automationTriggers.automationId, id),
                eq(automationTriggers.enabled, true),
                isNotNull(automationTriggers.nextRunAt),
              ),
            )
            .orderBy(asc(automationTriggers.nextRunAt))
            .limit(1);
    return row?.at ?? null;
  }

  return {
    list,
    /** 这次登录能不能恢复。 */
    canResume: (userId: string) => presentToReview(database, userId),
    async resume(
      userId: string,
      kind: PausedKind,
      id: string,
    ): Promise<{ nextRunAt: Date | null }> {
      const found = (await list(userId)).find(
        (item) => item.kind === kind && item.id === id,
      );
      if (!found) throw new NotPausedError();
      // 还开着的先停下来，再打开：打开的那一刻才记来源、重算下一次。
      if (!found.pausedAt) await deps.pause(userId);
      return runAsTenant(userId, async () => {
        if (kind === "routine")
          await deps.routines.setEnabled(userId, id, true);
        else if (kind === "automation")
          await deps.automations.setEnabled(id, true);
        else if (kind === "goal")
          await deps.goals.transition(userId, id, "active");
        else if (kind === "board_card") {
          // 等岗位上的员工下次醒来领，不马上开工。
          if (!(await deps.cards.reopen(id))) throw new NotPausedError();
          return { nextRunAt: null };
        } else if (kind === "check_in") {
          const opened = await deps.checkIns.update(userId, id, {
            enabled: true,
          });
          return { nextRunAt: opened.nextRunAt };
        } else {
          const opened = await deps.heartbeats.apply(userId, id, {
            enabled: true,
          });
          if (!opened.ok) throw new NotPausedError();
          return { nextRunAt: opened.scheduledFor };
        }
        return { nextRunAt: await nextRunOf(kind, id) };
      });
    },
  };
}

export type PausedWorkService = ReturnType<typeof createPausedWork>;

const resumeBody = z.object({
  kind: z.enum([
    "routine",
    "automation",
    "goal",
    "check_in",
    "heartbeat",
    "board_card",
  ]),
  id: z.string().min(1).max(200),
});

export function createPausedWorkRoutes(deps: {
  work: PausedWorkService;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", deps.requireUser);
  routes.use("*", async (context, next) => {
    await next();
    context.header("cache-control", "no-store");
  });

  routes.get("/", async (context) => {
    const userId = context.var.actor.id;
    return context.json({
      items: await deps.work.list(userId),
      canResume: await deps.work.canResume(userId),
    });
  });

  routes.post("/resume", async (context) => {
    const userId = context.var.actor.id;
    const body = resumeBody.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!body.success)
      return context.json({ error: "没有写明要恢复哪一件。" }, 400);
    if (!(await deps.work.canResume(userId)))
      return context.json(
        {
          error: reviewNeeded("请先退出，用原来的方式重新登录，再来恢复。"),
          code: "own_sign_in",
        },
        403,
      );
    try {
      return context.json(
        await deps.work.resume(userId, body.data.kind, body.data.id),
      );
    } catch (error) {
      if (
        error instanceof NotPausedError ||
        error instanceof RoutineNotFoundError ||
        error instanceof AutomationNotFoundError ||
        error instanceof ResponsibilityNotFoundError ||
        error instanceof ProactiveNotFoundError
      )
        return context.json(
          { error: "这件任务已经不在暂停的列表里了。", code: "not_paused" },
          404,
        );
      if (
        error instanceof RoutineLimitError ||
        error instanceof RoutineRefusedError ||
        error instanceof AutomationRefusedError ||
        error instanceof ResponsibilityRefusedError ||
        error instanceof ProactiveRefusedError
      )
        return context.json({ error: error.message, code: "refused" }, 409);
      throw error;
    }
  });
  return routes;
}
