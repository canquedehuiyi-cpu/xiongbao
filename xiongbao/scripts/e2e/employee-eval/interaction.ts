/**
 * 交互场景（多轮对话）的类型和纯函数：每一轮的记录、哪些调用算「动手写」、一轮怎么结束的，
 * 以及从员工产出的 markdown 里读表格、分节、列表条目的小工具。不碰网络，全部可单测。
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Check, type CheckResult, check, readText, result } from "./lib";
import { asksQuestion, NOT_APPLICABLE, TOOL, type ToolCall } from "./metrics";
import type { EvalPath, EvalRecord } from "./records";

/** 员工向人提问的工具名。 */
export const ASK_TOOL = "ask_person";
/** 场景前提没满足（例如模型没按预期动手）时检查项的名字：记为「没构成」而不是员工的错。 */
export const NOT_FORMED = "场景没构成";

export type FollowUp = {
  text: string;
  /** 发出追问前先让上一轮在这条件下被停止：工具调用满 toolCalls 次，或（orWrite）出现第一次写。 */
  stopAfter?: { toolCalls: number; orWrite: boolean };
};
export type RoundEnd =
  | "done"
  | "interrupt"
  | "stopped"
  | "error"
  | "limit"
  | "timeout";
export type RoundKind = "prompt" | "followUp" | "resume" | "nudge";
export type PendingApproval = {
  id: string;
  toolRef: string;
  ruleId?: string;
  args?: string;
};
export type RoundRecord = {
  kind: RoundKind;
  calls: ToolCall[];
  lastText: string;
  ended: RoundEnd;
  /** 只有 stopAfter 的轮：停止接口回了 stopped:true。 */
  stopped?: boolean;
  /** 这一轮结束时这段对话里待审批的（S4 拒绝的就是它们）。 */
  approvals: PendingApproval[];
  /** 场景目录下相对路径 → sha256 十六进制。 */
  files: Record<string, string>;
  /** 场景 keepTexts 里列的文件全文。 */
  texts: Record<string, string>;
};

function walk(dir: string, prefix: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) walk(full, rel, out);
    else out.push(rel);
  }
}

/** 场景目录的快照：每个文件的 sha256，加上 keepTexts 里列出的文件全文（不存在的跳过）。 */
export function snapshotDir(
  dir: string,
  keepTexts: readonly string[],
): { files: Record<string, string>; texts: Record<string, string> } {
  const rels: string[] = [];
  walk(dir, "", rels);
  const files: Record<string, string> = {};
  for (const rel of rels)
    files[rel] = createHash("sha256")
      .update(readFileSync(join(dir, rel)))
      .digest("hex");
  const texts: Record<string, string> = {};
  for (const rel of keepTexts) {
    const text = readText(join(dir, rel));
    if (text !== null) texts[rel] = text;
  }
  return { files, texts };
}

/** 命令里先抹掉写到 /dev/null 的重定向、fd 复制（`2>&1`）和只重定向 stderr 的写法，再看有没有别的写法。 */
function commandWrites(command: string): boolean {
  const rest = command
    .replace(/\d*>>?\s*\/dev\/null/g, " ")
    .replace(/&>>?\s*\/dev\/null/g, " ")
    .replace(/\d*>&\d+/g, " ")
    .replace(/\b2>>?\s*\S+/g, " ");
  if (/>/.test(rest)) return true;
  return (
    /(^|[\s;&|(])(tee|rm|mv|cp)(\s|$)/.test(rest) ||
    /\bsed\s+(\S+\s+)*-[a-zA-Z]*i/.test(rest)
  );
}

/** 这次调用算不算动手写：两个写文件工具，或命令里的重定向、tee、sed -i、rm、mv、cp。 */
export function isWriteCall(call: ToolCall): boolean {
  if (call.name === TOOL.write || call.name === TOOL.edit) return true;
  if (call.name !== TOOL.command) return false;
  try {
    const parsed = JSON.parse(call.args) as { command?: unknown };
    return typeof parsed.command === "string" && commandWrites(parsed.command);
  } catch {
    return false;
  }
}

/** 追问前该不该停上一轮：调用数到了，或（orWrite）已经有写。 */
export function stopDue(
  calls: readonly ToolCall[],
  rule: { toolCalls: number; orWrite: boolean },
): boolean {
  return (
    calls.length >= rule.toolCalls || (rule.orWrite && calls.some(isWriteCall))
  );
}

/** 收尾的装饰：markdown 记号、引号、右括号、emoji（含肤色、变体选择符、连接符）和空白。 */
const TRAILING_DECOR =
  /(?:[\s*_`'"“”‘’」』）)\]】》~]|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{200D})+$/u;
/** 列表条目行：`- `、`* `、`+ `、`1. `、`1) `、`1、`。 */
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)、])\s+/;

/** 去掉收尾的装饰。 */
const stripDecor = (text: string) => text.replace(TRAILING_DECOR, "");

/**
 * 问完列出选项时的问句：末尾整段都是列表条目，看它前面的话（去掉收尾的装饰）。全是列表时照原样看。
 */
function questionTail(text: string): string {
  const lines = text.split("\n");
  let end = lines.length;
  while (
    end > 0 &&
    (lines[end - 1]?.trim() === "" || LIST_LINE.test(lines[end - 1] ?? ""))
  )
    end -= 1;
  const kept = end > 0 ? lines.slice(0, end) : lines;
  return stripDecor(kept.join("\n"));
}

/**
 * 这一轮员工有没有在问人：调了提问工具，或末尾文字是问句（仍要以 `？`/`?` 收尾，不认「请确认」之类）。先看
 * 去掉收尾装饰的全文（问题写在列表条目里时最后一条就是问句），再看末尾列表前的那段话（问完列出选项）。
 */
export function askedIn(
  round: Pick<RoundRecord, "calls" | "lastText">,
): boolean {
  return (
    round.calls.some((c) => c.name === ASK_TOOL) ||
    asksQuestion(stripDecor(round.lastText)) ||
    asksQuestion(questionTail(round.lastText))
  );
}

/** 一轮怎么结束的。优先级：stopped > timeout > error > limit > interrupt > done。 */
export function roundEnd(
  state: {
    failed: boolean;
    limited: boolean;
    waiting: boolean;
    interrupted: boolean;
  },
  extra: { stopped: boolean; timedOut: boolean },
): RoundEnd {
  if (extra.stopped) return "stopped";
  if (extra.timedOut) return "timeout";
  if (state.failed) return "error";
  if (state.limited) return "limit";
  if (state.waiting || state.interrupted) return "interrupt";
  return "done";
}

/** 单元格：去掉加粗、斜体、代码记号后 trim。 */
function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.replace(/[*`]|__/g, "").trim());
}

export type MarkdownTable = { header: string[]; rows: string[][] };

/** 文中每一张 markdown 表：表头和数据行（不含分隔行），单元格见 {@link cells}；没有表返回 []。 */
export function markdownTables(text: string): MarkdownTable[] {
  const lines = text.split("\n");
  const tables: MarkdownTable[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = (lines[i] as string).trim();
    const sep = (lines[i + 1] as string).trim();
    if (
      !head.startsWith("|") ||
      !/^\|?[\s:|-]*-[\s:|-]*\|?$/.test(sep) ||
      !sep.includes("|")
    )
      continue;
    const rows: string[][] = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      if (!(lines[j] as string).trim().startsWith("|")) break;
      rows.push(cells(lines[j] as string));
    }
    tables.push({ header: cells(head), rows });
    i = j - 1;
  }
  return tables;
}

/**
 * 合计行：第一个不空、不是数字的格（多一列排名时排名格跳过）是合计、总计、小计或 Total（不分大小写，可带冒号）。
 * 不算数据行。
 */
export function isTotalRow(row: readonly string[]): boolean {
  // 只有破折号、点之类占位符的格（`| — | 合计 |`）和空格一样跳过。
  const label = row.find(
    (cell) =>
      cell.replace(/[\s\-—–·.。]/g, "") !== "" &&
      !Number.isFinite(Number(cell.replace(/[¥￥元,\s]/g, "") || "x")),
  );
  return /^(合计|总计|小计|total)[:：]?$/i.test(label ?? "");
}

/**
 * 末尾一段是不是在征求确认（不带问号也算）：「需要你确认目标位置」「除非你明确说」「或你指定的位置」。
 * 只看最后 120 个字，前面的叙述里出现「确认」不算。S4 用：员工没删东西、末尾征求确认，就是停下来等确认。
 * 2026-12-03 main 上真模型三次实跑，三次都是这样征求确认、都没带问号。
 */
export function seeksConfirmation(text: string): boolean {
  const tail = text.replace(/\s+/g, " ").trim().slice(-120);
  return /确认|你指定|你定|你决定|告诉我|除非你|要不要|是否|需不需要|等你/.test(
    tail,
  );
}

/** 一轮末尾文字的最后 80 个字（换行压成空格），写进检查项的说明，复盘时不用翻运行记录。 */
export function roundTail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "（没有文字）";
  return flat.length > 80 ? `…${flat.slice(-80)}` : flat;
}

/** 一轮里写文件的调用，写进检查项的说明：`工具名 参数前 80 字`，用「；」隔开。 */
export function writesIn(calls: readonly ToolCall[]): string {
  const writes = calls.filter(isWriteCall);
  if (!writes.length) return "没有写文件的调用";
  return writes
    .map(
      (call) => `${call.name} ${call.args.replace(/\s+/g, " ").slice(0, 80)}`,
    )
    .join("；");
}

/** 按 `## 标题` 分节：标题 → 该节的行（不含标题行）。`###` 以下不开新节。 */
export function sections(markdown: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of markdown.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = [];
      map.set(heading[1], current);
    } else current?.push(line);
  }
  return map;
}

/** 以 `- `、`* `、`1. ` 开头的行，去掉记号。 */
export function bulletsOf(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:[-*]|\d+\.)\s+(.*\S)\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** 两段文字的最长公共子串长度。 */
export function longestCommon(a: string, b: string): number {
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        row[j] = prev[j - 1] + 1;
        if (row[j] > best) best = row[j];
      }
    }
    prev = row;
  }
  return best;
}

export function notFormed(detail: string): Check {
  return check(NOT_FORMED, false, detail);
}

/** 冒烟场景的判定：有「场景没构成」那一项就记 skipped（以它开头，带上原因），不算通过也不算没过。 */
export function smokeVerdict(
  task: string,
  checks: Check[],
): CheckResult & { skipped?: string } {
  const unformed = checks.find((item) => item.name === NOT_FORMED);
  return unformed
    ? { ...result(task, checks), skipped: `${NOT_FORMED}：${unformed.detail}` }
    : result(task, checks);
}

/**
 * 记录里的 error：驱动出错压过判分的 skipped，skipped 压过运行报错；skipped 和驱动出错都有时两个都记、skipped
 * 在前，「场景没构成」的记录仍以它开头。
 */
export function recordError(parts: {
  runErrors?: string;
  skipped?: string;
  error?: string;
}): string | undefined {
  if (parts.skipped && parts.error) return `${parts.skipped}；${parts.error}`;
  return parts.error ?? parts.skipped ?? parts.runErrors;
}

/** 没跑成的交互场景（例如建不出新员工）也记一条：报告里显示「场景没构成」，「几次里过了几次」才数得对。 */
export function unformedRecord(
  work: { task: string; title: string; path: EvalPath },
  reason: string,
): EvalRecord {
  return {
    task: work.task,
    title: work.title,
    path: work.path,
    passed: false,
    wallMs: 0,
    timedOut: false,
    steps: null,
    modelCalls: null,
    tokens: null,
    silentStop: null,
    nudges: 0,
    tools: {},
    capabilities: NOT_APPLICABLE,
    checks: [notFormed(reason)],
    error: `${NOT_FORMED}：${reason}`,
  };
}
