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

/**
 * On a crew's step that stays parked with no wait on record: a page asked for a person, or the person was
 * at the wheel already. Their answer finds no turn to carry on (`passwords/resume.ts`), and the page's
 * button moves on to the next step.
 */
export const NOT_COMING_BACK =
  "员工要本人到电脑前处理一下。处理好以后，员工不会自己回来做这一步：点「我处理完了」会把这一步当成做完，直接做下一步；要让员工做，请重新开一次。";

const SAID_CHARS = 300;

/**
 * On a crew's step that stays parked after its Bot went on: without its person, or after they came but
 * stopping before it said anything. It may have done the work, and nothing but this shows what it said:
 * told only to start the run again, they would have it done twice.
 */
export function wentOnNote(said: string): string {
  const words = Array.from(said.replace(/\s+/g, " ").trim());
  const last =
    words.length === 0
      ? "，没说做成没有"
      : `，最后说：「${words.slice(0, SAID_CHARS).join("")}${words.length > SAID_CHARS ? "…" : ""}」`;
  return `员工自己接着往下做了${last}。做成了就点「我处理完了」，直接做下一步；没做成，请先看看做到哪了，再重新开一次，免得做两遍。`;
}

/**
 * On a crew's step that stays parked after its Bot went on and broke before it had begun: a model that was
 * too busy, say. Nothing was done, so starting the run again does nothing twice.
 */
export const NOT_BEGUN_IN_STEP =
  "员工接着做的时候停了，还没开始做，什么都没有改动。要让员工做，请重新开一次；已经自己处理好了，就点「我处理完了」，直接做下一步。";

/** The same, with a question of the Bot's still open: the answer carries it on. */
export const NOT_BEGUN_ASKED_IN_STEP =
  "员工接着做的时候停了，还没开始做，什么都没有改动。它问了你一句话，还在等你答：答了它就接着做，不用重新开一次。";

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

/** What a crew's step parked at the computer says of itself: nothing while a wait is on record. */
export const parkedNote = (
  waiting: Record<string, unknown>,
): string | undefined =>
  waiting.waitId || waiting.signInRequestId ? undefined : NOT_COMING_BACK;

/**
 * What a crew's step does when its turn stopped for its person at the computer; undefined for any other
 * stop. A WakerFlow's step fails, and is retried from there. A crew's run has no retry: its page has
 * 「我处理完了」, so it stays parked, unless the turn ran out of its own time, which has always been a failure.
 * Parked with nobody to carry it on, it says so (`note`).
 */
export function stepAtComputer(
  waiting: Record<string, unknown>,
  inFlow: boolean,
): { fails: true } | { fails: false; note?: string } | undefined {
  if (!waitsAtComputer(waiting)) return undefined;
  if (inFlow || waiting.outOfTime) return { fails: true };
  const note = parkedNote(waiting);
  return note ? { fails: false, note } : { fails: false };
}
