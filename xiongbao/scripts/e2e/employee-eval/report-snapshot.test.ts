import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, EVAL_DIR } from "./lib";
import { NOT_APPLICABLE } from "./metrics";
import type { EvalRecord, EvalResults, Side } from "./records";
import { renderReport } from "./report";

/**
 * 没有 workbuddy.json 时，报告要和加三方对比之前逐字相同。期望输出存在 samples/report-two-sided.md，
 * 是改报告之前的代码对下面这份输入的输出；确实要改两方报告时，用 EVAL_REPORT_SNAPSHOT_WRITE=1 重写它。
 */

const SNAPSHOT = join(EVAL_DIR, "samples", "report-two-sided.md");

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
  capabilities: { ...NOT_APPLICABLE, plan: "yes", subagent: "no" },
  checks: [check("产物存在", true)],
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
  runner: side,
  mock: false,
  startedAt: "2026-12-01T00:00:00Z",
  finishedAt: "2026-12-01T01:00:00Z",
  records,
  notes: ["一条说明"],
  ...over,
});

const failed = (task: string, over: Partial<EvalRecord> = {}) =>
  record(task, {
    passed: false,
    checks: [check("产物存在", true), check("测试通过", false, "2 个没过")],
    ...over,
  });

const twoSided = (): EvalResults[] => [
  results("xiongbao", [
    record("office", { wallMs: 75_000 }),
    failed("code", { timedOut: true }),
    record("data", { tokens: null }),
    record("compare", { wallMs: 200_000 }),
  ]),
  results(
    "xiongbao",
    [record("office", { wallMs: 50_000 }), record("code"), failed("compare")],
    { path: "chat" },
  ),
  results("codex", [
    record("office", { wallMs: 90_000, steps: 7 }),
    record("code", { tokens: { input: 5, output: 1, total: 6 } }),
    failed("data"),
    record("compare"),
  ]),
];

test("report without workbuddy.json is unchanged", () => {
  const report = renderReport(twoSided());
  if (process.env.EVAL_REPORT_SNAPSHOT_WRITE === "1")
    writeFileSync(SNAPSHOT, report);
  expect(report).toBe(readFileSync(SNAPSHOT, "utf8"));
  expect(report).not.toContain("WorkBuddy");
  expect(report).not.toContain("三方");
});
