import { describe, expect, test } from "bun:test";
import {
  checkFileFormat,
  decodeText,
  isCheckedPath,
  parseDelimited,
  readTable,
} from "../src/tasks/file-format-check";

const utf8 = (text: string) => new TextEncoder().encode(text);
const withBom = (text: string) =>
  new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(text)]);
const reasonOf = (path: string, text: string | Uint8Array) => {
  const verdict = checkFileFormat(
    path,
    typeof text === "string" ? utf8(text) : text,
  );
  if (verdict.ok)
    throw new Error(`expected a refusal, got ${JSON.stringify(verdict)}`);
  return verdict.reason;
};

describe("encoding", () => {
  test("UTF-8 CSV without BOM passes with an Excel hint", () => {
    expect(checkFileFormat("a.csv", utf8("省份,金额\n广东,1\n"))).toEqual({
      ok: true,
      hint: "用 Excel 打开中文可能乱码，需要的话加 BOM",
    });
  });

  test("UTF-8 with BOM passes without a hint", () => {
    expect(checkFileFormat("a.csv", withBom("省份,金额\n广东,1\n"))).toEqual({
      ok: true,
    });
    const decoded = decodeText(withBom("省份"));
    expect(decoded).toEqual({ text: "省份", encoding: "utf-8-bom" });
  });

  test("GB18030 bytes decode cleanly", () => {
    expect(decodeText(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))).toEqual({
      text: "中文",
      encoding: "gb18030",
    });
  });

  test("invalid bytes are garbled", () => {
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0xfd, 0x81]))).toEqual({
      garbled: true,
    });
    expect(
      reasonOf("a.csv", new Uint8Array([0xff, 0xfe, 0xfd, 0x81])),
    ).toContain("乱码");
  });
});

describe("CSV and TSV", () => {
  test("quoted comma and newline stay in one cell", () => {
    expect(parseDelimited('a,b\n"1,5","x\ny"\n', ",")).toEqual([
      ["a", "b"],
      ["1,5", "x\ny"],
    ]);
    expect(parseDelimited('a\n"say ""hi"""\n', ",")).toEqual([
      ["a"],
      ['say "hi"'],
    ]);
    expect(parseDelimited("a,b\r\n1,2\r\n\r\n", ",")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  test("a row with too many columns names the row", () => {
    const text = `${["省份,城市,金额,笔数", "a,b,1,1", "a,b,1,1", "a,b,1,1", "a,b,1,1", "a,b,1,1", "广东,深圳,1,200.50,2"].join("\n")}\n`;
    expect(reasonOf("reports/汇总.csv", text)).toBe(
      "reports/汇总.csv 第 7 行有 5 列，表头有 4 列（可能是金额里的逗号没加引号）",
    );
  });

  test("only the first five mismatched rows are listed", () => {
    const rows = ["a,b", ...Array.from({ length: 8 }, () => "1,2,3")];
    const reason = reasonOf("x.csv", `${rows.join("\n")}\n`);
    expect(reason.match(/第 \d+ 行/g)?.length).toBe(5);
    expect(reason.endsWith("等 8 行")).toBe(true);
  });

  test("a quote left open at the end is refused", () => {
    expect(reasonOf("x.csv", 'name,amount\na,"130.50\n')).toBe(
      "x.csv 的引号没有配对：有一格以引号开头却没有收尾的引号",
    );
  });

  test("text after a closing quote is refused (交付前审计 F06)", () => {
    expect(reasonOf("x.csv", 'name,amount\n"a"b,1\n')).toBe(
      'x.csv 第 2 行有一格引号收尾后还跟着文字（如 "a"b）：整格放进引号里，格内的引号写成两个',
    );
    expect(
      checkFileFormat("x.csv", utf8('name,amount\n"a" ,1\n"b""c",2\n')).ok,
    ).toBe(true);
    expect(checkFileFormat("x.tsv", utf8('name\tamount\n"a"\t1\n')).ok).toBe(
      true,
    );
  });

  test("header only is refused", () => {
    expect(reasonOf("x.csv", "省份,金额\n")).toContain("只有表头");
  });

  test("empty or duplicate header names are refused", () => {
    expect(reasonOf("x.csv", "省份,,金额\na,b,1\n")).toContain("表头");
    const duplicate = reasonOf("x.csv", "省份,金额, 金额\na,1,2\n");
    expect(duplicate).toContain("表头");
    expect(duplicate).toContain("金额");
  });

  test("an empty file is refused", () => {
    expect(reasonOf("x.csv", "")).toContain("是空的");
  });

  test("TSV uses tabs", () => {
    expect(
      checkFileFormat("a.tsv", withBom("省份\t金额\n广东\t1,200\n")),
    ).toEqual({ ok: true });
  });

  test("readTable trims header names and drops the BOM", () => {
    expect(readTable("s.csv", withBom(" 省份 ,金额\n广东,1\n"))).toEqual({
      header: ["省份", "金额"],
      rows: [["广东", "1"]],
    });
    expect(readTable("s.csv", utf8("a,b\n1\n"))).toHaveProperty("problem");
  });
});

describe("JSON and JSONL", () => {
  test("JSON must parse and not be empty", () => {
    expect(reasonOf("a.json", "{oops")).toContain("不是合法的 JSON");
    expect(reasonOf("a.json", "[]")).toContain("是空的");
    expect(reasonOf("a.json", " {} ")).toContain("是空的");
    expect(checkFileFormat("a.json", utf8("[1]"))).toEqual({ ok: true });
  });

  test("JSONL checks every non-empty line", () => {
    expect(reasonOf("a.jsonl", '{"a":1}\n\n{"b":\n')).toContain("第 3 行");
    expect(reasonOf("a.jsonl", "\n\n")).toContain("是空的");
    expect(checkFileFormat("a.jsonl", utf8('{"a":1}\n{"b":2}\n'))).toEqual({
      ok: true,
    });
  });
});

test("extension is case-insensitive and other files are not checked", () => {
  expect(isCheckedPath("A.CSV")).toBe(true);
  expect(isCheckedPath("data/x.Jsonl")).toBe(true);
  expect(isCheckedPath("a.xlsx")).toBe(false);
  expect(isCheckedPath("csv")).toBe(false);
});
