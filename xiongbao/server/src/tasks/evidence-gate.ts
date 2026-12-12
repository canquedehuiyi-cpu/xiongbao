import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import {
  approvalRequests,
  attachments,
  groupBotThreads,
  intelligenceChannelMappings,
  taskEvents,
  tasks,
  threadRunEvents,
  threadRuns,
} from "../db/schema";
import { runAsTenant } from "../tenant/context";
import { runEventsSoFar } from "../threads/run-side-events";
import { diffSummary, editedFiles } from "./diff-summary";
import {
  checkWorkspaceFiles,
  type FileCheck,
  type FileContentReader,
  type FileFailure,
  type FileProbe,
  type FileReader,
  verifyWorkspaceFiles,
} from "./file-evidence";
import {
  type DeliverableComponent,
  type DeliverableRef,
  drawnComponents,
  producedAttachments,
} from "./projector";
import type { RecomputeSpec } from "./recompute-check";
import type { CardCommandRun } from "./rerun-gate";

/**
 * The evidence gate (spec 2026-11-15-delivery-loop §5): whether a coworker's hand-in may move its card
 * to 已交成果. The server decides, not the coworker: a card the board shows as delivered has something
 * on it a person can open.
 *
 * In order, the first failure refusing the hand-in:
 * 1. at least one item, and every item real and this card's -- an attachment in the card's thread, a
 *    component drawn in one of the card's rounds, a link that is an http(s) address, a change summary
 *    of one of the card's rounds that an external employee ran (`externalRun`: only the server's own
 *    hand-in for that employee names one, never a coworker's `deliver_task`), or a workspace file
 *    whose ref is a relative path inside the coworker Bot's own workspace and that is really there
 *    and not empty (a folder counts; on a paired personal computer it cannot be checked and the card
 *    marks it unverified);
 * 2. a words-only hand-in (only `note`s) says how it was checked: at least one `checks` line;
 * 3. when the criteria list required items (「必需：A、B、C」), each one is named by an item's title
 *    or a check line, and the refusal says which are missing.
 *
 * It does not judge whether the work is right; that is the person's 验收.
 */

export const DELIVERY_ITEM_KINDS = [
  "attachment",
  "component",
  "link",
  "diff",
  "note",
  "workspace_file",
  "app",
] as const;

export type DeliveryItem = {
  kind: (typeof DELIVERY_ITEM_KINDS)[number];
  /**
   * attachment: its id (or `/api/attachments/<id>`); component: the id of the call that drew it, or
   * its name for the latest one drawn on the card; link: the address; note: the conclusion itself;
   * workspace_file: the file's path inside the coworker Bot's own workspace, relative, such as
   * `reports/对比.xlsx` -- the board reads it back as a line naming that file, so only the
   * workspace's own shape passes here.
   */
  ref: string;
  title?: string;
  /** app: the port the program listens on, and its first page (default `/`); `title` is its name. */
  port?: number;
  path?: string;
  /**
   * workspace_file: how the summary in it was worked out, for the server to recompute from its
   * source (`recompute-check.ts`). Its `source` is a workspace path like `ref`.
   */
  recompute?: RecomputeSpec;
};

/**
 * Asks the employee's computer for a program's first page (`ComputerGateway.forwardHttp`): the HTTP
 * status it answered, `refused` when the computer would not forward it (not this Bot's port, or
 * nothing listening) or could not be reached, and null when this deployment cannot ask (a paired
 * personal computer), which the card shows as unverified.
 */
export type AppProbe = (input: {
  tenantId: string;
  agentId: string;
  port: number;
  path: string;
}) => Promise<{ status: number } | { refused: string } | null>;

/** The first page a program item names: `/` when none is given, and only a path that stays on that port. */
export function appPathOf(path: string | undefined): string | undefined {
  const wanted = path ?? "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  const unsafe = /[\\\u0000-\u001f\u007f]/;
  // The same limit as the open route (content/open-routes.ts): a longer path could be handed in but never opened.
  return wanted.length <= 1024 &&
    wanted.startsWith("/") &&
    !wanted.startsWith("//") &&
    !unsafe.test(wanted)
    ? wanted
    : undefined;
}

export type EvidenceVerdict =
  | { ok: true; ref: DeliverableRef }
  | { ok: false; reason: string; missing?: string[]; fix?: string[] };

export type EvidenceGate = {
  checkEvidence(input: {
    tenantId: string;
    taskId: string;
    threadRef: string | null;
    items: readonly DeliveryItem[];
    checks: readonly string[];
    criteria: string | null;
    /**
     * The external employee's round the server hands in for (agents/acp/delivery.ts): the one run a
     * `diff` item may name, its `ref` being that run's id, and only when the run is one of the card's.
     * Absent, as for every `deliver_task`, a `diff` item is refused: a change summary is the server's
     * reading of an external employee's edits, not something a coworker can report.
     */
    externalRun?: string;
    /** The employee handing in: whose workspace a `workspace_file` item is looked for in. */
    agentId?: string;
  }): Promise<EvidenceVerdict>;
};

/**
 * What the server reads off a run for a card that ends without a hand-in (`channels/dispatch.ts`): the
 * workspace files its coworker wrote. Apart from {@link EvidenceGate}, which judges a hand-in.
 */
/**
 * What re-running a hand-in's checks reads of the card (`rerun-gate.ts`): the rounds of the coworker
 * the card is with now, oldest first, and the shell commands an approval let through in them.
 */
export type CardHistory = {
  cardHistory(
    tenantId: string,
    taskId: string,
  ): Promise<{
    rounds: { runId: string; events: BaseEvent[] }[];
    approved: { command: string; runId: string; toolCallId: string }[];
  }>;
};

export type RunFiles = {
  workspaceFilesOf(input: {
    tenantId: string;
    /** The run the card was opened under (`tasks.run_ref`). */
    runRef: string;
  }): Promise<string[]>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The attachment id an item names: the id itself, or the path the chat links it by. */
function attachmentIdOf(ref: string): string | undefined {
  const id = ref
    .trim()
    .replace(/^.*\/api\/attachments\//, "")
    .replace(/[/?#].*$/, "");
  return UUID.test(id) ? id.toLowerCase() : undefined;
}

function httpAddress(ref: string): string | undefined {
  try {
    const url = new URL(ref.trim());
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

const nameOf = (item: DeliveryItem) => item.title?.trim() || item.ref.trim();

/** 挡回原因里引用一个被拒路径时最多写这么多个字。 */
const REFUSED_PATH_CHARS = 200;

/**
 * 挡回原因里写的那个被拒路径：原样，但最多 {@link REFUSED_PATH_CHARS} 个字，超出的用「…」结尾。ref 最长
 * 4000 字，原样写进原因会把一句话撑成一屏。按字符（码点）截，不把一个字切成半个。
 */
export function refusedPathText(ref: string): string {
  const chars = [...ref.trim()];
  return chars.length > REFUSED_PATH_CHARS
    ? `${chars.slice(0, REFUSED_PATH_CHARS).join("")}…`
    : chars.join("");
}

/**
 * The path a `workspace_file` item names, relative to the coworker Bot's own workspace, or
 * undefined.
 *
 * The card reads this row back as a file of that workspace, which is the same shape the chat
 * checks before it draws a saved-file link. So an absolute path, a home path, a drive letter or
 * any `..` segment is refused here rather than stored as an output nobody can reach; empty
 * segments (`//`, a leading `./`) are joined away, and separators are read whichever way the
 * coworker's machine wrote them.
 */
export function workspaceFilePathOf(ref: string): string | undefined {
  const path = ref.trim();
  if (path === "") return undefined;
  if (path.startsWith("/") || path.startsWith("~")) return undefined;
  if (/^[A-Za-z]:/.test(path)) return undefined;
  const segments: string[] = [];
  for (const segment of path.split(/[/\\]/)) {
    if (segment === "" || segment === ".") continue;
    // A segment that IS `..`, not one that merely starts with it: `..notes.md` is an ordinary name.
    if (segment === "..") return undefined;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : undefined;
}

/** The tools whose successful call leaves a file in the coworker's workspace: a whole file, or one passage of it. */
const FILE_WRITING_TOOLS = new Set([
  "computer_write_file",
  "computer_edit_file",
]);

/** How many written files a card that ends without a hand-in carries as its evidence. */
export const AUTO_DELIVERY_FILE_LIMIT = 20;

/** Whether a tool's answer says the call did what it was asked: the computer tools answer `{ok: true, ...}`. */
function answeredOk(content: string | undefined): boolean {
  if (content === undefined) return false;
  try {
    const answer: unknown = JSON.parse(content);
    return (
      typeof answer === "object" &&
      answer !== null &&
      (answer as { ok?: unknown }).ok === true
    );
  } catch {
    // Not JSON: a refusal in words, or nothing a computer tool says when it worked.
    return false;
  }
}

/**
 * The workspace files a run wrote or changed, from its events: the calls of `computer_write_file` and
 * `computer_edit_file` that were answered `ok`, in the order they began, each file once.
 *
 * A call that failed, was refused, or is still waiting on a person wrote nothing, and a path is kept
 * only when it is a workspace-relative one by the same reading the evidence gate gives a
 * `workspace_file` item ({@link workspaceFilePathOf}): an absolute path, a home path or one that leaves
 * the workspace is not something the card can name. At most `limit` files: the first ones written.
 */
export function workspaceFilesWritten(
  events: readonly BaseEvent[],
  limit = AUTO_DELIVERY_FILE_LIMIT,
): string[] {
  const calls = new Map<string, { name: string; args: string }>();
  const answers = new Map<string, string>();
  for (const event of events) {
    const value = event as BaseEvent & {
      toolCallId?: string;
      toolCallName?: string;
      delta?: string;
      content?: unknown;
    };
    if (!value.toolCallId) continue;
    switch (event.type) {
      case EventType.TOOL_CALL_START:
      case EventType.TOOL_CALL_CHUNK: {
        const call = calls.get(value.toolCallId) ?? { name: "", args: "" };
        if (value.toolCallName) call.name = value.toolCallName;
        if (event.type === EventType.TOOL_CALL_CHUNK && value.delta)
          call.args += value.delta;
        calls.set(value.toolCallId, call);
        break;
      }
      case EventType.TOOL_CALL_ARGS: {
        const call = calls.get(value.toolCallId);
        if (call && value.delta) call.args += value.delta;
        break;
      }
      case EventType.TOOL_CALL_RESULT:
        if (typeof value.content === "string")
          answers.set(value.toolCallId, value.content);
        break;
    }
  }
  const files = new Set<string>();
  for (const [toolCallId, call] of calls) {
    if (files.size >= limit) break;
    if (!FILE_WRITING_TOOLS.has(call.name)) continue;
    if (!answeredOk(answers.get(toolCallId))) continue;
    let path: unknown;
    try {
      path = (JSON.parse(call.args || "{}") as { path?: unknown } | null)?.path;
    } catch {
      continue;
    }
    const file =
      typeof path === "string" ? workspaceFilePathOf(path) : undefined;
    if (file) files.add(file);
  }
  return [...files];
}

/**
 * The required items criteria list after 「必需：」 (or 「必需:」), split on punctuation (、，, / and the
 * like), and on 「和」「及」 only when they stand apart, spaces on both sides: inside a word they are
 * part of it -- 「涉及金额」 is one item, not 「涉」 and 「金额」, and a one-character item would be
 * too easy to meet. Empty when the criteria name none.
 */
export function requiredItemsOf(criteria: string | null | undefined): string[] {
  const items: string[] = [];
  // 每一处「必需：」都读（分几行写的不止第一行，交付前审计 F01），重复的只留一次；「非必需：」「不必需：」不算。
  for (const marked of (criteria ?? "").matchAll(
    /(?<![非不])必需\s*[：:]\s*([^。\n；;]*)/g,
  )) {
    for (const item of (marked[1] ?? "")
      .split(/[、，,／/]|\s+(?:和|及)\s+/)
      .map((part) => part.trim().replace(/等$/, "").trim()))
      if (item.length > 0 && !items.includes(item)) items.push(item);
  }
  return items;
}

/**
 * The attachments a round produced: those its own assistant messages carry, a message being the
 * round's own when the round streamed it (an event of the round names its id). What the person
 * attached, and what an earlier round said, ride in the same snapshots and are not counted.
 */
export function attachmentsProduced(events: readonly BaseEvent[]): string[] {
  const own = new Set<string>();
  for (const event of events) {
    const value = event as BaseEvent & {
      messageId?: unknown;
      parentMessageId?: unknown;
    };
    if (typeof value.messageId === "string") own.add(value.messageId);
    if (typeof value.parentMessageId === "string")
      own.add(value.parentMessageId);
  }
  const ids = new Set<string>();
  for (const event of events) {
    if (event.type !== EventType.MESSAGES_SNAPSHOT) continue;
    const messages =
      (event as BaseEvent & { messages?: Message[] }).messages ?? [];
    for (const id of producedAttachments(
      messages.filter((message) => own.has(message.id)),
    ))
      ids.add(id.toLowerCase());
  }
  return [...ids];
}

/** 小写，去掉所有不是字母、数字的字符：标点、括号、引号、空格都不影响比对。 */
const comparable = (text: string) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * 一个必需项有没有对上：`named` 是所有交付物标题、ref 和自查拼成的一整段。
 * (a) 整项比对后是它的子串；或 (b) 把必需项按空白和标点拆段，比对后长度 >= 2 的段全都出现在里面
 * （单个汉字或字母的段丢掉；一段都不剩就只按 (a) 判）。
 */
export function requiredItemMet(
  required: string,
  named: string,
  segments: readonly string[] = [],
): boolean {
  let text = named;
  if (isTestKind(required)) {
    if (segments.some(testEvidenceFor(required))) return true;
    // 点了名的测试命令或「测试」类：只认通过证据，不再退回字面比对——「bun test 失败」「bun test 未运行」
    // 里也有这几个字（交付前审计 F01）。
    if (isStrictTestKind(required)) return false;
    // 校验、核对一类仍按字面比对，但写着这一项本身没做、没过的那条不算；交付物（测试报告……）照原来的字面比对。
    if (!isDeliverable(required)) {
      const notDone = itemNotDone(required);
      if (segments.length > 0)
        text = segments.filter((segment) => !notDone(segment)).join(" ");
      else if (notDone(named)) return false;
    }
  }
  const whole = comparable(text);
  const item = comparable(required);
  // 整项全是标点：没有什么可比的，和原来一样算对上。
  if (whole.includes(item)) return true;
  const parts = required
    .split(/[^\p{L}\p{N}]+/u)
    .map(comparable)
    .filter((part) => [...part].length >= 2);
  return parts.length > 0 && parts.every((part) => partMet(part, whole));
}

/** 必需项是「测试 / 校验 / 验证 / 核对」这一类：含这些词之一，或点了名的测试命令。 */
export function isTestKind(required: string): boolean {
  if (/测试|校验|验证|核对|自测/.test(required)) return true;
  if (/\b(?:tests?|check|verify|verified)\b/i.test(required)) return true;
  return namedTestCommands(required).length > 0;
}

/**
 * 测试类里只认运行证据的那部分：点了名的测试命令，或写明「测试」「自测」「test」。校验、核对、验证一类
 * 常常是人工核对，仍可以按字面对上。项名是一份交付物（测试报告、测试用例清单、A/B test 方案……）的不算：
 * 交了那份东西就是对上了（审查 F01）。点了名的测试命令优先：「pytest 用例全部通过」「jest 测试报告」都要跑。
 */
export function isStrictTestKind(required: string): boolean {
  if (isDeliverable(required)) return false;
  return (
    namedTestCommands(required).length > 0 ||
    /测试|自测|\btests?\b/i.test(required)
  );
}

/**
 * 交付物名词要是项名的中心词，也就是在项名结尾（「测试报告」「测试用例清单」「自测截图」）；
 * 「用例全部通过」「测试表现」里的用例、表不算。表只认完整的词（表格、汇总表……），不认单字。
 * 测试数据、测试环境、测试账号这类测试用的东西也是交上来的东西，不是要跑的测试（与 shared/rerun.ts 的 TEST_NOUN 一致）。
 */
const DELIVERABLE_NOUN =
  /(?:报告|用例|计划|方案|文档|清单|表格|报表|统计表|汇总表|对照表|记录|截图|说明|文件|模板|数据|环境|账号|样例|样本|页面|格式|\breports?)$/i;

/**
 * 项名结尾的括注（「测试报告（docx）」）、文件扩展名、标点和短的状态词（「测试报告已上传」「自测截图已附」
 * 「测试用例清单完整」）不影响中心词。
 */
const headOf = (required: string) =>
  required
    .trim()
    .replace(
      /(?:\s*(?:（[^（）]*）|\([^()]*\))|\.[a-z0-9]{1,5}|[^\p{L}\p{N}]|已(?:上传|附|附上|提交|交|完成|更新|生成|整理|归档)|完整|齐全|齐备)+$/iu,
      "",
    );

/** 项名是一份交付物：要交的是一份东西，不是要跑的测试或要做的核对。点了名的测试命令的项绝不算（审查 F01 跟进）。 */
function isDeliverable(required: string): boolean {
  if (namedTestCommands(required).length > 0) return false;
  return DELIVERABLE_NOUN.test(headOf(required));
}

/**
 * 写在项名后面（可隔冒号、空格）表示这一项没做成的词。只有「跳过」要求后面到此为止（句末、标点、空格或「了」）：
 * 「金额核对：跳过」是没做，「金额核对：跳过表头后 120 行一致」是做法。其余的词紧跟项名就是没做：
 * 「数据校验未通过的有 3 条」「数据校验失败3条」（审查 F01 跟进）。
 */
const NOT_DONE_AFTER =
  "(?:未通过|没通过|不通过|失败|未完成|没完成|没做|未做|没跑|未跑|未运行|没运行|未执行|没执行|\\bfail(?:ed|s)?\\b|\\bskipped\\b|\\bnot\\s+run\\b|跳过(?=$|[\\s，,。.；;：:！!？?、)）]|了))";
/** 紧挨在项名前面表示没做的词。 */
const NOT_DONE_BEFORE = "(?:未做|没做|跳过|没有|未|没)";

/**
 * 一条自查是不是在说「这一项本身没做、没过」：项名后面紧跟没通过、失败、跳过……，或前面紧挨未、没、跳过。
 * 只是顺带提到失败、跳过的（「发现 3 条失败记录已修正」「跳过表头后 120 行一致」）不算（审查 F01）。
 */
function itemNotDone(required: string): (segment: string) => boolean {
  const item = required
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "\\s*");
  const pattern = new RegExp(
    `${item}\\s*[：:]?\\s*${NOT_DONE_AFTER}|${NOT_DONE_BEFORE}\\s*${item}`,
    "i",
  );
  return (segment) => pattern.test(segment);
}

/** 每个没对上的必需项一行照抄的改法；原样引用缺项名，照着写就能对上。 */
export function fixLinesFor(missing: readonly string[]): string[] {
  return missing.map((item) =>
    isTestKind(item) && !isDeliverable(item)
      ? `在同一条 checks 里写「${item}」、你实际跑的命令和它的通过输出，例如「${item}：<命令> → <输出>」（换成真实的命令和结果，不要照抄例子）`
      : `在 checks 里加一条，以「${item}」开头，写你怎么核对的，例如「${item}：已核对……」`,
  );
}

/**
 * 必需项里点了名的测试命令：和运行记录关卡读的是同一份（{@link requiredTestTools}），「只认运行证据」和「要哪些工具」
 * 两种读法不会对不上（审查 F01 白名单：`pytest-asyncio 用例通过` 两边都要 pytest，`e2e-jest` 两边都不算点名）。
 */
function namedTestCommands(text: string): string[] {
  return requiredTestTools(text);
}

const TEST_WORD =
  /\b(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|vitest|jest|mocha|tests?)\b|测试|自测|校验|验证|核对|复现/i;
const PASS_WORD =
  /\bpass(?:ed)?\b|\b0\s+fail(?:ed|s)?\b|\bexit\s*(?:code)?\s*[=:]?\s*0\b|退出码\s*[=:：]?\s*0|通过|全绿|\bok\b/i;
const FAIL_WORD =
  /(?:[1-9]\d*)\s+(?:fail(?:ed|s|ures?)?)\b|\b(?:fail(?:ed|ures?)?)\s*[:=]\s*[1-9]|未通过|没通过|不通过|失败|\bfailed\b(?!\s*[:=]?\s*0\b)/i;

/** 写着还没跑的字样：「bun test 全部用例通过（还没跑）」不是通过证据（审查 F01 跟进）。 */
const NOT_RUN_WORD =
  /没跑|未跑|未运行|没运行|未执行|没执行|\bnot\s+(?:yet\s+)?run\b/i;

/**
 * 一句还没跑的话算数，除非它后面隔着分句、又说了通过：「之前没跑过，现在 bun test 全部通过」「修复了没跑通的用例，
 * 现在全部通过」说的是后来跑了；「全部通过（还没跑）」「全部通过，还没跑」「全部通过：没跑」说的是没跑。
 * 「未运行的 0 个」是通过的统计，不算。
 */
function notRunStands(text: string): boolean {
  const cleaned = text.replace(/未运行的?\s*0\s*个|0\s*个\s*未运行/g, "");
  for (const match of cleaned.matchAll(new RegExp(NOT_RUN_WORD.source, "gi"))) {
    const after = cleaned.slice((match.index ?? 0) + match[0].length);
    const boundary = after.search(/[，,；;。]/);
    if (boundary < 0 || !PASS_WORD.test(after.slice(boundary))) return true;
  }
  return false;
}

/**
 * 一段文字（一条自查或一个交付物标题）里有没有测试或校验通过的证据：有测试/校验命令或词，
 * 同时有通过的字样（pass、0 fail、exit 0、退出码 0、通过、全绿、ok），且没有失败字样
 * （非零的 fail、failed、未通过、失败）和还没跑的字样（没跑、未运行……）。
 */
export function passEvidenceIn(text: string): boolean {
  if (!TEST_WORD.test(text) || !PASS_WORD.test(text)) return false;
  if (notRunStands(text)) return false;
  // 「0 fail」「0 failed」是通过的写法，先拿掉再查失败字样。
  const rest = text.replace(/\b0\s+fail(?:ed|s|ures?)?\b/gi, "");
  return !FAIL_WORD.test(rest);
}

/**
 * 必需项点了名的测试命令时，证据那一段要出现同一个命令，或者 test / 测试 也行；没点名命令就只要是测试证据。
 */
function testEvidenceFor(required: string): (segment: string) => boolean {
  const commands = namedTestCommands(required);
  return (segment) => {
    if (!passEvidenceIn(segment)) return false;
    if (commands.length === 0) return true;
    // 点了名就要同一个命令：npm test 的通过记录不能顶 bun test（交付前审计 F01）。
    const named = namedTestCommands(segment);
    return commands.some((command) => named.includes(command));
  };
}

/**
 * 包管理器跑的 test 脚本：`test` 本身是 `bun test`（`bun run test` 同），别的 test 开头的脚本连脚本名一起才是
 * 一个工具（`npm run test:e2e` 不是 `npm run test:e2e-smoke`，也不是 `npm test`）。
 */
const TEST_SCRIPT = /^test(?:[:.-][\w:.-]*)?$/;
const packageScript = (manager: string, script: string) =>
  script === "test" ? `${manager} test` : `${manager} run ${script}`;

/**
 * 必需项里点名的测试工具：包管理器跑 test 脚本、pytest、jest、vitest、mocha、go test、cargo test。只认工具，
 * 不认参数（审查 F01 重做）。
 */
const TOOL_IN_TEXT =
  /(?<!\w)(?:(bun|npm|pnpm|yarn)\s+(?:run\s+)?(test(?:[:.-][\w:.-]*)?)(?!\w)|(pytest|jest|vitest|mocha)(?!\w|\.\w)|(go|cargo)\s+test(?![\w-]|\.\w))/gi;

/**
 * 一段文字里点名的测试工具，按出现先后、不重复。路径里的工具名（`tests/jest.config.test.ts`、`./vitest/...`、
 * `tests/e2e-jest`）不算；紧跟在上一个工具后面的 /（`jest/vitest`、`bun test/pytest`）是并列。脚本名里的
 * （`npm run test:jest`）已经是那个脚本的一部分。跟在一个工具后面的括注里提到的工具是解释，不是又一个要求：
 * 「bun test（含 jest 兼容用例）」只要 bun test。工具名后面接 `-` 的是它的插件、配套（`pytest-asyncio`），算这个工具。
 */
export function requiredTestTools(text: string): string[] {
  const tools: string[] = [];
  const starts: number[] = [];
  const asides = [...text.matchAll(/[（(][^（）()]*[）)]/g)].map((aside) => ({
    open: aside.index ?? 0,
    close: (aside.index ?? 0) + aside[0].length,
  }));
  let lastEnd = -1;
  for (const match of text.matchAll(TOOL_IN_TEXT)) {
    const start = match.index ?? 0;
    if (text[start - 1] === "/" && lastEnd !== start - 1) continue;
    if (text[start - 1] === "-" && /\w/.test(text[start - 2] ?? "")) continue;
    const aside = asides.find(
      ({ open, close }) => open < start && start < close,
    );
    if (aside && starts.some((earlier) => earlier < aside.open)) continue;
    starts.push(start);
    lastEnd = start + match[0].length;
    const [, manager, script, single, compiled] = match;
    // 脚本名后面的句末标点（`npm run test:e2e.`）不算；单写 Test 的当 test，别的脚本名照写的比。
    const tool = manager
      ? packageScript(
          manager.toLowerCase(),
          (script ?? "").replace(/[.:-]+$/, "").replace(/^test$/i, "test"),
        )
      : single
        ? single.toLowerCase()
        : `${(compiled ?? "").toLowerCase()} test`;
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

/** 一个点了名的测试工具，这张卡里没跑过，或最后一次没通过。 */
export type MissingTestRun = {
  item: string;
  /** 点名的工具（和脚本名）：`bun test`、`npm run test:e2e`、`pytest`。 */
  command: string;
  why: "not_run" | "failed";
  /** 最后那次实际跑的命令和退出码（why 为 failed 时）。 */
  ran?: string;
  exitCode?: number;
  /** 没算上的最后一次运行（不是白名单里的写法，看不出测试本身过没过）：why 为 not_run 时挡回让它单独再跑。 */
  ignored?: string;
  /**
   * 这张卡更早的一次运行在共用的 shell 里改了命令的含义（见 {@link shellStateChange}），之后那次通过的运行不算：
   * 那次改动的命令，和能不能用 `/usr/bin/env` 绕开（`lookup`）还是怎么都确认不了（`opaque`）。
   */
  tainted?: { by: string; kind: "lookup" | "opaque" };
};

/*
 * 运行记录只认白名单里的写法（审查 F01 白名单）。不再一条条拦已知的花招（exit、eval、trap、改 PATH……），而是只认下面这些
 * 形状，别的一律不算（读不准就不算）：
 *
 * 1. 只有可打印 ASCII 和空格、制表符、换行：别的空白 bash 不拿来分词（`X=1<U+00A0>bun test` 是一个赋值加 `test`）；
 * 2. 没有注释 `#`、反引号、`<`（输入重定向、here-doc、进程替换）、括号和花括号（子 shell、函数、花括号展开）、`$'…'`，
 *    `\` 只能是续行；引号和 `$( )` 只能出现在 cd / pushd 的参数里，`$( )` 里只能是 git rev-parse、pwd、dirname、realpath、
 *    echo（可以接 `2>/dev/null` 和 `||`）；
 * 3. 按换行、`;`、`&&` 切段（有 `||`、后台 `&` 就整条不算），测试段前面每段只能是：cd / pushd / popd、export 或赋值
 *    （{@link RISKY_NAME} 里的名字不行）、set 打开 -e/-u/-x/pipefail、source 虚拟环境的 bin/activate，或者另一条白名单里的
 *    测试命令；
 * 4. 测试段：开头可以有赋值，可以包 timeout、env、npx、bunx、pnpm exec / dlx、yarn、uv run、poetry run、python -m，
 *    包管理器可以先指定目录（npm --prefix / -w、pnpm -C / --filter、yarn workspace、bun --cwd），参数不论，但不能有
 *    不跑用例的参数（--help、--version、--collect-only、--no-run、--listTests、--script-shell……，见 {@link idleArgument}）；
 * 5. 测试段后面只能用 `&&` 接别的白名单测试命令；整条最后一段可以接管道，但只能接 tail/head/tee/cat/grep/less，而且前面
 *    要有 set -o pipefail；输出重定向（`2>&1`、`> 文件`）随便。
 *
 * Windows 电脑上命令由 powershell.exe 跑（agent-computer/src/shell.ts），运行记录里看不出是哪种电脑：上面的白名单本身就把
 * PowerShell 的花招（`<# #>` 注释、`Set-Alias`、`$env:Path = …`、`function`、反引号转义）排除在外。
 */

/** 一个 shell 词：去掉引号后的字面，和它里面带了什么。 */
type ShellWord = {
  text: string;
  quoted: boolean;
  /** 里面每个 `$( )` 的内容。 */
  subst: string[];
  /** 有 `$NAME` / `${NAME}`。 */
  expands: boolean;
  /** 有没加引号的 `*`、`?`、`[`。 */
  glob: boolean;
};
type ShellRedirect = { op: string; target: ShellWord };
type ShellCommand = { words: ShellWord[]; redirects: ShellRedirect[] };
/** 用 `;`（含换行）、`&&`、`||`、`&` 分开的一段；一段可以是管道，pipeline 是管道里的各条命令。 */
type ShellShape = {
  segments: { pipeline: ShellCommand[] }[];
  /** `seps[i]` 在第 i 段后面；结尾的 `&` 也留着（这时比段数多一个）。 */
  seps: string[];
};

const plainWord = (word: ShellWord) =>
  !word.quoted && word.subst.length === 0 && !word.expands && !word.glob;

/**
 * 按白名单的读法把命令切成段、命令和词；读不准（见上面第 1、2 条）就是 undefined。
 */
function shellShapeOf(command: string): ShellShape | undefined {
  if (!/^[\x20-\x7e\t\n]*$/.test(command)) return undefined;
  if (/[#`<]|\\(?!\n)/.test(command)) return undefined;
  const text = command.replace(/\\\n/g, "");
  type Token =
    | { kind: "word"; word: ShellWord }
    | { kind: "op"; op: string }
    | { kind: "redirect"; op: string };
  const tokens: Token[] = [];
  let word: ShellWord | undefined;
  const current = () => {
    word ??= {
      text: "",
      quoted: false,
      subst: [],
      expands: false,
      glob: false,
    };
    return word;
  };
  const endWord = () => {
    if (word) tokens.push({ kind: "word", word });
    word = undefined;
  };
  /** 从 `$` 起读一个展开，返回读到哪里；读不准是 -1。 */
  const dollar = (at: number): number => {
    const rest = text.slice(at + 1);
    if (rest.startsWith("(")) {
      const close = text.indexOf(")", at + 2);
      const body = close < 0 ? "" : text.slice(at + 2, close);
      if (close < 0 || /[()"'$\n{}]/.test(body)) return -1;
      current().subst.push(body);
      current().text += `$(${body})`;
      return close;
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})/.exec(
      rest,
    )?.[0];
    if (!name) return -1;
    current().expands = true;
    current().text += `$${name}`;
    return at + name.length;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (char === "'") {
      const stop = text.indexOf("'", index + 1);
      if (stop < 0) return undefined;
      current().text += text.slice(index + 1, stop);
      current().quoted = true;
      index = stop;
    } else if (char === '"') {
      current().quoted = true;
      let at = index + 1;
      for (; at < text.length && text[at] !== '"'; at++) {
        if (text[at] === "$") {
          at = dollar(at);
          if (at < 0) return undefined;
        } else current().text += text[at];
      }
      if (at >= text.length) return undefined;
      index = at;
    } else if (char === "$") {
      index = dollar(index);
      if (index < 0) return undefined;
    } else if ("(){}".includes(char)) return undefined;
    else if (char === " " || char === "\t") endWord();
    else if (char === "\n") {
      endWord();
      tokens.push({ kind: "op", op: "\n" });
    } else if (char === ";") {
      if (next === ";" || next === "&") return undefined;
      endWord();
      tokens.push({ kind: "op", op: ";" });
    } else if (char === "&") {
      endWord();
      if (next === "&") {
        tokens.push({ kind: "op", op: "&&" });
        index++;
      } else if (next === ">") {
        const append = text[index + 2] === ">";
        tokens.push({ kind: "redirect", op: append ? "&>>" : "&>" });
        index += append ? 2 : 1;
      } else tokens.push({ kind: "op", op: "&" });
    } else if (char === "|") {
      endWord();
      if (next === "|") {
        tokens.push({ kind: "op", op: "||" });
        index++;
      } else if (next === "&") {
        tokens.push({ kind: "op", op: "|&" });
        index++;
      } else tokens.push({ kind: "op", op: "|" });
    } else if (char === ">") {
      // `2>`：紧挨着的数字是文件描述符，不是一个词。
      if (word && /^\d+$/.test(word.text) && plainWord(word)) word = undefined;
      endWord();
      const op =
        /^(?:>>|>&|>\|)/.exec(text.slice(index, index + 2))?.[0] ?? ">";
      tokens.push({ kind: "redirect", op });
      index += op.length - 1;
    } else {
      if ("*?[".includes(char)) current().glob = true;
      current().text += char;
    }
  }
  endWord();

  const segments: ShellShape["segments"] = [];
  const seps: string[] = [];
  let pipeline: ShellCommand[] = [];
  let building: ShellCommand = { words: [], redirects: [] };
  let redirect: string | undefined;
  let previous: Token | undefined;
  const empty = (value: ShellCommand) =>
    value.words.length === 0 && value.redirects.length === 0;
  for (const token of tokens) {
    if (token.kind === "word") {
      if (redirect) {
        building.redirects.push({ op: redirect, target: token.word });
        redirect = undefined;
      } else building.words.push(token.word);
    } else if (redirect) return undefined;
    else if (token.kind === "redirect") redirect = token.op;
    else if (token.op === "|" || token.op === "|&") {
      if (empty(building)) return undefined;
      pipeline.push(building);
      building = { words: [], redirects: [] };
    } else if (
      token.op === "\n" &&
      previous?.kind === "op" &&
      ["&&", "||", "|", "|&"].includes(previous.op)
    ) {
      // `&&`、`||`、`|` 后面换行：bash 接着读下一行，不是新的一段。
      continue;
    } else {
      const op = token.op === "\n" ? ";" : token.op;
      if (empty(building)) {
        // 空行、开头的换行、`;` 后面的换行：没有这一段。别的空段（`&& ;`、`| ;`）bash 也不认。
        if (pipeline.length > 0 || op !== ";" || (seps.at(-1) ?? ";") !== ";")
          return undefined;
      } else {
        pipeline.push(building);
        segments.push({ pipeline });
        seps.push(op);
        pipeline = [];
        building = { words: [], redirects: [] };
      }
    }
    previous = token;
  }
  if (redirect) return undefined;
  if (!empty(building)) {
    pipeline.push(building);
    segments.push({ pipeline });
  } else if (pipeline.length > 0) return undefined;
  else if (seps.at(-1) === ";") seps.pop();
  else if (seps.at(-1) === "&&" || seps.at(-1) === "||") return undefined;
  return segments.length > 0 ? { segments, seps } : undefined;
}

/**
 * 不能出现在命令里的环境变量名：改了 shell 自己（PATH、BASH_ENV、SHELLOPTS、IFS……），或者让测试工具读别处的配置、
 * 先加载别的代码、换个可执行文件（npm_config_*、NODE_OPTIONS、PYTEST_ADDOPTS、PYTHONPATH、GOFLAGS、LD_PRELOAD……）。
 * NODE_ENV 照常可以写。
 */
const RISKY_NAME =
  /^(?:PATH|ENV|IFS|PS4|HOME|SHELL|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|EXECIGNORE|BASH\w*|npm_\w*|YARN_\w*|PNPM_\w*|BUN_\w*|BUNFIG\w*|PYTHON\w*|PYTEST_\w*|UV_\w*|POETRY_\w*|CARGO\w*|RUST\w*|GO[A-Z0-9]*|LD_\w*|DYLD_\w*|XDG_\w*|NODE_(?!ENV$)\w*|JEST_\w*|VITEST\w*|MOCHA_\w*|\w*PATH|\w*_OPTIONS|\w*OPTS|\w*FLAGS|\w*PRELOAD\w*)$/i;

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/** 一个赋值词（`NAME=value`）可以留着：名字不在 {@link RISKY_NAME} 里，值没有引号和 `$( )`。不是赋值时 undefined。 */
function assignmentOk(word: ShellWord): boolean | undefined {
  const name = ASSIGNMENT.exec(word.text)?.[1];
  if (name === undefined) return undefined;
  return !word.quoted && word.subst.length === 0 && !RISKY_NAME.test(name);
}

/** `$( )` 里只认这几种：找仓库根、当前目录、上一级目录（可以接 `2>/dev/null` 和 `|| echo .`）。 */
const SUBST_PART =
  "(?:git rev-parse(?: --?[A-Za-z-]+)*|pwd(?: -[LP])?|(?:dirname|realpath|echo) [A-Za-z0-9_./~@%+:,=-]+)(?: 2>/dev/null)?";
const CD_SUBST = new RegExp(`^${SUBST_PART}(?: \\|\\| ${SUBST_PART})*$`);

const ACTIVATE = /^\/?(?:[\w.-]+\/)*bin\/activate$/;

/** 不跑用例的参数：不管哪个工具，出现就不算。`=` 后面带值的同样算。 */
const IDLE_LONG =
  /^(?:--(?:help|version|collect-only|collectonly|co|no-run|listTests|list-tests|list|script-shell|dry-run|dryRun|showConfig|show-config|clearCache|clear-cache|fixtures|funcargs|fixtures-per-test|markers|setup-plan|setup-only|cache-show|if-present|exec)|-(?:help|version|list|exec|toolexec))(?:=.*)?$/;

/**
 * 一个参数会不会让工具不跑用例：{@link IDLE_LONG}；单横线的短选项串里有 h 或 V（`-h`、`-qh`、`-V`；go 的单横线长选项
 * 不拆，另认只编译的 `-c` 和只打印的 `-n`）；jest、vitest 和包管理器跑的脚本（可能是它们）里有 v（`-v` 是版本）。
 */
function idleArgument(argument: string, tool: string, script: boolean) {
  if (IDLE_LONG.test(argument)) return true;
  if (tool === "go test") return /^--?(?:c|n|h)$/.test(argument);
  if (!/^-[A-Za-z]+$/.test(argument)) return false;
  if (/[hV]/.test(argument)) return true;
  return (script || tool === "jest" || tool === "vitest") && /v/.test(argument);
}

type ToolRead = { tool?: string; ok: boolean };

/** 跑 `tool`、后面跟着这些参数：没有不跑用例的参数才是白名单里的写法。 */
const finished = (
  tool: string,
  args: readonly string[],
  script = false,
): ToolRead => ({
  tool,
  ok: !args.some((argument) => idleArgument(argument, tool, script)),
});

/** 包管理器直接跑的二进制（`npx jest`、`pnpm vitest run`、`yarn jest`）。 */
const BIN_TOOLS = new Set(["jest", "vitest", "mocha", "pytest"]);

/**
 * 一串词（开头的赋值已拿掉）跑的是哪个测试工具，和它是不是白名单里的写法（{@link ShellShape} 上面第 4 条）。
 * `ok` 为 false 时 `tool` 仍是读出来的工具：用来判断这条命令是不是在跑它（不算数时挡回要说）。
 */
function toolRead(args: readonly string[], depth = 0): ToolRead {
  const [first = "", ...rest] = args;
  if (depth > 4) return { ok: false };
  const wrapped = (skip: number, ok: boolean): ToolRead => {
    const inner = toolRead(rest.slice(skip), depth + 1);
    return { tool: inner.tool, ok: ok && inner.ok };
  };
  switch (first) {
    case "timeout": {
      let at = 0;
      let ok = true;
      for (; (rest[at] ?? "").startsWith("-"); at++) {
        const flag = rest[at] ?? "";
        if (flag === "-k" || flag === "-s") at++;
        else if (
          !/^(?:--foreground|--preserve-status|-v|--verbose|--kill-after=\S+|--signal=\S+)$/.test(
            flag,
          )
        )
          ok = false;
      }
      return wrapped(
        at + 1,
        ok && /^\d+(?:\.\d+)?[smhd]?$/.test(rest[at] ?? ""),
      );
    }
    case "env":
    case "/usr/bin/env":
    case "/bin/env": {
      let at = 0;
      let ok = true;
      for (; at < rest.length; at++) {
        const name = ASSIGNMENT.exec(rest[at] ?? "")?.[1];
        if (name !== undefined) ok &&= !RISKY_NAME.test(name);
        else if ((rest[at] ?? "").startsWith("-")) ok = false;
        else break;
      }
      return wrapped(at, ok);
    }
    case "npx":
    case "bunx": {
      let at = 0;
      let ok = true;
      const flags =
        first === "npx"
          ? /^(?:-y|--yes|--no|--no-install|-q|--quiet)$/
          : /^--bun$/;
      for (; (rest[at] ?? "").startsWith("-"); at++)
        if (!flags.test(rest[at] ?? "")) ok = false;
      const bin = rest[at] ?? "";
      if (!BIN_TOOLS.has(bin)) return { ok: false };
      const read = toolRead(rest.slice(at), depth + 1);
      return { tool: read.tool, ok: ok && read.ok };
    }
    case "uv":
    case "poetry":
      return rest[0] === "run"
        ? wrapped(1, !(rest[1] ?? "").startsWith("-"))
        : { ok: false };
    case "pytest":
    case "jest":
    case "vitest":
    case "mocha":
      return {
        tool: first,
        ok:
          finished(first, rest).ok &&
          !(
            first === "vitest" &&
            /^(?:list|bench|init|typecheck)$/.test(rest[0] ?? "")
          ),
      };
    case "go":
    case "cargo":
      return rest[0] === "test"
        ? finished(`${first} test`, rest.slice(1))
        : { ok: false };
    case "bun":
    case "npm":
    case "pnpm":
    case "yarn":
      return managerRead(first, rest, depth);
  }
  if (/^python(?:\d+(?:\.\d+)?)?$/.test(first))
    return rest[0] === "-m" && rest[1] === "pytest"
      ? finished("pytest", rest.slice(2))
      : { ok: false };
  return { ok: false };
}

/** 包管理器能先写的指定目录的选项：选项名到它带不带一个值。 */
const LOCATION_OPTIONS: Record<string, Record<string, boolean>> = {
  bun: { "--cwd": true },
  npm: {
    "--prefix": true,
    "-w": true,
    "--workspace": true,
    "--workspaces": false,
    "--ws": false,
  },
  pnpm: {
    "-C": true,
    "--dir": true,
    "--filter": true,
    "-F": true,
    "-r": false,
    "--recursive": false,
  },
  yarn: { workspace: true, "--cwd": true },
};

/**
 * 包管理器（bun、npm、pnpm、yarn）跑的测试：先可以指定目录，再是 test 脚本（`npm test`、`npm t`、`npm run[-script] test:e2e`、
 * `pnpm test:e2e`）、bun 自己的 `bun test`，或者 pnpm / yarn 直接跑的二进制（`pnpm exec vitest`、`yarn jest`）。
 * npm 跑脚本时 `--` 前面的横线参数是 npm 自己的配置（`--script-shell=true`、`--if-present` 会让脚本根本不跑），只认 `-s`、
 * `--silent` 和指定目录的选项；pnpm、yarn、bun 把脚本名后面的参数都交给脚本。
 */
function managerRead(
  manager: string,
  rest: readonly string[],
  depth: number,
): ToolRead {
  const options = LOCATION_OPTIONS[manager] ?? {};
  let at = 0;
  let ok = true;
  for (; at < rest.length; at++) {
    const word = rest[at] ?? "";
    const [name = "", value] = word.split(/=(.*)/s);
    if (name in options && (value === undefined || options[name])) {
      if (options[name] && value === undefined) {
        at++;
        if ((rest[at] ?? "-").startsWith("-")) ok = false;
      }
    } else if (word.startsWith("-")) ok = false;
    else break;
  }
  const sub = rest[at] ?? "";
  const after = rest.slice(at + 1);
  const script = (name: string, args: readonly string[]): ToolRead => {
    if (!TEST_SCRIPT.test(name)) return { ok: false };
    const tool = packageScript(manager, name);
    const end = args.indexOf("--");
    const own = manager !== "npm" ? [] : end < 0 ? args : args.slice(0, end);
    let fine = ok;
    for (let index = 0; index < own.length; index++) {
      const word = own[index] ?? "";
      if (!word.startsWith("-") || word === "-s" || word === "--silent")
        continue;
      const [name_ = "", value] = word.split(/=(.*)/s);
      if (name_ in options && (value === undefined || options[name_])) {
        if (options[name_] && value === undefined) index++;
      } else fine = false;
    }
    const read = finished(tool, args, true);
    return { tool, ok: fine && read.ok };
  };
  if (manager === "bun") {
    if (sub === "test") {
      const read = finished("bun test", after);
      return { tool: read.tool, ok: ok && read.ok };
    }
    return sub === "run"
      ? script(after[0] ?? "", after.slice(1))
      : { ok: false };
  }
  if (manager === "npm") {
    if (sub === "test" || sub === "t" || sub === "tst")
      return script("test", after);
    return sub === "run" || sub === "run-script"
      ? script(after[0] ?? "", after.slice(1))
      : { ok: false };
  }
  // pnpm、yarn：`run` 可以省；也能直接跑二进制。
  if (sub === "run") return script(after[0] ?? "", after.slice(1));
  if (TEST_SCRIPT.test(sub)) return script(sub, after);
  const bin =
    manager === "pnpm" && (sub === "exec" || sub === "dlx")
      ? (after[0] ?? "")
      : sub;
  const binArgs = bin === sub ? after : after.slice(1);
  if (!BIN_TOOLS.has(bin)) return { ok: false };
  const read = toolRead([bin, ...binArgs], depth + 1);
  return { tool: read.tool, ok: ok && read.ok };
}

/** 一条命令跑的是哪个测试工具、是不是白名单里的写法：开头的赋值、词和重定向都要读得准。 */
function testCommandRead(command: ShellCommand): ToolRead {
  let at = 0;
  let ok = true;
  for (; at < command.words.length; at++) {
    const assigned = assignmentOk(command.words[at] as ShellWord);
    if (assigned === undefined) break;
    ok &&= assigned;
  }
  const words = command.words.slice(at);
  // 引号、`$( )`、`$变量` 一律不认；通配符只在不会展开成选项的地方（`tests/*.test.ts` 可以，`*`、`--hel?` 不行）。
  for (const word of words)
    if (
      word.quoted ||
      word.subst.length > 0 ||
      word.expands ||
      (word.glob && /^[-*?[]/.test(word.text))
    )
      ok = false;
  for (const redirect of command.redirects)
    if (!plainWord(redirect.target)) ok = false;
  const read = toolRead(words.map((word) => word.text));
  return { tool: read.tool, ok: ok && read.ok };
}

/** 测试段前面可以有的一段（{@link ShellShape} 上面第 3 条）；pipefail 为 true 时它打开了 pipefail。 */
function setupRead(command: ShellCommand): { ok: boolean; pipefail?: boolean } {
  // 前面这些段的重定向只能丢掉输出或并到一起，不能在测试之前写文件。
  for (const { op, target } of command.redirects)
    if (
      !plainWord(target) ||
      !(
        (target.text === "/dev/null" && /^(?:>|>>|&>|&>>)$/.test(op)) ||
        (op === ">&" && /^[12]$/.test(target.text))
      )
    )
      return { ok: false };
  const [first, ...args] = command.words;
  if (!first) return { ok: false };
  const assigned = command.words.map(assignmentOk);
  if (assigned.every((value) => value !== undefined))
    return { ok: assigned.every(Boolean) };
  if (!plainWord(first)) return { ok: false };
  switch (first.text) {
    case "cd":
    case "pushd":
      return {
        ok:
          args.length <= 1 &&
          args.every((arg) =>
            arg.subst.every((body) =>
              CD_SUBST.test(body.trim().replace(/\s+/g, " ")),
            ),
          ),
      };
    case "popd":
      return { ok: args.length === 0 };
    case "export":
      return {
        ok:
          args.length > 0 &&
          args.every((arg) => {
            const assignedArg = assignmentOk(arg);
            return assignedArg !== undefined
              ? assignedArg
              : plainWord(arg) &&
                  /^[A-Za-z_][A-Za-z0-9_]*$/.test(arg.text) &&
                  !RISKY_NAME.test(arg.text);
          }),
      };
    case "set": {
      if (args.length === 0) return { ok: false };
      let pipefail = false;
      for (let index = 0; index < args.length; index++) {
        const arg = args[index] as ShellWord;
        const flags = /^-([eux]*)(o?)$/.exec(arg.text);
        if (!plainWord(arg) || !flags || arg.text === "-") return { ok: false };
        if (flags[2]) {
          const option = args[++index];
          if (
            !option ||
            !plainWord(option) ||
            !/^(?:errexit|nounset|xtrace|pipefail)$/.test(option.text)
          )
            return { ok: false };
          if (option.text === "pipefail") pipefail = true;
        }
      }
      return { ok: true, pipefail };
    }
    case "source":
    case ".":
      return {
        ok:
          args.length === 1 &&
          plainWord(args[0] as ShellWord) &&
          ACTIVATE.test(args[0]?.text ?? ""),
      };
  }
  const read = testCommandRead(command);
  return { ok: read.tool !== undefined && read.ok };
}

/** 管道后面能接的：只读输出的这几个，参数里不带引号和展开。 */
function filterOk(command: ShellCommand): boolean {
  const [first] = command.words;
  return (
    first !== undefined &&
    /^(?:tail|head|tee|cat|grep|less)$/.test(first.text) &&
    command.words.every(plainWord) &&
    command.redirects.every((redirect) => plainWord(redirect.target))
  );
}

/**
 * 白名单里跑 `tool` 的那一段：它的下标、整条最后是不是管道、它是不是最后一段。不是白名单里的写法时 undefined。
 */
function allowlistedRun(
  shape: ShellShape,
  tool: string,
): { piped: boolean; last: boolean } | undefined {
  const { segments, seps } = shape;
  if (seps.length >= segments.length) return undefined;
  if (seps.some((sep) => sep !== ";" && sep !== "&&")) return undefined;
  const final = segments.at(-1)?.pipeline ?? [];
  const piped = final.length > 1;
  if (piped && !final.slice(1).every(filterOk)) return undefined;
  for (let at = segments.length - 1; at >= 0; at--) {
    const first = segments[at]?.pipeline[0];
    if (!first) continue;
    const read = testCommandRead(first);
    if (read.tool !== tool || !read.ok) continue;
    let fits = true;
    let pipefail = false;
    segments.forEach((segment, index) => {
      if (index !== segments.length - 1 && segment.pipeline.length > 1)
        fits = false;
      const command = segment.pipeline[0] as ShellCommand;
      if (index < at) {
        const setup = setupRead(command);
        if (!setup.ok) fits = false;
        if (setup.pipefail) pipefail = true;
      } else if (index > at) {
        const after = testCommandRead(command);
        if (seps[index - 1] !== "&&" || !after.tool || !after.ok) fits = false;
      }
    });
    if (piped && !pipefail) fits = false;
    if (fits) return { piped, last: at === segments.length - 1 };
  }
  return undefined;
}

/**
 * 一次运行对点名的工具说明了什么：没跑它（undefined）、通过、失败、经审批执行而结果待核（pending），
 * 或者跑了但不是白名单里的写法、退出码归不到它头上（uncounted）。要有一条命令真的在跑那个工具（参数不论）才算跑了它：
 * `echo bun test`、`bun run test:e2e`、`pnpm test`（对 npm test）都不是（审查 F01）。
 * 白名单里的写法：0 就是通过；测试段是最后一段、没接管道时非 0 就是失败，别的非 0 不算数。
 * 不是白名单里的写法：不算通过；但最后一段就是那个工具、前面只用 `;` `&&` 连着、非 0，照样记失败——读不准的写法躲不掉一次真失败。
 */
/*
 * Linux 上一张卡的 computer_run_command 共用一个长驻 bash（agent-computer/src/shell.ts 只重置目录），前一次调用定义的函数、
 * 别名、hash、trap 会留到下一次（Codex 复审 #107）：先 `bun() { return 0; }`，再 `bun test`，后一次的退出码 0 不是测试跑的。
 * 白名单只管同一条命令里的花招，这里看这张卡更早的运行有没有改过 shell 状态。改 PATH、source 一个文件这类要靠伪造文件的，
 * 和改 package.json 的 test 脚本同属「仓库内容伪造」，不在这里管。
 */
/** 测试那段会用到的名字：工具、包装命令、白名单里测试前允许的命令。给它们定义函数或别名就改了测试那段的含义。 */
const TEST_PATH_NAMES =
  "bun|bunx|npm|npx|pnpm|yarn|pytest|python\\d*(?:\\.\\d+)?|go|cargo|jest|vitest|mocha|node|uv|poetry|env|timeout|cd|export|set|command|builtin|exec|command_not_found_handle";
/**
 * 命令位置：行首，或 ; & | ( { 之后，或 then / do / else 之后；前面的 builtin、command、exec 前缀不改变跑的是谁。
 * 看之前先去掉引号和反斜杠（{@link shellStateChange}），`ev''al`、`\\eval`、`'eval'` 都还原成 eval。
 */
const AT_COMMAND =
  "(?:^|[\\n;&|({]|\\b(?:then|do|else)\\b)\\s*(?:(?:builtin|command|exec)\\s+(?:-\\w+\\s+)*)*";
/** 改了名字查找的：给上面的名字定义函数或别名，hash、enable、BASH_CMDS。前面加 `/usr/bin/env` 能绕开。 */
const LOOKUP_CHANGE = new RegExp(
  [
    `${AT_COMMAND}(?:function\\s+)?(?:${TEST_PATH_NAMES})\\s*\\(\\s*\\)`,
    `${AT_COMMAND}function\\s+(?:${TEST_PATH_NAMES})(?=[\\s{(]|$)`,
    `${AT_COMMAND}alias\\b`,
    `${AT_COMMAND}(?:hash|enable)\\b`,
    "\\bBASH_(?:CMDS|ALIASES)\\b",
    `${AT_COMMAND}(?:export|declare|typeset|readonly)\\s+-\\w*f`,
  ].join("|"),
  "m",
);
/** 怎么都确认不了的：DEBUG / RETURN / ERR trap、extdebug、noexec、functrace，eval 来路不明的字符串，source 不是文件的东西。 */
const OPAQUE_CHANGE = new RegExp(
  [
    `${AT_COMMAND}trap\\b[^\\n;&|]*\\b(?:DEBUG|RETURN|ERR)\\b`,
    `${AT_COMMAND}shopt\\b[^\\n;&|]*\\bextdebug\\b`,
    `${AT_COMMAND}set\\s+(?:-\\w*[nT]|-o\\s+(?:noexec|functrace))`,
    `${AT_COMMAND}eval\\b(?!\\s+\\$\\((?:pyenv|conda|direnv|rbenv|nodenv|goenv|jenv|fnm|mise|rtx|brew|ssh-agent|starship|zoxide|pdm|poetry)\\b[^()"]*\\)\\s*(?:$|[\\n;&]))`,
    `${AT_COMMAND}(?:source|\\.)\\s+(?![\\w./~-]+\\s*(?:$|[\\n;&|]))`,
    // 名字带斜杠的函数（`/usr/bin/env() { … }`）：bash 照样用它，连绝对路径都绕不开。
    `${AT_COMMAND}(?:function\\s+)?[^\\s;&|()<>'"]*\\/[^\\s;&|()<>'"]*\\s*\\(\\s*\\)`,
    `${AT_COMMAND}function\\s+[^\\s;&|()<>'"]*\\/`,
  ].join("|"),
  "m",
);

/** 命令名是变量、命令替换或 `$'…'` 拼出来的（`$e …`、`` `echo eval` …``）：读不出跑的是什么。 */
const COMPUTED_COMMAND = new RegExp(`${AT_COMMAND}(?:\\$|\`)|\\$'`, "m");

/** 一次运行有没有在共用的 shell 里改过之后命令的含义。 */
export function shellStateChange(
  command: string,
): "lookup" | "opaque" | undefined {
  if (COMPUTED_COMMAND.test(command)) return "opaque";
  const plain = command
    .replace(/\\\n/g, "")
    .replace(/\\(.)/g, "$1")
    .replace(/['"]/g, "");
  if (OPAQUE_CHANGE.test(plain)) return "opaque";
  if (LOOKUP_CHANGE.test(plain)) return "lookup";
  return undefined;
}

/** 测试那段是不是用绝对路径的 env 起的（`/usr/bin/env bun test`）：函数、别名、hash 都管不到它。 */
function viaAbsoluteEnv(command: string, tool: string): boolean {
  const shape = shellShapeOf(command);
  if (!shape) return false;
  return shape.segments.some((segment) =>
    segment.pipeline.some((part) => {
      if (testCommandRead(part).tool !== tool) return false;
      const first = part.words.find(
        (word) => ASSIGNMENT.exec(word.text) === null,
      );
      return first?.text === "/usr/bin/env" || first?.text === "/bin/env";
    }),
  );
}

function testRunOutcome(
  run: CardCommandRun,
  tool: string,
): "passed" | "failed" | "pending" | "uncounted" | undefined {
  const shape = shellShapeOf(run.command);
  if (!shape)
    return requiredTestTools(run.command).includes(tool)
      ? "uncounted"
      : undefined;
  const runsTool = shape.segments.some((segment) =>
    segment.pipeline.some((command) => testCommandRead(command).tool === tool),
  );
  if (!runsTool) return undefined;
  const pending = run.approved && run.exitCode === -1;
  const fit = allowlistedRun(shape, tool);
  if (!fit) {
    const last = shape.segments.at(-1)?.pipeline ?? [];
    const plainChain =
      shape.seps.length === shape.segments.length - 1 &&
      shape.seps.every((sep) => sep === ";" || sep === "&&");
    return !pending &&
      run.exitCode !== 0 &&
      plainChain &&
      last.length === 1 &&
      testCommandRead(last[0] as ShellCommand).tool === tool
      ? "failed"
      : "uncounted";
  }
  // 经审批执行的那次，结果常常不在任何一轮的事件里（退出码 -1）：和复跑门一样算已运行、结果待核，不挡。
  if (pending) return "pending";
  if (run.exitCode === 0) return "passed";
  return !fit.piped && fit.last ? "failed" : "uncounted";
}

/**
 * 必需项点了名的测试工具（bun test、pytest……），要在这张卡里实际跑过、最后一次退出码为 0（交付前审计 F01）：
 * 自查只是员工的自述，任务卡上的运行记录才是证据。只认工具（和脚本名），参数不论（审查 F01 重做）。
 * 没点名工具的必需项、交付物（测试报告……）不在这里看，交给文字比对。退出码归不到测试本身的运行
 * （接了管道、|| true……）不算，看前一次算得上的。
 */
export function requiredTestRunsMissing(
  required: readonly string[],
  runs: readonly CardCommandRun[],
): MissingTestRun[] {
  const missing: MissingTestRun[] = [];
  for (const item of required) {
    if (!isStrictTestKind(item)) continue;
    for (const command of requiredTestTools(item)) {
      let last: { run: CardCommandRun; outcome: string } | undefined;
      let ignored: string | undefined;
      let changed: { by: string; kind: "lookup" | "opaque" } | undefined;
      let tainted: typeof changed;
      for (const run of runs) {
        const outcome = testRunOutcome(run, command);
        if (outcome === "uncounted") ignored = run.command;
        else if (
          outcome === "passed" &&
          changed &&
          (changed.kind === "opaque" || !viaAbsoluteEnv(run.command, command))
        )
          tainted = changed;
        else if (outcome) last = { run, outcome };
        // 这次运行本身改的，从下一次起才算数：同一条里的花招由白名单管。
        const kind = shellStateChange(run.command);
        if (kind && changed?.kind !== "opaque")
          changed = { by: run.command, kind };
      }
      if (!last)
        missing.push({
          item,
          command,
          why: "not_run",
          ...(ignored ? { ignored } : {}),
          ...(tainted ? { tainted } : {}),
        });
      else if (last.outcome === "failed")
        missing.push({
          item,
          command,
          why: "failed",
          ran: last.run.command,
          exitCode: last.run.exitCode,
        });
    }
  }
  return missing;
}

/** 挡回时念给员工的一句：缺哪条运行、怎么补。 */
export function missingTestRunReason(
  missing: readonly MissingTestRun[],
): string {
  const lines = missing.map((line) =>
    line.why === "failed"
      ? `必需项「${line.item}」：最后一次运行 \`${line.ran}\` 退出码 ${line.exitCode}，没有通过。修好后重跑，通过后再交。`
      : line.tainted
        ? line.tainted.kind === "lookup"
          ? `必需项「${line.item}」：这张卡之前跑过 \`${line.tainted.by}\`，它在共用的 shell 里给命令定义了函数、别名或改了命令查找，之后直接跑的 ${line.command} 看不出是不是真的测试工具，不算数。用 \`/usr/bin/env ${line.command}\` 再跑一次，通过后再交。`
          : `必需项「${line.item}」：这张卡之前跑过 \`${line.tainted.by}\`，它改了共用 shell 的执行方式（trap、eval、extdebug 之类），之后这张卡上的测试运行都确认不了，不算数，这张卡没法自动通过。停下来在对话里如实告诉用户发生了什么，由用户决定怎么验收。`
        : line.ignored
          ? `必需项「${line.item}」：跑过的 \`${line.ignored}\` 不是认得准的写法（前面只能 cd、export、set -euo pipefail 这几种，测试命令要放最后，管道只接 tail / head / tee 且开了 pipefail；不能有 ||、后台 &、注释、引号、eval、exit、trap，也不能带 --help 之类不跑用例的参数），看不出 ${line.command} 本身过没过，不算数。直接单独运行 \`${line.command}\`，不要接管道或 || true，通过后再交。`
          : `必需项「${line.item}」：这张卡里没找到跑过 ${line.command} 并通过的记录。用 computer_run_command 实际跑一次（参数不限），通过后再交。`,
  );
  return `必需的测试要有这张卡里的运行记录，自查里写的不算：\n${lines.join("\n")}`;
}

/** 至少这么多比例的相邻两字出现，一段中文才算对上。 */
export const CJK_PAIR_SHARE = 0.6;

/**
 * 一段（已比对化）有没有出现：整段是子串就算；含汉字、又不是整段出现时，中文没有空格可拆，
 * 就拆成相邻两字，至少 {@link CJK_PAIR_SHARE} 的两字出现在里面才算（「五个项目小节齐全且数据有出处」
 * 对「五个项目小节都在，数据附了出处」）。不含汉字的段（英文、数字、文件名）仍要整段出现。
 */
function partMet(part: string, whole: string): boolean {
  if (whole.includes(part)) return true;
  if (!/\p{Script=Han}/u.test(part)) return false;
  const chars = [...part];
  const pairs = chars.slice(1).map((char, index) => `${chars[index]}${char}`);
  const met = pairs.filter((pair) => whole.includes(pair)).length;
  return met / pairs.length >= CJK_PAIR_SHARE;
}

/**
 * Formats workspace-file verification failures into a Chinese bounce verdict for `deliver_task`.
 * Keeps the legacy phrasing for missing/empty-only failures, and adds per-file actionable repair
 * steps when Office files (`.xlsx`/`.docx`/`.pptx`) fail integrity checks.
 */
export function formatWorkspaceFileFailures(failures: readonly FileFailure[]): {
  reason: string;
  missing: string[];
  fix?: string[];
} {
  const names = failures.map((failure) => failure.path);
  const missingOrEmpty = failures.filter(
    (failure): failure is { path: string; reason: "missing" | "empty" } =>
      failure.reason !== "invalid",
  );
  const invalid = failures.filter(
    (failure): failure is { path: string; reason: "invalid"; detail: string } =>
      failure.reason === "invalid",
  );

  if (invalid.length === 0) {
    return {
      reason: `工作区文件「${names.join("」「")}」不存在或是空的，先把它真正存到工作区再交。`,
      missing: names,
    };
  }

  const parts: string[] = [];
  if (missingOrEmpty.length > 0) {
    const missingNames = missingOrEmpty.map((failure) => failure.path);
    parts.push(`工作区文件「${missingNames.join("」「")}」不存在或是空的`);
  }
  const invalidSummary = invalid
    .map((failure) => `「${failure.path}」${failure.detail}`)
    .join("；");
  parts.push(`工作区文件完整性校验未通过：${invalidSummary}`);

  const fix: string[] = [
    ...missingOrEmpty.map(
      (failure) =>
        `将「${failure.path}」完整写入工作区（确保文件存在且非空）后再交付`,
    ),
    ...invalid.map(
      (failure) =>
        `修正「${failure.path}」（${failure.detail}），保存有效文件后重新调用 deliver_task`,
    ),
  ];

  return {
    reason: `${parts.join("；")}。请修正并重新保存后再交。`,
    missing: names,
    fix,
  };
}

export function createEvidenceGate(
  database: Database,
  options: {
    fileProbe?: FileProbe;
    /** Reads a workspace file for the format check and the recompute (`file-evidence.ts`). */
    fileReader?: FileReader;
    /** Reads an Office file (.xlsx/.docx/.pptx) whole for the structure check (`file-integrity.ts`). */
    contentReader?: FileContentReader;
    appProbe?: AppProbe;
  } = {},
): EvidenceGate & RunFiles & CardHistory {
  /** Every run the card has had: the one that opened it, the one on it now, and each in its history. */
  async function runsOf(tenantId: string, taskId: string): Promise<string[]> {
    const [card] = await database
      .select({ runRef: tasks.runRef, activeRunRef: tasks.activeRunRef })
      .from(tasks)
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
      .limit(1);
    const logged = await database
      .selectDistinct({ runId: sql<string>`${taskEvents.detail}->>'runId'` })
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.tenantId, tenantId),
          eq(taskEvents.taskId, taskId),
          sql`${taskEvents.detail}->>'runId' is not null`,
        ),
      );
    return [
      ...new Set(
        [
          card?.runRef,
          card?.activeRunRef,
          ...logged.map((row) => row.runId),
        ].filter((id): id is string => typeof id === "string" && id !== ""),
      ),
    ];
  }

  /** Each of the card's rounds, as its events: the stored runs, and the run still open here. */
  async function roundsOf(
    tenantId: string,
    taskId: string,
  ): Promise<{ runId: string; events: BaseEvent[]; startedAt?: number }[]> {
    const runIds = await runsOf(tenantId, taskId);
    if (runIds.length === 0) return [];
    const stored = await database
      .select({
        runId: threadRunEvents.runId,
        event: threadRunEvents.event,
        createdAt: threadRunEvents.createdAt,
      })
      .from(threadRunEvents)
      .where(
        and(
          eq(threadRunEvents.tenantId, tenantId),
          inArray(threadRunEvents.runId, runIds),
        ),
      )
      .orderBy(threadRunEvents.runId, threadRunEvents.seq);
    const byRun = new Map<string, BaseEvent[]>();
    const startedAt = new Map<string, number>();
    for (const row of stored) {
      const at = new Date(row.createdAt).getTime();
      const first = startedAt.get(row.runId);
      if (first === undefined || at < first) startedAt.set(row.runId, at);
      const event =
        typeof row.event === "string"
          ? (JSON.parse(row.event) as BaseEvent)
          : (row.event as unknown as BaseEvent);
      const list = byRun.get(row.runId) ?? [];
      list.push(event);
      byRun.set(row.runId, list);
    }
    return runIds.map((runId) => ({
      runId,
      events: [...(byRun.get(runId) ?? []), ...runEventsSoFar(runId)],
      ...(startedAt.has(runId) ? { startedAt: startedAt.get(runId) } : {}),
    }));
  }

  /**
   * Which of these attachments are this tenant's and in the card's thread (its channel, or its
   * group's channel): the second check, behind "produced in one of the card's rounds".
   */
  async function attachmentsInThread(
    tenantId: string,
    threadRef: string | null,
    ids: string[],
  ): Promise<Set<string>> {
    if (!threadRef || ids.length === 0) return new Set();
    const channelsOfThread = sql`(
      select ${intelligenceChannelMappings.channelId} from ${intelligenceChannelMappings}
      where ${intelligenceChannelMappings.threadId} = ${threadRef}
      union
      select ${groupBotThreads.channelId} from ${groupBotThreads}
      where ${groupBotThreads.threadId} = ${threadRef}
    )`;
    const rows = await database
      .select({ id: attachments.id })
      .from(attachments)
      .where(
        and(
          eq(attachments.tenantId, tenantId),
          inArray(attachments.id, ids),
          sql`${attachments.channelId} in ${channelsOfThread}`,
        ),
      );
    return new Set(rows.map((row) => row.id.toLowerCase()));
  }

  return {
    /**
     * For re-running a hand-in's checks (`rerun-gate.ts`), which compares with the latest run of a
     * command on the coworker's own computer: only the rounds of the coworker the card is with now,
     * and none from before its latest hand-over (a command the previous coworker ran is never run
     * again on this one's computer, nor its output taken as the baseline). Oldest first; a round with
     * nothing stored yet is the one still open here, so it comes last. With them, the shell commands
     * an approval let through (or is about to) in those rounds, from the approval store.
     */
    cardHistory: (tenantId, taskId) =>
      runAsTenant(tenantId, async () => {
        const [card] = await database
          .select({ agentId: tasks.executorAgentId })
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenantId), eq(tasks.id, taskId)))
          .limit(1);
        const agentId = card?.agentId ?? null;
        const [handedOver] = await database
          .select({ at: sql<string>`max(${taskEvents.createdAt})` })
          .from(taskEvents)
          .where(
            and(
              eq(taskEvents.tenantId, tenantId),
              eq(taskEvents.taskId, taskId),
              eq(taskEvents.kind, "reassigned"),
            ),
          );
        const since = handedOver?.at ? new Date(handedOver.at).getTime() : null;
        const rounds = await roundsOf(tenantId, taskId);
        const runners = rounds.length
          ? await database
              .select({ id: threadRuns.id, agentId: threadRuns.agentId })
              .from(threadRuns)
              .where(
                and(
                  eq(threadRuns.tenantId, tenantId),
                  inArray(
                    threadRuns.id,
                    rounds.map((round) => round.runId),
                  ),
                ),
              )
          : [];
        const ranBy = new Map(runners.map((row) => [row.id, row.agentId]));
        const kept = rounds
          .filter((round) => {
            const by = ranBy.get(round.runId);
            if (by !== undefined && agentId !== null && by !== agentId)
              return false;
            return !(
              since !== null &&
              round.startedAt !== undefined &&
              round.startedAt < since
            );
          })
          .sort((a, b) =>
            a.startedAt === b.startedAt
              ? 0
              : a.startedAt === undefined
                ? 1
                : b.startedAt === undefined
                  ? -1
                  : a.startedAt - b.startedAt,
          );
        const requests = kept.length
          ? await database
              .select({
                runId: approvalRequests.runId,
                toolCallId: approvalRequests.toolCallId,
                action: approvalRequests.action,
              })
              .from(approvalRequests)
              .where(
                and(
                  eq(approvalRequests.tenantId, tenantId),
                  inArray(
                    approvalRequests.runId,
                    kept.map((round) => round.runId),
                  ),
                  inArray(approvalRequests.status, [
                    "approved",
                    "consumed",
                    "completed",
                  ]),
                  sql`${approvalRequests.action}->>'toolRef' = 'computer_run_command'`,
                ),
              )
          : [];
        const approved = requests.flatMap((row) => {
          const action = row.action as {
            args?: { command?: unknown };
            subject?: { command?: unknown };
          };
          const command = action.subject?.command ?? action.args?.command;
          return typeof command === "string" && command.trim()
            ? [{ command, runId: row.runId, toolCallId: row.toolCallId }]
            : [];
        });
        return {
          rounds: kept.map(({ runId, events }) => ({ runId, events })),
          approved,
        };
      }),

    workspaceFilesOf: ({ tenantId, runRef }) =>
      runAsTenant(tenantId, async () => {
        // The card this run opened; the files are those of the card's own rounds, never another card's.
        const [card] = await database
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenantId), eq(tasks.runRef, runRef)))
          .limit(1);
        if (!card) return [];
        const rounds = await roundsOf(tenantId, card.id);
        // Round by round: a tool call id is only unique within its own run.
        const files = new Set<string>();
        for (const { events } of rounds)
          for (const file of workspaceFilesWritten(events)) files.add(file);
        return [...files].slice(0, AUTO_DELIVERY_FILE_LIMIT);
      }),

    checkEvidence: (input) =>
      runAsTenant(input.tenantId, async (): Promise<EvidenceVerdict> => {
        const items = input.items;
        const checks = input.checks
          .map((check) => check.trim())
          .filter((check) => check.length > 0);
        if (items.length === 0)
          return {
            ok: false,
            reason:
              "没有交付物：至少交一项（附件、组件、链接或文字结论），再写上你怎么查过的。",
          };

        const ref: DeliverableRef = { kind: "deliverable" };
        const components: DeliverableComponent[] = [];
        const attachmentIds: string[] = [];
        const links: { url: string; title: string }[] = [];
        const notes: string[] = [];
        const workspaceFiles: string[] = [];
        /** The files a declared summary is recomputed from: checked for being there, not handed in. */
        const sources: string[] = [];
        const summaries: { path: string; spec: RecomputeSpec }[] = [];
        const apps: { port: number; path: string; title: string }[] = [];

        const wantedAttachments = items
          .filter((item) => item.kind === "attachment")
          .map((item) => attachmentIdOf(item.ref))
          .filter((id): id is string => id !== undefined);
        const inThread = await attachmentsInThread(
          input.tenantId,
          input.threadRef,
          wantedAttachments,
        );
        const rounds = items.some(
          (item) =>
            item.kind === "component" ||
            item.kind === "attachment" ||
            (item.kind === "diff" && input.externalRun !== undefined),
        )
          ? await roundsOf(input.tenantId, input.taskId)
          : [];
        const drawn = rounds.flatMap(({ events }) => drawnComponents(events));
        const produced = new Set(
          rounds.flatMap(({ events }) => attachmentsProduced(events)),
        );
        const diffs: NonNullable<DeliverableRef["diffs"]> = [];

        for (const item of items) {
          const name = nameOf(item);
          switch (item.kind) {
            case "attachment": {
              const id = attachmentIdOf(item.ref);
              /*
               * Produced by the coworker in one of this card's rounds, and this card's thread's: a
               * file the person uploaded, an older one, another member's, or one staged and never
               * sent is input or somebody else's, not this work's output.
               */
              if (!id || !produced.has(id) || !inThread.has(id))
                return {
                  ok: false,
                  reason: `附件「${name}」不是你在这件活里做出来的文件，交不了。对方上传的原件、这件活以前的文件、别人的文件都不能当交付物。`,
                  missing: [name],
                };
              attachmentIds.push(id);
              break;
            }
            case "component": {
              const wanted = item.ref.trim();
              const found =
                drawn.find((component) => component.toolCallId === wanted) ??
                drawn.findLast((component) => component.name === wanted);
              if (!found)
                return {
                  ok: false,
                  reason: `组件「${name}」不是这件活里画的，交不了。先在这件活里把它画出来再交。`,
                  missing: [name],
                };
              components.push({ name: found.name, args: found.args });
              break;
            }
            case "link": {
              const url = httpAddress(item.ref);
              if (!url)
                return {
                  ok: false,
                  reason: `链接「${name}」不是 http(s) 地址。`,
                  missing: [name],
                };
              links.push({ url, title: item.title?.trim() || url });
              break;
            }
            case "diff": {
              const runId = item.ref.trim();
              const round =
                input.externalRun !== undefined && runId === input.externalRun
                  ? rounds.find((candidate) => candidate.runId === runId)
                  : undefined;
              if (!round)
                return {
                  ok: false,
                  reason: "改动汇总只能来自外部员工的轮次，不能自己报。",
                  missing: [name],
                };
              const files = editedFiles(round.events);
              if (files.length === 0)
                return {
                  ok: false,
                  reason: "这一轮没有改动任何文件，没有改动汇总可交。",
                  missing: [name],
                };
              diffs.push({ ...diffSummary(files), ref: runId });
              break;
            }
            case "note": {
              const text = item.ref.trim() || item.title?.trim() || "";
              if (!text)
                return { ok: false, reason: "文字结论是空的。", missing: [] };
              notes.push(text);
              break;
            }
            case "workspace_file": {
              /*
               * The shape first: a path outside the workspace is refused with the same reasoning the
               * chat refuses to draw a link for it. Whether the file is really there is asked after
               * the loop, of every named path at once.
               */
              const path = workspaceFilePathOf(item.ref);
              if (!path)
                return {
                  ok: false,
                  // 写被拒的那个路径本身：标题看不出交错的是哪个路径。
                  reason: `路径「${refusedPathText(item.ref)}」不是工作区内的相对路径，交不了。要写文件时用的那个路径本身；绝对路径和越出工作区的都不算。`,
                  missing: [name],
                };
              workspaceFiles.push(path);
              if (item.recompute) {
                const source = workspaceFilePathOf(item.recompute.source);
                if (!source)
                  return {
                    ok: false,
                    reason: `recompute 的来源「${refusedPathText(item.recompute.source)}」不是工作区内的相对路径，核算不了。写来源文件在工作区里的相对路径。`,
                    missing: [name],
                  };
                sources.push(source);
                summaries.push({
                  path,
                  spec: { ...item.recompute, source },
                });
              }
              break;
            }
            case "app": {
              const title = item.title?.trim();
              if (!title)
                return {
                  ok: false,
                  reason: "程序要写名字（title），交不了。",
                  missing: [],
                };
              const port = item.port;
              if (
                typeof port !== "number" ||
                !Number.isInteger(port) ||
                port < 1024 ||
                port > 65535
              )
                return {
                  ok: false,
                  reason: `程序「${title}」的端口要在 1024 到 65535 之间。`,
                  missing: [title],
                };
              const path = appPathOf(item.path);
              if (!path)
                return {
                  ok: false,
                  reason: `程序「${title}」的路径不对，要以 / 开头。`,
                  missing: [title],
                };
              if (!apps.some((app) => app.port === port && app.path === path))
                apps.push({ port, path, title });
              break;
            }
            default:
              return {
                ok: false,
                reason: `不认识的交付物类型「${String((item as { kind: unknown }).kind)}」。`,
              };
          }
        }

        let unverifiedFiles: string[] = [];
        if (options.fileProbe && input.agentId && workspaceFiles.length > 0) {
          const { failures, unverified } = await verifyWorkspaceFiles({
            tenantId: input.tenantId,
            agentId: input.agentId,
            paths: [...new Set([...workspaceFiles, ...sources])],
            probe: options.fileProbe,
            reader: options.contentReader,
          });
          if (failures.length > 0) {
            return {
              ok: false,
              ...formatWorkspaceFileFailures(failures),
            };
          }
          unverifiedFiles = unverified;
        }

        /*
         * What the files say (spec 2026-12-11-delivery-file-checks): a CSV / JSON in the wrong shape is
         * refused here; a declared summary's recompute is only written down, and `deliver_task`
         * decides whether a mismatch bounces. A file the server could not read is never refused.
         */
        let fileChecks: FileCheck[] = [];
        if (input.agentId && (options.fileReader || summaries.length > 0)) {
          const checked = await checkWorkspaceFiles({
            tenantId: input.tenantId,
            agentId: input.agentId,
            files: workspaceFiles,
            summaries,
            skip: new Set(unverifiedFiles),
            reader: options.fileReader,
          });
          if (checked.refusal)
            return {
              ok: false,
              reason: `${checked.refusal.reason}。改好再交。`,
              missing: [checked.refusal.path],
            };
          fileChecks = checked.fileChecks;
        }
        unverifiedFiles = unverifiedFiles.filter((path) =>
          workspaceFiles.includes(path),
        );

        const unverifiedApps: number[] = [];
        if (options.appProbe && input.agentId) {
          for (const app of apps) {
            const answer = await options.appProbe({
              tenantId: input.tenantId,
              agentId: input.agentId,
              port: app.port,
              path: app.path,
            });
            if (answer === null) {
              unverifiedApps.push(app.port);
              continue;
            }
            const status = "status" in answer ? answer.status : undefined;
            if (status === undefined || status < 200 || status >= 400)
              return {
                ok: false,
                reason: `程序「${app.title}」在端口 ${app.port} 上打不开（HTTP ${status ?? "无响应"} 或没有在监听）。先把它跑起来再交。`,
                missing: [app.title],
              };
          }
        }

        if (items.every((item) => item.kind === "note") && checks.length === 0)
          return {
            ok: false,
            reason:
              "只有文字结论时，至少写一条你怎么查过的（checks），比如核对了哪些数据、跑了什么测试。",
          };

        const named = [
          ...items.flatMap((item) => [item.title ?? "", item.ref]),
          ...checks,
        ].join(" ");
        // 测试类必需项的证据只认同一条 check 或同一个交付物标题，不跨条拼。
        const segments = [
          ...items.map((item) => `${item.title ?? ""} ${item.ref}`),
          ...checks,
        ];
        const missing = requiredItemsOf(input.criteria).filter(
          (required) => !requiredItemMet(required, named, segments),
        );
        if (missing.length > 0)
          return {
            ok: false,
            reason: `验收标准里的必需项没对上：缺 ${missing.join("、")}。在交付物标题或自查里逐一写到再交。`,
            missing,
            fix: fixLinesFor(missing),
          };

        if (components.length) ref.components = components;
        if (attachmentIds.length) ref.attachments = [...new Set(attachmentIds)];
        if (links.length) ref.links = links;
        if (workspaceFiles.length)
          ref.workspaceFiles = [...new Set(workspaceFiles)];
        if (unverifiedFiles.length) ref.unverifiedFiles = unverifiedFiles;
        if (fileChecks.length) ref.fileChecks = fileChecks;
        if (apps.length) ref.apps = apps;
        if (unverifiedApps.length) ref.unverifiedApps = unverifiedApps;
        if (diffs.length) ref.diffs = diffs;
        if (notes.length) ref.notes = notes;
        if (checks.length) ref.checks = checks;
        return { ok: true, ref };
      }),
  };
}
