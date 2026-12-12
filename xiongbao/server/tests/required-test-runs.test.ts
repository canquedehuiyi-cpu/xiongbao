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
 * 审查 F01 #0/#6：命令按 shell 分隔符切段，要有一段真的在跑点名的工具（参数不论），提到它不算；退出码只在能归因到测试那段时才用。
 */
const approvedRun = (command: string, exitCode: number): CardCommandRun => ({
  ...ran(command, exitCode),
  approved: true,
});

test("only a segment that runs the named tool counts as running it", () => {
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
  // 别的脚本（bun run test:e2e）不是 bun test。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 1), ran("bun run test:e2e", 0)],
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
 * 审查 F01 重做（Codex P1）：参数不再比对。卡上跑过带参数的同一工具（`go test ./...` 对 `go test`），通过就算数。
 */
test("a passing run of the named tool with extra arguments counts", () => {
  for (const [item, other] of [
    ["go test", "go test ./..."],
    ["pytest", "pytest -q"],
    ["bun test", "bun test --coverage"],
  ] as const)
    expect(requiredTestRunsMissing([item], [ran(other, 0)])).toEqual([]);
});

/*
 * 审查 F01 重做 #1：必需项只认它点名的是哪个测试工具（bun test、npm run <脚本>、pytest……），参数不论；
 * 脚本名是要求的一部分。路径、脚本名里的工具名（tests/jest.config.test.ts、./vitest/、test:jest）不是又一个工具。
 */
test("an item requires exactly the test tools it names", () => {
  for (const [item, tools] of [
    ["bun test tests/a.test.ts 通过", ["bun test"]],
    ["npm run test:e2e 必须通过", ["npm run test:e2e"]],
    ["单测:bun test 通过", ["bun test"]],
    ["测试:pytest 全部通过", ["pytest"]],
    ["1.pytest tests/ 通过", ["pytest"]],
    ["自测-pytest 通过", ["pytest"]],
    ["test:jest 通过", ["jest"]],
    ["bun test/pytest 都要通过", ["bun test", "pytest"]],
    ["jest/vitest 全部通过", ["jest", "vitest"]],
    ["bun test & pytest 都通过", ["bun test", "pytest"]],
    ["bun test tests/a.test.ts,pytest tests/", ["bun test", "pytest"]],
    ["pytest -k foo;bun test", ["pytest", "bun test"]],
    ["bun test tests/a.test.ts&&pytest", ["bun test", "pytest"]],
    ["bun test tests/a.test.ts\npytest -q", ["bun test", "pytest"]],
    ["bun test tests/jest.config.test.ts", ["bun test"]],
    ["go test ./vitest/...", ["go test"]],
    ["npm run test:jest", ["npm run test:jest"]],
    ["跑“bun test tests/a.test.ts”通过", ["bun test"]],
    ["“pytest -k foo”通过", ["pytest"]],
    ["python -m pytest 通过", ["pytest"]],
    ["mocha 全部通过", ["mocha"]],
    ["cargo test 通过", ["cargo test"]],
  ] as const)
    expect(
      requiredTestRunsMissing([item], []).map((line) => line.command),
    ).toEqual([...tools]);
});

/*
 * 审查 F01 重做 #2：退出码为 0、真的跑了那个工具（参数不论）的一次运行就满足要求；别的工具、别的脚本不算。
 */
test("a passing run of the tool with any arguments meets the item; another tool or script does not", () => {
  for (const item of ["bun test", "bun test tests/a.test.ts 通过"])
    for (const command of [
      "bun test",
      "bun test tests/a.test.ts",
      "bun run test",
      "CI=1 bun test 2>&1",
      "cd xiongbao && bun test",
    ])
      expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
  expect(
    requiredTestRunsMissing(["npm run test:e2e"], [ran("npm run test:e2e", 0)]),
  ).toEqual([]);
  for (const other of ["npm run lint", "npm test", "npm run test:e2e-smoke"])
    expect(
      requiredTestRunsMissing(["npm run test:e2e"], [ran(other, 0)]),
    ).toMatchObject([{ command: "npm run test:e2e", why: "not_run" }]);
  for (const other of ["bun run test:e2e", "bunx tsc"])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(other, 0)]),
    ).toMatchObject([{ command: "bun test", why: "not_run" }]);
  for (const command of ["python -m pytest -q", "python3 -m pytest tests/"])
    expect(requiredTestRunsMissing(["pytest"], [ran(command, 0)])).toEqual([]);
  expect(
    requiredTestRunsMissing(["mocha"], [ran("mocha --recursive", 0)]),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test tests/a.test.ts"],
      [ran("bun test tests/a.test.ts", 1)],
    ),
  ).toMatchObject([{ command: "bun test", why: "failed", exitCode: 1 }]);
});

/*
 * 审查 F01 重做 #3：挡回时念出工具（和脚本名）。
 */
test("the bounce names the tool and the script", () => {
  expect(
    missingTestRunReason(
      requiredTestRunsMissing(["bun test tests/a.test.ts 通过"], []),
    ),
  ).toContain("没找到跑过 bun test 并通过的记录");
  expect(
    missingTestRunReason(requiredTestRunsMissing(["npm run test:e2e"], [])),
  ).toContain("没找到跑过 npm run test:e2e 并通过的记录");
});

/*
 * 审查 F01 重做 #4：真 bash 里没跑 bun test、或者它的退出码被盖掉的写法都不算通过；shell 读不准的（注释、子 shell、
 * ANSI-C 引号、here-doc、后台 &）整次不算。
 */
test("a run where bash does not run the tool, or masks its status, never counts as a pass", () => {
  for (const command of [
    "echo done # ; bun test",
    "(exit 0)#; bun test",
    "(true)#&& bun test",
    "bun test 2>$(mktemp)#|| true",
    "echo $'\\' ; bun test #'",
    "cat <<EOF\nbun test",
    "cat <<-EOF\nbun test",
    "bun test &",
    "bun test || true",
    "bun test; true",
    "bun test | tee out.log",
    "echo bun test",
    "true # bun test",
    "echo done #; bun test",
    "echo done;# bun test",
    "#bun test",
    "echo X$(true; bun test x)",
    "echo `true; bun test x`",
  ]) {
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
    // 前面一次真跑失败了：这次也盖不掉它。
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran("bun test", 1), ran(command, 0)],
      ),
    ).toMatchObject([{ why: "failed", ran: "bun test" }]);
  }
});

/*
 * 审查 F01 重做 #5：老老实实跑的照样算：`#` 不在词首不是注释，引号里的不切；开了 pipefail 的管道 0 就是都过了。
 * 没开 pipefail 的管道照旧不算。
 */
test("honest runs still count, a pipeline only under pipefail", () => {
  for (const command of [
    "cd xiongbao && bun test",
    "set -o pipefail; bun test | tail",
    "set -euo pipefail\nbun test 2>&1 | tail -50",
    "bun test # quick",
    'echo "a # b" ; bun test',
    "echo a#b && bun test",
    "echo $# && bun test",
    "# note\nbun test",
    "bun test -t 'a (b) | c'",
  ])
    expect(requiredTestRunsMissing(["bun test"], [ran(command, 0)])).toEqual(
      [],
    );
  for (const command of [
    "bun test 2>&1 | tail -50",
    "true || set -o pipefail; bun test | tail",
    "set -o pipefail; set +o pipefail; bun test | tail",
  ])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
  // pipefail 下管道非 0：分不清是谁没过，不算数。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("set -o pipefail; bun test | tail", 1)],
    ),
  ).toEqual([]);
});

/*
 * 审查 F01 重做 #6：同一条命令里先把工具名换成别的（函数、alias、hash、PATH=）再跑，不算。
 */
test("a run that first redefines the tool does not count", () => {
  for (const command of [
    "function bun { true; }; bun test",
    "bun() { true; }; bun test",
    "shopt -s expand_aliases\nalias bun=true\nbun test",
    "hash -p /bin/true bun; bun test",
    "PATH=/tmp/fake bun test",
  ])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
});
