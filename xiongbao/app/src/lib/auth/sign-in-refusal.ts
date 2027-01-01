/**
 * What to say when a provider sent somebody back with `?error=`.
 *
 * Only the code is read. The address also carries a description, and anybody can write a link with a
 * description of their own in it: shown, it would be their words under this product's name.
 */
const REFUSALS: Record<string, string> = {
  signup_closed: "这里不开放自行注册。请联系管理员邀请你，再用那个邮箱登录。",
  access_removed: "这个账号已停用，请联系管理员。",
  account_closed: "这个账号已由本人注销。要恢复请联系管理员。",
  email_domain_refused:
    "这里不接受这个邮箱。请用公司的邮箱登录，或联系管理员。",
  sso_required: "你的组织要求使用单点登录。",
  account_only: "这里只能用熊宝账号登录。",
  account_not_linked:
    "这个邮箱已经有账号了，但不能用这种方式登录。以前用别的方式登录过的，请还用那种方式；没有的，请联系管理员。",
  directory_person_inactive:
    "你在公司目录里已停用或已删除，不能登录。请联系管理员。",
  directory_person_not_matched:
    "这次登录和公司目录对不上。请用公司的登录方式；用的就是它的，请稍后再试，还是不行就联系管理员。",
  address_not_accepted:
    "这个邮箱不能这样开账号。有邀请链接的，打开链接用邮箱注册；没有的请联系管理员。",
  access_denied:
    "没有登录：你取消了授权，或者那边没有给你开通。请再试一次，还是不行就联系管理员。",
};

/** What the password form is refused with besides, in the words of the library that checks passwords. */
const PASSWORD_REFUSALS: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不对。",
  INVALID_EMAIL: "这个邮箱地址写得不对，请检查一下。",
  USER_ALREADY_EXISTS: "这个邮箱已经有账号了，请直接登录。",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "这个邮箱已经有账号了，请直接登录。",
};

/**
 * What to say when the password form was refused: always in Chinese. Our own server mostly says it that
 * way already, and more exactly than its code does; the rest is English and goes by the code.
 */
export function passwordRefusal(
  error: { code?: string; message?: string; status?: number },
  otherwise: string,
): string {
  if (error.message && /\p{Script=Han}/u.test(error.message))
    return error.message;
  if (error.status === 429) return "试得太频繁了，请过一会儿再试。";
  const words = { ...REFUSALS, ...PASSWORD_REFUSALS };
  return error.code && Object.hasOwn(words, error.code)
    ? (words[error.code] ?? otherwise)
    : otherwise;
}

/**
 * A refusal that arrived inside another value of our address, taken out of it. A company's sign-in puts
 * `?error=` behind whatever it was given, also behind an address that has a query already, and some of its
 * refusals go to the page the person was on their way to, which sends them here. No page of ours has an
 * `error` of its own in its address.
 */
export function takeRefusal(value: string | undefined): {
  value: string | undefined;
  error: string | undefined;
} {
  const found = value && /[?&]error=([^&#]*)/.exec(value);
  if (!found) return { value, error: undefined };
  // Which part of the page it was, where that comes after the reason.
  const part = /#.*/s.exec(value.slice(found.index))?.[0] ?? "";
  return { value: value.slice(0, found.index) + part, error: found[1] };
}

/** `invited` is the address an invitation in hand is for: its holder needs that address, not another link. */
export function signInRefusal(
  sent: string | undefined,
  invited?: string,
): string | null {
  if (!sent) return null;
  // A company's OpenID sign-in sends the words, the others the same words joined.
  const code = sent.replace(/[\s+]/g, "_");
  if (code === "signup_closed" && invited)
    return `这次登录用的邮箱和邀请的不一样，或者还没有验证。请改用 ${invited} 登录，也可以在这里用它注册。用的就是它的，邀请可能已经过期或撤回，请联系管理员重新邀请。`;
  return Object.hasOwn(REFUSALS, code)
    ? (REFUSALS[code] ?? null)
    : "没能登录。请再试一次，还是不行就联系管理员。";
}
