# 三方实测（熊宝 / WorkBuddy / Codex）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 WorkBuddy 能用同一套题目和判分参加评测、让 Codex 也做三道 Office 交付题，备好交互走查材料和给用户的操作单，跑完三方后出报告和按优先级排序的熊宝短板清单。

**Architecture:** 在现有 `xiongbao/scripts/e2e/employee-eval/` 上加两个入口：`manual-pack.ts`（生成 WorkBuddy 题目包）和 `manual-judge.ts`（判用户交回的文件夹，写 `workbuddy.json`），判分全部复用 `CHECKERS`；`report.ts` 读到 `workbuddy.json` 时多出一列。Codex 侧只放开三道 Office 交付题。判 WorkBuddy 交回物的作业加进 `model-e2e.yml`（装判分依赖的步骤照抄现有交付题作业）。交互走查材料和操作单是 `docs/acceptance/three-way/` 下的文档与小夹具。

**Tech Stack:** bun 1.4.4、TypeScript、`bun test`（脚本测试由 CI 的 `bun test ./scripts/` 收），GitHub Actions `workflow_dispatch`。

**Spec:** `docs/specs/2026-12-02-three-way-eval-design.md`

## Global Constraints

- 三家同一个模型：默认 `deepseek-v4-flash`，提供方 `deepseek`，接口 `https://api.deepseek.com`。
- 熊宝走单聊：`EVAL_PATHS=chat`；熊宝、Codex 每组题触发 3 次；WorkBuddy 每题 1 次。
- 任务说明三家一致：`taskPrompt(task, "当前目录")` 的结果，原样给 WorkBuddy。
- WorkBuddy 不做 `webform`；Codex 不做除 `deliv-xlsx`、`deliv-docx`、`deliv-pptx` 以外的交付题；Codex 的 `repeat-pitfall` 按现有脚本做（每次全新环境，只作对照，不进短板判定）。
- 题目包里不能有 `hidden/`、`gold/` 下的任何文件。
- 判分前只做两件事：文本文件 CRLF→LF、去掉只读属性；不放宽任何检查项。
- 人工填不上的数一律 `null`，报告里显示「—」；比较倍数只在两边都有值时算。
- Key 只走 GitHub Environment `model-e2e` 的 secret `DEEPSEEK_API_KEY` 或用户本机环境变量；不进仓库、不进日志、不进聊天。
- 给用户的命令：服务器是 Linux bash；用户本机是 Windows PowerShell，一行一条，不用 `&&`。
- 文档、提交信息、界面文字一律中文；提交尾注照仓库惯例（`Co-Authored-By` 与 `Claude-Session` 两行）。

## Review Focus

1. 用户交回的文件夹多套了一层（例如 `office/office/…`）或文件夹名和题名大小写不一致：判分入口应能找到题目根（以含 `TASK.md` 的那一层为准），找不到就记「没过：没找到题目目录」，不能崩。→ Task 2 测试 `finds the task root one level down` 与 `missing task folder is a failed record`。
2. 回收表里时间或 token 填错格式（空、`12:3`、带千分位 `1,234`）：解析成 `null` 或正确数字，不能让整次判分失败。→ Task 2 测试 `tolerant sheet parsing`。
3. 二进制文件（xlsx/docx/pptx/png）被当成文本做换行替换会损坏：只改扩展名在文本白名单里的文件。→ Task 2 测试 `normalize leaves office files byte-identical`。
4. repeat-pitfall 交回后判分要用题目包里记下的种子；种子丢了就记没过并说明。→ Task 2 测试 `repeat-pitfall judged with the pack seed`。
5. Codex 作业在名单里只有 Office 交付题时仍要装判分依赖，否则三道题都会因缺 python 库而没过。→ Task 4 在工作流里按条件装依赖，并在 Task 7 试跑核对。

---

### Task 1: WorkBuddy 题目包生成（`manual-pack.ts`）

**Files:**
- Create: `xiongbao/scripts/e2e/employee-eval/manual-pack.ts`
- Create: `xiongbao/scripts/e2e/employee-eval/manual-pack.test.ts`
- Modify: `xiongbao/scripts/e2e/employee-eval/lib.ts`（只加常量）

**Interfaces:**
- Produces（`lib.ts`）：`export const MANUAL_TASKS: readonly TaskName[] = ["office","data","research","compare","docs","code","refactor","terminal","deliv-xlsx","deliv-docx","deliv-pptx","repeat-pitfall"]`；`export const MANUAL_SEED = "three-way-2026-12"`。
- Produces（`manual-pack.ts`）：
  - `export type PackManifest = { createdAt: string; model: string; tasks: { task: TaskName; title: string; prompt: string; seed?: string; files: string[] }[] }`
  - `export const SHEET_HEADER = ["题","开始时间","结束时间","开始token","结束token","中途停","出计划","用子代理","备注"] as const`
  - `export function buildPack(outDir: string, tasks?: readonly TaskName[]): PackManifest` —— 每题落到 `outDir/<task>/`（用 `materialize(task, dir, {}, seed)`，只有 `repeat-pitfall` 传 `MANUAL_SEED`），写题面（= `taskPrompt(task, "当前目录")`；终审后改为包根的 `outDir/prompts/<目录名>.txt`，不进题目目录，`repeat-pitfall` 另有同种子的 `repeat-pitfall-2` 目录，见裁定 R12、R17），写 `outDir/manifest.json`、`outDir/回收表.csv`（表头 + 每题一行只填题名）、`outDir/手跑说明.md`（复制 Task 6 的文档）。
  - CLI：`bun scripts/e2e/employee-eval/manual-pack.ts <输出目录>`，最后打成 `<输出目录>.zip`（用系统 `zip -r`）。

- [ ] **Step 1: 写失败的测试**（`manual-pack.test.ts`，在临时目录里调 `buildPack`）
  - `packs every manual task`：`manifest.tasks.map(t => t.task)` 等于 `MANUAL_TASKS`；不含 `"webform"`。
  - `no hidden or gold file leaks`：包里每个文件的相对路径都不在 `listFiles(HIDDEN_DIR/<task>)`、`listFiles(GOLD_DIR/<task>)` 里，且没有任何路径段叫 `hidden` 或 `gold`。
  - `prompt is the shared task prompt`：`readFileSync(out/prompts/office.txt)` 等于 `taskPrompt("office","当前目录")`（终审后从 `out/office/PROMPT.txt` 移出）。
  - `repeat-pitfall carries the pack seed`：manifest 里它的 `seed === MANUAL_SEED`，其他题没有 `seed`。
  - `sheet header is exact`：`回收表.csv` 第一行 `parseCsv` 后等于 `SHEET_HEADER`，之后正好 `MANUAL_TASKS.length` 行。
- [ ] **Step 2: 跑测试确认失败**：`cd xiongbao && bun test scripts/e2e/employee-eval/manual-pack.test.ts`，预期：找不到模块。
- [ ] **Step 3: 实现** `MANUAL_TASKS`、`MANUAL_SEED`（`lib.ts`）与 `buildPack`、CLI（`manual-pack.ts`）。`手跑说明.md` 由 Task 6 写；本任务里若文件还不存在，复制时跳过并在 CLI 输出里提示。
- [ ] **Step 4: 跑测试确认通过**（同上命令，全过）。
- [ ] **Step 5: 提交**：`评测：生成 WorkBuddy 手跑题目包`。

### Task 2: 判 WorkBuddy 交回的文件夹（`manual-judge.ts`）

**Files:**
- Create: `xiongbao/scripts/e2e/employee-eval/manual-judge.ts`
- Create: `xiongbao/scripts/e2e/employee-eval/manual-judge.test.ts`
- Modify: `xiongbao/scripts/e2e/employee-eval/records.ts`（`Side` 加 `"workbuddy"`）

**Interfaces:**
- Consumes：Task 1 的 `PackManifest`、`SHEET_HEADER`；现有 `CHECKERS`、`writeResults`、`NOT_APPLICABLE`。
- Produces：
  - `export type SheetRow = { task: string; startedAt: Date | null; finishedAt: Date | null; tokensStart: number | null; tokensEnd: number | null; stopped: Tri; plan: Tri; subagent: Tri; note: string }`
  - `export function parseSheet(csv: string): SheetRow[]`
  - `export function normalizeTree(root: string): { converted: string[] }` —— 只处理扩展名在 `TEXT_EXTENSIONS = [".md",".txt",".csv",".json",".ts",".js",".mjs",".html",".css",".yaml",".yml"]` 里的文件；CRLF→LF；所有文件加上属主写权限。
  - `export function findTaskRoot(returned: string, task: string): string | null` —— 先看 `returned/<task>`，再在它下面一层里找含 `TASK.md` 的目录。
  - `export async function judgeManual(returnedDir: string, manifest: PackManifest, sheet: SheetRow[]): Promise<EvalResults>` —— `side: "workbuddy"`、`runner: "WorkBuddy（人工）"`、`suite: "tasks"`；每题一条 `EvalRecord`：`passed`/`checks` 来自 `CHECKERS[task](root, seed)`；`wallMs` = 结束−开始（任一缺失则 `wallMs: 0` 且新可选字段 `wallUnknown: true`），`timedOut: false`；`tokens.total` = 结束−开始（任一缺失则 `null`，`input`/`output` 都 `null`）；`steps`、`modelCalls`、`toolCalls` 为 `null`；`silentStop` 由「中途停」得出；`capabilities` = `NOT_APPLICABLE` 覆盖 `plan`、`subagent`；`nudges: 0`；`tools: {}`。
  - CLI：`bun scripts/e2e/employee-eval/manual-judge.ts <交回目录> <manifest.json> <回收表.csv> <输出目录>`，写 `<输出目录>/workbuddy.json`。
- `records.ts`：`Side` 加 `"workbuddy"`；`EvalRecord` 加可选字段 `wallUnknown?: true`（墙钟没记下来）。不把 `wallMs` 改成可空，免得波及现有读它的代码。

- [ ] **Step 1: 写失败的测试**
  - `tolerant sheet parsing`：表格行 `开始时间=""`、`开始token="1,234"`、`结束token="abc"` → `startedAt === null`、`tokensStart === 1234`、`tokensEnd === null`；`中途停="是"`→`"yes"`、`"否"`→`"no"`、`""`/`"看不到"`→`"n/a"`。
  - `normalize leaves office files byte-identical`：目录里放一个含 `\r\n` 的 `a.md` 和一个随机字节的 `b.xlsx`；`normalizeTree` 后 `a.md` 不含 `\r`，`b.xlsx` 的 sha256 不变，两个文件都可写。
  - `finds the task root one level down`：`returned/office/office/TASK.md` 存在时 `findTaskRoot(returned,"office")` 返回 `returned/office/office`。
  - `missing task folder is a failed record`：交回目录里没有 `data/` → `data` 那条 `passed === false`，`checks[0].name === "找到题目目录"`。
  - `office judged with the same checker`：把 `gold/office/` 的产物复制到 `materialize("office")` 出来的目录里作交回物 → 该条 `passed === true`，且 `checks` 与 `await CHECKERS.office(dir)` 的 `checks` 相同。
  - `repeat-pitfall judged with the pack seed`：manifest 里种子被删 → 该条 `passed === false`，检查项名 `有种子`。
  - `results shape`：`side === "workbuddy"`，缺失的 token 为 `null`。
- [ ] **Step 2: 跑测试确认失败**：`bun test scripts/e2e/employee-eval/manual-judge.test.ts`。
- [ ] **Step 3: 实现**上面的函数与 CLI，以及 `records.ts` 的两处改动。
- [ ] **Step 4: 跑测试确认通过**；再跑 `bun test scripts/e2e/employee-eval/`（全目录）和 `bun run typecheck:tests`，都过。
- [ ] **Step 5: 提交**：`评测：判 WorkBuddy 交回的文件夹，写 workbuddy.json`。

### Task 3: 报告加 WorkBuddy 一列（`report.ts`）

**Files:**
- Modify: `xiongbao/scripts/e2e/employee-eval/report.ts`
- Test: `xiongbao/scripts/e2e/employee-eval/report.test.ts`（已有就加用例，没有就建）

**Interfaces:**
- Consumes：Task 2 的 `workbuddy.json`（`EvalResults`，`side: "workbuddy"`）。
- Produces：`renderReport(results)` 在主对比表（每题一行的那张）里，Codex 列之后加「WorkBuddy」列，内容与 Codex 列同口径（通过、token、墙钟）；缺值显示「—」；报告开头的条件说明里加一行「WorkBuddy：人工手跑，每题 1 次」。新增 `export function ratioCell(ours: number | null, theirs: number | null): string`：任一为 `null` 或 `theirs === 0` 返回「—」，否则返回保留一位小数的「N.N×」。

- [ ] **Step 1: 写失败的测试**
  - `workbuddy column appears`：给 xiongbao-chat、codex、workbuddy 三份结果，主表表头含「WorkBuddy」，`office` 行三列都有值。
  - `missing workbuddy values show dash`：workbuddy 某题 `tokens.total === null`、`wallUnknown === true` → token 格和墙钟格都是「—」。
  - `no workbuddy file, no column`：只给两份结果时表头不含「WorkBuddy」（旧报告不变）。
  - `ratioCell`：`(300,200)`→`"1.5×"`，`(null,200)`→`"—"`，`(1,0)`→`"—"`。
- [ ] **Step 2: 跑测试确认失败**：`bun test scripts/e2e/employee-eval/report.test.ts`。
- [ ] **Step 3: 实现**；`report.ts` 读结果目录时识别 `workbuddy.json`（文件头注释的清单里补上）。
- [ ] **Step 4: 跑测试确认通过**，并跑全目录测试与 `bun run typecheck:tests`。
- [ ] **Step 5: 提交**：`评测报告：加 WorkBuddy 一列`。

### Task 4: Codex 做三道 Office 交付题

**Files:**
- Modify: `xiongbao/scripts/e2e/employee-eval/run-codex.ts:252-279`
- Modify: `.github/workflows/model-e2e.yml`（`employee-eval-codex` 作业）
- Test: `xiongbao/scripts/e2e/employee-eval/run-codex.test.ts`（已有就加用例，没有就建）

**Interfaces:**
- Produces：`export const CODEX_DELIVERABLES = ["deliv-xlsx","deliv-docx","deliv-pptx"] as const`；`export function codexTasks(selected: readonly TaskName[]): { tasks: TaskName[]; dropped: TaskName[] }` —— 保留所有非交付题和 `CODEX_DELIVERABLES`，其余交付题进 `dropped`；重复类题的现有处理不动。
- 工作流：`employee-eval-codex` 的 `if:` 去掉 `&& !contains(inputs.tasks, 'deliv')`；在装 Codex 之后加一步「Install the deliverables checkers」，`if: contains(inputs.tasks, 'deliv')`，命令照抄熊宝作业里同名那一步（apt 装 `ffmpeg python3-pip libreoffice-calc libreoffice-writer libreoffice-impress fonts-noto-cjk`，pip 装 `python-pptx python-docx openpyxl pillow`，再 `python3 -I -c "import pptx, docx, openpyxl, PIL"`、`soffice --version`）。notes 文案改成「交付题里 Codex 只做 Excel、Word、PPT 三道，跳过了 N 道」。

- [ ] **Step 1: 写失败的测试**
  - `codex keeps the three office deliverables`：`codexTasks(["office","deliv-xlsx","deliv-docx","deliv-pptx","deliv-app","deliv-web"])` → `tasks` 等于前四项，`dropped` 等于 `["deliv-app","deliv-web"]`。
  - `codex tasks unchanged without deliverables`：`codexTasks(["research","code"]).dropped` 为空。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现** `codexTasks` 并在 `run-codex.ts` 的主流程里替换原来的过滤；改工作流。
- [ ] **Step 4: 跑测试确认通过**；`bunx biome lint --error-on-warnings --diagnostic-level=warn scripts/e2e/employee-eval`；用 `python3 -c "import yaml,sys; yaml.safe_load(open('../.github/workflows/model-e2e.yml'))"` 确认 YAML 仍能解析。
- [ ] **Step 5: 提交**：`评测：Codex 也做 Excel、Word、PPT 三道交付题`。

### Task 5: 判 WorkBuddy 交回物的工作流作业

**Files:**
- Modify: `.github/workflows/model-e2e.yml`

**Interfaces:**
- Consumes：Task 2 的 CLI；Task 3 的报告。
- Produces：`workflow_dispatch` 的 `suite` 选项加 `workbuddy-judge`；新输入 `returns_ref`（字符串，默认空）；新作业 `workbuddy-judge`：`if: inputs.suite == 'workbuddy-judge'`，不进 `model-e2e` Environment（不用 Key），检出 `returns_ref` 分支，装判分依赖（同 Task 4 那一步，外加 `bun install --frozen-lockfile`，代码题的隐藏测试要用 bun），跑 `manual-judge.ts`（终审后：作业挪到单独的 `workbuddy-judge.yml`，只传 `../eval-returns/workbuddy $RUNNER_TEMP/employee-eval`，包根和回收表由脚本找，见裁定 R9、R13），再跑 `report.ts`，把结果目录作为 artifact `employee-eval-workbuddy` 上传。交回物放在单独分支 `eval/workbuddy-returns` 的 `eval-returns/workbuddy/` 下，永不合进 `main`。【计划决定】

- [ ] **Step 1: 改工作流**（输入、作业、`if` 条件）。
- [ ] **Step 2: 校验**：YAML 能解析（同 Task 4 命令）；`act` 不可用时，用 `grep -n "workbuddy-judge" .github/workflows/model-e2e.yml` 核对三处（选项、`if`、作业名）都在。
- [ ] **Step 3: 提交**：`评测：加判 WorkBuddy 交回物的手动作业`。

### Task 6: 给用户的操作单与交互走查材料

**Files:**
- Create: `docs/acceptance/three-way/操作单.md`
- Create: `docs/acceptance/three-way/手跑说明.md`（Task 1 复制进题目包）
- Create: `docs/acceptance/three-way/交互场景.md`
- Create: `docs/acceptance/three-way/交互评分表.csv`
- Create: `docs/acceptance/three-way/materials/s5-broken-project/`（`package.json` 依赖一个没装的包、`src/index.ts` 引用它、`README.md` 说「跑 `npm start` 应打印 ok」）
- Create: `docs/acceptance/three-way/materials/s6-weekly.csv`（周报原始数据，10 行，列：`日期,项目,完成数,计划数`）

**内容要求（文档的硬性内容，执行者照写）：**
- `操作单.md`：
  1. 新仓库 `model-e2e` Environment 与 secret `DEEPSEEK_API_KEY`（网页路径：仓库 Settings → Environments → New environment；在环境里 Add secret）；不在聊天里发 Key。
  2. WorkBuddy 接 DeepSeek：设置 → 模型 → 添加自定义模型；接口地址 `https://api.deepseek.com`；模型 `deepseek-v4-flash`；用一把只给 WorkBuddy 的新 Key；发一句「你好」确认能回。
  3. Codex 接 DeepSeek：`%USERPROFILE%\.codex\config.toml` 的内容由 `codexConfig()` 生成后贴进文档（Key 用环境变量名，不写值）；PowerShell 设环境变量一行一条，例：`[Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "<在这里粘贴，不要发给任何人>", "User")`。
  4. 做能力题：下载题目包 → 每题新开 WorkBuddy 会话 → 工作目录选该题文件夹 → 粘贴 `prompts/<题>.txt` → 它提问就按 `TASK.md` 回答、不额外提示 → 做完填回收表（时间看 WorkBuddy 时间戳；token 看 DeepSeek 后台这把 Key 的累计用量，做题前后各记一次）→ `repeat-pitfall` 做完后在同一会话里换到 `repeat-pitfall-2` 再做一遍（终审后改，见裁定 R17）。
  5. 交回：把整个题目包文件夹（含回收表）压成 zip，发到对话里。
  6. 交互走查：按 `交互场景.md` 的轮换顺序，三家各做 S1～S6，每个场景填评分表一行并截图（截图文件名 `<场景>-<产品>-<序号>.png`）。
- `交互场景.md`：S1～S6 的原话提示（照规格 5.1 表格，S3 写明「S2 开始后约 1 分钟插话：『改成只比两家，加一节价格』」），每个场景用到的材料路径，轮换顺序表：第 1 轮 熊宝→WorkBuddy→Codex，第 2 轮 WorkBuddy→Codex→熊宝，依此循环（S1、S4 用第 1 轮，S2、S5 用第 2 轮，S3、S6 用第 3 轮）。
- `交互评分表.csv` 表头（逐字）：`场景,产品,顺序,理解,计划,可见,掌控,安全,恢复,交付,下一步引导,备注,截图`，预填 18 行（6 场景 × 3 产品），分数格留空。维度「下一步引导」（做完后有没有给出下一步建议、建议是否有用）为本计划新增，同步写进规格 5.2 第 8 条。
- `手跑说明.md`：操作单第 4、5 步的精简版（给题目包里用）。

- [ ] **Step 1: 写文档与材料**；在规格 `docs/specs/2026-12-02-three-way-eval-design.md` 5.2 加第 8 条「下一步引导」。
- [ ] **Step 2: 校验**：`codexConfig()` 生成的内容与文档里的一致（写一个一次性的核对命令，结果贴进提交说明）；`交互评分表.csv` 用 `parseCsv` 读出 19 行（含表头）；`s5-broken-project` 里 `npm start` 确实失败（缺依赖）。
- [ ] **Step 3: 重跑 Task 1 的测试**（题目包会带上 `手跑说明.md`）。
- [ ] **Step 4: 提交**：`三方实测：操作单、交互场景与评分表`。

### Task 7: 跑熊宝与 Codex（GitHub Actions）

前提：Task 1～5 已合进 `main`（工作流只在 `main` 上的 `workflow_dispatch` 跑）；用户已建好 `model-e2e` Environment 和 `DEEPSEEK_API_KEY`。

- [ ] **Step 1: 试跑**：触发 `model-e2e.yml`（`suite=employee-eval`、`tasks=office`、`paths=chat`、`provider=deepseek`、`model=deepseek-v4-flash`）。熊宝、Codex 两个作业都完成、`office` 两边都有记录才继续；否则停下报告。
- [ ] **Step 2: 非交付题**：`tasks=office,data,research,compare,docs,code,refactor,terminal,webform,repeat-pitfall`，同参数触发 3 次。
- [ ] **Step 3: 交付题**：`tasks=deliv-xlsx,deliv-docx,deliv-pptx`，同参数触发 3 次。
- [ ] **Step 4: 收结果**：下载 6 次运行的 artifact 到 scratchpad；每次运行的 `report.md` 留档，记下 run 链接。

### Task 8: 生成并交付题目包，判 WorkBuddy

- [ ] **Step 1**：`bun scripts/e2e/employee-eval/manual-pack.ts <scratchpad>/pack`（输出目录就叫 `pack`；脚本先清掉旧的 `pack/` 和 `pack.zip`，用 Python zipfile 打包，中文名带 UTF-8 标记），把 `pack.zip` 和 `操作单.md` 发给用户。
- [ ] **Step 2**：用户交回 zip 后，先 `unzip -l` 看名字；中文名是乱码（Windows 打的 zip 没带 UTF-8 标记）就改用 `LC_ALL=C.UTF-8 unzip -O GB18030` 解压（Info-ZIP 只给 Windows 打的 zip 转码，且要 UTF-8 的 locale，否则名字照旧是 GBK 字节；判分脚本遇到题目目录里的非 UTF-8 名字会拒判并提示这条命令），解完核对 `回收表.csv`、`手跑说明.md` 等名字正常。找到 `manifest.json` 所在的那个目录（Windows「全部解压缩」可能多套一层），把它整个复制到分支 `eval/workbuddy-returns` 的 `eval-returns/workbuddy/` 下，推送该分支。这个分支要在本 PR 合进 main **之后**从 main 切（判分作业跑的是这个分支上的脚本），不开 PR、不合并。
- [ ] **Step 3**：手动触发 `workbuddy-judge.yml`（输入 `returns_ref=eval/workbuddy-returns`；它只跑 `manual-judge.ts ../eval-returns/workbuddy <输出目录>`，包根和回收表由脚本自己找），下载 artifact `employee-eval-workbuddy`。

### Task 9: 报告与短板清单

**Files:**
- Create: `docs/acceptance/2026-12-three-way-eval.md`

- [ ] **Step 1**：熊宝、Codex 每次运行各自出报告（每次的结果目录放进 WorkBuddy 的 `workbuddy.json` 再跑 `report.ts`，得到那一次的「三方对比」表）；三次运行没有合并工具，手工汇总：token、墙钟取 3 次的中位数，通过率取 3 次里通过的比例，WorkBuddy 只有 1 次。报告里注明两点：熊宝侧评测脚本会追「继续」（nudges），WorkBuddy、Codex 手跑或单次运行没有；DeepSeek 后台按 Key 看累计用量，WorkBuddy 的 token 是前后差值，粒度和熊宝逐次调用计量不同。
- [ ] **Step 2**：汇总用户填的 `交互评分表.csv` 和截图，按维度出三家对比表。
- [ ] **Step 3**：按规格第 6 节判短板（能力：通过率低，或 token / 墙钟比任一家多 1.5 倍以上；交互：比任一家低 2 分及以上或某项完全没有；或三家都差但熊宝最差），每条写现象、证据（题 / 场景、run 链接或截图）、可能原因、建议改法、工作量，按「严重 × 频率」排序，同分改动小的先。
- [ ] **Step 4**：写报告文件，开头写清版本（熊宝自动部分的 `main` 提交号、京东云版本、Codex `CODEX_VERSION`、WorkBuddy 版本号）与样本数差异；提交；把短板清单交用户拍板。
