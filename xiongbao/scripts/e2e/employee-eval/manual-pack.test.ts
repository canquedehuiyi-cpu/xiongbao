import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  TASK_TITLES,
  taskPrompt,
} from "./lib";
import {
  buildPack,
  SECOND_FOLDER,
  SECOND_SUFFIX,
  SHEET_HEADER,
  zipPack,
} from "./manual-pack";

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

  test("prompts live at the pack root, never inside a task folder", () => {
    expect(readFileSync(join(out, "prompts", "office.txt"), "utf8")).toBe(
      taskPrompt("office", "当前目录"),
    );
    for (const { task, prompt } of manifest.tasks) {
      expect(readFileSync(join(out, "prompts", `${task}.txt`), "utf8")).toBe(
        prompt,
      );
      expect(listFiles(join(out, task))).not.toContain("PROMPT.txt");
    }
    expect(
      readFileSync(join(out, "prompts", `${SECOND_FOLDER}.txt`), "utf8"),
    ).toBe(taskPrompt("repeat-pitfall", "当前目录"));
  });

  test("repeat-pitfall has a second folder with the same seed and files", () => {
    const entry = manifest.tasks.find((t) => t.task === "repeat-pitfall");
    expect(entry?.secondFolder).toBe(SECOND_FOLDER);
    const first = listFiles(join(out, "repeat-pitfall"));
    expect(listFiles(join(out, SECOND_FOLDER))).toEqual(first);
    for (const path of first)
      expect(
        readFileSync(join(out, SECOND_FOLDER, path)).equals(
          readFileSync(join(out, "repeat-pitfall", path)),
        ),
      ).toBe(true);
    for (const other of manifest.tasks.filter((t) => t !== entry))
      expect(other.secondFolder).toBeUndefined();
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
    // 每题一行，有坑可学的题多一行「第二次」。
    expect(rows.slice(1).map((r) => r[0])).toEqual(
      MANUAL_TASKS.flatMap((task) =>
        task === "repeat-pitfall"
          ? [TASK_TITLES[task], `${TASK_TITLES[task]}${SECOND_SUFFIX}`]
          : [TASK_TITLES[task]],
      ),
    );
  });
});

describe("rebuild and zip", () => {
  test("a rebuild clears the old pack and the old zip", () => {
    const dir = join(root, "again");
    buildPack(dir, ["data"]);
    writeFileSync(join(dir, "stale.txt"), "old");
    writeFileSync(`${dir}.zip`, "old zip");
    buildPack(dir, ["office"]);
    expect(existsSync(join(dir, "stale.txt"))).toBe(false);
    expect(existsSync(join(dir, "data"))).toBe(false);
    expect(existsSync(`${dir}.zip`)).toBe(false);
  });

  test("refuses to clear a non-empty folder that is not a pack", () => {
    const dir = join(root, "not-a-pack");
    mkdirSync(dir);
    writeFileSync(join(dir, "keep.txt"), "mine");
    expect(() => buildPack(dir, ["data"])).toThrow("不是题目包");
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("mine");
  });

  test("zip entries with Chinese names carry the UTF-8 flag (0x800)", () => {
    const flags = centralDirectory(readFileSync(zipPack(out)));
    for (const name of ["pack/回收表.csv", "pack/手跑说明.md"]) {
      expect(flags.has(name)).toBe(true);
      expect((flags.get(name) ?? 0) & 0x800).toBe(0x800);
    }
    expect(flags.has("pack/manifest.json")).toBe(true);
    expect(flags.has("pack/prompts/office.txt")).toBe(true);
  });
});

/** 读 zip 的中央目录：条目名（按 UTF-8 解）→ 通用位标志。 */
function centralDirectory(zip: Buffer): Map<string, number> {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out = new Map<string, number>();
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const flags = zip.readUInt16LE(at + 8);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    out.set(
      zip.subarray(at + 46, at + 46 + nameLength).toString("utf8"),
      flags,
    );
    at += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}
