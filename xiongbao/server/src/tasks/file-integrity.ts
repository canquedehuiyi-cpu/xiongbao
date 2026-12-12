import { crc32, inflateRawSync } from "node:zlib";

export type StructuredFileFormat = "csv" | "json" | "xlsx" | "docx" | "pptx";

/**
 * `unchecked`：没发现问题，但没查完（读取预算或部件数到了上限，后面的内容没看）。调用方把它记成未核验，
 * 不能当「已通过结构校验」（交付前审计 F06）。
 */
export type FileIntegrityResult =
  | { ok: true; unchecked?: true }
  | { ok: false; detail: string };

const UNCHECKED: FileIntegrityResult = { ok: true, unchecked: true };

/** Upper bound for reading a single workspace deliverable into memory for structural checks. */
export const MAX_STRUCTURED_FILE_BYTES = 20 * 1024 * 1024;

/** Upper bound for decompressing a single XML entry from an Office ZIP archive (zip-bomb guard). */
const MAX_XML_ENTRY_BYTES = 10 * 1024 * 1024;

/** Cumulative uncompressed byte budget across all XML parts inspected in one Office archive. */
export const MAX_ARCHIVE_DECOMPRESS_BYTES = 20 * 1024 * 1024;

/** Upper bound on central directory entries parsed in one archive. */
const MAX_ZIP_ENTRIES = 10_000;

/** Upper bound on worksheets or slides inspected per archive so huge decks stay fast. */
const MAX_OOXML_PARTS_CHECKED = 100;

/** XML 1.0 forbids C0 controls other than TAB/LF/CR and non-characters U+FFFE/U+FFFF. */
function hasForbiddenXmlChar(xml: string): boolean {
  for (let i = 0; i < xml.length; i += 1) {
    const code = xml.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      return true;
    }
  }
  return false;
}

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

const EXTENSION_MAP = new Map<string, StructuredFileFormat>([
  ["csv", "csv"],
  ["json", "json"],
  ["xlsx", "xlsx"],
  ["docx", "docx"],
  ["pptx", "pptx"],
]);

const PREDEFINED_XML_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);

/** Returns the structured format handled by this validator, or null for other file types. */
export function structuredFileFormatOf(
  filePath: string,
): StructuredFileFormat | null {
  const clean = filePath.trim().replaceAll("\\", "/");
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return EXTENSION_MAP.get(ext) ?? null;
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

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Single-pass, O(1)-memory RFC 4180 CSV validator. Validates quoting, column counts against the
 * header row, and non-empty data without retaining parsed rows or cell strings in memory.
 */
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

  let headerCols: number | null = null;
  let dataRows = 0;
  let hasDataValue = false;

  let rowCols = 0;
  let rowHasNonBlank = false;
  let rowLine = 1;
  let fieldStarted = false;
  let fieldHasNonBlank = false;
  let inQuotes = false;
  let justClosedQuote = false;
  let line = 1;

  const finishCell = () => {
    rowCols += 1;
    if (fieldHasNonBlank) rowHasNonBlank = true;
    fieldStarted = false;
    fieldHasNonBlank = false;
    justClosedQuote = false;
  };

  const finishRow = (): FileIntegrityResult | null => {
    finishCell();
    const cols = rowCols;
    const nonBlank = rowHasNonBlank;
    const thisRowLine = rowLine;
    rowCols = 0;
    rowHasNonBlank = false;
    rowLine = line;

    // Ignore completely blank single-column lines (including trailing newline at EOF).
    if (cols === 1 && !nonBlank) {
      return null;
    }

    if (headerCols === null) {
      if (!nonBlank) {
        return { ok: false, detail: "CSV 表头为空" };
      }
      headerCols = cols;
      return null;
    }

    if (cols !== headerCols) {
      return {
        ok: false,
        detail: `CSV 第 ${thisRowLine} 行列数与表头不一致（表头 ${headerCols} 列，该行 ${cols} 列）`,
      };
    }
    dataRows += 1;
    if (nonBlank) hasDataValue = true;
    return null;
  };

  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);

    if (inQuotes) {
      if (code === 0x22) {
        // `"`
        if (i + 1 < len && text.charCodeAt(i + 1) === 0x22) {
          fieldHasNonBlank = true;
          i += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        if (code === 0x0a) {
          line += 1;
        } else if (code === 0x0d) {
          if (i + 1 < len && text.charCodeAt(i + 1) === 0x0a) i += 1;
          line += 1;
        } else if (!isAsciiWhitespace(code) && text.charAt(i).trim() !== "") {
          fieldHasNonBlank = true;
        }
      }
      continue;
    }

    if (justClosedQuote) {
      if (code === 0x2c) {
        // `,`
        finishCell();
        continue;
      }
      if (code === 0x0a || code === 0x0d) {
        if (code === 0x0d && i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
          i += 1;
        }
        line += 1;
        const err = finishRow();
        if (err) return err;
        continue;
      }
      return {
        ok: false,
        detail: `CSV 第 ${rowLine} 行引号闭合后出现非法字符，请检查引号转义`,
      };
    }

    if (code === 0x22) {
      if (!fieldStarted) {
        inQuotes = true;
        fieldStarted = true;
        continue;
      }
      return {
        ok: false,
        detail: `CSV 第 ${rowLine} 行出现未转义引号，请将含引号的字段用双引号包裹并写成 ""`,
      };
    }

    if (code === 0x2c) {
      finishCell();
      continue;
    }

    if (code === 0x0a || code === 0x0d) {
      if (code === 0x0d && i + 1 < len && text.charCodeAt(i + 1) === 0x0a) {
        i += 1;
      }
      line += 1;
      const err = finishRow();
      if (err) return err;
      continue;
    }

    fieldStarted = true;
    if (!fieldHasNonBlank) {
      if (!isAsciiWhitespace(code) && text.charAt(i).trim() !== "") {
        fieldHasNonBlank = true;
      }
    }
  }

  if (inQuotes) {
    return {
      ok: false,
      detail: `CSV 第 ${rowLine} 行引号未闭合，文件可能被截断或格式损坏`,
    };
  }

  if (fieldStarted || rowCols > 0 || justClosedQuote) {
    const err = finishRow();
    if (err) return err;
  }

  if (headerCols === null) {
    return { ok: false, detail: "CSV 内容为空，没有任何有效数据行" };
  }
  if (dataRows === 0) {
    return { ok: false, detail: "CSV 只有表头没有数据行（空表）" };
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
  maxBytes: number = MAX_XML_ENTRY_BYTES,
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
  if (entry.uncompressedSize > maxBytes) {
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
      raw = inflateRawSync(payload, { maxOutputLength: maxBytes });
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

function isValidXmlCodePoint(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/**
 * Verifies every `&` in `xml[start..end)` is a well-formed predefined entity (`&amp;`, `&lt;`,
 * `&gt;`, `&quot;`, `&apos;`) or valid XML 1.0 numeric character reference. Scans strictly inside
 * `[start, end)` so total work across an entire document stays O(N).
 */
function hasValidXmlEntities(xml: string, start: number, end: number): boolean {
  for (let pos = start; pos < end; pos += 1) {
    if (xml.charCodeAt(pos) !== 0x26) continue; // `&`
    let semi = -1;
    const limit = Math.min(end, pos + 12);
    for (let k = pos + 1; k < limit; k += 1) {
      if (xml.charCodeAt(k) === 0x3b) {
        // `;`
        semi = k;
        break;
      }
    }
    if (semi === -1 || semi === pos + 1) return false;
    const ref = xml.slice(pos + 1, semi);
    if (ref.startsWith("#")) {
      let cp: number;
      if (ref.startsWith("#x") || ref.startsWith("#X")) {
        const hex = ref.slice(2);
        if (!/^[0-9A-Fa-f]{1,7}$/.test(hex)) return false;
        cp = Number.parseInt(hex, 16);
      } else {
        const dec = ref.slice(1);
        if (!/^[0-9]{1,8}$/.test(dec)) return false;
        cp = Number.parseInt(dec, 10);
      }
      if (!isValidXmlCodePoint(cp)) return false;
    } else if (!PREDEFINED_XML_ENTITIES.has(ref)) {
      return false;
    }
    pos = semi;
  }
  return true;
}

/** Checks that text slice `xml[start..end)` contains valid entities and no bare `]]>`. */
function isValidXmlText(xml: string, start: number, end: number): boolean {
  if (start >= end) return true;
  for (let k = start; k + 2 < end; k += 1) {
    if (
      xml.charCodeAt(k) === 0x5d &&
      xml.charCodeAt(k + 1) === 0x5d &&
      xml.charCodeAt(k + 2) === 0x3e
    ) {
      return false;
    }
  }
  return hasValidXmlEntities(xml, start, end);
}

/**
 * Minimal linear-time XML well-formedness check: verifies balanced element tags, valid entity
 * references in text nodes and quoted attribute values, properly closed comments/PI/CDATA, and
 * exactly one root element. Catches truncated or corrupt XML (including bare `&` in text/attrs)
 * without false positives on namespace prefixes, comments, CDATA, or attributes containing `>`.
 */
export function isWellFormedXml(xml: string): boolean {
  if (hasForbiddenXmlChar(xml)) return false;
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
    if (stack.length === 0) {
      if (lt > i && xml.slice(i, lt).trim().length > 0) return false;
    } else if (lt > i) {
      // Text content inside an element: bare `&` and `]]>` are forbidden by XML 1.0.
      if (!isValidXmlText(xml, i, lt)) return false;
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
      let j = lt + 2;
      while (j < n && !isAsciiWhitespace(xml.charCodeAt(j)) && xml[j] !== ">") {
        j += 1;
      }
      const name = xml.slice(lt + 2, j);
      if (!name || stack.length === 0 || stack.pop() !== name) return false;
      while (j < n && isAsciiWhitespace(xml.charCodeAt(j))) j += 1;
      if (j >= n || xml[j] !== ">") return false;
      i = j + 1;
      continue;
    }

    // Opening or self-closing tag `<name attr="val" ...>`
    if (sawRoot && stack.length === 0) return false;
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(xml.charAt(j))) j += 1;
    const name = xml.slice(lt + 1, j);
    if (!name || !/^[A-Za-z_][\w:.-]*$/.test(name)) return false;

    let selfClosing = false;
    let seenAttrs: Set<string> | null = null;
    while (j < n) {
      const wsStart = j;
      while (j < n && isAsciiWhitespace(xml.charCodeAt(j))) j += 1;
      const hadSpace = j > wsStart;
      if (j >= n) return false;

      const ch = xml.charAt(j);
      if (ch === ">") {
        break;
      }
      if (ch === "/") {
        if (xml.charAt(j + 1) !== ">") return false;
        selfClosing = true;
        j += 1;
        break;
      }
      // Every attribute after the tag name or previous attribute must be whitespace-separated.
      if (!hadSpace) return false;

      const attrStart = j;
      while (
        j < n &&
        !isAsciiWhitespace(xml.charCodeAt(j)) &&
        xml[j] !== "=" &&
        xml[j] !== ">" &&
        xml[j] !== "/"
      ) {
        j += 1;
      }
      const attrName = xml.slice(attrStart, j);
      if (!attrName || !/^[A-Za-z_:][\w:.-]*$/.test(attrName)) return false;
      seenAttrs ??= new Set();
      if (seenAttrs.has(attrName)) return false;
      seenAttrs.add(attrName);

      while (j < n && isAsciiWhitespace(xml.charCodeAt(j))) j += 1;
      if (j >= n || xml[j] !== "=") return false;
      j += 1;
      while (j < n && isAsciiWhitespace(xml.charCodeAt(j))) j += 1;

      const quote = xml.charAt(j);
      if (quote !== '"' && quote !== "'") return false;
      const valStart = j + 1;
      j = valStart;
      while (j < n && xml.charAt(j) !== quote) {
        if (xml.charAt(j) === "<") return false;
        j += 1;
      }
      if (j >= n) return false;
      if (!hasValidXmlEntities(xml, valStart, j)) return false;
      j += 1;
    }
    if (j >= n || xml[j] !== ">") return false;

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

type ArchiveBudget = { remaining: number };

type ReadXmlResult =
  | { ok: true; xml: string }
  | { ok: "budget_exceeded" }
  | { ok: false; detail: string };

function readXmlEntry(
  bytes: Uint8Array,
  entries: Map<string, ZipEntry>,
  name: string,
  budget: ArchiveBudget,
): ReadXmlResult {
  const entry = findEntry(entries, name);
  if (!entry) {
    return { ok: false, detail: `OOXML 缺少必要部件「${name}」` };
  }
  /*
   * 目录里写明解压后超过单个部件的检查上限：一张十几万行的工作表就是这么大，不是压缩炸弹。
   * 读不了就不查，和总预算用完一样算「没查完」；头信息写小、实际解压更大的，下面解压时照样挡回。
   */
  if (
    entry.uncompressedSize > MAX_XML_ENTRY_BYTES ||
    entry.uncompressedSize > budget.remaining
  ) {
    return { ok: "budget_exceeded" };
  }
  const raw = readZipEntryBytes(
    bytes,
    entry,
    Math.min(MAX_XML_ENTRY_BYTES, budget.remaining),
  );
  if (!raw.ok) return raw;
  budget.remaining -= raw.data.byteLength;
  const xml = decodeUtf8Strict(raw.data);
  if (xml === null || hasForbiddenXmlChar(xml)) {
    return {
      ok: false,
      detail: `OOXML 部件「${name}」不是有效的 UTF-8 XML（含非法控制字符或编码错误）`,
    };
  }
  if (!isWellFormedXml(xml)) {
    return { ok: false, detail: `OOXML 部件「${name}」XML 结构损坏或被截断` };
  }
  return { ok: true, xml };
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * Single-pass XML entity decoder covering both predefined named entities and decimal/hexadecimal
 * character references (`&#32;`, `&#xFFFD;`), avoiding double-unescaping.
 */
function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(
    /&(?:#[xX]([0-9A-Fa-f]{1,7})|#([0-9]{1,8})|(amp|lt|gt|quot|apos));/g,
    (
      full,
      hex: string | undefined,
      dec: string | undefined,
      named: string | undefined,
    ) => {
      if (named !== undefined) return NAMED_XML_ENTITIES[named] ?? full;
      const cp =
        hex !== undefined
          ? Number.parseInt(hex, 16)
          : dec !== undefined
            ? Number.parseInt(dec, 10)
            : -1;
      if (!isValidXmlCodePoint(cp)) return full;
      return String.fromCodePoint(cp);
    },
  );
}

/**
 * Linear-time extractor for text content inside elements whose local name matches `localTagPattern`
 * (e.g. `"t"` or `"v|t|f"`). Concatenates mixed plain text (entity-decoded) and `<![CDATA[...]]>`
 * segments while ignoring comments inside each matching element.
 */
function extractTagTexts(xml: string, localTagPattern: string): string[] {
  const wanted = new Set(localTagPattern.split("|"));
  const values: string[] = [];
  let pos = 0;
  const n = xml.length;

  while (pos < n) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;
    const next = xml.charAt(lt + 1);
    if (next === "/" || next === "!" || next === "?") {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4);
        if (end === -1) break;
        pos = end + 3;
      } else if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9);
        if (end === -1) break;
        pos = end + 3;
      } else {
        const gt = xml.indexOf(">", lt + 2);
        if (gt === -1) break;
        pos = gt + 1;
      }
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < n && !/[\s/>]/.test(xml.charAt(nameEnd))) nameEnd += 1;
    const fullName = xml.slice(lt + 1, nameEnd);
    const gt = findTagEnd(xml, lt);
    if (gt === -1) break;

    if (!wanted.has(localNameOf(fullName)) || xml.charAt(gt - 1) === "/") {
      pos = gt + 1;
      continue;
    }

    // Collect every text node and CDATA section until the matching closing tag `</fullName>`.
    let innerPos = gt + 1;
    let depth = 1;
    let text = "";
    while (innerPos < n && depth > 0) {
      const nextLt = xml.indexOf("<", innerPos);
      if (nextLt === -1) {
        text += decodeXmlEntities(xml.slice(innerPos));
        innerPos = n;
        break;
      }
      if (nextLt > innerPos) {
        text += decodeXmlEntities(xml.slice(innerPos, nextLt));
      }
      if (xml.startsWith("<![CDATA[", nextLt)) {
        const end = xml.indexOf("]]>", nextLt + 9);
        if (end === -1) {
          innerPos = n;
          break;
        }
        text += xml.slice(nextLt + 9, end);
        innerPos = end + 3;
        continue;
      }
      if (xml.startsWith("<!--", nextLt)) {
        const end = xml.indexOf("-->", nextLt + 4);
        if (end === -1) {
          innerPos = n;
          break;
        }
        innerPos = end + 3;
        continue;
      }
      if (xml.startsWith("<?", nextLt)) {
        const end = xml.indexOf("?>", nextLt + 2);
        if (end === -1) {
          innerPos = n;
          break;
        }
        innerPos = end + 2;
        continue;
      }
      if (xml.charAt(nextLt + 1) === "/") {
        const closeGt = xml.indexOf(">", nextLt + 2);
        if (closeGt === -1) {
          innerPos = n;
          break;
        }
        depth -= 1;
        innerPos = closeGt + 1;
        continue;
      }
      const childGt = findTagEnd(xml, nextLt);
      if (childGt === -1) {
        innerPos = n;
        break;
      }
      if (xml.charAt(childGt - 1) !== "/") depth += 1;
      innerPos = childGt + 1;
    }

    values.push(text);
    pos = innerPos;
  }
  return values;
}

function parseSharedStrings(xml: string): string[] {
  // Each `<si>` entry in sharedStrings.xml may hold one `<t>` or multiple `<r><t>` rich-text runs.
  const items: string[] = [];
  const siRe =
    /<(?:[A-Za-z_][\w.-]*:)?si(?:\s[^>]*)?(?:(\/>)|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?si>)/g;
  for (const match of xml.matchAll(siRe)) {
    if (match[1]) {
      items.push("");
    } else {
      const runs = extractTagTexts(match[2] ?? "", "t");
      items.push(runs.join(""));
    }
  }
  return items;
}

/** Finds the closing `>` of a start tag beginning at `tagStart`, respecting quoted attributes. */
function findTagEnd(xml: string, tagStart: number): number {
  let quote: string | null = null;
  for (let i = tagStart + 1; i < xml.length; i += 1) {
    const ch = xml.charAt(i);
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function localNameOf(tagName: string): string {
  const colon = tagName.indexOf(":");
  return colon === -1 ? tagName : tagName.slice(colon + 1);
}

/**
 * Linear-time scan for populated cells in an XLSX worksheet XML. Distinguishes self-closing
 * formatted empty cells (`<c r="A1" s="1"/>`) so sheets with tens of thousands of blank styled
 * cells never trigger quadratic regex backtracking.
 */
function worksheetHasData(
  xml: string,
  sharedStrings: string[] | null,
): boolean {
  let pos = 0;
  const n = xml.length;
  while (pos < n) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;
    const next = xml.charAt(lt + 1);
    if (next === "/" || next === "!" || next === "?") {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4);
        if (end === -1) break;
        pos = end + 3;
      } else if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9);
        if (end === -1) break;
        pos = end + 3;
      } else {
        const gt = xml.indexOf(">", lt + 2);
        if (gt === -1) break;
        pos = gt + 1;
      }
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < n && !/[\s/>]/.test(xml.charAt(nameEnd))) nameEnd += 1;
    const fullName = xml.slice(lt + 1, nameEnd);
    const gt = findTagEnd(xml, lt);
    if (gt === -1) break;

    if (localNameOf(fullName) !== "c" || xml.charAt(gt - 1) === "/") {
      pos = gt + 1;
      continue;
    }

    const attrs = xml.slice(nameEnd, gt);
    const closeTag = `</${fullName}>`;
    const closeIdx = xml.indexOf(closeTag, gt + 1);
    if (closeIdx === -1) break;

    const inner = xml.slice(gt + 1, closeIdx);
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
    } else {
      const texts = extractTagTexts(inner, "v|t|f");
      if (texts.some((t) => t.trim().length > 0)) return true;
    }
    pos = closeIdx + closeTag.length;
  }
  return false;
}

/**
 * Checks whether a single `<p:sp>...</p:sp>` shape block represents a visible native vector shape
 * (as opposed to an unstyled empty text placeholder from a slide layout).
 */
function isVisibleNativeShape(shapeInnerXml: string): boolean {
  const isPlaceholder = /<(?:[A-Za-z_][\w.-]*:)?ph\b/.test(shapeInnerXml);

  // Extract `<p:spPr>...</p:spPr>` if present (ignoring self-closing `<p:spPr/>`).
  const spPrMatch =
    /<(?:[A-Za-z_][\w.-]*:)?spPr(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?spPr>/.exec(
      shapeInnerXml,
    );
  const spPr = spPrMatch?.[1] ?? "";

  const hasExplicitFill =
    /<(?:[A-Za-z_][\w.-]*:)?(?:solidFill|gradFill|pattFill|blipFill)\b/.test(
      spPr,
    );
  const hasVisibleStroke = (() => {
    const lnMatch =
      /<(?:[A-Za-z_][\w.-]*:)?ln(?:\s[^>]*)?(?:(\/>)|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?ln>)/.exec(
        spPr,
      );
    if (!lnMatch) return false;
    if (lnMatch[1]) return true;
    return !/<(?:[A-Za-z_][\w.-]*:)?noFill\b/.test(lnMatch[2] ?? "");
  })();
  const hasGeometry = /<(?:[A-Za-z_][\w.-]*:)?(?:prstGeom|custGeom)\b/.test(
    spPr,
  );

  if (isPlaceholder) {
    // An empty text placeholder only counts as visual content if explicitly styled with fill/stroke.
    return hasExplicitFill || hasVisibleStroke;
  }
  if (hasExplicitFill || hasVisibleStroke) return true;
  if (hasGeometry && !/<(?:[A-Za-z_][\w.-]*:)?noFill\b/.test(spPr)) {
    return true;
  }
  return false;
}

/** Linear-time check for visible non-text visuals on a PPTX slide (images, tables, charts, connectors, native shapes). */
function slideHasVisualContent(slideXml: string): boolean {
  if (
    /<(?:[A-Za-z_][\w.-]*:)?(?:pic|tbl|graphic|blip|cxnSp)\b/.test(slideXml)
  ) {
    return true;
  }

  let pos = 0;
  const n = slideXml.length;
  while (pos < n) {
    const lt = slideXml.indexOf("<", pos);
    if (lt === -1) break;
    const next = slideXml.charAt(lt + 1);
    if (next === "/" || next === "!" || next === "?") {
      if (slideXml.startsWith("<!--", lt)) {
        const end = slideXml.indexOf("-->", lt + 4);
        if (end === -1) break;
        pos = end + 3;
      } else if (slideXml.startsWith("<![CDATA[", lt)) {
        const end = slideXml.indexOf("]]>", lt + 9);
        if (end === -1) break;
        pos = end + 3;
      } else {
        const gt = slideXml.indexOf(">", lt + 2);
        if (gt === -1) break;
        pos = gt + 1;
      }
      continue;
    }

    let nameEnd = lt + 1;
    while (nameEnd < n && !/[\s/>]/.test(slideXml.charAt(nameEnd))) {
      nameEnd += 1;
    }
    const fullName = slideXml.slice(lt + 1, nameEnd);
    const gt = findTagEnd(slideXml, lt);
    if (gt === -1) break;

    if (localNameOf(fullName) !== "sp" || slideXml.charAt(gt - 1) === "/") {
      pos = gt + 1;
      continue;
    }

    const closeTag = `</${fullName}>`;
    const closeIdx = slideXml.indexOf(closeTag, gt + 1);
    if (closeIdx === -1) break;

    if (isVisibleNativeShape(slideXml.slice(gt + 1, closeIdx))) {
      return true;
    }
    pos = closeIdx + closeTag.length;
  }
  return false;
}

function compareNaturalPaths(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function validateOoxml(
  bytes: Uint8Array,
  format: "xlsx" | "docx" | "pptx",
): FileIntegrityResult {
  const zip = parseZipDirectory(bytes);
  if (!zip.ok) return zip;
  const { entries } = zip;
  const budget: ArchiveBudget = { remaining: MAX_ARCHIVE_DECOMPRESS_BYTES };

  const contentTypes = readXmlEntry(
    bytes,
    entries,
    "[Content_Types].xml",
    budget,
  );
  if (contentTypes.ok === false) return contentTypes;
  if (contentTypes.ok === "budget_exceeded") return UNCHECKED;

  if (format === "xlsx") {
    const workbook = readXmlEntry(bytes, entries, "xl/workbook.xml", budget);
    if (workbook.ok === false) return workbook;
    if (workbook.ok === "budget_exceeded") return UNCHECKED;
    if (!/<(?:[A-Za-z_][\w.-]*:)?sheet\b/.test(workbook.xml)) {
      return { ok: false, detail: "XLSX 工作簿中没有定义任何工作表" };
    }

    const sheetNames = [...entries.keys()]
      .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name))
      .sort(compareNaturalPaths);
    if (sheetNames.length === 0) {
      return {
        ok: false,
        detail: "XLSX 缺少工作表文件（xl/worksheets/*.xml）",
      };
    }

    let truncated = sheetNames.length > MAX_OOXML_PARTS_CHECKED;
    let sharedStrings: string[] | null = null;
    if (findEntry(entries, "xl/sharedStrings.xml")) {
      const ss = readXmlEntry(bytes, entries, "xl/sharedStrings.xml", budget);
      if (ss.ok === false) return ss;
      if (ss.ok === "budget_exceeded") {
        truncated = true;
      } else {
        sharedStrings = parseSharedStrings(ss.xml);
        if (
          ss.xml.includes("\uFFFD") ||
          sharedStrings.some((item) => item.includes("\uFFFD"))
        ) {
          return {
            ok: false,
            detail:
              "XLSX 共享字符串表包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成",
          };
        }
      }
    }

    let anyCellData = false;
    for (const sheetName of sheetNames.slice(0, MAX_OOXML_PARTS_CHECKED)) {
      const sheet = readXmlEntry(bytes, entries, sheetName, budget);
      if (sheet.ok === false) return sheet;
      if (sheet.ok === "budget_exceeded") {
        truncated = true;
        break;
      }
      if (
        sheet.xml.includes("\uFFFD") ||
        /&#(?:0*65533|[xX]0*[fF]{3}[dD]);/.test(sheet.xml)
      ) {
        return {
          ok: false,
          detail: `XLSX 工作表「${sheetName}」包含乱码替换字符（U+FFFD），请按 UTF-8 重新生成`,
        };
      }
      if (!anyCellData && worksheetHasData(sheet.xml, sharedStrings)) {
        anyCellData = true;
      }
    }

    if (!anyCellData && !truncated) {
      return {
        ok: false,
        detail: "XLSX 工作簿没有任何有效单元格数据（空表）",
      };
    }
    return truncated ? UNCHECKED : { ok: true };
  }

  if (format === "docx") {
    const doc = readXmlEntry(bytes, entries, "word/document.xml", budget);
    if (doc.ok === false) return doc;
    if (doc.ok === "budget_exceeded") return UNCHECKED;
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
  const pres = readXmlEntry(bytes, entries, "ppt/presentation.xml", budget);
  if (pres.ok === false) return pres;
  if (pres.ok === "budget_exceeded") return UNCHECKED;
  const slideNames = [...entries.keys()]
    .filter((name) => /^ppt\/slides\/[^/]+\.xml$/i.test(name))
    .sort(compareNaturalPaths);
  if (slideNames.length === 0) {
    return { ok: false, detail: "PPTX 演示文稿没有包含任何幻灯片" };
  }

  let truncated = slideNames.length > MAX_OOXML_PARTS_CHECKED;
  let anySlideContent = false;
  for (const slideName of slideNames.slice(0, MAX_OOXML_PARTS_CHECKED)) {
    const slide = readXmlEntry(bytes, entries, slideName, budget);
    if (slide.ok === false) return slide;
    if (slide.ok === "budget_exceeded") {
      truncated = true;
      break;
    }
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
        slideHasVisualContent(slide.xml))
    ) {
      anySlideContent = true;
    }
  }

  if (!anySlideContent && !truncated) {
    return { ok: false, detail: "PPTX 演示文稿所有幻灯片内容均为空" };
  }
  return truncated ? UNCHECKED : { ok: true };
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
