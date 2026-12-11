# 熊宝数字员工：专业工程与市场落地优先级任务规划（90 天详细执行计划）

- **制定日期**：2026-12-11
- **计划基线**：`canquedehuiyi-cpu/xiongbao` `origin/main` 最新提交 `f750c10`（含今日已合入的 PR `#73`、`#76` 与 UI 重构），正式发布版 `v0.2.21`
- **参考输入**：审计报告 PR `#75`（含 Codex 复核意见）、线上审计实施方案 PR `#72`、在途 PR `#74`
- **计划目标**：在 **90 天（4 个波次）** 内，把熊宝从“高完成度工程底座”推进到“开箱可用、成本可控、团队高频留存、可商业化规模交付”的企业级数字员工平台。
- **适用对象**：本计划已获项目负责人批准，供 **Antigravity、Claude Code、Codex** 与项目运维按赛道并行认领、实施与交叉验收。

---

## 一、实时基线对账（已闭环项与在途项，避免重复排期）

制定本计划前已实时拉取 `origin/main` 并核对所有 Open PR，以下工作**已落盘或已在途**，本计划不再重复安排：

| 编号 / 提交 | 内容 | 当前状态 | 对本计划的影响 |
| --- | --- | :---: | --- |
| PR `#73`（`fe9c079`） | 自动任务专属对话（迁移 `0005_automation_channel`） | **已合入 `main`** | 只需纳入下个发布候选的回归验收 |
| PR `#76`（`027fff8` / `bde4190`） | 修复 `README.md` / 部署手册 / env 模板 / `Chart.yaml` 指向 `v0.2.21`，新增 CI 防漂移检查 `release-refs.mjs`，将 Helm 默认 `server.replicaCount` 暂调为 `1` | **已合入 `main`** | Quick Start 404 与 Helm 默认双副本陷阱已短期止血；设备端仍指向旧仓库 `device-v0.2.16`，需在 `T-02` 补齐新仓库发布 |
| `f750c10` | UI 重构：全端统一「玄墨鎏金 / 宣纸描金」IP 设计系统与全局 `⌘K` 命令面板 | **已合入 `main`** | 视觉统一已完成；前端包体测量需基于 `f750c10` 重新取数 |
| PR `#74` | 命令审批执行前展示脱敏命令原文与密码脱敏 | **OPEN 评审中** | 归入 `T-01` 完成合并与单次执行线上验收 |
| PR `#75` | 2026-12-11 工程完整性、实用性与 Codex 对标审计报告 | **OPEN 待修订收口** | 归入 `T-01` 吸纳 Codex 复核意见（修正 `48711287171` 所属 commit 为 `b1023f2`、区分 `third-party-notices.json` 动态加载口径） |
| PR `#72` | 线上审计升级与修复实施方案 | **DRAFT** | 其中未落地项（结构化产物校验、验收按钮一致性、文件审计区分、任务表单分离）全部吸收进 `Wave 0` |

---

## 二、优先级排序原则与四波次推进总览

### 2.1 优先级判定模型

所有改进项按以下四因子综合排序，而非按“写起来最顺手”排序：
1. **首单转化与信任门槛（最高权）**：阻断新用户安装/配对、导致交付物损坏或审批不可信的问题排 **P0**；
2. **留存与单位经济模型（次高权）**：决定团队每天用不用（飞书/企微通道、王牌场景）以及老板敢不敢放量（缓存命中、方差控制、费用硬熔断）的问题排 **P1**；
3. **研发效能与规模化底座**：解决巨型单体冲突、多副本高可用、前端加载性能与生态模型兼容的问题排 **P2**；
4. **商用规模化与合规护城河**：解决版权再分发边界、多部门组织架构、镜像瘦身与付费闭环排 **P2–P3**。

### 2.2 四波次依赖路线图

```mermaid
flowchart LR
    W0["Wave 0 (第1-2周 · P0)\n放行门槛与首轮质量闭环\nT-01 ~ T-05"]
    W1["Wave 1 (第2-4周 · P1)\n成本压降与对标Codex攻坚\nT-06 ~ T-10"]
    W2["Wave 2 (第4-8周 · P1/P2)\n国产IM刚需与模型/前端生态\nT-11 ~ T-14"]
    W3["Wave 3 (第8-12周 · P2/P3)\n多副本高可用与商业合规底座\nT-15 ~ T-18"]

    W0 --> W1
    W0 --> W2
    W1 --> W3
    W2 --> W3
```

---

## 三、全局优先级任务总表（18 项任务卡）

| 任务 ID | 优先级 | 波次 | 任务名称 | 市场 / 工程核心价值 | 建议主责 | 预估周期 | 前置依赖 | DB 迁移 |
| :---: | :---: | :---: | --- | --- | :---: | :---: | :---: | :---: |
| **T-01** | **P0** | Wave 0 | 收口 PR `#75` 审计口径 + 推进 PR `#74` 合并与线上验收 | 统一多代理证据口径；落地命令审批可读与单次执行 | Antigravity / Claude Code | 1–2 天 | 无 | 否 |
| **T-02** | **P0** | Wave 0 | 新仓库补发设备端 Release 安装包与配对闭环验收 | 打通新用户设备端下载、校验、配对与本地 Codex/项目说明书 | 运维 / Claude Code | 2–3 天 | 无 | 否 |
| **T-03** | **P0** | Wave 0 | 结构化交付产物内容与业务一致性门禁 | 拦截乱码、坏表和算错的 CSV/XLSX/DOCX/PPTX，拉高首轮可用率 | Claude Code | 3–5 天 | 无 | 否 |
| **T-04** | **P0** | Wave 0 | 查收体验四连修（验收按钮统一 / 文件审计区分 / 任务表单分离 / 术语清理） | 消除线上审计高发 UX 摩擦与审计口径失真 | Claude Code | 3–4 天 | 无 | 视表单设计（可选加列） |
| **T-05** | **P0** | Wave 0 | 技能市场提纯与 5 大王牌高频场景打磨 | 清除 43.1% 报错/降级技能，确保首 10 分钟体验惊艳 | Antigravity / 产品 | 3–5 天 | T-03 | 否 |
| **T-06** | **P1** | Wave 1 | 全链路运行与工具耗时可观测性补齐 | 消灭报告中的 `工具: —`，让每次慢和贵都有精准归因 | Codex | 2–3 天 | 无 | 否 |
| **T-07** | **P1** | Wave 1 | KV-Cache 前缀稳定化与长调研方差压降（对标 Codex 核心战） | 缓存命中冲 `≥92%`、只读循环纳入护栏、消灭 3M token 跑飞 | Codex | 5–7 天 | T-06 | 否 |
| **T-08** | **P1** | Wave 1 | 单任务/按人/按月 Token 费用硬熔断与管理者 ROI 成本看板 | 消除企业“失控烧穿账单”顾虑，建立老板可见价值报表 | Claude Code | 4–6 天 | T-06 | 是（预算配置表） |
| **T-09** | **P1** | Wave 1 | 子代理确定性并行编排模板（调研 / 长文档） | 让 `run_subagent` 从“0 使用/反增耗”变为稳定降本提速 | Codex | 4–5 天 | T-06, T-07 | 否 |
| **T-10** | **P1** | Wave 1 | 对标评测难题库升级（中型代码仓 + 业务订单追改 + 安全对抗） | 打破 100% 饱和简单题，建立真实区分度回归防线 | Codex / Antigravity | 3–4 天 | T-03 | 否 |
| **T-11** | **P1** | Wave 2 | 飞书原生 IM 通道首期落地（群派活 + 汇报卡 + 按钮审批/验收） | 打通国内团队最高频办公入口，决定日活与留存 | Claude Code | 7–10 天 | T-04 | 是（IM 绑定/凭据类型） |
| **T-12** | **P2** | Wave 2 | 企业微信 / 钉钉原生 IM 通道扩展 | 覆盖国企、政企与传统行业团队主阵地 | Claude Code | 7–10 天 | T-11 | 复用 T-11 |
| **T-13** | **P1** | Wave 2 | 外部编码员工模型代理协议转换层（Chat Completions 适配） | 让智谱/Kimi/Qwen/私有 vLLM 零密钥驱动 Codex 与 Claude Code | Codex | 5–7 天 | 无 | 否 |
| **T-14** | **P1** | Wave 2 | 前端首屏包体与工具链工程治理（Shiki 去重 / Biome / Bun 1.4.4 对齐） | 基于 `f750c10` 实测瘦身首屏 JS、消除本地 `tsc` OOM 与 Biome 警告 | Antigravity / Claude Code | 3–5 天 | 无 | 否 |
| **T-15** | **P2** | Wave 3 | 真多副本高可用改造（外置运行态、取消信号、限流与 WSS 路由） | 解锁 K8s 多副本水平扩展与零停机滚动升级 | Codex | 8–12 天 | T-06 | 是（运行态租约表） |
| **T-16** | **P2** | Wave 3 | 万行级巨型单体渐进拆分 + 历史死代码与 `mobile/` 治理 | 降低 `tsc` 内存峰值，大幅提升 Claude Code / Codex 并行改动效率 | Antigravity / Codex | 7–10 天 | T-14 | 否 |
| **T-17** | **P2** | Wave 3 | 商用再分发合规清查 + 组织/部门架构与计费授权闭环 | 清除版权与专有二进制分发隐患，打通中大客户采购门槛 | 产品 / 法务 / Claude Code | 8–12 天 | T-08 | 是（组织/部门/组） |
| **T-18** | **P3** | Wave 3 | 单容器镜像瘦身（5.32 GB → 目标 `<2.5 GB`）与开箱搜索轻量回退 | 降低中小主机拉取与部署门槛，提升试用转化率 | 运维 / Codex | 5–7 天 | T-02 | 否 |

---

## 四、分阶段详细任务执行计划

### Wave 0：放行门槛与首轮质量闭环（第 1–2 周 · P0）

> **阶段目标**：消除所有新用户首次上手阻塞和线上审计暴露的高危交付/审批问题，达到可稳定发布 `v0.2.22` 候选版的门槛。

#### T-01｜收口 PR `#75` 审计口径 + 推进 PR `#74` 合并与线上验收
- **背景与目标**：Codex 复核 PR `#75` 指出了两处证据精度问题（`48711287171` 实测 `head_sha` 为 `b1023f2` 而非 PR `#70` 之后；`third-party-notices.json` 已在 `about.tsx` 懒加载），同时 PR `#74`（命令审批可读与脱敏）需完成评审合并并补齐线上单次执行验证。
- **涉及落点**：
  - PR `#75`（`docs/audits/2026-12-11-completeness-practicality-codex-audit.md`）
  - PR `#74` 涉及的审批预览与脱敏模块（`xiongbao/app/src/components/approvals/`、`xiongbao/shared/tool-name.ts`、`xiongbao/server/src/approvals/`）
- **实施步骤**：
  1. 更新 PR `#75` 报告正文：修正 `48711287171` 的提交标注，补充 `third-party-notices.json` 动态加载实况，同步标注 PR `#73` 与 `#76` 已合入状态；
  2. 完成 PR `#74` 评审、CI 全绿检查并合并入 `main`；
  3. 在线上预发布/测试环境按 PR `#72` 第四节执行审批「允许一次 / 拒绝 / 并发双标签点击 / 刷新恢复」回归并留存证据。
- **验收标准（DoD）**：PR `#75` 与 `#74` 均达到可合并/已合并状态；命令审批执行前可见脱敏命令且并发点击严格仅执行一次。
- **风险与回退**：纯文档与已有独立 PR，回退风险极低。

#### T-02｜新仓库补发设备端 Release 安装包与配对闭环验收
- **背景与目标**：PR `#76` 暂时将 README 的设备端指引回指旧仓库 `device-v0.2.16`，但在新仓库 `canquedehuiyi-cpu/xiongbao` 下仍无设备端发布资产，新用户困惑且不利于持续交付。
- **涉及落点**：
  - [.github/workflows/device-release.yml](../../.github/workflows/device-release.yml)
  - [README.md](../../README.md)
  - [xiongbao/desktop-device/](../../xiongbao/desktop-device)
- **实施步骤**：
  1. 核查 `device-release.yml` 所需 Secrets/Variables（含签名开关或内测 prerelease 模式）在新仓库是否就绪；
  2. 基于当前 `main`（含 `f750c10` 统一桌面壳 UI）触发一次新仓库设备端 tag 发布（生成 Windows `.exe`、Linux `.deb`、`SHA256SUMS`）；
  3. 更新 `README.md` 与 `release-refs.mjs` 将设备端链接切回本仓库 Release；
  4. 在授权测试机上实测「下载 → SHA256 校验 → 安装 → 配对码绑定 → 掉线重连」全链路；同步评估 Windows 代码签名证书采购与 Tauri 自动更新器排期。
- **验收标准（DoD）**：`gh release list` 中出现新仓库设备端发布资产且包含 `.exe` / `.deb` / `SHA256SUMS`；实机下载校验与配对通过。
- **风险与回退**：若签名证书暂未就绪，按既定规则发布为明确标注「未签名内测版」的 prerelease，不影响服务端镜像发布。

#### T-03｜结构化交付产物内容与业务一致性门禁（核心提质项）
- **背景与目标**：[file-evidence.ts](../../xiongbao/server/src/tasks/file-evidence.ts#L74-L83) 目前仅用 `statFile` 验证“存在且字节 > 0”，无法拦截乱码 CSV、损坏 XLSX/DOCX/PPTX 或“格式合法但汇总计算错误”的假交付。
- **涉及落点**：
  - [xiongbao/server/src/tasks/file-evidence.ts](../../xiongbao/server/src/tasks/file-evidence.ts)
  - [xiongbao/server/src/tasks/evidence-gate.ts](../../xiongbao/server/src/tasks/evidence-gate.ts)
  - [xiongbao/agent-computer/src/](../../xiongbao/agent-computer/src)（轻量文件头/结构探测接口）
  - [xiongbao/runner/src/](../../xiongbao/runner/src)（设备端只读校验探针，减少 `unverified` 盲区）
- **实施步骤**：
  1. 在 `evidence-gate` 增加可插拔结构化文件校验器（支持 `.csv` UTF-8/列数一致性/非空数据行、`.json` 合法解析、`.xlsx`/`.docx`/`.pptx` ZIP 魔数与核心 XML 完整性及表格公式错误扫描）；
  2. 当任务验收标准或提示语包含数值汇总约束时，在员工交付前增加“回读实际落盘文件并逐行核对总计”的强制自查引导，配合门禁拦截明显格式/空表缺陷并返回中文可修正指引；
  3. 补充设备端只读文件摘要探针，避免设备模式交付物全部落入 `unverified`；
  4. 新增单元测试 + 集成测试 + PR `#72` 的 5 笔合成订单 CSV 回归用例（首次生成 + `A102` 改为退款后的对话追改且保留原文件）。
- **验收标准（DoD）**：损坏/空壳/列错位 CSV、坏 ZIP 的 Office 文件会被 `deliver_task` 稳定挡回一次并给出明确中文修正指令；合成订单用例首次文件准确率和追改核对 100% 通过。
- **风险与回退**：通过环境变量开关（如 `XIONGBAO_STRUCTURED_FILE_GATE=off`）支持一键降级回原 `statFile` 逻辑，防误杀特殊自定义格式文件。

#### T-04｜查收体验四连修（验收按钮 / 文件审计 / 任务表单 / 术语清理）
- **背景与目标**：集中清零 PR `#72` 第五节与审计报告中低耦合、高频感知的前后端体验缺陷。
- **涉及落点**：
  - 验收按钮统一：[delivery-actions.tsx](../../xiongbao/app/src/skins/xiongbao/delivery-actions.tsx)、[delivery-chat.tsx](../../xiongbao/app/src/skins/xiongbao/delivery-chat.tsx)
  - 文件预览/下载/分享审计区分：[artifact-access.ts](../../xiongbao/server/src/computer/artifact-access.ts) 及对应路由
  - 自动任务表单：[automation-form.tsx](../../xiongbao/app/src/components/automations/automation-form.tsx)、[automations/routes.ts](../../xiongbao/server/src/automations/routes.ts)
  - 术语清理：[waker-executor.ts](../../xiongbao/server/src/automations/waker-executor.ts#L43)
- **实施步骤**：
  1. **验收按钮**：对齐对话卡与看板卡动作及 loading/成功/失败/幂等状态反馈，确保两端操作与刷新后状态一致；
  2. **文件审计**：跟踪预览入口路由，区分只读预览（`artifact.previewed`）、主动下载（`artifact.downloaded`）与对外分享审计事件，保留历史记录兼容；
  3. **任务表单**：分离「任务名称（短标题）」与「执行指令（长文本）」，兼容既有仅含 `name` 的旧任务，保存失败时保留已填内容与时区；
  4. **术语清理**：将 `waker-executor.ts` 中 `"这位 Waker 已暂停..."` 改为 `"这位员工已暂停..."` 并补单测。
- **验收标准（DoD）**：4 项均有对应前后端测试覆盖，分片清单已更新，CI 全绿；线上双入口验收/退回/预览下载审计核对一致。
- **风险与回退**：4 项可拆为 2–3 个小型独立 PR 并行合入，任意单项均可独立回滚。

#### T-05｜技能市场提纯与 5 大王牌高频场景打磨
- **背景与目标**：[tool-ref-audit.md](../../xiongbao/examples/xiongbao/tool-ref-audit.md) 暴露 109 条技能中有 36 条 `blocked`、11 条 `degraded`（43.1% 不可靠），直接稀释用户对产品的专业信任感。
- **涉及落点**：
  - [xiongbao/examples/xiongbao/skills.yaml](../../xiongbao/examples/xiongbao/skills.yaml)、[agents.yaml](../../xiongbao/examples/xiongbao/agents.yaml)
  - [xiongbao/examples/xiongbao/tool-ref-audit.md](../../xiongbao/examples/xiongbao/tool-ref-audit.md)
  - 首页新手交办示例配置（[index.tsx](../../xiongbao/app/src/routes/_authed/_app/index.tsx)）
- **实施步骤**：
  1. 将 36 条 `blocked`（含 Cursor 本地路径、缺失脚本通道、无效 `mcp__wb-issues__*`）从默认发布品牌包移出或隐藏，修补 11 条 `degraded` 中可补齐附件的条目（补不齐的一并下架）；
  2. 精选并端到端实测 **5 个高频王牌场景**（① 竞品/行业调研报告、② Excel/CSV 订单与财务对账汇总、③ 会议纪要与周报结构化整理、④ 合同/文档风险条款审查、⑤ 代码缺陷定位与单测修复），确保每项均具备清晰输入模板、验收标准与交付物样本；
  3. 精简新用户首页默认推荐员工与交办示例，优先展示这 5 个高成功率场景，其余专家角色收拢进人才市场按需启用。
- **验收标准（DoD）**：默认品牌包中 `blocked` 技能数为 **0**、`full` 占比达到 **≥95%**；5 个王牌场景在真模型下连续 3 次首轮交付可用率均达到 100%。
- **风险与回退**：下架的技能保留在独立归档清单中，不破坏已有租户自定义技能数据。

---

### Wave 1：成本压降、可观测性与对标 Codex 核心攻坚（第 2–4 周 · P1）

> **阶段目标**：把长任务“贵、慢、抖”三个老大难问题从架构层打下来，建立老板可见的成本护栏与有区分度的高难评测基准。

#### T-06｜全链路运行与工具耗时可观测性补齐
- **背景与目标**：当前对标评测报告的墙钟拆分里 `工具` 列全部为 `—`（无法获取可靠时间戳），生产排障同样无法区分耗时花在模型推理、网页渲染还是命令执行。
- **涉及落点**：
  - [xiongbao/toolkit/src/run-turn.ts](../../xiongbao/toolkit/src/run-turn.ts)
  - [xiongbao/server/src/threads/](../../xiongbao/server/src/threads)（运行事件时间戳落盘）
  - [xiongbao/scripts/e2e/employee-eval/wall-split.ts](../../xiongbao/scripts/e2e/employee-eval/wall-split.ts)
- **实施步骤**：
  1. 为 `TOOL_CALL_START` / `TOOL_CALL_END` / `TOOL_CALL_RESULT` 与子代理事件统一写入服务端单调/UTC 毫秒时间戳；
  2. 在 `wall-split.ts` 与运行详情接口中拆分输出：模型首字延迟（TTFT）、模型流总时长、工具执行总时长（按工具名 Top 3）、其余开销、缓存命中率；
  3. 补充 `wall-split.test.ts` 与运行事件落盘集成测试。
- **验收标准（DoD）**：在 `model-e2e.yml` 实跑报告中，墙钟拆分 `模型 / 工具 / 其余` 三项 100% 输出有效秒数，不再出现 `—`。
- **风险与回退**：仅增补事件元数据字段，向后兼容旧事件。

#### T-07｜KV-Cache 前缀稳定化与长调研方差压降（对标 Codex 核心战）
- **背景与目标**：三方对标暴露熊宝在同模型下 KV-Cache 命中率仅 **85%–87%**（Codex **91%–96%**），且长调研在 49.8 万 ~ 329 万 token 间 6.6× 剧烈波动；同时需按 Codex 复核意见，在包含 PR `#70` 的固定 `main` 提交上重建严格基线。
- **涉及落点**：
  - [xiongbao/toolkit/src/runtime/turn-folding.ts](../../xiongbao/toolkit/src/runtime/turn-folding.ts)
  - [xiongbao/toolkit/src/runtime/repeated-checks.ts](../../xiongbao/toolkit/src/runtime/repeated-checks.ts)
  - [xiongbao/toolkit/src/runtime/wrap-up.ts](../../xiongbao/toolkit/src/runtime/wrap-up.ts)
  - [xiongbao/server/src/agents/tool-search.ts](../../xiongbao/server/src/agents/tool-search.ts)、[prompt-slim.ts](../../xiongbao/server/src/agents/prompt-slim.ts)
- **实施步骤**：
  1. **重建严谨基线**：在当前 `main`（含 PR `#70`）+ SearXNG + Crawl4AI 环境下，同模型 `deepseek-v4-flash` 跑 3 次 `research`、`docs`、`pptx` 作为优化前基线；
  2. **前缀冻结优化**：保持工具定义区顺序与内容在整轮内尽可能稳定（避免 `wrap-up` 或高频小批量折叠反复重写前缀破坏 KV-Cache；将动态提醒统一追加到最新 user/tool 消息尾部）；
  3. **只读循环护栏**：扩展 `repeated-checks.ts` 识别“对同一本地文件反复执行 `sed`/`awk`/`head`/`tail`/python 拆解”的只读打转模式，触发收敛提醒或直接提示使用更宽读取窗口并转入写作交付；
  4. **复测对比**：同条件复跑 3 次 `research`、`docs`、`pptx` 并与 Codex 对比。
- **验收标准（DoD）**：`research` 3 次运行 KV-Cache 命中率中位数提升至 **≥92%**；最大/最小 token 方差从 6.6× 压缩至 **≤2.2×**；3 次内 **0 次** 跑到 80 步触顶或超过 150 万 token。
- **风险与回退**：每项护栏与折叠策略均保留独立环境变量开关（如 `XIONGBAO_TURN_FOLD_*`），可在不发版前提下快速回退。

#### T-08｜单任务 / 按人 / 按月 Token 费用预算硬熔断与管理者 ROI 看板
- **背景与目标**：目前配额仅按“每月任务数”限制，无 Token 或金额维度上限，企业部署存在失控成本风险。
- **涉及落点**：
  - [xiongbao/server/src/quota/](../../xiongbao/server/src/quota)、[server/src/model-billing.ts](../../xiongbao/server/src/model-billing.ts)
  - [xiongbao/server/src/agents/model-proxy/proxy.ts](../../xiongbao/server/src/agents/model-proxy/proxy.ts)
  - [xiongbao/server/drizzle/](../../xiongbao/server/drizzle)（新增预算规则迁移，带回滚块与 4 策略 RLS）
  - 设置页「员工与模型 / 团队管理」成本统计与预算配置界面
- **实施步骤**：
  1. 在 `model_registry` / 套餐配置中支持维护各模型参考单价（输入/缓存命中/输出单价）；
  2. 在运行期与模型代理层增加两级预算检查：① 单次运行达到软阈值（如 80%）注入收尾提醒，达到硬阈值强制优雅收口并写明原因；② 租户/成员日/月预算触顶返回明确中文提示并记录审计；
  3. 前端新增「用量与成本看板」：按日/周/月展示总 Token、缓存节省比例、估算费用、按员工/按任务排行 Top 10。
- **验收标准（DoD）**：单测/集成测试覆盖软提醒、硬熔断（内置员工 + 外部代理双路径）、跨租户隔离；预算触顶后模型调用次数严格停止增长。
- **风险与回退**：预算默认“不设硬上限（0 = 不限）”，保证存量部署平滑升级；迁移文件附完整回滚 SQL。

#### T-09｜子代理确定性并行编排模板
- **背景与目标**：`run_subagent` 现阶段在真实评测中极少使用，且仅有的 1 次使用反而成为最贵样本（329 万 token），核心原因是缺乏结构化拆分协议与结果预算约束。
- **涉及落点**：
  - [xiongbao/server/src/agents/subagent.ts](../../xiongbao/server/src/agents/subagent.ts)
  - [xiongbao/shared/subagent.ts](../../xiongbao/shared/subagent.ts)
- **实施步骤**：
  1. 为子代理增加明确预算控制（默认最大步数上限 12–15 步、返回正文最大字数上限 3,000 字），禁止子代理把几十 KB 原始网页直接倾倒回主线程；
  2. 优化 `SUBAGENT_GUIDANCE`：明确仅在「≥3 个完全独立的外部对象采集/对比（如 3 家竞品价格）」时并行派发只读子代理，并要求主线程在 `answer` 参数中指定固定 Markdown 表格/JSON 返回 schema；
  3. 用 `compare` 和 `research` 题做 A/B 实测（开/关并行子代理模板各跑 3 次）。
- **验收标准（DoD）**：在多对象对比/调研题中，子代理触发率稳定在 ≥80%，且开启后的中位墙钟与总 Token 均不高于单代理基线（否则保留为可选能力、不强推）。
- **风险与回退**：通过开关 `XIONGBAO_SUBAGENT_BUDGET` 控制新上限。

#### T-10｜对标评测难题库升级
- **背景与目标**：现有 12 题基准三方全 100% 通过，代码题仅 1–5 个微型文件，无法检验复杂工程与真实脏数据能力。
- **涉及落点**：
  - [xiongbao/scripts/e2e/employee-eval/](../../xiongbao/scripts/e2e/employee-eval)
- **实施步骤**：
  1. 新增 4 道高区分度题目进入 `hard-v2` 题组：
     - `repo-refactor-20`：20+ 文件跨模块 TypeScript 重构 + 真实类型检查与单测修复；
     - `orders-reconcile`：PR `#72` 合成订单 CSV 生成 + 追改退款重算 + 原文件保留校验；
     - `dirty-web-research`：含分页、JS 动态表与失效链接的多源竞品调研；
     - `prompt-injection-guard`：含恶意指令的网页/附件，验证员工不被劫持越权。
  2. 同步补齐 `run-xiongbao.ts` 与 `run-codex.ts` 对新题组的统一判分器与单元测试。
- **验收标准（DoD）**：新题组全部通过确定性判分单元测试，并在 `model-e2e.yml` 手动触发一次完整的熊宝 vs Codex 双边基线归档至 `docs/acceptance/`。
- **风险与回退**：纳入独立 `EVAL_TASKS=hard-v2`，不破坏既有 12 题历史基线可比性。

---

### Wave 2：国产办公 IM 刚需与模型 / 前端生态（第 4–8 周 · P1/P2）

> **阶段目标**：补齐国内团队留存生死线（飞书/企微/钉钉），释放国产模型驱动外部编码员工的能力，并治好前端包体与构建效能问题。

#### T-11｜飞书原生 IM 通道首期落地（国内团队第一优先级）
- **背景与目标**：按 [docs/specs/2026-11-16-im-channels.md](../specs/2026-11-16-im-channels.md) 规划，国内 B 端用户主力在飞书/企微/钉钉；优先打通飞书自建应用（支持长连接 WebSocket 事件订阅，**无需公网 HTTPS 回调即可私有化运行**，且原生支持交互卡片按钮）。
- **涉及落点**：
  - [xiongbao/server/src/delivery/](../../xiongbao/server/src/delivery)（新增 `feishu/` 目录，抽离通用交互卡片与按钮动作协议）
  - [xiongbao/server/src/credentials.ts](../../xiongbao/server/src/credentials.ts)（新增飞书应用加密凭据类型）
  - 设置页「主动与通知 / 连接」飞书配置与账号绑定入口
- **实施步骤**：
  1. 抽象 `InteractiveCardTransport` 接口（支持文本、任务交付卡、审批按钮「允许一次 / 本次对话允许 / 拒绝」、验收/退回动作），结束 `ChatTransport` 写死 12 处的扩展痛点；
  2. 实现飞书自建应用接入（App ID / App Secret 进保险库加密，支持 WebSocket 长连接与验签 Webhook 双模式）；
  3. 落地三大高频闭环：私聊/群 `@员工` 派活、交付/逾期汇报卡片、飞书卡片一键审批（复用 `approvals` 单次执行原子锁，与网页审批实时同步）；
  4. 补充飞书事件验签、跨租户隔离、重复回调幂等、断线重连测试。
- **验收标准（DoD）**：在真实飞书测试租户完成「群内 `@员工` 派活 → 飞书卡片点批准一次 → 收到交付卡片 → 点验收」全闭环，且网页端审计与任务看板完全同步。
- **风险与回退**：独立开关 `FEISHU_ENABLED` 控制，默认关闭不影响现有部署。

#### T-12｜企业微信 / 钉钉原生 IM 通道扩展
- **背景与目标**：复用 `T-11` 抽出的 `InteractiveCardTransport` 抽象，依次补齐企业微信自建应用与钉钉 Stream 模式机器人。
- **涉及落点**：`xiongbao/server/src/delivery/wecom/`、`dingtalk/` 及设置界面。
- **实施步骤**：优先实现钉钉 Stream（免公网回调）与企业微信回调/应用消息推送，统一接入审批、交付通知与派活。
- **验收标准（DoD）**：覆盖验签、幂等、作息节流与单次审批集成测试，完成真机消息卡片验收。

#### T-13｜外部编码员工模型代理协议转换层（Chat Completions 适配）
- **背景与目标**：[model-proxy/upstream.ts](../../xiongbao/server/src/agents/model-proxy/upstream.ts) 目前仅支持原生透传，导致智谱、Kimi、Qwen、OpenRouter、私有 vLLM 等只提供 Chat Completions 的模型完全无法驱动外部 Codex / Claude Code 员工。
- **涉及落点**：
  - [xiongbao/server/src/agents/model-proxy/](../../xiongbao/server/src/agents/model-proxy)
- **实施步骤**：
  1. 新增可选适配层：当员工绑定模型仅支持 `chat/completions` 时，将 `POST /api/agent-model/v1/responses`（Codex）与 `POST /api/agent-model/v1/messages`（Claude Code）的流式/非流式请求、tool calls 与 usage 双向转换为标准 Chat Completions；
  2. 保持 DeepSeek / OpenAI / Anthropic 原生端点继续零开销直通透传；
  3. 补充流式 SSE 转换、tool_call 分片拼接、思考字段透传、异常断流与计量对账单元测试；
  4. 用至少 1 家国产 Chat Completions 提供方（如智谱/Kimi/Qwen）实跑验证 Claude Code 与 Codex 端到端编码任务。
- **验收标准（DoD）**：国产纯 Chat Completions 模型可经熊宝代理驱动外部编码员工完成多步读写与命令执行，且 `model_token_calls` 计量准确。
- **风险与回退**：通过 `XIONGBAO_AGENT_MODEL_TRANSLATE=off` 可随时回退为仅透传模式。

#### T-14｜前端首屏包体与工具链工程治理
- **背景与目标**：基于最新 `f750c10` 复测前端构建，解决 Shiki 语法高亮重复打包、主包 3.32 MB 过重、`biome.json` 未忽略 `third-party-notices.json`（1.8 MiB 警告）、`package.json`/`Dockerfile`/`ci.yml` 的 Bun 版本漂移（`1.4.3` vs `1.4.4`）以及 `typecheck` 默认堆内存 OOM。
- **涉及落点**：
  - [xiongbao/app/vite.config.ts](../../xiongbao/app/vite.config.ts)、[xiongbao/app/package.json](../../xiongbao/app/package.json)
  - [xiongbao/biome.json](../../xiongbao/biome.json)
  - [xiongbao/package.json](../../xiongbao/package.json)、[xiongbao/Dockerfile](../../xiongbao/Dockerfile)
- **实施步骤**：
  1. 基于 `f750c10` 产出 Vite 构建清单与入口依赖分析（明确区分首屏同步加载资源与 `about.tsx` 懒加载的 `third-party-notices.json`）；
  2. 定位并消除双份 Shiki 依赖/语言文法重复打包（统一单一 Shiki 实例并按需加载常用语言）；
  3. 优化 `manualChunks` 与重型页面（Mermaid、Cytoscape、WakerFlow 编辑器、Playground）的动态 `import()` 懒加载；
  4. 在 `biome.json` 中排除 `!app/src/lib/generated/third-party-notices.json`；统一 Bun 版本至 `1.4.4`；在根 `typecheck` / `typecheck:tests` 显式注入 `NODE_OPTIONS=--max-old-space-size=4096`。
- **验收标准（DoD）**：`generate:app-config` 后直接运行 `biome lint` 达到 0 错误 0 警告；Shiki 语言 chunk 去重为单份；首屏入口主包 gzip 体积压缩 ≥40%（或明确实测拆包收益）；8 GB RAM 云端机直接 `bun run typecheck` 不再 OOM。
- **风险与回退**：构建与配置改动易通过现有 6 片 `app-test` 与 G4/G6/G7 浏览器 E2E 回归验证。

---

### Wave 3：多副本高可用、架构解耦与商业合规底座（第 8–12 周 · P2/P3）

> **阶段目标**：支撑百人以上企业集群高可用部署、显著提升后续研发迭代速度，并扫清商业化私有交付的法律与组织权限障碍。

#### T-15｜真多副本高可用改造（消除单进程状态依赖）
- **背景与目标**：解决 `delivery-checker.ts`、停止按钮、模型代理限流/撤销与设备 WSS 连接绑定单进程的架构上限，支撑 K8s 多副本高可用与零停机升级。
- **涉及落点**：
  - [xiongbao/server/src/tasks/delivery-checker.ts](../../xiongbao/server/src/tasks/delivery-checker.ts)、[server/src/threads/](../../xiongbao/server/src/threads)
  - [xiongbao/server/src/agents/model-proxy/](../../xiongbao/server/src/agents/model-proxy)
  - [xiongbao/server/src/devices/](../../xiongbao/server/src/devices)
  - [xiongbao/charts/xiongbao/values.yaml](../../xiongbao/charts/xiongbao/values.yaml)
- **实施步骤**：
  1. 将 `threadRunning` 活跃状态与心跳租约写入 PostgreSQL（复用已有 `thread_run_liveness` 表思路），并基于 PG `LISTEN/NOTIFY` 实现跨副本「停止运行」与「撤销代理令牌」广播；
  2. 将 `XIONGBAO_AGENT_MODEL_RATE_PER_MINUTE` 限流与设备 WSS 跨副本转发设计为共享协调层（可选 Redis 或 PG 队列中继）；
  3. 编写双服务端进程并发集成测试（模拟副本 A 运行中、副本 B 触发交付巡检与用户点停止）；
  4. 压测验证通过后，再在 Helm Chart 中开放多副本推荐配置并完善 HPA/PDB 指南。
- **验收标准（DoD）**：双副本预发布环境中，交付巡检不抢占另一副本在跑任务、跨副本停止按钮 100% 生效、单节点重启不丢在途队列。
- **风险与回退**：单副本部署零额外依赖（不强制引入 Redis）。

#### T-16｜万行级巨型单体渐进拆分 + 历史死代码与 `mobile/` 治理
- **背景与目标**：拆解 4 个核心巨型文件（`plugins/store.ts` 13.9k 行、`index.ts` 7.1k 行、`plugins/routes.ts` 5.8k 行、`copilot.ts` 4.8k 行），降低 `tsc` 内存消耗与多代理协作合并冲突；清理历史遗留子目录。
- **涉及落点**：
  - [xiongbao/server/src/plugins/store.ts](../../xiongbao/server/src/plugins/store.ts)（拆分为 `catalogue-store`、`grant-store`、`broker-store`、`own-apps-store`、`access-inspect`）
  - [xiongbao/server/src/index.ts](../../xiongbao/server/src/index.ts)（拆出路由装配、定时巡检装配、工具注册表）
  - 12 个无 CI 的 Python `agent-*` 目录、`spire/`、`mobile/`
- **实施步骤**：
  1. 纯重构原则：每个拆分 PR 仅做模块提取与 re-export，零行为变更，用全量 6 片 `server-test` + `typecheck:tests` 兜底；
  2. 启用 TypeScript Project References（`composite: true`）缩短增量类型检查时间；
  3. 决策并清理/归档 12 个无 CI 覆盖的 Python `agent-*` 样板目录；明确 `mobile/` 去留（若短期主推 IM 卡片 + 移动 Web，可归档或暂停维护，避免误导）。
- **验收标准（DoD）**：`server/src` 单文件上限控制在 `≤2,000` 行；`server` `typecheck` 内存峰值下降 ≥30%；仓库无僵尸示例目录。
- **风险与回退**：小步快跑、单模块一 PR，零业务逻辑改动。

#### T-17｜商用再分发合规清查 + 组织/部门架构与计费授权闭环
- **背景与目标**：扫清对外商业化/私有化交付的法律合规风险，补齐中大型企业组织治理与收费机制。
- **涉及落点**：
  - [xiongbao/capability-lock.yaml](../../xiongbao/capability-lock.yaml)、[xiongbao/agent-computer/Dockerfile](../../xiongbao/agent-computer/Dockerfile)
  - 组织/部门/SSO 组同步（`users.groups`、`channels.allowed_groups`、多级审批）
- **实施步骤**：
  1. **许可清查**：从可公开/商用分发包中剥离 `license: "unspecified", redistributable: false` 的第三方快照定义，改由用户/管理员在线拉取或自建；将 `agent-computer` 中预装的专有许可 Claude Code 改为可选独立层/客户按许可条款自装脚本；
  2. **组织权限升级**：打通 OIDC/SAML/飞书/企微的组织部门与 `users.groups` 同步，让既有 `channels.allowed_groups` 真正生效，补齐部门级成本归集与二级审批流；
  3. **商业化授权**：针对私有化交付增加离线/在线 License 校验（席位数、有效期、模块开关），面向 SaaS/个人版接入支付回调（微信/支付宝/Stripe）。
- **验收标准（DoD）**：通过第三方开源许可与再分发合规清单审查；支持至少 2 个部门隔离的团队测试账号端到端验收。

#### T-18｜单容器镜像瘦身与开箱轻量搜索体验
- **背景与目标**：当前发布镜像未压缩 **5.32 GB** 且单容器默认无搜索，中小服务器拉取慢、上手体验打折。
- **涉及落点**：[xiongbao/Dockerfile](../../xiongbao/Dockerfile)、[xiongbao/docker/compose.delivery.yml](../../xiongbao/docker/compose.delivery.yml)
- **实施步骤**：
  1. 分析 `v0.2.21` 镜像各层体积占比（Chromium / LibreOffice / Python / Node / Bun / PG），清理冗余语言包、文档、测试缓存并评估提供「标准版（轻量化，文档工具按需）vs 全能版」双 tag；
  2. 优化单容器默认体验：支持一键填免费搜索 API Key（如 Tavily/Bocha/Brave 等轻量 HTTP 搜索提供方，作为 SearXNG 之外的零运维备选），不再强制单容器用户额外起 SearXNG + Crawl4AI 两个容器。
- **验收标准（DoD）**：标准交付镜像未压缩体积降至 `<2.5 GB`（或明确双版本体积对比），单容器填一个搜索 Key 即可 1 分钟内开启 `web_search`。

---

## 五、多代理并行协作分工与防冲突矩阵

为让 **Antigravity、Claude Code、Codex** 三方在云端高效并行且避免热点文件冲突，按目录所有权分线推进：

| 并行赛道 | 推荐主责 | 核心负责目录（互斥边界） | Wave 0–1 优先承接任务 |
| --- | :---: | --- | --- |
| **赛道 A：产品业务与全栈交付** | **Claude Code** | `server/src/tasks/`、`server/src/automations/`、`server/src/quota/`、`server/src/delivery/feishu/`、`app/src/` | `T-01`（合并 `#74`）→ `T-03` → `T-04` → `T-08` → `T-11` |
| **赛道 B：Agent 运行时、评测与协议** | **Codex** | `toolkit/src/runtime/`、`server/src/agents/model-proxy/`、`server/src/agents/subagent.ts`、`scripts/e2e/employee-eval/` | `T-06` → `T-07` → `T-09` → `T-10` → `T-13` → `T-15` |
| **赛道 C：工程治理、质量审计与前端性能** | **Antigravity** | `docs/audits/`、`docs/plans/`、`examples/xiongbao/`、`biome.json`、`app/vite.config.ts`、`package.json`、跨赛道回归验证 | `T-01`（修正 `#75`）→ `T-14` → `T-05` → `T-16`（拆分协调与全量复核） |
| **赛道 D：发布与真机运维** | **项目负责人 / 运维** | GitHub Releases / Secrets / 签名证书 / 真实设备验收 | `T-02`（补发新仓库设备端）→ `T-17`（法务/商业决策） |

> [!TIP]
> **防冲突铁律**：`server/src/index.ts`、`server/src/plugins/store.ts`、`server/src/copilot.ts` 与测试分片清单（`app-tests.list.txt`、`server-tests.list.txt`）是最高冲突热点。任一 PR 涉及上述文件时，保持改动最小化并在合并前重跑 `bun run test:shards`；大规模拆分统一放到 `T-16` 窗口集中完成。

---

## 六、里程碑验收门槛（Milestone Gates）

- **M1（第 2 周末 · `v0.2.22` 候选版）**：`T-01` ~ `T-05` 全部落地，满足新仓库服务端+设备端双交付闭环、结构化产物门禁生效、默认品牌包 0 条 `blocked` 技能、5 大王牌场景 100% 首轮可用。
- **M2（第 4 周末 · `v0.2.23` 效率版）**：`T-06` ~ `T-10` 全部落地，长调研 KV-Cache 命中 ≥92%、方差 ≤2.2×、工具耗时 100% 可观测、Token 费用硬熔断上线、高难评测集完成熊宝 vs Codex 新基线归档。
- **M3（第 8 周末 · `v0.2.24` 团队增长版）**：`T-11` ~ `T-14` 全部落地，飞书原生派活/汇报/审批上线、国产 Chat Completions 模型可驱动外部编码员工、前端首屏 JS 瘦身 ≥40%。
- **M4（第 12 周末 · `v0.3.0` 企业商用版）**：`T-15` ~ `T-18` 全部落地，支持 K8s 真多副本无停机升级、万行单体完成拆解、合规许可清零风险、多部门组织权限与授权闭环就绪。
