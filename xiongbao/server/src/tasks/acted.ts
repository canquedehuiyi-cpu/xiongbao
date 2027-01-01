import { type BaseEvent, EventType, type Message } from "@ag-ui/client";
import {
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  DECLINED_BY_PERSON,
  NOT_RUN_WHILE_WAITING,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} from "@xiongbao/shared/approval-outcomes";
import { resultText } from "@xiongbao/shared/tool-result";
import type { AskedTool } from "@xiongbao/toolkit/run-turn";
import { and, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import {
  COMPUTER_APPROVAL_TOOLS,
  HOST_APPROVAL_TOOLS,
} from "../approvals/rule-vocabulary";
import type { Database } from "../db/client";
import { mcpTools } from "../db/schema/plugins";
import { threadRunLiveness } from "../db/schema/thread-run-liveness";
import { threadRunEvents, threadRuns } from "../db/schema/threads";
import { catalogueEntry, classifyTool } from "../plugins/catalogue";
import { REFUSAL_MARKER } from "../plugins/refusal";
import { refFromToolName, toolNameFor } from "../plugins/store-helpers";
import { PROACTIVE_OWN_READS, TRIAL_OWN_READS } from "../proactive/own-reads";
import { HELD_EVENT_COUNT } from "../recovery/interrupted-runs";
import { SUMMARISED_AWAY, startsAtOnce, toolsDone } from "./delivery-stream";
import { resultOf } from "./work-began";

/**
 * 自带的工具里只看不改的。没列在这里和 {@link NOT_THE_WORK} 里的都算可能改动了什么；新加一个工具，`turn-acted` 测试会
 * 要求归好类。接进来的应用，工具名都以 `mcp__` 开头，冒充不了这里的名字。
 */
const ONLY_LOOKS: ReadonlySet<string> = new Set([
  ...[...COMPUTER_APPROVAL_TOOLS, ...HOST_APPROVAL_TOOLS]
    // 下载会存下一份文件，批准规则里算读。
    .filter(
      ({ ref, effects }) =>
        !effects.includes("write") && ref !== "computer_download_file",
    )
    .map(({ ref }) => ref.replace("/", "_")),
  ...PROACTIVE_OWN_READS,
  ...TRIAL_OWN_READS,
  "computer_apps",
  "computer_desktop_clipboard_read",
  "computer_desktop_snapshot",
  "computer_desktop_wait",
  "computer_desktop_windows",
  "computer_read",
  "computer_screenshot",
  "computer_snapshot",
  "git_diff_summary",
  "host_list_folders",
  // 在别处运行的员工报上来的步骤，按它自己说的类别。
  "acp/fetch",
  "acp/read",
  "acp/search",
  "acp/think",
  "list_bot_skills",
  "list_bots",
  "list_follow_ups",
  "list_goals",
  "list_knowledge",
  "list_skill_assets",
  "list_skill_tools",
  "list_skills",
  "list_triggers",
  // 应用目录里故意按写算，好让员工看之前先问人：里面有能触发任务的地址。看一眼仍然不算做了事。
  "mcp__routines__list_triggers",
  "read_bot",
  "read_skill_asset",
  "search_conversation",
  "search_tools",
  "web_crawl",
  "web_fetch",
]);

/** 做成了也不算做了事，但再来一遍会多记一条、多问本人一次的。 */
const NOT_THE_WORK: ReadonlySet<string> = new Set([
  // 计划、接活时写的验收项、目标的进度、记忆和学到的做法：记下来不等于活做了。
  "accept_task",
  "forget_personal_memory",
  "note_project_lesson",
  "refine_skill",
  "remember_personal_fact",
  "report_goal_progress",
  "save_learned_skill",
  "save_observed_memory",
  "update_heartbeat_checklist",
  "update_plan",
  // 给本人看一张卡，他点了才算。
  "offer_check_in",
  "show_app_access",
  // 只是去找本人的，和说明自己为什么不做的。
  "ask_person",
  "computer_request_help",
  "computer_request_secret",
  "computer_request_sign_in",
  "offer_connect_computer",
  "report_refusal",
  "request_app_access",
  "request_extension",
]);

/** 自带的这个工具，做成了也不算做了事。 */
export const changesNothing = (tool: string): boolean =>
  ONLY_LOOKS.has(tool) || NOT_THE_WORK.has(tool);

/** 再来一遍也不会多出什么：只看不改的，和每次整份重写的计划。 */
const sameAgain = (tool: string): boolean =>
  ONLY_LOOKS.has(tool) || tool === "update_plan";

/**
 * 这一轮有没有做成过可能改动了什么的事：发过邮件、存过文件、点过网页。接进来的应用照列出来时登记的说，说不准的都算。
 * 在这个人自己的帧里调。
 */
export const mayHaveActed = (
  database: Pick<Database, "select">,
  events: readonly BaseEvent[],
): Promise<boolean> => anyMayAct(database, toolsDone(events), changesNothing);

/**
 * 出错停下的那一轮，停下以前走到哪了：
 * - `same again`：什么都没做，从头再来一遍也不会多出什么，可以自己再试；
 * - `not begun`：活还没开始做，但再来一遍会多问本人一次、多接一件活，不自己再试；
 * - `unclear`：可能动过手了。
 */
export type GotTo = "same again" | "not begun" | "unclear";

const opensWith =
  (...starts: readonly string[]) =>
  ({ result }: AskedTool): boolean => {
    const said = resultText(result ?? "").trimStart();
    return starts.some((start) => said.startsWith(start));
  };

/** 没有做，可是已经问过本人：他不批准，或者一样的还在等他。再来一遍会再问他一次。 */
const onlyPutToPerson = opensWith(DECLINED_BY_PERSON, ALREADY_WAITING);

const neverStarted = opensWith(
  REFUSAL_MARKER,
  DECLINED_BY_PERSON,
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
);
const notItsTurn = opensWith(NOT_RUN_WHILE_WAITING);

/**
 * 答复写明一定没有做的：被拒的，问过本人没有做的，还没轮到、没有开始的，没问成就撤回的。一句一句列出来，不认「Not run:」这个
 * 开头：网页替没等到答复的一步补的那句也这样开头，那一步可能已经做了。子代理不用轮，写着没轮到的也可能做了。
 */
const surelyNotDone = (tool: AskedTool): boolean =>
  neverStarted(tool) || (notItsTurn(tool) && !startsAtOnce(tool.name));

/**
 * 停下以前叫过这些工具的，走到哪了。比 {@link mayHaveActed} 严：工具答的是没做成，也算可能做过：子代理发完邮件才出错，
 * 云端电脑点了没等到答复，答的都是没做成。只有写明一定没有做的（{@link surelyNotDone}）不算。查不到的，按做过算。
 */
export async function gotTo(
  database: Pick<Database, "select">,
  tools: readonly AskedTool[],
): Promise<GotTo> {
  const asked = new Set(
    tools.filter((tool) => !surelyNotDone(tool)).map(({ name }) => name),
  );
  try {
    if (!(await anyMayAct(database, asked, sameAgain)))
      return tools.some(onlyPutToPerson) ? "not begun" : "same again";
    return (await anyMayAct(database, asked, changesNothing))
      ? "unclear"
      : "not begun";
  } catch {
    return "unclear";
  }
}

/** 比这还长的答复不取出来：说明没有做的那几句都很短。 */
const LONG_ANSWER = 4_000;

/** 一轮里叫过的一个工具。编号只在它自己那一轮里认：有的模型每一轮都从 `call_0` 编起。 */
type Call = AskedTool & { id: string; runId?: string };

/**
 * 后来才写上的答复，答的是以前哪一步。同一个编号有好几步、没答的又不止一步的，说不准是谁的，都当没答；和已经写上的一字不差的，
 * 可能只是又报了一遍，也不算答了另一步。
 */
function answeredLater(
  calls: readonly Call[],
  id: string,
  result: string,
): Call | undefined {
  const same = calls.filter((call) => call.id === id);
  if (same.some((call) => call.result === result)) return undefined;
  const open = same.filter(({ result }) => result === undefined);
  const [only, ...more] = same.length === 1 ? same : open;
  return more.length ? undefined : only;
}

/** 同一步写了两次答复的，一次说没有做、一次不是，按做过的那次算。 */
function answer(call: Call, result: string): void {
  if (call.result === undefined || surelyNotDone(call)) call.result = result;
}

/** 停下来等他的那一步：叫什么、编号多少、在哪一轮。 */
export type StoppedAt = { runId: string; toolCallId: string; toolName: string };

/**
 * 这段对话里别的几轮叫过的工具，和它们答了什么：停下来等他的时候，他可能说了「先把邮件发了」，或者批准了更早交代的一步。每一轮
 * 记下的事件和存着的对话两边都看：被他下一句顶掉的一轮、随服务器重启断掉的一轮，做过的事不在对话里；别处替它做完的一步、自己
 * 不报事件的员工做的，只在对话里。
 *
 * 没答的、没收尾的、对不上的、查不到的，都按可能动过手算。在这个人自己的帧里调。
 */
export async function askedInOtherTurns(
  database: Pick<Database, "select">,
  options: {
    threadId: string;
    stopped: StoppedAt;
    /** 接着做的这一轮自己，它另外算。没开起来的没有。 */
    runId: string | undefined;
    /** 存着的对话。 */
    stored: () => Promise<readonly Message[]> | readonly Message[];
  },
): Promise<AskedTool[]> {
  const { threadId, stopped, runId } = options;
  const others = and(
    eq(threadRuns.threadId, threadId),
    ...(runId ? [ne(threadRuns.id, runId)] : []),
  );
  try {
    const calls = await callsIn(database, threadId, others);
    const [open] = await database
      .select({ runId: threadRuns.id })
      .from(threadRuns)
      .innerJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
      .where(
        and(
          others,
          ne(threadRuns.id, stopped.runId),
          ne(threadRunLiveness.status, "finished"),
          ne(threadRuns.eventCount, HELD_EVENT_COUNT),
        ),
      )
      .limit(1);
    const stored = callsStored(await options.stored(), stopped);
    const same = (of: readonly Call[], { id, name }: Call) =>
      of.filter((call) => call.id === id && call.name === name);
    return [
      // 最后几秒做了什么，可能还没记下来就断了。
      ...(open ? [{ name: SUMMARISED_AWAY }] : []),
      ...calls
        .map((call) => {
          const [kept, ...more] = same(stored, call);
          return call.result !== undefined ||
            more.length ||
            same(calls, call).length > 1
            ? call
            : { ...call, result: kept?.result };
        })
        // 和停下来的那一步同一口气叫的，没答就是没有轮到。
        .filter(
          ({ runId: its, name, result }) =>
            its !== stopped.runId || result !== undefined || startsAtOnce(name),
        ),
      // 对话里有、哪一轮都没有报过的。
      ...stored.filter(
        (call) => same(stored, call).length > same(calls, call).length,
      ),
    ].map(({ name, result }: AskedTool) => ({ name, result }));
  } catch {
    return [{ name: SUMMARISED_AWAY }];
  }
}

/** 这几轮记下的事件里叫过的工具，照先后。 */
async function callsIn(
  database: Pick<Database, "select">,
  threadId: string,
  runs: SQL | undefined,
): Promise<Call[]> {
  // 有的一行把事件存成了一整段字。
  const event = sql`(CASE WHEN jsonb_typeof(${threadRunEvents.event}) = 'string' THEN (${threadRunEvents.event} #>> '{}')::jsonb ELSE ${threadRunEvents.event} END)`;
  const field = (name: string) => sql<string | null>`${event}->>${name}`;
  const rows = await database
    .select({
      runId: threadRunEvents.runId,
      type: field("type"),
      id: field("toolCallId"),
      name: field("toolCallName"),
      content: sql<
        string | null
      >`CASE WHEN length(${field("content")}) <= ${LONG_ANSWER} THEN ${field("content")} END`,
    })
    .from(threadRunEvents)
    .innerJoin(threadRuns, eq(threadRuns.id, threadRunEvents.runId))
    .where(
      and(
        runs,
        eq(threadRunEvents.threadId, threadId),
        inArray(field("type"), [
          EventType.TOOL_CALL_START,
          EventType.TOOL_CALL_CHUNK,
          EventType.TOOL_CALL_RESULT,
        ]),
      ),
    )
    .orderBy(threadRuns.createdAt, threadRuns.id, threadRunEvents.seq);
  const calls: Call[] = [];
  for (const { runId, type, id, name, content } of rows) {
    if (!id) continue;
    const answers = type === EventType.TOOL_CALL_RESULT;
    let call = calls.findLast((one) => one.id === id && one.runId === runId);
    // 这一轮只写了答复，没有叫过：答的是以前的一步。
    if (!call && answers && calls.some((one) => one.id === id)) {
      call = answeredLater(calls, id, content ?? "");
      if (!call) continue;
    }
    if (!call || type === EventType.TOOL_CALL_START) {
      call = { id, runId, name: "" };
      calls.push(call);
    }
    if (name) call.name = name;
    // 太长的不取：那样的答复不会是「没有做」。
    if (answers) answer(call, content ?? "");
  }
  return calls;
}

/** 存着的对话里叫过的工具，照先后。 */
function callsStored(messages: readonly Message[], stopped: StoppedAt): Call[] {
  const calls: (Call & { besideStop: boolean })[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const asked = message.toolCalls ?? [];
      const besideStop = asked.some(
        ({ id, function: { name } }) =>
          id === stopped.toolCallId && name === stopped.toolName,
      );
      for (const { id, function: tool } of asked)
        calls.push({ id, name: tool.name, besideStop });
    } else if (message.role === "tool") {
      const result = resultOf(message.content);
      const call = answeredLater(calls, message.toolCallId, result);
      if (call) answer(call, result);
    }
  }
  return calls.filter(
    ({ name, result, besideStop }) =>
      !besideStop || result !== undefined || startsAtOnce(name),
  );
}

async function anyMayAct(
  database: Pick<Database, "select">,
  tools: ReadonlySet<string>,
  harmless: (tool: string) => boolean,
): Promise<boolean> {
  const unclear = [...tools].filter((name) => !harmless(name));
  const servers: string[] = [];
  for (const name of unclear) {
    const server = refFromToolName(name)?.split("/")[0];
    if (!server) return true;
    servers.push(server);
  }
  if (servers.length === 0) return false;
  const listed = await database
    .select({
      server: mcpTools.serverId,
      name: mcpTools.name,
      effect: mcpTools.effect,
    })
    .from(mcpTools)
    .where(inArray(mcpTools.serverId, servers));
  const reads = new Set(
    listed
      .filter(
        ({ server, name, effect }) =>
          classifyTool(catalogueEntry(server), name, true, effect) === "read",
      )
      .map(({ server, name }) => toolNameFor(`${server}/${name}`)),
  );
  return unclear.some((name) => !reads.has(name));
}
