import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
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
import { textOf } from "../src/agents/message-text";
import { createDatabase } from "../src/db/client";
import {
  tasks,
  threadRunLiveness,
  threadRuns,
  threads,
  users,
} from "../src/db/schema";
import { serverTurnScope } from "../src/routines/run-turn";
import { createTaskProjector } from "../src/tasks/projector";
import { runAsTenant } from "../src/tenant/context";
import {
  PostgresAgentRunner,
  ThreadBusyError,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { linesUpItself } from "../src/threads/stopped-runs";
import { asPersonChat, asPersonsMessage } from "../src/threads/unattended-card";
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
      if (external) linesUpItself(runId);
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
