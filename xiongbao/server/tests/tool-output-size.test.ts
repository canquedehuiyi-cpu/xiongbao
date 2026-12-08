import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  FOLD_KEEP_STEPS,
  FOLD_MIN_CHARS,
  foldEarlyResults,
} from "@xiongbao/toolkit/runtime/turn-folding";
import {
  COMMAND_INLINE_BYTES,
  commandInlineBytes,
  createReadLedger,
  isQuietCommand,
  LIST_INLINE_CHARS,
  OUTPUT_INLINE_BYTES,
  type OutputSink,
  offloadCommandResult,
  quietOutputOn,
  READ_INLINE_BYTES,
  readInlineBytes,
  shrinkFileList,
  shrinkFileRead,
  TESTS_PASSED_HINT,
  testsPassedHint,
} from "../src/tool-output";

/*
 * token 第五轮·每一步的体积：命令输出的内联上限从 16KB 降到 4KB（用户 2026-11-21 批准提到 8KB），没指定行段的读文件上限降到 12KB，
 * 安装、构建类命令成功时只留最后几行。三处都有 XIONGBAO_* 回退开关。
 */

const lineAt = (n: number) =>
  `line-${String(n).padStart(5, "0")} ${"x".repeat(60)}`;
const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => lineAt(index + 1)).join("\n");

let envBefore: string | undefined;
beforeEach(() => {
  envBefore = process.env.XIONGBAO_COMMAND_INLINE_BYTES;
  process.env.XIONGBAO_COMMAND_INLINE_BYTES = String(COMMAND_INLINE_BYTES);
});
afterEach(() => {
  if (envBefore === undefined) delete process.env.XIONGBAO_COMMAND_INLINE_BYTES;
  else process.env.XIONGBAO_COMMAND_INLINE_BYTES = envBefore;
});

const saved: { path: string; contents: string }[] = [];
const sink: OutputSink = async ({ tool, id, contents }) => {
  const path = `tool-outputs/${tool}-${id}.txt`;
  saved.push({ path, contents });
  return path;
};

const run = (command: string, stdout: string, exitCode = 0, stderr = "") => ({
  command,
  exitCode,
  stdout,
  stderr,
});

describe("命令输出的内联上限", () => {
  test("默认 8KB，环境变量能改，off 回到 16KB，不合理的值当没设", () => {
    expect(COMMAND_INLINE_BYTES).toBe(8 * 1024);
    expect(commandInlineBytes({})).toBe(8 * 1024);
    expect(commandInlineBytes({ XIONGBAO_COMMAND_INLINE_BYTES: "4096" })).toBe(
      4096,
    );
    expect(commandInlineBytes({ XIONGBAO_COMMAND_INLINE_BYTES: "off" })).toBe(
      OUTPUT_INLINE_BYTES,
    );
    expect(commandInlineBytes({ XIONGBAO_COMMAND_INLINE_BYTES: "abc" })).toBe(
      8 * 1024,
    );
    expect(commandInlineBytes({ XIONGBAO_COMMAND_INLINE_BYTES: "-5" })).toBe(
      8 * 1024,
    );
  });

  test("9KB 的输出超过 8KB：存盘，回传头尾，比 8KB 小", async () => {
    saved.length = 0;
    const out = lines(130);
    expect(Buffer.byteLength(out)).toBeGreaterThan(8 * 1024);
    const result = await offloadCommandResult(run("cat big.log", out), {
      id: "call-1",
      sink,
    });
    expect(result.outputFile).toBe(
      "tool-outputs/computer_run_command-call-1.txt",
    );
    expect(result.stdout).toContain("中间省略");
    expect(result.stdout.startsWith(lineAt(1))).toBe(true);
    expect(result.stdout.trimEnd().endsWith(lineAt(130))).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(8 * 1024);
    expect(saved[0]?.contents).toContain(lineAt(65));
  });

  test("8KB 以内的输出原样，不落盘", async () => {
    saved.length = 0;
    const out = lines(100);
    expect(Buffer.byteLength(out)).toBeLessThan(8 * 1024);
    const result = await offloadCommandResult(run("cat small.log", out), {
      id: "call-2",
      sink,
    });
    expect(result.stdout).toBe(out);
    expect(result).not.toHaveProperty("outputFile");
    expect(saved).toHaveLength(0);
  });

  test("回退：XIONGBAO_COMMAND_INLINE_BYTES=off 时 9KB 的输出原样回传", async () => {
    const before = process.env.XIONGBAO_COMMAND_INLINE_BYTES;
    process.env.XIONGBAO_COMMAND_INLINE_BYTES = "off";
    try {
      const out = lines(130);
      const result = await offloadCommandResult(run("cat big.log", out), {
        id: "call-3",
        sink,
      });
      expect(result.stdout).toBe(out);
      expect(result).not.toHaveProperty("outputNote");
    } finally {
      if (before === undefined)
        delete process.env.XIONGBAO_COMMAND_INLINE_BYTES;
      else process.env.XIONGBAO_COMMAND_INLINE_BYTES = before;
    }
  });
});

describe("安装、构建类命令成功时只留最后几行", () => {
  test("哪些命令算：每一段都是安装或构建；带管道、跑脚本的不算", () => {
    for (const command of [
      "bun install",
      "cd app && npm ci",
      "npm install --no-audit && npm run build",
      "pip install -r requirements.txt",
      "cargo build --release",
      "make -j4",
      "bun run build",
      "apt-get install -y graphviz",
    ])
      expect(isQuietCommand(command)).toBe(true);
    for (const command of [
      "bun test",
      "npm install && node report.js",
      "bun install | tee log",
      "cat package.json",
      "bun install; python analyze.py",
      "npm test",
    ])
      expect(isQuietCommand(command)).toBe(false);
  });

  test("成功：只留最后 12 行，完整的存盘；失败：不走这条，整份头尾照旧", async () => {
    saved.length = 0;
    const out = lines(130);
    const ok = await offloadCommandResult(run("bun install", out, 0), {
      id: "call-4",
      sink,
    });
    expect(ok.stdout).not.toContain(lineAt(1));
    expect(ok.stdout.trimEnd().endsWith(lineAt(130))).toBe(true);
    expect(ok.stdout).toContain(lineAt(119));
    expect(ok.stdout).not.toContain(lineAt(118));
    expect(ok.outputFile).toBe("tool-outputs/computer_run_command-call-4.txt");
    expect(String(ok.outputNote)).toContain("退出码 0");
    expect(saved[0]?.contents).toContain(lineAt(1));

    const bad = await offloadCommandResult(run("bun install", out, 1), {
      id: "call-5",
      sink,
    });
    // 失败的安装要看报错：照旧超过 8KB 才给头尾，不是只留最后 12 行。
    expect(bad.stdout).toContain("中间省略");
    expect(bad.stdout.startsWith(lineAt(1))).toBe(true);
    expect(String(bad.outputNote)).not.toContain("退出码 0");
  });

  test("没有电脑可存：照样只留最后几行，说明没存", async () => {
    const result = await offloadCommandResult(run("npm ci", lines(130)), {
      id: "call-6",
    });
    expect(result.stdout).not.toContain(lineAt(1));
    expect(result.stdout.trimEnd().endsWith(lineAt(130))).toBe(true);
    expect(result).not.toHaveProperty("outputFile");
    expect(String(result.outputNote)).toContain("没有存");
  });

  test("输出本来就短：不动", async () => {
    const out = lines(8);
    const result = await offloadCommandResult(run("bun install", out), {
      id: "call-7",
      sink,
    });
    expect(result.stdout).toBe(out);
    expect(result).not.toHaveProperty("outputNote");
  });

  test("回退：XIONGBAO_QUIET_BUILD_OUTPUT=off", () => {
    expect(quietOutputOn({})).toBe(true);
    expect(quietOutputOn({ XIONGBAO_QUIET_BUILD_OUTPUT: "off" })).toBe(false);
  });
});

describe("没指定行段的读文件", () => {
  const file = (text: string) => ({
    path: "notes/big.txt",
    text,
    bytes: Buffer.byteLength(text),
  });

  test("默认 12KB；环境变量能改；off 回到 16KB", () => {
    expect(READ_INLINE_BYTES).toBe(12 * 1024);
    expect(readInlineBytes({})).toBe(12 * 1024);
    expect(readInlineBytes({ XIONGBAO_READ_INLINE_BYTES: "20000" })).toBe(
      20000,
    );
    expect(readInlineBytes({ XIONGBAO_READ_INLINE_BYTES: "off" })).toBe(
      OUTPUT_INLINE_BYTES,
    );
  });

  test("13KB 的文件：给头尾，说明共多少行和怎么按行段读", async () => {
    const text = lines(200);
    expect(Buffer.byteLength(text)).toBeGreaterThan(12 * 1024);
    expect(Buffer.byteLength(text)).toBeLessThan(OUTPUT_INLINE_BYTES);
    const result = await shrinkFileRead(file(text), {});
    expect(result.text).toContain("中间省略");
    expect(Buffer.byteLength(result.text)).toBeLessThan(7_000);
    expect(String(result.outputNote)).toContain("共 200 行");
    expect(String(result.outputNote)).toContain("offset");
  });

  test("11KB 的文件原样；指定了行段原样", async () => {
    const small = lines(170);
    expect(Buffer.byteLength(small)).toBeLessThan(12 * 1024);
    expect((await shrinkFileRead(file(small), {})).text).toBe(small);
    const big = lines(400);
    expect(
      (await shrinkFileRead(file(big), { offset: 1, limit: 400 })).text,
    ).toBe(big);
  });

  test("回退：XIONGBAO_READ_INLINE_BYTES=off 时 13KB 的文件原样", async () => {
    const before = process.env.XIONGBAO_READ_INLINE_BYTES;
    process.env.XIONGBAO_READ_INLINE_BYTES = "off";
    try {
      const text = lines(200);
      expect((await shrinkFileRead(file(text), {})).text).toBe(text);
    } finally {
      if (before === undefined) delete process.env.XIONGBAO_READ_INLINE_BYTES;
      else process.env.XIONGBAO_READ_INLINE_BYTES = before;
    }
  });
});

describe("测试全部通过时的收尾提示", () => {
  const run = (command: string, stdout: string, exitCode = 0, stderr = "") => ({
    command,
    exitCode,
    stdout,
    stderr,
  });
  const cases: Array<[string, string, string]> = [
    ["bun test", "bun test v1.2\n\n 12 pass\n 0 fail\nRan 12 tests", ""],
    ["pytest -q", "......\n6 passed in 0.12s", ""],
    [
      "npx jest",
      "Test Suites: 2 passed, 2 total\nTests:       9 passed, 9 total",
      "",
    ],
    [
      "npx vitest run",
      " Test Files  1 passed (1)\n      Tests  4 passed (4)",
      "",
    ],
    [
      "go test ./...",
      "ok  \texample.com/pkg\t0.01s\nok  \texample.com/b\t0.02s",
      "",
    ],
    [
      "cargo test",
      "running 3 tests\ntest result: ok. 3 passed; 0 failed; 0 ignored",
      "",
    ],
    ["cd app && npm test", " 5 pass\n 0 fail", ""],
  ];
  for (const [command, out] of cases) {
    test(`${command} 通过：加提示`, () => {
      expect(testsPassedHint(run(command, out))).toBe(TESTS_PASSED_HINT);
    });
  }

  test("通过摘要在 stderr 里也认（pytest、cargo 常写到 stderr）", () => {
    expect(testsPassedHint(run("bun test", "", 0, " 3 pass\n 0 fail"))).toBe(
      TESTS_PASSED_HINT,
    );
  });

  const notAdded: Array<[string, ReturnType<typeof run>]> = [
    ["bun 有失败", run("bun test", " 11 pass\n 1 fail")],
    ["pytest 有失败", run("pytest", "1 failed, 5 passed in 0.2s")],
    ["pytest 有 error", run("pytest", "5 passed, 1 error in 0.2s")],
    ["jest 有失败", run("jest", "Tests:       1 failed, 8 passed, 9 total")],
    [
      "go 有 FAIL",
      run("go test ./...", "--- FAIL: TestA\nFAIL\nok  \tb\t0.1s"),
    ],
    [
      "cargo FAILED",
      run("cargo test", "test result: FAILED. 2 passed; 1 failed"),
    ],
    ["退出码非 0", run("bun test", " 5 pass\n 0 fail", 1)],
    ["不是测试命令", run("cat report.txt", " 5 pass\n 0 fail")],
    ["认不出摘要", run("bun test", "done")],
  ];
  for (const [name, result] of notAdded) {
    test(`${name}：不加`, () => {
      expect(testsPassedHint(result)).toBeUndefined();
    });
  }

  test("开关 off 关掉", () => {
    expect(
      testsPassedHint(run("bun test", " 5 pass\n 0 fail"), {
        XIONGBAO_TESTS_PASSED_HINT: "off",
      }),
    ).toBeUndefined();
  });

  test("offloadCommandResult：提示在结果末尾；输出很长时也在", async () => {
    const small = await offloadCommandResult(
      run("bun test", " 5 pass\n 0 fail"),
      {
        id: "t1",
      },
    );
    expect(small.hint).toBe(TESTS_PASSED_HINT);
    expect(Object.keys(small).at(-1)).toBe("hint");
    const big = await offloadCommandResult(
      run("bun test", `${lines(130)}\n 5 pass\n 0 fail`),
      { id: "t2" },
    );
    expect(big.hint).toBe(TESTS_PASSED_HINT);
    expect(big.outputNote).toBeDefined();
    const failed = await offloadCommandResult(
      run("bun test", " 4 pass\n 1 fail", 1),
      {
        id: "t3",
      },
    );
    expect(failed.hint).toBeUndefined();
  });
});

/*
 * 第一次踩坑提速（2026-12-02）：大目录的列表截到 {@link LIST_INLINE_CHARS}，同一轮里没改过的文件不再整份重发。
 */
describe("computer_list_files 的大列表", () => {
  const entry = (n: number) => ({
    path: `src/module-${String(n).padStart(4, "0")}/index.ts`,
    kind: "file" as const,
    bytes: 1200 + n,
  });
  const listing = (count: number) => ({
    path: ".",
    entries: Array.from({ length: count }, (_, index) => entry(index + 1)),
    truncated: false,
  });

  test("超过上限：整份（连同说明）不超过上限，留前面一段，末尾一条标出截断，说明共多少条、换更具体的路径", () => {
    const big = listing(400);
    expect(JSON.stringify(big).length).toBeGreaterThan(LIST_INLINE_CHARS);
    const result = shrinkFileList(big);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(
      LIST_INLINE_CHARS,
    );
    const kept = result.entries.slice(0, -1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(big.entries.slice(0, kept.length));
    // 活动面板把字符串条目原样显示：截断在面板里也看得见。
    const marker = result.entries.at(-1);
    expect(typeof marker).toBe("string");
    expect(String(marker)).toContain(`${400 - kept.length} 条未列出`);
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(400);
    const note = String(result.outputNote);
    expect(note).toContain("400");
    expect(note).toContain("截断");
    expect(note).toContain("路径");
    expect(note).toContain("如有 computer_glob");
  });

  test("截之前先浅后深，.git 和 node_modules 放最后：顶层的 package.json、src 留下", () => {
    const objects = Array.from({ length: 300 }, (_, index) => ({
      path: `.git/objects/${String(index).padStart(2, "0")}/abcdef0123456789`,
      kind: "file" as const,
      bytes: 100,
    }));
    const modules = Array.from({ length: 100 }, (_, index) => ({
      path: `node_modules/pkg-${index}/index.js`,
      kind: "file" as const,
      bytes: 100,
    }));
    const listingWithGit = {
      path: ".",
      entries: [
        { path: ".git", kind: "folder" as const },
        ...objects,
        ...modules,
        { path: "node_modules", kind: "folder" as const },
        { path: "src/import.ts", kind: "file" as const, bytes: 900 },
        { path: "src", kind: "folder" as const },
        { path: "package.json", kind: "file" as const, bytes: 300 },
      ],
      truncated: false,
    };
    const paths = shrinkFileList(listingWithGit).entries.map((each) =>
      typeof each === "string" ? each : each.path,
    );
    expect(paths.slice(0, 3)).toEqual(["src", "package.json", "src/import.ts"]);
    expect(paths).not.toContain(".git/objects/00/abcdef0123456789");
  });

  test("配对的 Windows 电脑答的 `\\` 路径也先浅后深，.git、node_modules 放最后", () => {
    const deep = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `${prefix}\\${String(index).padStart(3, "0")}\\abcdef0123456789.js`,
        kind: "file" as const,
        bytes: 100,
      }));
    const listing = {
      path: ".",
      entries: [
        ...deep(".git\\objects", 200),
        ...deep("node_modules\\pkg", 100),
        { path: "src\\import.ts", kind: "file" as const, bytes: 900 },
        { path: "package.json", kind: "file" as const, bytes: 300 },
      ],
      truncated: false,
    };
    const paths = shrinkFileList(listing).entries.map((each) =>
      typeof each === "string" ? each : each.path,
    );
    expect(paths.slice(0, 2)).toEqual(["package.json", "src\\import.ts"]);
  });

  test("电脑那边已经截过的列表：说「多条」，字句通顺", () => {
    const result = shrinkFileList({ ...listing(400), truncated: true });
    const marker = String(result.entries.at(-1));
    expect(marker).toMatch(/^…另有 \d+ 多条未列出（已截断）$/);
    expect(String(result.outputNote)).toContain("共至少 400 条");
  });

  test("一条就超过上限：至少留一条", () => {
    const huge = {
      path: ".",
      entries: [
        { path: `${"a".repeat(5_000)}.txt`, kind: "file" as const },
        { path: "b.txt", kind: "file" as const },
      ],
      truncated: false,
    };
    const result = shrinkFileList(huge);
    expect(result.entries[0]).toEqual(huge.entries[0]);
    expect(String(result.entries[1])).toContain("1 条未列出");
  });

  test("没超过上限的列表原样给", () => {
    const small = listing(10);
    expect(shrinkFileList(small)).toBe(small);
  });
});

describe("同一轮里重复的整份读", () => {
  const read = (path: string, text: string, truncated = false) => ({
    path,
    text,
    bytes: Buffer.byteLength(text),
    truncated,
  });
  /** 一份够长、会被折叠的文件（超过 FOLD_MIN_CHARS）。 */
  const long = lines(30);

  test("最近几步里整读过、没改过的文件：短提示放在 text 里（活动面板读它），带行数和按行段读的说法", () => {
    expect(long.length).toBeGreaterThan(FOLD_MIN_CHARS);
    const ledger = createReadLedger();
    const first = ledger.wholeRead(
      read("src/a.ts", long),
      { path: "src/a.ts" },
      { step: 3 },
    );
    expect(first.text).toBe(long);
    const second = ledger.wholeRead(
      read("src/a.ts", long),
      { path: "./src/a.ts" },
      { step: 4 },
    );
    expect(second.unchanged).toBe(true);
    const note = String(second.text);
    expect(note).toContain("已经读过");
    expect(note).toContain("30 行");
    expect(note).toContain("offset");
  });

  test("上次整读已在折叠范围之外（隔了 FOLD_KEEP_STEPS 步以上）：照常整份返回", () => {
    const ledger = createReadLedger();
    ledger.wholeRead(read("a.ts", long), { path: "a.ts" }, { step: 2 });
    const later = ledger.wholeRead(
      read("a.ts", long),
      { path: "a.ts" },
      { step: 2 + FOLD_KEEP_STEPS + 1 },
    );
    expect(later.text).toBe(long);
    // 不知道第几步时，长文件也照常返回。
    expect(ledger.wholeRead(read("a.ts", long), { path: "a.ts" }).text).toBe(
      long,
    );
  });

  test("边界：隔 FOLD_KEEP_STEPS − 1 步再读回短提示，隔 FOLD_KEEP_STEPS 步照常整份", () => {
    const at = (gap: number) => {
      const ledger = createReadLedger();
      ledger.wholeRead(read("a.ts", long), { path: "a.ts" }, { step: 10 });
      return ledger.wholeRead(
        read("a.ts", long),
        { path: "a.ts" },
        { step: 10 + gap },
      );
    };
    expect(at(FOLD_KEEP_STEPS - 1).unchanged).toBe(true);
    expect(at(FOLD_KEEP_STEPS).text).toBe(long);
  });

  test("和一轮之内的折叠对齐：回短提示时，模型读到它的那次调用里上次的全文没被折掉", () => {
    /*
     * 第 0 步整读一个长文件，中间几步是短结果，第 gap 步再读。短提示在下一次模型调用里被读到，那时的提示
     * 有 gap + 1 步；用 toolkit 的 `foldEarlyResults`（预算压到 1，一定越线）看第 0 步的全文还在不在。
     */
    const promptAfter = (gap: number, reread: string) =>
      Array.from({ length: gap + 1 }, (_, step) => {
        const id = `call-${step}`;
        const name =
          step === 0 || step === gap ? "computer_read_file" : "computer_grep";
        const value = step === 0 ? long : step === gap ? reread : "ok";
        return [
          {
            role: "assistant",
            content: [
              { type: "tool-call", toolCallId: id, toolName: name, input: {} },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: id,
                toolName: name,
                output: { type: "text", value },
              },
            ],
          },
        ];
      }).flat();
    for (let gap = 1; gap <= FOLD_KEEP_STEPS + 2; gap += 1) {
      const ledger = createReadLedger();
      ledger.wholeRead(read("a.ts", long), { path: "a.ts" }, { step: 0 });
      const again = ledger.wholeRead(
        read("a.ts", long),
        { path: "a.ts" },
        { step: gap },
      );
      const prompt = promptAfter(gap, again.text) as unknown as Parameters<
        typeof foldEarlyResults
      >[0];
      const folded = foldEarlyResults(prompt, { window: 1_000_000, budget: 1 });
      const first = folded[1] as unknown as {
        content: { output: { value: string } }[];
      };
      const stillThere = first.content[0]?.output.value === long;
      // 回了短提示，全文就一定还在；全文已被折掉，就一定整份重发。
      expect({ gap, note: again.unchanged === true }).toEqual({
        gap,
        note: stillThere,
      });
    }
  });

  test("短到不会被折叠的文件：隔多少步都只回短提示", () => {
    const ledger = createReadLedger();
    ledger.wholeRead(read("a.ts", "short"), { path: "a.ts" }, { step: 0 });
    expect(
      ledger.wholeRead(read("a.ts", "short"), { path: "a.ts" }, { step: 50 })
        .unchanged,
    ).toBe(true);
  });

  test("电脑那边就截过的读（truncated）不记账", () => {
    const ledger = createReadLedger();
    ledger.wholeRead(read("a.ts", "x", true), { path: "a.ts" });
    expect(
      ledger.wholeRead(read("a.ts", "x", true), { path: "a.ts" }).text,
    ).toBe("x");
  });

  test("带行段的读照常返回，也不算整读", () => {
    const ledger = createReadLedger();
    const ranged = { path: "a.ts", offset: 1, limit: 5 };
    expect(ledger.wholeRead(read("a.ts", "x"), ranged).text).toBe("x");
    expect(ledger.wholeRead(read("a.ts", "x"), { path: "a.ts" }).text).toBe(
      "x",
    );
    expect(ledger.wholeRead(read("a.ts", "x"), ranged).text).toBe("x");
  });

  test("写过、改过、被命令写过之后再读：照常返回", () => {
    const ledger = createReadLedger();
    const again = (path: string) =>
      ledger.wholeRead(read(path, "same"), { path });
    for (const path of ["a.ts", "src/b.ts", "src/c.ts", "d.ts"]) again(path);
    ledger.wrote("a.ts");
    ledger.ran("cd src && sed -i 's/x/y/' b.ts");
    ledger.ran("echo hi > src/c.ts");
    expect(again("a.ts").text).toBe("same");
    expect(again("src/b.ts").text).toBe("same");
    expect(again("src/c.ts").text).toBe("same");
    // 看不出写了它的命令不动它的记录。
    ledger.ran("ls -la");
    expect(again("d.ts").unchanged).toBe(true);
    // 一读之后又照常记下：再读一次就是重复的。
    expect(again("a.ts").unchanged).toBe(true);
  });

  test("内容变了（脚本改的，命令里看不出）：照常返回", () => {
    const ledger = createReadLedger();
    ledger.wholeRead(read("a.ts", "one"), { path: "a.ts" });
    ledger.ran("python fix.py");
    expect(ledger.wholeRead(read("a.ts", "two"), { path: "a.ts" }).text).toBe(
      "two",
    );
  });

  test("同一步里还有会改东西的调用、或读的是另一个 root：照常返回", () => {
    const ledger = createReadLedger();
    ledger.wholeRead(read("a.ts", "x"), { path: "a.ts" });
    expect(
      ledger.wholeRead(
        read("a.ts", "x"),
        { path: "a.ts" },
        { stepWrites: true },
      ).text,
    ).toBe("x");
    expect(
      ledger.wholeRead(read("a.ts", "x"), { path: "a.ts", root: "fld_1" }).text,
    ).toBe("x");
  });
});
