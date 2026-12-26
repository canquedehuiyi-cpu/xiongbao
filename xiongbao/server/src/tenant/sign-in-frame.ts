import { AsyncLocalStorage } from "node:async_hooks";

/** 见 `xiongbao-account/sign-in.ts`。单独一个文件，因为 `context.ts` 也要用，不能连着数据库一起引进来。 */
export type SignedInWith = "own" | "xiongbao" | "unknown";

export type SignInFrame = {
  userId: string;
  via: SignedInWith;
  /** 凭公司账号的令牌来的，没有登录会话：断开时没有会话可删，它照样能用。 */
  byToken?: true;
  /** 本人不在场：是一件自己跑起来的活在做，来源算它的，但不能替本人复核。 */
  unattended?: true;
  /** 熊宝账号断开时已经收回的：以后都不再开新的一轮，账号恢复或换绑了也一样。 */
  stopped?: true;
  /** 在做队列里的一项：断开时该不该收回，那一项自己记着，不用再看是哪一轮要做的。 */
  queued?: true;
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

/** 一次没查到，不改变这件活是谁安排的，也不当作收回了：下次再问。 */
async function takenBack(stopped: () => Promise<boolean>): Promise<boolean> {
  try {
    return await stopped();
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "account-cut-unread",
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return false;
  }
}

/**
 * 一件活跑起来以后做的事，都算它自己的来源。`stopped`：断开时它是不是已经被收回了，每次现查。安排好的活（例行任务、
 * 自动任务这些）用 `xiongbao-account/sign-in.ts` 里同名的那个，自己会看有没有断开。
 */
export const withWorkSignIn = <T>(
  userId: string,
  via: SignedInWith,
  work: () => T,
  stopped?: () => Promise<boolean>,
): T =>
  frames.run(
    async () => ({
      userId,
      via,
      unattended: true,
      ...(stopped && (await takenBack(stopped)) ? { stopped: true } : {}),
    }),
    work,
  );

/** 队列里的一项。 */
export type QueuedItem = { kind: string; key: string };

const queue: {
  stoppedAtCut?: (
    item: QueuedItem,
    userId: string,
    via?: SignedInWith,
  ) => Promise<boolean>;
} = {};

/** 启动时接上怎么认出断开前就排着队的（`xiongbao-account/sign-in.ts`）。 */
export function configureQueuedSignIn(options: typeof queue) {
  queue.stoppedAtCut = options.stoppedAtCut;
}

/**
 * 从队列里领来的活不算叫醒队列的那个人的。熊宝账号断开前就排着队的，不能再开新的一轮（{@link stoppedInQueue}）。
 * 每次都现查：一项里要跑几轮的，断开可能落在两轮中间。`via`：它是替哪件活接着做的，那件活有登录为证的话。
 */
export const withQueuedSignIn = <T>(
  { kind, key }: { kind?: unknown; key?: unknown },
  userId: string,
  work: () => T,
  via?: SignedInWith,
): T =>
  frames.run(
    async () =>
      typeof kind === "string" &&
      typeof key === "string" &&
      (await queue.stoppedAtCut?.({ kind, key }, userId, via))
        ? { userId, via: "xiongbao", stopped: true }
        : via
          ? { userId, via, unattended: true }
          : { ...NOBODY, queued: true },
    work,
  );

/** 现在这一帧，原样。没有的（聊天软件里直接来的、服务自己做的）答 {@link NOBODY}。 */
export const signInFrame = async (): Promise<SignInFrame> =>
  (await frames.getStore()?.()) ?? NOBODY;

/** 现在是凭哪种登录在做这个人的事。别人的登录不算。 */
export async function currentSignIn(userId: string): Promise<SignedInWith> {
  const frame = await signInFrame();
  return frame.userId === userId ? frame.via : "unknown";
}

/** 正在做的这一件是熊宝账号断开时已经收回的，不该再开新的一轮。 */
export async function stoppedInQueue(userId: string): Promise<boolean> {
  const frame = await signInFrame();
  return frame.userId === userId && frame.stopped === true;
}

/** 现在这一帧里做的事收回了没有。答以后随时能问的：接着做的那一轮自己另有一帧，也要问得到叫起它的这一处。 */
export function stoppedFromHere(userId: string): () => Promise<boolean> {
  const read = frames.getStore();
  return async () => {
    const frame = await read?.();
    return frame?.userId === userId && frame.stopped === true;
  };
}

/** 这次登录查不到了：网页请求进门时还在，断开的那一下删掉了。只问网页来的，别处来的本来就没有。 */
export async function signInGone(userId: string): Promise<boolean> {
  return (await signInFrame()).userId !== userId;
}

/** 本人现在是不是用原来的登录在场。自己跑起来的活不算，哪怕它是原来的登录安排的。 */
export async function presentWithOwn(userId: string): Promise<boolean> {
  const frame = await signInFrame();
  return frame.userId === userId && frame.via === "own" && !frame.unattended;
}
