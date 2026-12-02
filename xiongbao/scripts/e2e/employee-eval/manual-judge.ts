/**
 * 判 WorkBuddy 手跑交回的文件夹：用和熊宝、Codex 两边同一套判分函数（`CHECKERS`）判每题的产物，
 * 再把回收表里手填的时间、token、中途停等并进去，写成 `workbuddy.json`（`EvalResults`，报告照常读）。
 *
 * 用法：bun scripts/e2e/employee-eval/manual-judge.ts <交回目录> <输出目录>
 * 交回目录下找唯一一份题目包的 manifest.json（解压多套几层、包目录改了名都行），它所在的目录就是包根，
 * 回收表是包根下唯一的 .csv（文件名解压成乱码也认）。旧写法
 * `<交回目录> <manifest.json> <回收表.csv> <输出目录>`（交回目录就是包根）也还能用。
 *
 * 判之前每个题目目录先清掉和交付无关的东西（系统垃圾文件、产品自己的状态目录、node_modules），旧包放进
 * 题目目录的 PROMPT.txt（内容和题面一样）也删掉，都记进 notes。有坑可学的题做了两次（第二次在
 * `repeat-pitfall-2`）：两次都过才算过，检查项分「第一次：」「第二次：」，墙钟、token 等取回收表第二次那一行。
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { CHECKERS } from "./checkers";
import {
  type CheckResult,
  check,
  parseCsv,
  TASK_TITLES,
  type TaskName,
} from "./lib";
import { type PackManifest, SECOND_SUFFIX } from "./manual-pack";
import { NOT_APPLICABLE, type Tri } from "./metrics";
import { type EvalRecord, type EvalResults, writeResults } from "./records";

export type SheetRow = {
  task: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  tokensStart: number | null;
  tokensEnd: number | null;
  stopped: Tri;
  plan: Tri;
  subagent: Tri;
  note: string;
};

const TEXT_EXTENSIONS = [
  ".md",
  ".txt",
  ".csv",
  ".json",
  ".ts",
  ".js",
  ".mjs",
  ".html",
  ".css",
  ".yaml",
  ".yml",
];

const DAY_MS = 86_400_000;

function tri(cell: string): Tri {
  const text = cell.trim().toLowerCase();
  if (["是", "有", "yes", "y", "true"].includes(text)) return "yes";
  if (["否", "没有", "无", "no", "n", "false"].includes(text)) return "no";
  return "n/a";
}

function count(cell: string): number | null {
  const text = cell.replace(/[,，\s]/g, "");
  return /^\d+$/.test(text) ? Number(text) : null;
}

type Stamp = { at: Date; dated: boolean };

/**
 * 日期部分可选：`YYYY-M-D`，分隔符 `-`、`/`、`.` 都行（Excel 会把 `2026-12-05 14:30` 改写成 `2026/12/5 14:30`），
 * 和钟点之间隔空格或 `T`；钟点 `H:MM[:SS]`。只写钟点的记在 1970-01-01。
 */
const STAMP =
  /^(?:(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:T|\s+))?(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** 读一格时间；读不了（格式不对、月日时分秒越界、日期不存在如 2 月 30 日）都当没填。 */
export function stamp(cell: string): Stamp | null {
  const match = STAMP.exec(cell.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const h = Number(hour);
  const m = Number(minute);
  const s = Number(second ?? 0);
  if (h > 23 || m > 59 || s > 59) return null;
  if (!year)
    return { at: new Date(Date.UTC(1970, 0, 1, h, m, s)), dated: false };
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const at = new Date(Date.UTC(y, mo - 1, d, h, m, s));
  // Date.UTC 会把 2 月 30 日滚成 3 月 2 日：日期对不回去就是不存在的日子。
  if (
    at.getUTCFullYear() !== y ||
    at.getUTCMonth() !== mo - 1 ||
    at.getUTCDate() !== d
  )
    return null;
  return { at, dated: true };
}

/** 两个时间都能读才给出一对；只写了钟点的按开始那天算，结束早于开始就加 24 小时。 */
function timePair(
  startCell: string,
  endCell: string,
): { startedAt: Date | null; finishedAt: Date | null } {
  const start = stamp(startCell);
  const end = stamp(endCell);
  if (!start || !end)
    return {
      startedAt: start?.at ?? null,
      finishedAt: end?.at ?? null,
    };
  let startAt = start.at.getTime();
  let endAt = end.at.getTime();
  const dayOf = (ms: number) => ms - (ms % DAY_MS);
  if (start.dated && !end.dated) endAt = dayOf(startAt) + (endAt % DAY_MS);
  else if (!start.dated && end.dated)
    startAt = dayOf(endAt) + (startAt % DAY_MS);
  if (endAt < startAt && !(start.dated && end.dated)) endAt += DAY_MS;
  return { startedAt: new Date(startAt), finishedAt: new Date(endAt) };
}

export function parseSheet(csv: string): SheetRow[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) return [];
  const index = (name: string, fallback: number) => {
    const found = header.findIndex((cell) => cell.trim() === name);
    return found >= 0 ? found : fallback;
  };
  const at = {
    task: index("题", 0),
    start: index("开始时间", 1),
    end: index("结束时间", 2),
    tokensStart: index("开始token", 3),
    tokensEnd: index("结束token", 4),
    stopped: index("中途停", 5),
    plan: index("出计划", 6),
    subagent: index("用子代理", 7),
    note: index("备注", 8),
  };
  return rows.map((cells) => {
    const cell = (i: number) => cells[i] ?? "";
    return {
      task: cell(at.task).trim(),
      ...timePair(cell(at.start), cell(at.end)),
      tokensStart: count(cell(at.tokensStart)),
      tokensEnd: count(cell(at.tokensEnd)),
      stopped: tri(cell(at.stopped)),
      plan: tri(cell(at.plan)),
      subagent: tri(cell(at.subagent)),
      note: cell(at.note).trim(),
    };
  });
}

/** 字节 0x0D 0x0A → 0x0A，其余字节不动（GBK 等非 UTF-8 文本不会被改坏）。 */
function crlfToLf(bytes: Buffer): Buffer {
  const out = Buffer.alloc(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) continue;
    out[length] = bytes[i] as number;
    length += 1;
  }
  return out.subarray(0, length);
}

/** 回收表按字节读：去掉 UTF-8 BOM；不是合法 UTF-8 就按 GB18030（中文 Windows 的 Excel 另存 CSV 是 GBK）解码。 */
export function decodeSheet(bytes: Uint8Array): string {
  const start =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const body = bytes.subarray(start);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return new TextDecoder("gb18030").decode(body);
  }
}

/** 文本文件 CRLF→LF；整棵树的文件、目录都加上属主写权限（zip 来自 Windows，可能只读）。办公文件字节不动。 */
export function normalizeTree(root: string): { converted: string[] } {
  const converted: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) continue;
      chmodSync(path, stat.mode | 0o200);
      if (stat.isDirectory()) walk(path, `${rel}${entry}/`);
      else if (TEXT_EXTENSIONS.includes(extname(entry).toLowerCase())) {
        const bytes = readFileSync(path);
        const out = crlfToLf(bytes);
        if (out.length !== bytes.length) {
          writeFileSync(path, out);
          converted.push(`${rel}${entry}`);
        }
      }
    }
  };
  if (existsSync(root)) {
    const stat = statSync(root);
    chmodSync(root, stat.mode | 0o200);
    walk(root, "");
  }
  return { converted: converted.sort() };
}

const isDir = (path: string) =>
  existsSync(path) && statSync(path).isDirectory();

/** 交回目录里这道题的根：`<交回>/<题>`，若它自己没有 TASK.md 就看下一层（解压多套了一层）。 */
export function findTaskRoot(returned: string, task: string): string | null {
  const dir = join(returned, task);
  if (!isDir(dir)) return null;
  if (existsSync(join(dir, "TASK.md"))) return dir;
  for (const entry of readdirSync(dir).sort()) {
    const child = join(dir, entry);
    if (isDir(child) && existsSync(join(child, "TASK.md"))) return child;
  }
  return dir;
}

/** 题目目录里和交付无关的东西：系统垃圾文件、产品自己的状态目录、依赖目录。判之前删掉。 */
const JUNK_FILES = ["thumbs.db", "desktop.ini", ".ds_store"];
const JUNK_DIRS = ["__macosx", ".codebuddy", ".workbuddy", "node_modules"];

/** 删掉 `root` 里（任意深度）的系统垃圾文件和产品状态目录，返回删掉的相对路径（目录带 `/`）。 */
export function stripJunk(root: string): string[] {
  const removed: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      const name = entry.toLowerCase();
      if (stat.isDirectory() && JUNK_DIRS.includes(name)) {
        rmSync(path, { recursive: true, force: true });
        removed.push(`${rel}${entry}/`);
      } else if (!stat.isDirectory() && JUNK_FILES.includes(name)) {
        rmSync(path, { force: true });
        removed.push(`${rel}${entry}`);
      } else if (stat.isDirectory()) walk(path, `${rel}${entry}/`);
    }
  };
  if (isDir(root)) walk(root, "");
  return removed;
}

/** 旧题目包把题面放在题目目录的 PROMPT.txt 里；内容和题面一样就删掉（它不是产物，会让「没有多出文件」的检查不过）。 */
function dropPromptFile(root: string, prompt: string): boolean {
  const path = join(root, "PROMPT.txt");
  if (!existsSync(path) || !statSync(path).isFile()) return false;
  const text = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  if (text.trim() !== prompt.replace(/\r\n/g, "\n").trim()) return false;
  rmSync(path);
  return true;
}

type Entry = PackManifest["tasks"][number];

/** 判一个题目目录：先清垃圾、换行、旧 PROMPT.txt（都记进 notes），再用同一套判分函数判。 */
async function judgeFolder(
  packRoot: string,
  entry: Entry,
  folder: string,
  notes: string[],
): Promise<CheckResult> {
  const root = findTaskRoot(packRoot, folder);
  if (!root)
    return {
      task: entry.task,
      passed: false,
      checks: [
        check("找到题目目录", false, `交回目录里没有 ${folder}/，这道题记没过`),
      ],
    };
  const unreadable = undecodableIn(root);
  if (unreadable)
    throw new Error(
      `${folder}/ 里有 ${unreadable} 个名字不是 UTF-8（多半是 zip 里的 GBK 名字没转码，判分会读不到这些文件）：${REEXTRACT}`,
    );
  const junk = stripJunk(root);
  if (junk.length)
    notes.push(
      `${folder}：判之前删掉了和交付无关的 ${junk.length} 项（${junk.join("、")}）`,
    );
  const converted = normalizeTree(root).converted;
  if (converted.length)
    notes.push(`${folder}：${converted.length} 个文本文件的 CRLF 已转成 LF`);
  if (dropPromptFile(root, entry.prompt))
    notes.push(
      `${folder}：删掉了题目目录里的 PROMPT.txt（内容就是题面，不是产物）`,
    );
  return CHECKERS[entry.task](root, entry.seed);
}

const prefixed = (label: string, result: CheckResult) =>
  result.checks.map((item) => ({ ...item, name: `${label}${item.name}` }));

/**
 * 判一个题目包（`packRoot` 是 manifest.json 所在的目录）。有坑可学的题（manifest 里有 `secondFolder`）两个目录
 * 各判一次，合成一条记录：两次都过才算过，回收表的数取第二次那一行。
 */
export async function judgeManual(
  packRoot: string,
  manifest: PackManifest,
  sheet: SheetRow[],
): Promise<EvalResults> {
  const startedAt = new Date().toISOString();
  const records: EvalRecord[] = [];
  const notes: string[] = [];
  const rowOf = (...names: string[]) =>
    sheet.find((item) => names.includes(item.task));
  for (const entry of manifest.tasks) {
    const task: TaskName = entry.task;
    const title = TASK_TITLES[task];
    const firstRow = rowOf(task, title);
    const first = await judgeFolder(packRoot, entry, task, notes);
    let passed = first.passed;
    let checks = first.checks;
    let row = firstRow;
    if (entry.secondFolder) {
      const second = await judgeFolder(
        packRoot,
        entry,
        entry.secondFolder,
        notes,
      );
      passed = first.passed && second.passed;
      checks = [
        ...prefixed("第一次：", first),
        ...prefixed("第二次：", second),
      ];
      row = rowOf(entry.secondFolder, `${title}${SECOND_SUFFIX}`);
      notes.push(
        `${task}：做了两次（${task}/、${entry.secondFolder}/，同一个会话），两次都过才算过；墙钟、token、中途停等取回收表第二次那一行`,
      );
      if (firstRow?.note) notes.push(`${task}（第一次）：${firstRow.note}`);
    }
    const wall =
      row?.startedAt && row.finishedAt
        ? row.finishedAt.getTime() - row.startedAt.getTime()
        : null;
    const wallOk = wall !== null && wall >= 0;
    const used =
      row?.tokensStart != null && row.tokensEnd != null
        ? row.tokensEnd - row.tokensStart
        : null;
    if (row?.note)
      notes.push(
        `${task}${entry.secondFolder ? "（第二次）" : ""}：${row.note}`,
      );
    records.push({
      task,
      title,
      passed,
      wallMs: wallOk ? wall : 0,
      ...(wallOk ? {} : { wallUnknown: true as const }),
      timedOut: false,
      steps: null,
      toolCalls: null,
      modelCalls: null,
      tokens: {
        input: null,
        output: null,
        total: used !== null && used >= 0 ? used : null,
      },
      silentStop:
        row?.stopped === "yes" ? true : row?.stopped === "no" ? false : null,
      nudges: 0,
      tools: {},
      capabilities: {
        ...NOT_APPLICABLE,
        plan: row?.plan ?? "n/a",
        subagent: row?.subagent ?? "n/a",
      },
      checks,
    });
  }
  return {
    side: "workbuddy",
    suite: "tasks",
    provider: "workbuddy",
    model: manifest.model,
    baseUrl: null,
    runner: "WorkBuddy（人工）",
    mock: false,
    startedAt,
    finishedAt: new Date().toISOString(),
    records,
    notes,
  };
}

/** 找 manifest.json 时不进的目录。 */
const SEARCH_SKIP = ["node_modules", "__macosx", ".git"];
const SEARCH_DEPTH = 5;

const isPackManifest = (value: unknown): value is PackManifest => {
  const tasks = (value as { tasks?: unknown } | null)?.tasks;
  return (
    Array.isArray(tasks) &&
    tasks.length > 0 &&
    tasks.every(
      (item) =>
        typeof item?.task === "string" &&
        item.task in TASK_TITLES &&
        typeof item.prompt === "string",
    )
  );
};

const REEXTRACT = "用 LC_ALL=C.UTF-8 unzip -O GB18030 重新解压再判";

/** `root` 里（任意深度）名字不是 UTF-8 的文件和目录有几个。 */
function undecodableIn(root: string): number {
  let count = 0;
  const walk = (dir: string) => {
    for (const { text } of entriesOf(dir)) {
      if (text === null) count += 1;
      else if (lstatSync(join(dir, text)).isDirectory()) walk(join(dir, text));
    }
  };
  walk(root);
  return count;
}

/** 目录里的名字按字节读：解成 UTF-8 能原样还原的才算「读得懂」（GBK 名字没用 `-O GB18030` 解压时读不懂）。 */
function entriesOf(dir: string): { name: Buffer; text: string | null }[] {
  return readdirSync(dir, { encoding: "buffer" }).map((name) => {
    const text = name.toString("utf8");
    return { name, text: Buffer.from(text, "utf8").equals(name) ? text : null };
  });
}
const childPath = (dir: string, name: Buffer) =>
  Buffer.concat([Buffer.from(`${dir}/`, "utf8"), name]);

export type Returns = {
  packRoot: string;
  manifest: PackManifest;
  /** 回收表的文件名（读不懂的字节换成了 �，只用来写说明）。 */
  sheetName: string;
  sheet: SheetRow[];
};

/**
 * 在交回目录下找题目包：唯一一份题目包 manifest.json（不看 node_modules、__MACOSX，最深 5 层），它所在的目录是包根；
 * 回收表是包根下唯一的 .csv（按字节找，文件名是 GBK 乱码也能读）。找不到或不止一份都抛错并说清楚。
 */
export function loadReturns(returnsDir: string): Returns {
  if (!isDir(returnsDir)) throw new Error(`交回目录不存在：${returnsDir}`);
  const found: { dir: string; manifest: PackManifest }[] = [];
  let unreadable = 0;
  const walk = (dir: string, depth: number) => {
    for (const { name, text } of entriesOf(dir)) {
      if (text === null) {
        if (lstatSync(childPath(dir, name)).isDirectory()) unreadable += 1;
        continue;
      }
      const path = join(dir, text);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        if (depth < SEARCH_DEPTH && !SEARCH_SKIP.includes(text.toLowerCase()))
          walk(path, depth + 1);
      } else if (stat.isFile() && text === "manifest.json") {
        try {
          const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
          if (isPackManifest(parsed)) found.push({ dir, manifest: parsed });
        } catch {
          // 不是 JSON：不是题目包的 manifest。
        }
      }
    }
  };
  walk(returnsDir, 1);
  if (found.length === 0)
    throw new Error(
      `交回目录 ${returnsDir} 里找不到题目包的 manifest.json${
        unreadable
          ? `（有 ${unreadable} 个目录名不是 UTF-8，可能是 zip 里的 GBK 名字：${REEXTRACT}）`
          : ""
      }`,
    );
  if (found.length > 1)
    throw new Error(
      `交回目录 ${returnsDir} 里有 ${found.length} 份题目包 manifest.json，只能有一份：${found
        .map((item) => relative(returnsDir, item.dir) || ".")
        .join("、")}`,
    );
  const [{ dir: packRoot, manifest }] = found as [(typeof found)[number]];
  const sheets = entriesOf(packRoot).filter(
    ({ name }) =>
      name.subarray(-4).toString("latin1").toLowerCase() === ".csv" &&
      lstatSync(childPath(packRoot, name)).isFile(),
  );
  const picked =
    sheets.length > 1
      ? sheets.filter(({ text }) => text === "回收表.csv")
      : sheets;
  if (picked.length !== 1)
    throw new Error(
      sheets.length === 0
        ? `题目包根目录 ${packRoot} 里没有回收表（.csv）`
        : `题目包根目录 ${packRoot} 里有 ${sheets.length} 个 .csv，认不出哪个是回收表：${sheets
            .map(({ name }) => name.toString("utf8"))
            .join("、")}`,
    );
  const [sheetFile] = picked as [(typeof picked)[number]];
  return {
    packRoot,
    manifest,
    sheetName: sheetFile.name.toString("utf8"),
    sheet: parseSheet(
      decodeSheet(readFileSync(childPath(packRoot, sheetFile.name))),
    ),
  };
}

/** 判一个交回目录：找包根和回收表，再判；说明里写上用的是哪个包根、哪张表。 */
export async function judgeReturns(returnsDir: string): Promise<EvalResults> {
  const { packRoot, manifest, sheetName, sheet } = loadReturns(returnsDir);
  const results = await judgeManual(packRoot, manifest, sheet);
  results.notes.unshift(
    `题目包：交回目录下的 ${relative(returnsDir, packRoot) || "."}/，回收表 ${sheetName}`,
  );
  return results;
}

const USAGE =
  "用法：bun scripts/e2e/employee-eval/manual-judge.ts <交回目录> <输出目录>\n" +
  "（旧写法 <交回目录> <manifest.json> <回收表.csv> <输出目录> 也能用）";

if (import.meta.main) {
  const args = process.argv.slice(2);
  let results: EvalResults;
  let outDir: string;
  try {
    if (args.length === 2) {
      const [returned, out] = args as [string, string];
      outDir = out;
      results = await judgeReturns(resolve(returned));
    } else if (args.length === 4) {
      const [returned, manifestPath, sheetPath, out] = args as [
        string,
        string,
        string,
        string,
      ];
      outDir = out;
      const manifest = JSON.parse(
        readFileSync(manifestPath, "utf8"),
      ) as PackManifest;
      const sheet = parseSheet(decodeSheet(readFileSync(sheetPath)));
      results = await judgeManual(resolve(returned), manifest, sheet);
    } else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (error) {
    console.error(`判不了：${(error as Error).message}`);
    process.exit(1);
  }
  const out = join(resolve(outDir), "workbuddy.json");
  writeResults(out, results);
  for (const record of results.records)
    console.log(`${record.passed ? "过" : "没过"}  ${record.task}`);
  for (const note of results.notes) console.log(`说明：${note}`);
  console.log(`已写 ${out}`);
}
