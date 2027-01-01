/**
 * 员工接着做的一轮只答了一段话，卡就停在待查收（服务器 `tasks/answer-only.ts`）：交付记录的第一句写着只有这些、或者要先核对什么，
 * 答它。别的卡是 null。本人看过以前，哪里都不说它「完成了」「已提交」。
 */
export function wordsOnlyOf(ref: unknown): string | null {
  const { wordsOnly, notes } = (ref ?? {}) as {
    wordsOnly?: unknown;
    notes?: unknown;
  };
  if (wordsOnly !== true || !Array.isArray(notes)) return null;
  const [first] = notes;
  return typeof first === "string" && first !== "" ? first : null;
}
