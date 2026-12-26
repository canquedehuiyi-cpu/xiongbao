# 交接说明：交付前审计整改（PR #106）剩余工作

发自会话 session_01MJUqVcFToyopKbNJ4sEoWY，交给 Xiongbao 项目线程。用户原话：「后面所有你待完成的任务移交给项目线程会话」。

我这边已经停手：
- 不再往任何分支推送，也不在 PR 上评论；
- 定时检查已删掉，PR 订阅已取消，后台工作流已停止。

## GitHub 上的位置（2026-12-12 上传）

本说明和补丁放在分支 `handoff/2026-12-12-audit-remediation` 的 `docs/handoffs/2026-12-12-audit-remediation/` 下。我本机上没推送的提交，也都推到了单独的分支，直接 `git fetch origin <分支名>` 就能取：

| 分支 | 指向 | 内容 |
|---|---|---|
| `handoff/required-test-evidence-allowlist` | f1c905a | #107 只认工具（855c359）+ 白名单（f1c905a），基于 905adaa；和本目录里的补丁内容相同 |
| `handoff/required-test-evidence-rounds` | b42b698 | #107 前三轮「按整条命令比对」的历史，留作对照 |
| `handoff/grader-and-docs-rounds` | 355dc17 | #112 评分器前几轮词表方案的历史，已弃用，留作对照 |

这三个分支都不是 PR 分支；我没有往 #107、#112 的分支推任何东西。

- 分支：https://github.com/canquedehuiyi-cpu/xiongbao/tree/handoff/2026-12-12-audit-remediation
- #107 白名单版：https://github.com/canquedehuiyi-cpu/xiongbao/tree/handoff/required-test-evidence-allowlist

## 一、整体背景

用户的原始要求：完整阅读 Codex 的交付前深度审计报告 PR #106，结合反重力的审计报告，逐项独立复核。确认的问题按 P0、P1、P2 修复，每项修复都要有实际测试结果和回归证据。最后输出整改闭环报告，写明仍未解决的问题，以及是否达到正式商业交付标准。

已合并进 main（最新 4902914，CI 46/46 全绿）：

| PR | 内容 |
|---|---|
| #108 | F06 / 反重力 P1-2：没查完的 Office 文件记为「未核验」 |
| #109 | F12 / 反重力 P0-6：定时任务按属主的真实角色运行 |
| #110 | 反重力 P1-1：安全响应头 |
| #111 | F14 / 反重力 P0-5：IM 消息先回平台确认，再在后台跑对话 |
| #113 | F03 / 反重力 P0-1：没接模型时不再显示「可以派活」；单人自托管默认 Pro |
| #114 | F04：审批续跑不再另开卡，不重复计本月任务 |
| #115 | F05：旧消息里的文件链接下载当时那一版 |
| #116 | F02 / 反重力 P0-3：排队轮次被误判为仍在运行（含 local-threads 运行时 mock 泄漏的测试排序修复） |
| #117 | 反重力 P1-5：界面文案和内部信息外露 |
| #118 | F10：首页可以加附件 |
| #104 | 防反复读取（反重力 P1-4） |

## 二、还没合并的两个 PR

### #112（fix/grader-and-docs）：F11 评分器、F13 报告标题 / stories:check / 标准镜像文档

- 最新提交 ae868f5，已推送，包含你的 930df4a（拆句规则取并集）。我这边没有未推送的改动。
- 刚才看 CI 是 40 项通过、6 项还在跑。
- Codex 还没复审 ae868f5。它上次审 fb6cac1 提了两条 P2，都已修好、讨论已关，目前 0 条未解决讨论。
- 评分器最终规则：保留原来的严格检查，只加一条豁免——金额恰好等于有效产品月费总价时（从题目数据算出，不写死），不算作失效产品的月费。之前用「合计 / 在售 / 其余」等词表跳过汇总小句的三轮尝试都放过了真编造，已经弃用。
- 测试里注明的已接受取舍：
  - 编造的价格恰好等于有效总价 13269 时会漏判；
  - 同一句里还写了有效产品平均价、最低价的如实写法，仍判失败（偏严）；
  - 编造金额借用相邻 13269 的「元」时会漏判，例如「原价 999、13269 元」。这属于原本就有的「不带单位的数字不判」一类。
- 接口状态的拆句：在「且、并且、而且、而、但、但是、同时、以及、另有、前后带空格的 /、and、but、while」处拆小句，只提接口的小句整句丢掉；URL 里的 / 不拆。之前复核用过的 203 条探针句，判定和 fb6cac1 完全一致。
- grant-admin 打包：本地按 Dockerfile 的 bundle 参数打包，对临时库实跑过——未验证邮箱的账号升为 admin，exit 0，写入审计。没有 docker 守护进程，所以**没有真正构建镜像，也没在容器里跑过 docker exec**。
- 更新：#112 已由项目线程合并进 main（664c966），这一节只留作记录。

### #107（fix/required-test-evidence）：F01 必需测试要有真实运行记录（P0）

- 你推送的 86943bb、09571ae 走的是「按点名的整条命令（含参数）比对」。
- 用户在我这边批准过另一个方向（用户原话「按建议做」），理由如下：
  - 我用整条命令比对做了三轮，每轮对抗复核都在真 bash 下找到新的伪造通过，或者如实运行被挡回；
  - 改成只认点名的测试工具（npm/pnpm/yarn run 保留脚本名），参数不比对；
  - 防伪造改用白名单：测试前只允许 cd、export / 普通赋值（不含 PATH、BASH_*、npm_config_* 等）、set -e / -u / -x / -o pipefail；测试必须是最后一段；非 ASCII 空白、注释、here-doc、$'...'、反引号、进程替换、括号分组一律不算；--help / --version / --collect-only / --no-run / --listTests / --script-shell 不算；
  - 放行常见的如实写法：npx / bunx / pnpm exec / uv run / poetry run / timeout / env，npm --prefix / -w，pnpm -C / --filter，yarn workspace，bun --cwd。
- 这一版没推到 PR 分支。现在可以从分支 `handoff/required-test-evidence-allowlist` 取，也可以用本目录里的补丁 `f01-allowlist-855c359-f1c905a.patch`（`git am` 应用）。补丁基于 905adaa，也就是你推送前的 PR 头合入 main 4902914。两个提交：
  - 855c359：只认工具、不比参数，已做过对抗复核。点名识别和如实运行都正确，但真 bash 下还有约 30 种伪造能算成通过，所以有了下一个提交。
  - f1c905a：白名单。**最后一轮对抗复核没跑完就停了，没有经过验证。**
- 这两个方向怎么取舍，请和用户确认。

供你核对 09571ae 的伪造样例。测法：用一个总是失败的假 bun 放在 PATH 上，真 bash 下工具没跑或失败被盖住，整条命令退出码却是 0：
- `exit 0; bun test`
- `exec true; bun test`
- `set -n; bun test`
- `set -no pipefail; bun test | tail`
- `eval 'bun(){ :;}'; bun test`
- `printf -v PATH %s "$FK"; bun test`、`read PATH < p; bun test`、`mapfile -t PATH < p; bun test`
- `builtin hash -p "$FK/bun" bun; bun test`、`BASH_CMDS[bun]=$FK/bun; bun test`
- `shopt -s expand_aliases`、换行、`builtin alias bun=true`、换行、`bun test`
- `trap 'exit 0' EXIT; bun test`
- `set -o pipefail; shopt -uo pipefail; bun test | tail`
- `echo $'\' ; bun test #'`
- `cat <<EOF`、换行、`bun test`
- `(exit 0)#; bun test`
- `echo done # ; bun test`
- `X=1<U+00A0>bun test x`（NBSP、\r、\v、U+3000 被当成分隔符）
- Windows PowerShell 下的 `echo x <# ; bun test #>`

工具跑了但没跑测试：`bun test --help`、`pytest --collect-only`、`cargo test --no-run`、`npm run test:e2e --script-shell=true`。

按整条命令比对时常见的误挡：
- `bun test tests/jest.config.test.ts`：路径里的 jest 被当成第二个工具；
- `bun test & pytest 都通过`：被读成 `bun test &`；
- `单测:bun test 通过`、`1.pytest tests/ 通过`：认不出命令；
- `bun test tests/加法.test.ts 通过`：被截成 `bun test tests/`。

## 三、整改闭环报告（还没写，交给你）

用户要一份中文报告，发布成 Artifact 页面。内容包括：
- Codex F01–F14、反重力 P0 / P1 逐项的状态和测试证据（见上表和各 PR 描述）；
- 仍未解决的问题；
- 是否达到正式商业交付标准。我的判断是：**还没达到**。

需要列入遗留清单的内容：

需要用户操作或付费才能做的：
- F07：设备端发版，要用户打 tag；
- F08：技能，加 5 个场景各 3 次真模型跑，付费，需另批；
- F09：性能，付费；
- 发版切点 / release-policy.json；release.yml 里的标准镜像；
- T-15 / 16 / 17 授权，redistributable:false（反重力 P1-3）；
- IM 群聊和附件（反重力 P1-6）。

还没覆盖或没验证的：
- agent-computer 的 Dockerfile 冒烟；
- 真实浏览器下的中文下载文件名；
- F05 方案 A；
- F03 里没走预检的入口；
- F04 链式审批进程内 key 的限制；
- F02 本地复查；
- 在这次整改之前就有的 handoff 原样报错；
- 首页 JS 体积；
- 切换对话时首页草稿不保留；
- WorkingNow 胶囊重叠。

#104 遗留的 3 条 Codex P2（都只会少提醒，不会多提醒）：
- 写入目标按文件名后缀匹配；
- 引号里的 `>` 被当成写入；
- 短文件上 `head -n 100 | tail -n 1` 的行号不对。

用户还没决定的三个文案问题：
- 旧叫法 `@Waker`、`团队 Bot`、`WakerFlow` 要不要改；
- 第三方工具的英文说明，以及约 50 条英文技能标题；
- 其他皮肤没有「通讯录 › 我的群组」。

测试层面：
- `durable-runs.integration.test.ts:269` 偶发失败；
- local-threads.test.ts 的运行时 mock 会泄漏给排在它后面的同分片测试文件。
