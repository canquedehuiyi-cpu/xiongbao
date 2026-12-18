/**
 * The read-only boundary a proactive run is held to, enforced where tools are dispatched. A goal on
 * trial (`isTrialInitiator`) is held to the same boundary through the same doors.
 *
 * A proactive run is a Bot looking through a person's apps while nobody is watching. It may read:
 * the apps the person connected with their own account, through the tools that say they only read
 * (see `scope.ts`), and the person's own memory. 而且这个「读」必须有人作证：厂商列出时记录为读，或目录
 * `readTools` 审查过（见 plugins/catalogue.ts 的 `checkInRead`）。聊天里 `classifyTool` 对没有标签的工具
 * 推断出的读，在这里不算。 It may not write to an app, send a message, hand
 * work to another Bot or person, or drive a browser or the computer. That is decided here, by the
 * deployment, and never by telling the model.
 *
 * WHY THE INITIATOR. Every door a tool call arrives through already carries the run's initiator: the
 * in-process loader is built with it, and a remote Bot's callback carries it inside the run assertion
 * this deployment signed, which the Bot cannot edit. So one predicate over it covers the built-in,
 * remote AG-UI and remote framework doors alike, and a child run cannot inherit an escape because a
 * proactive run is given no way to start one.
 *
 * FAIL CLOSED. Anything not positively in the person's check-in reads is refused: an unknown ref, a
 * catalogue that could not be read, a tool with no read-only label, an app an admin connected for
 * everybody.
 */

import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import type { AuditInitiator } from "../audit";
import { REFUSAL_MARKER } from "../plugins/tools";
import { isReadOnlyInitiator, isTrialInitiator } from "./initiator";
import type { CheckInReads, CheckInScope } from "./scope";

// In `./initiator` so the plugin store can ask the same question without importing this module.
export {
  isProactiveInitiator,
  isReadOnlyInitiator,
  isTrialInitiator,
  PROACTIVE_INITIATOR_PREFIX,
  proactiveInitiator,
  proactiveRunIdOf,
} from "./initiator";

/**
 * XiongBao's own reads a proactive run may call, by the bare name XiongBao gives them. Writing memory
 * goes through the check-in's own tool.
 *
 * BY NAME AND NEVER BY REF. A connector tool's name is always `mcp__<server>__<tool>` and its ref
 * `<server>/<tool>`, so no connector can carry one of these names. The ref `memory/recall_personal_memory`
 * used to be on this list too, and a server added by URL under the id `memory` with a tool of that
 * name would have passed as the person's own memory. That id is reserved now as well
 * (`addCustomServer` in `plugins/store.ts`).
 */
export const PROACTIVE_OWN_READS: ReadonlySet<string> = new Set([
  "recall_personal_memory",
]);

/**
 * XiongBao's own reads a goal on trial may call besides, which a goal's real run reaches for and
 * which change nothing: its skills, the conversation's attachments, the person's knowledge and the
 * project wiki, and a web search. Not a check-in's, which reads only what the person connected. By
 * name, for the reason given above.
 *
 * NOT `web_fetch`: a trial reads untrusted event data beside the person's own apps, and a fetch of a
 * URL the event names, with what it read in the query, would send it out. A search goes only to the
 * deployment's own provider.
 */
export const TRIAL_OWN_READS: ReadonlySet<string> = new Set([
  "read_skill",
  "read_attachment",
  "search_knowledge",
  "search_project_wiki",
  "read_project_wiki",
  "web_search",
]);

/** Whether a tool XiongBao built itself may be called by this read-only run. Never a connector. */
const ownRead = (name: string, initiator?: AuditInitiator | null) =>
  PROACTIVE_OWN_READS.has(name) ||
  (isTrialInitiator(initiator) && TRIAL_OWN_READS.has(name));

function refused(name: string, initiator?: AuditInitiator | null) {
  return isTrialInitiator(initiator)
    ? `${REFUSAL_MARKER} ${name} is not available while this goal is on trial: a trial run only reads what the person connected. Don't look for another way to do it. Add it to the list of what you would have done, with what you would have sent or changed, so the person can check it.`
    : `${REFUSAL_MARKER} ${name} is not available during a check-in, which can only read what the person connected. If something needs doing, raise it as a next step instead.`;
}

/**
 * The loader a run's granted tools come from, narrowed for a proactive run or a goal on trial.
 *
 * Unchanged for every other initiator. For a read-only one, only the person's check-in reads (and
 * XiongBao's own) execute, and each is checked again when it executes, so a connection withdrawn or a
 * tool relabelled mid-run is refused on its next call. A check-in is offered only those. A goal on
 * trial is offered the rest too, each answering with the trial refusal and nothing else, so its list
 * of what it would have done names the tool and the arguments a real run would have used.
 */
export function restrictToolsForRun(
  initiator: AuditInitiator | undefined,
  actorId: string,
  load: (botId: string) => Promise<GrantedTool[]>,
  scope: CheckInScope,
): (botId: string) => Promise<GrantedTool[]> {
  if (!isReadOnlyInitiator(initiator)) return load;
  const allowedIn = (reads: CheckInReads, tool: GrantedTool) =>
    ownRead(tool.name, initiator) || reads.has(tool.ref);
  const trial = isTrialInitiator(initiator);
  return async (botId) => {
    const [tools, reads] = await Promise.all([
      load(botId),
      scope(actorId, botId),
    ]);
    return tools
      .filter((tool) => trial || allowedIn(reads, tool))
      .map((tool) =>
        allowedIn(reads, tool)
          ? {
              ...tool,
              execute: async (input: unknown) => {
                if (!allowedIn(await scope(actorId, botId), tool))
                  return refused(tool.name, initiator);
                return tool.execute(input);
              },
            }
          : // Never the tool's own `execute`: only its name and arguments reach the model.
            { ...tool, execute: async () => refused(tool.name, initiator) },
      );
  };
}

/**
 * 后台调研的运行没有电脑（它的工具只有 ./scope 的 `checkInToolsFor` 给的那些），所以也不告诉它
 * 有浏览器：电脑说明和随之而来的网页搜索引导一并不给。试运行中的长期职责同样没有电脑。其他运行照旧。
 */
export function computerGuidanceForRun<G>(
  initiator: AuditInitiator | undefined,
  guidance: G | undefined,
): G | undefined {
  return isReadOnlyInitiator(initiator) ? undefined : guidance;
}

/** Handing work to a Bot or asking a person is a message; a read-only run is given neither. */
export function restrictCoordinationForRun<A extends unknown[], R>(
  initiator: AuditInitiator | undefined,
  coordination: (...args: A) => Promise<R[]>,
): (...args: A) => Promise<R[]> {
  if (!isReadOnlyInitiator(initiator)) return coordination;
  return async () => [];
}

/**
 * The remote Bot's callback door. Returns a refusal to answer with, or null to carry on.
 *
 * Called before anything else in the callback dispatch, so coordination, memory writes, host tools
 * and connector writes are all refused for a proactive run in one place. A check-in no longer calls
 * a remote Bot's endpoint at all (it runs on XiongBao's own runner), so this door is the second line.
 * A connector arrives here by its ref, and XiongBao's own tools by their bare name.
 */
export async function guardProactiveCallback(
  input: {
    name: string;
    botId: string;
    actorId: string;
    initiator?: AuditInitiator | null;
    run?: { initiator?: AuditInitiator | null } | null;
  },
  scope: CheckInScope,
): Promise<{ text: string; isError: true } | null> {
  const initiator = input.initiator ?? input.run?.initiator ?? undefined;
  if (!isReadOnlyInitiator(initiator)) return null;
  if (ownRead(input.name, initiator)) return null;
  let reads: CheckInReads;
  try {
    reads = await scope(input.actorId, input.botId);
  } catch {
    return { text: refused(input.name, initiator), isError: true };
  }
  return reads.has(input.name)
    ? null
    : { text: refused(input.name, initiator), isError: true };
}

/**
 * Hidden refusals for the tools a proactive run was not given, so a call the model makes anyway is
 * answered with a governed refusal rather than left dangling. Never offered; never executed as the
 * real tool.
 */
export function refusalsFor(names: readonly string[]) {
  return names.map((name) => ({
    hidden: true as const,
    definition: {
      name,
      description: "Not available during background research.",
      parameters: { type: "object", properties: {} },
    },
    execute: async () => refused(name),
  }));
}
