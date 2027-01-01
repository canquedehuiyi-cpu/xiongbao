import { VOIDED_ACTION_REASONS } from "@xiongbao/shared/voided-work";

export {
  APPROVAL_ACCESS_REVOKED,
  isVoided,
  saysVoided,
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  VOIDED_STEP,
  VOIDED_WORDS,
  withoutWhoseAccount,
} from "@xiongbao/shared/voided-work";

/**
 * What a conversation says under what its person had just sent from the page as their account was disabled,
 * when no employee had been given it yet.
 */
export const VOIDED_UNSTARTED =
  "账号停用过，这句话还没有交给员工，什么都没有做，也不会自己接着做。还需要的话，请重新交代。";

/**
 * And when the page was only going on with what they had asked for before, bringing what came of a step it
 * had done itself: the steps before that are done.
 */
export const VOIDED_GOING_ON = VOIDED_ACTION_REASONS.maybe;

/**
 * What an employee outside says in the conversation where a piece of work was queued: it had been told there
 * that the work would start by itself.
 */
export const VOIDED_QUEUED =
  "账号停用过，之前排队的这件活还没开始就作废了，什么都没有做，也不会自己开始。还需要的话，请重新交代。";
/** The same where an action was done in that conversation before: what waited may be a later round of that work. */
export const VOIDED_QUEUED_ACTED =
  "账号停用过，之前排队的这件活还没开始就作废了，不会自己开始。前面的动作有的可能已经做了，请先看看，再决定要不要重新交代。";

/** `VOIDED_REASON` in a group, where everybody reads it and nobody else's account is their business. */
export const VOIDED_IN_GROUP = "这一轮没有接着做，需要的话请重新说一遍。";
/** The same, of a round whose approved action may have been done: said again, it would be done twice. */
export const GROUP_WAITING_ENDED = "这一轮没有接着做。";
