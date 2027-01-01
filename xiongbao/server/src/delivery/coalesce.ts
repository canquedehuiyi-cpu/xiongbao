/**
 * 同一个人在 IM 里连发的几条消息，合成一轮对话。
 *
 * 在飞书、钉钉、企业微信里，人常把一句话拆成几条发：「在吗」「帮我看下昨天那单」「急」。每条消息各跑一轮的话，
 * 员工要开三轮、回三遍，前两轮还看不到后面补的话。这里给每个会话（一个绑定 = 一个人对一位员工）开一个很短的收集
 * 窗口：第一条消息到了先等一小会儿，窗口里同一会话又来的消息都并进来，窗口关上后用合起来的文字只跑一轮。
 *
 * - 窗口是「安静时长」：每来一条就从头计时，直到安静 `quietMs`；但从第一条起最多等 `maxWaitMs`，凑满
 *   `maxMessages` 条立即开跑，所以一直有人说话也不会一直不开工。
 * - 只合并收集窗口里的消息。窗口已经关上、那一轮正在跑时再来的消息是新的一批，等那一轮做完再开工：一段对话同一时刻
 *   只有一轮，抢着开会把前一件掐断。等着的时候又来的并进等着的这一批（`router.ts` 的 `inTurn`）。停在审批上的一轮已经
 *   结束，不算正在跑，后面的话不会被它堵住。
 * - 没有锁，也不在持锁时等计时器（LangBot 的聚合器在锁里等计时器，出过死锁）：登记和关窗都是同步改一个 Map，
 *   计时器只负责关窗。
 * - 领头那条的 `signal` 中止（停机）时窗口立即关上，按已收的内容开跑，不多等。
 * - 并进来的先后不等于发送的先后：每条消息在并进来之前各自查了几次库，慢的那条可能后到。所以关窗时按平台给的
 *   发送时间排（`sentAt`），没有或相同的再按并进来的先后。领头的是第一个并进来的，不一定排在第一。
 * - 已知的边界：进程在窗口里或那一轮里硬崩（OOM、被杀）时，并进来的消息和领头那条一样丢在半路，平台也不会重推
 *   （去重认领还在）。这和以前一条消息在它自己那一轮里崩是同一种丢法，窗口只是多了两三秒；正常停机不丢，见上一条。
 *   窗口关上以后、还在等前一轮的，在工作队列里留着底，硬崩也不丢。
 */

/** 一条并进来的消息：它在收件箱里的行、它的文字，和平台给的发送时间（毫秒，没有就不写）。 */
export type CoalescedPiece = {
  id: string;
  text: string;
  sentAt?: number | null;
};

export type CoalesceOptions = {
  /** 最后一条之后安静多久就开跑。0 或负数表示不合并。 */
  quietMs: number;
  /** 从第一条起最多等多久。 */
  maxWaitMs: number;
  /** 一批最多几条，凑满立即开跑。 */
  maxMessages: number;
};

/**
 * IM 渠道的默认值。2 秒够人打完下一句短话；多数一轮要十几秒以上，多等这 2 秒换来少跑几轮。
 */
export const IM_COALESCE: CoalesceOptions = {
  quietMs: 2_000,
  maxWaitMs: 6_000,
  maxMessages: 10,
};

/**
 * `join` 的回答：领头的拿到这一批（窗口关上时按发送时间排好，见上）；跟随的已经并进别人那一批，自己什么都不用跑。
 */
export type CoalesceJoin =
  | { leader: true; batch: Promise<CoalescedPiece[]> }
  | { leader: false };

export type Coalescer = {
  join(key: string, piece: CoalescedPiece, signal?: AbortSignal): CoalesceJoin;
  /** 正开着收集窗口的会话数（测试和诊断用）。 */
  open(): number;
};

type Batch = {
  pieces: { piece: CoalescedPiece; seq: number }[];
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  close(): void;
};

export function createCoalescer(
  options: CoalesceOptions,
  clock: { now(): number } = Date,
): Coalescer {
  const batches = new Map<string, Batch>();
  let joined = 0;

  function arm(batch: Batch) {
    if (batch.timer) clearTimeout(batch.timer);
    const left = batch.startedAt + options.maxWaitMs - clock.now();
    batch.timer = setTimeout(
      () => batch.close(),
      Math.max(0, Math.min(options.quietMs, left)),
    );
  }

  return {
    join(key, piece, signal) {
      if (options.quietMs <= 0 || options.maxMessages <= 1)
        return { leader: true, batch: Promise.resolve([piece]) };
      joined += 1;
      const current = batches.get(key);
      if (current) {
        current.pieces.push({ piece, seq: joined });
        if (current.pieces.length >= options.maxMessages) current.close();
        else arm(current);
        return { leader: false };
      }
      let resolve!: (pieces: CoalescedPiece[]) => void;
      const batch: Promise<CoalescedPiece[]> = new Promise((done) => {
        resolve = done;
      });
      const onAbort = () => opened.close();
      let closed = false;
      const opened: Batch = {
        pieces: [{ piece, seq: joined }],
        startedAt: clock.now(),
        timer: undefined,
        close() {
          if (closed) return;
          closed = true;
          if (opened.timer) clearTimeout(opened.timer);
          signal?.removeEventListener("abort", onAbort);
          if (batches.get(key) === opened) batches.delete(key);
          resolve(inSendingOrder(opened.pieces));
        },
      };
      batches.set(key, opened);
      if (signal?.aborted) opened.close();
      else {
        signal?.addEventListener("abort", onAbort, { once: true });
        arm(opened);
      }
      return { leader: true, batch };
    },
    open: () => batches.size,
  };
}

/** 按平台给的发送时间排；没有或相同时按并进来的先后。 */
function inSendingOrder(
  pieces: { piece: CoalescedPiece; seq: number }[],
): CoalescedPiece[] {
  return [...pieces]
    .sort((a, b) => {
      const left = a.piece.sentAt;
      const right = b.piece.sentAt;
      if (
        typeof left === "number" &&
        typeof right === "number" &&
        left !== right
      )
        return left - right;
      return a.seq - b.seq;
    })
    .map((entry) => entry.piece);
}

/** 合起来交给员工的文字：按发送的先后，一条一行。 */
export function joinedText(pieces: CoalescedPiece[]): string {
  return pieces.map((piece) => piece.text).join("\n");
}
