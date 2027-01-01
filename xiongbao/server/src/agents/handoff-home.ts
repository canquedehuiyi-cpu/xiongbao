import { handedOnRun } from "../approvals/signed-run";
import type { ApprovalAction } from "../approvals/types";
import type { Database } from "../db/client";
import type { WorkQueue } from "../work/queue";
import type { RunAssertion } from "./callback-token";
import { HANDOFF_KIND } from "./handoff";
import { answerGoingHome } from "./handoff-runner";
import { answerIsSharedIn, botNamesFrom } from "./handoff-wiring";
import { workVoided } from "./lifecycle";
import type { RunSource } from "./run-source";

/**
 * Carries home what a colleague says once its person has answered it. Its hop was over when it stopped to
 * ask, so nobody waits for this any more: it is queued as that hop's own answer would have been, and told
 * where the work was asked for, if its person is still there. Nothing for a turn that was nobody's hop.
 */
export function createLaterAnswers(deps: {
  database: Database;
  queue: Pick<WorkQueue, "offer">;
  readRun: (carried: unknown) => RunAssertion | null;
  sourceFor: (run: RunAssertion) => Promise<RunSource | null>;
}) {
  const shared = answerIsSharedIn(deps.database);
  return async (input: {
    action: ApprovalAction;
    /** The same for the same answer, so that one told again is told once. */
    key: string;
    text: string;
  }): Promise<void> => {
    const { action } = input;
    const run = handedOnRun(action, deps.readRun);
    const source = run && (await deps.sourceFor(run));
    if (!run?.threadId || !source) return;
    const names = await botNamesFrom(deps.database)([
      source.botId,
      action.botId,
    ]);
    const work = {
      fromBotId: source.botId,
      toBotId: action.botId,
      actorId: action.actorId,
      threadId: run.threadId,
      runId: action.runId,
      depth: run.depth ?? 0,
      ...(run.initiator ? { initiator: run.initiator } : {}),
      fromName: names.get(source.botId),
      toName: names.get(action.botId),
      task: "A step that waited for the person's answer.",
    };
    // Its person's account was disabled since they answered, back by now or not, and others read it there:
    // a hop's own answer is not posted then either (`offInGroup`).
    if (
      (await workVoided(work.actorId)) &&
      (await shared({ ...work, answerIn: work.threadId }).catch(() => false))
    )
      return;
    await deps.queue.offer({
      kind: HANDOFF_KIND,
      key: `relay:approved:${input.key}`,
      payload: {
        ...answerGoingHome(work, input.text),
        answerId: input.key,
      },
    });
  };
}
