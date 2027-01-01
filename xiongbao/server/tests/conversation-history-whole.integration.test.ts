import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { ɵGLOBAL_STORE } from "@copilotkit/runtime/v2";
import { HISTORY_UNREAD } from "@xiongbao/shared/history-unread";
import { eq, inArray, sql } from "drizzle-orm";
import { lastValueFrom, Observable, toArray } from "rxjs";
import { createDatabase, type Database } from "../src/db/client";
import { threadRunEvents, threadRuns, threads, users } from "../src/db/schema";
import { createThreadResultPoster } from "../src/devices/queued-results";
import { interruptStaleRuns } from "../src/recovery/interrupted-runs";
import { createCardTurns } from "../src/tasks/card-turns";
import type { TaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { createLocalThreadPlatform } from "../src/threads/local-platform";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { RunEventWriter } from "../src/threads/run-event-writer";
import { asPersonChat } from "../src/threads/unattended-card";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 对话攒多以后，旧对话照样打得开，接着说也不丢旧的。
 *
 * 进程的内存只放得下一部分对话（全部署合计，满了就让最久没用的出去），重启后每个人也只先装最近的 500 个。库里
 * 一直是全的。所以读一段对话、在里面开始一轮以前，不在内存里的要先按它自己从库里补回来；一轮结束写回库里时，
 * 内存里缺了的旧消息也不能把库里的盖掉。
 *
 * 文件名须排在 `local-threads.test.ts` 之前：那个文件把 `@copilotkit/runtime/v2` 换成一个不跑轮次的替身，换掉
 * 之后在同一个分片进程里一直有效（`ha-turn-snapshot-order.integration.test.ts` 也是这样排的）。
 */

// 每一项都是真的聊好几轮、真的挤出内存；答案不看快慢，时限给足。
setDefaultTimeout(60_000);

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice = `whole-alice-${suite}`;
const bob = `whole-bob-${suite}`;
const carol = `whole-carol-${suite}`;
const agentId = `whole-agent-${suite}`;
const runner = new PostgresAgentRunner(database);

beforeAll(async () => {
  await runAsTenant("platform", () =>
    database
      .insert(users)
      .values(
        [alice, bob, carol].map((id) => ({ id, email: `${id}@example.test` })),
      ),
  );
});

const limits = ɵGLOBAL_STORE.ɵlimits;
afterEach(() => ɵGLOBAL_STORE.setLimits(limits));

afterAll(async () => {
  await runAsTenant("platform", async () => {
    await database
      .delete(threads)
      .where(inArray(threads.tenantId, [alice, bob, carol]));
    await database.delete(users).where(inArray(users.id, [alice, bob, carol]));
  }).catch(() => undefined);
  await database.$client.close();
});

const words = (messages: readonly unknown[]) =>
  (messages as { content?: unknown }[]).map(({ content }) => String(content));

/**
 * 一位照着最后一句回话的员工；`told` 是它这一轮收到的对话，`until` 没到它就一直在答，`began` 在它开始的那一刻叫一声。
 */
class Echo extends AbstractAgent {
  told: string[] = [];
  constructor(
    private readonly until?: Promise<unknown>,
    private readonly condensed?: Message[],
    private readonly began?: () => void,
  ) {
    super({ agentId });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    this.told = words(input.messages);
    this.began?.();
    return new Observable<BaseEvent>((subscriber) => {
      const { threadId, runId } = input;
      const messageId = `a-${runId}`;
      const say = (event: Record<string, unknown>) =>
        subscriber.next(event as unknown as BaseEvent);
      say({ type: EventType.RUN_STARTED, threadId, runId });
      void Promise.resolve(this.until).then(() => {
        if (this.condensed)
          say({ type: EventType.MESSAGES_SNAPSHOT, messages: this.condensed });
        say({
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        });
        say({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: `答「${this.told.at(-1)}」`,
        });
        say({ type: EventType.TEXT_MESSAGE_END, messageId });
        say({ type: EventType.RUN_FINISHED, threadId, runId });
        subscriber.complete();
      });
    });
  }
  override clone(): Echo {
    return this;
  }
}

/** 说一句，等到这一轮写进库里。`before` 是页面手里已有的消息。 */
async function say(
  person: string,
  threadId: string,
  text: string,
  {
    before = [],
    agent = new Echo(),
    by = runner,
    runId = `r-${randomUUID()}`,
  }: {
    before?: Message[];
    agent?: Echo;
    by?: PostgresAgentRunner;
    runId?: string;
  } = {},
) {
  const messages = [
    ...before,
    { id: `u-${runId}`, role: "user", content: text } as Message,
  ];
  agent.threadId = threadId;
  agent.setMessages(messages);
  const events = await runAsTenant(person, () =>
    lastValueFrom(
      by
        .run({
          threadId,
          agent,
          input: {
            threadId,
            runId,
            messages,
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    ),
  );
  await whenRunPersisted(runId);
  return { runId, agent, events };
}

/** 库里存着的这段对话。 */
const row = (person: string, threadId: string) =>
  runAsTenant(person, async () => {
    const [found] = await database
      .select({ messages: threads.messagesSnapshot })
      .from(threads)
      .where(eq(threads.id, threadId));
    return (found?.messages ?? []) as Message[];
  });

const stored = async (person: string, threadId: string) =>
  words(await row(person, threadId));

/** 页面打开这段对话时读到的：重放的事件，和最后一份完整消息。 */
async function opened(person: string, threadId: string, by = runner) {
  const events = (await runAsTenant(person, () =>
    lastValueFrom(by.connect({ threadId, agentId } as never).pipe(toArray())),
  )) as (BaseEvent & { messages?: Message[]; message?: string })[];
  const snapshots = events.filter(
    ({ type }) => type === EventType.MESSAGES_SNAPSHOT,
  );
  return {
    events,
    runs: events.filter(({ type }) => type === EventType.RUN_STARTED).length,
    words: words(snapshots.at(-1)?.messages ?? []),
  };
}

const read = (person: string, threadId: string, by = runner) =>
  runAsTenant(person, async () =>
    words(
      (
        await createLocalThreadPlatform(by).getThreadMessages({
          threadId,
          userId: person,
        })
      ).messages,
    ),
  );

const runsInMemory = (threadId: string) =>
  ɵGLOBAL_STORE.peek(threadId)?.historicRuns.length;

/** 内存满了：同事在一段新对话里说一句，别的没在跑的对话都让出去。走的是运行时自己的上限和它自己的清理。 */
async function pushedOut() {
  ɵGLOBAL_STORE.setLimits({ ...limits, maxThreads: 1 });
  await say(bob, `whole-filler-${randomUUID()}`, "同事的新对话");
  ɵGLOBAL_STORE.setLimits(limits);
}

/** 说过两轮、又被挤出内存的一段对话。 */
async function oldConversation(person = alice) {
  const threadId = `whole-${randomUUID()}`;
  await say(person, threadId, "第一句");
  await say(person, threadId, "第二句");
  await pushedOut();
  expect(runsInMemory(threadId)).toBeUndefined();
  expect(await stored(person, threadId)).toEqual(OLD);
  return threadId;
}
const OLD = ["第一句", "答「第一句」", "第二句", "答「第二句」"];

/** 重启：一个新进程的运行器，什么都还没装。 */
async function restarted() {
  const fresh = (await import(
    `../src/threads/postgres-runner.ts?whole-${randomUUID()}`
  )) as typeof import("../src/threads/postgres-runner");
  return {
    runner: new fresh.PostgresAgentRunner(database),
    persisted: fresh.whenRunPersisted,
  };
}

/** 同一个库，只是每读一次表都先经过 `on`：数一数、拖住，或者当成读不出来。 */
function readingThrough(
  on: (table: unknown, rows: () => Promise<unknown>) => Promise<unknown>,
): Database {
  const select = (fields: never) => ({
    from: (table: never) => {
      const query = database.select(fields).from(table);
      const rows = query.execute.bind(query);
      query.execute = (() => on(table, () => rows())) as never;
      return query;
    },
  });
  return new Proxy(database, {
    get(target, property) {
      if (property === "select") return select;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
}

/** 补读以后、真正开跑以前要等的最后一件事是开卡：正好在那时候做一件别的。 */
const whileOpeningCard = (meanwhile: () => unknown) =>
  ({
    opened: async () => {
      await meanwhile();
      return null;
    },
    finished: async () => undefined,
  }) as unknown as TaskProjector;

/** 有别的连接在等 `transaction` 锁着的那一行，才往下走。 */
async function waitedFor(transaction: Pick<Database, "execute">) {
  for (;;) {
    const waiting = (await transaction.execute(
      sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1`,
    )) as unknown[];
    if (waiting.length > 0) return;
    await Bun.sleep(10);
  }
}

/** 一轮没收尾进程就没了：库里留着它开头的事件，还标着在跑。 */
async function cutOff(threadId: string) {
  const runId = `dead-${randomUUID()}`;
  const dead = new RunEventWriter(database, {
    tenant: alice,
    threadId,
    runId,
    agentId,
    startedAt: Date.now(),
  });
  dead.push({
    type: EventType.RUN_STARTED,
    threadId,
    runId,
    input: {
      messages: [{ id: `u-${runId}`, role: "user", content: "被打断的" }],
    },
  } as unknown as BaseEvent);
  await dead.flush();
}

describe("被挤出内存的旧对话", () => {
  test("打开、读消息都和挤出去以前一样；别人照样读不到，也不因为问了就装进来", async () => {
    const threadId = await oldConversation();

    expect(await opened(bob, threadId)).toMatchObject({ runs: 0, words: [] });
    expect(await read(bob, threadId)).toEqual([]);
    expect(runsInMemory(threadId)).toBeUndefined();

    expect(await opened(alice, threadId)).toMatchObject({
      runs: 2,
      words: OLD,
    });
    await pushedOut();
    expect(await read(alice, threadId)).toEqual(OLD);
    expect(runsInMemory(threadId)).toBe(2);
  });

  test("接着说一句，不管页面手里有没有以前的消息：旧的都还在，新的接在后面", async () => {
    for (const shown of [true, false]) {
      const threadId = await oldConversation();
      const before = shown
        ? await runAsTenant(alice, async () => {
            await runner.hydrate(threadId);
            return runner.getThreadMessages(threadId);
          })
        : [];
      if (shown) await pushedOut();
      await say(alice, threadId, "接着说", { before });
      const after = [...OLD, "接着说", "答「接着说」"];
      expect(await stored(alice, threadId)).toEqual(after);
      expect(await opened(alice, threadId)).toMatchObject({
        runs: 3,
        words: after,
      });
    }
  });

  test("服务器自己开的一轮：先占住对话，员工读到的历史是全的，说完库里也是全的", async () => {
    const threadId = await oldConversation();
    const runId = `held-${randomUUID()}`;
    const held = await runAsTenant(alice, () =>
      runner.hold({ threadId, runId, agentId }),
    );
    expect(await read(alice, threadId)).toEqual(OLD);
    expect(runsInMemory(threadId)).toBe(2);
    await held.release();
    await say(alice, threadId, "到点了");
    expect(await stored(alice, threadId)).toEqual([
      ...OLD,
      "到点了",
      "答「到点了」",
    ]);
  });

  test("服务器自己往里补一句（排队命令的结果、卡片上的话）：交给那一轮的历史是全的", async () => {
    const given: string[][] = [];
    class Noted extends PostgresAgentRunner {
      override run(request: Parameters<PostgresAgentRunner["run"]>[0]) {
        given.push(words(request.input.messages));
        return super.run(request);
      }
    }
    const by = new Noted(database);
    const threadId = await oldConversation();
    const post = createThreadResultPoster({ database, runner: by });
    expect(
      await post({
        tenantId: alice,
        origin: { threadId, botId: agentId, actorId: alice },
        runId: `posted-${randomUUID()}`,
        text: "命令跑完了",
      }),
    ).toBe("posted");
    await pushedOut();
    await createCardTurns({
      database,
      runner: by,
      runTurn: () => Promise.reject(new Error("不该开跑")),
    }).say(
      alice,
      { threadId, agentId, runId: null },
      {
        type: EventType.CUSTOM,
        name: "delivery.approved",
        value: {},
      } as BaseEvent,
      "",
    );
    expect(given).toEqual([OLD, [...OLD, "命令跑完了"]]);
    await pushedOut();
    expect(await read(alice, threadId)).toEqual([...OLD, "命令跑完了"]);
  });

  test("几个页面同时打开，又正好说了一句：只补读一次，每个页面都是全的，说的那句也在", async () => {
    let reads = 0;
    const by = new PostgresAgentRunner(
      readingThrough((table, rows) => {
        if (table === threads) reads += 1;
        return rows();
      }),
    );
    const threadId = await oldConversation();
    const [pages] = await Promise.all([
      Promise.all(Array.from({ length: 4 }, () => opened(alice, threadId, by))),
      say(alice, threadId, "同时说的", { by }),
      read(alice, threadId, by),
    ]);
    for (const page of pages) expect(page.words.slice(0, 4)).toEqual(OLD);
    expect(reads).toBe(1);
    expect(runsInMemory(threadId)).toBe(3);
    expect(await stored(alice, threadId)).toEqual([
      ...OLD,
      "同时说的",
      "答「同时说的」",
    ]);
  });

  test("补读的时候前后脚说了两句：还是先说的先开跑，最后留下的是后说的", async () => {
    const threadId = await oldConversation();
    const reading = Promise.withResolvers<void>();
    const bothHere = Promise.withResolvers<void>();
    const laterBegan = Promise.withResolvers<void>();
    const began: string[] = [];
    let first = false;
    const by = new PostgresAgentRunner(
      readingThrough(async (table, rows) => {
        if (table === threadRunEvents) {
          reading.resolve();
          await bothHere.promise;
          first = true;
        } else if (first) {
          // 一起放行以后，先说的那句还要查库，这一查正好慢：谁先开跑不能看谁查得快。
          first = false;
          await Promise.race([laterBegan.promise, Bun.sleep(1_000)]);
        }
        return rows();
      }),
    );
    const earlier = say(alice, threadId, "先说的", {
      by,
      agent: new Echo(laterBegan.promise, undefined, () =>
        began.push("先说的"),
      ),
    });
    await reading.promise;
    const later = say(alice, threadId, "后说的", {
      by,
      agent: new Echo(undefined, undefined, () => {
        began.push("后说的");
        laterBegan.resolve();
      }),
    });
    await Bun.sleep(10);
    bothHere.resolve();
    await Promise.all([earlier, later]);
    expect(began).toEqual(["先说的", "后说的"]);
    const after = await stored(alice, threadId);
    expect(after.slice(0, 4)).toEqual(OLD);
    expect(after.slice(-2)).toEqual(["后说的", "答「后说的」"]);
  });

  test("一起等着补读的两句，先说的那句开卡时被停下了：后说的不再等它", async () => {
    const threadId = await oldConversation();
    const opening = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const laterBegan = Promise.withResolvers<void>();
    let cards = 0;
    const by = new PostgresAgentRunner(
      database,
      whileOpeningCard(async () => {
        cards += 1;
        if (cards > 1) return;
        opening.resolve();
        await goOn.promise;
      }),
    );
    const runId = `stopped-${randomUUID()}`;
    const earlier = asPersonChat(() =>
      say(alice, threadId, "先说的", { by, runId }),
    );
    await opening.promise;
    let began = false;
    const later = say(alice, threadId, "后说的", {
      by,
      agent: new Echo(goOn.promise, undefined, () => {
        began = true;
        laterBegan.resolve();
      }),
    });
    await Bun.sleep(10);
    expect(began).toBe(false);
    expect(await runAsTenant(alice, () => by.stop({ threadId, runId }))).toBe(
      true,
    );
    await Promise.race([laterBegan.promise, Bun.sleep(20_000)]);
    expect(began).toBe(true);
    goOn.resolve();
    await Promise.all([earlier, later]);
    expect(await stored(alice, threadId)).toEqual(
      expect.arrayContaining([...OLD, "后说的", "答「后说的」"]),
    );
  });

  test("聊了很多轮的：内存里只留最近几轮的经过，更早几轮的就不从库里读；说过的话一句不少", async () => {
    const threadId = `whole-${randomUUID()}`;
    const runs: string[] = [];
    for (const text of ["一", "二", "三", "四"])
      runs.push((await say(alice, threadId, text)).runId);
    await pushedOut();
    const readRuns = new Set<unknown>();
    const by = new PostgresAgentRunner(
      readingThrough(async (table, rows) => {
        const found = await rows();
        if (table === threadRunEvents)
          for (const { runId } of found as { runId: string }[])
            readRuns.add(runId);
        return found;
      }),
    );
    ɵGLOBAL_STORE.setLimits({ ...limits, maxRunsPerThread: 2 });
    expect(await opened(alice, threadId, by)).toMatchObject({
      runs: 2,
      words: ["一", "二", "三", "四"].flatMap((text) => [
        text,
        `答「${text}」`,
      ]),
    });
    expect([...readRuns].sort()).toEqual(runs.slice(-2).sort());
  });

  test("正在跑的一轮不会被挤出去：跑完以后新的旧的都在", async () => {
    const threadId = await oldConversation();
    const { promise: answer, resolve } = Promise.withResolvers<void>();
    const turn = say(alice, threadId, "要跑很久", { agent: new Echo(answer) });
    while (!ɵGLOBAL_STORE.peek(threadId)?.isRunning) await Bun.sleep(5);
    await pushedOut();
    // 这时候打开页面：旧的都在，这一轮接着往下带。
    const page = opened(alice, threadId);
    resolve();
    await turn;
    expect((await page).words).toEqual(OLD);
    const after = [...OLD, "要跑很久", "答「要跑很久」"];
    expect(await stored(alice, threadId)).toEqual(after);
    expect((await opened(alice, threadId)).words).toEqual(after);
  });

  test("重启打断的一轮收尾以后装进来的是整段对话，不只是那一轮", async () => {
    const threadId = await oldConversation();
    await cutOff(threadId);
    await interruptStaleRuns({
      database,
      staleMs: 0,
      closed: (run) =>
        runner.adoptClosedRun(run.tenantId, run.threadId, run.runId),
    });
    const page = await opened(alice, threadId);
    expect(page.runs).toBe(3);
    expect(page.words.slice(0, 5)).toEqual([...OLD, "被打断的"]);
  });
});

test("重启以后，最近 500 个以外的对话也打得开，接着说旧的还在", async () => {
  const oldest = `whole-oldest-${suite}`;
  await say(carol, oldest, "很久以前");
  await pushedOut();
  // 后来又有 500 段更新的对话。
  const newer = Array.from(
    { length: 500 },
    (_, at) => `whole-newer-${at}-${suite}`,
  );
  await runAsTenant(carol, async () => {
    await database.insert(threads).values(
      newer.map((id) => ({
        id,
        agentId,
        messagesSnapshot: [{ id: `u-${id}`, role: "user", content: id }],
        updatedAt: new Date(Date.now() + 60_000),
      })),
    );
    await database
      .insert(threadRuns)
      .values(newer.map((id) => ({ id: `run-${id}`, threadId: id, agentId })));
  });
  const { runner: fresh, persisted } = await restarted();
  await runAsTenant(carol, () => fresh.hydrate());
  expect(runsInMemory(newer[0] as string)).toBe(1);
  expect(runsInMemory(oldest)).toBeUndefined();

  const old = ["很久以前", "答「很久以前」"];
  expect(await opened(carol, oldest, fresh)).toMatchObject({
    runs: 1,
    words: old,
  });
  await pushedOut();
  const { runId } = await say(carol, oldest, "还在吗", { by: fresh });
  await persisted(runId);
  expect(await stored(carol, oldest)).toEqual([
    ...old,
    "还在吗",
    "答「还在吗」",
  ]);
});

describe("写回库里时，内存里的历史缺了旧的", () => {
  test("补回来以后、真正开跑以前又被挤出去，不管页面手里有没有以前的消息：库里旧的还在，内存里说过的话和几轮的经过也重新补全", async () => {
    for (const shown of [true, false]) {
      const threadId = await oldConversation();
      const before = shown ? await row(alice, threadId) : [];
      const by = new PostgresAgentRunner(database, whileOpeningCard(pushedOut));
      await say(alice, threadId, "挤在半路", { by, before });
      const after = [...OLD, "挤在半路", "答「挤在半路」"];
      expect(await stored(alice, threadId)).toEqual(after);
      expect(await opened(alice, threadId)).toMatchObject({
        runs: 3,
        words: after,
      });
    }
  });

  test.each(["还在跑", "已经说完"])(
    "内存正从库里重新补全，同一段对话这时又来了一轮，%s：那一轮说的也留着",
    async (then) => {
      const threadId = await oldConversation();
      const halfway = Promise.withResolvers<void>();
      const goOn = Promise.withResolvers<void>();
      let refilling = false;
      // 停在已经读到这段对话说过什么、还没读到几轮经过的那一刻。
      const by = new PostgresAgentRunner(
        readingThrough(async (table, rows) => {
          if (refilling && table === threadRunEvents) {
            halfway.resolve();
            await goOn.promise;
          }
          return rows();
        }),
        whileOpeningCard(async () => {
          await pushedOut();
          refilling = true;
        }),
      );
      const evicted = say(alice, threadId, "挤在半路", { by });
      await halfway.promise;
      const answer = Promise.withResolvers<void>();
      const next = say(alice, threadId, "又来一轮", {
        agent: new Echo(answer.promise),
      });
      while (!ɵGLOBAL_STORE.peek(threadId)?.isRunning) await Bun.sleep(5);
      if (then === "已经说完") {
        answer.resolve();
        await next;
      }
      goOn.resolve();
      await evicted;
      answer.resolve();
      await next;
      const after = [
        ...OLD,
        "挤在半路",
        "答「挤在半路」",
        "又来一轮",
        "答「又来一轮」",
      ];
      expect(await stored(alice, threadId)).toEqual(after);
      expect(await opened(alice, threadId)).toMatchObject({
        runs: 4,
        words: after,
      });
    },
  );

  test("一轮被后来的话掐断，而内存里没有旧的：旧的不算是它的员工去掉的，都还在", async () => {
    const threadId = await oldConversation();
    const before = await row(alice, threadId);
    const laterBegan = Promise.withResolvers<void>();
    const cut = say(alice, threadId, "被掐断的", {
      by: new PostgresAgentRunner(database, whileOpeningCard(pushedOut)),
      before,
      agent: new Echo(laterBegan.promise),
    });
    while (!ɵGLOBAL_STORE.peek(threadId)?.isRunning) await Bun.sleep(5);
    expect(runsInMemory(threadId)).toBe(0);
    await say(alice, threadId, "后说的", {
      agent: new Echo(undefined, undefined, laterBegan.resolve),
    });
    await cut;
    const after = await stored(alice, threadId);
    expect(after.slice(0, 4)).toEqual(OLD);
    expect(after.slice(-2)).toEqual(["后说的", "答「后说的」"]);
  });

  test("一轮说完、还没写进库就被挤出去：这一轮说的和旧的都在", async () => {
    const threadId = await oldConversation();
    const agent = new Echo();
    const runId = `late-${randomUUID()}`;
    const messages = [
      { id: `u-${runId}`, role: "user", content: "刚说完" } as Message,
    ];
    agent.threadId = threadId;
    agent.setMessages(messages);
    await runAsTenant(
      alice,
      () =>
        new Promise<void>((resolve, reject) =>
          runner
            .run({
              threadId,
              agent,
              input: {
                threadId,
                runId,
                messages,
                state: {},
                tools: [],
                context: [],
                forwardedProps: {},
              },
            })
            .subscribe({
              complete: () => {
                ɵGLOBAL_STORE.setLimits({ ...limits, maxThreads: 0 });
                ɵGLOBAL_STORE.getOrCreate(`whole-filler-${randomUUID()}`);
                expect(runsInMemory(threadId)).toBeUndefined();
                resolve();
              },
              error: reject,
            }),
        ),
    );
    ɵGLOBAL_STORE.setLimits(limits);
    // 马上打开：等那笔写入落库再读，看到的就有这一轮。
    const after = [...OLD, "刚说完", "答「刚说完」"];
    expect((await opened(alice, threadId)).words).toEqual(after);
    await whenRunPersisted(runId);
    expect(await stored(alice, threadId)).toEqual(after);
  });

  test("早一轮的最后一笔比晚一轮的落得还晚：两轮说的都在", async () => {
    const threadId = `whole-${randomUUID()}`;
    await say(alice, threadId, "第一句");
    const message = (id: string) => ({ id, role: "user", content: id });
    const before = await row(alice, threadId);
    const write = (runId: string, added: string) =>
      new RunEventWriter(database, {
        tenant: alice,
        threadId,
        runId: `${runId}-${suite}`,
        agentId,
        startedAt: Date.now(),
      }).finish([...before, message(added)]);
    await write("晚", "晚一轮");
    await write("早", "早一轮");
    expect(await stored(alice, threadId)).toEqual([
      ...words(before),
      "晚一轮",
      "早一轮",
    ]);
  });

  test("两轮正好一起写完，另一轮先占着那一行：等它写完再对一遍，两边说的都在", async () => {
    const threadId = await oldConversation();
    const message = (content: string) => ({
      id: `${content}-${suite}`,
      role: "user",
      content,
    });
    let mine: Promise<void> = Promise.resolve();
    await runAsTenant(alice, () =>
      database.transaction(async (other) => {
        const [held] = await other
          .select({ messages: threads.messagesSnapshot })
          .from(threads)
          .where(eq(threads.id, threadId))
          .for("no key update");
        const old = held?.messages ?? [];
        mine = new RunEventWriter(database, {
          tenant: alice,
          threadId,
          runId: `together-${suite}`,
          agentId,
          startedAt: Date.now(),
        }).finish([...old, message("这一轮")]);
        await waitedFor(other);
        await other
          .update(threads)
          .set({ messagesSnapshot: [...old, message("另一轮")] })
          .where(eq(threads.id, threadId));
      }),
    );
    await mine;
    expect(await stored(alice, threadId)).toEqual([...OLD, "另一轮", "这一轮"]);
  });

  test("给重启打断的一轮收尾，正好碰上后一轮写完：两边说的都在", async () => {
    const threadId = await oldConversation();
    await cutOff(threadId);
    let swept: Promise<unknown> = Promise.resolve();
    await runAsTenant(alice, () =>
      database.transaction(async (later) => {
        const [row] = await later
          .select({ messages: threads.messagesSnapshot })
          .from(threads)
          .where(eq(threads.id, threadId))
          .for("no key update");
        swept = interruptStaleRuns({ database, staleMs: 0 });
        await waitedFor(later);
        await later
          .update(threads)
          .set({
            messagesSnapshot: [
              ...(row?.messages ?? []),
              { id: `later-${suite}`, role: "user", content: "后一轮" },
            ],
          })
          .where(eq(threads.id, threadId));
      }),
    );
    await swept;
    expect((await stored(alice, threadId)).slice(0, 6)).toEqual([
      ...OLD,
      "后一轮",
      "被打断的",
    ]);
  });

  test("员工自己把收到的历史压短了：照它的短下来，不把旧的塞回去", async () => {
    const threadId = `whole-${randomUUID()}`;
    await say(alice, threadId, "第一句");
    await say(alice, threadId, "第二句");
    const before = await runAsTenant(alice, async () => {
      await runner.hydrate(threadId);
      return runner.getThreadMessages(threadId);
    });
    const digest = {
      id: `digest-${suite}`,
      role: "assistant",
      content: "前面的要点",
    } as Message;
    await say(alice, threadId, "第三句", {
      before,
      agent: new Echo(undefined, [digest]),
    });
    const after = ["前面的要点", "答「第三句」"];
    expect(await stored(alice, threadId)).toEqual(after);
    await pushedOut();
    expect(await read(alice, threadId)).toEqual(after);
  });
});

describe("本人清空过的对话", () => {
  test("读起来还是空的；接着说，存着的旧的一句没少，以后也照样读得到", async () => {
    const threadId = await oldConversation();
    await read(alice, threadId);
    runAsTenant(alice, () => runner.clearThreads());
    expect(await read(alice, threadId)).toEqual([]);
    expect(await opened(alice, threadId)).toMatchObject({ runs: 0, words: [] });
    await say(alice, threadId, "清空以后说");
    const after = [...OLD, "清空以后说", "答「清空以后说」"];
    expect(await stored(alice, threadId)).toEqual(after);
    await pushedOut();
    expect(await read(alice, threadId)).toEqual(after);
  });

  test("清空时正有一句在进来：它照常说完，以后旧的新的都读得到", async () => {
    const threadId = await oldConversation();
    const by = new PostgresAgentRunner(
      database,
      whileOpeningCard(() => runAsTenant(alice, () => runner.clearThreads())),
    );
    await say(alice, threadId, "正在进来", { by });
    await pushedOut();
    expect(await read(alice, threadId)).toEqual([
      ...OLD,
      "正在进来",
      "答「正在进来」",
    ]);
  });

  test("清空时正在跑的一轮不受影响：说完旧的新的都存着", async () => {
    const threadId = await oldConversation();
    const { promise: answer, resolve } = Promise.withResolvers<void>();
    const turn = say(alice, threadId, "跑着呢", { agent: new Echo(answer) });
    while (!ɵGLOBAL_STORE.peek(threadId)?.isRunning) await Bun.sleep(5);
    runAsTenant(alice, () => runner.clearThreads());
    resolve();
    await turn;
    expect(await stored(alice, threadId)).toEqual([
      ...OLD,
      "跑着呢",
      "答「跑着呢」",
    ]);
  });
});

test("库里一时读不出来：打开时说读不出来，接着说的一轮不开始；都不当成新对话，旧的原样还在", async () => {
  const threadId = await oldConversation();
  let down = true;
  const by = new PostgresAgentRunner(
    readingThrough((_table, rows) =>
      down ? Promise.reject(new Error("connection refused")) : rows(),
    ),
  );
  const page = await opened(alice, threadId, by);
  expect(page.events.map(({ type, message }) => [type, message])).toEqual([
    [EventType.RUN_ERROR, HISTORY_UNREAD],
  ]);
  const agent = new Echo();
  await expect(say(alice, threadId, "还能说吗", { agent, by })).rejects.toThrow(
    HISTORY_UNREAD,
  );
  expect(agent.told).toEqual([]);
  down = false;
  expect(await stored(alice, threadId)).toEqual(OLD);
  // 库好了就打得开，不用重启。
  expect((await opened(alice, threadId, by)).words).toEqual(OLD);
});

test("删掉的对话，正在补读的那一下也不把它带回来", async () => {
  const threadId = await oldConversation();
  // 补读停在已经读到这段对话、还没读到它的轮次里说了什么的那一刻。
  const halfway = Promise.withResolvers<void>();
  const deleted = Promise.withResolvers<void>();
  const by = new PostgresAgentRunner(
    readingThrough(async (table, rows) => {
      if (table !== threadRunEvents) return rows();
      halfway.resolve();
      await deleted.promise;
      return rows();
    }),
  );
  const page = opened(alice, threadId, by);
  await halfway.promise;
  await runAsTenant(alice, async () => {
    await database.delete(threads).where(eq(threads.id, threadId));
    by.forget(threadId);
  });
  deleted.resolve();
  await page;
  await Bun.sleep(0);
  expect(runsInMemory(threadId)).toBeUndefined();
});

test("读一段对话的地方都先按它补读：搜索对话、压缩、接下来可以做什么、侧栏、转交", () => {
  const reads = ["index.ts", "copilot.ts"].flatMap((file) => {
    const text = readFileSync(join(import.meta.dir, "../src", file), "utf8");
    return [
      ...text.matchAll(
        /\b(?:runner|localThreadRunner)\.getThreadMessages\(([\w.]+)\)/g,
      ),
    ].map(({ 1: thread, index }) => ({
      thread,
      before: text.slice(index - 200, index),
    }));
  });
  expect(reads.length).toBe(5);
  for (const { thread, before } of reads)
    expect(before).toContain(`.hydrate(${thread});`);
});
