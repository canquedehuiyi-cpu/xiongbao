/**
 * Whether the app has to ask for the agreement to the published terms and privacy policy first. The
 * server holds the same line (`server/src/legal/gate.ts`): until the person agrees it refuses every
 * request that changes anything, with this code.
 */
export const CONSENT_DUE = "legal_consent_required";

/** Shown where a request was refused for it. The server's own sentence sends people to the web page. */
export const CONSENT_REFUSED_MESSAGE =
  "还没有同意《用户协议》和《隐私政策》，这次操作没有完成。同意后再试一次。";
export const CONSENT_OUTDATED_MESSAGE =
  "《用户协议》和《隐私政策》刚刚更新过，请阅读新的版本后再同意。";

/** What the server last said, and about whom: an answer about one person says nothing about the next. */
export type ConsentAnswer = { userId: string; due: boolean };
export type ConsentGate = "open" | "checking" | "ask";

/** What `GET /api/me` answers, as far as this goes. A server from before the terms leaves it out. */
export function consentDue(user: { legalConsentDue?: unknown }): boolean {
  return user.legalConsentDue === true;
}

/** `checking` until the server has answered for the person signed in now. Signed out, there is nobody to ask. */
export function consentGate(
  userId: string | undefined,
  answer: ConsentAnswer | undefined,
): ConsentGate {
  if (!userId) return "open";
  if (answer?.userId !== userId) return "checking";
  return answer.due ? "ask" : "open";
}

/** Whether a refused request's body says that the agreement is what is missing. */
export function isConsentRefusal(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    body.code === CONSENT_DUE
  );
}
