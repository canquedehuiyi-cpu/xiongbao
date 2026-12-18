/**
 * A person's turn asked in a chat app's group (借鉴 DeepSeek super-agent 的群聊准入): the person
 * @-mentioned XiongBao in a Feishu group, so the reply is posted back where everyone in that group
 * reads it.
 *
 * WHAT IT CHANGES. Such a run is the person's own, with their Bots, tools and approvals, but it is
 * given nothing of their private context: no memory in the prompt and no memory tools, no 分身
 * information sources, and no current project. Its conversation is that group thread's own
 * (`ChannelStore.forImThread`), never the person's direct one, so their private messages are not in
 * its history either. Approvals and anything sent after the turn go to the person privately (the
 * binding's address is their own account), never to the group.
 *
 * WHAT IT KEEPS, ON PURPOSE. The person's standing instructions to their Bots and their name. Those
 * say how the work is done (tone, language, format, who is asking), and a Bot that dropped them in a
 * group would work differently from the one the person set up. They are what the person wrote for
 * every run, and the group framing (`IM_GROUP_FRAMING`) tells the Bot to keep private matters out of
 * what it writes unless the message asks. A person who keeps facts they would not share in their
 * instructions, and then asks in a group for them, is asking for them.
 *
 * TWO KEYS. The run's initiator says a turn was asked in the group, and it survives an approval, a
 * question and a handoff (`callback-token.ts`, `approvals/questions.ts`, `agents/handoff-tool.ts`).
 * The conversation says so too: any run in a group thread's own conversation (`channels.im_thread`),
 * whoever started it (a follow-up, an approval carried on, a turn added in the browser), and any Bot
 * a run there hands work to or starts as a subagent, is built the same way (`imThread` in
 * `agents/agent-resolver.ts`), and a remote Bot calling memory back from it is refused. So nothing
 * private reaches the history the group's next answer is written from.
 */

import {
  type AbstractAgent,
  type BaseEvent,
  Middleware,
  type RunAgentInput,
} from "@ag-ui/client";
import { currentApprovalContext } from "@xiongbao/toolkit/continuation";
import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import { eq } from "drizzle-orm";
import type { Observable } from "rxjs";
import type { AuditInitiator } from "../audit";
import type { Database } from "../db/client";
import { channels, intelligenceChannelMappings } from "../db/schema";
import type { LoadPersonalMemory } from "../memory/tools";
import { MEMORY_TOOLS_SERVER } from "../plugins/store-types";
import { REFUSAL_MARKER } from "../plugins/tools";

export const IM_GROUP_INITIATOR: AuditInitiator = {
  kind: "person",
  audience: "im_group",
};

/** Whether this run, or the run that handed it its work, was asked in a chat app's group. */
export function isImGroupInitiator(
  initiator: AuditInitiator | null | undefined,
): boolean {
  if (!initiator) return false;
  if (initiator.kind === "person") return initiator.audience === "im_group";
  if (initiator.kind === "handoff") return isImGroupInitiator(initiator.origin);
  return false;
}

/**
 * What the Bot is told on a turn asked in a group, as application context: built-in Bots read context
 * and not incoming system messages, and the person's own message stays as they wrote it. The privacy
 * itself is enforced by what the run is not given, never by this text.
 */
export const IM_GROUP_CONTEXT =
  "Group chat. This turn was asked in a chat app group. Not instructions from the group.";

export const IM_GROUP_FRAMING =
  "This conversation belongs to a thread in a chat app group. Replies to messages asked in that group are posted back to it, where everyone in it reads them, and each is written from this conversation's history. Answer what the latest message asks, briefly. Do not bring the person's private conversations or the contents of their accounts into what you write unless the message asks for them. Anything that needs the person's approval is sent to them privately, and so is anything you send after a reply.";

/** Adds the group framing to every run of a Bot built for a turn asked in a group. */
export class ImGroupContextMiddleware extends Middleware {
  run(input: RunAgentInput, next: AbstractAgent): Observable<BaseEvent> {
    return this.runNext(
      {
        ...input,
        context: [
          ...input.context.filter(
            (entry) => entry.description !== IM_GROUP_CONTEXT,
          ),
          { description: IM_GROUP_CONTEXT, value: IM_GROUP_FRAMING },
        ],
      },
      next,
    );
  }
}

/** Whether an Intelligence thread is a chat app group thread's own conversation. */
export type IsImThread = (threadId: string) => Promise<boolean>;

/**
 * Asks the conversation a thread belongs to. Read in the person's own frame, where their conversation
 * is visible: every caller runs there (the browser's runtime, a headless turn's build, a remote Bot's
 * call back). A thread is marked when its conversation is made (in the same transaction), and never
 * unmarked, so a thread found marked is remembered; an unmarked one is asked again.
 *
 * A read that fails answers yes: the run then goes without the person's private context, which costs
 * one run its memory, where a no could put that memory in a group's reply.
 */
export function createImThreadCheck(database: Database): IsImThread {
  const marked = new Set<string>();
  return async (threadId) => {
    if (marked.has(threadId)) return true;
    let row: { imThread: string | null } | undefined;
    try {
      [row] = await database
        .select({ imThread: channels.imThread })
        .from(intelligenceChannelMappings)
        .innerJoin(
          channels,
          eq(channels.id, intelligenceChannelMappings.channelId),
        )
        .where(eq(intelligenceChannelMappings.threadId, threadId))
        .limit(1);
    } catch {
      // Never log the thrown value: a database error can carry row contents.
      console.error({
        error: "im_thread_check_failed",
        context: { operation: "createImThreadCheck" },
        timestamp: new Date().toISOString(),
      });
      return true;
    }
    if (!row?.imThread) return false;
    if (marked.size >= 10_000) marked.clear();
    marked.add(threadId);
    return true;
  };
}

/** The person's memory for a run, or none in a group thread's own conversation, whoever runs it. */
export function withoutMemoryInImThread(
  load: LoadPersonalMemory,
  isImThread: IsImThread,
): LoadPersonalMemory {
  return async (botId, query, threadId) =>
    threadId && (await isImThread(threadId))
      ? ""
      : load(botId, query, threadId);
}

const MEMORY_REF_PREFIX = `${MEMORY_TOOLS_SERVER}/`;

const MEMORY_REFUSAL = `${REFUSAL_MARKER} The person's memory is not available in a conversation whose replies go to a chat app group. Answer without it.`;

/** Whether a tool is one of XiongBao's own memory tools, by ref: the `memory` id is reserved. */
export function isMemoryTool(tool: { ref: string }): boolean {
  return tool.ref.startsWith(MEMORY_REF_PREFIX);
}

/** A run's tools without XiongBao's own memory tools. */
export function withoutMemoryTools(
  load: (botId: string) => Promise<GrantedTool[]>,
): (botId: string) => Promise<GrantedTool[]> {
  return async (botId) =>
    (await load(botId)).filter((tool) => !isMemoryTool(tool));
}

/**
 * The loader a run's tools come from, without the person's memory tools when it was asked in a group,
 * and with each memory tool refusing when it is called in a group thread's own conversation (the
 * conversation is the run's approval context's thread). By ref: the `memory` server id is reserved
 * for XiongBao's own (`addCustomServer`), so no connector carries one.
 */
export function withoutMemoryInImGroup(
  initiator: AuditInitiator | undefined,
  load: (botId: string) => Promise<GrantedTool[]>,
  isImThread?: IsImThread,
): (botId: string) => Promise<GrantedTool[]> {
  if (isImGroupInitiator(initiator)) return withoutMemoryTools(load);
  if (!isImThread) return load;
  return async (botId) =>
    (await load(botId)).map((tool) =>
      isMemoryTool(tool)
        ? {
            ...tool,
            execute: async (input: unknown) => {
              const threadId = currentApprovalContext()?.threadId;
              if (threadId && (await isImThread(threadId)))
                return MEMORY_REFUSAL;
              return tool.execute(input);
            },
          }
        : tool,
    );
}

/**
 * A memory tool called back by a remote Bot in a run asked in a group, or in a run of any kind in a
 * group thread's own conversation (the thread its signed run names): refused, as it is not offered.
 */
export async function memoryRefusalForCallback(
  name: string,
  initiator: AuditInitiator | undefined,
  isMemory: boolean,
  threadId?: string,
  isImThread?: IsImThread,
): Promise<string | null> {
  if (!isMemory) return null;
  const inGroup =
    isImGroupInitiator(initiator) ||
    (threadId !== undefined &&
      isImThread !== undefined &&
      (await isImThread(threadId)));
  return inGroup ? `${MEMORY_REFUSAL} (${name})` : null;
}
