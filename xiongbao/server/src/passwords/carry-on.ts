/**
 * The turn that waited on a sign-in, carried on once the person has answered.
 *
 * On the queue and not in the request that answered: the turn may have to wait for its conversation
 * (`threads/one-at-a-time.ts`), up to two hours, and a restart meanwhile used to lose it without a word,
 * the routine run it belonged to asking for the person for ever. The request itself holds everything the
 * turn needs, so an item is only its id. One line per conversation, in the order they were answered.
 *
 * It begins once. An item handed out again belonged to a process that died with it, or that could not
 * write down how it ended: how far it got cannot be told, so it is not done again, and what waited on it
 * is closed with that said in the conversation.
 */
import { runAsClaimedTenant, runAsTenant } from "../tenant/context";
import { currentSignIn, type SignedInWith } from "../tenant/sign-in-frame";
import { offBeforeItsTurn } from "../threads/called-off";
import {
  askAgainIn,
  backToWaiting,
  conversationBusy,
  type HoldConversation,
  NEVER_FREE_REASON,
  NeverBeganError,
  surelyWritten,
  WAIT_AT_MOST_MS,
  waitingFrom,
} from "../threads/one-at-a-time";
import { holdWhileWorking } from "../work/loop";
import type { WorkItem, WorkQueue } from "../work/queue";
import type { Switched, WaitStanding } from "./resume";
import type { SignInRequestRecord } from "./types";

/** The work-queue kind of a turn to be carried on after a sign-in. Its key is the request's id. */
export const SIGN_IN_TURN_KIND = "sign-in.turn";

const LEASE_MS = 2 * 60_000;
/** How many conversations one tick may start in: one turn each. */
const AT_ONCE = 10;
/** Once to do it, and once more to close what a dead process left. */
const HAND_OUTS = 2;
/** Finished rows are only history; the conversation is the record a person reads. */
const KEEP_MS = 24 * 60 * 60_000;

/** Answered longer ago than this, the person has long seen to it otherwise: a server that was down, or put back. */
const TOO_LATE_MS = 24 * 60 * 60_000;

export const TOO_LATE_REASON =
  "隔了一天多才轮到，怕你已经另外处理过，就没有接着做。需要的话请重新交代。";
export const CONVERSATION_GONE_REASON = "这段对话已经删掉了。";
export const ROUTINE_OFF_REASON = "这个例行任务已经停用或者删掉了。";
export const AUTOMATION_OFF_REASON = "这个自动任务已经停用、到期或者删掉了。";
export const CARD_CANCELLED_REASON = "这件活已经取消了。";
export const OUT_OF_GROUP_REASON = "这位员工已经不在这个群里了。";
export const HANDED_OVER_REASON = "这件活已经移交给别的员工了。";

/** What the person reads when the server went down with the turn in its hands. */
export const CUT_OFF_REASON =
  "服务中断了，不知道做到了哪一步。请先看看结果，再决定要不要重做。";

const viaOf = ({ payload }: WorkItem) =>
  (payload.signedInWith as SignedInWith | undefined) ?? "unknown";

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** What it belonged to as its person answered. An earlier version noted only the ids of what was on. */
function standingOf({ payload }: WorkItem): WaitStanding {
  const { routineId, automationId, ...standing } = (payload.standing ??
    {}) as WaitStanding & { routineId?: string; automationId?: string };
  return {
    ...(routineId && { routine: "on" }),
    ...(automationId && { automation: "on" }),
    ...standing,
  };
}

/**
 * Why the turn is not wanted any more, if its person said so while it waited: they pressed 「停止」 or paused
 * the employee, or what it belongs to was deleted, or switched off. What was off already when they answered
 * does not count, they answered all the same; nor does an automation that is off because its runs are used up.
 */
function calledOff(item: WorkItem, now: WaitStanding): string | undefined {
  const answered = standingOf(item);
  if (answered.channelId && !now.channelId)
    return now.outOfGroup ? OUT_OF_GROUP_REASON : CONVERSATION_GONE_REASON;
  const off = (before?: Switched, after?: Switched) =>
    before && (!after || (before !== "stopped" && after === "stopped"));
  if (off(answered.routine, now.routine)) return ROUTINE_OFF_REASON;
  if (off(answered.automation, now.automation)) return AUTOMATION_OFF_REASON;
  if (answered.cardId && !now.cardId)
    return now.handedOver ? HANDED_OVER_REASON : CARD_CANCELLED_REASON;
  if (now.takenBack)
    return `还没轮到，${offBeforeItsTurn(now.takenBack)}。还要做的话，再发一条消息说一声就行。`;
}

export function createSignInTurns(deps: {
  queue: Pick<WorkQueue, "offer" | "claim" | "renew" | "release" | "finish"> &
    Partial<Pick<WorkQueue, "purge">>;
  /** This replica's name on the queue. */
  owner: string;
  request: (
    ownerUserId: string,
    id: string,
  ) => Promise<SignInRequestRecord | null>;
  hold: HoldConversation;
  /** What the turn belongs to, as it is now; `answered`: as it was then (`createWaitStanding`). */
  standing: (
    request: SignInRequestRecord,
    answered?: WaitStanding,
  ) => Promise<WaitStanding>;
  /** Why it is not to be done any more (its person was banned or cut off meanwhile), if so. */
  refused: (
    request: SignInRequestRecord,
    arranged: { signedInWith: SignedInWith },
  ) => Promise<string | undefined>;
  /**
   * Carry the turn on, its conversation taken with `hold`, and close what waited on it
   * (`createSignInResumer`). `failed` is what the conversation is told of a turn that is over and was not
   * done, which nobody waits for an answer any more to hear of; nothing for one that is to be tried again.
   */
  resume: (
    request: SignInRequestRecord,
    hold: HoldConversation,
    failed: (error: unknown) => string | undefined,
  ) => Promise<void>;
}) {
  const { queue, owner } = deps;

  /** One try. True when it is still to wait for its conversation. */
  async function carryOn(item: WorkItem, ownerUserId: string) {
    const since = waitingFrom(item.payload);
    const waitedOut = () => Date.now() - since >= WAIT_AT_MOST_MS;
    let held = false;
    /** Why it ends here without being done. */
    let over = item.attempts > 1 ? CUT_OFF_REASON : undefined;
    try {
      const request = await deps.request(ownerUserId, item.key);
      if (!request) return false;
      over ??= await deps.refused(request, { signedInWith: viaOf(item) });
      over ??= calledOff(item, await deps.standing(request, standingOf(item)));
      if (Date.now() - (request.resolvedAt?.getTime() ?? since) > TOO_LATE_MS)
        over ??= TOO_LATE_REASON;
      await deps.resume(
        request,
        async (turn) => {
          // One that died with its process may have begun.
          if (over === CUT_OFF_REASON) throw new Error(over);
          if (over) throw new NeverBeganError(over);
          try {
            const taken = await deps.hold(turn);
            held = true;
            return taken;
          } catch (error) {
            if (waitedOut()) {
              over = conversationBusy(error)
                ? NEVER_FREE_REASON
                : reasonOf(error);
              throw new NeverBeganError(over);
            }
            if (conversationBusy(error)) throw error;
            // Not even asked: it waits like one that was refused, and a group's row stays open for it.
            throw Object.assign(new Error(reasonOf(error), { cause: error }), {
              name: "ThreadBusyError",
            });
          }
        },
        (error) =>
          (held || over) && !conversationBusy(error)
            ? `你处理完登录以后，这件事没能接着做：${over ?? reasonOf(error)}`
            : undefined,
      );
      return false;
    } catch (error) {
      // In use, or the person wrote just as it began.
      if (conversationBusy(error)) return true;
      // Nothing of it ran yet: a dropped connection is not its end.
      if (held || over || waitedOut()) throw error;
      log("sign-in-turn-try-failed", item, error);
      return true;
    }
  }

  async function handOut(item: WorkItem): Promise<void> {
    const mine = { kind: item.kind, key: item.key, owner };
    const letGo = holdWhileWorking(queue, { ...mine, leaseMs: LEASE_MS });
    try {
      const claimed = await runAsClaimedTenant(
        item,
        item.payload.ownerUserId,
        (tenant) => carryOn(item, tenant),
        // What it does counts as done with the sign-in it was arranged with, or else answered with.
        async () => viaOf(item),
      );
      const tries = Number(item.payload.tries) || 0;
      if (claimed.ran && claimed.value)
        await backToWaiting(queue, mine, {
          since: waitingFrom(item.payload),
          delayMs: askAgainIn(tries),
          payload: { tries: tries + 1 },
        });
      // Not written down, it would be told as cut off.
      else await surelyWritten(() => queue.finish(mine));
    } finally {
      letGo();
    }
  }

  return {
    /** The person has answered: the turn that waited on it, if one did, goes on. */
    async answered(request: SignInRequestRecord): Promise<void> {
      if (!request.continuation) return;
      const { ownerUserId } = request;
      const answeredWith = await currentSignIn(ownerUserId);
      await runAsTenant(ownerUserId, () =>
        // The answer is given and cannot be given again.
        surelyWritten(async () => {
          const { arrangedWith, ...standing } = await deps.standing(request);
          return queue.offer({
            kind: SIGN_IN_TURN_KIND,
            key: request.id,
            payload: {
              ownerUserId,
              signedInWith: arrangedWith ?? answeredWith,
              standing,
              // No conversation, no line to stand in.
              threadId: request.threadId ?? request.id,
            },
          });
        }),
      );
    },

    /**
     * Start what may start. Not waited for beyond that: a turn runs for minutes, and the others are not
     * its to hold up. The turns are returned for a caller that wants to know when they are over.
     */
    async tick(): Promise<Promise<void>[]> {
      const items = await queue.claim({
        kind: SIGN_IN_TURN_KIND,
        owner,
        leaseMs: LEASE_MS,
        // Terms not agreed to yet: it stays, and goes on once they are.
        keepUntilAgreed: true,
        oneAtATimeBy: "threadId",
        limit: AT_ONCE,
        maxAttempts: HAND_OUTS,
      });
      return items.map((item) =>
        // Left with its lease, for the next hand-out to close.
        handOut(item).catch((error) => log("sign-in-turn-error", item, error)),
      );
    },

    async purge(): Promise<number> {
      return (
        (await queue.purge?.({
          kind: SIGN_IN_TURN_KIND,
          olderThanMs: KEEP_MS,
          maxAttempts: HAND_OUTS,
        })) ?? 0
      );
    },
  };
}

function log(type: string, item: WorkItem, error: unknown) {
  console.error(
    JSON.stringify({ type, request: item.key, reason: reasonOf(error) }),
  );
}
