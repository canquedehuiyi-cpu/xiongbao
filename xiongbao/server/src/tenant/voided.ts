export {
  APPROVAL_ACCESS_REVOKED,
  isVoided,
  saysVoided,
  VOIDED_ACTION_REASONS,
  VOIDED_REASON,
  VOIDED_WORDS,
  withoutWhoseAccount,
} from "@xiongbao/shared/voided-work";

/** `VOIDED_REASON` in a group, where everybody reads it and nobody else's account is their business. */
export const VOIDED_IN_GROUP = "这一轮没有接着做，需要的话请重新说一遍。";
/** The same, of a round whose approved action may have been done: said again, it would be done twice. */
export const GROUP_WAITING_ENDED = "这一轮没有接着做。";
