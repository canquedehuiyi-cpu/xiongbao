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

/**
 * 必需项里点了名的测试命令。命令名要在词首：路径、单词、脚本名里的不算（`tests/jest.config.test.ts`、`./vitest/`、
 * `test:jest`、`--reporter=jest`），后面接着路径的也不算（`jest.config.js`、`vitest/`）（审查 F01 第三轮）。
 */
const TEST_COMMAND =
  /(?<![\w./\\:=@~-])(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|vitest|jest)\b(?![/\\]|\.[\w/])/gi;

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
 */
const DELIVERABLE_NOUN =
  /(?:报告|用例|计划|方案|文档|清单|表格|报表|统计表|汇总表|对照表|记录|截图|说明|文件|模板|\breports?)$/i;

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

function namedTestCommands(text: string): string[] {
  return (text.match(TEST_COMMAND) ?? []).map((command) =>
    command.toLowerCase().replace(/\s+/g, " "),
  );
}

const TEST_WORD =
  /\b(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|vitest|jest|tests?)\b|测试|校验|验证|核对|复现/i;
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
    const lower = segment.toLowerCase().replace(/\s+/g, " ");
    return commands.some((command) => lower.includes(command));
  };
}

/**
 * 「bun run test」和「bun test」算同一个命令；比对前去掉多余空白、转小写。只合并整词 test：
 * `npm run test:e2e` 是另一个脚本，不能变成 `npm test:e2e`。
 */
const sameTestCommand = (text: string) =>
  text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\b(bun|npm|pnpm|yarn) run test(?=\s|$)/g, "$1 test");

/**
 * 按 shell 的规则切词：空白分词；单引号里原样；双引号里只认 \" \\ \$ \` 的转义；引号外反斜杠转义下一个字符。
 * `word` 是去掉引号后的词，`raw` 是原文。引号没配对时返回 undefined。
 */
function shellWords(text: string): { word: string; raw: string }[] | undefined {
  const words: { word: string; raw: string }[] = [];
  let word = "";
  let start = -1;
  const end = (index: number) => {
    if (start >= 0) words.push({ word, raw: text.slice(start, index) });
    word = "";
    start = -1;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index] ?? "";
    if (/\s/.test(char)) {
      end(index);
      continue;
    }
    if (start < 0) start = index;
    if (char === "'") {
      const close = text.indexOf("'", index + 1);
      if (close < 0) return undefined;
      word += text.slice(index + 1, close);
      index = close;
    } else if (char === '"') {
      for (index++; text[index] !== '"'; index++) {
        if (index >= text.length) return undefined;
        const next = text[index + 1] ?? "";
        if (text[index] === "\\" && /["\\$`]/.test(next)) {
          word += next;
          index++;
        } else word += text[index];
      }
    } else if (char === "\\") word += text[++index] ?? "";
    else word += char;
  }
  end(text.length);
  return words;
}

/**
 * 分句的标点：中文标点、全角符号、破折号、省略号，还有反引号。参数读到这里为止，前面半个词照样算参数
 * （「bun test tests/a.test.ts，然后……」）。
 */
const CLAUSE_BREAK =
  /[`\u2014\u2026\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;

/** 跟在调用后面的英文状态词、连接词：跟在选项后面也不是它的值（「pytest -q passes」「pytest -x and bun test」）。 */
const PROSE_WORD =
  /^(?:pass|passes|passed|passing|ok|green|succeeds|succeeded|fail|fails|failed|failing|regress|regresses|and|or|then|too|also|clean|cleanly|works|should|must|not|never|without|all)$/i;

/** 英文缩写（doesn't、shouldn’t）：撇号夹在两个字母中间，不是引号，这个词是英文散文。 */
const CONTRACTION = /^[A-Za-z]+['’][A-Za-z]+$/;

/** 要带值的常见选项：后面那个词是它的值（汉字也是：`-t 加法`）；结尾落在它上面时连它一起去掉，挡回文案不念出缺值的命令。 */
const VALUE_OPTION =
  /^(?:-[kmtgnpc]|-run|-bench|-count|-tags|-timeout|--run|--grep|--timeout|--test-name-pattern|--testNamePattern|--testPathPattern|--filter|--project|--test|--bench|--package|--config|--reporter|--maxfail|--deselect|--ignore|--shard|--features)$/;

/** 一个不带 `=` 值的选项（`-q`、`--coverage`）：后面的英文单词可能是它的值。 */
const isOption = (raw: string) => /^--?[^-=][^=]*$/.test(raw);

/** 点名调用里的一个参数：`raw` 是项名里的原文（挡回时念），`word` 是按 shell 去掉引号、转义后的词（拿来比）。 */
type Argument = { raw: string; word: string; start: number; end: number };

/** 英文状态词、连接词、缩写：在哪儿都是散文。 */
const englishProse = (raw: string) =>
  PROSE_WORD.test(raw) || CONTRACTION.test(raw);

/** 以非 ASCII 字符开头又不像路径的词（「通过」「全部通过」；`加法.test.ts` 是路径）。 */
const cjkProse = (raw: string) =>
  /^\P{ASCII}/u.test(raw) && !/[/\\]|\.[A-Za-z0-9]+$/.test(raw);

/** 纯英文单词或纯数字：后面接着真参数时是参数（`vitest run src/a.ts`），不然是散文（「bun test passes」）。 */
const plainWord = (raw: string) => /^(?:[A-Za-z]+|\d+)$/.test(raw);

/**
 * 第 `at` 个词是不是散文，读到它就停：英文状态词、连接词、缩写；不跟在要带值的选项后面时，以非 ASCII 字符开头又
 * 不像路径的词；不跟在选项后面的纯英文单词、纯数字，除非它们后面接着一个不是散文的参数（「pytest 12 passed」
 * 「cargo test parse 通过」是散文，`vitest run src/a.ts`、`cargo test parse --nocapture` 不是）。
 */
function proseArgument(tokens: readonly Argument[], at: number): boolean {
  const raw = tokens[at]?.raw ?? "";
  const previous = tokens[at - 1]?.raw ?? "";
  if (englishProse(raw)) return true;
  if (VALUE_OPTION.test(previous)) return false;
  if (cjkProse(raw)) return true;
  if (!plainWord(raw) || isOption(previous)) return false;
  let next = at + 1;
  while (
    next < tokens.length &&
    plainWord(tokens[next]?.raw ?? "") &&
    !englishProse(tokens[next]?.raw ?? "")
  )
    next++;
  const after = tokens[next]?.raw;
  return after === undefined || englishProse(after) || cjkProse(after);
}

/**
 * 从项名里命令后面切词（审查 F01 第三轮）：每个词前要有空白，是一个按空白分开的整个 shell 词，引号、反斜杠转义
 * 照 shell 认，别的字符（汉字、[ ] ^ $……）都是词的一部分；夹在两个字母中间的撇号不是引号。切到下一条点名的测试
 * 命令（要带值的选项的值除外）或分句的地方为止：{@link CLAUSE_BREAK}，词尾的 , ; . : ! ?（去掉它；单独的 `.`、
 * `./...` 的点和 `\.` 不算），以及粘在文件名后面的汉字（`a.test.ts通过`）。引号没配对返回 undefined。
 */
function argumentTokens(rest: string): Argument[] | undefined {
  const tokens: Argument[] = [];
  const command = new RegExp(TEST_COMMAND.source, "iy");
  let index = 0;
  for (;;) {
    const space = /^[ \t]+/.exec(rest.slice(index));
    if (!space) return tokens;
    const start = index + space[0].length;
    command.lastIndex = start;
    if (
      start >= rest.length ||
      (!VALUE_OPTION.test(tokens.at(-1)?.raw ?? "") && command.test(rest))
    )
      return tokens;
    let word = "";
    let stop = false;
    for (
      index = start;
      index < rest.length && !/[ \t]/.test(rest[index] ?? "");
    ) {
      const char = rest[index] ?? "";
      if (
        char === "'" &&
        !(
          /[A-Za-z]/.test(rest[index - 1] ?? "") &&
          /[A-Za-z]/.test(rest[index + 1] ?? "")
        )
      ) {
        const close = rest.indexOf("'", index + 1);
        if (close < 0) return undefined;
        word += rest.slice(index + 1, close);
        index = close + 1;
      } else if (char === '"') {
        for (index++; rest[index] !== '"'; index++) {
          if (index >= rest.length) return undefined;
          const next = rest[index + 1] ?? "";
          if (rest[index] === "\\" && /["\\$`]/.test(next)) {
            word += next;
            index++;
          } else word += rest[index];
        }
        index++;
      } else if (char === "\\" && index + 1 < rest.length) {
        word += rest[index + 1];
        index += 2;
      } else if (CLAUSE_BREAK.test(char)) {
        stop = true;
        break;
      } else {
        word += char;
        index++;
      }
    }
    let raw = rest.slice(start, index);
    const tail =
      /[^.\\]([.,;:!?])$/.exec(raw)?.[1] ??
      /\.[A-Za-z0-9]+(\p{Script=Han}+)$/u.exec(raw)?.[1];
    if (tail) {
      raw = raw.slice(0, -tail.length);
      word = word.slice(0, -tail.length);
      stop = true;
    }
    if (raw) tokens.push({ raw, word, start, end: index });
    if (stop || !raw) return tokens;
  }
}

/**
 * 从项名里命令后面读参数：{@link argumentTokens} 切出的词，读到第一个散文词（{@link proseArgument}）为止。返回读到
 * 的参数和停下的位置（从那里接着找下一条点名的命令）；引号没配对返回 undefined。
 */
function readArguments(
  rest: string,
): { args: Argument[]; end: number } | undefined {
  const tokens = argumentTokens(rest);
  if (!tokens) return undefined;
  const prose = tokens.findIndex((_, at) => proseArgument(tokens, at));
  if (prose < 0) return { args: tokens, end: tokens.at(-1)?.end ?? 0 };
  return { args: tokens.slice(0, prose), end: tokens[prose]?.start ?? 0 };
}

/** 必需项点名要跑的一条调用：挡回时念的原文、按 shell 切好的词，以及前几个词是命令名（不分大小写）。 */
type Invocation = { command: string; words: string[]; name: number };

/**
 * 必需项点名要跑的整条调用：命令连同紧跟的脚本名（`npm run test:e2e`）和参数（`bun test tests/a.test.ts`、
 * `pytest -k 'foo and bar'`），运行记录要对上这一整条（审查 F01 跟进）。参数怎么读见 {@link readArguments}；
 * 一条调用读完，从它停下的地方接着找下一条。结尾单独的破折号、缺值的选项去掉。中文弯引号当引号。引号没配对时
 * 只认命令本身（审查 F01 第二轮）。
 */
function requiredInvocations(item: string): Invocation[] {
  const text = item
    .replace(/[“”]/g, '"')
    .replace(/‘|(?<![A-Za-z])’|’(?![A-Za-z])/g, "'");
  const pattern = new RegExp(TEST_COMMAND.source, "gi");
  const invocations: Invocation[] = [];
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const from = match.index + match[0].length;
    const script = /^[:-][\w:.-]*\w/.exec(text.slice(from))?.[0] ?? "";
    const read = readArguments(text.slice(from + script.length));
    const args = read?.args ?? [];
    while (
      /^-+$/.test(args.at(-1)?.raw ?? "") ||
      VALUE_OPTION.test(args.at(-1)?.raw ?? "")
    )
      args.pop();
    pattern.lastIndex = from + script.length + (read?.end ?? 0);
    const prefix = sameTestCommand(`${match[0]}${script}`);
    const name = prefix.split(" ");
    invocations.push({
      command: [prefix, ...args.map((arg) => arg.raw)].join(" "),
      words: [...name, ...args.map((arg) => arg.word)],
      name: name.length,
    });
  }
  return invocations;
}

/** 一个点了名的测试命令，这张卡里没跑过，或最后一次没通过。 */
export type MissingTestRun = {
  item: string;
  command: string;
  why: "not_run" | "failed";
  /** 最后那次实际跑的命令和退出码（why 为 failed 时）。 */
  ran?: string;
  exitCode?: number;
  /** 没算上的最后一次运行（接了管道、|| 之类，看不出测试本身过没过）：why 为 not_run 时挡回让它单独再跑。 */
  ignored?: string;
  /** 卡上最后一次跑的带参数的同一命令（`go test ./...` 对 `go test`）：不算数，只在挡回时点出来。 */
  similar?: string;
};

/**
 * 按 shell 的分隔符（&&、||、;、|、换行）把一条命令切成段，引号里的不切，注释（词首或子 shell 的 `)` 后面的 # 到行尾）丢掉。`seps[i]` 是第 i 段和第 i+1 段
 * 之间的分隔符；结尾的空段（「bun test;」）连同它前面的分隔符丢掉。
 */
function shellSegments(command: string): {
  segments: string[];
  seps: string[];
} {
  const segments: string[] = [];
  const seps: string[] = [];
  let current = "";
  let quote = "";
  /** 开着的括号：true 是命令替换 `$(`（或 `<(` `>(`），false 是子 shell `(`。 */
  const parens: boolean[] = [];
  /** 最近一个收括号的 `)` 在哪、收的是不是命令替换。 */
  let closed = { at: -1, substitution: false };
  const cut = (sep: string) => {
    segments.push(current.trim());
    seps.push(sep);
    current = "";
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index] ?? "";
    if (quote) {
      current += char;
      if (char === "\\" && quote === '"') current += command[++index] ?? "";
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\\") {
      current += char + (command[++index] ?? "");
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") parens.push(/[$<>]/.test(command[index - 1] ?? ""));
    else if (char === ")")
      closed = { at: index, substitution: parens.pop() ?? false };
    // 词首（行首、空白或 ; & | ( < > 之后）的 # 起注释，注释到行尾不执行：`echo done # ; bun test` 只跑了 echo。
    // 子 shell 的 `)` 后面也是：`(exit 0)#; bun test` 只跑了子 shell（审查 F01 第三轮）；收命令替换的 `)` 后面不是，
    // `$(mktemp)#` 在 bash 里是一个词（审查 F01 第二轮）。
    if (
      char === "#" &&
      (/^$|[\s;&|(<>]/.test(command[index - 1] ?? "") ||
        (closed.at === index - 1 && !closed.substitution))
    ) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++;
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === "&&" || pair === "||") {
      cut(pair);
      index++;
    } else if (char === ";" || char === "\n") cut(";");
    else if (char === "|") cut("|");
    else current += char;
  }
  segments.push(current.trim());
  while (segments.length > 1 && segments.at(-1) === "") {
    segments.pop();
    seps.pop();
  }
  return { segments, seps };
}

/**
 * 一段命令按 shell 切词，拿来和点名的调用逐词比：去掉开头的环境变量赋值（`CI=1 bun test`）和重定向
 * （`2>&1`、`> out.log`），它们不改变跑的是什么；`bun run test` 当 `bun test`。引号没配对返回 undefined。
 */
function segmentWords(segment: string): string[] | undefined {
  const words = shellWords(segment);
  if (!words) return undefined;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]?.raw ?? "")) words.shift();
  const kept: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const raw = words[index]?.raw ?? "";
    if (/^\d*(?:>>?|<)&?$/.test(raw)) index++;
    else if (!/^\d*(?:>>?|<)/.test(raw)) kept.push(words[index]?.word ?? "");
  }
  if (
    /^(?:bun|npm|pnpm|yarn)$/i.test(kept[0] ?? "") &&
    /^run$/i.test(kept[1] ?? "") &&
    /^test$/i.test(kept[2] ?? "")
  )
    kept.splice(1, 1);
  return kept;
}

/** 一段的词是不是点名的调用（whole）或以它开头再加参数：命令名不分大小写，参数分（审查 F01 第二轮）。 */
function invokes(
  words: string[] | undefined,
  invocation: Invocation,
  whole: boolean,
): boolean {
  if (!words) return false;
  if (
    whole
      ? words.length !== invocation.words.length
      : words.length <= invocation.words.length
  )
    return false;
  return invocation.words.every((word, index) =>
    index < invocation.name
      ? word.toLowerCase() === words[index]?.toLowerCase()
      : word === words[index],
  );
}

/**
 * 一次运行对点名的命令说明了什么：没跑它（undefined）、通过、失败、经审批执行而结果待核（pending），
 * 或者跑了但退出码归不到它头上（uncounted）。只有一段整段等于点名的调用才算跑了它：`echo bun test`、
 * `bun test tests/a.test.ts`、`bun run test:e2e`、`pnpm test`（对 npm test）都不是（审查 F01）；点名的是
 * `bun test tests/a.test.ts` 时整段就得是它。
 * 退出码只在能归因到测试那段时才用：有 | 或 ||、或测试段后面还有 ; 接的命令，不算数；全是 && 时 0 就是通过；
 * 测试段是最后一段（前面只有 && 或 ;）时非 0 就是失败。
 */
function testRunOutcome(
  run: CardCommandRun,
  invocation: Invocation,
): "passed" | "failed" | "pending" | "uncounted" | undefined {
  const { segments, seps } = shellSegments(run.command);
  const at = segments.findLastIndex((segment) =>
    invokes(segmentWords(segment), invocation, true),
  );
  if (at < 0) return undefined;
  if (seps.some((sep) => sep === "|" || sep === "||")) return "uncounted";
  if (seps.slice(at).includes(";")) return "uncounted";
  // 经审批执行的那次，结果常常不在任何一轮的事件里（退出码 -1）：和复跑门一样算已运行、结果待核，不挡。
  if (run.approved && run.exitCode === -1) return "pending";
  if (run.exitCode === 0) return "passed";
  return at === segments.length - 1 ? "failed" : "uncounted";
}

/**
 * 必需项点了名的测试命令（bun test、pytest……），要在这张卡里实际跑过、最后一次退出码为 0（交付前审计 F01）：
 * 自查只是员工的自述，任务卡上的运行记录才是证据。没点名命令的必需项、交付物（测试报告……）不在这里看，
 * 交给文字比对。退出码归不到测试本身的运行（接了管道、|| true……）不算，看前一次算得上的。
 */
export function requiredTestRunsMissing(
  required: readonly string[],
  runs: readonly CardCommandRun[],
): MissingTestRun[] {
  const missing: MissingTestRun[] = [];
  for (const item of required) {
    if (!isStrictTestKind(item)) continue;
    const seen = new Set<string>();
    for (const invocation of requiredInvocations(item)) {
      const { command } = invocation;
      if (seen.has(command)) continue;
      seen.add(command);
      let last: { run: CardCommandRun; outcome: string } | undefined;
      let ignored: string | undefined;
      let similar: string | undefined;
      for (const run of runs) {
        const outcome = testRunOutcome(run, invocation);
        if (outcome === "uncounted") ignored = run.command;
        else if (outcome) last = { run, outcome };
        else if (ranWithArguments(run, invocation)) similar = run.command;
      }
      if (!last)
        missing.push({
          item,
          command,
          why: "not_run",
          ...(ignored ? { ignored } : {}),
          ...(similar ? { similar } : {}),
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

/** 这次运行里有一段是点名的命令再加参数（`pytest -q` 对 `pytest`）：不算跑过，只拿来在挡回时提示。 */
function ranWithArguments(
  run: CardCommandRun,
  invocation: Invocation,
): boolean {
  return shellSegments(run.command).segments.some((segment) =>
    invokes(segmentWords(segment), invocation, false),
  );
}

/** 挡回时念给员工的一句：缺哪条运行、怎么补。 */
export function missingTestRunReason(
  missing: readonly MissingTestRun[],
): string {
  const lines = missing.map((line) =>
    line.why === "failed"
      ? `必需项「${line.item}」：最后一次运行 \`${line.ran}\` 退出码 ${line.exitCode}，没有通过。修好后重跑，通过后再交。`
      : line.ignored
        ? `必需项「${line.item}」：跑过的 \`${line.ignored}\` 接了管道、|| 或后面还接着别的命令，看不出 ${line.command} 本身过没过，不算数。直接单独运行 \`${line.command}\`，不要接管道或 || true，通过后再交。`
        : `必需项「${line.item}」：这张卡里没找到跑过 ${line.command} 的记录。${line.similar ? `卡上跑过的是 \`${line.similar}\`，必需项点名的是 \`${line.command}\`，请按点名的命令原样运行一次。` : ""}用 computer_run_command 实际跑一次，通过后再交。`,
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
