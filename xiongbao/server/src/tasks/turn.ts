import { HeadlessToolSuspension } from "@xiongbao/toolkit/headless-tools";
import type { TurnRunner } from "@xiongbao/toolkit/run-turn";
import type { AgentActor } from "../agents/profile-types";
import { PERSON_INITIATOR } from "../audit";
import type { ChannelStore } from "../channels/routes";
import { type HoldConversation, oneAtATime } from "../threads/one-at-a-time";
import {
  ASK_LINE,
  FAILED_LINE,
  plainFailure,
  replyTail,
  STOPPED_LINE,
} from "./state";

/** A task's conversation, as its turn runs in it. */
export type TaskScope = {
  ownerUserId: string;
  channelId: string;
  agentId: string;
  threadId: string;
};

/** One run of a task's turn. `final` is its last: if it fails, the task has failed. */
export type TaskTurnInput = {
  runId: string;
  /**
   * The id the ask is drawn under: its message in the conversation, and its line. The same for a
   * retry of the turn as for its first run, so a retry carries on the ask already there instead of
   * putting it in the conversation, and in front of the model, a second time.
   */
  askId: string;
  /** The person's ask, as their message in the conversation. */
  text: string;
  signal: AbortSignal;
  final: boolean;
  /** Which run of the turn this is, counting from 1. A retry shares its first run's ask. */
  attempt?: number;
  /**
   * The tenant stamped on the claimed work row, which is whose turn this is (G01). The runner was
   * claimed on a timer or by a kick and is told it here; see `TurnRunner`.
   */
  tenantId?: string;
};

/** `stopped`: its person stopped it half-way. Not thrown, or the queue would do the work over again. */
export type TaskTurn = (
  scope: TaskScope,
  input: TaskTurnInput,
) => Promise<{ stopped?: true }>;

/**
 * A task's turn: the person's ask as their message in the task's conversation, a person-started turn
 * through the runner every started piece of work uses, and the Bot's reply recorded, which is what
 * tells an open conversation to read the thread again.
 *
 * THE PERSON'S OWN TURN. It runs under `PERSON_INITIATOR` through the approval continuation runner,
 * so every send or change the Bot tries meets the approval gate, as it would had the person typed
 * the ask themselves, with one difference: in a task's conversation the gate asks before EVERY
 * step, whatever the person's "Ask before making changes" or their rules would allow, because the
 * work began with something a Bot noticed rather than something they wrote out. The one thing it
 * does unasked is read an app the person connected with their own account, with a tool a reviewed
 * read list names (`reviewedRead` in plugins/catalogue.ts). The gate knows a task's conversation by
 * its thread (`asksEveryChange` in approvals/store.ts), so the turn an approval carries on, and the
 * person replying there, ask the same way.
 *
 * The conversation's working dot is lit while it runs, since no browser streams this turn.
 *
 * STOPPING FOR THE PERSON IS NOT FAILING. A turn that reaches Allow once, or asks a question, ends
 * with the request waiting on them; answering it carries the turn on (approvals/resume-sweep.ts). So
 * it is recorded as the Bot's line and the turn is done, not thrown as an error the queue would log
 * and retry.
 *
 * STOPPED BY ITS PERSON is neither done nor to be retried. What it had said is recorded, and the
 * caller ends the turn as one that couldn't finish (`STOPPED_BY_PERSON` in state.ts).
 *
 * FAILING ON ITS LAST RUN IS SAID. A turn that throws is thrown on, for the queue to hold and retry.
 * On its last run (`final`) the Bot's line says it couldn't finish and why, in plain words, so the
 * conversation does not end on the person's ask with nothing after it.
 */
export function createTaskTurn(deps: {
  channels: Pick<ChannelStore, "recordActivity" | "signalBusy">;
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  /** The approval continuation runner, so a write the Bot tries is held for the person. */
  runTurn: TurnRunner;
  /**
   * Take the conversation for the turn (`threads/one-at-a-time.ts`). A task's first run has a new
   * conversation to itself; one tried again waits, here under its lease, for what runs there meanwhile.
   */
  hold?: HoldConversation;
}): TaskTurn {
  const runTurn = deps.hold
    ? // Its lease lost or its server stopping ends the wait (`signal`); a pause or a ban, the turn itself.
      oneAtATime(deps.hold, deps.runTurn, {
        stillWanted: async () => undefined,
      })
    : deps.runTurn;
  return async (scope, input) => {
    const actor = await deps.actorFor(scope.ownerUserId);
    const record = (text: string, agentId: string | null, id: string) =>
      deps.channels.recordActivity(
        actor,
        scope.channelId,
        { text, agentId, at: new Date() },
        { id },
      );
    await record(input.text, null, `${input.askId}${ASK_LINE}`);
    await deps.channels.signalBusy(scope.threadId, true).catch(() => {});
    try {
      const result = await runTurn({
        ...scope,
        ...(input.tenantId ? { tenantId: input.tenantId } : {}),
        routineId: input.runId,
        instruction: input.text,
        userMessage: { id: input.askId, role: "user", content: input.text },
        initiator: PERSON_INITIATOR,
        signal: input.signal,
      });
      /*
       * Recorded as how the reply ends, its next step, not how it starts: the task list shows this
       * line after the task's status (`TaskPayload.next`), and the conversation keeps only its
       * first 200 characters, which for a long reply would be its opening, not where it leaves
       * things.
       */
      if (result.replyText) {
        const saved = record(
          replyTail(result.replyText) ?? result.replyText,
          scope.agentId,
          `${input.runId}${result.stopped ? STOPPED_LINE : ":reply"}`,
        );
        // A line that cannot be saved does not have a stopped turn run again.
        await (result.stopped ? saved.catch(() => {}) : saved);
      }
      return result.stopped ? { stopped: true } : {};
    } catch (error) {
      if (!(error instanceof HeadlessToolSuspension)) {
        if (input.final)
          await record(
            `I couldn't finish this: ${plainFailure(error instanceof Error ? error.message : String(error))}.`,
            scope.agentId,
            `${input.runId}${FAILED_LINE}`,
          ).catch(() => {});
        throw error;
      }
      await record(error.message, scope.agentId, `${input.runId}:waiting`);
      return {};
    } finally {
      await deps.channels.signalBusy(scope.threadId, false).catch(() => {});
    }
  };
}
