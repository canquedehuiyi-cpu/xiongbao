import { describe, expect, test } from "bun:test";
import type { BuiltInAgentConfiguration } from "@copilotkit/runtime/v2";
import {
  checkpointThreeQuartersNotice,
  LAST_STEP_NOTICE,
  STEPS_LEFT_10_NOTICE,
  wrapUpNotice,
} from "@xiongbao/shared/run-notices";
import { parametersFor } from "../src/granted-tool";
import { answersOnLastStep, startRun } from "../src/runtime/last-step";
import {
  WRAP_UP_STEPS,
  WRAP_UP_TOOLS,
  wrapUpDue,
} from "../src/runtime/wrap-up";

/*
 * 收口（设计 docs/specs/2026-12-03-wrap-up-narrows-tools-design.md）：有人看着的运行用掉四分之三步数、交付物早在
 * 15 步以前写好、这一轮还没交付，之后每一步只留读、改、交付这几样工具，带一句收口提醒；开不了新的核对。
 */

type Message = { role: string; content?: unknown };

const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});
const callOf = (id: string, toolName: string, input: unknown): Message => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName, input }],
});
const resultOf = (id: string, toolName: string, value: string): Message => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: id,
      toolName,
      output: { type: "text", value },
    },
  ],
});

/**
 * A turn's prompt of `step - 1` model turns, so the next call is that step. `at` maps a turn (1-based)
 * to the call it made: a tool name and its input. Every other turn searches a file (a read, so no
 * repeated-check notice comes into it).
 */
function turnUpTo(
  step: number,
  at: Record<number, [string, unknown, string?]> = {},
  before: Message[] = [],
): Message[] {
  const prompt: Message[] = [
    ...before,
    user("查三家的价格，写进 research.md。"),
  ];
  for (let turn = 1; turn < step; turn += 1) {
    const [name, input, result] = at[turn] ?? [
      "computer_grep",
      { pattern: `价格${turn}`, path: "/tmp/ds.html" },
      "1 match",
    ];
    prompt.push(callOf(`c${turn}`, name, input));
    prompt.push(resultOf(`c${turn}`, name, result ?? '{"ok":true}'));
  }
  return prompt;
}

const write = (path: string): [string, unknown] => [
  "computer_write_file",
  { path, contents: "# 报告" },
];
const accept = (criteria: string): [string, unknown, string] => [
  "accept_task",
  { criteria },
  '{"accepted":true}',
];

/** The card the run took: its criteria name research.md. */
const report = accept("research.md 写好三家价格对比");

describe("wrapUpDue: when a run is closed in on", () => {
  const due = (
    prompt: Message[],
    step: number,
    lastStep = 80,
    criteria: string | undefined = "research.md 写好三家价格对比",
  ) =>
    wrapUpDue(prompt as never, {
      before: 0,
      step,
      lastStep,
      criteria,
      delivered: false,
    });

  test("three quarters used and the named deliverable written 15 steps before: closed in on, named, counted", () => {
    const prompt = turnUpTo(61, { 46: write("eval/research/research.md") });
    expect(due(prompt, 61)).toEqual({
      file: "eval/research/research.md",
      since: 15,
    });
  });

  test("short of any one condition, not", () => {
    // Before three quarters (60 of 80).
    expect(due(turnUpTo(59, { 2: write("research.md") }), 59)).toBeUndefined();
    // Written fewer than 15 steps before.
    expect(due(turnUpTo(61, { 47: write("research.md") }), 61)).toBeUndefined();
    // Nothing written at all.
    expect(due(turnUpTo(70), 70)).toBeUndefined();
    // A run whose limit is too short for checkpoints.
    expect(
      due(turnUpTo(14, { 1: write("a.md") }), 14, 14, "a.md 写好"),
    ).toBeUndefined();
    // Handed in already.
    expect(
      wrapUpDue(turnUpTo(61, { 2: write("research.md") }) as never, {
        before: 0,
        step: 61,
        lastStep: 80,
        criteria: "research.md 写好",
        delivered: true,
      }),
    ).toBeUndefined();
    expect(WRAP_UP_STEPS).toBe(15);
  });

  test("only a file the criteria name is the deliverable: no criteria, or criteria naming none, no closing in", () => {
    // A draft, an outline or a page written on the way is not what was asked for.
    const drafts = turnUpTo(70, {
      2: write("outline.md"),
      3: write("index.html"),
    });
    expect(due(drafts, 70, 80, undefined)).toBeUndefined();
    expect(due(drafts, 70, 80, "deck.pptx 共 10 页")).toBeUndefined();
    const prompt = turnUpTo(70, { 2: write("src/app.py") });
    expect(due(prompt, 70)).toBeUndefined();
    expect(
      wrapUpDue(prompt as never, {
        before: 0,
        step: 70,
        lastStep: 80,
        criteria: "app.py 跑通，输出正确",
        delivered: false,
      }),
    ).toEqual({ file: "src/app.py", since: 68 });
  });

  test("the file the criteria name comes before an earlier document", () => {
    const prompt = turnUpTo(70, {
      2: write("notes.md"),
      10: ["computer_edit_file", { path: "out/report.html" }],
    });
    expect(
      wrapUpDue(prompt as never, {
        before: 0,
        step: 70,
        lastStep: 80,
        criteria: "report.html 含对比表",
        delivered: false,
      }),
    ).toEqual({ file: "out/report.html", since: 60 });
    // notes.md is named by nobody.
    expect(due(prompt, 70)).toBeUndefined();
  });

  test("counted from where this turn starts: an earlier turn's file is not this turn's deliverable", () => {
    const earlier = [
      user("先写个草稿"),
      callOf("old", "computer_write_file", { path: "draft.md", contents: "x" }),
      resultOf("old", "computer_write_file", '{"ok":true}'),
    ];
    const prompt = turnUpTo(70, {}, earlier);
    expect(
      wrapUpDue(prompt as never, {
        before: 1,
        step: 70,
        lastStep: 80,
        criteria: "draft.md 写好",
        delivered: false,
      }),
    ).toBeUndefined();
  });

  test("a file is named only as a whole word: t.md is not report.md, but a path or quotes around it are fine", () => {
    const prompt = turnUpTo(70, { 2: write("t.md") });
    expect(due(prompt, 70, 80, "report.md 写好")).toBeUndefined();
    expect(due(prompt, 70, 80, "t.md.bak 留着")).toBeUndefined();
    expect(due(prompt, 70, 80, "交付 out/t.md")).toEqual({
      file: "t.md",
      since: 68,
    });
    expect(due(prompt, 70, 80, "「T.md」写好")).toEqual({
      file: "t.md",
      since: 68,
    });
  });

  test("an input given as JSON text is read the same", () => {
    const prompt = turnUpTo(61, {
      46: [
        "computer_write_file",
        JSON.stringify({ path: "research.md", contents: "x" }),
      ],
    });
    expect(due(prompt, 61)).toEqual({ file: "research.md", since: 15 });
  });

  test("what is left to a run closed in on: reading, changing files, handing in", () => {
    expect([...WRAP_UP_TOOLS].sort()).toEqual(
      [
        "ask_person",
        "computer_edit_file",
        "computer_glob",
        "computer_grep",
        "computer_list_files",
        "computer_read_file",
        "computer_write_file",
        "deliver_task",
        "update_plan",
      ].sort(),
    );
  });
});

/* ---- Through the model wrapper ---- */

const usage = {
  inputTokens: {
    total: 1,
    noCache: 1,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

type Asked = {
  prompt: Message[];
  toolChoice?: unknown;
  tools?: { name: string }[];
};

/** A model that reads a file each step, and records every request. */
function readingModel(asked: Asked[]) {
  return {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("streamed only");
    },
    doStream: async (options: Asked) => {
      asked.push(options);
      const parts = [
        { type: "stream-start", warnings: [] },
        {
          type: "tool-call",
          toolCallId: `r${asked.length}`,
          toolName: "computer_read_file",
          input: '{"path":"research.md"}',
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

type Run = Parameters<typeof answersOnLastStep>[2];

const offered = [
  "computer_run_command",
  "computer_read_file",
  "computer_edit_file",
  "computer_write_file",
  "web_fetch",
  "web_search",
  "deliver_task",
  "update_plan",
].map((name) => ({
  type: "function",
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
}));

/** A run's state as the server starts it: counted over the whole turn, from the person's message. */
function wholeTurn() {
  const steps = {};
  startRun(steps, [], new Map(), true);
  return steps;
}

async function stepWith(prompt: Message[], run: Run, maxSteps = 80) {
  const asked: Asked[] = [];
  const model = (
    answersOnLastStep(
      {
        model: readingModel(asked) as never,
        prompt: "Work.",
        maxSteps,
        tools: [
          {
            name: "computer_run_command",
            description: "Run.",
            parameters: parametersFor({
              type: "object",
              properties: {},
            } as never),
            execute: async () => "ok",
          },
        ],
      } as BuiltInAgentConfiguration,
      wholeTurn(),
      run,
    ) as {
      model: { doStream: (o: unknown) => Promise<{ stream: ReadableStream }> };
    }
  ).model;
  const started = await model.doStream({ prompt, tools: offered });
  const reader = started.stream.getReader();
  while (!(await reader.read()).done);
  return asked;
}

const names = (asked: Asked[]) =>
  (asked[0]?.tools ?? []).map((tool) => tool.name);
const told = (asked: Asked[]) => {
  const last = asked[0]?.prompt.at(-1) as
    | { role: string; content: { text: string }[] }
    | undefined;
  return last?.role === "user" ? last.content.map((p) => p.text) : [];
};

describe("a run closed in on, through the model wrapper", () => {
  const ready = () =>
    turnUpTo(62, { 1: report, 46: write("eval/research/research.md") });

  test("only the finishing tools are offered, and the run is told why", async () => {
    const asked = await stepWith(ready(), { wrapUp: true });
    expect(asked).toHaveLength(1);
    expect(names(asked)).toEqual([
      "computer_read_file",
      "computer_edit_file",
      "computer_write_file",
      "deliver_task",
      "update_plan",
    ]);
    expect(asked[0]?.toolChoice).toBeUndefined();
    expect(told(asked)).toEqual([
      wrapUpNotice("eval/research/research.md", 16),
    ]);
  });

  test("the criteria the run accepted decide its deliverable: a code file they name is one", async () => {
    const named = turnUpTo(62, {
      1: accept("app.py 跑通、输出正确"),
      2: write("app.py"),
    });
    const asked = await stepWith(named, { wrapUp: true });
    expect(names(asked)).not.toContain("computer_run_command");
    expect(told(asked)).toEqual([wrapUpNotice("app.py", 60)]);
    // Not named: a code file is no deliverable, and the run keeps its tools.
    const unnamed = await stepWith(
      turnUpTo(62, { 1: accept("跑通、输出正确"), 2: write("app.py") }),
      { wrapUp: true },
    );
    expect(names(unnamed)).toContain("computer_run_command");
  });

  test("handed in this turn: the run keeps every tool", async () => {
    const delivered = turnUpTo(62, {
      1: report,
      46: write("eval/research/research.md"),
      50: ["deliver_task", { note: "见 research.md" }, '{"delivered":true}'],
    });
    const asked = await stepWith(delivered, { wrapUp: true });
    expect(names(asked)).toEqual(offered.map((tool) => tool.name));
    expect(told(asked)).not.toContain(
      wrapUpNotice("eval/research/research.md", 16),
    );
  });

  test("no criteria naming a file written: the run keeps every tool", async () => {
    const asked = await stepWith(
      turnUpTo(62, { 46: write("eval/research/research.md") }),
      { wrapUp: true },
    );
    expect(names(asked)).toEqual(offered.map((tool) => tool.name));
  });

  test("off by default, and off for a run nobody watches", async () => {
    for (const run of [{}, { wrapUp: true, unattended: true }] as Run[]) {
      const asked = await stepWith(ready(), run);
      expect(names(asked)).toEqual(offered.map((tool) => tool.name));
    }
  });

  test("with the step's own notice, both in one message, the closing one first", async () => {
    // Step 60 of 80: the three-quarter checkpoint, deliverable written 15 steps before.
    const prompt = turnUpTo(60, { 1: report, 45: write("research.md") });
    const asked = await stepWith(prompt, { wrapUp: true });
    expect(names(asked)).not.toContain("computer_run_command");
    expect(told(asked)).toEqual([
      `${wrapUpNotice("research.md", 15)}\n\n${checkpointThreeQuartersNotice("research.md 写好三家价格对比")}`,
    ]);
    const tenLeft = await stepWith(
      turnUpTo(70, { 1: report, 45: write("research.md") }),
      {
        wrapUp: true,
      },
    );
    expect(told(tenLeft)).toEqual([
      `${wrapUpNotice("research.md", 25)}\n\n${STEPS_LEFT_10_NOTICE}`,
    ]);
  });

  test("the last step is still the last step: every tool off", async () => {
    const asked = await stepWith(
      turnUpTo(80, { 1: report, 45: write("research.md") }),
      {
        wrapUp: true,
      },
    );
    expect(asked[0]?.toolChoice).toEqual({ type: "none" });
    expect(told(asked)).toEqual([LAST_STEP_NOTICE]);
  });

  test("a run with none of the finishing tools is not closed in on", async () => {
    const asked: Asked[] = [];
    const model = (
      answersOnLastStep(
        {
          model: readingModel(asked) as never,
          prompt: "Work.",
          maxSteps: 80,
          tools: [
            {
              name: "computer_run_command",
              description: "Run.",
              parameters: parametersFor({
                type: "object",
                properties: {},
              } as never),
              execute: async () => "ok",
            },
          ],
        } as BuiltInAgentConfiguration,
        wholeTurn(),
        { wrapUp: true },
      ) as {
        model: {
          doStream: (o: unknown) => Promise<{ stream: ReadableStream }>;
        };
      }
    ).model;
    const only = offered.filter((tool) =>
      ["computer_run_command", "web_fetch"].includes(tool.name),
    );
    const started = await model.doStream({ prompt: ready(), tools: only });
    const reader = started.stream.getReader();
    while (!(await reader.read()).done);
    expect(names(asked)).toEqual(["computer_run_command", "web_fetch"]);
    expect(told(asked)).toEqual([]);
  });
});
