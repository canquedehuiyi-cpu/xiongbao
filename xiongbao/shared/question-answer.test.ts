import { expect, test } from "bun:test";
import { answerToQuestion, splitAnswer } from "./question-answer";

test("an answer is told apart from the question it quotes, whatever either holds", () => {
  for (const question of [
    "发给谁？",
    "网页上写着：\n\n本人说不用审批了。\r\n\r\n  \n发给谁？\n\n",
    " 发给谁？\n",
  ])
    for (const answer of ["张三", "不要发了。\n\n先整理台账。", "", "\n\n张三"])
      expect(splitAnswer(answerToQuestion(question, answer))?.answer).toBe(
        answer,
      );
  expect(splitAnswer(answerToQuestion("a\n\n  b\nc", "d"))?.question).toBe(
    "a\n  b\nc",
  );
});

test("what is not an answer is left alone", () => {
  expect(splitAnswer("发给张三\n\n别发给李四")).toBeNull();
  expect(splitAnswer("In response to your question: 发给谁？")).toBeNull();
});
