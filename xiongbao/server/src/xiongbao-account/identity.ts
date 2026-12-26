import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 熊宝账号在本站的用户用什么邮箱。
 *
 * 本站每个用户都要有邮箱，停用名单也按邮箱记，而熊宝账号可以只有手机号。所以给它一个专用的、收不到信的
 * 地址，里面只有账号 id。`.invalid` 是保留域名，没人能真的拥有。谁都不能自己用这个域名注册，只有
 * {@link asAccountProvisioner} 里建的用户可以。
 */
const ACCOUNT_EMAIL_DOMAIN = "account.xiongbao.invalid";

/** Better Auth 那边的登录方式名：`decideSignInMethod` 和 `sign-up-gate.ts` 认得它。 */
export const ACCOUNT_METHOD = "xiongbao-account";

export const ACCOUNT_RESERVED_MESSAGE = "这个邮箱不能用来注册。";
/** 只留熊宝账号登录时，别的登录方式答的代码；登录页按它说话（`app/src/lib/auth/sign-in-refusal.ts`）。 */
export const ACCOUNT_ONLY_CODE = "account_only";
export const ACCOUNT_ONLY_MESSAGE = "请用熊宝账号登录。";

export function accountEmail(accountId: string): string {
  return `xb-${accountId.toLowerCase()}@${ACCOUNT_EMAIL_DOMAIN}`;
}

export function isAccountEmail(email: string | null | undefined): boolean {
  return (
    email?.trim().toLowerCase().endsWith(`@${ACCOUNT_EMAIL_DOMAIN}`) === true
  );
}

/** 专用地址里的账号 id；别的地址没有。 */
export function accountIdOf(email: string): string | undefined {
  return isAccountEmail(email)
    ? email.trim().toLowerCase().split("@")[0]?.replace(/^xb-/, "")
    : undefined;
}

const provisioning = new AsyncLocalStorage<true>();

/** 建熊宝账号对应的用户时用；只有 `service.ts` 该调。 */
export const asAccountProvisioner = <T>(work: () => Promise<T>): Promise<T> =>
  provisioning.run(true, work);

export const isAccountProvisioner = () => provisioning.getStore() === true;

const signingIn = new AsyncLocalStorage<true>();

/** 用熊宝账号开会话时用，好让这个会话记成熊宝的（`sign-in.ts`）；只有 `session.ts` 该调。 */
export const asAccountSignIn = <T>(work: () => Promise<T>): Promise<T> =>
  signingIn.run(true, work);

export const isAccountSignIn = () => signingIn.getStore() === true;
