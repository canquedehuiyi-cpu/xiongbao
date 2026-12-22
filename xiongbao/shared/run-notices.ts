/**
 * What the run harness says to the model when a run is about to end unfinished.
 *
 * Every sentence the harness itself puts in front of the model lives here and nowhere else, so the
 * wording can be changed in one place without touching the mechanism that decides when to send it
 * (`toolkit/src/runtime/last-step.ts`). Each one is sent as a one-turn message: it is added to
 * the prompt of the call it is for and never written to the conversation, so the person never sees
 * it and the next run never inherits it.
 */

import { type PlanItem, UPDATE_PLAN_TOOL } from "./plan";

/**
 * Sent with a run's last step, which goes to the model with its tools switched off.
 *
 * Before this the step was silent: the model was handed no tools and no reason, and a routine
 * twenty lookups deep ended "I'll fetch the rest now" on a step where it could fetch nothing.
 */
export const LAST_STEP_NOTICE =
  "This is the last step of this run, so your tools are now off. Answer now from what you already have: give the result first, then say what you did not get to and why.";

/**
 * Sent to the model, on that one call only, in the step right after its `ask_person` reached somebody
 * (the host's `answersAfter`). Its tools are off for that step: it says the question in its own words
 * and the turn ends there, and the person's answer starts the next turn. Real runs asked and then went
 * straight on, filling in the very file the question was about. Never written into the conversation.
 */
export const ASKED_PERSON_NOTICE =
  "You have just put a question to the person, so your tools are now off. Ask it now in your own words, plainly, and stop there: do not answer it yourself and do not go on with the work until they reply.";

/**
 * Sent to the model, on that one call only, when a run has 10 steps left before its last step
 * (`lastStep - step === 10`, and only when the run's limit is at least 15 steps). A long task that
 * keeps looking never notices its budget running out; this tells it to stop collecting and put
 * what it has into the deliverable while it still has tools. Never written into the conversation.
 */
export const STEPS_LEFT_10_NOTICE =
  "10 steps left in this run. Stop looking for new material: put what you already have into the deliverable, hand it in if you can, and say what you did not get to.";

/**
 * Sent on that one call only when a run has 3 steps left before its last step (and its limit is at
 * least 4 steps): the final chance to hand in or answer while tools still work. Never written into
 * the conversation.
 */
export const STEPS_LEFT_3_NOTICE =
  "3 steps left in this run. Hand in now, or answer with the result and what is missing.";

/**
 * How much of the accepted criteria a checkpoint quotes back: the first 600 characters, then "…".
 * `accept_task` takes up to 1000; a checkpoint is a reminder, not a second copy of the card.
 */
export const CHECKPOINT_CRITERIA_CHARS = 600;

/**
 * The sentence that quotes the criteria the run accepted (`accept_task`'s `criteria`), or empty when
 * there are none, so the notice reads on without it. « and » inside become 「 and 」, so the quote
 * closes once, and line breaks become one space, so it stays one line; then it is cut to
 * {@link CHECKPOINT_CRITERIA_CHARS}.
 */
function quotedCriteria(criteria: string | undefined): string {
  const text = (criteria ?? "")
    .replaceAll("«", "「")
    .replaceAll("»", "」")
    .replace(/\s*[\r\n]+\s*/g, " ")
    .trim();
  if (!text) return "";
  const chars = Array.from(text);
  const quoted =
    chars.length > CHECKPOINT_CRITERIA_CHARS
      ? `${chars.slice(0, CHECKPOINT_CRITERIA_CHARS).join("")}…`
      : text;
  return ` The acceptance criteria you accepted: «${quoted}».`;
}

/**
 * Sent on that one call only when a run reaches half of its steps (`step === floor(lastStep / 2)`,
 * and only when the run's limit is at least 15 steps). Runs that ran away had long since met their
 * task and kept polishing against a bar they set themselves; the 10-step line came too late to stop
 * them. This asks for the check against the task's own criteria while there is room to deliver.
 *
 * `criteria` is what the card the run is working on was accepted with (the latest accepted
 * `accept_task`, `toolkit/src/runtime/last-step.ts`): quoted back, because a checkpoint that only said
 * "the task's acceptance criteria" was ignored (验收 B1, 2026-12-03: the model had met them on step 45
 * and polished for 118 steps more). Without them it asks after the task's acceptance criteria instead;
 * "deliver now" then means handing in the answer. Never written into the conversation.
 */
export function checkpointHalfNotice(criteria?: string): string {
  const quoted = quotedCriteria(criteria);
  return `Halfway through this run's steps.${quoted} Check ${quoted ? "them" : "the task's acceptance criteria"} item by item: if they are met, deliver now and put any remaining polish in the delivery note instead of refining further.`;
}

/**
 * Sent on that one call only when a run reaches three quarters of its steps
 * (`step === floor(lastStep * 3 / 4)`, limit at least 15). Harder than the halfway one: the next step
 * either delivers, or names each criterion still unmet and what is missing and then works only on
 * those, with no more checks or polish. Not a bare reply: a run nobody watches would end on it with the
 * work half done. `criteria` as for {@link checkpointHalfNotice}. Never written into the conversation.
 */
export function checkpointThreeQuartersNotice(criteria?: string): string {
  const quoted = quotedCriteria(criteria);
  return `Three quarters of this run's steps are used.${quoted} Your next step must be one of two: deliver now (list what is still imperfect in the delivery note), or name ${quoted ? "each criterion" : "each of the task's acceptance criteria"} that is still unmet and exactly what is missing, then work only on those. Do not run more checks or polish further.`;
}

/**
 * Sent with every step of a run that is closed in on (`toolkit/src/runtime/wrap-up.ts`): three quarters
 * of its steps used, its deliverable `file` written `since` steps before, and nothing handed in yet. Those
 * steps are offered only the tools that read, change files and hand in, so it can fix what it has
 * already found and deliver, and cannot start another check. A run in 验收 D (2026-12-03) had its report
 * on step 46 and checked it for 80 steps more through five notices. Never written into the conversation.
 */
export function wrapUpNotice(file: string, since: number): string {
  return `Your deliverable ${file} was written ${since} steps ago and three quarters of this run's steps are used, so running commands, the web and other new checks are now off for this run. Fix only what you have already found in it, then deliver now (deliver_task if you took a card, otherwise your answer), and list in the delivery note anything you could not verify.`;
}

/**
 * Sent on that one call only when a run keeps running the same kind of successful check: a shell
 * command with the same fingerprint (`toolkit/src/runtime/command-shape.ts`) exited 0 for the 4th time
 * in this turn, and the run is at least halfway through its steps. Runs that ran away (2026-12-02)
 * re-ran the same `build && soffice && python3 - <<EOF <new probe> EOF` eight times and more, each
 * new probe finding a new flaw against a bar the task never set. Once per fingerprint per turn, never
 * on the last step; on the call that also has a step notice, both go in one message, this one first.
 * Never written into the conversation.
 */
export function repeatedCheckNotice(times: number): string {
  return `You have run the same kind of successful check ${times} times. If the acceptance criteria are met, deliver now and list what is still imperfect; otherwise work only on what the criteria still require instead of adding new checks.`;
}

const READ_TARGET_CHARS = 160;

/**
 * Sent on that one call only when a run keeps reading small line windows of the same file without
 * modifying it (`toolkit/src/runtime/repeated-checks.ts`, T-07). Long research runs looped across
 * dozens of narrow `sed -n` / `awk` / `head` / `tail` / `computer_read_file` slices on one saved
 * file instead of searching or reading a broader section. Once per target file per turn, never on
 * the last step, and never written into the conversation.
 */
export function repeatedReadNotice(target: string, times: number): string {
  const cleaned = target.replace(/\s*[\r\n]+\s*/g, " ").trim() || "this file";
  const chars = Array.from(cleaned);
  const shown =
    chars.length > READ_TARGET_CHARS
      ? `${chars.slice(0, READ_TARGET_CHARS - 1).join("")}…`
      : cleaned;
  return `You have read small line slices of ${shown} ${times} times without editing it. Instead of continuing narrow slice-by-slice reads, search it with computer_grep (or rg) for the exact terms you need, read a larger section at once, or move on to writing the deliverable from what you already have.`;
}

/**
 * Sent when a run's answer ends on a promise of work it did not do: "I'll fetch the rest now", and
 * no call after it. `promise` is the model's own sentence, quoted back as it wrote it.
 */
export function promiseNudge(promise: string): string {
  return `You said "${promise}" but made no tool call. Do it now, or finish with the result and what is missing.`;
}

/**
 * The plan a Bot writes with `update_plan` (`plan.ts`), passed on from here so the run harness reads
 * it through the module it already reads its notices from.
 */
export {
  type PlanItem,
  readPlan,
  UPDATE_PLAN_TOOL,
} from "./plan";

/**
 * What the run harness reads of the verification loop (`verify.ts`), passed on from here for the same
 * reason as the plan: one module for everything it says to the model and everything it reads to decide.
 */
export { COMMAND_TOOL, type MadeCall, unverifiedChanges } from "./verify";

/**
 * Sent when a run would end with items of its own plan not done: the plan it wrote with
 * `update_plan` in this run, as its latest call left it. In the person's language, as the plan is.
 */
export function planNudge(open: readonly PlanItem[]): string {
  const listed = open.map((item) => item.text).join("；");
  return `计划里还有 ${open.length} 项没做完：${listed}，继续做，或者用 ${UPDATE_PLAN_TOOL} 说明为什么不做。`;
}

/**
 * Sent when a run would end after changing files it never checked: nothing that looks like a test,
 * build or lint ran after the last change. Once per run. The model may still end, but has to have
 * looked first: run the project's own check, or say why there is none.
 */
export function verifyNudge(files: readonly string[]): string {
  const listed = files.slice(0, 5).join("、");
  const more = files.length > 5 ? ` 等 ${files.length} 个文件` : "";
  return `你改过 ${listed}${more}，之后没有跑任何测试、构建或校验命令。收尾前先跑一次项目里现成的测试或校验（没有就自己写一条最小检查），读完输出再下结论；确实无法校验，就在回答里说明原因。`;
}

/** One part of a routine's checklist, by its number, as a nudge lists it. */
export type OpenPart = { number: number; text: string };

/** Sent when a routine's answer leaves parts of its checklist open, alone or after a promise. */
export function openPartsNudge(open: readonly OpenPart[]): string {
  const listed = open.map((part) => `${part.number}. ${part.text}`).join("; ");
  return `These parts of the routine are still open: ${listed}. Do them now, or close each one by its number as Done, Blocked (with the reason) or Skipped (with the reason).`;
}

/**
 * The checklist a multi-part routine's firing carries, added under the instruction for the model.
 * The parts are the instruction's own list items, numbered as the model is asked to close them.
 */
export function checklistNotice(parts: readonly string[]): string {
  return [
    `This routine has ${parts.length} parts. Before you finish, close every one by its number: Done, Blocked (with the reason) or Skipped (with the reason).`,
    ...parts.map((part, index) => `${index + 1}. ${part}`),
  ].join("\n");
}

/**
 * The AG-UI `CUSTOM` event a person's run sends when it used up every step it was allowed, and its
 * model was made to answer with its tools off.
 *
 * A run a person started that is still calling tools on its last step is given one more budget of
 * steps (`answersOnLastStep` in the toolkit's `last-step.ts`). If it reaches the end of that
 * too, its last step answers without tools, and this event goes out in the run's own stream, just
 * before `RUN_FINISHED`, so the chat can offer to carry on (「已用完 N 步 · 继续」). Because it rides in
 * the run's stream, the runner stores it with the run's other events, and a reload replays it.
 *
 * Never sent for a run nobody is watching: a routine or a check-in has its own budget and nobody to
 * press "carry on".
 */
export const STEP_LIMIT_EVENT = "step-limit";

/** What {@link STEP_LIMIT_EVENT} carries. */
export type StepLimitPayload = {
  /** How many model steps the run took, its last (the one without tools) included. */
  steps: number;
};

const EPHEMERAL_NOTICE = Symbol.for("xiongbao.runtime.ephemeralNotice");

/**
 * Marks a transient `role: "user"` message appended only for a single model step (e.g. `told()` in
 * `toolkit/src/runtime/last-step.ts`). Stored as a non-enumerable symbol so it never enters JSON
 * payloads sent to model providers or structural equality checks.
 */
export function markEphemeralNotice<T extends object>(message: T): T {
  Object.defineProperty(message, EPHEMERAL_NOTICE, {
    value: true,
    enumerable: false,
  });
  return message;
}

/** Whether a prompt message was created as a transient per-step runtime notice. */
export function isEphemeralNotice(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as Record<symbol, unknown>)[EPHEMERAL_NOTICE] === true
  );
}

/**
 * How a message that carries a tool's picture starts (`server/src/tool-images.ts`). A provider takes a
 * picture only in a `role: "user"` message, so one is added after the tool's result on the way to the
 * model, and by the time the model's prompt is read nothing but its words tells it from the person's.
 */
export const TOOL_PICTURE_MARK = "[Tool picture, not from the person]";

/** Whether a message is a tool's picture put in front of the model, not something the person said. */
export function isToolPicture(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user" || !Array.isArray(content)) return false;
  const first = content[0] as { type?: unknown; text?: unknown } | undefined;
  return (
    first?.type === "text" &&
    typeof first.text === "string" &&
    first.text.startsWith(TOOL_PICTURE_MARK)
  );
}
