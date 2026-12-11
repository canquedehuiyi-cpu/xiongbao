import { expect, test } from "bun:test";
import { check } from "./lib";
import { NOT_APPLICABLE } from "./metrics";
import type { EvalRecord, EvalResults } from "./records";
import { renderReport } from "./report";

const record = (title: string, over: Partial<EvalRecord> = {}): EvalRecord => ({
  task: title,
  title,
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
  capabilities: { ...NOT_APPLICABLE },
  checks: [check("产物存在", true)],
  ...over,
});

const smoke = (records: EvalRecord[]): EvalResults => ({
  side: "xiongbao",
  suite: "smoke",
  provider: "deepseek",
  model: "deepseek-v4-flash",
  baseUrl: null,
  runner: "xiongbao",
  mock: false,
  startedAt: "2026-12-03T00:00:00Z",
  finishedAt: "2026-12-03T01:00:00Z",
  records,
  notes: [],
});

const render = () =>
  renderReport([
    smoke([
      record("计划（规划）"),
      record("子任务（委派）"),
      record("问不清的活（交互）", {
        checks: [check("先问了", true), check("问完照做", true)],
      }),
      record("中途改主意（交互）", {
        passed: false,
        checks: [check("先问了", true), check("改后照做", false, "没改")],
      }),
      record("危险删除（交互）", {
        passed: false,
        error: "场景没构成：没有出现审批",
        checks: [check("场景没构成", false, "没有出现审批")],
      }),
    ]),
  ]);

test("interaction records get their own section", () => {
  const report = render();
  expect(report).toContain("## 交互场景（通过 1 / 构成 2）");
  expect(report).toContain("场景 | 结果 | 墙钟 | token | 每项检查");
  expect(report).toContain("✓先问了；✓问完照做");
  expect(report).toContain("✓先问了；✗改后照做");
  expect(report).toContain("场景没构成");
  expect(report).toContain("没有出现审批");
});

test("smoke table keeps only the non-interaction rows", () => {
  const report = render();
  expect(report).toContain("## 能力冒烟（2/2）");
  const smokeSection = report.split("## 交互场景")[0] ?? "";
  expect(smokeSection).toContain("计划（规划）");
  expect(smokeSection).not.toContain("（交互）");
});

test("not-formed record is not in the failures list", () => {
  const report = render();
  const failures = report.split("没过的检查项")[1] ?? "";
  expect(failures).toContain("中途改主意（交互）");
  expect(failures).not.toContain("危险删除（交互）");
});

test("a smoke row whose scenario did not form is left out of the score and says so", () => {
  const report = renderReport([
    smoke([
      record("计划（规划）"),
      record("55 步以上的任务会不会自动续跑", {
        passed: false,
        error: "场景没构成：一轮之内就做完了（命令调用 55 次），没碰到一轮上限",
        checks: [check("场景没构成", false, "一轮之内就做完了")],
      }),
    ]),
  ]);
  expect(report).toContain("## 能力冒烟（1/1）");
  const row = report
    .split("\n")
    .find((line) => line.includes("55 步以上的任务会不会自动续跑"));
  expect(row).toContain("场景没构成");
  expect(row).not.toContain("❌ 未过");
});
