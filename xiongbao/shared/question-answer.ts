/**
 * 本人回答员工的问题，写进对话的那一条：前面抄着问题，空一行，再是本人的话。
 *
 * 抄的问题里不留空行，头一个空行以后就都是本人说的。问题是员工写的，里面可能抄着网页上的话，不能混进本人的话里。
 */
const LEAD = "In response to your question: ";

export const answerToQuestion = (question: string, response: string) => {
  const lines = question
    .trim()
    .split("\n")
    .filter((line) => line.trim());
  return `${LEAD}${lines.map((line) => line.trimEnd()).join("\n")}\n\n${response}`;
};

/**
 * 分开 {@link answerToQuestion} 写的那一条；不是它写的就是 null。以前存下的那些，抄的问题里还留着空行：`asked` 是员工在这段
 * 对话里问过的原话，对得上就照它分，不然问题的后半截会算成本人说的。
 */
export function splitAnswer(
  text: string,
  asked: readonly string[] = [],
): { question: string; answer: string } | null {
  if (!text.startsWith(LEAD)) return null;
  const rest = text.slice(LEAD.length);
  const lengths = asked
    .map((question) => question.trim())
    .filter((question) => question && rest.startsWith(`${question}\n\n`))
    .map(({ length }) => length);
  const end = lengths.length ? Math.max(...lengths) : rest.indexOf("\n\n");
  return end < 0
    ? null
    : { question: rest.slice(0, end), answer: rest.slice(end + 2) };
}
