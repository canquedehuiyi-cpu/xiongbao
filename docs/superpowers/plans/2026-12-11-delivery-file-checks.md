# 交付文件校验（格式检查 + 独立核算）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 员工交付的工作区 CSV/TSV/JSON/JSONL 先过格式检查，汇总表按声明的口径由服务器从来源文件精确重算核对，不通过就挡回。

**Architecture:** 两个纯函数模块（`file-format-check.ts`、`recompute-check.ts`）只吃字节和口径、吐结论。证据门新增 `fileReader` 选项，读文件、跑格式检查（不通过直接挡回），把核算结果写进交付记录 `fileChecks`。`deliver_task` 照「复跑核对」的样子：核算对不上先挡回，同一张卡挡满 2 次后第 3 次放行并标「核算不一致」。前端把 `fileChecks` 和复跑结果画在同一张「服务器复核」清单里。

**Tech Stack:** Bun、TypeScript、zod、drizzle（只读现有表）、React（app）。不新增依赖。

**Spec:** `docs/specs/2026-12-11-delivery-file-checks-design.md`

## Global Constraints

- 校验不发起审批、不写文件、不在员工电脑上执行命令；读文件走不经审批、不进动作审计的 `/files/download`。
- 读文件上限 `CHECK_READ_MAX = 5 * 1024 * 1024` 字节；超过、读失败、设备模式 → 未核实，不挡回。
- 格式检查按扩展名选，大小写不敏感：`.csv` `.tsv` `.json` `.jsonl`，其余扩展名不读。
- 编码：UTF-8（可带 BOM）通过；不是合法 UTF-8 时按 GB18030 解码；解码结果含 `U+FFFD` → 不通过（「乱码」）。
- CSV/TSV 列数不齐最多报前 5 处；核算差异最多报前 10 处；来源非数字行最多报前 5 处。
- 总计行：第一分组列（无分组时为结果表第一列）的值去空白后是 `合计` `总计` `小计` `Total`（大小写不敏感）。
- 数字：去千分位逗号、`¥ ￥ $ 元` 和空白；括号或前导 `-` 为负；最多 6 位小数，用 `BigInt` 运算。
- 核算挡回满 `RECOMPUTE_BOUNCES_BEFORE_ACCEPT = 2` 次后第 3 次放行，记 `mismatch`。
- 挡回理由原文样式：`reports/汇总.csv 第 7 行有 5 列，表头有 4 列（可能是金额里的逗号没加引号）`；差异原文样式：`广东：金额 交的是 130.50，按来源算是 130.00（2 笔）`。
- 界面词：「已核算」「核算不一致」「未核算」；界面改动推送前截图给用户确认。
- `recompute` 字段限制：`group_by` 0–3 列，`sum` 1–5 列，`where` 最多 5 个列。

## Review Focus

1. 来源表或结果表带 BOM、GBK 编码：列名首字符是 `﻿` 时仍能对上 `group_by` 列名 → Task 1 `decodeText` 去 BOM，Task 2 测「带 BOM 的来源表照样核算」。
2. 分组列值前后有空白、结果表多了空行：「广东 」和「广东」算同一组，末尾空行不算一组 → Task 2 测「分组值去空白后比较」。
3. 交付里同一个文件既是 `workspace_file` 又是别项的 `recompute.source`：只读一次、只做一次格式检查 → Task 3 测「同一路径只读一次」。
4. 结果表里求和列是空格子（该组 0 笔）：空格子按 0 处理，不报解析问题 → Task 2 测「结果表空格子按 0」。
5. 核算对上了但卡上之前有一次核算挡回：放行记 `passed`，不残留「核算不一致」 → Task 4 测「挡回一次后改对，记已核算」。

---

### Task 1: 格式检查纯函数

**Files:**
- Create: `xiongbao/server/src/tasks/file-format-check.ts`
- Test: `xiongbao/server/tests/file-format-check.test.ts`

**Interfaces:**
- Produces:
  - `decodeText(bytes: Uint8Array): { text: string; encoding: "utf-8" | "utf-8-bom" | "gb18030" } | { garbled: true }`
  - `parseDelimited(text: string, delimiter: "," | "\t"): string[][]`（RFC 4180；去掉末尾空行）
  - `isCheckedPath(path: string): boolean`（四种扩展名）
  - `checkFileFormat(path: string, bytes: Uint8Array): FormatVerdict`
  - `type FormatVerdict = { ok: true; hint?: string } | { ok: false; reason: string }`
  - `readTable(path: string, bytes: Uint8Array): { header: string[]; rows: string[][] } | { problem: string }`（Task 2 用：解码 + 解析 + 表头去空白）

- [ ] **Step 1: 写失败测试**，每个 `test` 一条断言主线：
  - `"UTF-8 CSV without BOM passes with an Excel hint"`：`checkFileFormat("a.csv", utf8("省份,金额\n广东,1\n"))` → `{ ok: true, hint: "用 Excel 打开中文可能乱码，需要的话加 BOM" }`
  - `"UTF-8 with BOM passes without a hint"` → `{ ok: true }`；`decodeText` 返回 `encoding: "utf-8-bom"` 且 `text` 不以 `﻿` 开头
  - `"GB18030 bytes decode cleanly"`：`new Uint8Array([0xd6,0xd0,0xce,0xc4])` → `text === "中文"`, `encoding: "gb18030"`
  - `"invalid bytes are garbled"`：`new Uint8Array([0xff,0xfe,0xfd,0x81])` → `checkFileFormat` 的 `reason` 含 `乱码`
  - `"quoted comma and newline stay in one cell"`：`parseDelimited('a,b\n"1,5","x\ny"\n', ",")` → `[["a","b"],["1,5","x\ny"]]`；`'""'` 转义成 `"`
  - `"a row with too many columns names the row"`：表头 4 列、第 7 行 5 列 → `reason === "reports/汇总.csv 第 7 行有 5 列，表头有 4 列（可能是金额里的逗号没加引号）"`（行号按文件第几行算，表头是第 1 行）
  - `"only the first five mismatched rows are listed"`：8 行不齐 → `reason` 里出现 5 个「第 N 行」，并以 `等 8 行` 结尾
  - `"header only is refused"` → `reason` 含 `只有表头`；`"empty or duplicate header names are refused"` → 含 `表头` 与重复的列名
  - `"TSV uses tabs"`：`a.tsv` 用 `\t` 分列通过
  - `"JSON must parse and not be empty"`：坏 JSON → 含 `不是合法的 JSON`；`[]`、`{}` → 含 `是空的`；`[1]` 通过
  - `"JSONL checks every non-empty line"`：第 3 行坏 → 含 `第 3 行`；全空 → 含 `是空的`
  - `"extension is case-insensitive and other files are not checked"`：`isCheckedPath("A.CSV") === true`，`isCheckedPath("a.xlsx") === false`

- [ ] **Step 2: 跑测试确认失败**
  Run: `cd xiongbao/server && bun test tests/file-format-check.test.ts`
  Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `file-format-check.ts`**：`TextDecoder("utf-8", { fatal: true })` 失败再用 `TextDecoder("gb18030")`；手写约 60 行的状态机解析器，不引依赖。

- [ ] **Step 4: 跑测试确认通过**；`bunx biome check` 这两个文件干净。

- [ ] **Step 5: 提交** `交付校验：工作区 CSV/TSV/JSON/JSONL 的格式检查（纯函数）`

### Task 2: 独立核算纯函数

**Files:**
- Create: `xiongbao/server/src/tasks/recompute-check.ts`
- Test: `xiongbao/server/tests/recompute-check.test.ts`

**Interfaces:**
- Consumes: `readTable` (Task 1)
- Produces:
  - `type RecomputeSpec = { source: string; where?: Record<string, string | string[]>; group_by: string[]; sum: string[]; count_as?: string }`
  - `parseAmount(text: string): { units: bigint; scale: number } | null`（空串返回 `{ units: 0n, scale: 0 }`）
  - `recompute(input: { spec: RecomputeSpec; resultPath: string; result: Uint8Array; source: Uint8Array }): { result: "passed" } | { result: "mismatch"; why: string }`
  - `why` 是给员工和本人看的完整中文：缺列、解析问题或前 10 处差异，每处一行，用 `；` 连接。

- [ ] **Step 1: 写失败测试**：
  - `"the 130.50 case from production is caught"`：来源 `省份,金额\n广东,120.50\n广东,9.50\n`，结果 `省份,金额,笔数\n广东,130.50,2\n`，`count_as: "笔数"` → `mismatch`，`why` 含 `广东：金额 交的是 130.50，按来源算是 130.00（2 笔）`
  - `"the corrected table passes"`：结果 `广东,130.00,2` → `passed`；`广东,130,2` 也 `passed`（小数位不同相等）
  - `"refunds are negative"`：来源含 `(20.00)` 和 `-5` → 合计正确减去
  - `"thousands separators and currency signs"`：`"¥1,200.50"`、`"$3"`、`"8元"` 都按数解析
  - `"where keeps rows matching any listed value"`：`where: { 状态: ["已支付", "已退款"] }` 过滤掉 `已取消`
  - `"no grouping means one total row"`：`group_by: []`，结果 `金额\n130.00\n` 通过
  - `"a missing group and an extra group are both reported"` → `why` 含 `缺少分组「浙江」` 与 `多出分组「上海」`
  - `"the total row must equal the groups"`：结果含 `合计,140.00` 而各组和为 130.00 → `why` 含 `合计：金额 交的是 140.00，按来源算是 130.00`
  - `"a non-number in the source names its rows"`：来源第 4 行金额 `abc` → `mismatch`，`why` 含 `data/orders.csv 第 4 行「金额」不是数字`
  - `"missing columns are named"`：结果缺 `笔数` 列 → `why` 含 `缺少列「笔数」`
  - Review Focus：`"a source with BOM is recomputed the same"`、`"group values are compared trimmed"`、`"an empty cell in the result counts as 0"`
  - `"only the first ten differences are listed"`：12 组都错 → 10 行差异 + `等 12 处`

- [ ] **Step 2: 跑测试确认失败**（`bun test tests/recompute-check.test.ts`）

- [ ] **Step 3: 实现 `recompute-check.ts`**：两边各自 `parseAmount` 后对齐到较大 scale 再比 `bigint`；展示时按较大 scale 补零（`130` 对 `130.00` 显示 `130.00`）。总计行不参与分组集合比较。

- [ ] **Step 4: 跑测试确认通过**，biome 干净。

- [ ] **Step 5: 提交** `交付校验：汇总表按口径从来源文件精确重算（纯函数）`

### Task 3: 读文件与证据门接入

**Files:**
- Modify: `xiongbao/server/src/computer/gateway.ts`（接口 `statFile` 旁边加 `readForCheck`；实现放在 `statFile` 实现后）
- Modify: `xiongbao/server/src/tasks/file-evidence.ts`（加 `FileReader` 类型和 `CHECK_READ_MAX`）
- Modify: `xiongbao/server/src/tasks/evidence-gate.ts`（`DeliveryItem.recompute?`；`createEvidenceGate` 选项加 `fileReader`；在 `verifyWorkspaceFiles` 之后做检查）
- Modify: `xiongbao/server/src/tasks/projector.ts`（`DeliverableRef.fileChecks`）
- Modify: `xiongbao/server/src/tasks/delivery.ts`（合并 `fileChecks`，键 `${check} ${path}`，后交的覆盖）
- Modify: `xiongbao/server/src/index.ts`（约 2736 行 `createEvidenceGate` 处接 `fileReader`）
- Test: `xiongbao/server/tests/computer-gateway.test.ts`（`describe("readForCheck")`）、`xiongbao/server/tests/delivery-tools.integration.test.ts`（新 `describe("deliver_task and what the files say")`）、`xiongbao/server/tests/merge-deliverables.test.ts`

**Interfaces:**
- Consumes: Task 1 `isCheckedPath`、`checkFileFormat`；Task 2 `recompute`、`RecomputeSpec`
- Produces:
  - `ComputerGateway.readForCheck(seat: ComputerSeat, input: { path: string; maxBytes: number }, signal?: AbortSignal): Promise<Uint8Array | "too-large" | null>`：设备模式、404/403/400 → `null`；`WorkspaceTooLargeError` 或 `download.bytes > maxBytes` → `"too-large"`（取消 body）；其他失败抛出。
  - `type FileReader = (input: { tenantId: string; agentId: string; path: string }) => Promise<Uint8Array | "too-large" | null>`
  - `DeliverableRef.fileChecks?: { path: string; check: "format" | "recompute"; result: "passed" | "mismatch" | "unverified"; why?: string }[]`
  - 证据门：A 不通过 → `{ ok: false, reason, missing: [path] }`；B 的结论只写进 `ref.fileChecks`，挡不挡回交给 Task 4。

- [ ] **Step 1: 写失败测试**
  - gateway：`"readForCheck returns the bytes"`、`"over maxBytes is too-large"`（路由回 6 字节、`maxBytes: 5`）、`"404 and 403 are null"`、`"a paired personal computer is null and nothing is asked"`、`"no approval or audit row is written"`（`fakeAudit` 无新记录）
  - 集成（用 `createEvidenceGate(database, { fileProbe, fileReader })`，参照现有 `withProbe`）：
    - `"a CSV with a misaligned row is bounced naming the row"` → `bounced`，`reason` 含 `第 3 行有 3 列，表头有 2 列`，卡片没动
    - `"a file over 5 MB is delivered and marked 未核算"` → `delivered`，`fileChecks` 含 `{ check: "format", result: "unverified", why: "文件超过 5 MB，没有检查" }`
    - `"a reader that throws leaves the hand-in delivered"` → `why: "读不到文件内容"`
    - `"a declared summary that matches is 已核算"` → `fileChecks` 含 `{ path: "reports/按省汇总.csv", check: "recompute", result: "passed" }`
    - `"a UTF-8 CSV without BOM is delivered with the Excel hint"` → `fileChecks` 含 `{ check: "format", result: "passed", why: "用 Excel 打开中文可能乱码，需要的话加 BOM" }`
    - `"a hand-in without structured files never reads"`：交 `.xlsx`，`fileReader` 调用次数 0
    - Review Focus：`"the same path is read once"`（既是交付项又是 source，读 1 次）
  - merge：`"fileChecks keep the latest per path and check"`

- [ ] **Step 2: 跑测试确认失败**（gateway 单测、merge 单测直接跑；集成测试需 `pg_ctlcluster 16 main start` 并 `source` 测试库环境脚本）

- [ ] **Step 3: 实现**。证据门里：一次交付内用 `Map<path, Promise<…>>` 缓存读取；只读 `isCheckedPath` 的交付文件和 `recompute.source`；`unverified`（statFile 答不了）的路径不读。`recompute.source` 先过格式检查，不通过时该项记 `mismatch`，`why` 写「来源文件：<格式理由>」。

- [ ] **Step 4: 跑这三个测试文件确认通过**；`bunx tsc --noEmit -p server` 干净。

- [ ] **Step 5: 提交** `交付校验：证据门读工作区文件，格式不对挡回，核算结果写进交付记录`

### Task 4: deliver_task 的口径字段、挡回两次后放行、提示词

**Files:**
- Modify: `xiongbao/server/src/tasks/delivery-tools.ts`（`deliverBase` items 加 `recompute`；`deliverSchema` 里校验限制；`rerunBounce` 的 key 联合类型加 `RECOMPUTE_BOUNCE_KEY`；交付说明文字；`交付规约` 第 2 条）
- Modify: `xiongbao/server/src/tasks/rerun-gate.ts`（`rerunBouncesOf` 加可选参数 `key = RERUN_BOUNCE_KEY`；导出 `RECOMPUTE_BOUNCE_KEY = "recomputeBounce"`、`RECOMPUTE_BOUNCES_BEFORE_ACCEPT = 2`）
- Modify: `xiongbao/server/src/index.ts`（`rerun` 依赖里加 `recomputeBounces`）
- Test: `xiongbao/server/tests/delivery-tools.integration.test.ts`、`xiongbao/server/tests/delivery-tools-limits.test.ts`，以及断言交付说明或规约原文的现有测试（`grep -rn "做完再交：交付物" xiongbao/server/tests`）

**Interfaces:**
- Consumes: Task 3 `ref.fileChecks`
- Produces: 挡回返回 `{ bounced: true, recomputeBounce: true, reason }`；`reason` = `汇总表核算对不上：` + 各 `mismatch` 的 `path：why`，再加一句「用代码从来源数据重算、改好表或改对 recompute 口径后再交。」

- [ ] **Step 1: 写失败测试**
  - `"a mismatched summary is bounced twice, then accepted marked 核算不一致"`：同一张卡交 3 次错表，前两次 `recomputeBounce: true` 且卡片没动，第 3 次 `delivered`，`deliverableRef.fileChecks[0].result === "mismatch"`
  - Review Focus：`"bounced once, then corrected: 已核算"`：第二次交对表 → `delivered`，`fileChecks` 只有 `passed`
  - limits：`group_by` 4 列、`sum` 0 列或 6 列、`where` 6 个键 → 中文一行报错，说清超了几个
  - prompt：交付说明含 `recompute`；`交付规约` 第 2 条含 `金额、合计、笔数用代码从来源数据算`

- [ ] **Step 2: 跑测试确认失败**

- [ ] **Step 3: 实现**。挡回判断放在复跑之后、`delivery.delivered` 之前：`fileChecks` 有 `recompute`/`mismatch` 且 `recomputeBounces < 2` → `rerunBounce(..., RECOMPUTE_BOUNCE_KEY)`。交付说明在现有 rerun 那句后加：「交付的 CSV/JSON 会被检查格式；汇总表（按某列分组求和、计数）在 workspace_file 上写 recompute（source、where、group_by、sum、count_as）声明口径，服务器会从来源文件重算核对。」

- [ ] **Step 4: 跑相关测试确认通过**，server 类型检查干净。

- [ ] **Step 5: 提交** `交付校验：汇总表核算对不上先挡回，满两次后放行并标核算不一致`

### Task 5: 卡片显示「已核算 / 核算不一致」

**Files:**
- Modify: `xiongbao/app/src/lib/tasks/delivery.ts`（`fileChecksOf(ref): RerunRow[]`；`rerunWarningOf` 也看核算不一致；`EvidenceRow.workspace_file` 加 `checked?: "passed" | "mismatch"`）
- Modify: `xiongbao/app/src/routes/_authed/_app/tasks.$taskId.tsx`（「服务器复核」清单里接在复跑行后；行尾注 `· 已核算` / `· 核算不一致`）
- Modify: `xiongbao/app/src/skins/xiongbao/delivery-chat.tsx`（文件行 `（已核算）` / `（核算不一致）`，和现有 `（未核实）` 同一处）
- Test: `xiongbao/app/tests/delivery-rerun.test.tsx`（或同目录新建 `delivery-file-checks.test.tsx`，照它的写法）

**Interfaces:**
- Consumes: Task 3 `fileChecks` 形状
- Produces: 行文案 `已核算：<path>`、`核算不一致：<path>`（`why` 放展开处）、`未核算：<path>（<why>）`、格式提示 `格式提示：<path>（<why>）`；警告行 `RECOMPUTE_WARNING = "服务器核算和交上来的表对不上，验收时请留意"`（复跑和核算都不一致时两行都显示）

- [ ] **Step 1: 写失败测试**：`fileChecksOf` 四种行；任务详情页渲染「核算不一致」行并显示差异；对话交付卡文件行带 `（已核算）`；有核算不一致时顶部出现 `RECOMPUTE_WARNING`
- [ ] **Step 2: 跑测试确认失败**（`cd xiongbao/app && bun test tests/<file>`；新工作树先 `bun run generate:app-config`）
- [ ] **Step 3: 实现**，样式复用 `RerunLine`
- [ ] **Step 4: 跑测试确认通过**，`bunx tsc --noEmit -p app` 干净
- [ ] **Step 5: 截图**：对话交付卡和任务详情页各一张（已核算、核算不一致各一例），发给用户确认；确认前不推送
- [ ] **Step 6: 提交** `交付校验：交付卡和任务卡显示已核算、核算不一致`

### Task 6: 员工评测题（离线部分）

**Files:**
- Modify/Create（照 `xiongbao/scripts/e2e/employee-eval/check-data.ts` 的结构）：一份固定订单数据、一份错 0.50 元的草稿，评测检查器断言交付被挡回过一次、最终表正确。

- [ ] **Step 1**：读 `check-data.ts`、`checkers.ts`、`fixtures/` 确定挂载点，写检查器的单元测试（用 mock 记录，不跑真模型）并看它失败
- [ ] **Step 2**：实现检查器和夹具，单元测试通过
- [ ] **Step 3**：提交 `评测：订单汇总题，错表须被交付校验挡回`
- [ ] **Step 4**：真模型跑一次要花钱，先问用户，不自行触发

---

## 收尾

- 全部任务完成后：`scripts/` 和 `server/` 相关测试、server/app 类型检查、`bunx biome lint` 跑一遍；派一个独立审查看整条分支。
- 推送前：用户确认 Task 5 截图；PR 写明线上要等发版升级后才生效。
