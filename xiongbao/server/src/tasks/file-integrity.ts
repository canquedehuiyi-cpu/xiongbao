import { crc32, inflateRawSync } from "node:zlib";

export type StructuredFileFormat = "csv" | "json" | "xlsx" | "docx" | "pptx";

export type FileIntegrityResult = { ok: true } | { ok: false; detail: string };

/** Upper bound for reading a single workspace deliverable into memory for structural checks. */
export const MAX_STRUCTURED_FILE_BYTES = 20 * 1024 * 1024;

/** Upper bound for decompressing a single XML entry from an Office ZIP archive (zip-bomb guard). */
const MAX_XML_ENTRY_BYTES = 10 * 1024 * 1024;

/** Upper bound on central directory entries parsed in one archive. */
const MAX_ZIP_ENTRIES = 10_000;

/** Upper bound on worksheets or slides inspected per archive so huge decks stay fast. */
const MAX_OOXML_PARTS_CHECKED = 100;

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

const EXTENSION_MAP: Record<string, StructuredFileFormat> = {
  csv: "csv",
  json: "json",
  xlsx: "xlsx",
  docx: "docx",
  pptx: "pptx",
};

/** Returns the structured format handled by this validator, or null for other file types. */
export function structuredFileFormatOf(
  filePath: string,
): StructuredFileFormat | null {
  const clean = filePath.trim().replaceAll("\\", "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return EXTENSION_MAP[ext] ?? null;
}

function stripUtf8Bom(bytes: Uint8Array): Uint8Array {
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return bytes.subarray(3);
  }
  return bytes;
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return UTF8_FATAL.decode(stripUtf8Bom(bytes));
  } catch {
    return null;
  }
}

function validateJson(bytes: Uint8Array): FileIntegrityResult {
  const text = decodeUtf8Strict(bytes);
  if (text === null || text.includes("\u0000")) {
    return {
      ok: false,
      detail: "不是有效的 UTF-8 文本（可能编码错误或写入了二进制乱码）",
    };
  }
  if (text.trim().length === 0) {
    return { ok: false, detail: "JSON 内容为空（仅含空白字符）" };
  }
  try {
    JSON.parse(text);
    return { ok: true };
  } catch {
    return { ok: false, detail: "JSON 语法无效，无法解析" };
  }
}

type CsvRow = { line: number; cells: string[] };

function parseCsvRows(
  text: string,
): { ok: true; rows: CsvRow[] } | { ok: false; detail: string } {
  const rows: CsvRow[] = [];
  let row: string[] = [];
  let rowLine = 1;
  let field = "";
  let inQuotes = false;
  let justClosedQuote = false;
  let fieldStarted = false;
  let line = 1;

  const pushRow = () => {
    row.push(field);
    field = "";
    fieldStarted = false;
    justClosedQuote = false;
    // Ignore completely empty blank lines (including a trailing newline at EOF).
    if (!(row.length === 1 && (row[0] ?? "").trim() === "")) {
      rows.push({ line: rowLine, cells: row });
    }
    row = [];
    rowLine = line;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        if (ch === "\n") line += 1;
        else if (ch === "\r") {
          if (text[i + 1] === "\n") i += 1;
          line += 1;
        }
        field += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === ",") {
        row.push(field);
        field = "";
        fieldStarted = false;
        justClosedQuote = false;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i += 1;
        line += 1;
        pushRow();
        continue;
      }
      return {
        ok: false,
        detail: `CSV 第 ${rowLine} 行引号闭合后出现非法字符，请检查引号转义`,
      };
    }

    if (ch === '"') {
      if (!fieldStarted && field.length === 0) {
        inQuotes = true;
        fieldStarted = true;
        continue;
      }
      return {
        ok: false,
        detail: `CSV 第 ${rowLine} 行出现未转义引号，请将含引号的字段用双引号包裹并写成 ""`,
      };
    }

    if (ch === ",") {
      row.push(field);
      field = "";
      fieldStarted = false;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      line += 1;
      pushRow();
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    return {
      ok: false,
      detail: `CSV 第 ${rowLine} 行引号未闭合，文件可能被截断或格式损坏`,
    };
  }

  if (fieldStarted || row.length > 0 || justClosedQuote) {
    pushRow();
  }

  return { ok: true, rows };
}

function validateCsv(bytes: Uint8Array): FileIntegrityResult {
  const text = decodeUtf8Strict(bytes);
  if (text === null || text.includes("\u0000")) {
    return {
      ok: false,
      detail: "不是有效的 UTF-8 文本（可能编码错误或写入了二进制乱码）",
    };
  }
  if (text.includes("\uFFFD")) {
    return {
      ok: false,
      detail: "包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成",
    };
  }

  const parsed = parseCsvRows(text);
  if (!parsed.ok) return parsed;
  const { rows } = parsed;

  if (rows.length === 0) {
    return { ok: false, detail: "CSV 内容为空，没有任何有效数据行" };
  }

  const header = rows[0];
  if (!header || header.cells.every((cell) => cell.trim() === "")) {
    return { ok: false, detail: "CSV 表头为空" };
  }
  if (rows.length === 1) {
    return { ok: false, detail: "CSV 只有表头没有数据行（空表）" };
  }

  const expectedCols = header.cells.length;
  let hasDataValue = false;
  for (let i = 1; i < rows.length; i += 1) {
    const current = rows[i];
    if (!current) continue;
    if (current.cells.length !== expectedCols) {
      return {
        ok: false,
        detail: `CSV 第 ${current.line} 行列数与表头不一致（表头 ${expectedCols} 列，该行 ${current.cells.length} 列）`,
      };
    }
    if (!hasDataValue && current.cells.some((cell) => cell.trim() !== "")) {
      hasDataValue = true;
    }
  }

  if (!hasDataValue) {
    return { ok: false, detail: "CSV 数据行全部为空（空表）" };
  }
  return { ok: true };
}

type ZipEntry = {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_HEADER_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;

function readUint64Safe(view: DataView, offset: number): number | null {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function parseZipDirectory(
  bytes: Uint8Array,
):
  | { ok: true; entries: Map<string, ZipEntry> }
  | { ok: false; detail: string } {
  if (bytes.byteLength < 22) {
    return {
      ok: false,
      detail: "文件不是有效的 OOXML 压缩包（文件过短或已损坏）",
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIG) continue;
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen === bytes.byteLength) {
      eocdOffset = pos;
      break;
    }
  }

  if (eocdOffset === -1) {
    return {
      ok: false,
      detail:
        "文件不是有效的 OOXML 压缩包（缺少 ZIP 目录尾，可能已损坏、被截断或扩展名与实际格式不符）",
    };
  }

  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    if (
      eocdOffset < 20 ||
      view.getUint32(eocdOffset - 20, true) !== ZIP64_LOCATOR_SIG
    ) {
      return { ok: false, detail: "ZIP64 目录结构损坏" };
    }
    const zip64Offset = readUint64Safe(view, eocdOffset - 12);
    if (
      zip64Offset === null ||
      zip64Offset + 56 > eocdOffset - 20 ||
      view.getUint32(zip64Offset, true) !== ZIP64_EOCD_SIG
    ) {
      return { ok: false, detail: "ZIP64 目录结构损坏" };
    }
    const zEntries = readUint64Safe(view, zip64Offset + 32);
    const zCdSize = readUint64Safe(view, zip64Offset + 40);
    const zCdOffset = readUint64Safe(view, zip64Offset + 48);
    if (zEntries === null || zCdSize === null || zCdOffset === null) {
      return { ok: false, detail: "ZIP64 目录偏移超出支持范围" };
    }
    totalEntries = zEntries;
    cdSize = zCdSize;
    cdOffset = zCdOffset;
  }

  if (
    totalEntries === 0 ||
    totalEntries > MAX_ZIP_ENTRIES ||
    cdOffset + cdSize > eocdOffset
  ) {
    return {
      ok: false,
      detail: "OOXML 压缩包目录索引异常或已截断",
    };
  }

  const entries = new Map<string, ZipEntry>();
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== CD_HEADER_SIG) {
      return { ok: false, detail: "OOXML 压缩包目录项损坏" };
    }
    const method = view.getUint16(pos + 10, true);
    const entryCrc = view.getUint32(pos + 16, true);
    let compressedSize = view.getUint32(pos + 20, true);
    let uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdEnd) {
      return { ok: false, detail: "OOXML 压缩包目录项越界或已截断" };
    }

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let ex = extraStart;
      const exEnd = extraStart + extraLen;
      while (ex + 4 <= exEnd) {
        const headerId = view.getUint16(ex, true);
        const dataSize = view.getUint16(ex + 2, true);
        const bodyStart = ex + 4;
        if (bodyStart + dataSize > exEnd) break;
        if (headerId === 0x0001) {
          let cursor = bodyStart;
          if (
            uncompressedSize === 0xffffffff &&
            cursor + 8 <= bodyStart + dataSize
          ) {
            const v = readUint64Safe(view, cursor);
            if (v !== null) uncompressedSize = v;
            cursor += 8;
          }
          if (
            compressedSize === 0xffffffff &&
            cursor + 8 <= bodyStart + dataSize
          ) {
            const v = readUint64Safe(view, cursor);
            if (v !== null) compressedSize = v;
            cursor += 8;
          }
          if (
            localHeaderOffset === 0xffffffff &&
            cursor + 8 <= bodyStart + dataSize
          ) {
            const v = readUint64Safe(view, cursor);
            if (v !== null) localHeaderOffset = v;
          }
          break;
        }
        ex = bodyStart + dataSize;
      }
    }

    const nameBytes = bytes.subarray(nameStart, extraStart);
    const name = decodeUtf8Strict(nameBytes);
    if (name === null) {
      return { ok: false, detail: "OOXML 压缩包内存在非法文件名编码" };
    }
    const normalized = name.replaceAll("\\", "/").replace(/^\/+/, "");
    entries.set(normalized, {
      name: normalized,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos = nextPos;
  }

  return { ok: true, entries };
}

function readZipEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntry,
): { ok: true; data: Uint8Array } | { ok: false; detail: string } {
  if (entry.localHeaderOffset + 30 > bytes.byteLength) {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」偏移越界或已截断`,
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(entry.localHeaderOffset, true) !== LOCAL_HEADER_SIG) {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」局部文件头损坏`,
    };
  }
  const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」数据不完整（可能被截断）`,
    };
  }
  if (entry.uncompressedSize > MAX_XML_ENTRY_BYTES) {
    return {
      ok: false,
      detail: `OOXML 内部 XML「${entry.name}」解压体积异常过大`,
    };
  }

  const payload = bytes.subarray(dataStart, dataEnd);
  let raw: Uint8Array;
  if (entry.method === 0) {
    if (payload.byteLength !== entry.uncompressedSize) {
      return {
        ok: false,
        detail: `OOXML 内部文件「${entry.name}」长度与目录不一致`,
      };
    }
    raw = payload;
  } else if (entry.method === 8) {
    try {
      raw = inflateRawSync(payload, { maxOutputLength: MAX_XML_ENTRY_BYTES });
    } catch {
      return {
        ok: false,
        detail: `OOXML 内部文件「${entry.name}」解压失败，压缩包已损坏`,
      };
    }
  } else {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」使用了不支持的压缩方式（method ${entry.method}）`,
    };
  }

  if (raw.byteLength !== entry.uncompressedSize) {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」解压后大小不匹配`,
    };
  }
  if (crc32(raw) >>> 0 !== entry.crc32 >>> 0) {
    return {
      ok: false,
      detail: `OOXML 内部文件「${entry.name}」CRC 校验失败，文件已损坏`,
    };
  }
  return { ok: true, data: raw };
}

/**
 * Minimal linear-time XML well-formedness check: verifies balanced element tags, properly closed
 * comments/PI/CDATA/attributes, and exactly one root element. Catches truncated or corrupt XML
 * without false positives on namespace prefixes or attributes containing `>`.
 */
export function isWellFormedXml(xml: string): boolean {
  const stack: string[] = [];
  let sawRoot = false;
  let i = 0;
  const n = xml.length;

  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      if (stack.length > 0) return false;
      if (xml.slice(i).trim().length > 0) return false;
      break;
    }
    if (stack.length === 0 && xml.slice(i, lt).trim().length > 0) {
      return false;
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      if (stack.length === 0) return false;
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      // DOCTYPE or entity declaration: scan to matching `>` outside quotes/brackets.
      let j = lt + 2;
      let quote: string | null = null;
      let bracketDepth = 0;
      while (j < n) {
        const ch = xml.charAt(j);
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === ">" && bracketDepth === 0) {
          break;
        }
        j += 1;
      }
      if (j >= n) return false;
      i = j + 1;
      continue;
    }

    // Closing tag `</name>`
    if (xml[lt + 1] === "/") {
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) return false;
      const name = xml.slice(lt + 2, gt).trim();
      if (!name || stack.length === 0 || stack.pop() !== name) return false;
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag `<name ...>`
    if (sawRoot && stack.length === 0) return false;
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(xml.charAt(j))) j += 1;
    const name = xml.slice(lt + 1, j);
    if (!name || !/^[A-Za-z_][\w:.-]*$/.test(name)) return false;

    let quote: string | null = null;
    while (j < n) {
      const ch = xml.charAt(j);
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "<") {
        return false;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }
    if (j >= n || quote !== null) return false;

    const selfClosing = xml[j - 1] === "/";
    sawRoot = true;
    if (!selfClosing) stack.push(name);
    i = j + 1;
  }

  return sawRoot && stack.length === 0;
}

function findEntry(
  entries: Map<string, ZipEntry>,
  target: string,
): ZipEntry | undefined {
  const direct = entries.get(target);
  if (direct) return direct;
  const lower = target.toLowerCase();
  for (const [key, entry] of entries) {
    if (key.toLowerCase() === lower) return entry;
  }
  return undefined;
}

function readXmlEntry(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  name: string,
): { ok: true; xml: string } | { ok: false; detail: string } {
  const entry = findEntry(entries, name);
  if (!entry) {
    return { ok: false, detail: `OOXML 缺少必要部件「${name}」` };
  }
  const raw = readZipEntryBytes(bytes, entry);
  if (!raw.ok) return raw;
  const xml = decodeUtf8Strict(raw.data);
  if (xml === null || xml.includes("\u0000")) {
    return { ok: false, detail: `OOXML 部件「${name}」不是有效的 UTF-8 XML` };
  }
  if (!isWellFormedXml(xml)) {
    return { ok: false, detail: `OOXML 部件「${name}」XML 结构损坏或被截断` };
  }
  return { ok: true, xml };
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

function extractTagTexts(xml: string, localTagPattern: string): string[] {
  const re = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?(?:${localTagPattern})(?:\\s[^>]*)?>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))<\\/(?:[A-Za-z_][\\w.-]*:)?(?:${localTagPattern})>`,
    "g",
  );
  const values: string[] = [];
  for (const match of xml.matchAll(re)) {
    if (match[1] !== undefined) values.push(match[1]);
    else values.push(decodeXmlEntities(match[2] ?? ""));
  }
  return values;
}

function parseSharedStrings(xml: string): string[] {
  // Each `<si>` entry in sharedStrings.xml may hold one `<t>` or multiple `<r><t>` rich-text runs.
  const items: string[] = [];
  const siRe =
    /<(?:[A-Za-z_][\w.-]*:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?si>/g;
  for (const match of xml.matchAll(siRe)) {
    const runs = extractTagTexts(match[1] ?? "", "t");
    items.push(runs.join(""));
  }
  return items;
}

function worksheetHasData(
  xml: string,
  sharedStrings: string[] | null,
): boolean {
  // Inspect `<c ...>...</c>` cells so shared-string cells (`t="s"`) verify the referenced string is non-empty.
  const cellRe =
    /<(?:[A-Za-z_][\w.-]*:)?c(\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c>/g;
  for (const match of xml.matchAll(cellRe)) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const isSharedString = /\bt\s*=\s*["']s["']/.test(attrs);
    if (isSharedString) {
      const indices = extractTagTexts(inner, "v");
      for (const rawIndex of indices) {
        const idx = Number.parseInt(rawIndex.trim(), 10);
        if (
          sharedStrings &&
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < sharedStrings.length &&
          (sharedStrings[idx]?.trim().length ?? 0) > 0
        ) {
          return true;
        }
      }
      continue;
    }
    const texts = extractTagTexts(inner, "v|t|f");
    if (texts.some((t) => t.trim().length > 0)) return true;
  }
  return false;
}

function validateOoxml(
  bytes: Uint8Array,
  format: "xlsx" | "docx" | "pptx",
): FileIntegrityResult {
  const zip = parseZipDirectory(bytes);
  if (!zip.ok) return zip;
  const { entries } = zip;

  const contentTypes = readXmlEntry(bytes, entries, "[Content_Types].xml");
  if (!contentTypes.ok) return contentTypes;

  if (format === "xlsx") {
    const workbook = readXmlEntry(bytes, entries, "xl/workbook.xml");
    if (!workbook.ok) return workbook;
    if (!/<(?:[A-Za-z_][\w.-]*:)?sheet\b/.test(workbook.xml)) {
      return { ok: false, detail: "XLSX 工作簿中没有定义任何工作表" };
    }

    const sheetNames = [...entries.keys()]
      .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name))
      .sort();
    if (sheetNames.length === 0) {
      return {
        ok: false,
        detail: "XLSX 缺少工作表文件（xl/worksheets/*.xml）",
      };
    }

    let sharedStrings: string[] | null = null;
    if (findEntry(entries, "xl/sharedStrings.xml")) {
      const ss = readXmlEntry(bytes, entries, "xl/sharedStrings.xml");
      if (!ss.ok) return ss;
      if (ss.xml.includes("\uFFFD")) {
        return {
          ok: false,
          detail:
            "XLSX 共享字符串表包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成",
        };
      }
      sharedStrings = parseSharedStrings(ss.xml);
    }

    let anyCellData = false;
    for (const sheetName of sheetNames.slice(0, MAX_OOXML_PARTS_CHECKED)) {
      const sheet = readXmlEntry(bytes, entries, sheetName);
      if (!sheet.ok) return sheet;
      if (sheet.xml.includes("\uFFFD")) {
        return {
          ok: false,
          detail: `XLSX 工作表「${sheetName}」包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成`,
        };
      }
      if (!anyCellData && worksheetHasData(sheet.xml, sharedStrings)) {
        anyCellData = true;
      }
    }

    if (!anyCellData) {
      return {
        ok: false,
        detail: "XLSX 工作簿没有任何有效单元格数据（空表）",
      };
    }
    return { ok: true };
  }

  if (format === "docx") {
    const doc = readXmlEntry(bytes, entries, "word/document.xml");
    if (!doc.ok) return doc;
    if (!/<(?:[A-Za-z_][\w.-]*:)?body\b/.test(doc.xml)) {
      return {
        ok: false,
        detail: "DOCX 缺少文档正文结构（word/document.xml）",
      };
    }
    const texts = extractTagTexts(doc.xml, "t");
    if (texts.some((t) => t.includes("\uFFFD"))) {
      return {
        ok: false,
        detail: "DOCX 文档包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成",
      };
    }
    const hasText = texts.some((t) => t.trim().length > 0);
    const hasMedia =
      /<(?:[A-Za-z_][\w.-]*:)?(?:drawing|pict|object|blip)\b/.test(doc.xml);
    if (!hasText && !hasMedia) {
      return {
        ok: false,
        detail: "DOCX 文档正文为空（没有可读文本或图片内容）",
      };
    }
    return { ok: true };
  }

  // pptx
  const pres = readXmlEntry(bytes, entries, "ppt/presentation.xml");
  if (!pres.ok) return pres;
  const slideNames = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/[^/]+\.xml$/i.test(name))
    .sort();
  if (slideNames.length === 0) {
    return { ok: false, detail: "PPTX 演示文稿没有包含任何幻灯片" };
  }

  let anySlideContent = false;
  for (const slideName of slideNames.slice(0, MAX_OOXML_PARTS_CHECKED)) {
    const slide = readXmlEntry(bytes, entries, slideName);
    if (!slide.ok) return slide;
    const texts = extractTagTexts(slide.xml, "t");
    if (texts.some((t) => t.includes("\uFFFD"))) {
      return {
        ok: false,
        detail: `PPTX 幻灯片「${slideName}」包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成`,
      };
    }
    if (
      !anySlideContent &&
      (texts.some((t) => t.trim().length > 0) ||
        /<(?:[A-Za-z_][\w.-]*:)?(?:pic|tbl|graphic|blip)\b/.test(slide.xml))
    ) {
      anySlideContent = true;
    }
  }

  if (!anySlideContent) {
    return { ok: false, detail: "PPTX 演示文稿所有幻灯片内容均为空" };
  }
  return { ok: true };
}

/**
 * Minimum deterministic structural integrity check for delivered structured files
 * (`.csv`, `.json`, `.xlsx`, `.docx`, `.pptx`). Other extensions return `{ ok: true }`.
 */
export function validateStructuredFile(
  filePath: string,
  bytes: Uint8Array,
): FileIntegrityResult {
  const format = structuredFileFormatOf(filePath);
  if (!format) return { ok: true };
  if (bytes.byteLength === 0) {
    return { ok: false, detail: "文件大小为 0 字节" };
  }
  switch (format) {
    case "json":
      return validateJson(bytes);
    case "csv":
      return validateCsv(bytes);
    case "xlsx":
    case "docx":
    case "pptx":
      return validateOoxml(bytes, format);
  }
}
