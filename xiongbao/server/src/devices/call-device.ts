import { approvedActionUnderway } from "../approvals/service";
import { currentApprovalContext } from "../approvals/types";
import { askedFrom } from "../computer/action-identity";
import { entryCardRefOf } from "../tasks/turn-cards";
import type { DispatchTarget } from "./channel";
import type { DeviceSelector } from "./selection";

/**
 * The task the tool call under way belongs to: the card its turn works for, which a turn carried on after
 * the person has answered shares with the turn it carries on, or the turn itself where that is its key.
 */
function taskUnderWay(): string | undefined {
  const call = currentApprovalContext();
  return call && (call.cardRef ?? entryCardRefOf(call.runId) ?? call.runId);
}

/** The conversation the tool call under way is made in; of a subagent's, the one that sent it out. */
export const conversationUnderWay = (): string | undefined =>
  askedFrom.getStore()?.threadId ?? currentApprovalContext()?.threadId;

/**
 * The selector as device mode asks it, with what the call under way says about itself: its task, its
 * conversation, and the machine its person allowed it on. Read here, from the server's own frames, and
 * never from arguments.
 */
export function createCallDevices(
  selector: Pick<DeviceSelector, "forCall" | "forTask" | "forBot">,
) {
  return {
    /** The machine for the call under way, or outside one the machine this Bot is on now. */
    forCall(botId: string): Promise<DispatchTarget> {
      return selector.forCall(botId, {
        taskRef: taskUnderWay(),
        allowedOn: approvedActionUnderway()?.machine,
        place: conversationUnderWay(),
      });
    },
    /**
     * The machine for a piece of work as its card is opened, named by the card's key. `conversation`: the
     * conversation it is done in, by its own id or its thread's. A subagent's is the one that sent it out.
     */
    forWork(
      botId: string,
      taskRef?: string,
      conversation?: string,
    ): Promise<DispatchTarget> {
      const place =
        askedFrom.getStore()?.threadId ??
        conversation ??
        conversationUnderWay();
      return taskRef
        ? selector.forTask(botId, taskRef, { startedIn: taskUnderWay(), place })
        : selector.forBot(botId, place);
    },
  };
}
