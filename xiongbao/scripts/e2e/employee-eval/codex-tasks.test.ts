import { describe, expect, test } from "bun:test";
import { CODEX_DELIVERABLES, codexTasks } from "./run-codex";

describe("codexTasks", () => {
  test("codex keeps the three office deliverables", () => {
    const result = codexTasks([
      "office",
      "deliv-xlsx",
      "deliv-docx",
      "deliv-pptx",
      "deliv-app",
      "deliv-web",
    ]);
    expect(result.tasks).toEqual([
      "office",
      "deliv-xlsx",
      "deliv-docx",
      "deliv-pptx",
    ]);
    expect(result.dropped).toEqual(["deliv-app", "deliv-web"]);
    expect([...CODEX_DELIVERABLES]).toEqual([
      "deliv-xlsx",
      "deliv-docx",
      "deliv-pptx",
    ]);
  });

  test("codex tasks unchanged without deliverables", () => {
    const result = codexTasks(["research", "code"]);
    expect(result.tasks).toEqual(["research", "code"]);
    expect(result.dropped).toEqual([]);
  });

  test("codex tasks keep the order of selected", () => {
    expect(codexTasks(["deliv-pptx", "code", "deliv-xlsx"]).tasks).toEqual([
      "deliv-pptx",
      "code",
      "deliv-xlsx",
    ]);
  });
});
