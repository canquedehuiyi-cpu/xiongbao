import type { Context } from "hono";
import type { AppVariables } from "./guards";

/** Optional header sent by newer browser pages so a stale tab cannot act as another signed-in account. */
export const EXPECTED_USER_HEADER = "x-xiongbao-expected-user-id";
export const SESSION_ACCOUNT_CHANGED_CODE = "session_account_changed";

/**
 * Refuse a request whose caller-supplied expected account header does not match the authenticated
 * session actor. Never grants access or replaces session authentication.
 *
 * Checks every header name in `headers` and fails closed: any valid mismatch yields 409 before a
 * malformed value yields 400.
 */
export function checkExpectedUser(
  context: Context<{ Variables: AppVariables }>,
  headers: readonly string[] = [EXPECTED_USER_HEADER],
) {
  let invalid = false;
  for (const header of headers) {
    const raw = context.req.header(header);
    if (raw === undefined) continue;
    const expected = raw.trim();
    if (!expected || expected.length > 200) {
      invalid = true;
      continue;
    }
    if (expected !== context.var.actor.id) {
      return context.json(
        {
          error: "当前登录账号已变化，请刷新页面后重试。",
          code: SESSION_ACCOUNT_CHANGED_CODE,
        },
        409,
      );
    }
  }
  if (invalid) {
    return context.json({ error: "Expected account header is invalid." }, 400);
  }
  return undefined;
}
