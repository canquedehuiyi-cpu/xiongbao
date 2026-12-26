import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { eq, inArray, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import {
  createAcpTurnStarter,
  DeviceAcpAgent,
  type DeviceAcpEmployee,
} from "../src/agents/acp/agent";
import type { AcpRelay } from "../src/agents/acp/relay";
import { createAcpTurnStore } from "../src/agents/acp/turns";
import { createDatabase } from "../src/db/client";
import {
  acpTurns,
  revokedAccess,
  tasks,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { restoreTenant, suspendTenant } from "../src/platform/store";
import { createTaskProjector } from "../src/tasks/projector";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import {
  NOBODY,
  type SignedInWith,
  withSignInFrame,
  withWorkSignIn,
} from "../src/tenant/sign-in-frame";
import {
  VOIDED_GOING_ON,
  VOIDED_REASON,
  VOIDED_UNSTARTED,
} from "../src/tenant/voided";
import { markModelFree } from "../src/threads/model-free";
import {
  PostgresAgentRunner,
  ThreadBusyError,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { saidAll } from "../src/threads/stopped-runs";
import { asPersonChat, onlyOnIdleThread } from "../src/threads/unattended-card";
import {
  endRunsAtCut,
  NOT_STARTED_CUT_REASON,
} from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";
import { untilBlockedBy } from "./support/locks";

/**
 * 本人刚发出消息就点「停止」：这一轮还在读写数据库、没真正开始，也停得住。答「已停止」，之后不问模型、不动工具；
 * 说过的话留在对话里，不开卡、不扣次数。
 *
 * 真的库、真的看板和真的运行器，只有员工是假的。每一步停在哪里由测试放行，不靠掐时间。
 *
 * 文件名须排在 `local-threads.test.ts` 之前（`conversation-turns.integration.test.ts` 说了为什么）。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice = `se-alice-${suite}`;
const bob = `se-bob-${suite}`;
const BOT = `se-bot-${suite}`;
const as = <T>(person: string, body: () => T | Promise<T>) =>
  runAsTenant(person, async () => body());

/** 员工被叫起来过的那些轮次；`stay` 时做到一半等着，直到被停。 */
let worked: string[] = [];
let stay = false;
class Worker extends AbstractAgent {
  private stopNow: (() => void) | undefined;
  constructor() {
    super({ agentId: BOT });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      worked.push(input.runId);
      const say = (event: Record<string, unknown>) =>
        subscriber.next(event as unknown as BaseEvent);
      const { threadId, runId } = input;
      say({ type: EventType.RUN_STARTED, threadId, runId });
      this.stopNow = () => subscriber.complete();
      if (stay) return;
      const messageId = `answer-${runId}`;
      say({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" });
      say({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "好的" });
      say({ type: EventType.TEXT_MESSAGE_END, messageId });
      say({ type: EventType.RUN_FINISHED, threadId, runId });
      subscriber.complete();
    });
  }
  override abortRun(): void {
    this.stopNow?.();
  }
}

/** 一道门：走到这里的先等着，测试放行才往下走。 */
function gate() {
  const arrived = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return {
    arrived: arrived.promise,
    open: opened.resolve,
    pass: async () => {
      arrived.resolve();
      await opened.promise;
    },
  };
}

/** 一个运行器。`entering`：每一轮开始以前要过的门；`card`：开卡时要过的门。 */
function server(
  gates: { entering?: () => Promise<void>; card?: () => Promise<void> } = {},
) {
  const board = createTaskProjector(database);
  return new PostgresAgentRunner(
    database,
    {
      ...board,
      opened: async (...card: Parameters<typeof board.opened>) => {
        await gates.card?.();
        return board.opened(...card);
      },
    },
    undefined,
    undefined,
    undefined,
    async () => {
      await gates.entering?.();
      return null;
    },
  );
}

const used: string[] = [];
function said(
  text: string,
  threadId = `se-thread-${randomUUID()}`,
  since: Message[] = [],
) {
  used.push(threadId);
  const messages: Message[] = [
    { id: randomUUID(), role: "user", content: text },
    ...since,
  ];
  const agent = new Worker();
  agent.threadId = threadId;
  agent.setMessages(messages);
  return {
    threadId,
    agent,
    input: {
      threadId,
      runId: `se-run-${randomUUID()}`,
      state: {},
      messages,
      tools: [],
      context: [],
      forwardedProps: {},
    } satisfies RunAgentInput,
  };
}
type Turn = ReturnType<typeof said>;

/** 一轮从头听到尾、也存好了：它的事件，或者它为什么没开始。 */
const heard = (runner: PostgresAgentRunner, turn: Turn, person = alice) =>
  as(
    person,
    () =>
      new Promise<string[]>((resolve, reject) => {
        const events: string[] = [];
        asPersonChat(() => runner.run(turn)).subscribe({
          next: ({ type }) => events.push(type),
          error: reject,
          complete: () =>
            void whenRunPersisted(turn.input.runId).then(() => resolve(events)),
        });
      }),
  );
/** 等到这样为止；五秒还没有就算没有。 */
async function until(holds: () => boolean | Promise<boolean>) {
  const last = Date.now() + 5_000;
  while (!(await holds())) {
    if (Date.now() > last) throw new Error("it did not happen in time");
    await Bun.sleep(10);
  }
}
/** 员工真的做起来了。 */
const begun = ({ input }: Turn) => until(() => worked.includes(input.runId));
const CLOSED = [EventType.RUN_STARTED, EventType.RUN_FINISHED] as string[];

/** 叫它起来的那一处问：这一轮说完了没有。 */
const whole = (runId: string) =>
  saidAll({ runId, ownerUserId: alice, agentId: BOT });

const cardsOf = (runRef: string) =>
  as(alice, () =>
    database.select().from(tasks).where(eq(tasks.runRef, runRef)),
  );
/** 库里存着的这段对话。 */
async function kept({ threadId }: Turn) {
  const [row] = await as(alice, () =>
    database.select().from(threads).where(eq(threads.id, threadId)),
  );
  return (row?.messagesSnapshot ?? []) as { role: string; content: string }[];
}
const stored = async (turn: Turn) => JSON.stringify(await kept(turn));

beforeAll(async () => {
  for (const id of [alice, bob])
    await as(id, () =>
      database
        .insert(users)
        .values({ id, email: `${id}@example.test`, name: "测试的人" }),
    );
});
beforeEach(() => {
  worked = [];
  stay = false;
});
afterAll(async () => {
  await asPlatform(() =>
    database
      .delete(revokedAccess)
      .where(eq(revokedAccess.email, `${alice}@example.test`)),
  );
  for (const id of [alice, bob])
    await as(id, async () => {
      await database.delete(acpTurns).where(eq(acpTurns.tenantId, id));
      await database.delete(tasks).where(eq(tasks.tenantId, id));
      await database.delete(threads).where(inArray(threads.id, used));
      await database.delete(users).where(eq(users.id, id));
    });
  await database.$client.close();
});

test("还在进来时点停止：答已停止，员工没被叫起来；话留着，没有卡，下一句照常", async () => {
  const door = gate();
  const here = server({ entering: door.pass });
  const turn = said("整理周报");
  const ended = heard(here, turn);
  await door.arrived;

  expect(await as(alice, () => here.stop({ threadId: turn.threadId }))).toBe(
    true,
  );
  door.open();
  expect(await ended).toEqual(CLOSED);
  expect(worked).toEqual([]);
  expect(await stored(turn)).toContain("整理周报");
  expect(await cardsOf(turn.input.runId)).toEqual([]);
  expect(
    await as(alice, () => here.isRunning({ threadId: turn.threadId })),
  ).toBe(false);

  const next = said("那就先核对账单", turn.threadId);
  expect(await heard(here, next)).toContain(EventType.TEXT_MESSAGE_CONTENT);
  expect(worked).toEqual([next.input.runId]);
  expect(await cardsOf(next.input.runId)).toHaveLength(1);
});

test("正在开卡时点停止：员工没被叫起来，开了的卡也收好", async () => {
  const door = gate();
  const here = server({ card: door.pass });
  const turn = said("整理周报");
  const ended = heard(here, turn);
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId: turn.threadId }))).toBe(
    true,
  );
  door.open();
  expect(await ended).toEqual(CLOSED);
  expect(worked).toEqual([]);
  await until(async () => {
    const [card] = await cardsOf(turn.input.runId);
    return card !== undefined && card.status !== "running";
  });
});

test("只停点的那一轮：别的轮次编号、别人来停都不算，也不告诉别人这里有一轮", async () => {
  const door = gate();
  const here = server({ entering: door.pass });
  const turn = said("整理周报");
  const ended = heard(here, turn);
  await door.arrived;
  const { threadId } = turn;
  const { runId } = turn.input;
  expect(
    await as(alice, () => here.stop({ threadId, runId: "se-another-run" })),
  ).toBe(false);
  // 对话还没有主人（它的那一行还没写），别人拿着编号来停也停不到。
  expect(await as(bob, () => here.stop({ threadId }))).toBe(false);
  expect(await as(bob, () => here.stop({ threadId, runId }))).toBe(false);
  expect(await here.stop({ threadId })).toBeFalsy();
  door.open();
  expect(await ended).toContain(EventType.TEXT_MESSAGE_CONTENT);
  expect(worked).toEqual([runId]);
});

test("停止比消息先到：指名停的那一轮到了也不做，别人指名的不算", async () => {
  const here = server();
  const turn = said("整理周报");
  const { threadId } = turn;
  const { runId } = turn.input;
  expect(await as(alice, () => here.stop({ threadId, runId }))).toBe(false);
  expect(await heard(here, turn)).toEqual(CLOSED);
  expect(worked).toEqual([]);

  // 前后脚：停止还没答话，消息就到了。
  const close = said("整理月报");
  const stopping = as(alice, () =>
    here.stop({ threadId: close.threadId, runId: close.input.runId }),
  );
  expect(await heard(here, close)).toEqual(CLOSED);
  await stopping;
  expect(worked).toEqual([]);

  const other = said("核对账单");
  await as(bob, () =>
    here.stop({ threadId: other.threadId, runId: other.input.runId }),
  );
  expect(await heard(here, other)).toContain(EventType.TEXT_MESSAGE_CONTENT);
  expect(worked).toEqual([other.input.runId]);
});

test("前一句正在做，又说了一句，马上点停止：两轮都停", async () => {
  stay = true;
  const door = gate();
  let turns = 0;
  const here = server({
    entering: async () => {
      turns += 1;
      if (turns === 2) await door.pass();
    },
  });
  const first = said("整理周报");
  const firstEnded = heard(here, first);
  await begun(first);
  const second = said("先别整理了，核对账单", first.threadId);
  const secondEnded = heard(here, second);
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId: first.threadId }))).toBe(
    true,
  );
  expect((await firstEnded).at(-1)).toBe(EventType.RUN_FINISHED);
  door.open();
  expect(await secondEnded).toEqual(CLOSED);
  expect(worked).toEqual([first.input.runId]);
  expect(await stored(second)).toContain("核对账单");
});

test("服务器自己开的活占着对话、还没开始时被停：不做，对话放开", async () => {
  const here = server();
  const turn = said("例行核对");
  const { threadId } = turn;
  const { runId } = turn.input;
  const held = await as(alice, () =>
    here.hold({ threadId, runId, agentId: BOT }),
  );
  expect(await as(alice, () => here.stop({ threadId }))).toBe(true);
  expect(await heard(here, turn)).toEqual(CLOSED);
  await as(alice, () => held.release());
  expect(worked).toEqual([]);
  const next = await as(alice, () =>
    here.hold({ threadId, runId: randomUUID(), agentId: BOT }),
  );
  await as(alice, () => next.release());
});

test("点了停止又马上说下一句：停下的那一轮慢慢到了，不把正在做的顶掉", async () => {
  stay = true;
  const door = gate();
  let turns = 0;
  const here = server({
    entering: async () => {
      turns += 1;
      if (turns === 1) await door.pass();
    },
  });
  const first = said("整理周报");
  const { threadId } = first;
  const firstEnded = heard(here, first);
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId }))).toBe(true);
  const second = said("核对账单", threadId);
  const secondEnded = heard(here, second);
  await begun(second);
  door.open();
  expect(await firstEnded).toEqual(CLOSED);
  expect(worked).toEqual([second.input.runId]);
  expect(await as(alice, () => here.isRunning({ threadId }))).toBe(true);
  await as(alice, () => here.stop({ threadId }));
  expect((await secondEnded).at(-1)).toBe(EventType.RUN_FINISHED);
});

test("只是送一条消息的一轮（交接、结果、提醒）不问模型：点了停止也照样送到", async () => {
  const door = gate();
  const here = server({ card: door.pass });
  const turn = said("小周把结果交回来了");
  markModelFree(turn.agent);
  const ended = heard(here, turn);
  await door.arrived;
  await as(alice, () => here.stop({ threadId: turn.threadId }));
  door.open();
  expect(await ended).toContain(EventType.TEXT_MESSAGE_CONTENT);
  expect(await stored(turn)).toContain("好的");
});

/** 外部员工的一轮：真的轮次表和真的开工流程，电脑那头只记下收到了什么。 */
async function external(status: "sent" | "running") {
  const turns = createAcpTurnStore(database);
  const { threadId } = said("");
  const turnId = `se-turn-${randomUUID()}`;
  await turns.enqueue({
    tenantId: alice,
    agentId: BOT,
    threadId,
    deviceId: "laptop",
    turnId,
    prompt: { content: [{ type: "text", text: "整理周报" }], runRef: turnId },
  });
  await turns.claim(alice, turnId);
  if (status === "running") await turns.setStatus(alice, turnId, "running");
  const row = await turns.get(alice, turnId);
  if (!row) throw new Error("the turn was not filed");
  const down: string[] = [];
  const relay = {
    send: (_target: unknown, frame: { type: string }) => {
      down.push(frame.type);
      return true;
    },
    stopTurn: () => {
      down.push("acp.cancel");
      return true;
    },
    subscribe: () => () => undefined,
  } as unknown as AcpRelay;
  // 接回来的活不是新要的，开始前要过的那道门不一定过；认领看板卡这一步都要走。
  const door = gate();
  const here = server({ card: door.pass });
  const starter = createAcpTurnStarter({
    database,
    turns,
    runner: here,
    employeeFor: async () =>
      ({
        id: BOT,
        name: "小码",
        ownerUserId: alice,
        deviceId: "laptop",
        harness: "codex",
        workdirRef: "fld_work",
        persona: "",
      }) satisfies DeviceAcpEmployee,
    agentFor: (_employee, claimed, adopted) =>
      new DeviceAcpAgent({
        agentId: BOT,
        ownerUserId: alice,
        tenantId: alice,
        deviceId: "laptop",
        harness: "codex",
        workdirRef: "fld_work",
        relay,
        turns,
        reachable: () => true,
        context: async () => [],
        every: () => () => undefined,
        claimed,
        adopted,
        log: () => undefined,
      }),
    log: () => undefined,
  });
  const state = async () => (await turns.get(alice, turnId))?.status;
  return { threadId, row, down, door, here, starter, state };
}

test("外部员工排着的活刚要开工时被停：这件活取消，不回到队里等着再来一遍", async () => {
  const { threadId, row, down, door, here, starter, state } =
    await external("sent");
  const started = starter(row).then(
    () => "started",
    () => "not started",
  );
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId }))).toBe(true);
  door.open();
  expect(await started).toBe("not started");
  await until(async () => (await state()) === "cancelled");
  expect(down).not.toContain("acp.prompt");
});

test("外部员工已经在电脑上做的活刚接回来时被停：告诉电脑停下", async () => {
  const { threadId, row, down, door, here, starter } =
    await external("running");
  const adopted = starter.adopt(row).catch(() => false);
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId }))).toBe(true);
  door.open();
  await adopted;
  await until(() => down.includes("acp.cancel"));
  expect(down).toEqual(["acp.cancel"]);
});

test("排着的活正在准备时被停，本人又马上说了一句：不回到队里，过后不会自己又做起来", async () => {
  for (const when of ["准备好以前", "准备好以后"]) {
    stay = true;
    worked = [];
    const door = gate();
    let turns = 0;
    const here = server({
      entering: async () => {
        turns += 1;
        if (turns === 1 && when === "准备好以后") await door.pass();
      },
    });
    const queued = said("例行核对");
    const { threadId } = queued;
    const { runId } = queued.input;
    const held = await as(alice, () =>
      here.hold({ threadId, runId, agentId: BOT }),
    );
    const early = when === "准备好以后" ? heard(here, queued) : undefined;
    if (early) await door.arrived;
    expect(await as(alice, () => here.stop({ threadId }))).toBe(true);
    const next = said("先等等，我想问别的", threadId);
    const answered = heard(here, next);
    await begun(next);
    door.open();
    // 抛「对话正忙」的话，队列过一会儿会再来一次。
    expect(await (early ?? heard(here, queued))).toEqual(CLOSED);
    // 也不算说完了：转交的卡不会变成待查收，点了「开始」的活不会过一会儿又做起来。
    expect(await as(alice, () => whole(runId))).toBe(false);
    await as(alice, () => held.release());
    expect(worked).toEqual([next.input.runId]);
    expect(await as(alice, () => here.isRunning({ threadId }))).toBe(true);
    await as(alice, () => here.stop({ threadId }));
    await answered;
  }
});

test("整个人停用时停下、又碰上对话正忙的一轮：问它说完没有，答的是停下了", async () => {
  stay = true;
  const here = server();
  const queued = said("例行核对");
  const { threadId } = queued;
  const { runId } = queued.input;
  const held = await as(alice, () =>
    here.hold({ threadId, runId, agentId: BOT }),
  );
  await here.stopTenant(alice);
  const next = said("我想问别的", threadId);
  const answered = heard(here, next);
  await begun(next);
  expect(await heard(here, queued)).toEqual(CLOSED);
  expect(await as(alice, () => whole(runId)).catch(String)).toContain(
    "cancelled",
  );
  await as(alice, () => held.release());
  await as(alice, () => here.stop({ threadId }));
  await answered;
});

test("排着的活没有被停，只是本人先说了一句：照旧回到队里等", async () => {
  stay = true;
  const here = server();
  const queued = said("例行核对");
  const { threadId } = queued;
  const held = await as(alice, () =>
    here.hold({ threadId, runId: queued.input.runId, agentId: BOT }),
  );
  const next = said("我想问别的", threadId);
  const answered = heard(here, next);
  await begun(next);
  expect(await heard(here, queued).catch((error) => error)).toBeInstanceOf(
    ThreadBusyError,
  );
  await as(alice, () => held.release());
  await as(alice, () => here.stop({ threadId }));
  await answered;
});

test("正在开卡时网页断了线：这一轮还停得住，停下以后不把下一句顶掉", async () => {
  const door = gate();
  let cards = 0;
  const here = server({
    card: async () => {
      cards += 1;
      if (cards === 1) await door.pass();
    },
  });
  const turn = said("整理周报");
  const { threadId } = turn;
  const page = await as(alice, () => ({
    it: asPersonChat(() => here.run(turn)).subscribe(),
  }));
  await door.arrived;
  page.it.unsubscribe();
  expect(await as(alice, () => here.isRunning({ threadId }))).toBe(true);
  expect(
    await as(alice, () => here.stop({ threadId, runId: turn.input.runId })),
  ).toBe(true);
  stay = true;
  const next = said("核对账单", threadId);
  const answered = heard(here, next);
  await begun(next);
  door.open();
  await until(async () => {
    const [card] = await cardsOf(turn.input.runId);
    return card !== undefined && card.status !== "running";
  });
  expect(worked).toEqual([next.input.runId]);
  expect(await as(alice, () => here.isRunning({ threadId }))).toBe(true);
  await as(alice, () => here.stop({ threadId }));
  await answered;
});

test("开卡时让给了本人的一轮：让完以后不占着对话", async () => {
  const door = gate();
  let cards = 0;
  const here = server({
    card: async () => {
      cards += 1;
      if (cards === 1) await door.pass();
    },
  });
  const turn = said("替你接着说");
  const { threadId } = turn;
  const stoodBack = as(alice, () =>
    onlyOnIdleThread(
      () =>
        new Promise((resolve) => {
          here.run(turn).subscribe({ error: resolve });
        }),
    ),
  );
  await door.arrived;
  stay = true;
  const next = said("核对账单", threadId);
  const answered = heard(here, next);
  await begun(next);
  door.open();
  expect(await stoodBack).toBeInstanceOf(ThreadBusyError);
  await as(alice, () => here.stop({ threadId }));
  await answered;
  expect(await as(alice, () => here.isRunning({ threadId }))).toBe(false);
});

/** 凭哪种登录在做的一轮。 */
const through = (
  via: SignedInWith,
  here: PostgresAgentRunner,
  turn: Turn,
): Promise<string[]> => withWorkSignIn(alice, via, () => heard(here, turn));
const cutAccount = (here: PostgresAgentRunner) =>
  here.stopTenant(alice, { keepOwn: true });

test("只断开熊宝时，占着对话、还在准备的活：凭邮箱的照做，别的停下，不看上一轮是谁", async () => {
  for (const before of [undefined, "own", "xiongbao"] as const)
    for (const via of ["own", "xiongbao", "unknown"] as const) {
      const here = server();
      const known = said("先说一句");
      if (before) await through(before, here, known);
      worked = [];
      const turn = said("例行核对", known.threadId);
      const { threadId } = turn;
      const { runId } = turn.input;
      const held = await as(alice, () =>
        here.hold({ threadId, runId, agentId: BOT }),
      );
      await cutAccount(here);
      const [ended] = await Promise.allSettled([through(via, here, turn)]);
      await as(alice, () => held.release());
      expect({ before, via, worked }).toEqual({
        before,
        via,
        worked: via === "own" ? [runId] : [],
      });
      if (via === "own" && ended.status === "fulfilled")
        expect(ended.value).toContain(EventType.TEXT_MESSAGE_CONTENT);
    }
});

test("只断开熊宝时，刚发出的一句：凭邮箱的照答，别的停下；整个人停用的都停", async () => {
  for (const [via, stop, answers] of [
    ["own", cutAccount, true],
    ["xiongbao", cutAccount, false],
    ["unknown", cutAccount, false],
    ["own", (here: PostgresAgentRunner) => here.stopTenant(alice), false],
  ] as const) {
    const door = gate();
    const here = server({ entering: door.pass });
    worked = [];
    const turn = said("整理周报");
    const ended = Promise.allSettled([through(via, here, turn)]);
    await door.arrived;
    await stop(here);
    door.open();
    await ended;
    expect({ via, worked }).toEqual({
      via,
      worked: answers ? [turn.input.runId] : [],
    });
  }
});

test("网页上刚发的一句，还没开始就断开了熊宝：说的话留着，写明没有交给员工，下一句照常；凭邮箱的照答", async () => {
  for (const when of ["entering", "card"] as const)
    for (const via of ["xiongbao", "unknown", "own"] as const) {
      const answers = via === "own";
      const door = gate();
      const here = server({ [when]: door.pass });
      worked = [];
      const turn = said("整理周报");
      const { runId } = turn.input;
      const ended = through(via, here, turn);
      await door.arrived;
      await cutAccount(here);
      door.open();
      expect((await ended).at(-1)).toBe(EventType.RUN_FINISHED);
      expect({
        when,
        via,
        worked,
        kept: (await kept(turn)).map(({ role, content }) => [role, content]),
      }).toEqual({
        when,
        via,
        worked: answers ? [runId] : [],
        kept: [
          ["user", "整理周报"],
          ["assistant", answers ? "好的" : NOT_STARTED_CUT_REASON],
        ],
      });
      if (answers) continue;
      // 不当作答完，开了的卡也收好。
      await until(async () =>
        (await cardsOf(runId)).every(({ status }) => status !== "running"),
      );
      const next = said("那就先核对账单", turn.threadId);
      expect(await through(via, here, next)).toContain(
        EventType.TEXT_MESSAGE_CONTENT,
      );
      expect(worked).toEqual([next.input.runId]);
    }
});

/** 绑着熊宝账号时做一件事。`disabled`：这条登录断开没有。 */
async function linked(
  body: (disabled: (now: boolean) => Promise<unknown>) => Promise<void>,
) {
  const mine = eq(xiongbaoAccountLinks.userId, alice);
  await as(alice, () =>
    database.insert(xiongbaoAccountLinks).values({
      tenantId: alice,
      userId: alice,
      accountId: randomUUID(),
      userName: "熊",
    }),
  );
  try {
    await body((now) =>
      as(alice, () =>
        database
          .update(xiongbaoAccountLinks)
          .set({ disabled: now })
          .where(mine),
      ),
    );
  } finally {
    await as(alice, () => database.delete(xiongbaoAccountLinks).where(mine));
  }
}

test("熊宝断开以后才来的（聊天软件里的一句、这件活停在哪里的说明），碰上正在停断开以前的活：照做", () =>
  linked(async (disabled) => {
    for (const where of ["entering", "card"] as const) {
      await disabled(true);
      endRunsAtCut(alice);
      const door = gate();
      const here = server({ [where]: door.pass });
      worked = [];
      const turn = said("帮我看看");
      const ended = through("unknown", here, turn);
      await door.arrived;
      await cutAccount(here);
      door.open();
      expect(await ended).toContain(EventType.TEXT_MESSAGE_CONTENT);
      expect(worked).toEqual([turn.input.runId]);
    }
  }));

test("断开以前来的一轮还在进来，账号马上又恢复了：停下。网页上的一句，它的登录是断开时删掉的；恢复以后又断开一次的，别的副本处理的也算", () =>
  linked(async (disabled) => {
    for (const [why, elsewhere] of [
      ["it came with a sign-in the cut took", false],
      ["cut again", false],
      ["cut again", true],
    ] as const) {
      await disabled(false);
      // 传来的停止按对话的主人找：这段对话已经是这个人的。
      const known = said("先说一句");
      await through("own", server(), known);
      await disabled(true);
      endRunsAtCut(alice);
      const door = gate();
      const here = server({ entering: door.pass });
      worked = [];
      const turn = said("帮我看看", known.threadId);
      const { threadId } = turn;
      const ended = Promise.allSettled([
        why === "cut again"
          ? through("unknown", here, turn)
          : withSignInFrame(
              async () => NOBODY,
              () => heard(here, turn),
            ),
      ]);
      await door.arrived;
      if (why === "cut again") {
        await disabled(false);
        await disabled(true);
        if (!elsewhere) endRunsAtCut(alice);
      }
      if (elsewhere)
        await here.stopFromRemote({
          tenantId: alice,
          threadId,
          accessLost: "account",
        });
      else await cutAccount(here);
      await disabled(false);
      door.open();
      await ended;
      expect({ why, elsewhere, worked }).toEqual({
        why,
        elsewhere,
        worked: [],
      });
    }
  }));

test("熊宝断开以前来的，断开以后才查到、才开始，也不算后来的：停下", () =>
  linked(async (disabled) => {
    for (const held of [false, true]) {
      await disabled(false);
      const here = server();
      worked = [];
      const turn = said("例行核对");
      const { threadId } = turn;
      const { runId } = turn.input;
      const holding =
        held &&
        (await as(alice, () => here.hold({ threadId, runId, agentId: BOT })));
      let ended: Promise<unknown> | undefined;
      const start = () => {
        ended = Promise.allSettled([through("unknown", here, turn)]);
      };
      // 它问断开没有的时候，断开的那笔事务正要提交：等提交了才问得到。
      await as(alice, () =>
        database.transaction(async (transaction) => {
          await transaction.execute(
            sql`lock table ${xiongbaoAccountLinks} in access exclusive mode`,
          );
          await transaction
            .update(xiongbaoAccountLinks)
            .set({ disabled: true })
            .where(eq(xiongbaoAccountLinks.userId, alice));
          if (held) return;
          start();
          await untilBlockedBy(transaction);
        }),
      );
      // 占着对话的一直记着，断开是别的副本处理的、这边没听说，也一样。
      if (!held) endRunsAtCut(alice);
      await cutAccount(here);
      if (held) start();
      await ended;
      if (holding) await as(alice, () => holding.release());
      expect({ held, worked }).toEqual({ held, worked: [] });
    }
  }));

test("凭哪种登录来的查得慢：查出来以前不开始，断开了的不会趁这时做起来", async () => {
  for (const via of ["own", "xiongbao"] as const) {
    const here = server();
    worked = [];
    const turn = said("例行核对");
    const { threadId } = turn;
    const { runId } = turn.input;
    const held = await as(alice, () =>
      here.hold({ threadId, runId, agentId: BOT }),
    );
    await cutAccount(here);
    const ended = Promise.allSettled([
      withSignInFrame(
        async () => {
          await Bun.sleep(150);
          return { userId: alice, via, unattended: true };
        },
        () => heard(here, turn),
      ),
    ]);
    await Bun.sleep(75);
    expect(worked).toEqual([]);
    await ended;
    await as(alice, () => held.release());
    expect(worked).toEqual(via === "own" ? [runId] : []);
  }
});

test("停用整个人时，新对话的第一轮还没有主人，也停得住", async () => {
  const door = gate();
  const here = server({ entering: door.pass });
  const turn = said("整理周报");
  const other = said("核对账单");
  const ended = heard(here, turn);
  const others = heard(here, other, bob);
  await door.arrived;
  expect(await here.stopTenant(alice)).toBe(1);
  door.open();
  expect(await ended).toEqual(CLOSED);
  expect(await others).toContain(EventType.TEXT_MESSAGE_CONTENT);
  expect(worked).toEqual([other.input.runId]);
});

for (const when of ["entering", "card"] as const)
  for (const back of ["马上恢复", "过后才恢复"] as const)
    test(`网页上刚发的一句，${when === "card" ? "正在开卡" : "还在进来"}时整个账号停用，${back}：说的话留着，写明没有交给员工，下一句照常`, async () => {
      const door = gate();
      const here = server({ [when]: door.pass });
      const turn = said("整理周报");
      const { runId } = turn.input;
      const ended = heard(here, turn);
      await door.arrived;
      await suspendTenant(database, alice, { id: "boss" });
      await here.stopTenant(alice);
      if (back === "马上恢复") await restoreTenant(database, alice);
      door.open();
      expect((await ended).at(-1)).toBe(EventType.RUN_FINISHED);
      if (back !== "马上恢复") await restoreTenant(database, alice);
      expect(worked).toEqual([]);
      expect(
        (await kept(turn)).map(({ role, content }) => [role, content]),
      ).toEqual([
        ["user", "整理周报"],
        ["assistant", VOIDED_UNSTARTED],
      ]);
      expect(await as(alice, () => whole(runId)).catch(String)).toContain(
        "cancelled",
      );
      // 没开的不开，开了的收好：不当作答完。
      await until(async () =>
        (await cardsOf(runId)).every(({ status }) => status === "failed"),
      );
      expect((await cardsOf(runId)).map(({ lastError }) => lastError)).toEqual(
        when === "card" ? [VOIDED_REASON] : [],
      );
      const next = said("那就先核对账单", turn.threadId);
      expect(await heard(here, next)).toContain(EventType.TEXT_MESSAGE_CONTENT);
      expect(worked).toEqual([next.input.runId]);
    });

for (const when of ["entering", "card"] as const)
  test(`网页办完一步、带着结果接着问的那一轮，${when === "card" ? "正在开卡" : "还在进来"}时整个账号停用又恢复：不说什么都没有做，叫他先看看`, async () => {
    const door = gate();
    const here = server({ [when]: door.pass });
    const toolCallId = randomUUID();
    const turn = said("把报价单发给王总", undefined, [
      {
        id: randomUUID(),
        role: "assistant",
        toolCalls: [
          {
            id: toolCallId,
            type: "function",
            function: { name: "askApproval", arguments: "{}" },
          },
        ],
      },
      {
        id: randomUUID(),
        role: "tool",
        toolCallId,
        content: '{"ok":true,"sent":true}',
      },
    ]);
    const { runId } = turn.input;
    const ended = heard(here, turn);
    await door.arrived;
    await suspendTenant(database, alice, { id: "boss" });
    await here.stopTenant(alice);
    await restoreTenant(database, alice);
    door.open();
    expect((await ended).at(-1)).toBe(EventType.RUN_FINISHED);
    expect(worked).toEqual([]);
    expect((await kept(turn)).map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect((await kept(turn)).at(-1)?.content).toBe(VOIDED_GOING_ON);
    await until(async () =>
      (await cardsOf(runId)).every(({ status }) => status === "failed"),
    );
    expect((await cardsOf(runId)).map(({ lastError }) => lastError)).toEqual(
      when === "card" ? [VOIDED_GOING_ON] : [],
    );
  });

test("停用整个人、别的副本传来的停止，也停得住还在进来的", async () => {
  for (const stop of [
    (here: PostgresAgentRunner) => here.stopTenant(alice),
    (here: PostgresAgentRunner, threadId: string) =>
      here.stopFromRemote({ tenantId: alice, threadId }),
  ]) {
    // 对话已经是这个人的：停用时按对话的主人找。
    const known = said("先说一句");
    await heard(server(), known);
    worked = [];
    const door = gate();
    const here = server({ entering: door.pass });
    const turn = said("整理周报", known.threadId);
    const ended = heard(here, turn);
    await door.arrived;
    expect(Boolean(await stop(here, turn.threadId))).toBe(true);
    door.open();
    expect(await ended).toEqual(CLOSED);
    expect(worked).toEqual([]);
  }
});

test("别的副本上跑着的不是点名的那一轮：不通知过去，免得停错", async () => {
  const known = said("先说一句");
  await heard(server(), known);
  const { threadId } = known;
  const elsewhere = `se-run-${randomUUID()}`;
  await as(alice, async () => {
    await database
      .insert(threadRuns)
      .values({ id: elsewhere, threadId, agentId: BOT });
    await database
      .insert(threadRunLiveness)
      .values({ runId: elsewhere, status: "running" });
  });
  const here = server();
  const told: unknown[] = [];
  here.setRemoteStopPublisher(async (target) => told.push(target) > 0);
  const { runId } = known.input;
  expect(await as(alice, () => here.stop({ threadId, runId }))).toBe(false);
  expect(told).toEqual([]);
  expect(await as(alice, () => here.stop({ threadId, runId: elsewhere }))).toBe(
    true,
  );
  expect(told).toEqual([{ tenantId: alice, threadId }]);
});

test("别的副本也在跑：这边还在进来的停下，那边的照样通知到", async () => {
  const known = said("先说一句");
  await heard(server(), known);
  const elsewhere = `se-run-${randomUUID()}`;
  await as(alice, async () => {
    await database
      .insert(threadRuns)
      .values({ id: elsewhere, threadId: known.threadId, agentId: BOT });
    await database
      .insert(threadRunLiveness)
      .values({ runId: elsewhere, status: "running" });
  });
  worked = [];
  const door = gate();
  const here = server({ entering: door.pass });
  const told: unknown[] = [];
  here.setRemoteStopPublisher(async (target) => {
    told.push(target);
    return false;
  });
  const turn = said("整理周报", known.threadId);
  const ended = heard(here, turn);
  await door.arrived;
  expect(await as(alice, () => here.stop({ threadId: turn.threadId }))).toBe(
    true,
  );
  expect(told).toEqual([{ tenantId: alice, threadId: turn.threadId }]);
  door.open();
  expect(await ended).toEqual(CLOSED);
  expect(worked).toEqual([]);
});
