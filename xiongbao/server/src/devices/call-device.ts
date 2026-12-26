import { approvedActionUnderway } from "../approvals/service";
import { currentApprovalContext } from "../approvals/types";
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

/**
 * The selector as device mode asks it, with what the call under way says about itself: its task, and the
 * machine its person allowed it on. Read here, from the server's own frames, and never from arguments.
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
      });
    },
    /** The machine for a piece of work as its card is opened, named by the card's key. */
    forWork(botId: string, taskRef?: string): Promise<DispatchTarget> {
      return taskRef
        ? selector.forTask(botId, taskRef, taskUnderWay())
        : selector.forBot(botId);
    },
  };
}
