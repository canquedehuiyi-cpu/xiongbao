import {
  COMMAND_TOOL,
  repeatedCheckNotice,
  repeatedReadNotice,
} from "@xiongbao/shared/run-notices";
import {
  commandShape,
  normalizeReadPath,
  type ReadSlice,
  readSlice,
  readSliceFromShape,
  SMALL_READ_WINDOW_LINES,
  shapeCounted,
  shapeFingerprint,
} from "./command-shape";
import type { Prompt } from "./last-step";
import { FOLDED_PREFIX, shapeOfFoldedCommand } from "./turn-folding";

/**
 * 同一类成功的检查跑到第几次，下一次调用就提醒（2026-12-02 设计第 2 条）。
 *
 * 跑飞的运行在「渲染/检查 → 修 → 再检查」里打转，同一条检查命令跑 8 次以上；正常运行对照验收项，一轮全绿就交付。
 */
export const REPEATS_BEFORE_TOLD = 4;

/** 对同一个文件连续做小窗口只读切片达到第几次（期间未修改该文件），下一次调用提醒改用检索或更宽窗口（T-07）。 */
export const REPEATED_READS_BEFORE_TOLD = 5;

const READ_FILE_TOOLS = new Set(["computer_read_file", "host_read_file"]);
const EDIT_FILE_TOOLS = new Set([
  "computer_write_file",
  "computer_edit_file",
  "host_write_file",
  "host_edit_file",
]);

/**
 * 一个工具调用第一次被看到时记下的样子，按「回合:位置:工具调用 id」存在 `RunSteps.commands` 里。
 * `fingerprint` 用于重复检查提醒，`readTarget` / `editedTarget` 用于只读小窗口切片护栏；各自通过
 * `Object.hasOwn` 判定是否已缓存，互不遮蔽。
 *
 * 第一次看到时，它是最近一步的调用，折叠从不折最近几步，所以命令和结果都是原样的。之后折叠会把长命令改写成
 * `[已折叠：…]`，这时从提示里重新读就不准了，所以读记下的。
 */
export type SeenCommand = {
  fingerprint?: string;
  readTarget?: string;
  /** 这次切片读的是第几行到第几行（含）；从末尾倒着读、说不出行号的是 undefined。 */
  readStart?: number;
  readEnd?: number;
  editedTarget?: string;
  /** 不是切片读取的 shell 命令原文（折掉的是它留下的形状），不论退出码：它要是改了某个文件，那个文件的计数清零。 */
  shellText?: string;
};

type Message = Prompt[number];

/** 一个文件工具或 shell 调用对文件做了什么，见 {@link SeenCommand}。 */
type Access = Omit<SeenCommand, "fingerprint">;
type Part = Exclude<Message["content"], string>[number];

function parseToolInput(input: unknown): Record<string, unknown> | undefined {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  return parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/** 一个调用参数里的命令；读不出来答空串。 */
function commandIn(input: unknown): string {
  const command = parseToolInput(input)?.command;
  return typeof command === "string" ? command : "";
}

/** 从文件工具参数里取出规范化路径键（附带只读共享目录 root 前缀）。 */
function fileTargetIn(input: unknown):
  | {
      target: string;
      limit: number | undefined;
      offset: number | undefined;
    }
  | undefined {
  const parsed = parseToolInput(input);
  const rawPath = parsed?.path;
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  const normalized = normalizeReadPath("", rawPath);
  if (!normalized) return undefined;
  const rawRoot = parsed?.root;
  const root =
    typeof rawRoot === "string" && rawRoot.trim() ? rawRoot.trim() : "";
  const rawLimit = parsed?.limit;
  const limit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? rawLimit
      : undefined;
  const rawOffset = parsed?.offset;
  const offset =
    typeof rawOffset === "number" &&
    Number.isSafeInteger(rawOffset) &&
    rawOffset >= 1
      ? rawOffset
      : undefined;
  return {
    target: root ? `${root}:${normalized}` : normalized,
    limit,
    offset,
  };
}

/** 调用的命令形状：折掉的命令读它留下的形状，没留就是 undefined（数不上）。 */
function shapeOfCall(input: unknown): string | undefined {
  const command = commandIn(input);
  if (!command.trim()) return undefined;
  return command.startsWith(FOLDED_PREFIX)
    ? shapeOfFoldedCommand(command)
    : commandShape(command);
}

/** shell 命令是不是对单个文件的小窗口只读切片；未折叠时读原始命令以保留长路径。 */
function sliceOfShellCall(input: unknown): ReadSlice | undefined {
  const command = commandIn(input);
  if (!command.trim()) return undefined;
  if (command.startsWith(FOLDED_PREFIX)) {
    const shape = shapeOfFoldedCommand(command);
    return shape ? readSliceFromShape(shape) : undefined;
  }
  return readSlice(command);
}

/** 改它命令行上所有文件参数的命令（`sed -i`/`perl -i` 另看是否带就地改的开关）。 */
const EDITS_EVERY_ARG = new Set([
  "mv",
  "rm",
  "unlink",
  "truncate",
  "touch",
  "patch",
  "dos2unix",
  "tee",
  "shred",
]);
/** 只改最后一个参数（目标）的命令：从它复制出去不算改它。 */
const EDITS_LAST_ARG = new Set(["cp", "install", "rsync", "ln"]);
/** 交给脚本去做：看不出它改了哪个文件，提到了就当改了。 */
const SCRIPT_RUNNERS = new Set([
  "python",
  "python3",
  "node",
  "ruby",
  "bun",
  "deno",
  "perl",
]);
/** 重定向写入的目标（`> f`、`>> f`、`2> f`）；`>&2`、`/dev/null` 不算文件。 */
const REDIRECT_TARGET = /(?:^|[^<>&])\d?>>?\s*(?!&)(['"]?)([^\s'";|&<>]+)\1/g;

/** 一个命令行上的词，去掉成对的引号。 */
function wordsOf(segment: string): string[] {
  return (segment.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((word) =>
    /^(['"]).*\1$/.test(word) ? word.slice(1, -1) : word,
  );
}

/**
 * 这条 shell 命令是不是改了 `target`：看它往哪里写。重定向和 `tee` 的目标、`sed -i`/`perl -i`/`mv`/`rm` 等的
 * 文件参数、`cp` 的目标里出现这个文件才算；只是读它、把结果写到别处（`cat f > /tmp/x`、`cp f /tmp/x`）不算。
 * 交给脚本（`python3 fix.py f`）看不出写了哪里，提到了就算。
 */
function shellRewrites(command: string, target: string): boolean {
  const path = target.includes(":")
    ? target.slice(target.indexOf(":") + 1)
    : target;
  const names = (word: string) => {
    const normalized = normalizeReadPath("", word);
    return (
      normalized === path ||
      normalized.endsWith(`/${path}`) ||
      path.endsWith(`/${normalized}`)
    );
  };
  for (const segment of command.split(/\|\||&&|[|;&\n]/)) {
    for (const match of segment.matchAll(REDIRECT_TARGET)) {
      const written = match[2] ?? "";
      if (written !== "/dev/null" && names(written)) return true;
    }
    const words = wordsOf(segment.replace(REDIRECT_TARGET, " "));
    while (
      words.length > 0 &&
      (/^[A-Za-z_]\w*=/.test(words[0] ?? "") ||
        words[0] === "sudo" ||
        words[0] === "env")
    )
      words.shift();
    const name = (words[0] ?? "").split("/").at(-1) ?? "";
    const flags = words.slice(1).filter((word) => word.startsWith("-"));
    const args = words.slice(1).filter((word) => !word.startsWith("-"));
    const inPlace = flags.some(
      (flag) => /^-[A-Za-z]*i/.test(flag) || flag.startsWith("--in-place"),
    );
    if ((name === "sed" || name === "perl") && inPlace) {
      if (args.some(names)) return true;
    } else if (EDITS_EVERY_ARG.has(name)) {
      if (args.some(names)) return true;
    } else if (EDITS_LAST_ARG.has(name)) {
      const last = args.at(-1);
      if (last !== undefined && names(last)) return true;
    } else if (SCRIPT_RUNNERS.has(name)) {
      if (words.slice(1).some(names)) return true;
    }
  }
  return false;
}

/** 命令的结果是不是成功跑完：退出码 0，没有超时。折掉的结果读摘要里留下的 `exitCode=`。 */
function succeeded(output: unknown): boolean {
  if (output === null || typeof output !== "object") return false;
  const { type, value } = output as { type?: unknown; value?: unknown };
  if (typeof type === "string" && !["text", "json"].includes(type))
    return false;
  let result: unknown = value;
  if (typeof value === "string") {
    let text = value;
    // 存成带引号的字符串的结果，按工具原本返回的读。
    if (text.startsWith('"')) {
      try {
        const inner: unknown = JSON.parse(text);
        if (typeof inner === "string") text = inner;
      } catch {
        // 不是带引号的字符串，原样读。
      }
    }
    if (text.startsWith(FOLDED_PREFIX)) {
      const fields = shortFieldsOf(text);
      return /exitCode=0(?!\d)/.test(fields) && !/timedOut=true/.test(fields);
    }
    try {
      result = JSON.parse(text);
    } catch {
      return false;
    }
  }
  if (result === null || typeof result !== "object") return false;
  const { exitCode, timedOut, ok } = result as Record<string, unknown>;
  return exitCode === 0 && timedOut !== true && ok !== false;
}

/** 文件读写工具是否成功返回（无 `exitCode` 字段，只要不是错误输出且未标 `ok: false` 即算成功）。 */
function fileToolSucceeded(output: unknown): boolean {
  if (output === null || typeof output !== "object") return false;
  const { type, value } = output as { type?: unknown; value?: unknown };
  if (typeof type === "string" && !["text", "json"].includes(type)) {
    return false;
  }
  if (typeof value === "string") {
    let text = value;
    if (text.startsWith('"')) {
      try {
        const inner: unknown = JSON.parse(text);
        if (typeof inner === "string") text = inner;
      } catch {
        // 不是带引号的字符串，原样读。
      }
    }
    if (text.startsWith(FOLDED_PREFIX)) {
      return !/\bok=false\b/.test(shortFieldsOf(text));
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        return (parsed as Record<string, unknown>).ok !== false;
      }
    } catch {
      return true;
    }
    return true;
  }
  if (value && typeof value === "object") {
    return (value as Record<string, unknown>).ok !== false;
  }
  return false;
}

/**
 * 折掉的结果摘要（`foldedSummary`）里的短字段：`exitCode=0，…` 那一段，在第一个「；」之前，也在最长字段的
 * `stdout：…` 之前（没有短字段时摘要里没有「；」）。输出的头尾里写着 `exitCode=0` 不算数。
 */
function shortFieldsOf(summary: string): string {
  return (summary.split("；")[0] ?? "").split(/[A-Za-z_]\w*：/)[0] ?? "";
}

/** 按模型回合索引紧随其后的工具结果，避免提供方每回合重置 `call_0` 时串线。 */
function indexOutputsByTurn(
  prompt: Prompt,
): Map<Message, Map<string, unknown>> {
  const outputsOf = new Map<Message, Map<string, unknown>>();
  let outputs: Map<string, unknown> | undefined;
  for (const message of prompt) {
    if (message.role === "assistant") {
      outputs = new Map();
      outputsOf.set(message, outputs);
    } else if (
      message.role === "tool" &&
      outputs &&
      Array.isArray(message.content)
    ) {
      for (const part of message.content as Part[]) {
        if (part.type === "tool-result") {
          outputs.set(part.toolCallId, part.output);
        }
      }
    }
  }
  return outputsOf;
}

/**
 * 这一步要不要提醒「同一类成功的检查跑了 n 次」，要就答那句提醒。
 *
 * 只数这一轮的调用（`before` 个模型回合之后的），只数 `computer_run_command`：退出码 0、不是只读只列只写的
 * （`countedCommand`），按指纹（`commandFingerprint`）分类。某一类在第 k 个回合里跑到第
 * {@link REPEATS_BEFORE_TOLD} 次（或更多）时，第 k + 1 步提醒一次；那一步在步数一半（`floor(lastStep / 2)`）
 * 之前就不提醒，等它下一次再跑；每一类每轮只提醒一次；最后一步从不提醒。
 *
 * 只由提示和每个调用的第一印象（`seen`）决定，所以同一步重试得到同一句，别的步不会再来：一轮被服务器切成几次运行，
 * 每次都从提示重新数，结果一样。
 */
export function repeatedCheck(
  prompt: Prompt,
  {
    before,
    step,
    lastStep,
    seen,
  }: {
    /** 这一轮之前已有的模型回合数。 */
    before: number;
    step: number;
    lastStep: number;
    seen: Map<string, SeenCommand>;
  },
): string | undefined {
  if (step >= lastStep) return undefined;
  const half = Math.floor(lastStep / 2);
  const outputsOf = indexOutputsByTurn(prompt);

  /** 第 `turn` 个模型回合里第 `index` 个部分（一个 shell 调用）的指纹；记下的按回合、位置和 id 认。 */
  const fingerprintOf = (
    turn: number,
    index: number,
    call: { toolCallId: string; input: unknown },
    outputs: Map<string, unknown> | undefined,
  ) => {
    const key = `${turn}:${index}:${call.toolCallId}`;
    const known = seen.get(key);
    if (known && Object.hasOwn(known, "fingerprint")) return known.fingerprint;
    // 还没有结果（还没跑完）：先不记，等看到结果。
    if (!outputs?.has(call.toolCallId)) return undefined;
    const shape = shapeOfCall(call.input);
    const fingerprint =
      shape !== undefined &&
      succeeded(outputs.get(call.toolCallId)) &&
      shapeCounted(shape)
        ? shapeFingerprint(shape)
        : undefined;
    seen.set(key, { ...known, fingerprint });
    return fingerprint;
  };

  const counts = new Map<string, number>();
  const told = new Set<string>();
  let turns = 0;
  let due = 0;
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    turns += 1;
    if (turns <= before || !Array.isArray(message.content)) continue;
    const ran = new Set<string>();
    for (const [index, part] of (message.content as Part[]).entries()) {
      if (part.type !== "tool-call" || part.toolName !== COMMAND_TOOL) continue;
      const fingerprint = fingerprintOf(
        turns,
        index,
        part,
        outputsOf.get(message),
      );
      if (fingerprint === undefined) continue;
      counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
      ran.add(fingerprint);
    }
    // 这个回合的结果第一次出现在哪一步的提示里。
    const at = turns - before + 1;
    if (at < half || at >= lastStep) continue;
    for (const fingerprint of ran) {
      const times = counts.get(fingerprint) ?? 0;
      if (times < REPEATS_BEFORE_TOLD || told.has(fingerprint)) continue;
      told.add(fingerprint);
      if (at === step) due = Math.max(due, times);
    }
  }
  return due > 0 ? repeatedCheckNotice(due) : undefined;
}

/**
 * 这一步要不要提醒「对同一个文件反复做了多次小窗口只读切片」（T-07）。
 *
 * 覆盖 `computer_run_command`（`sed -n`、`awk` 行号区间、`head`、`tail -n +K` 等收窄到不超过
 * {@link SMALL_READ_WINDOW_LINES} 行的单文件读取）以及带 `limit <= SMALL_READ_WINDOW_LINES` 的
 * `computer_read_file` / `host_read_file`。只数「接着读同一处」的：新读的一段和这个文件已读过的某段重叠或紧挨着
 * （一页页往下翻、同一段反复看）。跳到别处读（先 grep 定位再到几处各看一眼）不加数；从末尾倒着看
 * （`tail -n 20 build.log` 看进度）不算。期间用写/改文件工具成功改过它、或 shell 命令里有写到这个文件的操作
 * （重定向、`tee`、`sed -i` 等，见 `shellRewrites`；不看整条命令的退出码），计数清零；只读它、写到别处不算。
 * 一旦达到 {@link REPEATED_READS_BEFORE_TOLD} 次，即在紧接着的下一步提醒一次（无需等到总步数一半），
 * 每个文件每轮最多提醒一次，最后一步从不提醒。
 */
export function repeatedRead(
  prompt: Prompt,
  {
    before,
    step,
    lastStep,
    seen,
  }: {
    before: number;
    step: number;
    lastStep: number;
    seen: Map<string, SeenCommand>;
  },
): string | undefined {
  if (step >= lastStep) return undefined;
  const outputsOf = indexOutputsByTurn(prompt);

  const accessOf = (
    turn: number,
    index: number,
    call: { toolCallId: string; toolName: string; input: unknown },
    outputs: Map<string, unknown> | undefined,
  ): Access => {
    const key = `${turn}:${index}:${call.toolCallId}`;
    const known = seen.get(key);
    if (known && Object.hasOwn(known, "readTarget")) {
      return {
        readTarget: known.readTarget,
        readStart: known.readStart,
        readEnd: known.readEnd,
        editedTarget: known.editedTarget,
        shellText: known.shellText,
      };
    }
    if (!outputs?.has(call.toolCallId)) return {};
    const output = outputs.get(call.toolCallId);
    const access: Access = {};
    if (call.toolName === COMMAND_TOOL) {
      const slice = sliceOfShellCall(call.input);
      if (slice) {
        if (succeeded(output)) {
          access.readTarget = slice.target;
          access.readStart = slice.start;
          access.readEnd = slice.end;
        }
      } else {
        // 写没写到文件和整条命令最后的退出码无关（`sed -i … && grep 旧串` 替换成功时 grep 退出码是 1），
        // 所以不看退出码；误清零只是少一次软提醒。折掉的命令读它留下的形状，和读取切片一样。
        const command = commandIn(call.input);
        const text = command.startsWith(FOLDED_PREFIX)
          ? shapeOfFoldedCommand(command)
          : command;
        if (text?.trim()) access.shellText = text;
      }
    } else if (READ_FILE_TOOLS.has(call.toolName)) {
      if (fileToolSucceeded(output)) {
        const parsed = fileTargetIn(call.input);
        if (
          parsed &&
          parsed.limit !== undefined &&
          parsed.limit >= 1 &&
          parsed.limit <= SMALL_READ_WINDOW_LINES
        ) {
          access.readTarget = parsed.target;
          access.readStart = parsed.offset ?? 1;
          access.readEnd = access.readStart + parsed.limit - 1;
        }
      }
    } else if (EDIT_FILE_TOOLS.has(call.toolName)) {
      if (fileToolSucceeded(output)) {
        access.editedTarget = fileTargetIn(call.input)?.target;
      }
    }
    seen.set(key, { ...known, readTarget: undefined, ...access });
    return access;
  };

  const counts = new Map<string, number>();
  /** 每个文件这一轮读过的行段；新读的一段和其中某段重叠或紧挨着，才算接着读同一处。 */
  const ranges = new Map<string, [number, number][]>();
  const forget = (target: string) => {
    counts.delete(target);
    ranges.delete(target);
  };
  const told = new Set<string>();
  let turns = 0;
  let due: { target: string; times: number } | undefined;
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    turns += 1;
    if (turns <= before || !Array.isArray(message.content)) continue;
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    const outputs = outputsOf.get(message);
    for (const [index, part] of (message.content as Part[]).entries()) {
      if (part.type !== "tool-call") continue;
      if (
        part.toolName !== COMMAND_TOOL &&
        !READ_FILE_TOOLS.has(part.toolName) &&
        !EDIT_FILE_TOOLS.has(part.toolName)
      ) {
        continue;
      }
      const { readTarget, readStart, readEnd, editedTarget, shellText } =
        accessOf(turns, index, part, outputs);
      if (editedTarget !== undefined) {
        forget(editedTarget);
        continue;
      }
      if (shellText !== undefined) {
        for (const target of [...counts.keys()])
          if (shellRewrites(shellText, target)) forget(target);
        continue;
      }
      // 从末尾倒着看（`tail -n 20 build.log`）是看进度，不是一段段翻。
      if (
        readTarget === undefined ||
        readStart === undefined ||
        readEnd === undefined
      )
        continue;
      const read = ranges.get(readTarget) ?? [];
      const continues = read.some(
        ([start, end]) => readStart <= end + 1 && readEnd >= start - 1,
      );
      read.push([readStart, readEnd]);
      ranges.set(readTarget, read);
      // 跳到另一处去读（先 grep 定位、再到几个地方各看一眼）不算接着翻。
      if (!continues && counts.has(readTarget)) continue;
      counts.set(readTarget, (counts.get(readTarget) ?? 0) + 1);
      if (!touchedSet.has(readTarget)) {
        touchedSet.add(readTarget);
        touched.push(readTarget);
      }
    }
    const at = turns - before + 1;
    if (at >= lastStep) continue;
    // 一步只发一条提醒：只有被选中的文件算提醒过，同一步到上限的其他文件下次再读还会提醒。
    let pick: { target: string; times: number } | undefined;
    for (const target of touched) {
      const times = counts.get(target) ?? 0;
      if (times < REPEATED_READS_BEFORE_TOLD || told.has(target)) continue;
      if (!pick || times > pick.times) pick = { target, times };
    }
    if (!pick) continue;
    told.add(pick.target);
    if (at === step) due = pick;
  }
  return due ? repeatedReadNotice(due.target, due.times) : undefined;
}
