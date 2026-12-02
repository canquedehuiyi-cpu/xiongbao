import { expect, test } from "bun:test";
import type { EvalRecord, EvalResults, Side } from "./records";
import { ratioCell, renderReport } from "./report";

const record = (task: string, over: Partial<EvalRecord> = {}): EvalRecord => ({
  task,
  title: task,
  passed: true,
  wallMs: 60_000,
  timedOut: false,
  steps: 10,
  modelCalls: 10,
  toolCalls: 12,
  tokens: { input: 1000, output: 200, total: 1200, cachedInput: 500 },
  silentStop: false,
  nudges: 0,
  tools: {},
  capabilities: {
    plan: "no",
    planDone: "n/a",
    subagent: "no",
    subagentCount: 0,
    reasoning: "n/a",
    verified: "n/a",
    editTool: "n/a",
    grepTool: "n/a",
    stepLimit: "no",
    autoContinued: "no",
  },
  checks: [],
  ...over,
});

const results = (
  side: Side,
  records: EvalRecord[],
  over: Partial<EvalResults> = {},
): EvalResults => ({
  side,
  suite: "tasks",
  provider: "deepseek",
  model: "deepseek-v4-flash",
  baseUrl: null,
  runner: side === "workbuddy" ? "WorkBuddy（人工）" : side,
  ...(side === "xiongbao" ? { path: "chat" as const } : {}),
  mock: false,
  startedAt: "",
  finishedAt: "",
  records,
  notes: [],
  ...over,
});

const mine = results("xiongbao", [record("office")]);
const codex = results("codex", [record("office", { wallMs: 90_000 })]);
const manualRecord = (over: Partial<EvalRecord> = {}) =>
  record("office", {
    wallMs: 120_000,
    steps: null,
    modelCalls: null,
    toolCalls: null,
    tokens: { input: null, output: null, total: 3456, cachedInput: null },
    ...over,
  });
const workbuddy = (over: Partial<EvalRecord> = {}) =>
  results("workbuddy", [manualRecord(over)]);

const mainTable = (report: string) => {
  const lines = report.split("\n");
  const head = lines.findIndex((line) => line.startsWith("| 题目 |"));
  return {
    header: lines[head] ?? "",
    row:
      lines.slice(head + 2).find((line) => line.includes("（office）")) ?? "",
  };
};
const cells = (line: string) =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());

test("workbuddy column appears", () => {
  const report = renderReport([mine, codex, workbuddy()]);
  const { header, row } = mainTable(report);
  const head = cells(header);
  const body = cells(row);
  expect(head).toContain("WorkBuddy");
  expect(head).toContain("WorkBuddy 墙钟");
  expect(head).toContain("WorkBuddy token");
  expect(body[head.indexOf("WorkBuddy")]).toBe("✅ 通过");
  expect(body[head.indexOf("WorkBuddy 墙钟")]).toBe("120 s");
  expect(body[head.indexOf("WorkBuddy token")]).toBe("3,456");
  expect(head.indexOf("WorkBuddy")).toBe(head.indexOf("Codex") + 1);
  expect(report).toContain("WorkBuddy：人工手跑，每题 1 次");
});

test("missing workbuddy values show dash", () => {
  const report = renderReport([
    mine,
    codex,
    workbuddy({
      wallMs: 0,
      wallUnknown: true,
      tokens: { input: null, output: null, total: null, cachedInput: null },
    }),
  ]);
  const { header, row } = mainTable(report);
  const head = cells(header);
  const body = cells(row);
  expect(body[head.indexOf("WorkBuddy 墙钟")]).toBe("—");
  expect(body[head.indexOf("WorkBuddy token")]).toBe("—");
});

test("no workbuddy file, no column", () => {
  const report = renderReport([mine, codex]);
  expect(mainTable(report).header).not.toContain("WorkBuddy");
  expect(report).not.toContain("WorkBuddy");
});

test("ratioCell", () => {
  expect(ratioCell(300, 200)).toBe("1.5×");
  expect(ratioCell(null, 200)).toBe("—");
  expect(ratioCell(200, null)).toBe("—");
  expect(ratioCell(1, 0)).toBe("—");
});

const threeWay = (report: string) => {
  const lines = report.split("\n");
  const head = lines.findIndex((line) => line.startsWith("| 题 |"));
  const header = cells(lines[head] ?? "");
  const rowOf = (task: string) =>
    cells(
      lines.slice(head + 2).find((line) => line.includes(`（${task}）`)) ?? "",
    );
  return { header, rowOf, heading: lines.find((l) => l.startsWith("## 三方")) };
};

test("three-way table: 熊宝单聊 / Codex / WorkBuddy, dashes for gaps", () => {
  const report = renderReport([
    mine,
    codex,
    results("workbuddy", [
      manualRecord(),
      record("data", {
        passed: false,
        wallMs: 0,
        wallUnknown: true,
        tokens: { input: null, output: null, total: null },
      }),
    ]),
  ]);
  expect(
    report.startsWith("# 熊宝员工 / Codex / WorkBuddy 三方对标评测\n"),
  ).toBe(true);
  const { header, rowOf, heading } = threeWay(report);
  expect(header).toEqual([
    "题",
    "熊宝单聊 通过",
    "熊宝单聊 token",
    "熊宝单聊 墙钟",
    "Codex 通过",
    "Codex token",
    "Codex 墙钟",
    "WorkBuddy 通过",
    "WorkBuddy token",
    "WorkBuddy 墙钟",
  ]);
  expect(rowOf("office")).toEqual([
    "多步办公（office）",
    "✅ 通过",
    "1,200",
    "60 s",
    "✅ 通过",
    "1,200",
    "90 s",
    "✅ 通过",
    "3,456",
    "120 s",
  ]);
  expect(rowOf("data")).toEqual([
    "数据处理（data）",
    "—",
    "—",
    "—",
    "—",
    "—",
    "—",
    "❌ 未过",
    "—",
    "—",
  ]);
  expect(rowOf("repeat-pitfall")[0]).toContain("repeat-pitfall");
  expect(heading).toBe("## 三方对比（熊宝单聊 1/1，Codex 1/1，WorkBuddy 1/2）");
  // 五道题的标题也数 WorkBuddy，且 WorkBuddy 独有的题也出行。
  expect(report).toContain("Codex 1/1，WorkBuddy 1/2）");
  expect(mainTable(report).header).toContain("WorkBuddy");
  expect(report).toContain("| 数据处理（data） |");
});

test("three-way table shows when workbuddy.json is the only file", () => {
  const report = renderReport([workbuddy()]);
  const { rowOf, heading } = threeWay(report);
  expect(heading).toBe("## 三方对比（熊宝单聊 —，Codex —，WorkBuddy 1/1）");
  expect(rowOf("office").slice(1)).toEqual([
    "—",
    "—",
    "—",
    "—",
    "—",
    "—",
    "✅ 通过",
    "3,456",
    "120 s",
  ]);
});

test("board-path records are not the 熊宝单聊 column", () => {
  const board = results("xiongbao", [record("office")], { path: "board" });
  const { rowOf } = threeWay(renderReport([board, workbuddy()]));
  expect(rowOf("office")[1]).toBe("—");
});
