import {
  PROJECT_WIKI_QUOTE_LINES,
  PROJECT_WIKI_SUMMARY_CHARS,
} from "../../../shared/project-wiki";
import {
  COMMIT_PATTERN,
  PROJECT_SYNC_MAX_CHANGED_PATHS,
} from "../../../shared/projects";
import { secretKindsIn } from "../computer/git-tools";

/**
 * 员工写进项目说明书的文字，存之前过的几道清理（纯函数）。
 *
 * 说明书存在服务器上，代码只在设备上（规格 §3）：页里引用的代码每段最多 20 行，疑似密钥的段整段删掉，
 * 出处只认仓库里的相对路径。
 */

const SECRET_NOTE = "> 此处省略疑似密钥";
const MAX_CITES = 50;
/** 出处末尾可带的行号：`:12` 或 `:12-40`。 */
const LINE_SUFFIX = /:\d+(?:-\d+)?$/;
/** 一行开头的代码围栏：三个以上的反引号或波浪号，最多缩进三格。 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
/**
 * 一个完整的提交号（`git rev-parse` 打出来的 40 或 64 位小写十六进制）。又长又像随机串，密钥扫描会把它
 * 当成令牌；页里写「对应提交」是常事，扫描前先把它换掉（只换扫描用的那份，正文不动）。
 */
const COMMIT_ID = new RegExp(
  `(?<![A-Za-z0-9_-])(?:${COMMIT_PATTERN.source.replace(/^\^|\$$/g, "")})(?![A-Za-z0-9_-])`,
  "g",
);

const fenceOf = (line: string): string | null =>
  FENCE_OPEN.exec(line)?.[1] ?? null;

/** 这一行是否关上以 `open` 开头的围栏：同一种字符，不比开头短，后面只有空白。 */
function closes(line: string, open: string): boolean {
  const fence = FENCE_CLOSE.exec(line)?.[1];
  return (
    fence !== undefined && fence[0] === open[0] && fence.length >= open.length
  );
}

/**
 * 按空行分段，围栏代码块里的空行不分段（整块算一段）。返回的段依次拼回去就是原文：空行自成一段。
 */
function blocksOf(body: string): Array<{ lines: string[]; blank: boolean }> {
  const blocks: Array<{ lines: string[]; blank: boolean }> = [];
  let open: string | null = null;
  for (const line of body.split("\n")) {
    if (open === null && line.trim() === "") {
      blocks.push({ lines: [line], blank: true });
      continue;
    }
    const last = blocks.at(-1);
    if (last && !last.blank) last.lines.push(line);
    else blocks.push({ lines: [line], blank: false });
    if (open === null) open = fenceOf(line);
    else if (closes(line, open)) open = null;
  }
  return blocks;
}

/** 疑似密钥的段整段换成一行「此处省略疑似密钥」，其余原样。 */
export function scrubSecrets(body: string): { body: string; removed: number } {
  let removed = 0;
  const kept = blocksOf(body).map((block) => {
    const text = block.lines.join("\n");
    if (block.blank) return text;
    if (secretKindsIn(text.replace(COMMIT_ID, "commit")).length === 0)
      return text;
    removed += 1;
    return SECRET_NOTE;
  });
  return { body: kept.join("\n"), removed };
}

/** 一行字里查出疑似密钥：整行换成「此处省略疑似密钥」（标题、摘要不能空着，也不能留半句）。 */
export const SECRET_LINE = "此处省略疑似密钥";
export function scrubLine(text: string): string {
  return secretKindsIn(text.replace(COMMIT_ID, "commit")).length === 0
    ? text
    : SECRET_LINE;
}

/** 每个围栏代码块最多留 `maxLines` 行，多的删掉并注明。 */
export function capQuotes(
  body: string,
  maxLines = PROJECT_WIKI_QUOTE_LINES,
): string {
  const note = `// …（引用最多 ${maxLines} 行）`;
  const out: string[] = [];
  let open: string | null = null;
  let kept = 0;
  let cut = false;
  for (const line of body.split("\n")) {
    if (open === null) {
      out.push(line);
      open = fenceOf(line);
      kept = 0;
      cut = false;
    } else if (closes(line, open)) {
      if (cut) out.push(note);
      out.push(line);
      open = null;
    } else if (kept < maxLines) {
      out.push(line);
      kept += 1;
    } else cut = true;
  }
  if (open !== null && cut) out.push(note);
  return out.join("\n");
}

/** 一行字：控制字符（含换行）变空格、压空白，按码点截到 `max` 个字。 */
export function oneLine(text: string, max: number): string {
  const spaced = [...text]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
    })
    .join("");
  return [...spaced.replace(/\s+/g, " ").trim()]
    .slice(0, max)
    .join("")
    .trimEnd();
}

/** 一行摘要：最多 80 个字。 */
export function oneLineSummary(text: string): string {
  return oneLine(text, PROJECT_WIKI_SUMMARY_CHARS);
}

/**
 * 仓库里的相对路径：非空，不以 `/`、`~`、`..` 开头，没有 `..` 这一级，没有 NUL。设备可能是 Windows，
 * 反斜杠和盘符开头（`C:/x`、`C:\x`、`c:x`）也不算。
 */
export function isRepoRelativePath(p: string): boolean {
  return (
    typeof p === "string" &&
    p !== "" &&
    !p.startsWith("/") &&
    !p.startsWith("~") &&
    !p.startsWith("..") &&
    !p.includes("\u0000") &&
    !p.includes("\\") &&
    !/^[A-Za-z]:/.test(p) &&
    !p.split("/").includes("..")
  );
}

/**
 * 设备同步后报回的变动文件：整张单子都是仓库里的相对路径、不超过 5,000 条才收，否则当「算不出」
 * （null）。从不截断：截短的单子会被当成「别的都没变」。
 */
export function reportedChangedPaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > PROJECT_SYNC_MAX_CHANGED_PATHS)
    return null;
  for (const path of value)
    if (typeof path !== "string" || !isRepoRelativePath(path)) return null;
  return [...value];
}

/** 出处列表：只留仓库里的相对路径（可带 `:12-40` 行号），去重，最多 50 条。 */
export function normalizeCites(cites: unknown): string[] {
  if (!Array.isArray(cites)) return [];
  const kept: string[] = [];
  for (const cite of cites) {
    if (kept.length >= MAX_CITES) break;
    if (typeof cite !== "string" || kept.includes(cite)) continue;
    if (isRepoRelativePath(cite.replace(LINE_SUFFIX, ""))) kept.push(cite);
  }
  return kept;
}

/** 出处里的路径（去掉 `:12-40` 行号）。 */
export const citePath = (cite: string) => cite.replace(LINE_SUFFIX, "");

/** 一条出处是否碰到一个改动的文件：同一个文件，或出处是它所在的目录。 */
export function citeHits(cite: string, changed: string): boolean {
  const path = citePath(cite);
  if (path === changed) return true;
  if (path.endsWith("/")) return changed.startsWith(path);
  return changed.startsWith(`${path}/`);
}
