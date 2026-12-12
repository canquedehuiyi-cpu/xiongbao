import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq } from "drizzle-orm";
import type { Observable } from "rxjs";
import { createAgentModelTokens } from "../src/agents/model-proxy/token";
import { createDatabase } from "../src/db/client";
import {
  agentModelRateWindows,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
} from "../src/db/schema";
import {
  createPostgresProxyRateLimiter,
  startReplicaCoordinator,
} from "../src/ha/replica-coordinator";
import { runAsTenant, TenantContextError } from "../src/tenant/context";
import {
  PostgresAgentRunner,
  ThreadBusyError,
} from "../src/threads/postgres-runner";
import { onlyOnIdleThread } from "../src/threads/unattended-card";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 路线图 T-15 多副本高可用真实 PostgreSQL 集成测试（以 NOBYPASSRLS 应用角色执行）：
 * 1. 跨副本 `isRunning` 与 RLS 租户隔离：未入帧按 G01-E 抛 `TenantContextError`，同租户识别活跃运行，其他租户被 RLS 屏蔽，过期心跳视为未运行；
 * 2. 跨副本 `onlyOnIdleThread` 准入：另一副本正执行轮次时，本副本的空闲限定轮次立即拒绝为 `ThreadBusyError`；
 * 3. 跨副本 `stop` 经真实 PostgreSQL `LISTEN/NOTIFY`（`xiongbao_run_stop`）到达持有副本；
 * 4. 跨副本模型代理令牌吊销经真实 PostgreSQL `LISTEN/NOTIFY`（`xiongbao_proxy_revoke`）同步；
 * 5. `createPostgresProxyRateLimiter` 在并发请求下通过 `agent_model_rate_windows` 单条原子 UPSERT 严格预留每分钟配额并保持租户隔离。
 */

const databaseUrl = testDatabaseUrl();
const database = createDatabase(databaseUrl, TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenantA = `ha-a-${suite}`;
const tenantB = `ha-b-${suite}`;
const threadLive = `ha-thread-live-${suite}`;
const threadStale = `ha-thread-stale-${suite}`;
const runLive = `ha-run-live-${suite}`;
const runStale = `ha-run-stale-${suite}`;
const agentId = `ha-agent-${suite}`;
const KEY = "ha-int-encryption-key-0123456789abcdef";

class NeverRunsAgent extends AbstractAgent {
  constructor() {
    super({ agentId });
  }
  override run(): Observable<BaseEvent> {
    throw new Error("onlyOnIdleThread must reject before agent.run()");
  }
  override clone(): NeverRunsAgent {
    return this;
  }
}

beforeAll(async () => {
  await runAsTenant(tenantA, async () => {
    await database
      .insert(users)
      .values({ id: tenantA, email: `${tenantA}@example.test` });
    await database.insert(threads).values([
      { id: threadLive, tenantId: tenantA, agentId },
      { id: threadStale, tenantId: tenantA, agentId },
    ]);
    await database.insert(threadRuns).values([
      { id: runLive, threadId: threadLive, agentId, eventCount: 1 },
      { id: runStale, threadId: threadStale, agentId, eventCount: 1 },
    ]);
    await database.insert(threadRunLiveness).values([
      {
        runId: runLive,
        tenantId: tenantA,
        status: "running",
        heartbeatAt: new Date(),
      },
      {
        runId: runStale,
        tenantId: tenantA,
        status: "running",
        heartbeatAt: new Date(Date.now() - 10 * 60_000),
      },
    ]);
  });
  await runAsTenant(tenantB, () =>
    database
      .insert(users)
      .values({ id: tenantB, email: `${tenantB}@example.test` }),
  );
});

afterAll(async () => {
  try {
    await runAsTenant(tenantA, async () => {
      await database
        .delete(agentModelRateWindows)
        .where(eq(agentModelRateWindows.tenantId, tenantA));
      await database.delete(threads).where(eq(threads.tenantId, tenantA));
      await database.delete(users).where(eq(users.id, tenantA));
    });
    await runAsTenant(tenantB, async () => {
      await database
        .delete(agentModelRateWindows)
        .where(eq(agentModelRateWindows.tenantId, tenantB));
      await database.delete(users).where(eq(users.id, tenantB));
    });
  } catch {
    // Best-effort cleanup so a prior failure never masks test output.
  }
  await database.$client.close();
});

test("跨副本 isRunning、onlyOnIdleThread 准入与跨租户 RLS 隔离", async () => {
  const runnerB = new PostgresAgentRunner(database);

  // 未进入租户帧：遵循 G01-E 不变量直接抛出 TenantContextError，避免静默查空
  await expect(runnerB.isRunning({ threadId: threadLive })).rejects.toThrow(
    TenantContextError,
  );

  // 同租户 A（副本 B 从未在内存中见过 threadLive）：通过 thread_run_liveness 识别活跃运行
  expect(
    await runAsTenant(tenantA, () =>
      runnerB.isRunning({ threadId: threadLive }),
    ),
  ).toBe(true);

  // 心跳已过期的僵尸行不视为运行中
  expect(
    await runAsTenant(tenantA, () =>
      runnerB.isRunning({ threadId: threadStale }),
    ),
  ).toBe(false);

  // 另一租户 B 查询租户 A 的活跃线程：PostgreSQL RLS 严格屏蔽，返回 false
  expect(
    await runAsTenant(tenantB, () =>
      runnerB.isRunning({ threadId: threadLive }),
    ),
  ).toBe(false);

  // 跨副本 onlyOnIdleThread 准入：副本 B 必须以 ThreadBusyError 拒绝在 threadLive 上开新轮
  const rejected = await runAsTenant(tenantA, () =>
    onlyOnIdleThread(
      () =>
        new Promise<unknown>((resolve) => {
          runnerB
            .run({
              threadId: threadLive,
              agent: new NeverRunsAgent(),
              input: {
                runId: `ha-nudge-${suite}`,
                threadId: threadLive,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
                messages: [
                  { id: `m-${randomUUID()}`, role: "user", content: "催办" },
                ],
              } as unknown as RunAgentInput,
            })
            .subscribe({
              next: () => resolve("unexpected-next"),
              complete: () => resolve("unexpected-complete"),
              error: (err) => resolve(err),
            });
        }),
    ),
  );
  expect(rejected).toBeInstanceOf(ThreadBusyError);
});

test("双副本真实 PostgreSQL LISTEN/NOTIFY：跨副本 stop 转发与模型代理令牌吊销广播", async () => {
  const stopsReceivedOnA: Array<{ tenantId: string; threadId: string }> = [];
  let resolveStopA!: () => void;
  const stopArrivedOnA = new Promise<void>((resolve) => {
    resolveStopA = resolve;
  });

  let resolveRevokeB!: () => void;
  const revokeArrivedOnB = new Promise<void>((resolve) => {
    resolveRevokeB = resolve;
  });

  const tokensB = createAgentModelTokens({ encryptionKey: KEY });

  const coordA = await startReplicaCoordinator(databaseUrl, {
    replicaId: `replica-a-${suite}`,
    onRemoteStop: (signal) => {
      stopsReceivedOnA.push(signal);
      if (signal.threadId === threadLive) resolveStopA();
    },
  });
  const coordB = await startReplicaCoordinator(databaseUrl, {
    replicaId: `replica-b-${suite}`,
    onRemoteProxyRevoke: (signal) => {
      tokensB.applyRemoteRevoke(signal);
      if (signal.agentId === agentId) resolveRevokeB();
    },
  });

  const tokensA = createAgentModelTokens({
    encryptionKey: KEY,
    onRevoke: (event) => {
      void coordA.publishProxyRevoke(database, event);
    },
  });

  try {
    // 1. 副本 B 对副本 A 正在执行的 threadLive 发起 stop -> 经 PG NOTIFY 到达副本 A
    const runnerB = new PostgresAgentRunner(
      database,
      undefined,
      undefined,
      undefined,
      {
        publishRemoteStop: (target) => coordB.publishRunStop(database, target),
      },
    );
    const stopped = await runAsTenant(tenantA, () =>
      runnerB.stop({ threadId: threadLive }),
    );
    expect(stopped).toBe(true);

    await Promise.race([
      stopArrivedOnA,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("remote stop timed out")), 5_000),
      ),
    ]);
    expect(stopsReceivedOnA).toContainEqual({
      tenantId: tenantA,
      threadId: threadLive,
    });

    // 2. 副本 A 吊销外部员工短令牌 -> 经 PG NOTIFY 实时传播到副本 B
    const issued = tokensA.issue({
      tenantId: tenantA,
      agentId,
      threadId: threadLive,
    });
    expect(tokensB.verify(issued.token)?.agentId).toBe(agentId);

    tokensA.revoke({ tenantId: tenantA, agentId });
    await Promise.race([
      revokeArrivedOnB,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("remote revoke timed out")), 5_000),
      ),
    ]);
    expect(tokensB.verify(issued.token)).toBeNull();
  } finally {
    await Promise.all([coordA.stop(), coordB.stop()]);
  }
});

test("createPostgresProxyRateLimiter 并发原子预留配额并按租户隔离", async () => {
  const rateLimit = createPostgresProxyRateLimiter(database);
  const minuteStart = Math.floor(Date.now() / 60_000) * 60_000;
  const at15s = minuteStart + 15_000;

  // 两个副本在同一毫秒并发请求，perMinute = 2，发 4 个并发只能严格放行 2 个，其余 2 个立即返回约 45 秒等待
  const burst = await Promise.all([
    rateLimit({ tenantId: tenantA, agentId }, 2, at15s),
    rateLimit({ tenantId: tenantA, agentId }, 2, at15s),
    rateLimit({ tenantId: tenantA, agentId }, 2, at15s),
    rateLimit({ tenantId: tenantA, agentId }, 2, at15s),
  ]);
  const admitted = burst.filter((wait) => wait === 0);
  const rejected = burst.filter((wait) => wait > 0);
  expect(admitted).toHaveLength(2);
  expect(rejected).toHaveLength(2);
  for (const wait of rejected) {
    expect(wait).toBeGreaterThanOrEqual(44);
    expect(wait).toBeLessThanOrEqual(46);
  }

  // 另一租户 B 同 agentId 在同一分钟不受租户 A 预留影响
  expect(await rateLimit({ tenantId: tenantB, agentId }, 1, at15s)).toBe(0);
  expect(await rateLimit({ tenantId: tenantB, agentId }, 1, at15s)).toBe(45);

  // 进入下一个分钟窗口后租户 A 自动获得新配额，且 3 分钟后自动清理旧桶
  const nextMinute = minuteStart + 60_000;
  expect(await rateLimit({ tenantId: tenantA, agentId }, 1, nextMinute)).toBe(
    0,
  );
  const laterMinute = minuteStart + 4 * 60_000;
  expect(await rateLimit({ tenantId: tenantA, agentId }, 1, laterMinute)).toBe(
    0,
  );
  const remaining = await runAsTenant(tenantA, () =>
    database
      .select({ windowMinute: agentModelRateWindows.windowMinute })
      .from(agentModelRateWindows)
      .where(eq(agentModelRateWindows.tenantId, tenantA)),
  );
  expect(remaining.map((r) => r.windowMinute)).toEqual([
    Math.floor(laterMinute / 60_000),
  ]);
});
