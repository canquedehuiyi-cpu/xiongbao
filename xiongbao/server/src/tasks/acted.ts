import type { BaseEvent } from "@ag-ui/client";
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
import { toolsDone } from "./delivery-stream";

/**
 * 自带的工具里只看不改的，和只是去找本人的。没列上的都算可能改动了什么。接进来的应用，工具名都以 `mcp__` 开头，
 * 冒充不了这里的名字。
 */
const CHANGES_NOTHING: ReadonlySet<string> = new Set([
  ...[...COMPUTER_APPROVAL_TOOLS, ...HOST_APPROVAL_TOOLS]
    .filter(({ effects }) => !effects.includes("write"))
    .map(({ ref }) => ref.replace("/", "_")),
  ...PROACTIVE_OWN_READS,
  ...TRIAL_OWN_READS,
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
  "host_list_folders",
  "list_bot_skills",
  "list_bots",
  "list_follow_ups",
  "list_knowledge",
  "list_skill_tools",
  "list_skills",
  "read_bot",
  "report_refusal",
  "request_app_access",
  "request_extension",
  "search_conversation",
  "web_fetch",
]);

/**
 * 这一轮有没有做成过可能改动了什么的事：发过邮件、存过文件、点过网页。接进来的应用照列出来时登记的说，说不准的都算。
 * 在这个人自己的帧里调。
 */
export async function mayHaveActed(
  database: Pick<Database, "select">,
  events: readonly BaseEvent[],
): Promise<boolean> {
  const unclear = [...toolsDone(events)].filter(
    (name) => !CHANGES_NOTHING.has(name),
  );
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
