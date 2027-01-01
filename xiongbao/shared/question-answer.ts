/**
 * 本人回答员工的问题，写进对话的那一条：前面抄着问题，空一行，再是本人的话。
 *
 * 抄的问题里不留空行，头一个空行以后就都是本人说的。问题是员工写的，里面可能抄着网页上的话，不能混进本人的话里。
 */
const LEAD = "In response to your question: ";

export const answerToQuestion = (question: string, response: string) =>
  `${LEAD}${question.trim().replace(/\s*\n\s*\n/g, "\n")}\n\n${response}`;

/** 分开 {@link answerToQuestion} 写的那一条；不是它写的就是 null。 */
export function splitAnswer(
  text: string,
): { question: string; answer: string } | null {
  const end = text.startsWith(LEAD) ? text.indexOf("\n\n") : -1;
  return end < 0
    ? null
    : { question: text.slice(LEAD.length, end), answer: text.slice(end + 2) };
}
