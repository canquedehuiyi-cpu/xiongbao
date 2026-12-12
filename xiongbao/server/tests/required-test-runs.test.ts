import { expect, test } from "bun:test";
import {
  isStrictTestKind,
  missingTestRunReason,
  requiredItemMet,
  requiredItemsOf,
  requiredTestRunsMissing,
} from "../src/tasks/evidence-gate";
import type { CardCommandRun } from "../src/tasks/rerun-gate";

/*
 * 交付前审计 F01（2026-12-12）：「必需：bun test」要绑定这张卡里实际跑过、退出码为 0 的那次运行，
 * 自查里写得再像也不算。只看点了名的测试命令；同一个命令跑过几次，看最后一次。
 */
let at = 0;
const ran = (command: string, exitCode: number): CardCommandRun => ({
  command,
  exitCode,
  output: "",
  stdout: "",
  stderr: "",
  truncated: false,
  approved: false,
  at: at++,
  toolCallId: `c${at}`,
});

test("a named test command with no run on the card is missing", () => {
  expect(requiredTestRunsMissing(["bun test"], [])).toEqual([
    { item: "bun test", command: "bun test", why: "not_run" },
  ]);
  expect(requiredTestRunsMissing(["bun test"], [ran("npm test", 0)])).toEqual([
    { item: "bun test", command: "bun test", why: "not_run" },
  ]);
});

test("the last run of the named command decides", () => {
  expect(
    requiredTestRunsMissing(["bun test"], [ran("cd app && bun test", 0)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(["bun test"], [ran("cd app && bun test", 1)]),
  ).toEqual([
    {
      item: "bun test",
      command: "bun test",
      why: "failed",
      ran: "cd app && bun test",
      exitCode: 1,
    },
  ]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 1), ran("bun test", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("bun test", 1)],
    ),
  ).toHaveLength(1);
});

test("bun run test counts for bun test; items without a named command are left to the text check", () => {
  expect(
    requiredTestRunsMissing(["bun test"], [ran("bun run test", 0)]),
  ).toEqual([]);
  expect(requiredTestRunsMissing(["运行测试", "汇总表"], [])).toEqual([]);
  expect(requiredTestRunsMissing(["pytest 通过"], [ran("pytest", 0)])).toEqual(
    [],
  );
});

/*
 * 审查 F01 #0/#6：命令按 shell 分隔符切段，每段要整段等于点名的命令，子串不算；退出码只在能归因到测试那段时才用。
 */
const approvedRun = (command: string, exitCode: number): CardCommandRun => ({
  ...ran(command, exitCode),
  approved: true,
});

test("only a segment that is exactly the named command counts as running it", () => {
  // echo、grep 里提到命令不算跑过；最后一次真跑的是失败的那次。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 1), ran("echo bun test", 0)],
    ),
  ).toMatchObject([{ why: "failed", ran: "bun test", exitCode: 1 }]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("grep -rn 'bun test' README.md", 1)],
    ),
  ).toEqual([]);
  // 别的工具链、跑单个文件、别的脚本都不是那条命令。
  expect(
    requiredTestRunsMissing(["npm test"], [ran("pnpm test", 0)]),
  ).toMatchObject([{ why: "not_run" }]);
  expect(
    requiredTestRunsMissing(["go test"], [ran("cargo test", 0)]),
  ).toMatchObject([{ why: "not_run" }]);
  for (const narrower of ["bun test tests/a.test.ts", "bun run test:e2e"])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran("bun test", 1), ran(narrower, 0)],
      ),
    ).toMatchObject([{ why: "failed", ran: "bun test", exitCode: 1 }]);
  // 引号里的分隔符不切：整条是 bash -c "…"，不是那条命令。
  expect(
    requiredTestRunsMissing(["bun test"], [ran('bash -c "bun test"', 0)]),
  ).toMatchObject([{ why: "not_run" }]);
});

test("an exit code counts only where it can be pinned on the test segment", () => {
  // 全是 &&：0 就是测试通过。
  expect(
    requiredTestRunsMissing(["bun test"], [ran("cd app && bun test", 0)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(["bun test"], [ran("bun test && echo ok", 0)]),
  ).toEqual([]);
  // 引号里的 | 不是管道。
  expect(
    requiredTestRunsMissing(["bun test"], [ran('bun test && echo "8 | 0"', 0)]),
  ).toEqual([]);
  // 测试是最后一段、前面只有 && 或 ;：非 0 就是测试失败。
  for (const command of ["cd app && bun test", "cd app; bun test"])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 1)]),
    ).toMatchObject([{ why: "failed", ran: command, exitCode: 1 }]);
  // 管道、||、测试后面还有 ; 接的命令：这次不算数，既不算通过也不算失败。
  for (const command of [
    "bun test 2>&1 | tail -20",
    "bun test || true",
    "bun test; echo done",
  ]) {
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run", ignored: command }]);
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran("bun test", 1), ran(command, 0)],
      ),
    ).toMatchObject([{ why: "failed", ran: "bun test" }]);
  }
  // 测试后面还有 && 接的命令、整条非 0：分不清是谁没过，也不算数。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("bun test && echo ok", 1)],
    ),
  ).toEqual([]);
});

test("when only uncountable runs are on the card, the bounce says to run the command alone", () => {
  const missing = requiredTestRunsMissing(
    ["bun test"],
    [ran("bun test || true", 0)],
  );
  expect(missingTestRunReason(missing)).toContain(
    "直接单独运行 `bun test`，不要接管道或 || true",
  );
  // 一次都没跑的照旧，不带这句。
  expect(
    missingTestRunReason(requiredTestRunsMissing(["bun test"], [])),
  ).not.toContain("不要接管道");
});

/*
 * 审查 F01 #1：经审批执行的那次（approved）取不到退出码（-1）时，和复跑门一样视为已运行、结果待核，不挡。
 */
test("an approved run with no result is not bounced; an approved run that did fail still is", () => {
  expect(
    requiredTestRunsMissing(["bun test"], [approvedRun("bun test", -1)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 1), approvedRun("bun test", -1)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(["bun test"], [approvedRun("bun test", 1)]),
  ).toMatchObject([{ why: "failed", exitCode: 1 }]);
});

/*
 * 审查 F01 #3：交付物名里带「测试」（测试报告、测试用例清单）不是测试命令，不进运行记录关卡。
 */
test("deliverables named after tests are left out of the run check", () => {
  expect(requiredTestRunsMissing(["测试报告", "测试用例清单"], [])).toEqual([]);
});

/*
 * 审查 F01 跟进 #1：项名里认得出测试命令的，不论后面跟着用例、记录还是报告，都要有运行记录。
 */
test("an item naming a test command is always checked against the runs", () => {
  for (const [item, command] of [
    ["bun test 全部用例通过", "bun test"],
    ["pytest 用例全部通过", "pytest"],
    ["jest 测试报告", "jest"],
    ["bun test 用例清单", "bun test"],
  ] as const)
    expect(requiredTestRunsMissing([item], [])).toEqual([
      { item, command, why: "not_run" },
    ]);
});

/*
 * 审查 F01 跟进 #4：卡上跑过带参数的同一命令时，挡回文案点出跑的是哪条、点名的是哪条；匹配规则不放宽。
 */
test("a run of the named command with extra arguments is named in the bounce but does not count", () => {
  for (const [item, command, other] of [
    ["go test", "go test", "go test ./..."],
    ["pytest", "pytest", "pytest -q"],
    ["bun test", "bun test", "bun test --coverage"],
  ] as const) {
    const missing = requiredTestRunsMissing([item], [ran(other, 0)]);
    expect(missing).toEqual([
      { item, command, why: "not_run", similar: other },
    ]);
    expect(missingTestRunReason(missing)).toContain(
      `卡上跑过的是 \`${other}\`，必需项点名的是 \`${command}\`，请按点名的命令原样运行一次`,
    );
  }
  // 什么相近的都没跑：照旧，不带这句。
  expect(
    missingTestRunReason(requiredTestRunsMissing(["go test"], [ran("ls", 0)])),
  ).not.toContain("卡上跑过的是");
});

/*
 * Codex 复审 #107（P1）：必需项点名的是带参数或带脚本后缀的命令（`bun test tests/a.test.ts`、`npm run test:e2e`）时，
 * 要按点名的整条命令比，不能截成 `bun test`、`npm test`，否则原样跑了点名的命令反而被挡。
 */
test("an item naming a test command with arguments or a script suffix is matched as named", () => {
  for (const [item, command] of [
    ["`bun test tests/a.test.ts` 通过", "bun test tests/a.test.ts"],
    ["bun test tests/a.test.ts 全部通过", "bun test tests/a.test.ts"],
    ["npm run test:e2e 通过", "npm run test:e2e"],
    ["`npm run test:e2e`", "npm run test:e2e"],
    ["pytest -q tests/test_api.py 通过", "pytest -q tests/test_api.py"],
  ] as const) {
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
    expect(requiredTestRunsMissing([item], [])).toEqual([
      { item, command, why: "not_run" },
    ]);
  }
  // 点名了带参数的命令，只跑不带参数的不算。
  expect(
    requiredTestRunsMissing(
      ["bun test tests/a.test.ts 通过"],
      [ran("bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", command: "bun test tests/a.test.ts" }]);
  // 后面跟的是说明文字，不是参数：仍按 `bun test` 比。
  expect(
    requiredTestRunsMissing(["bun test passes"], [ran("bun test", 0)]),
  ).toEqual([]);
});

/*
 * Codex 复审 #107（P2）：`#` 之后是 shell 注释，不执行；注释里的 `; bun test` 不是一段命令。
 */
test("a test command inside a shell comment is not a run of it", () => {
  expect(
    requiredTestRunsMissing(["bun test"], [ran("echo done # ; bun test", 0)]),
  ).toMatchObject([{ why: "not_run" }]);
  expect(
    requiredTestRunsMissing(["bun test"], [ran("# just a note\nbun test", 0)]),
  ).toEqual([]);
  // 引号里、词中间的 # 不是注释。
  expect(
    requiredTestRunsMissing(["bun test"], [ran("echo 'a # b' && bun test", 0)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(["bun test"], [ran("echo a#b && bun test", 0)]),
  ).toEqual([]);
});

/*
 * Codex 复审 #107 第二轮。
 */
test("a path in a named command survives splitting the criteria into items (P1)", () => {
  for (const criteria of [
    "必需：bun test tests/a.test.ts",
    "必需：`bun test tests/a.test.ts`、交付说明",
  ]) {
    const items = requiredItemsOf(criteria);
    expect(items[0]).toBe(
      criteria.includes("`")
        ? "`bun test tests/a.test.ts`"
        : "bun test tests/a.test.ts",
    );
    expect(
      requiredTestRunsMissing(items, [ran("bun test tests/a.test.ts", 0)]),
    ).toEqual([]);
  }
  // 普通的斜杠照旧拆开。
  expect(requiredItemsOf("必需：发票/收据")).toEqual(["发票", "收据"]);
});

test("a run that exits before reaching the test is not a run of it (P2)", () => {
  for (const command of [
    "exit 0; bun test",
    "exit 0 && bun test",
    "return 0; bun test",
    "exec true; bun test",
  ])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
});

test("arguments of a named command keep their case (P2)", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test Foo.test.ts"],
      [ran("bun test foo.test.ts", 0)],
    ),
  ).toMatchObject([{ why: "not_run", command: "bun test Foo.test.ts" }]);
  expect(
    requiredTestRunsMissing(
      ["bun test Foo.test.ts"],
      [ran("BUN TEST Foo.test.ts", 0)],
    ),
  ).toEqual([]);
});

test("test resources are things to hand in, not test runs (P2)", () => {
  for (const item of ["测试数据", "测试环境", "测试账号"]) {
    expect(isStrictTestKind(item)).toBe(false);
    expect(requiredItemMet(item, `交付物：${item}.zip`)).toBe(true);
  }
  expect(isStrictTestKind("测试全部通过")).toBe(true);
});

test("bun run test in the checks counts for a named bun test, as it does in the runs (P2)", () => {
  expect(
    requiredItemMet("bun test", "", ["bun run test: 12 pass, 0 fail"]),
  ).toBe(true);
  expect(
    requiredItemMet("npm run test:e2e", "", ["npm test: 3 pass, 0 fail"]),
  ).toBe(false);
});

/*
 * Codex 复审 #107 第三轮。
 */
test("an environment assignment with a quoted value is not part of the command (P2)", () => {
  for (const command of [
    'NODE_OPTIONS="--max-old-space-size=4096 --experimental-vm-modules" npm test',
    "FOO='a b' BAR=1 npm test",
    'A="x\\" y" npm test',
  ])
    expect(requiredTestRunsMissing(["npm test"], [ran(command, 0)])).toEqual(
      [],
    );
});

test("a test runner's name inside a named command's arguments is not another required command (P2)", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test tests/jest.test.ts"],
      [ran("bun test tests/jest.test.ts", 0)],
    ),
  ).toEqual([]);
  // 正文里另外点名的命令照旧要跑。
  expect(
    requiredTestRunsMissing(
      ["bun test tests/a.test.ts 和 jest"],
      [ran("bun test tests/a.test.ts", 0)],
    ),
  ).toMatchObject([{ command: "jest", why: "not_run" }]);
});

/*
 * Codex 复审 #107 第四轮。
 */
test("a test runner's name inside a filename is not a named command (P2)", () => {
  for (const item of ["jest.config.ts", "vitest.config.ts", "pytest.ini"]) {
    expect(isStrictTestKind(item)).toBe(false);
    expect(requiredItemMet(item, `交付物：${item}`)).toBe(true);
    expect(requiredTestRunsMissing([item], [])).toEqual([]);
  }
});

test("a module-invoked test command keeps its launcher (P2)", () => {
  for (const item of [
    "`python -m pytest`",
    "python -m pytest 通过",
    "python3 -m pytest -q",
  ]) {
    const command = item.replace(/`| 通过/g, "");
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
    expect(requiredTestRunsMissing([item], [])).toEqual([
      { item, command, why: "not_run" },
    ]);
  }
});
