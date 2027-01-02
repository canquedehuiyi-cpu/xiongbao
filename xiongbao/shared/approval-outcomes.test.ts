import { expect, test } from "bun:test";
import * as outcomes from "./approval-outcomes";

// Read off the module, so a sentence it is missing fails the case about it, not the whole file.
const {
  ALREADY_WAITING,
  DECLINED_BY_PERSON,
  doneByPerson,
  HANDLED_BY_PERSON,
  notDoneOnRecheck,
  OUTCOME_UNKNOWN,
  outcomeForPerson,
  WITHDRAWN_APPROVALS_OFF,
  WITHDRAWN_RULE_ALLOWS,
} = outcomes;

/*
 * A step that was not carried out comes back with a sentence written to the Bot, and the app drew it
 * as it stood: a person read "Do not try this action ... again" about their own decision. These are
 * the sentences the server sends (server/src/approvals/service.ts re-exports these constants), each
 * with what the person reads instead.
 */

test.each([
  [DECLINED_BY_PERSON, "你拒绝了这一步。"],
  [ALREADY_WAITING, "这一步已经在等你答复了。"],
  [WITHDRAWN_APPROVALS_OFF, "已撤回：你关掉了「改动前先问我」。"],
  [WITHDRAWN_RULE_ALLOWS, "已撤回：你保存的一条规则现在允许这样做。"],
  [outcomes.NO_ANSWER_YET, "还没有结果：这一步在等你决定，或者还没做完。"],
])("the server's sentence %#: the person reads their own", (sent, read) => {
  expect(outcomeForPerson(sent)).toBe(read);
});

test("a step the person did themselves reads as theirs, and as done", () => {
  // Word for word what the server answers after "I did it myself". It was drawn as a red refusal
  // reading "Do not repeat it; continue from what they have done."
  const sent =
    "The person did this themselves. Do not repeat it; continue from what they have done.";
  expect(outcomeForPerson(sent)).toBe("你自己完成了这一步。");
  expect(sent).toBe(HANDLED_BY_PERSON);
  expect(doneByPerson(sent)).toBe(true);
  expect(doneByPerson(DECLINED_BY_PERSON)).toBe(false);
});

test("a step whose outcome is unknown says so without telling the person what the Bot should do next", () => {
  // Word for word what the server answers when the process running an approved step stopped before
  // saving what happened. Its ending, "before asking the person again", is the Bot's next step.
  const sent =
    "This action was started but its outcome is unknown. It was not repeated. Check whether it happened before asking the person again.";
  expect(outcomeForPerson(sent)).toBe(
    "已经开始执行，但熊宝无法确定它是否完成，没有再执行一次。",
  );
  expect(sent).toBe(OUTCOME_UNKNOWN);
});

test("any other step not done keeps why, and loses the Bot's next step", () => {
  expect(
    outcomeForPerson(
      "Not done: The rule that allowed this was removed before it ran. Ask the person again if it is still needed.",
    ),
  ).toBe("没有执行：允许它的规则在它执行前被删除了。");
  expect(
    outcomeForPerson(
      "Not done: The approved action or resolved target has changed. Ask the person again if it is still needed.",
    ),
  ).toBe("没有执行：要做的事或要用的电脑变了，需要重新问你。");
  // A why it has no words for is kept as it came, after 「没有执行：」.
  expect(
    outcomeForPerson(
      "Not done: The disk is full. Ask the person again if it is still needed.",
    ),
  ).toBe("没有执行：The disk is full.");
  // One in Chinese ends with its own full stop, and the Bot's next step is left out there as well.
  expect(
    outcomeForPerson(
      notDoneOnRecheck(
        "批准以后，批准时用的那台电脑重新配对过，这个批准不再算数。",
      ),
    ),
  ).toBe(
    "没有执行：批准以后，批准时用的那台电脑重新配对过，这个批准不再算数。",
  );
  // A reason in parentheses can hold its own full stops; the sentence ends after them.
  expect(
    outcomeForPerson(
      "Not done: this action could not be carried out (the computer said: disk full. try later). Check whether it happened before asking the person again.",
    ),
  ).toBe(
    "没有执行：这一步没能完成（the computer said: disk full. try later）。",
  );
});

test("what an approved step that ran out of tries said until 0.2.28 still reads in the person's words", () => {
  expect(
    outcomeForPerson(
      "This action could not be carried out: disk full. try later. It was not run by this recovery attempt.",
    ),
  ).toBe("没有执行：这一步没能完成（disk full. try later）。");
});

test("a boundary's or the computer's own sentence is already for a person, and is left as it is", () => {
  const boundary = "Commands that delete files are not allowed here.";
  expect(outcomeForPerson(boundary)).toBe(boundary);
  expect(outcomeForPerson("")).toBe("");
});

test("nothing a person reads tells them what the Bot should do next", () => {
  for (const sent of [
    DECLINED_BY_PERSON,
    ALREADY_WAITING,
    WITHDRAWN_APPROVALS_OFF,
    WITHDRAWN_RULE_ALLOWS,
    HANDLED_BY_PERSON,
    OUTCOME_UNKNOWN,
    outcomes.NO_ANSWER_YET,
  ]) {
    const read = outcomeForPerson(sent);
    expect(read).not.toMatch(
      /\b(Do not|Try the action|Ask the person|wait for their answer)\b/,
    );
    expect(read).not.toMatch(/\byou asked\b/);
  }
});

test("every step that did not run says what happened, then the same two ways on", async () => {
  // These used to point three ways: "do not assume it succeeded", "run it again if it is still
  // needed" and "carry on without it", and a Bot told only the first did nothing with the gap.
  const { NO_ANSWER_CAME } = await import("./bot-prompt");
  const notRun = [
    NO_ANSWER_CAME,
    outcomes.NOT_RUN_WHILE_WAITING,
    WITHDRAWN_APPROVALS_OFF,
    WITHDRAWN_RULE_ALLOWS,
  ];
  for (const sentence of notRun) {
    expect(sentence?.startsWith("Not run: ")).toBe(true);
    expect(
      sentence?.endsWith(
        " Run it again if you still need it, or say in your answer that you could not get it.",
      ),
    ).toBe(true);
    // A person reads only what happened, never the Bot's next step.
    expect(outcomeForPerson(sentence ?? "")).not.toContain("Run it again");
  }
});

test("only what stands in for an answer says nothing of the step", () => {
  for (const nothing of [
    "",
    '{"waiting":true}',
    outcomes.UNANSWERED,
    outcomes.NO_ANSWER_YET,
    outcomes.NOT_RUN_WHILE_WAITING,
  ])
    expect(outcomes.saysNothingOfTheStep(nothing)).toBe(true);
  for (const said of [
    '{"ok":true}',
    '{"ok":true,"queued":true,"key":"k"}',
    "{not json",
    "null",
    DECLINED_BY_PERSON,
    outcomes.OUTCOME_UNKNOWN,
    undefined,
    [{ type: "text", text: "" }],
  ])
    expect(outcomes.saysNothingOfTheStep(said)).toBe(false);
});
