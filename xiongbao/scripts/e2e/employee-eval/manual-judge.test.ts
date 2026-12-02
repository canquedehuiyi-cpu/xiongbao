import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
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
import {
  copyTree,
  GOLD_DIR,
  MANUAL_SEED,
  materialize,
  sha256,
  TASK_TITLES,
  toCsv,
} from "./lib";
import {
  decodeSheet,
  findTaskRoot,
  judgeManual,
  normalizeTree,
  parseSheet,
  type SheetRow,
} from "./manual-judge";
import { type PackManifest, SHEET_HEADER } from "./manual-pack";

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
const entry = (task: "office" | "data" | "repeat-pitfall", seed?: string) => ({
  task,
  title: TASK_TITLES[task],
  prompt: "",
  ...(seed ? { seed } : {}),
  files: [],
});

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
