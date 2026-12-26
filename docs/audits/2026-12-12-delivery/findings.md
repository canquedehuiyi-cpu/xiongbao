# 工程问题与复验条件

[返回决策页](README.md) · [运行记录](verification.md) · [产品对标](codex.md) · [F12–F14 与补充实测](cross-check.md)

下文把浏览器看到的结果、服务端落库结果、代码推断分别标明。测试使用隔离租户和合成订单。P0 表示不建议按当前口径签收，P1 表示影响主要使用路径，P2 表示体验或评价体系需要完善。

<a id="f01"></a>
## F01　P0　必需测试失败、未跑或换工具，仍能交到待验收

**用户后果**　用户明确要求跑 `bun test`，收到的“已提交，待验收”仍可能只是一段自述。验收人必须重新读自查、重新查运行记录，自动核验失去关键作用。这里观察到的是待验收，最终人工验收没有自动发生。

**怎么复现**　在接受过的独立跟进卡中指定必需项。通过产品的 `deliver_task` 工具交一条说明和一条自查，随后查询任务表。所有样本都没有提供真实的测试运行证据。完整步骤和代码见[数据库复现](verification.md#integration)。

| 验收条件 | 提交的自查原文 | 工具与数据库结果 | 解释 |
| --- | --- | --- | --- |
| 必需：bun test | bun test 失败，1 fail | delivered，awaiting_review | 错误放行 |
| 必需：bun test | bun test 未运行 | delivered，awaiting_review | 错误放行 |
| 必需：bun test | npm test 8 pass 0 fail | delivered，awaiting_review | 别的命令被当成满足 |
| 必需：bun test | 没有执行测试 | bounced，running | 正确退回 |
| 必需：运行测试 | 运行测试未通过 | bounced，running | 前层错误放行，后续复跑规则挡回 |
| 必需：bun test | bun test 8 pass 0 fail | delivered，awaiting_review | 文字阳性对照，不能证明命令实际执行 |

**代码路径**　[必需项解析与匹配](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/evidence-gate.ts#L318-L380)中，测试类的专用判断不成立时，仍可回落到普通字符串命中。带有否定词的原句也包含命令名。[命令匹配](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/evidence-gate.ts#L410-L443)允许通用的 test 字样代替点名的命令。额外的纯函数探针发现，分两行写“必需：bun test”和“必需：提供截图”，解析结果仅有前者。[实际提交与复跑判断](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/delivery-tools.ts#L629-L797)还会处理部分自查，故单测放行与提交成功要分别核实。参见[单层结果](results.json)和[落库结果](delivery-db.json)。

**修复与复验**　测试类要求使用独立分支，命令、当前任务、本轮工作版本、退出码和实际结果关联。未运行、失败、证据缺失或属于旧版本时给出具体退回原因。解析所有必需行。用上表前五条、无证据阳性文案、真正执行成功、执行失败后修复重跑、旧版本成功记录、缺第二项分别验证。允许有权限的人显式豁免时，应留下操作者与理由。

<a id="f02"></a>
## F02　P1　当前交付 CI 红灯，排队恢复有两种超时信号

- **远端**　[完整运行](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599)有 45 个成功作业和 1 个失败作业。[server-test (1)](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599/job/150481650211)为 2,715 通过、12 跳过、1 失败。[集成用例](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/acp-e2e.integration.test.ts#L244-L254)等离线排队任务恢复后的卡片关闭，约 20.43 秒超时。
- **本地**　同一集成文件在独立 PostgreSQL 18 上重复五轮，每轮 6 项通过。PostgreSQL 17 的全分片复跑失败在另一个文件，[acp-agent.test.ts](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/acp-agent.test.ts#L729-L746)等待 `acp.open`，约 0.93 秒后结束。[内部轮询](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/acp-agent.test.ts#L192-L198)最多 400 次，每次等待 2 毫秒。调高 Bun 外层超时不改变这个阈值。
- **用户影响的边界**　两处均涉及外部编码员工离线后继续任务。现有结果足以阻止宣称交付检查全绿，尚不能确认同一根因或真实设备一定丢任务。相邻分支的成功运行也不能替代此提交。

**复验**　记录入队、设备心跳、领取、打开会话、首个事件、最终回执、卡片关闭的时间和关联标识。分别测冷进程、同分片负载、断线重连和重复心跳。建议每种条件至少连续 20 轮，在拟发布 SHA 运行完整 CI，证明只执行一次、卡片正常收尾、用户收到结果。先找出停在哪一步，再判断是等待策略还是产品状态流转问题。

<a id="f03"></a>
## F03　P1　无凭据时误报模型可用，首条消息失败

[继续核对模型接入与用量](cross-check.md#plan)发现，Free 页面锁定，测试管理员可切换到 Pro 解锁。首条失败消息也占用 1 次任务。

**两版浏览器复现**　新建空单用户实例，不注入模型凭据。引导同时提示尚未接入模型和将使用部署默认模型。按“继续”完成引导，发送“请仅回复测试完成。”。模型状态显示“可以派活”，对话返回英文 `Model credential is not configured`。在候选采集到的 readiness 结果是 `source=conversation`、`lastTest=null`、`verdict=ready`、`reason=null`。

[![首条派活收到配置错误](screens/02-credential.png)](screens/02-credential.png)

[首次引导截图](screens/01-onboarding.png) · [引导文案](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/onboarding/model-library-guide.tsx#L44-L46) · [状态判定](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/agents/readiness.ts#L185-L201) · [调用前检查](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/copilot.ts#L1055-L1062)

[安装说明](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/README.md#L7-L13)已说明部署者提供模型。问题出在前置状态与实际执行条件不一致。非模型库来源可能直接判 ready，执行时才查出凭据缺失。该用例未接电脑网关，观察到独立的重连日志，不能据此归因模型错误。

**修复与复验**　让就绪检测与实际调用共用凭据来源解析。区分未配置、未测试、拒绝访问、服务不可用、可用。缺配置时直达设置，填好后恢复草稿重试。分别覆盖部署默认、会话覆盖、模型库以及无需密钥的本地端点，避免统一强制填写密钥。

<a id="f04"></a>
## F04　P1　审批恢复新增任务和配额，拒绝写入也显示待查收

**浏览器与数据库交叉验证**　普通单聊，所有卡均为 `source=chat`、`tracked=false`。模型由脚本驱动，计算机服务、文件、审批、看板和计量使用真实实现。

| 用户发送的指令 | 任务卡 | 卡的状态 | 本月任务单位 |
| --- | ---: | --- | ---: |
| 保存合成订单 CSV | 1 | 查收后 done | 1 |
| 回读 CSV | 1 | awaiting_review | 1 |
| 保存经确认.txt，等待批准 | 2 | 两张均 awaiting_review | 2 |
| 保存拒绝.txt，实际点拒绝 | 2 | 两张均 awaiting_review | 2 |
| **合计** | **6** | **1 已查收，5 待查收** | **6** |

审批用例用两个标签同时点“允许一次”，一个请求 HTTP 200，另一个 400。只有一次 `allow_once` 人工决定和一次对应写入放行，目标文件存在。拒绝用例仅点一次，有一条 `deny` 和一条拒绝写入记录，目标文件不存在。两组重复卡均有独立运行标识。`SUM(tasks.quota_units)=6`，`usage_counters` 的 tasks 值也为 6。未实扣费用，不能换算成多收多少钱或宣称文件被重复写入。

[批准截图](screens/05-approval.png) · [拒绝截图](screens/06-denied.png) · [最终看板](screens/07-board.png) · [库内明细](chat-db.json)

[按轮开卡](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/threads/postgres-runner.ts#L991-L1026)与[计量默认每卡 1 单位](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/projector.ts#L453-L513)可以解释观察结果。前端用量标为[本月任务](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/quota/usage-panel.tsx#L25)。[看板列](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/routes/_authed/_app/tasks.tsx#L335-L343)与[统计条](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/routes/_authed/_app/tasks.tsx#L539-L557)对普通待查收卡有意采用不同口径。因此会同时看到“需要操作”计数 0 和列内 5 张待查收卡。

**修复与复验**　明确一个用户请求与审批续跑的关系。建议审批复用原卡，独立记录续跑成本，每个请求只记一次业务任务。若商业口径确实按运行轮次计，界面须明确说明，并分列用户任务与执行轮次。拒绝后按实际结果标记“已拒绝，未写入”。重复点击、刷新、跨端恢复均应保持相同结果。

<a id="f05"></a>
## F05　P1　已查收的聊天记录不能保证取回当时版本

1. 从普通单聊保存 `交付核验.csv`，预览确认 3 笔 210.00，下载并查收卡片。
2. 在隔离工作区主动用同名第二版替换文件，内容改为 2 笔 200.50。刷新原会话，点击原消息里的文件名下载。
3. 得到的是第二版，大小仍为 68 字节，SHA-256 从 `fdafce54…7d59` 变为 `dd07c4a3…d978`。核验后已恢复测试原件。

[预览现场](screens/04-preview.png) · [查收时文件](original.csv) · [旧链接下载文件](later.csv) · [聊天链接生成](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/lib/computers/artifact.ts#L5-L20) · [服务端按路径取文件](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/computer/routes.ts#L948-L966)

这是**对话工作区文件**的版本语义。第一次下载入口携带会话和运行信息，旧消息内文件名链接没有 run 参数。测试主动改单一变量，未证明产品自行改稿，也未覆盖跟进任务的正式验收件、独立附件或全部下载入口。访问权限和文件版本是两个独立问题。

**修复与复验**　工作区入口明确写“当前版本”。查收时另存不可变文件或版本指针，绑定大小、摘要、交付轮次。替换、删除、同大小改写和退款追改后，旧记录仍能下载原件，或明确提示原件已变化及恢复方式。

<a id="f06"></a>
## F06　P1　文件格式、业务核对和验收标准之间仍有缺口

以 [#72](https://github.com/canquedehuiyi-cpu/xiongbao/pull/72) 的合成订单为样本。A100 广东 120.50、A101 江苏 80.00、A102 广东 9.50 已完成，另有已退款 30.00 和待支付 45.00。只统计已完成。第二轮把 A102 改为退款。

| 输入或变体 | 当前行为 | 用户可以信赖的范围 |
| --- | --- | --- |
| 首轮 3 笔 210.00、退款后 2 笔 200.50 | 传入核算规则时两者均通过，退款后沿用旧表被识别 | 所测分组、金额、笔数正确 |
| 广东应为 130.00，错写 139.50 | 声明 recompute 会给出 mismatch，没声明时只有格式通过 | 单看格式不能承诺金额正确 |
| 重复总计、没有总计、乱序或去掉 .00 | 四种变体均通过该核算函数 | 当前规则未证明总计唯一、排序或固定两位小数 |
| CSV 缺列、只有表头，JSON 损坏、空对象，伪造的三个 Office 包 | 均被相应单层检查拦下 | 有实际防错能力，仍需用真实 Office 软件验证可编辑性 |
| CSV 闭引号后紧跟正文、JSON 为 null | 这两种输入通过 | 前者在严格 CSV 解析下有风险。后者是有效 JSON，业务要求对象时仍需校验类型 |
| 文件元数据存在，内容读不到 | 格式和核算显示 unverified | 缺少证据，不能认作已核对 |

[原始观察](results.json)分为 8 个文字、11 个格式、8 个数值核算和 5 个组合探针。文件读取由合成样本提供。它们未向模型发起生成任务，不能代表两轮真实追改一次成功率。

[核算函数](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/recompute-check.ts)给出差异，交付工具另有[退回次数策略](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/delivery-tools.ts#L777-L798)。在能取到计数时，前两次不一致退回，之后允许带“核算不一致”提交。取不到计数时也不在这里阻止提交。[前端有差异提示](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/lib/tasks/delivery.ts#L511-L536)。Office 文件超过 [20 MiB](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-integrity.ts#L8)时走[未核验分支](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/tasks/file-evidence.ts#L194-L207)。[内部 XML 超限时的单独实验](cross-check.md#office)发现另一条没有记录未核验的路径。上述次数与外部文件尺寸边界来自代码阅读，未在真实大文件上跑完三次交付。

**修复与复验**　把“必须从来源核算”绑定到任务模板或验收条件。来源缺失、口径漏填、结果不一致均单列状态，达到重试上限转人工复核。按需求分别校验币种、舍入、缺失值、总计唯一、列顺序、固定小数位。加入原表、修改表、来源快照和哈希对照，每轮回读实际下载文件。

<a id="f07"></a>
## F07　P1　设备交付链跨仓库，缺少同批真机验收

[README](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/README.md#L8-L15)把镜像与设备安装包都列为交付物。目前新仓库有服务端发布，设备安装指向[旧仓库的 device-v0.2.16](https://github.com/canquedehuiyi-cpu/xiongbaowork/releases/tag/device-v0.2.16)。两个安装包实下载且哈希相符。Windows 文件 Authenticode 状态为 NotSigned，与内测说明一致。未安装到用户正在使用的设备。

**用户后果**　买家能下载文件，但仍需自行判断跨版本配对兼容性和信任提示。旧包版本号不同本身不能证明它无法配对。见[资产核验记录](verification.md#release)。

**复验**　在新仓库形成可追溯的服务端与设备端兼容矩阵、摘要和签名状态。以空白 Windows、Linux 分别验证安装、首次配对、限定文件夹、读取项目说明、一次批准及拒绝、设备重启、重连恢复、升级与卸载。签名未就绪须明确测试渠道和限制。

<a id="f08"></a>
## F08　P1　技能入口更干净，默认包能力与首轮成功率仍无足够证据

两版 [skills.yaml](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/examples/xiongbao/skills.yaml) 的 `_porting.runnable` 统计相同。109 项中 full 为 62 项（56.9%），degraded 为 11 项，blocked 为 36 项。47 项非 full 占 43.1%。这是**移植标记**，不能换算成 43.1% 用户请求失败。[入口规则](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/lib/plugins/skill-commands.ts#L13-L23)默认隐藏 blocked，bot-creator 例外，实际可见数量还取决于授权与连接器。

对照 [T-05](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/docs/plans/2026-12-11-90-day-roadmap-and-task-plan.md#L140-L154)，当前材料未证明 full ≥95%、blocked 为 0，亦未提供五类场景各三次真实首轮成功的完整产物。应先复核过时标记、连接器依赖和实际可见性，再分离默认可交付与需额外配置的内容。建议用[首轮样本表](roadmap.md#first)复验。

<a id="f09"></a>
## F09　P1　耗时和资源用量集中在两道长任务，费用上限需要边界验证

本次同模型对照的调研与重构占熊宝总 Token 的 86.7%，占用时约 84%。重构耗时 358.79 秒，对照 36.81 秒。调研一次使用 2,004,961 Token，输入缓存命中率约 85.5%。[逐题记录、条件和限制](codex.md#bench)给出了直接分母。

[预算判断](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/quota/token-budget.ts#L361-L399)按用量快照比较阈值。[费用汇总](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/src/quota/token-budget.ts#L1026-L1056)中，未配置价格的模型会记录 Token，但对应费用缺少可用费率。支持阈值控制与保证供应商最终账单绝不越界是不同的承诺。未在真实账单上制造超额，也未证实并发超支。

**复验**　同一租户分内置模型和外部代理测 79%、80%、临界最后一次调用、触顶后新调用、两路并发、缺价格、延迟回执和月界线。比较供应商调用数、已记录量、未定价量、用户提示和后续调用是否停止。对必须绝对封顶的方案需先定义在途预留和未定价行为。

<a id="f10"></a>
## F10　P2　首次整理附件仍会绕路，首页 JS 总量没有随入口包下降

**交互**　两版登录首页点击“整理这份附件”，出现引导草稿，首页没有选文件控件。旧版新对话入口同样未见上传。候选在[新建一对一对话](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/routes/_authed/_app/channel/new.tsx#L604-L640)已有入口，能将 22 字节 CSV 加入待发送区。此项只核到排队，未据此认定附件已送达模型。群组首条消息仍有独立限制。390×844 视口检查未见该页横向溢出，Ctrl+K 在任务页可打开命令面板。参见[新对话截图](screens/03-new-file.png)、[首页](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/routes/_authed/_app/index.tsx)与[示例提示](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/app/src/components/home/starter-prompts.tsx#L142)。

**实测**　同版本 Bun 构建，入口 JS gzip 由 926.98 kB 降至 407.37 kB，减少约 56.1%。使用新浏览器上下文访问已完成引导的 `/`，每版 3 次，每次都加载 14 个 JS。解码后总量由 6,035,051 增至 6,229,229 字节，约 **+3.22%**。[原始读数](first-load.json)统计 DOMContentLoaded 后 4.8 秒以内已完成的 JS，不等同于首屏阻塞字节或公网耗时。两次打包的入口收益与路由总加载量可以同时成立。

**复验**　首页点击模板后允许直接选择文件，切换会话时保留草稿和附件，发送后再核对内容。用同一冷缓存、同一带宽与设备测入口、路由请求、首次可输入时间和可见内容时间，按依赖图找出提前加载的模块。

<a id="f11"></a>
## F11　P2　验收入口断链，评测报告有误判和分母混用

- `bun run stories:check` 在干净检出因 `docs/acceptance/STORIES.md` 缺失报 ENOENT。[脚本入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/acceptance/stories-evidence.ts#L296)仍读取它。建议恢复可维护的场景清单，或将命令切换到现有台账并加入 CI。
- [对标运行](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48931356296)产物的“五道题”标题显示 1/1，只覆盖一条基础调研。其余四题列在加难题中，全量分母为 5。多源报价题扣分源于[评分器](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/employee-eval/check-hard-v2.ts#L771-L795)没有区分页和接口。只去掉正确的接口补充说明，该项由失败变成功。见[独立复核](grader.json)。
- **复验**　标题按实际题集和已评分条数生成。分离产品页与接口字段。正确双状态、仅有正确主状态、错主状态、漏失效产品和伪造价格五类需各有固定回归。保留评分器版本、原始评分及复核意见，防止历史对比失真。
