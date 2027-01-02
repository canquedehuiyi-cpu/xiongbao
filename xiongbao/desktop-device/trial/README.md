# 设备端试用版

给测试的人用：和已经装好的正式版设备端放在同一台电脑、同一个 Windows 账户里，一起开着，互不影响。
它是一个文件夹，解压就能用，删掉就没了。正式安装包里没有它的任何东西。

## 和正式版怎么分开

| | 正式版 | 试用版 |
| --- | --- | --- |
| 应用标识、实例锁 | `com.xiongbao.device` | `com.xiongbao.trial` |
| 程序 | `xiongbao-device.exe`、`xiongbao-runner.exe` | `xiongbao-trial.exe`、`xiongbao-trial-runner.exe`（安装包按名字结束进程，所以名字必须不同） |
| 配置、登录、配对 | `%APPDATA%\com.xiongbao.device` | 自己文件夹里的 `data` |
| 网页数据、日志 | `%LOCALAPPDATA%\com.xiongbao.device` | `data\webview`、`data\logs` |
| 开机启动、自动更新、安装 | 有 | 没有 |
| 能连的地址 | 用户填的 | 只有 `localhost` 和 `127.0.0.1` |
| 员工在这台电脑上能做的 | 文件、命令、桌面、浏览器、本机应用、外部智能体 | 只有文件：自己的工作文件夹和用户添加的文件夹。`AppData`、整个磁盘、装着正式版的文件夹不能添加；正式版装在更里面时，那一层也读写不了 |

Windows 不拦同一个账户里的程序互相读文件，所以能绕开文件夹限制的几样（命令、桌面、浏览器、本机应用、
外部智能体，还有搜索文件里的文字，它要启动电脑上的搜索程序）试用版没有。要试它们，请另建一个 Windows 账户装正式安装包。

## 试用的服务

`bun scripts/ci/trial-server.ts` 在自己的电脑上另起一套服务：只听本机的 3775 端口，用自己的数据库，模型是假的，不花钱。
按 Ctrl+C 停，不用了再执行一次，后面加 `--clean`。要设哪几个数据库地址，写在那个文件开头。

## 怎么做出来的

- `derive.ts` 把正式版的 `src-tauri` 和 `ui` 抄进 `target/`（不提交），在那里改。每处改动都写明要替换的
  原文和出现次数，正式版改到这些地方时，试用版会构建失败，不会悄悄做错。
- `shell/` 是试用版自己的 Rust 部分：数据放哪里、只连本机、不开机启动。`ui/` 是窗口顶上的说明。
- `runner.ts` 在正式 runner 前面加一道 `guard.ts`：只放行列出来的参数、动作和地址。
- `icons/` 是正式图标加蓝色的「试」字。

正式版的文件一个都不改。`tests/untouched.test.ts` 守着这一点：除了本目录、`device-trial.yml` 和
`scripts/ci/trial-server.ts`，仓库里不能有别处提到试用版，正式版的标识也不能变。只有这一个测试跟着正式版的检查一起跑；其余的叫 `check-*.ts`，只在
`device-trial.yml` 里跑，所以试用版跟不上正式版的改动时，坏的是试用版，不会拦住正式发版。

## 构建

在 `xiongbao/` 里，准备工作和正式版一样（Rust、`tools/tauri-cli` 的依赖）：

    bun install --frozen-lockfile --ignore-scripts
    bun desktop-device/trial/build.ts

结果在 `target/package/`。工作区有没提交的改动或多出来的文件时会拒绝，因为包里写着提交号；自己试可以加 `--allow-changes`。

平时由 `.github/workflows/device-trial.yml` 在云端构建，压缩包和它的 SHA-256 在那次运行的页面上。
云端构建时，包里的 `说明.txt` 还列出主线是哪个提交、包里有哪些不属于这条主线的 PR、各是哪个提交。`included.ts`
从 Git 和 GitHub 的推送记录查出来，不是手写的。

## 验证

- `bun test ./desktop-device/trial/tests/check-source.ts`：派生出来的源码。`check-guard.ts`：放行规则。
  `check-included.ts`：包里写的提交号对不对。
  `check-runner.ts`：编译出来的 runner 真的连上、做事、被拒绝。路径前面的 `./` 不能少。
- `tests/check-deeds.ps1`：下面的审计把每条记录算在哪个程序头上。程序结束后，它的进程号会再给别的程序，有时很快，
  所以要连时间一起认。
- `tests/isolation-windows.ps1`（云端 Windows 上跑）：装好发布过的 0.2.28 并配对、上线，再开、用、关、删
  试用版。两个客户端都以普通权限打开，和双击一样（`ordinary.cs`；云端机器默认什么都是管理员，那样看到的不算数）。
  用 Windows 自己的审计看试用版的每个进程打开过什么、连过哪里、查过什么域名，并把正式版的文件、
  注册表、凭据条目、开机启动前后逐项比对。开头和结尾各有一个对照程序去做试用版不该做的事，它没被记下来就算不通过。
  微软的网页组件有两个关不掉的习惯，正式版里也一样：打开账户的开机启动项，查自己的 `MicrosoftEdgeAutoLaunch_…`；
  临时占一个 UDP 口，问 Windows 有没有 IPv6 出口，不发数据。脚本逐条核对它只做了这些；云端机器没有 IPv6 出口，有的电脑上没有验证过。

试用版没有拦的两样：网页里点「下载」，文件存在 Windows 的「下载」文件夹里；点邮件链接，Windows 问过之后会打开
邮件程序。

这些都是程序在按按钮。下载后的安全提示、杀毒软件的反应、窗口看着对不对，要人在真电脑上看。
