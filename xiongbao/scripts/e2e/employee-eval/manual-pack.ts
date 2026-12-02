/**
 * 生成交给 WorkBuddy（Windows 桌面端智能体）手跑的题目包：每题一个目录（夹具 + PROMPT.txt），
 * 外加 manifest.json、回收表.csv 和手跑说明。夹具和题面与熊宝、Codex 两边同源（`materialize`、`taskPrompt`），
 * 不会带上隐藏测试和金标。
 *
 * 用法：bun scripts/e2e/employee-eval/manual-pack.ts <输出目录>，最后打成 <输出目录>.zip。
 */

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_MODEL } from "./config";
import {
  EVAL_DIR,
  MANUAL_SEED,
  MANUAL_TASKS,
  materialize,
  TASK_TITLES,
  type TaskName,
  taskPrompt,
  toCsv,
} from "./lib";

export type PackManifest = {
  createdAt: string;
  model: string;
  tasks: {
    task: TaskName;
    title: string;
    prompt: string;
    seed?: string;
    files: string[];
  }[];
};

/** 回收表表头：手跑的人每做完一题填一行。 */
export const SHEET_HEADER = [
  "题",
  "开始时间",
  "结束时间",
  "开始token",
  "结束token",
  "中途停",
  "出计划",
  "用子代理",
  "备注",
] as const;

/** 手跑说明的存放位置（仓库根下的 docs），由另一个任务写；不存在就不复制。 */
export const MANUAL_GUIDE_PATH = resolve(
  EVAL_DIR,
  "../../../..",
  "docs/acceptance/three-way/手跑说明.md",
);

export function buildPack(
  outDir: string,
  tasks: readonly TaskName[] = MANUAL_TASKS,
): PackManifest {
  mkdirSync(outDir, { recursive: true });
  const manifest: PackManifest = {
    createdAt: new Date().toISOString(),
    model: DEFAULT_MODEL,
    tasks: [],
  };
  for (const task of tasks) {
    const dir = join(outDir, task);
    const seed = task === "repeat-pitfall" ? MANUAL_SEED : undefined;
    const files = materialize(task, dir, {}, seed);
    const prompt = taskPrompt(task, "当前目录");
    writeFileSync(join(dir, "PROMPT.txt"), prompt);
    manifest.tasks.push({
      task,
      title: TASK_TITLES[task],
      prompt,
      ...(seed ? { seed } : {}),
      files,
    });
  }
  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(
    join(outDir, "回收表.csv"),
    // 带 UTF-8 BOM：中文 Windows 上的 Excel 靠它才不把中文读成乱码。
    `\uFEFF${toCsv([
      SHEET_HEADER,
      ...tasks.map((task) => [
        TASK_TITLES[task],
        ...SHEET_HEADER.slice(1).map(() => ""),
      ]),
    ])}`,
  );
  if (existsSync(MANUAL_GUIDE_PATH))
    copyFileSync(MANUAL_GUIDE_PATH, join(outDir, "手跑说明.md"));
  return manifest;
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) {
    console.error(
      "用法：bun scripts/e2e/employee-eval/manual-pack.ts <输出目录>",
    );
    process.exit(2);
  }
  const outDir = resolve(arg);
  const manifest = buildPack(outDir);
  console.log(`已生成 ${manifest.tasks.length} 道题：${outDir}`);
  if (!existsSync(MANUAL_GUIDE_PATH))
    console.log(`提示：还没有手跑说明（${MANUAL_GUIDE_PATH}），包里没带。`);
  const zipPath = `${outDir}.zip`;
  const zipped = Bun.spawnSync(["zip", "-r", "-q", zipPath, basename(outDir)], {
    cwd: dirname(outDir),
  });
  if (zipped.exitCode !== 0) {
    console.error(`打包失败：${zipped.stderr.toString()}`);
    process.exit(1);
  }
  console.log(`已打包：${zipPath}`);
}
