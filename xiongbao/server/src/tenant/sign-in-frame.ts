import { AsyncLocalStorage } from "node:async_hooks";

/** 见 `xiongbao-account/sign-in.ts`。单独一个文件，因为 `context.ts` 也要用，不能连着数据库一起引进来。 */
export type SignedInWith = "own" | "xiongbao" | "unknown";

export type SignInFrame = { userId: string; via: SignedInWith };

export const NOBODY: SignInFrame = { userId: "", via: "unknown" };
const frames = new AsyncLocalStorage<() => Promise<SignInFrame>>();

/** 一个网页请求里做的事，都算这次登录的。用到时才查，一个请求最多查一次。 */
export function withSignInFrame<T>(
  read: () => Promise<SignInFrame>,
  work: () => T,
): T {
  let frame: Promise<SignInFrame> | undefined;
  return frames.run(() => {
    frame ??= read();
    return frame;
  }, work);
}

/** 一件活跑起来以后做的事，都算它自己的来源。 */
export const withWorkSignIn = <T>(
  userId: string,
  via: SignedInWith,
  work: () => T,
): T => frames.run(async () => ({ userId, via }), work);

/** 从队列里领来的活不算叫醒队列的那个人的。 */
export const withoutSignIn = <T>(work: () => T): T =>
  frames.run(async () => NOBODY, work);

/** 现在是凭哪种登录在做这个人的事。别人的登录不算。 */
export async function currentSignIn(userId: string): Promise<SignedInWith> {
  const frame = (await frames.getStore()?.()) ?? NOBODY;
  return frame.userId === userId ? frame.via : "unknown";
}
