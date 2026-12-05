import { describe, expect, test } from "bun:test";
import { refFromToolName, toolNameFor } from "../src/plugins/store";

/**
 * 给模型的工具名最多 64 个字符（多数模型接口的上限，超了整轮请求被拒）。`mcp__<应用>__<动作>`：本人行的应用键是
 * `own-<36 位编号>`，光前缀就 47 个字符，平台的动作名又常常很长。不超的名字一个字都不改；超了的，动作那一半
 * 截短并带上原名的短摘要，应用那一半原样留着，所以按名字认应用的地方（引导、找工具、分身的来源）照旧认得。
 */
const OWN = "own-3f2a9c4e-1b7d-4e8a-9c2f-5d6e7f8a9b0c";
const LONG = "GOOGLESHEETS_SPREADSHEETS_VALUES_BATCH_CLEAR_BY_DATA_FILTER";

describe("the tool name a model is offered", () => {
  test("a name that fits is unchanged", () => {
    expect(toolNameFor("composio-gmail/GMAIL_SEND_EMAIL")).toBe(
      "mcp__composio-gmail__GMAIL_SEND_EMAIL",
    );
    expect(toolNameFor(`${OWN}/LIST`)).toBe(`mcp__${OWN}__LIST`);
  });

  test("an own app's long action name is cut to 64 characters, keeping the app", () => {
    const name = toolNameFor(`${OWN}/${LONG}`);
    expect(name.length).toBe(64);
    expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(name.startsWith(`mcp__${OWN}__`)).toBeTrue();
    // 按名字认应用的地方拿到的还是这个应用。
    expect(refFromToolName(name)?.split("/")[0]).toBe(OWN);
  });

  test("two long actions that share a beginning get different names, and the same action always the same name", () => {
    const one = toolNameFor(`${OWN}/${LONG}`);
    const other = toolNameFor(`${OWN}/${LONG}_AND_MORE`);
    expect(one).not.toBe(other);
    expect(toolNameFor(`${OWN}/${LONG}`)).toBe(one);
  });

  test("a site preset's long action name is cut the same way", () => {
    const name = toolNameFor(`composio-googlesheets/${LONG}`);
    expect(name.length).toBe(64);
    expect(name.startsWith("mcp__composio-googlesheets__GOOGLESHEETS_")).toBe(
      true,
    );
  });
});
