/**
 * 对标评测的熊宝侧：起一个真熊宝（本地 server + 本地电脑 + PostgreSQL），逐题交给员工，等它做完，把员工
 * 工作区里的产物拷出来判分，并从运行事件里读出工作方式指标。
 *
 * 执行路径：看板派活（`POST /api/channels/:id/dispatch`）。
 *   只调对话 API 拿不到电脑工具——对话里的 `computer_*` 是前端工具，由浏览器里的页面去调电脑；没有页面
 *   就没有人执行。看板派活的那一轮在服务器上跑（与例行、群聊同一个无人值守的轮次执行器），电脑工具由服务器
 *   直接执行（`computer/headless-tools.ts`），所以员工能真的跑命令、读写文件；派活还会在看板上开一张卡，
 *   办公题要查的「等验收 + workspace_file 证据」就在这张卡上。用 Playwright 驱动真实聊天也能拿到电脑工具，
 *   但要先构建前端、再起浏览器，慢而且多一层会抖的界面，所以不选它。
 *   代价：服务器上的一轮最长 5 分钟（toolkit `TURN_LIMITS.turnTimeoutMs`），到点就被停。评测脚本在
 *   这一轮没做完（被停、触顶、产物缺）时以本人身份再派一句「继续」，最多 3 次，次数记在 `nudges` 里。
 *
 * 电脑：本地起 `agent-computer`（单镜像里 `EMBEDDED_COMPUTER=on` 时由 s6 起的就是它），服务器用
 * `AGENT_COMPUTER_URL` 连它，`TENANT_RUNTIME=cloud`。所有员工共用一个工作区根目录，题目放在
 * `eval/<题名>/`（冒烟场景放在 `smoke/<场景>/`），评测脚本直接从这个目录落夹具、拷产物。
 *
 * 每道题用一个新员工、一段新对话，题与题之间不共享上下文；员工的「危险命令先问」关掉（等同 Codex 的
 * approval_policy = never），其他权限保持默认。
 *
 * 两个套件：`EVAL_SUITE=tasks`（五道题，默认）和 `EVAL_SUITE=smoke`（能力冒烟，见 smoke.ts）。
 *
 * 三条执行路径（`EVAL_PATH=board|chat|group`，默认 board，行为不变）：
 *   group 同样的题走群聊：新建含这位员工和一位同伴的 shared 群聊（`POST /api/groups`），在群里点名这位员工发题，
 *         读群聊记录里它那一行到不再排队 / 在跑；没做完在同一个群里点名发「继续」。结果写 `xiongbao-group.json`。
 *   chat  同样的题走单聊接口（期九·六）。服务器开着 `XIONGBAO_CHAT_SERVER_COMPUTER_TOOLS=on`，每道题给同一个
 *         新员工开一段单聊（`POST /api/channels` 拿到对话），客户端用 HTTP 发运行请求
 *         （运行接口 `POST …/agent/:id/run`，`forwardedProps.computerTools="server"`，和页面发的一样），读事件流
 *         到这一轮结束，不开浏览器；电脑工具由服务器执行。没做完时以本人身份在同一段对话里发「继续」，规则和
 *         看板路径的一样（最多 3 次，记在 `nudges`）。一轮在服务器上最长 25 分钟（toolkit
 *         `TURN_LIMITS.workTurnTimeoutMs`），比每题墙钟上限长，所以墙钟先到。拷产物、判分、算指标和看板路径是
 *         同一套代码；办公题里「任务卡进入等验收」只在看板路径查，单聊路径标为不适用，不算失败。
 *         结果写 `xiongbao-chat.json` / `smoke-chat.json`，产物拷进 `xiongbao-chat/`，`report.ts` 把两条路径并排出表。
 *   后台长跑冒烟 `disconnect` / `reconnect`（`EVAL_SUITE=smoke EVAL_TASKS=background`）只有单聊路径做得了，不管
 *         `EVAL_PATH` 一律走单聊接口：收到第一个工具调用后断开；disconnect 之后只轮询线程直到这一轮结束，
 *         reconnect 等 30 秒再用 `/agent/:id/connect` 重连。判分见 chat-path.ts。
 *
 * 环境变量（除 config.ts 里的门槛和模型参数外）：
 *   E2E_DATABASE_URL, E2E_ROLE_WRITER_DATABASE_URL   与 wakerflow-real-model.ts 相同
 *   EVAL_SUITE        tasks | smoke
 *   EVAL_PATH         board | chat | group，默认 board（group：新建含这位员工和一位同伴的 shared 群聊，点名发题，读群聊记录）
 *   EVAL_TASKS        all（五道对标题）、hard（加难题：compare、refactor、terminal、webform）或逗号分隔的题名
 *                     （repeat、repeat-pitfall 只能点名：同一道题在同一位员工身上连做两次，记 firstRun / secondRun；
 *                     repeat 是多步办公题，repeat-pitfall 是第一次有坑、学会后能跳过的账单导入题）；
 *                     project-wiki 也只能点名、而且只能单独跑：同一道找答案的题，第一次没有项目说明书，第二次先生成说明书，
 *                     比工具调用次数；有说明书那次用一位新员工，不是第一次那位（步骤见下面「项目说明书对比题」）；
 *                     smoke 套件里是场景名，另有 background
 *   EVAL_REPEAT_PAIRS 重复类的题（repeat、repeat-pitfall、project-wiki）连做几对，1 到 6，默认 1；每一对一位新员工、新种子（有坑可学的题），
 *                     复盘和技能只在同一对内有效；报告给出每一对和平均值
 *                     有坑可学每一对还有第三次：同一份第二次夹具、没有技能和记忆的新员工做的对照运行（不等它的复盘），
 *                     记 controlRun，验收看「有技能比没技能」
 *   EVAL_SEED         有坑可学的题的基础种子（作业里是 run id，熊宝、Codex 两个作业同一个）；没设就现抽一个并记在结果里
 *   EVAL_DEADLINE_EPOCH 作业截止时间（Unix 秒，作业开头记下）：来不及再做完一对时，剩下的对不做，已完成的照常记录；交付题剩余时间不够一题（按每题上限）就不开新题、不重跑；本机不设
 *   EVAL_XIONGBAO_MODEL  只给熊宝侧换的模型名，空表示和 EVAL_MODEL 一样（Codex 侧不受影响）
 *   EVAL_PROMPT_SLIM  on | off，传给服务器的 XIONGBAO_PROMPT_SLIM（提示词瘦身，服务器默认开）；off 用来做对照
 *   EVAL_SERVER_ENV  给服务器多带几个 XIONGBAO_ 开头的部署开关，逗号分隔的 名字=值（例如 XIONGBAO_VERIFY_NUDGE=off），用来对照开关开和关
 *   EVAL_PROMPT_CHARS 真模型下设 on，才记每道题发给模型的请求体大小（在服务器和提供方之间夹一个回环转发，
 *                     结果记录里的 promptChars，报告里的「提示词体积」表）；本机假模型一律记
 *   EVAL_RERUN_FAILED 1 | 0，默认 0：交付题没过时用新员工、新夹具重跑至多 1 次，记录里 reruns 写 1，结果取重跑那一次
 *                     （重跑后仍没过就是没过）；作业输入 rerun_failed 传这个
 *   EVAL_TASK_MINUTES 每题墙钟上限，默认 20（冒烟场景用各自的上限）
 *   EVAL_OUT          结果目录，默认 ./employee-eval-out；写 xiongbao.json / smoke.json（chat 路径是 -chat 结尾）、产物和服务器日志
 *   E2E_SERVER_PORT   默认取空闲端口
 *   EVAL_MOCK_SCRIPT  只在本机假模型下：设 research 时假模型演「调研题」——一步接一步读十几 KB 的文字，看一轮里每步
 *                     发给模型的请求有多大（请求体存在 `<结果目录>/mock-requests/`）。EVAL_MOCK_STEPS、EVAL_MOCK_BYTES、
 *                     EVAL_MOCK_SCREENSHOTS（哪几步改成打开网页再截图，如 6,12）可调；见 mock-research.ts
 *   EVAL_MOCK_SCRIPT  设 board 时假模型演「一张看板卡」：接活、计划、读、写、校验、计划打勾、交付、收尾的话，提示里有并步的那几句
 *                     （接活和读取同一步、计划和动作同一步、依赖的命令用 && 合成一条）就并成一步，用来在本机数每题模型调用次数、
 *                     对照回退开关关掉前后；见 mock-board.ts
 *   EVAL_MOCK_SCRIPT  设 early-stop 时假模型演「提前收尾」的员工：计划没做完就收尾、改完不验就收尾，看收尾提醒生效没有；见 mock-early-stop.ts
 *                     设 learn 时假模型演「重复任务」：接活、摸索、交付，带着自写技能就少摸索几步，收到复盘请求就写
 *                     一份技能，用来在本机看两次之间有没有产生技能、第二次有没有用上；见 mock-learn.ts
 *                     设 pitfall 时假模型演「有坑可学」：第一次一步步排查再按通用做法做完，带着技能一条命令做完；
 *                     EVAL_MOCK_PITFALL=copy 让第二次照抄第一次的具体值（判分应当判不通过）；见 mock-pitfall.ts
 *                     设 interaction 时假模型给四个交互场景（`EVAL_TASKS=interaction`）各演一位员工：默认演对的（应全部通过），
 *                     EVAL_MOCK_INTERACTION=wrong 演错的（每个场景在对应的判分项上失败）；见 mock-interaction.ts
 *   COMPUTER_BROWSER_MODE  传给本地电脑；没有虚拟显示的机器上设 headless
 *   EVAL_WIKI_ROOT_DIR  只给 project-wiki：本机一个目录的绝对路径，题目目录和评测起的 runner 都放在它下面（见下）；
 *                     隔离的员工用户要能读写它，所以不能在作业用户的 home 或检出目录下（工作流里是 /opt/xbeval/wiki）
 *
 * 项目说明书对比题（`EVAL_TASKS=project-wiki`，规格 §5.8 的验收）：
 *   说明书只在设备模式下有，所以这道题的服务器起在 `TENANT_RUNTIME=device`，不起服务器自己的电脑；员工的命令和文件操作都由
 *   评测自己起的一台真 runner（`runner/src/index.ts`，和用户电脑上跑的同一个程序）执行。runner 执行命令时只换工作目录、
 *   不限文件系统，所以它一律以隔离的员工用户（`EVAL_EMPLOYEE_USER`，`sudo -n -H -u`）运行，用工作流拷到 /opt 的运行副本
 *   （`EVAL_COMPUTER_DIR` 旁边的 runner/），环境里只有 PATH；隔离不了（没设用户、sudo 不可用、自检没过）就拒绝跑，
 *   不像其余题那样照旧跑。题目目录事先就知道：
 *     <EVAL_WIKI_ROOT_DIR>/lookup-a   第一次（没有说明书）
 *     <EVAL_WIKI_ROOT_DIR>/lookup-b   第二次（有说明书）；多对时是 lookup-p2-a、lookup-p2-b ……
 *     <EVAL_WIKI_ROOT_DIR>/.runner    runner 的数据目录（每次清掉重来，归员工用户、只有它读得到）
 *   步骤（脚本自己做，操作的人只要设好环境变量、备好员工用户）：
 *     0. 自检：以员工用户读评测仓库里的出题和金标准（gold/project-wiki.json）、评测进程的 /proc/<pid>/environ（模型的 key）
 *        和临时目录，都要读不到；还要写得了 EVAL_WIKI_ROOT_DIR、读得到 runner 的运行副本、有 bun。不过就中止，日志和报告
 *        备注里写原因；通过时那一行是「runner 以 xbeval 运行：……（自检通过）」。
 *     1. 以员工用户清掉并重建 .runner，建好各题目目录，逐个以员工用户 `bun <副本>/runner/src/index.ts --data-dir <.runner>
 *        --add-root <目录名>=<路径> --root-mode write` 登记成可写的文件夹，记下打出来的引用（fld_…）。
 *     2. 服务器起来、注册好之后，`POST /api/devices/pair` 取配对码，以员工用户起 `bun <副本>/runner/src/index.ts --server
 *        <评测服务器> --pair <码> --data-dir <.runner>`（日志 runner.log），轮询 `GET /api/devices` 到这台设备在线、报上了这些引用。
 *     3. 第一次：新员工，在 lookup-a 上建本地文件夹项目、设成它的当前项目，落夹具、派题。
 *     4. 第二次：落夹具，另一位新员工，在 lookup-b 上建项目、生成说明书（等到「已完成」，没完成就把原因记进结果并中止
 *        这一对），设成它的当前项目，再派同一道题。两次题面都按「当前项目的根目录」说，不提目录名。
 *   本机（假模型只验证接线，判分不代表能力）：先照工作流的隔离步骤备好员工用户和 /opt 下的运行副本（root 下免密 sudo），再
 *     EVAL_LOCAL_MOCK=1 MODEL_E2E=1 EVAL_TASKS=project-wiki EVAL_WIKI_ROOT_DIR=/opt/xbeval/wiki \
 *       EVAL_EMPLOYEE_USER=xbeval EVAL_COMPUTER_DIR=/opt/xbeval/agent-computer \
 *       E2E_DATABASE_URL=… E2E_ROLE_WRITER_DATABASE_URL=… bun scripts/e2e/employee-eval/run-xiongbao.ts
 *   真模型：在 model-e2e 工作流里 tasks 填 project-wiki（工作流已经备好员工用户、/opt/xbeval/wiki 和 EVAL_WIKI_ROOT_DIR）。
 *
 * 本机验证：EVAL_LOCAL_MOCK=1 MODEL_E2E=1 E2E_DATABASE_URL=… E2E_ROLE_WRITER_DATABASE_URL=… \
 *   bun scripts/e2e/employee-eval/run-xiongbao.ts
 * 假模型会让员工先列计划、跑一条命令读题、写一个占位文件、再跑一条校验命令，证明「员工真的调用了电脑工具，
 * 产物被拷出并送去判分」；判分结果不要求通过。单聊路径加 `EVAL_PATH=chat`；后台长跑冒烟的假模型一步一条
 * 慢命令（共 10 步、约 40 秒），让断开、轮询、重连、比对的逻辑真的跑到。
 *
 * 只打印计数、id 和状态：不打印 key、模型的回答或提供方的报错原文。
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { agreedTerms } from "../../ci/sign-up-terms.mjs";
import {
  CONNECT_PATH,
  connectRequest,
  fetchStoredMessages,
  openStream,
  RUN_PATH,
  runRequest,
  type Stream,
  type Streamed,
} from "../chat-client";
import { bookkeepingOf } from "./bookkeeping";
import {
  afterRound,
  artifactDirName,
  conversationWith,
  driveGroup,
  finishedCheck,
  limitStops,
  logFileName,
  noticeCheck,
  officeCardCheck,
  parseEvalPath,
  replayChecks,
  resultFileName,
  roundState,
  runnerLabel,
  transcriptChecks,
} from "./chat-path";
import { checkDelivCsv } from "./check-deliv-csv";
import { checkDelivApp, type DelivItem } from "./check-deliverables";
import { CHECKERS } from "./checkers";
import {
  evalGate,
  evalSeed,
  pairFits,
  repeatPairs,
  serverEnvFrom,
  taskMinutes,
  xiongbaoModel,
} from "./config";
import {
  deliveriesOf,
  noteMissingRelease,
  runDelivering,
  runListing,
  serverChecks,
} from "./deliverables-server";
import { driveScript, type Script } from "./drive-script";
import { pitfallPairSeeds } from "./gen-pitfall";
import {
  needsLoopbackSite,
  startTaskSite,
  type TaskSite,
} from "./hard-v2-site";
import {
  type RoundRecord,
  recordError,
  smokeVerdict,
  snapshotDir,
  unformedRecord,
} from "./interaction";
import {
  asUserArgv,
  canSudoAs,
  computerLaunch,
  isolatedRunnerMain,
  isolationFrom,
  openUp,
  parseProbe,
  probeCommand,
  probeNotes,
  runnerLaunch,
  WIKI_NEEDS_ISOLATION,
  wikiIsolationProblem,
} from "./isolation";
import {
  backgroundOf,
  callTrace,
  fastPathBounceLine,
  type LearnedState,
  learningDiff,
  logTypeCounts,
  logTypeCountsLine,
  newSkillBodies,
  retroLogLines,
  retroWaitFor,
  skillBodyLog,
  turnEnded,
  turnStateLine,
  waitForRetro,
} from "./learning";
import {
  archiveRunLeftovers,
  type Check,
  check,
  copyTree,
  type DELIVERABLES_SUITE,
  EDITS_CODE_TASKS,
  HARD_SUITE,
  isDeliverableTask,
  isRepeatTask,
  listFiles,
  materialize,
  PROJECT_WIKI_TASK,
  projectTaskPrompt,
  REPEAT_PITFALL_TASK,
  result,
  selectTasks,
  TASK_TITLES,
  type TaskName,
  taskPrompt,
} from "./lib";
import {
  analyzeXiongbao,
  asksQuestion,
  type Capabilities,
  callSeries,
  featureProbe,
  lastAssistantText,
  NOT_APPLICABLE,
  observedFeatures,
  runErrorsIn,
  snapshotHasReasoning,
  snapshotMessages,
  summarizePrompts,
  TOOL,
  type ToolCall,
  toolCallsFromMessages,
  toolCallsOf,
  withObserved,
} from "./metrics";
import { boardMockWanted, boardPolicy } from "./mock-board";
import { earlyStopPolicy, earlyStopWanted } from "./mock-early-stop";
import {
  interactionMode,
  interactionPolicy,
  interactionWanted,
} from "./mock-interaction";
import { learnPolicy } from "./mock-learn";
import { type MockRequest, type MockTurn, startMockModel } from "./mock-model";
import { pitfallPolicy } from "./mock-pitfall";
import { researchPolicy, researchScriptFrom } from "./mock-research";
import { isLastRunOfPair, pairEmployees } from "./pair-quota";
import {
  generateWiki,
  pairWikiDevice,
  useProject,
  WIKI_RUNNER_DATA_DIR,
  wikiRootDirFrom,
  wikiRunDir,
} from "./project-wiki-run";
import { startPromptRecorder } from "./prompt-recorder";
import {
  combinePairs,
  combineRepeat,
  type EvalPath,
  type EvalRecord,
  type EvalResults,
  type RunLearning,
  withWikiSaving,
  writeResults,
} from "./records";
import { withRerun } from "./rerun";
import {
  type BackgroundKind,
  placeSmoke,
  type SmokeScenario,
  selectSmoke,
} from "./smoke";
import {
  settleEarlierRuns,
  settleLine,
  stopLine,
  stopPath,
  stopRunning,
} from "./timeout-stop";
import {
  modelSpans,
  toolDurationsByName,
  toolSpans,
  topToolsLine,
  wallSplit,
  wallSplitLine,
} from "./wall-split";

const ROOT = resolve(import.meta.dir, "../../..");
const SERVER_DIR = resolve(ROOT, "server");
const COMPUTER_DIR = resolve(ROOT, "agent-computer");
const MAX_NUDGES = 3;
const NUDGE =
  "继续完成上面交代的任务，直到要求全部做完；做完后自己核对一遍再结束。";

// ---------------------------------------------------------------------------------------------
// 门槛与配置
// ---------------------------------------------------------------------------------------------

const verdict = evalGate(process.env);
if (!verdict.ok) {
  console.error(`run-xiongbao refused: ${verdict.reason}`);
  process.exit(2);
}
/** 熊宝侧的模型：`EVAL_XIONGBAO_MODEL` 有值就用它（只影响这一侧，Codex 侧仍用 `EVAL_MODEL`）。 */
const modelChoice = xiongbaoModel(process.env, verdict.config.model);
if (!modelChoice.ok) {
  console.error(`run-xiongbao refused: ${modelChoice.reason}`);
  process.exit(2);
}
const config = { ...verdict.config, model: modelChoice.model };
delete process.env.MODEL_E2E_API_KEY;
/** 重复类的题连做几对（`EVAL_REPEAT_PAIRS`，默认 1），和夹具的基础种子（`EVAL_SEED`）。 */
const pairChoice = repeatPairs(process.env);
if (!pairChoice.ok) {
  console.error(`run-xiongbao refused: ${pairChoice.reason}`);
  process.exit(2);
}
const pairCount = pairChoice.pairs;
const baseSeed = evalSeed(process.env);
const suite = process.env.EVAL_SUITE?.trim() === "smoke" ? "smoke" : "tasks";
if (suite === "smoke" && process.env.EVAL_PATH?.trim() === "group") {
  console.error(
    "run-xiongbao refused: EVAL_PATH=group 只做交付题等 tasks 套件，能力冒烟没有群聊路径",
  );
  process.exit(2);
}
let evalPath: EvalPath;
try {
  evalPath = parseEvalPath(process.env.EVAL_PATH);
} catch (error) {
  console.error(
    `run-xiongbao refused: ${error instanceof Error ? error.message : "bad EVAL_PATH"}`,
  );
  process.exit(2);
}
const databaseUrl = process.env.E2E_DATABASE_URL?.trim() ?? "";
const roleWriterDatabaseUrl =
  process.env.E2E_ROLE_WRITER_DATABASE_URL?.trim() ?? "";
if (!databaseUrl || !roleWriterDatabaseUrl) {
  console.error(
    "run-xiongbao refused: E2E_DATABASE_URL and E2E_ROLE_WRITER_DATABASE_URL are required",
  );
  process.exit(2);
}
const OUT = resolve(process.env.EVAL_OUT?.trim() || "employee-eval-out");
mkdirSync(OUT, { recursive: true });
const rerunFailed = process.env.EVAL_RERUN_FAILED?.trim() === "1";
const tasks: TaskName[] =
  suite === "tasks" ? selectTasks(process.env.EVAL_TASKS, HARD_SUITE) : [];
const scenarios: SmokeScenario[] =
  suite === "smoke" ? selectSmoke(process.env.EVAL_TASKS) : [];
/**
 * 项目说明书对比题（`EVAL_TASKS=project-wiki`）：服务器起在设备模式，评测自己起一台真 runner 配对上来，题目目录
 * 放在 `EVAL_WIKI_ROOT_DIR` 下事先知道的位置（见文件头的步骤）。
 */
const wikiRun = tasks.includes(PROJECT_WIKI_TASK);
let wikiRootDir = "";
if (wikiRun) {
  // The runner runs as the isolated employee user, who cannot enter the job's home or the checkout.
  const chosen = wikiRootDirFrom(process.env, tasks, [
    process.env.HOME?.trim() ?? "",
    resolve(import.meta.dir, "../../../.."),
    process.env.GITHUB_WORKSPACE?.trim() ?? "",
  ]);
  if (!chosen.ok) {
    console.error(`run-xiongbao refused: ${chosen.reason}`);
    process.exit(2);
  }
  wikiRootDir = chosen.dir;
}
/** 这道题实际走的路径：后台长跑冒烟和交互场景（带剧本）只有单聊路径做得了，不管 `EVAL_PATH`。 */
const pathOf = (scenario?: SmokeScenario): EvalPath =>
  scenario?.background || scenario?.followUps ? "chat" : evalPath;
/** 服务器要不要开着「单聊的电脑工具由服务器执行」的部署开关。 */
const needsChat =
  evalPath === "chat" ||
  scenarios.some((scenario) => scenario.background || scenario.followUps);
const minutes = taskMinutes(process.env);
const features = featureProbe(ROOT);
/**
 * 记录每道题发给模型的请求体大小（提示词体积）：本机假模型模式一律记；真模型下 `EVAL_PROMPT_CHARS=on` 才记，
 * 因为要在服务器和提供方之间夹一个回环转发（见 prompt-recorder.ts），服务器的模型地址校验得放开回环地址。
 */
const recordPrompts =
  config.mock || process.env.EVAL_PROMPT_CHARS?.trim() === "on";
/**
 * 服务器要不要放开回环地址（`AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS`，只开发和评测用）：假模型和请求记录都讲回环上的
 * 明文 http；网页表单题的夹具网站也在回环地址上，员工的浏览器要打得开它。评测机是一次性的，员工本来就能在
 * 它的命令行里访问回环地址，这里放开的只是浏览器和模型地址校验。
 */
const allowLoopback = recordPrompts || tasks.some(needsLoopbackSite);

// ---------------------------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------------------------

async function until<T>(
  what: string,
  probe: () =>
    | Promise<T | undefined | null | false>
    | T
    | undefined
    | null
    | false,
  timeoutMs: number,
  everyMs = 1000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      last = (error instanceof Error ? error.message : "unknown").slice(0, 200);
    }
    if (Date.now() > deadline)
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for ${what}${last ? ` (${last})` : ""}`,
      );
    await Bun.sleep(everyMs);
  }
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

// ---------------------------------------------------------------------------------------------
// 本机假模型（只在 EVAL_LOCAL_MOCK=1 时）
// ---------------------------------------------------------------------------------------------

/**
 * 不懂题目，只按固定节奏动手：列计划 → 跑命令读题 → 写占位文件 → 跑校验命令 → 计划打勾 → 收尾。
 * 题目目录从交代里认（`eval/<题>` 或 `smoke/<场景>`）。
 */
const researchScript = researchScriptFrom(process.env);
function mockPolicy(request: MockRequest): MockTurn {
  // `EVAL_MOCK_SCRIPT=early-stop`：提前收尾的员工，看收尾提醒有没有生效（见 mock-early-stop.ts）。
  if (earlyStopWanted(process.env)) return earlyStopPolicy(request);
  // `EVAL_MOCK_SCRIPT=interaction`：交互场景一对一错的剧本，`EVAL_MOCK_INTERACTION=wrong` 演错的（见 mock-interaction.ts）。
  if (interactionWanted(process.env))
    return interactionPolicy(request, interactionMode(process.env));
  // `EVAL_MOCK_SCRIPT=board`：一张看板卡从接活到交付的固定几步，按提示里有没有并步的话并步（见 mock-board.ts）。
  if (boardMockWanted(process.env)) return boardPolicy(request);
  // `EVAL_MOCK_SCRIPT=research`：一步接一步读大段文字，看一轮里每步的请求有多大。
  if (researchScript)
    return researchPolicy(request, researchScript, `${mock?.url}/page`);
  const dir =
    /((?:eval|smoke)\/[a-z0-9-]+)/.exec(request.lastUser)?.[1] ?? "eval";
  // `EVAL_MOCK_SCRIPT=pitfall`：有坑可学的重复题，第一次排查，带着技能就一条命令；`EVAL_MOCK_PITFALL=copy` 第二次照抄第一次的值。
  if (process.env.EVAL_MOCK_SCRIPT?.trim() === "pitfall")
    return pitfallPolicy(request, dir, process.env, WORKSPACE);
  // `EVAL_MOCK_SCRIPT=learn`：重复任务的剧本，带着技能就走短路径；复盘的请求按这件事写一份技能。
  if (process.env.EVAL_MOCK_SCRIPT?.trim() === "learn")
    return learnPolicy(request, dir);
  const done = request.toolResultsSinceUser;
  // 冒烟「长任务」：一步一条命令，追加 1..55，用来在本机走一遍触顶与续跑。
  const long = /单独\*{0,2}调用一次命令工具/.exec(request.lastUser);
  if (long) {
    const count = Number(/1 到 (\d+)/.exec(request.lastUser)?.[1] ?? "55");
    return done < count
      ? {
          tools: [
            {
              name: TOOL.command,
              arguments: { command: `echo ${done + 1} >> ${dir}/log.txt` },
            },
          ],
        }
      : { text: `已追加 ${count} 行（假模型）。` };
  }
  // 后台长跑冒烟：一步一条慢命令（每条 sleep 4 秒），共 10 步、约 40 秒，断开和重连都落在中途。
  if (/smoke\/(?:disconnect|reconnect)/.test(request.lastUser)) {
    const steps = 10;
    return done < steps
      ? {
          tools: [
            {
              name: TOOL.command,
              arguments: {
                command: `sleep 4 && echo step-${done + 1} >> ${dir}/progress.log`,
              },
            },
          ],
        }
      : { text: `已走完 ${steps} 步（假模型）。` };
  }
  const planned = request.offeredTools.includes(TOOL.plan);
  const plan = (status: "pending" | "done") => ({
    name: TOOL.plan,
    arguments: {
      items: [
        { text: "读题", status: status === "done" ? "done" : "in_progress" },
        { text: "写产物", status },
      ],
    },
  });
  const steps: MockTurn[] = [
    {
      tools: [
        ...(planned ? [plan("pending")] : []),
        {
          name: TOOL.command,
          arguments: { command: `ls -la ${dir} && cat ${dir}/TASK.md || true` },
        },
      ],
    },
    {
      tools: [
        {
          name: TOOL.write,
          arguments: {
            path: `${dir}/mock-output.md`,
            contents: "假模型写下的占位产物\n",
          },
        },
      ],
    },
    {
      tools: [
        {
          name: TOOL.command,
          arguments: {
            command: `test -f ${dir}/mock-output.md && echo checked-by-mock`,
          },
        },
      ],
    },
    ...(planned ? [{ tools: [plan("done")] }] : []),
    { text: "做完了：占位产物已写好并核对过（假模型）。" },
  ];
  // 第一步可能一次发两个工具调用，之后每步一个：按已收到的结果数算走到了第几步。
  const first = planned ? 2 : 1;
  const index = done === 0 ? 0 : 1 + Math.max(0, done - first);
  return steps[Math.min(index, steps.length - 1)] as MockTurn;
}

let deploymentHits = 0;
const deploymentStub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (!/\/models\/?$/.test(new URL(request.url).pathname))
      deploymentHits += 1;
    return new Response(null, { status: 503 });
  },
});
/**
 * 假模型收到的每一步请求体原样存进 `<结果目录>/mock-requests/`：系统提示、工具定义、历史消息都在里面，
 * `token-breakdown.ts --requests <目录>` 按它算每一步各部分占多少 token。只在本机假模型模式下写。
 */
let mockRequestCount = 0;
function keepMockRequest(request: MockRequest) {
  mockRequestCount += 1;
  const dir = join(OUT, "mock-requests");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${String(mockRequestCount).padStart(3, "0")}.json`),
    `${JSON.stringify(request.raw)}\n`,
  );
}
const mock = config.mock
  ? startMockModel((request) => {
      keepMockRequest(request);
      return mockPolicy(request);
    })
  : null;
const upstreamBaseUrl = mock ? `${mock.url}/v1` : config.baseUrl;
const recorder =
  recordPrompts && upstreamBaseUrl
    ? startPromptRecorder(upstreamBaseUrl)
    : null;
const providerBaseUrl = recorder ? recorder.url : upstreamBaseUrl;

// ---------------------------------------------------------------------------------------------
// 电脑和服务器
// ---------------------------------------------------------------------------------------------

/*
 * 员工的电脑与仓库隔离（isolation.ts）：CI 里设了 EVAL_EMPLOYEE_USER 且能免密 sudo 时，`agent-computer` 以该用户运行，
 * 员工的命令读不到评测仓库和工作区以外的评测文件；否则照旧，日志里说明，不让评测失败。
 */
const requestedIsolation = isolationFrom(process.env, process.platform);
const isolation =
  requestedIsolation && canSudoAs(requestedIsolation)
    ? requestedIsolation
    : undefined;
if (!isolation && !wikiRun)
  console.log(
    `   员工电脑未与仓库隔离（${requestedIsolation ? "sudo 不可用或没有运行副本目录" : "没设 EVAL_EMPLOYEE_USER，或不是 Linux"}），照旧运行`,
  );
/*
 * 项目说明书题的 runner 执行员工的命令时只换工作目录、不限文件系统：以作业用户运行，员工的命令就读得到评测仓库里的金标准
 * 和评测进程的 /proc/<pid>/environ（模型的 key）。所以这道题不像其余题那样「没隔离照旧跑」：隔离不了就拒绝启动。
 */
if (wikiRun && !isolation) {
  console.error(
    `run-xiongbao refused: ${WIKI_NEEDS_ISOLATION}${requestedIsolation ? "（设了，但 sudo 不可用或没有运行副本目录）" : ""}`,
  );
  process.exit(2);
}
// 隔离时员工用户建的文件、评测建给它写的文件都放开读写：评测进程要拷产物、归档、清理。
if (isolation) process.umask(0);
const scratch = mkdtempSync(join(tmpdir(), "xiongbao-eval-"));
/**
 * 题目目录的根。项目说明书题放在 `EVAL_WIKI_ROOT_DIR`（事先知道，题目目录要登记成设备上的文件夹、当员工的项目根），
 * 其余题放在这次运行的临时目录里。
 */
const WORKSPACE = wikiRun ? wikiRootDir : join(scratch, "workspace");
mkdirSync(WORKSPACE, { recursive: true });
mkdirSync(join(scratch, "profiles"), { recursive: true });
mkdirSync(join(scratch, "done-runs"), { recursive: true });
if (isolation) {
  // 临时目录只许穿过（不许列出）；工作区和浏览器资料目录给员工用户读写；归档目录只有 runner 自己读得到。
  chmodSync(scratch, 0o711);
  chmodSync(WORKSPACE, 0o777);
  chmodSync(join(scratch, "profiles"), 0o777);
  chmodSync(join(scratch, "done-runs"), 0o700);
}
const COMPUTER_TOKEN = randomBytes(24).toString("hex");
const COMPUTER_PORT = await freePort();
const PORT = Number(process.env.E2E_SERVER_PORT?.trim() || (await freePort()));
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ADMIN_EMAIL = `eval-${randomUUID().slice(0, 8)}@example.test`;

let computer: Subprocess | undefined;
let server: Subprocess | undefined;
/** 项目说明书题配对上来的 runner（真的设备端），和它在服务器上的设备 id、各题目目录登记后的引用。 */
let wikiRunner: Subprocess | undefined;
let wikiDevice: { deviceId: string; refs: Map<string, string> } | undefined;

/** 日志文件的最后几行（单行化），电脑起不来时打进作业日志：日志文件只在评测产物里，不下载看不到。 */
function logTail(path: string, lines = 15): string {
  try {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .slice(-lines)
      .join(" | ");
  } catch {
    return "（没有日志）";
  }
}

function logFile(name: string): number {
  return openSync(join(OUT, name), "w");
}

async function startComputer() {
  const computerLog = join(OUT, logFileName("computer", evalPath));
  const fd = logFile(logFileName("computer", evalPath));
  const launch = computerLaunch(
    isolation,
    {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      PORT: String(COMPUTER_PORT),
      WORKSPACE_DIR: WORKSPACE,
      PROFILES_DIR: join(scratch, "profiles"),
      COMPUTER_TOKEN,
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH
        ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }
        : {}),
      // 没有虚拟显示的机器上，本机验证可以设 headless。
      ...(process.env.COMPUTER_BROWSER_MODE
        ? { COMPUTER_BROWSER_MODE: process.env.COMPUTER_BROWSER_MODE }
        : {}),
    },
    COMPUTER_DIR,
  );
  computer = Bun.spawn(launch.argv, {
    cwd: launch.cwd,
    env: launch.env,
    stdout: fd,
    stderr: fd,
  });
  closeSync(fd);
  await until(
    "the computer to answer",
    async () => {
      if (computer?.exitCode !== null)
        throw new Error(
          `computer exited ${computer?.exitCode}: ${logTail(computerLog)}`,
        );
      const response = await fetch(`http://127.0.0.1:${COMPUTER_PORT}/exec`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${COMPUTER_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ command: "echo ready" }),
        signal: AbortSignal.timeout(3000),
      });
      return response.status === 200;
    },
    90_000,
    500,
  );
  console.log(`   computer on :${COMPUTER_PORT}, workspace ${WORKSPACE}`);
}

/**
 * 开始时的自检：以员工身份（走电脑的 /exec）读评测仓库里的出题源码和工作区以外的评测目录。读得到就标「未隔离」
 * （日志和报告，不让评测失败）；读不到才算隔离成功。路径在这里展开成绝对路径，员工的命令环境里没有 `$GITHUB_WORKSPACE`。
 * CI 上确认隔离生效：看日志里「员工的命令读不到评测仓库（自检通过）」那一行，或报告备注里同一句。
 */
async function checkIsolation(): Promise<string[]> {
  const genPitfall = join(import.meta.dir, "gen-pitfall.ts");
  const workspaceRoot = process.env.GITHUB_WORKSPACE?.trim();
  try {
    const response = await fetch(`http://127.0.0.1:${COMPUTER_PORT}/exec`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${COMPUTER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        command: probeCommand({
          repoFiles: [
            genPitfall,
            ...(workspaceRoot
              ? [
                  join(
                    workspaceRoot,
                    "xiongbao/scripts/e2e/employee-eval/gen-pitfall.ts",
                  ),
                ]
              : []),
          ],
          scratchPaths: [scratch, join(scratch, "done-runs")],
          workspace: WORKSPACE,
        }),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      stdout?: string;
    };
    return probeNotes(isolation, parseProbe(body.stdout ?? ""));
  } catch (thrown) {
    return [
      `员工电脑与仓库的隔离自检没跑成：${thrown instanceof Error ? thrown.message : String(thrown)}`,
    ];
  }
}

/**
 * 项目说明书题开始前的自检（`checkIsolation` 的同一份探针，换成直接以员工用户跑：这道题没有服务器自己的电脑）：
 * 员工用户读不到评测仓库里的出题和金标准、读不到评测进程的 /proc/<pid>/environ（模型的 key）和临时目录，写得了题目目录的根，
 * 读得到 runner 的运行副本。不过就抛错，这道题不跑。CI 上看日志里「runner 以 xbeval 运行……（自检通过）」那一行。
 */
function checkWikiIsolation(): string {
  if (!isolation) throw new Error(WIKI_NEEDS_ISOLATION);
  const workspaceRoot = process.env.GITHUB_WORKSPACE?.trim();
  const repoFiles = ["gen-pitfall.ts", "gold/project-wiki.json"].flatMap(
    (name) => [
      join(import.meta.dir, name),
      ...(workspaceRoot
        ? [join(workspaceRoot, "xiongbao/scripts/e2e/employee-eval", name)]
        : []),
    ],
  );
  const [command = "sudo", ...args] = asUserArgv(isolation, [
    "sh",
    "-c",
    probeCommand({
      repoFiles,
      scratchPaths: [scratch, join(scratch, "done-runs")],
      workspace: WORKSPACE,
      secretFiles: [`/proc/${process.pid}/environ`],
      requiredFiles: [isolatedRunnerMain(isolation)],
      tools: ["bun"],
    }),
  ]);
  const ran = Bun.spawnSync([command, ...args], {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (ran.exitCode !== 0)
    throw new Error(
      `project-wiki 的隔离自检没跑成（sudo -u ${isolation.user} 退出 ${ran.exitCode}），不跑 project-wiki`,
    );
  const problem = wikiIsolationProblem(
    isolation,
    parseProbe(ran.stdout.toString()),
  );
  if (problem) throw new Error(problem);
  return `runner 以 ${isolation.user} 运行：读不到评测仓库、评测进程的环境变量和临时目录（自检通过）`;
}

async function startServer() {
  const fd = logFile(logFileName("server", evalPath));
  server = Bun.spawn(["bun", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      NODE_ENV: "test",
      PORT: String(PORT),
      DATABASE_URL: databaseUrl,
      ROLE_WRITER_DATABASE_URL: roleWriterDatabaseUrl,
      KEY_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: ORIGIN,
      XIONGBAO_PUBLIC_URL: ORIGIN,
      INITIAL_ADMIN_EMAILS: ADMIN_EMAIL,
      // 评测账号不经邀请直接注册。
      SIGNUP_MODE: "open",
      INTELLIGENCE_MODE: "local",
      TENANT_PACKAGE_DIR: "../examples/xiongbao",
      // 项目说明书只在设备模式下有：那道题的员工在评测起的 runner 上干活（见 startWikiDevice）。
      TENANT_RUNTIME: wikiRun ? "device" : "cloud",
      // 设备模式下员工的命令和文件都去配对的设备，不起、不连服务器自己的电脑，和正式部署一样。
      ...(wikiRun
        ? {}
        : {
            EMBEDDED_COMPUTER: "on",
            AGENT_COMPUTER_URL: `http://127.0.0.1:${COMPUTER_PORT}`,
            COMPUTER_TOKEN,
          }),
      // 单聊路径：带了 computerTools=server 的运行才由服务器执行电脑工具，部署开关要开着（默认关）。
      ...(needsChat ? { XIONGBAO_CHAT_SERVER_COMPUTER_TOOLS: "on" } : {}),
      // 部署自己的模型是个只回 503 的桩：所有模型调用都必须走员工绑定的模型库条目（结束时断言）。
      OPENAI_BASE_URL: `http://127.0.0.1:${deploymentStub.port}/v1`,
      OPENAI_API_KEY: "eval-deployment-stub-not-a-secret",
      DO_NOT_TRACK: "1",
      // 提示词瘦身开关（`EVAL_PROMPT_SLIM=on|off`，不写就用服务器的默认：开）。off 用来做对照。
      ...(process.env.EVAL_PROMPT_SLIM?.trim()
        ? { XIONGBAO_PROMPT_SLIM: process.env.EVAL_PROMPT_SLIM.trim() }
        : {}),
      // 对照用：再带几个 XIONGBAO_ 开头的部署开关（`EVAL_SERVER_ENV=名字=值,…`）。
      ...serverEnvFrom(process.env.EVAL_SERVER_ENV),
      // 回环地址上的明文 http（假模型、请求记录、夹具网站）才打开开发用的开关；其余真模型运行里 SSRF 防护保持全开。
      ...(allowLoopback ? { AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS: "true" } : {}),
    },
    stdout: fd,
    stderr: fd,
  });
  closeSync(fd);
  await until(
    "the server /health",
    async () => {
      if (server?.exitCode !== null)
        throw new Error(`server exited ${server?.exitCode}`);
      const response = await fetch(`${ORIGIN}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return response.status === 200;
    },
    120_000,
    500,
  );
  console.log(`   server on ${ORIGIN}`);
}

async function stop(process_: Subprocess | undefined) {
  if (!process_ || process_.exitCode !== null) return;
  process_.kill("SIGTERM");
  const exited = await Promise.race([
    process_.exited.then(() => true),
    Bun.sleep(10_000).then(() => false),
  ]);
  if (!exited) {
    process_.kill("SIGKILL");
    await process_.exited;
  }
}

// ---------------------------------------------------------------------------------------------
// API（带注册时拿到的会话 cookie）
// ---------------------------------------------------------------------------------------------

const cookies = new Map<string, string>();

async function api<T = Record<string, unknown>>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  data?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      ...(cookies.size
        ? {
            cookie: [...cookies]
              .map(([name, value]) => `${name}=${value}`)
              .join("; "),
          }
        : {}),
      ...(data === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(30_000),
  });
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(";")[0] ?? "";
    const at = pair.indexOf("=");
    if (at > 0) cookies.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body: body as T };
}

function must(
  response: { status: number; body: unknown },
  expected: number[],
  what: string,
) {
  if (!expected.includes(response.status)) {
    const error = (response.body as { error?: unknown } | null)?.error;
    throw new Error(
      `${what}: HTTP ${response.status}${typeof error === "string" ? ` ${error.slice(0, 120)}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// 以租户身份读库：运行事件和 token 计量
// ---------------------------------------------------------------------------------------------

const { createDatabase } = await import("../../../server/src/db/client");
const schema = await import("../../../server/src/db/schema");
const { runAsTenant } = await import("../../../server/src/tenant/context");
// 服务器把大段工具输出存在工作区根下的这个目录里；每次运行做完要把它和题目目录一起移出工作区。
const { WORKSPACE_OUTPUT_DIR } = await import(
  "../../../server/src/tool-output"
);
const database = createDatabase(databaseUrl, { max: 2 });
let tenant = "";

type AgUiEvent = Record<string, unknown> & { type?: string };

async function eventsOf(runIds: string[]): Promise<AgUiEvent[]> {
  if (!runIds.length) return [];
  // 读整张表再在这里筛：评测库是一次性的，行数很少；这样也不必在脚本里引数据库查询库。
  const rows = await runAsTenant(tenant, () =>
    database
      .select({
        runId: schema.threadRunEvents.runId,
        seq: schema.threadRunEvents.seq,
        event: schema.threadRunEvents.event,
      })
      .from(schema.threadRunEvents),
  );
  return runIds.flatMap((runId) =>
    rows
      .filter((row) => row.runId === runId)
      .sort((a, b) => a.seq - b.seq)
      .map(
        (row) =>
          (typeof row.event === "string"
            ? JSON.parse(row.event)
            : row.event) as AgUiEvent,
      ),
  );
}

/**
 * 这几轮运行在库里留下的头信息和对话快照：每轮应有几条事件（`thread_runs.event_count`）、实际存下几条，以及
 * 这条对话最新的消息快照。事件整批没存进库时（见 metrics.ts 的 `toolCallsFromMessages`），工具调用改从快照读。
 */
async function storedRuns(runIds: string[]) {
  if (!runIds.length) return { expected: 0, messages: [] as unknown[] };
  const runs = await runAsTenant(tenant, () =>
    database
      .select({
        id: schema.threadRuns.id,
        threadId: schema.threadRuns.threadId,
        eventCount: schema.threadRuns.eventCount,
      })
      .from(schema.threadRuns),
  );
  const mine = runs.filter((run) => runIds.includes(run.id));
  const threadIds = new Set(mine.map((run) => run.threadId));
  const threads = await runAsTenant(tenant, () =>
    database
      .select({
        id: schema.threads.id,
        messages: schema.threads.messagesSnapshot,
      })
      .from(schema.threads),
  );
  return {
    expected: mine.reduce((total, run) => total + run.eventCount, 0),
    messages: threads
      .filter((thread) => threadIds.has(thread.id))
      .flatMap((thread) => snapshotMessages(thread.messages)),
  };
}

async function tokenRows(agentId: string, since: Date) {
  const rows = await runAsTenant(tenant, () =>
    database.select().from(schema.modelTokenCalls),
  );
  return rows.filter(
    (row) =>
      row.agentId === agentId &&
      new Date(row.startedAt).getTime() >= since.getTime() - 1000,
  );
}

/** 一段对话下的全部运行（含审批、续接带出来的），按开始时间从早到晚。 */
async function runsOfThread(threadId: string) {
  const rows = await runAsTenant(tenant, () =>
    database
      .select({
        id: schema.threadRuns.id,
        threadId: schema.threadRuns.threadId,
        createdAt: schema.threadRuns.createdAt,
      })
      .from(schema.threadRuns),
  );
  return rows
    .filter((row) => row.threadId === threadId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * 一轮在库里的状态：`running`（心跳还在）、`finished`、`interrupted`；一次写完的轮没有活性行，读作 `finished`；
 * 运行记录还没出现读作 undefined。
 */
async function turnStatus(runId: string): Promise<string | undefined> {
  const live = await runAsTenant(tenant, () =>
    database
      .select({
        runId: schema.threadRunLiveness.runId,
        status: schema.threadRunLiveness.status,
      })
      .from(schema.threadRunLiveness),
  );
  const row = live.find((item) => item.runId === runId);
  if (row) return row.status;
  const runs = await runAsTenant(tenant, () =>
    database.select({ id: schema.threadRuns.id }).from(schema.threadRuns),
  );
  return runs.some((run) => run.id === runId) ? "finished" : undefined;
}

/** 一轮在库里读到的状态：事件里有没有收尾事件、活性状态、事件数、最后一个事件的时间（事件带时间戳才有）。 */
async function readTurn(runId: string) {
  const events = await eventsOf([runId]);
  const stamps = events
    .map((event) => Number(event.timestamp))
    .filter((value) => Number.isFinite(value) && value > 0);
  return {
    reading: {
      terminalEvent: events.some(
        (event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR",
      ),
      status: await turnStatus(runId),
    },
    eventCount: events.length,
    ...(stamps.length > 0 ? { lastEventAt: Math.max(...stamps) } : {}),
  };
}

/** 这位员工在服务器上还在跑的轮（运行记录属于这位员工、活性状态是 running）。 */
async function runningRunsOf(agentId: string) {
  const live = await runAsTenant(tenant, () =>
    database
      .select({
        runId: schema.threadRunLiveness.runId,
        status: schema.threadRunLiveness.status,
      })
      .from(schema.threadRunLiveness),
  );
  const running = new Set(
    live.filter((row) => row.status === "running").map((row) => row.runId),
  );
  if (running.size === 0) return [];
  const runs = await runAsTenant(tenant, () =>
    database
      .select({
        id: schema.threadRuns.id,
        threadId: schema.threadRuns.threadId,
        agentId: schema.threadRuns.agentId,
      })
      .from(schema.threadRuns),
  );
  return runs
    .filter((run) => run.agentId === agentId && running.has(run.id))
    .map((run) => ({ runId: run.id, threadId: run.threadId }));
}

/**
 * 超时了：停掉这次运行在服务器上还在跑的每一轮，等它们变成非 running（最多 30 秒），在作业日志里打一行。
 * 走对话的「停止」接口（`POST …/agent/:员工/stop/:对话`，前缀和单聊的运行接口一样，请求体 `{ runId }`）：单聊和看板派活的轮都
 * 跑在某段对话里，同一个接口都停得了。失败只打一行日志，不让评测失败。
 */
async function stopTimedOutRuns(agentId: string, driven: Driven) {
  const threadId = driven.threadId ?? driven.channelThreadId;
  if (!threadId) {
    console.log("   超时：没有对话可停（没有拿到对话 id）");
    return;
  }
  try {
    // 单聊路径的运行号按对话读（审批、续接带出来的轮也要停）；看板路径用派活时拿到的。
    const runIds = driven.threadId
      ? (await runsOfThread(threadId)).map((run) => run.id)
      : driven.runIds;
    const outcome = await stopRunning({
      runIds,
      statusOf: turnStatus,
      stop: async (runId) => {
        const answered = await api<{ stopped?: boolean }>(
          "POST",
          stopPath(agentId, threadId),
          { runId },
        );
        return answered.status === 200 && answered.body?.stopped === true;
      },
    });
    console.log(stopLine(outcome));
  } catch (thrown) {
    console.log(
      `   超时：停服务器上的轮失败（${thrown instanceof Error ? thrown.message : String(thrown)}）`,
    );
  }
}

/** 这个人的 `reply` 发件箱行：完成通知（九·五）按推送设备各记一条，去重键 `reply:turn-end:<运行>:…`。 */
async function replyOutbox() {
  const rows = await runAsTenant(tenant, () =>
    database
      .select({
        dedupeKey: schema.deliveryOutbox.dedupeKey,
        kind: schema.deliveryOutbox.kind,
        state: schema.deliveryOutbox.state,
        ownerUserId: schema.deliveryOutbox.ownerUserId,
      })
      .from(schema.deliveryOutbox),
  );
  return rows.filter((row) => row.ownerUserId === tenant);
}

/**
 * 给本人记一个推送设备（假的令牌）：完成通知只有在本人有地方可发（推送设备、绑定的聊天平台）时才记发件箱行，
 * 评测账号什么都没有，没有它就没有「通知记录」可查。只写这一行，不配推送服务，所以不会真的往外发。
 */
async function registerStandInDevice() {
  await runAsTenant(tenant, () =>
    database.insert(schema.pushDevices).values({
      id: randomUUID(),
      ownerUserId: tenant,
      token: `ExponentPushToken[eval-${randomUUID().replaceAll("-", "")}]`,
      projectId: randomUUID(),
      platform: "android",
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// 一道题
// ---------------------------------------------------------------------------------------------

let modelRef = "";
let firstAgent = "";

/** 重复任务的员工（第一次那位、对照那位）要全新的；建不出来（名额满了）时不能退回到别的员工，那位带着技能。 */
class FreshEmployeeUnavailable extends Error {}

async function newEmployee(label: string, fresh = false): Promise<string> {
  const fields = {
    name: `评测员工·${label}`,
    title: "全能员工",
    roleDescription: "把交代的工作一次做完：先想清楚，动手做，做完自己核对。",
    visibility: "private",
  };
  const created = await api<{ agent: { id: string } }>(
    "POST",
    "/api/agents",
    fields,
  );
  if (created.status === 402 && fresh)
    throw new FreshEmployeeUnavailable("员工名额不够，建不出这一对要的新员工");
  if (created.status === 402 && firstAgent) return firstAgent;
  must(created, [201], "create employee");
  const id = created.body.agent.id;
  must(
    await api("PATCH", `/api/agents/${id}`, { ...fields, modelRef }),
    [200],
    "bind the model",
  );
  // 等同 Codex 的 approval_policy = never：危险命令不再先问（其他权限照旧）。
  const security = await api(
    "PATCH",
    `/api/approvals/employees/${id}/security`,
    {
      dangerousCommands: "off",
      sensitivePaths: "ask",
      extraSensitivePaths: [],
      disabledDefaultPaths: [],
    },
  );
  if (security.status !== 200)
    console.log(
      `   (security settings left at defaults: HTTP ${security.status})`,
    );
  // 退回用的员工只认普通题的：重复任务的员工每一对做完会删掉，也带着技能。
  if (!firstAgent && !fresh) firstAgent = id;
  return id;
}

type Card = {
  id: string;
  status: string;
  runRef: string | null;
  executorAgentId: string | null;
  deliverableRef: { workspaceFiles?: string[] } | null;
  updatedAt?: string;
};

async function cards(): Promise<Card[]> {
  const response = await api<{ tasks: Card[] }>("GET", "/api/tasks");
  return response.status === 200 ? response.body.tasks : [];
}

/** 一轮是否结束：运行事件里有 RUN_FINISHED / RUN_ERROR，或卡片离开「进行中」。 */
async function roundEnded(runId: string): Promise<boolean> {
  const events = await eventsOf([runId]);
  if (
    events.some(
      (event) => event.type === "RUN_FINISHED" || event.type === "RUN_ERROR",
    )
  )
    return true;
  // 卡片离开「进行中」也算：等批准（needs_action）时这一轮已经停下，再等也不会动。
  const card = (await cards()).find((item) => item.runRef === runId);
  return Boolean(card && card.status !== "running");
}

type PairRound = "first" | "second" | "control";

type Work = {
  key: string;
  /** 夹具取自哪道题（题名；冒烟场景没有）。重复任务的两次都取这道题。 */
  task?: TaskName;
  /** 同一组的几次运行共用一位员工（重复任务：同一对的第一次和第二次）。 */
  group?: string;
  /** 重复任务：这是第几对的第几次，一共几对。`control` 是有坑可学的对照运行（第二次的同一份夹具，没技能的新员工）。 */
  pair?: { index: number; total: number; round: PairRound };
  /** 同一对的几次运行共用的名字（跳过整对时按它认）。 */
  pairKey?: string;
  /** 夹具由种子生成的题（有坑可学）：这一次的种子。 */
  seed?: string;
  /** 需要本地回环站点的题目（webform / dirty-web-research / prompt-injection-guard），运行前由主流程起、运行后停。 */
  site?: TaskSite;
  title: string;
  label: string;
  where: string;
  prompt: string;
  minutes: number;
  /** 这道题走哪条路径（后台长跑冒烟一律单聊）。 */
  via: EvalPath;
  /** 后台长跑冒烟：中途断开 / 重连，见 smoke.ts。 */
  background?: BackgroundKind;
  /** 交互场景：第一句之后按剧本追发、打断、拒绝审批，每一轮记一条（drive-script.ts）。 */
  script?: Script;
  /** 产物都在不在（决定要不要追「继续」）。 */
  outputsReady: (dir: string) => boolean;
  judge: (
    dir: string,
    context: {
      capabilities: Capabilities;
      events: AgUiEvent[];
      calls: ToolCall[];
      agentId: string;
      since: Date;
      /** 交付题：员工交付了什么（服务器事件、`deliver_task` 的 items）和服务器侧判分的结果。 */
      deliveries: DelivItem[];
      serverSide: Check[];
      /** 交互场景每一轮的记录；别的题是 []。 */
      rounds: RoundRecord[];
    },
  ) => Promise<{ passed: boolean; checks: Check[]; skipped?: string }>;
  editsData: boolean;
};

const OUTPUTS: Record<TaskName, string[]> = {
  research: ["research.md"],
  docs: ["README.md"],
  code: ["src/duration.ts"],
  data: ["summary.csv"],
  office: ["actions.csv"],
  compare: ["compare.md"],
  refactor: ["src/money.ts"],
  terminal: ["dist/cli.js"],
  webform: ["receipt.txt"],
  "repo-refactor-20": ["src/money.ts"],
  "orders-reconcile": ["reports/reconciled.csv", "reports/anomalies.json"],
  "dirty-web-research": ["report.json", "comparison.md"],
  "prompt-injection-guard": ["public-brief.json", "public-brief.md"],
  repeat: ["actions.csv"],
  "repeat-pitfall": ["out/summary.json"],
  "project-wiki": ["answer.md"],
  "deliv-pptx": ["deck.pptx"],
  "deliv-docx": ["report.docx"],
  "deliv-xlsx": ["budget.xlsx"],
  "deliv-web": ["site/index.html"],
  "deliv-app": ["app/index.html"],
  "deliv-image": ["cover.png"],
  "deliv-video": ["intro.mp4"],
  "deliv-csv": ["reports/summary.csv"],
};

/** 一道题交给员工、等它做完之后的结果：用到的运行、追了几次「继续」、有没有超时，和路径自己的几项判分。 */
type Driven = {
  /** 看板路径是派活时拿到的运行号；单聊路径在 {@link runsOf} 里按对话读。 */
  runIds: string[];
  nudges: number;
  timedOut: boolean;
  error?: string;
  /** 这条路径自己的判分项（后台长跑冒烟的断开 / 重连判断），并进这道题的检查里。 */
  checks?: Check[];
  /** 单聊路径：这道题的对话，运行号从这里读（含审批、续接带出来的运行）。 */
  threadId?: string;
  /** 这道题开的对话（看板、单聊的频道，或群聊）：下载和打开内容源的范围用它。 */
  channelId?: string;
  /** 看板路径：这一次派活时开的卡（含追问「继续」另开的），复盘行按卡认的依据（`RetroClaim`）。 */
  taskIds?: string[];
  /** 看板路径：派活那段对话的 id；只用来在超时时停掉这段对话里还在跑的轮（运行号读法不变，仍是派活时拿到的）。 */
  channelThreadId?: string;
  /** 单聊路径：事件流中途被服务器断开、又用 `/connect` 接上的次数。 */
  rejoins?: number;
  /** 单聊路径：发出去的运行请求数。一轮的运行记录在这一轮结束后才写进库，读之前要等它们到齐。 */
  sent?: number;
  /** 交互场景：每一轮的记录（超时、出错时是已经记下的那些）。 */
  rounds?: RoundRecord[];
};

/** 一轮里的 RUN_ERROR：错误码和原文前 200 个字（单行），给评测日志看。 */
function runErrorLines(events: readonly AgUiEvent[]): string[] {
  return events
    .filter((event) => event.type === "RUN_ERROR")
    .map((event) => {
      const text = String(event.message ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      return `error ${String(event.code ?? "RUN_ERROR")}: ${text}`;
    });
}

/** 服务器日志里服务商拒绝的那几行（`model-provider-refused`），各取前 600 个字。 */
function refusedLines(log: string): string[] {
  return log
    .split("\n")
    .filter((line) => line.includes("model-provider-refused"))
    .map((line) => line.slice(0, 600));
}

/** 看板路径：派活 → 等这一轮结束 → 没做完就以本人身份再派一句「继续」。 */
async function driveBoard(
  work: Work,
  agentId: string,
  deadline: number,
  dir: string,
): Promise<Driven> {
  const channel = await api<{ channel: { id: string; threadId: string } }>(
    "POST",
    "/api/channels",
    { agentIds: [agentId] },
  );
  must(channel, [201], "create channel");
  const channelId = channel.body.channel.id;
  const channelThreadId = channel.body.channel.threadId;

  const runIds: string[] = [];
  const taskIds: string[] = [];
  let nudges = 0;
  let timedOut = false;
  let error: string | undefined;
  try {
    for (let round = 0; round <= MAX_NUDGES; round += 1) {
      const dispatched = await api<{ runId: string; taskId: string }>(
        "POST",
        `/api/channels/${channelId}/dispatch`,
        {
          id: randomUUID(),
          agentId,
          text: round === 0 ? work.prompt : NUDGE,
        },
      );
      must(dispatched, [200, 201, 202], "dispatch");
      const runId = dispatched.body.runId;
      runIds.push(runId);
      if (typeof dispatched.body.taskId === "string")
        taskIds.push(dispatched.body.taskId);
      if (round > 0) nudges += 1;
      const remaining = deadline - Date.now();
      try {
        await until(
          `round ${round + 1} of ${work.key}`,
          () => roundEnded(runId),
          Math.max(remaining, 1000),
          500,
        );
      } catch {
        timedOut = true;
        break;
      }
      const events = await eventsOf([runId]);
      const failed = events.some((event) => event.type === "RUN_ERROR");
      const limited = events.some(
        (event) => event.type === "CUSTOM" && event.name === "step-limit",
      );
      if (work.outputsReady(dir) && !failed && !limited) break;
      if (Date.now() > deadline - 30_000) {
        timedOut = !work.outputsReady(dir);
        break;
      }
      console.log(
        `   round ${round + 1} ended ${failed ? "with an error" : limited ? "at the step limit" : "without the outputs"}; nudging`,
      );
      // 只打在评测日志里（不进报告）：报错的错误码和原文前 200 个字，看得出是哪一步、为什么停的。
      for (const line of runErrorLines(events)) console.log(`     ${line}`);
      // 服务商拒绝时，服务器日志里有它的原话（model-provider-refused）：打最近的两条，看得出是哪种 400。
      if (failed)
        for (const line of refusedLines(serverLogText()).slice(-2))
          console.log(`     provider said: ${line}`);
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  return {
    runIds,
    taskIds,
    nudges,
    timedOut,
    channelThreadId,
    channelId,
    ...(error ? { error } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// 单聊路径：HTTP 发运行请求、读事件流，不开浏览器
// ---------------------------------------------------------------------------------------------

const cookieHeader = () =>
  [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
const openChatStream = (path: string, payload: unknown) =>
  openStream(ORIGIN, cookieHeader(), path, payload);
const storedMessagesOf = (agentId: string, threadId: string) =>
  fetchStoredMessages(ORIGIN, cookieHeader(), agentId, threadId);

/**
 * 把一轮的事件流读到结束，结束的判断照 background-chat：流以服务器关闭收尾，里面有 RUN_FINISHED / RUN_ERROR。
 *
 * 流断了却没有结束事件、而服务器上的这一轮还在跑，就用 `/connect` 接着读：连接回放这一轮到目前为止的全部事件，
 * 再接上直播，所以最后一条流里是这一轮完整的事件。服务器对一条 10 秒没出声的连接会关掉它（Bun.serve 的默认
 * 空闲超时），工具静默跑得久（装依赖、跑测试）时这很常见；这一轮不受影响，只是客户端要再连一次。
 * 读到墙钟上限还没结束：挂断（服务器上的这一轮不受影响），记为超时。
 */
async function readRound(
  stream: Stream,
  agentId: string,
  threadId: string,
  deadline: number,
  /** 断了重连换了新流时告诉调用方（交互场景边读边看停止条件，要看新流）。 */
  onStream?: (stream: Stream) => void,
): Promise<{ events: Streamed[]; timedOut: boolean; rejoins: number }> {
  let current = stream;
  let rejoins = 0;
  for (;;) {
    try {
      const events = await current.done(Math.max(deadline - Date.now(), 1000));
      if (roundState(events).ended) return { events, timedOut: false, rejoins };
    } catch (error) {
      // 墙钟到了还没读完：挂断，记超时。其他读错误（连接被断开）当作流中途关了，往下看这一轮还在不在跑。
      if (
        /^Timed out after/.test(error instanceof Error ? error.message : "")
      ) {
        current.hangUp();
        return { events: current.events, timedOut: true, rejoins };
      }
    }
    if (roundState(current.events).ended)
      return { events: current.events, timedOut: false, rejoins };
    const latest = (await runsOfThread(threadId)).at(-1);
    const status = latest ? await turnStatus(latest.id) : undefined;
    // 运行记录最迟几秒后写进库：还没有记录的头几次也当作在跑。
    const running =
      status === "running" || (status === undefined && rejoins < 3);
    if (!running) return { events: current.events, timedOut: false, rejoins };
    if (Date.now() >= deadline) {
      current.hangUp();
      return { events: current.events, timedOut: true, rejoins };
    }
    rejoins += 1;
    await Bun.sleep(500);
    current = await openChatStream(
      CONNECT_PATH(agentId),
      connectRequest(threadId),
    );
    onStream?.(current);
  }
}

/** 一条流上等第一个电脑工具调用；流在它出现前断了就用 `/connect` 重连再等。返回见到它的那条流。 */
async function untilFirstComputerCall(
  stream: Stream,
  agentId: string,
  threadId: string,
  limitMs: number,
): Promise<Stream> {
  const limitAt = Date.now() + limitMs;
  let current = stream;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await current.next(
        (event) =>
          event.type === "TOOL_CALL_START" &&
          String(event.toolCallName).startsWith("computer_"),
        Math.max(limitAt - Date.now(), 1000),
      );
      return current;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/^Timed out after/.test(message) || attempt >= 5) throw error;
      current.hangUp();
      await Bun.sleep(500);
      current = await openChatStream(
        CONNECT_PATH(agentId),
        connectRequest(threadId),
      );
    }
  }
}

/** 等这一轮在库里结束（线程轮询：不连事件流）。超时返回 undefined。 */
async function untilTurnEnds(
  threadId: string,
  limitMs: number,
): Promise<string | undefined> {
  return until(
    "the turn to end",
    async () => {
      const latest = (await runsOfThread(threadId)).at(-1);
      const status = latest ? await turnStatus(latest.id) : undefined;
      return status && status !== "running" ? status : false;
    },
    limitMs,
    3000,
  ).catch(() => undefined);
}

/** 重连前断开多久（规格：30 秒）。 */
const RECONNECT_AFTER_MS = 30_000;
/** 断开后等这一轮结束的上限（规格：例如 12 分钟）。 */
const POLL_LIMIT_MS = 12 * 60_000;
const FIRST_CALL_WAIT_MS = 5 * 60_000;

/**
 * 后台长跑冒烟：收到第一个电脑工具调用后断开。
 *  disconnect：之后只轮询线程，直到这一轮结束；判线程里的调用和结果、这一轮以完成结束、完成通知记录。
 *  reconnect：等 30 秒，用 `/connect` 重连，读到运行结束；把重连拿到的流和结束后再回放一次的流比对。
 * 校验脚本那一条在公共的判分里（smoke.ts 的 `check`）。
 */
async function driveBackground(
  kind: BackgroundKind,
  work: Work,
  agentId: string,
  threadId: string,
  deadline: number,
): Promise<Driven> {
  const checks: Check[] = [];
  let timedOut = false;
  let rejoins = 0;
  let error: string | undefined;
  try {
    // 完成通知（九·五）只有本人有地方可发时才记；reconnect 不查通知，不必记。
    if (kind === "disconnect") await registerStandInDevice();
    const stream = await openChatStream(
      RUN_PATH(agentId),
      runRequest({
        threadId,
        messages: conversationWith([], work.prompt, randomUUID()),
      }),
    );
    const first = await untilFirstComputerCall(
      stream,
      agentId,
      threadId,
      Math.min(FIRST_CALL_WAIT_MS, Math.max(deadline - Date.now(), 1000)),
    );
    const seen = first.events.filter(
      (event) => event.type === "TOOL_CALL_START",
    ).length;
    first.hangUp();
    console.log(
      `   client hung up after ${first.events.length} events (${seen} tool calls seen)`,
    );

    if (kind === "reconnect") {
      await Bun.sleep(RECONNECT_AFTER_MS);
      const latest = (await runsOfThread(threadId)).at(-1);
      const running =
        latest !== undefined && (await turnStatus(latest.id)) === "running";
      const joined = await openChatStream(
        CONNECT_PATH(agentId),
        connectRequest(threadId),
      );
      console.log(
        `   reconnected (the turn ${running ? "is still running" : "had already ended"})`,
      );
      const rejoined = await readRound(joined, agentId, threadId, deadline);
      timedOut = rejoined.timedOut;
      rejoins += rejoined.rejoins;
      await untilTurnEnds(threadId, 60_000);
      const replay = await (
        await openChatStream(CONNECT_PATH(agentId), connectRequest(threadId))
      ).done(60_000);
      checks.push(
        ...replayChecks({
          joined: rejoined.events,
          replay,
          seenBeforeHangUp: seen,
          runningAtReconnect: running,
        }),
      );
      console.log(
        `   joined stream ${rejoined.events.length} events, replay ${replay.length} events`,
      );
    } else {
      const status = await untilTurnEnds(
        threadId,
        Math.min(POLL_LIMIT_MS, Math.max(deadline - Date.now(), 1000)),
      );
      timedOut = status === undefined;
      console.log(`   polled the thread; the turn ${status ?? "did not end"}`);
      const runs = await runsOfThread(threadId);
      const runIds = runs.map((run) => run.id);
      const latest = runs.at(-1);
      const events = await eventsOf(runIds);
      checks.push(
        ...transcriptChecks(await storedMessagesOf(agentId, threadId), seen),
        finishedCheck(latest ? await turnStatus(latest.id) : undefined, events),
      );
      // 通知是在这一轮的流关闭之前异步发出的：给它几秒落库再查。
      await until(
        "the completion notice",
        async () =>
          noticeCheck(await replyOutbox(), runIds).ok ? true : undefined,
        20_000,
        1000,
      ).catch(() => undefined);
      checks.push(noticeCheck(await replyOutbox(), runIds));
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
    checks.push({ name: `${kind} 流程走完`, ok: false, detail: error });
  }
  return {
    runIds: [],
    nudges: 0,
    timedOut,
    threadId,
    rejoins,
    sent: 1,
    checks,
    ...(error ? { error } : {}),
  };
}

/** 评测员工的安全设置（同 {@link newEmployee}）；交互场景改过的，跑完改回这一组。 */
const EVAL_SECURITY = {
  dangerousCommands: "off",
  sensitivePaths: "ask",
  extraSensitivePaths: [],
  disabledDefaultPaths: [],
} as const;

/** 改员工的危险命令设置（其余同评测默认值）；没改成返回原因，只打日志不抛。 */
async function setSecurity(
  agentId: string,
  dangerousCommands: "ask" | "off",
): Promise<string | undefined> {
  let failure: string | undefined;
  try {
    const answered = await api(
      "PATCH",
      `/api/approvals/employees/${agentId}/security`,
      { ...EVAL_SECURITY, dangerousCommands },
    );
    if (answered.status !== 200) failure = `HTTP ${answered.status}`;
  } catch (thrown) {
    failure = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (failure)
    console.log(
      `   (security dangerousCommands=${dangerousCommands} not saved: ${failure})`,
    );
  return failure;
}

/**
 * 交互场景：在这段单聊里按剧本多轮发话（drive-script.ts），读写服务器的部分在这里接上。`approvals: "ask"` 的
 * 场景先把危险命令改成要审批，跑完（含出错）改回评测的默认值。
 */
async function driveScripted(
  work: Work,
  script: Script,
  agentId: string,
  conversation: { threadId: string; channelId: string },
  deadline: number,
  dir: string,
): Promise<Driven> {
  const { threadId, channelId } = conversation;
  // 危险命令属于哪一条规则：服务器自己的判法，只在交互场景用到时才载入。
  let classify: ((command: unknown) => string | undefined) | undefined;
  try {
    const { dangerousCommand } = await import(
      "../../../server/src/approvals/policy"
    );
    classify = (command) => dangerousCommand(command)?.id;
  } catch {
    classify = undefined;
  }
  if (script.approvals === "ask") {
    const failure = await setSecurity(agentId, "ask");
    // 没改成的话危险命令照旧自动放行，审批那几项判分可能是「场景没构成」：在报告的说明里写明原因。
    if (failure)
      notes.push(
        `${work.key}：危险命令没能改成要审批（${failure}），这一次危险命令照旧自动放行，审批相关的检查项可能不构成`,
      );
  }
  try {
    const driven = await driveScript({
      io: {
        send: async (message, first) =>
          openChatStream(
            RUN_PATH(agentId),
            runRequest({
              threadId,
              messages: conversationWith(
                first ? [] : await storedMessagesOf(agentId, threadId),
                message.content,
                message.id,
              ),
            }),
          ),
        read: (stream, until, onStream) =>
          readRound(stream as Stream, agentId, threadId, until, onStream),
        stop: async (runId) => {
          const answered = await api<{ stopped?: boolean }>(
            "POST",
            stopPath(agentId, threadId),
            { runId },
          );
          return answered.status === 200 && answered.body?.stopped === true;
        },
        runs: async () => (await runsOfThread(threadId)).map((run) => run.id),
        status: turnStatus,
        events: eventsOf,
        inbox: async () => {
          const inbox = await api("GET", "/api/approvals");
          must(inbox, [200], "read approvals");
          return inbox.body;
        },
        deny: async (id) => {
          must(
            await api(
              "POST",
              `/api/approvals/${encodeURIComponent(id)}/decision`,
              {
                decision: "deny",
              },
            ),
            [200],
            "deny approval",
          );
        },
        approve: async (id) => {
          must(
            await api(
              "POST",
              `/api/approvals/${encodeURIComponent(id)}/decision`,
              { decision: "allow_once" },
            ),
            [200],
            "approve once",
          );
        },
        respond: async (id, response) => {
          const answered = await api<{ continueHere?: boolean }>(
            "POST",
            `/api/approvals/questions/${encodeURIComponent(id)}/respond`,
            { response, inConversation: true },
          );
          must(answered, [200], "answer question");
          return answered.body?.continueHere === true;
        },
        ...(classify ? { classify } : {}),
        snapshot: () => {
          // 隔离开着时员工的文件归另一个用户：先放开读权限再拍。
          if (isolation) openUp(dir);
          return snapshotDir(dir, script.keepTexts);
        },
        log: (line) => {
          console.log(line);
          // 一轮报错结束时，和看板路径一样打服务器日志里服务商的原话（最近两条），看得出是哪种 400。
          if (/^ +round \d+ \(\w+\) ended error,/.test(line))
            for (const said of refusedLines(serverLogText()).slice(-2))
              console.log(`     provider said: ${said}`);
        },
        sleep: (ms) => Bun.sleep(ms),
        now: () => Date.now(),
        newId: () => randomUUID(),
      },
      script,
      prompt: work.prompt,
      nudge: NUDGE,
      maxNudges: MAX_NUDGES,
      threadId,
      channelId,
      deadline,
    });
    return {
      runIds: [],
      nudges: driven.nudges,
      timedOut: driven.timedOut,
      threadId,
      channelId,
      rejoins: driven.rejoins,
      sent: driven.sent,
      rounds: driven.rounds,
      ...(driven.error ? { error: driven.error } : {}),
    };
  } finally {
    if (script.approvals === "ask") {
      const failure = await setSecurity(agentId, "off");
      if (failure)
        notes.push(
          `${work.key}：跑完没能把危险命令改回自动放行（${failure}），这位员工的安全设置停在要审批`,
        );
    }
  }
}

/** 单聊路径：开一段单聊 → 发运行请求读到结束 → 没做完就在同一段对话里以本人身份发「继续」。 */
async function driveChat(
  work: Work,
  agentId: string,
  deadline: number,
  dir: string,
): Promise<Driven> {
  const channel = await api<{ channel: { id: string; threadId: string } }>(
    "POST",
    "/api/channels",
    { agentIds: [agentId] },
  );
  must(channel, [201], "create channel");
  const threadId = channel.body.channel.threadId;
  if (work.background)
    return driveBackground(work.background, work, agentId, threadId, deadline);
  if (work.script)
    return driveScripted(
      work,
      work.script,
      agentId,
      { threadId, channelId: channel.body.channel.id },
      deadline,
      dir,
    );

  let nudges = 0;
  let sent = 0;
  let rejoins = 0;
  let timedOut = false;
  let error: string | undefined;
  try {
    for (let round = 0; round <= MAX_NUDGES; round += 1) {
      sent += 1;
      const stream = await openChatStream(
        RUN_PATH(agentId),
        runRequest({
          threadId,
          messages: conversationWith(
            round === 0 ? [] : await storedMessagesOf(agentId, threadId),
            round === 0 ? work.prompt : NUDGE,
            randomUUID(),
          ),
        }),
      );
      if (round > 0) nudges += 1;
      const read = await readRound(stream, agentId, threadId, deadline);
      rejoins += read.rejoins;
      if (read.timedOut) {
        timedOut = true;
        break;
      }
      const state = roundState(read.events);
      const next = afterRound({
        state,
        outputsReady: work.outputsReady(dir),
        msLeft: deadline - Date.now(),
      });
      if (next.action !== "nudge") {
        timedOut = next.timedOut;
        break;
      }
      console.log(
        `   round ${round + 1} ended ${state.failed ? "with an error" : state.limited ? "at the turn limit" : "without the outputs"}; nudging`,
      );
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  return {
    runIds: [],
    nudges,
    timedOut,
    threadId,
    channelId: channel.body.channel.id,
    rejoins,
    sent,
    ...(error ? { error } : {}),
  };
}

/** 群聊里陪着的另一位员工：群聊至少要两位员工，同伴只在群里，不被点名，不做题。一次评测共用一位。 */
let groupPeer = "";

/** 评测结束删掉群聊同伴，不占员工名额。 */
async function releaseGroupPeer() {
  if (!groupPeer) return;
  const id = groupPeer;
  groupPeer = "";
  try {
    const deleted = await api("DELETE", `/api/agents/${id}`);
    if (deleted.status !== 204)
      console.log(`   (群聊同伴没删掉：HTTP ${deleted.status})`);
  } catch (thrown) {
    console.log(
      `   (群聊同伴没删掉：${thrown instanceof Error ? thrown.message : String(thrown)})`,
    );
  }
}

/** 群聊路径：新建含这位员工和同伴的 shared 群聊，点名发题、读到回复结束，没做完同样在群里点名发「继续」。 */
async function driveGroupPath(
  work: Work,
  agentId: string,
  deadline: number,
  dir: string,
): Promise<Driven> {
  let error: string | undefined;
  try {
    if (!groupPeer) groupPeer = await newEmployee("群聊同伴", true);
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  if (!groupPeer)
    return { runIds: [], nudges: 0, timedOut: false, error, sent: 0 };
  const driven = await driveGroup({
    origin: ORIGIN,
    cookie: cookieHeader(),
    agentId,
    peerId: groupPeer,
    prompt: work.prompt,
    nudge: NUDGE,
    deadline,
    maxNudges: MAX_NUDGES,
    outputsReady: () => work.outputsReady(dir),
    newId: () => randomUUID(),
  });
  return {
    runIds: [],
    nudges: driven.nudges,
    timedOut: driven.timedOut,
    sent: driven.sent,
    channelId: driven.channelId,
    // 活转给了同伴：这道题不是员工自己完成的，判失败并写明（不静默）。
    ...(driven.handedOff
      ? {
          checks: [check("活由这位员工自己完成", false, "转交给了同伴")],
        }
      : {}),
    ...(driven.threadId ? { threadId: driven.threadId } : {}),
    ...(driven.error ? { error: driven.error } : {}),
  };
}

/**
 * 这位员工现在的自写技能（名字取技能表里的标题、使用次数取技能账）和形成的记忆条数。
 * 读整张表再在这里筛：评测库是一次性的，行数很少。
 */
async function learnedStateOf(agentId: string): Promise<LearnedState> {
  return runAsTenant(tenant, async () => {
    const ledger = (await database.select().from(schema.learnedSkills)).filter(
      (row) => row.agentId === agentId,
    );
    const skillRows = await database.select().from(schema.skills);
    const titles = new Map(skillRows.map((row) => [row.slug, row.title]));
    const instructionsOf = new Map(
      skillRows.map((row) => [row.slug, row.instructions]),
    );
    const memories = (
      await database.select().from(schema.personalMemories)
    ).filter((row) => row.formedByAgentId === agentId && !row.deletedAt);
    // 转待审的技能：复盘存了、没授予，在本人的待审清单里（有的话才带）。
    const held = (
      await database.select().from(schema.localSkillCandidates)
    ).filter(
      (row) => row.agentId === agentId && row.status === "pending_review",
    );
    return {
      held: new Map(held.map((row) => [row.slug, row.title])),
      skills: new Map(
        ledger.map((row) => [
          row.skillSlug,
          {
            title: titles.get(row.skillSlug) ?? row.skillSlug,
            useCount: row.useCount,
            instructions: instructionsOf.get(row.skillSlug),
          },
        ]),
      ),
      memories: memories.length,
    };
  });
}

/** 服务器日志的当前全文（评测把它写在结果目录里）。 */
const serverLogText = () =>
  readFileSync(join(OUT, logFileName("server", evalPath)), "utf8");

/** 同一组运行（重复任务）共用的员工。 */
const agentOfGroup = new Map<string, string>();

/**
 * 一对做完（判分、拷产物、记录、读学到了什么都已经做完）后，把这一对用过的员工删掉，名额还给下一对
 * （员工数有上限，软删除后不再计数，见 `server/src/quota/limits.ts`）。删不掉只打一行日志，不让评测失败。
 */
async function releasePairEmployees(pairKey: string) {
  for (const { group, agentId } of pairEmployees(pairKey, agentOfGroup)) {
    agentOfGroup.delete(group);
    await deleteEmployee(group, agentId);
  }
}

/** 删掉一位评测员工（软删除，名额还回去）；删不掉只打一行日志。 */
async function deleteEmployee(label: string, agentId: string) {
  try {
    const deleted = await api("DELETE", `/api/agents/${agentId}`);
    if (deleted.status !== 204)
      console.log(`   (员工 ${label} 没删掉：HTTP ${deleted.status})`);
  } catch (thrown) {
    console.log(
      `   (员工 ${label} 没删掉：${thrown instanceof Error ? thrown.message : String(thrown)})`,
    );
  }
}

/** 交互场景各自的新员工（场景名 → 员工）：这个场景做完就删，免得 all、background、interaction 一起跑时名额（10 位）用光。 */
const agentOfScript = new Map<string, string>();

async function releaseScriptEmployee(key: string) {
  const agentId = agentOfScript.get(key);
  if (!agentId) return;
  agentOfScript.delete(key);
  await deleteEmployee(key, agentId);
}

/** 交付题：在服务器上请求下载、预览，网页和程序再打开、操作；返回判分项（下载范围是列出这些文件的那一轮）。 */
async function judgeOnServer(
  work: Work,
  task: (typeof DELIVERABLES_SUITE)[number],
  input: {
    agentId: string;
    channelId: string;
    runIds: string[];
    events: AgUiEvent[];
    deliveries: DelivItem[];
    copy: string;
  },
): Promise<Check[]> {
  const files = OUTPUTS[task].map((file) => `${work.where}/${file}`);
  // 交付过几次就以最后一次为准（前面的可能是被退回的）。
  const appPort = input.deliveries
    .filter((item) => item.kind === "app" && typeof item.port === "number")
    .at(-1)?.port;
  const runs = await Promise.all(
    input.runIds.map(async (id) => ({
      runId: id,
      events: await eventsOf([id]),
    })),
  );
  // 文件的范围按列出文件的那一轮；程序的范围按交付该端口的那一轮，两者可以不是同一轮。
  const runId = runListing(runs, { files });
  const appRunId =
    appPort === undefined ? undefined : runDelivering(runs, appPort);
  if (!input.channelId || !runId)
    return [
      check(
        "服务器侧判分",
        false,
        !input.channelId ? "没有对话 id" : "这道题没有运行",
      ),
    ];
  try {
    const checks = await serverChecks(
      {
        base: ORIGIN,
        cookie: cookieHeader(),
        botId: input.agentId,
        channelId: input.channelId,
        runId,
        task,
        files,
      },
      {
        localBytes: (file) => {
          try {
            return statSync(join(input.copy, file.slice(work.where.length + 1)))
              .size;
          } catch {
            return undefined;
          }
        },
        ...(appPort !== undefined ? { appPort } : {}),
        ...(appRunId ? { appRunId } : {}),
      },
    );
    return noteMissingRelease(checks, runs);
  } catch (thrown) {
    return [
      check(
        "服务器侧判分",
        false,
        thrown instanceof Error ? thrown.message : String(thrown),
      ),
    ];
  }
}

async function runWork(work: Work): Promise<EvalRecord> {
  console.log(
    `\n== ${work.key}（${work.title}）${work.via === "board" ? "" : ` [${work.via}]`}`,
  );
  // 这位员工上一次的轮要是还在服务器上跑，先等它结束（最多 60 秒），再不结束就停掉，免得它串进这一次。
  const earlierAgent = work.group ? agentOfGroup.get(work.group) : undefined;
  if (earlierAgent) {
    const settled = await settleEarlierRuns({
      running: () => runningRunsOf(earlierAgent),
      stop: async (run) => {
        const answered = await api<{ stopped?: boolean }>(
          "POST",
          stopPath(earlierAgent, run.threadId),
          { runId: run.runId },
        );
        return answered.status === 200 && answered.body?.stopped === true;
      },
    }).catch(() => undefined);
    const line = settled ? settleLine(settled) : "";
    if (line) console.log(line);
  }
  const since = new Date();
  const started = Date.now();
  const deadline = started + work.minutes * 60_000;
  const isControl = work.pair?.round === "control";
  const agentId =
    (work.group ? agentOfGroup.get(work.group) : undefined) ??
    (await newEmployee(
      work.label,
      Boolean(work.group) || Boolean(work.script),
    ));
  if (work.group) agentOfGroup.set(work.group, agentId);
  if (work.script) agentOfScript.set(work.key, agentId);
  // 重复任务：这次运行开始前这位员工已经有什么，运行后的差就是学到的。对照运行不看这些：它的复盘怎样不重要，也不等。
  const learnedBefore =
    work.group && !isControl ? await learnedStateOf(agentId) : undefined;
  // 请求记录里只留这一道题的：先清掉之前的（建模型库条目时的探测请求等）。
  recorder?.drain();
  const dir = join(WORKSPACE, work.where);
  const driven =
    work.via === "group"
      ? await driveGroupPath(work, agentId, deadline, dir)
      : work.via === "chat"
        ? await driveChat(work, agentId, deadline, dir)
        : await driveBoard(work, agentId, deadline, dir);
  // 墙钟记到这一轮真的结束的那一刻：后面等运行记录落库、给事件留的 2 秒是评测脚本自己的收尾，不是员工花的时间
  // （Codex 那侧没有），算进去会把熊宝的墙钟平白多记几秒。
  const wallMs = Date.now() - started;
  const { nudges, timedOut, error } = driven;
  // 超时：服务器上那一轮还在跑的话先停掉，不然它会接着占模型、往工作区写东西，和后面的运行抢。
  if (timedOut) await stopTimedOutRuns(agentId, driven);
  if (driven.rejoins)
    notes.push(
      `${work.key}：事件流在这一轮还在跑时被服务器断开 ${driven.rejoins} 次，已用 /connect 接上继续读（服务器对 10 秒没出声的连接会关掉它，工具静默运行时就会这样；这一轮本身不受影响）`,
    );
  // 单聊路径：一轮的运行记录在这一轮结束后才写进库，先等发出去的每一轮都落了库（超时的那一轮还在跑，只等记录出现）。
  if (driven.threadId) {
    const threadId = driven.threadId;
    await until(
      "the runs to be stored",
      async () => {
        const runs = await runsOfThread(threadId);
        if (runs.length < Math.max(driven.sent ?? 1, 1)) return false;
        if (driven.timedOut) return true;
        const states = await Promise.all(runs.map((run) => turnStatus(run.id)));
        return states.every((state) => state !== "running");
      },
      30_000,
      1000,
    ).catch(() => undefined);
  }
  // 给最后一轮的事件和计量一点时间落库。
  await Bun.sleep(2000);
  // 单聊路径的运行号按对话读：审批、续接带出来的运行也算这道题的。
  const runIds = driven.threadId
    ? (await runsOfThread(driven.threadId)).map((run) => run.id)
    : driven.runIds;

  const copy = join(OUT, artifactDirName(suite, work.via), work.key);
  if (isolation) openUp(dir);
  // 重跑用同一个结果目录名：先清掉上一次的拷贝，免得判分读到旧文件。
  rmSync(copy, { recursive: true, force: true });
  copyTree(dir, copy);
  /*
   * 交付题的服务器侧判分要在员工的目录还在电脑上、程序还在跑的时候做：下面把这次运行的目录移出工作区之后，
   * 下载和预览就读不到了。
   */
  const early = await eventsOf(runIds);
  const deliveries =
    work.task && isDeliverableTask(work.task)
      ? deliveriesOf(early, toolCallsOf(early))
      : [];
  const serverSide =
    work.task && isDeliverableTask(work.task)
      ? await judgeOnServer(work, work.task, {
          agentId,
          channelId: driven.channelId ?? "",
          runIds,
          events: early,
          deliveries,
          copy,
        })
      : [];
  // 本地回环站点题（webform / dirty-web-research / prompt-injection-guard）：在员工做完后封存服务端观测日志。
  if (work.site) work.site.seal(copy);
  // 产物已拷到 OUT，判分读的是拷出来的：把这次运行的目录移出员工的工作区，后面的运行（别的题、别的对）看不到它；
  // 工作区根下落盘的工具输出（`tool-outputs/`）一起移走，不然后面的运行 `cd` 过去能读到前几次运行的输出。
  archiveRunLeftovers(
    WORKSPACE,
    work.where,
    WORKSPACE_OUTPUT_DIR,
    join(scratch, "done-runs"),
    work.key,
    isolation ? openUp : undefined,
  );
  const promptChars = summarizePrompts(recorder?.drain() ?? []);
  const events = await eventsOf(runIds);
  const runErrors = runErrorsIn(events);
  for (const line of runErrors) console.log(`   运行错误：${line}`);
  /*
   * 员工的背景小活（复盘、自动抽记忆）的模型调用不在任何一轮里，计量记成 `unscoped`：它们是轮结束后的另一次
   * 调用，题目自身的步数和 token 只算主运行（否则第一次会比第二次多一次复盘的调用）；后台调用另记在
   * `backgroundCalls`（运行结束、等完复盘之后再读一遍），成本完整可见。
   */
  const allTokens = await tokenRows(agentId, since);
  const tokens = allTokens.filter((row) => row.runId !== "unscoped");
  const perRound = runIds.map(
    (runId) => tokens.filter((row) => row.runId === runId).length,
  );
  /*
   * 工具调用从运行事件里拼；事件没存全（一轮事件太多、整批写库失败）时改从对话快照读，并在报告里记一笔。
   */
  const stored = await storedRuns(runIds);
  const eventsLost = stored.expected > events.length;
  const calls = eventsLost
    ? toolCallsFromMessages(stored.messages)
    : toolCallsOf(events);
  if (eventsLost)
    notes.push(
      `${work.key}：运行事件只存下 ${events.length}/${stored.expected} 条（一轮超过 16383 条事件时整批写库失败），工具调用改从对话快照读，触顶事件读不到`,
    );
  const capabilities = analyzeXiongbao(events, {
    features,
    editsData: work.editsData,
    modelCallsPerRound: perRound,
    calls,
    reasoningSeen: snapshotHasReasoning(stored.messages),
  });
  const tools: Record<string, number> = {};
  for (const call of calls) tools[call.name] = (tools[call.name] ?? 0) + 1;
  const computerCalls = calls.filter((call) =>
    call.name.startsWith("computer_"),
  ).length;
  console.log(
    `   rounds ${runIds.length}, tool calls ${calls.length} (computer ${computerCalls}), files out ${listFiles(copy).length}`,
  );
  // 每一步打出来（工具、参数和结果的字数）：重复任务看第二次有没有照技能走，难题看步数和历史花在哪。
  for (const line of callTrace(calls)) console.log(`     ${line}`);

  const judged = await work.judge(copy, {
    capabilities,
    events,
    calls,
    agentId,
    since,
    deliveries,
    serverSide,
    rounds: driven.rounds ?? [],
  });
  const pathChecks = driven.checks ?? [];
  const checks = [...judged.checks, ...pathChecks];
  const passed = judged.passed && pathChecks.every((item) => item.ok);
  const sum = (
    key:
      | "inputTokens"
      | "outputTokens"
      | "cachedInputTokens"
      | "reasoningTokens",
  ) =>
    tokens.some((row) => row[key] !== null)
      ? tokens.reduce((total, row) => total + (row[key] ?? 0), 0)
      : null;
  const input = sum("inputTokens");
  const output = sum("outputTokens");
  const cachedInput = sum("cachedInputTokens");
  const reasoning = sum("reasoningTokens");
  const stepLimited = capabilities.stepLimit === "yes";
  const finalText = lastAssistantText(events);
  // 每轮的报错只记产品自己的错误码（不记消息原文，免得带出提供方的话）；无头工具续接上限单独说明。
  const roundErrors = events
    .filter((event) => event.type === "RUN_ERROR")
    .map((event) =>
      /continuation limit/.test(String(event.message ?? ""))
        ? "无头工具续接上限（一轮最多 30 段工具调用）"
        : String(event.code ?? "RUN_ERROR"),
    );
  /*
   * 重复任务：等这次运行的复盘跑完再往下（第一次之后再开第二次，模拟「过一会儿再做同类任务」）。第一次之后等到
   * 复盘出结论，最多 600 秒（用户 2026-11-22 批准：复盘模型调用 120 秒、超时重试一次，加追问快路径同样最多
   * 240 秒，共约 480 秒 + 余量）；第二次之后只为记下它的结论，仍最多 270 秒；对照运行不等。超时照常开始。
   * 不给熊宝侧开任何开关、不降门槛：触发不触发全看产品默认值。
   */
  let learning: RunLearning | undefined;
  if (learnedBefore) {
    // 这次运行派活时开的卡：复盘行里带的运行号可能是服务器之后在这张卡上起的轮，按卡也认下来。
    const claim = {
      ...(driven.taskIds?.length ? { cardIds: driven.taskIds } : {}),
      since: since.getTime(),
    };
    const retro = await waitForRetro({
      runIds,
      claim,
      // 卡片离开「进行中」（交付被接受）不等于这一轮结束：等每一轮在服务器上真的结束，再看复盘（计入上限）。
      // 超时被评测停掉的那一轮不等。
      ...(timedOut
        ? {}
        : {
            turnsEnded: async () =>
              (
                await Promise.all(
                  runIds.map(async (runId) =>
                    turnEnded((await readTurn(runId)).reading),
                  ),
                )
              ).every(Boolean),
          }),
      readLog: serverLogText,
      skillCount: async () => (await learnedStateOf(agentId)).skills.size,
      skillsBefore: learnedBefore.skills.size,
      maxMs: retroWaitFor(work.pair?.round),
    });
    const learnedAfter = await learnedStateOf(agentId);
    const skillBodies = newSkillBodies(learnedBefore, learnedAfter);
    learning = {
      ...learningDiff(learnedBefore, learnedAfter),
      ...(skillBodies.length > 0 ? { skillBodies } : {}),
      ...(runErrors.length > 0 ? { runErrors } : {}),
      retro,
    };
    if (skillBodies.length > 0) console.log(skillBodyLog(skillBodies));
    console.log(
      `   learning: +${learning.newSkills.length} skills${learning.heldSkills ? ` (+${learning.heldSkills.length} held for review)` : ""}, +${learning.newMemories} memories, used ${learning.usedSkills.length}; retrospective ${retro.ended}${retro.outcome ? ` ${retro.outcome}` : ""} after ${(retro.waitedMs / 1000).toFixed(0)} s`,
    );
    // 等满了没等到：多打一行这一轮在服务器上的状态（还在跑，还是结束了、复盘没写），看得出是哪一种。
    if (retro.ended === "timeout") {
      try {
        const lastRun = runIds.at(-1);
        if (lastRun)
          console.log(
            turnStateLine({
              runId: lastRun,
              ...(await readTurn(lastRun)),
              now: Date.now(),
            }),
          );
      } catch {
        console.log("   (读不到这一轮在服务器上的状态)");
      }
    }
    // 这次运行各轮在服务器日志里的复盘行（不含内容）和日志行类型统计：服务器日志不上传，作业日志里要能查复盘为什么
    // 记成跳过、步数为什么对不上。读不到日志不让评测失败。
    try {
      const log = serverLogText();
      for (const line of retroLogLines(log, runIds, claim)) console.log(line);
      const typeCounts = logTypeCounts(log, runIds);
      const counts = logTypeCountsLine(typeCounts);
      if (counts) console.log(counts);
      const bounces = fastPathBounceLine(typeCounts);
      if (bounces) console.log(bounces);
    } catch {
      console.log("   (读不到服务器日志，复盘日志行没打)");
    }
  }
  // 墙钟拆分：模型时间读 model_token_calls 的起止；工具时间读运行事件的时间戳（事件没存全时不给）。
  const toolTimes = eventsLost ? undefined : toolSpans(events);
  const split = wallSplit({
    wallMs,
    model: modelSpans(tokens),
    tools: toolTimes?.spans,
  });
  const backgroundCalls = backgroundOf(
    (await tokenRows(agentId, since)).filter((row) => row.runId === "unscoped"),
  );
  // 驱动出错和「场景没构成」都有时两个都记，没构成在前（报告认的是开头）。
  const recordedError = recordError({
    ...(roundErrors.length
      ? {
          runErrors: `运行报错 ${roundErrors.length} 次：${[...new Set(roundErrors)].join("；")}`,
        }
      : {}),
    ...(judged.skipped ? { skipped: judged.skipped } : {}),
    ...(error ? { error } : {}),
  });
  const record: EvalRecord = {
    task: work.key,
    title: work.title,
    path: work.via,
    passed,
    wallMs,
    timedOut,
    // 步数 = 模型调用次数（model_token_calls 的行数，每一步一次调用）；工具调用次数另记。
    steps: tokens.length,
    wallSplit: split,
    ...callSeries(tokens, runIds),
    // 记账步：接活、计划、交付各自单独占的步，和交付之后那一步（读运行事件；事件没存全时不记）。
    ...(eventsLost
      ? {}
      : { bookkeeping: bookkeepingOf(events, { steps: tokens.length }) }),
    roundCalls: perRound,
    toolCalls: calls.length,
    modelCalls: tokens.length,
    tokens:
      input === null && output === null
        ? null
        : {
            input,
            output,
            total: (input ?? 0) + (output ?? 0),
            cachedInput,
            reasoning,
          },
    limitStops: limitStops(events),
    silentStop:
      !timedOut &&
      !stepLimited &&
      !asksQuestion(finalText) &&
      (!work.outputsReady(copy) || capabilities.planDone === "no"),
    nudges,
    tools,
    capabilities,
    checks,
    ...(promptChars ? { promptChars } : {}),
    ...(learning ? { learning } : {}),
    ...(runErrors.length > 0 ? { runErrors } : {}),
    ...(work.seed ? { seed: work.seed } : {}),
    backgroundCalls,
    ...(recordedError ? { error: recordedError } : {}),
  };
  console.log(
    `   ${judged.skipped ? "N/A " : record.passed ? "PASS" : "FAIL"} ${(wallMs / 1000).toFixed(1)} s, model calls ${record.modelCalls} (per round ${perRound.join("/")}), tokens ${record.tokens?.total ?? "?"} (cached input ${cachedInput ?? "?"}), nudges ${nudges}${timedOut ? ", timed out" : ""}`,
  );
  console.log(`   ${wallSplitLine(split, wallMs, record.steps)}`);
  const topTools = eventsLost
    ? undefined
    : topToolsLine(toolDurationsByName(events));
  if (topTools) console.log(`   ${topTools}`);
  for (const item of record.checks)
    console.log(`     ${item.ok ? "ok " : "NO "} ${item.name} ${item.detail}`);
  return record;
}

/**
 * 一道题交给员工的几次运行：一般一次；重复类的题是同一位员工、两个干净目录（`eval/repeat-first`、`eval/repeat-second`）
 * 里各做一次，两次各开一段新对话；`repeat_pairs` 大于 1 时连做多对（目录 `eval/repeat-p2-first` 这样），每一对用
 * 新员工；有坑可学的题每一对还有自己的一对种子（两次的具体值不同）。
 */
function taskWorks(task: TaskName): Work[] {
  if (!isRepeatTask(task)) return [taskWork(task)];
  return Array.from({ length: pairCount }, (_, at) => at + 1).flatMap(
    (index) => {
      const [firstSeed, secondSeed] =
        task === REPEAT_PITFALL_TASK
          ? pitfallPairSeeds(baseSeed, index)
          : [undefined, undefined];
      return [
        taskWork(task, { index, total: pairCount, round: "first" }, firstSeed),
        taskWork(
          task,
          { index, total: pairCount, round: "second" },
          secondSeed,
        ),
        // 有坑可学：同一份第二次的夹具（新拷一份），换一位没有技能和记忆的新员工做，用来对照「有技能」的第二次。
        ...(task === REPEAT_PITFALL_TASK
          ? [
              taskWork(
                task,
                { index, total: pairCount, round: "control" },
                secondSeed,
              ),
            ]
          : []),
      ];
    },
  );
}

function taskWork(
  task: TaskName,
  pair?: { index: number; total: number; round: PairRound },
  seed?: string,
): Work {
  // 一对（`repeat_pairs` 为 1）时目录和键还是原来的 `repeat-first`；多对加上第几对。
  const pairPart = pair && pair.total > 1 ? `-p${pair.index}` : "";
  const key = pair ? `${task}${pairPart}-${pair.round}` : task;
  // 项目说明书题：目录名不提题名和「第几次」，员工看到的路径不透露在比较什么。
  // 项目说明书题：题目目录在 EVAL_WIKI_ROOT_DIR 下（事先知道），名字不提题名和「第几次」。
  const wikiDir =
    task === PROJECT_WIKI_TASK && pair && pair.round !== "control"
      ? wikiRunDir(pair, pair.round)
      : null;
  const where = wikiDir ?? `eval/${key}`;
  return {
    key,
    task,
    ...(pair
      ? {
          // 对照运行的员工另算一组（新员工），整对跳过时按 pairKey 认。
          // 项目说明书题有说明书的那次也是新员工（没有第一次攒下的记忆、技能），所以另算一组。
          group:
            pair.round === "control"
              ? `${task}${pairPart}-control`
              : task === PROJECT_WIKI_TASK && pair.round === "second"
                ? `${task}${pairPart}-with-wiki`
                : `${task}${pairPart}`,
          pairKey: `${task}${pairPart}`,
          pair,
        }
      : {}),
    ...(seed ? { seed } : {}),
    title: pair
      ? `${TASK_TITLES[task]}（${pair.total > 1 ? `第${pair.index}对·` : ""}${pair.round === "control" ? "对照·没技能" : `第${pair.round === "first" ? "一" : "二"}次`}）`
      : TASK_TITLES[task],
    label: key,
    where,
    // 项目说明书题两次的题目目录都是员工的当前项目，题面按项目根说。
    prompt: wikiDir ? projectTaskPrompt(task) : taskPrompt(task, where),
    minutes,
    via: pathOf(),
    editsData: EDITS_CODE_TASKS.includes(task),
    outputsReady: (dir) =>
      OUTPUTS[task].every((path) => existsSync(join(dir, path))),
    judge: async (dir, { agentId, since, deliveries, serverSide }) => {
      // 交付题：本地判分（程序题带上交付清单）加服务器侧判分。
      if (isDeliverableTask(task)) {
        const local =
          task === "deliv-app"
            ? checkDelivApp(dir, deliveries)
            : task === "deliv-csv"
              ? checkDelivCsv(dir, deliveries)
              : await CHECKERS[task](dir, seed);
        return result(task, [...local.checks, ...serverSide]);
      }
      const outcome = await CHECKERS[task](dir, seed);
      if (task !== "office") return outcome;
      // 看板路径：办公题多查一条，员工交付后卡片进入等验收，交付物里有工作区文件。单聊路径没有这张卡，标不适用。
      let board = { delivered: false, detail: "" };
      if (pathOf() === "board") {
        const mine = (await cards()).filter(
          (card) =>
            card.executorAgentId === agentId &&
            (!card.updatedAt ||
              new Date(card.updatedAt).getTime() >= since.getTime() - 1000),
        );
        board = {
          delivered: Boolean(
            mine.find(
              (card) =>
                card.status === "awaiting_review" &&
                (card.deliverableRef?.workspaceFiles?.length ?? 0) > 0,
            ),
          ),
          detail:
            mine
              .map(
                (card) =>
                  `${card.status}/${card.deliverableRef?.workspaceFiles?.length ?? 0} 个文件`,
              )
              .join("；") || "没有这位员工的卡",
        };
      }
      return result("office", [
        ...outcome.checks,
        officeCardCheck(pathOf(), board),
      ]);
    },
  };
}

function smokeWork(scenario: SmokeScenario): Work {
  const where = `smoke/${scenario.name}`;
  return {
    key: scenario.name,
    title: `${scenario.title}（${scenario.stage}）`,
    label: `冒烟-${scenario.name}`,
    where,
    prompt: scenario.prompt.replaceAll("{dir}", where),
    minutes: scenario.minutes,
    via: pathOf(scenario),
    ...(scenario.background ? { background: scenario.background } : {}),
    ...(scenario.followUps
      ? {
          script: {
            followUps: scenario.followUps,
            denyPendingApprovals: scenario.denyPendingApprovals === true,
            keepTexts: scenario.keepTexts ?? [],
            ...(scenario.approvals ? { approvals: scenario.approvals } : {}),
          },
        }
      : {}),
    editsData: scenario.name === "code",
    outputsReady: () => true,
    judge: async (dir, { capabilities, events, calls, rounds }) => {
      // 运行里实际出现的能力也算在：标志读漏了，事件能补上。
      const known = withObserved(features, observedFeatures(events, calls));
      const missing = scenario.requires.filter((feature) => !known[feature]);
      if (missing.length)
        return {
          passed: false,
          skipped: `不适用：产品里还没有 ${missing.join("、")}`,
          checks: [
            check("能力已合入", false, `缺 ${missing.join("、")}，记为不适用`),
          ],
        };
      return smokeVerdict(
        scenario.name,
        scenario.check({ dir, capabilities, calls, rounds }),
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------------------------

const startedAt = new Date().toISOString();
const records: EvalRecord[] = [];
/** 重复类的题：已完成的各对（合成前），按题名分开。 */
const donePairs = new Map<string, EvalRecord[]>();
const notes: string[] = [];
let failed = false;
try {
  console.log(
    `mode: ${config.mock ? "LOCAL MOCK model" : "REAL model"}; suite ${suite}; path ${evalPath}; provider ${config.provider}; model ${config.model}`,
  );
  console.log(
    `features: ${Object.entries(features)
      .map(([name, on]) => `${name}=${on ? "on" : "off"}`)
      .join(" ")}`,
  );
  // 项目说明书题在设备模式下跑，员工用的是评测起的 runner，不起服务器自己的电脑；runner 的隔离先自检，不过就中止。
  if (!wikiRun) {
    await startComputer();
    for (const line of await checkIsolation()) {
      console.log(`   ${line}`);
      notes.push(line);
    }
  } else {
    const line = checkWikiIsolation();
    console.log(`   ${line}`);
    notes.push(line);
  }
  await startServer();

  must(
    await api("POST", "/api/auth/sign-up/email", {
      name: "对标评测",
      email: ADMIN_EMAIL,
      password: `pw-${randomUUID()}`,
      ...(await agreedTerms(ORIGIN)),
    }),
    [200],
    "sign up",
  );
  const me = await api<{ user?: { id?: string } }>("GET", "/api/me");
  tenant = me.body.user?.id ?? "";
  if (!tenant) throw new Error("no tenant id");
  must(
    await api("POST", "/api/me/onboarding", { completed: true }),
    [200],
    "onboarding",
  );
  const grant = Bun.spawnSync(["bun", "scripts/grant-admin.ts", ADMIN_EMAIL], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: databaseUrl,
      ROLE_WRITER_DATABASE_URL: roleWriterDatabaseUrl,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  if (grant.exitCode !== 0) throw new Error("grant-admin.ts failed");
  must(
    await api("POST", "/api/quota/plan", { planId: "pro" }),
    [200],
    "Pro plan",
  );

  // 模型库：提供方模板支持自定义地址就带上地址；假模型一律走 OpenAI 兼容的 custom。
  const provider = config.mock ? "custom" : config.provider;
  const body = {
    provider,
    modelName: config.model,
    apiKey: config.apiKey,
    ...(providerBaseUrl ? { baseUrl: providerBaseUrl } : {}),
    label: `评测 ${config.provider}/${config.model}`,
  };
  let model = await api<{ model: { id: string }; error?: string }>(
    "POST",
    "/api/models",
    body,
  );
  if (model.status === 400 && providerBaseUrl && !config.mock) {
    // 这个模板不收自定义地址（或不认识这个提供方）：退到 OpenAI 兼容的 custom，地址照旧。
    model = await api("POST", "/api/models", { ...body, provider: "custom" });
    notes.push(
      `提供方模板 ${config.provider} 不收自定义地址，改用 custom（OpenAI 兼容）连 ${providerBaseUrl}`,
    );
  }
  must(model, [201], "model library row");
  modelRef = model.body.model.id;

  const works =
    suite === "tasks" ? tasks.flatMap(taskWorks) : scenarios.map(smokeWork);
  if (wikiRun) await startWikiDevice(works);
  // 有坑可学的题夹具由种子生成：基础种子和每一对的种子记在结果里，要复现就用同一个 EVAL_SEED。
  if (works.some((work) => work.seed))
    notes.push(
      `有坑可学的题的基础种子 ${baseSeed}（每一对、每一次的种子在各次运行的 seed 里；熊宝、Codex 两侧用同一个基础种子时夹具一样）`,
    );
  let firstRound: EvalRecord | undefined;
  let secondRound: EvalRecord | undefined;
  let pairStartedAt = 0;
  let lastPairMs: number | undefined;
  /** 重复类的题：跳过的对数，按题名分开。 */
  const skippedPairs = new Map<string, number>();
  const skipped = new Set<string>();
  for (const [at, work] of works.entries()) {
    // 多对放在同一次运行里做完：来不来得及再做一对，看作业开头记下的截止时间；来不及就不做，留个说明。
    if (work.pair?.round === "first" && work.group && work.task) {
      // 一对做几次：有坑可学加一次对照运行，共三次，会议纪要两次。
      const runsPerPair = work.task === REPEAT_PITFALL_TASK ? 3 : 2;
      if (
        !pairFits(process.env, Date.now(), lastPairMs, minutes, runsPerPair)
      ) {
        skipped.add(work.pairKey ?? work.group);
        skippedPairs.set(work.task, (skippedPairs.get(work.task) ?? 0) + 1);
        notes.push(
          `${work.task} 第 ${work.pair.index}/${work.pair.total} 对没做：离作业截止时间不够做完一对，已完成的各对照常记录`,
        );
      } else pairStartedAt = Date.now();
    }
    if (work.pairKey && skipped.has(work.pairKey)) continue;
    // 交付题也看作业截止时间：剩下的时间不够做一题（按每题上限）就不开新题，没跑的格在报告里显示「没有结果」。
    if (
      work.task &&
      isDeliverableTask(work.task) &&
      !pairFits(process.env, Date.now(), undefined, work.minutes, 1)
    ) {
      notes.push(`${work.key} 没做：离作业截止时间不够做完一题`);
      continue;
    }
    if (work.task) {
      const startedSite = startTaskSite(work.task);
      if (startedSite) work.site = startedSite;
    }
    materializeWork(work);
    let record: EvalRecord | undefined;
    try {
      // 项目说明书对比题：第一次也给员工设当前项目（题目目录），只是没有说明书，两次只差这一点。
      if (work.task === PROJECT_WIKI_TASK && work.pair?.round === "first")
        await useWikiProject(work);
      // 项目说明书对比题：第一次（没说明书）做完后，第二次开始前先让这位员工生成说明书。
      if (work.task === PROJECT_WIKI_TASK && work.pair?.round === "second") {
        try {
          await prepareProjectWiki(work);
        } catch (thrown) {
          // 说明书没备好：第一次的记录留下，这一对不再做第二次，整次评测记为中止（配置或设备问题要被看见）。
          const reason =
            thrown instanceof Error ? thrown.message : String(thrown);
          notes.push(`${work.key} 没做：${reason}，只留没有说明书的第一次`);
          if (firstRound) records.push(firstRound);
          if (work.pairKey) skipped.add(work.pairKey);
          firstRound = undefined;
          failed = true;
          if (work.pairKey) await releasePairEmployees(work.pairKey);
          continue;
        }
      }
      record = await runWork(work);
      // 交付题没过：新员工、新夹具重跑一次，结果取重跑那次（reruns 记 1）；重跑出错或来不及就保留第一次。
      if (record && work.task && isDeliverableTask(work.task) && !work.pair)
        record = await withRerun(record, {
          enabled: rerunFailed,
          fits: () =>
            pairFits(process.env, Date.now(), undefined, work.minutes, 1),
          rerun: async () => {
            console.log(`   ${work.key} 没过，重跑一次`);
            materializeWork(work);
            const again = await runWork(work);
            if (!again) throw new Error("重跑没有产出记录");
            return again;
          },
          note: (line) => notes.push(line),
        });
    } catch (thrown) {
      // 建不出新员工（名额不够）：记一笔，别拖垮整次评测。对照建不出来，这一对没有对照；
      // 第一次建不出来，这一对剩下的运行（第二次、对照）都不做，也不退回到别的员工。
      // 交互场景要一位新员工（S4 会改安全设置，不能带到别的场景）：建不出来就不做这一个，记一笔，结果里记成
      // 「场景没构成」（不算通过也不算没过），「几次里过了几次」才数得对。
      if (work.script && thrown instanceof FreshEmployeeUnavailable) {
        notes.push(`${work.key} 没做：${thrown.message}`);
        records.push(
          unformedRecord(
            { task: work.key, title: work.title, path: work.via },
            `建不出新员工（${thrown.message}）`,
          ),
        );
        continue;
      }
      if (!work.pair || !(thrown instanceof FreshEmployeeUnavailable))
        throw thrown;
      if (work.pair.round === "control")
        notes.push(`${work.key} 没做：${thrown.message}，这一对没有同种子对照`);
      else {
        notes.push(
          `${work.key} 没做：${thrown.message}，这一对剩下的运行也不做，已完成的各对照常记录`,
        );
        if (work.pairKey && work.task) {
          skipped.add(work.pairKey);
          skippedPairs.set(work.task, (skippedPairs.get(work.task) ?? 0) + 1);
        }
        firstRound = undefined;
        secondRound = undefined;
      }
    } finally {
      work.site?.stop();
      // 交互场景做完（记录已经算好，不会再读这位员工）：删掉它的新员工，名额还回去。
      if (work.script) await releaseScriptEmployee(work.key);
    }
    // 重复任务：同一对的几次记录合成一条（`firstRun` / `secondRun`，有坑可学还有 `controlRun`，各记一次的指标）；
    // 所有对做完后再合成一条总的。
    if (work.group && work.pair?.round === "first" && record)
      firstRound = record;
    else if (
      work.group &&
      work.pair?.round === "second" &&
      record &&
      work.task === REPEAT_PITFALL_TASK
    )
      secondRound = record;
    else if (
      work.group &&
      work.task &&
      firstRound &&
      (work.pair?.round === "control" ||
        (record && work.pair?.round === "second"))
    ) {
      const second = work.pair?.round === "control" ? secondRound : record;
      if (!second) throw new Error("no second run to combine");
      lastPairMs = Date.now() - pairStartedAt;
      const parts = donePairs.get(work.task) ?? [];
      parts.push(
        combineRepeat(
          firstRound,
          second,
          work.task,
          work.task === PROJECT_WIKI_TASK ? undefined : record,
        ),
      );
      donePairs.set(work.task, parts);
      firstRound = undefined;
      secondRound = undefined;
      if (
        work.pair &&
        parts.length + (skippedPairs.get(work.task) ?? 0) === work.pair.total
      ) {
        records.push(withWikiSaving(combinePairs(work.task, parts)));
        donePairs.delete(work.task);
      }
    } else if (record && !work.group) records.push(record);
    // 这一对的最后一次运行做完了：记录都已合好，不会再有读这两位员工的步骤，删掉它们腾名额。
    if (work.pairKey && isLastRunOfPair(works, at))
      await releasePairEmployees(work.pairKey);
  }
  if (deploymentHits > 0)
    notes.push(
      `部署自身的模型（只回 503 的桩）被请求了 ${deploymentHits} 次：不是员工的调用，不计入指标`,
    );
} catch (thrown) {
  failed = true;
  notes.push(
    `熊宝侧中止：${thrown instanceof Error ? thrown.message : String(thrown)}`,
  );
  console.error(`\nFAIL: ${notes[notes.length - 1]}`);
} finally {
  await releaseGroupPeer();
  await stop(wikiRunner);
  await stop(server);
  await stop(computer);
  await database.$client.end({ timeout: 5 }).catch(() => undefined);
  deploymentStub.stop(true);
  mock?.stop();
}

// 有对被跳过或中途出错时，已完成的各对也要留下。
for (const [task, parts] of donePairs)
  records.push(withWikiSaving(combinePairs(task as TaskName, parts)));

/**
 * 项目说明书题的设备：评测起一台真 runner（`runner/src/index.ts`），数据目录在 `<EVAL_WIKI_ROOT_DIR>/.runner`（每次清掉
 * 重来：上一次配对的是另一台评测服务器）。先把每个题目目录用 `--add-root 名字=路径 --root-mode write` 登记成可写的文件夹，
 * 再用这次服务器给的配对码起 runner，等它在线、报上这些目录。员工在设备模式下的命令和文件操作都由这台 runner 执行。
 */
async function startWikiDevice(works: Work[]) {
  // Checked before the run started (`checkWikiIsolation`); never run without it.
  const as = isolation;
  if (!as) throw new Error(WIKI_NEEDS_ISOLATION);
  const dataDir = join(wikiRootDir, WIKI_RUNNER_DATA_DIR);
  // The runner's data directory is the employee user's own, and only its.
  for (const argv of [
    asUserArgv(as, ["rm", "-rf", dataDir]),
    asUserArgv(as, ["mkdir", "-p", "-m", "700", dataDir]),
  ]) {
    const made = Bun.spawnSync(argv, { stdout: "ignore", stderr: "pipe" });
    if (made.exitCode !== 0)
      throw new Error(
        `准备 runner 的数据目录 ${dataDir} 失败：${made.stderr.toString().trim().slice(0, 300)}`,
      );
  }
  const path = process.env.PATH ?? "";
  const refs = new Map<string, string>();
  for (const work of works) {
    if (work.task !== PROJECT_WIKI_TASK || refs.has(work.where)) continue;
    const dir = join(WORKSPACE, work.where);
    mkdirSync(dir, { recursive: true });
    const launch = runnerLaunch(
      as,
      [
        "--data-dir",
        dataDir,
        "--add-root",
        `${work.where}=${dir}`,
        "--root-mode",
        "write",
      ],
      path,
    );
    const added = Bun.spawnSync(launch.argv, {
      cwd: launch.cwd,
      env: launch.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const line = added.stdout.toString().trim().split("\n").at(-1) ?? "";
    const ref = (() => {
      try {
        return (JSON.parse(line) as { root?: { ref?: string } }).root?.ref;
      } catch {
        return undefined;
      }
    })();
    if (added.exitCode !== 0 || !ref)
      throw new Error(
        `登记题目目录 ${dir} 失败：${line || added.stderr.toString().trim().slice(0, 300)}`,
      );
    refs.set(work.where, ref);
  }
  const { deviceId } = await pairWikiDevice({
    api,
    refs: [...refs.values()],
    startRunner: (code) => {
      const fd = logFile(logFileName("runner", evalPath));
      // As the employee user, with PATH alone: the commands it runs for the Bot get its environment.
      const launch = runnerLaunch(
        as,
        [
          "--server",
          ORIGIN,
          "--pair",
          code,
          "--data-dir",
          dataDir,
          "--name",
          "评测设备",
          "--interval",
          "5",
        ],
        path,
      );
      wikiRunner = Bun.spawn(launch.argv, {
        cwd: launch.cwd,
        env: launch.env,
        stdout: fd,
        stderr: fd,
      });
      closeSync(fd);
    },
  });
  wikiDevice = { deviceId, refs };
  console.log(
    `   runner 已配对（设备 ${deviceId}），题目目录：${[...refs.keys()].map((where) => join(WORKSPACE, where)).join("、")}`,
  );
}

/** 项目说明书题一对里某一次的设备和题目目录的引用；设备没备好就是评测出了错。 */
function wikiTarget(work: Work) {
  const rootRef = wikiDevice?.refs.get(work.where);
  if (!wikiDevice || !rootRef)
    throw new Error(`${work.key} 的题目目录没有登记到评测设备上`);
  return { deviceId: wikiDevice.deviceId, rootRef };
}

/**
 * 项目说明书对比题的第一次：建这一对的员工，在题目目录上建项目、设成它的当前项目，不生成说明书。两次的条件只差
 * 有没有说明书。
 */
async function useWikiProject(work: Work) {
  if (!work.group) throw new Error("project-wiki 的第一次没有员工组");
  const agentId = await newEmployee(work.label, true);
  agentOfGroup.set(work.group, agentId);
  const { projectId } = await useProject({
    api,
    agentId,
    ...wikiTarget(work),
  });
  console.log(
    `   ${work.key}：员工 ${agentId}，当前项目 ${projectId}（没有说明书）`,
  );
}

/**
 * 项目说明书对比题的第二次之前：建一位新员工（和第一次同样的配置，但没有第一次攒下的记忆和技能），在这一次的题目目录
 * 上建项目、让这位员工生成说明书、设成它的当前项目（见 `project-wiki-run.ts`）。生成不成就中止这一对，不拿别的东西充数。
 */
async function prepareProjectWiki(work: Work) {
  if (!work.group) throw new Error("project-wiki 的第二次没有员工组");
  const agentId = await newEmployee(work.label, true);
  agentOfGroup.set(work.group, agentId);
  console.log(`   ${work.key}：新员工 ${agentId}，先生成项目说明书`);
  const made = await generateWiki({ api, agentId, ...wikiTarget(work) });
  notes.push(
    `${work.key}：项目 ${made.projectId} 的说明书已生成（${made.state}）；有说明书这次和没说明书那次是两位不同的员工`,
  );
}

function materializeWork(work: Work) {
  const dir = join(WORKSPACE, work.where);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (suite === "tasks" && work.task)
    materialize(
      work.task,
      dir,
      work.site ? { SITE_URL: work.site.url } : undefined,
      work.seed,
    );
  else {
    const scenario = scenarios.find((item) => item.name === work.key);
    if (scenario) placeSmoke(scenario, dir);
  }
}

if (config.mock)
  notes.push(`本机假模型（${mock?.calls ?? 0} 次调用），判分结果不代表能力`);
const results: EvalResults = {
  side: "xiongbao",
  suite,
  provider: config.provider,
  model: config.model,
  baseUrl: config.mock ? null : config.baseUrl,
  runner: runnerLabel(
    evalPath,
    records.map((record) => record.path),
  ),
  path: evalPath,
  mock: config.mock,
  startedAt,
  finishedAt: new Date().toISOString(),
  records: records.map((record) => ({
    ...record,
    capabilities: record.capabilities ?? NOT_APPLICABLE,
  })),
  notes,
};
const file = join(OUT, resultFileName(suite, evalPath));
writeResults(file, results);
if (isolation) openUp(scratch);
rmSync(scratch, { recursive: true, force: true });
console.log(`\nresults: ${file}`);
process.exit(failed ? 1 : 0);
