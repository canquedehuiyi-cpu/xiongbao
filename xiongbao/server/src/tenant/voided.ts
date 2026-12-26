/**
 * What a piece of work that was waiting when its person's whole account was disabled says, wherever they
 * look for it: their account is back, the work is not, and asking for it again is theirs to do
 * (`./void-waiting.ts`).
 */
export const VOIDED_REASON =
  "账号停用过，停用前还没做完的活已经作废，不会自己接着做。还需要的话，请重新交代。";

/** The same in a group, where everybody reads it and nobody else's account is their business. */
export const VOIDED_IN_GROUP = "这一轮没有接着做，需要的话请重新说一遍。";

/** Whether an approval ended this way: whatever the person had answered to it, it no longer allows anything. */
export const isVoided = (request: {
  result?: { error?: string } | null;
}): boolean => request.result?.error === VOIDED_REASON;
