/**
 * What a piece of work that was waiting when its person's whole account was disabled says, wherever they
 * look for it: their account is back, the work is not, and asking for it again is theirs to do
 * (`server/src/tenant/void-waiting.ts`). A screen that calls a failure an error reads this first.
 */
export const VOIDED_REASON =
  "账号停用过，停用前还没做完的活已经作废，不会自己接着做。还需要的话，请重新交代。";

/**
 * The same words where everybody reads them (a group, the preview in a colleague's list): what stopped and
 * what to do stay, whose account it was does not.
 */
export const withoutWhoseAccount = (said: string): string =>
  WHOSE_ACCOUNT.reduce(
    (left, [mine, everyones]) => left.replaceAll(mine, everyones),
    said,
  );
/** How each of the fixed sentences begins (the rest are in `server/src/tenant/voided.ts`), and for everybody. */
const WHOSE_ACCOUNT = [
  [
    "账号停用过，停用前还没做完的活已经作废，不会自己接着做。",
    "这件活停在这里，不会自己接着做。",
  ],
  ["账号停用过，停用前留下的这一条已经作废，", "停在这里的这一条已经作废，"],
  ["账号停用过，这句话还没有交给员工，", "这句话还没有交给员工，"],
  ["账号停用过，之前排队的这件活", "之前排队的这件活"],
  // The same, naming who it had been handed to (`sayWhereHopWasAsked`).
  ["账号停用过，交给", "交给"],
] as const;

/**
 * The same, of work that had stopped for the person's decision, by what became of the action they decided
 * on (`actionBecame`, server/src/approvals/action-became.ts). Told only to ask for the work again, they
 * would have it done twice.
 */
export const VOIDED_ACTION_REASONS = {
  /** True whichever of them it was: another may still be waiting for their decision. */
  done: "账号停用过，停用前还没做完的活已经作废，不会自己接着做。你批准过的动作有的已经做了，不要再做一遍；还需要的话，请先看看做到哪里，只交代剩下的。",
  unsure:
    "账号停用过，停用前还没做完的活已经作废，不会自己接着做。你允许的那个动作已经开始做，但没有确认做成。请先看看它有没有生效，再决定要不要重新交代。",
  /** Something was done before, and which of it was for this work nobody can tell. */
  maybe:
    "账号停用过，停用前还没做完的活已经作废，不会自己接着做。前面的动作有的可能已经做了，请先看看，再决定要不要重新交代。",
};

/** Every way a card or a run says it is void, also where a colleague may come to read it. */
export const VOIDED_WORDS: readonly string[] = [
  VOIDED_REASON,
  ...Object.values(VOIDED_ACTION_REASONS),
].flatMap((said) => [said, withoutWhoseAccount(said)]);

export const saysVoided = (reason: string | null | undefined): boolean =>
  typeof reason === "string" && VOIDED_WORDS.includes(reason);

/**
 * What one step of void work says for itself: a decision or a question that waited for its person, an action
 * that waited for their computer. That one was not done; what the work had done before is not known here,
 * and asked for again only for this, it would be done twice.
 */
export const VOIDED_STEP =
  "账号停用过，停用前留下的这一条已经作废，没有照它做。要重新交代的话，请先看看前面做到哪里。";

/** What an approval says that came up to be carried out while its person was out. */
export const APPROVAL_ACCESS_REVOKED =
  "这个账号的访问权限已被收回，这一步没有执行。";

/**
 * Whether an approval ended this way, as its person came back or before that: whatever they had answered to
 * it, it no longer allows anything.
 */
export const isVoided = ({
  result,
}: {
  result?: { error?: string } | null;
}): boolean =>
  result?.error === VOIDED_REASON || result?.error === APPROVAL_ACCESS_REVOKED;
