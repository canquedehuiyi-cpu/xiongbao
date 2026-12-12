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
import { createDatabase } from "../src/db/client";
import {
  threadRunLiveness,
  threadRuns,
  threads,
  users,
} from "../src/db/schema";
import { runAsTenant } from "../src/tenant/context";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 审计 F02：本进程刚结束的轮次，最后一笔写入（含线程的 `messages_snapshot`，不带版本条件）还在路上时，
 * 服务器发起的下一轮先问 `isRunning`，要等那笔写入落库才起跑，否则上一轮晚到的旧快照会盖掉下一轮的消息。
 *
 * 文件名须排在 `local-threads.test.ts` 之前：那个文件把 `@copilotkit/runtime/v2` 换成一个不跑轮次的替身，
 * 换掉之后在同一个分片进程里一直有效。这里断言的是真实运行时写进快照的消息，排在它后面就只能读到 `[]`
 * （`durable-runs.integration.test.ts` 也是这样排的）。
 */

const databaseUrl = testDatabaseUrl();
const database = createDatabase(databaseUrl, TEST_POOL);
const suite = randomUUID().slice(0, 8);
const tenantA = `ha-order-${suite}`;
const agentId = `ha-order-agent-${suite}`;

beforeAll(async () => {
  await runAsTenant(tenantA, () =>
    database
      .insert(users)
      .values({ id: tenantA, email: `${tenantA}@example.test` }),
  );
});

afterAll(async () => {
  try {
    await runAsTenant(tenantA, async () => {
      await database.delete(threads).where(eq(threads.tenantId, tenantA));
      await database.delete(users).where(eq(users.id, tenantA));
    });
  } catch {
    // Best-effort cleanup so a prior failure never masks test output.
  }
  await database.$client.close();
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
