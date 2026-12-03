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
 */
export function commandShape(command: string): string {
  const lines = withoutHeredocBodies(
    command.replace(INLINE_CODE, "$1$2$3 <code>"),
  );
  let joined = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!joined) joined = line;
    else if (CONTINUES.test(joined))
      joined = `${joined.replace(/\\$/, "")} ${line}`;
    else joined = `${joined}; ${line}`;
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

/** 只读、只列的命令：翻页、看文件、搜索。不算检查。 */
const READING = new Set([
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

/** 按 `&&`、`||`、`;`、`|` 切开，引号里的不切（`grep -E 'a|b'`）。 */
function segmentsOf(shape: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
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
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (
      char === ";" ||
      char === "|" ||
      (char === "&" && shape[index + 1] === "&")
    ) {
      segments.push(current);
      current = "";
      if (shape[index + 1] === char) index += 1;
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

/** 一段命令做的是什么：读、写（`cat >`、`cat >>`、`tee`）、不做事，还是别的（可能是检查）。 */
function segmentKind(segment: string): "read" | "write" | "neutral" | "other" {
  const words = segment.replace(/^[({]\s*/, "").split(/\s+/);
  while (words.length > 1 && /^[A-Za-z_]\w*=/.test(words[0] ?? ""))
    words.shift();
  const name = (words[0] ?? "").split("/").at(-1) ?? "";
  if (name === "tee") return "write";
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
  return segmentsOf(shape).some((segment) => segmentKind(segment) === "other");
}
