import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq } from "drizzle-orm";
import { Observable } from "rxjs";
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
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { onlyOnIdleThread } from "../src/threads/unattended-card";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 路线图 T-15 多副本高可用真实 PostgreSQL 集成测试（以 NOBYPASSRLS 应用角色执行）：
 * 1. 跨副本 `isRunning` 与 RLS 租户隔离：未入帧按 G01-E 抛 `TenantContextError`，同租户识别活跃运行，其他租户被 RLS 屏蔽，过期心跳视为未运行；
 * 2. 跨副本 `onlyOnIdleThread` 准入：另一副本正执行轮次时，本副本的空闲限定轮次立即拒绝为 `ThreadBusyError`；
 * 3. 跨副本 `stop` 经真实 PostgreSQL `LISTEN/NOTIFY`（`xiongbao_run_stop`）到达持有副本；
 * 4. 跨副本模型代理令牌吊销经真实 PostgreSQL `LISTEN/NOTIFY`（`xiongbao_proxy_revoke`）同步；
 * 5. `createPostgresProxyRateLimiter` 在并发请求下通过 `agent_model_rate_windows` 单条原子 UPSERT 严格预留每分钟配额并保持租户隔离；
 * 6. 本进程刚结束的轮次，最后一笔写入（存活行改 finished）还没落库时，`isRunning` 先等它落库再查存活行：
 *    落库后线程空闲，且服务器发起的下一轮不会抢在上一轮的快照之前落库。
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

test("本进程刚结束的轮次，最后一笔写入还在路上时，isRunning 等它落库再答：落库后线程空闲", async () => {
  /*
   * 外部员工排队的那一句回答跑完，电脑一回来就要接着开排队的轮次（`createAcpTurnStarter` 先问
   * `isRunning`）。上一轮在这里已经结束，只是它的存活行改 finished 的那笔写入还排在后面：那一刻
   * 存活行仍是新鲜的 running，被当成「另一副本正在跑」，排队轮次被退回队列，要等下一次心跳（20 秒）。
   * 所以 `isRunning` 先等本进程这条线程在途的最后一笔写入落库（有上限），再查存活行：落库后是
   * finished，线程空闲。不是把它排除掉：那样后一轮可能抢在它的快照前落库（见下一条）。
   * 这里用另一条连接锁住存活行，把最后一笔写入稳稳卡在半路，再问 `isRunning`。
   */
  const runner = new PostgresAgentRunner(database);
  const threadId = `ha-thread-ended-${suite}`;
  const runId = `ha-run-ended-${suite}`;
  let proceed!: () => void;
  const allowed = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  class GatedAgent extends AbstractAgent {
    constructor() {
      super({ agentId });
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        void allowed.then(() => {
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.complete();
        });
      });
    }
    override clone(): GatedAgent {
      return this;
    }
  }
  const ended = new Promise<void>((resolve, reject) => {
    runAsTenant(tenantA, () =>
      runner
        .run({
          threadId,
          agent: new GatedAgent(),
          input: {
            runId,
            threadId,
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
            messages: [
              { id: `m-${randomUUID()}`, role: "user", content: "排队的那句" },
            ],
          } as unknown as RunAgentInput,
        })
        .subscribe({ complete: resolve, error: reject }),
    );
  });
  const liveness = () =>
    runAsTenant(tenantA, () =>
      database
        .select({ status: threadRunLiveness.status })
        .from(threadRunLiveness)
        .where(eq(threadRunLiveness.runId, runId)),
    );
  // 轮次在跑：存活行已写下 running。
  for (
    let attempt = 0;
    attempt < 500 && (await liveness())[0]?.status !== "running";
    attempt++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await liveness()).toEqual([{ status: "running" }]);

  // 另一条连接锁住存活行：轮次结束时改 finished 的那笔写入会等在锁上。
  const locker = createDatabase(databaseUrl, { max: 1 });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holding = runAsTenant(tenantA, () =>
    locker.transaction(async (transaction) => {
      await transaction
        .select({ runId: threadRunLiveness.runId })
        .from(threadRunLiveness)
        .where(eq(threadRunLiveness.runId, runId))
        .for("update");
      locked();
      await released;
    }),
  );
  try {
    await isLocked;
    proceed();
    await ended;
    await new Promise((resolve) => setTimeout(resolve, 200));
    // 最后一笔写入确实还没落库，存活行仍是 running……
    expect(await whenRunPersisted(runId, 50)).toBe(false);
    expect(await liveness()).toEqual([{ status: "running" }]);
    // ……`isRunning` 不立即作答，等着那笔写入……
    let answer: boolean | undefined;
    const asked = runAsTenant(tenantA, () =>
      runner.isRunning({ threadId }),
    ).then((value) => {
      answer = value;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(answer).toBeUndefined();
    // ……落库后答：线程是空闲的。
    release();
    expect(await asked).toBe(false);
    expect(await liveness()).toEqual([{ status: "finished" }]);
  } finally {
    release();
    await holding;
    await locker.$client.close();
  }
  // 写入落库后存活行是 finished，线程仍是空闲的。
  expect(await whenRunPersisted(runId)).toBe(true);
  expect(await liveness()).toEqual([{ status: "finished" }]);
  expect(await runAsTenant(tenantA, () => runner.isRunning({ threadId }))).toBe(
    false,
  );
});

test("上一轮的快照还没落库时，服务器发起的下一轮等它：最终快照里两轮的消息都在", async () => {
  /*
   * 服务器自己起的轮次（设备结果回帖、卡片通知、外部员工排队续跑）先问 `isRunning`，空闲才起跑。
   * 上一轮 R1 的最后一笔写入（含 `messages_snapshot` 的 UPDATE，不带版本条件）若还在路上就放 R2
   * 起跑，R2 先落快照，R1 晚到的旧快照再把 R2 的消息盖掉。这里锁住 R1 的 `thread_runs` 行：R1 的
   * 中途冲刷（200 个事件一批）卡在它的 eventCount 上，最后一笔写入排在后面。
   */
  const runner = new PostgresAgentRunner(database);
  const threadId = `ha-thread-order-${suite}`;
  const r1 = `ha-run-order-1-${suite}`;
  const r2 = `ha-run-order-2-${suite}`;
  let proceed!: () => void;
  const allowed = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  class R1Agent extends AbstractAgent {
    constructor() {
      super({ agentId });
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        void allowed.then(() => {
          const messageId = `msg-r1-${suite}`;
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            role: "assistant",
          } as BaseEvent);
          for (let at = 0; at < 230; at++)
            subscriber.next({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId,
              delta: at === 0 ? "R1-ANSWER-MARK " : `${at} `,
            } as BaseEvent);
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId,
          } as BaseEvent);
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.complete();
        });
      });
    }
    override clone(): R1Agent {
      return this;
    }
  }
  class R2Agent extends AbstractAgent {
    constructor() {
      super({ agentId });
    }
    override run(input: RunAgentInput): Observable<BaseEvent> {
      return new Observable<BaseEvent>((subscriber) => {
        const messageId = `msg-r2-${suite}`;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: "R2-ANSWER-MARK",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_END,
          messageId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.complete();
      });
    }
    override clone(): R2Agent {
      return this;
    }
  }
  const inputOf = (runId: string, messages: unknown[]) =>
    ({
      runId,
      threadId,
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages,
    }) as unknown as RunAgentInput;
  const ended1 = new Promise<void>((resolve, reject) => {
    runAsTenant(tenantA, () =>
      runner
        .run({
          threadId,
          agent: new R1Agent(),
          input: inputOf(r1, [
            { id: `u-${suite}`, role: "user", content: "先答这一句" },
          ]),
        })
        .subscribe({ complete: resolve, error: reject }),
    );
  });
  const liveness = () =>
    runAsTenant(tenantA, () =>
      database
        .select({ status: threadRunLiveness.status })
        .from(threadRunLiveness)
        .where(eq(threadRunLiveness.runId, r1)),
    );
  for (
    let attempt = 0;
    attempt < 500 && (await liveness())[0]?.status !== "running";
    attempt++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await liveness()).toEqual([{ status: "running" }]);

  const locker = createDatabase(databaseUrl, { max: 1 });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holding = runAsTenant(tenantA, () =>
    locker.transaction(async (transaction) => {
      await transaction
        .select({ id: threadRuns.id })
        .from(threadRuns)
        .where(eq(threadRuns.id, r1))
        .for("update");
      locked();
      await released;
    }),
  );
  const snapshot = async () =>
    JSON.stringify(
      (
        await runAsTenant(tenantA, () =>
          database
            .select({ messages: threads.messagesSnapshot })
            .from(threads)
            .where(eq(threads.id, threadId)),
        )
      )[0]?.messages ?? null,
    );
  let r2Started = false;
  try {
    await isLocked;
    proceed();
    await ended1;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await whenRunPersisted(r1, 50)).toBe(false);

    // 服务器发起的下一轮：线程空闲才起跑（queued-results、card-turns、外部员工排队续跑都这样问）。
    const second = (async () => {
      if (await runAsTenant(tenantA, () => runner.isRunning({ threadId })))
        return false;
      r2Started = true;
      const history = runAsTenant(tenantA, () =>
        runner.getThreadMessages(threadId),
      );
      // As a server-started turn hands its agent the thread (`createAcpTurnStarter`).
      const agent = new R2Agent();
      agent.threadId = threadId;
      agent.setMessages(history);
      await new Promise<void>((resolve, reject) => {
        runAsTenant(tenantA, () =>
          runner
            .run({
              threadId,
              agent,
              input: inputOf(r2, history as unknown[]),
            })
            .subscribe({ complete: resolve, error: reject }),
        );
      });
      return whenRunPersisted(r2);
    })();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // R1 的快照还卡着：R2 没有起跑。
    expect(r2Started).toBe(false);
    release();
    expect(await second).toBe(true);
  } finally {
    release();
    await holding;
    await locker.$client.close();
  }
  expect(await whenRunPersisted(r1)).toBe(true);
  // R1 先落快照、R2 后落：两轮的回答都在。
  const final = await snapshot();
  expect(final).toContain("R1-ANSWER-MARK");
  expect(final).toContain("R2-ANSWER-MARK");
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
