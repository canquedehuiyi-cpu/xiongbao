import type { Prompt } from "./last-step";

/**
 * 收口（设计 docs/specs/2026-12-03-wrap-up-narrows-tools-design.md）。
 *
 * 一次有人看着的运行，用掉四分之三步数、交付物早在 {@link WRAP_UP_STEPS} 步以前写好、这一轮还没交付，
 * 之后每一步只留 {@link WRAP_UP_TOOLS}：能把已经发现的问题改掉再交付，开不了新的核对。验收 D 轮（2026-12-03）
 * 一次调研第 46 步就写好了报告，又核对了 80 多步才交，中间五次以上的提醒都没让它停下。
 */

/** 交付物写好多少步以后，到了四分之三就收口。 */
export const WRAP_UP_STEPS = 15;

/** 收口后还留着的工具：读文件、改文件、交付、更新计划、问人。跑命令、上网、浏览器、桌面操作都不在里面。 */
export const WRAP_UP_TOOLS: ReadonlySet<string> = new Set([
  "computer_read_file",
  "computer_grep",
  "computer_glob",
  "computer_list_files",
  "computer_edit_file",
  "computer_write_file",
  "deliver_task",
  "update_plan",
  "ask_person",
]);

/** 写文件的工具：它们的 `path` 是员工写下的文件。 */
const WRITING = new Set(["computer_write_file", "computer_edit_file"]);

/** 验收标准里一个文件也没点名时，算交付物的文档类文件。 */
const DOCUMENT = /\.(?:md|markdown|txt|rst|csv|tsv|html?)$/i;

/** 收口的那份：交付物是哪个文件、它第一次写下到这一步隔了几步。 */
export type WrapUp = { file: string; since: number };

function pathIn(input: unknown): string | undefined {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  const path =
    parsed && typeof parsed === "object"
      ? (parsed as { path?: unknown }).path
      : undefined;
  return typeof path === "string" && path.trim() ? path.trim() : undefined;
}

const baseName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;

/**
 * 这一轮（`before` 个模型回合之后）写下的文件，按第一次写下的先后，各带它是这一轮的第几步。
 */
function writtenFiles(
  prompt: Prompt,
  before: number,
): { file: string; step: number }[] {
  const files = new Map<string, number>();
  let turns = 0;
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    turns += 1;
    if (turns <= before || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || !WRITING.has(part.toolName)) continue;
      const file = pathIn(part.input);
      if (file && !files.has(file)) files.set(file, turns - before);
    }
  }
  return [...files].map(([file, step]) => ({ file, step }));
}

/**
 * 这一轮的交付物：写下的文件里，文件名出现在验收标准里的；标准一个也没点名时，最早写下的文档类文件。
 */
function deliverable(
  prompt: Prompt,
  before: number,
  criteria: string | undefined,
): { file: string; step: number } | undefined {
  const written = writtenFiles(prompt, before);
  const named = criteria
    ? written.find(({ file }) => criteria.includes(baseName(file)))
    : undefined;
  return named ?? written.find(({ file }) => DOCUMENT.test(file));
}

/**
 * 这一步该不该收口：`step` 是这一轮的第几步，`lastStep` 是这次运行的最后一步，`criteria` 是最近一次接下的
 * 验收标准，`delivered` 是这一轮交付过没有。步数上限太短（不到 15）的运行不收口，和检查点一样。
 */
export function wrapUpDue(
  prompt: Prompt,
  at: {
    before: number;
    step: number;
    lastStep: number;
    criteria?: string;
    delivered: boolean;
  },
): WrapUp | undefined {
  if (at.delivered || at.lastStep < 15) return undefined;
  if (at.step < Math.floor((at.lastStep * 3) / 4)) return undefined;
  const found = deliverable(prompt, at.before, at.criteria);
  if (!found) return undefined;
  const since = at.step - found.step;
  return since >= WRAP_UP_STEPS ? { file: found.file, since } : undefined;
}
