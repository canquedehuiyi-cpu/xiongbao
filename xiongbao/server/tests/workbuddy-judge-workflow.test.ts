import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

/**
 * 判 WorkBuddy 交回物的工作流（.github/workflows/workbuddy-judge.yml）：手动触发、不调模型、不进任何
 * Environment、不引用 secret，所以和带 key 的 model-e2e.yml 分开放。这里守住这些边界，以及一个回归：
 * 检出之前的步骤（工作目录 xiongbao/ 还不存在）必须自己指定 working-directory。
 */

const text = readFileSync(
  new URL("../../../.github/workflows/workbuddy-judge.yml", import.meta.url),
  "utf8",
);

type Step = {
  uses?: string;
  run?: string;
  "working-directory"?: string;
};
type Job = { environment?: unknown; steps: Step[] };
type Workflow = {
  on: Record<string, { inputs?: Record<string, Record<string, unknown>> }>;
  permissions: unknown;
  jobs: Record<string, Job>;
};

const workflow = parse(text) as Workflow;
const jobs = Object.values(workflow.jobs);
const steps = jobs.flatMap((job) => job.steps);

test("only a manual dispatch starts it, with one required string input returns_ref", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  const inputs = workflow.on.workflow_dispatch?.inputs ?? {};
  expect(Object.keys(inputs)).toEqual(["returns_ref"]);
  expect(inputs.returns_ref?.type).toBe("string");
  expect(inputs.returns_ref?.required).toBe(true);
});

test("read-only permissions, no Environment, no secret", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  for (const job of jobs) expect(job.environment).toBeUndefined();
  expect(text).not.toContain("secrets.");
});

test("no step's run line reads inputs directly", () => {
  for (const step of steps) expect(step.run ?? "").not.toContain("inputs.");
});

test("every action is pinned to a full commit SHA", () => {
  const uses = steps.map((step) => step.uses).filter(Boolean) as string[];
  expect(uses.length).toBeGreaterThan(0);
  for (const use of uses) expect(use).toMatch(/@[0-9a-f]{40}(\s|$)/);
});

test("bun install is frozen and runs no install script", () => {
  const installs = steps
    .flatMap((step) => (step.run ?? "").split("\n"))
    .filter((line) => /\bbun install\b/.test(line));
  expect(installs.length).toBeGreaterThan(0);
  for (const line of installs) {
    expect(line).toContain("--frozen-lockfile");
    expect(line).toContain("--ignore-scripts");
  }
});

test("every step before the checkout sets its own working-directory", () => {
  for (const job of jobs) {
    const checkout = job.steps.findIndex((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout).toBeGreaterThanOrEqual(0);
    for (const step of job.steps.slice(0, checkout)) {
      expect(step["working-directory"]).toBeTruthy();
    }
  }
});

test("the judge step passes only the returns folder and the output folder", () => {
  // 包根和回收表由 manual-judge.ts 在交回目录下自己找（解压多套一层、文件名乱码都不怕），工作流不写死它们。
  const judges = steps
    .map((step) => step.run ?? "")
    .filter((run) => run.includes("manual-judge.ts"));
  expect(judges.map((run) => run.trim())).toEqual([
    'bun scripts/e2e/employee-eval/manual-judge.ts ../eval-returns/workbuddy "$RUNNER_TEMP/employee-eval"',
  ]);
});
