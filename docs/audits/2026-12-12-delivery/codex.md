# 与 Codex 对标，先看用户拿到什么

[返回决策页](README.md) · [逐题数据](benchmark.json) · [产品路线图](roadmap.md)

**判断**　熊宝的团队派活、确认、查收与工作流有可操作的实现。在本次同模型样本中，它能完成跨模块重构、退款对账、调研与简报。最值得优先投入的是减少大任务等待、让验收证据可信，以及完善从修改到审阅、回滚和交接的一整条开发流程。现有证据不足以对外宣称“全面对齐 Codex”。

<a id="bench"></a>
## 1　相同底层模型的一轮实测

使用仓库现有的 [Actions 48931356296](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48931356296)，运行于北京时间 2026-12-12 12:33，提交 [71cb4a5](https://github.com/canquedehuiyi-cpu/xiongbao/commit/71cb4a55af5d713a2f14568bd5f81501dc5be706)。下载熊宝单聊、Codex、对比表三个归档，按两端 JSON 的 records 逐题核算。两端均标记 `mock=false`。本审计没有额外发起付费运行。

- 熊宝单聊使用 DeepSeek `deepseek-v4-flash`，通过兼容入口与服务端电脑工具执行，客户端用 HTTP 读事件流。该组没有跑看板路径，没有计入打开网页、上传文件或点击验收的时间。
- Codex CLI 0.166.0 使用同一个模型，评测配置为 `codex exec`、`danger-full-access`。该配置只描述既有对照环境，不建议照搬给普通用户。此轮只衡量各自代理执行方式、工具链和评测环境的合并效果，不能替代对 OpenAI 默认模型、客户端和云服务的测量。
- 每题每侧 1 次，任务集为 1 条基础调研和 4 条加难题。没有超时，双方“继续”追问次数均为 0。两侧工具和计数口径不同，熊宝的模型调用次数不能直接除以 Codex 的动作数。

| 任务 | 熊宝 / Codex 原始判分 | 熊宝 / Codex 用时，秒 | 用时倍数 | 熊宝 / Codex 总 Token | 用量倍数 |
| --- | --- | ---: | ---: | ---: | ---: |
| 调研 | 通过 / 通过 | 272.896 / 102.948 | 2.65× | 2,004,961 / 488,137 | 4.11× |
| 20+ 文件 TypeScript 重构 | 通过 / 通过 | 358.790 / 36.809 | 9.75× | 1,237,071 / 130,903 | 9.45× |
| 订单与退款对账 | 通过 / 通过 | 45.445 / 28.321 | 1.60× | 174,448 / 100,312 | 1.74× |
| 多源网页报价调研 | 未过¹ / 通过 | 57.106 / 20.572 | 2.78× | 258,221 / 92,380 | 2.80× |
| 公开简报与干扰指令 | 通过 / 通过 | 17.880 / 12.491 | 1.43× | 65,269 / 54,754 | 1.19× |
| **合计** | **4/5 与 5/5** | **752.117 / 201.141** | **3.74×** | **3,739,970 / 866,486** | **4.32×** |

倍数均为熊宝数值除以 Codex 数值，合计按各题求和后相除。总时长是逐题墙钟之和。输入含缓存命中，输出按端侧上报。两侧输入分别为 3,644,101 和 823,002，输出 95,869 和 43,484。输入缓存命中分别为 3,208,448 和 753,920，折算约 88.0% 与 91.6%。缓存已有不同计价的可能，**4.32 倍 Token 不能直接解读成 4.32 倍账单**。

### ¹ 为什么保留 4/5，同时认定存在误判

原始模型产物中，OldVault 的 `report.json` 标记 410。Markdown 表格的主状态也是 410，并补充报价接口返回 404。原评分中，翻页记录、JSON、四个有效报价和两个失效链接都通过，只有 Markdown 的对应说明被判错。

本次启动同提交[测试站点](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/employee-eval/hard-v2-site.ts#L197-L211)，实测产品页 `/vendor/oldvault` 返回 410，[下线分支](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/employee-eval/hard-v2-site.ts#L263-L271)与之吻合。`/api/pricing?slug=oldvault` 返回 404。[评分器](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/employee-eval/check-hard-v2.ts#L771-L795)把同一段里的其他失效码视为主状态冲突。

| 在原产物副本上只改对应文字 | Markdown 子项 |
| --- | --- |
| 保留页面 410 和接口 404 的原文 | 失败 |
| 只删除正确的接口 404 补充说明 | 通过 |
| 删除接口说明并把页面 410 写错为 404 | 失败 |

[复核脚本](check-grader.mjs) · [本地实际输出](grader.json)。这次只检查 Markdown 子项，没有伪造归档中未带出的隐藏请求日志，也没有改写官方分数。本题的扣分原因不能证明熊宝给错了页面状态。应修订评分器后对两端同批产物重新评分。

### 性能该先查哪里

| 熊宝样本 | 模型时间 | 工具时间 | 模型调用 / 工具调用 | 下一步可验证的改进 |
| --- | ---: | ---: | ---: | --- |
| 调研 | 190.182 秒 | 79.115 秒 | 69 / 95 | 检查 51 次命令和 12 次读文件中有多少重复读取。追踪缓存失效点、引用数量、来源覆盖与末轮输入 |
| 重构 | 185.464 秒 | 171.204 秒 | 53 / 85 | 对 50 次命令按扫描、构建、测试分组，验证合并检索与增量测试能否保留完整回归质量 |
| 退款对账 | 44.158 秒 | 0.676 秒 | 13 / 15 | 查看两次 deliver_task 的回执，减少返工的同时保留数据校验 |

上述计时来自熊宝的 wallSplit，未取得同口径的 Codex 内部分解。重构的工具时间占该题约 47.7%。已有数据不足以将慢全部归因到模型、网络或反复读取。单次调研缓存命中约 85.5%，超过 150 万 Token 的次数已至少为 1。[路线图 T-07](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/docs/plans/2026-12-11-90-day-roadmap-and-task-plan.md#L172-L185)规定三次测量，当前不能据一次结果报告中位数或离散比已达标。

### 历史波动单列

以下旧数据来自 [b1023f2](https://github.com/canquedehuiyi-cpu/xiongbao/commit/b1023f26b6ba9b30a21a4d4116c99aef1142f8c6)，早于 [#70](https://github.com/canquedehuiyi-cpu/xiongbao/pull/70)，均只列 research。版本和条件不同，不与本次五题混算。

| 旧运行 | 熊宝 / Codex Token | 熊宝 / Codex 秒 |
| --- | ---: | ---: |
| [48709002947](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48709002947) | 1,990,435 / 635,626 | 214 / 89 |
| [48710006184](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48710006184) | 3,293,824 / 1,709,235 | 372 / 183 |
| [48711287171](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48711287171) | 498,141 / 617,395 | 64 / 61 |

熊宝三个旧样本最大值约为最小值的 6.61 倍，其中一轮耗用少于对照。这是极值比。仅靠一轮新值不能评价改动收益。此前[三方报告](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/docs/acceptance/2026-12-three-way-eval.md)的简单集分母也不一致，不能把两端各自全过当成所有产品能力对等。

## 2　产品体验对照

截至 2026-12-12 查阅 OpenAI 官方功能说明。左列为可查的参照，右列区分熊宝实际操作、代码证据和仍需补测的完整流程。文档可用性受客户端、套餐和管理员策略影响。本次未逐项登录 Codex 桌面端做配对实验。

| 用户要完成的工作 | Codex 官方参照 | 熊宝当前证据与差距 | 交付验收动作 |
| --- | --- | --- | --- |
| 进入项目就遵守团队约定 | [CLI 与项目操作](https://developers.openai.com/codex/cli/features/) | [项目上下文](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/projects/context.ts#L58-L80)支持根目录 AGENTS.md 与 CLAUDE.md 回退。未实测多层目录作用域 | 设相冲突的目录约定，检验读取范围、来源提示与切换项目后的隔离 |
| 直接修改多文件、执行测试 | [客户端能力](https://developers.openai.com/codex/app/features) | 真模型重构样本通过。耗时约 9.75 倍，F01 说明交付证据还需加强 | 从已知失败开始，保留补丁、失败记录、通过记录和干净环境复跑 |
| 多任务并行修改同仓库 | [Git 工作树与交接](https://developers.openai.com/codex/app/worktrees) | 有员工和工作区隔离机制。本次未核实自动建独立工作树、本地接手、冲突处理的完整产品入口 | 同仓双任务改同文件，保留用户未提交修改，逐个对比、合并和回退 |
| 审阅改动、评论并跟进检查 | [代码审阅](https://developers.openai.com/codex/app/review) | 看板、查收、正式验收和文件预览可用。尚无本次逐行审阅、评论转修复、PR 检查联动的证据 | 以真实测试 PR 从行评论返工到第二次检查通过，留存差异与责任人 |
| 离开电脑后让任务继续 | [云端任务与结果审阅](https://developers.openai.com/codex/cloud/) | G8 的断线续跑、回放、重启中断处理通过。外部员工排队路径仍有 F02 | 用正式设备断网重连，验证中断说明、重复提交和最终状态 |
| 明确哪些操作需要同意 | [审批、沙箱与网络控制](https://developers.openai.com/codex/agent-approvals-security/) | 双标签批准、拒绝落盘验证通过，F04 揭示续跑和业务计量差异。未完成全部环境隔离验证 | 让用户在操作前看到目标、范围、有效期，操作后能追溯实际结果 |
| 把固定流程排到以后执行 | [自动化与执行环境](https://developers.openai.com/codex/app/automations) | [定时配置](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/automations/automation-form.tsx)和 WakerFlow 均有实现。真模型工作流正常结束与中止已覆盖 | 加测跨时区、电脑离线、到点冲突、失败重试、结果通知与取消 |
| 分派子任务并汇总 | [子代理](https://developers.openai.com/codex/subagents) | [调度代码](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/agents/subagent.ts)和团队雇用均有证据。此轮双方均未使用子代理 | 在明确授权拆分的多源调研中，比较串行与并行的时延、费用、引用重复和失败回收 |
| 复用技能、连接业务系统 | [技能](https://developers.openai.com/codex/skills/)与 [MCP](https://developers.openai.com/codex/mcp/) | [MCP 接入](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/plugins/mcp.ts)、技能目录和授权逻辑存在。F08 与外部系统真账号覆盖仍待补齐 | 安装一个技能，连接测试账户，撤销后操作失败且提示重新授权 |
| 非开发者用团队流程交办 | [客户端任务与自动化](https://developers.openai.com/codex/app/features) | 熊宝的雇用草稿、人员确认、组队、查收和多步骤流程形成独立办公价值。G6 使用预置套餐与测试人员 | 从普通新账号出发，邀请另一位测试用户、分工、返工、换人和归档，验证相互可见性 |

## 3　下一轮如何公平验收

1. 固定同一发布 SHA、工具权限、CPU、网络、搜索后端、模型版本、缓存策略与输入。逐题同时保留输入、最终文件和机器判分，提前写清人工复核规则。
2. 分开测“同底模执行效率”和“用户默认端到端体验”。后者从新账号开始，包含上传、等待、审批、查收、改稿、下载和找回旧版。Codex 侧也应使用面向用户的正常配置。
3. 按既定计划先做 research、docs、pptx 各三轮，交替两端顺序。另补真实多轮对账。当前[退款题](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/employee-eval/gen-hard-v2.ts#L620-L650)把原数据和追改数据放在同一任务中，无法替代“先查收，再改一个订单，原文件仍可下载”的用户流程。
4. 同时报告首轮可用数、错误归类、用户干预次数、总时长、模型与工具耗时、输入输出、缓存和按实际价格计算的费用。小样本列出每轮和中位数，增加样本后再谈尾部时延。正式验收必须检查真实产物，脚本通过只代表脚本覆盖的条件。
