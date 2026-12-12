/**
 * 交付文件的格式检查（规格 2026-12-11-delivery-file-checks §4.2）。
 *
 * 员工交付的工作区 CSV / TSV / JSON / JSONL，服务器读出字节后在这里做确定性的检查：编码、表格的表头和
 * 列数、JSON 能不能解析、是不是空的。不通过时给一句员工能照着改的理由（哪一行、什么问题）。纯函数，不碰
 * 电脑也不碰库；读文件的是证据门（`evidence-gate.ts`）。
 */

export type FormatVerdict =
  | { ok: true; hint?: string }
  | { ok: false; reason: string };

/** UTF-8 不带 BOM 的 CSV/TSV：照收，交付记录里附这一句。 */
export const EXCEL_BOM_HINT = "用 Excel 打开中文可能乱码，需要的话加 BOM";

const CHECKED = /\.(csv|tsv|json|jsonl)$/i;
/** 列数不齐的行，理由里最多列这么多处。 */
const MISMATCH_LISTED = 5;

/** 这份文件要不要读出来查格式：按扩展名，大小写不敏感。 */
export function isCheckedPath(path: string): boolean {
  return CHECKED.test(path);
}

const extensionOf = (path: string) =>
  path.slice(path.lastIndexOf(".") + 1).toLowerCase();

/**
 * 字节解成文字：合法的 UTF-8（可带 BOM，BOM 去掉）；不是的话按 GB18030 解；解出来带替换字符 `U+FFFD`
 * 就是乱码。
 */
export function decodeText(
  bytes: Uint8Array,
):
  | { text: string; encoding: "utf-8" | "utf-8-bom" | "gb18030" }
  | { garbled: true } {
  const bom =
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bom ? bytes.subarray(3) : bytes);
    if (text.includes("�")) return { garbled: true };
    return { text, encoding: bom ? "utf-8-bom" : "utf-8" };
  } catch {
    const text = new TextDecoder("gb18030").decode(bytes);
    if (text.includes("�")) return { garbled: true };
    return { text, encoding: "gb18030" };
  }
}

/**
 * RFC 4180 的表格：引号里的分隔符、换行照原样留在格子里，`""` 是一个引号；`\r\n` 和 `\n` 都算换行。
 * 末尾的空行去掉。
 */
export function parseDelimited(
  text: string,
  delimiter: "," | "\t",
): string[][] {
  return scanDelimited(text, delimiter).rows;
}

/** {@link parseDelimited}，另外说出文件结尾时是不是还停在一个没收尾的引号里。 */
function scanDelimited(
  text: string,
  delimiter: "," | "\t",
): { rows: string[][]; unclosed: boolean; strayLine?: number } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  /** 这一格的引号已经收尾：再跟正文（`"a"b`）的，严格的 CSV 读法会读错（交付前审计 F06）。 */
  let closed = false;
  let strayLine: number | undefined;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[at + 1] === '"') {
        cell += '"';
        at++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === '"' && cell === "" && !closed) quoted = true;
    else if (char === delimiter) {
      row.push(cell);
      cell = "";
      closed = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[at + 1] === "\n") at++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      closed = false;
    } else {
      if (closed && char.trim() !== "" && strayLine === undefined)
        strayLine = rows.length + 1;
      cell += char;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  while (rows.length > 0 && rows.at(-1)?.every((value) => value === ""))
    rows.pop();
  return {
    rows,
    unclosed: quoted,
    ...(strayLine === undefined ? {} : { strayLine }),
  };
}

/**
 * 一张表：解码、按扩展名分列（`.tsv` 用制表符）、表头去首尾空白；有问题时给员工看的理由。
 * 核算（`recompute-check.ts`）也从这里读来源表和结果表。
 */
export function readTable(
  path: string,
  bytes: Uint8Array,
): { header: string[]; rows: string[][] } | { problem: string } {
  const decoded = decodeText(bytes);
  if ("garbled" in decoded)
    return {
      problem: `${path} 是乱码：既不是 UTF-8 也不是 GBK，用 UTF-8 重新保存再交`,
    };
  const { rows, unclosed, strayLine } = scanDelimited(
    decoded.text,
    extensionOf(path) === "tsv" ? "\t" : ",",
  );
  if (unclosed)
    return {
      problem: `${path} 的引号没有配对：有一格以引号开头却没有收尾的引号`,
    };
  if (strayLine !== undefined)
    return {
      problem: `${path} 第 ${strayLine} 行有一格引号收尾后还跟着文字（如 "a"b）：整格放进引号里，格内的引号写成两个`,
    };
  const [first, ...data] = rows;
  if (!first) return { problem: `${path} 是空的` };
  const header = first.map((name) => name.trim());
  const blank = header.indexOf("");
  if (blank >= 0)
    return { problem: `${path} 的表头第 ${blank + 1} 列没有名字` };
  const repeated = header.find((name, index) => header.indexOf(name) !== index);
  if (repeated !== undefined)
    return { problem: `${path} 的表头有两列都叫「${repeated}」` };
  if (data.length === 0) return { problem: `${path} 只有表头，没有数据行` };
  const uneven = data.flatMap((row, index) =>
    row.length === header.length
      ? []
      : [{ line: index + 2, columns: row.length }],
  );
  if (uneven.length > 0) {
    const listed = uneven
      .slice(0, MISMATCH_LISTED)
      .map(({ line, columns }) => `第 ${line} 行有 ${columns} 列`)
      .join("、");
    const more =
      uneven.length > MISMATCH_LISTED ? `，等 ${uneven.length} 行` : "";
    return {
      problem: `${path} ${listed}，表头有 ${header.length} 列（可能是金额里的逗号没加引号）${more}`,
    };
  }
  return { header, rows: data };
}

/** 一份交付文件的格式检查。不在检查范围里的扩展名直接通过。 */
export function checkFileFormat(
  path: string,
  bytes: Uint8Array,
): FormatVerdict {
  const extension = extensionOf(path);
  if (!isCheckedPath(path)) return { ok: true };
  if (extension === "csv" || extension === "tsv") {
    const table = readTable(path, bytes);
    if ("problem" in table) return { ok: false, reason: table.problem };
    const decoded = decodeText(bytes);
    return "encoding" in decoded && decoded.encoding === "utf-8"
      ? { ok: true, hint: EXCEL_BOM_HINT }
      : { ok: true };
  }
  const decoded = decodeText(bytes);
  if ("garbled" in decoded)
    return {
      ok: false,
      reason: `${path} 是乱码：既不是 UTF-8 也不是 GBK，用 UTF-8 重新保存再交`,
    };
  if (extension === "json") {
    let value: unknown;
    try {
      value = JSON.parse(decoded.text);
    } catch {
      return { ok: false, reason: `${path} 不是合法的 JSON，解析不出来` };
    }
    const empty =
      (Array.isArray(value) && value.length === 0) ||
      (value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0);
    return empty ? { ok: false, reason: `${path} 是空的` } : { ok: true };
  }
  const lines = decoded.text.split(/\r?\n/);
  let seen = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    seen++;
    try {
      JSON.parse(line);
    } catch {
      return {
        ok: false,
        reason: `${path} 第 ${index + 1} 行不是合法的 JSON`,
      };
    }
  }
  return seen === 0 ? { ok: false, reason: `${path} 是空的` } : { ok: true };
}
