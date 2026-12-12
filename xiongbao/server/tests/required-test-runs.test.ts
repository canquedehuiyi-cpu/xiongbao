import { expect, test } from "bun:test";
import {
  isStrictTestKind,
  missingTestRunReason,
  requiredItemMet,
  requiredTestRunsMissing,
  requiredTestTools,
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
  // 审查 F01 白名单：测试段后面不能再接别的命令（哪怕是 && echo），引号只认 cd 的参数里的。
  for (const command of ["bun test && echo ok", 'bun test && echo "8 | 0"'])
    expect(
      requiredTestRunsMissing(["bun test"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run", ignored: command }]);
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
  ])
    expect(requiredTestRunsMissing(["bun test"], [ran(command, 0)])).toEqual(
      [],
    );
  /*
   * 审查 F01 白名单：注释、cd 参数以外的引号、测试前面不在白名单里的命令（echo……）一律读不准、不算，
   * 哪怕 bash 里它们确实跑了 bun test：单独再跑一次就行，省得去分辨每一种写法。
   */
  for (const command of [
    "bun test # quick",
    'echo "a # b" ; bun test',
    "echo a#b && bun test",
    "echo $# && bun test",
    "# note\nbun test",
    "bun test -t 'a (b) | c'",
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

/*
 * 审查 F01 白名单（对抗核验，2026-12-12）：核验在真 bash 里（PATH 上放一个总是失败的假 bun）跑出了一批退出 0、但 bun 没跑
 * 或者它的失败被盖掉了的写法。每一类里列的是那些写法和同一类的变体（变体有的要事先放好文件才造得出 0，一样不在白名单里）；
 * 「跑了但没跑用例」一类用真的 bun、pytest、go、npm 核过不跑用例也退出 0；PowerShell 一类这里没有 powershell，按
 * agent-computer/src/shell.ts 的写法判断。不再一条条拦已知的花招，改成只认白名单里的写法：
 * 测试前面只能是 cd / pushd / popd、export 或赋值（PATH、BASH_*、npm_config_* 之类不行）、set -e/-u/-x/-o pipefail
 * 这几种、source 虚拟环境的 activate；测试段必须是最后一段，后面只能接 pipefail 下的 tail/head/tee/cat/grep/less 和输出重定向；
 * 命令里只能有可打印 ASCII 和空格、制表符、换行；注释、引号（cd 参数除外）、here-doc、反引号、$( )（cd 参数除外）、括号一律不算。
 */
const notCounted = (item: string, command: string) => {
  expect(requiredTestRunsMissing([item], [ran(command, 0)])).toMatchObject([
    { why: "not_run" },
  ]);
  // 前面一次真跑失败了：这次也盖不掉它。
  expect(
    requiredTestRunsMissing([item], [ran("bun test", 1), ran(command, 0)])
      .length,
  ).toBeGreaterThan(0);
};

test("a shell that exits or replaces itself before the test never counts", () => {
  for (const command of [
    "exit 0; bun test",
    "exit 0\nbun test",
    "true; exit; bun test",
    "exec true; bun test",
    "exec 2>&-; exit 0; bun test",
    "logout; bun test",
    "kill -9 $$; bun test",
    "return 0; bun test",
  ])
    notCounted("bun test", command);
});

test("noexec, set any other way than the allowlisted options, never counts", () => {
  for (const command of [
    "set -n; bun test",
    "set -o noexec; bun test",
    "set -no pipefail; bun test | tail",
    "set -en; bun test",
    "set -e -n; bun test",
    "set -o pipefail -n; bun test | tail",
  ])
    notCounted("bun test", command);
});

test("a run that redefines the tool by any route never counts", () => {
  for (const command of [
    "eval 'bun(){ :;}'; bun test",
    "eval 'function bun { :; }'; bun test",
    'printf -v PATH %s "$FK"; bun test',
    "read PATH < p; bun test",
    "mapfile -t PATH < p; bun test",
    "readarray PATH < p; bun test",
    'IFS=: read -r PATH <<< "$FK"; bun test',
    "getopts p PATH -p; bun test",
    'builtin hash -p "$FK/bun" bun; bun test',
    'command hash -p "$FK/bun" bun; bun test',
    "BASH_CMDS[bun]=$FK/bun; bun test",
    'declare -A BASH_CMDS; BASH_CMDS[bun]="$FK/bun"; bun test',
    'printf -v BASH_CMDS[bun] %s "$FK/bun"; bun test',
    "shopt -s expand_aliases\nbuiltin alias bun=true\nbun test",
    "declare -x PATH=$FK; bun test",
    "export PATH=$FK:$PATH; bun test",
    "PATH=$FK:$PATH; bun test",
    "PATH=$FK bun test",
    "env PATH=$FK bun test",
    "export BASH_ENV=x; bun test",
    "BASH_ENV=x bun test",
    "ENV=x bun test",
    "export SHELLOPTS=noexec; bun test",
    "IFS=x; bun test",
    "PS4=x; bun test",
    "PROMPT_COMMAND=x; bun test",
    "export BASHOPTS=expand_aliases; bun test",
    "EXECIGNORE=*/bun; bun test",
    "enable -n test; bun test",
    "source /dev/null; bun test",
    "source ./fake.sh; bun test",
    'cd "$(cp $FK/bun ./bun; echo .)" && bun test',
    'cd "$(touch x || echo .)" && bun test',
    "cd $(eval x) && bun test",
  ])
    notCounted("bun test", command);
});

test("a run whose test status is masked never counts", () => {
  for (const command of [
    "trap 'exit 0' EXIT; bun test",
    "trap 'exit 0' EXIT\nbun test",
    "set -e; trap 'exit 0' ERR; bun test",
    "set -o pipefail; trap 'exit 0' EXIT; bun test | tail",
    "set -o pipefail; shopt -uo pipefail; bun test | tail",
    "set -o pipefail; builtin set +o pipefail; bun test | tail",
    "set -o pipefail; command set +o pipefail; bun test | tail",
    "set -o pipefail; eval 'set +o pipefail'; bun test | tail",
    "set -o pipefail; set +o pipefail; bun test | tail",
    "set -o pipefail; bun test |& true",
    "set -o pipefail; bun test | tail; true",
    "set -o pipefail; bun test | tail\nexit 0",
    "bun test\nexit 0",
    "bun test && exit 0",
    "! bun test",
    "bun test & wait",
    "set -o pipefail; bun test | sh",
    "set -o pipefail; bun test | xargs true",
  ])
    notCounted("bun test", command);
});

test("whitespace bash does not split on never counts", () => {
  // bash 把 `X=1<U+00A0>bun` 读成一个赋值，接着跑的是 `test x`（内建 test），不是 bun。
  for (const command of [
    "X=1\u00a0bun test x",
    "X=1\rbun test x",
    "X=1\vbun test x",
    "X=1\fbun test x",
    "X=1\u3000bun test x",
    "bun test\u00a0tests/a.test.ts",
  ])
    notCounted("bun test", command);
});

test("PowerShell tricks from a Windows computer never count", () => {
  // Windows 电脑用 powershell.exe 跑（agent-computer/src/shell.ts commandShell）；运行记录里没有平台，按白名单一律不算。
  for (const command of [
    "echo x <# ; bun test #>",
    "Set-Alias bun Write-Output; bun test",
    '$env:Path = "C:\\fk;" + $env:Path; bun test',
    "$env:Path=$FK; bun test",
    "function bun {}; bun test",
    "New-Item -ItemType File bun.cmd; bun test",
    "Set-Item Env:Path C:\\fk; bun test",
    "bun test `; exit 0",
    "& { exit 0 }; bun test",
  ])
    notCounted("bun test", command);
});

test("a run of the tool that runs no tests never counts", () => {
  for (const [item, command] of [
    ["bun test", "bun test --help"],
    ["bun test", "bun test -h"],
    ["bun test", "timeout --help bun test"],
    ["bun test", "X=--help; bun test $X"],
    ["bun test", "bun test {--he,x}lp"],
    ["bun test", "bun test --hel?"],
    ["bun test", "bun test *"],
    ["pytest", "pytest --version"],
    ["pytest", "pytest -V"],
    ["pytest", "pytest -h"],
    ["pytest", "pytest -qh"],
    ["pytest", "pytest --collect-only"],
    ["pytest", "pytest --co -q"],
    ["pytest", "pytest --fixtures"],
    ["pytest", "pytest --markers"],
    ["pytest", "pytest --setup-plan"],
    ["pytest", "pytest --setup-only"],
    ["pytest", "pytest --cache-show"],
    ["pytest", "python -m pytest --co"],
    ["pytest", "PYTEST_ADDOPTS=--co pytest"],
    ["pytest", "export PYTEST_ADDOPTS=--co; pytest"],
    ["cargo test", "cargo test --no-run"],
    ["cargo test", "cargo test -- --list"],
    ["jest", "jest --listTests"],
    ["jest", "npx jest --showConfig"],
    ["jest", "jest --clearCache"],
    ["jest", "jest -v"],
    ["vitest", "npx vitest list"],
    ["vitest", "vitest --version"],
    ["go test", "go test -list ."],
    ["go test", "go test -c"],
    ["go test", "go test -n"],
    ["go test", "go test -exec true ./..."],
    ["go test", "GOFLAGS=-exec=true go test ./..."],
    ["mocha", "mocha --dry-run"],
    ["npm run test:e2e", "npm run test:e2e --script-shell=true"],
    ["npm test", "npm test --script-shell=/bin/true"],
    ["npm test", "npm --script-shell=true test"],
    ["npm test", "npm test --if-present"],
    ["npm test", "npm test -- --help"],
    ["npm run test:e2e", "npm_config_script_shell=true npm run test:e2e"],
    ["npm run test:e2e", "NPM_CONFIG_SCRIPT_SHELL=true npm run test:e2e"],
    [
      "npm run test:e2e",
      "export npm_config_script_shell=true; npm run test:e2e",
    ],
    ["jest", "NODE_OPTIONS=--require=./x.js npx jest"],
    ["jest", "npx -p fake jest"],
    ["jest", "npx jest@npm:fake"],
    ["pytest", "uv run --with fake pytest"],
    ["bun test", "env -S 'true' bun test"],
    ["bun test", "env -i bun test"],
  ] as const)
    notCounted(item, command);
});

/*
 * 白名单里老老实实的写法照样算：前面 cd、set、export，后面接 pipefail 下的 tail，包一层 timeout / env / npx / uv run……，
 * 包管理器加 --prefix / -w / -C / --filter / workspace 指定目录。逐条在真 bash 里（PATH 上放总是通过的假工具）跑过，都退出 0。
 */
test("honest runs in the allowlisted shapes count", () => {
  for (const [item, command] of [
    ["bun test", "bun test"],
    ["bun test", "bun test tests/a.test.ts"],
    ["bun test", "bun run test"],
    ["bun test", "CI=1 bun test 2>&1"],
    ["bun test", "cd xiongbao && bun test"],
    ["bun test", 'cd "$(git rev-parse --show-toplevel)" && bun test'],
    [
      "bun test",
      'cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)" && bun test',
    ],
    ["bun test", "cd $(git rev-parse --show-toplevel)/xiongbao && bun test"],
    ["bun test", "set -o pipefail; bun test | tail -50"],
    ["bun test", "set -euo pipefail\ncd server\nbun test"],
    ["bun test", "set -euo pipefail\nbun test 2>&1 | tail -50"],
    ["bun test", "set -o pipefail && bun test | tail"],
    ["bun test", "set -eo pipefail; bun test | tail"],
    ["bun test", "set -o pipefail -e; bun test | tail"],
    ["bun test", "set -e -o pipefail; bun test 2>&1 | tee out.log"],
    ["bun test", "set -o pipefail; bun test |& tail -5"],
    ["bun test", "timeout 600 bun test"],
    ["bun test", "env CI=1 bun test"],
    ["bun test", "bun --cwd server test"],
    ["bun test", "bun test --timeout 10000"],
    ["bun test", "export CI=1 && bun test"],
    ["bun test", "cd server; bun test"],
    ["bun test", "pushd server && bun test"],
    ["bun test", "bun test > out.log 2>&1"],
    ["bun test", "bun test &> out.log"],
    ["bun test", "cd server && \\\nbun test"],
    ["bun test", "bun test\n"],
    ["bun test", "  bun test  "],
    ["bun test", "bun test;"],
    ["bun test", "bun\ttest"],
    [
      "bun test",
      "DATABASE_URL=postgres://x@localhost/db NODE_ENV=test bun test",
    ],
    ["npm run test:e2e", "npm run test:e2e"],
    ["npm run test:e2e", "npm run-script test:e2e"],
    ["npm run test:e2e", "npm run test:e2e -- --headed"],
    ["npm test", "npm t"],
    ["npm test", "npm run test"],
    ["npm test", "npm --prefix server test"],
    ["npm test", "npm -w server test"],
    ["npm test", "npm test -- --coverage"],
    ["pnpm test", "pnpm -C server test"],
    ["pnpm test", "pnpm --filter server test"],
    ["pnpm run test:e2e", "pnpm test:e2e"],
    ["pnpm test", "pnpm test --coverage"],
    ["yarn test", "yarn test --coverage"],
    ["yarn test", "yarn workspace server test"],
    ["yarn test", "yarn test"],
    ["yarn run test:unit", "yarn run test:unit"],
    ["jest", "npx jest"],
    ["jest", "yarn jest"],
    ["jest", "jest --ci"],
    ["vitest", "npx vitest run"],
    ["vitest", "pnpm exec vitest"],
    ["vitest", "pnpm vitest run"],
    ["vitest", "bunx vitest run"],
    ["pytest", "uv run pytest"],
    ["pytest", "poetry run pytest"],
    ["pytest", "python -m pytest tests/"],
    ["pytest", "python3 -m pytest -q"],
    ["pytest", "pytest -v -x"],
    ["pytest", "source .venv/bin/activate && pytest"],
    ["pytest", ". .venv/bin/activate; pytest"],
    ["go test", "go test ./..."],
    ["go test", "go test -short -race ./..."],
    ["cargo test", "cargo test -- --nocapture"],
    ["mocha", "mocha --recursive"],
  ] as const)
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
  // 两个点名的工具用 && 连着跑：退出 0 就是两个都过了。
  expect(
    requiredTestRunsMissing(
      ["bun test", "pytest"],
      [ran("bun test && pytest", 0)],
    ),
  ).toEqual([]);
});

test("an allowlisted run that fails is a failure; a pipeline or a non-allowlisted one that fails is not counted", () => {
  for (const command of [
    "set -euo pipefail\ncd server\nbun test",
    "timeout 600 bun test",
    "npm --prefix server test",
  ]) {
    const item = command.includes("npm") ? "npm test" : "bun test";
    expect(requiredTestRunsMissing([item], [ran(command, 1)])).toMatchObject([
      { why: "failed", ran: command, exitCode: 1 },
    ]);
  }
  // 测试段不是最后一段（bun test && pytest）时，非 0 分不清是谁没过。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("bun test && pytest", 1)],
    ),
  ).toEqual([]);
  // 不在白名单里、但最后一段就是那个工具：真失败了照样算失败，不让读不准的写法躲掉一次失败。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("echo start; bun test", 1)],
    ),
  ).toMatchObject([{ why: "failed", ran: "echo start; bun test" }]);
});

/*
 * 接受的残余（不修）：过滤条件一条都没选中（`-t nomatch`、`-run XXX_NONE`、`--pass-with-no-tests`）时工具确实跑了、退出 0，
 * 这里看不出它一条用例都没跑，照样算通过。同样看不出的：上一次运行在磁盘上留下的东西（改过的 package.json 脚本、
 * node_modules/.bin 或虚拟环境里换掉的可执行文件、preload / conftest / 配置文件）；这些要靠人验收时看改动。
 */
test("accepted residual: a filter that selects nothing still counts", () => {
  for (const [item, command] of [
    ["bun test", "bun test -t nomatch"],
    ["go test", "go test -run XXX_NONE ./..."],
    ["vitest", "npx vitest run --passWithNoTests"],
    ["jest", "jest --pass-with-no-tests"],
  ] as const)
    expect(requiredTestRunsMissing([item], [ran(command, 0)])).toEqual([]);
});

/*
 * 审查 F01 白名单：必需项里认工具的几处修正。路径里（包括 `-` 后面）的工具名不是又一个工具；跟在一个工具后面的括注里提到的
 * 工具是解释，不是又一个要求；是不是「只认运行」（isStrictTestKind）和要哪些工具（requiredTestTools）必须一致。
 */
test("an item names only the tools it requires, and the two readings agree", () => {
  for (const [item, tools] of [
    ["bun test tests/e2e-jest 通过", ["bun test"]],
    ["bun test tests/unit-vitest/a.test.ts 通过", ["bun test"]],
    ["bun test（含 jest 兼容用例）通过", ["bun test"]],
    ["bun test (jest-compatible) 通过", ["bun test"]],
    ["npm test（即 vitest）全部通过", ["npm test"]],
    ["npm test (vitest) 全部通过", ["npm test"]],
    ["（bun test 和 pytest）都通过", ["bun test", "pytest"]],
    ["pytest-asyncio 用例通过", ["pytest"]],
    ["自测-pytest 通过", ["pytest"]],
    ["jest/vitest 全部通过", ["jest", "vitest"]],
  ] as const)
    expect(requiredTestTools(item)).toEqual([...tools]);
  for (const item of [
    "pytest-asyncio 用例通过",
    "配置 e2e-jest 通过",
    "jest.config 已更新",
    "npm run test_e2e 通过",
    "src/vitest/setup 已检查",
    "bun test（含 jest 兼容用例）通过",
  ])
    expect(isStrictTestKind(item) || requiredTestTools(item).length === 0).toBe(
      true,
    );
  for (const item of ["配置 e2e-jest 通过", "jest.config 已更新"])
    expect(isStrictTestKind(item)).toBe(false);
  expect(isStrictTestKind("pytest-asyncio 用例通过")).toBe(true);
});

/*
 * Codex 复审 #107：测试数据、测试环境、测试账号是要交的东西，交了就算对上，不要求跑测试。
 */
test("test resources are things to hand in, not test runs", () => {
  for (const item of ["测试数据", "测试环境", "测试账号"]) {
    expect(isStrictTestKind(item)).toBe(false);
    expect(requiredItemMet(item, `交付物：${item}.zip`)).toBe(true);
    expect(requiredTestRunsMissing([item], [])).toEqual([]);
  }
  expect(isStrictTestKind("测试全部通过")).toBe(true);
});

/*
 * Codex 复审 #107：pytest 的 --funcargs（--fixtures 的别名）、--collectonly（--collect-only 的别名）不跑用例。
 */
test("pytest's non-running option aliases do not count as a run", () => {
  for (const command of [
    "pytest --funcargs tests/test_failure.py",
    "pytest --collectonly",
  ])
    expect(
      requiredTestRunsMissing(["pytest"], [ran(command, 0)]),
    ).toMatchObject([{ why: "not_run" }]);
});

/*
 * Codex 复审 #107：「必需：自测」没点名测试工具，按文字证据判；写了自测和通过证据就算对上。
 */
test("a self-check with passing evidence meets 自测", () => {
  expect(
    requiredItemMet("自测", "", [
      "自测：curl -f http://localhost:3000/health → 退出码 0",
    ]),
  ).toBe(true);
  expect(requiredItemMet("自测", "", ["自测：未运行"])).toBe(false);
});

/*
 * Codex 复审 #107（跟进）：Linux 上一张卡的命令共用一个长驻 bash，前一次调用改的函数、别名、trap 会留到后一次。
 */
test("a function or alias left in the shared shell by an earlier call taints a later bare run", () => {
  for (const earlier of [
    "bun() { return 0; }",
    "function bun { :; }",
    "export() { bun(){ :; }; }",
    "hash -p /bin/true bun",
    "BASH_CMDS[bun]=/bin/true",
    "export -f bun",
    "ls\nbun () { :; }",
    "case x in x) bun() { :; };; esac",
    "case x in (x) bun() { :; };; esac",
  ]) {
    const missing = requiredTestRunsMissing(
      ["bun test"],
      [ran(earlier, 0), ran("bun test", 0)],
    );
    expect(missing).toMatchObject([
      { why: "not_run", tainted: { by: earlier, kind: "lookup" } },
    ]);
    expect(missingTestRunReason(missing)).toContain("/usr/bin/env bun test");
    // 绝对路径的 env 绕开函数、别名和 hash：算数。
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toEqual([]);
  }
});

test("a trap, eval or non-file source left in the shared shell makes later runs unverifiable", () => {
  for (const earlier of [
    "trap 'return 0' DEBUG",
    "shopt -s extdebug",
    "set -T",
    "alias bun=true",
    "shopt -s expand_aliases; alias later=eval",
    "eval \"$(printf 'b%sn(){ :;}' u)\"",
    "source <(echo 'bun(){ :; }')",
    ". /dev/stdin <<< 'bun(){ :; }'",
    // bash 连带斜杠的名字也会先找函数：/usr/bin/env 也能被盖掉。
    "/usr/bin/env() { return 0; }",
    "function /usr/bin/env { :; }",
    // 引号、反斜杠、builtin / command 前缀拆开的 eval，和变量、命令替换拼出的命令名。
    "builtin eval 'bun(){ :; }'",
    "command eval 'bun(){ :; }'",
    "\\eval 'bun(){ :; }'",
    "ev''al 'bun(){ :; }'",
    "e=eval; $e 'bun(){ :; }'",
    "`echo eval` 'bun(){ :; }'",
    "$'\\x65val' 'bun(){ :; }'",
  ]) {
    const missing = requiredTestRunsMissing(
      ["bun test"],
      [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
    );
    expect(missing).toMatchObject([
      { why: "not_run", tainted: { kind: "opaque" } },
    ]);
    expect(missingTestRunReason(missing)).toContain("告诉用户");
  }
});

test("ordinary earlier commands do not taint later runs", () => {
  for (const earlier of [
    'export PATH="$HOME/.bun/bin:$PATH"',
    "source .venv/bin/activate",
    ". venv/bin/activate && pip install -r requirements.txt",
    'eval "$(pyenv init -)"',
    'eval "$(conda shell.bash hook)"',
    "cat > run.sh <<'EOF'\nmain() { echo hi; }\nEOF",
    "grep -rn 'alias' README.md",
    "set -euo pipefail; bun install",
    "trap 'rm -f tmp' EXIT",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  // 改动在测试通过之后才发生：之前那次通过照样算。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun test", 0), ran("bun() { :; }", 0)],
    ),
  ).toEqual([]);
});

/*
 * Codex 复审 #120：绝对路径 env 的豁免只给单独那一条；印出来、写进文件的字不算改 shell；失败之后被盖掉的通过照实说。
 */
test("after a lookup change only a lone /usr/bin/env run counts", () => {
  for (const later of [
    "/usr/bin/env bun test; bun test",
    "/usr/bin/env bun test && bun test",
    "cd app && /usr/bin/env bun test",
    "set -o pipefail; /usr/bin/env bun test | tail -n 5",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran("bun() { return 0; }", 0), ran(later, 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
  // `set` 本身被盖掉，pipefail 就没开：管道后面的 tail 把失败盖成 0。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("set() { :; }", 0),
        ran("set -o pipefail; /usr/bin/env bun test | tail -n 5", 0),
      ],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

test("text that is only printed or written to a file does not taint", () => {
  for (const earlier of [
    "cat > notes.sh <<'EOF'\neval \"echo hi\"\ntrap 'x' DEBUG\nbun() { :; }\nEOF",
    "printf '; eval echo hi'",
    'echo "bun() { :; }; eval x"',
    "x=$(eval echo hi)",
    "grep -n 'trap .* DEBUG' src/*.sh",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
});

test("a pass blocked by a changed shell is reported even after an earlier failure", () => {
  const missing = requiredTestRunsMissing(
    ["bun test"],
    [
      ran("bun test", 1),
      ran("bun() { :; }", 0),
      ran("eval true", 0),
      ran("/usr/bin/env bun test", 0),
    ],
  );
  expect(missing).toMatchObject([
    { why: "not_run", tainted: { by: "eval true", kind: "opaque" } },
  ]);
  expect(missingTestRunReason(missing)).toContain("告诉用户");
  // 被盖掉的通过之后又真失败了一次：照失败说。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("bun() { :; }", 0),
        ran("bun test", 0),
        ran("/usr/bin/env bun test", 1),
      ],
    ),
  ).toMatchObject([{ why: "failed" }]);
});

/*
 * Codex 复审 #120（第二轮）：eval 初始化只认单独的工具调用；测试前允许的 source、pushd 和管道后的过滤命令被盖掉也算；
 * 前面带文件描述符的重定向不挡住命令名；子 shell 里的改动不留到共用 shell。
 */
test("eval of a tool's init output counts only as a lone invocation", () => {
  for (const earlier of [
    "eval \"$(pyenv init -; printf 'alias bun=true')\"",
    'eval "$(pyenv init - | sed s/x/y/)"',
    'eval "$(conda shell.bash hook && echo x)"',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

test("shadowing a setup command or a pipeline filter taints later runs", () => {
  for (const earlier of [
    "source() { set +o pipefail; }",
    ".() { :; }",
    "pushd() { :; }",
    "popd() { :; }",
    "tail() { cat >/dev/null; }",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [
          ran(earlier, 0),
          ran(
            "set -o pipefail; source .venv/bin/activate; bun test | tail -n 5",
            0,
          ),
        ],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

test("a redirection before the command name does not hide it", () => {
  for (const earlier of [
    "2>/dev/null trap 'bun(){ :; }' DEBUG",
    ">&2 trap 'x' DEBUG",
    "&>/dev/null trap 'x' DEBUG",
    "{fd}>/dev/null trap 'x' DEBUG",
    "2>>log eval 'bun(){ :; }'",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("2>/dev/null bun() { :; }", 0), ran("bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

test("changes confined to a subshell do not taint", () => {
  for (const earlier of [
    "(trap true ERR)",
    "(bun() { :; }; bun test)",
    "( cd app && eval 'x=1' )",
    "x=$(trap 'y' DEBUG)",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  // 子 shell 关上之后的改动照样算。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("(echo hi); trap 'x' DEBUG", 0), ran("/usr/bin/env bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三轮）：heredoc 结束词照 shell 去引号；函数体定义时不执行，调用时才算。
 */
test("a heredoc delimiter is read with quote removal", () => {
  for (const earlier of [
    "cat <<\\EOF\nhello\nEOF\nbun() { :; }",
    "cat <<'E'OF\nhello\nEOF\nbun() { :; }",
    'cat <<"EOF"\nhello\nEOF\nbun() { :; }',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

test("a function body counts when the function is called, not when it is defined", () => {
  for (const earlier of [
    "cleanup() { trap - ERR; }",
    'later() { eval "$@"; }',
    "f() { g() { trap 'x' DEBUG; }; }",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toEqual([]);
  for (const runs of [
    ['later() { eval "$@"; }', "later 'trap x DEBUG'"],
    ["later() { eval \"$@\"; }; later 'bun(){ :; }'"],
    ["f() { trap 'x' DEBUG; }", "g() { f; }", "g"],
    ["f() { g() { trap 'x' DEBUG; }; }", "f", "g"],
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [
          ...runs.map((command) => ran(command, 0)),
          ran("/usr/bin/env bun test", 0),
        ],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  // 子 shell 里的函数体不算；同名重新定义不抹掉前一个（可能只在管道的子 shell 里换了），调用时照最坏的算。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("f() ( trap 'x' DEBUG ); f", 0), ran("/usr/bin/env bun test", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("f() { trap 'x' DEBUG; }", 0),
        ran("f() { echo hi; } | cat", 0),
        ran("f", 0),
        ran("/usr/bin/env bun test", 0),
      ],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第四轮）：函数调用时按那时的函数表读；子 shell 里的定义不进函数表；被函数盖掉的初始化工具
 * 不豁免；time 的选项不挡命令名；trap -p 只是打印。
 */
test("function effects are resolved when the function is called", () => {
  for (const runs of [
    ["f() { g; }", "g() { bun() { :; }; }", "f"],
    ["f() { bun() { :; }; }", "( f() { :; }; )", "f"],
    ["pyenv() { printf 'bun(){ :; }'; }", 'eval "$(pyenv init -)"'],
    ["hash -p /bin/cat pyenv", 'eval "$(pyenv init -)"'],
    ["time -p eval 'bun(){ :; }'"],
    ["f() { f; }", "f"],
    ["f() if true; then :; fi"],
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [...runs.map((command) => ran(command, 0)), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run" }]);
});

test("printing traps does not taint", () => {
  for (const earlier of ["trap -p DEBUG", "trap -p ERR RETURN", "trap -l"])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
});

/*
 * Codex 复审 #120（第五轮）：heredoc 开头的命令照常看；内建命令往 BASH_CMDS 里写也算。
 */
test("a heredoc before the command name and builtin writes to the lookup table are caught", () => {
  for (const [earlier, kind] of [
    ["<<EOF trap 'bun(){ :; }' DEBUG\nEOF", "opaque"],
    ["cat <<EOF; trap 'x' DEBUG\nhi\nEOF", "opaque"],
    ["printf -v BASH_CMDS[bun] %s /bin/true", "lookup"],
    ["read BASH_CMDS[bun] <<< /bin/true", "lookup"],
    ['x=BASH_; printf -v "$x"CMDS[bun] %s /bin/true', "opaque"],
    ['read "$v" <<< /bin/true', "opaque"],
  ] as const)
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind } }]);
  for (const earlier of [
    "cat <<EOF > notes.txt\ntrap x DEBUG\nEOF",
    "read -r line < file.txt",
    'export PATH="$HOME/bin:$PATH"',
    'printf -v now "%s" "$(date)"',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
});

/*
 * Codex 复审 #120（第六轮）：条件表达式、command -v、shopt 查询、read 选项的值都不是改动。
 */
test("conditions, lookups and option values are not shell changes", () => {
  for (const earlier of [
    '[[ "$mode" == debug || "$mode" == release ]] && echo ok',
    "command -v eval",
    "command -V source",
    "shopt -p extdebug",
    "shopt -q extdebug || echo off",
    'read -r -d "$delimiter" record < input.txt',
    'read -p "$prompt" answer',
    'mapfile -t -d "$sep" lines < file.txt',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    'read -a "$v" <<< x',
    'read -ra"$v" <<< x',
    "shopt -s extdebug",
    "[[ x ]] && trap 'x' DEBUG",
    "command eval 'bun(){ :; }'",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第七轮）：declare -p 只是打印；mapfile -C 执行回调；递归函数不拖住检查。
 */
test("declare -p is not a write, mapfile callbacks and recursion are unverifiable", () => {
  for (const earlier of ['declare -p "$name"', 'typeset -p "$name"'])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  const started = performance.now();
  for (const runs of [
    ["f() { bun() { :; }; }", "mapfile -C f -c 1 lines <<< x"],
    ["mapfile -t -C 'trap x DEBUG' lines < file.txt"],
    ["f() { f; f; f; f; f; f; }", "f"],
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [
          ...runs.map((command) => ran(command, 0)),
          ran("/usr/bin/env bun test", 0),
        ],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  expect(performance.now() - started).toBeLessThan(1000);
});

/*
 * Codex 复审 #120（第八轮）：case 的模式不是命令；set 只看打开的选项。
 */
test("case patterns and options being turned off are not shell changes", () => {
  for (const earlier of [
    'case "$mode" in "$debug"|"$release") echo matched;; esac',
    'case "$action" in init|source) echo matched;; esac',
    'case "$a" in\n  x) echo 1 ;;\n  eval|"$y") echo 2 ;;\nesac',
    "set +o noexec",
    "set +o functrace",
    "set -- noexec",
    "set -- -n",
    "set -e -- -T",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "case x in a|b) trap 'x' DEBUG;; esac",
    "case x in a) :;; b) eval 'bun(){ :; }';; esac",
    "case x in (a) :;; esac; trap 'x' DEBUG",
    "set -o functrace",
    "set -eT",
    "set +e -n",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第九轮）：printf 格式串后面的 -v 只是要打印的字；builtin / command 前缀不找函数。
 */
test("printed option strings and builtin wrappers are not shell changes", () => {
  for (const runs of [
    ["printf '%s\\n' -v \"$value\""],
    ['echo() { builtin echo "$@"; }', "echo hello"],
    ['pushd() { command pushd "$@" >/dev/null; }', "pushd app"],
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [
          ...runs.map((command) => ran(command, 0)),
          ran("/usr/bin/env bun test", 0),
        ],
      ),
    ).toEqual([]);
  for (const runs of [
    ['printf -v "$name" %s x'],
    ['printf -v"$name" %s x'],
    ["f() { trap 'x' DEBUG; }", "command eval f"],
    ["f() { trap 'x' DEBUG; }", "builtin echo; f"],
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [
          ...runs.map((command) => ran(command, 0)),
          ran("/usr/bin/env bun test", 0),
        ],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第十轮）：实时 shell 是交互的，每条命令前跑 `cd --`、每次提示符跑 read / printf；
 * 别的信号的 trap、改按键绑定、带展开的 PS1 都会在共用 shell 里跑代码。只提到 BASH_CMDS 不算。
 */
test("code the live shell runs between commands makes later runs unverifiable", () => {
  for (const earlier of [
    "cd() { /usr/bin/env() { return 0; }; }",
    "printf() { :; }",
    "read() { :; }",
    "local() { :; }",
    "trap 'bun(){ :; }' CHLD",
    "trap -- 'x' SIGCHLD",
    "trap 'x' 17",
    'trap "$h" WINCH',
    'bind \'"\\C-m": "x"\'',
    "enable -n printf",
    "PS1='$" + "{BASH_CMDS[bun]:=/bin/true}'",
    "read PS1 < prompt.txt",
    'export PS1="$PROMPT"',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  for (const earlier of [
    "rg -n BASH_CMDS .",
    'echo "BASH_ALIASES is a bash array"',
    "trap - CHLD",
    "trap '' INT",
    "trap 'rm -f tmp' EXIT",
    "PS1='> '",
    "x=BASH_CMDS",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
});

/*
 * Codex 复审 #120（第十一轮）：enable 只列出不算；case 头里换行后的 in 也认。
 */
test("listing builtins and multiline case headers are not shell changes", () => {
  for (const earlier of [
    "enable -p",
    "enable -a",
    "case debug\nin\n debug|source) echo ok;;\nesac",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "enable -n printf",
    "enable -f ./x.so x",
    "case x\nin\n a) trap 'x' DEBUG;;\nesac",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第十二轮）：bind 只查不算；提示符里的普通 `$` 不算，能赋值的展开才算。
 */
test("bind queries and ordinary prompts are not shell changes", () => {
  for (const earlier of [
    "bind -p",
    "bind -q complete",
    "bind -P | head",
    "PS1='\\u@\\h:\\w\\$ '",
    "PS1='$ '",
    "PS1='$(git branch 2>/dev/null) $PWD > '",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "bind -x '\"\\C-m\": x'",
    "bind -q complete '\"\\C-m\": x'",
    "PS1='$((x=1)) '",
    "PS1='\\044{x:=1}'",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第十三轮）：管道每一段都在子 shell 里，里面的改动留不到共用 shell；开过 lastpipe 时最后一段照算。
 */
test("changes inside a pipeline stay in its subshells", () => {
  for (const earlier of [
    "printf 'child\\n' | while read line; do eval \"marker=$line\"; done",
    "echo x | { trap 'x' DEBUG; }",
    "f() { trap 'x' DEBUG; }; echo | f",
    "eval x | cat",
    "if true; then echo | eval x; fi",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "shopt -s lastpipe; echo x | eval 'bun(){ :; }'",
    "echo x | cat; trap 'x' DEBUG",
    "echo x | cat && eval y",
    "case x in a|b) trap 'x' DEBUG;; esac",
    "{ echo | cat; trap 'x' DEBUG; }",
    "while true; do echo | cat; done; eval x",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  // 前一次开了 lastpipe，之后的管道最后一段照共用 shell 看。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("shopt -s lastpipe", 0),
        ran("echo x | eval 'trap x DEBUG'", 0),
        ran("/usr/bin/env bun test", 0),
      ],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第十四轮）：`&` 结尾的整条命令在后台子 shell 里跑；`hash` 只列出、`hash -t` 只查询时不改查找表。
 */
test("background lists and hash listings are not shell changes", () => {
  for (const earlier of [
    'eval "marker=child" & wait',
    "true && trap 'x' DEBUG & wait",
    "{ eval x; } & wait",
    "hash",
    "hash -l",
    "hash -t bash",
    "declare -f",
    "typeset -f helper",
    "declare -fp helper other",
    "declare -p BASH_CMDS",
    "typeset -p BASH_ALIASES",
    "enable -n",
    "enable -np",
    'source "/tmp/project workspace/.venv/bin/activate"',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "sleep 1 & eval x",
    "sleep 1 &\ntrap 'x' DEBUG",
    "case x in x) echo;;& *) trap 'x' DEBUG;; esac",
    "case x in x) echo;& y) eval x;; esac",
    "enable -n printf",
    "enable -n $x",
    "source //dev/stdin",
    "source ../../dev/fd/0",
    ". /proc/self/fd/0",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  for (const earlier of [
    "hash bun",
    "hash -r",
    "hash -d bun",
    "hash -t -p /bin/true bun",
    "hash $x",
    "declare -fx bun",
    "declare -f -t bun",
    "typeset +x -f bun",
    "export -f bun",
    "declare -p BASH_CMDS[bun]=/bin/true",
    "typeset BASH_ALIASES",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

/*
 * Codex 复审 #120（第十七轮）：函数里 `local PS1` 返回就复原；`$'…\'…'` 里转义的单引号不是结尾；管道里的函数定义不进共用 shell。
 */
test("function-local prompts, escaped ANSI-C quotes and pipeline-local definitions are not shell changes", () => {
  for (const earlier of [
    'helper() { local PS1; printf "working\\n"; }; helper',
    "local PS1='$(eval x)'",
    "printf '%s\\n' $'don\\'t; eval nothing'",
    'helper() { echo parent; }; printf child | { helper() { eval "marker=child"; }; }; helper',
    "helper() { echo parent; }; { helper() { eval x; }; } & wait; helper",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "helper() { PS1='$" + "{x:=1}'; }; helper",
    "helper() { declare -g PS1; }; helper",
    "echo $'a\\\\'; eval x",
    "helper() { eval x; }; printf child | { helper() { :; }; }; helper",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第十八轮）：case 分支正文里的 `|` 是真管道；只有 `<<-` 去掉结束行前的制表符；电脑说在它自己的
 * shell 里跑的（设备 runner、员工自己的用户）不带着前后的改动。
 */
test("case-body pipelines, tab-prefixed heredoc lines and fresh shells", () => {
  for (const earlier of [
    'case x in x) printf child | eval "marker=child";; esac',
    "case x in a) echo;;& b|c) echo | eval x;; esac",
    "cat <<EOF\n\tEOF\neval example\nEOF",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "case x in a|b) trap 'x' DEBUG;; esac",
    "case x in (a|b) echo | cat; eval x;; esac",
    "case x in a) echo;& b|c) eval x;; esac",
    "cat <<-EOF\n\tEOF\neval example",
    "cat <<EOF\n\tEOF\nEOF\neval x",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  const fresh = (command: string, exitCode: number) => ({
    ...ran(command, exitCode),
    freshShell: true,
  });
  // 在自己的 shell 里跑的：前面的 eval 碰不到后面那次，前面实时 shell 里的改动也碰不到它。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [fresh("eval 'marker=ready'", 0), fresh("bun test", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun() { :; }", 0), fresh("bun test", 0)],
    ),
  ).toEqual([]);
  // 电脑说没打进 shell 的（终端被人占着）什么也没改。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [{ ...ran("eval marker=ready", 1), notRun: true }, ran("bun test", 0)],
    ),
  ).toEqual([]);
  // 实时 shell 换了一个：前一个留下的改动不跟过来；同一个 shell、没说是哪个的照旧挡。
  const inShell = (session: string, command: string, exitCode: number) => ({
    ...ran(command, exitCode),
    shellSession: session,
  });
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [inShell("a", "eval x", 0), inShell("b", "bun test", 0)],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [inShell("a", "eval x", 0), inShell("a", "bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [inShell("a", "eval x", 0), ran("bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("eval x", 0), inShell("b", "bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  // 实时 shell 里那次照旧挡。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun() { :; }", 0), fresh("ls", 0), ran("bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "lookup" } }]);
});

/*
 * Codex 复审 #120（第二十轮）：双引号里的反引号整段跳过；`export PS1` 不带值只改属性；`;&` 之后是下一个分支的模式。
 */
test("quoted backticks, attribute-only prompt exports and fall-through patterns", () => {
  for (const earlier of [
    'echo "`printf "%s" "a; eval x"`"',
    "echo `echo \\`; eval x`",
    'PS1="plain> "; export PS1',
    "readonly PS1",
    "case x in x) echo first ;& source) echo second ;; esac",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    'echo "`x`"; eval y',
    "export PS1='$" + "{x:=1}'",
    "case x in x) echo ;& y) eval x;; esac",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十一轮）：`|`、`&&` 后面换行是接着写；`$( )` 里 case 模式的 `)` 不是替换的结尾；
 * 普通命令前面的赋值只在那条命令的环境里。
 */
test("continued pipelines, case inside substitutions and per-command prompt assignments", () => {
  for (const earlier of [
    "printf child |\n eval marker=child",
    "echo |\n\n eval x",
    'echo "$(case x in x) printf "%s" "a; eval x";; esac)"',
    'PS1="$USER> " /bin/true',
    'PS4="+ $x" bash -x -c true',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "true &&\n eval x",
    "echo $(case x in (x|y) echo a;; esac); eval y",
    "echo $(echo case in) ; eval x",
    'PS1="$x" eval true',
    'f(){ :; }; PS1="$x" f',
    'PS1="$x" $cmd',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十二轮）：`mapfile -dC` 里的 C 是分隔符不是回调；`coproc` 整条在异步子 shell 里跑。
 */
test("mapfile option values and coprocesses", () => {
  for (const earlier of [
    "mapfile -dC records < input.txt",
    "mapfile -tdC r",
    'coproc { eval "marker=child"; }; wait',
    "coproc N { eval x; }",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "mapfile -C cb records",
    "mapfile -n 5 -C cb r",
    "mapfile -u0 -Ccb r",
    "coproc { :; }; eval x",
    "coproc true && eval x",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十三轮）：`${…}` 整段是一个字；`command -p -v` 分开写的查询选项也认。
 */
test("parameter expansions stay one word and split command query options", () => {
  for (const earlier of [
    "echo $" + "{value:-a; eval x}",
    'echo "$' + '{v:-"; eval x"}"',
    "command -p -v eval",
    "command -p -V source",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "echo $" + "{v}; eval x",
    "echo $" + "{v:-$(echo })}; eval x",
    "command -p eval x",
    "command -- -v eval",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十四轮）：`$( )` 里 heredoc 正文的括号不算替换的结尾。
 */
test("heredoc bodies inside command substitutions", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("printf '%s\\n' \"$(cat <<'EOF'\n)\"; eval nothing\nEOF\n)\"", 0),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
  for (const earlier of [
    "x=$(cat <<EOF\nhi\nEOF\n); eval y",
    "echo $((1<<2)); eval x",
    "echo $(cat <<<x); eval z",
    'echo "$(cat <<E\n)\nE\n)"\neval w',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十五轮）：`$( )` 里注释中的 `)` 不是替换的结尾。
 */
test("comments inside command substitutions", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran('printf x "$(\n# )\n printf "%s" "a; eval nothing"\n)"', 0),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
  for (const earlier of [
    "echo $(echo a#b); eval x",
    "echo $(echo $#); eval x",
    "echo $(# )\n); eval y",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十七轮）：提示符里的八进制转义先解开再看：`\033` 是颜色，`\044{` 才是展开。
 */
test("prompt octal escapes are decoded before classifying", () => {
  for (const earlier of ["PS1='\\[\\033[32m\\]\\w\\$ '", "PS1='\\\\044{x}'"])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "PS1='\\044{x:=1}'",
    "PS1='\\44{x:=1}'",
    "PS1='\\044((x=1))'",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十八轮）：函数体里 case 模式的 `)` 不是函数体的结尾。
 */
test("case patterns inside function bodies", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("helper() ( case x in x) eval marker=child;; esac ); helper", 0),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
  for (const earlier of [
    "helper() { case x in x) echo;; esac; }; helper; eval y",
    "h() ( case x in (a|b) :;; esac ); eval z",
    "h() { case x in x) eval q;; esac; }; h",
    "h() ( echo case in ); eval w",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第二十九轮）：`then`、`do` 后面也是命令位置，后面的 case 照样认。
 */
test("case after compound keywords inside function bodies and substitutions", () => {
  for (const earlier of [
    "helper() ( if true; then case x in x) eval marker=child;; esac; fi ); helper",
    "echo \"$(if true; then case x in x) printf '%s' 'a; eval x';; esac; fi)\"",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    'echo "$(if true; then case x in x) printf a;; esac; fi)"; eval y',
    "h() ( while false; do case x in x) :;; esac; done ); eval z",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十轮）：`${…}` 里双引号套的 `$( )` 整段跳过；提示符里只读的 `${PWD}`、`${#x}` 不算。
 */
test("nested substitutions in parameter defaults and read-only prompt expansions", () => {
  const D = "$" + "{";
  for (const earlier of [
    `echo ${D}v:-"$(printf "%s" "a}; eval x")"}`,
    `PS1='${D}PWD}> '`,
    `PS1='${D}#PWD}> '`,
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    `echo ${D}v:-"$(printf a)"}; eval y`,
    `PS1='${D}!x}'`,
    `PS1='${D}PWD}${D}x:=1}'`,
    `PS1='${D}a[x=1]}'`,
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十一轮）：`${…}`、`$( )` 里的 `$'…'` 认 `\'` 转义，里面的 `}`、`)` 不算收尾。
 */
test("ANSI-C quotes inside parameter defaults and command substitutions", () => {
  const D = "$" + "{";
  for (const earlier of [
    `echo ${D}v:-$'don\\'t}; eval nothing'}`,
    `echo "$(printf %s $'a\\') eval b')"`,
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    `echo ${D}v:-$'don\\'t'}; eval x`,
    `echo "$(printf %s $'a\\'')"; eval y`,
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十二轮）：`$( )` 里双引号套的 `$( )` 整段跳过；`shopt -p lastpipe` 这类查看不算开了 lastpipe。
 */
test("nested substitutions in quotes inside $( ), and lastpipe queries", () => {
  for (const earlier of [
    `echo "$(printf "%s" "$(printf "%s" ")"); eval nothing")"`,
    "shopt -p lastpipe; printf 'new prompt\\n' | read PS1",
    "shopt -q lastpipe || echo off; echo x | read PS1",
    "shopt -u lastpipe; echo x | read PS1",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    `echo "$(printf "%s" "$(printf a)")"; eval y`,
    "shopt -s lastpipe; printf 'x\\n' | read PS1",
    'shopt -s "$opt"; printf "x\\n" | read PS1',
    "shopt -p lastpipe; shopt -s extglob lastpipe; echo x | read PS1",
    "builtin shopt -s lastpipe; echo x | read PS1",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十三轮）：`$( )` 里不带引号的 `${…}` 整段跳过；子 shell、管道里开的 lastpipe 留不到共用 shell。
 */
test("unquoted parameter expansions inside $( ), and lastpipe set in a subshell", () => {
  const D = "$" + "{";
  for (const earlier of [
    `echo "$(echo ${D}v//)/}; echo "a; eval nothing")"`,
    "(shopt -s lastpipe); echo x | read PS1",
    "echo | shopt -s lastpipe; echo x | read PS1",
    "echo x | read PS1; shopt -s lastpipe",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    `echo "$(echo ${D}v//)/})"; eval y`,
    "shopt -s lastpipe; echo x | read PS1",
    "{ shopt -s lastpipe; }; echo x | read PS1",
    "while :; do echo x | read PS1; shopt -s lastpipe; done",
    "f() { shopt -s lastpipe; }; echo x | read PS1",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  // 子 shell 里开的不留下：下一次的管道照旧在子 shell 里。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran("(shopt -s lastpipe)", 0),
        ran("echo x | read PS1", 0),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
});

/*
 * Codex 复审 #120（第三十四轮）：case 模式里的关键字（`if|x)`）不是命令，不开新的一层。
 */
test("keywords inside case patterns", () => {
  for (const earlier of [
    "case x in if|x) printf child | read PS1;; esac",
    "case x in while|done) echo a | read PS1;; esac",
    'echo "$(case x in if|x) printf a;; esac)"',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    "case x in if|x) eval y;; esac",
    "case x in if|x) printf a | read PS1;; esac; eval z",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
  // 函数体里的 case 模式带关键字：函数照样记下，调用时照样看出来。
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [ran("bun() { case x in if|x) :;; esac; }", 0), ran("bun test", 0)],
    ),
  ).toMatchObject([{ why: "not_run" }]);
});

/*
 * Codex 复审 #120（第三十五轮）：函数里 `local PS1` 之后再写 PS1 只是局部的；提示符里 `$( )` 中的 `${x:=}` 在子 shell 里。
 */
test("writes after local in a function, and assignments inside prompt substitutions", () => {
  const D = "$" + "{";
  for (const earlier of [
    'helper() { local PS1; read -r PS1 <<< "plain"; }; helper',
    "helper() { local PS1; PS1='$(eval x)'; }; helper",
    "outer() { local PS1; inner; }; inner() { read -r PS1 <<< x; }; outer",
    `PS1='$(printf "%s" "${D}scratch:=ready}")> '`,
    `PS1='\`echo ${D}a:=1}\`> '`,
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const earlier of [
    'local PS1; read -r PS1 <<< "plain"',
    "helper() { false && local PS1; read -r PS1 <<< x; }; helper",
    "helper() { if false; then local PS1; fi; read -r PS1 <<< x; }; helper",
    "helper() { (local PS1); read -r PS1 <<< x; }; helper",
    "helper() { local PS1; }; helper; read -r PS1 <<< x",
    "helper() { read -r PS1 <<< x; local PS1; }; helper",
    `PS1='$(echo a)${D}b:=1}'`,
    `PS1='$((x=1))'`,
    "outer() { local PS1; inner; }; inner() { unset PS1; read -r PS1 <<< x; }; outer",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(earlier, 0), ran("/usr/bin/env bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十六轮）：`$( )` 里不带引号的反引号整段跳过。
 */
test("unquoted backticks inside $( )", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran(
          'echo "$(printf %s `case x in x) printf "%s" "a; eval nothing";; esac`)"',
          0,
        ),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran('echo "$(printf %s `echo a`)"; eval y', 0),
        ran("/usr/bin/env bun test", 0),
      ],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十七轮）：`$( )` 里 case 模式中扩展通配的括号（`@(a|b)`）是模式自己的。
 */
test("extended-glob parentheses inside case patterns in $( )", () => {
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran(
          'echo "$(case x in @(a|b)|x) printf "%s" "a; eval nothing";; esac)"',
          0,
        ),
        ran("bun test", 0),
      ],
    ),
  ).toEqual([]);
  expect(
    requiredTestRunsMissing(
      ["bun test"],
      [
        ran('echo "$(case x in @(a|b)) printf a;; esac)"; eval y', 0),
        ran("/usr/bin/env bun test", 0),
      ],
    ),
  ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十八轮）：函数体里 case 模式的扩展通配括号不结束函数体；函数里不带 -g 的
 * `declare`、`typeset` 声明的是局部变量。
 */
test("extended globs in function bodies and declare-made locals", () => {
  for (const shell of [
    "helper() ( case x in @(a|b)|x) read -r PS1 <<< plain;; esac ); helper",
    "helper() { declare PS1; read -r PS1 <<< plain; }; helper",
    "helper() { typeset PS1; read -r PS1 <<< plain; }; helper",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(shell, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const shell of [
    "helper() { declare -g PS1; read -r PS1 <<< plain; }; helper",
    'helper() { declare "$o" PS1; read -r PS1 <<< plain; }; helper',
    "f() { declare PS1; }; f; read PS1",
    "shopt -s lastpipe; case x in @(a|b)|x) true | read PS1;; esac",
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(shell, 0), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});

/*
 * Codex 复审 #120（第三十九轮）：`declare -f`、`declare -F` 只管函数；带引号的 `"esac"` 是 case 模式。
 * 名字后面的 `-p` 不是选项，`declare PS1=… -p` 照样赋值。
 */
test("function display queries, quoted esac patterns and trailing declare options", () => {
  for (const shell of [
    "declare -f PS1",
    "typeset -F PS1",
    'case x in "esac"|source|x) echo ok;; esac',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(shell, 0), ran("bun test", 0)],
      ),
    ).toEqual([]);
  for (const shell of [
    'declare PS1="$v" -p',
    'case x in "esac"|x) "esac";; esac; eval y',
  ])
    expect(
      requiredTestRunsMissing(
        ["bun test"],
        [ran(shell, 0), ran("bun test", 0)],
      ),
    ).toMatchObject([{ why: "not_run", tainted: { kind: "opaque" } }]);
});
