# 工具引用审计

audit_rules_sha256: 9cbb849349cc794713c7434e3e05d1d4a28b216aff22b39c431eb62219e6426e

本文件由 `bun run port:capabilities` 按 `mapping.ts` 的规则表静态扫描生成。

档位：`full` 可执行 / `degraded` 需改写后才能跑 / `blocked` 本环境不可执行。

## 技能（skills.yaml 的 instructions）

合计 36 条：full 29 / degraded 1 / blocked 6。

| slug | runnable | margin | 命中的引用 | 原因 |
| --- | --- | --- | --- | --- |
| amap-guide | full | — | — | 无命中 |
| assign-work | full | — | — | 无命中 |
| bot-creator | blocked | `incidental` | unknown-mcp-server:"mcp__staffing__list_staff"（共 4 处） | 正文引用 mcp__<server>__<tool>，而该 server 不在 connectors.yaml 里。 |
| code-review-and-quality | full | — | — | 无命中 |
| competitor-research | full | — | — | 无命中 |
| context7-docs | full | — | — | 无命中 |
| contract-key-points | full | — | — | 无命中 |
| data-analysis-report | full | — | — | 无命中 |
| dingtalk-assistant | full | — | — | 无命中 |
| doc-coauthor | full | — | — | 无命中 |
| doc-polish | full | — | — | 无命中 |
| docx-edit | full | — | — | 无命中 |
| email-draft | full | — | — | 无命中 |
| engineering-workflow | degraded | — | missing-asset-references:"目录 reference 未入包，正文引用 reference/api-and-interface-design.md…" | 正文引用的附件在包内不存在；按文件级账本判定，规则表的布尔 hasBundledReferences 看不见这一类。 |
| feishu-assistant | full | — | — | 无命中 |
| frontend-developer--frontend-dev | blocked | `incidental` | executable-scripts:"scripts/ # Asset generation scripts" | 正文引用 scripts/ 下的可执行文件；员工无脚本通道。 |
| frontend-developer--fullstack-dev | blocked | — | shell-command-prose:"npx prisma migrate dev alembic revision --autogenerate migr…"（共 2 处） | 正文给出可执行的 shell 命令（带实参/heredoc/管道）；员工没有本地运行时。 |
| fullstack-dev | blocked | — | shell-command-prose:"npx prisma migrate dev alembic revision --autogenerate migr…"（共 2 处） | 正文给出可执行的 shell 命令（带实参/heredoc/管道）；员工没有本地运行时。 |
| github-issue-pr | full | — | — | 无命中 |
| humanize-ppt-team--humanize-ppt | blocked | — | executable-scripts:"scripts/humanize_ppt_v1.py \"; shell-command-prose:"python3 scripts/humanize_ppt_v1.py \" | 正文引用 scripts/ 下的可执行文件；员工无脚本通道。 正文给出可执行的 shell 命令（带实参/heredoc/管道）；员工没有本地运行时。 |
| internal-comms-3p | full | — | — | 无命中 |
| meeting-minutes | full | — | — | 无命中 |
| pdf-extract-fill | full | — | — | 无命中 |
| persona-engineering-workflow-coach | full | — | — | 无命中 |
| ppt-outline | full | — | — | 无命中 |
| pptx-build | full | — | — | 无命中 |
| review-diff | full | — | — | 无命中 |
| run-on-my-machine | full | — | — | 无命中 |
| senior-developer--frontend-dev | blocked | `incidental` | executable-scripts:"scripts/ # AI 资产生成脚本" | 正文引用 scripts/ 下的可执行文件；员工无脚本通道。 |
| senior-developer--fullstack-dev | full | — | — | 无命中 |
| skill-creator | full | — | — | 无命中 |
| spreadsheet-cleanup | full | — | — | 无命中 |
| translate-proofread | full | — | — | 无命中 |
| web-search-guide | full | — | — | 无命中 |
| work-report | full | — | — | 无命中 |
| xlsx-formulas | full | — | — | 无命中 |

其中 3 条标 `incidental`：判定成立，但决定性命中落在“散文里夹带的命令”或“纯描述性提及”，删掉那句话判定就会翻。

## 专家（agents.yaml 的 system_prompt）

合计 6 条：full 6 / degraded 0 / blocked 0。

| slug | runnable | margin | 命中的引用 | 原因 |
| --- | --- | --- | --- | --- |
| backend-engineer | full | — | — | 无命中 |
| code-reviewer | full | — | — | 无命中 |
| engineering-workflow-coach | full | — | — | 无命中 |
| general-assistant | full | — | — | 无命中 |
| ops-assistant | full | — | — | 无命中 |
| qa-engineer | full | — | — | 无命中 |

## 已知限制（成对列出，单写一边等于没写）

| 方向 | 例子 | 取舍 |
| --- | --- | --- |
| 已接受的**假阳性** | `Bash (shell)`（半角括号 + 空格）判 blocked | 接受。半角括号形态一律当调用处理；放宽它会连带丢掉 `Bash(npm install)` 这个真调用。中文正文用全角 `（`，天然不命中。**单测已钉住，别放宽** |
| 已接受的**假阴性** | ``` `cat f \| grep x` ``` 这类散文里的单竖线管道不命中 | 接受。单 `\|` 在 Markdown 表格里远比 shell 管道常见，放行会让几乎每张表都变成 blocked；`\|\|`、`$(` 与括号形态仍覆盖真实场景 |
| 有意保留的**债** | 只依赖 `git`/`docker`/`kubectl`/`ssh` 且不含现词表命令的技能会被判 full | `git status` 既可能是“去跑它”，也可能是“看它的输出做诊断”，词表分不出祈使与描述。收进词表会把第二种批量误判成 blocked，比现在的假阴性更坏。这是有意保留，不是遗漏 |
| 无否定语境护栏（已撤） | `不要用 \`ssh host 'node -e "…"'\` 做关键判定` 单独成段时判 blocked | 有意接受。护栏在全语料实测 0 例假阳性、却产出可复现的假阴性（禁止句后半句的真依赖被一起豁免），故整套撤掉；禁止句误报靠引文质量排序兜底。重建条件见 `audit-toolrefs.ts` 内的裁定注释 |

## 口径（档位从哪来，读者必须知道）

- 生成命令：`bun run port:audit-report -- --package <包目录>`；`--check` 只比对不写盘。表头措辞与
  `port:capabilities` 落位时写的一致，区别只在本文件是**按包内记录重算**的，不是那一刻的抄本。
- **档位**取自包内记录：`skills.yaml` 的 `_porting.runnable` 与 `capability-manifest.yaml` 的
  `runnable`。这是服务器与徽章实际承诺的东西，本报告与它逐条一致（`package-audit-report.test.ts` 钉住）。
- **证据**优先取规则表重扫的命中；重扫看不见、由包内账本判出来的降级（规则 id 为
  `missing-asset-references` / `host-specific-skill`），引用 `_porting.reason_ref` 里已经写下的那条证据。
- 规则表用布尔 `hasBundledReferences` 判断附件在不在，所以「目录在、文件缺」这一类它看不见；账本按文件判定。
  两边结论不一致时**以更严格的一边为准**，包不许比审计更乐观——反了直接报错，不出一份好看的报告。
