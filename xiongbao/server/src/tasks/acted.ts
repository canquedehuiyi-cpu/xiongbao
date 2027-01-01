import type { BaseEvent } from "@ag-ui/client";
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
import { inArray } from "drizzle-orm";
import {
  COMPUTER_APPROVAL_TOOLS,
  HOST_APPROVAL_TOOLS,
} from "../approvals/rule-vocabulary";
import type { Database } from "../db/client";
import { mcpTools } from "../db/schema/plugins";
import { catalogueEntry, classifyTool } from "../plugins/catalogue";
import { refFromToolName, toolNameFor } from "../plugins/store-helpers";
import { REFUSAL_MARKER } from "../plugins/refusal";
import { PROACTIVE_OWN_READS, TRIAL_OWN_READS } from "../proactive/own-reads";
import { toolsDone } from "./delivery-stream";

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

/**
 * 答复写明一定没有做的：被拒的，问过本人没有做的，还没轮到、没有开始的，没问成就撤回的。一句一句列出来，不认「Not run:」这个
 * 开头：网页替没等到答复的一步补的那句也这样开头，那一步可能已经做了。
 */
const surelyNotDone = opensWith(
  REFUSAL_MARKER,
  DECLINED_BY_PERSON,
  ALREADY_WAITING,
  CUT_OFF_BEFORE_START,
  NOT_RUN_WHILE_WAITING,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
);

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
