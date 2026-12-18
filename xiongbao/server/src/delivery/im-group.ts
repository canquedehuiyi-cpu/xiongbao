/**
 * A person's turn asked in a chat app's group (借鉴 DeepSeek super-agent 的群聊准入): the person
 * @-mentioned XiongBao in a Feishu group, so the reply is posted back where everyone in that group
 * reads it.
 *
 * WHAT IT CHANGES. Such a run is the person's own, with their Bots, tools and approvals, but it is
 * given nothing of their private memory: no memory context in the prompt and no memory tools, and no
 * 分身 information sources. Its conversation is that group thread's own (`ChannelStore.forImThread`),
 * never the person's direct one, so their private messages are not in its history either. Approvals
 * and anything sent after the turn go to the person privately (the binding's address is their own
 * account), never to the group.
 *
 * WHY THE INITIATOR. Every door a run's tools and context come through already carries it, and it
 * survives an approval, a question and a handoff (`callback-token.ts`, `approvals/questions.ts`,
 * `agents/handoff-tool.ts`), so a run picked back up later is still one asked in the group.
 */

import type { GrantedTool } from "@xiongbao/toolkit/granted-tool";
import type { AuditInitiator } from "../audit";
import { MEMORY_TOOLS_SERVER } from "../plugins/store-types";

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
 * What the Bot is told before the person's message, so it answers for the group. The privacy itself is
 * enforced by what the run is not given, never by this text.
 */
export const IM_GROUP_FRAMING =
  "[Group chat] This message was written in a chat app group, and your reply is posted back to that group, where everyone in it reads it. Answer what this message asks, briefly. Do not bring the person's private conversations or the contents of their accounts into the reply unless this message asks for them. Anything that needs the person's approval is sent to them privately, and so is anything you send after this reply.";

/** The message a group turn is run with: the framing, then what the person wrote. */
export function framedForImGroup(text: string): string {
  return `${IM_GROUP_FRAMING}\n\n${text}`;
}

const MEMORY_REF_PREFIX = `${MEMORY_TOOLS_SERVER}/`;

/**
 * The loader a run's tools come from, without the person's memory tools when it was asked in a group.
 * By ref: the `memory` server id is reserved for XiongBao's own (`addCustomServer`), so no connector
 * carries one.
 */
export function withoutMemoryInImGroup(
  initiator: AuditInitiator | undefined,
  load: (botId: string) => Promise<GrantedTool[]>,
): (botId: string) => Promise<GrantedTool[]> {
  if (!isImGroupInitiator(initiator)) return load;
  return async (botId) =>
    (await load(botId)).filter(
      (tool) => !tool.ref.startsWith(MEMORY_REF_PREFIX),
    );
}
