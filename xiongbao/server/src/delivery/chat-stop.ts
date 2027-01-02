import type { Message } from "@ag-ui/client";
import { textOf } from "../agents/message-text";

/**
 * 「停下」 said in a chat app, which has no stop button: it does what the page's button does, and takes back
 * with the turn what that left for a computer that is away, and what was approved and has yet to go on
 * (`giveUp`, `devices/queue.ts`). Having taken only that back counts as stopped too, for to the person it was
 * the same work; otherwise their word is passed on to the employee, and the computer still does it later.
 *
 * With a `runId`, only that one turn is meant. If it is not at work, what goes on in the conversation was asked
 * for elsewhere, and nothing of it is touched.
 *
 * Answers what they had asked for, if that is known, or nothing where there was nothing to stop.
 */
export const createChatStop =
  (
    runner: {
      atWorkOn(threadId: string): Message | undefined;
      stop(input: { threadId: string }): Promise<boolean | undefined>;
      stopWorkOn(threadId: string, runId: string): Promise<boolean | undefined>;
    },
    giveUp: (ownerUserId: string, threadId: string) => Promise<unknown[]>,
  ) =>
  async (
    { ownerUserId, threadId }: { ownerUserId: string; threadId: string },
    runId?: string,
  ): Promise<{ asked?: string } | undefined> => {
    const asked = textOf(runner.atWorkOn(threadId)?.content);
    const stopped = await (runId
      ? runner.stopWorkOn(threadId, runId)
      : runner.stop({ threadId }));
    if (runId && !stopped) return undefined;
    const givenUp = await giveUp(ownerUserId, threadId);
    if (!stopped && givenUp.length === 0) return undefined;
    return asked ? { asked } : {};
  };
