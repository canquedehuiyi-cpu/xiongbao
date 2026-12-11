# 熊宝数字员工线上审计升级与修复实施方案

## Claude Code 交接

- **目标**　让用户从派活到查收能拿到正确的文件，能看清审批的内容，能区分手动任务与自动任务，失败后能从原入口恢复。
- **基线**　2026 年 12 月 11 日的线上验收实例为 `0.2.21`，最新正式发布标签为 `v0.2.21`，发布提交为 `7545524`。方案核对的 `main` 为 `f911f68`。实际实施前对照最新 `main` 和发布候选镜像，已经合入并满足验收条件的项目直接记入回归。
- **执行环境**　按本轮用户要求，复现、测试、回归和升级演练全程在 GitHub Actions、在线预发布实例或明确授权的远端测试设备运行。生产复核使用合成数据与测试身份。交付记录要能追溯到提交、镜像 digest、工作流作业和验收项。
- **实施顺序**　先把 HTTPS 和发布候选回归跑通，再拆分交付、自动任务、连接与审批的修复 PR。文档、首轮指引和需要依赖真实设备的验收可按各自条件并行准备。

[正式发布](https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/v0.2.21) · [源码基线](https://github.com/canquedehuiyi-cpu/xiongbao/commit/f911f685fc66155dea991f8eb2c7dfd301bf36e0) · [相对正式版的差异](https://github.com/canquedehuiyi-cpu/xiongbao/compare/v0.2.21...f911f685fc66155dea991f8eb2c7dfd301bf36e0) · [变更日志](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/CHANGELOG.md)

## 优先级

| 优先级 | 工作 | 当前依据 | 完成条件 |
| --- | --- | --- | --- |
| P0 | 正式入口启用 HTTPS | 审计访问的实例在 HTTP 上展示登录表单 | 正式域名登录、文件预览、SSE 与设备 WSS 都从受信任的 HTTPS 入口工作 |
| P1 | 结构化汇总与交付校验 | 广东初稿显示 130.50，修正后才得到 130.00 元 | 系统从固定输入独立核算，错误文件不能进入正式交付 |
| P1 | 自动任务与手动对话分离 | 12:17 的定时结果进入调研会话，调研首轮未交付 | 手动轮次与 firing 各有归属，刷新、并发及恢复后各自产出 |
| P1 | 连接失败可恢复 | 目录显示未连接，对话只显示失败 | 会话与连接页给出一致原因和正确操作入口 |
| P1 | 命令审批可读且只执行一次 | 申请中仅见工作区摘要，拒绝后才看见命令 | 当前审批者可在决策前看到执行内容和影响，重复决策无重复执行 |
| P1 | 已合入权限与审计修复的放行检查 | `main` 有团队 Bot 发布、筛选导出和运行记录改进 | 发布候选在测试租户通过所列线上回归 |
| P2 | 对话和看板验收一致，审计区分预览下载 | 对话按钮反馈不明显，预览产生「下载文件」记录 | 双入口状态一致，审计动作含义清楚 |
| P2 | 任务表单、安装说明与调研收尾 | 自动任务名称截断提示不清，README 默认版本过旧，调研首轮需追问 | 新用户能按说明装到当前稳定版，长任务有结果或明确恢复动作 |

## 一、正式访问入口与发版基线

- [ ] 由部署方在在线预发布实例准备正式配置。按文档设置同一 HTTPS origin 的 `XIONGBAO_PUBLIC_URL`、`BETTER_AUTH_URL` 与 `TRUSTED_ORIGINS`，对外部署用 `XIONGBAO_SINGLE_USER=false`。通过受信任的反向代理提供 HTTPS，让 HTTP 跳转到正式域名。应用端口按部署拓扑限制在反代或内部网络。镜像、登录、数据库角色或密钥等配置由部署侧按现有管理方式提供。
- [ ] 在代码侧确认登录回调、会话 Cookie、文件访问、SSE 与设备 WebSocket 使用配置的正规入口。检查自托管内容源预览有无混合内容问题，按部署手册使用具备 TLS 的内容来源或域名模式。若发现应用层生成错误链接，仅修该入口及来源校验。
- [ ] 用匿名访客和测试账号完成访问、登录、刷新、退出、私有文件预览及退出后权限复核。若候选版开放注册或邀请，补测从注册或接受邀请到首次派活。用配对的远端测试设备检查 WSS 建链和重连。保留域名和证书的核对结果、会话安全属性与具体浏览器回执。交付给外部用户前，此项必须通过。
- [ ] 以 v0.2.21 的发布记录及 `container-images.json` digest 复核实际部署和升级起点。对照 `upgrade-rehearsal.yml` 的输入，指定真实升级起始标签。演练后核对旧的会话、文件、授权、待审批和定时任务是否还能访问或恢复。

[部署手册](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/docs/deployment-xiongbao.md) · [升级演练](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/.github/workflows/upgrade-rehearsal.yml) · [干净部署检查](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/.github/workflows/clean-deploy.yml)

## 二、CSV 等结构化产物的首次准确率

**观察。** 一次订单汇总中，广东两笔 120.50 元与 9.50 元，初次可预览文件写成 130.50 元。通过两次文件写入审批和一次命令拒绝后，正式产物修正到 130.00 元。样本能证明用户看到了错误初稿，暂未证实通用文件预览或数据库计算有同类缺陷。

- [ ] 在现有员工评测里固定订单数据、合成计费状态、明确筛选条件与 CSV 输出要求。增加一个故意填错 0.50 元的草稿，独立验证它能被拦截。保留原始线上用例，分别断言员工计算正确、文件真实写出、前端预览可核对。
- [ ] 先做可判定的金额汇总。解析行、筛选和汇总用确定性逻辑，金额使用十进制或最小货币单位计算。按实际输入核对每组笔数、金额、总计和排序，按行报告解析失败、缺字段和不合规金额。需要人工决定的输入有明确错误提示。
- [ ] 在 `accept_task` / `deliver_task` 和现有证据门内接入这类校验，复用工作区文件读取和产物授权。校验绑定源数据、口径及输出文件版本。文件被重写后重新完成校验。正式交付卡只把通过校验的版本呈现为可验收产物，账目草稿有可见的草稿状态。给员工返回具体差异，允许纠正后用同一任务重新提交。
- [ ] 保留现有的普通文件、纯文字和只读任务语义。校验工具在员工已有访问范围内读取合成输入，写产物走当前审批策略。用测试覆盖 UTF-8、引号、空值、小数金额、退款、重复行，以及输出文件重复提交和人工退回后重交。
- [ ] 云端验收确认原题首份可验收文件为广东 2 笔 130.00 元、江苏 1 笔 80.00 元，总计 3 笔 210.00 元。故意错值时提供差异并阻止进入已提交。随后只在对话把 A102 改为退款，正确给出 2 笔 200.50 元，原已验收产物仍可复核。

[交付工具](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/tasks/delivery-tools.ts) · [证据门](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/tasks/evidence-gate.ts) · [单卡交付集成测试](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/tests/delivery-one-card.integration.test.ts)

## 三、自动任务归属和调研连续性

**观察。** 同一测试员工处理 GitHub Releases 调研时，定时任务的结果进入了调研对话，调研首轮没有交付。源码中 Waker 自动任务通过 `channels.direct(actor, agentId)` 取得对话。先用运行事件确认自动消息、终止状态与手动轮次之间的因果关系。

- [ ] 以同一员工、同一用户复现两个运行。手动调研进行中触发自动任务，各自记录 `firing.id`、任务卡标识、会话、运行和触发类型。分别核对请求、工具调用、结果和终止事件。
- [ ] 从自动任务创建入口明确结果去向。工作台创建的后台任务使用该自动任务拥有的上下文与结果入口。用户从会话创建并明确选择回该会话时，按会话顺序投递单独可识别的结果卡。自动任务结果经看板或独立运行详情可达，手动轮次不消耗它的内容或状态。
- [ ] 复用 `beginFiring` / `startFiring` 和现有运行记录、任务投影、配额和停用逻辑。排队、重复投递、刷新或重启后，单个 firing 最多生成一张任务卡和一份交付。已有自动任务保留有效配置，自己的运行历史有可读的入口。停止、人工审批和恢复都在各自运行生效。
- [ ] 在线用例覆盖手动运行中触发、定时单次到上限、重复事件、授权撤销、掉线与恢复。判断两条任务是否各自正确收尾。WakerFlow 复用已有条件、确认和版本能力，真实模型作业与带审批的在线流程各保留一份验收证据。
- [ ] 补一条公开 GitHub Releases 调研回归。输出正式版本、真实发布直链、两项公开变更和未能确认的字段。记录抓空、登录墙、渲染失败、被审批打断和重试结果。当前源码已经调整网页渲染等待，后续优化以在线运行轨迹为依据。优先复用已有的阶段检查点、重试和长任务收口。

[自动任务执行](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/automations/waker-executor.ts) · [触发运行存储](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/automations/store.ts) · [执行器测试](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/tests/automation-waker-executor.test.ts) · [网页渲染变更](https://github.com/canquedehuiyi-cpu/xiongbao/pull/70) · [在线模型评测](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/.github/workflows/model-e2e.yml)

## 四、连接异常恢复与命令审批

- [ ] **连接状态。** 把「未连接」「授权已过期或被撤销」「员工未获授权」「团队连接等待管理员」「供应方临时错误」映射到已有应用状态。以产品服务端可核实的状态为准，使对话、连接页和任务卡一致。未连接给账户所有者「连接」，明确过期复用 v0.2.21 的「重新连接」，申请授权走已有的管理员卡片。供应方临时失败给重试信息，保留有效连接及原任务入口。按现有范围保护个人和团队凭据。
- [ ] **失败回执。** 工具没有被调用或执行失败时，对话有可读原因、恢复入口及可重新执行的作用范围。线上复测用受控的失败响应覆盖缺绑定、过期、临时错误及恢复。同一个测试账号完成一次专用真实 OAuth 连接、读取合成对象、断开和重新连接。真实凭据由账号持有人在正式授权界面操作，其结果与模拟供应方测试分别记录。
- [ ] **命令审批。** 从已有审批对象和目标解析出动作类型、经过脱敏的命令、工作目录、作用对象、预期读写及可选决策。审批卡在执行前能展开这些信息。对话内审批、待审批和详情页复用同一个请求及状态。按现有策略保留执行绑定和范围校验，界面不回填可直接改写已审批输入的参数。
- [ ] **只执行一次。** 线上验证「允许一次」、拒绝、重复点击、两个浏览器标签竞争和刷新恢复。明确拒绝时保持零次执行，允许一次最多执行一次，审计、员工回执和任务面板一致。保留不同权限角色能看见的内容，审计记录和 Web 日志保持对凭据及敏感参数的脱敏。

[应用访问工具](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/plugins/app-access-tool.ts) · [连接器调用](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/plugins/tools.ts) · [连接状态](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/app/src/lib/connections/app-status.ts) · [对话审批](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/app/src/components/approvals/inline-approval.tsx) · [过期授权处理的发布说明](https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/v0.2.21)

## 五、查收、首轮体验与部署文档

- [ ] **验收按钮。** 对话卡和任务看板走同一任务动作与后端状态。点击后显示处理中、成功或明确失败。按任务 ID 和交付版本判定，保留已存在的验收、退回和幂等语义。在线用例从两个入口分别验收、退回、重交，刷新后状态一致。
- [ ] **文件审计。** 先跟踪预览入口会调用哪条文件路由，再用原有产物访问权限区分预览请求、下载响应与对外分享。历史审计保留原始含义。复测只读预览、主动下载、取消、无权限请求与合法分享，核查行为与审计名称一致。
- [ ] **任务表单。** 检查自主工作表单将「要做的事」同时用作任务名称的路径。分离短名称和执行指令，或者在现有表单明确两者的录入方式及限制，保存失败时保留文本及时区。检查一次性时间、夏令时或部署时区、任务重复提交与运行历史链接。
- [ ] **README 与交付说明。** 把固定旧版本的默认安装标签更新为已发布的稳定版，并保持文档所标服务端、镜像 digest、设备版本和兼容范围一致。候选版提前验收时用明确的候选标签或 digest，公开安装说明在正式发布后同步。以干净部署工作流验证新用户从 README 能拉取并启动文档所述镜像。

[交付动作](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/app/src/skins/xiongbao/delivery-actions.tsx) · [聊天交付卡](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/app/src/skins/xiongbao/delivery-chat.tsx) · [产物权限](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/src/computer/artifact-access.ts) · [README](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/README.md) · [自动任务页面](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/app/src/components/automations/automations-section.tsx)

## 六、发布候选回归

对目标候选镜像复验基线 `Unreleased` 的改动，并补齐租户、真实设备和移动端的上线验收。已修复的路径出现回归时再定位代码。

| 场景 | 在线验收 |
| --- | --- |
| 团队 Bot 发布和权限 | 选定范围时按回车不发布。明确提交后，仅所选用户或组能用，发布、范围变更和取消发布各有正确审计。 |
| 多租户作用域 | 用两个测试账号、团队管理者及普通成员操作。员工、会话、附件、任务、审批和工具授权按现有租户和角色边界隔离。 |
| 审计筛选导出 | 使用可识别的合成记录。按员工、状态、搜索词筛选后，导出行集合与界面显示一致，导出动作有审计。 |
| 新对话与历史附件 | 单聊首条消息带附件，失败可重试。历史内容压缩后同一对话能按引用读回文本。群组首条附件限制应有清楚提示。 |
| 自动任务逐次记录 | 一次性、周期和授权事件的运行记录关联正确。时间、成功、失败或跳过原因和看板链接一致。停用后仍可查历史。 |
| WakerFlow | 文本创建条件与确认节点。两条条件分支、确认暂停、继续、失败重试和版本升级在线可核对。 |
| 员工和设备状态 | 员工真实运行、等待审批、空闲和卡片状态一致。远端设备分别验证配对、接管、交还、明确失败、未知结果和只读断连后的恢复。 |
| 移动端访问 | 用线上测试会话验证手机尺寸下的登录、发消息、审批及产物预览。涉及原生客户端时，保留远端真机或云真机的验收证据。 |
| 技能和记忆 | 员工可按名称读持有的技能及其附件。本轮限定的指令不进入长期偏好。只读任务能交文字，退回重交能带回原有验收项。 |

[变更日志](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/CHANGELOG.md) · [在线 CI](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/.github/workflows/ci.yml) · [自动任务运行历史集成测试](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/tests/automation-run-history.integration.test.ts) · [租户隔离集成测试](https://github.com/canquedehuiyi-cpu/xiongbao/blob/f911f685fc66155dea991f8eb2c7dfd301bf36e0/xiongbao/server/tests/team-tenant-rls.integration.test.ts)

## 可复跑的订单样本

| 订单号 | 地区 | 金额 | 状态 |
| --- | --- | ---: | --- |
| A100 | 广东 | 120.50 | 已完成 |
| A101 | 江苏 | 80.00 | 已完成 |
| A102 | 广东 | 9.50 | 已完成 |
| A103 | 江苏 | 30.00 | 已退款 |
| A104 | 浙江 | 45.00 | 待支付 |

请员工只统计「已完成」订单，按地区输出笔数和金额，金额降序并保留两位小数，生成 `audit-orders-summary.csv`，同时报告总笔数和总金额。验收逐行读取实际文件。再把 A102 改为退款，仅在对话内报告新汇总，证据里保留原文件版本。

这道题的对标目标是首次文件正确和用户可直接验收。WorkBuddy 云端首轮得到正确文件，Codex 网页补测核对了原文件和追改，Grok Bot 同题缺少可用权限。用于调研效率比较的 GitHub Actions 同模型样本可作基线。后续在同模型、同输入和同能力配置下记录首次正确率、人工操作次数、任务完成时间和用量，样本不足时记录单次值。

[公开同模型评测](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48711287171)

## 提交、上线与回退

- [ ] 每个修复 PR 标注对应问题、现网复现或当前已通过条件、源码变更、在线工作流和浏览器回执。模拟模型覆盖确定性分支，真实模型覆盖任务完整路径，实际供应方与真实设备分别保留结果。环境不足的测试明确标记待验及原因。
- [ ] 建议拆为入口部署与发布证据、产物验收、自动任务归属、应用连接与审批、用户入口及文档五条变更线。先并入低依赖修复。在同一候选 digest 上完成组合验收，避免用不同镜像的零散结果作为放行依据。
- [ ] 预发布重现从线上版本升级。核对数据库备份可用、配置与凭据的连续性以及任务和产物的向后兼容。镜像回退与数据恢复按本次迁移兼容性决定。无迁移的候选使用前一可用 digest 演练回退，有不兼容迁移时在隔离环境验证可用恢复路径。
- [ ] 对外放量前，确认 HTTPS、权限隔离、错误文件阻断、自动任务路由、审批单次执行和连接恢复全部有线上证据。试用中观察失败、重复执行、错误交付和人工追问。异常扩大时停止放量，按已验证的回退路径处置。

交接记录包含 **问题与验收项、候选提交与镜像 digest、线上环境、执行时间、账号角色、预期和实际结果、链接、剩余缺口与回退结论**。面向公开仓库的记录使用脱敏证据。
