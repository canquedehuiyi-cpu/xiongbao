import { describe, expect, test } from "bun:test";
import type { BaseEvent, Message } from "@ag-ui/client";
import type { BuiltInAgentConfiguration } from "@copilotkit/runtime/v2";
import { OUTCOME_UNKNOWN } from "@xiongbao/shared/approval-outcomes";
import { TOOL_PICTURE_MARK } from "@xiongbao/shared/run-notices";
import { currentApprovalContext } from "../src/continuation";
import { parametersFor } from "../src/granted-tool";
import {
  HeadlessToolSuspension,
  HeadlessToolsMiddleware,
} from "../src/headless-tools";
import { executeNativeApprovalTool } from "../src/native-approval";
import { BuiltInAgentWithSaneHistory } from "../src/runtime/agents";

/*
 * A turn the host carries on between runs is several runs: the Bot asks for a tool the host runs,
 * and is started again with the result. Each of those runs used to count its steps from where it
 * started, so a budget of N steps was spent afresh every round and a Bot that kept asking was never
 * made to answer. With `wholeTurn` the steps are counted from the person's message.
 */

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/** A model that asks for `probe` on every step it may, and answers only when tools are off. */
function askingForever(choices: (string | undefined)[]) {
  return {
    specificationVersion: "v3" as const,
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("Only streamed here.");
    },
    doStream: async (options: { toolChoice?: { type: string } }) => {
      choices.push(options.toolChoice?.type);
      const parts =
        options.toolChoice?.type === "none"
          ? [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "Out of steps." },
              { type: "text-end", id: "text" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage,
              },
            ]
          : [
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: `call-${choices.length}`,
                toolName: "probe",
                input: "{}",
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage,
              },
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

/** After every tool result, a picture as the server adds one: a `user` message nobody said. */
const withPictures = async (messages: Message[]) =>
  messages.flatMap((message) =>
    message.role === "tool"
      ? [
          message,
          {
            id: `${message.id}-images`,
            role: "user",
            content: [{ type: "text", text: `${TOOL_PICTURE_MARK} A window:` }],
          } as Message,
        ]
      : [message],
  );

function turn(
  wholeTurn: boolean,
  maxSegments: number,
  pictures?: (messages: Message[]) => Promise<Message[]>,
) {
  const choices: (string | undefined)[] = [];
  const configuration = {
    model: askingForever(choices) as never,
    prompt: "Work.",
    maxSteps: 3,
    tools: [
      {
        name: "note",
        description: "Write a note.",
        parameters: parametersFor({ type: "object", properties: {} } as never),
        execute: async () => "Noted.",
      },
    ],
  } as BuiltInAgentConfiguration;
  const agent = new BuiltInAgentWithSaneHistory(configuration, {
    observe: (run) => run,
    ...(wholeTurn ? { wholeTurn: () => true } : {}),
    ...(pictures ? { pictures } : {}),
  });
  let executed = 0;
  agent.use(
    new HeadlessToolsMiddleware(
      [
        {
          definition: {
            name: "probe",
            description: "Look.",
            parameters: { type: "object", properties: {} },
          },
          execute: async () => {
            executed += 1;
            return { ok: true };
          },
        },
      ],
      undefined,
      { maxSegments },
    ),
  );
  agent.threadId = "thread";
  agent.setMessages([{ id: "ask", role: "user", content: "Keep looking." }]);
  return { agent, choices, executed: () => executed };
}

async function run(agent: BuiltInAgentWithSaneHistory) {
  const types: string[] = [];
  let text = "";
  await agent.runAgent(
    {},
    {
      onEvent: ({ event }: { event: BaseEvent }) => {
        types.push(event.type);
        if (event.type === "TEXT_MESSAGE_CONTENT")
          text += (event as BaseEvent & { delta: string }).delta;
      },
    },
  );
  return { types, text };
}

describe("a turn's steps across the rounds the host runs between", () => {
  test("are one budget: the last step of the turn is sent without tools", async () => {
    const { agent, choices, executed } = turn(true, 10);
    const { text } = await run(agent);
    expect(choices).toEqual(["auto", "auto", "none"]);
    expect(executed()).toBe(2);
    expect(text).toBe("Out of steps.");
  });

  test("stay one budget when the tools hand back pictures", async () => {
    const { agent, choices, executed } = turn(true, 10, withPictures);
    const { text } = await run(agent);
    expect(choices).toEqual(["auto", "auto", "none"]);
    expect(executed()).toBe(2);
    expect(text).toBe("Out of steps.");
  });

  test("without it each round starts counting again, and only the rounds cap stops the turn", async () => {
    const { agent, choices, executed } = turn(false, 4);
    const { types } = await run(agent);
    expect(choices.every((choice) => choice === "auto")).toBe(true);
    expect(choices).toHaveLength(5);
    expect(executed()).toBe(4);
    expect(types).toContain("RUN_ERROR");
  });
});

test("a tool's picture is shown to the model, and the approval a tool asks for never holds it", async () => {
  const prompts: string[] = [];
  let held: readonly Message[] | undefined;
  const parts = (last: boolean) => [
    { type: "stream-start", warnings: [] },
    ...(last
      ? [
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: "Done." },
          { type: "text-end", id: "text" },
        ]
      : [
          {
            type: "tool-call",
            toolCallId: "call-note",
            toolName: "note",
            input: "{}",
          },
        ]),
    {
      type: "finish",
      finishReason: last
        ? { unified: "stop", raw: "stop" }
        : { unified: "tool-calls", raw: "tool_calls" },
      usage,
    },
  ];
  const agent = new BuiltInAgentWithSaneHistory(
    {
      model: {
        specificationVersion: "v3",
        provider: "fake",
        modelId: "fake",
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error("Only streamed here.");
        },
        doStream: async (options: { prompt: unknown }) => {
          prompts.push(JSON.stringify(options.prompt));
          const all = parts(prompts.length > 1);
          return {
            stream: new ReadableStream({
              start(controller) {
                for (const part of all) controller.enqueue(part);
                controller.close();
              },
            }),
          };
        },
      } as never,
      prompt: "Work.",
      maxSteps: 3,
      tools: [
        {
          name: "note",
          description: "Write a note.",
          parameters: parametersFor({
            type: "object",
            properties: {},
          } as never),
          execute: (args: unknown, context?: { toolCallId?: string }) =>
            executeNativeApprovalTool(
              "note",
              args,
              context?.toolCallId,
              undefined,
              async () => {
                held = currentApprovalContext()?.messages;
                return "Noted.";
              },
            ),
        },
      ],
    } as unknown as BuiltInAgentConfiguration,
    { observe: (stream) => stream, pictures: withPictures },
  );
  agent.threadId = "thread";
  agent.setMessages([
    { id: "ask", role: "user", content: "Look, then write it down." },
    {
      id: "look",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call-look",
          type: "function",
          function: { name: "probe", arguments: "{}" },
        },
      ],
    },
    { id: "seen", role: "tool", toolCallId: "call-look", content: "{}" },
  ]);
  await run(agent);
  expect(prompts[0]).toContain(TOOL_PICTURE_MARK);
  expect(held?.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "tool",
    "assistant",
  ]);
});

/*
 * 员工一口气要了两步：起草不用问本人，发送要问。两步同时在做，发送一停，这一轮就到此为止。起草做完了的，结果照样要进
 * 对话；以前停下以后才做完的，结果就丢了，接着说的那一轮说它「没有执行，需要就再做一遍」。
 */
describe("a step done beside the one that stopped for the person", () => {
  const stopping = (
    draft: () => Promise<unknown>,
    asksAfterMs: number,
    {
      draftOnlyReads = false,
      slow,
    }: { draftOnlyReads?: boolean; slow?: () => Promise<unknown> } = {},
  ) => {
    const tool = (
      name: string,
      execute: () => Promise<unknown>,
      onlyReads = false,
    ) => ({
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
          onlyReads,
        ),
    });
    const agent = new BuiltInAgentWithSaneHistory(
      {
        model: {
          specificationVersion: "v3",
          provider: "fake",
          modelId: "fake",
          supportedUrls: {},
          doGenerate: async () => {
            throw new Error("Only streamed here.");
          },
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                for (const toolName of [
                  "draft",
                  "send",
                  ...(slow ? ["slow"] : []),
                ])
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: `call-${toolName}`,
                    toolName,
                    input: "{}",
                  });
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage,
                });
                controller.close();
              },
            }),
          }),
        } as never,
        prompt: "Work.",
        maxSteps: 3,
        tools: [
          tool("draft", draft, draftOnlyReads),
          ...(slow ? [tool("slow", slow)] : []),
          tool("send", async () => {
            await Bun.sleep(asksAfterMs);
            throw new HeadlessToolSuspension("Waiting for the person.", {
              kind: "approval",
              requestId: "request",
            } as never);
          }),
        ],
      } as unknown as BuiltInAgentConfiguration,
      { observe: (stream) => stream },
    );
    agent.threadId = "thread";
    agent.setMessages([{ id: "ask", role: "user", content: "Write, send." }]);
    return agent;
  };
  const results = (agent: BuiltInAgentWithSaneHistory) =>
    agent.messages.flatMap((message) =>
      message.role === "tool" ? [[message.toolCallId, message.content]] : [],
    );

  test.each([
    ["before it stopped", 0, 60],
    ["after it stopped", 60, 0],
  ])(
    "finished %s, its result is kept once",
    async (_name, takes, asksAfter) => {
      const agent = stopping(async () => {
        await Bun.sleep(takes);
        return { id: "draft-1" };
      }, asksAfter);
      const { types } = await run(agent);
      expect(types.filter((type) => type === "TOOL_CALL_RESULT")).toHaveLength(
        1,
      );
      expect(types.at(-1)).toBe("RUN_FINISHED");
      expect(
        agent.messages.flatMap((message) =>
          message.role === "tool"
            ? [[message.toolCallId, message.content]]
            : [],
        ),
      ).toEqual([["call-draft", '{"id":"draft-1"}']]);
    },
  );

  // 停下时旁边的步骤也收到停止信号，之后才报的错说不准是不是被打断的。
  test.each([
    ["before it stopped", 0, 60, "Error: the mailbox is full"],
    ["after it stopped", 60, 0, OUTCOME_UNKNOWN],
  ])("failed %s, it says so", async (_name, takes, asksAfter, said) => {
    const agent = stopping(async () => {
      await Bun.sleep(takes);
      throw new Error("the mailbox is full");
    }, asksAfter);
    await run(agent);
    expect(results(agent)).toEqual([["call-draft", said]]);
  });

  test("a step that only reads, broken off by the stop, is left to be read again", async () => {
    const agent = stopping(
      async () => {
        await Bun.sleep(60);
        throw new Error("stopped");
      },
      0,
      { draftOnlyReads: true },
    );
    await run(agent);
    expect(results(agent)).toEqual([]);
  });

  /** 停下来等本人，旁边还有一步在做，这一轮就还没结束；这时按「停止」，做完的那步不能又说成没做。 */
  test("stopped by the person while a step beside it still runs, what was done is kept and what was begun is not told as not run", async () => {
    let finish = () => {};
    const agent = stopping(async () => ({ id: "draft-1" }), 20, {
      slow: () =>
        new Promise((resolve) => {
          finish = () => resolve("late");
        }),
    });
    const running = run(agent);
    await Bun.sleep(80);
    agent.abortRun();
    await running;
    const told = [
      ["call-draft", '{"id":"draft-1"}'],
      ["call-slow", OUTCOME_UNKNOWN],
    ];
    expect(results(agent)).toEqual(told);
    finish();
    await Bun.sleep(10);
    expect(results(agent)).toEqual(told);
  });
});
