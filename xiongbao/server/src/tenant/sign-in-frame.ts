import { AsyncLocalStorage } from "node:async_hooks";

/** 见 `xiongbao-account/sign-in.ts`。单独一个文件，因为 `context.ts` 也要用，不能连着数据库一起引进来。 */
export type SignedInWith = "own" | "xiongbao" | "unknown";

export type SignInFrame = {
  userId: string;
  via: SignedInWith;
  /** 本人不在场：是一件自己跑起来的活在做，来源算它的，但不能替本人复核。 */
  unattended?: true;
};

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
): T => frames.run(async () => ({ userId, via, unattended: true }), work);

/** 队列里的一项。 */
export type QueuedItem = { kind: string; key: string };

const queue: { stoppedAtCut?: (item: QueuedItem) => Promise<boolean> } = {};

/** 启动时接上怎么认出断开前就排着队的（`xiongbao-account/sign-in.ts`）。 */
export function configureQueuedSignIn(options: typeof queue) {
  queue.stoppedAtCut = options.stoppedAtCut;
}

/**
 * 从队列里领来的活不算叫醒队列的那个人的。熊宝账号断开前就排着队的，断开以后算熊宝那条的，不能再开新的一轮。
 * 每次都现查：一项里要跑几轮的，断开可能落在两轮中间。
 */
export const withQueuedSignIn = <T>(
  { kind, key }: { kind?: unknown; key?: unknown },
  userId: string,
  work: () => T,
): T =>
  frames.run(
    async () =>
      typeof kind === "string" &&
      typeof key === "string" &&
      (await queue.stoppedAtCut?.({ kind, key }))
        ? { userId, via: "xiongbao" }
        : NOBODY,
    work,
  );

/** 现在是凭哪种登录在做这个人的事。别人的登录不算。 */
export async function currentSignIn(userId: string): Promise<SignedInWith> {
  const frame = (await frames.getStore()?.()) ?? NOBODY;
  return frame.userId === userId ? frame.via : "unknown";
}

/** 这次登录查不到了：网页请求进门时还在，断开的那一下删掉了。只问网页来的，别处来的本来就没有。 */
export async function signInGone(userId: string): Promise<boolean> {
  return ((await frames.getStore()?.()) ?? NOBODY).userId !== userId;
}

/** 本人现在是不是用原来的登录在场。自己跑起来的活不算，哪怕它是原来的登录安排的。 */
export async function presentWithOwn(userId: string): Promise<boolean> {
  const frame = (await frames.getStore()?.()) ?? NOBODY;
  return frame.userId === userId && frame.via === "own" && !frame.unattended;
}
