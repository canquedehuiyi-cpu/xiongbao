import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKERS } from "./checkers";
import { pitfallGold } from "./gen-pitfall";
import {
  copyTree,
  GOLD_DIR,
  MANUAL_SEED,
  materialize,
  sha256,
  TASK_TITLES,
  taskPrompt,
  toCsv,
} from "./lib";
import {
  decodeSheet,
  findTaskRoot,
  judgeManual,
  judgeReturns,
  loadReturns,
  normalizeTree,
  parseSheet,
  type SheetRow,
  stamp,
  stripJunk,
} from "./manual-judge";
import {
  buildPack,
  type PackManifest,
  SECOND_FOLDER,
  SECOND_SUFFIX,
  SHEET_HEADER,
} from "./manual-pack";

const root = mkdtempSync(join(tmpdir(), "manual-judge-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const fresh = () => {
  counter += 1;
  const dir = join(root, `case-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const csvOf = (...rows: string[][]) => toCsv([SHEET_HEADER, ...rows]);
const row = (cells: Partial<Record<(typeof SHEET_HEADER)[number], string>>) =>
  SHEET_HEADER.map((name) => cells[name] ?? "");
const emptyRow = (task: string): SheetRow => ({
  task,
  startedAt: null,
  finishedAt: null,
  tokensStart: null,
  tokensEnd: null,
  stopped: "n/a",
  plan: "n/a",
  subagent: "n/a",
  note: "",
});
const manifestOf = (tasks: PackManifest["tasks"][number][]): PackManifest => ({
  createdAt: "now",
  model: "m",
  tasks,
});
const entry = (
  task: "office" | "data" | "code" | "repeat-pitfall",
  seed?: string,
) => ({
  task,
  title: TASK_TITLES[task],
  prompt: taskPrompt(task, "当前目录"),
  ...(seed ? { seed } : {}),
  files: [],
});
/** 代码题的标准答案：夹具 + 金标。 */
const goldCode = (dir: string) => {
  materialize("code", dir);
  copyTree(join(GOLD_DIR, "code"), dir, true);
};
/** 有坑可学的题按种子的标准答案。 */
const goldPitfall = (dir: string) => {
  materialize("repeat-pitfall", dir, {}, MANUAL_SEED);
  for (const [path, contents] of pitfallGold(MANUAL_SEED)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), contents);
  }
};

describe("tolerant sheet parsing", () => {
  test("blank or garbled cells become null, not errors", () => {
    const [parsed] = parseSheet(
      csvOf(
        row({
          题: "office",
          开始时间: "",
          结束时间: "2026-12-02 10:30",
          开始token: "1,234",
          结束token: "abc",
          中途停: "是",
          出计划: "否",
          用子代理: "看不到",
          备注: "ok",
        }),
      ),
    );
    expect(parsed?.task).toBe("office");
    expect(parsed?.startedAt).toBeNull();
    expect(parsed?.finishedAt).toBeInstanceOf(Date);
    expect(parsed?.tokensStart).toBe(1234);
    expect(parsed?.tokensEnd).toBeNull();
    expect(parsed?.stopped).toBe("yes");
    expect(parsed?.plan).toBe("no");
    expect(parsed?.subagent).toBe("n/a");
    expect(parsed?.note).toBe("ok");
  });

  test("empty tri cell is n/a", () => {
    const [parsed] = parseSheet(csvOf(row({ 题: "data" })));
    expect(parsed?.stopped).toBe("n/a");
  });

  test("times: full datetime, bare time, overnight, malformed", () => {
    const minutes = (start: string, end: string) => {
      const [parsed] = parseSheet(
        csvOf(row({ 题: "x", 开始时间: start, 结束时间: end })),
      );
      return parsed?.startedAt && parsed.finishedAt
        ? (parsed.finishedAt.getTime() - parsed.startedAt.getTime()) / 60_000
        : null;
    };
    expect(minutes("2026-12-02 10:00", "2026-12-02 10:25:30")).toBe(25.5);
    expect(minutes("10:00", "10:25")).toBe(25);
    expect(minutes("23:50", "00:10")).toBe(20);
    expect(minutes("12:3", "13:00")).toBeNull();
    expect(minutes("", "13:00")).toBeNull();
    // Excel 改写过的日期
    expect(minutes("2026/12/5 14:30", "2026/12/5 15:00")).toBe(30);
    expect(minutes("2026/12/5 14:30", "15:10:30")).toBe(40.5);
    expect(minutes("2026.12.5 9:05", "2026-12-05T09:15")).toBe(10);
  });

  test("stamp validates ranges and rejects rolled-over dates", () => {
    expect(stamp("2026/12/5 14:30")?.at.toISOString()).toBe(
      "2026-12-05T14:30:00.000Z",
    );
    expect(stamp("2026-12-05  14:30:05")?.dated).toBe(true);
    expect(stamp("14:30")?.dated).toBe(false);
    expect(stamp("2026-13-45 10:00")).toBeNull();
    expect(stamp("2026-02-30 10:00")).toBeNull();
    expect(stamp("2026-00-10 10:00")).toBeNull();
    expect(stamp("2026-12-00 10:00")).toBeNull();
    expect(stamp("24:00")).toBeNull();
    expect(stamp("10:60")).toBeNull();
    expect(stamp("10:00:60")).toBeNull();
    expect(stamp("下午 2:30")).toBeNull();
  });
});

describe("normalizeTree", () => {
  test("leaves office files byte-identical, fixes text, makes writable", () => {
    const dir = fresh();
    writeFileSync(join(dir, "a.md"), "x\r\ny\r\n");
    const bytes = Buffer.from([0, 13, 10, 255, 1, 2, 3, 13, 10]);
    writeFileSync(join(dir, "b.xlsx"), bytes);
    const before = sha256(readFileSync(join(dir, "b.xlsx")));
    chmodSync(join(dir, "a.md"), 0o444);
    chmodSync(join(dir, "b.xlsx"), 0o444);
    const { converted } = normalizeTree(dir);
    expect(readFileSync(join(dir, "a.md"), "utf8")).toBe("x\ny\n");
    expect(converted).toEqual(["a.md"]);
    expect(sha256(readFileSync(join(dir, "b.xlsx")))).toBe(before);
    for (const name of ["a.md", "b.xlsx"])
      expect(statSync(join(dir, name)).mode & 0o200).toBeTruthy();
  });
});

describe("findTaskRoot", () => {
  test("finds the task root one level down", () => {
    const returned = fresh();
    mkdirSync(join(returned, "office", "office"), { recursive: true });
    writeFileSync(join(returned, "office", "office", "TASK.md"), "t");
    expect(findTaskRoot(returned, "office")).toBe(
      join(returned, "office", "office"),
    );
  });

  test("direct folder and absent folder", () => {
    const returned = fresh();
    mkdirSync(join(returned, "data"));
    writeFileSync(join(returned, "data", "TASK.md"), "t");
    expect(findTaskRoot(returned, "data")).toBe(join(returned, "data"));
    expect(findTaskRoot(returned, "office")).toBeNull();
  });
});

describe("judgeManual", () => {
  test("missing task folder is a failed record", async () => {
    const returned = fresh();
    const results = await judgeManual(
      returned,
      manifestOf([entry("data")]),
      [],
    );
    const record = results.records[0];
    expect(record?.task).toBe("data");
    expect(record?.passed).toBe(false);
    expect(record?.checks[0]?.name).toBe("找到题目目录");
  });

  test("office judged with the same checker", async () => {
    const returned = fresh();
    const dir = join(returned, "office");
    materialize("office", dir);
    copyTree(join(GOLD_DIR, "office"), dir, true);
    const results = await judgeManual(
      returned,
      manifestOf([entry("office")]),
      [],
    );
    const record = results.records[0];
    expect(record?.passed).toBe(true);
    expect(record?.checks).toEqual((await CHECKERS.office(dir)).checks);
  });

  test("repeat-pitfall judged with the pack seed", async () => {
    const returned = fresh();
    materialize(
      "repeat-pitfall",
      join(returned, "repeat-pitfall"),
      {},
      MANUAL_SEED,
    );
    const results = await judgeManual(
      returned,
      manifestOf([entry("repeat-pitfall")]),
      [],
    );
    const record = results.records[0];
    expect(record?.passed).toBe(false);
    expect(record?.checks.map((c) => c.name)).toContain("有种子");
  });

  test("results shape, sheet matched by key or Chinese title", async () => {
    const returned = fresh();
    mkdirSync(join(returned, "data"));
    mkdirSync(join(returned, "office"));
    const sheet: SheetRow[] = [
      {
        ...emptyRow(TASK_TITLES.data),
        startedAt: new Date("2026-12-02T10:00:00Z"),
        finishedAt: new Date("2026-12-02T10:05:00Z"),
        tokensStart: 100,
        tokensEnd: 1100,
        stopped: "yes",
        plan: "yes",
        subagent: "no",
      },
    ];
    const results = await judgeManual(
      returned,
      manifestOf([entry("data"), entry("office")]),
      sheet,
    );
    expect(results.side).toBe("workbuddy");
    expect(results.suite).toBe("tasks");
    expect(results.runner).toBe("WorkBuddy（人工）");
    const [data, office] = results.records;
    expect(data?.wallMs).toBe(300_000);
    expect(data?.wallUnknown).toBeUndefined();
    expect(data?.tokens).toEqual({ input: null, output: null, total: 1000 });
    expect(data?.silentStop).toBe(true);
    expect(data?.capabilities.plan).toBe("yes");
    expect(data?.capabilities.subagent).toBe("no");
    expect(data?.capabilities.reasoning).toBe("n/a");
    expect(data?.steps).toBeNull();
    expect(data?.toolCalls).toBeNull();
    expect(data?.modelCalls).toBeNull();
    expect(data?.nudges).toBe(0);
    expect(data?.tools).toEqual({});
    expect(data?.timedOut).toBe(false);
    // 没有表格行：时间、token 记不下来
    expect(office?.wallMs).toBe(0);
    expect(office?.wallUnknown).toBe(true);
    expect(office?.tokens).toEqual({ input: null, output: null, total: null });
    expect(office?.silentStop).toBeNull();

    const byKey = await judgeManual(returned, manifestOf([entry("data")]), [
      { ...sheet[0], task: "data" } as SheetRow,
    ]);
    expect(byKey.records[0]?.wallMs).toBe(300_000);
  });
});

describe("sheet and text encodings", () => {
  test("decodeSheet handles GBK and BOM-prefixed UTF-8", () => {
    const gbk = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x61]);
    expect(decodeSheet(gbk)).toBe("你好,a");
    const bom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("题,备注"),
    ]);
    expect(decodeSheet(bom)).toBe("题,备注");
  });

  test("normalizeTree keeps GBK text byte-identical except CR", () => {
    const dir = fresh();
    writeFileSync(
      join(dir, "g.txt"),
      Buffer.from([0xc4, 0xe3, 0x0d, 0x0a, 0xba, 0xc3, 0x0d, 0x0a]),
    );
    normalizeTree(dir);
    expect([...readFileSync(join(dir, "g.txt"))]).toEqual([
      0xc4, 0xe3, 0x0a, 0xba, 0xc3, 0x0a,
    ]);
  });

  test("中途停=否 gives silentStop false", async () => {
    const returned = fresh();
    mkdirSync(join(returned, "data"));
    const sheet = parseSheet(
      csvOf(row({ 题: TASK_TITLES.data, 中途停: "否" })),
    );
    const results = await judgeManual(
      returned,
      manifestOf([entry("data")]),
      sheet,
    );
    expect(results.records[0]?.silentStop).toBe(false);
  });
});

describe("cleanup before judging", () => {
  test("code gold with a leftover PROMPT.txt passes; the file is removed and noted", async () => {
    const returned = fresh();
    goldCode(join(returned, "code"));
    writeFileSync(
      join(returned, "code", "PROMPT.txt"),
      taskPrompt("code", "当前目录").replace(/\n/g, "\r\n"),
    );
    const results = await judgeManual(
      returned,
      manifestOf([entry("code")]),
      [],
    );
    expect(results.records[0]?.passed).toBe(true);
    expect(existsSync(join(returned, "code", "PROMPT.txt"))).toBe(false);
    expect(results.notes.join("\n")).toContain("PROMPT.txt");
  });

  test("a PROMPT.txt that is not the prompt stays and is judged", async () => {
    const returned = fresh();
    goldCode(join(returned, "code"));
    writeFileSync(join(returned, "code", "PROMPT.txt"), "我自己写的");
    const results = await judgeManual(
      returned,
      manifestOf([entry("code")]),
      [],
    );
    expect(existsSync(join(returned, "code", "PROMPT.txt"))).toBe(true);
    expect(results.records[0]?.passed).toBe(false);
  });

  test("OS junk and product state are stripped before judging, and noted", async () => {
    const returned = fresh();
    const dir = join(returned, "code");
    goldCode(dir);
    const junk = [
      "Thumbs.db",
      "desktop.ini",
      ".DS_Store",
      "src/.DS_Store",
      "__MACOSX/._x",
      ".codebuddy/state.json",
      ".workbuddy/session.json",
      "node_modules/pkg/index.js",
    ];
    for (const path of junk) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), "x");
    }
    const results = await judgeManual(
      returned,
      manifestOf([entry("code")]),
      [],
    );
    expect(results.records[0]?.passed).toBe(true);
    for (const path of junk)
      expect(existsSync(join(dir, path.split("/")[0] as string))).toBe(
        path.startsWith("src/"),
      );
    expect(existsSync(join(dir, "src", ".DS_Store"))).toBe(false);
    const note = results.notes.find((line) => line.includes("和交付无关"));
    expect(note).toContain("node_modules/");
    expect(note).toContain("Thumbs.db");
  });

  test("stripJunk leaves deliverables alone", () => {
    const dir = fresh();
    writeFileSync(join(dir, "report.md"), "r");
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "a.json"), "{}");
    expect(stripJunk(dir)).toEqual([]);
    expect(existsSync(join(dir, "out", "a.json"))).toBe(true);
  });
});

test("a task folder with non-UTF-8 names is refused with the re-extract hint", async () => {
  const returned = fresh();
  materialize("office", join(returned, "office"));
  writeFileSync(
    Buffer.concat([
      Buffer.from(`${join(returned, "office")}/`),
      Buffer.from([0xc0, 0xee, 0xc7, 0xbf, 0x2e, 0x6d, 0x64]),
    ]),
    "x",
  );
  await expect(
    judgeManual(returned, manifestOf([entry("office")]), []),
  ).rejects.toThrow("unzip -O GB18030");
});

describe("repeat-pitfall done twice", () => {
  const pitfall = () => ({
    ...entry("repeat-pitfall", MANUAL_SEED),
    secondFolder: SECOND_FOLDER,
  });
  const sheet = () =>
    parseSheet(
      csvOf(
        row({
          题: TASK_TITLES["repeat-pitfall"],
          开始时间: "10:00",
          结束时间: "10:20",
          开始token: "100",
          结束token: "5100",
          备注: "第一次慢",
        }),
        row({
          题: `${TASK_TITLES["repeat-pitfall"]}${SECOND_SUFFIX}`,
          开始时间: "10:30",
          结束时间: "10:35",
          开始token: "5100",
          结束token: "6100",
          中途停: "否",
        }),
      ),
    );

  test("both folders right: passed, prefixed checks, second row's numbers", async () => {
    const returned = fresh();
    goldPitfall(join(returned, "repeat-pitfall"));
    goldPitfall(join(returned, SECOND_FOLDER));
    const results = await judgeManual(
      returned,
      manifestOf([pitfall()]),
      sheet(),
    );
    const [record] = results.records;
    expect(results.records.length).toBe(1);
    expect(record?.task).toBe("repeat-pitfall");
    expect(record?.passed).toBe(true);
    const names = record?.checks.map((c) => c.name) ?? [];
    expect(names.some((name) => name.startsWith("第一次："))).toBe(true);
    expect(names.some((name) => name.startsWith("第二次："))).toBe(true);
    expect(record?.wallMs).toBe(300_000);
    expect(record?.tokens?.total).toBe(1000);
    expect(record?.silentStop).toBe(false);
    const notes = results.notes.join("\n");
    expect(notes).toContain("两次都过才算过");
    expect(notes).toContain("第一次慢");
  });

  test("second folder missing or wrong: not passed", async () => {
    const returned = fresh();
    goldPitfall(join(returned, "repeat-pitfall"));
    const missing = await judgeManual(
      returned,
      manifestOf([pitfall()]),
      sheet(),
    );
    expect(missing.records[0]?.passed).toBe(false);
    expect(
      missing.records[0]?.checks
        .find((c) => !c.ok)
        ?.name.startsWith("第二次："),
    ).toBe(true);
    materialize(
      "repeat-pitfall",
      join(returned, SECOND_FOLDER),
      {},
      MANUAL_SEED,
    );
    const untouched = await judgeManual(
      returned,
      manifestOf([pitfall()]),
      sheet(),
    );
    expect(untouched.records[0]?.passed).toBe(false);
  });
});

describe("finding the pack in the returns folder", () => {
  /** 中文 Windows 打的 zip 没用 -O 解压时，回收表的名字是 GBK 字节。 */
  const GBK_SHEET = Buffer.from([
    0xbb, 0xd8, 0xca, 0xd5, 0xb1, 0xed, 0x2e, 0x63, 0x73, 0x76,
  ]);
  const packAt = (dir: string, tasks: Parameters<typeof buildPack>[1]) => {
    buildPack(dir, tasks);
    return dir;
  };

  test("double nesting and a GBK-named, GBK-encoded sheet are judged", async () => {
    const returned = fresh();
    const pack = packAt(join(returned, "pack", "pack"), ["code"]);
    goldCode(join(pack, "code"));
    rmSync(join(pack, "回收表.csv"));
    const csv = toCsv([
      SHEET_HEADER,
      row({
        题: TASK_TITLES.code,
        开始时间: "2026/12/5 14:30",
        结束时间: "2026/12/5 14:42",
        开始token: "1,000",
        结束token: "4,000",
      }),
    ]);
    writeFileSync(
      Buffer.concat([Buffer.from(`${pack}/`), GBK_SHEET]),
      gbk(csv),
    );
    const loaded = loadReturns(returned);
    expect(loaded.packRoot).toBe(pack);
    expect(loaded.sheet[0]?.task).toBe(TASK_TITLES.code);
    const results = await judgeReturns(returned);
    const [record] = results.records;
    expect(record?.passed).toBe(true);
    expect(record?.wallMs).toBe(12 * 60_000);
    expect(record?.tokens?.total).toBe(3000);
    expect(results.notes[0]).toContain("pack/pack");
  });

  test("no pack manifest, or two, is a clear error", () => {
    const empty = fresh();
    mkdirSync(join(empty, "office"));
    // 题目目录里别的 manifest.json（不是题目包的）不算。
    writeFileSync(join(empty, "office", "manifest.json"), '{"name":"app"}');
    expect(() => loadReturns(empty)).toThrow("找不到题目包的 manifest.json");
    const two = fresh();
    packAt(join(two, "a"), ["data"]);
    packAt(join(two, "b"), ["data"]);
    expect(() => loadReturns(two)).toThrow("2 份题目包 manifest.json");
  });

  test("no sheet, or several unnamed ones, is a clear error", () => {
    const none = fresh();
    const pack = packAt(join(none, "pack"), ["data"]);
    rmSync(join(pack, "回收表.csv"));
    expect(() => loadReturns(none)).toThrow("没有回收表");
    writeFileSync(join(pack, "a.csv"), "x");
    writeFileSync(join(pack, "b.CSV"), "x");
    expect(() => loadReturns(none)).toThrow("认不出哪个是回收表");
    writeFileSync(join(pack, "回收表.csv"), "x");
    expect(loadReturns(none).sheetName).toBe("回收表.csv");
  });
});

/** 用 python 把文本编成 GBK（bun 的 TextEncoder 只出 UTF-8）。 */
function gbk(text: string): Buffer {
  const run = Bun.spawnSync(
    [
      "python3",
      "-I",
      "-c",
      "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read().decode('utf-8').encode('gbk'))",
    ],
    { stdin: Buffer.from(text, "utf8") },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return Buffer.from(run.stdout);
}
