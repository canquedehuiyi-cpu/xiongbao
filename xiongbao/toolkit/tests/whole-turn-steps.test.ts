import { describe, expect, test } from "bun:test";
import type { BaseEvent, Message } from "@ag-ui/client";
import type { BuiltInAgentConfiguration } from "@copilotkit/runtime/v2";
import { TOOL_PICTURE_MARK } from "@xiongbao/shared/run-notices";
import { currentApprovalContext } from "../src/continuation";
import { parametersFor } from "../src/granted-tool";
import { HeadlessToolsMiddleware } from "../src/headless-tools";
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
