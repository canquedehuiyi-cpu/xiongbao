# 补充复核 · 模型接入、未检查的表格、定时任务与发布条件

[返回决策页](README.md) · [本次新增观察](additional-checks.json) · [初始 11 项](findings.md)

整理报告时发现同期的[另一份交付审计](https://github.com/canquedehuiyi-cpu/xiongbao/blob/244283c9e16b4eb365756740b0b510a8da03b7dd/docs/audits/2026-12-12-pre-delivery-final-audit-and-online-verification.md)。下文按本次能直接复核的证据修订判断。前两项补充 F03、F06，后面另列 F12–F14。两份报告的运行结果不能当成独立重复实验相加，尤其是同一次 GitHub 真实模型评测。

<a id="plan"></a>
## F03 补证　Free 的默认入口不可用，隔离实例的管理员可以切换

用原来发生首次派活失败的两个独立单用户账号，分别在 v0.2.21 和 71cb4a5 上从“员工与模型”页面操作。每版结果一致。

| 步骤 | 实测 |
| --- | --- |
| 进入模型库 | “暂无平台体验模型”，接入表单的 fieldset.disabled 为 true，页首仍显示“可以派活” |
| 沿页面升级链接进入套餐页 | 管理员可见“切换”，页面说明此处不收费。用量 1/50，两份测试库唯一任务均为 failed，计量为 1 |
| 在隔离测试租户切到 Pro | 用量变为 1/1000。回到模型库点“接入”，表单可用。没有输入或提交真实凭据 |
| 切回 Free | 用量恢复 1/50，接入表单重新禁用。未改变任何生产设置 |

[Free 截图](screens/09-models-free.png) · [Pro 截图](screens/10-models-pro.png) · [模型表单](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/settings/model-library-section.tsx#L186-L210) · [管理员操作](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/quota/plans-page.tsx#L185-L220) · [套餐回退](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/quota/limits.ts#L278-L296)

**结论**　在所测源码实例上有可操作的恢复入口，不能笼统宣称所有私有化管理员都被完全锁死。仍应解决默认模型假就绪、模型不可用时新手没有清晰恢复指引、未发起有效推理已占用本月任务的问题。普通成员无切换权限，正式镜像还需在对应角色和真实凭据下完成首次有效回复。是否将配置失败计为任务也需由产品明确。

<a id="office"></a>
## F06 补证　文件本身未超限，工作表解压后超出检查范围，回执没有提示

这里涉及两个不同的阈值。文件本身超过 20 MiB 时，[文件层](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-evidence.ts#L194-L199)会记录未核验。此次用另一种正常的大工作表验证内部解析上限。

- 复用仓库[已有大工作表样本](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/file-evidence.test.ts#L568-L585)。构造的 XLSX 文件为 22,365 字节，其中行 XML 为 10,878,186 字节，已超过[单个 XML 部件 10 MiB 限额](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-integrity.ts#L8-L14)。
- 在独立副本将该用例改为异步，保留原有构造逻辑。对同一份 big 同时调用 validateStructuredFile 和 verifyWorkspaceFiles，后者的 probe 返回真实字节数、reader 返回同一个 big。观察到前者 `ok=true`，后者 `failures=[]` 且 `unverified=[]`。单独复验结果与 [GitHub 独立作业](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927839207/job/150482564555)一致。
- [解析处](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-integrity.ts#L1242-L1253)在检查预算不足时放过工作表，[文件汇总](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-evidence.ts#L229-L256)只处理失败分支，因此调用方看不到这部分没有查完。此处验证到文件证据回执，没有用这份样本做完整的用户验收。

**建议**　保留读取上限，单独报告未核验部件、原因和范围，向任务卡传递。用可正常验证、内部检查超限、外部文件超限、内容损坏四类样本验证。不要把“未能检查”直接改为“损坏”。

<a id="f12"></a>
## F12　P1　管理员能打开部门频道，定时执行却被判为频道已消失

[原 GitHub 复验](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48922013424/job/150463265436)使用 f9a2f45。在 71cb4a5 独立 PostgreSQL 17 测试库重新构造三个对照。基于[部门隔离夹具](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/org-group-channel-isolation.integration.test.ts#L85-L110)创建角色和频道，测试角色写入连接为合成管理员登记 admin。每组先通过 channelStore.get 检查本人能否打开，再建 cron 任务、插入 schedule 记录，调用 createRoutineRunner.run 后查 listRuns。模型动作使用返回固定文本的 runTurn，单独统计其调用次数。

| 频道与身份 | 本人可见 | 定时任务结果 | runTurn 次数 |
| --- | --- | --- | ---: |
| 未显式属于财务组的管理员，财务频道 | 是 | skipped，the channel is gone | 0 |
| 同一管理员，公开频道 | 是 | succeeded | 1 |
| 财务组普通成员，财务频道 | 是 | succeeded | 1 |

**原因与影响**　[执行器](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/routines/runner.ts#L190-L195)构造的所有者角色固定为 user，后续[以该身份取频道](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/routines/runner.ts#L225-L240)。结果是定时报告可能跳过，且用户看到的原因让人误以为频道已删除。本次直接调用执行器，未等待真实时钟到点。

**复验**　执行时解析实际有效角色，避免把所有计划都提升为管理员。增加管理员降权、成员移出部门、频道真实删除的对照。按当前授权决定是否继续，并区分无权访问与频道已删除。

<a id="f13"></a>
## F13　P1　standard 精简镜像启动示例缺失关键配置

查阅[镜像复验日志](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48923159301/job/150467036730)，该作业检出 de26ff7。对照到本次审计 SHA，[镜像定义](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/Dockerfile#L303-L326)、[文档示例](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/docs/deployment/image-variants.md#L57-L68)及[发布工作流](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/.github/workflows/release.yml)在这两个提交间未变化。

| 证据 | 实际结果 |
| --- | --- |
| 文档启动 / 作业另设对照启动 | AUDIT_DOCUMENTED_STARTUP_HEALTHY=false，AUDIT_CONTROL_STARTUP_HEALTHY=false |
| 未压缩层字节 | standard 3,025,744,384，full 3,766,200,832。减少约 19.7%，standard 高于 2.5 GB |
| 参数约束 | 文档示例只给一条数据库连接，未列应用[强制要求的角色写入连接](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/index.ts#L777-L785)，也未在示例明确单用户或认证与外置数据库的完整配置 |

这是特定构建与启动条件的失败。对照组同样不健康，不能归结为只补一个环境变量就能成功。上述日志也不能证明已发布的 v0.2.21 默认镜像无法启动。未在本机运行 Docker。

**复验**　从干净主机逐字运行更新后的示例，验证健康、首次登录、模型和一次文档任务。发布页提供可直接拉取的 standard 标签、匹配摘要、真实体积与功能差异。若本期只交 full，应明确排除 standard 的可用承诺。

<a id="f14"></a>
## F14　P1　部分 IM 消息接收路径等待完整对话，存在回执延迟风险

这是**代码路径判断**。没有向真实工作群发送消息，没有测量外部平台的重试次数。

- 飞书的 [HTTP 入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/feishu/routes.ts#L398-L412)与 [WebSocket 入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/feishu/ws.ts#L232-L256)等待消息处理。对应的[HTTP 接线](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/index.ts#L6740-L6744)、[长连接接线](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/index.ts#L5838-L5858)都会到达[等待对话结果的实现](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/feishu/inbound.ts#L556-L571)。
- 企业微信的 [HTTP 入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/wecom/routes.ts#L457-L466)等待[消息处理](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/wecom/inbound.ts#L128-L139)，后者通过[公共引擎](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/delivery/chat-app/engine.ts#L484-L503)等待对话结果。

**复验**　在授权测试租户中分别模拟快速、慢速和失败响应，记录接收、持久化、协议确认、完成汇报四个时刻。慢任务也应在约定的时间内确认收件。重复投递不应多开任务或重复消耗配额。若拆开接收与执行，先确保收件可恢复，再异步处理并可查询失败原因。

## 其他版本边界

[另一次 8 GiB 类型检查](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48910480103/job/150424247436)在 75255c8 成功，峰值 6,623,162,368 字节。它可以支持该历史提交的结论。另有[第二份文件读取提醒缺失的失败](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927839207/job/150482564786)，运行于 [#104](https://github.com/canquedehuiyi-cpu/xiongbao/pull/104) 的试合并提交 b717897，未将它计入本次主干新增缺陷。
