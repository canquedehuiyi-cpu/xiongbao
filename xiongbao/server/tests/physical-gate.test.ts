import { describe, expect, test } from "bun:test";
import {
  NO_FILE_PHRASE,
  PHYSICAL_BOUNCE_KEY,
  physicalBounceNote,
  physicalBounceReason,
  physicalGateOn,
  uncheckedPhysical,
} from "../src/tasks/physical-gate";

const note = [{ kind: "note", ref: "已完成" }] as const;
const bounce = {
  role: "tool",
  content: JSON.stringify({ bounced: true, [PHYSICAL_BOUNCE_KEY]: true }),
};

describe("physical gate", () => {
  test("bounces once, not again after its own bounce", () => {
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "做一份PPT",
        title: null,
        messages: [],
      }),
    ).toBe(true);
    const messages = [{ role: "user", content: "做" }, bounce];
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "PPT",
        title: null,
        messages,
      }),
    ).toBe(false);
  });
  test("a bounce from an earlier turn does not count", () => {
    const messages = [bounce, { role: "user", content: "再做一份" }];
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "做PPT",
        title: null,
        messages,
      }),
    ).toBe(true);
  });
  test("the no-file phrase lets it through", () => {
    const items = [
      { kind: "note", ref: `${NO_FILE_PHRASE}，结论如下` },
    ] as const;
    expect(
      uncheckedPhysical({
        items,
        criteria: "做PPT",
        title: null,
        messages: [],
      }),
    ).toBe(false);
  });
  test("a workspace_file item is not bounced", () => {
    const items = [
      { kind: "note", ref: "x" },
      { kind: "workspace_file", ref: "a.pptx" },
    ] as const;
    expect(
      uncheckedPhysical({
        items,
        criteria: "做PPT",
        title: null,
        messages: [],
      }),
    ).toBe(false);
  });
  test("card title and item title count; no physical word passes", () => {
    expect(
      uncheckedPhysical({
        items: note,
        criteria: null,
        title: "整理表格",
        messages: [],
      }),
    ).toBe(true);
    const titled = [{ kind: "note", ref: "x", title: "网页方案" }] as const;
    expect(
      uncheckedPhysical({
        items: titled,
        criteria: null,
        title: null,
        messages: [],
      }),
    ).toBe(true);
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "算出总数",
        title: "统计",
        messages: [],
      }),
    ).toBe(false);
  });
  /*
   * v0.2.21 验收第 13 条（用例 40、43、52）：三项只读的连通性检查，交了文字结论被这道门挡回，员工照
   * 挡回的话去申请写文件，撞上只读要求被审批拦下。
   */
  test("a card that says it is read-only is not bounced", () => {
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "只读：搜索唯一合成文件名并回报结果",
        title: "百度网盘连通性",
        messages: [],
      }),
    ).toBe(false);
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "读取文档首行，不要写文件",
        title: null,
        messages: [],
      }),
    ).toBe(false);
  });
  test("a request this turn that says read-only is not bounced", () => {
    const messages = [
      {
        role: "user",
        content: "只读检查这三项连通性，结果直接回复，不写入工作区",
      },
    ];
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "检查网盘里的文件能否搜到",
        title: null,
        messages,
      }),
    ).toBe(false);
    const parts = [
      {
        role: "user",
        content: [{ type: "text", text: "只读：看看文档在不在" }],
      },
    ];
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "文档",
        title: null,
        messages: parts,
      }),
    ).toBe(false);
  });
  test("a read-only request from an earlier turn does not count", () => {
    const messages = [
      { role: "user", content: "只读检查一下" },
      { role: "assistant", content: "好" },
      { role: "user", content: "现在做一份PPT" },
    ];
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "做PPT",
        title: null,
        messages,
      }),
    ).toBe(true);
  });
  test("folders, file names and paths are not a file to hand in", () => {
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "列出授权文件夹，核对文件名和文件路径",
        title: "设备文件列表",
        messages: [],
      }),
    ).toBe(false);
    expect(
      uncheckedPhysical({
        items: note,
        criteria: "列出文件夹，再把结果整理成文件",
        title: null,
        messages: [],
      }),
    ).toBe(true);
  });
  test("the bounce tells a read-only task to use the no-file phrase, not to write a file", () => {
    for (const text of [physicalBounceReason(), physicalBounceNote()]) {
      expect(text).toContain(NO_FILE_PHRASE);
      expect(text).toContain("不要为了交付另写文件");
    }
  });
  test("env switch and reason", () => {
    expect(physicalGateOn({})).toBe(true);
    expect(physicalGateOn({ XIONGBAO_PHYSICAL_GATE: "off" })).toBe(false);
    expect(physicalBounceReason()).toContain("这件活没有文件产物");
  });
});
