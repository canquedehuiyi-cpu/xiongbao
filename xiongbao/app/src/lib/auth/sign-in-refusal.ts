/**
 * What to say when a provider sent somebody back with `?error=`.
 *
 * Only the code is read. The address also carries a description, and anybody can write a link with a
 * description of their own in it: shown, it would be their words under this product's name.
 */
const REFUSALS: Record<string, string> = {
  signup_closed:
    "这里不开放自行注册。请向管理员要一个邀请链接，再用收到邀请的邮箱登录。",
  sso_required: "你的组织要求使用单点登录。",
  account_not_linked:
    "这个邮箱已经有账号了，但不是用这种方式登录的。请用原来的方式登录。",
  access_denied: "你取消了授权，没有登录。",
};

export function signInRefusal(code: string | undefined): string | null {
  if (!code) return null;
  return Object.hasOwn(REFUSALS, code)
    ? (REFUSALS[code] ?? null)
    : "没能登录。请再试一次，还是不行就联系管理员。";
}
