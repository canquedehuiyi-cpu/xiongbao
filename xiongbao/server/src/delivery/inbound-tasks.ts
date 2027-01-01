import { shortName } from "../brand";

/**
 * 原生 IM 通道入站消息的后台任务登记表（飞书 WS / 飞书 Webhook / 企业微信 Webhook / 钉钉 Stream）。
 *
 * 平台要求几秒内回 ACK / HTTP 200（飞书 3 秒、企业微信 5 秒），而一轮对话要十几秒到几分钟。所以文本消息在
 * 验签解密后立即回平台，对话交给这里在后台跑：
 * - `run` 登记并启动一轮，立即返回；失败时记日志并调用 `onFailure`（回告用户「请再发一次」）。持久去重的
 *   claim 由各入站处理器在异常时自己 `releaseMessage`，这里不碰。对话已经跑完、只是回发失败的，入站处理器用
 *   `deliverAfterTurn` 自己兜住，不会走到这里（那时叫人重发会把同一件事再做一遍）。
 * - `drain` 是停机用的：先关闭登记（之后 `run` 抛 `InboundTasksClosedError`，调用方回非 200 让平台稍后
 *   重推）并调用 `addIntake` 登记的入口停止函数（长连接断开），再等在跑的轮次，总共最多 `timeoutMs`；到时还没完的就中止它们的 `signal`，再给 `settleMs` 收尾（释放
 *   claim、回告用户），之后无论如何返回，不阻塞退出。
 * - 卡片回调不走这里：飞书卡片的 responseData 必须随 ACK 返回，企业微信卡片事件也保持同步。
 *
 * 同一用户连发的多条消息在这里仍各自登记、并发处理，不做串行化；它们到了 `router.converse` 再按会话合并：
 * 几秒内连发的并成一轮（`delivery/coalesce.ts`），之后再来的等前一轮做完再开一轮（`delivery/line.ts`）。等着的也算在跑，
 * 停机时留在工作队列里，由换上来的那台接着做，不用叫人再发。
 */

/** 后台处理失败时回给发消息的人的一句话。 */
export const INBOUND_FAILED_TEXT = "这条消息没处理成，请再发一次。";

/**
 * 对话已经跑完、只是回复（或审批卡片）没能完整发出时回的一句话。这条消息已经处理过，不能叫人再发一次，
 * 否则同一件事（含副作用、审批申请）会以新消息再跑一轮。
 */
export function inboundReplyIncompleteText(): string {
  return `回复没能完整发到这里，请到${shortName()}里打开这个会话查看结果。`;
}
/**
 * 停机时等在跑轮次的上限。compose / Helm 给 server 30 秒（`stop_grace_period` / terminationGracePeriodSeconds），
 * 这之后还要跑启动生命周期的收尾（其中微信最多再等 7 秒，`WECHAT_SHUTDOWN_GRACE_MS`）和关库。
 */
export const INBOUND_DRAIN_GRACE_MS = 15_000;
/** 超时中止后再等多久让被中止的轮次收尾。 */
export const INBOUND_DRAIN_SETTLE_MS = 2_000;

export class InboundTasksClosedError extends Error {
  constructor() {
    super("Inbound message intake is closed for shutdown.");
    this.name = "InboundTasksClosedError";
  }
}

export type InboundTaskLog = (event: Record<string, unknown>) => void;

export type InboundTaskInput = {
  channel: string;
  work: (signal: AbortSignal) => Promise<unknown>;
  onFailure?: (error: unknown) => unknown;
};

export type InboundTasks = {
  run(input: InboundTaskInput): void;
  size(): number;
  /** 登记一个「停接新消息」的入口（如长连接的 `stop`），`drain` 开始时先调用它们。 */
  addIntake(stop: () => unknown): void;
  close(): void;
  drain(
    timeoutMs: number,
    options?: { settleMs?: number },
  ): Promise<{ drained: boolean; pending: number }>;
};

function defaultLog(event: Record<string, unknown>) {
  console.error(
    JSON.stringify({ ...event, timestamp: new Date().toISOString() }),
  );
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : "UnknownError";
}

/**
 * 对话（`router.converse`）已经跑完后的回发阶段。这里失败不往外抛：外抛会让入站处理器释放 claim、让后台任务
 * 回告「请再发一次」，用户照做就会把同一件事再跑一遍。改为记日志并补一句 `inboundReplyIncompleteText`；
 * 这句也发不出去就只记日志。对话还没跑完时的失败不走这里，仍按原样外抛。
 */
export async function deliverAfterTurn(input: {
  channel: string;
  deliver: () => Promise<unknown>;
  notify: (text: string) => Promise<unknown>;
  log?: InboundTaskLog;
}): Promise<void> {
  const log = input.log ?? defaultLog;
  try {
    await input.deliver();
    return;
  } catch (error) {
    log({
      type: "inbound-reply-delivery-failed",
      channel: input.channel,
      error: errorName(error),
    });
  }
  try {
    await input.notify(inboundReplyIncompleteText());
  } catch (error) {
    log({
      type: "inbound-reply-incomplete-notify-failed",
      channel: input.channel,
      error: errorName(error),
    });
  }
}

/** 在 `ms` 内等 `promise`，返回它是否按时结束；计时器总会清掉。 */
async function settledWithin(promise: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createInboundTasks(
  options: { log?: InboundTaskLog } = {},
): InboundTasks {
  const log = options.log ?? defaultLog;
  const running = new Set<Promise<void>>();
  const intakes: (() => unknown)[] = [];
  const aborter = new AbortController();
  let closed = false;

  const all = () => Promise.allSettled([...running]);

  return {
    run({ channel, work, onFailure }) {
      if (closed) throw new InboundTasksClosedError();
      const task: Promise<void> = Promise.resolve()
        .then(() => work(aborter.signal))
        .then(
          () => {},
          async (error: unknown) => {
            log({
              type: "inbound-task-failed",
              channel,
              error: errorName(error),
            });
            if (!onFailure) return;
            try {
              await onFailure(error);
            } catch (notifyError) {
              log({
                type: "inbound-task-notify-failed",
                channel,
                error: errorName(notifyError),
              });
            }
          },
        )
        .finally(() => {
          running.delete(task);
        });
      running.add(task);
    },
    size: () => running.size,
    addIntake(stop) {
      intakes.push(stop);
    },
    close() {
      closed = true;
    },
    async drain(timeoutMs, drainOptions = {}) {
      closed = true;
      const deadline = Date.now() + timeoutMs;
      // 先停接新消息；入口卡住也只占用同一个总时限（在跑的轮次此时照常在跑）。
      if (intakes.length > 0) {
        await settledWithin(
          Promise.allSettled(
            intakes.map((stop) => Promise.resolve().then(stop)),
          ),
          timeoutMs,
        );
      }
      if (running.size === 0) return { drained: true, pending: 0 };
      if (await settledWithin(all(), deadline - Date.now())) {
        return { drained: true, pending: 0 };
      }
      aborter.abort();
      await settledWithin(
        all(),
        drainOptions.settleMs ?? INBOUND_DRAIN_SETTLE_MS,
      );
      return { drained: false, pending: running.size };
    },
  };
}

/**
 * 把「处理一条消息」包成立即返回的处理器：登记到后台跑，失败时按原载荷回告。停机开始后抛
 * `InboundTasksClosedError`，由路由 / 长连接回非 200，平台稍后重推。
 */
export function backgroundMessageHandler<Payload>(input: {
  tasks: InboundTasks;
  channel: string;
  handle: (payload: Payload, signal: AbortSignal) => Promise<unknown>;
  notifyFailure: (payload: Payload) => Promise<unknown>;
}): (payload: Payload) => Promise<void> {
  return async (payload) => {
    input.tasks.run({
      channel: input.channel,
      work: (signal) => input.handle(payload, signal),
      onFailure: () => input.notifyFailure(payload),
    });
  };
}

type FeishuWsInbound<CardResponse> = {
  handleMessageEvent(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  handleCardAction(payload: Record<string, unknown>): Promise<CardResponse>;
  notifyMessageFailure(payload: Record<string, unknown>): Promise<unknown>;
};

/** 飞书长连接事件：卡片回调同步处理并把 responseData 随 ACK 返回；文本消息登记到后台，立即回 200。 */
export function createFeishuWsEventHandler<
  CardResponse extends Record<string, unknown>,
>(deps: { tasks: InboundTasks; inbound: FeishuWsInbound<CardResponse> }) {
  const message = backgroundMessageHandler<Record<string, unknown>>({
    tasks: deps.tasks,
    channel: "feishu",
    handle: (payload, signal) =>
      deps.inbound.handleMessageEvent(payload, signal),
    notifyFailure: (payload) => deps.inbound.notifyMessageFailure(payload),
  });
  return async ({
    payload,
  }: {
    eventType?: string;
    messageId?: string | undefined;
    payload: Record<string, unknown>;
  }): Promise<{ code: number; responseData?: CardResponse }> => {
    const header =
      payload.header &&
      typeof payload.header === "object" &&
      !Array.isArray(payload.header)
        ? (payload.header as Record<string, unknown>)
        : undefined;
    const eventType =
      typeof header?.event_type === "string" ? header.event_type : "";
    if (
      eventType === "card.action.trigger" ||
      (payload.action && typeof payload.action === "object")
    ) {
      const responseData = await deps.inbound.handleCardAction(payload);
      return { code: 200, responseData };
    }
    if (eventType === "im.message.receive_v1") await message(payload);
    return { code: 200 };
  };
}

/** 企业微信回调：模板卡片事件仍同步处理；其余（文本等消息）登记到后台，路由立即回 success。 */
export function createWeComXmlEventHandler(deps: {
  tasks: InboundTasks;
  inbound: {
    handleXmlEvent(
      fields: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<unknown>;
    notifyMessageFailure(fields: Record<string, string>): Promise<unknown>;
  };
}) {
  const message = backgroundMessageHandler<Record<string, string>>({
    tasks: deps.tasks,
    channel: "wecom",
    handle: (fields, signal) => deps.inbound.handleXmlEvent(fields, signal),
    notifyFailure: (fields) => deps.inbound.notifyMessageFailure(fields),
  });
  return async (fields: Record<string, string>): Promise<void> => {
    const msgType = (fields.MsgType ?? "").trim().toLowerCase();
    if (msgType === "event") {
      // 事件（含 template_card_event）都很快，保持同步语义。
      await deps.inbound.handleXmlEvent(fields);
      return;
    }
    await message(fields);
  };
}
