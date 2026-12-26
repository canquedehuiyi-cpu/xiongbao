/**
 * A crew's step, or an automation's firing, whose Bot asked its person to the computer (or to sign in to a
 * site) and nobody came in time.
 *
 * The person's answer later settles a goal and a routine run, and nothing tells the step or the firing
 * (`passwords/resume.ts`). Left waiting, they would wait for good, and the steps after would never run. So
 * they end as not done, and say why.
 */

/** Read by a group too, so it speaks of "本人". Whether the Bot carries on afterwards is not certain. */
export const NOBODY_CAME =
  "员工要本人到电脑前处理一下，没等到，这次先记成没做完。本人处理以后，员工可能会自己接着做；要重试，请先看看它做到哪了，免得做两遍。";

const AT_THE_COMPUTER = new Set([
  "computer_handoff",
  "computer_secret",
  "computer_sign_in",
]);

/** Whether a turn stopped for its person at the computer, or at a sign-in form: not for an approval. */
export function waitsAtComputer(waiting: Record<string, unknown>): boolean {
  return Boolean(
    !waiting.approvalId &&
      (waiting.waitId ||
        waiting.signInRequestId ||
        AT_THE_COMPUTER.has(String(waiting.kind))),
  );
}
