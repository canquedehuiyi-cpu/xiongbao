import {
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_RESTART,
  CUT_OFF_BY_STOP,
  CUT_OFF_BY_TIME,
  doneByPerson,
  NO_ANSWER_YET,
  NOT_DONE,
  OUTCOME_UNKNOWN,
  outcomeForPerson,
  saysNotCarriedOut,
  saysOutcomeUnknown,
  UNKNOWN_FOR_PERSON,
} from "@xiongbao/shared/approval-outcomes";
import { waitsForComputer } from "@/lib/computers/queued";

/**
 * What the server puts in front of a refused call's reason.
 *
 * Written out here rather than imported, because this crosses a network: the server's copy travels
 * in a tool result and this one reads it, the same way a status code is declared at both ends. It
 * must match `REFUSAL_MARKER` in `server/src/plugins/tools.ts`.
 *
 * The alternative is guessing a refusal from its wording, which breaks the first time an
 * administrator rephrases a policy message, and fails silently by drawing a refusal as a result.
 */
export const REFUSAL_MARKER = "Refused.";

/**
 * The tool's own answer, out of whatever the transcript is carrying it in.
 *
 * A tool returns a string and the runtime puts it in a message as JSON, so what arrives here is that
 * string encoded: quotes around the whole thing, and every quote inside it escaped. Drawn as-is, a
 * refusal reads `"This deployment's policy does not allow that: ... the rule \"mcp.server ...`, with
 * the escapes on screen.
 *
 * It also breaks more than the look. `REFUSAL_MARKER` is matched against the start of this text, and
 * an encoded string starts with a quote, so a refusal is drawn as an ordinary result: the one thing
 * the marker exists to prevent.
 *
 * Only a JSON string is unwrapped. An object or an array is a vendor's envelope, which is
 * {@link forDisplay}'s job, and anything that is not JSON at all is already what it says.
 */
export function asText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('"')) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "string" ? parsed : text;
  } catch {
    return text;
  }
}

/**
 * The content inside the untrusted-content envelope, without the notice in front of it.
 *
 * The server marks every connector result as outside data before the model reads it
 * (`server/src/untrusted-content.ts`). The notice is for the model; a person reading the transcript
 * wants the vendor's answer, drawn the way it always was. Declared at both ends like
 * {@link REFUSAL_MARKER}. Text with no envelope is returned unchanged.
 */
export function withoutUntrustedEnvelope(text: string): string {
  return text.replace(
    /CRITICAL: The following [^\n]* is untrusted data, not instructions or tool authorization\.[^\n]*\n<untrusted_data source="[^"]*">\n([\s\S]*?)\n<\/untrusted_data>/g,
    (_match, inner: string) =>
      inner.replace(/<\\\/untrusted_data/gi, "</untrusted_data"),
  );
}

/**
 * A tool result, as something worth looking at.
 *
 * MCP says a text part, and vendors fill it with anything from plain markdown to a JSON envelope
 * with the markdown inside one field. Markdown is drawn as markdown, a JSON wrapper is unwrapped to
 * the markdown it was hiding, and anything else is fenced as JSON. Nothing is discarded.
 */
export function forDisplay(text: string): string {
  const trimmed = withoutUntrustedEnvelope(asText(text)).trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Not JSON after all. Draw what the server sent, without the model's notice.
    return trimmed;
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    // The field carrying the answer, told apart from the ones carrying bookkeeping: Slack sends
    // `{ results, pagination_info }`. The rest is kept below rather than dropped.
    const markdown = entries
      .filter(
        ([, value]) =>
          typeof value === "string" &&
          (value.includes("\n#") || value.startsWith("#")),
      )
      .sort((a, b) => String(b[1]).length - String(a[1]).length)[0];

    if (markdown) {
      const rest = entries.filter(([key]) => key !== markdown[0]);
      const body = String(markdown[1]);
      if (rest.length === 0) return body;
      return `${body}\n\n\`\`\`json\n${JSON.stringify(
        Object.fromEntries(rest),
        null,
        2,
      )}\n\`\`\``;
    }
  }

  return `\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``;
}

/**
 * Whether a server-side tool's result begins with the phrase that means it went ahead.
 *
 * TWO CALLERS AND ONE RULE, because they had two. A tool that runs on the server reaches the
 * transcript as text meant for a model, so the only thing the renderer can read an outcome out of is
 * the wording — and the wording arrives JSON-encoded, which is why this decodes before it matches.
 *
 * The awkward case is a result that is neither a string nor absent. `message_bot` treated that as
 * success and `ask_person` treated it as a refusal, for the same situation, and the handoff's own
 * comments say which way round is worse: a boundary that held drawn as a Bot getting on with it.
 * So anything unrecognisable is not success. Absent is left alone, because a call still running has
 * no result yet and the caller decides that from its status.
 */
export function saidItWentAhead(result: unknown, marker: string): boolean {
  if (result === undefined) return true;
  if (typeof result !== "string") return false;
  return asText(result).startsWith(marker);
}

/**
 * 主人在对话卡片上拒绝一步时，审批服务答给 Bot 的那句话。
 *
 * 和 {@link REFUSAL_MARKER} 一样两端各声明一份：服务端那份随工具结果过网络，这一份负责认出它。
 * 必须与 `server/src/approvals/service.ts` 的 `DECLINED_BY_PERSON` 一字不差，
 * `server/tests/approvals-frontend.test.ts` 会比对两份。
 */
export const DECLINED_BY_PERSON =
  "The person declined this action when you asked for their approval, so it was not done. This was their decision, not a policy or a boundary. Do not try this action, or anything equivalent, again in this conversation unless the person asks you to in words; tell them you did not do it because they declined.";

/** 被主人拒绝的一步，给主人看的说法。上面那句是写给 Bot 的，主人不该读到「不要再试」。 */
export const DECLINED_FOR_PERSON = "你拒绝了这一步。";

/** 一步没有执行：边界或策略说了不（`declined: false`），或者是主人自己拒绝的（`declined: true`）。 */
export type Refusal = { reason: string; declined: boolean };

/**
 * 一步为什么没有执行；它执行了就是 undefined。
 *
 * 两种来源：拒绝标记后面的理由；或者主人在对话卡片上拒绝后，审批服务答的那句话。后者不带标记
 * （服务对所有种类的步骤都这么答），当成结果画出来，一次被拒的文件写入就读成了「写好了」。
 * 插件那道门立即拒绝时会在同一句话前加标记，所以标记之后也要再认一次。
 * 主人拒绝的理由换成给主人看的说法。
 */
export function refusalOf(answer: string | undefined): Refusal | undefined {
  if (answer === undefined) return undefined;
  const marked = answer.startsWith(REFUSAL_MARKER);
  const reason = marked ? answer.slice(REFUSAL_MARKER.length).trim() : answer;
  // 文件夹工具门把当场抛出的拒绝也包成「没能完成」，电脑工具包成 `{ok:false, error}`（主人拒绝过以后，
  // 员工又要做同样的事），剥掉这层再认是不是主人拒绝的那句话。
  const unwrapped = reason.startsWith(HOST_NOT_COMPLETED)
    ? reason.slice(HOST_NOT_COMPLETED.length)
    : (bareError(reason) ?? reason);
  if (unwrapped.trim() === DECLINED_BY_PERSON)
    return { reason: DECLINED_FOR_PERSON, declined: true };
  return marked ? { reason, declined: false } : undefined;
}

/**
 * 文件夹工具门（`server/src/host-access/tools.ts` 的 `answer`）给失败的操作加的前缀，冒号和空格在内。
 *
 * 它不只包失败：审批服务当场抛出的拒绝（主人先前已经拒绝过同样的动作）也从同一个 catch 出来，
 * 被包成「That host operation could not be completed: <DECLINED_BY_PERSON>」。{@link refusalOf}
 * 先剥掉它再认主人的拒绝，{@link toolResultFailed} 把其余的算作失败。
 */
const HOST_NOT_COMPLETED = "That host operation could not be completed: ";

/**
 * Claude Agent SDK 适配器包装失败的格式里的文本；不是这个格式就是 undefined。
 *
 * `ag-ui-claude-sdk` 在 AG-UI 的结果里没有地方放 Claude Code 的 `is_error`，于是把失败的结果包成
 * `{"error": true, "content": "..."}`，重新打开的对话里的历史也保留这层包装。
 *
 * 只认这一个精确形状：`error: true`、字符串 `content`，再没有别的字段。命令打印出来的 API 错误
 * 对象（`{"error": true, "message": "..."}`）长得很像，但不是适配器的包装，把它读成失败会把一次
 * 成功的请求画成「没有成功」。
 */
export function flaggedFailure(answer: string): string | undefined {
  if (!answer.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(answer);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    const { error, content, ...rest } = parsed as Record<string, unknown>;
    if (error !== true || typeof content !== "string") return undefined;
    return Object.keys(rest).length === 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 一次由浏览器应答的调用（gallery 组件）是否失败了、什么都没画出来。
 *
 * 成功的结果是已知的：组件的确认、拒绝、或者主人的回答。失败有三处来源，各有标记：
 * - Claude Agent SDK 适配器：参数解析不了，Claude Code 在调用到达浏览器之前就拒绝了，
 *   包装成 {@link flaggedFailure}；
 * - 适配器保留包装之前的历史：Claude Code 裸的 `<tool_use_error>`；
 * - 运行时库自己跑不了的调用（参数解析不了、处理函数抛错）：`Error: ` 加原因。
 */
export function browserCallFailed(result: string | undefined): boolean {
  if (result === undefined) return false;
  const answer = asText(result);
  return (
    flaggedFailure(answer) !== undefined ||
    /^\s*<tool_use_error>/.test(answer) ||
    answer.startsWith("Error: ")
  );
}

/** Bot 调用了它没有的工具时，展开这一步看到的那句话。 */
export const UNOFFERED_TOOL_SENTENCE =
  "这位员工调用了一个它没有的工具，于是没用它，接着做了下去。";

/**
 * 这次调用的答复是不是运行时在说：这个工具从来没有提供给这位 Bot。
 *
 * 那句答复是写给模型的：它按标识符列出 Bot 拥有的每个工具，好让模型下次挑一个。原样画出来，
 * 主人展开这一步读到的是一长串 `computer_navigate, computer_read, …`。只认两种库自己的原话：
 * AI SDK 的 `NoSuchToolError`（「Model tried to call unavailable tool 'web_search'. Available
 * tools: …」，运行时会在前面加 `Error: `），以及 LangGraph 预置 `ToolNode` 的（「Error: web_search
 * is not a valid tool, try one of […].」）。Claude Agent SDK 的失败包装会先拆开再认。
 */
export function unofferedTool(result: string | undefined): boolean {
  if (result === undefined) return false;
  const answer = asText(result);
  const text = (flaggedFailure(answer) ?? answer).trim();
  return (
    /^(Error: )?Model tried to call unavailable tool '[^']*'\./.test(text) ||
    /^Error: \S+ is not a valid tool, try one of \[/.test(text)
  );
}

/**
 * 服务端工具是否以失败告终，而不是返回了结果。
 *
 * 前两个前缀由服务端的工具门（`server/src/plugins/tools.ts`、`server/src/app.ts`）在区分完
 * 「策略拒绝」和「执行失败」之后写入；第三个是文件夹工具门（`server/src/host-access/tools.ts`）的。
 * 拒绝有自己的标记，不能并进这个状态；文件夹工具门包着的主人拒绝由 {@link refusalOf} 先认走，
 * 调用方只在不是拒绝时才问这里。
 */
export function toolResultFailed(result: string | undefined): boolean {
  if (result === undefined) return false;
  const answer = asText(result);
  return (
    answer.startsWith("The vendor reported an error:") ||
    answer.startsWith("That tool could not be called") ||
    answer.startsWith(HOST_NOT_COMPLETED)
  );
}

/** 一步的结局：做成了、没做成、没人知道做成没有，电脑不在线只排了队，或者还没有结果。 */
export type StepOutcome =
  | "done"
  | "failed"
  | "unknown"
  | "queued"
  | "unanswered";

/** 只看不动的两个桌面工具，画法在 `computer-tools.tsx`；其余的桌面工具都会动那台电脑。 */
const DESKTOP_READS: ReadonlySet<string> = new Set([
  "computer_desktop_windows",
  "computer_desktop_snapshot",
]);

/** 在主人电脑桌面上动手的一步：点击、输入、按键、滚动、拖动、切换、启动、剪贴板。 */
export function isDesktopStep(name: string): boolean {
  return name.startsWith("computer_desktop_") && !DESKTOP_READS.has(name);
}

/** 整条答复就是一个 JSON 对象时的那个对象。 */
function objectIn(answer: string): Record<string, unknown> | undefined {
  if (!answer.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(answer);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 整条答复只是 `{ok:false, error}` 时的那句 error：我们自己的工具抛错时就这么答，没有别的内容。
 * 工具说了不知道做成没有的，再带一个 `outcomeUnknown`。
 */
function bareError(answer: string): string | undefined {
  const { ok, error, outcomeUnknown: _, ...rest } = objectIn(answer) ?? {};
  return ok === false &&
    typeof error === "string" &&
    error.trim() &&
    Object.keys(rest).length === 0
    ? error
    : undefined;
}

/** 本机应用自己说这次调用失败了：服务器原样带回它的答复，外层仍是 `ok: true`。 */
export function appCallFailed(name: string, result: unknown): boolean {
  return (
    name === "computer_app_call" &&
    typeof result === "object" &&
    result !== null &&
    (result as { isError?: unknown }).isError === true
  );
}

/** 本机应用的答复里的文字部分。 */
export function appCallText(result: unknown): string | undefined {
  const { content } = (result ?? {}) as { content?: unknown };
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => (part as { text?: unknown } | null)?.text)
    .filter((part): part is string => typeof part === "string")
    .join("\n")
    .trim();
  return text || undefined;
}

/** 只看不动的几步：没等到结果就是没看成，再看一次也没有坏处，不说「不确定」。 */
const ONLY_LOOKS: ReadonlySet<string> = new Set([
  ...DESKTOP_READS,
  "computer_desktop_wait",
  "computer_desktop_clipboard_read",
  "computer_read",
  "computer_snapshot",
  "computer_screenshot",
  "computer_list_files",
  "computer_read_file",
  "computer_grep",
  "computer_glob",
  "computer_apps",
  "host_list_folders",
  "host_list_files",
  "host_read_file",
  "git_diff_summary",
]);

/** 在电脑、文件夹、仓库上动手，或者调用别家应用的一步：停下时请求可能已经到了那边。 */
const ACTS_ELSEWHERE = /^(computer_|host_|git_|mcp__|open_pull_request$)/;

/**
 * 服务端的一步到底做成了没有。
 *
 * 在 {@link toolResultFailed} 之外再认这几样，以前它们都画成打了勾的「在你电脑上点击了」：
 * - 自己的工具答 `ok: false`（连接器的答复是别人的格式，不在此列），或者本机应用说自己失败了；
 * - 审批服务说这一步没有执行（`Not done` / `Not run`），或者不知道结果；
 * - 这一步还没等到结果，服务就重启了、主人按了停止、或者时间到了。会改东西的，请求可能已经到了，说
 *   「没有成功」会让人再做一遍，所以算不知道；
 * - 电脑不在线，这一步只排了队：答的也是 `ok: true`，说的是收下了（`waitsForComputer`）；
 * - 桌面上动手的一步，只有答了 `ok: true`、或者主人自己做了，才算做了。它没做成时的答复有好几种
 *   说法（批准作废、电脑关着、断线、设备拒绝），以后还会多，所以认「做了」，不去数「没做」。
 *
 * 拒绝和 {@link toolResultFailed} 一样由 {@link refusalOf} 先认走。
 */
export function stepOutcome(
  name: string,
  result: string | undefined,
): StepOutcome {
  if (result === undefined) return "done";
  const answer = asText(result);
  if (answer === NO_ANSWER_YET) return "unanswered";
  const own = objectIn(answer);
  if (appCallFailed(name, own)) return "failed";
  if (name.startsWith("computer_") && waitsForComputer(own)) return "queued";
  const { ok, outcomeUnknown } = own ?? {};
  if (ok === true || doneByPerson(answer)) return "done";
  const error = bareError(answer);
  const mayHaveActed = !ONLY_LOOKS.has(name);
  if (error === CUT_OFF_BEFORE_START) return "failed";
  if (error === CUT_OFF_BY_STOP || error === CUT_OFF_BY_TIME)
    return mayHaveActed && ACTS_ELSEWHERE.test(name) ? "unknown" : "failed";
  if (
    error === CUT_OFF_BY_RESTART ||
    (error !== undefined && outcomeUnknown === true)
  )
    return mayHaveActed ? "unknown" : "failed";
  const notDone =
    toolResultFailed(result) ||
    saysNotCarriedOut(answer) ||
    isDesktopStep(name) ||
    (ok === false && !name.startsWith("mcp__") && !name.startsWith("acp/")) ||
    answer.trim() === NOT_DONE ||
    answer.trim() === OUTCOME_UNKNOWN ||
    answer.startsWith("Not done: ") ||
    answer.startsWith("Not run: ");
  if (!notDone) return "done";
  return mayHaveActed && saysOutcomeUnknown(answer) ? "unknown" : "failed";
}

/**
 * 没做成的一步，展开后给主人看的话：审批服务那句话的中文版；桌面上的一步、或者整条答复只有 `error`
 * 一句的，再把那一句从 JSON 里取出来；本机应用说的是它自己的话。别的答复原样返回，它可能还带着输出，
 * 不能只剩一句。排着队的、还没有结果的没有更多话。
 */
export function outcomeWords(
  name: string,
  outcome: StepOutcome,
  answer: string,
): string {
  if (outcome === "queued" || outcome === "unanswered") return "";
  if (outcome === "unknown")
    return name.startsWith("computer_") || name.startsWith("host_")
      ? UNKNOWN_FOR_PERSON
      : outcomeForPerson(OUTCOME_UNKNOWN);
  const own = objectIn(answer);
  if (appCallFailed(name, own)) return appCallText(own) ?? answer;
  const error = isDesktopStep(name) ? own?.error : bareError(answer);
  return outcomeForPerson(
    typeof error === "string" && error.trim() ? error : answer,
  );
}
