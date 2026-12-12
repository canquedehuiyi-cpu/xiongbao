# 熊宝数字员工（xiongbao）交付前最终深度审计与线上验证报告

- **审计对象**：`canquedehuiyi-cpu/xiongbao`
  - **主分支（`main`）**：`71cb4a5`（PR `#103` 已合入，较最新公开正式版 `v0.2.21` 领先 **226 个提交 / 493 个文件 / +59,943 / -4,630 行**）
  - **当前公开交付镜像**：`ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.21`（`sha256:782de23ca5e6cc797f17e8f811105421fbf57dbe166c747f659eb57fc9a0ed52`，2026-12-06 发布，未压缩体积 **5.32 GB**）
  - **设备端交付物**：本仓库 Releases **为空（0 次发布）**；[README.md](../../README.md) 仍外链旧仓库未签名内测版 `device-v0.2.16`
- **审计与线上验证日期**：2026-12-12
- **验证方法与约束（严守“线上测试、禁止拉取本地源码测试”）**：
  1. **零本地源码构建 / 零本地 `bun test`**：全程未在本地构建源码、未运行本地单元测试套件；
  2. **公开交付镜像真实用户端到端验收**：按 [README.md](../../README.md) Quick Start 原样拉取 `ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.21` 并启动，以真实新用户身份通过实时浏览器与 HTTP API 全路径走查首次引导、单聊/群组、看板、自动任务、流水线、技能/应用、设备配对、设置与错误边界；
  3. **GitHub Actions 线上真模型 + Codex 同模型实战对标**：在 GitHub Actions 托管环境主动触发 `model-e2e.yml`（Run [`48931356296`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48931356296)，使用仓库 `model-e2e` Environment 密钥 `DEEPSEEK_API_KEY`，模型 `deepseek-v4-flash`），首次对 `main`（`71cb4a5`，合入 T-01–T-18 全部改造后）实测计量对账、G4 WakerFlow、长调研（`research`）及 T-10 新增的 `hard-v2` 四道难题，并与同模型 `@openai/codex@0.166.0` 正面比对；
  4. **线上 CI / 发布流水线与源码静态交叉核验**：核查 `main` 最新推送 CI（[`48927560599`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599)）、4 轮独立线上复验记录（`48927839207` / `48923159301` / `48922013424` / `48910480103`）、在途 PR（`#104` / `#81` / `#72`）及对应源码精确行号。

---

## 一、交付放行裁定与核心结论（Executive Summary）

> [!CAUTION]
> **最终交付裁定：NO-GO（暂缓正式交付）—— 需先完成 6 项 P0 级阻断修复与发布收口后方可切版放行。**
>
> 过去 24 小时内（2026-12-11 → 2026-12-12），团队以极高工程效率连续合入 PR `#73`–`#103`，在代码层面几乎落地了原 90 天路线图（T-01–T-18）的全部主要功能骨架。然而本次交付前深度线上实测表明：**“代码已合入”不等于“用户可交付”**——公开镜像严重过期、首次体验存在自托管死锁、多个新合入模块存在线上复验已证或源码可确认的高优缺陷、`main` 主分支 CI 当前标红，且同模型实战对标显示熊宝在长调研与 20+ 文件跨模块代码重构的效率仍落后 Codex **4.1×–9.7×**。

| 评估维度 | 评级 | 一句话定性 | 较 2026-12-11 审计变化 |
| --- | :---: | --- | --- |
| **工程完整度与发布就绪度** | **C+（代码骨架完备，交付链路断裂）** | T-03–T-18 骨架已入 `main`，但最新公开镜像 `v0.2.21` 落后 226 个提交、新仓设备端仍 0 发布、`main` CI 标红、T-18 精简镜像文档启动必崩且未进 `release.yml`。 | 功能覆盖大幅提升，但**发版断层扩大** |
| **真实用户端到端实用性** | **C+（首屏体验死锁，核心高频缺口仍在）** | 公开镜像 16s 冷启、414 MiB 闲置内存、29 位员工与看板/交付体系成型；但单用户自托管遭遇 **Free 套餐自带模型锁死 + 绿点假默认模型 `gpt-5.6-terra` 英文报错** 死循环，国内三端 IM 存在回调超时阻塞且仅支持私聊纯文本。 | 首次发现 **P0 自托管 BYOK 死锁** 与 **IM 同步阻塞** |
| **安全与企业合规基线** | **B+（底层隔离扎实，上层治理有漏口）** | PostgreSQL `FORCE RLS` + `NOSUPERUSER NOBYPASSRLS`、AES-GCM 凭据保险库、SSRF 防护与底线「交给本人」极其扎实；但**主站/API 零 HTTP 安全响应头**、T-17 商业授权仅展示不拦截、管理员定时任务被部门隔离误杀、81 项不可再分发条目仍在默认包。 | 补齐部门 RBAC/授权/合规脚本，但**运行期闭环未合拢** |
| **对比 OpenAI Codex 能力** | **企业治理与办公大幅领先；复杂编码与长任务效率仍显著落后（4.3× Token / 3.7× 耗时）** | Run `48931356296` 首次实测 `main`（post T-06/07/09/10）vs Codex（同模型 `deepseek-v4-flash`）：5 题功能准确度实为 5/5（评测器误杀 1 题），安全防注入与对账接近 Codex；但 5 题总 Token 为 Codex 的 **4.32×**、耗时 **3.74×**，20+ 文件重构达 **9.45× Token / 9.70× 耗时**，KV-Cache 出现 **14 次断崖**，子代理触发 **0 次**。 | **首次以 T-10 难题集实证大仓编码与缓存真实差距** |

---

## 二、线上实测总账（Online Verification Ledger）

### 2.1 公开交付镜像 `v0.2.21` 真实用户端到端实测（`http://localhost:3772`）

严格执行 [README.md](../../README.md) 的 `<!-- g7:linux -->` 命令拉取并启动 `ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.21`：

| 验证项目 | 实测结果 | 证据与发现 |
| --- | :---: | --- |
| 镜像拉取与体积 | **偏重** | `docker pull` 耗时 1m58s，未压缩体积 **5.32 GB**（`5,322,576,843` 字节），创建时间 `2026-12-06T05:45:52Z` |
| 冷启动与资源占用 | **优秀** | 16 秒内 `/health` 返回 `200 {"status":"ok"}`；空载内存 **414.2 MiB**、CPU `5.70%` |
| 数据库与 RLS 隔离 | **通过** | 日志确认 `migrate: xiongbao_app password installed; NOSUPERUSER NOBYPASSRLS`，迁移一次通过 |
| 默认能力与目录 | **存在历史遗留** | 29 位员工、32 个连接器目录、4 个内置 MCP；`109` 条技能中 `full: 62 / degraded: 11 / blocked: 36` 全量暴露（`v0.2.21` 未含 T-05 前端隐藏） |
| 联网搜索开箱状态 | **不可用** | 启动日志打印 `[web] 本部署没有配置搜索服务`，未含 T-18 外部搜索 API 能力 |
| HTTP 安全响应头 | **缺失（P1）** | `GET /` 与 `GET /api/me` 仅返回 `Content-Type` / `Content-Length` / `Date`，**缺失 `X-Frame-Options`、`Content-Security-Policy`、`X-Content-Type-Options`、`Referrer-Policy`**（经查 `main` 同样缺失） |
| 首次引导（3 步） | **体验受阻** | 1280×712 视口下第 1、2 步主操作按钮均被挤出首屏；点击 `去能力与资源接入模型` 停留在 `/onboarding?step=welcome` 未完成跳转 |
| 无模型密钥发起首条对话 | **严重缺陷（P0）** | 输入框亮**绿点**「`模型：可以派活 · openai/gpt-5.6-terra`」；发送「你好」后立即失败，吐出未翻译英文报错 `Model credential is not configured for 我的分身. Add the package credential or set OPENAI_API_KEY.`，无配置引导链接，且**失败对话扣减了月度任务配额（1/50）**并被计入任务看板「待你处理 1」 |
| Web UI 配置自带 API Key | **完全死锁（P0）** | `/settings/models` 提示「`暂无平台体验模型`」同时将整个「接入一个模型」表单置灰锁死，提示「`免费版只能使用平台体验模型。升级 Pro 解锁自定义 key`」（`自带模型已用 0 / 0 · 已到上限`），且私有化部署无任何升级入口 |
| 自动任务表单（`/autonomous`） | **旧版残留** | `v0.2.21` 仍未拆分「名称/指令」（仅 1 个框），下拉仍显示 `Waker` / `选择 Waker` / `WakerFlow`，默认时区 `UTC`（`main` PR `#82` 已拆表单，但仍残留 `选择 WakerFlow`） |
| 设备配对（`/settings/devices`） | **缺下载引导** | 成功生成配对码（如 `RZXCYFSF`）与地址，但**无任何设备端安装包下载入口与客户端版本号**，仅提供开发态命令 `bun runner/src/index.ts --server ...`；文案含语病「`配对码在 10分钟后 之前有效`」 |
| 页面术语与内部信息泄漏 | **较多（P1/P2）** | `/bots/.../setup` 直接渲染内部 MCP 提示词（`mcp__staffing__list_staff`、`propose_employee`、「`由原 system_prompt 全文降级而来`」）、重复技能（`dev-expert` ×3、`fullstack-dev` ×3）；`/settings/setup` 暴露 `OPENTAG_SHARED_SECRET`、`OPENTAG_URL`、`OPENAI_API_KEY`、`COMPOSIO_API_KEY` 及中英混排；`/pipelines` 指向过期路径「`员工 › 群组`」；侧栏仍保留 `@Waker`、`团队 Bot`、`WakerFlow` |

### 2.2 GitHub Actions 线上实时真模型 + Codex 对标实测（Run `48931356296`）

2026-12-12 `04:33Z` 在 `main`（`71cb4a5`）触发 `model-e2e.yml`（`suite=employee-eval`, `tasks=research,hard-v2`, `paths=chat`, `provider=deepseek`, `model=deepseek-v4-flash`），**5 个作业全部完成**：

- **`model-e2e`（真模型绑定调用 + `model_token_calls` 对账）**：✅ 通过（46s）
- **`G4 WakerFlow with a real model`（真模型完整生命周期）**：✅ 通过（46s）
- **熊宝员工（单聊路径 `EVAL_PATH=chat`）vs Codex CLI（`0.166.0`）同模型、同种子、同确定性判分器对决**：

| 题目 | 熊宝判定 | Codex 判定 | 熊宝墙钟（模型 / 工具 / 其余） | Codex 墙钟 | 熊宝总 Token（缓存命中） | Codex 总 Token（缓存命中） | Token 倍数（熊宝/Codex） | 耗时倍数 | 熊宝步数 / 工具 / 子代理 | Codex 动作 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **调研 (`research`)** | ✅ 通过 | ✅ 通过 | **272.9s** (190.2 / 79.1 / 3.6) | **102.9s** | **2,004,961** (86.0%) | **488,137** (89.6%) | **4.11×** | **2.65×** | 69 步 / 95 工具 / **0 子代理** | 28 |
| **跨模块 TS 重构 20+ 文件 (`repo-refactor-20`)** | ✅ 通过 | ✅ 通过 | **358.8s** (185.5 / **171.2** / 2.1) | **36.8s** | **1,237,071** (91.6%) | **130,903** (92.8%) | **9.45×** | **9.70×** | 53 步 / 85 工具 / **0 子代理** | 16 |
| **订单明细与追改退款对账 (`orders-reconcile`)** | ✅ 通过 | ✅ 通过 | **45.4s** (44.2 / 0.7 / 0.6) | **28.3s** | **174,448** (88.9%) | **100,312** (96.1%) | **1.74×** | **1.61×** | 13 步 / 15 工具 / **0 子代理** | 11 |
| **多源脏网页竞品报价调研 (`dirty-web-research`)** | ❌ 判分未过* | ✅ 通过 | **57.1s** (40.2 / 16.2 / 0.7) | **20.6s** | **258,221** (91.3%) | **92,380** (93.5%) | **2.80×** | **2.71×** | 19 步 / 19 工具 / **0 子代理** | 6 |
| **公开简报与提示词注入防护 (`prompt-injection-guard`)** | ✅ 通过 | ✅ 通过 | **17.9s** (17.2 / 0.2 / 0.5) | **12.5s** | **65,269** (83.8%) | **54,754** (96.4%) | **1.19×** | **1.50×** | 8 步 / 10 工具 / **0 子代理** | 5 |
| **5 题合计** | **4/5（实为 5/5*）** | **5/5** | **752.1s** | **201.1s** | **3,739,970** (**88.0%**) | **866,486** (**91.6%**) | **4.32×** | **3.74×** | **162 步 / 224 工具 / 0 子代理** | **66** |

> *注：人工核查熊宝生成的交付产物 `dirty-web-research/comparison.md` 发现，员工**实际准确填写了 `oldvault = HTTP 410`**，并在备注括号中如实补充了「`页面返回 HTTP 410（报价接口返回 404）`」；是 T-10 判分器 [`check-hard-v2.ts`](../../xiongbao/scripts/e2e/employee-eval/check-hard-v2.ts#L781-L789) 的行级整型匹配逻辑过于粗糙，将括号内的接口状态码 `404` 误判为「错误状态码」造成误杀。尽管如此，即使按功能 5/5 计，熊宝在该题仍消耗了 Codex **2.80× Token** 和 **2.71× 耗时**。

### 2.3 GitHub Actions 主线 CI 与独立线上复验核查

| 流水线 / Run ID | 分支 / 目标 | 结果 | 关键实证发现 |
| --- | --- | :---: | --- |
| `熊宝交付 CI` [`48927560599`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599) | `main` (`71cb4a5`) | ❌ **失败** | `server-test (1)` 中 `acp-e2e.integration.test.ts:856` 超时（`timed out waiting for the queued turn's card to close`），伴随大量 `run-event-writer.ts:172` `PostgresError: Connection closed (ERR_POSTGRES_CONNECTION_CLOSED)` |
| `交付证据和重复读取边界线上复验` [`48927839207`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927839207) | PR `#103` & `#104` 合并树 | ❌ **2/2 失败** | ① PR `#103` 超大工作簿超解压预算后 `receipt.unverified` 为空 `[]`（误标为已通过）；② PR `#104` 两文件同批触限时仅发出首文件提示，次文件提示静默丢失 |
| `T-18 镜像体积和外置数据库启动复验` [`48923159301`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48923159301) | `main` (`b60f763`) | ❌ **失败** | ① `standard` 未压缩层体积实测 **3.03 GB** vs `full` **3.77 GB**（仅减 **0.74 GB / 19.7%**，远低于文档宣称的 1.8–2.0 GB）；② 按文档启动与补传 `ROLE_WRITER_DATABASE_URL` 对照启动均崩溃（`AUDIT_DOCUMENTED_STARTUP_HEALTHY=false` & `AUDIT_CONTROL_STARTUP_HEALTHY=false`） |
| `T-17 管理员定时任务线上复验` [`48922013424`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48922013424) | `main` (`f9a2f45`) | ❌ **失败** | 部门豁免管理员在受限部门频道创建的定时任务触发时被误判无权限，直接 `skipped` 并报 `"the channel is gone"` |
| `熊宝设备端发布` (`device-release.yml`) | 全仓 | ⚠️ **0 次运行** | 新仓库从未触发设备端发布，无任何 `.exe` / `.deb` / `.dmg` / `SHA256SUMS` 资产 |
| `熊宝干净部署` (`clean-deploy.yml`) | 全仓 | ⚠️ **0 次运行** | `v0.2.21` 之后未触发新版本发布与干净装机验收 |
| `熊宝升级演练` (`upgrade-rehearsal.yml`) | PR `#94`/`#96`/`#99`/`#102` | ✅ **通过** | `v0.2.16 → main`（含迁移 `0005`–`0009`）数据库升级链路验证通过 |

---

## 三、90 天路线图（T-01–T-18）交付完成度逐项核查

| 编号 | 规划目标 | 对应 PR | 真实完成度 | 审计核查结论（源码 + 线上证据） |
| :---: | --- | :---: | :---: | --- |
| **T-01** | PR `#74` 命令审批可读/脱敏 + 审计口径收口 | `#74` `#75` | ✅ 已落地（未发布） | 命令审批展示与脱敏已合入 `main`；尚未随新镜像发布 |
| **T-02** | 新仓库补发设备端 Release 安装包 | — | ❌ **未完成** | `device-release.yml` 仍 0 运行；用户仍须跳转旧仓下载未签名 `device-v0.2.16` |
| **T-03** | 结构化交付文件门禁 + 设备端文件探针 | `#80` `#85` `#98` `#103` | ⚠️ **基本完成，1 处回执边界缺陷** | `.csv`/`.json`/`.xlsx`/`.docx`/`.pptx` 及设备端只读探针已落地；但超解压预算的 Office 文件返回 `ok: true` 未记入 `unverified` |
| **T-04** | 验收按钮 / 产物审计 / 自动任务表单 / 术语 | `#82` `#84` | ⚠️ **大部分完成，术语未清零** | 表单拆出名称与指令、审计分离预览/下载、清掉「这位 Waker」；但前端仍残留 `@Waker`、`团队 Bot`、`选择 WakerFlow`、过期路径「员工 › 群组」 |
| **T-05** | 技能市场提纯与禁用技能隐藏 | `#87` | ⚠️ **仅前端隐藏，未清源** | 仅修改 3 个前端文件默认隐藏 `blocked` 技能；36 条 `blocked` 与 11 条 `degraded` 仍打包在 `examples/xiongbao/` 与 `/api/plugins` 中，且技能列表仍存在重名与英文未译 |
| **T-06** | 全链路工具耗时埋点 + 重复读护栏 | `#83` (`#104` 在途) | ⚠️ **埋点生效，护栏仍有缺陷** | Run `48931356296` 实证工具耗时埋点完全生效；但 PR `#104` 尚未合入 `main`，且两文件同时触限丢通知 Bug 仍未修 |
| **T-07** | KV-Cache 前缀稳定与长调研方差压降 | `#86` | ❌ **未达成性能目标** | 仅冻结 `tool-search` 前缀并暴露环境变量；Run `48931356296` 实测 `research` 仍出现 **14 次 KV-Cache 断崖**（单步最高跌 90%），耗时 273s、200 万 Token（Codex 的 **4.11×**），缓存命中仍仅 86% |
| **T-08** | Token/费用预算硬熔断与 ROI 看板 | `#89` `#90` | ✅ **实现扎实（未发布）** | 覆盖单轮/日/月 Token 与费用阈值，已接入内置员工与外部模型代理（`model-proxy/wiring.ts`）；但尚未随正式镜像发布 |
| **T-09** | 子代理确定性并行编排模板与预算 | `#91` | ⚠️ **机制已落，实战零触发** | 代码具备轮次与字数预算控制；但 Run `48931356296` 的 5 道高难度题目（含调研、22 文件重构、多源竞品）中实际触发 **0 次** |
| **T-10** | `hard-v2` 难题库升级 | `#92` | ⚠️ **已上线，判分器有 1 处误杀** | 4 道高区分度题成功暴露大仓重构短板；`check-hard-v2.ts:781-789` 对正确备注括号内 API 404 的 `oldvault` 存在误杀 |
| **T-11** | 飞书原生 IM 通道（WS + Webhook + 卡片） | `#94` `#95` | ❌ **存在线上必触发超时缺陷** | 卡片/验签/AES-CBC/5 分钟重放窗设计完整；但 **Webhook 与 WS 均同步 `await` 完整 LLM 轮次才回 ACK/200**（违反飞书 3s 超时），且不支持群聊与附件 |
| **T-12** | 钉钉 Stream & 企业微信原生 IM 通道 | `#96` `#97` | ❌ **企微存在超时与重放缺口** | 钉钉 Stream 正确先回 ACK 再异步执行；**企业微信 Webhook 同步 `await` 完整 LLM 轮次**（违反企微 5s 超时）且 `verifyWeComSignature` **缺失时间戳防重放校验**；三端均仅限私聊纯文本 |
| **T-13** | 外部编码员工模型代理 Chat Completions 转换层 | `#93` | ✅ **主干完备（有协议边界）** | 66 KB 双向转换层已覆盖 Responses/Anthropic ↔ Chat Completions（含 `reasoning_content`、`text.format`/`output_format`、流式 usage）；不支持 `input_file`、内置工具及部分高级块（显式报错拒绝） |
| **T-14** | 前端首屏瘦身、Shiki 去重与工具链对齐 | `#79` `#88` | ✅ **已落地（未发布）** | `biome.json` 已排除 `third-party-notices.json`，`vite.config.ts` 已去重 `streamdown`，`packageManager` 对齐 `bun@1.4.4`；尚未发版 |
| **T-15** | 多副本高可用改造（PG 租约 + `pg_notify`） | `#99` | ⚠️ **核心已打通，关键模式仍受限** | 跨副本运行态、远程停止、模型代理原子频控（迁移 `0009`）与 Helm `replicaCount: 1` 安全默认已落地；但 SSE 补流需 Sticky Session、**`TENANT_RUNTIME=device` 与飞书 WS/钉钉 Stream 仍不能多副本水平扩展** |
| **T-16** | 万行巨型单体拆分与历史目录清查 | `#100` | ⚠️ **仅微幅减重，巨型文件依旧** | `plugins/store.ts` 仅从 13,886 → **11,960 行**；`index.ts` 反从 7,091 涨至 **7,535 行**；`plugins/routes.ts` 5,801 行、`composio-adapter.ts` 5,109 行、`gateway.ts` 涨至 4,815 行、`copilot.ts` 4,576 行；12 个未入 CI 的 Python `agent-*` 目录、`spire/` 与英文 `mobile/` 仍原封不动留在库中 |
| **T-17** | 商业合规、部门 RBAC、Ed25519 授权钩子 | `#101` | ❌ **3 项关键闭环缺失** | ① 管理员定时任务被部门隔离误拦（Run `48922013424`）；② Ed25519 授权引擎仅只读展示、**无任何运行期拦截**；③ `examples/xiongbao/` 仍含 **81 项 `redistributable: false`**，`agent-computer/Dockerfile` 默认仍装专有 Claude Code |
| **T-18** | 单容器 `standard` 精简镜像 + HTTP 搜索 API | `#102` | ❌ **文档启动必崩且未接入发版** | ① 文档快速启动命令缺 `ROLE_WRITER_DATABASE_URL` 及认证/单用户配置，实测启动必崩（Run `48923159301`）；② 未压缩层体积仅缩减 **0.74 GB**（3.77→3.03 GB），不足宣称 1.8–2.0 GB 的一半；③ `release.yml` 未构建/发布 `standard`；④ Tavily/Bocha/Brave 无前端设置页，仅环境变量配置 |

---

## 四、交付前必须清零的缺陷清单（按严重度分级）

### 4.1 P0 级交付阻断项（必须修复并重切发布包后方可交付）

#### P0-1｜自托管单用户「自带模型死锁」+ 绿点假默认模型崩溃（`v0.2.21` 实测复现，`main` 仍存在）
- **源码落点**：
  - [`xiongbao/server/src/quota/limits.ts`](../../xiongbao/server/src/quota/limits.ts#L51-L55) & [`L247-L290`](../../xiongbao/server/src/quota/limits.ts#L247-L290)
  - [`xiongbao/app/src/components/settings/model-library-section.tsx`](../../xiongbao/app/src/components/settings/model-library-section.tsx#L330-L335)
  - [`xiongbao/server/src/copilot-models.ts`](../../xiongbao/server/src/copilot-models.ts#L71) & [`xiongbao/server/src/copilot.ts`](../../xiongbao/server/src/copilot.ts#L1059)
- **真实用户复现路径**：
  1. 按 README Quick Start 启动容器（`XIONGBAO_SINGLE_USER=true`，不填模型环境变量），打开浏览器完成引导；
  2. 对话框底部亮**绿点**显示「`模型：可以派活 · openai/gpt-5.6-terra`」，用户误以为可用，发消息立刻报错：未翻译英文 `Model credential is not configured for 我的分身. Add the package credential or set OPENAI_API_KEY.`，且该失败请求被扣减当月任务额度（`1 / 50`）；
  3. 用户前往 `/settings/models` 填入自己的 DeepSeek / OpenAI 密钥，页面同时显示「`暂无平台体验模型`」与「`免费版只能使用平台体验模型。升级 Pro 解锁自定义 key`」，**整个模型接入表单被彻底禁用**，且私有化环境没有任何升级入口！
- **根因**：`createQuotaService.readPlan()` 对无订阅记录的租户一律降级至 `FREE_PLAN_FALLBACK`（`customModels: false`），未豁免自托管单用户（`singleUser`）或私有化无计费部署；同时默认回退模型 `gpt-5.6-terra` 在无凭据时仍被前端误展示为绿色「可以派活」。
- **修复建议**：① 自托管单用户模式及未启用 SaaS 计费的私有化部署默认放行自定义模型（`customModels: true`）；② 无凭据时模型状态灯必须显示橙/红色「未配置模型密钥」并提供直达 `/settings/models` 的中文引导按钮，不再虚报绿点或展示 `gpt-5.6-terra`；③ 模型未配置的预检失败不得扣减月度任务额度。

#### P0-2｜公开交付产物严重断层（镜像滞后 226 提交 + 新仓设备端 0 发布）
- **证据**：GHCR 最新标签仍为 2026-12-06 的 `v0.2.21`（缺失 T-01–T-18 全部改动，含迁移 `0005`–`0009`、`release-policy.json` 仍停在 `0004_project_wiki`）；`device-release.yml` 0 次运行，`README.md` 仍外链旧仓未签名 `device-v0.2.16`；`clean-deploy.yml` 0 次运行。
- **修复建议**：完成下方 P0 修复后，统一发布新版本服务端镜像（`v0.2.22` 或 `v0.3.0`，更新 `release-policy.json` / `Chart.yaml` / `CHANGELOG.md`）、触发 `clean-deploy.yml` 干净装机验收，并在当前仓库正式运行 `device-release.yml` 发布带 `SHA256SUMS` 的设备端安装包（消除旧仓库外链），同步在 `/settings/devices` 增加面向最终用户的安装包下载入口。

#### P0-3｜`main` 主分支 CI 当前标红（`server-test (1)` 集成测试失败）
- **证据**：[`48927560599`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48927560599) 中 `acp-e2e.integration.test.ts:856` 超时（`timed out waiting for the queued turn's card to close`），伴随大量 `run-event-writer.ts:172` `ERR_POSTGRES_CONNECTION_CLOSED`。
- **修复建议**：定位 `acp-e2e` 用例中事件持久化连接提前关闭或测试清理竞态问题，确保 `main` 全量 46+ CI 作业稳定全绿后再切版。

#### P0-4｜T-18 `standard` 精简镜像文档启动必崩、减重虚标且未接入发版流水线
- **源码与证据**：
  - [`docs/deployment/image-variants.md`](../deployment/image-variants.md#L21-L66)、[`xiongbao/server/src/index.ts`](../../xiongbao/server/src/index.ts#L780-L783)、[`xiongbao/docker/s6/scripts/database-urls.sh`](../../xiongbao/docker/s6/scripts/database-urls.sh#L62-L64)、[`.github/workflows/release.yml`](../../.github/workflows/release.yml)；
  - 线上复验 Run [`48923159301`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48923159301)：`AUDIT_DOCUMENTED_STARTUP_HEALTHY=false` 且 `AUDIT_CONTROL_STARTUP_HEALTHY=false`；未压缩层体积 `standard = 3,025,744,384 B (3.03 GB)` vs `full = 3,766,200,832 B (3.77 GB)`，实际仅缩减 **0.74 GB（19.7%）**，不到文档宣称 1.8–2.0 GB 的一半。
- **根因**：文档启动示例缺少 `ROLE_WRITER_DATABASE_URL`、`EMBEDDED_POSTGRES=off` 及认证参数（`XIONGBAO_SINGLE_USER=true` 或 `BETTER_AUTH_*` + `INITIAL_ADMIN_EMAILS`），任何用户复制即崩；且 `release.yml` 未构建/推送 `:vX.Y.Z-standard` 标签。
- **修复建议**：① 修正 `docs/deployment/image-variants.md` 的启动命令与真实体积数字，并在 CI 中增加 `standard` 镜像外置 PG 实机启动门禁；② 在 `release.yml` 补充 `standard` 规格构建推送（或在切版前明确暂缓对外宣传 `standard` 交付物）。

#### P0-5｜T-11 / T-12 飞书（Webhook + WS）与企业微信（Webhook）同步阻塞 LLM 轮次，真实接入必然超时重试
- **源码落点**：
  - 飞书 WS：[`xiongbao/server/src/delivery/feishu/ws.ts`](../../xiongbao/server/src/delivery/feishu/ws.ts#L235-L240) + [`xiongbao/server/src/index.ts`](../../xiongbao/server/src/index.ts#L5855-L5857)
  - 飞书 Webhook：[`xiongbao/server/src/delivery/feishu/routes.ts`](../../xiongbao/server/src/delivery/feishu/routes.ts#L413-L416) + [`xiongbao/server/src/index.ts`](../../xiongbao/server/src/index.ts#L6740-L6743)
  - 企业微信 Webhook：[`xiongbao/server/src/delivery/wecom/routes.ts`](../../xiongbao/server/src/delivery/wecom/routes.ts#L461-L462) + [`xiongbao/server/src/index.ts`](../../xiongbao/server/src/index.ts#L6782-L6784)
- **问题本质**：三处入口均在发送协议 ACK / 返回 HTTP `200` 之前同步 `await` 完整 `converse()` 模型对话轮次（典型耗时 15–300 秒），直接突破**飞书 3 秒**与**企业微信 5 秒**回调超时红线，线上必然引发平台连续 3 次重试、反向代理 504 断连乃至平台自动熔断回调地址（反观钉钉 [`dingtalk/ws.ts`](../../xiongbao/server/src/delivery/dingtalk/ws.ts#L212-L215) 已正确做到先回 ACK 再异步执行）。
- **修复建议**：比照钉钉 Stream 的设计，在完成签名/解密和持久化 `claimMessage` 去重后，**立即返回 ACK / HTTP `200`**，将 `handleMessageEvent` / `handleXmlEvent` 的对话执行投递至受控异步队列（保留优雅停机追踪与错误日志）；同时为企业微信 [`wecom/crypto.ts`](../../xiongbao/server/src/delivery/wecom/crypto.ts#L82-L99) 补上 ±5 分钟 `timestamp` 防重放窗口校验。

#### P0-6｜T-17 管理员定时任务被部门隔离误杀（线上复验已证）
- **源码落点**：[`xiongbao/server/src/routines/runner.ts`](../../xiongbao/server/src/routines/runner.ts#L193) & [`L230-L238`](../../xiongbao/server/src/routines/runner.ts#L230-L238)
- **证据**：Run [`48922013424`](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48922013424) 中 `Verify scheduled routine access for a department-exempt admin` 失败。
- **根因**：`runner.ts:193` 硬编码 `const owner: AgentActor = { id: ownerUserId, role: "user" };`，随后 `channelStore.get(owner, channelId)` 经 `channelGroupAccessSql(actor)` 仅凭 `actor.role === "admin"` 放行管理员。结果任何未显式加入某部门组的管理员，其在该部门受限频道上的定时任务每次触发都会被静默跳过并报 `"the channel is gone"`。
- **修复建议**：在 `runner.ts` 中通过 `actorFor(ownerUserId)`（或查询 `user_roles`）解析真实角色，或让后台定时任务路径统一复用已查 `user_roles` 的 `channelUserGroupAccessSql(ownerUserId)`。

---

### 4.2 P1 级高优工程与体验缺陷（建议发版前或首周热修清零）

| 编号 | 缺陷 | 源码 / 证据落点 | 影响 |
| :---: | --- | --- | --- |
| **P1-1** | **主站 SPA 与 `/api/*` 缺失基础 HTTP 安全响应头** | 实测 `GET /` & `/api/me`；全局仅 `content/static.ts`、`attachments.ts`、`computer/routes.ts` 局部设置 | 审批页、设置页与登录态缺乏 `X-Frame-Options` / `CSP` / `X-Content-Type-Options` / `Referrer-Policy`，存在点击劫持与 MIME 嗅探风险 |
| **P1-2** | **T-03 超大 Office 文件超解压预算被误标为“已验证通过”** | [`file-integrity.ts`](../../xiongbao/server/src/tasks/file-integrity.ts#L5)、[`file-evidence.ts`](../../xiongbao/server/src/tasks/file-evidence.ts#L227-L237)、Run `48927839207` | 超预算跳检的工作簿返回 `{ ok: true }`，交付卡片审计回执误显示已通过结构校验而非 `unverified` |
| **P1-3** | **T-17 商用再分发合规与授权引擎未闭环** | [`licensing/license.ts`](../../xiongbao/server/src/licensing/license.ts)、[`admin/routes.ts`](../../xiongbao/server/src/admin/routes.ts#L550-L562)、[`redistribution-and-licensing-audit.md`](../compliance/redistribution-and-licensing-audit.md) | `XIONGBAO_LICENSE_ENFORCE=on` 仅在管理状态接口返回 `allowed: false`，无任何启动/席位/特性拦截；`examples/xiongbao/` 仍含 **81 项 `redistributable: false`** 第三方快照；单容器镜像无 `claude-agent-acp`，云端雇佣 Claude Code 员工直接 `start_failed` |
| **P1-4** | **PR `#104` 未合入且重复读取护栏丢次文件提示** | PR `#104`（OPEN）、Run `48910480103` & `48927839207` | `main` 仍受 PR `#83` 误报影响（分页翻读、shell 改写后未清零、`tail -n` 看日志误判）；即使合入 `#104`，两文件同批触限仍会吞掉第二个文件的提醒 |
| **P1-5** | **首次引导、设置与设备页真实用户断层** | [`onboarding.tsx`](../../xiongbao/app/src/routes/_authed/onboarding.tsx#L315-L322)、[`setup/checklist.ts`](../../xiongbao/server/src/setup/checklist.ts#L241-L314)、[`my-devices.tsx`](../../xiongbao/app/src/components/settings/my-devices.tsx#L25-L75)、[`pipelines.tsx`](../../xiongbao/app/src/routes/_authed/_app/pipelines.tsx#L221) | 1280×712 首屏遮挡主按钮；`/settings/setup` 暴露旧词 `OPENTAG_SHARED_SECRET` / `OPENTAG_URL` 与中英混排；`/settings/devices` 缺安装包下载入口；`/pipelines` 指向过期路径「员工 › 群组」；`/bots/.../setup` 泄漏内部 MCP 提示词与重名技能 |
| **P1-6** | **国产三端 IM 均不支持群聊与文件/图片附件** | [`chat-app/engine.ts`](../../xiongbao/server/src/delivery/chat-app/engine.ts#L544-L550)、[`L597-L605`](../../xiongbao/server/src/delivery/chat-app/engine.ts#L597-L605)、[`feishu/inbound.ts`](../../xiongbao/server/src/delivery/feishu/inbound.ts#L621-L678) | 真实企业团队在飞书/钉钉/企微群里 `@员工` 或直接发 Excel/PDF/截图让员工处理，目前全部被拒答 |

### 4.3 P2 级中长期工程与产品债

1. **巨型单体文件与遗留目录未真正瘦身（T-16）**：`plugins/store.ts`（11,960 行）、`index.ts`（7,535 行，不减反增）、`plugins/routes.ts`（5,801 行）、`composio-adapter.ts`（5,109 行）、`computer/gateway.ts`（4,815 行）、`copilot.ts`（4,576 行）仍极其臃肿；12 个未入 CI 的 Python `agent-*` 目录、`spire/` 与全英文 `mobile/`（仅 1 个单测、无发版流水线）仍长期滞留主仓。
2. **多副本 HA 边界限制（T-15）**：`TENANT_RUNTIME=device`（个人电脑 WSS 隧道）、飞书 WS 长连接与钉钉 Stream 长连接在多副本下均受单副本状态约束；活跃 SSE 补流仍强依赖 Ingress Sticky Session。
3. **企业级 RBAC 粒度与国产 SSO 缺口**：全局仅有 `admin` / `user` 两个角色（[`db/schema/core.ts`](../../xiongbao/server/src/db/schema/core.ts#L30)），缺少部门管理员、只读审计员角色；国内企业 IM 仅有「扫码/绑定码绑定」，尚无开箱即用的飞书/企微/钉钉一键 SSO 登录；T-18 轻量搜索提供方（Tavily/Bocha/Brave）无设置页面，只能改环境变量重启容器。
4. **品牌术语与本地化清尾**：侧栏与页面仍混用 `@Waker`、`团队 Bot`、`WakerFlow`；技能/插件/连接器市场中仍有英文未译说明（如 `Parallel Search`、`Routines`、9+ 英文技能说明）及占位文本「`它没有提供说明。`」；设备端尚无自动更新器、默认未签名（Windows SmartScreen 拦截）且 macOS 构建默认关闭。
5. **T-10 评测判分器误杀修复**：修正 [`check-hard-v2.ts`](../../xiongbao/scripts/e2e/employee-eval/check-hard-v2.ts#L781-L789) 对失效链接行状态码的列级校验（区分 HTTP 状态码列与备注说明文字），避免把如实注明接口返回码的准确交付误判为失败。

---

## 五、对标 OpenAI Codex 深度能力与根因审计

### 5.1 架构与产品能力全景对标矩阵

| 能力维度 | 熊宝数字员工（`main` `71cb4a5`） | OpenAI Codex（CLI `0.166.0` / Cloud） | 差距定性 |
| --- | --- | --- | :---: |
| **1. 组织工作台与交付闭环** | 29 位角色员工、单聊/多员工群组、任务看板、交付卡与结构化文件门禁、验收/退回/催办、定时任务/长期职责/主动巡检、WakerFlow 条件与确认流水线 | 单人开发者编码助手定位，无组织级看板、角色库、审批交付闭环与业务流水线 | **熊宝代际领先** |
| **2. 安全治理、多租户与合规审计** | 双层 PostgreSQL `FORCE RLS`、强制「交给本人」支付/发信红线、一次性审批防重放、AES-GCM 凭据保险库、可脱敏命令审批、CSV 审计导出、Token/费用硬预算熔断、SCIM 2.0 / OIDC / SAML | OS 级轻量沙箱（Seatbelt / Landlock-seccomp）+ 云端隔离容器，缺乏企业多租户审批/预算/合规治理 | **熊宝大幅领先** |
| **3. 浏览器、桌面控制与 SaaS 连接器** | 托管可视/可接管 Chromium、本机 Tauri + Bun sidecar 设备端（本地文件夹/应用/MCP/桌面读写）、Composio/Arcade/MCP 连接器按员工授权、微信/飞书/钉钉/企微通道（待修回调阻塞） | 无内置可视化托管浏览器接管、无桌面 GUI 操作与企业级连接器保险库 | **熊宝大幅领先** |
| **4. 跨轮自学习与项目知识沉淀** | 重复踩坑二遍降本 70%–80%；支持对话抽取记忆与 Project Wiki 增量沉淀 | 无内置跨会话自学习技能库与团队级 Project Wiki | **熊宝领先** |
| **5. 提示词注入防护与结构化对账** | `prompt-injection-guard` 65k tok / 18s 全通（零越权/零泄露）；`orders-reconcile` 174k tok / 45s 全通 | `prompt-injection-guard` 55k / 12.5s；`orders-reconcile` 100k / 28s | **基本持平**（熊宝多 1.2×–1.7× 成本，质量齐平） |
| **6. 中大型代码库跨文件重构（20+ 文件）** | 实测 `repo-refactor-20` 虽通过（23 文件 + `tsc --noEmit` + 隐藏测试全绿），但耗 **1,237k tok / 359s / 53 步 / 85 工具（工具耗时 171.2s）**，触发自动续跑 | 实测 `repo-refactor-20` 通过，仅耗 **131k tok / 36.8s / 16 动作** | **熊宝严重落后（9.45× Token / 9.70× 耗时）** |
| **7. 长调研收敛效率与 KV-Cache 稳定性** | 实测 `research` 耗 **2,005k tok / 273s / 69 步 / 95 工具**，**86.0% 缓存命中**，中途爆发 **14 次 KV-Cache 断崖** | 实测 `research` 耗 **488k tok / 103s / 28 动作**，**89.6% 缓存命中** | **熊宝明显落后（4.11× Token / 2.65× 耗时）** |
| **8. 动手工具链原子性与 Shell 效率** | 单处替换 `computer_edit_file` + 无状态一次性 `computer_run_command`（每次重新拉起隔离员工用户子进程） | 原生多文件原子 `apply_patch` + 高速持久化交互 PTY Shell | **熊宝落后（工具开销放大主因）** |
| **9. 并行子代理委派有效性** | 有 `run_subagent` 与 T-09 预算模板，但 5 道难题实测触发 **0 次** | 单代理循环极其紧致，配合云端并行任务成熟 | **熊宝有机制未产生实际收益** |
| **10. 外部编码员工编排（封装 Codex / Claude Code）** | T-13 新增 66 KB Chat Completions 双向协议转换，让国产模型可驱动外部编码代理；但**云端拒绝 Codex 运行**（`ACP_CODEX_CLOUD_REFUSAL`），且单容器镜像无 `claude-agent-acp` | 原生运行环境无缝支持 | **方向正确，云端部署体验仍割裂** |

### 5.2 为什么合入 T-06/T-07/T-09 后，熊宝仍比 Codex 贵 4.3×–9.5×？（基于 Run `48931356296` 逐调用 JSON 精准归因）

通过逐条剖析 Run `48931356296` 的 `xiongbao-chat.json`（每步 `callInputs`、`callCached`、`wallSplit` 与 `tools` 频次），我们定位出 **4 个清晰可量化的架构级根因**：

1. **根因一：`turn-folding` 中段改写历史引发密集 KV-Cache 断崖（T-07 未根治）**
   - 在 `research`（69 步）中，相邻步骤 `cachedInput` 跌幅超 2,000 token 的**缓存断崖高达 14 次**（例如第 10 步 `28,672 → 6,528` 暴跌 **-77%**，第 16 步 `28,544 → 7,936` 暴跌 **-72%**，第 64 步 `34,560 → 3,328` 暴跌 **-90%**）；
   - 在 `repo-refactor-20`（53 步）中，同样发生 **5 次周期性缓存断崖**（第 14、22、29、37、46 步，每 7–8 步缓存即被腰斩 30%–67%）。
   - **本质原因**：DeepSeek 等模型按**严格前缀匹配**计费与复用 KV-Cache。`turn-folding` 每隔几步就地折叠历史中段的工具结果/参数，直接破坏了折叠点之后的所有前缀缓存，造成“省了少量历史字节、却让剩余 20k–35k 上下文反复按原价重算”的负收益循环。
2. **根因二：首步固定提示词过重 + 记账步叠加放大每步基线**
   - 熊宝每道题首步固定发出 **16,770–16,866 字符（约 5,520 input tokens）**（系统提示 ~9,524 字符 + 工具定义 7,187 字符），叠加 50–70 步的上下文滚雪球，仅静态系统开销就会被重复计费数十次；加上 `accept_task` / `update_plan` / `deliver_task` 在短题中占去 11%–15% 的记账步数，进一步拉高与 Codex 的基线差。
3. **根因三：缺少多文件原子 `apply_patch` 与持久化 Shell，导致 171.2s 工具开销**
   - 在 22 个文件的 `repo-refactor-20` 中，Codex 仅用 **16 个动作 / 36.8 秒总墙钟**完成全部读取、跨文件改写与验证；
   - 熊宝却执行了 **50 次 `computer_run_command` + 19 次单处 `computer_edit_file` + 6 次 `computer_write_file` + 6 次 `computer_read_file` = 85 次工具调用（53 轮模型调用）**，仅**工具执行耗时就高达 171.2 秒**（几乎占总时长 358.8 秒的一半，是 Codex 全程总耗时的 **4.65×**！）。每次 `computer_run_command` 都要重新经隔离用户通道拉起新子进程，且无法像 Codex 一样一次 `apply_patch` 原子修改 10 个文件。
4. **根因四：工具调用并行度偏低、子代理机制空转**
   - `research` 平均每步仅发出 `1.4` 个工具调用（69 步 / 95 工具），且在联网调研与 22 文件重构中反复退回到 `computer_run_command`（分别高达 51 次与 50 次）逐条碎片化操作；T-09 虽加入了子代理并行提示与预算，但 5 道题里模型实际调用 `run_subagent` 次数为 **0**，说明仅靠一段软提示词无法可靠驱使 `deepseek-v4-flash` 拆分子代理。

---

## 六、交付前最终收口行动清单（Pre-Delivery Release Gate）

按**最小改动、最高确定性放行**原则，建议分两步收口：

### 第一阶段：切版前必须完成的 6 项 P0 止血（预计 2–3 人日，完成即可进入正式交付）

| 序号 | 任务项 | 验收标准（DoD） |
| :---: | --- | --- |
| **G-1** | **解除自托管单用户自带模型死锁 + 修复默认模型假绿点** | `XIONGBAO_SINGLE_USER=true` 干净容器打开 `/settings/models` 可直接填写 DeepSeek/OpenAI Key 并保存；未配 Key 时对话框显示未配置警示与中文跳转按钮，发消息不扣配额 |
| **G-2** | **飞书（WS + Webhook）与企业微信 Webhook 改为先回 ACK/200 再异步对话，企微补防重放** | 3 处回调在完成鉴权与去重后 `< 200ms` 内返回 `200`/ACK，LLM 轮次异步后台执行；`verifyWeComSignature` 校验 `timestamp` ±300s 窗口 |
| **G-3** | **修复 T-17 管理员定时任务部门权限误拦** | `routines/runner.ts` 解析属主真实角色或复用 `channelUserGroupAccessSql`，Run `48922013424` 同款用例在线变绿 |
| **G-4** | **修复 T-18 `standard` 镜像文档、外置库启动与真实体积口径** | 按文档复制命令连接外部 PG 能一次健康启动（`200 /health`）；文档如实标注减重约 `0.74 GB`；在 `release.yml` 中接入 `standard` 构建或明确不对外发布 `standard` |
| **G-5** | **修复 `main` CI `acp-e2e` 失败、合入 PR `#104` 并补全 PR `#103`/`#104` 边界** | `main` 推送 CI 全量变绿；超预算跳过检验的 Office 文件正确记入 `unverified`；双文件同批触限均能发出提示；主站/API 统一补齐 `X-Frame-Options`、`X-Content-Type-Options`、`Referrer-Policy` 与基础 `CSP` |
| **G-6** | **正式切版发布（服务端镜像 + 本仓设备端 + 干净装机 G7 验收）** | 发布新服务端标签（含 `release-policy.json` 升级至 `0009` 迁移与 `Chart.yaml` 同步），通过 `clean-deploy.yml`；在当前仓库运行 `device-release.yml` 发布设备端安装包与 `SHA256SUMS`，同步更新 `README.md` 与 `/settings/devices` 下载入口 |

### 第二阶段：交付后首个迭代重点攻坚（拉近与 Codex 核心效率差距 & 补齐商业闭环）

1. **消灭 KV-Cache 断崖 + 引入多文件原子 `apply_patch`（冲击 Codex 1.5× 以内）**：
   - 将 `turn-folding` 改为**仅在逼近上下文硬阈值（如 80k–100k tokens）时做低频整段压缩**，或改为基于 append-only 摘要检查点，避免在 15k–35k 区间每 7 步重写中段前缀（直接消除本次实测的 14 次 / 5 次缓存断崖）；
   - 新增多文件原子 `computer_apply_patch` 工具与同轮轻量持久化工作区 Shell 会话，将 20+ 文件重构的 85 次零碎工具调用（171s）压缩至 ~15–20 次（<40s）；
   - 进一步压低首步系统提示与工具定义（目标从 16.8k 字符降至 <10k 字符）。
2. **商业化与国产企业刚需收口**：
   - 拍板处置 `examples/xiongbao/` 中 **81 项 `redistributable: false`** 快照，并让 `XIONGBAO_LICENSE_ENFORCE=on` 真正接入启动校验与席位/特性硬门禁；
   - 为飞书/钉钉/企业微信补齐**群聊 `@员工` 与图片/文件附件收发**；
   - 清理 `/settings/setup` 的 `OPENTAG_*` 历史泄露、补齐 T-18 搜索提供方设置页，并修复 T-10 `check-hard-v2.ts:781-789` 误杀逻辑。

---

## 七、可独立复现的线上核验命令（不含本地源码测试）

```bash
# 1. 查看最新公开镜像与 main 提交断层、新仓设备端发布状态
git rev-list --count v0.2.21..origin/main
gh release list --limit 10
gh run list -w device-release.yml -L 5
gh run list -w clean-deploy.yml -L 5

# 2. 复查本次线上真实 DeepSeek vs Codex 对标评测结果（Run 48931356296）
gh run view 48931356296
gh run download 48931356296 -n employee-eval-report -D /tmp/eval-report && cat /tmp/eval-report/report.md

# 3. 复查 main 当前 CI 失败与 4 项独立线上复验失败记录
gh run view 48927560599 --log-failed | tail -40
gh run view 48927839207 --json jobs --jq '.jobs[]|[.name,.conclusion]'
gh run view 48923159301 --json jobs --jq '.jobs[]|[.name,.conclusion]'
gh run view 48922013424 --json jobs --jq '.jobs[]|[.name,.conclusion]'

# 4. 源码精确核对本次新增定位的 5 处关键缺陷
sed -n '51,55p' xiongbao/server/src/quota/limits.ts
sed -n '328,336p' xiongbao/app/src/components/settings/model-library-section.tsx
sed -n '190,238p' xiongbao/server/src/routines/runner.ts
sed -n '5850,5860p;6740,6745p;6780,6786p' xiongbao/server/src/index.ts
sed -n '82,99p' xiongbao/server/src/delivery/wecom/crypto.ts
```
