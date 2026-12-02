import { describe, expect, test } from "bun:test";
import type { BaseEvent } from "@ag-ui/client";
import {
  BuiltInAgent,
  type BuiltInAgentConfiguration,
} from "@copilotkit/runtime/v2";
import {
  CHECKPOINT_HALF_NOTICE,
  CHECKPOINT_THREE_QUARTERS_NOTICE,
  repeatedCommandNotice,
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
  answersOnLastStep,
  commandFingerprint,
  MOST_NUDGES,
  onlyReads,
  startRun,
  stepNotice,
} from "../src/runtime/last-step";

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
    /** The model call with exactly this prompt. */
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
            ? [CHECKPOINT_THREE_QUARTERS_NOTICE]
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
    expect(warningsIn(await callAt(12), 12)).toEqual([CHECKPOINT_HALF_NOTICE]);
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
    expect(stepNotice(40, 80)).toBe(CHECKPOINT_HALF_NOTICE);
    expect(stepNotice(60, 80)).toBe(CHECKPOINT_THREE_QUARTERS_NOTICE);
    const noticed = Array.from({ length: 79 }, (_, i) => i + 1).filter(
      (step) => stepNotice(step, 80) !== undefined,
    );
    expect(noticed).toEqual([40, 60, 70, 77]);
    // 15 steps: half is 7.5 and three quarters 11.25, so steps 7 and 11.
    expect(stepNotice(7, 15)).toBe(CHECKPOINT_HALF_NOTICE);
    expect(stepNotice(11, 15)).toBe(CHECKPOINT_THREE_QUARTERS_NOTICE);
    expect([6, 8, 10].map((step) => stepNotice(step, 15))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("a checkpoint on a step that also has steps left gives only the steps-left line", () => {
    // 20: half is step 10, which is also 10 left.
    expect(stepNotice(10, 20)).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepNotice(15, 20)).toBe(CHECKPOINT_THREE_QUARTERS_NOTICE);
    // 40: three quarters is step 30, which is also 10 left.
    expect(stepNotice(20, 40)).toBe(CHECKPOINT_HALF_NOTICE);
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
    expect(warningsIn(await callAt(40), 40)).toEqual([CHECKPOINT_HALF_NOTICE]);
    expect(warningsIn(await callAt(40), 40)).toEqual([CHECKPOINT_HALF_NOTICE]);
    expect(warningsIn(await callAt(41), 41)).toEqual([]);
  });
});

describe("the same command run again and again", () => {
  /** A model turn that ran these commands, and the results that answered them. */
  const ran = (turn: number, ...commands: string[]): Message[] => [
    {
      role: "assistant",
      content: commands.map((command, i) => ({
        type: "tool-call",
        toolCallId: `run-${turn}-${i}`,
        toolName: "computer_run_command",
        input: { command },
      })),
    },
    {
      role: "tool",
      content: commands.map((_, i) => ({
        type: "tool-result",
        toolCallId: `run-${turn}-${i}`,
        toolName: "computer_run_command",
        output: { type: "text", value: "ok" },
      })),
    },
  ];
  /** The person's message and these turns, in order. */
  const history = (turns: string[][]): Message[] => [
    { role: "user", content: [{ type: "text", text: "Make the deck." }] },
    ...turns.flatMap((commands, i) => ran(i + 1, ...commands)),
  ];
  /** A run that starts at the person's message: its first call has fixed where its steps start. */
  const started = async (steps: Parameters<typeof recording>[2] = {}) => {
    const recorded = recording({}, 80, steps);
    await recorded.callWith(history([]));
    return recorded;
  };
  const check = (n: number) =>
    `python3  build_deck.py && soffice --convert-to pdf /tmp/tmp.k3J9xQ${n}/deck.pptx --outdir /tmp/out${n} && python3 - <<EOF\npage = ${n}\nEOF`;

  test("commands that differ only by whitespace, numbers or temporary paths have one fingerprint", () => {
    expect(commandFingerprint(check(1))).toBe(commandFingerprint(check(27)));
    expect(commandFingerprint("  sed -n '320,335p' build_deck.py ")).toBe(
      commandFingerprint("sed -n '12,40p'   build_deck.py"),
    );
    expect(commandFingerprint("cat /var/folders/x1/a8f3k2q9z/T/out.txt")).toBe(
      commandFingerprint("cat /var/folders/b7/zz91kq0w4/T/out.txt"),
    );
    expect(commandFingerprint("cat build/3f2a9c1e7b/report.json")).toBe(
      commandFingerprint("cat build/9d0e1aa4c2/report.json"),
    );
    expect(commandFingerprint("python3 check.py")).not.toBe(
      commandFingerprint("python3 build.py"),
    );
  });

  test("a heredoc's body and an inline script's code are not part of the kind", () => {
    const probe = (body: string) =>
      `python3 build_deck.py && soffice --convert-to pdf deck.pptx && python3 - <<'EOF'\n${body}\nEOF`;
    expect(commandFingerprint(probe("import fitz\nprint(1)"))).toBe(
      commandFingerprint(
        probe("from pptx import Presentation\nfor s in x: pass"),
      ),
    );
    expect(commandFingerprint(probe("print(1)"))).toContain("<<EOF…");
    expect(
      commandFingerprint(
        "cat <<-END > notes.txt\n\tfirst\n\tEND\nwc -l notes.txt",
      ),
    ).toBe(
      commandFingerprint(
        "cat <<-END > notes.txt\n\tsecond line\n\tEND\nwc -l notes.txt",
      ),
    );
    expect(commandFingerprint(`python3 -c "import sys; print(sys.argv)"`)).toBe(
      commandFingerprint("python3 -c 'print(42)'"),
    );
    expect(commandFingerprint(`node -e "console.log(1)"`)).toBe(
      "node -e <code>",
    );
    expect(commandFingerprint(`bun -e 'await check()' && echo done`)).toBe(
      "bun -e <code> && echo done",
    );
    // A here-string is not a heredoc.
    expect(commandFingerprint(`grep x <<< "a"`)).toBe(`grep x <<< "a"`);
  });

  test("three different heredoc probes and one more are one kind, told after the fourth", async () => {
    const { callWith } = await started();
    const probe = (body: string) => [
      `python3 build_deck.py && rm -f deck.pdf && soffice --headless --convert-to pdf deck.pptx && python3 - <<EOF\n${body}\nEOF`,
    ];
    const bodies = [
      "import fitz\nfor page in fitz.open('deck.pdf'): print(page.rect)",
      "from pptx import Presentation\nfor shape in Presentation('deck.pptx').slides[1].shapes: print(shape.top)",
      "print('margins ok')",
      "import json; print(json.dumps({'contrast': 4.5}))",
    ];
    const told: string[][] = [];
    for (let i = 1; i <= bodies.length; i++) {
      const prompt = history(bodies.slice(0, i).map(probe));
      told.push(warningsIn(await callWith(prompt), prompt.length));
    }
    expect(told).toEqual([[], [], [], [repeatedCommandNotice(4)]]);
  });

  test("commands that only read or list files are not counted", async () => {
    expect(onlyReads("sed -n '320,335p' build_deck.py")).toBe(true);
    expect(onlyReads("grep -n '\"\"' build_deck.py | head -20")).toBe(true);
    expect(onlyReads("find . -name '*.py'")).toBe(true);
    expect(onlyReads("sed -i 's/a/b/' build_deck.py")).toBe(false);
    expect(onlyReads("cat a.txt > b.txt")).toBe(false);
    expect(onlyReads("ls && python3 check.py")).toBe(false);
    expect(onlyReads("find . -name '*.pyc' -delete")).toBe(false);
    expect(onlyReads("python3 check.py")).toBe(false);
    const { callWith } = await started();
    const pages = history(
      [1, 201, 401, 601, 801].map((start) => [
        `sed -n '${start},${start + 199}p' build_deck.py`,
      ]),
    );
    for (let i = 1; i <= 5; i++) {
      const prompt = pages.slice(0, 1 + 2 * i);
      expect(warningsIn(await callWith(prompt), prompt.length)).toEqual([]);
    }
  });

  test("the call after the fourth run of one kind of command is told once, with the count", async () => {
    const { callWith } = await started();
    const turns: string[][] = [];
    const told: string[][] = [];
    for (let i = 1; i <= 6; i++) {
      turns.push([check(i)]);
      const prompt = history(turns);
      told.push(warningsIn(await callWith(prompt), prompt.length));
    }
    expect(told).toEqual([[], [], [], [repeatedCommandNotice(4)], [], []]);
    expect(repeatedCommandNotice(4)).toBe(
      "You have run the same kind of check 4 times. If the acceptance criteria are met, deliver now and list what is still imperfect; otherwise change approach instead of repeating it.",
    );
  });

  test("a retry of that call carries the notice once, and the next step none", async () => {
    const { callWith } = await started();
    const four = history([1, 2, 3, 4].map((i) => [check(i)]));
    expect(warningsIn(await callWith(four), four.length)).toEqual([
      repeatedCommandNotice(4),
    ]);
    expect(warningsIn(await callWith(four), four.length)).toEqual([
      repeatedCommandNotice(4),
    ]);
    const five = history([1, 2, 3, 4, 5].map((i) => [check(i)]));
    expect(warningsIn(await callWith(five), five.length)).toEqual([]);
  });

  test("different commands are counted apart", async () => {
    const { callWith } = await started();
    const turns = [1, 2, 3].flatMap((i) => [
      [check(i)],
      ["python3 check_readme.py README.md"],
    ]);
    const prompt = history(turns);
    expect(warningsIn(await callWith(prompt), prompt.length)).toEqual([]);
    // Each is at three; the next of either is its fourth.
    const more = history([...turns, ["python3 check_readme.py README.md"]]);
    expect(warningsIn(await callWith(more), more.length)).toEqual([
      repeatedCommandNotice(4),
    ]);
  });

  test("calls made in one turn count one each", async () => {
    const { callWith } = await started();
    const two = history([[check(1), check(2)]]);
    expect(warningsIn(await callWith(two), two.length)).toEqual([]);
    const five = history([
      [check(1), check(2)],
      [check(3), check(4), check(5)],
    ]);
    expect(warningsIn(await callWith(five), five.length)).toEqual([
      repeatedCommandNotice(5),
    ]);
  });

  test("a run counts only its own calls, a whole turn all of the turn's", async () => {
    const earlier = history([1, 2, 3].map((i) => [check(i)]));
    // A new run of its own starts from the conversation the last left: the earlier three are not its.
    const own = recording({}, 80);
    await own.callWith(earlier);
    const mine = [...earlier, ...ran(4, check(4))];
    expect(warningsIn(await own.callWith(mine), mine.length)).toEqual([]);
    // A whole turn the host carries on counts from the person's message, across its runs.
    const steps = {};
    startRun(steps, [], new Map(), true);
    const whole = recording({}, 80, steps);
    expect(warningsIn(await whole.callWith(mine), mine.length)).toEqual([
      repeatedCommandNotice(4),
    ]);
  });

  test("a repeat and a step line due on the same call are both sent, the repeat first", async () => {
    // maxSteps 20: step 10 is 10 left; nine turns, the ninth the fourth run of the check.
    const { callWith } = recording({}, 20);
    await callWith(history([]));
    const turns = [
      ...[1, 2, 3, 4, 5].map((i) => [`ls ${i}-other-${i}.txt && echo x`]),
      ...[1, 2, 3, 4].map((i) => [check(i)]),
    ];
    // The `ls` ones fingerprint alike too: five of them, told at the fourth (step 5), not now.
    const prompt = history(turns);
    expect(warningsIn(await callWith(prompt), prompt.length)).toEqual([
      `${repeatedCommandNotice(4)}\n\n${STEPS_LEFT_10_NOTICE}`,
    ]);
  });
});
