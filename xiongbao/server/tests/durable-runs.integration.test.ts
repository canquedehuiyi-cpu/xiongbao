import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { and, asc, eq, sql } from "drizzle-orm";
import { type Observable, ReplaySubject } from "rxjs";
import { createDatabase } from "../src/db/client";
import {
  phoneTasks,
  tasks,
  threadRunEvents,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  workItems,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { createPhoneTaskRunner } from "../src/phone-tasks/runner";
import { createPhoneTaskStore } from "../src/phone-tasks/store";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createQuotaService } from "../src/quota/limits";
import {
  INTERRUPTED_CALL,
  INTERRUPTED_NOTICE,
  interruptStaleRuns,
  TURN_INTERRUPTED_EVENT,
} from "../src/recovery/interrupted-runs";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsClaimedTenant, runAsTenant } from "../src/tenant/context";
import {
  type SignedInWith,
  withSignInFrame,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import {
  PostgresAgentRunner,
  ThreadUnavailableError,
} from "../src/threads/postgres-runner";
import { compactRunEvents } from "../src/threads/run-event-compaction";
import {
  FLUSH_EVERY_EVENTS,
  FLUSH_EVERY_MS,
  RunEventWriter,
} from "../src/threads/run-event-writer";
import { asPersonChat } from "../src/threads/unattended-card";
import { createWorkQueue } from "../src/work/queue";
import {
  configureSignIn,
  NOT_STARTED_CUT_REASON,
  QUEUED_CUT_REASON,
  stopQueuedTurns,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * A long turn is written while it runs, and a turn the process died in is closed, not replayed
 * (期九·二).
 *
 * The file is named to sort before `local-threads.test.ts`, which replaces the runtime for the files after it
 * in a shard; these tests run turns through the real one.
 *
 * What is real: the thread runner and its database, the writer, the sweep. What is scripted: the agent
 * whose stream the runner follows, so a test decides when events arrive and when the turn ends.
 */

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const people: string[] = [];

afterAll(async () => {
  for (const id of people)
    await runAsTenant("platform", () =>
      database.delete(users).where(eq(users.id, id)),
    );
  await database.$client.end();
});

async function person(label: string): Promise<string> {
  const id = `rd-${suite}-${label}`;
  await runAsTenant(id, () =>
    database.insert(users).values({ id, email: `${id}@rd.test`, name: label }),
  );
  people.push(id);
  return id;
}

const until = async (check: () => Promise<boolean>, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting");
};

const rowsOf = (tenant: string, runId: string) =>
  runAsTenant(tenant, () =>
    database
      .select({ seq: threadRunEvents.seq, event: threadRunEvents.event })
      .from(threadRunEvents)
      .where(eq(threadRunEvents.runId, runId))
      .orderBy(asc(threadRunEvents.seq)),
  );

const headerOf = async (tenant: string, runId: string) => {
  const [row] = await runAsTenant(tenant, () =>
    database
      .select({
        status: threadRunLiveness.status,
        eventCount: threadRuns.eventCount,
      })
      .from(threadRuns)
      .leftJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
      .where(eq(threadRuns.id, runId)),
  );
  // A turn with no row of liveness is a finished one.
  return row && { ...row, status: row.status ?? "finished" };
};

/** An agent whose stream is whatever the test pushes into it. */
class Scripted extends AbstractAgent {
  readonly stream = new ReplaySubject<BaseEvent>();
  run(): Observable<BaseEvent> {
    return this.stream.asObservable();
  }
  override abortRun(): void {
    this.stream.complete();
  }
}

const textTurn = (threadId: string, runId: string, deltas: number) => {
  const events: BaseEvent[] = [
    { type: EventType.RUN_STARTED, threadId, runId } as BaseEvent,
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m0",
      role: "assistant",
    } as BaseEvent,
  ];
  for (let n = 0; n < deltas; n += 1)
    events.push({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m0",
      delta: `d${n} `,
    } as BaseEvent);
  events.push({
    type: EventType.TEXT_MESSAGE_END,
    messageId: "m0",
  } as BaseEvent);
  return events;
};

const toolStep = (n: number, answered = true): BaseEvent[] => [
  {
    type: EventType.TOOL_CALL_START,
    toolCallId: `c${n}`,
    toolCallName: "computer_run_command",
  } as BaseEvent,
  {
    type: EventType.TOOL_CALL_ARGS,
    toolCallId: `c${n}`,
    delta: JSON.stringify({ command: `echo ${n}` }),
  } as BaseEvent,
  { type: EventType.TOOL_CALL_END, toolCallId: `c${n}` } as BaseEvent,
  ...(answered
    ? [
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: `r${n}`,
          toolCallId: `c${n}`,
          role: "tool",
          content: JSON.stringify({ ok: true, n }),
        } as BaseEvent,
      ]
    : []),
];

/** Runs a scripted turn through the real runner; the caller pushes events and ends it. */
function start(runner: PostgresAgentRunner, tenant: string, threadId: string) {
  const runId = `run-${randomUUID().slice(0, 8)}`;
  const agent = new Scripted();
  agent.agentId = "worker";
  agent.threadId = threadId;
  const user = { id: `u-${runId}`, role: "user", content: "go" } as Message;
  agent.setMessages([user]);
  const seen: BaseEvent[] = [];
  let ended = false;
  let refused: unknown;
  const finished = new Promise<void>((resolve) => {
    runAsTenant(tenant, () =>
      runner
        .run({
          threadId,
          agent,
          input: {
            runId,
            threadId,
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
            messages: [user],
          } as unknown as RunAgentInput,
        })
        .subscribe({
          next: (event) => seen.push(event),
          complete: () => {
            ended = true;
            resolve();
          },
          error: (error) => {
            refused = error;
            resolve();
          },
        }),
    );
  });
  return {
    runId,
    seen,
    push: (events: BaseEvent[]) => {
      for (const event of events) agent.stream.next(event);
    },
    end: async () => {
      agent.stream.next({
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
      } as BaseEvent);
      agent.stream.complete();
      await finished;
    },
    get ended() {
      return ended;
    },
    get refused() {
      return refused;
    },
  };
}

test("停下一个租户的全部轮次：他的两个对话都停，别人的照跑", async () => {
  const [gone, other] = [await person("gone"), await person("other")];
  const runner = new PostgresAgentRunner(database);
  const mine = ["a", "b"].map((name) => {
    const threadId = `thread-stop-${name}-${suite}`;
    const turn = start(runner, gone, threadId);
    turn.push(textTurn(threadId, turn.runId, 2));
    return turn;
  });
  const threadId = `thread-stop-other-${suite}`;
  const theirs = start(runner, other, threadId);
  theirs.push(textTurn(threadId, theirs.runId, 2));
  await until(async () =>
    [...mine, theirs].every((turn) => turn.seen.length > 0),
  );

  expect(await runner.stopTenant(gone)).toBe(2);
  await until(async () => mine.every((turn) => turn.ended));
  expect(theirs.ended).toBe(false);
  await theirs.end();
  expect(await runner.stopTenant(other)).toBe(0);
});

test("停用时已经收下、还没跑起来的一轮不会再跑：停的那一下还看不到它，别人的照跑", async () => {
  const [gone, other] = [await person("late"), await person("late-other")];
  const asked: string[] = [];
  const gate = Promise.withResolvers<void>();
  const runner = new PostgresAgentRunner(
    database,
    undefined,
    undefined,
    undefined,
    undefined,
    async (_agentId, { ownerUserId }) => {
      asked.push(ownerUserId);
      await gate.promise;
      return null;
    },
  );
  const begin = (owner: string) => {
    const threadId = `thread-late-${owner}`;
    const turn = start(runner, owner, threadId);
    turn.push(textTurn(threadId, turn.runId, 2));
    return turn;
  };
  const [stopped, theirs] = [begin(gone), begin(other)] as const;
  await until(async () => asked.length === 2);

  await suspendTenant(database, gone, { id: "account" });
  await runner.stopTenant(gone);
  gate.resolve();
  await until(async () => theirs.seen.length > 0);
  await until(async () => stopped.refused !== undefined);
  expect(stopped.refused).toBeInstanceOf(ThreadUnavailableError);
  expect(stopped.seen).toEqual([]);
  await theirs.end();
  // 什么都没为它写下；照跑的那一轮写了，说明查得到。
  await until(async () => (await rowsOf(other, theirs.runId)).length > 0);
  expect(await rowsOf(gone, stopped.runId)).toEqual([]);
  await restoreTenant(database, gone);
});

test("停用时正在登记任务卡的一轮：停的那一下就记住了，不再跑起来，卡也收尾", async () => {
  const gone = await person("carding");
  const board = createTaskProjector(database);
  const [reached, gate] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const runner = new PostgresAgentRunner(database, {
    ...board,
    opened: async (input) => {
      reached.resolve();
      await gate.promise;
      return board.opened(input);
    },
  });
  const threadId = `thread-carding-${suite}`;
  const turn = start(runner, gone, threadId);
  turn.push(textTurn(threadId, turn.runId, 2));
  await reached.promise;

  await suspendTenant(database, gone, { id: "account" });
  expect(await runner.stopTenant(gone)).toBe(1);
  gate.resolve();
  await until(async () => turn.ended, 2_000);
  const cards = () =>
    runAsTenant(gone, () =>
      database
        .select({ status: tasks.status })
        .from(tasks)
        .where(eq(tasks.runRef, turn.runId)),
    );
  await until(async () => (await cards())[0]?.status !== "running");
  expect(await cards()).toHaveLength(1);
  await restoreTenant(database, gone);
});

test("停的那一下没有通知到这个副本，正在跑的一轮自己也会发现，别人的照跑", async () => {
  const [gone, other] = [await person("unheard"), await person("unheard-2")];
  const runner = new PostgresAgentRunner(database);
  const begin = (owner: string) => {
    const threadId = `thread-unheard-${owner}`;
    const turn = start(runner, owner, threadId);
    turn.push(textTurn(threadId, turn.runId, 2));
    return turn;
  };
  const [stopped, theirs] = [begin(gone), begin(other)] as const;
  await until(async () => stopped.seen.length > 0);
  await suspendTenant(database, gone, { id: "account" });
  await until(async () => stopped.ended, FLUSH_EVERY_MS * 2);
  expect(theirs.ended).toBe(false);
  await theirs.end();
  await restoreTenant(database, gone);
}, 20_000);

/** 绑过熊宝账号的老用户；`cut` 把这条登录断开，人不停。 */
async function linked(label: string) {
  const id = await person(label);
  const set = (disabled: boolean) =>
    runAsTenant(id, async () => {
      await database
        .insert(xiongbaoAccountLinks)
        .values({ userId: id, accountId: id, userName: "小王", disabled })
        .onConflictDoUpdate({
          target: xiongbaoAccountLinks.userId,
          set: { disabled },
        });
    });
  await set(false);
  return { id, cut: () => set(true), restore: () => set(false) };
}

test("绑定的老用户只断开熊宝：那一刻刚要开跑的，凭邮箱来的照跑，熊宝的和说不清的都不跑；断开以后从聊天软件来的照常", async () => {
  const who = await linked("linked");
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let asked = 0;
  // 进门时先问有没有断开，问到了才看是凭哪种登录来的：看过了，就是断开之前到的。
  const arrived = new Set<string>();
  const runner = new PostgresAgentRunner(
    database,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      asked += 1;
      await gates[asked <= 3 ? 0 : 1]?.promise;
      return null;
    },
  );
  const begin = (via: SignedInWith, label: string) =>
    withWorkSignIn(
      who.id,
      via,
      () => {
        const threadId = `thread-${label}-${who.id}`;
        const turn = start(runner, who.id, threadId);
        turn.push(textTurn(threadId, turn.runId, 2));
        return turn;
      },
      async () => {
        arrived.add(label);
        return false;
      },
    );
  const [mail, bear, unknown] = [
    begin("own", "mail"),
    begin("xiongbao", "bear"),
    begin("unknown", "unknown"),
  ];
  await until(async () => asked === 3 && arrived.size === 3);
  await who.cut();
  await runner.stopTenant(who.id, { keepOwn: true });
  gates[0]?.resolve();
  await until(async () => mail.seen.length > 0);
  await until(async () => (bear.refused && unknown.refused) !== undefined);
  for (const turn of [bear, unknown]) {
    expect(turn.refused).toBeInstanceOf(ThreadUnavailableError);
    expect(turn.seen).toEqual([]);
  }

  const late = begin("unknown", "late");
  gates[1]?.resolve();
  await until(async () => late.seen.length > 0);
  // 过一次心跳，照跑的还在。
  await Bun.sleep(FLUSH_EVERY_MS + 500);
  expect([mail.ended, late.ended]).toEqual([false, false]);
  await mail.end();
  await late.end();
}, 20_000);

test("删掉正在跑的手机任务：停稳时又存回来的对话也删掉；只取消没删的留着", async () => {
  const who = await linked("phone-delete");
  /** 设了的话，开跑之前先停在这里。 */
  let door: Promise<void> | undefined;
  const turns = new PostgresAgentRunner(
    database,
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      await door;
      return null;
    },
  );
  const phoneStore = createPhoneTaskStore({
    database,
    quota: createQuotaService(database),
    config: {
      perDay: new Map([["default", 9]]),
      maxActive: 9,
      retentionDays: 7,
    },
    forget: (threadId) => turns.forget(threadId),
  });
  const begun = new Map<string, ReturnType<typeof start>>();
  const phone = createPhoneTaskRunner({
    store: phoneStore,
    queue: createWorkQueue(database),
    owner: `phone-delete-${suite}`,
    // 和真的一样：一取消就答，对话过一会儿才停下。
    runTurn: ({ threadId, signal }) => {
      const turn = start(turns, who.id, threadId);
      turn.push(textTurn(threadId, turn.runId, 2));
      begun.set(threadId, turn);
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => {
          setTimeout(() => void turn.end(), 300);
          reject(new Error("The headless turn was cancelled."));
        }),
      );
    },
    windDown: (threadId) => turns.windDown(threadId),
    webTools: async () => [],
    isRevoked: async () => false,
    config: { enabled: true, timeoutMs: 20_000, webCalls: 1 },
  });
  const running = async (through = true) => {
    const { task } = await phoneStore.create(who.id, {
      requestId: randomUUID(),
      kind: "document",
      request: "写一份",
    });
    await phone.kick(who.id, task.id);
    const threadId = `phone-task-${task.id}-1`;
    await until(async () => {
      const turn = begun.get(threadId);
      return turn !== undefined && (!through || turn.seen.length > 0);
    });
    return { id: task.id, threadId };
  };
  const kept = () =>
    runAsTenant(who.id, async () =>
      (
        await database
          .select({ id: threads.id })
          .from(threads)
          .where(eq(threads.tenantId, who.id))
      ).map(({ id }) => id),
    );
  const [deleted, cancelled] = [await running(), await running()];
  await phone.cancel(who.id, deleted.id);
  await phoneStore.purge(who.id, deleted.id);
  await phone.cancel(who.id, cancelled.id);
  await phone.idle();
  // 答「删好了」的时候它还在写；都收尾了才算跑完。
  expect(begun.get(deleted.threadId)?.ended).toBe(true);
  expect(await kept()).toEqual([cancelled.threadId]);
  // 内存里也没有了：网页那边是从内存里答的。
  const inMemory = () =>
    runAsTenant(who.id, async () => [
      turns.listThreads().map(({ id }) => id),
      turns.getThreadMessages(deleted.threadId).length,
      turns.getThreadMessages(cancelled.threadId).length > 0,
    ]);
  expect(await inMemory()).toEqual([[cancelled.threadId], 0, true]);

  // 还没跑起来就删：等它到了也不开跑，不拿删掉的要求去问模型。
  const opened = Promise.withResolvers<void>();
  door = opened.promise;
  const arriving = await running(false);
  await phone.cancel(who.id, arriving.id);
  await phoneStore.purge(who.id, arriving.id);
  await Bun.sleep(200);
  opened.resolve();
  await phone.idle();
  const late = begun.get(arriving.threadId);
  await until(async () => late?.refused !== undefined || late?.ended === true);
  expect(late?.refused).toBeInstanceOf(ThreadUnavailableError);
  expect(late?.seen).toEqual([]);
  expect(await kept()).toEqual([cancelled.threadId]);
  await runAsTenant(who.id, () =>
    database.delete(phoneTasks).where(eq(phoneTasks.ownerUserId, who.id)),
  );
}, 20_000);

test("断开前就排着队的：断开以后轮到了不跑，账号恢复了也不跑；一项里还没轮到的员工也不跑；断开以后才排进来的照常", async () => {
  const who = await linked("linked-queued");
  const runner = new PostgresAgentRunner(database);
  configureSignIn({ database });
  const offer = async () => {
    const item = { kind: "group.turn", key: randomUUID(), tenantId: who.id };
    await runAsTenant(who.id, () =>
      database.insert(workItems).values({ ...item, payload: { text: "看看" } }),
    );
    return item;
  };
  const turnOf = (item: Awaited<ReturnType<typeof offer>>) => {
    const threadId = `thread-queued-${randomUUID()}`;
    const turn = start(runner, who.id, threadId);
    turn.push(textTurn(threadId, turn.runId, 2));
    return { item, turn };
  };
  try {
    const [waiting, underWay] = [await offer(), await offer()];
    await runAsClaimedTenant(underWay, who.id, async () => {
      const first = turnOf(underWay).turn;
      await until(async () => first.seen.length > 0);
      await runAsTenant(who.id, () =>
        database.transaction(async (tx) => {
          await tx
            .update(xiongbaoAccountLinks)
            .set({ disabled: true })
            .where(eq(xiongbaoAccountLinks.userId, who.id));
          await stopQueuedTurns(tx, who.id);
        }),
      );
      await runner.stopTenant(who.id, { keepOwn: true });
      await until(async () => first.ended);
      const second = turnOf(underWay).turn;
      await until(async () => second.refused !== undefined);
      expect(second.refused).toBeInstanceOf(ThreadUnavailableError);
      expect(second.seen).toEqual([]);
    });
    // 账号恢复以后再轮到，也不接着做。
    for (const restored of [false, true]) {
      if (restored) await who.restore();
      await runAsClaimedTenant(waiting, who.id, async () => {
        const { turn } = turnOf(waiting);
        await until(async () => turn.refused !== undefined);
        expect(turn.refused).toBeInstanceOf(ThreadUnavailableError);
        expect((turn.refused as Error).message).toBe(QUEUED_CUT_REASON);
        expect(turn.seen).toEqual([]);
      });
    }
    await runAsClaimedTenant(await offer(), who.id, async () => {
      const { turn } = turnOf(waiting);
      await until(async () => turn.seen.length > 0);
      await turn.end();
      expect(turn.refused).toBeUndefined();
    });
  } finally {
    configureSignIn({});
    await runAsTenant(who.id, () =>
      database
        .delete(workItems)
        .where(
          and(eq(workItems.kind, "group.turn"), eq(workItems.tenantId, who.id)),
        ),
    );
  }
}, 20_000);

test("网页上的对话赶在断开那一下，登录已经查不到了：不跑；断开以后用邮箱重新登录的照跑", async () => {
  const who = await linked("linked-web");
  const runner = new PostgresAgentRunner(database);
  await who.cut();
  const chat = (frame: { userId: string; via: SignedInWith }) =>
    withSignInFrame(
      async () => frame,
      () =>
        asPersonChat(() => {
          const threadId = `thread-web-${randomUUID()}`;
          const turn = start(runner, who.id, threadId);
          turn.push(textTurn(threadId, turn.runId, 2));
          return turn;
        }),
    );
  const lost = chat({ userId: "", via: "unknown" });
  await until(async () => lost.ended);
  // 员工那一轮的话（`d0`）一句也没有，只有写明没交给员工的那一句。
  expect(
    lost.seen.flatMap((event) => (event as { delta?: string }).delta ?? []),
  ).toEqual([NOT_STARTED_CUT_REASON]);
  const mail = chat({ userId: who.id, via: "own" });
  await until(async () => mail.seen.length > 0);
  await mail.end();
}, 20_000);

test("断开的那一下没停到的熊宝那一轮，自己也会发现；凭邮箱跑着的留下", async () => {
  const who = await linked("linked-unheard");
  const runner = new PostgresAgentRunner(database);
  const begin = (via: SignedInWith) =>
    withWorkSignIn(who.id, via, () => {
      const threadId = `thread-${via}-${who.id}`;
      const turn = start(runner, who.id, threadId);
      turn.push(textTurn(threadId, turn.runId, 2));
      return turn;
    });
  const [mail, bear, unknown] = [
    begin("own"),
    begin("xiongbao"),
    begin("unknown"),
  ];
  await until(async () =>
    [mail, bear, unknown].every(({ seen }) => seen.length > 0),
  );
  await who.cut();
  await until(async () => bear.ended && unknown.ended, FLUSH_EVERY_MS * 2);
  expect(mail.ended).toBe(false);
  await mail.end();
}, 20_000);

test("只留熊宝账号一种登录时，断开后凭原来的登录在跑的也停", async () => {
  const who = await linked("linked-only");
  const runner = new PostgresAgentRunner(database);
  configureSignIn({ database, accountOnly: true });
  try {
    const mail = withWorkSignIn(who.id, "own", () => {
      const threadId = `thread-only-${who.id}`;
      const turn = start(runner, who.id, threadId);
      turn.push(textTurn(threadId, turn.runId, 2));
      return turn;
    });
    await until(async () => mail.seen.length > 0);
    await who.cut();
    await until(async () => mail.ended, FLUSH_EVERY_MS * 2);
  } finally {
    configureSignIn({});
  }
}, 20_000);

describe("a turn is written while it runs", () => {
  test("its events are in the database before it ends, and the end adds only the rest", async () => {
    const tenant = await person("live");
    const threadId = `thread-live-${suite}`;
    const runner = new PostgresAgentRunner(database);
    const turn = start(runner, tenant, threadId);
    turn.push(textTurn(threadId, turn.runId, 3)); // RUN_STARTED, start, 3 deltas, end
    // Past the count that flushes: tool steps, each four events that are never joined.
    const steps = Math.ceil((FLUSH_EVERY_EVENTS * 2) / 4);
    for (let n = 0; n < steps; n += 1) turn.push(toolStep(n));
    await until(async () => (await rowsOf(tenant, turn.runId)).length > 0);

    // Still running: the turn is `running`, and what is stored is a prefix of what the turn will store.
    expect(turn.ended).toBe(false);
    const mid = await rowsOf(tenant, turn.runId);
    expect((await headerOf(tenant, turn.runId))?.status).toBe("running");
    expect(mid.map((row) => row.seq)).toEqual(mid.map((_, at) => at));
    expect(mid.map((row) => row.event)).toEqual(
      compactRunEvents(turn.seen).slice(0, mid.length),
    );

    turn.push(toolStep(steps));
    await turn.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await until(
      async () => (await headerOf(tenant, turn.runId))?.status === "finished",
    );

    // What the one write at the end used to store: every row once, in order, nothing twice.
    const expected = compactRunEvents(turn.seen);
    const rows = await rowsOf(tenant, turn.runId);
    expect(rows.map((row) => row.seq)).toEqual(expected.map((_, at) => at));
    expect(rows.map((row) => row.event)).toEqual(expected);
    expect((await headerOf(tenant, turn.runId))?.eventCount).toBe(
      expected.length,
    );
  });

  test("a long turn, many times the flush threshold, is stored whole", async () => {
    const tenant = await person("long");
    const threadId = `thread-long-${suite}`;
    const runner = new PostgresAgentRunner(database);
    const turn = start(runner, tenant, threadId);
    turn.push(textTurn(threadId, turn.runId, 5));
    // 300 tool steps, 1,200 rows that cannot be joined: six times the count that flushes, in bursts.
    for (let burst = 0; burst < 10; burst += 1) {
      for (let n = 0; n < 30; n += 1) turn.push(toolStep(burst * 30 + n));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await turn.end();
    await until(
      async () => (await headerOf(tenant, turn.runId))?.status === "finished",
      20_000,
    );
    const expected = compactRunEvents(turn.seen);
    const rows = await rowsOf(tenant, turn.runId);
    expect(expected.length).toBeGreaterThan(FLUSH_EVERY_EVENTS * 5);
    expect(rows.map((row) => row.seq)).toEqual(expected.map((_, at) => at));
    expect(rows.map((row) => row.event)).toEqual(expected);
  }, 60_000);

  test("a turn of more than 20,000 events, written in pieces, is stored whole past the batch size and the driver's limit", async () => {
    const tenant = await person("huge");
    const threadId = `thread-huge-${suite}`;
    const total = 20_005;
    // One message each, so none of them can be joined: every one is a row.
    const events = Array.from(
      { length: total },
      (_, n) =>
        ({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: `m-${n}`,
          delta: `d${n}`,
        }) as BaseEvent,
    );
    const writer = new RunEventWriter(database, {
      tenant,
      threadId,
      runId: `huge-${suite}`,
      agentId: "worker",
      startedAt: Date.now(),
    });
    for (const [at, event] of events.entries()) {
      writer.push(event);
      if (writer.pending >= FLUSH_EVERY_EVENTS) await writer.flush();
      // The last flush is not on a round number: the end writes the remainder.
      if (at === total - 1) break;
    }
    await writer.finish([]);
    const rows = await rowsOf(tenant, `huge-${suite}`);
    expect(rows).toHaveLength(total);
    expect(rows.map((row) => row.seq)).toEqual(events.map((_, at) => at));
    expect(
      rows.every(
        (row, n) => (row.event as { messageId: string }).messageId === `m-${n}`,
      ),
    ).toBe(true);
    expect((await headerOf(tenant, `huge-${suite}`))?.eventCount).toBe(total);
  }, 60_000);

  test("a write that collides with the thread's deletion says why in the log, without what was said", async () => {
    const tenant = await person("unlogged");
    const threadId = `thread-unlogged-${suite}`;
    const writer = new RunEventWriter(database, {
      tenant,
      threadId,
      runId: `unlogged-${suite}`,
      agentId: "worker",
      startedAt: Date.now(),
    });
    const say = (delta: string) =>
      writer.push({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m",
        delta,
      } as BaseEvent);
    say("one ");
    await writer.flush();
    await runAsTenant(tenant, () =>
      database.delete(threads).where(eq(threads.id, threadId)),
    );
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      say("a private sentence");
      writer.push({
        type: EventType.TEXT_MESSAGE_END,
        messageId: "m",
      } as BaseEvent);
      await writer.flush();
      const lines = Bun.inspect(logged.mock.calls);
      expect(lines).toContain("thread persistence failed");
      expect(lines).toContain("violates foreign key constraint");
      expect(lines).not.toContain("private");
    } finally {
      logged.mockRestore();
    }
  });

  test("one write of everything and a write in pieces store the same rows", async () => {
    const tenant = await person("same");
    const threadId = `thread-same-${suite}`;
    const events = [
      ...textTurn(threadId, "r", 40),
      ...toolStep(1),
      ...textTurn(threadId, "r", 25).slice(1),
    ];
    const target = (runId: string) => ({
      tenant,
      threadId,
      runId,
      agentId: "worker",
      startedAt: Date.now(),
    });
    const whole = new RunEventWriter(database, target(`whole-${suite}`));
    for (const event of events) whole.push(event);
    await whole.finish([]);

    const pieces = new RunEventWriter(database, target(`pieces-${suite}`));
    for (const [at, event] of events.entries()) {
      pieces.push(event);
      // A flush in the middle of the joined deltas, and between other events.
      if (at % 7 === 0) await pieces.flush();
    }
    await pieces.finish([]);

    const a = await rowsOf(tenant, `whole-${suite}`);
    const b = await rowsOf(tenant, `pieces-${suite}`);
    expect(b).toEqual(a);
    expect((await headerOf(tenant, `pieces-${suite}`))?.status).toBe(
      "finished",
    );
    expect((await headerOf(tenant, `pieces-${suite}`))?.eventCount).toBe(
      a.length,
    );
  });
});

describe("a turn the process died in", () => {
  /**
   * What a process leaves behind when it stops: the writer's rows and a `running` turn, and nothing
   * else, because nothing of the process is left to write the end.
   */
  async function died(tenant: string, threadId: string, label: string) {
    const runId = `dead-${label}-${suite}`;
    const user = { id: `u-${runId}`, role: "user", content: "run it" };
    await runAsTenant(tenant, () =>
      database
        .insert(threads)
        .values({
          id: threadId,
          tenantId: tenant,
          agentId: "worker",
          messagesSnapshot: [
            { id: "old-u", role: "user", content: "earlier" },
            { id: "old-a", role: "assistant", content: "earlier answer" },
          ],
        })
        .onConflictDoNothing(),
    );
    const writer = new RunEventWriter(database, {
      tenant,
      threadId,
      runId,
      agentId: "worker",
      startedAt: Date.now(),
    });
    const happened: BaseEvent[] = [
      {
        type: EventType.RUN_STARTED,
        threadId,
        runId,
        input: { messages: [user] },
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "say",
        role: "assistant",
      } as BaseEvent,
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "say",
        delta: "Running it. ",
      } as BaseEvent,
      { type: EventType.TEXT_MESSAGE_END, messageId: "say" } as BaseEvent,
      ...toolStep(1),
      // The step it was in the middle of: asked, not answered.
      ...toolStep(2, false),
      // Half an answer, still being said.
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "half",
        role: "assistant",
      } as BaseEvent,
    ];
    for (const event of happened) writer.push(event);
    await writer.flush();
    return { runId, happened, user };
  }

  test("is closed as interrupted: its steps replay, the unfinished one is answered as not run, nothing is run again", async () => {
    const tenant = await person("dead");
    const threadId = `thread-dead-${suite}`;
    const { runId, happened, user } = await died(tenant, threadId, "a");
    const before = await rowsOf(tenant, runId);
    // The tail still being joined is held back by the writer, as the design says; the steps are in.
    expect(before.length).toBeGreaterThanOrEqual(8);

    // Fresh: the heartbeat is a moment old, so this one is not closed yet.
    await interruptStaleRuns({ database });
    expect((await headerOf(tenant, runId))?.status).toBe("running");

    const closedRuns: string[] = [];
    const cards: string[] = [];
    const closed = await interruptStaleRuns({
      database,
      staleMs: 0,
      closeCard: ({ runId: id }) => {
        cards.push(id);
        return Promise.resolve();
      },
      closed: ({ runId: id }) => {
        closedRuns.push(id);
      },
    });
    expect(closed).toBeGreaterThanOrEqual(1);
    expect(closedRuns.filter((id) => id === runId)).toHaveLength(1);
    expect(cards).toContain(runId);
    expect((await headerOf(tenant, runId))?.status).toBe("interrupted");

    const after = await rowsOf(tenant, runId);
    // What had happened is untouched, row for row, at the same positions.
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.map((row) => row.seq)).toEqual(after.map((_, at) => at));
    const added = after
      .slice(before.length)
      .map((row) => row.event as BaseEvent & Record<string, unknown>);
    // The unanswered call is answered as not run, once; no tool result was invented for the others.
    const answers = after
      .map((row) => row.event as BaseEvent & Record<string, unknown>)
      .filter((event) => event.type === EventType.TOOL_CALL_RESULT);
    expect(answers.map((event) => event.toolCallId)).toEqual(["c1", "c2"]);
    expect(JSON.parse(String(answers[1]?.content))).toEqual({
      ok: false,
      error: INTERRUPTED_CALL,
    });
    expect(
      added.find((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
        ?.delta,
    ).toBe(INTERRUPTED_NOTICE);
    expect(INTERRUPTED_NOTICE).toContain("「继续」");
    expect(added.find((event) => event.type === EventType.CUSTOM)?.name).toBe(
      TURN_INTERRUPTED_EVENT,
    );
    expect(added.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect((await headerOf(tenant, runId))?.eventCount).toBe(after.length);
    // The stored events are exactly the ones that happened, each once.
    expect(
      compactRunEvents(happened).slice(0, before.length) as unknown[],
    ).toEqual(before.map((row) => row.event));

    // The history holds the turn: what was asked, what was said, the step and what became of it.
    const [thread] = await runAsTenant(tenant, () =>
      database
        .select({ messages: threads.messagesSnapshot })
        .from(threads)
        .where(eq(threads.id, threadId)),
    );
    const messages = (thread?.messages ?? []) as Message[];
    expect(messages.map((message) => message.id).slice(0, 3)).toEqual([
      "old-u",
      "old-a",
      user.id,
    ]);
    expect(
      messages.some(
        (message) => message.role === "tool" && message.toolCallId === "c2",
      ),
    ).toBe(true);
    expect(
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content === INTERRUPTED_NOTICE,
      ),
    ).toBe(true);

    // Asked again, by this replica or another: nothing more is written, and it is not closed twice.
    await interruptStaleRuns({
      database,
      staleMs: 0,
      closed: ({ runId: id }) => {
        closedRuns.push(id);
      },
    });
    expect(closedRuns.filter((id) => id === runId)).toHaveLength(1);
    expect(await rowsOf(tenant, runId)).toEqual(after);
  });

  /*
   * What the thread's history holds, read through the runner's own accessor rather than a connection:
   * the same events a reopened conversation replays, and what these tests can read whichever runtime
   * the process has loaded (`local-threads.test.ts` replaces it for the files after it in a shard).
   */
  const replayOf = async (
    runner: PostgresAgentRunner,
    tenant: string,
    threadId: string,
  ) =>
    runAsTenant(tenant, () => runner.getThreadEvents(threadId)) as BaseEvent[];

  /** What a person reopening the conversation sees of the turn: its steps and its closing line. */
  const seenIn = (replay: BaseEvent[]) => {
    const results = replay
      .filter((event) => event.type === EventType.TOOL_CALL_RESULT)
      .map((event) => (event as BaseEvent & { toolCallId: string }).toolCallId);
    const said = replay
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => (event as BaseEvent & { delta: string }).delta)
      .join("");
    const custom = replay
      .filter((event) => event.type === EventType.CUSTOM)
      .map((event) => (event as BaseEvent & { name: string }).name);
    return { results, said, custom };
  };

  test("a cold start replays the interrupted turn from the rows", async () => {
    const tenant = await person("cold");
    const threadId = `thread-cold-${suite}`;
    await died(tenant, threadId, "b");
    await interruptStaleRuns({ database, staleMs: 0 });
    // This process has not loaded the tenant: its first load reads the closed turn with the rest.
    const runner = new PostgresAgentRunner(database);
    await runAsTenant(tenant, () => runner.hydrate());
    const { results, said, custom } = seenIn(
      await replayOf(runner, tenant, threadId),
    );
    expect(results).toEqual(["c1", "c2"]);
    expect(said).toContain("Running it.");
    expect(said).toContain(INTERRUPTED_NOTICE);
    expect(custom).toContain(TURN_INTERRUPTED_EVENT);
  });

  test("a process that already holds the conversation is handed the closed turn", async () => {
    const tenant = await person("held");
    const threadId = `thread-held-${suite}`;
    const runner = new PostgresAgentRunner(database);
    await runAsTenant(tenant, () => runner.hydrate());
    await died(tenant, threadId, "d");
    // Not in memory while it is `running`: it is not history until it is closed.
    expect(seenIn(await replayOf(runner, tenant, threadId)).results).toEqual(
      [],
    );
    await interruptStaleRuns({
      database,
      staleMs: 0,
      closed: ({ tenantId, threadId: id, runId }) =>
        runner.adoptClosedRun(tenantId, id, runId),
    });
    const { results, said, custom } = seenIn(
      await replayOf(runner, tenant, threadId),
    );
    expect(results).toEqual(["c1", "c2"]);
    expect(said).toContain(INTERRUPTED_NOTICE);
    expect(custom).toContain(TURN_INTERRUPTED_EVENT);
    expect(
      runAsTenant(tenant, () => runner.getThreadMessages(threadId)).length,
    ).toBeGreaterThan(2);
  });

  test("a turn whose process is alive is left alone: its heartbeat is what says so", async () => {
    const tenant = await person("alive");
    const threadId = `thread-alive-${suite}`;
    const { runId } = await died(tenant, threadId, "c");
    // Written a moment ago, and the sweep's own age applies.
    await interruptStaleRuns({ database, staleMs: 60_000 });
    expect((await headerOf(tenant, runId))?.status).toBe("running");
    // Ten minutes without a beat, and it is dead.
    await runAsTenant(tenant, () =>
      database
        .update(threadRunLiveness)
        .set({ heartbeatAt: sql`now() - interval '10 minutes'` })
        .where(eq(threadRunLiveness.runId, runId)),
    );
    await interruptStaleRuns({ database, staleMs: 60_000 });
    expect((await headerOf(tenant, runId))?.status).toBe("interrupted");
  });
});
