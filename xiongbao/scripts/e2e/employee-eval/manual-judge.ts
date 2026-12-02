/**
 * 判 WorkBuddy 手跑交回的文件夹：用和熊宝、Codex 两边同一套判分函数（`CHECKERS`）判每题的产物，
 * 再把回收表里手填的时间、token、中途停等并进去，写成 `workbuddy.json`（`EvalResults`，报告照常读）。
 *
 * 用法：bun scripts/e2e/employee-eval/manual-judge.ts <交回目录> <manifest.json> <回收表.csv> <输出目录>
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import { CHECKERS } from "./checkers";
import { check, parseCsv, TASK_TITLES, type TaskName } from "./lib";
import type { PackManifest } from "./manual-pack";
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

/** `YYYY-MM-DD HH:MM[:SS]` 或 `HH:MM[:SS]`（记在 1970-01-01）；其余都当没填。 */
function stamp(cell: string): Stamp | null {
  const match =
    /^(?:(\d{4})-(\d{2})-(\d{2})[ T])?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(
      cell.trim(),
    );
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const h = Number(hour);
  const m = Number(minute);
  const s = Number(second ?? 0);
  if (h > 23 || m > 59 || s > 59) return null;
  const at = year
    ? new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), h, m, s))
    : new Date(Date.UTC(1970, 0, 1, h, m, s));
  if (Number.isNaN(at.getTime())) return null;
  return { at, dated: Boolean(year) };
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

export async function judgeManual(
  returnedDir: string,
  manifest: PackManifest,
  sheet: SheetRow[],
): Promise<EvalResults> {
  const startedAt = new Date().toISOString();
  const records: EvalRecord[] = [];
  const notes: string[] = [];
  for (const entry of manifest.tasks) {
    const task: TaskName = entry.task;
    const title = TASK_TITLES[task];
    const row = sheet.find(
      (item) => item.task === task || item.task === TASK_TITLES[task],
    );
    const root = findTaskRoot(returnedDir, task);
    let passed = false;
    let checks = [
      check("找到题目目录", false, `交回目录里没有 ${task}/，这道题记没过`),
    ];
    if (root) {
      const converted = normalizeTree(root).converted;
      if (converted.length)
        notes.push(`${task}：${converted.length} 个文本文件的 CRLF 已转成 LF`);
      const judged = await CHECKERS[task](root, entry.seed);
      passed = judged.passed;
      checks = judged.checks;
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
    if (row?.note) notes.push(`${task}：${row.note}`);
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

if (import.meta.main) {
  const [returned, manifestPath, sheetPath, outDir] = process.argv.slice(2);
  if (!returned || !manifestPath || !sheetPath || !outDir) {
    console.error(
      "用法：bun scripts/e2e/employee-eval/manual-judge.ts <交回目录> <manifest.json> <回收表.csv> <输出目录>",
    );
    process.exit(2);
  }
  const manifest = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as PackManifest;
  const sheet = parseSheet(decodeSheet(readFileSync(sheetPath)));
  const results = await judgeManual(resolve(returned), manifest, sheet);
  const out = join(resolve(outDir), "workbuddy.json");
  writeResults(out, results);
  for (const record of results.records)
    console.log(`${record.passed ? "过" : "没过"}  ${record.task}`);
  console.log(`已写 ${out}`);
}
