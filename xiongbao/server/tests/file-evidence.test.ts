import { describe, expect, test } from "bun:test";
import { crc32, deflateRawSync } from "node:zlib";
import { formatWorkspaceFileFailures } from "../src/tasks/evidence-gate";
import {
  checkWorkspaceFiles,
  createGatewayFileReader,
  type FileContentReader,
  type FileProbe,
  type FileReader,
  readBoundedStream,
  verifyWorkspaceFiles,
} from "../src/tasks/file-evidence";
import {
  isWellFormedXml,
  MAX_STRUCTURED_FILE_BYTES,
  structuredFileFormatOf,
  validateStructuredFile,
} from "../src/tasks/file-integrity";

const base = { tenantId: "t", agentId: "a" };
const utf8 = (text: string) => new TextEncoder().encode(text);

/** Builds a real standards-compliant ZIP archive (stored or deflated) for OOXML tests. */
function buildZip(
  entries: Record<string, string | Uint8Array>,
  options: {
    deflate?: boolean;
    corruptCrcFor?: string;
    /** Writes this uncompressed size into both headers instead of the real one. */
    declaredSizeFor?: { name: string; size: number };
  } = {},
): Uint8Array {
  const deflate = options.deflate ?? true;
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = utf8(name);
    const raw = typeof content === "string" ? utf8(content) : content;
    const compressed = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const checksum =
      (crc32(raw) >>> 0) ^ (options.corruptCrcFor === name ? 0xffffffff : 0);
    const declared =
      options.declaredSizeFor?.name === name
        ? options.declaredSizeFor.size
        : raw.length;

    const local = new Uint8Array(30 + nameBytes.length + compressed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, declared, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(compressed, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, declared, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, Object.keys(entries).length, true);
  ev.setUint16(10, Object.keys(entries).length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';

describe("verifyWorkspaceFiles", () => {
  test("missing vs empty; device seat unverified", async () => {
    const probe: FileProbe = async ({ path }) =>
      path === "a"
        ? { kind: "file", bytes: 5 }
        : path === "z"
          ? { kind: "file", bytes: 0 }
          : "absent";
    expect(
      (await verifyWorkspaceFiles({ ...base, paths: ["a", "z", "n"], probe }))
        .failures,
    ).toEqual([
      { path: "z", reason: "empty" },
      { path: "n", reason: "missing" },
    ]);
    expect(
      (
        await verifyWorkspaceFiles({
          ...base,
          paths: ["a"],
          probe: async () => null,
        })
      ).unverified,
    ).toEqual(["a"]);
  });

  test("a folder counts as existing even with size zero", async () => {
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["site"],
      probe: async () => ({ kind: "folder", bytes: 0 }),
    });
    expect(result).toEqual({ failures: [], unverified: [] });
  });

  test("a probe that throws leaves the path unverified, not failed", async () => {
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["a"],
      probe: async () => {
        throw new Error("computer asleep");
      },
    });
    expect(result).toEqual({ failures: [], unverified: ["a"] });
  });

  test("probes at most four at a time", async () => {
    let running = 0;
    let peak = 0;
    const probe: FileProbe = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { kind: "file", bytes: 1 };
    };
    const paths = Array.from({ length: 12 }, (_, index) => `f${index}`);
    await verifyWorkspaceFiles({ ...base, paths, probe });
    expect(peak).toBe(4);
  });

  test("validates Office files with reader, skips other files, and marks oversized or unreadable Office files unverified", async () => {
    const readPaths: string[] = [];
    const goodDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>审计报告正文</w:t></w:r></w:p></w:body></w:document>',
    });
    const probe: FileProbe = async ({ path }) =>
      path === "huge.xlsx"
        ? { kind: "file", bytes: MAX_STRUCTURED_FILE_BYTES + 1 }
        : { kind: "file", bytes: 64 };
    const reader: FileContentReader = async ({ path }) => {
      readPaths.push(path);
      if (path === "good.docx") return goodDocx;
      if (path === "bad.pptx") return utf8("not a zip archive");
      return null;
    };

    const result = await verifyWorkspaceFiles({
      ...base,
      paths: [
        "notes.md",
        "huge.xlsx",
        "unreadable.docx",
        "good.docx",
        "bad.pptx",
      ],
      probe,
      reader,
    });
    expect(readPaths.sort()).toEqual([
      "bad.pptx",
      "good.docx",
      "unreadable.docx",
    ]);
    expect(result.unverified).toEqual(["huge.xlsx", "unreadable.docx"]);
    expect(result.failures).toEqual([
      expect.objectContaining({ path: "bad.pptx", reason: "invalid" }),
    ]);
  });

  test("reader failure leaves an Office file unverified instead of falsely bouncing", async () => {
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["summary.xlsx"],
      probe: async () => ({ kind: "file", bytes: 32 }),
      reader: async () => {
        throw new Error("transient disconnect");
      },
    });
    expect(result).toEqual({ failures: [], unverified: ["summary.xlsx"] });
  });

  test("CSV and JSON are left to the delivery format check; only Office files are read here", async () => {
    const readPaths: string[] = [];
    const result = await verifyWorkspaceFiles({
      ...base,
      paths: ["gbk.csv", "broken.json", "report.docx"],
      probe: async () => ({ kind: "file", bytes: 64 }),
      reader: async ({ path }) => {
        readPaths.push(path);
        return null;
      },
    });
    expect(readPaths).toEqual(["report.docx"]);
    expect(result).toEqual({ failures: [], unverified: ["report.docx"] });
  });
});

describe("validateStructuredFile", () => {
  test("recognizes supported extensions case-insensitively and ignores others including prototype keys", () => {
    expect(structuredFileFormatOf("reports/ORDER.CSV")).toBe("csv");
    expect(structuredFileFormatOf("data/out.Json")).toBe("json");
    expect(structuredFileFormatOf("dir\\sheet.XLSX")).toBe("xlsx");
    expect(structuredFileFormatOf("doc.docx")).toBe("docx");
    expect(structuredFileFormatOf("deck.pptx")).toBe("pptx");
    expect(structuredFileFormatOf("README.md")).toBeNull();
    expect(structuredFileFormatOf(".csv")).toBeNull();
    expect(structuredFileFormatOf("report.constructor")).toBeNull();
    expect(structuredFileFormatOf("report.__proto__")).toBeNull();
    expect(structuredFileFormatOf("report.toString")).toBeNull();
    expect(validateStructuredFile("report.constructor", utf8("plain"))).toEqual(
      { ok: true },
    );
  });

  test("JSON: accepts valid UTF-8 / BOM JSON and rejects corrupt, blank, or non-UTF8 JSON", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{"地区":"广东"}')]);
    expect(validateStructuredFile("a.json", bom)).toEqual({ ok: true });
    expect(validateStructuredFile("a.json", utf8("[]"))).toEqual({ ok: true });

    expect(validateStructuredFile("a.json", utf8("   \n\t ")).ok).toBe(false);
    expect(validateStructuredFile("a.json", utf8('{"a": 1')).ok).toBe(false);
    expect(
      validateStructuredFile("a.json", new Uint8Array([0xff, 0xfe, 0x7b])).ok,
    ).toBe(false);
    expect(validateStructuredFile("a.json", utf8('{"a":"\u0000"}')).ok).toBe(
      false,
    );
  });

  test("CSV: accepts UTF-8 BOM, quotes, escaped quotes, CRLF, and embedded newlines", () => {
    const good =
      '\uFEFF地区,笔数,金额,备注\r\n广东,2,130.00,"包含,逗号与""引号"""\r\n江苏,1,80.00,"两行\r\n备注"\r\n';
    expect(
      validateStructuredFile("audit-orders-summary.csv", utf8(good)),
    ).toEqual({ ok: true });
  });

  test("CSV: rejects header-only empty table, blank data rows, column mismatch, bad quotes, and mojibake", () => {
    const headerOnly = validateStructuredFile(
      "out.csv",
      utf8("地区,笔数,金额\n"),
    );
    expect(headerOnly.ok).toBe(false);
    if (!headerOnly.ok) expect(headerOnly.detail).toContain("空表");

    const blankRows = validateStructuredFile("out.csv", utf8("a,b\n,\n , \n"));
    expect(blankRows.ok).toBe(false);

    const mismatch = validateStructuredFile(
      "out.csv",
      utf8("地区,笔数,金额\n广东,2,130.00\n江苏,1\n"),
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.detail).toContain("第 3 行");

    const unclosedQuote = validateStructuredFile(
      "out.csv",
      utf8('a,b\n"unclosed,1\n'),
    );
    expect(unclosedQuote.ok).toBe(false);
    if (!unclosedQuote.ok) expect(unclosedQuote.detail).toContain("引号未闭合");

    const badQuoteAfterClose = validateStructuredFile(
      "out.csv",
      utf8('a,b\n"ok"oops,1\n'),
    );
    expect(badQuoteAfterClose.ok).toBe(false);

    const invalidUtf8 = validateStructuredFile(
      "out.csv",
      new Uint8Array([0xb9, 0xe3, 0xb6, 0xab, 0x2c, 0x31]), // GBK bytes
    );
    expect(invalidUtf8.ok).toBe(false);

    const replacement = validateStructuredFile(
      "out.csv",
      utf8("地区,金额\n\uFFFD东,130.00\n"),
    );
    expect(replacement.ok).toBe(false);
    if (!replacement.ok) expect(replacement.detail).toContain("U+FFFD");
  });

  test("XLSX: accepts valid workbooks (numeric, inline string, shared strings) and rejects empty or corrupt archives", () => {
    const validShared = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="汇总" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/sharedStrings.xml":
        '<?xml version="1.0"?><sst><si><t>广东</t></si></sst>',
      "xl/worksheets/sheet1.xml":
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>130.00</v></c></row></sheetData></worksheet>',
    });
    expect(validateStructuredFile("summary.xlsx", validShared)).toEqual({
      ok: true,
    });

    const validPrefixed = buildZip(
      {
        "[Content_Types].xml": CONTENT_TYPES,
        "xl/workbook.xml":
          '<?xml version="1.0"?><x:workbook><x:sheets><x:sheet name="S1" sheetId="1"/></x:sheets></x:workbook>',
        "xl/worksheets/Sheet1.xml":
          '<?xml version="1.0"?><x:worksheet><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>ok</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>',
      },
      { deflate: false },
    );
    expect(validateStructuredFile("summary.xlsx", validPrefixed)).toEqual({
      ok: true,
    });

    const emptySheet = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml":
        '<?xml version="1.0"?><worksheet><sheetData/></worksheet>',
    });
    const emptyRes = validateStructuredFile("empty.xlsx", emptySheet);
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.detail).toContain("空表");

    const badCrc = buildZip(
      {
        "[Content_Types].xml": CONTENT_TYPES,
        "xl/workbook.xml":
          '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
        "xl/worksheets/sheet1.xml":
          '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
      },
      { corruptCrcFor: "xl/worksheets/sheet1.xml" },
    );
    const crcRes = validateStructuredFile("corrupt.xlsx", badCrc);
    expect(crcRes.ok).toBe(false);
    if (!crcRes.ok) expect(crcRes.detail).toContain("CRC");

    const fakeXlsx = validateStructuredFile("fake.xlsx", utf8("not a zip"));
    expect(fakeXlsx.ok).toBe(false);

    const truncatedXml = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml": '<?xml version="1.0"?><worksheet><sheetData>',
    });
    expect(validateStructuredFile("broken.xlsx", truncatedXml).ok).toBe(false);
  });

  test("DOCX: accepts text or media documents and rejects blank body or mojibake", () => {
    const validDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>审计报告正文</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("report.docx", validDocx)).toEqual({
      ok: true,
    });

    const mixedCdataDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello<![CDATA[ World]]></w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("mixed-cdata.docx", mixedCdataDocx)).toEqual({
      ok: true,
    });

    const cdataMojibakeDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello<![CDATA[\uFFFD]]></w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("cdata-bad.docx", cdataMojibakeDocx).ok).toBe(
      false,
    );

    const mediaDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:drawing/></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("chart.docx", mediaDocx)).toEqual({
      ok: true,
    });

    const emptyDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>   </w:t></w:r></w:p></w:body></w:document>',
    });
    const emptyRes = validateStructuredFile("blank.docx", emptyDocx);
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.detail).toContain("正文为空");

    const mojibakeDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>乱码\uFFFD</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("bad.docx", mojibakeDocx).ok).toBe(false);
  });

  test("PPTX: accepts decks with slide text or visuals and rejects empty decks or blank slides", () => {
    const validPptx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
      "ppt/slides/slide1.xml":
        '<?xml version="1.0"?><p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>季度汇报</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    });
    expect(validateStructuredFile("deck.pptx", validPptx)).toEqual({
      ok: true,
    });

    const noSlides = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
    });
    const noSlidesRes = validateStructuredFile("empty.pptx", noSlides);
    expect(noSlidesRes.ok).toBe(false);
    if (!noSlidesRes.ok) expect(noSlidesRes.detail).toContain("幻灯片");

    const blankSlide = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
      "ppt/slides/slide1.xml":
        '<?xml version="1.0"?><p:sld><p:cSld><p:spTree/></p:cSld></p:sld>',
    });
    expect(validateStructuredFile("blank.pptx", blankSlide).ok).toBe(false);
  });

  test("isWellFormedXml handles attributes containing > and validates XML entity references", () => {
    expect(isWellFormedXml('<root attr="a > b"><child/></root>')).toBe(true);
    expect(
      isWellFormedXml(
        '<root attr="A &amp; B"><!-- raw & ok --><![CDATA[raw & ok]]>Sales &amp; &#x4E2D;&#20013;</root>',
      ),
    ).toBe(true);
    expect(isWellFormedXml("<root>Sales & Marketing</root>")).toBe(false);
    expect(isWellFormedXml('<root attr="Sales & Marketing"/>')).toBe(false);
    expect(isWellFormedXml("<root>&unknown;</root>")).toBe(false);
    expect(isWellFormedXml("<root>&#0;</root>")).toBe(false);
    expect(isWellFormedXml("<root><a></b></root>")).toBe(false);
    expect(isWellFormedXml("<root><child>")).toBe(false);
    expect(isWellFormedXml("<a/><b/>")).toBe(false);
  });

  test("DOCX rejects unescaped ampersands, unquoted attributes, and numeric-entity blank or U+FFFD text", () => {
    const malformedDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Sales & Marketing</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("bad-entity.docx", malformedDocx).ok).toBe(
      false,
    );

    const unquotedAttrDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t bad=oops>Hello</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("bad-attr.docx", unquotedAttrDocx).ok).toBe(
      false,
    );

    expect(isWellFormedXml('<root a="1"b="2"/>')).toBe(false);
    expect(isWellFormedXml('<root a="1" a="2"/>')).toBe(false);
    expect(isWellFormedXml("<root></root extra>")).toBe(false);

    const entitySpacesDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>&#32;&#x20;</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(
      validateStructuredFile("entity-spaces.docx", entitySpacesDocx).ok,
    ).toBe(false);

    const entityReplacementDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>&#xFFFD;</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(
      validateStructuredFile("entity-fffd.docx", entityReplacementDocx).ok,
    ).toBe(false);

    const entityReplacementXlsx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/sharedStrings.xml":
        '<?xml version="1.0"?><sst><si><t>&#xFFFD;</t></si></sst>',
      "xl/worksheets/sheet1.xml":
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>',
    });
    expect(
      validateStructuredFile("entity-fffd.xlsx", entityReplacementXlsx).ok,
    ).toBe(false);

    const forbiddenCtrlDocx = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml":
        '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello\u0001World</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(validateStructuredFile("ctrl-char.docx", forbiddenCtrlDocx).ok).toBe(
      false,
    );
    expect(isWellFormedXml("<root>\u000B</root>")).toBe(false);
    expect(isWellFormedXml("<root>\uFFFE</root>")).toBe(false);
  });

  test("XLSX enforces cumulative decompression budget across many highly compressible worksheets", () => {
    const bigText = "A".repeat(4 * 1024 * 1024);
    const sheetXml = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${bigText}</t></is></c></row></sheetData></worksheet>`;
    const entries: Record<string, string> = {
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
    };
    for (let i = 1; i <= 50; i += 1) {
      entries[`xl/worksheets/sheet${i}.xml`] = sheetXml;
    }
    const zip = buildZip(entries);
    const started = performance.now();
    const res = validateStructuredFile("compressible.xlsx", zip);
    const elapsedMs = performance.now() - started;
    // 预算用完、后面的工作表没看：不判坏，但标成没查完（交付前审计 F06）。
    expect(res).toEqual({ ok: true, unchecked: true });
    expect(elapsedMs).toBeLessThan(1000);
  });

  test("XLSX: a worksheet too large to inspect is left unchecked, not refused", () => {
    // 约 12 万行的真实报表，sheet1.xml 解压后 30 多 MB：一张大表不是压缩炸弹。
    const rows = Array.from(
      { length: 1_200 },
      (_, i) =>
        `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${"x".repeat(9_000)}</t></is></c></row>`,
    ).join("");
    const big = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`,
    });
    expect(validateStructuredFile("big-report.xlsx", big)).toEqual({
      ok: true,
      unchecked: true,
    });
  });

  test("a workbook whose sheet is too large to inspect lands in the receipt as unverified", async () => {
    const rows = Array.from(
      { length: 1_200 },
      (_, i) =>
        `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${"x".repeat(9_000)}</t></is></c></row>`,
    ).join("");
    const big = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>${rows}</sheetData></worksheet>`,
    });
    const path = "big-report.xlsx";
    expect(big.byteLength).toBeLessThan(MAX_STRUCTURED_FILE_BYTES);
    const receipt = await verifyWorkspaceFiles({
      ...base,
      paths: [path],
      probe: async () => ({ kind: "file", bytes: big.byteLength }),
      reader: async () => big,
    });
    expect(receipt).toEqual({ failures: [], unverified: [path] });
  });

  test("a small, fully inspected workbook is not marked unverified", async () => {
    const small = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml":
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
    });
    expect(validateStructuredFile("small.xlsx", small)).toEqual({ ok: true });
    const receipt = await verifyWorkspaceFiles({
      ...base,
      paths: ["small.xlsx"],
      probe: async () => ({ kind: "file", bytes: small.byteLength }),
      reader: async () => small,
    });
    expect(receipt).toEqual({ failures: [], unverified: [] });
  });

  test("DOCX: a document body too large to inspect is left unchecked, not refused", () => {
    const paragraphs =
      `<w:p><w:r><w:t>${"正文".repeat(3_000)}</w:t></w:r></w:p>`.repeat(1_000);
    const big = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "word/document.xml": `<?xml version="1.0"?><w:document><w:body>${paragraphs}</w:body></w:document>`,
    });
    expect(validateStructuredFile("big.docx", big)).toEqual({
      ok: true,
      unchecked: true,
    });
  });

  test("XLSX: a part that inflates past what its header declares is still refused", () => {
    const sheet = `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${"A".repeat(12 * 1024 * 1024)}</t></is></c></row></sheetData></worksheet>`;
    const bomb = buildZip(
      {
        "[Content_Types].xml": CONTENT_TYPES,
        "xl/workbook.xml":
          '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
        "xl/worksheets/sheet1.xml": sheet,
      },
      { declaredSizeFor: { name: "xl/worksheets/sheet1.xml", size: 1_024 } },
    );
    expect(validateStructuredFile("bomb.xlsx", bomb).ok).toBe(false);
  });

  test("XLSX scans 30,000 self-closing formatted empty cells in linear time", () => {
    const emptyCells = '<c r="A1" s="1"/>'.repeat(30_000);
    const largeEmpty = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1">${emptyCells}</row></sheetData></worksheet>`,
    });
    const started = performance.now();
    const res = validateStructuredFile("styled-empty.xlsx", largeEmpty);
    const elapsedMs = performance.now() - started;
    expect(res.ok).toBe(false);
    expect(elapsedMs).toBeLessThan(1000);
  });

  test("XLSX with >100 worksheets does not falsely reject when data is beyond the 100-part inspection cap", () => {
    const entries: Record<string, string> = {
      "[Content_Types].xml": CONTENT_TYPES,
      "xl/workbook.xml":
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
    };
    for (let i = 1; i <= 101; i += 1) {
      entries[`xl/worksheets/sheet${i}.xml`] =
        i === 101
          ? '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>'
          : '<?xml version="1.0"?><worksheet><sheetData/></worksheet>';
    }
    const res = validateStructuredFile("many-sheets.xlsx", buildZip(entries));
    expect(res).toEqual({ ok: true, unchecked: true });
  });

  test("PPTX recognizes visible native vector shapes and connectors while still rejecting empty placeholders", () => {
    const nativeRectDeck = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
      "ppt/slides/slide1.xml":
        '<?xml version="1.0"?><p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Rect 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="1F4E79"/></a:solidFill></p:spPr></p:sp></p:spTree></p:cSld></p:sld>',
    });
    expect(validateStructuredFile("shapes.pptx", nativeRectDeck)).toEqual({
      ok: true,
    });

    const connectorDeck = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
      "ppt/slides/slide1.xml":
        '<?xml version="1.0"?><p:sld><p:cSld><p:spTree><p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="Line 1"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:ln w="12700"/></p:spPr></p:cxnSp></p:spTree></p:cSld></p:sld>',
    });
    expect(validateStructuredFile("connectors.pptx", connectorDeck)).toEqual({
      ok: true,
    });

    const emptyPlaceholderDeck = buildZip({
      "[Content_Types].xml": CONTENT_TYPES,
      "ppt/presentation.xml":
        '<?xml version="1.0"?><p:presentation><p:sldIdLst/></p:presentation>',
      "ppt/slides/slide1.xml":
        '<?xml version="1.0"?><p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:p/></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    });
    expect(
      validateStructuredFile("placeholder-only.pptx", emptyPlaceholderDeck).ok,
    ).toBe(false);
  });

  test("CSV validates large single-column files in streaming O(1) memory without retaining rows", () => {
    const body = `header\n${"a\n".repeat(500_000)}`;
    const started = performance.now();
    const res = validateStructuredFile("large.csv", utf8(body));
    const elapsedMs = performance.now() - started;
    expect(res).toEqual({ ok: true });
    expect(elapsedMs).toBeLessThan(1000);
  });
});

describe("readBoundedStream & createGatewayFileReader", () => {
  test("cancels stream immediately when payload exceeds maxBytes", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readBoundedStream(stream, 100)).toBeNull();
    expect(cancelled).toBe(true);
  });

  test("createGatewayFileReader cancels oversized download without draining and returns bytes when within limit", async () => {
    let cancelled = false;
    const reader = createGatewayFileReader({
      seatFor: async () => ({}) as never,
      serveFile: async (_seat, { path }) => {
        if (path === "missing.csv") return null;
        if (path === "huge.csv") {
          return {
            bytes: 1000,
            body: new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
          };
        }
        return {
          bytes: 5,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(utf8("a,b\n1"));
              controller.close();
            },
          }),
        };
      },
    });

    expect(
      await reader({ ...base, path: "missing.csv", maxBytes: 100 }),
    ).toBeNull();
    expect(
      await reader({ ...base, path: "huge.csv", maxBytes: 100 }),
    ).toBeNull();
    expect(cancelled).toBe(true);

    const bytes = await reader({ ...base, path: "ok.csv", maxBytes: 100 });
    expect(bytes ? new TextDecoder().decode(bytes) : null).toBe("a,b\n1");
  });
});

describe("formatWorkspaceFileFailures", () => {
  test("preserves legacy wording for missing/empty-only failures", () => {
    const res = formatWorkspaceFileFailures([
      { path: "reports/对比.xlsx", reason: "missing" },
    ]);
    expect(res.reason).toContain("不存在或是空的");
    expect(res.missing).toEqual(["reports/对比.xlsx"]);
    expect(res.fix).toBeUndefined();
  });

  test("produces actionable Chinese reason and fix steps for invalid structured files", () => {
    const res = formatWorkspaceFileFailures([
      { path: "missing.md", reason: "missing" },
      {
        path: "audit-orders-summary.csv",
        reason: "invalid",
        detail: "CSV 只有表头没有数据行（空表）",
      },
    ]);
    expect(res.reason).toContain("不存在或是空的");
    expect(res.reason).toContain("audit-orders-summary.csv");
    expect(res.reason).toContain("CSV 只有表头没有数据行（空表）");
    expect(res.missing).toEqual(["missing.md", "audit-orders-summary.csv"]);
    expect(res.fix).toHaveLength(2);
    expect(res.fix?.[1]).toContain("deliver_task");
  });
});

describe("checkWorkspaceFiles: reading", () => {
  const csv = new TextEncoder().encode("省份,金额\n广东,1\n");
  const files = Array.from({ length: 8 }, (_, index) => `r/f${index}.csv`);
  const none = { summaries: [], skip: new Set<string>() };

  test("reads at most four files at a time", async () => {
    let running = 0;
    let peak = 0;
    const reader: FileReader = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return csv;
    };
    const started = Date.now();
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files,
      reader,
    });
    expect(checked.refusal).toBeUndefined();
    expect(peak).toBe(4);
    // Eight 20 ms reads four at a time, not one after another.
    expect(Date.now() - started).toBeLessThan(120);
  });

  test("a reader slower than the budget is stopped and its files are left unverified", async () => {
    const aborted: string[] = [];
    const reader: FileReader = ({ path, signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted.push(path);
          reject(signal.reason);
        });
      });
    const started = Date.now();
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files: files.slice(0, 2),
      reader,
      budgetMs: 50,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(aborted.sort()).toEqual(["r/f0.csv", "r/f1.csv"]);
    expect(checked.fileChecks).toEqual([
      {
        path: "r/f0.csv",
        check: "format",
        result: "unverified",
        why: "读文件超时，没有检查",
      },
      {
        path: "r/f1.csv",
        check: "format",
        result: "unverified",
        why: "读文件超时，没有检查",
      },
    ]);
  });

  test("a refusal stops the reads still running", async () => {
    const aborted: string[] = [];
    const reader: FileReader = ({ path, signal }) =>
      path === "r/f0.csv"
        ? Promise.resolve(new TextEncoder().encode("省份,金额\n广东\n"))
        : new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted.push(path);
              reject(signal.reason);
            });
          });
    const checked = await checkWorkspaceFiles({
      ...base,
      ...none,
      files: files.slice(0, 3),
      reader,
    });
    expect(checked.refusal?.path).toBe("r/f0.csv");
    expect(aborted.sort()).toEqual(["r/f1.csv", "r/f2.csv"]);
  });
});
