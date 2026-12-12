import { describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import {
  BuiltInAgent,
  type BuiltInAgentConfiguration,
} from "@copilotkit/runtime/v2";
import {
  checkpointHalfNotice,
  checkpointThreeQuartersNotice,
  LAST_STEP_NOTICE,
  repeatedCheckNotice,
  repeatedReadNotice,
  STEPS_LEFT_3_NOTICE,
  STEPS_LEFT_10_NOTICE,
} from "@xiongbao/shared/run-notices";
import {
  STEP_LIMIT_EVENT,
  type StepLimitPayload,
} from "@xiongbao/shared/step-limit";
import { parametersFor } from "../src/granted-tool";
import { BuiltInAgentWithSaneHistory } from "../src/runtime/agents";
import {
  commandFingerprint,
  commandShape,
  countedCommand,
  normalizeReadPath,
  readSlice,
  readSliceTarget,
} from "../src/runtime/command-shape";
import {
  answersOnLastStep,
  foldingEarlyResults,
  MOST_NUDGES,
  startRun,
  stepNotice,
} from "../src/runtime/last-step";
import {
  REPEATED_READS_BEFORE_TOLD,
  repeatedCheck,
  repeatedRead,
  type SeenCommand,
} from "../src/runtime/repeated-checks";
import { FOLDED_PREFIX, foldedSummary } from "../src/runtime/turn-folding";

/**
 * A run stops after `maxSteps` model steps. A Bot that searched once per step spent all of them on
 * searches and its run ended on the last search's results with nothing said: a subtask that "did not
 * finish", then its Bot did the same. The last step is now sent with no tool to choose.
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

type Call = { toolChoice?: { type: string }; turns: number };

/** A model that searches on every step it is allowed to, and answers only when it may not. */
function searchingForever(calls: Call[]) {
  return {
    specificationVersion: "v3" as const,
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("Only streamed here.");
    },
    doStream: async (options: {
      toolChoice?: { type: string };
      prompt: { role: string }[];
    }) => {
      calls.push({
        ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
        turns: options.prompt.filter((message) => message.role === "assistant")
          .length,
      });
      const parts =
        options.toolChoice?.type === "none"
          ? [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "text" },
              {
                type: "text-delta",
                id: "text",
                delta: "Here is what I found.",
              },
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
                toolCallId: `call-${calls.length}`,
                toolName: "search",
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

function configuration(calls: Call[]): BuiltInAgentConfiguration {
  return {
    model: searchingForever(calls) as never,
    prompt: "Find things.",
    maxSteps: 3,
    tools: [
      {
        name: "search",
        description: "Search the web.",
        parameters: parametersFor({ type: "object", properties: {} } as never),
        execute: async () => "A result.",
      },
    ],
  } as BuiltInAgentConfiguration;
}

async function said(agent: BuiltInAgent): Promise<string> {
  agent.threadId = "thread";
  agent.setMessages([{ id: "ask", role: "user", content: "Find five." }]);
  let text = "";
  await agent.runAgent(
    {},
    {
      onEvent: ({ event }: { event: BaseEvent }) => {
        if (event.type === "TEXT_MESSAGE_CONTENT")
          text += (event as BaseEvent & { delta: string }).delta;
      },
    },
  );
  return text;
}

describe("a run's last step", () => {
  test("a Bot that would search forever answers on the last step it is allowed", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
    });
    expect(await said(agent)).toBe("Here is what I found.");
    expect(calls.map((call) => call.toolChoice?.type)).toEqual([
      "auto",
      "auto",
      "none",
    ]);
  });

  test("without it, the same run ends on a search with nothing said", async () => {
    const calls: Call[] = [];
    expect(await said(new BuiltInAgent(configuration(calls)))).toBe("");
    expect(calls).toHaveLength(3);
  });

  test("a step sent again with the same prompt is the same step, so a retry does not use one up", async () => {
    const calls: Call[] = [];
    const wrapped = answersOnLastStep(configuration(calls), {});
    if ("factory" in wrapped) throw new Error("Expected a model.");
    const model = wrapped.model as ReturnType<typeof searchingForever>;
    const prompt = [{ role: "user" }];
    await model.doStream({ prompt });
    await model.doStream({ prompt });
    await model.doStream({ prompt: [...prompt, { role: "assistant" }] });
    expect(calls.map((call) => call.toolChoice?.type)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    await model.doStream({
      prompt: [...prompt, { role: "assistant" }, { role: "assistant" }],
    });
    expect(calls.at(-1)?.toolChoice?.type).toBe("none");
  });

  test("a run counts from where it starts, not from the conversation before it", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
    });
    agent.threadId = "thread";
    // A long conversation already: four earlier turns that each used a tool.
    agent.setMessages([
      ...[1, 2, 3, 4].flatMap((n) => [
        {
          id: `call-message-${n}`,
          role: "assistant" as const,
          content: "",
          toolCalls: [
            {
              id: `earlier-${n}`,
              type: "function" as const,
              function: { name: "search", arguments: "{}" },
            },
          ],
        },
        {
          id: `result-${n}`,
          role: "tool" as const,
          toolCallId: `earlier-${n}`,
          content: "A result.",
        },
      ]),
      { id: "ask", role: "user", content: "Find five." },
    ]);
    await agent.runAgent({}, {});
    expect(calls.map((call) => call.toolChoice?.type)).toEqual([
      "auto",
      "auto",
      "none",
    ]);
  });

  test("the runtime still names where the model is hosted", () => {
    const named = { ...configuration([]), model: "openai/gpt-5.6-terra" };
    const agent = new BuiltInAgentWithSaneHistory(
      { ...named, apiKey: "test" } as BuiltInAgentConfiguration,
      { observe: (run) => run },
    );
    expect(agent.modelHostClass).toBe(
      new BuiltInAgent(named as BuiltInAgentConfiguration).modelHostClass,
    );
  });
});

/** Every event a run sends, in order. */
async function eventsOf(agent: BuiltInAgent): Promise<BaseEvent[]> {
  agent.threadId = "thread";
  agent.setMessages([{ id: "ask", role: "user", content: "Find five." }]);
  const events: BaseEvent[] = [];
  await agent.runAgent({}, { onEvent: ({ event }) => void events.push(event) });
  return events;
}

const stepLimits = (events: BaseEvent[]) =>
  events.filter(
    (event) =>
      event.type === "CUSTOM" &&
      (event as BaseEvent & { name?: string }).name === STEP_LIMIT_EVENT,
  ) as (BaseEvent & { value: StepLimitPayload })[];

/** A model that calls a tool on the first `working` steps it is offered tools, then answers. */
function workingFor(calls: Call[], working: number) {
  const model = searchingForever(calls);
  return {
    ...model,
    doStream: async (options: {
      toolChoice?: { type: string };
      prompt: { role: string }[];
    }) =>
      model.doStream(
        calls.length >= working
          ? { ...options, toolChoice: { type: "none" } }
          : options,
      ),
  };
}

describe("a person's run still at work on its last step", () => {
  test("is given one more budget of steps, and only then answers without tools", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
      extension: 3,
    });
    const events = await eventsOf(agent);
    expect(calls.map((call) => call.toolChoice?.type)).toEqual([
      "auto",
      "auto",
      "auto",
      "auto",
      "auto",
      "none",
    ]);
    // Said once, in the run, before it finishes: how many steps the run used.
    const limits = stepLimits(events);
    expect(limits).toHaveLength(1);
    expect(limits[0]?.value).toEqual({ steps: 6 });
    const at = events.indexOf(limits[0] as BaseEvent);
    expect(events.slice(at + 1).map((event) => String(event.type))).toEqual([
      "RUN_FINISHED",
    ]);
  });

  test("a run that stops calling tools by its last step ends there, unextended and unflagged", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(
      { ...configuration(calls), model: workingFor(calls, 2) as never },
      { observe: (run) => run, extension: 3 },
    );
    const events = await eventsOf(agent);
    expect(calls).toHaveLength(3);
    expect(stepLimits(events)).toEqual([]);
  });

  test("the extension is given once, counted again for every run", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
      extension: 3,
    });
    await eventsOf(agent);
    const second = agent.clone();
    calls.length = 0;
    const events = await eventsOf(second);
    expect(calls).toHaveLength(6);
    expect(calls.at(-1)?.toolChoice?.type).toBe("none");
    expect(stepLimits(events)).toHaveLength(1);
  });

  test("an unattended run keeps its own budget, with no extension and no event", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
      unattended: true,
      extension: 3,
    });
    const events = await eventsOf(agent);
    expect(calls.map((call) => call.toolChoice?.type)).toEqual([
      "auto",
      "auto",
      "none",
    ]);
    expect(stepLimits(events)).toEqual([]);
  });

  test("a run with no extension says nothing when it is cut off", async () => {
    const calls: Call[] = [];
    const agent = new BuiltInAgentWithSaneHistory(configuration(calls), {
      observe: (run) => run,
    });
    expect(stepLimits(await eventsOf(agent))).toEqual([]);
  });
});

describe("the nudges a run gets in a row", () => {
  test("are four", () => {
    expect(MOST_NUDGES).toBe(4);
  });
});

type Message = { role: string; content?: unknown };

/** Every prompt the wrapped model was called with, and a way to call it at a given step. */
function recording(
  run: Parameters<typeof answersOnLastStep>[2],
  maxSteps: number,
  steps: Parameters<typeof answersOnLastStep>[1] = {},
) {
  const prompts: Message[][] = [];
  const model = {
    specificationVersion: "v3" as const,
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("Only streamed here.");
    },
    doStream: async (options: { prompt: Message[] }) => {
      prompts.push(options.prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({
              type: "tool-call",
              toolCallId: `call-${prompts.length}`,
              toolName: "search",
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
      };
    },
  };
  const wrapped = answersOnLastStep(
    {
      model: model as never,
      prompt: "Work.",
      maxSteps,
      tools: [
        {
          name: "search",
          description: "Search the web.",
          parameters: parametersFor({
            type: "object",
            properties: {},
          } as never),
          execute: async () => "A result.",
        },
      ],
    } as BuiltInAgentConfiguration,
    steps,
    run,
  );
  if ("factory" in wrapped) throw new Error("Expected a model.");
  const wrappedModel = wrapped.model as ReturnType<typeof searchingForever>;
  return {
    prompts,
    /** The model call whose prompt holds the person's message and `step - 1` model turns. */
    callAt: async (step: number) => {
      const prompt = [
        { role: "user" },
        ...Array.from({ length: step - 1 }, () => ({ role: "assistant" })),
      ];
      await wrappedModel.doStream({ prompt });
      return prompts.at(-1) as Message[];
    },
    /** The model call for a prompt given whole: what it was sent with. */
    callWith: async (prompt: Message[]) => {
      await wrappedModel.doStream({ prompt });
      return prompts.at(-1) as Message[];
    },
  };
}

/** The warning texts a prompt carries after its own messages. */
const warningsIn = (prompt: Message[], own: number) =>
  prompt.slice(own).flatMap((message) => {
    const content = message.content as { text: string }[] | undefined;
    return content?.map((part) => part.text) ?? [];
  });

describe("warnings before the last step", () => {
  test("stepNotice picks the 10-step and 3-step lines only at those points", () => {
    expect(stepNotice(70, 80)).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepNotice(77, 80)).toBe(STEPS_LEFT_3_NOTICE);
    expect([69, 71, 76, 78, 79, 80].map((s) => stepNotice(s, 80))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("a short run gets only the 3-step line, a tiny run none", () => {
    expect(stepNotice(2, 12)).toBeUndefined();
    expect(stepNotice(9, 12)).toBe(STEPS_LEFT_3_NOTICE);
    expect(stepNotice(5, 15)).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepNotice(4, 14)).toBeUndefined();
    expect([1, 2, 3].map((s) => stepNotice(s, 3))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(stepNotice(1, 4)).toBe(STEPS_LEFT_3_NOTICE);
  });

  test("the warned call carries the notice once, other calls none, and a retry of the same step is not a new step", async () => {
    const { callAt } = recording({}, 20);
    const carried: Record<number, string[]> = {};
    for (let step = 1; step <= 19; step++)
      carried[step] = warningsIn(await callAt(step), step);
    // Step 1's prompt is [user] with 0 assistants; own messages are 1 + (step - 1).
    for (let step = 1; step <= 19; step++) {
      // 50% of 20 is step 10, which is also 10 steps left: only the 10-step line.
      const expected =
        step === 10
          ? [STEPS_LEFT_10_NOTICE]
          : step === 15
            ? [checkpointThreeQuartersNotice()]
            : step === 17
              ? [STEPS_LEFT_3_NOTICE]
              : [];
      expect(carried[step]).toEqual(expected);
    }
    // The warned step asked again with the same prompt: still one notice, not two.
    const retry = await callAt(10);
    expect(warningsIn(retry, 10)).toEqual([STEPS_LEFT_10_NOTICE]);
    // And it did not use up a step: the next one is 11, with nothing.
    expect(warningsIn(await callAt(11), 11)).toEqual([]);
    // The warning is a user turn at the end of that call's prompt only.
    expect(retry.at(-1)?.role).toBe("user");
  });

  test("an unattended run is warned against its own limit", async () => {
    // No parts: lastStep = min(30, 24) = 24.
    const { callAt } = recording({ unattended: true }, 30);
    const noticed: number[] = [];
    for (let step = 1; step <= 23; step++)
      if (warningsIn(await callAt(step), step).length > 0) noticed.push(step);
    // Checkpoints at 12 (half of 24) and 18 (three quarters), the lines at 14 and 21.
    expect(noticed).toEqual([12, 14, 18, 21]);
    expect(warningsIn(await callAt(12), 12)).toEqual([checkpointHalfNotice()]);
    expect(warningsIn(await callAt(14), 14)).toEqual([STEPS_LEFT_10_NOTICE]);
    expect(warningsIn(await callAt(21), 21)).toEqual([STEPS_LEFT_3_NOTICE]);
  });

  test("an extended run is warned against its extended limit", async () => {
    // lastStep = 20 + 5 = 25: the lines come at 15 and 22, not at 10 and 17, and the checkpoints at
    // 12 and 18.
    const { callAt } = recording({ extension: 5 }, 20);
    const noticed: number[] = [];
    for (let step = 1; step <= 24; step++)
      if (warningsIn(await callAt(step), step).length > 0) noticed.push(step);
    expect(noticed).toEqual([12, 15, 18, 22]);
  });

  test("a whole turn the host carries on counts steps across its runs", async () => {
    // lastStep = 20: the 10-step line belongs to step 10 of the whole turn.
    const steps = {};
    startRun(steps, [], new Map(), true);
    const first = recording({}, 20, steps);
    for (let step = 1; step <= 4; step++)
      expect(warningsIn(await first.callAt(step), step)).toEqual([]);
    // The host starts the next run, which resets the state (`startRun`), from the conversation the
    // first left: the person's message and 4 model turns. Its first call is step 5 of the turn,
    // so it must not open as if it were step 1 (and later warn at its own step 10, i.e. turn step 14).
    startRun(steps, [], new Map(), true);
    const second = recording({}, 20, steps);
    const noticed: number[] = [];
    for (let step = 5; step <= 16; step++) {
      const prompt = await second.callAt(step);
      if (warningsIn(prompt, step).length > 0) noticed.push(step);
    }
    // 10 steps left at step 10, three quarters at step 15, and 3 left at step 17 (not reached here),
    // never at the run's own count.
    expect(noticed).toEqual([10, 15]);
  });

  test("a nudge on the warned step does not repeat the warning", async () => {
    const prompts: Message[][] = [];
    const text = (delta: string) => [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
    ];
    const tool = [
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: "c", toolName: "search", input: "{}" },
      {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage,
      },
    ];
    const model = {
      specificationVersion: "v3" as const,
      provider: "fake",
      modelId: "fake",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("Only streamed here.");
      },
      doStream: async (options: { prompt: Message[] }) => {
        prompts.push(options.prompt);
        // On the warned step: first a promise with no call, then, once nudged, a call.
        const parts =
          prompts.length === 1 ? text("I'll fetch the rest now.") : tool;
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
    const wrapped = answersOnLastStep(
      {
        model: model as never,
        prompt: "Work.",
        maxSteps: 20,
        tools: [
          {
            name: "search",
            description: "Search the web.",
            parameters: parametersFor({
              type: "object",
              properties: {},
            } as never),
            execute: async () => "A result.",
          },
        ],
      } as BuiltInAgentConfiguration,
      {},
      {},
    );
    if ("factory" in wrapped) throw new Error("Expected a model.");
    const driven = wrapped.model as ReturnType<typeof searchingForever>;
    // Step 1 fixes where the run starts; the warned step is step 10.
    await driven.doStream({ prompt: [{ role: "user" }] });
    prompts.length = 0;
    const result = await driven.doStream({
      prompt: [
        { role: "user" },
        ...Array.from({ length: 9 }, () => ({
          role: "assistant",
          content: [],
        })),
      ],
    });
    const reader = (result.stream as ReadableStream).getReader();
    while (!(await reader.read()).done);
    expect(prompts).toHaveLength(2);
    const count = (prompt: Message[]) =>
      warningsIn(prompt, 0).filter((t) => t === STEPS_LEFT_10_NOTICE).length;
    expect(count(prompts[0] as Message[])).toBe(1);
    // The retried call holds the promise, the nudge, and the warning once.
    expect(count(prompts[1] as Message[])).toBe(1);
    expect((prompts[1] as Message[]).length).toBeGreaterThan(
      (prompts[0] as Message[]).length,
    );
  });
});

describe("checkpoints halfway and three quarters through a run", () => {
  test("come on the step at half and at three quarters of the last step, rounded down, and no other", () => {
    expect(stepNotice(40, 80)).toBe(checkpointHalfNotice());
    expect(stepNotice(60, 80)).toBe(checkpointThreeQuartersNotice());
    const noticed = Array.from({ length: 79 }, (_, i) => i + 1).filter(
      (step) => stepNotice(step, 80) !== undefined,
    );
    expect(noticed).toEqual([40, 60, 70, 77]);
    // 15 steps: half is 7.5 and three quarters 11.25, so steps 7 and 11.
    expect(stepNotice(7, 15)).toBe(checkpointHalfNotice());
    expect(stepNotice(11, 15)).toBe(checkpointThreeQuartersNotice());
    expect([6, 8, 10].map((step) => stepNotice(step, 15))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("a checkpoint on a step that also has steps left gives only the steps-left line", () => {
    // 20: half is step 10, which is also 10 left.
    expect(stepNotice(10, 20)).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepNotice(15, 20)).toBe(checkpointThreeQuartersNotice());
    // 40: three quarters is step 30, which is also 10 left.
    expect(stepNotice(20, 40)).toBe(checkpointHalfNotice());
    expect(stepNotice(30, 40)).toBe(STEPS_LEFT_10_NOTICE);
  });

  test("a run of fewer than 15 steps gets no checkpoint", () => {
    const noticed = Array.from({ length: 13 }, (_, i) => i + 1).flatMap(
      (step) => {
        const notice = stepNotice(step, 14);
        return notice ? [[step, notice]] : [];
      },
    );
    expect(noticed).toEqual([[11, STEPS_LEFT_3_NOTICE]]);
  });

  test("a retry of the checkpoint step carries it once", async () => {
    const { callAt } = recording({}, 80);
    // Step 1 fixes where the run starts.
    await callAt(1);
    expect(warningsIn(await callAt(40), 40)).toEqual([checkpointHalfNotice()]);
    expect(warningsIn(await callAt(40), 40)).toEqual([checkpointHalfNotice()]);
    expect(warningsIn(await callAt(41), 41)).toEqual([]);
  });

  /*
   * 验收 B1（2026-12-03）：50% / 75% 的检查点都被无视了，提醒是软话，也没有它接下的验收标准。检查点改成带上
   * `accept_task` 的 criteria，75% 要求下一步二选一。
   */
  test("the halfway text is the design's, with the criteria quoted, and without them drops only that sentence", () => {
    expect(
      checkpointHalfNotice("对比表格 + 每行官方出处链接 + 检索日期 + 结论"),
    ).toBe(
      "Halfway through this run's steps. The acceptance criteria you accepted: «对比表格 + 每行官方出处链接 + 检索日期 + 结论». Check them item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.",
    );
    expect(checkpointHalfNotice()).toBe(
      "Halfway through this run's steps. Check the task's acceptance criteria item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.",
    );
    expect(checkpointHalfNotice("   ")).toBe(checkpointHalfNotice());
  });

  test("the three-quarters text asks for one of two things next, with or without the criteria", () => {
    expect(checkpointThreeQuartersNotice("表格、链接")).toBe(
      "Three quarters of this run's steps are used. The acceptance criteria you accepted: «表格、链接». Your next step must be one of two: deliver now (list what is still imperfect in the delivery note), or name each criterion that is still unmet and exactly what is missing, then work only on those. Do not run more checks or polish further.",
    );
    expect(checkpointThreeQuartersNotice()).toBe(
      "Three quarters of this run's steps are used. Your next step must be one of two: deliver now (list what is still imperfect in the delivery note), or name each of the task's acceptance criteria that is still unmet and exactly what is missing, then work only on those. Do not run more checks or polish further.",
    );
  });

  test("criteria longer than 600 characters are cut there, with an ellipsis", () => {
    const long = `${"甲".repeat(600)}乙乙乙`;
    const notice = checkpointHalfNotice(long);
    expect(notice).toContain(`«${"甲".repeat(600)}…»`);
    expect(notice).not.toContain("乙");
    expect(checkpointHalfNotice("甲".repeat(600))).toContain(
      `«${"甲".repeat(600)}»`,
    );
  });

  test("guillemets in the criteria become 「」 and line breaks one space, so the quote stays one line and closes once", () => {
    expect(checkpointHalfNotice("必需：«表格»\n\n  链接\r\n日期")).toContain(
      "«必需：「表格」 链接 日期»",
    );
    expect(checkpointThreeQuartersNotice(`«${"甲".repeat(600)}»`)).toContain(
      `«「${"甲".repeat(599)}…»`,
    );
  });

  test("stepNotice passes the criteria to the checkpoint, never to a steps-left line", () => {
    expect(stepNotice(40, 80, "表格")).toBe(checkpointHalfNotice("表格"));
    expect(stepNotice(60, 80, "表格")).toBe(
      checkpointThreeQuartersNotice("表格"),
    );
    expect(stepNotice(10, 20, "表格")).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepNotice(30, 40, "表格")).toBe(STEPS_LEFT_10_NOTICE);
  });

  /** A prompt of `step - 1` model turns; turn `at` (1-based) is each `accept_task` call given. */
  const acceptedAt = (
    step: number,
    accepts: Record<number, unknown>,
    /** What each call's result says, by turn; `{"accepted":true}` when not given. */
    results: Record<number, string> = {},
  ) => {
    const prompt: Message[] = [
      { role: "user", content: [{ type: "text", text: "查三家的价格。" }] },
    ];
    for (let turn = 1; turn < step; turn += 1) {
      const input = accepts[turn];
      if (input === undefined) {
        prompt.push({ role: "assistant" });
        continue;
      }
      prompt.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: `accept-${turn}`,
            toolName: "accept_task",
            input,
          },
        ],
      });
      prompt.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `accept-${turn}`,
            toolName: "accept_task",
            output: {
              type: "text",
              value: results[turn] ?? '{"accepted":true}',
            },
          },
        ],
      });
    }
    return prompt;
  };

  test("the checkpoint carries the criteria of the run's latest accept_task call", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const accepts = {
      2: JSON.stringify({ criteria: "旧的标准", due_at: "40 分钟" }),
      5: { criteria: "对比表格 + 每行官方出处链接 + 检索日期 + 结论" },
    };
    const half = acceptedAt(40, accepts);
    expect(warningsIn(await callWith(half), half.length)).toEqual([
      checkpointHalfNotice("对比表格 + 每行官方出处链接 + 检索日期 + 结论"),
    ]);
    // A retry of that step: still the one notice.
    expect(warningsIn(await callWith(half), half.length)).toEqual([
      checkpointHalfNotice("对比表格 + 每行官方出处链接 + 检索日期 + 结论"),
    ]);
    const threeQuarters = acceptedAt(60, accepts);
    expect(
      warningsIn(await callWith(threeQuarters), threeQuarters.length),
    ).toEqual([
      checkpointThreeQuartersNotice(
        "对比表格 + 每行官方出处链接 + 检索日期 + 结论",
      ),
    ]);
  });

  test("with no accept_task call, or none with criteria, the checkpoint goes without them", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const none = acceptedAt(40, {});
    expect(warningsIn(await callWith(none), none.length)).toEqual([
      checkpointHalfNotice(),
    ]);
    const empty = acceptedAt(60, { 3: JSON.stringify({ due_at: "1 小时" }) });
    expect(warningsIn(await callWith(empty), empty.length)).toEqual([
      checkpointThreeQuartersNotice(),
    ]);
  });

  test("a run carried on after the person's 「继续」 still quotes the criteria accepted before it", async () => {
    const steps = {};
    startRun(steps, [], new Map(), true);
    const { callWith } = recording({}, 80, steps);
    const earlier: Message[] = [
      ...acceptedAt(3, { 1: { criteria: "对比表格 + 每行官方出处链接" } }),
      { role: "user", content: [{ type: "text", text: "继续" }] },
    ];
    await callWith(earlier);
    const half = [
      ...earlier,
      ...Array.from({ length: 39 }, () => ({ role: "assistant" })),
    ];
    expect(warningsIn(await callWith(half), half.length)).toEqual([
      checkpointHalfNotice("对比表格 + 每行官方出处链接"),
    ]);
  });

  test("the person's own criteria, named in the accept_task result, are quoted instead of the call's", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const theirs = acceptedAt(
      40,
      { 2: JSON.stringify({ criteria: "模型自己写的标准" }) },
      {
        2: JSON.stringify({
          accepted: true,
          taskId: "t1",
          dueAt: null,
          dueReported: false,
          criteria: "对方改过的标准，必需：汇总表、检索日期",
          criteriaNote:
            "对方在你接下前改过验收标准，按对方的为准（含其中的必需项）。",
          note: "已接下，没报预计时间：接下后 2 小时核对。",
        }),
      },
    );
    expect(warningsIn(await callWith(theirs), theirs.length)).toEqual([
      checkpointHalfNotice("对方改过的标准，必需：汇总表、检索日期"),
    ]);
  });

  test("a result without criteria of its own leaves the call's criteria quoted", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const own = acceptedAt(
      40,
      { 2: { criteria: "模型自己写的标准" } },
      {
        2: JSON.stringify(
          JSON.stringify({ accepted: true, taskId: "t1", note: "已接下。" }),
        ),
      },
    );
    expect(warningsIn(await callWith(own), own.length)).toEqual([
      checkpointHalfNotice("模型自己写的标准"),
    ]);
  });

  test("a refused accept_task does not replace the criteria the last accepted one took", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const refused = acceptedAt(
      60,
      {
        2: { criteria: "接下的那件活的标准" },
        5: { criteria: "没接成的另一件" },
      },
      { 5: "Refused. 这件活现在接不了：它已经结束或已经被接下了。" },
    );
    expect(warningsIn(await callWith(refused), refused.length)).toEqual([
      checkpointThreeQuartersNotice("接下的那件活的标准"),
    ]);
    const onlyRefused = acceptedAt(
      60,
      { 2: { criteria: "没接成的另一件" } },
      { 2: "Refused. 这件活现在接不了：它已经结束或已经被接下了。" },
    );
    expect(warningsIn(await callWith(onlyRefused), onlyRefused.length)).toEqual(
      [checkpointThreeQuartersNotice()],
    );
  });

  /** The card handed in (`deliver_task` answered `delivered`), as a step of the prompt. */
  const handedIn = (delivered: boolean): Message[] => [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "deliver-1",
          toolName: "deliver_task",
          input: "{}",
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "deliver-1",
          toolName: "deliver_task",
          output: {
            type: "text",
            value: delivered
              ? '{"delivered":true,"taskId":"t1"}'
              : '{"bounced":true,"missing":["汇总表"]}',
          },
        },
      ],
    },
  ];

  test("a card handed in before the person's next message is no longer quoted, one bounced still is", async () => {
    const prompts = (delivered: boolean): Message[] => [
      ...acceptedAt(2, { 1: { criteria: "上一件活的标准" } }),
      ...handedIn(delivered),
      { role: "user", content: [{ type: "text", text: "再帮我查一件。" }] },
    ];
    for (const delivered of [true, false]) {
      const steps = {};
      startRun(steps, [], new Map(), true);
      const { callWith } = recording({}, 80, steps);
      const earlier = prompts(delivered);
      await callWith(earlier);
      const half = [
        ...earlier,
        ...Array.from({ length: 39 }, () => ({ role: "assistant" })),
      ];
      expect(warningsIn(await callWith(half), half.length)).toEqual([
        delivered
          ? checkpointHalfNotice()
          : checkpointHalfNotice("上一件活的标准"),
      ]);
    }
  });

  test("handed in with the person yet to say more, the card's criteria are still quoted", async () => {
    const { callWith } = recording({}, 80);
    await callWith(acceptedAt(1, {}));
    const half = [
      ...acceptedAt(2, { 1: { criteria: "这件活的标准" } }),
      ...handedIn(true),
      ...Array.from({ length: 37 }, () => ({ role: "assistant" })),
    ];
    expect(warningsIn(await callWith(half), half.length)).toEqual([
      checkpointHalfNotice("这件活的标准"),
    ]);
  });
});

/*
 * 跑飞的长任务（2026-12-02 验收）在「渲染/检查 → 修 → 再检查」里打转：同一条
 * `build && soffice && python3 - <<EOF <新探针> EOF` 跑 8 次以上。同一类成功的检查过半之后跑到第 4 次，
 * 下一次调用提醒一次。
 */
describe("a run repeating the same kind of successful check", () => {
  type Exec = { command: string; exitCode?: number; stdout?: string };
  /** One step of history: a shell call and its result, or a search. */
  type Turn = Exec | "search" | { accept: string };

  const probe = (k: number, pad = 0) =>
    `cd /work && python3 build_deck.py && rm -f deck.pdf && soffice --headless --convert-to pdf --outdir /tmp/tmpq${k}x7k2m deck.pptx && python3 - <<'EOF'\nimport fitz\ndoc = fitz.open("deck.pdf")\n# probe ${k}: check overlap on slide ${k + 1}\nprint(len(doc), ${k * 7})\n${"# filler\n".repeat(pad)}EOF`;

  /** The prompt a step is called with: the person's message, then each turn as a call and its result. */
  function historyOf(turns: readonly Turn[], sameIds = false): Message[] {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "做一份演示文稿。" }] },
    ];
    turns.forEach((turn, index) => {
      // Some providers number calls per turn, so every turn's first call is `call_0`.
      const id = sameIds ? "call_0" : `t${index + 1}`;
      if (typeof turn === "object" && "accept" in turn) {
        history.push({
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: id,
              toolName: "accept_task",
              input: JSON.stringify({ criteria: turn.accept }),
            },
          ],
        });
        history.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: id,
              toolName: "accept_task",
              output: { type: "text", value: '{"accepted":true}' },
            },
          ],
        });
        return;
      }
      if (turn === "search") {
        history.push({
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: id,
              toolName: "search",
              input: "{}",
            },
          ],
        });
        history.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: id,
              toolName: "search",
              output: { type: "text", value: "A result." },
            },
          ],
        });
        return;
      }
      history.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: id,
            toolName: "computer_run_command",
            input: JSON.stringify({ command: turn.command }),
          },
        ],
      });
      history.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName: "computer_run_command",
            output: {
              type: "text",
              value: JSON.stringify({
                command: turn.command,
                exitCode: turn.exitCode ?? 0,
                stdout: turn.stdout ?? "ok",
                stderr: "",
                truncated: false,
                timedOut: false,
                elapsedMs: 12,
              }),
            },
          },
        ],
      });
    });
    return history;
  }

  /**
   * The wrapped model of a run of `maxSteps`, called at each step with the turns before it. `fresh`
   * starts every call as a new run of a whole turn (a new clone, as the host's rounds are); `fold`
   * puts the real folding around it, as `agents.ts` does, with a budget it is always over.
   */
  function driving(
    maxSteps: number,
    options: {
      fresh?: boolean;
      fold?: boolean;
      /** Rewrites the history before it is sent, as a folding that keeps nothing to count by would. */
      rewrite?: (history: Message[]) => Message[];
      /** Every call has the same id, as a provider that numbers calls per turn gives them. */
      sameIds?: boolean;
    } = {},
  ) {
    const prompts: Message[][] = [];
    const model = {
      specificationVersion: "v3" as const,
      provider: "fake",
      modelId: "fake",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("Only streamed here.");
      },
      doStream: async (call: { prompt: Message[] }) => {
        prompts.push(call.prompt);
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              controller.enqueue({
                type: "tool-call",
                toolCallId: `next-${prompts.length}`,
                toolName: "search",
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
        };
      },
    };
    const configuration = {
      model: model as never,
      prompt: "Work.",
      maxSteps,
      tools: [
        {
          name: "search",
          description: "Search the web.",
          parameters: parametersFor({
            type: "object",
            properties: {},
          } as never),
          execute: async () => "A result.",
        },
      ],
    } as BuiltInAgentConfiguration;
    let steps: Parameters<typeof answersOnLastStep>[1] = {};
    let wrapped = answersOnLastStep(configuration, steps, {});
    const build = () => {
      steps = {};
      startRun(steps, [], new Map(), true);
      const answering = answersOnLastStep(configuration, steps, {});
      return options.fold
        ? foldingEarlyResults(answering, { budget: 1 })
        : answering;
    };
    if (options.fold || options.fresh) wrapped = build();
    return {
      prompts,
      /** The notices the call for step `turns.length + 1` was sent with. */
      noticesAt: async (turns: readonly Turn[]) => {
        if (options.fresh) wrapped = build();
        if ("factory" in wrapped) throw new Error("Expected a model.");
        const history = (options.rewrite ?? ((h) => h))(
          historyOf(turns, options.sameIds),
        );
        const driven = wrapped.model as ReturnType<typeof searchingForever>;
        await driven.doStream({ prompt: history as never });
        const sent = prompts.at(-1) as Message[];
        return warningsIn(sent, history.length);
      },
    };
  }

  const REPEAT = "same kind of successful check";
  const repeats = (notices: string[]) =>
    notices.filter((text) => text.includes(REPEAT));

  /** Every step of a run whose turns are `turns`, from step 1 up to (not including) `upTo`: the steps a repeat notice came on. */
  async function repeatSteps(
    drive: ReturnType<typeof driving>,
    turns: readonly Turn[],
    upTo: number,
  ) {
    const noticed: [number, string][] = [];
    for (let step = 1; step < upTo; step += 1) {
      const notices = repeats(await drive.noticesAt(turns.slice(0, step - 1)));
      for (const text of notices) noticed.push([step, text]);
    }
    return noticed;
  }

  const searches = (count: number): Turn[] =>
    Array.from({ length: count }, () => "search" as const);

  test("the fingerprint drops what changes between probes and keeps what is the same check", () => {
    const one = commandFingerprint(probe(1));
    expect(one).toBe(commandFingerprint(probe(2)));
    expect(one).toBe(commandFingerprint(probe(3, 400)));
    expect(one).toContain("<<'EOF'");
    expect(one).toContain("<tmp>");
    expect(one).not.toContain("fitz");
    for (const marker of ["<<EOF", '<<"EOF"', "<<-EOF"]) {
      const a = commandFingerprint(
        `python3 - ${marker}\nprint(1)\nEOF\necho done`,
      );
      const b = commandFingerprint(
        `python3 - ${marker}\nprint(2)\n\tEOF\necho done`,
      );
      expect(a).toBe(b);
      expect(a).toContain(marker);
      expect(a).toContain("echo done");
    }
    expect(commandFingerprint(`python3 -c 'import a; print(1)'`)).toBe(
      commandFingerprint(`python3   -c "import b; print(2)"`),
    );
    expect(commandFingerprint(`node -e 'x()' && bun -e "y()"`)).toBe(
      "node -e <code> && bun -e <code>",
    );
    expect(commandFingerprint("cat out/run_a8Kd93jfQ2/log.txt  ")).toBe(
      "cat out/run_<id>/log.txt",
    );
    expect(commandFingerprint("ls  /tmp/abc/x.png\n")).toBe("ls <tmp>");
    expect(commandFingerprint("bun test")).not.toBe(
      commandFingerprint("bun run build"),
    );
  });

  test("what counts: successful runs that check something, not reads, listings or writes", () => {
    for (const reading of [
      "sed -n '1,200p' build_deck.py",
      "cd slides && cat build_deck.py",
      "grep -nE 'title|body' build_deck.py | head -20",
      "ls -la out && wc -l build_deck.py",
      "rg -n 'a|b' src | sort | uniq -c",
      "find . -name '*.py'",
      "cat > ch1.md <<'EOF'\n# 第一章\nEOF",
      "cat >> notes.md <<EOF\nmore\nEOF",
      "tee out.txt <<EOF\nx\nEOF",
    ])
      expect([reading, countedCommand(reading)]).toEqual([reading, false]);
    for (const checking of [
      probe(1),
      "bun test",
      "cat > probe.py <<'EOF'\nprint(1)\nEOF\npython3 probe.py",
      "cd x && python3 check.py | tail -5",
    ])
      expect([checking, countedCommand(checking)]).toEqual([checking, true]);
  });

  test("a heredoc probe loop after half the steps is told once, on the call after the 4th run", async () => {
    // lastStep 20: half is step 10. Probes on turns 10-13, each a new script; more after.
    const turns: Turn[] = [
      ...searches(9),
      ...[1, 2, 3, 4, 5, 6].map((k) => ({ command: probe(k) })),
    ];
    const noticed = await repeatSteps(driving(20), turns, 17);
    expect(noticed).toEqual([[14, repeatedCheckNotice(4)]]);
    expect(repeatedCheckNotice(4)).toBe(
      "You have run the same kind of successful check 4 times. If the acceptance criteria are met, deliver now and list what is still imperfect; otherwise work only on what the criteria still require instead of adding new checks.",
    );
  });

  test("still counted when the earlier commands are folded out of the prompt, run after run", async () => {
    // Long probes (folded once they are older than the steps kept), spaced by searches, each step a
    // new run of the turn with nothing remembered: only the prompt says what ran.
    const turns: Turn[] = [
      ...searches(19),
      { command: probe(1, 200), stdout: "y".repeat(2_000) },
      "search",
      { command: probe(2, 200) },
      "search",
      { command: probe(3, 200), stdout: "z".repeat(2_000) },
      "search",
      { command: probe(4, 200) },
    ];
    for (const options of [{ fresh: true, fold: true }, { fold: true }]) {
      const drive = driving(40, options);
      const noticed = await repeatSteps(drive, turns, turns.length + 2);
      expect(noticed).toEqual([[turns.length + 1, repeatedCheckNotice(4)]]);
      // The step it came on really had the first probes folded away.
      const sent = JSON.stringify(drive.prompts.at(-1));
      expect(sent).toContain(FOLDED_PREFIX);
      expect(sent).not.toContain("probe 1: check overlap");
      expect(sent).toContain("probe 4: check overlap");
    }
  });

  test("a run that saw its calls before they were folded counts them from what it recorded", async () => {
    // Every call but the latest folded to a bare `[已折叠…]`, its result to a summary with no exit
    // code: the prompt alone has nothing to count by, so the count comes from \`RunSteps.commands\`.
    const bare = (history: Message[]) => {
      const latest = history.length - 2;
      return history.map((message, index) => {
        if (index === 0 || index >= latest) return message;
        const parts = message.content as Record<string, unknown>[];
        return {
          ...message,
          content: parts.map((part) =>
            part.type === "tool-call" &&
            part.toolName === "computer_run_command"
              ? {
                  ...part,
                  input: JSON.stringify({
                    command: `${FOLDED_PREFIX}1800 字，已执行，不在上下文里了]`,
                  }),
                }
              : part.type === "tool-result" &&
                  part.toolName === "computer_run_command"
                ? {
                    ...part,
                    output: {
                      type: "text",
                      value: `${FOLDED_PREFIX}computer_run_command 工具输出 2000 字，stdout：…]`,
                    },
                  }
                : part,
          ),
        };
      });
    };
    const turns: Turn[] = [
      ...searches(9),
      ...[1, 2, 3, 4, 5].map((k) => ({ command: probe(k) })),
    ];
    expect(
      await repeatSteps(driving(20, { rewrite: bare }), turns, 16),
    ).toEqual([[14, repeatedCheckNotice(4)]]);
  });

  test("failing runs are not counted", async () => {
    const turns: Turn[] = [
      ...searches(9),
      ...Array.from({ length: 5 }, () => ({
        command: "bun test",
        exitCode: 1,
      })),
      { command: "bun test" },
    ];
    expect(await repeatSteps(driving(20), turns, 18)).toEqual([]);
  });

  test("writing chapters with cat > is not a check", async () => {
    const turns: Turn[] = [
      ...searches(9),
      ...[1, 2, 3, 4, 5].map((n) => ({
        command: `cat > ch${n}.md <<'EOF'\n# 第${n}章\n正文\nEOF`,
      })),
    ];
    expect(await repeatSteps(driving(20), turns, 17)).toEqual([]);
  });

  test("four identical checks before half the steps are not told", async () => {
    const turns: Turn[] = [
      { command: "python3 check.py" },
      { command: "python3 check.py" },
      { command: "python3 check.py" },
      { command: "python3 check.py" },
      ...searches(14),
    ];
    expect(await repeatSteps(driving(20), turns, 20)).toEqual([]);
  });

  test("paging through files and listing them is not a check", async () => {
    const turns: Turn[] = [
      ...searches(19),
      ...[1, 201, 401, 601, 801].map((from) => ({
        command: `sed -n '${from},${from + 199}p' build_deck.py`,
      })),
      ...Array.from({ length: 5 }, () => ({
        command: "cd slides && cat build_deck.py",
      })),
      ...Array.from({ length: 5 }, () => ({
        command: "grep -nE 'title|body' build_deck.py | head -20",
      })),
    ];
    expect(await repeatSteps(driving(40), turns, 36)).toEqual([]);
  });

  test("a retry of the told step carries it once, and the next step not at all", async () => {
    const turns: Turn[] = [
      ...searches(9),
      ...[1, 2, 3, 4, 5].map((k) => ({ command: probe(k) })),
    ];
    const drive = driving(20);
    for (let step = 1; step < 14; step += 1)
      await drive.noticesAt(turns.slice(0, step - 1));
    const told = await drive.noticesAt(turns.slice(0, 13));
    expect(told).toEqual([repeatedCheckNotice(4)]);
    expect(await drive.noticesAt(turns.slice(0, 13))).toEqual([
      repeatedCheckNotice(4),
    ]);
    expect(repeats(await drive.noticesAt(turns.slice(0, 14)))).toEqual([]);
  });

  test("due on the same call as a step notice, both go in one message, the repeat first", async () => {
    // lastStep 20: three quarters is step 15. Probes on turns 11-14, so the repeat is due on 15 too.
    const turns: Turn[] = [
      ...searches(10),
      ...[1, 2, 3, 4].map((k) => ({ command: probe(k) })),
    ];
    const drive = driving(20);
    for (let step = 1; step < 15; step += 1)
      await drive.noticesAt(turns.slice(0, step - 1));
    expect(await drive.noticesAt(turns)).toEqual([
      `${repeatedCheckNotice(4)}\n\n${checkpointThreeQuartersNotice()}`,
    ]);
  });

  test("with criteria accepted, the merged message still holds both notices once, the checkpoint quoting them", async () => {
    const turns: Turn[] = [
      { accept: "对比表格 + 每行官方出处链接" },
      ...searches(9),
      ...[1, 2, 3, 4].map((k) => ({ command: probe(k) })),
    ];
    const drive = driving(20);
    for (let step = 1; step < 15; step += 1)
      await drive.noticesAt(turns.slice(0, step - 1));
    const told = await drive.noticesAt(turns);
    expect(told).toEqual([
      `${repeatedCheckNotice(4)}\n\n${checkpointThreeQuartersNotice("对比表格 + 每行官方出处链接")}`,
    ]);
    expect(await drive.noticesAt(turns)).toEqual(told);
  });

  test("never on the last step", async () => {
    const turns: Turn[] = [
      ...searches(15),
      ...[1, 2, 3, 4].map((k) => ({ command: probe(k) })),
    ];
    const drive = driving(20);
    expect(await repeatSteps(drive, turns, 21)).toEqual([]);
    expect(await drive.noticesAt(turns)).toEqual([LAST_STEP_NOTICE]);
  });

  test("a very long command is shaped fast, and the same way every time", () => {
    const separate = Array.from(
      { length: 20_000 },
      (_, i) => `python3 step${i}.py --out out${i}.txt`,
    ).join("\n");
    const chained = Array.from(
      { length: 20_000 },
      (_, i) => `python3 step${i}.py &&`,
    ).join("\n");
    for (const command of [separate, chained]) {
      const started = performance.now();
      const shape = commandShape(command);
      expect(performance.now() - started).toBeLessThan(50);
      expect(shape.length).toBeLessThanOrEqual(200);
      expect(commandShape(command)).toBe(shape);
    }
    expect(commandShape(separate)).toStartWith(
      "python3 step0.py --out out0.txt; python3 step1.py",
    );
    expect(commandShape(chained)).toStartWith(
      "python3 step0.py && python3 step1.py &&",
    );
    expect(commandShape("a \\\n  b\nc |\nd")).toBe("a b; c | d");
  });

  test("reading data, diffs and git history, and fetching pages, are not checks", () => {
    for (const reading of [
      "cat a.json | jq .x",
      "jq '.items | length' a.json",
      "awk '{print $1}' data.csv | sort | uniq -c",
      "diff -u old.txt new.txt",
      "file deck.pdf && stat deck.pdf && du -sh out",
      "xxd deck.pdf | head -5",
      "od -c f.bin | head",
      "git status",
      "git diff --stat",
      "git -C repo log --oneline -5",
      "cd repo && git show HEAD:README.md | head -40",
      "curl -sL https://arxiv.org/abs/2401.12345 | head -50",
      "curl -s https://example.com/a.html | python3 -c 'import sys; print(len(sys.stdin.read()))'",
      "wget -qO- https://example.com/feed.xml",
    ])
      expect([reading, countedCommand(reading)]).toEqual([reading, false]);
    for (const checking of [
      "git commit -qm wip && bun test",
      "awk -f check.awk report.txt && python3 verify.py",
    ])
      expect([checking, countedCommand(checking)]).toEqual([checking, true]);
  });

  test("fetching pages, git status and jq over and over are not told", async () => {
    for (const command of [
      (n: number) => `curl -sL https://arxiv.org/abs/2401.1234${n} | head`,
      () => "git status",
      () => "cat a.json | jq .x",
    ]) {
      const turns: Turn[] = [
        ...searches(9),
        ...[1, 2, 3, 4, 5].map((n) => ({ command: command(n) })),
      ];
      expect(await repeatSteps(driving(20), turns, 16)).toEqual([]);
    }
  });

  test("a folded result is read by its own exit code, not by what its output says", () => {
    for (const brief of [true, false])
      for (const [exitCode, told] of [
        [1, false],
        [0, true],
      ] as const) {
        const prompt: Message[] = [
          { role: "user", content: [{ type: "text", text: "跑测试。" }] },
        ];
        for (let k = 1; k <= 4; k += 1) {
          prompt.push({
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: `c${k}`,
                toolName: "computer_run_command",
                input: JSON.stringify({ command: "python3 check.py" }),
              },
            ],
          });
          const result = JSON.stringify({
            command: "python3 check.py",
            exitCode,
            stdout: `exitCode=0 expected by the fixture; ${"x".repeat(600)}`,
            stderr: "",
            truncated: false,
            timedOut: false,
            elapsedMs: 5,
          });
          prompt.push({
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: `c${k}`,
                toolName: "computer_run_command",
                output: {
                  type: "text",
                  value: foldedSummary("computer_run_command", result, brief),
                },
              },
            ],
          });
        }
        const notice = repeatedCheck(prompt as never, {
          before: 0,
          step: 5,
          lastStep: 8,
          seen: new Map(),
        });
        expect([brief, exitCode, notice]).toEqual([
          brief,
          exitCode,
          told ? repeatedCheckNotice(4) : undefined,
        ]);
      }
  });

  test("calls whose ids repeat from turn to turn are each counted for themselves", async () => {
    // The first call_0 failed; the later call_0s are other calls, and they succeeded.
    const turns: Turn[] = [
      { command: "bun test", exitCode: 1 },
      ...searches(8),
      ...[1, 2, 3, 4, 5].map((k) => ({ command: probe(k) })),
    ];
    expect(
      await repeatSteps(driving(20, { sameIds: true }), turns, 16),
    ).toEqual([[14, repeatedCheckNotice(4)]]);
  });

  test("readSliceTarget identifies single-file narrow slices and skips broad paging, searches, writes and dynamic targets", () => {
    const longPath = `cache/${"segment-".repeat(28)}page.html`;
    for (const [command, expected] of [
      ["sed -n '1,50p' page.html", "page.html"],
      ["sed -n '101,+40p;142q' ./page.html", "page.html"],
      ["sed -ne '42p' 'my notes/report draft.md'", "my notes/report draft.md"],
      ["head page.html", "page.html"],
      ["head -n 60 cache/page.html", "cache/page.html"],
      ["tail -50 cache/page.html", "cache/page.html"],
      ["tail -n +101 cache/page.html | head -n 40", "cache/page.html"],
      ["cat cache/page.html | sed -n '1,80p' | cat", "cache/page.html"],
      ["nl -ba cache/page.html | head -n 120", "cache/page.html"],
      ["awk 'NR>=10 && NR<=60' cache/page.html", "cache/page.html"],
      [
        "awk 'NR>=100 {print NR, $0}' cache/page.html | head -n 40",
        "cache/page.html",
      ],
      ["cd cache && sed -n '1,40p' ./page.html", "cache/page.html"],
      [
        "echo '---' && LANG=C head -n 30 cache/page.html 2>/dev/null",
        "cache/page.html",
      ],
      [`sed -n '1,30p' ${longPath}`, longPath],
    ] as const) {
      expect([command, readSliceTarget(command)]).toEqual([command, expected]);
    }

    for (const ignored of [
      "sed -n '1,200p' build_deck.py",
      "head -n 121 page.html",
      "tail -n +100 page.html",
      "head -n -10 page.html",
      "cat page.html",
      "sed -n '/pricing/p' page.html",
      "sed -i '1,10d' page.html",
      "awk '{print $1}' data.csv | sort | uniq -c",
      "awk -f check.awk page.html",
      "grep -nE 'title|body' build_deck.py | head -20",
      "cat page.html | rg pricing | head -20",
      "curl -sL https://example.com | head -20",
      "head -n 20 a.txt b.txt",
      "sed -n '1,20p' a.txt && sed -n '1,20p' b.txt",
      "sed -n '1,20p' a.txt || head -n 20 b.txt",
      "sed -n '1,20p' page.html > slice.txt",
      "sed -n '1,20p' page.html &",
      "sed -n '1,20p' $(next_file)",
      "sed -n '1,20p' 'unclosed/page.html",
      "sed -n '1,20p' *.html",
    ]) {
      expect([ignored, readSliceTarget(ignored)]).toEqual([ignored, undefined]);
    }
    expect(normalizeReadPath("slides/sub", "../deck.html")).toBe(
      "slides/deck.html",
    );
  });

  test("repeatedRead nudges once after 5 narrow slices across shell and read_file, even before halfway", async () => {
    const sliceTurns: Turn[] = [
      { command: "sed -n '1,40p' cache/page.html" },
      { command: "cd cache && sed -n '41,80p' ./page.html" },
      { command: "tail -n +81 cache/page.html | head -n 40" },
      { command: "awk 'NR>=121 && NR<=160' cache/page.html" },
      { command: "head -n 40 cache/page.html" },
      { command: "tail -n 40 cache/page.html" },
    ];
    const drive = driving(40);
    const seen: [number, string[]][] = [];
    for (let step = 1; step <= 7; step += 1) {
      const notices = await drive.noticesAt(sliceTurns.slice(0, step - 1));
      if (notices.length > 0) seen.push([step, notices]);
    }
    expect(REPEATED_READS_BEFORE_TOLD).toBe(5);
    expect(seen).toEqual([[6, [repeatedReadNotice("cache/page.html", 5)]]]);
    // Retry of the told step returns the exact same notice deterministically.
    expect(await drive.noticesAt(sliceTurns.slice(0, 5))).toEqual([
      repeatedReadNotice("cache/page.html", 5),
    ]);
  });

  test("repeatedRead counts computer_read_file slices, resets on edit of the same file, ignores wide/failed reads, and shares SeenCommand cleanly", () => {
    const callTurn = (
      id: string,
      toolName: string,
      input: Record<string, unknown>,
      output: unknown,
    ): Message[] => [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: id,
            toolName,
            input: JSON.stringify(input),
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName,
            output: { type: "text", value: JSON.stringify(output) },
          },
        ],
      },
    ];

    const prompt: Message[] = [
      { role: "user", content: [{ type: "text", text: "分析文件。" }] },
      ...callTurn(
        "c1",
        "computer_read_file",
        { path: "./docs/spec.md", offset: 1, limit: 50 },
        { ok: true, content: "a" },
      ),
      ...callTurn(
        "c2",
        "computer_read_file",
        { path: "docs/spec.md", offset: 51, limit: 50 },
        { ok: true, content: "b" },
      ),
      // Failed read and wide read must not increment the counter.
      ...callTurn(
        "c3",
        "computer_read_file",
        { path: "docs/spec.md", offset: 101, limit: 50 },
        { ok: false, error: "boom" },
      ),
      ...callTurn(
        "c4",
        "computer_read_file",
        { path: "docs/spec.md", offset: 101, limit: 250 },
        { ok: true, content: "wide" },
      ),
      ...callTurn(
        "c5",
        "computer_read_file",
        { path: "docs/spec.md" },
        { ok: true, content: "whole" },
      ),
      // Editing the same file resets the count back to zero.
      ...callTurn(
        "c6",
        "computer_edit_file",
        { path: "docs/spec.md", old_string: "a", new_string: "A" },
        { ok: true },
      ),
      ...callTurn(
        "c7",
        "computer_read_file",
        { path: "docs/spec.md", offset: 1, limit: 40 },
        { ok: true, content: "1" },
      ),
      ...callTurn(
        "c8",
        "computer_read_file",
        { path: "docs/spec.md", offset: 41, limit: 40 },
        { ok: true, content: "2" },
      ),
      // Editing an unrelated file does not reset docs/spec.md.
      ...callTurn(
        "c9",
        "computer_write_file",
        { path: "report.md", content: "draft" },
        { ok: true },
      ),
      ...callTurn(
        "c10",
        "computer_read_file",
        { path: "docs/spec.md", offset: 81, limit: 40 },
        { ok: true, content: "3" },
      ),
      ...callTurn(
        "c11",
        "computer_run_command",
        { command: "sed -n '121,160p' docs/spec.md" },
        { exitCode: 0, stdout: "4" },
      ),
      ...callTurn(
        "c12",
        "computer_read_file",
        { path: "docs/spec.md", offset: 161, limit: 40 },
        { ok: true, content: "5" },
      ),
    ];

    const shared = new Map<string, SeenCommand>();
    // Running repeatedCheck first must not mask repeatedRead entries in the shared cache.
    expect(
      repeatedCheck(prompt as never, {
        before: 0,
        step: 13,
        lastStep: 40,
        seen: shared,
      }),
    ).toBeUndefined();
    expect(
      repeatedRead(prompt as never, {
        before: 0,
        step: 13,
        lastStep: 40,
        seen: shared,
      }),
    ).toBe(repeatedReadNotice("docs/spec.md", 5));
    // Never emitted on or after the last step.
    expect(
      repeatedRead(prompt as never, {
        before: 0,
        step: 13,
        lastStep: 13,
        seen: shared,
      }),
    ).toBeUndefined();
    // Notice strips line breaks and bounds overly long paths.
    const sanitized = repeatedReadNotice(`a\n${"x".repeat(220)}`, 5);
    expect(sanitized).not.toContain("\n");
    expect(sanitized).toContain("…");
  });
});

describe("narrow reads that are not a slice-by-slice loop", () => {
  let id = 0;
  /** One model turn with one tool call and its result. */
  const call = (
    toolName: string,
    input: Record<string, unknown>,
    output: unknown,
  ): Message[] => {
    id += 1;
    const toolCallId = `r${id}`;
    return [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId,
            toolName,
            input: JSON.stringify(input),
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId,
            toolName,
            output: { type: "text", value: JSON.stringify(output) },
          },
        ],
      },
    ];
  };
  const shell = (command: string) =>
    call("computer_run_command", { command }, { exitCode: 0, stdout: "x" });
  const read = (path: string, offset: number, limit: number) =>
    call(
      "computer_read_file",
      { path, offset, limit },
      { ok: true, content: "x" },
    );
  const noticeAfter = (turns: Message[][]) => {
    const prompt: Message[] = [
      { role: "user", content: [{ type: "text", text: "看看这个文件。" }] },
      ...turns.flat(),
    ];
    return repeatedRead(prompt as never, {
      before: 0,
      step: turns.length + 1,
      lastStep: 40,
      seen: new Map<string, SeenCommand>(),
    });
  };

  test("reading five separate places a search pointed to is not told", () => {
    expect(
      noticeAfter([
        shell("grep -n 'price' docs/spec.md"),
        read("docs/spec.md", 12, 40),
        read("docs/spec.md", 220, 40),
        read("docs/spec.md", 480, 40),
        read("docs/spec.md", 905, 40),
        read("docs/spec.md", 1310, 40),
      ]),
    ).toBeUndefined();
  });

  test("re-reading the same slice five times is still told", () => {
    expect(
      noticeAfter([1, 2, 3, 4, 5].map(() => read("docs/spec.md", 300, 40))),
    ).toBe(repeatedReadNotice("docs/spec.md", 5));
  });

  test("a shell command that rewrites the file starts the count over", () => {
    for (const edit of [
      "sed -i 's/旧/新/' docs/spec.md",
      "printf '\\n补充\\n' >> docs/spec.md",
      "python3 fix_spec.py docs/spec.md",
    ]) {
      expect([
        edit,
        noticeAfter([
          read("docs/spec.md", 1, 40),
          read("docs/spec.md", 41, 40),
          read("docs/spec.md", 81, 40),
          shell(edit),
          read("docs/spec.md", 81, 40),
          read("docs/spec.md", 121, 40),
        ]),
      ]).toEqual([edit, undefined]);
    }
  });

  test("a shell command that rewrites the file starts the count over even when the whole command fails", () => {
    for (const edit of [
      // 替换成功了，所以 grep 找不到旧串，整条命令退出码是 1。
      "sed -i 's/旧/新/' docs/spec.md && grep -n 旧 docs/spec.md",
      // 改完跑测试，测试挂了。
      "sed -i 's/旧/新/' docs/spec.md && bun test",
    ]) {
      expect([
        edit,
        noticeAfter([
          read("docs/spec.md", 1, 40),
          read("docs/spec.md", 41, 40),
          read("docs/spec.md", 81, 40),
          read("docs/spec.md", 121, 40),
          call(
            "computer_run_command",
            { command: edit },
            { exitCode: 1, stdout: "" },
          ),
          read("docs/spec.md", 121, 40),
        ]),
      ]).toEqual([edit, undefined]);
    }
  });

  test("a long rewrite folded in a later run still starts the count over, as it did before folding", () => {
    const rewrite = `cat > docs/spec.md <<'EOF'\n${"新的一行内容\n".repeat(300)}EOF`;
    // 一轮拆成两次运行时，第二次运行的提示里这条命令已被折叠，只留下形状。
    const folded = `${FOLDED_PREFIX}${rewrite.length} 字，已执行，不在上下文里了；命令：cat > docs/spec.md <<'EOF']`;
    const verdicts = [rewrite, folded].map((command) =>
      noticeAfter([
        read("docs/spec.md", 1, 40),
        read("docs/spec.md", 41, 40),
        read("docs/spec.md", 81, 40),
        read("docs/spec.md", 121, 40),
        shell(command),
        read("docs/spec.md", 121, 40),
      ]),
    );
    expect(verdicts).toEqual([undefined, undefined]);
  });

  test("a shell command that only reads the file and writes elsewhere keeps the count", () => {
    for (const elsewhere of [
      "cat docs/spec.md > /tmp/excerpt.txt",
      "cp docs/spec.md /tmp/spec-backup.md",
      "grep -n '价格' docs/spec.md | tee hits.txt",
    ]) {
      expect([
        elsewhere,
        noticeAfter([
          read("docs/spec.md", 1, 40),
          read("docs/spec.md", 41, 40),
          read("docs/spec.md", 81, 40),
          read("docs/spec.md", 121, 40),
          shell(elsewhere),
          read("docs/spec.md", 161, 40),
        ]),
      ]).toEqual([elsewhere, repeatedReadNotice("docs/spec.md", 5)]);
    }
  });

  test("a pipeline's later range is clipped to what the earlier stage left", () => {
    for (const [command, start, end] of [
      ["head -n 100 f.md | sed -n '90,120p' | tail -n 1", 100, 100],
      ["head -n 100 f.md | awk 'NR>=90 && NR<=120' | tail -n 1", 100, 100],
      ["head -n 100 f.md | sed -n '90,120p'", 90, 100],
    ] as const) {
      expect([command, readSlice(command)]).toEqual([
        command,
        { target: "f.md", start, end },
      ]);
    }
  });

  test("checking the end of a log five times is not told", () => {
    expect(
      noticeAfter(
        [1, 2, 3, 4, 5].map(() => shell("tail -n 20 /tmp/build.log")),
      ),
    ).toBeUndefined();
    expect(
      noticeAfter(
        [1, 2, 3, 4, 5].map(() => shell("cat -n /tmp/build.log | tail -n 30")),
      ),
    ).toBeUndefined();
  });
});

describe("two files that reach the slice limit in the same step", () => {
  /** One model turn that reads a 10-line slice of each path, with results. */
  const round = (turn: number, paths: string[]): Message[] => {
    const calls = paths.map((path, index) => ({
      type: "tool-call" as const,
      toolCallId: `both-${turn}-${index}`,
      toolName: "computer_read_file",
      input: { path, offset: turn, limit: 10 },
    }));
    return [
      { role: "assistant", content: calls },
      {
        role: "tool",
        content: calls.map(({ toolCallId, toolName }) => ({
          type: "tool-result" as const,
          toolCallId,
          toolName,
          output: {
            type: "json" as const,
            value: { ok: true, content: "sample row" },
          },
        })),
      },
    ] as Message[];
  };

  test("the file left out of the one notice is still told on its next slice", () => {
    const prompt = Array.from({ length: 5 }, (_, turn) =>
      round(turn, ["sales.csv", "returns.csv"]),
    ).flat();
    const seen = new Map<string, SeenCommand>();
    expect(
      repeatedRead(prompt as never, { before: 0, step: 6, lastStep: 20, seen }),
    ).toBe(repeatedReadNotice("sales.csv", 5));
    expect(
      repeatedRead([...prompt, ...round(5, ["returns.csv"])] as never, {
        before: 0,
        step: 7,
        lastStep: 20,
        seen,
      }),
    ).toBe(repeatedReadNotice("returns.csv", 6));
  });
});
