# 验证记录与复现说明

[返回决策页](README.md) · [工程问题](findings.md) · [Codex 对照](codex.md) · [路线图](roadmap.md)

审计日为 2026-12-12，北京时间。候选为 `71cb4a55af5d713a2f14568bd5f81501dc5be706`，已发布对照为 `v0.2.21`、`75455241c6a3c5fe16c70c53c78609cc01fa13df`。在独立副本验收，未将原工作目录中的旧仓备份当作新版源码。

## 1　证据怎么读

| 证据类型 | 本次做了什么 | 不可外推的范围 |
| --- | --- | --- |
| 发布物核对 | 读取发布记录、模板、镜像清单，实际下载两种设备安装包并校验摘要 | 未在空白设备安装，未验证容器从空盘启动 |
| 浏览器与本地服务 | 两版源码构建、Chromium、真实数据库。另起有真实文件读写和审批的隔离实例 | 模型动作由可控测试服务产生，未验证真实模型能否一次理解这些指令 |
| 工具与数据库 | 正式交付工具、任务表、运行记录与测试夹具，逐行核对返回值和状态 | 用户验收、付款与生产计费均未发生 |
| GitHub 真模型结果 | 同一 SHA 的既有工作流归档、日志、计时和实际产物，取回后复算和复评争议点 | 没有在本地重启真模型计费任务，未测试所有模型、客户端或所有入口 |
| 源码与计划对读 | 查找数据流、门槛、状态分支，逐项比照项目自订完成标准 | 代码存在不能替代真实外部租户、设备、负载、可用性或许可审查 |

<a id="release"></a>
## 2　发行资产与带数据升级

[发布页 v0.2.21](https://github.com/canquedehuiyi-cpu/xiongbao/releases/tag/v0.2.21)的 container-images.json 标注的提交与标签一致。[部署模板](https://github.com/canquedehuiyi-cpu/xiongbao/blob/v0.2.21/xiongbao/docker/delivery.env.example)可获取，HTTP 200，Git blob 为 `b061cf55ca58b45a75bcf64d243f3d387ee0e467`。匿名查询 GHCR 上该版本的镜像清单返回 HTTP 200，摘要与发布记录的 ghcr 字段相同。

| 资产 | 字节 | SHA-256 |
| --- | ---: | --- |
| GHCR v0.2.21 manifest | 未解包 | `782de23ca5e6cc797f17e8f811105421fbf57dbe166c747f659eb57fc9a0ed52` |
| xiongbao-device_0.2.16_amd64.deb | 61,755,712 | `c567e78266091e80d1a689ff2f093330cda7802a359fb308efb78e22b6f66c77` |
| xiongbao-device_0.2.16_x64-setup.exe | 46,308,361 | `da6cb9ed3056765b26326f9021dc705ea2e4b4f1ab38a65203d0211932d9f3ec` |

安装包来源是[旧仓库发布页](https://github.com/canquedehuiyi-cpu/xiongbaowork/releases/tag/device-v0.2.16)。下载中断后续传，两个完整文件都通过发布方 SHA256SUMS 核对。Windows 的 Get-AuthenticodeSignature 结果为 NotSigned。摘要一致只证明文件与所取清单相符。此环境没有运行可用的 Docker 服务，未执行镜像全量拉取、部署与设备配对。

**真实数据库小样本**　旧版源码先完成引导和首次失败对话。对独立 PostgreSQL 18.6 数据库执行 `pg_dump -Fc`，恢复到另一个测试库，在此库执行两次候选迁移。对照旧版、恢复后、迁移一次、迁移两次四组记录。迁移台账条数从 5 变为 10，再次执行仍为 10。1 个用户、29 个员工、8 个频道、1 个任务的标识集合摘要均相同，任务保持 failed。升级后的页面能看见原对话标题。另在 PostgreSQL 17.12 复跑基线迁移、升级门禁两文件 27 项通过。未验证线上大量附件、向量索引性能、跨版本设备协议或降级回滚。

## 3　构建与本地回归

- Windows 主机，隔离 WSL Ubuntu 环境。Bun 1.4.4，Node 22.22.1，Playwright Core 1.62.1，Chromium 158.0.8127.0。稳定版也使用同一 Bun 以控制变量，其版本声明为 1.4.3。版本对照基于源码构建。
- 候选执行 `bun install --frozen-lockfile`，安装 1,308 个包，默认未授权的 2 个 postinstall 保持阻止。`bunx biome lint --error-on-warnings --diagnostic-level=warn .` 检查 4,445 个文件通过。`bun run typecheck` 的 6 个工作区通过，`bun run typecheck:tests` 无已知错误，两版均成功构建 Web 前端。
- `bun run stories:check` 报 ENOENT，缺 `docs/acceptance/STORIES.md`，见 [F11](findings.md#f11)。类型检查与构建不能替代该验收项。

| 本地测试范围 | 通过 | 跳过 | 失败 | 说明 |
| --- | ---: | ---: | ---: | --- |
| 前端 6 分片 | 6,176 | 19 | 0 | 693 文件。第 2 片最初因副本缺 Git 元数据有 3 个失败，恢复同版检出条件后重跑整片 |
| 服务端 PG17 首轮 | 14,731 | 18 | 16 | 1,026 文件。含环境依赖、默认等待时长及状态相关失败，不能全部归为产品故障 |
| 服务端 PG17 复跑 | 14,746 | 18 | 1 | 同一组 1,026 文件，独立测试库，外层超时改为 30 秒。仍有 acp-agent 超时 |
| CI 脚本 | 139 | 0 | 0 | 测试分片、报告等逻辑 |
| toolkit / shared | 384 / 328 | 0 | 0 | 两套独立测试 |
| worker / desktop-device | 28 / 66 | 0 | 0 | 设备端代码测试，未安装发行包 |
| employee-eval | 566 | 14 | 0 | 评测程序的测试，不能计作 566 个真模型任务 |
| PG17 排队相关两文件 × 5 轮 | 170 | 0 | 0 | 每轮相同的 34 项，单独进程运行 |
| PG18 排队集成文件 × 5 轮 | 30 | 0 | 0 | 每轮相同的 6 项 |

[分片原始计数、失败名称与时长](test-ledger.json) · [部分相关测试文件明细](selected-tests.json) · [远端 CI](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599)

**首次失败与复跑的差别**　补齐匹配的 PostgreSQL 17 客户端、向量组件和独立显示环境，在每片的新测试库上运行，沿用第一次分片的文件清单。第一片独跑，其余最多两片同时运行，Bun 外层 timeout 调至 30 秒。首轮的迁移、网络、断言扫描、个人版记忆来源等失败在第二轮没有出现。多项条件一起改变，无法据此归因其中某一项。记忆来源用例曾出现预期为空但收到 Linear 项，建议按原顺序复查测试隔离。排队问题在完整分片仍有失败，独跑五轮通过也不覆盖这个失败。没有把重试次数和初次通过次数累加成“总通过率”。

复跑前参考[仓库 CI 环境准备](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/.github/workflows/ci.yml#L101-L185)，在**专用临时库**配置迁移所有者、应用、角色写入、夹具和模板角色。仓库自带[分片入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/ci/run-tests.sh)在 xiongbao 目录运行，示例如下。先安装相应子包依赖，运行各片前切换到对应的干净库。第一组命令还原仓库默认行为，第二组示意本次调整等待上限的复跑方式。

```bash
# 从仓库根目录进入产品工作区，示例运行第 1 分片
cd xiongbao
logs="$(mktemp -d)"
bash scripts/ci/run-tests.sh "$PWD" app "$logs/app-1" 1 "$PWD"
bash scripts/ci/run-tests.sh "$PWD" server "$logs/server-1" 1 "$PWD"

# 重置为另一份独立测试库之后，沿用上一轮生成的清单
mapfile -t files < "$logs/server-1.files.txt"
(cd server && bun test --timeout 30000 "${files[@]}")
(cd server && bun test --timeout 30000 ./tests/acp-agent.test.ts ./tests/acp-e2e.integration.test.ts)
```

<a id="e2e"></a>
## 4　端到端与实际浏览器路径

| 本地场景 | 断言 | 真实部分 | 替身或限制 |
| --- | ---: | --- | --- |
| [G4 WakerFlow](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/wakerflow-lifecycle.ts) | 117 | 浏览器、服务、数据库、编辑、执行、中止、重启、重试与确认 | 模型响应固定，[现场截图](screens/08-workflow.png) |
| [G6 人员协作](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/staffing-lifecycle.ts) | 53 | 注册、雇用草稿、确认前修改、组队与顺序 | 模型固定，预置套餐和一名员工，独立验证首次引导 |
| [G7 文件入口](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/artifact-reachability.ts) | 45 | 会话、界面链接、浏览器下载行为 | 模型、电脑工具范围、执行、文件列表与下载响应有替身，另做下一节真实文件验证 |
| [G8 后台对话](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/scripts/e2e/background-chat.ts) | 52 | 真实 HTTP 与 PostgreSQL。断开后完成、重连回放、重启标记中断且不重复执行、15 秒命令均通过 | 固定模型和电脑响应，未用浏览器 |

上述 267 个断言和[同 SHA 的远端 G4 真模型作业](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48931356296/job/150494150402)独立。后者日志记录 48 个断言、17.1 秒，通过真实提供方生成计划、编辑、完整执行一次、中止另一次及用量计量。同一运行中“能力冒烟”作业为 skipped。不能把一次成功工作流扩大为全部真模型验收。

本地脚本在 xiongbao 目录依次执行 `bun scripts/e2e/wakerflow-lifecycle.ts`、`bun scripts/e2e/staffing-lifecycle.ts`、`bun scripts/e2e/artifact-reachability.ts`、`bun scripts/e2e/background-chat.ts`。每项使用单独的已迁移空库，数据库连接与 Chromium 路径遵循各文件头部说明。

## 5　从首次派活走到取回原文件

| 步骤 | 具体操作与结果 | 证据 |
| --- | --- | --- |
| 空账号 | 单用户模式开启，使用 cloud 运行模式，不接入模型凭据。完成引导后发第一条消息，显示配置错误 | [引导](screens/01-onboarding.png) · [错误](screens/02-credential.png) |
| 附件 | 首页检查附件按钮，再进入一对一新对话。候选新增首条消息选择文件，22 字节 CSV 进入待发区 | [待发送文件](screens/03-new-file.png) |
| 真实落盘 | 在独立单用户实例配置本地模型替身和真实 agent-computer，首次指令由 LLMock 指定一次 computer_write_file。浏览器预览、下载、刷新、下一轮 computer_read_file，并查收首卡 | [预览](screens/04-preview.png) · [下载原件](original.csv) |
| 并发批准 | 设置“改动前先问我”，两个标签看到同一次确认，两边点击“允许一次”。一次 HTTP 200，一次 400，实际有经确认.txt | [审批](screens/05-approval.png) · [事件](chat-db.json) |
| 拒绝 | 单独派发拒绝样本，点拒绝。拒绝.txt 不存在，审计记录动作未执行，仍出现两张同名待查收卡 | [拒绝](screens/06-denied.png) · [看板](screens/07-board.png) |
| 历史版本 | 受控替换同路径文件，刷新聊天后从已查收旧消息点文件名，得到后版。恢复测试原件 | [第二份浏览器实际下载文件](later.csv) · [摘要](SHA256SUMS) |

四条用户指令逐字见 [chat-db.json](chat-db.json) 的 title。LLMock 在无工具结果的第一轮按指令选择写入或回读，收到工具结果后只回复已收到回执。未授予模型真实业务账号，也没有用模型口头说“已完成”替代文件检查。两个测试写入名分别为“经确认.txt”“拒绝.txt”。数据库中下载审计 2 条、预览 1 条。批准和拒绝的去重结论限于应用记录与最终文件状态，未对系统调用做逐次录制。

**首页加载复现**　保持两版已完成首次引导、各有一条失败会话的相似状态。每轮新建 Chromium 上下文，仅恢复对应本地登录态，视口 1440×960。按旧新、新旧、旧新顺序分别访问 `/`，阻止非本地请求，在 DOMContentLoaded 后 4.8 秒取 `performance.getEntriesByType("resource")` 中路径以 .js 结尾的记录，累加 decodedBodySize 和 encodedBodySize。[六次读数](first-load.json)中两者相同。构建的 gzip 值来自打包器，和本环境实际传输口径不同。

<a id="integration"></a>
## 6　开发者复现交付判定问题

### 纯函数和组合探针

在含本报告的检出版本中安装 xiongbao 的锁定依赖，从仓库根目录运行以下脚本。脚本使用相对引用，引用当前检出的实现。用于修复后对照时，保留本目录的位置。

```bash
bun docs/audits/2026-12-12-delivery/replay.mjs
```

[本次 32 个观察值](results.json)分别记录文字证据判断、格式检查、从数据重算及带模拟文件读取的交付证据。`handins[].gate` 只表示第一层。应同时看 checks 的 mismatch 或 unverified。提交工具随后还可能拒绝。脚本输出观察值，不把本次发现的错误行为当成正确断言。

### 交付工具与真实任务表

只在本地临时检出与干净的 PostgreSQL 测试库中执行。按本仓库服务端测试配置开好角色和模板，在 `xiongbao/server/tests` 中把 [delivery-tools.integration.test.ts](https://github.com/canquedehuiyi-cpu/xiongbao/blob/71cb4a55af5d713a2f14568bd5f81501dc5be706/xiongbao/server/tests/delivery-tools.integration.test.ts#L388-L445) **复制为** `isolated-1212-delivery.integration.test.ts`，在副本末尾追加以下测试。它复用原文件的建卡、执行工具和读取任务行的函数。为避免改变既有测试分片，在整套测试之外做此探针。

```ts
test("audit20261212 required test claims through delivery and database", async () => {
  let i=0
  for(const [criteria,check] of [
    ["必需：bun test","bun test 失败，1 fail"],
    ["必需：bun test","bun test 未运行"],
    ["必需：运行测试","运行测试未通过"],
    ["必需：bun test","没有执行测试"],
    ["必需：bun test","npm test 8 pass 0 fail"],
    ["必需：bun test","bun test 8 pass 0 fail"],
  ]){
    const card=await acceptedCard("audit-"+(++i),criteria)
    const hand=await deliverOnThread(card,{items:[{kind:"note",ref:"已提交说明"}],checks:[check]})
    const row=await cardRow(card.tenantId,card.cardId)
    const answer=parsed(hand.result)
    console.log("AUDIT_RESULT "+JSON.stringify({criteria,check,delivered:answer.delivered===true,bounced:answer.bounced===true,why:String(answer.reason??"").slice(0,70),status:row?.status}))
  }
},90000)
```

从 `xiongbao/server` 运行以下命令。

```bash
bun test ./tests/isolated-1212-delivery.integration.test.ts -t 'audit20261212'
```

本次输出 1 个试验通过、54 个其他用例被过滤，打印 6 行 AUDIT_RESULT。这里的“通过”表示取证流程跑完，六行内容才是产品判定。[数据库观察值](delivery-db.json)保留了退回理由的前 70 个字符。没有执行输入文字中的 bun test 或 npm test。未模拟用户最终验收。

### 评分器的独立复核

从[原运行](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48931356296)取出 employee-eval-xiongbao 归档，找到自带 comparison.md 和 report.json 的多源调研目录。在仓库根目录把下面的路径参数换为该目录。只读取这两个文件，启动回环测试站点，最后检查 Markdown 子项。没有执行评测产物中生成的程序。

```bash
bun docs/audits/2026-12-12-delivery/check-grader.mjs "/path/to/dirty-web-research"
```

[复核结果](grader.json)与[双侧逐题数据](benchmark.json)保留原始得分。后者取自两份原始 JSON 的任务名称、成功标记、时间、Token、失败项以及部分调用指标。Actions 归档可能过期。公开附件不包含用户凭据、会话存储、数据库转储或完整运行日志。

[补充复核记录](cross-check.md)另含测试套餐恢复、Excel 内部检查上限、管理员定时任务的三组对照，以及另一个候选构建的线上验收作业。测试套餐在独立本地数据库中切换后已恢复。

## 7　未签收范围

本次未安装或上线拟交付容器，未在用户真实 Windows、Linux 终端做配对和升级，未向飞书、钉钉或企业微信发送消息，未验证外部供应商生产账单、真实多部门授权、跨区容灾、多人并发容量、长稳运行或第三方再分发许可。未覆盖的项目在[完成度表](roadmap.md)中保留为待验证。报告也不构成专项安全认证。

[SHA256SUMS](SHA256SUMS)列出本目录其余文件的字节摘要。在目录内运行 `sha256sum -c SHA256SUMS` 可核对归档完整性。
