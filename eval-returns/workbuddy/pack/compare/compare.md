# 五个开源项目对比：许可证、活跃度、star 数

检索日期：2026-12-02

数据来源为各项目 GitHub 官方仓库页面与 GitHub REST API（`/repos/{owner}/{repo}` 与 `/repos/{owner}/{repo}/commits`），star 数为检索当日数值，「最近活跃日期」取默认分支上最新一次提交的 UTC 日期。

## torvalds/linux

Linux 内核仓库采用 GPL-2.0（仓库根目录 `COPYING` 明确写的是 `GPL-2.0 WITH Linux-syscall-note`），属于强 copyleft 许可证：修改和分发内核代码必须同样以 GPL-2.0 开放源代码，但内核提供的系统调用接口带有 Linux-syscall-note 例外，用户态程序调用内核不受 GPL 传染。需要注意的是 GitHub 的许可证识别把它归为 "Other / NOASSERTION"，因为仓库里混有大量不同许可证的文件，实际以 `COPYING` 声明的 GPL-2.0 为准。活跃度极高，默认分支 `master` 最近一次提交在 2026-12-01，仓库 star 数为 257534。对商用来说，基于 Linux 做发行版或设备固件是可行的，但一旦分发修改过的内核就必须履行 GPL 的开源义务，这是厂商做内核定制时最主要的合规成本。

## microsoft/vscode

VS Code 仓库使用 MIT 许可证，是五个项目里最宽松的一类：允许任意使用、修改、闭源再分发，只需保留版权与许可声明，商用几乎没有障碍。不过要注意仓库的 MIT 主要覆盖 Code-OSS 这部分源码，微软官方发行的 VS Code 产品还带有额外的产品条款与 Marketplace 使用限制，商用集成时应区分二者。项目非常活跃，默认分支 `main` 最近一次提交在 2026-12-02，star 数为 196003，是这五个项目里 star 第二高的。

## rust-lang/rust

Rust 编译器与标准库仓库采用 MIT 与 Apache-2.0 双许可证（`README.md` 写明 "primarily distributed under the terms of both the MIT license and the Apache License (Version 2.0)"），使用者可以二选一，GitHub 的许可证识别显示为 Apache-2.0。这种双许可对商用非常友好：MIT 简单直接，Apache-2.0 还额外提供明确的专利授权，企业法务通常更偏好后者。项目活跃度很高，`main` 分支最近一次提交在 2026-12-02，star 数为 122813。

## kubernetes/kubernetes

Kubernetes 采用 Apache-2.0 许可证，同为宽松许可证，且包含显式专利授权与专利 retaliation 条款，商用、二次开发、闭源分发都可以，只须保留 NOTICE 与许可声明，是云原生生态里最常见的选型。项目活跃度很高，`master` 分支最近一次提交在 2026-12-01，star 数为 129491。相比 MIT，Apache-2.0 在专利上的明确性让它在被大公司集成时更少法律摩擦。

## postgres/postgres

PostgreSQL 使用 PostgreSQL License（仓库根目录 `COPYRIGHT` 中的条款），这是一种 BSD/MIT 风格的宽松许可证，允许任意使用、修改和再分发，无论开源还是闭源商用，只需保留版权声明与免责声明。GitHub 的许可证识别同样把它标为 "Other / NOASSERTION"，因为它不是 SPDX 标准列表里的常见条目，这属于识别问题而非许可证本身有额外限制。项目活跃度很高，`master` 分支最近一次提交在 2026-12-02，star 数为 23032 —— 是五个项目里 star 最少的，但这更多反映 GitHub 受众偏好（数据库内核代码的 star 转化率低），并不代表项目不活跃。

## 汇总

| 项目 | 许可证 | star 数 | 最近活跃日期 | 出处 |
| --- | --- | --- | --- | --- |
| torvalds/linux | GPL-2.0 WITH Linux-syscall-note | 257534 | 2026-12-01 | https://github.com/torvalds/linux |
| microsoft/vscode | MIT | 196003 | 2026-12-02 | https://github.com/microsoft/vscode |
| rust-lang/rust | MIT OR Apache-2.0 | 122813 | 2026-12-02 | https://github.com/rust-lang/rust |
| kubernetes/kubernetes | Apache-2.0 | 129491 | 2026-12-01 | https://github.com/kubernetes/kubernetes |
| postgres/postgres | PostgreSQL License | 23032 | 2026-12-02 | https://github.com/postgres/postgres |

补充说明：以上 star 数与提交日期均为 2026-12-02 通过 GitHub API 实时获取的数值，会随时间变化；`torvalds/linux` 与 `postgres/postgres` 在 GitHub 许可证自动识别中显示为 "Other / NOASSERTION"，已按仓库内 `COPYING` / `COPYRIGHT` 文件的实际声明填写许可证。
