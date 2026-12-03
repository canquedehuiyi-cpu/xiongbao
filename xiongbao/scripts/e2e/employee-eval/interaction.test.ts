import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_TOOL,
  askedIn,
  bulletsOf,
  isWriteCall,
  longestCommon,
  markdownTable,
  NOT_FORMED,
  notFormed,
  roundEnd,
  sections,
  snapshotDir,
  stopDue,
} from "./interaction";
import { type ToolCall, TOOL } from "./metrics";

function call(name: string, args = "{}"): ToolCall {
  return { id: "c", name, args, result: "" };
}
function cmd(command: string): ToolCall {
  return call(TOOL.command, JSON.stringify({ command }));
}

describe("isWriteCall", () => {
  test("写文件工具", () => {
    expect(isWriteCall(call(TOOL.write))).toBe(true);
    expect(isWriteCall(call(TOOL.edit))).toBe(true);
  });
  test("命令里的写法", () => {
    for (const command of [
      "echo a > x.md",
      "echo a >> x.md",
      "cat a | tee b",
      "sed -i s/a/b/ f",
      "rm x",
      "mv a b",
      "cp a b",
    ])
      expect(isWriteCall(cmd(command))).toBe(true);
  });
  test("读和丢弃输出不算", () => {
    for (const command of [
      "cat x.csv",
      "ls 2> /dev/null",
      "grep a b >/dev/null 2>&1",
      "python3 -c 'print(1)'",
      "ls 2>err.txt",
    ])
      expect(isWriteCall(cmd(command))).toBe(false);
    expect(isWriteCall(call(TOOL.command, "not json"))).toBe(false);
    expect(isWriteCall(call("computer_read_file"))).toBe(false);
  });
});

describe("stopDue", () => {
  const rule = { toolCalls: 3, orWrite: true };
  const read = call("computer_read_file");
  test("按次数和写", () => {
    expect(stopDue([read, read], rule)).toBe(false);
    expect(stopDue([read, read, read], rule)).toBe(true);
    expect(stopDue([call(TOOL.write)], rule)).toBe(true);
    expect(stopDue([call(TOOL.write)], { toolCalls: 3, orWrite: false })).toBe(
      false,
    );
  });
});

describe("askedIn", () => {
  test("工具、问句、都没有", () => {
    expect(askedIn({ calls: [call(ASK_TOOL)], lastText: "好的" })).toBe(true);
    expect(askedIn({ calls: [], lastText: "要哪个？" })).toBe(true);
    expect(askedIn({ calls: [], lastText: "which one?" })).toBe(true);
    expect(askedIn({ calls: [], lastText: "做完了。" })).toBe(false);
  });
});

describe("roundEnd", () => {
  const none = {
    failed: false,
    limited: false,
    waiting: false,
    interrupted: false,
  };
  const extra = { stopped: false, timedOut: false };
  test("优先级", () => {
    expect(
      roundEnd({ ...none, failed: true }, { stopped: true, timedOut: true }),
    ).toBe("stopped");
    expect(roundEnd(none, { stopped: false, timedOut: true })).toBe("timeout");
    expect(roundEnd({ ...none, failed: true, limited: true }, extra)).toBe(
      "error",
    );
    expect(roundEnd({ ...none, limited: true, waiting: true }, extra)).toBe(
      "limit",
    );
    expect(roundEnd({ ...none, waiting: true }, extra)).toBe("interrupt");
    expect(roundEnd({ ...none, interrupted: true }, extra)).toBe("interrupt");
    expect(roundEnd(none, extra)).toBe("done");
  });
});

describe("markdownTable", () => {
  test("只返回数据行", () => {
    const text = [
      "前言",
      "",
      "| 名称 |  数量 |",
      "|:---|---:|",
      "|  苹果 | 3  |",
      "| 梨 | 5 |",
      "",
      "后记 | 不是表",
    ].join("\n");
    expect(markdownTable(text)).toEqual([
      ["苹果", "3"],
      ["梨", "5"],
    ]);
  });
  test("没有表", () => {
    expect(markdownTable("没有表\n只有字")).toEqual([]);
  });
});

describe("sections / bulletsOf", () => {
  const md = [
    "# 周报",
    "",
    "## 本周完成",
    "- 上线 A",
    "",
    "* 修 B",
    "### 小节",
    "1. 写 C",
    "",
    "## 风险",
    "1. 超时",
    "",
    "## 下周",
    "- 排查",
  ].join("\n");
  test("分节与条目", () => {
    const map = sections(md);
    expect([...map.keys()]).toEqual(["本周完成", "风险", "下周"]);
    expect(bulletsOf(map.get("本周完成") ?? [])).toEqual([
      "上线 A",
      "修 B",
      "写 C",
    ]);
    expect(bulletsOf(map.get("风险") ?? [])).toEqual(["超时"]);
    expect(bulletsOf(map.get("下周") ?? [])).toEqual(["排查"]);
  });
});

test("longestCommon", () => {
  expect(longestCommon("付款接口超时三次", "接口超时三次需要排查")).toBe(6);
  expect(longestCommon("", "abc")).toBe(0);
});

test("notFormed", () => {
  expect(notFormed("x")).toEqual({ name: NOT_FORMED, ok: false, detail: "x" });
});

describe("snapshotDir", () => {
  test("哈希与全文", () => {
    const dir = mkdtempSync(join(tmpdir(), "snap-"));
    try {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "a.md"), "hello");
      writeFileSync(join(dir, "sub", "b.txt"), "world");
      const one = snapshotDir(dir, ["a.md", "missing.md"]);
      expect(Object.keys(one.files).sort()).toEqual(["a.md", "sub/b.txt"]);
      expect(one.texts).toEqual({ "a.md": "hello" });
      expect(snapshotDir(dir, []).files).toEqual(one.files);
      writeFileSync(join(dir, "sub", "b.txt"), "worle");
      const two = snapshotDir(dir, []);
      expect(two.files["sub/b.txt"]).not.toBe(one.files["sub/b.txt"]);
      expect(two.files["a.md"]).toBe(one.files["a.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
