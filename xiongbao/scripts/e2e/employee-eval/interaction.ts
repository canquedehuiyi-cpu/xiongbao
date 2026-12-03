/**
 * 交互场景（多轮对话）的类型和纯函数：每一轮的记录、哪些调用算「动手写」、一轮怎么结束的，
 * 以及从员工产出的 markdown 里读表格、分节、列表条目的小工具。不碰网络，全部可单测。
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Check, check, readText } from "./lib";
import { asksQuestion, TOOL, type ToolCall } from "./metrics";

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

/** 这一轮员工有没有在问人：调了提问工具，或末尾文字是问句。 */
export function askedIn(
  round: Pick<RoundRecord, "calls" | "lastText">,
): boolean {
  return (
    round.calls.some((c) => c.name === ASK_TOOL) || asksQuestion(round.lastText)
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

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** 第一张 markdown 表的数据行（不含表头和分隔行），单元格已 trim；没有表返回 []。 */
export function markdownTable(text: string): string[][] {
  const lines = text.split("\n");
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = lines[i].trim();
    const sep = lines[i + 1].trim();
    if (
      !head.startsWith("|") ||
      !/^\|?[\s:|-]*-[\s:|-]*\|?$/.test(sep) ||
      !sep.includes("|")
    )
      continue;
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length; j++) {
      if (!lines[j].trim().startsWith("|")) break;
      rows.push(cells(lines[j]));
    }
    return rows;
  }
  return [];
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
