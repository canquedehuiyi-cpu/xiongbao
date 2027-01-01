/** 作废的固定说法到了大家都看得见的地方（群、会话列表的预览、同事的卡片），不说是谁的账号停用过。 */
import { expect, test } from "bun:test";
import * as words from "../src/tenant/voided";
import { forEveryone } from "../src/xiongbao-account/sign-in";

const said = Object.values(words).flatMap((one): string[] => {
  if (typeof one === "string") return [one];
  if (typeof one === "function") return [];
  return Object.values(one);
});

test("每一句改口以后都不提账号，别的照留", () => {
  expect(said.length).toBeGreaterThan(8);
  for (const sentence of said) {
    const shown = forEveryone(sentence);
    expect(shown).not.toContain("账号");
    expect(shown).not.toContain("停用");
    expect(shown.endsWith(sentence.slice(-8))).toBe(true);
  }
});

test("没有提账号的话原样留着", () => {
  for (const sentence of [words.VOIDED_IN_GROUP, words.GROUP_WAITING_ENDED])
    expect(forEveryone(sentence)).toBe(sentence);
});
