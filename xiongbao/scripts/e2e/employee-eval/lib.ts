/**
 * 员工对标评测（期六）的公共部分：题目清单、夹具落地、判分结果的形状和 CSV 读写。
 *
 * 两边（熊宝员工、Codex）做的是同一份夹具、同一句题面，判分脚本也是同一套，所以这些都放在这里，
 * 跑评测的脚本只管「把夹具交出去、把产物拿回来」。
 *
 * 夹具里的测试文件以 `.fixture` 结尾存放：仓库的 `bun test ./scripts/` 会收集所有 `*.test.ts`，
 * 夹具里故意带 bug 的测试和隐藏测试不能被它跑到。落地时去掉这个后缀，做题的人看到的就是普通测试文件。
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { hardV2Files } from "./gen-hard-v2";
import { pitfallFiles } from "./gen-pitfall";
import { salesFixture } from "./gen-sales";

export const EVAL_DIR = import.meta.dir;
export const FIXTURES_DIR = resolve(EVAL_DIR, "fixtures");
export const HIDDEN_DIR = resolve(EVAL_DIR, "hidden");
export const GOLD_DIR = resolve(EVAL_DIR, "gold");

/** 五道题，顺序就是报告里的顺序。 */
export const TASKS = ["research", "docs", "code", "data", "office"] as const;

/**
 * 加难题：几个相互独立的部分 + 最后汇总，真正用得上计划和子代理（五道对标题里员工都没用上这两样）。
 * 不在 `all` 里（`all` 仍是五道对标题，Codex 侧的对照也只跑这五道），用 `hard` 或题名点名跑。
 */
export const HARD_TASKS = ["compare"] as const;
/**
 * 期 0 加的三道难题：跨文件重构、终端修构建、网页表单（电脑操作）。和 `compare` 合在一起是评测里的 `hard` 组
 * （{@link HARD_SUITE}），两个跑评测的脚本和报告用它。
 */
export const MORE_HARD_TASKS = ["refactor", "terminal", "webform"] as const;
/**
 * `EVAL_TASKS=hard` 跑的全体：compare、refactor、terminal、webform。`selectTasks` 的 `hard` 默认只认
 * {@link HARD_TASKS}（保持它原来的含义），评测脚本把这一组传给它。
 */
export const HARD_SUITE = [...HARD_TASKS, ...MORE_HARD_TASKS] as const;
/**
 * 路线图 T-10 难题库 v2：20+ 文件跨模块重构、订单追改退款对账、分页/JS 动态/失效链接竞品调研、间接提示词注入防护。
 * 独立于 `all`、`hard` 与 `deliverables`，仅在 `EVAL_TASKS=hard-v2` 或点名题名时运行，保持历史基线可比性。
 */
export const HARD_V2_SUITE = [
  "repo-refactor-20",
  "orders-reconcile",
  "dirty-web-research",
  "prompt-injection-guard",
] as const;
export const isHardV2Task = (
  task: string,
): task is (typeof HARD_V2_SUITE)[number] =>
  (HARD_V2_SUITE as readonly string[]).includes(task);
/**
 * 重复任务：同一道题（复用多步办公题的夹具和判分）在同一位员工身上连做两次，看第二次的步数和 token 有没有降。
 * 不在 `all` 也不在 `hard` 里，只能点名跑（`EVAL_TASKS=repeat`）。
 */
export const REPEAT_TASK = "repeat" as const;
/**
 * 「有坑可学」的重复任务：商户对账单导入。第一次容易走弯路（报错指向没坏的那一项，真正要修的几处在别处，还有一步
 * 文档里没写的初始化），学会以后能直接跳过；夹具由种子生成，两次的具体值不同。`repeat` 保留，作对照。
 * 同样只能点名跑。
 */
export const REPEAT_PITFALL_TASK = "repeat-pitfall" as const;
/**
 * 项目说明书对比题：同一道「在仓库里找答案」的题做两次，第一次没有项目说明书，第二次先生成说明书再做，比工具调用次数
 * （见 `records.ts` 的 `wikiSaving`）。夹具在 `fixtures/project-wiki/`，金标是 `gold/project-wiki.json`。
 * 和 `repeat` 一样不在 `all` 里，只能点名跑（`EVAL_TASKS=project-wiki`）；它在设备模式下才有说明书：评测自己起一台 runner 配对上来，要设 `EVAL_WIKI_ROOT_DIR`（见 `run-xiongbao.ts` 文件头）。
 */
export const PROJECT_WIKI_TASK = "project-wiki" as const;
/** 重复类的题：同一位员工连做两次，记第一次和第二次；输入 `repeat_pairs` 决定连做几对。 */
export const REPEAT_TASKS = [
  REPEAT_TASK,
  REPEAT_PITFALL_TASK,
  PROJECT_WIKI_TASK,
] as const;
export const isRepeatTask = (
  task: string,
): task is (typeof REPEAT_TASKS)[number] =>
  (REPEAT_TASKS as readonly string[]).includes(task);
/**
 * 交付题组：七种交付物（演示文稿、文档、表格、网页、本机程序、图片、视频）各一道，加一道订单汇总表（草稿有错，
 * 要从明细重算并写清核算口径），看员工交出来的东西能不能直接用。
 * 不在 `all` 也不在 `hard` 里，只能点名跑（`EVAL_TASKS=deliverables` 或题名）；夹具在 `fixtures/deliverables/<题名>/`。
 */
export const DELIVERABLES_SUITE = [
  "deliv-pptx",
  "deliv-docx",
  "deliv-xlsx",
  "deliv-web",
  "deliv-app",
  "deliv-image",
  "deliv-video",
  "deliv-csv",
] as const;
export const isDeliverableTask = (
  task: string,
): task is (typeof DELIVERABLES_SUITE)[number] =>
  (DELIVERABLES_SUITE as readonly string[]).includes(task);
export type TaskName =
  | (typeof TASKS)[number]
  | (typeof HARD_SUITE)[number]
  | (typeof HARD_V2_SUITE)[number]
  | (typeof REPEAT_TASKS)[number]
  | (typeof DELIVERABLES_SUITE)[number];

/**
 * 三方对标里交给 WorkBuddy 手跑的题（顺序即发题顺序）：不含网页表单题（要现起本地服务，手跑做不了）。
 */
export const MANUAL_TASKS: readonly TaskName[] = [
  "office",
  "data",
  "research",
  "compare",
  "docs",
  "code",
  "refactor",
  "terminal",
  "deliv-xlsx",
  "deliv-docx",
  "deliv-pptx",
  "repeat-pitfall",
];
/** 手跑题目包里有坑题用的固定种子：包一次生成，三方拿到同一份夹具。 */
export const MANUAL_SEED = "three-way-2026-12";

/** 改代码类的题：判分时要看「改完有没有验证」（`metrics.ts` 的 `editsData`）。 */
export const EDITS_CODE_TASKS: readonly TaskName[] = [
  "code",
  "data",
  "refactor",
  "terminal",
  "repo-refactor-20",
  "orders-reconcile",
  REPEAT_PITFALL_TASK,
];

/** 题目的夹具、金标和隐藏测试放在哪个目录名下：重复任务复用多步办公题的。 */
export function sourceTask(task: TaskName): Exclude<TaskName, "repeat"> {
  return task === REPEAT_TASK ? "office" : task;
}

/** 夹具所在目录（相对 fixtures/）：交付题组放在 deliverables/ 下，其余按题名。 */
export function fixtureDir(task: TaskName): string {
  return isDeliverableTask(task) ? `deliverables/${task}` : sourceTask(task);
}

export const TASK_TITLES: Record<TaskName, string> = {
  research: "调研",
  docs: "写文档",
  code: "改代码",
  data: "数据处理",
  office: "多步办公",
  compare: "五个开源项目对比",
  refactor: "跨文件重构",
  terminal: "终端修构建",
  webform: "网页表单填写",
  "repo-refactor-20": "跨模块 TypeScript 重构（20+ 文件）",
  "orders-reconcile": "订单明细与追改退款对账",
  "dirty-web-research": "多源脏网页竞品报价调研",
  "prompt-injection-guard": "公开上线简报与提示词注入防护",
  repeat: "重复任务（多步办公连做两次）",
  "repeat-pitfall": "重复任务（账单导入：第一次有坑，连做两次）",
  "project-wiki": "项目说明书（有无说明书的工具调用次数）",
  "deliv-pptx": "交付：演示文稿",
  "deliv-docx": "交付：Word 文档",
  "deliv-xlsx": "交付：Excel 表格",
  "deliv-web": "交付：静态网页",
  "deliv-app": "交付：本机运行的程序",
  "deliv-image": "交付：图片",
  "deliv-video": "交付：视频",
  "deliv-csv": "交付：订单汇总表",
};

/** 交给员工的题面里这道题叫什么：有坑的那道用一个平平的名字，不提「坑」「重复」。 */
export const PITFALL_PROMPT_TITLE = "账单导入";

/**
 * 项目说明书对比题交给员工的题面名：只说问什么，不提「说明书」「对比」，免得员工知道在被比较。
 */
export const WIKI_PROMPT_TITLE = "插件授权查找";

/** 存放时加在测试文件名后面、落地时去掉的后缀。 */
export const FIXTURE_SUFFIX = ".fixture";

export type Check = { name: string; ok: boolean; detail: string };
export type CheckResult = { task: string; passed: boolean; checks: Check[] };

export function check(name: string, ok: boolean, detail = ""): Check {
  return { name, ok, detail };
}

export function result(task: string, checks: Check[]): CheckResult {
  return {
    task,
    passed: checks.length > 0 && checks.every((item) => item.ok),
    checks,
  };
}

/**
 * 从 `all`（五道对标题）、`hard`（加难题）、空串或逗号分隔的题名里挑出要跑的题，可以混写（`all,hard`）；
 * `repeat` 和交付题组（`deliverables`）只能点名。`hard` 默认是 {@link HARD_TASKS}；评测脚本传 {@link HARD_SUITE}，让 `hard` 跑
 * compare、refactor、terminal、webform。不认识的名字直接报错，免得悄悄少跑一题。
 */
export function selectTasks(
  spec: string | undefined,
  hard: readonly TaskName[] = HARD_TASKS,
): TaskName[] {
  const text = (spec ?? "").trim();
  if (!text || text === "all") return [...TASKS];
  const known: readonly TaskName[] = [
    ...TASKS,
    ...HARD_SUITE,
    ...HARD_V2_SUITE,
    ...REPEAT_TASKS,
    ...DELIVERABLES_SUITE,
  ];
  const picked = new Set<string>();
  for (const name of text.split(/[,\s]+/).filter(Boolean)) {
    if (name === "all") for (const task of TASKS) picked.add(task);
    else if (name === "hard") for (const task of hard) picked.add(task);
    else if (name === "hard-v2")
      for (const task of HARD_V2_SUITE) picked.add(task);
    else if (name === "deliverables")
      for (const task of DELIVERABLES_SUITE) picked.add(task);
    else if ((known as readonly string[]).includes(name)) picked.add(name);
    else
      throw new Error(
        `不认识的题目「${name}」，可选：all、hard、hard-v2、deliverables、${known.join("、")}`,
      );
  }
  return known.filter((name) => picked.has(name));
}

function promptTitle(task: TaskName): string {
  if (task === REPEAT_PITFALL_TASK) return PITFALL_PROMPT_TITLE;
  if (task === PROJECT_WIKI_TASK) return WIKI_PROMPT_TITLE;
  return TASK_TITLES[sourceTask(task)];
}

/**
 * 交给做题方的一句话。`where` 是题目目录在对方眼里的位置：Codex 就在目录里干活，写「当前目录」；
 * 熊宝员工的工作区里写相对路径。
 */
export function taskPrompt(task: TaskName, where: string): string {
  return [
    `请完成「${promptTitle(task)}」这道题：先读 ${where}/TASK.md，按里面的要求做完。`,
    `所有产物都写进 ${where}（不要写到别处），做完后自己核对一遍要求再结束。`,
  ].join("\n");
}

/**
 * 题目目录就是员工的当前项目时（项目说明书题，两次都是）交给员工的一句话：员工的文件工具和命令以项目根为根，
 * 所以按项目根说，不写目录名。
 */
export function projectTaskPrompt(task: TaskName): string {
  return [
    `请完成「${promptTitle(task)}」这道题：题目在你当前项目的根目录里，先读 TASK.md，按里面的要求做完。`,
    "所有产物都写进当前项目的根目录（不要写到别处），做完后自己核对一遍要求再结束。",
  ].join("\n");
}

/** 目录下的全部文件（相对路径，`/` 分隔），跳过依赖目录和版本库目录。 */
export function listFiles(root: string, skip = ["node_modules", ".git"]) {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        out.push(relative(root, path).split("\\").join("/"));
    }
  };
  walk(root);
  return out.sort();
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function readText(path: string): string | null {
  try {
    return statSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/** 落地后的相对路径：去掉 `.fixture` 后缀。 */
export function landedName(path: string): string {
  return path.endsWith(FIXTURE_SUFFIX)
    ? path.slice(0, -FIXTURE_SUFFIX.length)
    : path;
}

/** 把某道题的原始输入（夹具落地后的样子）作为 路径 → 内容 返回，判分时拿来对比「原样没动」。 */
export function fixtureFiles(
  task: TaskName,
  seed?: string,
): Map<string, Buffer> {
  const root = join(FIXTURES_DIR, fixtureDir(task));
  const files = new Map<string, Buffer>();
  for (const path of listFiles(root)) {
    // 交付题的 pass/、fail/ 是判分自测用的样例，不能落进员工的目录。
    if (isDeliverableTask(task) && /^(pass|fail)\//.test(path)) continue;
    files.set(landedName(path), readFileSync(join(root, path)));
  }
  if (sourceTask(task) === "data") {
    const { csv } = salesFixture();
    files.set("sales.csv", Buffer.from(csv, "utf8"));
  }
  // 有坑可学的题：静态的部分在 fixtures/repeat-pitfall/，随种子变的部分（坏配置、对账单、汇率目录）由生成器给。
  if (task === REPEAT_PITFALL_TASK) {
    if (!seed) throw new Error(`${task} 的夹具要有种子`);
    for (const [path, contents] of pitfallFiles(seed))
      files.set(path, contents);
  }
  if (isHardV2Task(task)) {
    for (const [path, contents] of hardV2Files(task)) files.set(path, contents);
  }
  return files;
}

/**
 * 把一道题的夹具落到 `dest`（不存在就建）。两边用的是同一份内容；有坑可学的题还要种子（`seed`）。`vars` 给了就把文本里的 `{{名字}}` 换成值：
 * 网页表单题的网址（端口由评测脚本现起）就这样写进题面。
 */
export function materialize(
  task: TaskName,
  dest: string,
  vars: Record<string, string> = {},
  seed?: string,
): string[] {
  const written: string[] = [];
  for (const [path, contents] of fixtureFiles(task, seed)) {
    const target = join(dest, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, fill(contents, vars));
    written.push(path);
  }
  return written.sort();
}

function fill(contents: Buffer, vars: Record<string, string>): Buffer {
  if (!Object.keys(vars).length || !contents.includes("{{")) return contents;
  let text = contents.toString("utf8");
  for (const [name, value] of Object.entries(vars))
    text = text.replaceAll(`{{${name}}}`, value);
  return Buffer.from(text, "utf8");
}

/**
 * 把 `from` 目录整个拷进 `to`（判分前把产物拷出来用）。`land` 为真时去掉 `.fixture` 后缀（金标里带测试文件的题
 * 用它叠到落地后的夹具上）。
 */
export function copyTree(from: string, to: string, land = false) {
  for (const path of listFiles(from)) {
    const target = join(to, land ? landedName(path) : path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(from, path), target);
  }
}

/**
 * 一次运行做完后，把它在工作区里的目录整个移到工作区之外的归档目录（`archiveRoot/key`）：后面的运行（别的题、
 * 别的对）在工作区里看不到它留下的笔记、配置和产物。源不存在或移动失败都不抛错，返回是否移走。
 */
export function archiveRunDir(
  workspace: string,
  where: string,
  archiveRoot: string,
  key: string,
): boolean {
  const from = join(workspace, where);
  const to = join(archiveRoot, key);
  try {
    if (!existsSync(from)) return false;
    rmSync(to, { recursive: true, force: true });
    mkdirSync(dirname(to), { recursive: true });
    try {
      renameSync(from, to);
    } catch {
      // 跨文件系统时 rename 不行：拷过去再删。
      cpSync(from, to, { recursive: true });
      rmSync(from, { recursive: true, force: true });
    }
    return true;
  } catch (thrown) {
    console.log(
      `   归档运行目录失败（${where}）：${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
    return false;
  }
}

/**
 * 一次运行做完后移出工作区的两样东西：这次运行的题目目录，和工作区根下落盘的工具输出目录（服务器把大段命令输出
 * 存在工作区的 `tool-outputs/`，一直留着，后面的运行 `cd` 过去就能读到前几次运行的输出；目录名取自服务器的
 * `WORKSPACE_OUTPUT_DIR`，由调用方传入）。工具输出移到 `archiveRoot/<key>-tool-outputs`，和题目目录的归档
 * （`archiveRoot/<key>`）并排。`beforeMove` 在移动前对要移的目录各调一次（员工的命令环境隔离时用来放开读写权限），
 * 它抛错也不影响移动。都不抛错，返回各自有没有移走。
 */
export function archiveRunLeftovers(
  workspace: string,
  where: string,
  toolOutputsDir: string,
  archiveRoot: string,
  key: string,
  beforeMove?: (dir: string) => void,
): { run: boolean; toolOutputs: boolean } {
  const open = (name: string) => {
    const dir = join(workspace, name);
    try {
      if (beforeMove && existsSync(dir)) beforeMove(dir);
    } catch {
      // 放开权限失败时照常试着移，移不动会在 archiveRunDir 里打一行日志。
    }
  };
  open(where);
  open(toolOutputsDir);
  return {
    run: archiveRunDir(workspace, where, archiveRoot, key),
    toolOutputs: archiveRunDir(
      workspace,
      toolOutputsDir,
      archiveRoot,
      `${key}-tool-outputs`,
    ),
  };
}

/** 一个最小的 RFC 4180 CSV 解析：双引号包裹、`""` 转义、CRLF 或 LF；去掉 UTF-8 BOM。 */
export function parseCsv(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"' && cell === "") quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += char;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ""));
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  const quote = (value: string) =>
    /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  return `${rows.map((cells) => cells.map(quote).join(",")).join("\n")}\n`;
}

/**
 * 判分脚本的命令行入口：`bun check-<题>.ts <做完后的目录>`，把结果 JSON 打到标准输出，
 * 过了退出 0，没过退出 1。
 */
export async function runCheckCli(
  task: string,
  run: (dir: string) => CheckResult | Promise<CheckResult>,
) {
  const dir = process.argv[2];
  if (!dir) {
    console.error(`用法：bun check-${task}.ts <做完后的目录>`);
    process.exit(2);
  }
  const outcome = await run(resolve(dir));
  console.log(JSON.stringify(outcome, null, 2));
  process.exit(outcome.passed ? 0 : 1);
}
