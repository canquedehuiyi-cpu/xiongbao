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
