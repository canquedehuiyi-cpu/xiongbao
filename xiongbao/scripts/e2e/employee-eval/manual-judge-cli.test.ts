import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { copyTree, EVAL_DIR, GOLD_DIR, materialize } from "./lib";
import { buildPack } from "./manual-pack";
import type { EvalResults } from "./records";

/**
 * 冒烟：照 .github/workflows/workbuddy-judge.yml 里判分、出报告两步的原样命令行跑一遍（工作目录 xiongbao/，
 * 交回物在 ../eval-returns/workbuddy/ 下，多套了一层 pack/pack/），看得出 workbuddy.json 和三方对比表。
 */

const WORKFLOW = new URL(
  "../../../../.github/workflows/workbuddy-judge.yml",
  import.meta.url,
);
type Step = { name?: string; run?: string };
const steps = Object.values(
  (
    parse(readFileSync(WORKFLOW, "utf8")) as {
      jobs: Record<string, { steps: Step[] }>;
    }
  ).jobs,
).flatMap((job) => job.steps);
const runOf = (name: string) => {
  const run = steps.find((step) => step.name === name)?.run;
  if (!run) throw new Error(`工作流里没有「${name}」这一步`);
  return run.trim();
};

const root = mkdtempSync(join(tmpdir(), "manual-judge-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** 在 `<root>/repo/xiongbao` 里用 bash 跑工作流的一行命令；`bun scripts/...` 换成本机 bun 和脚本的绝对路径。 */
const runLikeWorkflow = (line: string) => {
  const command = line.replace(
    /^bun scripts\/e2e\/employee-eval\/(\S+)/,
    (_, script: string) => `"${process.execPath}" "${join(EVAL_DIR, script)}"`,
  );
  expect(command).not.toBe(line);
  // 不往真的步骤摘要里写（CI 里有 GITHUB_STEP_SUMMARY）。
  const { GITHUB_STEP_SUMMARY: _summary, ...env } = process.env;
  return Bun.spawnSync(["bash", "-c", command], {
    cwd: join(root, "repo", "xiongbao"),
    env: { ...env, RUNNER_TEMP: join(root, "runner") },
  });
};

test("the workflow's judge and report command lines work on a returned pack", () => {
  mkdirSync(join(root, "repo", "xiongbao"), { recursive: true });
  const pack = join(root, "repo", "eval-returns", "workbuddy", "pack", "pack");
  buildPack(pack, ["code", "data"]);
  materialize("code", join(pack, "code"));
  copyTree(join(GOLD_DIR, "code"), join(pack, "code"), true);

  const judge = runLikeWorkflow(runOf("Judge the WorkBuddy deliverables"));
  expect(judge.stderr.toString()).toBe("");
  expect(judge.exitCode).toBe(0);
  const results = JSON.parse(
    readFileSync(
      join(root, "runner", "employee-eval", "workbuddy.json"),
      "utf8",
    ),
  ) as EvalResults;
  expect(results.records.map((r) => [r.task, r.passed])).toEqual([
    ["code", true],
    ["data", false],
  ]);

  const report = runLikeWorkflow(runOf("Step summary"));
  expect(report.exitCode).toBe(0);
  expect(report.stdout.toString()).toContain("## 三方对比");
});
