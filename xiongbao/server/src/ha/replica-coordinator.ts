import { randomUUID } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import postgres from "postgres";
import type { Database } from "../db/client";
import { agentModelRateWindows } from "../db/schema";
import { runAsTenant } from "../tenant/context";

/**
 * 多副本高可用协调器（路线图 T-15）：
 *
 * 复用现有 PostgreSQL `LISTEN/NOTIFY` 机制（零 Redis 外部依赖），在多副本部署下同步原本仅存在于单进程内存中的控制信号：
 * 1. `xiongbao_run_stop`：当「停止」请求落到未持有该轮次的副本时，通过 NOTIFY 广播给持有轮次的副本立即中止；
 * 2. `xiongbao_proxy_revoke`：外部编码代理（Codex / Claude Code）的模型代理短令牌吊销实时广播到全部副本；
 * 3. `createPostgresProxyRateLimiter`：基于 `agent_model_rate_windows`（迁移 0009）的单条原子 UPSERT
 *    实现准入前跨副本每分钟配额预留，彻底消除并发流式请求的竞争窗口。
 *
 * 与 `computer/policy-listener.ts` 一致，监听器独占一条 `max: 1` 连接并在服务关闭时随 `startup.acquire` 释放。
 */

export const RUN_STOP_TOPIC = "xiongbao_run_stop";
export const PROXY_REVOKE_TOPIC = "xiongbao_proxy_revoke";

/** PostgreSQL NOTIFY 单帧硬上限 8000 字节；留足余量防止超长负载报错。 */
const MAX_NOTIFY_BYTES = 7_500;

export type RunStopSignal = {
  tenantId: string;
  threadId: string;
  /**
   * 停它是因为它的人不能再用了，不是有人叫它停：`all` 整个人停用，`account` 只断开了熊宝账号这种登录，凭原来的登录跑着的
   * 由持有它的副本自己留下（`PostgresAgentRunner.stopFromRemote`）。旧版本的副本不认得这一项，照样停。
   */
  accessLost?: AccessLost;
};

const ACCESS_LOST = ["all", "account"] as const;
export type AccessLost = (typeof ACCESS_LOST)[number];
const accessLostOf = (value: unknown): Pick<RunStopSignal, "accessLost"> => {
  const known = ACCESS_LOST.find((reason) => reason === value);
  return known ? { accessLost: known } : {};
};

export type ProxyRevokeSignal = {
  tenantId: string;
  agentId: string;
  cutoffMs: number;
};

type WireRunStop = RunStopSignal & {
  v: 1;
  origin: string;
};

type WireProxyRevoke = {
  v: 1;
  origin: string;
  tenantId: string;
  agentId: string;
  cutoffMs: number;
};

export function encodeRunStopPayload(
  origin: string,
  target: RunStopSignal,
): string | null {
  const tenantId = target.tenantId.trim();
  const threadId = target.threadId.trim();
  if (!origin || !tenantId || !threadId) return null;
  const payload = JSON.stringify({
    v: 1,
    origin,
    tenantId,
    threadId,
    ...accessLostOf(target.accessLost),
  } satisfies WireRunStop);
  return Buffer.byteLength(payload, "utf8") <= MAX_NOTIFY_BYTES
    ? payload
    : null;
}

export function parseRunStopPayload(
  raw: string,
): (RunStopSignal & { origin: string }) | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { v, origin, tenantId, threadId, accessLost } = parsed as Record<
    string,
    unknown
  >;
  if (
    v !== 1 ||
    typeof origin !== "string" ||
    !origin ||
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof threadId !== "string" ||
    !threadId.trim()
  ) {
    return null;
  }
  return {
    origin,
    tenantId: tenantId.trim(),
    threadId: threadId.trim(),
    ...accessLostOf(accessLost),
  };
}

export function encodeProxyRevokePayload(
  origin: string,
  target: ProxyRevokeSignal,
): string | null {
  const tenantId = target.tenantId.trim();
  const agentId = target.agentId.trim();
  if (
    !origin ||
    !tenantId ||
    !agentId ||
    !Number.isFinite(target.cutoffMs) ||
    target.cutoffMs <= 0
  ) {
    return null;
  }
  const payload = JSON.stringify({
    v: 1,
    origin,
    tenantId,
    agentId,
    cutoffMs: Math.trunc(target.cutoffMs),
  } satisfies WireProxyRevoke);
  return Buffer.byteLength(payload, "utf8") <= MAX_NOTIFY_BYTES
    ? payload
    : null;
}

export function parseProxyRevokePayload(
  raw: string,
): (ProxyRevokeSignal & { origin: string }) | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { v, origin, tenantId, agentId, cutoffMs } = parsed as Record<
    string,
    unknown
  >;
  if (
    v !== 1 ||
    typeof origin !== "string" ||
    !origin ||
    typeof tenantId !== "string" ||
    !tenantId.trim() ||
    typeof agentId !== "string" ||
    !agentId.trim() ||
    typeof cutoffMs !== "number" ||
    !Number.isFinite(cutoffMs) ||
    cutoffMs <= 0
  ) {
    return null;
  }
  return {
    origin,
    tenantId: tenantId.trim(),
    agentId: agentId.trim(),
    cutoffMs: Math.trunc(cutoffMs),
  };
}

export type ReplicaCoordinator = {
  readonly replicaId: string;
  publishRunStop(database: Database, target: RunStopSignal): Promise<boolean>;
  publishProxyRevoke(
    database: Database,
    target: ProxyRevokeSignal,
  ): Promise<boolean>;
  stop(): Promise<void>;
};

export type ReplicaCoordinatorHandlers = {
  replicaId?: string;
  onRemoteStop?: (signal: RunStopSignal) => Promise<unknown> | unknown;
  onRemoteProxyRevoke?: (signal: ProxyRevokeSignal) => void;
};

/**
 * 在单一专用 PostgreSQL 连接上同时监听跨副本停止信号与模型代理令牌吊销广播。
 * 同源消息（`origin === replicaId`）直接忽略，避免本副本重复触发。
 */
export async function startReplicaCoordinator(
  databaseUrl: string,
  handlers: ReplicaCoordinatorHandlers = {},
): Promise<ReplicaCoordinator> {
  const replicaId = handlers.replicaId?.trim() || randomUUID();
  const connection = postgres(databaseUrl, { max: 1 });

  const handleStop = (raw: string) => {
    const parsed = parseRunStopPayload(raw);
    if (!parsed || parsed.origin === replicaId) return;
    if (!handlers.onRemoteStop) return;
    const { origin: _origin, ...signal } = parsed;
    void Promise.resolve(handlers.onRemoteStop(signal)).catch((error) => {
      console.error(
        JSON.stringify({
          type: "replica-remote-stop-failed",
          threadId: parsed.threadId,
          error: String(error),
        }),
      );
    });
  };

  const handleProxyRevoke = (raw: string) => {
    const parsed = parseProxyRevokePayload(raw);
    if (!parsed || parsed.origin === replicaId) return;
    try {
      handlers.onRemoteProxyRevoke?.({
        tenantId: parsed.tenantId,
        agentId: parsed.agentId,
        cutoffMs: parsed.cutoffMs,
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "replica-proxy-revoke-failed",
          agentId: parsed.agentId,
          error: String(error),
        }),
      );
    }
  };

  try {
    await connection.listen(RUN_STOP_TOPIC, handleStop);
    await connection.listen(PROXY_REVOKE_TOPIC, handleProxyRevoke);
  } catch (error) {
    await connection.end().catch(() => undefined);
    throw error;
  }

  return {
    replicaId,
    async publishRunStop(database, target) {
      const payload = encodeRunStopPayload(replicaId, target);
      if (!payload) return false;
      await runAsTenant(target.tenantId, () =>
        database.execute(sql`select pg_notify(${RUN_STOP_TOPIC}, ${payload})`),
      );
      return true;
    },
    async publishProxyRevoke(database, target) {
      const payload = encodeProxyRevokePayload(replicaId, target);
      if (!payload) return false;
      await runAsTenant(target.tenantId, () =>
        database.execute(
          sql`select pg_notify(${PROXY_REVOKE_TOPIC}, ${payload})`,
        ),
      );
      return true;
    },
    async stop() {
      await connection.end();
    },
  };
}

/**
 * 基于 `agent_model_rate_windows`（迁移 0009 + 租户 RLS）的跨副本原子准入前每分钟频控：
 * 通过单条 `INSERT ... ON CONFLICT DO UPDATE ... WHERE call_count < limit RETURNING call_count`
 * 在转发上游模型前原子预留额度，彻底消除多副本并发流式请求的竞争窗口。
 * 返回需等待的秒数（`0` 表示已成功预留并放行）；若数据库暂不可用则降级为放行并由本副本内存滑动窗兜底。
 */
export function createPostgresProxyRateLimiter(database: Database) {
  return async (
    claims: { tenantId: string; agentId: string },
    perMinute: number,
    nowMs: number,
  ): Promise<number> => {
    const windowMinute = Math.max(0, Math.floor(nowMs / 60_000));
    const retryAfter = Math.max(
      1,
      Math.ceil(((windowMinute + 1) * 60_000 - nowMs) / 1000),
    );
    const limit = Math.floor(perMinute);
    if (!Number.isFinite(limit) || limit <= 0) return retryAfter;
    const agentId = claims.agentId.trim();
    if (!agentId) return 0;

    try {
      const reserved = await runAsTenant(claims.tenantId, async () => {
        const rows = await database
          .insert(agentModelRateWindows)
          .values({
            tenantId: claims.tenantId,
            agentId,
            windowMinute,
            callCount: 1,
            updatedAt: new Date(nowMs),
          })
          .onConflictDoUpdate({
            target: [
              agentModelRateWindows.tenantId,
              agentModelRateWindows.agentId,
              agentModelRateWindows.windowMinute,
            ],
            set: {
              callCount: sql`${agentModelRateWindows.callCount} + 1`,
              updatedAt: new Date(nowMs),
            },
            setWhere: lt(agentModelRateWindows.callCount, limit),
          })
          .returning({ callCount: agentModelRateWindows.callCount });

        const admitted = rows[0];
        if (!admitted) return false;

        // 每个新分钟桶首次放行时顺手清理 2 分钟前的过期窗口行，保持表体积有界。
        if (admitted.callCount === 1 && windowMinute >= 2) {
          try {
            await database
              .delete(agentModelRateWindows)
              .where(
                and(
                  eq(agentModelRateWindows.tenantId, claims.tenantId),
                  lt(agentModelRateWindows.windowMinute, windowMinute - 2),
                ),
              );
          } catch {
            // 清理失败不影响本次已成功预留的准入结果。
          }
        }
        return true;
      });
      return reserved ? 0 : retryAfter;
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "agent-model-shared-rate-limit-fallback",
          error: String(error),
        }),
      );
      return 0;
    }
  };
}
