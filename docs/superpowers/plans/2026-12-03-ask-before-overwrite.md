# 要问的事别先改文件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提问引导长、短两版各加一句：要问的事，别先拿正要问的猜测改现有文件。

**Architecture:** 只改两处常量文字，加单测；不动工具、不动系统逻辑。

**Tech Stack:** TypeScript，bun test。

**Spec:** `docs/specs/2026-12-03-ask-before-overwrite-design.md`

## Global Constraints

- 提示词预算不加：`BUDGET_CHARS = 13_400`、`SYSTEM_BUDGET_CHARS = 7_700` 原样不动。
- 短版新增的英文措辞必须含 `don't change existing files on the guess`；长版必须含 `Don't change existing files on the guess`。

## Review Focus

- 不问的情况（自己判断就做）不受影响：短版仍含 `say what you assumed, and keep going`。

---

### Task 1: 两版提问引导加一句

**Files:**
- Modify: `xiongbao/shared/bot-prompt.ts`（`ASK_TEST_LINES`）
- Modify: `xiongbao/server/src/agents/slim-guidance.ts`（`slimAskingGuidance` 末段英文）
- Test: `xiongbao/shared/bot-prompt.test.ts`、`xiongbao/server/tests/codex-parity-prompt.test.ts`

- [ ] **Step 1: 写失败的测试**：`bot-prompt.test.ts` 新增「asking: the guess being asked about doesn't get written into existing files first」，断言 `builtInAskingGuidance({apps:false})` 与 `ASKING_GUIDANCE` 都含 `Don't change existing files on the guess`；`codex-parity-prompt.test.ts` 在 `slimAskingGuidance` 的循环里加 `toContain("don't change existing files on the guess")` 和 `toContain("say what you assumed, and keep going")`。
- [ ] **Step 2: 跑测试确认失败**：`bun test shared/bot-prompt.test.ts server/tests/codex-parity-prompt.test.ts` → 新断言 FAIL。
- [ ] **Step 3: 改文字**
  - 短版末句改为：`… Otherwise choose the most reasonable reading, say what you assumed, and keep going. If you ask, do what doesn't depend on the answer first, but don't change existing files on the guess you're asking about; then ask.`
  - 长版 `ASK_TEST_LINES` 末尾接一句：`Don't change existing files on the guess you are asking about.`
- [ ] **Step 4: 跑测试确认通过**：上面两个文件 + `server/tests/prompt-budget.test.ts` + `server/tests/copilot.test.ts` 全绿；`bunx tsc --noEmit`（server）干净。
- [ ] **Step 5: 提交**。
