import { expect, test } from "bun:test";
import { resultText } from "./tool-result";

test("外面多包的一层 JSON 文字剥掉，别的照原样", () => {
  const said = JSON.stringify({ delivered: true, note: "他说「好」" });
  expect(resultText(JSON.stringify(said))).toBe(said);
  expect(resultText(said)).toBe(said);
  expect(resultText("发出去了")).toBe("发出去了");
  expect(resultText('"报价"发出去了')).toBe('"报价"发出去了');
  expect(resultText("")).toBe("");
});
