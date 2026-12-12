# 完整度核对 · 18 项计划与验收证据

[返回决策页](README.md) · [原始 90 天计划](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/docs/plans/2026-12-11-90-day-roadmap-and-task-plan.md) · [分文件测试摘录](selected-tests.json)

**交付边界**　这是一份按仓库已经写明的完成标准逐条对照的清单。后续阶段项目按其原定阶段评估，没有要求所有未来功能在 v0.2.22 同时交付。每项分别看实现、可复现结果和真实客户条件。PR 已合并可以证明代码进入该基线，不能单独证明客户拿到的镜像具备同样行为。

| 阶段 | 本次判断 | 决定性证据 |
| --- | --- | --- |
| M1 · v0.2.22 候选 | **尚未满足** | 当前仓库设备端发布缺口、技能清单仍有 blocked、结构化交付和审批后状态存在缺陷，完整 CI 未过 |
| M2 · v0.2.23 效率 | **已有实测，目标未证成** | 5 题均有工具耗时。长调研一轮已达 200 万 Token。缺同提交重复对照及真实费用边界验证 |
| M3 · v0.2.24 团队 | **有实现，部分指标通过** | IM、模型代理有自动测试。入口包缩小，冷访问 JS 总量未降。缺真实外部租户和正式设备证据 |
| M4 · v0.3.0 企业 | **暂不能据此签收企业能力** | 多副本、许可与部门逻辑存在测试。双副本演练、跨部门真实权限和再分发审查未完成核验，单文件上限仍超目标 |

[补充验证](cross-check.md)记录了 T-03 大表检查状态、T-11 与 T-12 的回执时机、T-17 管理员定时任务故障以及 T-18 独立镜像实测。

## 一　按任务核对

表内测试数来自此次前端六分片和服务端第二轮六分片中按文件名识别的子集。它们已计入[总表](test-ledger.json)，不再相加。某类用例全过只说明这些场景通过。

| 项目与已合入工作 | 已看见的证据 | 对照既定标准还缺什么 |
| --- | --- | --- |
| T-01 审计和命令审批 · [#74](https://github.com/canquedehuiyi-cpu/xiongbao/pull/74) [#75](https://github.com/canquedehuiyi-cpu/xiongbao/pull/75) | 两项均在主干。实际文件写入在双标签审批中只有一次允许记录 | 复验具体命令是否在批准前可读、敏感部分是否处理妥当、并发点击时实际进程是否只执行一次。写文件不能替代命令用例 |
| T-02 新仓设备包 | 旧包真实下载且摘要一致，Windows 显示未签名 | 新仓发布 .exe、.deb、SHA256SUMS，记录兼容服务端版本、干净安装、配对、项目说明与本机员工首次执行。见 [F07](findings.md#f07) |
| T-03 结构化产物 · [#80](https://github.com/canquedehuiyi-cpu/xiongbao/pull/80) [#85](https://github.com/canquedehuiyi-cpu/xiongbao/pull/85) [#98](https://github.com/canquedehuiyi-cpu/xiongbao/pull/98) [#103](https://github.com/canquedehuiyi-cpu/xiongbao/pull/103) | 格式用例 16、核算 22、文件证据 31 项通过。主动构造坏包、错金额、退款旧表均有拦截或差异提示 | [F01](findings.md#f01) 和 [F06](findings.md#f06) 暴露漏判。五笔订单需在真模型上首次生成、追改、保留原件并从两版文件独立计算 |
| T-04 查收体验 · [#73](https://github.com/canquedehuiyi-cpu/xiongbao/pull/73) [#82](https://github.com/canquedehuiyi-cpu/xiongbao/pull/82) [#84](https://github.com/canquedehuiyi-cpu/xiongbao/pull/84) | 真实下载两次、预览一次在审计表分开记录。文件访问相关两文件 62 项通过 | [F04](findings.md#f04) [F05](findings.md#f05) 未解决。需双入口完成跟进任务验收与退回，线上验证状态一致 |
| T-05 默认技能 · [#87](https://github.com/canquedehuiyi-cpu/xiongbao/pull/87) | 入口规则与测例已存在。台账 62 full、11 degraded、36 blocked | 未满足 0 blocked、≥95% full。需复核默认包及真实交付样例，见下表 |
| T-06 工具耗时 · [#83](https://github.com/canquedehuiyi-cpu/xiongbao/pull/83) | 本次单聊 5/5 题可拆出模型、工具和其余时间，单位毫秒。[原始字段](benchmark.json)完整 | **本次单聊观测通过**。该轮没有跑看板路径，不能据此保证所有通道和历史报表均有数据 |
| T-07 缓存与长任务 · [#83](https://github.com/canquedehuiyi-cpu/xiongbao/pull/83) [#86](https://github.com/canquedehuiyi-cpu/xiongbao/pull/86) | [执行数据](codex.md#bench)可复核。新样本调研缓存命中 85.5%、2,004,961 Token | 单轮超过 150 万。缺同提交三轮的命中率中位数 ≥92%、极值比 ≤2.2 及 docs、pptx 重复数据 |
| T-08 费用预算 · [#89](https://github.com/canquedehuiyi-cpu/xiongbao/pull/89) [#90](https://github.com/canquedehuiyi-cpu/xiongbao/pull/90) | 限额规则、集成和面板共 22 项通过。[预算面板](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/quota/token-budget-section.tsx)可追代码 | 验证真实供应商、双路径、并发占用、缺费率与延迟上报。须区分计量值、估算费用和结算值 |
| T-09 子代理编排 · [#91](https://github.com/canquedehuiyi-cpu/xiongbao/pull/91) | 子代理相关 8 个文件 56 项通过。实际对照中双方均未使用 | 当前样本并非专门触发集。需在适用题上验证计划要求的 ≥80% 触发率，比较开关前后时间和用量中位数 |
| T-10 难题评测 · [#92](https://github.com/canquedehuiyi-cpu/xiongbao/pull/92) | 双边同提交五题已有归档，覆盖重构、退款、网页、干扰指令 | [评分复核](grader.json)暴露误判。基线的 docs/acceptance 仍缺按计划落档的新版完整对照。此审计附了精简记录 |
| T-11 飞书 · [#94](https://github.com/canquedehuiyi-cpu/xiongbao/pull/94) [#95](https://github.com/canquedehuiyi-cpu/xiongbao/pull/95) | 频道、存储和绑定界面 3 个文件 17 项通过 | 使用测试租户验证群内派活、单次批准、交付卡、点击验收，网页同步，包含重复回调 |
| T-12 企微和钉钉 · [#96](https://github.com/canquedehuiyi-cpu/xiongbao/pull/96) [#97](https://github.com/canquedehuiyi-cpu/xiongbao/pull/97) | 两平台共享的通道和绑定文件**合计** 14 项通过 | 分别实测各自客户环境的消息卡、重复回调、免打扰与撤销绑定，不能把共用测试算作两次实机验收 |
| T-13 模型协议 · [#93](https://github.com/canquedehuiyi-cpu/xiongbao/pull/93) | [协议转换](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/agents/model-proxy/translate.ts)相关文件 13 项通过，另有模型代理相关 51 项通过 | 在配对设备由 Chat Completions 后端实际驱动编码员工完成多步读、改、测试，核对流式工具回执与计量。当前 CLI 对照走法不同 |
| T-14 前端与工具链 · [#79](https://github.com/canquedehuiyi-cpu/xiongbao/pull/79) [#88](https://github.com/canquedehuiyi-cpu/xiongbao/pull/88) | lint、类型检查与构建完成。相对发布版入口 gzip 减少 56.1% | [首页实际总量](first-load.json)增加 3.22%。这里对照 v0.2.21，计划另指定 f750c10。还需复验指定基线、Shiki 资源重复与 8 GB 机器峰值 |
| T-15 多副本 · [#99](https://github.com/canquedehuiyi-cpu/xiongbao/pull/99) | 副本相关 3 个文件 9 项通过 | 验证真实双副本、跨副本停止、滚动升级与节点故障，追踪每个任务的唯一结果和未完成队列 |
| T-16 架构拆分 · [#100](https://github.com/canquedehuiyi-cpu/xiongbao/pull/100) | 已有模块拆分。[server/src/index.ts](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/index.ts) 仍有 7,535 行，按 wc -l 计 | 距单文件 ≤2,000 行尚有差距。缺同机类型检查峰值下降 ≥30% 和遗留目录去留证据 |
| T-17 组织和许可 · [#101](https://github.com/canquedehuiyi-cpu/xiongbao/pull/101) | 许可与角色相关 6 项、部门相关 13 项通过。生成了第三方声明 | [管理员定时报告被跳过](cross-check.md#f12)。补两部门账号的授权、调岗、离职、资源可见性与审计结果。再分发许可应由责任人按交付清单复核，本次没有作法律结论 |
| T-18 镜像和搜索 · [#102](https://github.com/canquedehuiyi-cpu/xiongbao/pull/102) | [独立作业](cross-check.md#f13)中 standard 未压缩层约 3.03 GB，文档示例未通过健康检查 | 对候选镜像实测未压缩体积小于 2.5 GB 或双版本对照，空白配置填一项搜索凭据后 1 分钟内完成真实检索。镜像清单大小不代表解压体积 |

<a id="first"></a>
## 二　五个首用场景的验收单

计划要求每个场景连续三次真模型首轮可用。以下是建议的判定样本，未执行的格子保持未验，不能以相近题目代替。各轮使用独立会话，保存用户输入、事件、原件、人工复算及是否需要催促。

| 用户首次交办 | 本次已有的相邻证据 | 每轮判定依据 |
| --- | --- | --- |
| 竞品或行业调研 | 已有一次真实调研通过。另有网页题的评分争议 | 用预先记录的时间点核价格、失效链接和引用，抽查每条关键结论能回到对应来源 |
| Excel / CSV 订单核对 | 真实评测通过一批退款题。五笔样本在合成函数与真实文件通路分别测过 | 独立算出首版 3 笔 210.00，再改 A102 得 2 笔 200.50。两版可取回，核类型、列、精度、总计和异常说明 |
| 会议纪要与周报 | 流程编排通过，缺相应三轮真实纪要 | 给含改期、否决与未定项的记录，逐项核对负责人、时限、决议和待确认，不能把提议写成决定 |
| 合同文档风险提示 | 未取得本轮真实样本 | 用已标注的合成合同逐项检查段落引用、金额、期限和遗漏，区分原文、疑点与需专业人员判断的事项 |
| 定位代码缺陷并补测试 | 真模型跨模块重构题通过，必需证据逻辑存在 F01 | 预置可重复失败，保存修改前失败、最小修复、修改后通过、未改动用户其他文件和可审阅差异 |

## 三　签收记录最小字段

每个场景保留版本 SHA、镜像与设备包摘要、模型和接入方式、角色、运行时间、原始指令、首次可用结果、用户额外干预、交付文件摘要、审批及配额变化、失败原因、复验链接和签收人。含客户数据的文件应放在授权位置，公开报告只保留合成样本与必要的去标识记录。
