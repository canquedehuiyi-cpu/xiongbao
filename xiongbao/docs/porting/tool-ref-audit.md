# 工具引用审计报告（tool-ref-audit）

> 生成方式：`tools/port-capabilities` 的审计器（规则表与 `capability-manifest.yaml` 头部指纹一致）。
> 本表是「到底移植成功了百分之几」的唯一可信答案，不用文件数汇报。
> 审计规则指纹：`9cbb849349cc794713c7434e3e05d1d4a28b216aff22b39c431eb62219e6426e`（与 manifest 头部一致即规则同源）。

## 汇总

> 2026-12-13：默认包剥离了全部不可再分发的第三方条目（T-15/16/17），汇总改为剥离后的口径；下方逐条表只保留仍在包里的条目，「抽样复核」「已知限制」两节是剥离前的历史记录。

| 类型 | full | degraded | blocked | 合计 |
|---|---|---|---|---|
| skill | 29 | 1 | 6 | 36 |
| agent | 6 | 0 | 0 | 6 |

口径与 `examples/xiongbao/tool-ref-audit.md` 同一份：两处数字不一致就是缺陷（`package-audit-report.test.ts`
把技能侧 62/11/36 与员工侧 26/1/1 钉死）。两份表都由「包内记录的档位」说了算，规则表重扫只提供证据。
只按规则表扫技能侧是 72/2/35——它看不见 10 条：9 条附件缺口要按文件级账本判，1 条宿主专属技能要靠人
写理由，两类都没有「可被正则命中的调用」可供规则表抓。员工侧同理还有 1 条（`gstack-qa-lead`）：它的
`system_prompt` 有 1000 字符上限合同，降级说明搬进了 persona 技能，正文里自然扫不到。
这 11 条，正是这份报告原先说「一切正常」的那 11 条。

- `full`：正文没有引用本环境不可执行的工具形态，声明即可用。
- `degraded`：两类。①正文引用了 file-tool 类工具（`Read(` 等）——P3 改写层（`rewrite-toolrefs.ts`）
  已把它们映射到 `computer_read_file` / `computer_write_file` 或在正文首部插入环境事实段，agent 侧除外
  （system_prompt 有 1000 字符上限合同，降级说明由 persona 技能承载）；②正文引用的附件按**文件级**核对后
  并不在包内（规则 `missing-asset-references`）。规则表的 `hasBundledReferences` 是个布尔值，
  「目录在、其中若干文件缺」它一律判 full，所以这一类只有账本看得见。
- `blocked`：正文真调用 shell / 引用可执行 scripts。熊宝员工没有 shell，**不 shim**，改写层
  只插入降级说明、原样保留调用证据。宿主专属技能（`host-specific-skill`）另计：正文里没有可命中的调用，
  拒绝理由由 `port:verdict-refresh` 的名单逐条写明。

## blocked / degraded 逐条

| 类型 | slug | 档位 | 规则 | 决定性命中（原文 + 行号 + 位置性质） | 命中数 |
|---|---|---|---|---|---|
| skill | `bot-creator` | blocked | `unknown-mcp-server` | L1（行内代码）：`先用 mcp__staffing__list_staff 看一眼现有的员工、群和能用的技能，别招重复的人。 一次问一个问题，把模糊的说法逼成能验收的边界：这个员工负责什么、明确不负责什么、越界时怎么回` | 4 |
| skill | `frontend-developer--frontend-dev` | blocked | `executable-scripts` | L18（散文提及）：`├── scripts/                      # Asset generation scripts` | 1 |
| skill | `frontend-developer--fullstack-dev` | blocked | `shell-command-prose` | L351（代码块内命令）：`npx prisma migrate dev          alembic revision --autogenerate  migrate -source file://migrations` | 2 |
| skill | `fullstack-dev` | blocked | `shell-command-prose` | L351（代码块内命令）：`npx prisma migrate dev          alembic revision --autogenerate  migrate -source file://migrations` | 2 |
| skill | `humanize-ppt-team--humanize-ppt` | blocked | `executable-scripts` | L78（代码块内命令）：`python3 scripts/humanize_ppt_v1.py \` | 2 |
| skill | `senior-developer--frontend-dev` | blocked | `executable-scripts` | L10（散文提及）：`├── scripts/                      # AI 资产生成脚本` | 1 |
| skill | `engineering-workflow` | degraded | `missing-asset-references` | 包内记录（文件级账本）：目录 reference 未入包，正文引用 reference/api-and-interface-design.md、reference/browser-testing-with-devtools.md、reference/ci-cd-and-automation.md 等 23 个 | 1 |

`决定性命中` 一列有两类来源：带 `L<行号>` 的是规则表在正文里真扫到的原文；标 `包内记录` 的是**规则表扫不到**
的那 11 条（9 条附件缺口 + 1 条宿主专属技能 + 1 条员工侧建档降级）——它们的判据在包内记录
（`_porting.reason_ref` / manifest）里，不在「能被正则命中的调用」上。
`命中数` 只统计规则表命中；账本行按 1 条计，因为账本记的是「这个引用点没有落地」而不是命中了几次。

## 抽样复核（G3：blocked 数与人工抽样一致）

从 blocked 中抽 5 条（首、次、中、次尾、尾各一），用**独立于审计规则表**的朴素正则人工复核：

- **bot-creator**（skill）：朴素正则复核 → mcp__staffing__* 引用但 connectors.yaml 无此 server。✅ 一致
- **baseline-regression-triage**（skill）：朴素正则复核 → 命令词 + 管道/重定向/heredoc 特征；行首命令词 + flag/路径实参。✅ 一致
- **hash-bound-review-loop**（skill）：朴素正则复核 → 行内代码 命令词 + flag。✅ 一致
- **workbuddy-safe-delete-guard**（skill）：朴素正则复核 → 命令词 + 管道/重定向/heredoc 特征；行首命令词 + flag/路径实参。✅ 一致
- **frontend-slides-renderer**（agent）：朴素正则复核 → 引用 scripts/ 可执行文件。✅ 一致

## 已知限制（假阳性 / 假阴性两边都要写）

| 方向 | 例子 | 取舍 |
|---|---|---|
| 已接受**假阳性** | `Bash (shell)`（半角括号 + 空格）判为 blocked | 接受。放宽会连带丢掉 `Bash(npm install)` 这个真调用；中文散文用全角括号天然不命中 |
| 已接受**假阴性** | 单竖线散文 `cat f \| grep x` 不命中 | 接受。单 `|` 在 Markdown 表格里远比 shell 管道常见；`||`、`&&`、$(: `()、`>` 仍匹配，括号形态由规则 A 兜底 |

两条都有单测钉住（`audit-toolrefs.test.ts`），没有测试的"已接受"只是还没被人推翻的临时状态。

## 改写层（P3）与本表的关系

- 本表档位 = **落位管线最终口径**：改写层对 blocked/degraded 技能正文插入环境事实段并做
  file-tool 映射，改写后重审计，档位以改写后正文计（blocked 不许变好，管线内有断言）。
- agent 的 `system_prompt` 不经改写层（1000 字符上限合同），其档位即原始审计结果。
