/**
 * 一口气要三步：一封总是允许的邮件（很快发完）、一封要问本人的、另一步还在做。第二封一停，这一轮要等另一步做完才结束；
 * 这时本人按「停止」，或者到了时间。已经发出去的那封要照实说，还在做的说「结果不明」，等本人的说「还没有结果」。
 *
 * 照正式部署的包法各跑一遍：外面包着 `RunBuiltAgent`，有电脑工具时多一层中间件，网页的对话再包 `createChatServerTools`。
 * 这几层都先断流、再叫里面停，直接跑内置员工看不出来。真的运行器、本机存法和数据库，只有模型和动作是假的。
 *
 * 同一口气还有电脑步骤时，要等本人的那几步先停，电脑步骤接着做，做完这一轮才结束：这时才停的也一样（`mixed`）。
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { Message } from "@ag-ui/client";
import { OpenGenerativeUIMiddleware } from "@copilotkit/shared/event-transforms";
import {
  NO_ANSWER_YET,
  OUTCOME_UNKNOWN,
} from "@xiongbao/shared/approval-outcomes";
import { parametersFor } from "@xiongbao/toolkit/granted-tool";
import {
  HeadlessToolSuspension,
  HeadlessToolsMiddleware,
  stopSignal,
} from "@xiongbao/toolkit/headless-tools";
import { executeNativeApprovalTool } from "@xiongbao/toolkit/native-approval";
import {
  BuiltInAgentWithSaneHistory,
  RunBuiltAgent,
} from "@xiongbao/toolkit/runtime/agents";
import { eq } from "drizzle-orm";
import {
  repairUnansweredToolCalls,
  unansweredToolCalls,
} from "../../app/src/lib/copilot/repair-history";
import {
  COMPUTER_TOOLS_PROP,
  SERVER_COMPUTER_TOOLS,
} from "../../shared/turn-notices";
import { createDatabase } from "../src/db/client";
import { agents, users } from "../src/db/schema";
import { asPlatform, runAsTenant } from "../src/tenant/context";
import { createChatServerTools } from "../src/threads/chat-server-tools";
import {
  PostgresAgentRunner,
  whenRunPersisted,
} from "../src/threads/postgres-runner";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const me = `stop-waiting-${randomUUID().slice(0, 8)}`;
const BOT = `bot-${me}`;
const SENT = '{"sent":"a@example.com"}';

/** 正式部署里员工一般都有电脑工具，外面就多一层 `HeadlessToolsMiddleware`，每个事件晚一拍才转出来。 */
const computer = (look: () => Promise<string>) =>
  [
    {
      definition: {
        name: "computer_look",
        description: "look",
        parameters: { type: "object", properties: {} },
      },
      execute: look,
    },
  ] as never;

beforeAll(() =>
  runAsTenant(me, async () => {
    await database.insert(users).values({ id: me, email: `${me}@example.com` });
    await database
      .insert(agents)
      .values({ id: BOT, name: "Ada", type: "built_in", configuration: {} });
  }),
);
afterAll(async () => {
  await asPlatform(() => database.delete(users).where(eq(users.id, me)));
  await database.$client.close();
});

type Step =
  | "send_allowed"
  | "send_asks"
  | "asks_too"
  | "slow"
  | "computer_look";
type Steps = Partial<Record<Step, string>>;

/** 一口气要 `ids` 里的每一步。电脑步骤由外面那层做。 */
function employee(ids: Steps, letGo: Promise<void>, sent: () => void) {
  const tool = (name: Step, execute: () => Promise<unknown>) => ({
    name,
    description: name,
    parameters: parametersFor({ type: "object", properties: {} } as never),
    execute: (args: unknown, context?: { toolCallId?: string }) =>
      executeNativeApprovalTool(
        name,
        args,
        context?.toolCallId,
        undefined,
        execute,
      ),
  });
  const asked = Promise.withResolvers<void>();
  return new BuiltInAgentWithSaneHistory(
    {
      model: {
        specificationVersion: "v3",
        provider: "fake",
        modelId: "fake",
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error("stream only");
        },
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              for (const [toolName, toolCallId] of Object.entries(ids))
                controller.enqueue({
                  type: "tool-call",
                  toolCallId,
                  toolName,
                  input: "{}",
                });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 1, noCache: 1 },
                  outputTokens: { total: 1, text: 1 },
                },
              });
              controller.close();
            },
          }),
        }),
      } as never,
      prompt: "Work.",
      maxSteps: 3,
      tools: [
        // 它做完时，这一轮已经停下来在等本人了。
        tool("send_allowed", async () => {
          await asked.promise;
          await Bun.sleep(25);
          sent();
          return { sent: "a@example.com" };
        }),
        // 开一张审批要十几毫秒，这时同一口气要的别的步骤都已经动手了。
        tool("send_asks", async () => {
          await Bun.sleep(15);
          asked.resolve();
          throw new HeadlessToolSuspension("Waiting for the person.", {
            kind: "approval",
            requestId: "r",
          } as never);
        }),
        tool("asks_too", async () => {
          await Bun.sleep(18);
          throw new HeadlessToolSuspension("Waiting for the person.", {
            kind: "approval",
            requestId: "r2",
          } as never);
        }),
        tool("slow", async () => {
          await letGo;
          return "late";
        }),
      ],
    } as never,
    { observe: (stream: unknown) => stream } as never,
  );
}

const WAYS = [
  ["the built-in agent by itself", {}],
  ["a turn without a page", { wrapped: true }],
  ["a turn without a page, with a computer", { wrapped: true, tools: true }],
  ["the chat", { wrapped: true, web: true }],
  [
    "the chat, with a computer and generative UI",
    { wrapped: true, web: true, tools: true },
  ],
  [
    "the chat, out of time",
    { wrapped: true, web: true, tools: true, outOfTime: true },
  ],
  [
    "a turn without a page, at its computer step",
    { wrapped: true, tools: true, mixed: true },
  ],
  [
    "the chat, at its computer step",
    { wrapped: true, web: true, tools: true, mixed: true },
  ],
  [
    "the chat, out of time at its computer step",
    { wrapped: true, web: true, tools: true, outOfTime: true, mixed: true },
  ],
] as const;

test.each(WAYS)(
  "what was done while a step waited for the person is told as done once the turn is stopped: %s",
  async (_name, way) => {
    const { wrapped, web, tools, outOfTime, mixed } = way as Partial<
      Record<"wrapped" | "web" | "tools" | "outOfTime" | "mixed", boolean>
    >;
    const threadId = randomUUID();
    const asks = { send_asks: randomUUID(), asks_too: randomUUID() };
    const ids: Steps = {
      send_allowed: randomUUID(),
      ...asks,
      [mixed ? "computer_look" : "slow"]: randomUUID(),
    };
    const gate = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const looking = Promise.withResolvers<void>();
    const computerTools = computer(async () => {
      looking.resolve();
      await gate.promise;
      return "nothing";
    });
    const built = employee(ids, gate.promise, sent.resolve);
    const agent = wrapped
      ? new RunBuiltAgent(
          { agentId: BOT, description: "Ada" },
          built,
          async () => built,
        )
      : built;
    const runner = new PostgresAgentRunner(database);
    if (web) {
      const chat = createChatServerTools({
        toolsForTurn: async () => (tools ? computerTools : []),
        holds: () => true,
        ...(outOfTime ? { turnTimeoutMs: 400 } : {}),
      });
      chat.watch(runner as never);
      chat.attach({ [BOT]: agent } as never, { id: me, role: "user" } as never);
      // 运行时在服务器那层里面再加这一层（`configureAgentForRequest`）。
      if (tools) agent.use(new OpenGenerativeUIMiddleware() as never);
    } else if (tools)
      // 照没有页面的一轮（`createTurnRunner`）：停下时正在做的电脑步骤让它做完，之后的不再开始。
      agent.use(
        new HeadlessToolsMiddleware(computerTools, undefined, {
          stopped: stopSignal(agent),
        }) as never,
      );
    agent.threadId = threadId;
    const messages = [
      { id: randomUUID(), role: "user", content: "两封都发了" },
    ] as Message[];
    agent.setMessages(messages);
    const runId = randomUUID();
    const stored = () => runner.getThreadMessages(threadId) as Message[];
    await runAsTenant(me, async () => {
      const over = new Promise<void>((done) =>
        runner
          .run({
            threadId,
            agent,
            input: {
              threadId,
              runId,
              messages,
              tools: [],
              context: [],
              state: {},
              forwardedProps: web
                ? { [COMPUTER_TOOLS_PROP]: SERVER_COMPUTER_TOOLS }
                : {},
            },
          } as never)
          .subscribe({ error: () => done(), complete: done }),
      );
      await (mixed ? looking : sent).promise;
      await Bun.sleep(0);
      if (!outOfTime) await runner.stop({ threadId, runId } as never);
      if (!web) gate.resolve();
      await over;
      await whenRunPersisted(runId);
    });
    gate.resolve();
    const kept = await runAsTenant(me, async () => stored());

    /** 本人接着说一句话，员工读到的这几步。没有问过本人的，服务器答不上来。 */
    const read = (conversation: Message[], asked: string[]) => {
      const neverAsked = new Set(unansweredToolCalls(conversation as never));
      for (const id of Object.values(asks)) neverAsked.delete(id);
      const history = repairUnansweredToolCalls(
        [
          ...conversation,
          { id: "next", role: "user", content: "接着来" },
        ] as never,
        undefined,
        { asked: new Map(asked.map((id) => [id, null])), neverAsked },
      );
      return Object.fromEntries(
        Object.entries(ids).map(([step, id]) => [
          step,
          history.flatMap((message) =>
            message.role === "tool" && message.toolCallId === id
              ? [message.content]
              : [],
          ),
        ]),
      );
    };
    const told = {
      send_allowed: [SENT],
      send_asks: [NO_ANSWER_YET],
      asks_too: [NO_ANSWER_YET],
      ...(mixed
        ? {
            computer_look: [
              web ? expect.stringContaining('"ok":false') : "nothing",
            ],
          }
        : { slow: [OUTCOME_UNKNOWN] }),
    };
    expect(read(kept, Object.values(asks))).toEqual(told);
    // 停下以后才批准、真的发出去了：后来的结果不被停下时的那句话顶掉。
    const later = {
      id: "later",
      role: "tool",
      toolCallId: ids.send_asks,
      content: '{"sent":"b@example.com"}',
    } as Message;
    expect(read([...kept, later], [asks.asks_too])).toEqual({
      ...told,
      send_asks: [later.content as string],
    });
  },
);
