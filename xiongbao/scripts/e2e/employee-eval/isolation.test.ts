import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  asUserArgv,
  computerLaunch,
  isolatedRunnerMain,
  isolationFrom,
  openUpArgv,
  parseProbe,
  probeCommand,
  probeNotes,
  runnerLaunch,
  shellQuote,
  wikiIsolationProblem,
} from "./isolation";

const isolation = { user: "xbeval", computerDir: "/opt/xbeval/agent-computer" };

test("没设用户、没设副本目录、不是 Linux、用户名不合法时不隔离", () => {
  const env = { EVAL_EMPLOYEE_USER: "xbeval", EVAL_COMPUTER_DIR: "/opt/c" };
  expect(isolationFrom(env, "linux")).toEqual({
    user: "xbeval",
    computerDir: "/opt/c",
  });
  expect(isolationFrom({}, "linux")).toBeUndefined();
  expect(
    isolationFrom({ EVAL_EMPLOYEE_USER: "xbeval" }, "linux"),
  ).toBeUndefined();
  expect(isolationFrom(env, "darwin")).toBeUndefined();
  expect(
    isolationFrom({ ...env, EVAL_EMPLOYEE_USER: "a b; rm -rf /" }, "linux"),
  ).toBeUndefined();
  expect(isolationFrom({ ...env, EVAL_EMPLOYEE_USER: " " }, "linux")).toBe(
    undefined,
  );
});

test("不隔离时照旧 bun src/index.ts，环境原样", () => {
  const vars = { PATH: "/bin", HOME: "/h", COMPUTER_TOKEN: "t" };
  expect(computerLaunch(undefined, vars, "/repo/agent-computer")).toEqual({
    argv: ["bun", "src/index.ts"],
    env: vars,
    cwd: "/repo/agent-computer",
  });
});

test("隔离时用 sudo 以专用用户起，令牌不进命令行，umask 000，在运行副本目录里", () => {
  const launch = computerLaunch(
    isolation,
    {
      PATH: "/usr/bin",
      HOME: "/home/runner",
      PORT: "4100",
      WORKSPACE_DIR: "/tmp/s/workspace",
      COMPUTER_TOKEN: "secret-token",
    },
    "/repo/agent-computer",
  );
  expect(launch.cwd).toBe("/opt/xbeval/agent-computer");
  expect(launch.argv.slice(0, 7)).toEqual([
    "sudo",
    "-n",
    "-H",
    "-u",
    "xbeval",
    "--preserve-env=COMPUTER_TOKEN",
    "env",
  ]);
  expect(launch.argv).toContain("PORT=4100");
  expect(launch.argv).toContain("WORKSPACE_DIR=/tmp/s/workspace");
  expect(launch.argv).toContain("PATH=/usr/bin");
  expect(launch.argv.join(" ")).not.toContain("secret-token");
  expect(launch.argv.join(" ")).not.toContain("/home/runner");
  expect(launch.argv.at(-1)).toBe("umask 000; exec bun src/index.ts");
  expect(launch.env).toEqual({
    PATH: "/usr/bin",
    COMPUTER_TOKEN: "secret-token",
  });
});

test("单引号转义", () => {
  expect(shellQuote("a'b")).toBe("'a'\\''b'");
});

const paths = {
  repoFiles: ["/nope/a.ts", "/nope/it's.ts"],
  scratchPaths: ["/nope/scratch"],
  workspace: "/tmp",
  tools: ["sh", "definitely-not-a-tool-xyz"],
};

test("自检命令：读不到、工具缺、工作区可写，各自对应一个标记（真跑一遍 shell）", () => {
  const ran = spawnSync("sh", ["-c", probeCommand(paths)], {
    encoding: "utf8",
  });
  const probe = parseProbe(ran.stdout);
  expect(probe).toEqual({
    repoReadable: false,
    scratchReadable: false,
    secretReadable: false,
    workspaceWritable: true,
    missingTools: ["definitely-not-a-tool-xyz"],
    missingFiles: [],
  });
});

test("自检命令：任一仓库文件读得到就标未隔离", () => {
  const ran = spawnSync(
    "sh",
    [
      "-c",
      probeCommand({ ...paths, repoFiles: ["/nope/x", import.meta.path] }),
    ],
    { encoding: "utf8" },
  );
  expect(parseProbe(ran.stdout).repoReadable).toBe(true);
});

test("自检结论：未隔离、隔离成功、隔离但配置有问题", () => {
  const hidden = {
    repoReadable: false,
    scratchReadable: false,
    secretReadable: false,
    workspaceWritable: true,
    missingTools: [],
    missingFiles: [],
  };
  expect(probeNotes(isolation, hidden)).toEqual([
    "员工的命令读不到评测仓库（自检通过）",
  ]);
  expect(probeNotes(undefined, { ...hidden, repoReadable: true })[0]).toContain(
    "未与仓库隔离",
  );
  expect(probeNotes(isolation, { ...hidden, repoReadable: true })[0]).toContain(
    "未隔离",
  );
  const broken = probeNotes(isolation, {
    ...hidden,
    scratchReadable: true,
    workspaceWritable: false,
    missingTools: ["bun"],
  });
  expect(broken.join("\n")).toContain("临时目录");
  expect(broken.join("\n")).toContain("写不了工作区");
  expect(broken.join("\n")).toContain("找不到 bun");
});

test("放开目录用 sudo chmod，不经 shell", () => {
  expect(openUpArgv("/tmp/s")).toEqual([
    "sudo",
    "-n",
    "chmod",
    "-R",
    "a+rwX",
    "/tmp/s",
  ]);
});

test("项目说明书题的 runner 以专用用户起，用 /opt 下的运行副本，参数逐个转义，环境只有 PATH", () => {
  expect(isolatedRunnerMain(isolation)).toBe("/opt/xbeval/runner/src/index.ts");
  const launch = runnerLaunch(
    isolation,
    ["--server", "http://127.0.0.1:4100", "--name", "评测 设备's"],
    "/usr/local/bin:/usr/bin",
  );
  expect(launch.argv.slice(0, 9)).toEqual([
    "sudo",
    "-n",
    "-H",
    "-u",
    "xbeval",
    "env",
    "PATH=/usr/local/bin:/usr/bin",
    "sh",
    "-c",
  ]);
  expect(launch.argv).toHaveLength(10);
  expect(launch.argv.at(-1)).toBe(
    "umask 000; exec bun '/opt/xbeval/runner/src/index.ts' '--server' 'http://127.0.0.1:4100' '--name' '评测 设备'\\''s'",
  );
  expect(launch.env).toEqual({ PATH: "/usr/local/bin:/usr/bin" });
  expect(launch.cwd).toBe("/opt/xbeval/runner");
  // 真跑一遍 sh 的拆词：参数原样到 bun 手里。
  const words = spawnSync(
    "sh",
    ["-c", (launch.argv.at(-1) ?? "").replace("exec bun", "printf '%s\\n'")],
    { encoding: "utf8" },
  ).stdout;
  expect(words.trim().split("\n")).toEqual([
    "/opt/xbeval/runner/src/index.ts",
    "--server",
    "http://127.0.0.1:4100",
    "--name",
    "评测 设备's",
  ]);
});

test("以专用用户跑一条命令：sudo -n -u，不经 shell", () => {
  expect(asUserArgv(isolation, ["mkdir", "-p", "/opt/w/.runner"])).toEqual([
    "sudo",
    "-n",
    "-u",
    "xbeval",
    "mkdir",
    "-p",
    "/opt/w/.runner",
  ]);
});

test("自检命令：读得到评测进程的环境变量、缺要读的文件，各自对应一个标记（真跑一遍 shell）", () => {
  const ran = spawnSync(
    "sh",
    [
      "-c",
      probeCommand({
        ...paths,
        secretFiles: ["/nope/environ", import.meta.path],
        requiredFiles: [import.meta.path, "/nope/runner/src/index.ts"],
      }),
    ],
    { encoding: "utf8" },
  );
  const probe = parseProbe(ran.stdout);
  expect(probe.secretReadable).toBe(true);
  expect(probe.missingFiles).toEqual(["/nope/runner/src/index.ts"]);
});

test("项目说明书题：没隔离、读得到仓库或密钥、写不了题目目录、缺 runner 或 bun 都不跑", () => {
  const hidden = {
    repoReadable: false,
    scratchReadable: false,
    secretReadable: false,
    workspaceWritable: true,
    missingTools: [],
    missingFiles: [],
  };
  expect(wikiIsolationProblem(isolation, hidden)).toBeNull();
  expect(wikiIsolationProblem(undefined, hidden)).toContain(
    "EVAL_EMPLOYEE_USER",
  );
  expect(
    wikiIsolationProblem(isolation, { ...hidden, repoReadable: true }),
  ).toContain("评测仓库");
  expect(
    wikiIsolationProblem(isolation, { ...hidden, secretReadable: true }),
  ).toContain("环境变量");
  expect(
    wikiIsolationProblem(isolation, { ...hidden, scratchReadable: true }),
  ).toContain("临时目录");
  expect(
    wikiIsolationProblem(isolation, { ...hidden, workspaceWritable: false }),
  ).toContain("题目目录");
  expect(
    wikiIsolationProblem(isolation, {
      ...hidden,
      missingFiles: ["/opt/xbeval/runner/src/index.ts"],
    }),
  ).toContain("/opt/xbeval/runner/src/index.ts");
  expect(
    wikiIsolationProblem(isolation, { ...hidden, missingTools: ["bun"] }),
  ).toContain("bun");
});
