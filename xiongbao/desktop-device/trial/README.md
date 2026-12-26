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
| 员工在这台电脑上能做的 | 文件、命令、桌面、浏览器、本机应用、外部智能体 | 只有文件：自己的工作文件夹和用户添加的文件夹，`AppData` 和装着正式版的文件夹不能添加 |

Windows 不拦同一个账户里的程序互相读文件，所以能绕开文件夹限制的几样（命令、桌面、浏览器、本机应用、
外部智能体）试用版没有。要试它们，请另建一个 Windows 账户装正式安装包。

## 怎么做出来的

- `derive.ts` 把正式版的 `src-tauri` 和 `ui` 抄进 `.build/`（不提交），在那里改。每处改动都写明要替换的
  原文和出现次数，正式版改到这些地方时，试用版会构建失败，不会悄悄做错。
- `shell/` 是试用版自己的 Rust 部分：数据放哪里、只连本机、不开机启动。`ui/` 是窗口顶上的说明。
- `runner.ts` 在正式 runner 前面加一道 `guard.ts`：只放行列出来的参数、动作和地址。
- `icons/` 是正式图标加蓝色的「试」字。

正式版的文件一个都不改。`tests/derive.test.ts` 守着这一点：除了本目录和 `device-trial.yml`，仓库里不能有
别处提到试用版，正式版的标识也不能变。

## 构建

在 `xiongbao/` 里，准备工作和正式版一样（Rust、`tools/tauri-cli` 的依赖）：

    bun install --frozen-lockfile --ignore-scripts
    bun scripts/brand/third-party-notices.ts
    bun desktop-device/trial/build.ts

结果在 `.build/package/`。工作区有没提交的改动时会拒绝，因为包里写着提交号；自己试可以加 `--allow-changes`。

平时由 `.github/workflows/device-trial.yml` 在云端构建，压缩包和它的 SHA-256 在那次运行的页面上。

## 验证

- `bun test desktop-device/trial`：放行规则、和真的 runner 走一遍、派生出来的源码、正式版没被碰。
- `tests/isolation-windows.ps1`（云端 Windows 上跑）：装好发布过的 0.2.28 并配对、上线，再开、用、关、删
  试用版。用 Windows 自己的审计看试用版的每个进程打开过什么、连过哪里，并把正式版的文件、注册表、凭据、
  开机启动前后逐项比对。

这些都是程序在按按钮。下载后的安全提示、杀毒软件的反应、窗口看着对不对，要人在真电脑上看。
