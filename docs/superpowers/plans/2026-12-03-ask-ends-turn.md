# 问到人之后只许再说一句 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 员工的 `ask_person` 问到了人（结果以 `Put to ` 开头），下一步工具关掉、只让它把问题说出来，这一轮随之结束。

**Architecture:** toolkit `answersOnLastStep` 加一个和 `endsTurnAfter` 同形的钩子 `answersAfter`：上一步的工具结果被它认出，本步按「最后一步」处理（`toolChoice: none` + 一句提示）。服务器新叶子模块 `server/src/agents/ask-end.ts` 给出判断和部署开关，`copilot.ts` 与交付收尾并排传入。

**Tech Stack:** TypeScript，bun test。

**Spec:** `docs/specs/2026-12-03-ask-ends-turn-design.md`

## Global Constraints

- 系统提示和工具描述一个字不加（`prompt-budget` 上限不动）；新提示只在那一步发给模型。
- 部署开关 `XIONGBAO_ASK_ENDS_TURN`，默认开，只有 `off` 才关。
- 认问到人：工具名 `ask_person` 且结果以 `PUT_TO`（`shared/handoff-markers.ts`，值 `"Put to "`）开头。

## Review Focus

- 问题被拒（结果不以 `Put to ` 开头）：照常往下，不关工具。
- 问到人之后员工又调了别的工具（同一步并行）：只看「最近一步的工具结果里有没有问到人」，有就关工具。
- 问到人之后已经说过话、这一轮又被续上（新的 user 消息）：钩子只看提示末尾那一步，不影响下一轮。
- 和交付收尾同时开着：交付被接受仍然直接结束；两者互不改变对方的判断。

---

### Task 1: toolkit 钩子 `answersAfter`

**Files:**
- Modify: `xiongbao/shared/run-notices.ts`（加 `ASKED_PERSON_NOTICE`）
- Modify: `xiongbao/toolkit/src/runtime/last-step.ts`（run 选项 `answersAfter`，`forStep` 里判断）
- Modify: `xiongbao/toolkit/src/runtime/agents.ts`（hooks 透传 `answersAfter`）
- Test: `xiongbao/toolkit/tests/ask-ends-turn.test.ts`（照 `deliver-ends-turn.test.ts` 的假模型写法）

- [ ] **Step 1: 失败的测试**：
  - 「问到人：这一步工具关掉、带提示、模型说一句就结束」：提示末尾是 `ask_person` 的结果 `Put to the person who asked. …`，`answersAfter` 给出 → 模型被问 1 次，`toolChoice` 为 `{type:"none"}`，提示最后一条含 `ASKED_PERSON_NOTICE`，流里有文字。
  - 「问题被拒：照常」：结果 `That was not put to anybody: …` → `toolChoice` 不是 none。
  - 「没给钩子：照常」。
  - 「同一步还调了别的工具也认」：tool 消息里有 `computer_run_command` 和 `ask_person` 两个结果 → none。
  - 「问过之后又有新的人话：不再关」：问到人 → assistant 文字 → user 新消息 → 照常。
  - 「交付收尾仍然直接结束」：同时给 `endsTurnAfter` 和 `answersAfter`，交付被接受 → 不问模型。
  - `ASKED_PERSON_NOTICE` 断言含 `tools are now off`、`in your own words`。
- [ ] **Step 2: 跑测试确认失败**：`bun test toolkit/tests/ask-ends-turn.test.ts`。
- [ ] **Step 3: 实现**：`ASKED_PERSON_NOTICE = "You have just put a question to the person, so your tools are now off. Ask it now in your own words, plainly, and stop there: do not answer it yourself and do not go on with the work until they reply."`；`forStep` 在算出普通步之前，`run.answersAfter && endedByResult(prompt, run.answersAfter)` 时返回 `last: true`、`call: { ...options, prompt: told(prompt, ASKED_PERSON_NOTICE), toolChoice: none }`。
- [ ] **Step 4: 跑测试确认通过**，连同 `toolkit/tests/deliver-ends-turn.test.ts`、`toolkit/tests/` 全部。
- [ ] **Step 5: 提交**。

### Task 2: 服务器接上

**Files:**
- Create: `xiongbao/server/src/agents/ask-end.ts`（`ASK_ENDS_TURN_ENV`、`askEndsTurnOn(env)`、`askedPerson(toolName, result)`）
- Modify: `xiongbao/server/src/copilot.ts`（`...(askEndsTurnOn() ? { answersAfter: askedPerson } : {})`，挨着 `endsTurnAfter`）
- Test: `xiongbao/server/tests/ask-end.test.ts`

- [ ] **Step 1: 失败的测试**：`askedPerson("ask_person", "Put to the person who asked. …")` 为 true；拒绝文字为 false；别的工具名为 false；工具名和 `ESCALATE_TOOL` 相等；`askEndsTurnOn({})` true、`{XIONGBAO_ASK_ENDS_TURN:"off"}` false、`" OFF "` false。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**，并在 `copilot.ts` 接上。
- [ ] **Step 4: 跑** `server/tests/ask-end.test.ts`、`server/tests/copilot.test.ts`、`server/tests/prompt-budget.test.ts`；server `tsc --noEmit`；biome。
- [ ] **Step 5: 提交**，推送，更新 xiongbao#32 说明。
