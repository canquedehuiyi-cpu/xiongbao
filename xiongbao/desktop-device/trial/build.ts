#!/usr/bin/env bun
/**
 * Builds the trial package: a folder to unpack anywhere and open (see README.md).
 *
 *   bun desktop-device/trial/build.ts [--holds FILE] [--allow-changes]
 *
 * Writes `target/package/xiongbao-trial-<version>-<commit>/` with the shell, the runner, the licences and
 * the note for whoever tries it, and prints the folder and each program's SHA-256. The commit is the one
 * checked out, so it is refused when anything differs from it or is there besides, unless
 * `--allow-changes` says that nobody will be given the result. FILE is what
 * included.ts wrote for this commit: with it the note says which pull requests are in the package.
 *
 * It needs what the device app's own build needs: the packages installed, the pinned Tauri CLI
 * (`tools/tauri-cli`) and Rust. It is built for this machine.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BUILD_CWD, compileArgs, hostTriple } from "../scripts/build-sidecar";
import { APP, BUILD, derive, PRODUCT, RUNNER, SERVER } from "./derive";
import type { Holds, Included } from "./included";

const EXE = process.platform === "win32" ? ".exe" : "";

function run(command: string[], cwd: string): string {
  const child = Bun.spawnSync(command, {
    cwd,
    stdout: "pipe",
    stderr: "inherit",
  });
  if (child.exitCode !== 0)
    throw new Error(`${command.join(" ")} exited ${child.exitCode}`);
  return child.stdout.toString().trim();
}

/** For Notepad, which Windows opens it with: Chinese is read as UTF-8 for certain only with the mark. */
export function note(
  version: string,
  commit: string,
  list: readonly Included[] = [],
): string {
  const holds = list.map(({ commit, what }) => `${commit}  ${what}\n`).join("");
  const text = `${PRODUCT} ${version}
提交：${commit}
${holds && `\n【里面有哪些提交】\n${holds}`}
【怎么开】
1. 先在这台电脑上启动试用服务，它的地址是 ${SERVER}。
2. 双击 ${APP}.exe。它没有签名，Windows 可能提示「已保护你的电脑」，点「更多信息」，再点「仍要运行」。
3. 点「登录」，在打开的窗口里登录，再点「连接这台电脑」。
4. 这个试用账号以前连过别的电脑时，员工用的还是那一台。在网页「我 › 电脑与设备」里找到这一台，点「改用这台」。
连过一次以后，退出再打开会自动登录、自动连上。不想再让员工用这台电脑，在网页「我 › 电脑与设备」里移除它。
它和正式版可以同时开着。试用版的图标带蓝色的「试」字，窗口标题带「（试用版）」。

【怎么删】
1. 在试用版的窗口里点「退出试用版」，或在托盘图标上点右键选「退出」。
2. 删掉这个文件夹。登录、配对、员工写的文件都在里面，一起删掉；要留的先拷出来。
   你在网页里点「下载」存下来的文件在 Windows 的「下载」文件夹里，要自己删。
3. 停掉试用服务。

【它不会做的事】
不会开机启动，不会自动更新，不需要安装，自己不写注册表。（微软的网页组件和 Windows 会照常留下它们自己的使用记录，用别的程序也一样。）
只连这台电脑上的试用服务，填别的地址会被拒绝，网页里通往别处的网址也打不开。（邮件链接除外：点了以后 Windows 会先问你，同意了才打开邮件程序。）
不读也不改正式版的程序、配对、登录和设置。

【和正式版不一样的地方】
员工在这台电脑上只能看和改两处的文件：试用版自己的工作文件夹，和你在窗口里添加的文件夹。
没有运行命令、操作桌面、打开浏览器、本机应用、外部智能体和搜索文件里的文字。这几样能碰到正式版的文件，所以没有放进来；要试它们，请另建一个 Windows 账户，在那里装正式安装包。
AppData、整个磁盘和装着正式版的文件夹不能添加。
网页上说「员工可以看你打开的窗口」，那是正式版的说法，试用版里没有这一项。
`;
  return `\uFEFF${text.replaceAll("\n", "\r\n")}`;
}

export function build(allowChanges: boolean, holdsFile?: string): string {
  const root = join(BUILD_CWD, "..");
  const commit = run(["git", "rev-parse", "HEAD"], root);
  const changed = run(["git", "status", "--porcelain"], root);
  if (changed && !allowChanges)
    throw new Error(`These differ from ${commit}:\n${changed}`);
  const holds: Holds = holdsFile
    ? JSON.parse(readFileSync(holdsFile, "utf8"))
    : { commit, list: [] };
  if (holds.commit !== commit)
    throw new Error(`${holdsFile} is about ${holds.commit}, not ${commit}.`);
  // Written anew: git ignores it, so an old one would not show as a difference.
  run([process.execPath, "scripts/brand/third-party-notices.ts"], BUILD_CWD);

  derive(BUILD, commit);
  // The Tauri CLI, as the device app is built with: it links the C runtime in, so nothing else has to
  // be installed first.
  run(
    [
      join(BUILD_CWD, "tools", "tauri-cli", "node_modules", ".bin", "tauri"),
      ...["build", "--ci", "--no-bundle", "--", "--locked"],
    ],
    BUILD,
  );
  const { version } = JSON.parse(
    readFileSync(join(BUILD, "src-tauri", "tauri.conf.json"), "utf8"),
  ) as { version: string };
  const name = `${APP}-${version}-${commit.slice(0, 8)}`;
  const folder = join(BUILD, "package", name);
  rmSync(join(BUILD, "package"), { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });

  copyFileSync(
    join(BUILD, "src-tauri", "target", "release", `${APP}${EXE}`),
    join(folder, `${APP}${EXE}`),
  );
  const host = hostTriple(run(["rustc", "-vV"], BUILD_CWD));
  run(
    [
      process.execPath,
      ...compileArgs(
        host,
        host,
        join(folder, `${RUNNER}${EXE}`),
        join(import.meta.dir, "runner.ts"),
      ),
    ],
    BUILD_CWD,
  );
  for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md"])
    copyFileSync(join(BUILD_CWD, name), join(folder, name));
  writeFileSync(join(folder, "说明.txt"), note(version, commit, holds.list));

  console.log(`commit: ${commit}`);
  for (const program of [APP, RUNNER]) {
    const bytes = readFileSync(join(folder, `${program}${EXE}`));
    const sum = createHash("sha256").update(bytes).digest("hex");
    console.log(`sha256: ${sum}  ${program}${EXE}`);
  }
  console.log(`package: ${folder}`);
  return folder;
}

if (import.meta.main) {
  const at = process.argv.indexOf("--holds");
  build(
    process.argv.includes("--allow-changes"),
    at === -1 ? undefined : process.argv[at + 1],
  );
}
