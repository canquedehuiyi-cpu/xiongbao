# 长任务提前收尾 + 交付少被挡回 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 员工在步数快用完前收到两次预警并主动收尾；交付被证据门挡回时拿到逐项照抄的改法，一次改对。

**Architecture:** 预警在运行时包装模型调用处（`toolkit/src/runtime/last-step.ts` 的 `forStep`）按剩余步数追加一次性提示，提示原文放在 `shared/run-notices.ts`。挡回改法在 `server/src/tasks/evidence-gate.ts` 里生成，由 `delivery-tools.ts` 放进挡回返回的 JSON（只给模型看，对话里的灰字仍显示原来的短 `reason`）。为了先确认挡回的是哪道检查，评测的调用轨迹对 `deliver_task` 总是打出返回原文。

**Tech Stack:** Bun + TypeScript，`bun:test`。

**Spec:** `docs/specs/2026-12-02-long-task-wrapup-and-delivery-bounce-design.md`

## Global Constraints

- 不改步数上限：`TOOL_STEPS = 40`、`SEARCH_STEPS = 2`、`UNATTENDED_STEPS`、续跑逻辑一律不动。
- 不放宽、不取消任何交付检查：`requiredItemMet`、`requiredItemsOf`、`isTestKind` 的判定一个字不改。
- 预警只加进那一次模型调用，不写进对话、用户看不到、下一轮不继承（和 `LAST_STEP_NOTICE` 同一机制 `told`）。
- 预警时点：剩 10 步、剩 3 步；以 `lastStep = budget + extension` 计；`lastStep < 15` 只发剩 3 步那句；`lastStep < 4` 不发。
- 预警原文（英文，和 `run-notices.ts` 现有提示同风格）：
  - 剩 10 步：`10 steps left in this run. Stop looking for new material: put what you already have into the deliverable, hand it in if you can, and say what you did not get to.`
  - 剩 3 步：`3 steps left in this run. Hand in now, or answer with the result and what is missing.`
- 对话里显示的挡回 `reason` 不变；改法只放进返回给模型的 JSON 的 `fix` 字段。
- 提交信息结尾带会话要求的两行 trailer。

## Review Focus

- 上限很小的运行（`lastStep` < 4，或 4–14）：不报错，只发该发的那句或都不发。（Task 1 测试）
- 同一步被重试（同样的 prompt 再调一次）：预警不叠两遍、不算多一步。（Task 1 测试）
- 无人值守运行（没有续跑）：按它自己的上限预警。（Task 1 测试）
- 服务器替单聊续跑的整轮（`wholeTurn`）：剩余步数按整轮合用的预算算，不在第二次运行开头重复预警。（Task 1 测试）
- 测试类必需项（含「测试/校验/验证/核对」）：改法要求同一条 checks 里写命令和通过结果，照抄例子真能通过 `requiredItemMet`。（Task 3 测试）

---

### Task 1: 剩余步数预警

**Files:**
- Modify: `xiongbao/shared/run-notices.ts`（加两个常量）
- Modify: `xiongbao/toolkit/src/runtime/last-step.ts`（`forStep`，约 346–378 行）
- Test: `xiongbao/toolkit/tests/last-step.test.ts`（新 `describe("warnings before the last step")`）

**Interfaces:**
- Produces: `export const STEPS_LEFT_10_NOTICE: string`、`export const STEPS_LEFT_3_NOTICE: string`（`shared/run-notices.ts`，原文见 Global Constraints）；`export function stepsLeftNotice(step: number, lastStep: number): string | undefined`（`last-step.ts`，剩余 = `lastStep - step`；剩 10 且 `lastStep >= 15` 返回 10 步那句，剩 3 且 `lastStep >= 4` 返回 3 步那句，其余 undefined）。

- [ ] **Step 1: Write the failing tests**（沿用文件里 `answersOnLastStep` 直接驱动 `doStream`、用 `{role:"assistant"}` 累加步数的写法）

```ts
describe("warnings before the last step", () => {
  test("stepsLeftNotice picks the 10-step and 3-step lines only at those points", () => {
    expect(stepsLeftNotice(70, 80)).toBe(STEPS_LEFT_10_NOTICE);
    expect(stepsLeftNotice(77, 80)).toBe(STEPS_LEFT_3_NOTICE);
    expect([69, 71, 76, 78, 79, 80].map((s) => stepsLeftNotice(s, 80))).toEqual(
      [undefined, undefined, undefined, undefined, undefined, undefined],
    );
  });
  test("a short run gets only the 3-step line, a tiny run none", () => {
    expect(stepsLeftNotice(2, 12)).toBeUndefined();     // 剩 10 但上限 < 15
    expect(stepsLeftNotice(9, 12)).toBe(STEPS_LEFT_3_NOTICE);
    expect([1, 2, 3].map((s) => stepsLeftNotice(s, 3))).toEqual([undefined, undefined, undefined]);
  });
  test("the warned call carries the notice once, other calls none, and a retry of the same step is not a new step", async () => {
    // maxSteps 20、extension 0（有人看着的运行）：lastStep = 20，第 10 步、第 17 步带提示
    // 断言：只有 step 10、17 的调用 prompt 末尾含对应原文；第 10 步同 prompt 再调一次仍含一次（不叠两遍），第 11 步不含
  });
  test("an unattended run is warned against its own limit", async () => {
    // unattended: true，parts 0，maxSteps 30 → lastStep = min(30, 24) = 24；断言第 14 步、第 21 步带提示
  });
  test("a whole turn the host carries on counts steps across its runs", async () => {
    // steps.wholeTurn = true，第二次运行的 prompt 带上第一次的 assistant 轮次；断言预警落在整轮的第 lastStep-10 步，第二次运行开头不重复发
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd xiongbao && bun test toolkit/tests/last-step.test.ts`
Expected: FAIL（`stepsLeftNotice` 未导出）

- [ ] **Step 3: Implement** — 在 `run-notices.ts` 加两个常量（原文照 Global Constraints，配一段说明为什么发、何时发的文档注释）；在 `last-step.ts` 加 `stepsLeftNotice`，并在 `forStep` 非最后一步的分支里：有提示就 `prompt: told(options.prompt, notice)`，其余不变。

- [ ] **Step 4: Run to verify they pass, plus the neighbours**

Run: `cd xiongbao && bun test toolkit/tests/last-step.test.ts toolkit/tests/whole-turn-steps.test.ts server/tests/runs-that-finish.test.ts`
Expected: 全部 PASS

- [ ] **Step 5: Commit** — `git commit -m "长任务：剩 10 步、剩 3 步时提醒员工收尾"`

---

### Task 2: 评测调用轨迹总带交付返回原文

**Files:**
- Modify: `xiongbao/scripts/e2e/employee-eval/learning.ts`（`callTrace`，约 574–592 行）
- Test: `xiongbao/scripts/e2e/employee-eval/learning.test.ts`

**Interfaces:**
- Produces: `callTrace` 对 `name === "deliver_task"` 的调用总是在行末加 ` → <结果去空白后前 200 字>`；其他调用行为不变（被拒/挡回仍是前 120 字）。

- [ ] **Step 1: Write the failing test** — `test("a deliver_task line always ends with what it answered, cut to 200 characters")`：给一个结果为 58 字普通文本的 `deliver_task` 调用、一个 300 字结果的 `deliver_task` 调用、一个结果普通的 `computer_read_file` 调用；断言前两行以 `→ ` 加对应原文（第二个截到 200 字）结尾，第三行不带 `→`。

- [ ] **Step 2: Run to verify it fails** — `cd xiongbao && bun test scripts/e2e/employee-eval/learning.test.ts`，Expected: FAIL

- [ ] **Step 3: Implement** — 按上面的 Produces 改 `callTrace`。

- [ ] **Step 4: Run to verify it passes** — 同上命令，Expected: PASS

- [ ] **Step 5: Commit** — `git commit -m "评测：调用轨迹总带交付的返回原文"`

---

### 诊断结果（2026-12-02，运行 46888503694、46894847571；详见 `.superpowers/sdd/…/root-cause.md`）

- 58 字的返回是 `Error: The native tool call was not emitted through AG-UI.`，不是证据门。原因：`toolkit/src/native-approval.ts` 的 `waitForCall` 只等 2 秒，而中间件（`@ag-ui/client` 的 `runNextWithState` 逐个事件 `setTimeout(0)` 加整段克隆）在长历史、长思考时处理 `TOOL_CALL_END` 会晚于 2 秒。所有服务器工具都受影响，长任务后段最明显。
- 第一次失败是 AI SDK 的参数校验（`rerun`/`checks` 单条超过 500 字）。报错先回显整份参数、再给英文 JSON，模型看不出改哪里；工具自带的中文提示走不到。
- 证据门「必需项没对上」只出现过一次。

Ruling R6：原 Task 3 改为下面三个任务（Task 3、4 是主因，Task 5 是原计划的证据门改法，保留但排最后）。

### Task 3: 调用已发出就等到中间件处理到为止

**Files:**
- Modify: `xiongbao/toolkit/src/native-approval.ts`（`nativeApprovalRun` 的 `source()`、`waitForCall`，约 160–245 行）
- Test: `xiongbao/toolkit/tests/native-approval-lag.test.ts`（新建，写法照 `toolkit/tests/deliver-ends-turn.test.ts`）

**Interfaces:**
- Produces：`waitForCall(id)` 的新语义——源头流里已经出现过这次调用的 `TOOL_CALL_END`（在 `source()` 上用 `tap` 记进 `emitted`），就一直等到中间件处理到它再 resolve；中间件收尾时还没处理到就 reject；源头 2 秒内从没出现过才报原来的 `The native tool call was not emitted through AG-UI.`。

- [ ] **Step 1: 写失败的测试**
  - `test("a call the source emitted is waited for even when the middleware lags past 2 seconds")`：假模型在一步里吐 1500 个思考事件、`deliver_task` 参数按 2 字一片流出（约 500 字），历史 100 条×5000 字；工具 execute 像 `server/src/copilot.ts` 那样包上 `executeNativeApprovalTool`；断言工具结果是交付成功（不是 not emitted）。
  - `test("a call the source never emitted still fails after 2 seconds")`：直接对一个从未出现的 toolCallId 调 `waitForCall`，断言 reject 原文案。
- [ ] **Step 2: 跑，确认第一个失败** — `cd xiongbao && bun test toolkit/tests/native-approval-lag.test.ts`
- [ ] **Step 3: 实现**（约 15 行；不改 2 秒常量，不改中间件的事件处理方式）
- [ ] **Step 4: 跑新测试和相关测试** — `bun test toolkit/tests/native-approval-lag.test.ts toolkit/tests/deliver-ends-turn.test.ts toolkit/tests/last-step.test.ts` 和 `bun test toolkit/tests` 全量
- [ ] **Step 5: 提交** — `git commit -m "运行时：工具调用已发出就等到中间件处理到，不再 2 秒误判未发出"`

### Task 4: 交付参数超长时给出能照着改的中文提示

**Files:**
- Modify: `xiongbao/server/src/tasks/delivery-tools.ts`（`deliverSchema` 约 170–185 行；`tool()` 里的 `safeParse` 约 300–306 行；`deliver_task` 描述约 477 行）
- Modify: `xiongbao/server/src/agents/prompt-slim.ts`（`TOOL_BRIEFS.deliver_task` 描述里写明单条上限）
- Test: `xiongbao/server/tests/delivery-tools-limits.test.ts`（新建）

**Interfaces:**
- Produces：发给 AI SDK 的 `deliver_task` 参数 schema 里，`checks`、`rerun` 的单条字符串不再带 `max`（条数上限、`items` 的上限不变）；工具执行时仍按原来的严格 schema（单条 ≤500）校验，不合格就返回一行中文拒绝：
  - `Refused. rerun 第 ${n} 条有 ${len} 字，超过 500 字：把命令写进工作区里的脚本文件，rerun 里写「bash 脚本路径」。`
  - `Refused. checks 第 ${n} 条有 ${len} 字，超过 500 字：拆成几条短的，每条一件事。`
  - 其他字段沿用现有中文提示。

- [ ] **Step 1: 写失败的测试**：一条 600 字 rerun、一条 600 字 check 各调一次 `deliver_task` 的 execute（或经 AI SDK 的 `parseToolCall`），断言结果以 `Refused.` 开头、含「第 1 条」「600 字」「500 字」，且不含 `Type validation failed`；再断言 499 字的 rerun 照常进入证据门（不被拒）。
- [ ] **Step 2: 跑，确认失败** — `cd xiongbao && bun test server/tests/delivery-tools-limits.test.ts`
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑新测试与 `server/tests/prompt-budget.test.ts`、`server/tests/evidence-gate-required.test.ts`**
- [ ] **Step 5: 提交** — `git commit -m "交付：参数超长时说清是第几条、超多少、怎么改"`

### Task 5: 证据门挡回时逐项给出照抄的改法（原 Task 3）

内容同原计划 Task 3 的 Files、Interfaces、Steps（`fixLinesFor`、挡回 JSON 带 `fix`、对话里的 `reason` 不变）。测试文件为 `xiongbao/server/tests/evidence-gate-required.test.ts`。

### 验收（控制者做）

全部任务合入分支后，在 CI 里重跑 `tasks=research,docs` 与 `tasks=deliv-pptx` 各 3 次，与三方实测基线（运行 46831175950、46835356865、46839792327、46843754759）比：追「继续」次数、`deliver_task` 被挡回次数、通过率、token、墙钟。结果写进 PR 描述，并补到 `docs/acceptance/2026-12-three-way-eval.md` 第 5 节第 1、2 条后面。
