import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOLD_DIR,
  HIDDEN_DIR,
  landedName,
  listFiles,
  MANUAL_SEED,
  MANUAL_TASKS,
  parseCsv,
  taskPrompt,
} from "./lib";
import { buildPack, SHEET_HEADER } from "./manual-pack";

const root = mkdtempSync(join(tmpdir(), "manual-pack-"));
const out = join(root, "pack");
const manifest = buildPack(out);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("手跑题目包", () => {
  test("packs every manual task", () => {
    expect(manifest.tasks.map((t) => t.task)).toEqual([...MANUAL_TASKS]);
    expect(manifest.tasks.map((t) => t.task as string)).not.toContain(
      "webform",
    );
  });

  test("no hidden or gold file leaks", () => {
    for (const { task, files } of manifest.tasks) {
      const hidden = new Set(
        listFiles(join(HIDDEN_DIR, task)).flatMap((p) => [p, landedName(p)]),
      );
      for (const path of [...files, ...listFiles(join(out, task))]) {
        expect(hidden.has(path)).toBe(false);
        expect(
          path.split("/").some((seg) => seg === "hidden" || seg === "gold"),
        ).toBe(false);
      }
      // 金标是叠在起始夹具上的答案，路径和起始文件重合是正常的；包里的内容不能是答案。
      for (const path of listFiles(join(GOLD_DIR, task))) {
        const packed = join(out, task, landedName(path));
        if (!existsSync(packed)) continue;
        expect(
          readFileSync(packed).equals(readFileSync(join(GOLD_DIR, task, path))),
        ).toBe(false);
      }
    }
  });

  test("prompt is the shared task prompt", () => {
    expect(readFileSync(join(out, "office", "PROMPT.txt"), "utf8")).toBe(
      taskPrompt("office", "当前目录"),
    );
  });

  test("repeat-pitfall carries the pack seed", () => {
    for (const entry of manifest.tasks) {
      if (entry.task === "repeat-pitfall") expect(entry.seed).toBe(MANUAL_SEED);
      else expect(entry.seed).toBeUndefined();
    }
  });

  test("sheet header is exact", () => {
    const bytes = readFileSync(join(out, "回收表.csv"));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const rows = parseCsv(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    expect(rows[0]).toEqual([...SHEET_HEADER]);
    expect(rows.length - 1).toBe(MANUAL_TASKS.length);
  });
});
