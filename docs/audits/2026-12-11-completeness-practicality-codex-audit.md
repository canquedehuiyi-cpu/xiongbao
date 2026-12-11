# 熊宝数字员工（xiongbao）工程完整性、实用性与 Codex 能力对标审计报告

- **审计对象**：`canquedehuiyi-cpu/xiongbao`（`main` 分支 `d101735`，已发布最新稳定版 `v0.2.21`）
- **审计与验证环境**：云端 Linux（Ubuntu 24.04 x86_64，8 GB RAM，Docker 29.10.0，Bun 1.4.4 / 1.2.14，Python 3.12，`gh` CLI 直连 GitHub）
- **审计日期**：2026-12-11
- **审计原则**：所有结论均基于源码直读、云端本地实测构建与测试、公开 GHCR 发布镜像实机拉起验证，以及 GitHub Actions 实时流水线与同模型对标评测产物；未实测项均明确标出。
- **适用对象**：本报告已获项目负责人确认，提交至仓库供服务本项目的 **Claude Code** 与 **Codex** 独立复核、验证并按优先级认领整改。

- **修订记录（2026-12-11 复核修订）**：吸纳 Codex 复核意见，修正三轮调研评测的精确 `head_sha`（均为 `b1023f2`，早于 PR `#70` 合入），并区分 `third-party-notices.json`（已在 `about.tsx` 懒加载）与首屏入口产物；同时标注 PR `#73`（自动任务专属对话）与 PR `#76`（文档版本同步、CI 防漂移与 Helm 默认单副本）已于同日合入 `main`。

---

## 一、核心结论摘要（Executive Summary）

| 审计维度 | 综合评级 | 一句话定性 |
| --- | :---: | --- |
| **工程完整性** | **A-（高完成度，局部债重）** | 139 万行代码、测试/生产比 1.25×、46 项 CI 全绿、安全与 RLS 架构极其扎实；审计基线 `d101735` 存在**公开 Quick Start 断链（404 / manifest unknown，PR `#76` 已修复文档与 Helm 默认值，设备端新仓发布仍待补）**、单体巨型文件（单文件最高 13,886 行）、前端主包膨胀（3.32 MB）与 12 个未入 CI 的历史 Python harness 残留。 |
| **产品实用性** | **B+（骨架完备，临门一脚有阻塞）** | 单容器 25 秒冷启、490 MiB 闲置内存、29 名内置中文员工、完整审批/审计/RLS/WakerFlow/设备端/项目说明书体系已可用；但设备端安装包在新仓库缺失、单容器默认无搜索/渲染、43.1% 技能包受阻或降级、多副本与国内主流 IM（飞书/企微/钉钉）尚未打通。 |
| **对比 Codex 能力** | **办公与治理领先，长链路稳定性与大型工程编码仍落后** | 同模型（`deepseek-v4-flash`）下，短办公/单文件改代码/Office 交付/计划可见/交付卡片/安全治理/重复任务自学习均已持平或领先 Codex；在同提交 `b1023f2`（PR `#70` 合入前）的三次调研实测中最好样本已反超 Codex（498k vs 617k token），但**同版本方差达 6.6×（PR `#70` 后的收益与稳定度仍需在含 `#70` 的固定提交复测）、缓存命中率低 6–11 个百分点、子代理几乎未稳定生效**，且现有代码题夹具仅 1–5 个微文件，尚不足以证明大型代码库工程能力已追平 Codex。 |

> [!CAUTION]
> **立即可复现的 3 项 P0 级落地阻塞（实测已证）**
> 1. **首页与部署手册快速上手命令全线 404**：[README.md](../../README.md#L12-L93) 仍写死 `v0.2.13`，实测 `docker manifest inspect ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.13` 返回 `manifest unknown`，下载 `.env.delivery` 返回 `HTTP/2 404`；[deployment-xiongbao.md](../../xiongbao/docs/deployment-xiongbao.md#L32-L44) 的 Compose 示例写死 `v0.2.17`，同样 `HTTP/2 404`（新仓库 tag 从 `v0.2.18` 起）。
> 2. **新仓库完全缺失设备端 Release 安装包**：[README.md](../../README.md#L13) 指引用户从 GitHub Releases 下载 `device-v0.2.4-rc.1`（`.exe`/`.deb`），但 `canquedehuiyi-cpu/xiongbao` 的 Releases 列表仅有 `v0.2.18`–`v0.2.21` 服务端发布（且仅含 `container-images.json`），没有任何设备端安装包，导致依赖设备端的 `TENANT_RUNTIME=device`、项目说明书与本地 Codex 员工流程对新用户中断。
> 3. **Helm Chart 默认多副本与服务端单副本实现冲突**：[charts/xiongbao/values.yaml](../../xiongbao/charts/xiongbao/values.yaml#L27) 默认 `replicaCount: 2`，但 [delivery-checker.ts](../../xiongbao/server/src/tasks/delivery-checker.ts#L71-L79) 明确注释「运行中」状态仅限单进程可见，双副本下巡检器会误判空闲并抢占 `active_run_ref` 导致原交付被拒；同时模型代理限流/撤销（[外部编码员工模型代理规格](../specs/2026-11-19-external-coding-employees-model-proxy.md#L98-L140)）与停止按钮同样是进程内状态。

---

## 二、云端实测验证总账（Evidence Ledger）

以下所有命令均在本次审计的云端环境实际执行，未做任何源码修改：

### 2.1 静态检查、类型检查与构建实测

| 验证项 | 执行命令 / 范围 | 实测结果 | 关键发现 |
| --- | --- | :---: | --- |
| 依赖冻结安装 | `bun install --frozen-lockfile` | **通过**（1,308 包，75.21s） | 锁文件完整一致 |
| Workspace 类型检查 | 6 个 workspace：`shared` / `toolkit` / `worker` / `runner` / `server` / `app`（Bun 1.4.4） | **6/6 通过**（0 错误） | **发现内存瓶颈**：`server` 与 `app` 均超过 Node 默认 2 GB V8 堆限制（`server` 在 2,041 MB OOM；`app` 峰值 ~2.7 GB），需设 `NODE_OPTIONS=--max-old-space-size=4096` |
| 服务端测试类型检查 | `bun run typecheck:tests`（`server/tsconfig.tests.json`） | **通过**（0 已知/新增错误） | [typecheck-baseline.txt](../../xiongbao/server/tests/typecheck-baseline.txt) 已清零债务，但检查峰值内存达 **~3.4 GB** |
| Biome 静态检查 | `bunx biome lint --error-on-warnings --diagnostic-level=warn .` | **0 代码错误 / 1 警告**（4,360 文件） | **发现配置缺口**：`generate:app-config` 生成的 `app/src/lib/generated/third-party-notices.json`（1.8 MiB）未加入 [biome.json](../../xiongbao/biome.json#L4-L15) 忽略列表，超 1.0 MiB 上限触发警告（CI 仅因在 `typecheck` 前跑 lint 而未暴露） |
| 生产构建 | `app`（Vite 7.3.6）、`worker`、`runner` | **通过**（`app` 1m 21s） | **发现显著包体积与重复打包问题**：主入口 chunk `index-*.js` 达 **3,316.77 kB（gzip 985.38 kB）**；所有 Shiki 语法高亮语言 chunk 均被**重复打包两份**（如 `cpp` 626 kB + 785 kB、`emacs-lisp` 780 kB + 790 kB、`typescript` 181 kB × 2）。注：`third-party-notices` 静态产物虽占 **1,899.42 kB**，但源码 [about.tsx](../../xiongbao/app/src/routes/_authed/settings/about.tsx#L51-L82) 已采用动态按需加载，不计入首屏入口包 |

### 2.2 自动化测试套件实测（云端本地 + GitHub Actions）

| 测试套件 | 运行环境 | 通过 / 总数 | 备注 |
| --- | --- | :---: | --- |
| `scripts/cloud-dev/tests`（Python unittest） | 云端 VM（Python 3.12） | **330 / 330**（3.71s） | 零外部依赖、全绿 |
| `scripts/ci/*.test.mjs`（9 个工作流与分片清单测试） | 云端 VM（Bun 1.4.4） | **133 / 133**（2,059 断言） | 确认分片清单无漂移；需 Bun ≥ 1.3（旧版 Bun 1.2.14 缺 `Bun.YAML.parse`） |
| `toolkit/tests`（运行时核心：折叠/收口/失诺/审批/租约） | 云端 VM（Bun 1.4.4） | **375 / 375**（24 文件，21.70s） | 零失败 |
| `./shared/`（共享协议/提示词/工具名/子代理） | 云端 VM（Bun 1.4.4） | **328 / 328**（28 文件，0.48s） | 零失败 |
| `worker/tests`（例行任务守护进程） | 云端 VM（Bun 1.4.4） | **28 / 28**（3 文件，2.43s） | 零失败 |
| `runner/tests`（设备端协议/桌面/浏览器/ACP/sidecar 编译） | 云端 VM（Bun 1.4.4） | **502 / 502**（36 文件，105.18s） | 含真实 `bun build --compile` 探针 |
| `desktop-device/tests`（Tauri 设备壳） | 云端 VM（Bun 1.4.4） | **66 / 66**（10 文件，0.65s） | 零失败 |
| `tools/port-capabilities`（技能/连接器迁移与审计工具） | 云端 VM（Bun 1.4.4） | **318 / 318**（13 文件，2.28s） | 零失败 |
| `tests/` 仓库不变量（9 个核心文件：发布策略/Compose/品牌词/镜像/s6） | 云端 VM（Bun 1.4.4） | **87 / 87**（2 skip） | 并发负载下 3 个全仓扫描文件超时，单独复跑 45/45 全绿（16.98s） |
| `app` 分片 1/6（114 个前端组件/页面测试） | 云端 VM（Bun 1.4.4） | **922 pass / 2 skip**（5,777 断言） | 5 条在并发 Vite 构建时触发 5000ms 超时 |
| GitHub Actions `熊宝交付 CI`（`main` `d101735`，run `48723291248`） | GitHub 托管 Linux/Windows/macOS | **46 / 46 Job 全绿** | 含 6 片 `server-test`（pgvector/pg17）、6 片 `app-test`、G4/G5/G6/G7/G8 E2E、Docker 镜像冒烟、Win/Linux 干净装机验收 |

### 2.3 公开镜像实机部署验证（`ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.21`）

在云端 VM 独立临时目录与端口（`127.0.0.1:13772`）按交付流程实测拉起 `v0.2.21`（`sha256:782de23ca5e6cc797f17e8f811105421fbf57dbe166c747f659eb57fc9a0ed52`）：

- **镜像体积**：未压缩 **5.32 GB**（`5,322,548,171` 字节，`linux/amd64`）——冷拉取对中小带宽主机偏重。
- **冷启与迁移**：内嵌 PostgreSQL 16 + pgvector + 自动迁移 + `agent-computer` + Hono 服务端在约 **25 秒**内就绪。
- **安全基线实证**：启动日志打印 `migrate: xiongbao_app password installed; NOSUPERUSER NOBYPASSRLS`，确认运行期无法绕过 RLS；单容器共享电脑模式明确打印隔离风险警告。
- **接口与内容实证**：
  - `GET /health` → `200 {"status":"ok"}`
  - `GET /` → `<title>熊宝数字员工 · xiongbao work</title>`（历史英文标题已修复）
  - `GET /api/me` → 单用户 `admin@xiongbao.local`（`onboarding.completedAt: null`）
  - `GET /api/capabilities` → `mode: "local"`, `durableHistory: true`, `generativeUi: true`, `wakerflowAutomations: true`, `chatServerComputerTools: true`, `memory: true`
  - `GET /api/agents` → 预置 **29 位中文员工**（5 位核心员工 + 23 位角色/专家员工 + 1 位个人分身「我的分身」）
  - `GET /api/tasks` → `200 {"tasks":[]}`
- **运行时资源占用**：空载 `CPU 9.68%`、内存仅 **490.4 MiB**（含 PG + 电脑服务 + API 进程），运行态内存控制优秀。

---

## 三、工程完整性深度审计

### 3.1 代码规模、结构与架构亮点

- **总体规模**：共 **4,304 个代码文件、1,390,040 行代码**（生产代码 2,086 文件 / 617,672 行；测试代码 2,218 文件 / 772,368 行，**测试/生产行比 1.25×**）。
- **低债务信号**：全仓核心源码仅 4 处 `TODO/FIXME/not implemented` 标记；服务端测试类型检查基线已清零（0 债务）；数据库具备 83 个 schema 模块、收口后的 `0000_baseline.sql` + 4 条带显式回滚块的增量迁移（`0001`–`0004`）。
- **清晰分层与防御性设计**：
  - [biome.json](../../xiongbao/biome.json#L40-L105) 用 `noRestrictedImports` 强制 `toolkit` 独立于 `server`/`drizzle-orm`/`hono`，运行时核心高度可测。
  - [tenant/context.ts](../../xiongbao/server/src/tenant/context.ts#L17-L36) 强制所有数据库读写位于 `AsyncLocalStorage` 租户帧内，帧外无条件抛 `TenantContextError`，配合 PostgreSQL `FORCE ROW LEVEL SECURITY` 四策略读写分离（[rls-role.ts](../../xiongbao/server/src/db/rls-role.ts)）构成真双层隔离。
  - [outbound-guard.ts](../../xiongbao/server/src/net/outbound-guard.ts) 实现了完整的 SSRF 防护（全 A/AAAA 解析校验、拒绝云元数据/内网、禁 3xx 跳转、诚实文档化 DNS Rebinding 边界）。
  - 9 条 GitHub Actions 流水线覆盖交付 CI、干净部署验收、升级演练（v0.2.16 → HEAD）、多端设备构建、模型 E2E 计量对账与三方评测。

### 3.2 工程完整性缺陷与技术债清单

| 级别 | 类别 | 具体缺陷与源码落点 | 影响 |
| :---: | --- | --- | --- |
| **P0** | 发布/文档断链 | [README.md](../../README.md#L12-L146)（`v0.2.13`）、[deployment-xiongbao.md](../../xiongbao/docs/deployment-xiongbao.md#L32)（`v0.2.17`）、[delivery.env.example](../../xiongbao/docker/delivery.env.example#L7-L8)（`v0.2.13`）均指向新仓库不存在的 tag；且 `device-v0.2.4-rc.1` 未在新仓库 Releases 发布 | 新用户复制命令即报错，首次体验完全阻塞 |
| **P1** | 单体巨型文件（可维护性） | [server/src/plugins/store.ts](../../xiongbao/server/src/plugins/store.ts)（**13,886 行**）、[server/src/index.ts](../../xiongbao/server/src/index.ts)（**7,091 行**）、[server/src/plugins/routes.ts](../../xiongbao/server/src/plugins/routes.ts)（**5,802 行**）、`composio-adapter.ts`（5,109 行）、[copilot.ts](../../xiongbao/server/src/copilot.ts)（4,778 行）、`computer/gateway.ts`（4,645 行）、`channels/group.ts`（3,419 行）、`chat-transcript.tsx`（3,084 行）、`tenant-package.ts`（3,026 行） | `tsc` 内存超 2–3.4 GB；AI 编码代理（Claude Code / Codex）与人类开发者修改冲突率高、上下文消耗大 |
| **P1** | 工具链与版本漂移 | `package.json`（`bun@1.4.3`）、[Dockerfile](../../xiongbao/Dockerfile#L21)（`oven/bun:1.4.3`）与 [ci.yml](../../.github/workflows/ci.yml#L51)（`bun 1.4.4`）不一致；[charts/xiongbao/Chart.yaml](../../xiongbao/charts/xiongbao/Chart.yaml) 仍停在 `version: 0.2.0` / `appVersion: "1.0.0"`；`biome.json` 未排除 `third-party-notices.json`；`typecheck` 脚本未配置 Node 堆内存 | 本地与 CI 环境易出现隐性差异与 OOM 失败 |
| **P1** | 死代码与未闭环子项目 | 仓库保留 12 个未入 CI 的 Python `agent-*` 示例目录（`agent-adk`、`agent-ag2`、`agent-agno`、`agent-crewai`、`agent-langroid`、`agent-llamaindex`、`agent-microsoft`、`agent-pydantic-ai`、`agent-strands`、`agent-antigravity`、`agent-langgraph-agui`、`agent-claude-sdk`）及 `spire/`；[mobile/](../../xiongbao/mobile/app/index.tsx) 仅跑 `typecheck`、仅 1 个单测、全英文未本地化、无发布流水线；`knowledge.yaml` 的云盘声明被校验但无消费者（[architecture.md](../../xiongbao/docs/architecture.md#L378)） | 仓库噪音大、误导维护者与用户预期 |
| **P1** | 前端包体积与重复打包 | Vite 生产构建主入口 `index-*.js` 达 **3.32 MB（985 KB gzip）**，`lucide-react` 564 KB，所有 Shiki 语言文法 chunk 重复产出两份（注：`third-party-notices` 1.90 MB 已在 [about.tsx](../../xiongbao/app/src/routes/_authed/settings/about.tsx#L51-L82) 动态懒加载，属静态产物而非首屏入口加载；优化时应以 `index.html` 与构建清单的实际首屏依赖为准） | 首屏入口包偏重且静态产物体积与构建耗时放大 |
| **P2** | 技能与连接器合规/可用率 | [examples/xiongbao/tool-ref-audit.md](../../xiongbao/examples/xiongbao/tool-ref-audit.md#L11) 显示 109 条内置技能中仅 62 条 `full`（56.9%），11 条 `degraded`（缺 `assets/`/`references/`）、**36 条 `blocked`（33.0%）**；[capability-lock.yaml](../../xiongbao/capability-lock.yaml#L35-L45) 中 532 条市场条目含 `license: "unspecified", redistributable: false`；`agent-computer` 预装的 Claude Code 为 Anthropic 专有许可（[spec §8.2](../specs/2026-11-19-external-coding-employees-model-proxy.md#L183)） | 商用/公开再分发前存在版权合规风险，近半技能开箱不可跑或降级 |
| **P2** | 术语与文案零星残留 | [automations/waker-executor.ts](../../xiongbao/server/src/automations/waker-executor.ts#L43) 仍输出已停用术语 `"这位 Waker 已暂停..."`（违反 [CONTEXT.md](../../CONTEXT.md#L9)） | 界面/回执口径不统一 |

---

## 四、产品实用性与真实落地瓶颈审计

### 4.1 已经具备高实用价值的成熟能力

1. **真正可私有化落地的「数字员工工作台」**：区别于裸聊天框或纯开发者 CLI，熊宝打通了**单聊/群组、任务看板、交付闭环（接活→计划→交付卡片→验收/退回→催办/逾期）、定时任务/长期职责/主动巡检、WakerFlow 可视化条件/确认流水线、个人记忆与对话自学习、项目说明书（Project Wiki）**。
2. **企业级安全与合规底线**：支付/改密/对外发布强制「交给本人」（无总是允许）、一次性审批防重放、凭据 AES-GCM 保险库加密不回显、PostgreSQL 双层 RLS、完整 CSV 审计导出（带公式注入防护）与 `initiator_kind` 区分无人值守动作。
3. **双执行面（云电脑 + 本机设备端）**：既可免配对在云端跑浏览器/Shell/文档工具链，又可通过 Tauri + Bun sidecar 设备端（出站 WSS）操作用户本机目录、应用、MCP 与桌面，且支持实时画面接管与只读断连不暂停。
4. **原生封装 Claude Code / Codex 模型代理**：员工可直接借用熊宝配置的模型（如 DeepSeek），密钥不出服务端，统一进 `model_token_calls` 计量与配额。

### 4.2 影响真实生产实用性的 8 大瓶颈（含与在途 PR #72/#73/#74 的交叉核对）

| # | 实用性瓶颈 | 代码/实测证据 | 修复状态（审计基线 `d101735` / 修订日追踪） |
| :---: | --- | --- | --- |
| 1 | **开箱即用体验断裂（文档 + 设备端缺失）** | `README.md` / `deployment-xiongbao.md` 标签 404；新仓库无设备端安装包；设备端目前为未签名内测版（Windows SmartScreen 拦截、无自动更新器） | **PR #76 已合入修复文档版本与 CI 防漂移**；**新仓库设备端补发版与签名仍未落地** |
| 2 | **单容器默认无搜索与 JS 渲染，调研成本暴涨** | 单容器默认不带 SearXNG / Crawl4AI，员工被迫 `curl` + 手写 Python 拆 HTML，2026-12-08 调研中位涨至 183 万 token；Compose 虽已补齐，但 Crawl4AI 镜像达数 GB 且需手动 `--profile crawl` + 令牌 | 已补单容器文档（PR #65）与镜像同步（PR #64），但单容器默认仍“开箱无搜索” |
| 3 | **自动任务结果窜入手动单聊** | `waker-executor.ts` 使用 `channels.direct()` 与手动对话共享线程，定时触发会打断/污染手动调研 | **PR #73 已合入 `main`（`fe9c079`）**（迁移 `0005_automation_channel`，每个自动任务独立专属对话） |
| 4 | **命令审批在决定前不可见具体命令** | 对话卡片仅显示「执行命令（在 workspace 中）」，列表页吐原始 JSON | **PR #74 已在途修复**（统一展示脱敏命令/工作目录/超时并补全密码脱敏） |
| 5 | **交付文件仅做存在/非空校验，缺结构化内容门禁** | [file-evidence.ts](../../xiongbao/server/src/tasks/file-evidence.ts#L74-L83) 仅 `statFile` 检查非 0 字节，损坏的 CSV/XLSX/DOCX/乱码或空壳文件可直接过门；设备模式下 `statFile` 不可达直接标 `unverified` 放行 | PR #72 已列入 P0/P1 方案，**尚未实现** |
| 6 | **自动任务表单名称与指令耦合** | [automation-form.tsx](../../xiongbao/app/src/components/automations/automation-form.tsx#L88-L139) 仅一个 `name` 输入框承载名称与执行指令，长指令易截断、列表可读性差 | PR #72 已列入，**尚未实现** |
| 7 | **国内团队 IM 通道严重不足 & 移动端未成型** | 虽有微信 ClawBot（iLink），但其仅支持私聊、无按钮卡片、11–24h 主动推送窗、且实测京东云连不上 `ilinkai.weixin.qq.com`（[im-channels.md](../specs/2026-11-16-im-channels.md#L47-L53)）；飞书、企业微信、钉钉均未接入原生投递层；`mobile/` 仍为英文壳 | 未开工 |
| 8 | **多副本高可用与水平扩展受阻** | Helm Chart 默认 `replicaCount: 2`，但 [delivery-checker.ts](../../xiongbao/server/src/tasks/delivery-checker.ts#L71-L79)、线程运行态/停止按钮、模型代理限流/撤销均为单进程内存态；单容器镜像达 5.32 GB，且国内部署需手工同步 JCR 镜像 | **PR #76 已将 Helm 默认 `replicaCount` 改为 `1`**；真多副本所需的 PG 租约迁移仍待中期实现 |

---

## 五、对比 OpenAI Codex 的系统能力审计

> **重要方法论声明**：本节严格区分两类对比——  
> (A) **同模型控制变量对标**（熊宝内置员工 vs `codex exec` `0.166.0`，均跑 `deepseek-v4-flash`，只比 Agent Harness 与工作方式）；  
> (B) **产品形态与核心工程能力的架构级对标**（包含熊宝“封装外部 Codex/Claude Code 员工”的路线评估）。

### 5.1 实测数据对标（三方基线 + 2026-12-11 最新实时数据）

#### A. 12 题全量三方实测基线（[2026-12-three-way-eval.md](../acceptance/2026-12-three-way-eval.md)，同模型 `deepseek-v4-flash`，3 次中位）

| 任务类型 | 熊宝员工（基线） | Codex CLI (`0.166.0`) | 相对 Codex（Token） | 胜负结论 |
| --- | :---: | :---: | :---: | --- |
| 多步办公 `office` | **87k / 32s** | 99k / 34s | **0.88×（熊宝胜）** | 熊宝更省更快 |
| 改代码 `code`（1 文件） | **101k / 43s** | 107k / 60s | **0.94×（熊宝胜）** | 12-08 回归进一步降至 75k / 21s |
| Word / Excel 交付 | **120k / 85k** | 157k / 86k | **0.76×–0.99×（熊宝胜）** | 熊宝更省且带交付卡片 |
| 数据处理 `data` | 144k / 46s | **122k / 49s** | 1.18× | 基本持平 |
| 跨文件重构 `refactor`（5 文件） | 143k / 46s | **105k / 32s** | 1.37× | Codex 更轻快 |
| 终端修构建 `terminal`（3 文件） | 120k / 36s | **91k / 28s** | 1.32× | Codex 更轻快 |
| 演示文稿交付 `pptx` | 790k / 202s（C 轮降至 355k） | 588k / 155s | 1.34× → **0.60×** | 改进后熊宝反超（12-08 回归回升至 1080k） |
| 写文档 `docs` | 550k / 115s（12-08 降至 **188k / 46s**） | 178k / 75s（12-08: 380k） | 3.08× → **0.49×** | 改进后明显追平并一度领先 |
| 重复踩坑 `repeat-pitfall` | 首遍重，**第二遍降 70%–80% token** | 无跨轮自学习 | 首遍 1.92× / 二遍熊宝独有优势 | 熊宝自学习显著有效 |
| **长调研 `research`** | 基线 1,995k / 335s | **457k / 111s** | **4.37×（最大短板）** | 见下方 2026-12-11 接入联网服务后最新实测 |

#### B. 2026-12-11 同提交实时复测（`head_sha = b1023f2`，接入 SearXNG + Crawl4AI + PR #68/#69 后、**早于 PR #70 合入**，3 次同提交运行）

直接取自 GitHub Actions `model-e2e.yml` 今日产物（[48709002947](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48709002947) `03:52Z`、[48710006184](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48710006184) `04:00Z`、[48711287171](https://github.com/canquedehuiyi-cpu/xiongbao/actions/runs/48711287171) `04:10Z`；三次均运行在 `b1023f2`，而 PR `#70` 合入提交 `f911f68` 发生在 `05:06Z`）：

| 运行 Run ID（`head_sha`） | 熊宝（单聊）Token / 墙钟 / 步数 | 熊宝缓存命中 / 子代理 | Codex Token / 墙钟 / 动作数 | Codex 缓存命中 | 对比分析 |
| --- | :---: | :---: | :---: | :---: | --- |
| `48709002947`（`b1023f2`） | 1,990k / 214s / 67 步（99 工具） | 87% / 0 个（计划未全完成、无提示停下=是） | **636k / 89s / 33 动作** | **93%** | 熊宝 3.13× token、2.40× 耗时 |
| `48710006184`（`b1023f2`） | 3,294k / 372s / 93 步（120 工具） | 85% / 1 个（自动续跑=是） | **1,709k / 183s / 66 动作** | **96%** | 熊宝 1.93× token、2.03× 耗时（派了子代理反而最贵） |
| `48711287171`（`b1023f2`） | **498k / 64s / 16 步（34 工具，2.1/步）** | 87% / 0 个（计划全完成） | 617k / 61s / 25 动作 | **91%** | 同提交最优单次样本反超 Codex（-19% token），但与同提交另两次相差 4×–6.6× |

> 注：以上三次样本揭示的是 **`b1023f2` 同提交 6.6× 的高方差**；PR `#70`（`f911f68`）及当前 `main` 的真实收益与收敛稳定性，仍需在包含 `f911f68` 的固定提交上做多次重复运行后方可定论。

### 5.2 全维度能力矩阵：熊宝内置员工 vs OpenAI Codex

| 能力维度 | 熊宝内置员工（当前 `main`） | OpenAI Codex（CLI / Cloud） | 差距定性 |
| --- | --- | --- | --- |
| **1. 核心 Agent 循环与收敛稳定性** | 40 步 + 自动续 1 轮（共 80 步）+ 50%/75% 检查点 + 收口（`wrap-up.ts`）+ 重复检查提醒 + 问完就停。规则补丁密集，`b1023f2` 同提交长调研方差高达 **6.6×**（498k–3,294k），偶发 93 步；PR `#70` 合入后的稳定性尚待含 `f911f68` 的固定提交多次复测 | 简洁精干的 Responses 原生循环，长任务收敛稳（同三次对照方差 2.8×），很少无故打转或触顶 | **熊宝落后（稳定性与简洁度）** |
| **2. Prompt 体积与 KV-Cache 命中率** | 首步仍发 **16,725 字符**（系统提示 9,462 + 工具定义 7,172）；中段 `turn-folding`、`search_tools` 动态增删工具与 `wrap-up` 改写前缀，缓存命中仅 **85%–87%** | 极简系统提示 + 固定少量核心工具，前缀几乎不变，同模型缓存命中 **91%–96%**（实际按缓存折价后成本差距更大） | **熊宝落后（架构性成本劣势）** |
| **3. 基础动手工具链（文件/检索/Shell）** | 已补齐 `computer_edit_file`、`computer_grep`、`computer_glob`、按行段读、`timeoutMs`、`AGENTS.md`/`CLAUDE.md` 自动加载、25 分钟后台长跑 | 原生 `apply_patch`（多文件原子补丁）、高速交互式 PTY shell、原生 grep/find | **基本追平**（缺多文件原子 `apply_patch` 与持久化交互 PTY 会话） |
| **4. 复杂软件工程与大仓重构能力** | 仅在 1–5 文件微型夹具测过；代码层面自己引入了 [heavy-task.ts](../../xiongbao/server/src/agents/heavy-task.ts)（≥10 文件/大重构时建议切难模型子代理或转交 Codex/Claude Code） | 专精大仓多文件重构、深度 Git/PR 审查、长链路编译-测试-修复闭环（SWE-bench 级） | **熊宝明显落后**（且评测集尚未覆盖真实大仓难度） |
| **5. 子代理拆分与并行委派** | 工具与 UI 卡片均已实现（`run_subagent`，每轮最多 5 个、不可嵌套、支持 `hard` 模型）；但实测 13×3 轮使用 0 次，12-11 三轮仅用 1 次且该轮最贵（3.29M token） | Codex Cloud / 多任务并发成熟，CLI 侧单代理效率已极高 | **熊宝有机制但未跑出正收益** |
| **6. 模型协议与生态兼容性** | 内置员工兼容任意 OpenAI Chat/Responses 及 Anthropic、DeepSeek 思考回传；但**外部编码代理代理层**（[upstream.ts](../../xiongbao/server/src/agents/model-proxy/upstream.ts)）不做协议转换，智谱/月之暗面/OpenRouter 等纯 Chat Completions 提供方无法接 Codex/Claude Code | 原生绑定 OpenAI Responses（及少量支持 Responses 的自定义 provider） | **内置员工熊宝胜；外部代理受限于透传** |
| **7. 云端 vs 本机沙箱与代码执行隔离** | 云端提供每员工独立 Linux 用户 + 容器/K8s Sandbox + 出站过滤代理；本机提供 Tauri + Bun sidecar + 文件夹授权 + 桌面自动化。但**云电脑仅预装 Claude Code，拒绝 Codex 在云端跑**（`ACP_CODEX_CLOUD_REFUSAL`） | 原生 OS 级沙箱（macOS Seatbelt / Linux Landlock-seccomp）+ 云端隔离容器执行 | **各有侧重**（熊宝强在企业策略与浏览器/桌面；Codex 强在轻量 OS 沙箱与云端原生编码） |
| **8. 浏览器操作、桌面控制与第三方应用** | **核心强项**：真实可观看/接管 Chromium、防爬虫与人工代输入密码、本机桌面 GUI 读写、Composio/Arcade/自定义 MCP 连接器 + 按员工授权 | 几乎无内置托管浏览器接管、无桌面 GUI、无企业级 SaaS 连接器保险库 | **熊宝大幅领先** |
| **9. 组织协作、交付闭环与安全治理** | **核心强项**：29 名多角色员工、群组顺序协作、任务看板/交付卡/验收退回、定时任务/长期职责/主动巡检、WakerFlow 编排、强制「交给本人」红线、双层 RLS、可导出审计日志 | 单人/开发者工具定位，无组织级看板、审批流、多租户 RLS 与长期无人值守业务编排 | **熊宝代际领先** |
| **10. 自学习与项目知识沉淀** | **核心强项**：重复踩坑第二遍 token 降 70%–80%、墙钟降 85%–90%；支持项目说明书（Project Wiki）按 commit 增量更新与经验沉淀 | 无内置跨会话自学习技能库与团队级 Project Wiki | **熊宝领先** |
| **11. 评测与可观测性** | 已有完善的同模型三方评测框架（`scripts/e2e/employee-eval/`）；但工具耗时时间戳缺失（12-11 三轮报告均显示 `工具: —`），且缺少复杂工程压测题 | CLI JSONL 事件流完整精确 | **熊宝框架强，底层埋点与难题库待补** |

### 5.3 战略定位判断

> [!IMPORTANT]
> **不要把熊宝内置员工硬卷成“第二个 Codex CLI”，而应坚持「通用办公/业务自动化由内置员工主导 + 重度编码无缝编排 Claude Code / Codex」的双引擎架构。**
> 1. 熊宝真正的护城河是**私有化多租户治理 + 任务交付闭环 + 浏览器/桌面/应用连接器 + 无人值守自动化 + 自学习**——这些是 Codex 完全不具备的企业级数字员工能力。
> 2. 在核心 Agent Harness 效率上，熊宝只需重点解决 **3 个结构性短板**即可在日常通用任务上全面压过 Codex：**稳定缓存前缀（把缓存命中从 86% 提到 93%+）、收敛长调研高方差（消灭 3M token 级跑飞）、让只读命令也纳入重复/循环护栏（解决第 ③ 次按行号重复翻同一 HTML 的漏洞）**。
> 3. 对于重度编码场景，继续打磨期八路线：补齐协议转换（让国产 Chat Completions 模型也能驱动外部编码员工）并评估云端安全运行 Codex/开源替代编码引擎的可行性。

---

## 六、供 Claude Code 与 Codex 复核的机器可验证清单（Verification Playbook）

本节专为服务本仓库的 **Claude Code** 与 **Codex** 设计，确保双方可直接独立复现本报告的每一项发现并按统一口径验收修复：

### 6.1 复现本报告关键发现的确定性命令

```bash
# 1. 复现 P0 文档与发布断链（预期现状：v0.2.13 与 v0.2.17 返回 404 / manifest unknown，device release 为空）
git tag -l | grep -E 'v0\.2\.(13|17|21)'
curl -sI "https://raw.githubusercontent.com/canquedehuiyi-cpu/xiongbao/v0.2.13/xiongbao/docker/delivery.env.example" | head -n 1
curl -sI "https://raw.githubusercontent.com/canquedehuiyi-cpu/xiongbao/v0.2.17/xiongbao/docker/compose.delivery.yml" | head -n 1
docker manifest inspect ghcr.io/canquedehuiyi-cpu/xiongbao:v0.2.13 2>&1 || true
gh release list --limit 20 | grep -i device || echo "NO_DEVICE_RELEASE"

# 2. 复现 P0 Helm 多副本默认值与单副本代码限制冲突
rg -n "replicaCount" xiongbao/charts/xiongbao/values.yaml
sed -n '71,79p' xiongbao/server/src/tasks/delivery-checker.ts

# 3. 复现 P1 Biome 警告缺口（需先运行 generate:app-config 后再跑 biome）
(cd xiongbao && bun run generate:app-config && bunx biome lint --error-on-warnings --diagnostic-level=warn .)

# 4. 复现 P1 前端主包体积与 Shiki 重复 chunk
(cd xiongbao/app && NODE_OPTIONS="--max-old-space-size=4096" bun run build 2>&1 | grep -E "index-.*\.js|third-party-notices|typescript-.*\.js|cpp-.*\.js|built in")

# 5. 复现 P1 服务端与测试类型检查堆内存需求（2GB 堆易 OOM，4GB 堆 0 错误通过）
(cd xiongbao && NODE_OPTIONS="--max-old-space-size=4096" bun run typecheck && NODE_OPTIONS="--max-old-space-size=4096" bun run typecheck:tests)

# 6. 复现 P2 内置技能可用率与交付文件校验边界
head -n 12 xiongbao/examples/xiongbao/tool-ref-audit.md
sed -n '74,84p' xiongbao/server/src/tasks/file-evidence.ts
rg -n "这位 Waker" xiongbao/server/src/automations/waker-executor.ts
```

### 6.2 推荐的分阶段修复与升级路线（避免与 PR #72 / #73 / #74 / #76 冲突）

> 注：PR `#73`（自动任务专属对话，`fe9c079`）与 PR `#76`（文档版本同步、CI 防漂移与 Helm 默认单副本，`027fff8`）已于 2026-12-11 合入 `main`；PR `#74`（命令审批可读与脱敏）在途；详细 90 天排期见 PR `#77`。

| 优先级 | 任务项 | 建议承接方 | 验收标准（DoD） |
| :---: | --- | :---: | --- |
| **P0-1** | **修复全仓 Quick Start 版本漂移并补发设备端 Release** | Claude Code / 运维 | **文档同步与 CI 防漂移（`release-refs.mjs`）已由 PR `#76` 合入**；剩余需在新仓库补发最新 `device-v*` 资产（含 `SHA256SUMS`）并消除旧仓库 Release 依赖 |
| **P0-2** | **消除 Helm Chart 多副本陷阱** | Codex / Claude Code | **短期 Helm `replicaCount: 1` 已由 PR `#76` 合入**；中期需将 `threadRunning` 与停止信号迁移到 PostgreSQL 租约表实现真多副本安全 |
| **P0-3** | **结构化交付文件门禁（对齐 PR #72 第二节）** | Claude Code | `file-evidence.ts` / `evidence-gate.ts` 对 `.csv`/`.json`/`.xlsx`/`.docx`/`.pptx` 增加最小结构完整性校验（解析成功、非乱码、非空表），失败给出可修正的中文退回提示 |
| **P1-1** | **提升 Agent 缓存命中率与压低长任务尾延迟（对标 Codex 核心差距）** | Codex | ① 修复工具执行时间戳埋点（消除报告中 `工具: —`）；② 优化 `turn-folding` 与 `search_tools` 前缀稳定性，将深调研缓存命中从 85%–87% 提升至 ≥92%；③ 对 `repeated-checks.ts` 增加“对同一文件重复小窗口 `sed`/`awk` 翻看”检测，并在含 PR `#70` 的固定提交上做多次复测验证方差收敛 |
| **P1-2** | **前端包体积治理与 Biome 配置修复** | Claude Code | ① `biome.json` 排除 `app/src/lib/generated/third-party-notices.json`；② 查明并消除 Shiki 重复打包（预期减包 >10 MB 静态产物），聚焦压缩真实首屏入口 `index-*.js`（当前 3.32 MB / 985 KB gzip）并以构建清单与 `index.html` 实测为准（注：`third-party-notices` 已在 `about.tsx` 懒加载，无需重复改造） |
| **P1-3** | **扩充对标评测难题集（补齐大仓代码与多轮复杂任务）** | Codex | 在 `scripts/e2e/employee-eval/` 增加 2–3 道中型真实工程题（20+ 文件跨模块重构、多依赖构建排障、PR #72 的合成订单 CSV 追改题），在同模型下重跑熊宝 vs Codex 基线 |
| **P1-4** | **自动任务表单分离“名称”与“指令” + 残留术语清理** | Claude Code | `automation-form.tsx` 拆分短名称与执行指令；清理 `waker-executor.ts` 中「这位 Waker」残留文案 |
| **P2-1** | **巨型文件渐进拆分与仓库瘦身** | Codex / Claude Code | 制定拆分计划逐步拆解 `plugins/store.ts`（13.9k 行）、`index.ts`（7.1k 行）、`plugins/routes.ts`（5.8k 行）；明确 12 个无 CI 的 Python `agent-*` 目录与英文 `mobile/` 的去留；为 `package.json` 的 `typecheck` 显式配置 `--max-old-space-size=4096` 并对齐 `bun@1.4.4` |
| **P2-2** | **技能包清理、版权合规与国产 IM 通道** | 联合规划 | 下架或修复 `tool-ref-audit.md` 中 36 条 `blocked` 与 11 条 `degraded` 技能；审计 `capability-lock.yaml` 中 `redistributable: false` 与云镜像 Claude Code 专有许可的商用再分发边界；按 `docs/specs/2026-11-16-im-channels.md` 推进飞书原生投递通道 |
