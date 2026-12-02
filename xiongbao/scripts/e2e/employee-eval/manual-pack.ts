/**
 * 生成交给 WorkBuddy（Windows 桌面端智能体）手跑的题目包：每题一个目录（只有夹具），题面放在包根的
 * `prompts/<目录名>.txt`（不放进题目目录：多出来的文件会让「改动只在 src/ 里」之类的检查不过），外加
 * manifest.json、回收表.csv 和手跑说明。夹具和题面与熊宝、Codex 两边同源（`materialize`、`taskPrompt`），
 * 不会带上隐藏测试和金标。有坑可学的题（repeat-pitfall）要做两次：第二次用同种子的另一个目录 `repeat-pitfall-2`。
 *
 * 用法：bun scripts/e2e/employee-eval/manual-pack.ts <输出目录>，最后用 Python 的 zipfile 打成 <输出目录>.zip
 * （中文文件名带 UTF-8 标记，Windows 解压不乱码）。输出目录和旧 zip 先清掉。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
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
    /** 题面；包里另存一份在 `prompts/<目录名>.txt`。 */
    prompt: string;
    seed?: string;
    files: string[];
    /** 要做两次的题（有坑可学）第二次用的目录：同种子、同夹具、同题面。 */
    secondFolder?: string;
  }[];
};

/** 有坑可学的题第二次用的目录名。 */
export const SECOND_FOLDER = "repeat-pitfall-2";
/** 回收表里第二次那一行的「题」：题目标题加这个后缀。 */
export const SECOND_SUFFIX = "（第二次）";
/** 题面所在的目录（包根下）。 */
export const PROMPTS_DIR = "prompts";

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

/** 输出目录已经有东西、又不是题目包（没有 manifest.json）时不清，免得误删。 */
function clearOutput(outDir: string) {
  if (
    existsSync(outDir) &&
    readdirSync(outDir).length > 0 &&
    !existsSync(join(outDir, "manifest.json"))
  )
    throw new Error(`${outDir} 已经有别的东西，不是题目包，换一个空目录`);
  rmSync(outDir, { recursive: true, force: true });
  rmSync(`${outDir}.zip`, { force: true });
}

export function buildPack(
  outDir: string,
  tasks: readonly TaskName[] = MANUAL_TASKS,
): PackManifest {
  clearOutput(outDir);
  mkdirSync(join(outDir, PROMPTS_DIR), { recursive: true });
  const manifest: PackManifest = {
    createdAt: new Date().toISOString(),
    model: DEFAULT_MODEL,
    tasks: [],
  };
  const sheetRows: string[] = [];
  for (const task of tasks) {
    const twice = task === "repeat-pitfall";
    const seed = twice ? MANUAL_SEED : undefined;
    const prompt = taskPrompt(task, "当前目录");
    const folders = twice ? [task, SECOND_FOLDER] : [task];
    let files: string[] = [];
    for (const folder of folders) {
      files = materialize(task, join(outDir, folder), {}, seed);
      writeFileSync(join(outDir, PROMPTS_DIR, `${folder}.txt`), prompt);
    }
    manifest.tasks.push({
      task,
      title: TASK_TITLES[task],
      prompt,
      ...(seed ? { seed } : {}),
      files,
      ...(twice ? { secondFolder: SECOND_FOLDER } : {}),
    });
    sheetRows.push(TASK_TITLES[task]);
    if (twice) sheetRows.push(`${TASK_TITLES[task]}${SECOND_SUFFIX}`);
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
      ...sheetRows.map((name) => [
        name,
        ...SHEET_HEADER.slice(1).map(() => ""),
      ]),
    ])}`,
  );
  if (existsSync(MANUAL_GUIDE_PATH))
    copyFileSync(MANUAL_GUIDE_PATH, join(outDir, "手跑说明.md"));
  return manifest;
}

/**
 * 用 Python 的 zipfile 把题目包打成 `<输出目录>.zip`（条目以输出目录名开头）。Info-ZIP 的 zip 不给中文名打
 * UTF-8 标记（通用位 0x800），Windows 自带解压会按 GBK 读成乱码；zipfile 遇到非 ASCII 名字会打上。
 */
export function zipPack(outDir: string): string {
  const zipPath = `${outDir}.zip`;
  rmSync(zipPath, { force: true });
  const script = [
    "import os, sys, zipfile",
    "zip_path, src = sys.argv[1], sys.argv[2]",
    "base = os.path.dirname(src)",
    "with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as out:",
    "    for root, dirs, files in os.walk(src):",
    "        dirs.sort()",
    "        for name in sorted(files):",
    "            path = os.path.join(root, name)",
    "            out.write(path, os.path.relpath(path, base))",
  ].join("\n");
  const zipped = Bun.spawnSync([
    "python3",
    "-I",
    "-c",
    script,
    zipPath,
    outDir,
  ]);
  if (zipped.exitCode !== 0)
    throw new Error(`打包失败：${zipped.stderr.toString()}`);
  return zipPath;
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
  const zipPath = zipPack(outDir);
  console.log(`已打包：${zipPath}`);
}
