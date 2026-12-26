import type { BaseEvent } from "@ag-ui/client";
import { toolsAskedBefore } from "@xiongbao/toolkit/run-turn";
import { inArray } from "drizzle-orm";
import {
  COMPUTER_APPROVAL_TOOLS,
  HOST_APPROVAL_TOOLS,
} from "../approvals/rule-vocabulary";
import type { Database } from "../db/client";
import { mcpTools } from "../db/schema/plugins";
import { catalogueEntry, classifyTool } from "../plugins/catalogue";
import { refFromToolName, toolNameFor } from "../plugins/store-helpers";
import { PROACTIVE_OWN_READS, TRIAL_OWN_READS } from "../proactive/restriction";
import { mayHaveWorked, toolsDone } from "./delivery-stream";

/**
 * 自带的工具里做成了也不算做了事的：只看不改的、只是去找本人的、员工记自己进度和笔记的。没列上的都算可能改动了什么。
 * 新加一个工具，`turn-acted` 测试会要求在这里或那边归好类。接进来的应用，工具名都以 `mcp__` 开头，冒充不了这里的名字。
 */
const CHANGES_NOTHING: ReadonlySet<string> = new Set([
  ...[...COMPUTER_APPROVAL_TOOLS, ...HOST_APPROVAL_TOOLS]
    // 下载会存下一份文件，批准规则里算读。
    .filter(
      ({ ref, effects }) =>
        !effects.includes("write") && ref !== "computer_download_file",
    )
    .map(({ ref }) => ref.replace("/", "_")),
  ...PROACTIVE_OWN_READS,
  ...TRIAL_OWN_READS,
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
  "offer_connect_computer",
  "show_app_access",
  "ask_person",
  "computer_apps",
  "computer_desktop_clipboard_read",
  "computer_desktop_snapshot",
  "computer_desktop_wait",
  "computer_desktop_windows",
  "computer_read",
  "computer_request_help",
  "computer_request_secret",
  "computer_request_sign_in",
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
  "report_refusal",
  "request_app_access",
  "request_extension",
  "search_conversation",
  "search_tools",
  "web_crawl",
  "web_fetch",
]);

/** 自带的这个工具，做成了也不算做了事。 */
export const changesNothing = (tool: string): boolean =>
  CHANGES_NOTHING.has(tool);

/**
 * 这一轮有没有做成过可能改动了什么的事：发过邮件、存过文件、点过网页。接进来的应用照列出来时登记的说，说不准的都算。
 * 在这个人自己的帧里调。
 */
export const mayHaveActed = (
  database: Pick<Database, "select">,
  events: readonly BaseEvent[],
): Promise<boolean> => anyMayAct(database, toolsDone(events));

/**
 * 出错停下的那一轮，停下以前有没有做成过这样的事：没做过，从头再做一遍也不会做两次。叫了工具、没等到答复就停的，也算可能
 * 做过。查不到的，按做过算。
 */
export async function mayHaveActedBefore(
  database: Pick<Database, "select">,
  error: unknown,
): Promise<boolean> {
  const tools = toolsAskedBefore(error).filter(
    ({ result }) => result === undefined || mayHaveWorked(result),
  );
  try {
    return await anyMayAct(database, new Set(tools.map(({ name }) => name)));
  } catch {
    return true;
  }
}

async function anyMayAct(
  database: Pick<Database, "select">,
  tools: ReadonlySet<string>,
): Promise<boolean> {
  const unclear = [...tools].filter((name) => !changesNothing(name));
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
