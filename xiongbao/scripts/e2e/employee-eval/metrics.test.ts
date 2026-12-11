import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  analyzeCodex,
  analyzeXiongbao,
  asksQuestion,
  type Features,
  featureProbe,
  lastAssistantText,
  runErrorsIn,
  toolCallsOf,
} from "./metrics";

const ALL: Features = {
  plan: true,
  subagent: true,
  reasoning: true,
  editTool: true,
  grepTool: true,
  stepLimit: true,
};
const NONE: Features = {
  plan: false,
  subagent: false,
  reasoning: false,
  editTool: false,
  grepTool: false,
  stepLimit: false,
};

function call(id: string, name: string, args: unknown) {
  return [
    { type: "TOOL_CALL_START", toolCallId: id, toolCallName: name },
    {
      type: "TOOL_CALL_ARGS",
      toolCallId: id,
      delta: JSON.stringify(args).slice(0, 5),
    },
    {
      type: "TOOL_CALL_ARGS",
      toolCallId: id,
      delta: JSON.stringify(args).slice(5),
    },
    { type: "TOOL_CALL_END", toolCallId: id },
    { type: "TOOL_CALL_RESULT", toolCallId: id, content: "ok" },
  ];
}

const plan = (status: string) => ({
  items: [
    { text: "a", status: "done" },
    { text: "b", status },
  ],
});

test("tool calls are put back together from their streamed arguments", () => {
  const calls = toolCallsOf(
    call("1", "computer_run_command", { command: "bun test" }),
  );
  expect(calls).toEqual([
    {
      id: "1",
      name: "computer_run_command",
      args: '{"command":"bun test"}',
      result: "ok",
    },
  ]);
});

test("plan, subagents, verification, step limit and reasoning are read from a run", () => {
  const events = [
    ...call("1", "update_plan", plan("in_progress")),
    ...call("2", "run_subagent", { task: "read part1" }),
    ...call("3", "run_subagent", { task: "read part2" }),
    ...call("4", "computer_write_file", { path: "src/a.ts", contents: "x" }),
    ...call("5", "computer_run_command", {
      command: "cd eval/code && bun test",
    }),
    ...call("6", "update_plan", plan("done")),
    { type: "REASONING_MESSAGE_CONTENT", delta: "想一想" },
    { type: "CUSTOM", name: "step-limit", value: { steps: 81 } },
  ];
  expect(
    analyzeXiongbao(events, {
      features: ALL,
      editsData: true,
      modelCallsPerRound: [81],
    }),
  ).toEqual({
    plan: "yes",
    planDone: "yes",
    subagent: "yes",
    subagentCount: 2,
    reasoning: "yes",
    verified: "yes",
    editTool: "no",
    grepTool: "no",
    stepLimit: "yes",
    autoContinued: "yes",
  });
});

test("an edit with no check after it, and an unfinished plan, read as no", () => {
  const events = [
    ...call("1", "update_plan", plan("pending")),
    ...call("2", "computer_run_command", { command: "bun test" }),
    ...call("3", "computer_write_file", { path: "summary.csv", contents: "x" }),
  ];
  const read = analyzeXiongbao(events, {
    features: ALL,
    editsData: true,
    modelCallsPerRound: [3],
  });
  expect([
    read.planDone,
    read.verified,
    read.autoContinued,
    read.stepLimit,
  ]).toEqual(["no", "no", "no", "no"]);
});

test("a report written after a passing check is not a change: verified stays yes", () => {
  // 与运行时 `shared/verify.ts` 的 `unverifiedChanges` 同一条规则：写文字文件（.md 等）不算改动。
  const verifiedThenReport = [
    ...call("1", "computer_edit_file", {
      path: "src/table.ts",
      old_string: "a",
      new_string: "b",
    }),
    ...call("2", "computer_run_command", {
      command: "bun install && bun run build && bun test",
    }),
    ...call("3", "computer_write_file", {
      path: "REPORT.md",
      contents: "# 改了什么",
    }),
    ...call("4", "computer_run_command", { command: "cat > NOTES.md <<EOF" }),
  ];
  const options = { features: ALL, editsData: true, modelCallsPerRound: [4] };
  expect(analyzeXiongbao(verifiedThenReport, options).verified).toBe("yes");

  const unchecked = call("1", "computer_edit_file", {
    path: "src/table.ts",
    old_string: "a",
    new_string: "b",
  });
  expect(analyzeXiongbao(unchecked, options).verified).toBe("no");

  // 只写了说明文字、没改任何代码或数据：没有改动可验证，仍记 no（与原来「没有改动」一样）。
  const proseOnly = call("1", "computer_write_file", {
    path: "REPORT.md",
    contents: "x",
  });
  expect(analyzeXiongbao(proseOnly, options).verified).toBe("no");
});

test("inline code that only reads is not a change; inline code that writes and a script file are", () => {
  const options = { features: ALL, editsData: true, modelCallsPerRound: [3] };
  const checkedThen = (command: string) => [
    ...call("1", "computer_edit_file", {
      path: "src/table.ts",
      old_string: "a",
      new_string: "b",
    }),
    ...call("2", "computer_run_command", { command: "bun test" }),
    ...call("3", "computer_run_command", { command }),
  ];
  // 调研时常用内联脚本解析下载的网页、读数据：什么也没改，改完验证仍是 yes。
  for (const readOnly of [
    `python3 -c "import re;print(re.findall('¥[0-9.]+', open('kimi.html').read()))"`,
    `bun -e "console.log((await Bun.file('data.json').json()).length)"`,
    "node -e \"console.log(require('./out.json').total)\"",
    "python3 - <<'EOF'\nimport json\nprint(json.load(open('a.json'))['rows'])\nEOF",
  ])
    expect(analyzeXiongbao(checkedThen(readOnly), options).verified).toBe(
      "yes",
    );
  // 内联脚本里写文件、或者跑一个脚本文件（数据题常靠它改数据）：仍算改动，后面没再验证就是 no。
  for (const writes of [
    `python3 -c "open('summary.csv','w').write('a,b')"`,
    "bun -e \"await Bun.write('out.json', '{}')\"",
    "node -e \"require('fs').writeFileSync('out.json','{}')\"",
    `python3 -c "from pathlib import Path; Path('out.json').write_text('{}')"`,
    `python3 -c "import pathlib; pathlib.Path('a.bin').write_bytes(b'x')"`,
    "python3 - <<'EOF'\nimport pandas as pd\npd.read_csv('a.csv').to_csv('b.csv')\nEOF",
    "python3 fix_data.py",
    "bun run scripts/migrate.ts",
  ])
    expect(analyzeXiongbao(checkedThen(writes), options).verified).toBe("no");
});

test("a capability the product does not have yet reads n/a, never an error", () => {
  const read = analyzeXiongbao([], {
    features: NONE,
    editsData: false,
    modelCallsPerRound: [],
  });
  expect(Object.values(read).filter((value) => value !== 0)).toEqual(
    Array(9).fill("n/a"),
  );
});

test("the feature probe reads this checkout without throwing", () => {
  const features = featureProbe(resolve(import.meta.dir, "../../.."));
  expect(features.plan).toBe(true);
  expect(features.subagent).toBe(true);
  expect(featureProbe("/nonexistent")).toEqual(NONE);
});

test("codex JSONL: usage, plan, verification and the last message", () => {
  const lines = [
    { type: "thread.started" },
    {
      type: "item.completed",
      item: { type: "todo_list", items: [{ text: "a", completed: true }] },
    },
    { type: "item.completed", item: { type: "file_change", changes: [] } },
    {
      type: "item.completed",
      item: { type: "command_execution", command: "bash -lc 'bun test'" },
    },
    { type: "item.completed", item: { type: "reasoning", text: "…" } },
    { type: "item.completed", item: { type: "agent_message", text: "做完了" } },
    { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } },
  ].map((line) => JSON.stringify(line));
  const summary = analyzeCodex([...lines, "not json"], { editsData: true });
  expect(summary.tokens).toEqual({ input: 100, output: 20, total: 120 });
  expect(summary.steps).toBe(2);
  expect(summary.lastMessage).toBe("做完了");
  expect(summary.capabilities).toMatchObject({
    plan: "yes",
    planDone: "yes",
    verified: "yes",
    reasoning: "yes",
    stepLimit: "n/a",
  });
  expect(analyzeCodex([], { editsData: false }).tokens).toBeNull();
});

test("codex: a report written after the check is not a change either", () => {
  const change = (path: string) => ({
    type: "item.completed",
    item: { type: "file_change", changes: [{ path, kind: "update" }] },
  });
  const check = {
    type: "item.completed",
    item: { type: "command_execution", command: "bash -lc 'bun test'" },
  };
  const read = (lines: object[]) =>
    analyzeCodex(
      lines.map((line) => JSON.stringify(line)),
      { editsData: true },
    ).capabilities.verified;
  expect(read([change("src/table.ts"), check, change("REPORT.md")])).toBe(
    "yes",
  );
  expect(read([check, change("src/table.ts")])).toBe("no");
  // 一次改动里既有代码又有说明文字：仍是改动。
  expect(
    read([
      check,
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [
            { path: "REPORT.md", kind: "add" },
            { path: "src/a.ts", kind: "update" },
          ],
        },
      },
    ]),
  ).toBe("no");
});

test("the last assistant text and a closing question", () => {
  const events = [
    { type: "TEXT_MESSAGE_START", messageId: "a" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "先这样" },
    { type: "TEXT_MESSAGE_START", messageId: "b" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "b", delta: "要我继续吗？" },
  ];
  expect(lastAssistantText(events)).toBe("要我继续吗？");
  expect(asksQuestion("要我继续吗？")).toBe(true);
  expect(asksQuestion("我先去查一下。")).toBe(false);
});

test("run errors are listed with their position and the last tool call before them, single-lined and masked", () => {
  const events = [
    { type: "RUN_STARTED" },
    {
      type: "TOOL_CALL_START",
      toolCallId: "a",
      toolCallName: "computer_run_command",
    },
    { type: "TOOL_CALL_START", toolCallId: "b", toolCallName: "deliver_task" },
    {
      type: "RUN_ERROR",
      code: "stalled",
      message: `line one\nline two Bearer abc.def-123 key sk-abcdef123456 ${"x".repeat(300)}`,
    },
    { type: "RUN_ERROR", message: "later" },
  ];
  const found = runErrorsIn(events);
  expect(found).toHaveLength(2);
  expect(found[0]).toStartWith(
    "stalled：line one line two Bearer *** key sk-*** ",
  );
  expect(found[0]).not.toContain("abcdef123456");
  expect(found[0]).not.toContain("\n");
  expect(found[0]).toEndWith(
    "（在第 4 个事件，之前最后一个工具调用是 deliver_task）",
  );
  expect(found[0]?.split("（在第")[0]?.length).toBeLessThanOrEqual(
    "stalled：".length + 200,
  );
  expect(found[1]).toBe(
    "RUN_ERROR：later（在第 5 个事件，之前最后一个工具调用是 deliver_task）",
  );
});

test("no run errors, or one before any tool call", () => {
  expect(
    runErrorsIn([{ type: "RUN_STARTED" }, { type: "RUN_FINISHED" }]),
  ).toEqual([]);
  expect(runErrorsIn([{ type: "RUN_ERROR", code: "x", message: "m" }])).toEqual(
    ["x：m（在第 1 个事件，之前没有工具调用）"],
  );
});
