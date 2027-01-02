import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import {
  AbstractAgent,
  type AssistantMessage,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import {
  NO_ANSWER_YET,
  notRun,
  OUTCOME_UNKNOWN,
  WITHDRAWN_APPROVALS_OFF,
} from "@xiongbao/shared/approval-outcomes";
import { eq, inArray, sql } from "drizzle-orm";
import { Observable } from "rxjs";
import { textOf } from "../src/agents/message-text";
import { createDatabase } from "../src/db/client";
import {
  revokedAccess,
  tasks,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
  xiongbaoAccountLinks,
} from "../src/db/schema";
import { serverTurnScope } from "../src/routines/run-turn";
import { createCardTurns } from "../src/tasks/card-turns";
import { createDelivery } from "../src/tasks/delivery";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import { withWorkSignIn } from "../src/tenant/sign-in-frame";
import {
  PostgresAgentRunner,
  ThreadBusyError,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { linesUpItself, timesItself } from "../src/threads/stopped-runs";
import { asPersonChat, asPersonsMessage } from "../src/threads/unattended-card";
import { configureSignIn } from "../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * 员工正在干活，本人又说了一句。他交代的那件活不该被掐断，后来那句也不该不见；例行任务照旧让他先说，但让开的那一轮
 * 说过什么、做到哪儿了，对话里要留着。
 *
 * 真的库、真的看板和真的运行器，只有员工是假的：说半句就停住，等测试放行才说完。
 *
 * 文件名须排在 `local-threads.test.ts` 之前（`conversation-turns.integration.test.ts` 说了为什么）。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const suite = randomUUID().slice(0, 8);
const alice = `lm-alice-${suite}`;
const BOT = `lm-bot-${suite}`;
const as = <T>(body: () => T | Promise<T>) =>
  runAsTenant(alice, async () => body());

/** 员工手上的一轮：`finish` 放它说完，`state` 是它怎么收的场。 */
type AtWork = {
  state: "working" | "done" | "stopped";
  emit: (event: Record<string, unknown>) => void;
  finish: () => void;
  input: RunAgentInput;
};
const atWork = new Map<string, AtWork>();
/** 每一次开工，同一轮开了两次就有两个。 */
const starts: string[] = [];
/** 叫停了也听不见，过后才停，像一个不理会停止的工具。 */
let deaf = false;
/** 这个员工的活在它自己的电脑上排队（外部员工）。 */
let external = false;

class Worker extends AbstractAgent {
  private stopNow: (() => void) | undefined;
  constructor() {
    super({ agentId: BOT });
  }
  override run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const { threadId, runId } = input;
      if (external) {
        linesUpItself(runId);
        timesItself(runId);
      }
      const emit = (event: Record<string, unknown>) =>
        subscriber.next(event as unknown as BaseEvent);
      const messageId = `answer-${runId}`;
      const turn: AtWork = {
        state: "working",
        emit,
        input,
        finish: () => {
          if (turn.state !== "working") return;
          turn.state = "done";
          emit({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: "，做完了",
          });
          emit({ type: EventType.TEXT_MESSAGE_END, messageId });
          emit({ type: EventType.RUN_FINISHED, threadId, runId });
          subscriber.complete();
        },
      };
      atWork.set(runId, turn);
      starts.push(runId);
      emit({ type: EventType.RUN_STARTED, threadId, runId });
      emit({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      });
      emit({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: `在做「${asked(input)}」`,
      });
      this.stopNow = () => {
        if (turn.state !== "working") return;
        turn.state = "stopped";
        if (deaf) setTimeout(() => subscriber.complete(), 200);
        else subscriber.complete();
      };
    });
  }
  override abortRun(): void {
    this.stopNow?.();
  }
}

const asked = ({ messages }: { messages: readonly Message[] }): string =>
  String(messages.findLast(({ role }) => role === "user")?.content ?? "");

const server = () =>
  new PostgresAgentRunner(database, createTaskProjector(database));

const used: string[] = [];
function said(text: string, threadId = `lm-thread-${randomUUID()}`) {
  used.push(threadId);
  const messages: Message[] = [
    { id: randomUUID(), role: "user" as const, content: text },
  ];
  return turnOf(threadId, messages);
}
function turnOf(threadId: string, messages: Message[]) {
  const agent = new Worker();
  agent.threadId = threadId;
  agent.setMessages(messages);
  return {
    threadId,
    agent,
    input: {
      threadId,
      runId: `lm-run-${randomUUID()}`,
      state: {},
      messages,
      tools: [],
      context: [],
      forwardedProps: {},
    } satisfies RunAgentInput,
  };
}
type Turn = ReturnType<typeof said>;

type Start = () => Observable<BaseEvent>;
/** 每一轮那一头听到的话。 */
const heardSaying = new Map<string, string>();
const answerIds = new Map<string, string>();
const answerId = ({ input }: Turn) => answerIds.get(input.runId) ?? "";
/** 没有开始的那几句，请回去时说的是哪一句。 */
const sentBack: (string | undefined)[] = [];
/** 一轮从头听到尾、也存好了；没能开始的，为什么。 */
const heard = (
  runner: PostgresAgentRunner,
  turn: Turn,
  enter: (
    start: Start,
  ) => Observable<BaseEvent> | Promise<Observable<BaseEvent>>,
) =>
  as(async () => {
    const stream = await enter(() => runner.run(turn));
    return new Promise<"over" | "busy">((resolve, reject) =>
      stream.subscribe({
        next: (event) => {
          if (event.type !== EventType.TEXT_MESSAGE_CONTENT) return;
          const { delta, messageId } = event as unknown as {
            delta: string;
            messageId: string;
          };
          const { runId } = turn.input;
          answerIds.set(runId, messageId);
          heardSaying.set(runId, `${heardSaying.get(runId) ?? ""}${delta}`);
        },
        error: (error: unknown) => {
          if (!(error instanceof ThreadBusyError)) return reject(error);
          sentBack.push(error.said);
          resolve("busy");
        },
        complete: () =>
          void whenRunPersisted(turn.input.runId).then(() => resolve("over")),
      }),
    );
  });
/** 和生产一样过 `serverTurnScope`；`kind` 是谁让它做的。 */
const byServer = (kind: "person" | "routine") => (start: Start) =>
  serverTurnScope({ initiator: { kind } }, async () => start());

/** 网页上说的一句。 */
const inPage = (runner: PostgresAgentRunner, turn: Turn) =>
  heard(runner, turn, (start) => asPersonChat(start));
/** 聊天软件里说的一句，和 `index.ts` 里一样进来。 */
const inChatApp = (runner: PostgresAgentRunner, turn: Turn) =>
  heard(runner, turn, (start) =>
    asPersonsMessage(turn.input.runId, () => byServer("person")(start)),
  );

async function until(holds: () => boolean | Promise<boolean>) {
  const last = Date.now() + 5_000;
  while (!(await holds())) {
    if (Date.now() > last) throw new Error("it did not happen in time");
    await Bun.sleep(10);
  }
}
const begun = async ({ input }: Turn): Promise<AtWork> => {
  await until(() => atWork.has(input.runId));
  const turn = atWork.get(input.runId);
  if (!turn) throw new Error("the turn did not begin");
  return turn;
};

/** 这一句是被请回去了，还是开工了。 */
const answerTo = (over: Promise<"over" | "busy">, turn: Turn) =>
  Promise.race([over, begun(turn).then(() => "began" as const)]);

const words = (messages: readonly Message[]) =>
  messages.map(({ role, content }) => `${role}：${String(content ?? "")}`);
/** 员工下一轮读到的这段对话。 */
const kept = (runner: PostgresAgentRunner, { threadId }: Turn) =>
  as(() => words(runner.getThreadMessages(threadId)));
/** 库里存着的这段对话。 */
const stored = async ({ threadId }: Turn) => {
  const [row] = await as(() =>
    database.select().from(threads).where(eq(threads.id, threadId)),
  );
  return words((row?.messagesSnapshot ?? []) as Message[]);
};

beforeAll(async () => {
  await as(() =>
    database
      .insert(users)
      .values({ id: alice, email: `${alice}@example.test`, name: "测试的人" }),
  );
});
beforeEach(() => {
  atWork.clear();
  starts.length = 0;
  sentBack.length = 0;
  deaf = false;
  external = false;
});
afterAll(async () => {
  await as(async () => {
    await database.delete(tasks).where(eq(tasks.tenantId, alice));
    await database.delete(threads).where(inArray(threads.id, used));
    await database.delete(users).where(eq(users.id, alice));
  });
  await database.$client.close();
});

describe("让开的一轮，说过的话留着", () => {
  test("例行任务正在做，本人先说了一句：例行任务那一轮的原话和写了一半的都在前面，下一轮读得到", async () => {
    const here = server();
    const routine = said("写今天的日报");
    const routineOver = heard(here, routine, byServer("routine"));
    const reporting = await begun(routine);

    const turn = said("先帮我订会议室", routine.threadId);
    const over = inPage(here, turn);
    const booking = await begun(turn);
    expect(reporting.state).toBe("stopped");
    expect(await routineOver).toBe("over");
    booking.finish();
    expect(await over).toBe("over");

    const conversation = [
      "user：写今天的日报",
      "assistant：在做「写今天的日报」",
      "user：先帮我订会议室",
      "assistant：在做「先帮我订会议室」，做完了",
    ];
    expect(await kept(here, turn)).toEqual(conversation);
    expect(await stored(turn)).toEqual(conversation);
  });

  test("刚点了停止就又说一句，停的那一轮还没收住：说过的话照样留着，后来那句照做", async () => {
    deaf = true;
    const here = server();
    const first = said("整理周报");
    const firstOver = inPage(here, first);
    await begun(first);
    await as(() => here.stop({ threadId: first.threadId }));
    const second = said("改成月报", first.threadId);
    const secondOver = inPage(here, second);
    (await begun(second)).finish();
    expect(await firstOver).toBe("over");
    expect(await secondOver).toBe("over");
    const conversation = [
      "user：整理周报",
      "assistant：在做「整理周报」",
      "user：改成月报",
      "assistant：在做「改成月报」，做完了",
    ];
    expect(await kept(here, second)).toEqual(conversation);
    expect(await stored(second)).toEqual(conversation);
  });

  test("让开时正用着工具：那一步写明没有做完，不留一个没答复的调用", async () => {
    const here = server();
    const routine = said("写今天的日报");
    const routineOver = heard(here, routine, byServer("routine"));
    (await begun(routine)).emit({
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-1",
      toolCallName: "computer_run_command",
    });
    const turn = said("先帮我订会议室", routine.threadId);
    const over = inPage(here, turn);
    (await begun(turn)).finish();
    await Promise.all([routineOver, over]);
    const messages = await as(() => here.getThreadMessages(turn.threadId));
    const answer = messages.find(({ role }) => role === "tool");
    expect(String(answer?.content)).toContain("这一步还没有开始");
    // 这一轮的事件也收了尾，打开网页接着看的人不会以为它还在做。
    const roles = messages.map(({ role }) => role);
    expect(roles.indexOf("tool")).toBeLessThan(roles.lastIndexOf("user"));
  });
});

describe("本人交代的活正在做，他又说了一句", () => {
  for (const [where, say] of [
    ["网页上", inPage],
    ["聊天软件里", inChatApp],
  ] as const)
    test(`${where}：前一件接着做完，这一句没有开始，什么也没留下；做完以后再说就照做`, async () => {
      const here = server();
      const first = said("整理周报");
      const firstOver = say(here, first);
      const weekly = await begun(first);

      const second = said("再核对账单", first.threadId);
      expect(await answerTo(say(here, second), second)).toBe("busy");
      // 请回去的时候说得出是哪一句：页面上画着好几句，回音只有一条。
      expect(sentBack).toEqual(["再核对账单"]);
      expect(weekly.state).toBe("working");
      expect(atWork.has(second.input.runId)).toBe(false);
      expect(
        await as(() =>
          database
            .select()
            .from(tasks)
            .where(eq(tasks.runRef, second.input.runId)),
        ),
      ).toEqual([]);

      weekly.finish();
      expect(await firstOver).toBe("over");
      const again = said("再核对账单", first.threadId);
      const againOver = say(here, again);
      (await begun(again)).finish();
      expect(await againOver).toBe("over");
      const conversation = [
        "user：整理周报",
        "assistant：在做「整理周报」，做完了",
        "user：再核对账单",
        "assistant：在做「再核对账单」，做完了",
      ];
      expect(await kept(here, again)).toEqual(conversation);
      expect(await stored(again)).toEqual(conversation);
    }, 15_000);

  test("没有开始的那一句，网页下次带着它一起来：不当成说过两遍，员工也只读到一遍", async () => {
    const here = server();
    const first = said("整理周报");
    const firstOver = inPage(here, first);
    const weekly = await begun(first);
    const refused = said("再核对账单", first.threadId);
    expect(await inPage(here, refused)).toBe("busy");
    weekly.finish();
    await firstOver;

    // 页面上画着它，重新说的那一句跟在后面；再往后的每一句也都带着它。
    const page: Message[] = [
      ...first.input.messages,
      ...refused.input.messages,
    ];
    const conversation = [
      "user：整理周报",
      "assistant：在做「整理周报」，做完了",
    ];
    for (const text of ["再核对账单", "发给老王"]) {
      page.push({ id: randomUUID(), role: "user", content: text });
      const next = turnOf(first.threadId, [...page]);
      const over = inPage(here, next);
      const turn = await begun(next);
      expect(
        turn.input.messages.filter(({ content }) => content === "再核对账单"),
      ).toHaveLength(1);
      turn.finish();
      expect(await over).toBe("over");
      conversation.push(`user：${text}`, `assistant：在做「${text}」，做完了`);
      expect(await kept(here, next)).toEqual(conversation);
      expect(await stored(next)).toEqual(conversation);
    }
  });

  /** 网页断过网，没听到回音：原来那条又发一次，或者又打了一遍。 */
  for (const [how, again] of [
    [
      "原来那条又发了一次",
      // 编号一样就是同一条，内容的写法不一定一样。
      ({ input }: Turn) =>
        input.messages.map(
          (message): Message => ({
            id: message.id,
            role: "user",
            content: [{ type: "text", text: String(message.content) }],
          }),
        ),
    ],
    [
      "又打了一遍发出来",
      ({ input }: Turn): Message[] => [
        ...input.messages,
        { id: randomUUID(), role: "user", content: " 整理周报 " },
      ],
    ],
  ] as const)
    test(`网页把正在做的那一句${how}：马上说它正在做、不用再发，不做第二遍，也不算说过两遍`, async () => {
      const here = server();
      const first = said("整理周报");
      const firstOver = inPage(here, first);
      const weekly = await begun(first);
      const repeat = turnOf(first.threadId, again(first));
      const asked = Date.now();
      expect(await inPage(here, repeat)).toBe("over");
      expect(Date.now() - asked).toBeLessThan(2_500);
      const answer = heardSaying.get(repeat.input.runId);
      expect(answer).toContain("它正在做，不用再发");
      expect(atWork.has(repeat.input.runId)).toBe(false);
      expect(weekly.state).toBe("working");
      weekly.finish();
      expect(await firstOver).toBe("over");

      // 页面上画着这几条，再说别的时都带着来。
      const next = turnOf(first.threadId, [
        ...repeat.input.messages,
        {
          id: answerId(repeat),
          role: "assistant",
          content: answer ?? "",
        },
        { id: randomUUID(), role: "user", content: "发给老王" },
      ]);
      const over = inPage(here, next);
      const sending = await begun(next);
      expect(
        sending.input.messages.map(({ content }) => textOf(content)),
      ).toEqual(["整理周报", "发给老王"]);
      sending.finish();
      expect(await over).toBe("over");
      expect(await kept(here, next)).toEqual([
        "user：整理周报",
        "assistant：在做「整理周报」，做完了",
        "user：发给老王",
        "assistant：在做「发给老王」，做完了",
      ]);
    });

  test("聊天软件里把正在做的那一句又说了一遍：照旧等着，不当成断了网", async () => {
    const here = server();
    const first = said("整理周报");
    const firstOver = inChatApp(here, first);
    const weekly = await begun(first);
    const second = said("整理周报", first.threadId);
    expect(await answerTo(inChatApp(here, second), second)).toBe("busy");
    weekly.finish();
    expect(await firstOver).toBe("over");
  });

  test("没有开始的那一句，原样再发一次就照做", async () => {
    const here = server();
    const first = said("整理周报");
    const firstOver = inPage(here, first);
    const weekly = await begun(first);
    const words = said("再核对账单", first.threadId).input.messages;
    expect(await inPage(here, turnOf(first.threadId, words))).toBe("busy");
    weekly.finish();
    await firstOver;
    const again = turnOf(first.threadId, words);
    const over = inPage(here, again);
    (await begun(again)).finish();
    expect(await over).toBe("over");
    expect(await kept(here, again)).toContain("user：再核对账单");
  });

  test("后一句还在等的时候把它停掉：停的只是它，前一件接着做完", async () => {
    const here = server();
    const first = said("整理周报");
    const firstOver = inPage(here, first);
    const weekly = await begun(first);
    const second = said("再核对账单", first.threadId);
    const secondOver = inPage(here, second);
    await Bun.sleep(300);
    await as(() =>
      here.stop({ threadId: first.threadId, runId: second.input.runId }),
    );
    expect(await secondOver).toBe("over");
    expect(atWork.has(second.input.runId)).toBe(false);
    expect(weekly.state).toBe("working");
    weekly.finish();
    expect(await firstOver).toBe("over");
    expect(await kept(here, first)).toEqual([
      "user：整理周报",
      "assistant：在做「整理周报」，做完了",
    ]);
  });

  test("批准以后接着做的那部分也是他交代的活：后来的话不掐断它", async () => {
    const here = server();
    const rest = said("整理周报");
    const restOver = heard(here, rest, byServer("person"));
    const weekly = await begun(rest);
    const next = said("再核对账单", rest.threadId);
    expect(await answerTo(inPage(here, next), next)).toBe("busy");
    expect(weekly.state).toBe("working");
    weekly.finish();
    expect(await restOver).toBe("over");
  });

  test("批准以后接着做的那部分刚进来、还没开工：按他原来那句也停得住", async () => {
    const here = server();
    const preflight = Promise.withResolvers<null>();
    Object.assign(here, { preflight: () => preflight.promise });
    const first = said("整理周报");
    const rest = said("整理周报", first.threadId);
    const restOver = heard(here, rest, (start) =>
      serverTurnScope(
        {
          initiator: { kind: "person" },
          continuation: {
            snapshot: {
              runId: first.input.runId,
              toolCallId: "call-pay",
              toolName: "pay",
            },
            result: { content: "已经付好了。" },
          },
        } as Parameters<typeof serverTurnScope>[0],
        async () => start(),
      ),
    );
    await Bun.sleep(50);
    expect(
      await as(() => here.stopWorkOn(first.threadId, first.input.runId)),
    ).toBe(true);
    preflight.resolve(null);
    expect(await restOver).toBe("over");
    expect(atWork.get(rest.input.runId)?.state).toBe("stopped");
  });

  test("两句前后脚到：先到的做，后到的不顶掉它", async () => {
    const here = server();
    const first = said("整理周报");
    const second = said("再核对账单", first.threadId);
    const firstOver = inPage(here, first);
    const secondOver = inPage(here, second);
    const weekly = await begun(first);
    expect(await answerTo(secondOver, second)).toBe("busy");
    expect(weekly.state).toBe("working");
    weekly.finish();
    expect(await firstOver).toBe("over");
  });

  test("那件活跑在另一台服务器上，也不抢着开工；它那边早没动静了的不算", async () => {
    const here = server();
    const threadId = `lm-thread-${randomUUID()}`;
    const elsewhere = `lm-run-${randomUUID()}`;
    used.push(threadId);
    await as(async () => {
      await database.insert(threads).values({ id: threadId, agentId: BOT });
      await database
        .insert(threadRuns)
        .values({ id: elsewhere, threadId, agentId: BOT, eventCount: 1 });
      await database
        .insert(threadRunLiveness)
        .values({ runId: elsewhere, status: "running" });
    });
    const turn = said("再核对账单", threadId);
    expect(await answerTo(inPage(here, turn), turn)).toBe("busy");

    await as(() =>
      database
        .update(threadRunLiveness)
        .set({ heartbeatAt: sql`now() - interval '15 seconds'` })
        .where(eq(threadRunLiveness.runId, elsewhere)),
    );
    const again = said("再核对账单", threadId);
    const over = inPage(here, again);
    (await begun(again)).finish();
    expect(await over).toBe("over");
  });
});

/** 还没有人答的一步，页面发出去时替它补上的那句（`repair-history.ts`）。 */
const UNANSWERED = notRun(
  "no result came back for this call before the conversation moved on.",
);
/** 员工在卡上问他的一步，和他点的那个（`undefined`：还没有人答，页面替它占着位置）。 */
const onCard = (call: string, choice?: string): Message[] => [
  {
    id: `asked-${call}`,
    role: "assistant",
    toolCalls: [
      {
        id: call,
        type: "function",
        function: { name: "askChoice", arguments: '{"title":"发给谁"}' },
      },
    ],
  },
  {
    id: randomUUID(),
    role: "tool",
    toolCallId: call,
    content: choice ?? UNANSWERED,
  },
];
/**
 * 员工在同一条消息里先画一张表，再问他：画表的结果只有当时开着的那个页面交得出来（`drawn`），后来打开的页面不再画一遍。
 */
const besideTable = (choice: string, drawn: boolean): Message[] => {
  const [asks, answer] = onCard("call-1", choice) as [Message, Message];
  const table = {
    id: "table-1",
    type: "function" as const,
    function: { name: "renderTable", arguments: "{}" },
  };
  return [
    {
      ...asks,
      toolCalls: [table, ...((asks as AssistantMessage).toolCalls ?? [])],
    } as Message,
    {
      id: randomUUID(),
      role: "tool",
      toolCallId: table.id,
      content: drawn ? "It is now on screen for the person." : UNANSWERED,
    },
    answer,
  ];
};
/** 在网页的卡片上点了一个，这就把网页关了。 */
const answersAndLeaves = (runner: PostgresAgentRunner, turn: Turn) =>
  as(async () => {
    const page = (await asPersonChat(() => runner.run(turn))).subscribe({
      error: () => {},
    });
    await Bun.sleep(300);
    page.unsubscribe();
  });

describe("他在卡片上点的答复，赶上前一件还在做", () => {
  /** 员工在卡上问过他，他还没答；别处说的一句正在做。 */
  const askedWhileBusy = async (here: PostgresAgentRunner) => {
    const asking = said("写封信，问我发给谁");
    const over = inPage(here, asking);
    (await begun(asking)).finish();
    await over;
    const other = turnOf(asking.threadId, [
      ...asking.input.messages,
      { id: randomUUID(), role: "user", content: "查库存" },
    ]);
    const otherOver = inPage(here, other);
    const checking = await begun(other);
    const chosen = (...cards: Message[][]) =>
      turnOf(asking.threadId, [...asking.input.messages, ...cards.flat()]);
    return { checking, otherOver, chosen, threadId: asking.threadId };
  };

  test("点完就关了网页：前一件不掐断，轮到了照做", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    await answersAndLeaves(here, answer);
    expect(checking.state).toBe("working");
    checking.finish();
    expect(await otherOver).toBe("over");
    (await begun(answer)).finish();
    await until(async () => (await stored(answer)).includes("tool：发给老王"));
  });

  for (const [how, held] of [
    ["", false],
    ["；对话里还留着这张卡没人答时占的位置", true],
  ] as const)
    test(`关了又打开，改选了另一个：只照后选的做${how}`, async () => {
      const here = server();
      const { checking, otherOver, chosen, threadId } =
        await askedWhileBusy(here);
      let working = checking;
      let workingOver = otherOver;
      if (held) {
        checking.finish();
        await otherOver;
        const next = turnOf(threadId, [
          ...onCard("call-1"),
          { id: randomUUID(), role: "user", content: "再查一遍" },
        ]);
        const nextOver = inPage(here, next);
        (await begun(next)).finish();
        await nextOver;
        const last = said("核对数目", threadId);
        workingOver = inPage(here, last);
        working = await begun(last);
      }
      const before = chosen(onCard("call-1", "发给老王"));
      await answersAndLeaves(here, before);
      const after = chosen(onCard("call-1", "发给老李"));
      const afterOver = inPage(here, after);
      await Bun.sleep(300);
      working.finish();
      await workingOver;
      (await begun(after)).finish();
      expect(await afterOver).toBe("over");
      await Bun.sleep(1_200);
      expect(atWork.has(before.input.runId)).toBe(false);
    }, 15_000);

  test("已经照着做了，同一张卡又点了一次：说它正在做，不做第二遍", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    await answersAndLeaves(here, answer);
    checking.finish();
    await otherOver;
    const sending = await begun(answer);
    const again = chosen(onCard("call-1", "发给老李"));
    expect(await inPage(here, again)).toBe("over");
    expect(heardSaying.get(again.input.runId)).toContain("它正在做，不用再发");
    expect(sending.state).toBe("working");
    sending.finish();
    await whenRunPersisted(answer.input.runId);
    expect(atWork.has(again.input.runId)).toBe(false);
  });

  test("同一条消息里还画了一张表：在后来打开的页面上改选，只照后选的做", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const before = chosen(besideTable("发给老王", true));
    await answersAndLeaves(here, before);
    const after = chosen(besideTable("发给老李", false));
    const afterOver = inPage(here, after);
    await Bun.sleep(300);
    checking.finish();
    await otherOver;
    (await begun(after)).finish();
    expect(await afterOver).toBe("over");
    await Bun.sleep(1_200);
    expect(atWork.has(before.input.runId)).toBe(false);
  }, 15_000);

  test("同一条消息里还画了一张表：照后来打开的页面上点的在做，先开的页面又点了一次，不做第二遍", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const answer = chosen(besideTable("发给老李", false));
    await answersAndLeaves(here, answer);
    checking.finish();
    await otherOver;
    const sending = await begun(answer);
    const again = chosen(besideTable("发给老王", true));
    expect(await inPage(here, again)).toBe("over");
    expect(heardSaying.get(again.input.runId)).toContain("它正在做，不用再发");
    expect(sending.state).toBe("working");
    sending.finish();
    await whenRunPersisted(answer.input.runId);
    expect(atWork.has(again.input.runId)).toBe(false);
  });

  test("同一条消息里两张都要他答的卡，两个页面各答了一张：两张都照做", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const both = (one?: string, two?: string): Message[] => {
      const [first, firstAnswer] = onCard("call-1", one) as [Message, Message];
      const [second, secondAnswer] = onCard("call-2", two) as [
        Message,
        Message,
      ];
      const calls = [first, second].flatMap(
        (message) => (message as AssistantMessage).toolCalls ?? [],
      );
      return [
        { ...first, toolCalls: calls } as Message,
        firstAnswer,
        secondAnswer,
      ];
    };
    const one = chosen(both("发给老王"));
    await answersAndLeaves(here, one);
    const two = chosen(both(undefined, "明早九点"));
    await answersAndLeaves(here, two);
    checking.finish();
    await otherOver;
    (await begun(one)).finish();
    (await begun(two)).finish();
    await whenRunPersisted(two.input.runId);
  }, 15_000);

  for (const [how, first] of [
    ["还没有人答，占着位置", UNANSWERED],
    ["还在等他决定，占着位置", NO_ANSWER_YET],
    ["没有跟着来", undefined],
  ] as const)
    test(`两张卡各点各的，前一张照着做时后一张${how}：两张都照做，谁也不吃掉谁`, async () => {
      const here = server();
      const { checking, otherOver, chosen } = await askedWhileBusy(here);
      const one = onCard("call-1", "发给老王");
      // 点前一张的时候，后一张还没有人答。
      const answer = chosen(one, ...(first ? [onCard("call-2", first)] : []));
      await answersAndLeaves(here, answer);
      checking.finish();
      await otherOver;
      const sending = await begun(answer);
      // 页面读到的对话里，前一张的答复也在。
      const other = chosen(one, onCard("call-2", "明早九点"));
      const otherCard = inPage(here, other);
      await Bun.sleep(300);
      expect(sending.state).toBe("working");
      sending.finish();
      (await begun(other)).finish();
      expect(await otherCard).toBe("over");
    });

  for (const result of ["", WITHDRAWN_APPROVALS_OFF])
    test(`前一张照着做时，另一步交回来的是${result ? "「没有做」" : "空的"}：也接着它往下做`, async () => {
      const here = server();
      const { checking, otherOver, chosen } = await askedWhileBusy(here);
      const one = onCard("call-1", "发给老王");
      const answer = chosen(one, onCard("call-2"));
      await answersAndLeaves(here, answer);
      checking.finish();
      await otherOver;
      const sending = await begun(answer);
      const other = chosen(one, onCard("call-2", result));
      const otherOverToo = inPage(here, other);
      await Bun.sleep(300);
      expect(sending.state).toBe("working");
      sending.finish();
      (await begun(other)).finish();
      expect(await otherOverToo).toBe("over");
    });

  test("连接断了，同一个请求又发来一次：不做第二遍", async () => {
    const here = server();
    const { checking, otherOver, chosen, threadId } =
      await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    const resent = () => {
      const again = turnOf(threadId, answer.input.messages);
      again.input.runId = answer.input.runId;
      return again;
    };
    await answersAndLeaves(here, answer);
    // 还在等的时候一次，照着做的时候又一次。
    expect(await inPage(here, resent())).toBe("over");
    expect(heardSaying.get(answer.input.runId)).toContain("不用再发");
    expect(checking.state).toBe("working");
    checking.finish();
    await otherOver;
    const sending = await begun(answer);
    expect(await inPage(here, resent())).toBe("over");
    expect(sending.state).toBe("working");
    sending.finish();
    await whenRunPersisted(answer.input.runId);
    await Bun.sleep(1_200);
    expect(starts.filter((id) => id === answer.input.runId)).toHaveLength(1);
  }, 15_000);

  test("按了停止，紧接着说一句新的：等着的那张卡这才醒过来，不掐断新的", async () => {
    const here = server();
    const { otherOver, chosen, threadId } = await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    // 它睡到新的那句开工以后才醒。
    const awake = Promise.withResolvers<void>();
    const ownWork = here.ownWork.bind(here);
    here.ownWork = async (where, runId) => {
      const going = await ownWork(where, runId);
      if (runId !== answer.input.runId || going) return going;
      await awake.promise;
      return going;
    };
    await answersAndLeaves(here, answer);
    await as(() => here.stop({ threadId }));
    await otherOver;
    const next = said("换一件", threadId);
    const nextOver = inPage(here, next);
    const changing = await begun(next);
    awake.resolve();
    await Bun.sleep(1_500);
    expect(changing.state).toBe("working");
    changing.finish();
    expect(await nextOver).toBe("over");
    expect(atWork.has(answer.input.runId)).toBe(false);
  }, 15_000);

  test("两张都在等，分别从两个页面点的，谁也没带着谁：两张都照做", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const one = chosen(onCard("call-1", "发给老王"));
    await answersAndLeaves(here, one);
    const two = chosen(onCard("call-2", "明早九点"));
    await answersAndLeaves(here, two);
    checking.finish();
    await otherOver;
    (await begun(one)).finish();
    (await begun(two)).finish();
    await whenRunPersisted(two.input.runId);
  }, 15_000);

  test("关了网页以后按停止：两件都不再做，再说一句照做", async () => {
    const here = server();
    const { checking, otherOver, chosen, threadId } =
      await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    await answersAndLeaves(here, answer);
    await as(() => here.stop({ threadId }));
    expect(await otherOver).toBe("over");
    expect(checking.state).toBe("stopped");
    await Bun.sleep(1_500);
    expect(atWork.has(answer.input.runId)).toBe(false);
    const next = said("换一件", threadId);
    const nextOver = inPage(here, next);
    (await begun(next)).finish();
    expect(await nextOver).toBe("over");
  });

  test("关了网页以后整个账号停用了：轮到了也不做，恢复了也不补", async () => {
    const here = server();
    const { checking, otherOver, chosen } = await askedWhileBusy(here);
    const answer = chosen(onCard("call-1", "发给老王"));
    await answersAndLeaves(here, answer);
    const email = `${alice}@example.test`;
    await runAsTenant("platform", () =>
      database.insert(revokedAccess).values({ email, revokedBy: alice }),
    );
    try {
      checking.finish();
      await otherOver;
      await Bun.sleep(1_500);
    } finally {
      await runAsTenant("platform", () =>
        database.delete(revokedAccess).where(eq(revokedAccess.email, email)),
      );
    }
    await Bun.sleep(1_200);
    expect(atWork.has(answer.input.runId)).toBe(false);
  });
});

describe("答复还在等的时候，问他的那件活取消了，或者换人做了", () => {
  const delivery = createDelivery(database);
  /** 他在跟的一件活；`minutes`：比现在早接（负）、晚接（正）多少分钟。 */
  const followed = (threadId: string, title: string, minutes = 0) =>
    as(async () => {
      const [card] = await database
        .insert(tasks)
        .values({
          title,
          executorAgentId: BOT,
          source: "chat",
          status: "running",
          tracked: true,
          acceptedAt: new Date(Date.now() + minutes * 60_000),
          threadRef: threadId,
        })
        .returning({ id: tasks.id });
      if (!card) throw new Error("no card was filed");
      return card.id;
    });
  const card = (id: string) =>
    as(async () => {
      const [row] = await database.select().from(tasks).where(eq(tasks.id, id));
      return row;
    });
  const cardsIn = (threadId: string) =>
    as(async () =>
      (await database.select().from(tasks)).filter(
        (one) => one.threadRef === threadId || one.channelRef === threadId,
      ),
    );
  /** 在跟的一件活问他发给谁；他还没答，手机上补的一句正在做。 */
  async function askedOnItsCard(here: PostgresAgentRunner) {
    const asking = said("写封信，问我发给谁");
    const { threadId } = asking;
    const cardId = await followed(threadId, "把报价发给客户");
    const askingOver = inPage(here, asking);
    const at = await begun(asking);
    const call = `call-${randomUUID()}`;
    for (const event of [
      {
        type: EventType.TOOL_CALL_START,
        toolCallName: "askChoice",
        parentMessageId: `answer-${asking.input.runId}`,
      },
      { type: EventType.TOOL_CALL_ARGS, delta: "{}" },
      { type: EventType.TOOL_CALL_END },
    ])
      at.emit({ ...event, toolCallId: call });
    at.finish();
    await askingOver;
    const other = turnOf(threadId, [
      ...asking.input.messages,
      { id: randomUUID(), role: "user", content: "顺便查下库存" },
    ]);
    const otherOver = inPage(here, other);
    const checking = await begun(other);
    const answer = turnOf(threadId, [
      ...asking.input.messages,
      ...onCard(call, "发给老王"),
    ]);
    /** 和看板上、聊天软件里取消一件活一样：先收卡，再停它那一轮。 */
    const cancels = async (id: string) => {
      const cancelled = await as(() =>
        delivery.cancelTask(alice, id, `user:${alice}`),
      );
      await stopsRound(cancelled?.runId ?? null);
    };
    const { stopRound } = createCardTurns({
      database,
      runner: here,
      runTurn: async () => {
        throw new Error("no turn is started here");
      },
    });
    const stopsRound = (runId: string | null) =>
      as(() => stopRound(alice, { threadId, agentId: BOT, runId }));
    return {
      threadId,
      cardId,
      checking,
      otherOver,
      answer,
      cancels,
      stopsRound,
    };
  }

  test("取消了：关着网页点的答复不再做，也不另开一张卡、不挂到别的活上", async () => {
    const here = server();
    const { threadId, cardId, otherOver, answer, cancels } =
      await askedOnItsCard(here);
    const older = await followed(threadId, "更早接的一件", -60);
    await answersAndLeaves(here, answer);
    await cancels(cardId);
    await otherOver;
    await Bun.sleep(1_500);
    expect(atWork.has(answer.input.runId)).toBe(false);
    expect((await card(cardId))?.status).toBe("cancelled");
    expect((await card(older))?.activeRunRef).toBeNull();
    expect(await cardsIn(threadId)).toHaveLength(2);
  }, 15_000);

  test("取消了，网页还开着：告诉他答复没有再交给员工", async () => {
    const here = server();
    const { cardId, otherOver, answer, cancels } = await askedOnItsCard(here);
    const over = inPage(here, answer).then(
      () => "over",
      (error: Error) => error.message,
    );
    await Bun.sleep(300);
    await cancels(cardId);
    await otherOver;
    expect(await over).toBe(
      "这件活已经取消或者换人做了，你在卡片上的答复没有再交给它。",
    );
    expect(atWork.has(answer.input.runId)).toBe(false);
  }, 15_000);

  test("换了人做：原来那位不再照答复做", async () => {
    const here = server();
    const { cardId, otherOver, answer, stopsRound } =
      await askedOnItsCard(here);
    await answersAndLeaves(here, answer);
    const round = (await card(cardId))?.activeRunRef ?? null;
    await as(() =>
      database
        .update(tasks)
        .set({
          executorAgentId: `another-${suite}`,
          threadRef: `elsewhere-${suite}`,
          activeRunRef: null,
        })
        .where(eq(tasks.id, cardId)),
    );
    await stopsRound(round);
    await otherOver;
    await Bun.sleep(1_500);
    expect(atWork.has(answer.input.runId)).toBe(false);
  }, 15_000);

  test("取消的是同一段对话里的另一件：这个答复照做，还挂在问他的那张卡上", async () => {
    const here = server();
    const { threadId, cardId, checking, otherOver, answer } =
      await askedOnItsCard(here);
    const later = await followed(threadId, "后来接的一件", 1);
    await answersAndLeaves(here, answer);
    await as(() => delivery.cancelTask(alice, later, `user:${alice}`));
    checking.finish();
    await otherOver;
    const sending = await begun(answer);
    expect((await card(cardId))?.activeRunRef).toBe(answer.input.runId);
    sending.finish();
    await whenRunPersisted(answer.input.runId);
  }, 15_000);

  test("先取消，过后才点的答复：是他最后的意思，照做", async () => {
    const here = server();
    const { cardId, checking, otherOver, answer } = await askedOnItsCard(here);
    await as(() => delivery.cancelTask(alice, cardId, `user:${alice}`));
    await answersAndLeaves(here, answer);
    checking.finish();
    await otherOver;
    (await begun(answer)).finish();
    await whenRunPersisted(answer.input.runId);
  }, 15_000);
});

describe("后一句还在等的时候断开熊宝账号：停不停，看在做的那件自己凭哪种登录", () => {
  for (const [atWorkBy, waitsBy, left] of [
    ["own", "xiongbao", "working"],
    ["xiongbao", "own", "stopped"],
  ] as const)
    test(`在做的凭 ${atWorkBy}，等着的凭 ${waitsBy}`, async () => {
      const here = server();
      const first = said("整理周报");
      const firstOver = withWorkSignIn(alice, atWorkBy, () =>
        inPage(here, first),
      ).catch(() => "cut");
      const weekly = await begun(first);
      const second = said("再核对账单", first.threadId);
      const secondOver = withWorkSignIn(alice, waitsBy, () =>
        inPage(here, second),
      ).catch(() => "cut");
      await Bun.sleep(300);
      await here.stopTenant(alice, { keepOwn: true });
      expect(weekly.state).toBe(left);
      weekly.finish();
      await firstOver;
      await Promise.race([
        secondOver,
        begun(second).then((turn) => turn.finish()),
      ]);
      await secondOver;
    }, 15_000);
});

describe("凭熊宝登录说的在等，前一件凭邮箱登录：这时断开熊宝账号，网页也都退了登录", () => {
  const linked = (disabled: boolean) =>
    runAsTenant("platform", () =>
      database
        .update(xiongbaoAccountLinks)
        .set({ disabled })
        .where(eq(xiongbaoAccountLinks.userId, alice)),
    );
  beforeAll(async () => {
    configureSignIn({ database });
    await as(() =>
      database.insert(xiongbaoAccountLinks).values({
        userId: alice,
        accountId: randomUUID(),
        userName: "熊宝用户",
      }),
    );
  });
  afterEach(() => linked(false));
  afterAll(async () => {
    configureSignIn({});
    await as(() =>
      database
        .delete(xiongbaoAccountLinks)
        .where(eq(xiongbaoAccountLinks.userId, alice)),
    );
  });
  /** 一个网页；`leave` 是它退了登录，连接断开（`closeOnSignOut`，`copilot.ts`）。 */
  const page = async (
    here: PostgresAgentRunner,
    turn: Turn,
    via: "own" | "xiongbao",
  ) =>
    withWorkSignIn(alice, via, () =>
      as(async () => {
        const stream = await asPersonChat(() => here.run(turn));
        const open = stream.subscribe({ error: () => {} });
        return { leave: () => open.unsubscribe() };
      }),
    );
  /** 员工问过「发给谁」，现在凭邮箱登录让他查库存，正在查；`last` 是凭熊宝登录接着交来的。 */
  const waiting = async (last: Message[]) => {
    const here = server();
    const asking = said("写封信，问我发给谁");
    await page(here, asking, "own");
    (await begun(asking)).finish();
    await whenRunPersisted(asking.input.runId);
    const first = turnOf(asking.threadId, [
      ...asking.input.messages,
      { id: randomUUID(), role: "user", content: "查库存" },
    ]);
    const firstPage = await page(here, first, "own");
    const checking = await begun(first);
    const later = turnOf(asking.threadId, [...asking.input.messages, ...last]);
    const laterPage = await page(here, later, "xiongbao");
    await Bun.sleep(300);
    const cut = async () => {
      await linked(true);
      firstPage.leave();
      laterPage.leave();
      await as(() => here.stopTenant(alice, { keepOwn: true }));
    };
    return { here, first, checking, later, laterPage, cut };
  };

  test("卡片上点的答复：不开工，前一件照做；对话里写明为什么，再答一次就照做", async () => {
    const { here, first, checking, later, cut } = await waiting(
      onCard("call-cut", "发给老王"),
    );
    await cut();
    await Bun.sleep(300);
    expect(checking.state).toBe("working");
    checking.finish();
    await until(async () =>
      (await stored(first)).join().includes("熊宝账号停用或注销了"),
    );
    expect(atWork.has(later.input.runId)).toBe(false);
    await linked(false);
    const again = turnOf(later.threadId, later.input.messages);
    await page(here, again, "own");
    (await begun(again)).finish();
    await whenRunPersisted(again.input.runId);
    expect((await stored(first)).join()).toContain("查库存");
  }, 15_000);

  test("刚打的一句：不开工，也不说收到过，网页留着原话可以重发", async () => {
    const id = randomUUID();
    const { here, checking, later, cut } = await waiting([
      { id, role: "user", content: "再核对账单" },
    ]);
    const since = Date.now() - 2_000;
    await cut();
    await Bun.sleep(300);
    checking.finish();
    await whenRunPersisted(later.input.runId);
    expect(atWork.has(later.input.runId)).toBe(false);
    expect(
      await as(() => here.tookMessages(later.threadId, [id], since)),
    ).toMatchObject({ taken: [], arriving: [], unclear: false });
  }, 15_000);

  test("刚打的一句，网页先关了，它没有开工：断开时前一件照做", async () => {
    const { here, checking, later, laterPage } = await waiting([
      { id: randomUUID(), role: "user", content: "再核对账单" },
    ]);
    laterPage.leave();
    await Bun.sleep(300);
    await linked(true);
    await as(() => here.stopTenant(alice, { keepOwn: true }));
    await Bun.sleep(300);
    expect(checking.state).toBe("working");
    checking.finish();
    expect(atWork.has(later.input.runId)).toBe(false);
  }, 15_000);

  test("本人自己停掉的答复：不开工，也不说成是断开", async () => {
    const { here, first, checking, later } = await waiting(
      onCard("call-stop", "发给老李"),
    );
    await as(() =>
      here.stop({ threadId: later.threadId, runId: later.input.runId }),
    );
    checking.finish();
    await whenRunPersisted(first.input.runId);
    await Bun.sleep(300);
    expect(atWork.has(later.input.runId)).toBe(false);
    expect((await stored(first)).join()).not.toContain("熊宝账号");
  }, 15_000);
});

describe("这些照旧马上能说", () => {
  test("刚点了停止：停止晚一点才到，也不说还在忙", async () => {
    const here = server();
    const first = said("整理周报");
    const firstOver = inPage(here, first);
    await begun(first);
    const second = said("改成月报", first.threadId);
    const secondOver = inPage(here, second);
    await Bun.sleep(300);
    expect(atWork.has(second.input.runId)).toBe(false);
    await as(() =>
      here.stop({ threadId: first.threadId, runId: first.input.runId }),
    );
    (await begun(second)).finish();
    expect(await firstOver).toBe("over");
    expect(await secondOver).toBe("over");
  });

  test("页面上的工具做完，把结果交回来接着做：别的话正在做就等它，不拒收", async () => {
    const here = server();
    const first = said("打开报表");
    const firstOver = inPage(here, first);
    const opening = await begun(first);
    const back = turnOf(first.threadId, [
      ...first.input.messages,
      {
        id: randomUUID(),
        role: "assistant",
        toolCalls: [
          {
            id: "call-page",
            type: "function",
            function: { name: "open_report", arguments: "{}" },
          },
        ],
      },
      {
        id: randomUUID(),
        role: "tool",
        toolCallId: "call-page",
        content: "打开了",
      },
    ]);
    const backOver = inPage(here, back);
    // 比说一句话时等的久得多，也不说忙。
    expect(
      await Promise.race([backOver, Bun.sleep(4_000).then(() => "waiting")]),
    ).toBe("waiting");
    expect(opening.state).toBe("working");
    opening.finish();
    expect(await firstOver).toBe("over");
    (await begun(back)).finish();
    expect(await backOver).toBe("over");
  }, 15_000);

  test("它在等本人到电脑前：他这时说话就是来答它的", async () => {
    const here = server();
    const first = said("登录网银查余额");
    const firstOver = inPage(here, first);
    (await begun(first)).emit({
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-help",
      toolCallName: "computer_request_help",
    });
    const second = said("登录好了", first.threadId);
    const secondOver = inPage(here, second);
    (await begun(second)).finish();
    expect(await firstOver).toBe("over");
    expect(await secondOver).toBe("over");
    expect((await kept(here, second))[0]).toBe("user：登录网银查余额");
  });

  test("外部员工手上那一步还在电脑上做：记录里不说它停了", async () => {
    external = true;
    const here = server();
    const first = said("改代码");
    const firstOver = inPage(here, first);
    (await begun(first)).emit({
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-build",
      toolCallName: "acp/execute",
    });
    const second = said("再加个测试", first.threadId);
    const secondOver = inPage(here, second);
    (await begun(second)).finish();
    await firstOver;
    await secondOver;
    expect(await kept(here, second)).toContain(`tool：${OUTCOME_UNKNOWN}`);
  });

  test("外部员工：话交给它自己排队，这边不拦", async () => {
    external = true;
    const here = server();
    const first = said("改代码");
    const firstOver = inPage(here, first);
    await begun(first);
    const second = said("再加个测试", first.threadId);
    const secondOver = inPage(here, second);
    (await begun(second)).finish();
    expect(await firstOver).toBe("over");
    expect(await secondOver).toBe("over");
  });
});
