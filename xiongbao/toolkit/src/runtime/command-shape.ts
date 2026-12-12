/**
 * 一条 shell 命令「是哪一类检查」：重复检查提醒（`repeated-checks.ts`）按它数次数，折叠（`turn-folding.ts`）
 * 把它留在折叠后的命令里，好让折掉的命令照样数得上。
 *
 * 跑飞的运行（2026-12-02 验收）每轮写一个新探针：`build && soffice ... && python3 - <<'EOF' <新脚本> EOF`。
 * 脚本每次都不同，命令的「形状」每次都一样；所以去掉 heredoc 正文和 `-c`/`-e` 的脚本串，再把数字、临时路径、
 * 随机 id 换成占位符，剩下的就是指纹。
 */

/** 命令的形状最多留这么多字：折叠后的命令里也只留这么多。 */
export const SHAPE_MAX_CHARS = 200;

/** `python3 -c '…'`、`node -e "…"`、`bun -e '…'` 的脚本串。 */
const INLINE_CODE =
  /\b(python3?|node|bun)(\s+)(-c|-e)\s+('[^']*'|"(?:[^"\\]|\\[\s\S])*")/g;

/** heredoc 的开头：`<<WORD`、`<<'WORD'`、`<<"WORD"`、`<<-WORD`；不是 `<<<`（here-string）。 */
const HEREDOC_MARKER = /(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g;

/** 去掉 heredoc 的正文和结束行，开头的标记留着。没有结束行的，正文一直算到命令末尾（和 shell 一样）。 */
function withoutHeredocBodies(command: string): string[] {
  const kept: string[] = [];
  const open: string[] = [];
  for (const line of command.split("\n")) {
    if (open.length > 0) {
      if (line.trim() === open[0]) open.shift();
      continue;
    }
    kept.push(line);
    for (const found of line.matchAll(HEREDOC_MARKER))
      open.push(found[3] ?? "");
  }
  return kept;
}

/** 一行以这些结尾时，下一行接着这条命令（续行、管道、`&&`、块的开头），否则是新的一条。 */
const CONTINUES = /(\\|&&|\|\||\||\(|\{|\bthen|\bdo|\belse)$/;

/**
 * 命令的形状：去掉 heredoc 正文、把 `-c`/`-e` 的脚本串换成 `<code>`，各行接成一行（另起一行的命令用 `; ` 隔开），
 * 空白压成一个，截到 {@link SHAPE_MAX_CHARS} 字。读得懂，确定性的：同一条命令永远是同一个形状。
 *
 * 线性的，接够了就停；同一条命令只算一次（{@link SHAPES_KEPT} 条的缓存）：折叠每一步都为每条长命令要一次形状。
 */
export function commandShape(command: string): string {
  const known = shapes.get(command);
  if (known !== undefined) {
    // 最近用过的放到最后，最久没用的先被挤掉。
    shapes.delete(command);
    shapes.set(command, known);
    return known;
  }
  const shape = shapeOf(command);
  shapes.set(command, shape);
  if (shapes.size > SHAPES_KEPT) {
    const oldest = shapes.keys().next().value;
    if (oldest !== undefined) shapes.delete(oldest);
  }
  return shape;
}

/** 缓存多少条命令的形状。 */
const SHAPES_KEPT = 256;
const shapes = new Map<string, string>();

function shapeOf(command: string): string {
  const lines = withoutHeredocBodies(
    command.replace(INLINE_CODE, "$1$2$3 <code>"),
  );
  let joined = "";
  let previous = "";
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (!joined) joined = line;
    // 只看上一行的结尾，不看接起来的整段：整段每行都看一遍是平方级的。
    else if (CONTINUES.test(previous))
      joined = `${joined.replace(/\\$/, "")} ${line}`;
    else joined = `${joined}; ${line}`;
    previous = line;
    // 接够了：压空白只会让它变短，多留一截余量再截。
    if (joined.length > SHAPE_MAX_CHARS * 2) break;
  }
  return joined.replace(/\s+/g, " ").trim().slice(0, SHAPE_MAX_CHARS);
}

/** 临时目录下的路径（`/tmp/…`、`/var/tmp/…`、macOS 的 `/var/folders/…`、`$TMPDIR/…`）。 */
const TEMP_PATH =
  /(?<![\w.~/-])(?:\/private)?(?:\/tmp|\/var\/tmp|\/var\/folders|\$\{?TMPDIR\}?)(?:\/[^\s'"`;|&<>()]*)?/g;

/** 随机生成的 id：8 个字符以上、字母数字混着的一段。 */
const RANDOM_ID =
  /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{8,}(?![A-Za-z0-9])/g;

/** 一个命令形状（{@link commandShape}）的指纹：临时路径换成 `<tmp>`，随机 id 换成 `<id>`，数字换成 `#`。 */
export function shapeFingerprint(shape: string): string {
  return shape
    .replace(TEMP_PATH, "<tmp>")
    .replace(RANDOM_ID, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/** 一条命令的指纹：同一类检查（只是探针脚本、数字、临时路径不同）得到同一个。 */
export function commandFingerprint(command: string): string {
  return shapeFingerprint(commandShape(command));
}

/** 只读、只列的命令：翻页、看文件、搜索、看数据和差异。不算检查。 */
const READING = new Set([
  "jq",
  "diff",
  "file",
  "stat",
  "du",
  "xxd",
  "od",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "wc",
  "ls",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "find",
  "tree",
  "nl",
  "sort",
  "uniq",
  "cut",
]);

/** 只读的 git 子命令。 */
const GIT_READING = new Set(["status", "diff", "log", "show"]);

/** 取网页、下载：那是查资料，不是检查。带它们的命令整条不算。 */
const FETCHING = new Set(["curl", "wget"]);

/** git 的子命令，跳过前面的全局选项（`-C dir`、`-c k=v`、`--no-pager`）。 */
function gitSubcommand(words: readonly string[]): string {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === "-C" || word === "-c") index += 1;
    else if (!word.startsWith("-")) return word;
  }
  return "";
}

/** 不做事的：换目录、打印一行、建目录。 */
const NEUTRAL = new Set([
  "cd",
  "pushd",
  "popd",
  "echo",
  "printf",
  "pwd",
  "true",
  "mkdir",
  "export",
  ":",
]);

type PipelineSplit = {
  pipelines: string[][];
  hasConditionalOr: boolean;
  unclosedQuote: boolean;
};

/**
 * 按 `;`、`&&`、`||` 切成管道序列，每条管道再按 `|` 切成段，引号里的不切（`grep -E 'a|b'`）。
 * 单次线性扫描；遇到未闭合引号时标记 `unclosedQuote`，避免把截断的命令猜成某个文件路径。
 */
function splitPipelines(shape: string): PipelineSplit {
  const pipelines: string[][] = [];
  let pipeline: string[] = [];
  let current = "";
  let quote: string | undefined;
  let hasConditionalOr = false;
  const flushSegment = () => {
    const trimmed = current.trim();
    if (trimmed) pipeline.push(trimmed);
    current = "";
  };
  const flushPipeline = () => {
    flushSegment();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };
  for (let index = 0; index < shape.length; index += 1) {
    const char = shape[index] ?? "";
    if (quote) {
      if (char === "\\" && quote === '"') {
        current += char + (shape[index + 1] ?? "");
        index += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "\\" && index + 1 < shape.length) {
      current += char + (shape[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";") {
      flushPipeline();
      continue;
    }
    if (char === "&" && shape[index + 1] === "&") {
      flushPipeline();
      index += 1;
      continue;
    }
    if (char === "|") {
      if (shape[index + 1] === "|") {
        hasConditionalOr = true;
        flushPipeline();
        index += 1;
      } else {
        flushSegment();
      }
      continue;
    }
    current += char;
  }
  flushPipeline();
  return { pipelines, hasConditionalOr, unclosedQuote: quote !== undefined };
}

/** 按 `&&`、`||`、`;`、`|` 切开，引号里的不切（`grep -E 'a|b'`）。 */
function segmentsOf(shape: string): string[] {
  return splitPipelines(shape).pipelines.flat();
}

/** 一段命令做的是什么：读、写（`cat >`、`cat >>`、`tee`）、不做事，还是别的（可能是检查）。 */
function segmentKind(
  segment: string,
): "read" | "write" | "neutral" | "fetch" | "other" {
  const words = segment.replace(/^[({]\s*/, "").split(/\s+/);
  while (words.length > 1 && /^[A-Za-z_]\w*=/.test(words[0] ?? ""))
    words.shift();
  const name = (words[0] ?? "").split("/").at(-1) ?? "";
  if (FETCHING.has(name)) return "fetch";
  if (name === "tee") return "write";
  if (name === "awk")
    return /\s-i\s*inplace\b/.test(segment) ? "write" : "read";
  if (name === "git")
    return GIT_READING.has(gitSubcommand(words)) ? "read" : "other";
  if (name === "cat" && /(^|[^0-9&])>/.test(segment)) return "write";
  if (READING.has(name)) return "read";
  if (name === "sed" && words.includes("-n") && !/\s-i\b/.test(segment))
    return "read";
  if (NEUTRAL.has(name)) return "neutral";
  return "other";
}

/**
 * 这条命令算不算一次检查：切开以后，只要有一段不是读、写或不做事的，就算。只翻页（`sed -n '1,200p' f`）、
 * 看文件（`cd x && cat f`）、搜索（`grep … | head`）、写文件（`cat > ch1.md <<EOF`）都不算。
 */
export function countedCommand(command: string): boolean {
  return shapeCounted(commandShape(command));
}

/** {@link countedCommand}，对已经算好的形状。 */
export function shapeCounted(shape: string): boolean {
  const kinds = segmentsOf(shape).map(segmentKind);
  return !kinds.includes("fetch") && kinds.includes("other");
}

/** 单次读取不超过这么多行时，视为小窗口切片（常规 200 行顺序翻页不触发护栏）。 */
export const SMALL_READ_WINDOW_LINES = 120;

/** 超过此长度的 shell 命令不按单文件小窗口切片解析，保持解析 O(1) 上界。 */
const MAX_SLICE_COMMAND_CHARS = 4096;

type ShellToken = { value: string; quoted: boolean; hasGlobOrSub: boolean };

const HARMLESS_STDERR_REDIRECTS = new Set(["2>/dev/null", "2>&1"]);

/** 单次线性拆分一段 shell 词元；含未闭合引号或不支持的重定向/命令替换时返回 undefined。 */
function tokenizeSimpleSegment(segment: string): ShellToken[] | undefined {
  const tokens: ShellToken[] = [];
  let value = "";
  let inToken = false;
  let quoted = false;
  let hasGlobOrSub = false;
  let quote: "'" | '"' | undefined;

  const push = (): boolean => {
    if (!inToken) return true;
    if (!quoted && HARMLESS_STDERR_REDIRECTS.has(value)) {
      value = "";
      inToken = false;
      quoted = false;
      hasGlobOrSub = false;
      return true;
    }
    if (
      !quoted &&
      (value.includes(">") || value.includes("<") || value.includes("&"))
    ) {
      return false;
    }
    tokens.push({ value, quoted, hasGlobOrSub });
    value = "";
    inToken = false;
    quoted = false;
    hasGlobOrSub = false;
    return true;
  };

  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index] ?? "";
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
      } else {
        value += char;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined;
      } else if (char === "\\" && index + 1 < segment.length) {
        const next = segment[index + 1] ?? "";
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          value += next;
        } else {
          value += `\\${next}`;
        }
        index += 1;
      } else {
        if (
          char === "`" ||
          (char === "$" &&
            (segment[index + 1] === "(" || segment[index + 1] === "{"))
        ) {
          hasGlobOrSub = true;
        }
        value += char;
      }
      continue;
    }
    if (/\s/.test(char)) {
      if (!push()) return undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inToken = true;
      quoted = true;
      continue;
    }
    if (
      char === "`" ||
      char === "(" ||
      char === ")" ||
      char === "{" ||
      char === "}"
    ) {
      return undefined;
    }
    if (char === "\\" && index + 1 < segment.length) {
      const next = segment[index + 1] ?? "";
      inToken = true;
      value += next;
      index += 1;
      continue;
    }
    if (char === "*" || char === "?" || char === "[" || char === "$") {
      hasGlobOrSub = true;
    }
    inToken = true;
    value += char;
  }
  if (quote !== undefined || !push()) return undefined;
  return tokens;
}

/** 规范化被读取的文件路径，使 `cd dir && sed ... f`、`./dir/f` 与 `computer_read_file("dir/f")` 归到同一个键。 */
export function normalizeReadPath(cwd: string, rawPath: string): string {
  const cleaned = rawPath.replaceAll("\\", "/").trim();
  if (!cleaned) return "";
  const anchored =
    cleaned.startsWith("/") ||
    cleaned.startsWith("~/") ||
    cleaned === "~" ||
    /^[A-Za-z]:\//.test(cleaned);
  const combined =
    anchored || !cwd ? cleaned : `${cwd.replaceAll("\\", "/")}/${cleaned}`;
  const isAbs = combined.startsWith("/");
  const driveMatch = /^[A-Za-z]:/.exec(combined);
  const prefix = isAbs ? "/" : driveMatch ? `${driveMatch[0]}/` : "";
  const rest = prefix ? combined.slice(prefix.length) : combined;
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!prefix) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  const normalized = `${prefix}${parts.join("/")}`;
  return normalized || prefix || ".";
}

function isConcreteFile(token: ShellToken | undefined): token is ShellToken {
  if (!token) return false;
  if (!token.value || token.value === "-" || token.value === "/dev/stdin") {
    return false;
  }
  return !token.hasGlobOrSub;
}

/**
 * 一段读取在它的输入里留下哪几行：`lines` 行（undefined 是读到尾）；`dropLeading` 跳过开头几行再往后全要；
 * `start` 是这段窗口在输入里的第一行（从 1 起，没写就是第 1 行）；`fromEnd` 是从输入末尾往回数（`tail -n N`）。
 */
type LineWindow = {
  lines: number | undefined;
  dropLeading?: number;
  start?: number;
  fromEnd?: boolean;
};

function parsePositiveInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseHeadTailStage(
  kind: "head" | "tail",
  args: readonly ShellToken[],
  expectFile: boolean,
): { file?: string; window: LineWindow } | undefined {
  let rawCount: string | undefined;
  const files: ShellToken[] = [];
  let endOfFlags = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as ShellToken;
    const text = token.value;
    if (!endOfFlags && !token.quoted && text === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !token.quoted && text.startsWith("-") && text !== "-") {
      if (
        text === "-q" ||
        text === "--quiet" ||
        text === "--silent" ||
        text === "-v" ||
        text === "--verbose"
      ) {
        continue;
      }
      if (text === "-n" || text === "--lines") {
        const next = args[index + 1];
        if (!next) return undefined;
        rawCount = next.value;
        index += 1;
        continue;
      }
      if (text.startsWith("-n")) {
        rawCount = text.slice(2);
        continue;
      }
      if (text.startsWith("--lines=")) {
        rawCount = text.slice("--lines=".length);
        continue;
      }
      if (kind === "head" && /^-\d+$/.test(text)) {
        rawCount = text.slice(1);
        continue;
      }
      if (kind === "tail" && /^-[+]?\d+$/.test(text)) {
        rawCount = text.slice(1);
        continue;
      }
      return undefined;
    }
    files.push(token);
  }
  if (expectFile) {
    if (files.length !== 1 || !isConcreteFile(files[0])) return undefined;
  } else if (files.length !== 0) {
    return undefined;
  }
  let window: LineWindow;
  if (rawCount === undefined) {
    window = kind === "tail" ? { lines: 10, fromEnd: true } : { lines: 10 };
  } else if (kind === "tail" && rawCount.startsWith("+")) {
    const start = parsePositiveInt(rawCount.slice(1));
    if (start === undefined) return undefined;
    window = { lines: undefined, dropLeading: start - 1 };
  } else {
    const normalized = rawCount.startsWith("+") ? rawCount.slice(1) : rawCount;
    const lines = parsePositiveInt(normalized);
    if (lines === undefined) return undefined;
    window = kind === "tail" ? { lines, fromEnd: true } : { lines };
  }
  return expectFile ? { file: files[0]?.value, window } : { window };
}

const SED_SLICE_RE =
  /^(\d+)\s*(?:,\s*(\+?)\s*(\d+|\$)\s*)?p(?:\s*;\s*(?:\d+\s*)?q)?$/;

function sedWindowLines(script: string): LineWindow | undefined {
  const trimmed = script.trim().replace(/;$/, "").trim();
  const match = SED_SLICE_RE.exec(trimmed);
  if (!match) return undefined;
  const start = parsePositiveInt(match[1] ?? "");
  if (start === undefined) return undefined;
  const plus = match[2];
  const endRaw = match[3];
  if (endRaw === undefined) return { lines: 1, start };
  if (endRaw === "$") {
    if (plus) return undefined;
    return { lines: undefined, dropLeading: start - 1 };
  }
  const second = Number(endRaw);
  if (!Number.isSafeInteger(second)) return undefined;
  if (plus === "+") {
    return second >= 0 ? { lines: second + 1, start } : undefined;
  }
  return second >= start ? { lines: second - start + 1, start } : undefined;
}

function parseSedStage(
  args: readonly ShellToken[],
  expectFile: boolean,
): { file?: string; window: LineWindow } | undefined {
  let quiet = false;
  const scripts: string[] = [];
  const positionals: ShellToken[] = [];
  let endOfFlags = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as ShellToken;
    const text = token.value;
    if (!endOfFlags && !token.quoted && text === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !token.quoted && text.startsWith("-") && text !== "-") {
      if (text === "--quiet" || text === "--silent") {
        quiet = true;
        continue;
      }
      if (text === "--regexp-extended" || text === "--posix") {
        continue;
      }
      if (text.startsWith("--expression=")) {
        scripts.push(text.slice("--expression=".length));
        continue;
      }
      if (text === "--expression") {
        const next = args[index + 1];
        if (!next) return undefined;
        scripts.push(next.value);
        index += 1;
        continue;
      }
      if (text.startsWith("--")) return undefined;
      for (let pos = 1; pos < text.length; pos += 1) {
        const flag = text[pos];
        if (flag === "n") quiet = true;
        else if (flag === "E" || flag === "r") continue;
        else if (flag === "e") {
          const inline = text.slice(pos + 1);
          if (inline) {
            scripts.push(inline);
          } else {
            const next = args[index + 1];
            if (!next) return undefined;
            scripts.push(next.value);
            index += 1;
          }
          break;
        } else {
          return undefined;
        }
      }
      continue;
    }
    positionals.push(token);
  }
  if (!quiet) return undefined;
  let script: string | undefined;
  if (scripts.length === 1) {
    script = scripts[0];
  } else if (scripts.length === 0) {
    const first = positionals.shift();
    if (!first) return undefined;
    script = first.value;
  } else {
    return undefined;
  }
  if (expectFile) {
    if (positionals.length !== 1 || !isConcreteFile(positionals[0])) {
      return undefined;
    }
  } else if (positionals.length !== 0) {
    return undefined;
  }
  const window = sedWindowLines(script ?? "");
  if (!window) return undefined;
  return expectFile ? { file: positionals[0]?.value, window } : { window };
}

type Bound = { min?: number; max?: number };

function parseNrAtom(atom: string): Bound | undefined {
  const left = /^NR\s*(>=|<=|==|>|<)\s*(\d+)$/.exec(atom);
  if (left) {
    const op = left[1];
    const value = Number(left[2]);
    if (!Number.isSafeInteger(value)) return undefined;
    if (op === "==") return { min: value, max: value };
    if (op === ">=") return { min: value };
    if (op === ">") return { min: value + 1 };
    if (op === "<=") return { max: value };
    return { max: value - 1 };
  }
  const right = /^(\d+)\s*(>=|<=|==|>|<)\s*NR$/.exec(atom);
  if (right) {
    const value = Number(right[1]);
    const op = right[2];
    if (!Number.isSafeInteger(value)) return undefined;
    if (op === "==") return { min: value, max: value };
    if (op === "<=") return { min: value };
    if (op === "<") return { min: value + 1 };
    if (op === ">=") return { max: value };
    return { max: value - 1 };
  }
  return undefined;
}

const AWK_PRINT_ACTION_RE =
  /^\{\s*print(?:\s+(?:\$0|NR(?:\s*(?:,|(?:"[^"]*"|'[^']*'))\s*\$0)?))?\s*;?\s*\}$/;

function awkWindowLines(program: string): LineWindow | undefined {
  let condition = program.trim();
  const brace = condition.indexOf("{");
  if (brace !== -1) {
    const action = condition.slice(brace).trim();
    if (!AWK_PRINT_ACTION_RE.test(action)) return undefined;
    condition = condition.slice(0, brace).trim();
  }
  while (condition.startsWith("(") && condition.endsWith(")")) {
    condition = condition.slice(1, -1).trim();
  }
  if (!condition) return undefined;
  const separator = condition.includes("&&")
    ? "&&"
    : condition.includes(",")
      ? ","
      : undefined;
  const atoms = separator
    ? condition.split(separator).map((part) => part.trim())
    : [condition];
  if (atoms.length > 2 || atoms.some((atom) => !atom)) return undefined;
  let min = 1;
  let max: number | undefined;
  for (const atom of atoms) {
    const bound = parseNrAtom(atom);
    if (!bound) return undefined;
    if (bound.min !== undefined) min = Math.max(min, bound.min);
    if (bound.max !== undefined) {
      max = max === undefined ? bound.max : Math.min(max, bound.max);
    }
  }
  if (max === undefined) return { lines: undefined, dropLeading: min - 1 };
  return max >= min ? { lines: max - min + 1, start: min } : undefined;
}

function parseAwkStage(
  args: readonly ShellToken[],
  expectFile: boolean,
): { file?: string; window: LineWindow } | undefined {
  const positionals: ShellToken[] = [];
  let endOfFlags = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as ShellToken;
    const text = token.value;
    if (!endOfFlags && !token.quoted && text === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !token.quoted && text.startsWith("-") && text !== "-") {
      if (text === "-F" || text === "-v") {
        if (!args[index + 1]) return undefined;
        index += 1;
        continue;
      }
      if (text.startsWith("-F") || text.startsWith("-v")) continue;
      return undefined;
    }
    positionals.push(token);
  }
  const program = positionals.shift();
  if (!program) return undefined;
  if (expectFile) {
    if (positionals.length !== 1 || !isConcreteFile(positionals[0])) {
      return undefined;
    }
  } else if (positionals.length !== 0) {
    return undefined;
  }
  const window = awkWindowLines(program.value);
  if (!window) return undefined;
  return expectFile ? { file: positionals[0]?.value, window } : { window };
}

function parseSingleFilePassthrough(
  kind: "cat" | "nl" | "cut",
  args: readonly ShellToken[],
  expectFile: boolean,
): string | true | undefined {
  const valueFlags =
    kind === "nl"
      ? new Set(["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"])
      : kind === "cut"
        ? new Set(["-b", "-c", "-d", "-f"])
        : new Set<string>();
  const files: ShellToken[] = [];
  let endOfFlags = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as ShellToken;
    const text = token.value;
    if (!endOfFlags && !token.quoted && text === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && !token.quoted && text.startsWith("-") && text !== "-") {
      if (valueFlags.has(text)) {
        if (!args[index + 1]) return undefined;
        index += 1;
      }
      continue;
    }
    files.push(token);
  }
  if (expectFile) {
    return files.length === 1 && isConcreteFile(files[0])
      ? files[0].value
      : undefined;
  }
  return files.length === 0 ? true : undefined;
}

function stripEnvAssignments(tokens: readonly ShellToken[]): ShellToken[] {
  let start = 0;
  while (
    start + 1 < tokens.length &&
    !tokens[start]?.quoted &&
    /^[A-Za-z_]\w*=/.test(tokens[start]?.value ?? "")
  ) {
    start += 1;
  }
  return tokens.slice(start);
}

function narrowWindow(
  current: number | undefined,
  stage: LineWindow,
): number | undefined {
  let next = current;
  // 先跳过这一段窗口之前的行（`tail -n +K`、`sed -n 'a,$p'` 的 dropLeading，或 `sed -n 'a,bp'`、awk 行号区间的起点），
  // 再按它要的行数截：`head -n 100 | sed -n '90,120p'` 只剩 11 行。
  const skip =
    stage.dropLeading ?? (stage.start !== undefined ? stage.start - 1 : 0);
  if (skip > 0 && next !== undefined) {
    next = Math.max(0, next - skip);
  }
  if (stage.lines !== undefined) {
    next = next === undefined ? stage.lines : Math.min(next, stage.lines);
  }
  return next;
}

/**
 * 这一段窗口读完后，原文件里第一行的位置：`from` 是当前输入的第一行在原文件里是第几行，`avail` 是当前输入有几行
 * （undefined 是不知道）。从末尾往回数又不知道有几行时，位置就不知道了（答 undefined）。
 */
function advanceStart(
  from: number | undefined,
  avail: number | undefined,
  stage: LineWindow,
): number | undefined {
  if (from === undefined) return undefined;
  if (stage.fromEnd) {
    if (avail === undefined || stage.lines === undefined) return undefined;
    return from + Math.max(0, avail - stage.lines);
  }
  const skip =
    stage.dropLeading ?? (stage.start !== undefined ? stage.start - 1 : 0);
  return from + skip;
}

function extractPipelineSliceTarget(
  pipeline: readonly string[],
): { file: string; start: number | undefined; lines: number } | undefined {
  const firstRaw = pipeline[0];
  if (!firstRaw) return undefined;
  const firstTokens = tokenizeSimpleSegment(firstRaw);
  if (!firstTokens || firstTokens.length === 0) return undefined;
  const [headTok, ...headArgs] = stripEnvAssignments(firstTokens);
  const headCmd = (headTok?.value ?? "").split("/").at(-1) ?? "";
  let file: string | undefined;
  let window: number | undefined;
  let start: number | undefined = 1;
  if (headCmd === "head" || headCmd === "tail") {
    const parsed = parseHeadTailStage(headCmd, headArgs, true);
    if (!parsed?.file) return undefined;
    file = parsed.file;
    window = parsed.window.lines;
    start = advanceStart(start, undefined, parsed.window);
  } else if (headCmd === "sed") {
    const parsed = parseSedStage(headArgs, true);
    if (!parsed?.file) return undefined;
    file = parsed.file;
    window = parsed.window.lines;
    start = advanceStart(start, undefined, parsed.window);
  } else if (headCmd === "awk") {
    const parsed = parseAwkStage(headArgs, true);
    if (!parsed?.file) return undefined;
    file = parsed.file;
    window = parsed.window.lines;
    start = advanceStart(start, undefined, parsed.window);
  } else if (headCmd === "cat" || headCmd === "nl") {
    const parsed = parseSingleFilePassthrough(headCmd, headArgs, true);
    if (typeof parsed !== "string") return undefined;
    file = parsed;
    window = undefined;
  } else {
    return undefined;
  }
  for (let index = 1; index < pipeline.length; index += 1) {
    const stageRaw = pipeline[index] as string;
    const stageTokens = tokenizeSimpleSegment(stageRaw);
    if (!stageTokens || stageTokens.length === 0) return undefined;
    const [cmdTok, ...args] = stripEnvAssignments(stageTokens);
    const cmd = (cmdTok?.value ?? "").split("/").at(-1) ?? "";
    if (cmd === "head" || cmd === "tail") {
      const parsed = parseHeadTailStage(cmd, args, false);
      if (!parsed) return undefined;
      start = advanceStart(start, window, parsed.window);
      window = narrowWindow(window, parsed.window);
    } else if (cmd === "sed") {
      const parsed = parseSedStage(args, false);
      if (!parsed) return undefined;
      start = advanceStart(start, window, parsed.window);
      window = narrowWindow(window, parsed.window);
    } else if (cmd === "awk") {
      const parsed = parseAwkStage(args, false);
      if (!parsed) return undefined;
      start = advanceStart(start, window, parsed.window);
      window = narrowWindow(window, parsed.window);
    } else if (cmd === "cat" || cmd === "nl" || cmd === "cut") {
      if (parseSingleFilePassthrough(cmd, args, false) !== true) {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  if (
    file === undefined ||
    window === undefined ||
    window < 1 ||
    window > SMALL_READ_WINDOW_LINES
  ) {
    return undefined;
  }
  return { file, start, lines: window };
}

/**
 * 若单行命令形状是对单个本地文件的小窗口只读切片（`sed -n`、`awk` 行号区间、`head`、`tail`，
 * 或 `cat`/`nl`/`tail -n +K` 管道收窄到不超过 {@link SMALL_READ_WINDOW_LINES} 行），返回规范化文件路径；
 * 搜索（`rg`/`grep`）、抓网页（`curl`/`wget`）、写文件或宽窗口翻页（如 200 行）一律返回 undefined。
 */
export function readSliceTargetFromShape(shape: string): string | undefined {
  return readSliceFromShape(shape)?.target;
}

/**
 * 一次小窗口只读切片读了哪个文件的哪几行：`start` 到 `end`（含）；从文件末尾往回数、又说不出是第几行的
 * （`tail -n 20 build.log`），`start`/`end` 是 undefined。不是切片的答 undefined。
 */
export type ReadSlice = {
  target: string;
  start: number | undefined;
  end: number | undefined;
};

/** {@link readSliceTargetFromShape}，连同读的是哪几行。 */
export function readSliceFromShape(shape: string): ReadSlice | undefined {
  if (!shape || shape.length > MAX_SLICE_COMMAND_CHARS) return undefined;
  const { pipelines, hasConditionalOr, unclosedQuote } = splitPipelines(shape);
  if (hasConditionalOr || unclosedQuote || pipelines.length === 0) {
    return undefined;
  }
  let cwd = "";
  let slice: ReadSlice | undefined;
  for (const pipeline of pipelines) {
    if (pipeline.length === 1) {
      const seg = pipeline[0] as string;
      const tokens = tokenizeSimpleSegment(seg);
      if (tokens && tokens.length > 0) {
        const stripped = stripEnvAssignments(tokens);
        const cmd = (stripped[0]?.value ?? "").split("/").at(-1) ?? "";
        if (cmd === "cd") {
          const dir = stripped[1];
          if (stripped.length !== 2 || !isConcreteFile(dir)) return undefined;
          cwd = normalizeReadPath(cwd, dir.value);
          continue;
        }
        if (NEUTRAL.has(cmd)) continue;
      }
    }
    if (slice !== undefined) return undefined;
    const found = extractPipelineSliceTarget(pipeline);
    if (!found) return undefined;
    slice = {
      target: normalizeReadPath(cwd, found.file),
      start: found.start,
      end:
        found.start === undefined ? undefined : found.start + found.lines - 1,
    };
  }
  return slice;
}

/** {@link readSliceTargetFromShape}，对原始 shell 命令（保留超过 200 字的长路径，先合并续行与换行）。 */
export function readSliceTarget(command: string): string | undefined {
  return readSlice(command)?.target;
}

/** {@link readSliceFromShape}，对原始 shell 命令（同 {@link readSliceTarget}）。 */
export function readSlice(command: string): ReadSlice | undefined {
  if (!command.trim() || command.length > MAX_SLICE_COMMAND_CHARS) {
    return undefined;
  }
  let joined = "";
  let previous = "";
  for (const raw of command.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!joined) joined = line;
    else if (CONTINUES.test(previous))
      joined = `${joined.replace(/\\$/, "")} ${line}`;
    else joined = `${joined}; ${line}`;
    previous = line;
  }
  return readSliceFromShape(joined);
}
