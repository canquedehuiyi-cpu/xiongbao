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
  account_only: "这里只能用熊宝账号登录。",
  account_not_linked:
    "这个邮箱已经有账号了，但不是用这种方式登录的。请用原来的方式登录；如果从没登录过，请联系管理员。",
  directory_person_inactive:
    "公司目录里你的账号已停用或已删除，不能登录。需要恢复请联系管理员。",
  directory_person_not_matched:
    "这个邮箱由公司目录管理，但这次登录对不上目录里的这个人。请用公司的登录方式；如果用的就是它，请联系管理员。",
  address_not_accepted:
    "这个邮箱不能这样开账号。有邀请链接的，打开链接用邮箱注册；没有的请联系管理员。",
  access_denied: "你取消了授权，没有登录。",
};

/** `invited` is the address an invitation in hand is for: its holder needs that address, not another link. */
export function signInRefusal(
  code: string | undefined,
  invited?: string,
): string | null {
  if (!code) return null;
  if (code === "signup_closed" && invited)
    return `这次登录用的邮箱和邀请的不一样，或者还没有验证。请改用 ${invited} 登录，也可以在这里用它注册。`;
  return Object.hasOwn(REFUSALS, code)
    ? (REFUSALS[code] ?? null)
    : "没能登录。请再试一次，还是不行就联系管理员。";
}
