import {
  amountOf,
  CARD_ROOM,
  type Folded,
  type FoldRoom,
  foldList,
  foldText,
  listText,
} from "./approval-shown";
import { OFFER_CHECK_IN_TOOL } from "./check-in-offer";
import { OFFER_CONNECT_COMPUTER_TOOL } from "./connect-computer";
import { SHOW_APP_ACCESS_TOOL } from "./connect-prompt";
import {
  GIT_BRANCH_TOOL,
  GIT_COMMIT_TOOL,
  GIT_DIFF_SUMMARY_TOOL,
  OPEN_PULL_REQUEST_TOOL,
} from "./git-tools";
import {
  CHECK_VIDEO_TOOL,
  GENERATE_IMAGE_TOOL,
  GENERATE_VIDEO_TOOL,
} from "./media";
import { UPDATE_PLAN_TOOL } from "./plan";
import { RESEARCH_ROLE_LABELS, researchRoleOfTool } from "./research";
import { REFINE_SKILL_TOOL, SAVE_SKILL_TOOL } from "./self-skills";
import { SUBAGENT_TOOL } from "./subagent";
import { lowerFirst, nameInWords } from "./tool-name-words";
import { SEARCH_TOOLS } from "./tool-search";
import { WEB_CRAWL_TOOL, WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "./web-tools";

/**
 * A tool call, named the way the person watching would name it.
 *
 * The model is offered `mcp__notes__search_notes`, because a tool name has to be unique across every
 * server a Bot holds and has to survive two vendors both calling something `search`. None of that is
 * the reader's problem, and putting it on screen tells them how the thing is built rather than what
 * their Bot just did.
 *
 * ANY OTHER NAME IS PUT IN WORDS TOO, never drawn as it came. A line is drawn the moment a call
 * starts, before its arguments and before the app's own renderer for it may have loaded, so its name
 * is all there is to say. FOUND LIVE: a Bot first called `web_search`, a name it was never offered,
 * and its line read "web_search" until the real search joined it. A component the app draws
 * (`showBarChart`) reads "Show bar chart" while its renderer is not there yet, and a name with no
 * words in it reads as a tool being used.
 */
export type ToolName = {
  /** What was done, for the line itself. */
  label: string;
  /** Which server it was done against, muted beside the label. Absent for anything not MCP. */
  detail?: string;
};

/**
 * 外部员工的一步（`acp/<kind>`，服务器 `agents/acp/translate.ts` 起的名字）：按它是哪一类动作说一句中文，
 * 不把「acp/execute」这种协议名摆到对话里。
 */
const ACP_STEP_WORDS: Record<string, readonly [string, string]> = {
  read: ["正在读文件", "读了文件"],
  edit: ["正在改文件", "改了文件"],
  delete: ["正在删除文件", "删除了文件"],
  move: ["正在移动文件", "移动了文件"],
  search: ["正在搜索", "搜索了"],
  execute: ["正在运行命令", "运行了命令"],
  fetch: ["正在联网获取", "联网获取了内容"],
  think: ["正在想", "想了想"],
};

export function readToolName(name: string, running = false): ToolName {
  if (name.startsWith("acp/")) {
    const [doing, done] = ACP_STEP_WORDS[name.slice(4)] ?? [
      "正在做一步",
      "做了一步",
    ];
    return { label: running ? doing : done };
  }
  const own = ownToolLabel(name, running);
  if (own) return { label: own };
  const parts = name.split("__");
  if (parts.length < 3 || parts[0] !== "mcp")
    return {
      label:
        wordsOf(name).length > 0
          ? humanise(name)
          : running
            ? "正在使用工具"
            : "使用了工具",
    };

  const [, rawServer, ...rest] = parts;
  /*
   * XiongBao's own Routines app also carries a goal's tools for a conversation. They are the tools a
   * goal's run holds, so they read in its words, 「创建了目标」, and not "Create goal" beside
   * "routines".
   */
  if (rawServer === ROUTINES_APP) {
    const goal = ownToolLabel(rest.join("__"), running);
    if (goal) return { label: goal };
  }
  return appToolName(rawServer ?? "", rest.join("__"));
}

/** The key of XiongBao's own Routines app (`ALWAYS_ON_APP` on the server). */
const ROUTINES_APP = "routines";

/**
 * One app's tool, from its server key and the tool's own name: what `readToolName` reads out of an
 * `mcp__server__tool` name, and what an approval is asked about as `server/tool`.
 */
export function appToolName(server: string, tool: string): ToolName {
  const broker = brokeredApp(server);
  /*
   * Research is named for what it did, not for who did it. `web_search_exa` would read "Web search
   * exa", which tells the person which vendor this deployment buys search from and nothing about
   * their answer. Which provider is granted is an administrator's fact, on the Bot's access page.
   */
  const role = researchRoleOfTool(server, tool);
  if (role) return { label: RESEARCH_ROLE_LABELS[role] };
  /*
   * A BROKERED APP IS NAMED ONCE, AS THE APP, BESIDE THE ACTION. Composio publishes
   * `<APP>_<VERB>_<NOUN>`, so its app leads every action and reads as a vendor's prefix
   * ("Airtable list bases"). The action starts at the verb and the app is said once, in its own
   * name.
   */
  if (broker) {
    const appWords = wordsOf(broker);
    const toolWords = wordsOf(tool);
    const leads = appWords.every((word, index) => toolWords[index] === word);
    const action = leads ? toolWords.slice(appWords.length) : toolWords;
    return {
      label: nameInWords(
        action.length > 0 ? humanise(action.join(" ")) : humanise(tool),
      ),
      detail: connectorName(server),
    };
  }
  /*
   * A vendor that leads its own tool names with its name (`notion-fetch`) is named once, as the
   * app, beside the action, the way a brokered app is: "Fetch" on Notion, not "Notion fetch notion".
   */
  const serverLead = wordsOf(server);
  const toolLead = wordsOf(tool);
  if (
    toolLead.length > serverLead.length &&
    serverLead.every((word, index) => toolLead[index] === word)
  )
    return {
      label: nameInWords(humanise(toolLead.slice(serverLead.length).join(" "))),
      detail: connectorName(server),
    };
  const label = humanise(tool);

  /*
   * The server is dropped when the action already names it as the thing acted upon. Vendors name a
   * tool after the thing it acts on, so `mcp__notes__search_notes` would otherwise read "Search
   * notes notes" and `mcp__routines__create_routine` "Create routine routines", both of which look
   * like a bug rather than a label. A server key can itself be more than one word — `google-drive`,
   * `google_drive` — so it is split into words the same way `humanise` splits the tool name, each
   * singularised, and looked for as a contiguous run inside the label's words. Whole words in an
   * unbroken sequence, never a substring test: that is what let "Create routine routines" through in
   * the first place.
   *
   * `humanise` always puts the verb first, and that leading word is excluded from the search:
   * `mcp__posts__post_message` singularises its server to "post", which is also the tool's own verb,
   * so without this exclusion "Post message" would lose its "posts" attribution over a coincidence
   * with the verb rather than a naming of the server. Same shape for `mcp__lists__list_files`
   * against "List". Only the words after the verb describe what the action was taken on, so only
   * those are eligible to match the server.
   *
   * This does not, and cannot, catch every collision: `mcp__news__get_new_items` singularises "news"
   * to "new", which genuinely is the second word of "Get new items", so the server is still dropped
   * there. English plural heuristics cannot tell that "new" apart from the "new" in "news" — that is
   * a known limit of this rule, not a bug to chase with a word list.
   */
  const labelWords = label.toLowerCase().split(" ").map(singular);
  const wordsActedOn = labelWords.slice(1);
  const serverWords = wordsOf(server).map(singular);
  const named = containsPhrase(wordsActedOn, serverWords);
  const said = nameInWords(label);
  return named ? { label: said } : { label: said, detail: server };
}

/**
 * The connector a server key names, the way a person would say it: "google-drive" as "Google
 * Drive", and a broker's "composio-airtable" or "arcade-Gmail" as the app alone.
 */
export function connectorName(server: string): string {
  return wordsOf(brokeredApp(server) ?? server)
    .map((word) => word[0]?.toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * 给人看的「动作 + 地点」怎么拼成中文。这个文件里所有把动作和地点放在一起的地方都按这几条写：
 *
 * 1. 动作是中文（XiongBao 自己的动作，浏览器、电脑、文件夹）：地点在前，「在 {地点} 上{动作}」——
 *    「在 en.wikipedia.org 上点击链接「Python」」「在 en.wikipedia.org 上打开页面」。
 * 2. 动作是英文：第三方应用的工具名由 `appToolName`/`humanise` 从厂商标识符生成，本来就是英文，
 *    不翻；从标识符拼出来的其他动作名也一样。英文动作不塞进「在…上」里（「在 Gmail 上send email」
 *    读不通），而是「{动作}（{地点}）」——「send email（Gmail）」。中文动作和英文动作只按动作的
 *    第一个字分：以中文开头的是第 1 条，其余是第 2 条（{@link atPlace}）。
 * 3. 文件夹里的一个文件：先说动作和文件，文件夹放在括号里，「保存文件 todo.txt（在 share 中）」；
 *    对整个文件夹的动作（列出文件、执行命令），「执行命令（在 share 中）」。文件和文件夹的说法
 *    由 {@link inFolder} 统一给出，审批卡、步骤和活动记录读起来一样。
 * 4. 员工自己电脑上的文件，动作后面直接跟路径：「保存文件 /home/bot/todo.txt」。
 *
 * 中文和英文、数字、路径之间留一个半角空格；括号、引号用全角（「」（））。
 */

/**
 * What an approval asks to do and where, as its card says it: the action ("保存文件", or an app's
 * "send email") over the place ("Gmail", "todo.txt（在 share 中）") on a list, and
 * 「{员工} 想要{action}」 above it.
 *
 * An app's tool is asked about as `<app>/<tool>` on the app itself (`toolRef` and `scope` in
 * server/src/plugins/plugin-store/calls.ts), so it read "requests/get request on requests": the app's
 * key twice and the tool's raw name. It is named the way the conversation names the same call, the
 * action in words and the app by its name, so the card reads "get request（Requests）". Every other
 * action keeps the words it had: a computer's on the site or folder it acts on, a command on the
 * computer it runs on.
 */
export function approvalWords(action: {
  toolRef: string;
  scope: string;
  /** What the action is aimed at, as the server resolved it. A folder's carries its name. */
  target?: unknown;
  /** 这个人在该应用上的哪一个账号（他有多个时）：地点读作「Gmail 账号 dana@work.example」。 */
  account?: string;
  /** What the person's computer it is for is called, as in `approvalPhrase`. */
  computer?: string;
}): {
  action: string;
  place: string;
} {
  const {
    action: words,
    place,
    computer,
  } = onComputer(approvalParts(action), action.computer);
  return {
    action: words,
    place: computer ? `${place}（${computer}）` : place,
  };
}

/** Places that say only "the computer": the person's own by its name says as much, and which. */
const JUST_THE_COMPUTER = new Set(["workspace", "你的电脑"]);

/** Which computer an action is on, in its place's stead where that says no more, else beside it. */
function onComputer(
  parts: ReturnType<typeof approvalParts>,
  called: string | undefined,
): ReturnType<typeof approvalParts> & { computer?: string } {
  if (!called) return parts;
  return JUST_THE_COMPUTER.has(parts.place)
    ? { ...parts, place: `你的电脑${called}` }
    : { ...parts, computer: `电脑${called}` };
}

/**
 * What an approval waits on as one phrase, for a card's title and a task's waiting line, by the
 * rules above: "send email（Gmail）", 「在 example.com 上点击」, and a file as its step and its
 * Activity row name it, 「保存文件 todo.txt（在 share 中）」. A step on a whole folder is
 * 「执行命令（在 share 中）」. On one of the person's own computers it says which, as that is part of
 * what they allow: 「在 你的电脑「办公室」 上执行命令」, 「在 example.com 上点击（电脑「办公室」）」.
 */
export function approvalPhrase(action: {
  toolRef: string;
  scope: string;
  target?: unknown;
  /** 这个人在该应用上的哪一个账号（他有多个时）：地点读作「Gmail 账号 dana@work.example」。 */
  account?: string;
  /** 动作的效果（`share_private` 是「分享到群」检查）。 */
  effect?: string;
  /** What the person's computer it is for is called (`computerCalled`), as their page is given it. */
  computer?: string;
  /** The same, as it is saved with the request. */
  display?: { computer?: string };
}): string {
  const internal = internalPhrase(action);
  if (internal) return internal;
  const {
    action: words,
    place,
    form,
    computer,
  } = onComputer(
    approvalParts(action),
    action.computer ?? action.display?.computer,
  );
  if (form === "in")
    return `${words}（${[inFolder(undefined, place), computer].filter(Boolean).join("，")}）`;
  const phrase =
    form === "follows" ? `${words} ${place}` : atPlace(words, place);
  return computer ? `${phrase}（${computer}）` : phrase;
}

/** 外部员工（ACP）请求许可的动作，按 kind 说成中文。 */
const ACP_APPROVAL_WORDS: Record<string, string> = {
  read: "读文件",
  edit: "改文件",
  delete: "删除文件",
  move: "移动文件",
  search: "搜索",
  execute: "运行命令",
  fetch: "联网下载",
  think: "想一想",
  switch_mode: "切换工作模式",
};

/** 「分享到群」检查按要发到哪里说（`proactive/private-share.ts` 的 audience.kind）。 */
const SHARE_PLACES: Record<string, string> = {
  group: "把回答发到群里",
  channel: "把回答发到频道里",
  slack_channel: "把回答发到频道里",
  handoff: "把回答转给别人",
};

/**
 * 两种只有内部名字的审批，说成通俗中文，不带它们的 toolRef 和 scope：外部员工的 `acp/<kind>`（scope
 * 是规则的内部键），和「分享到群」检查（按效果认，内部名字只认它的后半段）。卡片标题、Slack/Teams 卡片
 * 和拒绝后的回复都从这里拿这句话，所以这些名字以前会原样出现在三处。
 */
function internalPhrase(action: {
  toolRef: string;
  target?: unknown;
  effect?: string;
}): string | null {
  if (action.toolRef.startsWith("acp/"))
    return ACP_APPROVAL_WORDS[action.toolRef.slice(4)] ?? "执行一个操作";
  if (
    action.effect === "share_private" ||
    action.toolRef.endsWith("/share_private_information")
  ) {
    const kind =
      action.target && typeof action.target === "object"
        ? (action.target as { kind?: unknown }).kind
        : undefined;
    const where =
      (typeof kind === "string" ? SHARE_PLACES[kind] : undefined) ??
      "把回答发给别人";
    return `${where}（可能含私人信息）`;
  }
  return null;
}

/**
 * An action at a place: 「在 {place} 上{action}」 when the action is in Chinese, and
 * "{action}（{place}）" when it is a name made from an English identifier (rule 2 above).
 */
function atPlace(action: string, place: string): string {
  return /^[　-鿿＀-￯]/.test(action)
    ? `在 ${place} 上${action}`
    : `${action}（${place}）`;
}

/**
 * The action, the place, and how the two are joined: `at` a site, an app or a computer; `in` a whole
 * folder (the place is the folder's name); or a place that `follows` the action as it is, a file
 * already said with its folder or a path.
 */
function approvalParts(action: {
  toolRef: string;
  scope: string;
  target?: unknown;
  account?: string;
}): { action: string; place: string; form: "at" | "in" | "follows" } {
  const slash = action.toolRef.indexOf("/");
  const app = action.toolRef.slice(0, slash);
  if (slash > 0 && app === action.scope) {
    const { label } = appToolName(app, action.toolRef.slice(slash + 1));
    /*
     * 哪个账号：这个人在该应用上有不止一个账号时，卡片要说清楚问的是哪一个，
     * 「send email（Gmail 账号 dana@work.example）」。只有一个账号时没有什么要区分的，读法不变。
     */
    const account = action.account?.trim();
    return {
      action: lowerFirst(label),
      place: account
        ? `${connectorName(app)} 账号 ${account}`
        : connectorName(app),
      form: "at",
    };
  }
  /*
   * A browser action on the site it acts on, with the control it presses when the page named one:
   * 「在 en.wikipedia.org 上点击链接「Python」」. Activity said "Approve computer_click".
   */
  const browser = browserAction(action.toolRef, action.target);
  if (browser) return { action: browser, place: action.scope, form: "at" };
  /*
   * A computer's or a folder's own action in the words its step and its Activity row use. The card
   * said "write file on todo.txt in share" above a step that read "Save a file todo.txt in share".
   * One with no words of its own keeps the words of its identifier, in English (rule 2 above).
   */
  const own = ownToolAttempt(action.toolRef.replace(/^host\//, "host_"));
  const words = own
    ? lowerFirst(own)
    : action.toolRef.replace(/^computer_|^host\//, "").replaceAll("_", " ");
  /*
   * A folder on the person's computer by the name Settings > Computer shows. Its scope is the id
   * XiongBao gave the grant, which kept a rule saved from the card on that grant, and read on the
   * card as "write file on host-grant-15407-1794112361547002000".
   */
  if (action.toolRef.startsWith("host/")) {
    const file = folderFile(action.target);
    const folder = folderName(action.target);
    // 「保存文件 todo.txt（在 share 中）」；a command or a listing is in the folder itself.
    if (file)
      return {
        action: words,
        place: inFolder(file, folder) ?? file,
        form: "follows",
      };
    if (folder) return { action: words, place: folder, form: "in" };
  }
  // The owner's own desktop: the program the window is of (`desktop/<process>`), or the computer.
  if (action.toolRef.startsWith("computer_desktop_"))
    return {
      action: words,
      place: action.scope
        .replace(/^desktop\//, "")
        .replace(/^desktop$/, "你的电脑"),
      form: "at",
    };
  // A file on the Bot's own computer by its path, as its step names it, not the folder it is in.
  const path = computerFile(action.target);
  if (path) return { action: words, place: path, form: "follows" };
  return { action: words, place: action.scope, form: "at" };
}

/** Handles the model cites and the run carries, which name nothing a person could check. */
const INTERNAL_ARGS = new Set([
  "ref",
  "snapshotId",
  "windowId",
  "toolCallId",
  "signal",
]);

/**
 * An action's arguments without those handles, for its card. Only a computer's or a folder's own actions
 * carry them: to an app, `ref` is an argument like any other, such as the branch it writes to.
 */
export function listedArgs(action: {
  toolRef: string;
  args: unknown;
}): unknown {
  const { args } = action;
  if (!/^(?:computer_|host\/)/.test(action.toolRef)) return args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  return Object.fromEntries(
    Object.entries(args).filter(([key]) => !INTERNAL_ARGS.has(key)),
  );
}

/**
 * What an approval would send, as labelled lines for its card: "Text: hello", "To: sam@example.test".
 * 标签由参数名生成（`wordsOf`），和应用工具名一样保持英文，不翻；值里的是/否写成中文。
 * The card showed the arguments as JSON, and a click read `{ "ref": "f3e43", "snapshotId": 4 }`, two
 * handles to a page snapshot nobody can see. Those are left out before it comes here (`listedArgs`), so
 * a click has nothing to add to its title and shows no lines at all. Everything else stays whole: nobody
 * allows what they were not shown. An argument that is null is one too, as that can take away what was
 * there (a link's end date): those are named in one line of their own, for a model also writes null where
 * it has nothing to say.
 * A line too long to lay out at once also carries what to show first and how much that leaves out
 * (`folded`, by `room`), for the surface to draw with a way to the rest.
 */
export function approvalDetails(
  args: unknown,
  room: FoldRoom = CARD_ROOM,
): ApprovalLine[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const empty: string[] = [];
  const lines: ApprovalLine[] = Object.entries(args).flatMap(([key, value]) => {
    if (value === undefined) return [];
    if (value === null) {
      empty.push(labelOf(key));
      return [];
    }
    const text =
      typeof value === "string"
        ? value
        : typeof value === "boolean"
          ? value
            ? "是"
            : "否"
          : typeof value === "number"
            ? String(value)
            : Array.isArray(value)
              ? listText(value)
              : JSON.stringify(value, null, 2);
    const folded = Array.isArray(value)
      ? foldList(value, room)
      : foldText(text, room);
    return [
      { label: labelOf(key), value: text, ...(folded ? { folded } : {}) },
    ];
  });
  if (empty.length === 0) return lines;
  const value = empty.join("、");
  const folded = foldText(value, room);
  return [
    ...lines,
    { label: "写明为空", value, ...(folded ? { folded } : {}) },
  ];
}

/** An argument's name as a card's label: "expires_at" reads "Expires at". */
function labelOf(key: string): string {
  const words = wordsOf(key)
    .map((word) => ACRONYMS[word] ?? word)
    .join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

export type ApprovalLine = { label: string; value: string; folded?: Folded };

/** How many of an action's lines a surface that does not show them names one by one. */
const NAMED_LINES = 6;
/** Words in the name of an argument that says who or where an action goes to. */
const RECIPIENT_WORDS = new Set([
  "to",
  "cc",
  "bcc",
  "recipient",
  "recipients",
  "receiver",
  "receivers",
  "channel",
  "channels",
  "chat",
  "conversation",
]);

/**
 * What an action carries, by name and amount and not what it says: 「To 25 人、Subject 7 字、Body 1320 字」,
 * 「命令 2240 字」. For a surface that asks with no room for the content, a chat app's card or a phone's
 * notification, to say what it leaves out. Who it goes to comes first, whatever order the arguments are
 * in: past the sixth they are only counted. Undefined where there is nothing to leave out, as for a click.
 * `args` is the same masked copy `approvalContent` takes.
 */
export function approvalAmounts(action: {
  toolRef: string;
  args: unknown;
}): string | undefined {
  const args = listedArgs(action);
  if (!args || typeof args !== "object" || Array.isArray(args))
    return undefined;
  const command = (args as { command?: unknown }).command;
  if (COMMAND_TOOLS.has(action.toolRef) && typeof command === "string")
    return `命令 ${amountOf(command)}`;
  const named = Object.entries(args).flatMap(([key, value]) => {
    if (action.toolRef.startsWith("host/") && FOLDER_HANDLES.has(key))
      return [];
    if (value === undefined) return [];
    const recipient = wordsOf(key).some((word) => RECIPIENT_WORDS.has(word));
    // An empty Bcc goes to nobody.
    if (
      recipient &&
      (Array.isArray(value)
        ? value.length === 0
        : value === "" || value === null)
    )
      return [];
    const label = labelOf(key);
    const name = label.length > 24 ? `${label.slice(0, 23)}…` : label;
    if (value === null) return [{ rank: 2, said: `${name} 为空` }];
    const counted = typeof value === "string" || typeof value === "object";
    return [
      {
        rank: recipient ? 0 : 1,
        said: counted ? `${name} ${amountOf(value)}` : name,
      },
    ];
  });
  if (named.length === 0) return undefined;
  const said = named
    .sort((a, b) => a.rank - b.rank)
    .slice(0, NAMED_LINES)
    .map((line) => line.said)
    .join("、");
  return named.length > NAMED_LINES ? `${said}等 ${named.length} 项` : said;
}

/**
 * What an approval would do, as every surface that asks shows it before anyone decides: the card in
 * the conversation, the approvals list and the detail page (online audit P1, readable command
 * approvals). A command is its own text, where it runs (only a folder's is known) and how long it
 * may take; the card's title only says 「执行命令（在 workspace 中）」, and the command itself showed only once the step was
 * refused. Anything else is its arguments as labelled lines (`approvalDetails`).
 *
 * `args` is what the server sent, already masked (`approvalArgsPreview`); nothing here un-masks or
 * edits it. A folder action's own handles (the grant, who asked, which Bot) are left out: they name
 * nothing a person approves.
 */
export type ApprovalContent =
  | {
      kind: "command";
      command: string;
      where?: string;
      /** A folder command's access: read-only unless it asked to write (`writable`). */
      access?: string;
      timeout?: string;
    }
  | { kind: "fields"; fields: ApprovalLine[] };

const COMMAND_TOOLS = new Set(["computer_run_command", "host/run_command"]);
const FOLDER_HANDLES = new Set(["grantId", "actorId", "botId"]);

export function approvalContent(action: {
  toolRef: string;
  scope: string;
  args: unknown;
  target?: unknown;
  /** What the person's computer it is for is called, as in `approvalPhrase`. */
  computer?: string;
}): ApprovalContent | null {
  const listed = listedArgs(action);
  const args =
    listed && typeof listed === "object" && !Array.isArray(listed)
      ? (listed as Record<string, unknown>)
      : undefined;
  const folder = action.toolRef.startsWith("host/");
  if (
    COMMAND_TOOLS.has(action.toolRef) &&
    typeof args?.command === "string" &&
    args.command.trim()
  ) {
    const timeout = timeoutWords(args.timeoutMs);
    return {
      kind: "command",
      command: args.command,
      /*
       * A folder's command says where it runs, and one on the person's own computer which that is.
       * Any other `computer_run_command` runs on the Bot's own computer, on a paired one, or in a
       * project's folder, and its approval (scope "workspace") does not say which: no place beats a
       * wrong one.
       */
      ...(folder
        ? {
            where: folderPlace(action.target),
            access: args.writable === true ? "可以修改文件夹里的文件" : "只读",
          }
        : action.computer
          ? { where: `你的电脑${action.computer}` }
          : {}),
      ...(timeout ? { timeout } : {}),
    };
  }
  const shown = folder
    ? Object.fromEntries(
        Object.entries(args ?? {}).filter(([key]) => !FOLDER_HANDLES.has(key)),
      )
    : args;
  const fields = [
    ...(action.computer ? [{ label: "电脑", value: action.computer }] : []),
    ...(shown ? approvalDetails(shown) : []),
  ];
  return fields.length > 0 ? { kind: "fields", fields } : null;
}

/** 「你电脑上的文件夹「工作资料」里的 reports」: the folder by its name, and the sub-folder if any. */
function folderPlace(target: unknown): string {
  const name = folderName(target);
  const inside = folderFile(target);
  const folder = name ? `你电脑上的文件夹「${name}」` : "你电脑上的文件夹";
  return inside ? `${folder}里的 ${inside}` : folder;
}

/** 「5 分钟」「90 秒」 for a command's own limit; undefined when it set none. */
function timeoutWords(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return undefined;
  if (value % 60_000 === 0) return `${value / 60_000} 分钟`;
  return `${Math.round(value / 1000)} 秒`;
}

/** Argument words a person reads in capitals. */
const ACRONYMS: Record<string, string> = { url: "URL", id: "ID" };

/**
 * A saved approval rule's title, in the words its approval card used for the action it covers:
 * 「点击」, "Send email（Gmail）", 「Gmail 上的任何操作」. The list titled each rule by its tool id
 * ("computer_click", "mcp/gmail/*"). `place` is true when the title already names where the rule
 * applies, so the line under it need not say "composio-gmail" again. A pattern a person typed
 * that matches several actions some other way is kept as they wrote it.
 */
export function ruleTitle(rule: { toolRef: string; scope: string }): {
  title: string;
  place: boolean;
} {
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  if (rule.toolRef === "*") return { title: ANY_ACTION, place: false };
  if (rule.toolRef === "host/*")
    return { title: "你的文件夹中的任何操作", place: false };
  const ref = rule.toolRef.replace(/^mcp\//, "");
  const slash = ref.indexOf("/");
  if (slash > 0 && !ref.startsWith("host/")) {
    const app = ref.slice(0, slash);
    const tool = ref.slice(slash + 1);
    if (app.includes("*")) return { title: rule.toolRef, place: false };
    const named = rule.scope === "*" || rule.scope === app;
    if (tool === "*")
      return { title: `${connectorName(app)} 上的任何操作`, place: named };
    if (tool.includes("*")) return { title: rule.toolRef, place: false };
    const { action, place } = approvalWords({ toolRef: ref, scope: app });
    return { title: atPlace(upper(action), place), place: named };
  }
  if (ref.includes("*")) return { title: rule.toolRef, place: false };
  return {
    title: upper(approvalWords({ toolRef: ref, scope: rule.scope }).action),
    place: false,
  };
}

const ANY_ACTION = "任何操作";

/**
 * A saved rule by one whole name, place and all: 「在 chat.example.com 上点击」, 「Gmail 上的任何操作」. Two
 * rules for one action on two sites share a {@link ruleTitle}, so wherever a rule is named away from
 * its own row (what was just taken back, what still covers it) the title alone would not say which.
 */
export function ruleName(rule: { toolRef: string; scope: string }): string {
  const { title, place } = ruleTitle(rule);
  if (place || rule.scope === "*") return title;
  return title === ANY_ACTION
    ? `${rule.scope} 上的${ANY_ACTION}`
    : atPlace(title, rule.scope);
}

/** What a browser action asks to do, said as its step says it. */
const BROWSER_ACTIONS: Record<string, string> = {
  computer_navigate: "打开页面",
  computer_click: "点击",
  computer_type: "填写字段",
  computer_key: "按下按键",
  computer_scroll: "滚动页面",
};

/** A page control's role in the words a person uses for it. */
const CONTROL_WORDS: Record<string, string> = {
  link: "链接",
  button: "按钮",
  checkbox: "复选框",
  radio: "选项",
  option: "选项",
  tab: "标签页",
  menuitem: "菜单项",
  switch: "开关",
  textbox: "输入框",
  searchbox: "搜索框",
  combobox: "下拉列表",
};

/**
 * A browser action in words, naming the control it presses from the label the server resolved
 * (`target.element`), never the ref and snapshot the model cited. Undefined for any other action.
 */
function browserAction(toolRef: string, target: unknown): string | undefined {
  const base = BROWSER_ACTIONS[toolRef];
  if (!base) return undefined;
  const element =
    target && typeof target === "object"
      ? (target as { element?: { role?: unknown; name?: unknown } }).element
      : undefined;
  const name =
    typeof element?.name === "string"
      ? element.name.replace(/\s+/g, " ").trim()
      : "";
  const role =
    typeof element?.role === "string" ? CONTROL_WORDS[element.role] : undefined;
  // 「点击链接「Python」」「点击按钮」「填写「搜索」」。
  if (toolRef === "computer_click") {
    if (name) return `点击${role ?? ""}「${clipName(name)}」`;
    return role ? `点击${role}` : base;
  }
  if (toolRef === "computer_type" && name) return `填写「${clipName(name)}」`;
  return base;
}

/** A control's label, short enough for a title. */
function clipName(name: string): string {
  const chars = Array.from(name);
  return chars.length > 60 ? `${chars.slice(0, 59).join("")}…` : name;
}

/** The path a file action on the Bot's own computer names (`target.filePath`), or undefined. */
function computerFile(target: unknown): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const { filePath } = target as { filePath?: unknown };
  return typeof filePath === "string" && filePath.trim() ? filePath : undefined;
}

/**
 * A file and the folder on the person's computer it is in, said the same way on the approval card,
 * on the step and in Activity: 「todo.txt（在 share 中）」. A step on the whole folder (a listing, a
 * command) is 「在 share 中」. Undefined when neither is known.
 */
export function inFolder(
  file: string | undefined,
  folder: string | undefined,
): string | undefined {
  if (file && folder) return `${file}（在 ${folder} 中）`;
  if (folder) return `在 ${folder} 中`;
  return file || undefined;
}

/** The file a folder action's target names, or undefined for the folder itself. */
function folderFile(target: unknown): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const { relativePath } = target as { relativePath?: unknown };
  return typeof relativePath === "string" &&
    relativePath.trim() &&
    relativePath !== "."
    ? relativePath
    : undefined;
}

/** The name of the folder a folder action's target names, or undefined. */
function folderName(target: unknown): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const { displayName } = target as { displayName?: unknown };
  return typeof displayName === "string" && displayName.trim()
    ? displayName
    : undefined;
}

type OwnTool = {
  running: string;
  done: string;
  /**
   * What was asked for, for a step that was blocked: 「保存文件」, not 「保存了文件」. A blocked
   * step did not happen, so its line says what was tried. Without it the line keeps `done`.
   */
  attempted?: string;
  /**
   * The argument naming what the step acted on, said beside its words: a file's path, what a search
   * looked for (a file pattern; a web search's words, quoted 「…」), a page's address.
   */
  subject?: "path" | "pattern" | "query" | "url";
  /**
   * What it was given and what it answered were both written for the model (a tool search's query
   * and limit), so its step in a folded group says what it did and does not open.
   */
  answersTheModel?: true;
};

/** A goal's tools, under the names they are offered as. */
function goalTools(names: {
  create: string;
  list: string;
  update: string;
  report: string;
  run: string;
  pause: string;
  resume: string;
  complete: string;
}): Record<string, OwnTool> {
  return {
    [names.create]: { running: "正在创建目标", done: "创建了目标" },
    [names.list]: { running: "正在查看目标", done: "查看了目标" },
    [names.update]: { running: "正在更新目标", done: "更新了目标" },
    [names.report]: {
      running: "正在记录进展",
      done: "记录了进展",
    },
    [names.run]: { running: "正在启动目标", done: "启动了目标" },
    [names.pause]: { running: "正在暂停目标", done: "暂停了目标" },
    [names.resume]: { running: "正在恢复目标", done: "恢复了目标" },
    [names.complete]: {
      running: "正在把目标标记为已完成",
      done: "把目标标记为已完成",
    },
  };
}

/**
 * The tools XiongBao itself offers a Bot, named in words somebody chose.
 *
 * These are not MCP names, so nothing above rewrites them, and the bare identifier is what a line
 * would otherwise say: "show_app_access", shimmering, while the Bot works out what an app is for the
 * person. Named twice, for the moment and for afterwards, because a line is drawn while it runs AND
 * left on screen once done.
 *
 * EVERY ONE OF THEM, including those the app draws a card for. A card is the usual picture, but the
 * same call is also a step inside a subtask, a line in a conversation opened where its card is not
 * registered, and a line in a run with no browser at all. `server/tests/built-in-tool-labels.test.ts`
 * reads every tool XiongBao registers and fails on one missing here.
 *
 * 中文时态：`running` 用进行时（「正在保存文件」），`done` 用完成时（「保存了文件」），`attempted`
 * 写尝试做什么（「保存文件」），被拦下时拼成「已拦截：保存文件」。术语跟 app 一致：Bot 叫员工，
 * Goal 叫目标，check-in 叫主动巡检，notebooks 叫知识库。
 */
const OWN_TOOLS: Record<string, OwnTool> = {
  [SHOW_APP_ACCESS_TOOL]: {
    running: "正在查看应用权限",
    done: "查看了应用权限",
    answersTheModel: true,
  },
  [OFFER_CONNECT_COMPUTER_TOOL]: {
    running: "正在准备连接电脑",
    done: "问了要不要连接电脑",
    answersTheModel: true,
  },
  [SEARCH_TOOLS]: {
    running: "正在查找工具",
    done: "查找了工具",
    answersTheModel: true,
  },

  // Bringing someone else in.
  ask_person: { running: "正在问你", done: "问了你" },
  message_bot: { running: "正在问另一位员工", done: "问了另一位员工" },
  [SUBAGENT_TOOL]: { running: "正在处理子任务", done: "处理了子任务" },
  // Its own plan for the work, written before it starts and ticked off as it goes.
  [UPDATE_PLAN_TOOL]: { running: "正在更新计划", done: "更新了计划" },
  // Writing down a skill of its own, and correcting or reading it back later (期 2). Not the browser's `save_skill`.
  [SAVE_SKILL_TOOL]: { running: "正在记下一条技能", done: "记下了一条技能" },
  [REFINE_SKILL_TOOL]: {
    running: "正在查看或修正技能",
    done: "查看或修正了技能",
  },
  // Git in its own workspace, and a pull request through the connector (期 4).
  [GIT_BRANCH_TOOL]: {
    running: "正在处理分支",
    done: "处理了分支",
    attempted: "处理分支",
  },
  [GIT_COMMIT_TOOL]: {
    running: "正在提交代码",
    done: "提交了代码",
    attempted: "提交代码",
  },
  [GIT_DIFF_SUMMARY_TOOL]: {
    running: "正在查看改动摘要",
    done: "查看了改动摘要",
    attempted: "查看改动摘要",
  },
  [OPEN_PULL_REQUEST_TOOL]: {
    running: "正在开 Pull Request",
    done: "开了 Pull Request",
    attempted: "开 Pull Request",
  },
  // The web: searching it, reading one page, crawling a site (期五 B).
  [WEB_SEARCH_TOOL]: {
    running: "正在搜索",
    done: "搜索了",
    attempted: "搜索",
    subject: "query",
  },
  [WEB_FETCH_TOOL]: {
    running: "正在读网页",
    done: "读了网页",
    attempted: "读网页",
    subject: "url",
  },
  [WEB_CRAWL_TOOL]: {
    running: "正在爬取网站",
    done: "爬取了网站",
    attempted: "爬取网站",
    subject: "url",
  },
  // Pictures and videos it makes for the person (`server/src/media/tools.ts`).
  [GENERATE_IMAGE_TOOL]: { running: "正在生成图片", done: "生成了图片" },
  [GENERATE_VIDEO_TOOL]: { running: "正在生成视频", done: "提交了视频" },
  [CHECK_VIDEO_TOOL]: { running: "正在取视频", done: "查看了视频进度" },
  // A voice conversation handing what was said to the Bot behind it.
  ask_agent: { running: "正在问员工", done: "问了员工" },
  // Carrying a tracked piece of work: taking it on, handing it in, asking for more time.
  accept_task: { running: "正在接下这件活", done: "接下了这件活" },
  deliver_task: { running: "正在交付", done: "交付了成果" },
  request_extension: { running: "正在申请延期", done: "申请了延期" },

  // Skills: the ones a person writes with it.
  list_skills: {
    running: "正在查看已有技能",
    done: "查看了已有技能",
  },
  read_skill: { running: "正在读取技能", done: "读取了技能" },
  list_skill_tools: {
    running: "正在查看可用工具",
    done: "查看了可用工具",
  },
  save_skill: { running: "正在提议新技能", done: "提议了新技能" },

  /*
   * Drawing a generated interface in the conversation. The runtime offers it, not an XiongBao
   * registration, so `built-in-tool-labels.test.ts` cannot find it; its words go here by hand.
   */
  render_ui: { running: "正在绘制界面", done: "绘制了界面" },

  // Making a Bot from a conversation.
  list_bots: {
    running: "正在查看已有员工",
    done: "查看了已有员工",
  },
  read_bot: {
    running: "正在读取员工的指令",
    done: "读取了员工的指令",
  },
  list_bot_skills: {
    running: "正在查看可用技能",
    done: "查看了可用技能",
  },
  save_bot: { running: "正在提议新员工", done: "提议了新员工" },

  // Its memory of you.
  recall_personal_memory: {
    running: "正在查看关于你的记忆",
    done: "查看了关于你的记忆",
  },
  remember_personal_fact: {
    running: "正在保存记忆",
    done: "保存了记忆",
  },
  save_observed_memory: {
    running: "正在记下关于你的事",
    done: "记下了关于你的事",
  },
  form_memory: {
    running: "正在记下关于你的事",
    done: "记下了关于你的事",
  },
  forget_personal_memory: {
    running: "正在忘掉一条记忆",
    done: "忘掉了一条记忆",
  },

  // Follow-ups, check-ins and next steps.
  schedule_follow_up: {
    running: "正在安排跟进",
    done: "安排了跟进",
  },
  list_follow_ups: {
    running: "正在查看跟进",
    done: "查看了跟进",
  },
  cancel_follow_up: {
    running: "正在取消跟进",
    done: "取消了跟进",
  },
  update_heartbeat_checklist: {
    running: "正在更新心跳清单",
    done: "更新了心跳清单",
  },
  read_attachment: {
    running: "正在读取早先的附件",
    done: "读取了早先的附件",
  },
  search_conversation: {
    running: "正在查找早前对话的原话",
    done: "查找了早前对话的原话",
  },
  [OFFER_CHECK_IN_TOOL]: {
    running: "正在提议主动巡检",
    done: "提议了主动巡检",
  },
  suggest_next_step: {
    running: "正在建议下一步",
    done: "建议了下一步",
  },
  clear_next_step: {
    running: "正在清除下一步",
    done: "清除了下一步",
  },

  // Goals. The `*_responsibility` names are what a goal's tools were called before they said goal,
  // kept so the steps in a conversation recorded then still read as words.
  ...goalTools({
    create: "create_goal",
    list: "list_goals",
    update: "update_goal",
    report: "report_goal_progress",
    run: "run_goal",
    pause: "pause_goal",
    resume: "resume_goal",
    complete: "complete_goal",
  }),
  ...goalTools({
    create: "create_responsibility",
    list: "list_responsibilities",
    update: "update_responsibility",
    report: "report_responsibility_progress",
    run: "run_responsibility",
    pause: "pause_responsibility",
    resume: "resume_responsibility",
    complete: "complete_responsibility",
  }),

  // The browser. A folded group names these steps in the same words (`browser-activity.ts`).
  computer_navigate: { running: "正在打开页面", done: "打开了页面" },
  computer_read: { running: "正在读取页面", done: "读取了页面" },
  computer_snapshot: { running: "正在查看页面结构", done: "查看了页面结构" },
  computer_click: { running: "正在点击页面", done: "点击了页面" },
  computer_type: { running: "正在填写字段", done: "填写了字段" },
  computer_key: { running: "正在按键", done: "按了按键" },
  computer_scroll: { running: "正在滚动页面", done: "滚动了页面" },
  computer_screenshot: {
    running: "正在截屏",
    done: "截了屏",
  },

  // The Bot's computer, and folders on yours. The same action reads the same on either.
  computer_list_files: {
    running: "正在列出文件",
    done: "列出了文件",
    attempted: "列出文件",
  },
  computer_read_file: {
    running: "正在读取文件",
    done: "读取了文件",
    attempted: "读取文件",
    subject: "path",
  },
  computer_write_file: {
    running: "正在保存文件",
    done: "保存了文件",
    attempted: "保存文件",
    subject: "path",
  },
  computer_run_command: {
    running: "正在执行命令",
    done: "执行了命令",
    attempted: "执行命令",
  },
  // The coding tools (期五): a passage of a file replaced, a content search, a search by name.
  computer_edit_file: {
    running: "正在修改文件",
    done: "修改了文件",
    attempted: "修改文件",
    subject: "path",
  },
  computer_grep: {
    running: "正在搜索文件内容",
    done: "搜索了文件内容",
    attempted: "搜索文件内容",
    subject: "pattern",
  },
  computer_glob: {
    running: "正在按名称查找文件",
    done: "按名称查找了文件",
    attempted: "按名称查找文件",
    subject: "pattern",
  },
  host_list_folders: {
    running: "正在查看你的文件夹",
    done: "查看了你的文件夹",
    attempted: "查看你的文件夹",
  },
  host_list_files: {
    running: "正在列出文件",
    done: "列出了文件",
    attempted: "列出文件",
  },
  host_read_file: {
    running: "正在读取文件",
    done: "读取了文件",
    attempted: "读取文件",
    subject: "path",
  },
  host_write_file: {
    running: "正在保存文件",
    done: "保存了文件",
    attempted: "保存文件",
    subject: "path",
  },
  host_run_command: {
    running: "正在执行命令",
    done: "执行了命令",
    attempted: "执行命令",
  },

  // Apps and windows on the person's own paired computer.
  computer_apps: {
    running: "正在查看你电脑上的应用",
    done: "查看了你电脑上的应用",
  },
  computer_app_call: {
    running: "正在使用你电脑上的应用",
    done: "使用了你电脑上的应用",
    attempted: "使用你电脑上的应用",
  },
  computer_app_enable: {
    running: "正在开启你电脑上的应用",
    done: "开启了你电脑上的应用",
    attempted: "开启你电脑上的应用",
  },
  computer_desktop_windows: {
    running: "正在查看你电脑上的窗口",
    done: "查看了你电脑上的窗口",
  },
  computer_desktop_snapshot: {
    running: "正在读取你电脑上的窗口",
    done: "读取了你电脑上的窗口",
    attempted: "读取你电脑上的窗口",
  },
  computer_desktop_wait: {
    running: "正在等你电脑上的窗口",
    done: "等了你电脑上的窗口",
    attempted: "等你电脑上的窗口",
  },
  computer_desktop_click: {
    running: "正在你电脑上点击",
    done: "在你电脑上点击了",
    attempted: "点击",
  },
  computer_desktop_click_at: {
    running: "正在你电脑上点击",
    done: "在你电脑上点击了",
    attempted: "按截图位置点击",
  },
  computer_desktop_type: {
    running: "正在你电脑上输入文字",
    done: "在你电脑上输入了文字",
    attempted: "输入文字",
  },
  computer_desktop_key: {
    running: "正在你电脑上按键",
    done: "在你电脑上按了键",
    attempted: "按键",
  },
  computer_desktop_scroll: {
    running: "正在你电脑上滚动",
    done: "在你电脑上滚动了",
    attempted: "滚动",
  },
  computer_desktop_drag: {
    running: "正在你电脑上拖动",
    done: "在你电脑上拖动了",
    attempted: "拖动",
  },
  computer_desktop_focus: {
    running: "正在切换你电脑上的窗口",
    done: "切换了你电脑上的窗口",
    attempted: "切到前台",
  },
  computer_desktop_launch: {
    running: "正在启动你电脑上的程序",
    done: "启动了你电脑上的程序",
    attempted: "启动程序",
  },
  computer_desktop_clipboard_read: {
    running: "正在读取你电脑的剪贴板",
    done: "读取了你电脑的剪贴板",
    attempted: "读取剪贴板",
  },
  computer_desktop_clipboard_write: {
    running: "正在写入你电脑的剪贴板",
    done: "写入了你电脑的剪贴板",
    attempted: "写入剪贴板",
  },

  // Asking an admin for an app the Bot cannot use yet (migration 0153).
  request_app_access: {
    running: "正在申请使用应用",
    done: "申请了使用应用",
  },

  // Writing a project's wiki (项目说明书), in the unattended rounds that generate it.
  plan_project_wiki: {
    running: "正在规划项目说明书",
    done: "规划了项目说明书",
  },
  write_project_wiki_page: {
    running: "正在写说明书页",
    done: "写了说明书页",
  },
  read_project_wiki: {
    running: "正在读项目说明书",
    done: "读了项目说明书",
  },
  search_project_wiki: {
    running: "正在搜索项目说明书",
    done: "搜索了项目说明书",
  },
  note_project_lesson: {
    running: "正在记项目经验",
    done: "记了一条项目经验",
  },

  // Notebooks the person let the Bot read.
  list_knowledge: { running: "正在查看知识库", done: "查看了知识库" },
  search_knowledge: {
    running: "正在搜索知识库",
    done: "搜索了知识库",
  },

  // Asking the person, from the computer.
  computer_request_help: {
    running: "正在向你求助",
    done: "向你求助了",
  },
  computer_request_secret: {
    running: "正在等你填写字段",
    done: "已请你填写字段",
  },
  computer_request_sign_in: {
    running: "正在等你登录",
    done: "已请你登录",
  },
  report_refusal: {
    running: "正在记录被拒绝的请求",
    done: "记录了被拒绝的请求",
  },
};

/** One of XiongBao's own tools in words, or null for any other name. */
export function ownToolLabel(name: string, running = false): string | null {
  const own = Object.hasOwn(OWN_TOOLS, name) ? OWN_TOOLS[name] : undefined;
  if (!own) return null;
  return running ? own.running : own.done;
}

/**
 * What one of XiongBao's own steps asked for, for a step that was blocked and so did not happen, or
 * null when it has no words of its own for that.
 */
export function ownToolAttempt(name: string): string | null {
  const own = Object.hasOwn(OWN_TOOLS, name) ? OWN_TOOLS[name] : undefined;
  return own?.attempted ?? null;
}

/**
 * What one of XiongBao's own steps acted on, read from its arguments (a JSON string while it streams,
 * or already parsed): the file a file step read or saved. Undefined for any other step, and for
 * arguments not yet complete.
 */
export function ownToolSubject(
  name: string,
  args: unknown,
): string | undefined {
  const own = Object.hasOwn(OWN_TOOLS, name) ? OWN_TOOLS[name] : undefined;
  if (!own?.subject) return undefined;
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object") return undefined;
  const subject = (value as Record<string, unknown>)[own.subject];
  if (typeof subject !== "string" || !subject.trim()) return undefined;
  return own.subject === "query" ? `「${subject.trim()}」` : subject.trim();
}

/** Whether a step's arguments and answer were written for the model and are not shown to the person. */
export function answersTheModel(name: string): boolean {
  return (
    Object.hasOwn(OWN_TOOLS, name) && OWN_TOOLS[name]?.answersTheModel === true
  );
}

/**
 * The app behind a brokered server key, or null for a server this deployment dials itself.
 *
 * A brokered server is keyed `<broker>-<app>` — `composio-gmail`, `arcade-Gmail` — because the broker is how the
 * credential is held and two brokers could both offer Gmail. Neither of those is the reader's
 * business: they asked their Bot about their email, not about which company holds the grant. This
 * is the same argument the research relabelling above makes, and the answer is the same — which
 * broker a deployment buys through is an administrator's fact, on the Bot's access page.
 *
 * Only the prefix is removed, never the app. "Gmail" is what was acted upon and stays legible.
 */
function brokeredApp(server: string): string | null {
  for (const prefix of BROKER_PREFIXES) {
    if (!server.startsWith(prefix)) continue;
    const app = server.slice(prefix.length);
    return app.length > 0 ? app : null;
  }
  return null;
}

/**
 * The brokers whose apps this deployment keys `<broker>-<app>`: Composio, and Arcade (X5). See
 * `BROKERED_PROFILE` in `server/src/plugins/access.ts`, which names each one's prefix.
 */
const BROKER_PREFIXES = ["composio-", "arcade-"] as const;

/**
 * `routines` and `routine` are the same word for this purpose.
 *
 * A vendor names the server for the collection and the tool for the one item —
 * `mcp__routines__create_routine` — so the exact-substring test that stops "Search notes notes" lets
 * "Create routine routines" straight through, and it reads as a typo rather than as a label.
 *
 * Dropping one trailing `s` from each side before comparing is the whole of the difference between
 * those two cases. This is not a stemmer and must not grow into one: the only thing it has to catch
 * is one vendor writing the same noun twice, once plural and once not.
 */
function singular(word: string): string {
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

/**
 * `search_notes` as "Search notes".
 *
 * Vendors write tool names in snake_case, camelCase or a mixture, and the only thing they agree on
 * is that the first word is a verb. Splitting on both and sentence-casing the result gets a phrase
 * that reads as an action without anybody maintaining a table of names.
 */
export function humanise(tool: string): string {
  const words = wordsOf(tool).join(" ");
  if (words.length === 0) return tool;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * `google-drive`, `google_drive` and `googleDrive` all split to the same `["google", "drive"]`.
 *
 * The same splitting `humanise` does for a tool name, pulled out so a server key can be broken into
 * words too rather than compared as one opaque token.
 */
function wordsOf(text: string): string[] {
  return text
    .replace(/[_-]+/g, " ")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase()
    .split(" ")
    .filter((word) => word.length > 0);
}

/**
 * Whether `needle` occurs in `haystack` as a run of whole words, in order and unbroken.
 *
 * This is the whole-word alternative to a substring test: `["routine"]` must line up with a word
 * in `["create", "routine"]`, not merely appear inside one of its letters.
 */
function containsPhrase(haystack: string[], needle: string[]): boolean {
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= haystack.length; start++) {
    if (needle.every((word, offset) => haystack[start + offset] === word))
      return true;
  }
  return false;
}
