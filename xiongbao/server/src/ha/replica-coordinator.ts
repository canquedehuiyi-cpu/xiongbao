import { randomUUID } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import postgres from "postgres";
import type { Database } from "../db/client";
import { modelTokenCalls } from "../db/schema";
import { runAsTenant } from "../tenant/context";

/**
 * 多副本高可用协调器（路线图 T-15）：
 *
 * 复用现有 PostgreSQL `LISTEN/NOTIFY` 机制（零 Redis 外部依赖），在多副本部署下同步原本仅存在于单进程内存中的控制信号：
 * 1. `xiongbao_run_stop`：当「停止」请求落到未持有该轮次的副本时，通过 NOTIFY 广播给持有轮次的副本立即中止；
 * 2. `xiongbao_proxy_revoke`：外部编码代理（Codex / Claude Code）的模型代理短令牌吊销实时广播到全部副本；
 * 3. `createPostgresProxyRateLimiter`：基于现有 `model_token_calls` 的 `(tenant_id, started_at DESC)` 索引实现跨副本每分钟调用频控。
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
};

export type ProxyRevokeSignal = {
  tenantId: string;
  agentId: string;
  cutoffMs: number;
};

type WireRunStop = {
  v: 1;
  origin: string;
  tenantId: string;
  threadId: string;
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
  const { v, origin, tenantId, threadId } = parsed as Record<string, unknown>;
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
  return { origin, tenantId: tenantId.trim(), threadId: threadId.trim() };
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
    void Promise.resolve(
      handlers.onRemoteStop({
        tenantId: parsed.tenantId,
        threadId: parsed.threadId,
      }),
    ).catch((error) => {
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
 * 基于 `model_token_calls`（`model_token_calls_time_idx` 索引 + 租户 RLS）的跨副本每分钟频控检查。
 * 返回需等待的秒数（`0` 表示放行）。若数据库查询暂不可用则降级为放行，交由本副本内存滑动窗兜底。
 */
export function createPostgresProxyRateLimiter(database: Database) {
  return async (
    claims: { tenantId: string; agentId: string },
    perMinute: number,
    nowMs: number,
  ): Promise<number> => {
    const windowStart = new Date(nowMs - 60_000);
    try {
      const [row] = await runAsTenant(claims.tenantId, () =>
        database
          .select({
            count: sql<number>`count(*)::int`,
            oldest: sql<
              Date | string | null
            >`min(${modelTokenCalls.startedAt})`,
          })
          .from(modelTokenCalls)
          .where(
            and(
              eq(modelTokenCalls.tenantId, claims.tenantId),
              eq(modelTokenCalls.agentId, claims.agentId),
              gte(modelTokenCalls.startedAt, windowStart),
            ),
          ),
      );
      const count = Number(row?.count ?? 0);
      if (count < perMinute) return 0;
      const oldestMs =
        row?.oldest instanceof Date
          ? row.oldest.getTime()
          : typeof row?.oldest === "string"
            ? Date.parse(row.oldest)
            : Number.NaN;
      if (!Number.isFinite(oldestMs)) return 1;
      return Math.max(1, Math.ceil((60_000 - (nowMs - oldestMs)) / 1000));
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
