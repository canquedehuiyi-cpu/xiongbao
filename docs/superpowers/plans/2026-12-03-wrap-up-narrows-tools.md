# 交付物早就写好却迟迟不交：收口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 有人看着的运行用掉四分之三步数、交付物早在 15 步以前写好、这一轮还没交付时，之后每一步只留读、改、交付的工具，带一句收口提醒。

**Architecture:** toolkit 新文件 `toolkit/src/runtime/wrap-up.ts` 判断该不该收口（`wrapUpDue`）、留哪些工具（`WRAP_UP_TOOLS`）；`last-step.ts` 的 `forStep` 在非最后一步时按它过滤这一步调用的 `tools`，提醒（`shared/run-notices.ts` 的 `wrapUpNotice`）和剩步提醒合成一条、放在前面，重复检查提醒这时不发。服务器新叶子模块 `server/src/agents/wrap-up.ts` 给部署开关，`copilot.ts` 传 `wrapUp: true`，`toolkit/src/runtime/agents.ts` 透传。

**Tech Stack:** TypeScript，bun test。

**Spec:** `docs/specs/2026-12-03-wrap-up-narrows-tools-design.md`

## Global Constraints

- 系统提示和工具描述一个字不加（`prompt-budget` 上限不动）；收口提醒只在那几步发给模型，不写进对话。
- 部署开关 `XIONGBAO_WRAP_UP`，默认开，只有 `off` 才关。
- 收口条件：`lastStep >= 15`，`step >= floor(lastStep * 3 / 4)`，交付物第一次写下到这一步至少 `WRAP_UP_STEPS = 15` 步，这一轮没有被接受的 `deliver_task`，不是 `unattended`。
- 留下的工具：`computer_read_file`、`computer_grep`、`computer_glob`、`computer_list_files`、`computer_edit_file`、`computer_write_file`、`deliver_task`、`update_plan`、`ask_person`。

## Review Focus

- 只认验收标准点名的文件（整词匹配）；没点名就不收口（评审后去掉了「没点名取文档类文件」的回退）。
- 只数这一轮（最后一条用户消息之后）写下的文件，上一轮的草稿不算。
- 最后一步照旧工具全关，收口不改它。
- 过滤后一个工具也不剩、或者一个也没拿掉时不收口（没有收尾工具的员工不被收口成哑巴）。
- 工具检索（`withToolSearch`）包在里面：它只在收到的 `tools` 里挑，不会把拿掉的工具加回来。

## Task 1: 判断与提醒（toolkit + shared）

- [x] 写 `toolkit/tests/wrap-up.test.ts`：`wrapUpDue` 的条件（差一条都不收口）、交付物的认法、JSON 文本的输入、`WRAP_UP_TOOLS`；经 `answersOnLastStep` 包装后的工具列表和提醒、默认关和没人看着时不收口、和剩步提醒合成一条、最后一步照旧、没有收尾工具不收口、验收标准经 `accept_task` 生效。跑，失败（模块不存在）。
- [x] 实现 `wrap-up.ts`、`wrapUpNotice`、`forStep` 里的过滤和 `notices` 的合并；跑，13 个全过。
- [x] 评审后：去掉文档类回退、文件名按整词匹配（`t.md` 不算 `report.md`）；补「没点名不收口」「整词匹配」「交付过恢复全部工具」；16 个全过。

## Task 2: 服务器接线

- [x] 写 `server/tests/wrap-up-wiring.test.ts`（LLMock，40 步的对话）：第一步写报告、之后一直跑命令，到四分之三时请求里没有跑命令的工具、带提醒，员工改一处就说完；开关 off 一直给。去掉 `copilot.ts` 那一行时第一个测试失败，加上后通过。
- [x] `server/src/agents/wrap-up.ts`、`copilot.ts`、`agents.ts` 透传；`.env.example` 写明开关；`bun run test:shards` 更新清单。
- [x] 评审后：接线测试第一步接活（标准点名 research.md）、第二步写报告，收口钉死在第 60 步（第 60 个请求），报告写好 58 步。

## Task 3: 合入后复测

- [x] main 上调研 3 次：中位数 token / 墙钟，是不是还会跑到 80 步上限；写文档、演示文稿、代码题各 1 次看有没有误伤。结果记进 `docs/acceptance/2026-12-three-way-eval.md`。
  结果（E 轮）：调研 3/3，中位 118 万 / 183 秒（D 轮 125 万 / 323 秒），没有跑到上限；E3 第 67 步起收口、3 步后交付；写文档、演示文稿通过，写代码 3 次过 2 次（没过那次是第 9 步动了 tests/，和收口无关），都没到收口门槛。
