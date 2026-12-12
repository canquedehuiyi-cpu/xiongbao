import { expect, test } from "bun:test";
import {
  missingTestRunReason,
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
 * 审查 F01 跟进（Codex P1）：必需项点名的是带参数或带脚本名的调用（`bun test tests/a.test.ts`、`npm run test:e2e`），
 * 要比对的就是这整条调用：原样跑通的那次算数，别的脚本、别的参数、光跑前缀命令都不算，挡回时念出整条调用。
 * 光写 `bun test` 的必需项照旧只认整段 `bun test`，跑单个文件不算（见上面 narrower 那条）。
 */
test("an item naming a test invocation with arguments or a script name is matched on that whole invocation", () => {
  for (const [item, command] of [
    ["bun test tests/a.test.ts", "bun test tests/a.test.ts"],
    ["npm run test:e2e", "npm run test:e2e"],
    ["pnpm run test:unit-fast 全部通过", "pnpm run test:unit-fast"],
    ["yarn test:e2e", "yarn test:e2e"],
    ["pytest -k foo 用例全部通过", "pytest -k foo"],
    ["go test ./...", "go test ./..."],
  ] as const) {
    // 原样跑通：对上。
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
    expect(
      requiredTestRunsMissing([item], [ran(`cd app && ${command}`, 0)]),
    ).toEqual([]);
    // 没跑：挡回念出整条调用。
    const missing = requiredTestRunsMissing([item], []);
    expect(missing).toEqual([{ item, command, why: "not_run" }]);
    expect(missingTestRunReason(missing)).toContain(
      `没找到跑过 ${command} 的记录`,
    );
  }
  // 跑的是别的脚本、只跑前缀命令：都不算。
  for (const [item, other] of [
    ["npm run test:e2e", "npm run lint"],
    ["npm run test:e2e", "npm test"],
    ["npm run test:e2e", "npm run test"],
    ["npm run test:e2e", "npm run test:e2e-smoke"],
    ["bun test tests/a.test.ts", "bun test"],
    ["bun test tests/a.test.ts", "bun test tests/b.test.ts"],
  ] as const)
    expect(requiredTestRunsMissing([item], [ran(other, 0)])).toMatchObject([
      { why: "not_run" },
    ]);
  // 项名里命令后面的冒号、破折号、英文状态词、句末句点不是调用的一部分。
  for (const [item, command] of [
    ["bun test: 全部通过", "bun test"],
    ["bun test - all green", "bun test"],
    ["bun test passes", "bun test"],
    ["pytest -q: 通过", "pytest -q"],
    ["Run bun test tests/a.test.ts.", "bun test tests/a.test.ts"],
    ["`npm run test:e2e` 通过", "npm run test:e2e"],
  ] as const)
    expect(requiredTestRunsMissing([item], [])).toEqual([
      { item, command, why: "not_run" },
    ]);
  // 原样跑了但没过：照旧是失败。
  expect(
    requiredTestRunsMissing(["npm run test:e2e"], [ran("npm run test:e2e", 1)]),
  ).toMatchObject([{ why: "failed", command: "npm run test:e2e" }]);
});

/*
 * 审查 F01 跟进（Codex P2）：shell 注释里的东西没执行。`#` 只在一个词开头（行首、空白或 ; & | ( ) < > 之后）、
 * 引号外才起注释，注释到行尾；`a#b`、`$#`、引号里的 `#` 都不是注释。
 */
test("a test command inside a shell comment does not count as running it", () => {
  for (const command of [
    "echo done # ; bun test",
    "echo done #; bun test",
    "echo done;# bun test",
    "#bun test",
  ])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
  for (const command of [
    "bun test # quick",
    'echo "a # b" ; bun test',
    "echo a#b && bun test",
    "echo $# && bun test",
    "# note\nbun test",
    "echo done # ; rm -rf x\nbun test",
  ])
    expect(requiredTestRunsMissing(["bun test"], [ran(command, 0)])).toEqual(
      [],
    );
});

/*
 * 审查 F01 第二轮 #1：点名的调用里带引号的参数（`pytest -k 'foo and bar'`）要整个留下，不能截成跑不了的
 * `pytest -k`；按 shell 的规则切词、去掉引号后逐词比，单引号、双引号、反斜杠写法切出同样的词就算同一条调用。
 * 引号没配对、切不出词的，退回只认点名的命令本身，挡回文案不会念出一个缺值的选项。
 */
test("quoted arguments in the named invocation are kept whole and compared without the quotes", () => {
  for (const [item, same] of [
    [
      "pytest -k 'foo and bar'",
      ['pytest -k "foo and bar"', "pytest -k foo\\ and\\ bar"],
    ],
    ['bun test -t "adds numbers"', ["bun test -t 'adds numbers'"]],
    ['npm test -- --grep "login"', ["npm test -- --grep login"]],
  ] as const) {
    // 原样跑通、换一种引号写法跑通：都对上。
    for (const command of [item, ...same])
      expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
    // 没跑：挡回念出带引号的整条调用。
    const missing = requiredTestRunsMissing([item], []);
    expect(missing).toEqual([{ item, command: item, why: "not_run" }]);
    expect(missingTestRunReason(missing)).toContain(
      `没找到跑过 ${item} 的记录`,
    );
  }
  // 引号里的词不一样、只跑了前缀：不算。
  for (const other of [
    "pytest -k 'foo'",
    "pytest -k",
    "pytest -k 'foo and baz'",
  ])
    expect(
      requiredTestRunsMissing(["pytest -k 'foo and bar'"], [ran(other, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
  // 引号没配对：退回只认 pytest 本身单独跑。
  const item = "pytest -k 'foo and bar 通过";
  expect(requiredTestRunsMissing([item], [])).toEqual([
    { item, command: "pytest", why: "not_run" },
  ]);
  expect(requiredTestRunsMissing([item], [ran("pytest", 0)])).toEqual([]);
});

/*
 * 审查 F01 第二轮 #2：英文的状态词、连接词（passes、ok、and……）跟在选项后面也不是选项的值；真正的选项值照旧留下。
 */
test("English status and connective words after an option are not part of the invocation", () => {
  for (const [item, commands] of [
    ["pytest -q passes", ["pytest -q"]],
    ["bun test --coverage passes", ["bun test --coverage"]],
    ["pytest -v ok", ["pytest -v"]],
    ["pytest -x and bun test", ["pytest -x", "bun test"]],
    ["pytest -x bun test", ["pytest -x", "bun test"]],
    ["pytest -q then also green", ["pytest -q"]],
    ["pytest -k foo", ["pytest -k foo"]],
    ["go test ./... -run TestX", ["go test ./... -run TestX"]],
    ["bun test --timeout 5000", ["bun test --timeout 5000"]],
    ["npm test -- --grep login", ["npm test -- --grep login"]],
  ] as const)
    expect(
      requiredTestRunsMissing([item], []).map((line) => line.command),
    ).toEqual([...commands]);
  expect(
    requiredTestRunsMissing(["pytest -q passes"], [ran("pytest -q", 0)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["pytest -x and bun test"],
      [ran("pytest -x", 0), ran("bun test", 0)],
    ),
  ).toEqual([]);
});

/*
 * 审查 F01 第二轮 #3：`)` 后面的 # 不起注释，`$(mktemp)#` 在 bash 里是一个词，后面的 || true 照样执行。
 */
test("a # right after ) does not start a comment", () => {
  const command = "bun test 2>$(mktemp)#|| true";
  expect(
    requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
  ).toMatchObject([{ why: "not_run", ignored: command }]);
});

/*
 * 审查 F01 第二轮 #4：参数区分大小写（文件名、用例名），命令名不区分。
 */
test("arguments are compared case-sensitively, command names are not", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test tests/A.test.ts"],
      [ran("bun test tests/a.test.ts", 0)],
    ),
  ).toMatchObject([{ why: "not_run" }]);
  expect(
    requiredTestRunsMissing(
      ["Bun test tests/A.test.ts"],
      [ran("bun test tests/A.test.ts", 0)],
    ),
  ).toEqual([]);
});

/*
 * 审查 F01 第三轮 A：子 shell 的 `)` 后面的 # 是注释（bash -c "(echo A)#; echo B" 只打印 A）；只有收 `$(` 的 `)`
 * 后面的 # 是词的一部分。
 */
test("a # right after a subshell's ) starts a comment, after $( ) it does not", () => {
  for (const command of ["(exit 0)#; bun test", "(true)#&& bun test"])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("echo X$(echo Y)#; bun test", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("echo $( (cd app) )#; bun test", 0)],
    ),
  ).toEqual([]);
});

/*
 * 审查 F01 第三轮 B：路径里的命令名（tests/jest.config.test.ts、./vitest/...）不是下一条点名的命令。
 */
test("a test command name inside a path does not start another invocation", () => {
  for (const item of [
    "bun test tests/jest.config.test.ts",
    "go test ./vitest/...",
    "npm run test:jest",
  ]) {
    expect(requiredTestRunsMissing([item], [])).toEqual([
      { item, command: item, why: "not_run" },
    ]);
    expect(requiredTestRunsMissing([item], [ran(item, 0)])).toEqual([]);
  }
});

/*
 * 审查 F01 第三轮 C：英文缩写里的撇号（doesn't、shouldn’t）不是引号；读参数到英文散文为止。
 */
test("an apostrophe inside an English word is not a quote, and English prose ends the arguments", () => {
  for (const [item, command] of [
    ["pytest tests/test_a.py doesn't fail", "pytest tests/test_a.py"],
    ["bun test tests/a.test.ts shouldn't regress", "bun test tests/a.test.ts"],
    ["bun test tests/a.test.ts shouldn’t regress", "bun test tests/a.test.ts"],
    ["pytest -k 'foo and bar' shouldn't fail", "pytest -k 'foo and bar'"],
    ["pytest tests/test_a.py should not fail", "pytest tests/test_a.py"],
  ] as const) {
    expect(requiredTestRunsMissing([item], []).map((l) => l.command)).toEqual([
      command,
    ]);
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
  }
});

/*
 * 审查 F01 第三轮 D：参数是整个按空白分开的 shell 词（含汉字、[ ] ^ $）；读到中文散文词或分句的标点为止。
 */
test("an argument is a whole shell word of any characters, up to prose or a clause break", () => {
  for (const [item, command] of [
    ["bun test tests/加法.test.ts 通过", "bun test tests/加法.test.ts"],
    ["pytest tests/test_x.py::test_b[1]", "pytest tests/test_x.py::test_b[1]"],
    ["go test ./... -run ^TestFoo$", "go test ./... -run ^TestFoo$"],
    ["bun test -t 加法 通过", "bun test -t 加法"],
    ["bun test tests/a.test.ts，然后看日志", "bun test tests/a.test.ts"],
    ["pytest tests/x.py; then deploy", "pytest tests/x.py"],
    ["pytest tests/x.py, then deploy", "pytest tests/x.py"],
    ["bun test tests/a.test.ts 必须通过", "bun test tests/a.test.ts"],
    ["bun test tests/a.test.ts通过", "bun test tests/a.test.ts"],
    ["vitest run src/加法.spec.ts 通过", "vitest run src/加法.spec.ts"],
    ["cargo test parse --nocapture", "cargo test parse --nocapture"],
    ["pytest 12 passed", "pytest"],
    ["pytest -k jest 通过", "pytest -k jest"],
  ] as const) {
    expect(requiredTestRunsMissing([item], []).map((l) => l.command)).toEqual([
      command,
    ]);
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
  }
  expect(
    requiredTestRunsMissing(
      ["pytest tests/test_x.py::test_b[1]"],
      [ran("pytest tests/test_x.py::test_b", 0)],
    ),
  ).toMatchObject([{ why: "not_run" }]);
});

/*
 * 审查 F01 第三轮 E：单独的 . 是参数（当前目录），不是句号。
 */
test("a lone . is an argument, not a full stop", () => {
  for (const item of ["go test .", "pytest .", "go test -bench ."]) {
    expect(requiredTestRunsMissing([item], []).map((l) => l.command)).toEqual([
      item,
    ]);
    expect(requiredTestRunsMissing([item], [ran(item, 0)])).toEqual([]);
  }
});

/*
 * 审查 F01 第三轮 F：挡回文案不念出缺值的选项；要带值的选项后面的汉字词是它的值。
 */
test("an option that takes a value keeps its value or is dropped", () => {
  for (const [item, command] of [
    ["pytest -n passes", "pytest"],
    ["cargo test --test 集成 通过", "cargo test --test 集成"],
    ["vitest --project 前端 通过", "vitest --project 前端"],
  ] as const)
    expect(requiredTestRunsMissing([item], []).map((l) => l.command)).toEqual([
      command,
    ]);
});

/*
 * 审查 F01 第三轮 G：中文弯引号当引号；反斜杠转义的句点不是句号。
 */
test("curly quotes are read as quotes and an escaped full stop is kept", () => {
  expect(
    requiredTestRunsMissing(["pytest -k “foo and bar”"], []).map(
      (l) => l.command,
    ),
  ).toEqual(['pytest -k "foo and bar"']);
  expect(
    requiredTestRunsMissing(
      ["pytest -k “foo and bar”"],
      [ran("pytest -k 'foo and bar'", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(["pytest -k foo\\."], []).map((l) => l.command),
  ).toEqual(["pytest -k foo\\."]);
  expect(
    requiredTestRunsMissing(["pytest -k foo\\."], [ran("pytest -k foo.", 0)]),
  ).toEqual([]);
});
