# T-16 模块化拆解、增量类型检查与遗留目录清点报告

日期：2026-12-12

## 1. 首期无损模块拆解（零行为变更）

遵循「小步快跑、纯模块提取 + 全量 re-export、零业务逻辑改动」原则，首期从全仓体积最大的两个核心服务端文件抽离无状态领域模块，并保留 100% 向后兼容的导出契约（由 `xiongbao/server/tests/modular-exports.test.ts` 验证引用同一性）：

| 原巨型文件 | 拆分前行数 | 拆分后行数 | 新建领域子模块 |
| --- | ---: | ---: | --- |
| `xiongbao/server/src/plugins/store.ts` | 13,886 | 11,958（-1,928 行） | `store-types.ts`（1,081 行，领域类型/异常/常量）、`store-helpers.ts`（981 行，清单规范化/工具名编解码/审计回放/OAuth 令牌刷新/SQL 谓词） |
| `xiongbao/server/src/copilot.ts` | 4,790 | 4,589（-201 行） | `copilot-models.ts`（234 行，运行时模型解析/Base URL 归一化/DeepSeek 与推理强度适配） |

> 后续可按同一模式继续将 `createPluginStore` 内部方法拆出为 `catalogue-store`、`grant-store`、`own-apps-store`、`broker-store`、`access-inspect`，以及将 `server/src/index.ts`（7,535 行）与 `server/src/plugins/routes.ts`（5,801 行）逐模块解耦至单文件 ≤ 2,000 行目标。

## 2. TypeScript 增量类型检查实测

在 `xiongbao/tsconfig.base.json` 开启 `"incremental": true`，为 `xiongbao/server/tsconfig.tests.json` 指定独立 `tsBuildInfoFile`（避免与 `server/tsconfig.json` 冲突），并在 `.gitignore` 与 `.dockerignore` 忽略 `**/*.tsbuildinfo`。

在 8 GB 云端开发机实测 `bun run --cwd server typecheck`：
- 冷启动全量校验：**63,884 ms（63.9 s）**
- 热缓存增量校验：**13,947 ms（13.9 s，提速 4.58× / 耗时下降 78.2%）**
- `bun run typecheck:tests`：0 新增错误（通过基线校验）。

## 3. 遗留子目录清点（等待项目负责人拍板，本 PR 不执行删除）

经逐项核查 `.github/workflows/ci.yml`、`model-e2e.yml` 与全仓测试引用，各非核心子目录现状如下：

| 目录 | 体积 | CI 覆盖 | 仓内代码/测试直接引用 | 建议处置（待确认） |
| --- | ---: | --- | --- | --- |
| `xiongbao/agent-computer` | 1.7 MB | 活跃（`workspace-agent-computer`、`e2e`、镜像构建） | 生产核心运行期 | **保留** |
| `xiongbao/agent-bot` | 68 KB | 活跃（`server-test`、`repo-tests`） | 服务端多套测试拉起 | **保留** |
| `xiongbao/agent-langgraph` | 140 KB | 活跃（`server-test`） | 服务端集成测试 | **保留** |
| `xiongbao/agent-mastra` | 156 KB | 活跃（`server-test`） | 学习/接收器测试导入 | **保留** |
| `xiongbao/mobile` | 528 KB | 活跃（`mobile typecheck (Expo, npm)`） | 独立 Expo 客户端工程 | **暂留待确认**：若短期主推企业 IM 卡片 + 移动 Web，可归档至独立分支并移除该 CI 任务 |
| `xiongbao/agent-claude-sdk` | 276 KB | 无独立 CI 任务 | `server/tests/copilot.test.ts:1741` 直接读取 `tests/fixtures/server-instructions.json` | **迁移夹具后再归档/删除** |
| `xiongbao/agent-adk`、`agent-ag2`、`agent-agno`、`agent-antigravity`、`agent-crewai`、`agent-langgraph-agui`、`agent-langroid`、`agent-llamaindex`、`agent-microsoft`、`agent-pydantic-ai`、`agent-strands`（共 11 个 Python 样板目录） | 共 ~1.0 MB | 无 CI 覆盖 | 仅测试中以镜像名字符串示例引用，无运行时源码导入 | **建议确认后归档或删除** |
| `xiongbao/spire` | 12 KB | 无 CI 覆盖 | 无源码或测试导入 | **建议确认后归档或删除** |
