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

### 诊断（控制者做，不派子代理）

Task 2 推送后，在 CI 里 dispatch `model-e2e.yml`（ref 为本分支，`suite=employee-eval`，`tasks=research,docs`；再一次 `tasks=deliv-pptx`），各跑 3 次。从「对标评测 · 熊宝员工」任务日志里收集每次 `deliver_task` 的 `→` 原文，写进规格附录「挡回原文」，并在台账记 Ruling：挡回来自哪道检查。

- 如果是证据门「必需项没对上」：Task 3 照下面写。
- 如果是别的检查：控制者把 Task 3 的 Files 和 Produces 改到那道检查（同样：`reason` 不变，返回 JSON 加 `fix`，并补上 `bounced: true`），再派。

---

### Task 3: 挡回时逐项给出照抄的改法

**Files:**
- Modify: `xiongbao/server/src/tasks/evidence-gate.ts`（新导出函数；必需项没对上的那一支，约 894–902 行，返回里加 `fix`）
- Modify: `xiongbao/server/src/tasks/delivery-tools.ts`（证据门挡回的返回 JSON，约 530–535 行，带上 `fix`）
- Test: `xiongbao/server/tests/evidence-gate-required.test.ts`

**Interfaces:**
- Produces:
  - `export function fixLinesFor(missing: readonly string[]): string[]`（`evidence-gate.ts`），每个缺项一行。
    - 普通项：`在 checks 里加一条，以「${item}」开头，写你怎么核对的，例如「${item}：已核对……」`
    - `isTestKind(item)` 为真：`在同一条 checks 里写「${item}」、跑的命令和通过结果，例如「${item}：bun test 5 pass / 0 fail」`
  - 证据门判定结果在 `missing` 非空时多一个字段 `fix: string[]`。`delivery-tools.ts` 的挡回 JSON 为 `{ bounced: true, reason, missing, fix, note }`，`said(...bounced)` 和 `delivery.bounced` 的 `reason` 仍是原来那句短话。

- [ ] **Step 1: Write the failing tests**
  - `test("fixLinesFor writes one copyable line per missing item, quoting it verbatim")`：输入 `["汇总表", "测试通过"]`，断言第一行含 `「汇总表」开头`，第二行含 `同一条 checks` 和 `bun test 5 pass / 0 fail`。
  - `test("following the fix line makes the item met")`：对每个输入项，把 `fix` 行里「例如」后面引号内的例句取出放进 `segments` 和 `named`，断言 `requiredItemMet(item, named, segments)` 为 true（普通项和测试类各一个）。
  - `test("the gate's verdict is unchanged: same ok and missing as before, now with fix")`：用一组现有用例跑证据门，断言 `ok`、`missing`、`reason` 和改动前一致，`fix` 长度等于 `missing` 长度。

- [ ] **Step 2: Run to verify they fail** — `cd xiongbao && bun test server/tests/evidence-gate-required.test.ts`，Expected: FAIL

- [ ] **Step 3: Implement** — 按 Produces 加 `fixLinesFor`，在必需项那一支返回 `fix`，`delivery-tools.ts` 把它放进挡回 JSON；交付工具的 `note` 改为 `没交上：卡片没动。照 fix 逐条补进 checks 后再调用 deliver_task。`

- [ ] **Step 4: Run to verify they pass, plus the delivery suite**

Run: `cd xiongbao && bun test server/tests/evidence-gate-required.test.ts server/tests/delivery-tools.integration.test.ts`
Expected: 全部 PASS（集成测试需要数据库；本地没有就以 CI 为准）

- [ ] **Step 5: Commit** — `git commit -m "交付：被挡回时逐项给出照抄的改法"`

---

### 验收（控制者做）

全部任务合入分支后，在 CI 里重跑 `tasks=research,docs` 与 `tasks=deliv-pptx` 各 3 次，与三方实测基线（运行 46831175950、46835356865、46839792327、46843754759）比：追「继续」次数、`deliver_task` 被挡回次数、通过率、token、墙钟。结果写进 PR 描述，并补到 `docs/acceptance/2026-12-three-way-eval.md` 第 5 节第 1、2 条后面。
