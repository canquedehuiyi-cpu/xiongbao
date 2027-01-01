import { replyShown } from "@xiongbao/shared/run-stop";
import type { DrawnComponent } from "@xiongbao/toolkit/run-turn";
import {
  resolveUpdateRoute,
  type UpdateRoute,
  type UpdateRouteInput,
} from "../agents/lifecycle";
import { productName } from "../brand";
import type { AttentionPing } from "../proactive/contracts";
import { pingHeadline } from "../proactive/ping";
import {
  assertPersonTenant,
  isTenantFramed,
  requireTenant,
  runAsTenant,
  TenantContextError,
} from "../tenant/context";
import { stoppedInQueue, withQueuedSignIn } from "../tenant/sign-in-frame";
import {
  backToWaiting,
  conversationBusy,
  NEVER_FREE_REASON,
  surelyWritten,
  WAIT_AT_MOST_MS,
  waitingFrom,
} from "../threads/one-at-a-time";
import type { QuietUntil } from "../user-preferences";
import type { WorkItem, WorkQueue } from "../work/queue";
import { endedAtCut, QUEUED_CUT_REASON } from "../xiongbao-account/sign-in";
import {
  isPersonImTransport,
  PERSON_IM_TRANSPORTS,
  type PersonImTransport,
  personImLabel,
} from "./cards";
import {
  type CoalescedPiece,
  type CoalesceOptions,
  createCoalescer,
  joinedText,
} from "./coalesce";
import type { ExpoPushTransport } from "./push";
import type { DeliveryStore } from "./store";
import {
  type BindingTransport,
  type ChatTransport,
  type DeliveryBinding,
  type DeliveryInbox,
  type DeliveryKind,
  DeliveryProviderError,
  DeliveryRefusedError,
  type DeliveryScope,
  type DeliveryState,
  PERSON_DELIVERY_KINDS,
  type PersonDeliveryKind,
  type TextTransport,
  type WechatPromptRefKind,
  wechatPromptRef,
} from "./types";

/**
 * 连发合并的渠道：入站在后台并发处理的企业 IM。微信 ClawBot 的轮询器逐条等上一轮，合并只会白等；Slack、Teams
 * 经 OpenTag 一问一答，每条都在等自己的回答。
 */
const COALESCED_TRANSPORTS: ReadonlySet<string> = new Set([
  "feishu",
  "dingtalk",
  "wecom",
]);
/** What a paired chat turn produced besides its reply, surfaced in that same turn. */
export type InlineTurnExtras = {
  approvals: string[];
  questions: { id: string; text: string }[];
};
export type ConverseResult =
  | { kind: "unbound" }
  | { kind: "duplicate"; binding: DeliveryBinding }
  /**
   * 并进了同一会话前一条消息的那一轮（`delivery/coalesce.ts`）：那一轮会一起回答，这条自己不跑、不回。还等着前一件的时候
   * 服务停了、留给工作队列去做的也答这个：那边做完另外回。
   */
  | { kind: "merged"; binding: DeliveryBinding; inboxId: string }
  | {
      kind: "replied" | "waiting";
      binding: DeliveryBinding;
      inboxId: string;
      replyText: string;
      /** Display components the turn drew, for a chat surface that can draw them natively. */
      components?: DrawnComponent[];
      extras: InlineTurnExtras;
      waiting?: { kind: string; requestId?: string; approvalId?: string };
    }
  | {
      kind: "failed";
      binding: DeliveryBinding;
      inboxId: string;
      message: string;
    };
/** Twilio error 21610: the recipient has opted out, so Twilio refuses the send. */
const TWILIO_UNSUBSCRIBED = "21610";
export type DeliveryWorkKind =
  | "delivery.inbound"
  | "delivery.outbound"
  | "delivery.push-receipt";
export const DELIVERY_WORK_KINDS: DeliveryWorkKind[] = [
  "delivery.inbound",
  "delivery.outbound",
  "delivery.push-receipt",
];
type RouterStore = Pick<
  DeliveryStore,
  | "findBinding"
  | "binding"
  | "bindingsFor"
  | "bindingsByUse"
  | "checkInConversations"
  | "devices"
  | "device"
  | "removeDevice"
  | "offerInbox"
  | "latestInbox"
  | "inbox"
  | "setInbox"
  | "parkInbox"
  | "takeInbox"
  | "closeWaitingInbox"
  | "offerOutbox"
  | "outbox"
  | "outboxByKey"
  | "startOutbox"
  | "setOutbox"
  | "offerReceipt"
  | "recordInbox"
  | "setSmsOptOut"
  | "botIdentity"
>;
/** 从聊天软件里来的：那边有人等着回话。短信和手机 App 的一直走队列，回话走它们原来的路。 */
const isChatSource = (source: DeliveryInbox["source"]): boolean =>
  source !== "sms" && source !== "native";

/** 聊天软件里的一句，轮到它时那一轮没做完：原来等着它的那次对话已经没了，在这里说一声。 */
const TURN_LEFT_UNDONE =
  "你刚才发的这件事没有做完。请先打开这段对话看看做到了哪一步，再决定要不要重新交代。";

/** 只说了「停下」的一句。聊天软件里没有停止键，这么说就是在按它。 */
const SAYS_STOP =
  /^(?:请|快|先|赶紧)?(?:停|停止|停下|停下来|停一下|取消|别做了|别弄了|不要做了|不用做了|stop)(?:吧|了)?[\s。.!！~～]*$/iu;

/** 等着开工的一批，隔多久看一次对话空出来没有。 */
const LOOK_AGAIN_MS = 1_000;

/** 这一轮停下来等人（批准、到电脑前），不是没做成：答它等的是什么。 */
function waitingOn(
  error: unknown,
): { kind: string; requestId?: string; approvalId?: string } | undefined {
  return error instanceof Error &&
    error.name === "HeadlessToolSuspension" &&
    "waiting" in error &&
    error.waiting &&
    typeof error.waiting === "object"
    ? (error.waiting as { kind: string })
    : undefined;
}

/** The title of a push that carries no heading of its own. */
export function defaultPushTitle(): string {
  return productName();
}

export function createDeliveryRouter(deps: {
  store: RouterStore;
  queue: Pick<WorkQueue, "claim" | "renew" | "finish" | "release">;
  owner: string;
  authoriseScope(scope: DeliveryScope): Promise<boolean>;
  /**
   * 安静时段（期 3·3.2）：这个人现在要是在安静时段，答它结束的时刻，否则 null。主动发出的通知（巡检的「有事找你」、
   * 开工收工清点、逾期提醒、人不在时的「这一轮结束了」）在这段时间里照常写进发件箱，但推迟到那个时刻才发，不丢。
   * 对话里的回复、审批和提问是对人正在做的事的回应，不受它管。没有这个函数就不看安静时段。
   */
  quietUntil?: QuietUntil;
  /**
   * The person's conversation with a Bot, as delivery addresses it, or null when they can no longer
   * reach either. A ping's push is filed under one of these.
   */
  scopeFor(
    ownerUserId: string,
    channelId: string,
    agentId: string,
  ): Promise<DeliveryScope | null>;
  /**
   * The owner's turn. `tenantId` is the tenant of the row the turn answers for (the paired binding,
   * or the queued inbox row), never this worker's own frame: a queued delivery is claimed on a timer
   * that has no tenant, so the turn is told whose it is (see `TurnRunner`).
   */
  runTurn(
    input: DeliveryScope & {
      tenantId: string;
      runId: string;
      text: string;
      signal: AbortSignal;
      /** Where the person wrote: the native app, or a chat or text platform. */
      source: DeliveryInbox["source"];
      /**
       * `im_group`: asked in a chat app's group, whose reply everyone there reads, so the turn runs
       * without the person's private memory (`delivery/im-group.ts`). Absent is the person's own chat.
       */
      audience?: "im_group";
      /** Told once the turn is running: from then on `ownWork` sees it. */
      onStarted?: () => void;
    },
  ): Promise<{
    replyText: string;
    components?: DrawnComponent[];
    waiting?: boolean;
    /** Its person stopped it before it was finished; see `TurnRunner`. */
    stopped?: true;
  }>;
  /**
   * Whether work the person asked for is still going on in the conversation (`PostgresAgentRunner.ownWork`):
   * what they send meanwhile is kept until it is over, instead of ending it. Absent, nothing waits.
   */
  ownWork?(scope: DeliveryScope): Promise<boolean>;
  /** Stops what runs in the conversation, as the page's stop button does. */
  stopWork?(scope: DeliveryScope): Promise<unknown>;
  /** Says one line in a Bot's own conversation, no model asked. */
  say?(input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }): Promise<unknown>;
  providers: {
    /** Slack and Teams both reach people through the OpenTag pairing's proactive delivery. */
    slack?: TextTransport;
    teams?: TextTransport;
    sms?: TextTransport;
    /** 微信 ClawBot 的发件箱出口（Task 8）；没有时发往微信的行记为失败。 */
    wechat?: TextTransport;
    /** 飞书企业自建应用发件箱出口（路线图 T-11）；默认关闭（FEISHU_ENABLED）。 */
    feishu?: TextTransport;
    /** 钉钉 Stream 应用发件箱出口（路线图 T-12）；默认关闭（DINGTALK_ENABLED）。 */
    dingtalk?: TextTransport;
    /** 企业微信自建应用发件箱出口（路线图 T-12）；默认关闭（WECOM_ENABLED）。 */
    wecom?: TextTransport;
    push?: ExpoPushTransport;
  };
  /**
   * 微信的主动推送时间窗（wechat/transport.ts `createWechatWindow`）：窗口关着时不写微信那一行，并记一笔
   * 漏发，下次入站时补一句。没有时不看窗口。
   */
  wechatWindow?: {
    open(ownerUserId: string): Promise<boolean>;
    missed(ownerUserId: string): Promise<void>;
  };
  /** The person's routing by kind; defaults to the lifecycle lane's `resolveUpdateRoute`. */
  routeFor?(input: UpdateRouteInput): Promise<UpdateRoute>;
  /** Unused since Slack events feed `ingestSlackEvent` from the pairing route; kept for assembly. */
  notifyEvent?(event: {
    ownerUserId: string;
    source: "slack";
    externalId: string;
    type: string;
    payload: Record<string, unknown>;
  }): Promise<unknown>;
  audit?(event: {
    ownerUserId: string;
    channelId: string;
    id: string;
    kind: string;
    state: string;
  }): Promise<void>;
  /**
   * 飞书、钉钉、企业微信里同一会话连发的几条消息合成一轮（`delivery/coalesce.ts`）。没有时每条各跑一轮。
   * 微信 ClawBot 不在内：它的轮询器本来就逐条等上一轮跑完。
   */
  coalesce?: CoalesceOptions;
}) {
  const leaseMs = 60_000;
  const coalescer = deps.coalesce ? createCoalescer(deps.coalesce) : null;
  /**
   * The person a stored record says it belongs to, or null (G01).
   *
   * `stamped` is the tenant the database wrote on the row from the frame that created it; the
   * record's owner, when given, may only agree. A row stamped as nobody's, one naming another
   * person, or a caller already acting for somebody else answers null, and nothing is run or sent
   * for it.
   */
  function trustedTenant(stamped: unknown, owner?: string): string | null {
    try {
      return assertPersonTenant(stamped, owner);
    } catch (error) {
      if (error instanceof TenantContextError) return null;
      throw error;
    }
  }
  /**
   * Bindings with a paired chat turn open in this process. An approval or question raised during
   * that turn is shown in the turn itself (an OpenTag card, or text), so it is collected here rather
   * than also sent as a second, proactive message to the same person.
   */
  const inline = new Map<string, InlineTurnExtras>();
  /** 本进程里等着开工的那几批，在工作队列里用这个名字领着：和 `sweep` 领的分开，它不会把自己等着的又领走。 */
  const waiter = `${deps.owner}:waiting`;
  /** 同一个会话里收好了、还在等的一批：这时又来的话并进它，不另开一轮。 */
  const waitingBatches = new Map<
    string,
    { add(pieces: CoalescedPiece[]): Promise<void> }
  >();
  /** 每段对话里要开工的几批，一批等前一批真的开始：先说的先做。 */
  const lines = new Map<string, Promise<void>>();
  /** 本人交代的上一件还在做吗。问不到就当还在做，过会儿再问。 */
  async function stillAtWork(scope: DeliveryScope): Promise<boolean> {
    try {
      return (await deps.ownWork?.(scope)) ?? false;
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "delivery-own-work-unread",
          error: error instanceof Error ? error.name : "UnknownError",
        }),
      );
      return true;
    }
  }
  /**
   * 收好的一批话，等到能开工再交给员工：同一段对话里排在前面的都开工了，本人交代的上一件也做完了。停在审批上的一轮已经
   * 结束，不算在做；在等本人到电脑前的也不算，他这时说话就是在答它。所以等的只是真在干活的那一轮，一轮最多二十五分钟；
   * 等满 `WAIT_AT_MOST_MS` 就不等了，告诉本人。
   *
   * 要等的，在工作队列里留着底（`parkInbox`），本进程续着租。进程没了（更新、崩了）租约到期，`deliver` 从队列里接着做，
   * 回复走发件箱；正常关停时马上交出去。不用等的一句不多写库。
   *
   * `start` 开工。它到了运行器那里才发现对话又忙起来的（`conversationBusy`），什么都没做，回来接着等。答 undefined 是这几句
   * 留在了队列里，由那边接着做、那边回。
   */
  async function inTurn(
    batch: {
      /** 领头那条：这一轮的编号，也是队列里那一项的。 */
      id: string;
      scope: DeliveryScope;
      pieces: CoalescedPiece[];
      /** 等着的时候，这个会话里又来的话并进来；没有就各等各的（群聊、微信、Slack）。 */
      joinedBy?: string;
      audience?: "im_group";
      signal: AbortSignal;
    },
    start: (
      pieces: CoalescedPiece[],
      onStarted: () => void,
    ) => Promise<ConverseResult>,
    neverFree: (pieces: CoalescedPiece[]) => Promise<ConverseResult>,
  ): Promise<ConverseResult | undefined> {
    if (!deps.ownWork) return start(batch.pieces, () => {});
    const { id, scope, signal, joinedBy } = batch;
    const key = { kind: "delivery.inbound", key: id, owner: waiter };
    const since = Date.now();
    let { pieces } = batch;
    /** 在队列里留了底。没写成的照样等着，过会儿再写。 */
    let kept = false;
    let wasKept = false;
    /** 等过。没等过的，停机时和以前一样按已收的内容开工。 */
    let waited = false;
    let writtenAt = 0;
    /** 一次一笔，照先后写。 */
    let writing: Promise<void> = Promise.resolve();
    const keep = () => {
      writtenAt = Date.now();
      writing = writing
        .then(async () => {
          await deps.store.parkInbox(id, {
            owner: waiter,
            leaseMs,
            payload: {
              threadId: scope.threadId,
              batch: pieces.map((piece) => piece.id),
              ...(batch.audience ? { audience: batch.audience } : {}),
            },
          });
          kept = true;
          wasKept = true;
        })
        .catch((error) =>
          console.error(
            JSON.stringify({
              type: "delivery-inbox-park-failed",
              inboxId: id,
              error: error instanceof Error ? error.name : "UnknownError",
            }),
          ),
        );
      return writing;
    };
    const mine = {
      add: (more: CoalescedPiece[]) => {
        pieces = [...pieces, ...more];
        return keep();
      },
    };
    /** 从这里起不再并话进来：又来的另排一批，跟在后面。 */
    const close = async () => {
      if (joinedBy && waitingBatches.get(joinedBy) === mine)
        waitingBatches.delete(joinedBy);
      await writing;
    };
    /** 从队列里拿回来。答 false 是它已经归别处了，或者没拿成、留在队列里由那边做：这里不做，免得做两遍。 */
    const takeBack = async (): Promise<boolean> => {
      await close();
      if (!kept) return true;
      kept = false;
      return surelyWritten(() => deps.store.takeInbox(id, waiter)).catch(
        () => false,
      );
    };
    const before = lines.get(scope.threadId);
    let ahead = before !== undefined;
    void before?.then(() => {
      ahead = false;
    });
    const { promise: begun, resolve: onStarted } =
      Promise.withResolvers<void>();
    lines.set(scope.threadId, begun);
    try {
      for (;;) {
        while (ahead || (await stillAtWork(scope))) {
          waited = true;
          if (joinedBy && !waitingBatches.has(joinedBy))
            waitingBatches.set(joinedBy, mine);
          if (!kept) await keep();
          if (signal.aborted) break;
          if (Date.now() - since >= WAIT_AT_MOST_MS)
            return (await takeBack()) ? neverFree(pieces) : undefined;
          await Bun.sleep(LOOK_AGAIN_MS);
          if (kept && Date.now() - writtenAt >= leaseMs / 3) {
            writtenAt = Date.now();
            const ours = await deps.queue
              .renew({ ...key, leaseMs })
              .catch(() => true);
            if (!ours) {
              await close();
              return undefined;
            }
          }
        }
        // 停机时在做的那一轮也一起停了，对话看着是空的：等着的不在这里开工，交给队列。
        if (signal.aborted && waited) {
          if (!kept) await keep();
          await close();
          // 没留成底的，和以前一样由叫它来的那一处请本人再发一次。
          if (!kept) signal.throwIfAborted();
          await deps.queue
            .release({
              ...key,
              delayMs: 0,
              uncounted: true,
              reason: "the server it waited in has stopped",
            })
            .catch(() => false);
          return undefined;
        }
        if (!(await takeBack())) return undefined;
        const begin = () => start(pieces, onStarted);
        try {
          // 排过队的和队列里别的活一样：等着的时候熊宝账号断开了，轮到了也不再开始（`stoppedInQueue`）。
          return await (wasKept
            ? withQueuedSignIn(key, scope.ownerUserId, begin)
            : begin());
        } catch (error) {
          if (!conversationBusy(error)) throw error;
          waited = true;
        }
      }
    } finally {
      onStarted();
      await close();
      if (lines.get(scope.threadId) === begun) lines.delete(scope.threadId);
    }
  }
  /**
   * 微信那一行能不能写：时间窗开着。关着时（只有提醒类才算漏发，回复不算）记一笔漏发，`noted` 保证同一次
   * 通知只记一笔。
   */
  async function wechatOpen(
    ownerUserId: string,
    noted: { done: boolean },
    countsAsMissed = true,
  ): Promise<boolean> {
    if (!deps.wechatWindow) return true;
    if (await deps.wechatWindow.open(ownerUserId)) return true;
    if (countsAsMissed && !noted.done) {
      noted.done = true;
      await deps.wechatWindow.missed(ownerUserId);
    }
    return false;
  }
  /** 本人最近用过、还能进的对应 IM 绑定（「等你确认」没有对口绑定时回落用），没有就是 null。 */
  async function personImFallback(
    ownerUserId: string,
    transport: PersonImTransport,
  ): Promise<DeliveryBinding | null> {
    for (const binding of await deps.store.bindingsByUse(ownerUserId)) {
      if (binding.transport !== transport) continue;
      if (binding.ownerUserId !== ownerUserId) continue;
      if (await deps.authoriseScope(binding)) return binding;
    }
    return null;
  }
  /**
   * The moment a held notification may go out: the end of the person's quiet hours, or undefined when
   * they may be told now (no quiet time, urgent, or nobody to ask). A failed read lets it through.
   */
  async function heldUntil(
    ownerUserId: string,
    urgent?: boolean,
  ): Promise<Date | undefined> {
    if (!deps.quietUntil) return undefined;
    try {
      return (
        (await deps.quietUntil(ownerUserId, { urgent: urgent === true })) ??
        undefined
      );
    } catch {
      return undefined;
    }
  }
  async function notify(
    scope: DeliveryScope,
    input: {
      id: string;
      text: string;
      kind: Exclude<DeliveryKind, PersonDeliveryKind>;
      requestId?: string | null;
      /**
       * A `reply` that says a turn ended while its person was away (`threads/turn-notice.ts`), the one
       * thing sent to the places they are, whoever started the turn.
       *
       * `push` and `chat` are the person's own switches for the phone and for the chat platforms they
       * bound. A reply from a turn begun in the browser is otherwise never pushed to WeChat (the
       * routing rule below); this one is, because the person is away from the browser, and it follows
       * the same gates as everything else sent there: the person's routing for progress (WeChat only
       * where they opted in), the Bot's notification level and WeChat's time window. `chatText` is the
       * line without the Bot's name, for a platform that posts under that Bot's own name.
       */
      away?: { push: boolean; chat: boolean; chatText: string };
      /** Not held for the person's quiet hours (only an `away` notice is held at all). */
      urgent?: boolean;
      /**
       * The binding whose own message this `reply` answers, when its turn ran from the queue and not where the
       * message came in ({@link inTurn}): it goes there as that turn's answer would have, whatever the routing
       * for replies says.
       */
      answers?: string;
    },
    includeBindings = true,
  ) {
    /*
     * Queued only from inside the owner's own frame (G01). The outbox rows and their work items are
     * stamped with whatever tenant this runs as, and the sweep sends only items stamped as a
     * person: a notification queued unframed (stamped `system`, which every tenant can read) or
     * from somebody else's frame would never be sent, and its text would sit where it does not
     * belong. Such a caller is reported here, by name, and nothing is queued.
     */
    if (
      !trustedTenant(
        isTenantFramed() ? requireTenant() : undefined,
        scope.ownerUserId,
      )
    ) {
      console.error(
        JSON.stringify({
          type: "delivery-notify-untrusted-tenant",
          kind: input.kind,
          id: input.id,
          framed: isTenantFramed(),
        }),
      );
      return;
    }
    if (!(await deps.authoriseScope(scope)))
      throw new DeliveryRefusedError("Conversation access has been revoked.");
    // Progress/decision/question routing and the per-Bot notification preference. Fails open.
    const route = await (deps.routeFor ?? resolveUpdateRoute)({
      ownerUserId: scope.ownerUserId,
      agentId: scope.agentId,
      kind: input.kind,
    });
    const noted = { done: false };
    const away = input.away;
    // Only the "your turn ended while you were away" notice is unprompted; a reply, an approval or a
    // question answers what the person is doing right now, so it goes out at once.
    const runAt = away
      ? await heldUntil(scope.ownerUserId, input.urgent)
      : undefined;
    const later = runAt ? { runAt } : {};
    if (includeBindings && (away?.chat ?? true)) {
      const bindings: DeliveryBinding[] = await deps.store.bindingsFor(scope);
      /*
       * 「等你确认」在这段对话没有对口的微信绑定时（任务卡片那段对话、没在微信里找过的员工），回落到本人最近用过
       * 的那个微信绑定，和逾期、清点一样（`notifyPerson`）。文字由微信出口按审批本身写（员工名、对话名、编号），
       * 所以这一行记在那个绑定的对话下。本人没打开微信、时间窗关着时照常不发。Slack / Teams 不回落。
       */
      for (const imTransport of PERSON_IM_TRANSPORTS) {
        if (
          (input.kind === "approval" || away) &&
          deps.providers[imTransport] &&
          !bindings.some((binding) => binding.transport === imTransport)
        ) {
          const fallback = await personImFallback(
            scope.ownerUserId,
            imTransport,
          );
          if (fallback) bindings.push(fallback);
        }
      }
      for (const binding of bindings) {
        const open = inline.get(binding.id);
        if (open && input.kind === "approval" && input.requestId) {
          open.approvals.push(input.requestId);
          continue;
        }
        if (open && input.kind === "question") {
          open.questions.push({
            id: input.requestId ?? input.id,
            text: input.text,
          });
          continue;
        }
        // 部署关了对应人级 IM 通道（如 `WECHAT_ENABLED` / `FEISHU_ENABLED`）：之前留下的绑定不再写行。
        if (
          isPersonImTransport(binding.transport) &&
          !deps.providers[binding.transport]
        )
          continue;
        let roundToClose: string | null = null;
        const answered = binding.id === input.answers;
        if (
          isPersonImTransport(binding.transport) &&
          input.kind === "reply" &&
          !away &&
          !answered
        ) {
          /*
           * 网页里发起的普通回复不推到 IM：回复只发给入站来源为同一 IM、还停在等人处理的那一轮（在该 IM 里停下等
           * 审批，别处批了，后续的回复回到原 IM）。这一轮本来就是从该 IM 发起的，回复属于那段对话，所以不看本人在
           * 「消息发到哪里」开没开该通道；员工的通知级别（「什么都别通知」）照样算。
           */
          const last = await deps.store.latestInbox(binding.id);
          if (last?.source !== binding.transport || last.state !== "accepted")
            continue;
          roundToClose = last.id;
          if (!route.notify) {
            await deps.store.closeWaitingInbox(
              binding.id,
              "failed",
              `员工设成了不通知，回复没有发到${personImLabel(binding.transport)}。`,
            );
            continue;
          }
        } else if (
          !answered &&
          // Teams is a chat surface like Slack; routing names chat transports as `slack` until the
          // lifecycle lane lists `teams` separately.
          !route.allows(
            binding.transport === "teams" ? "slack" : binding.transport,
          )
        )
          continue;
        // 微信只在时间窗里发；提醒类没发出去算一笔漏发，回复不算。
        if (
          binding.transport === "wechat" &&
          !(await wechatOpen(scope.ownerUserId, noted, input.kind !== "reply"))
        ) {
          /*
           * 那一轮的回复发不出去也收尾：不置终态的话它一直是「最新一条」，之后网页里发起的回复会被当成它的推到
           * 微信。
           */
          if (roundToClose)
            await deps.store.closeWaitingInbox(
              binding.id,
              "failed",
              "微信的时间窗已关，回复没有发到微信。",
            );
          continue;
        }
        const filed =
          binding.channelId === scope.channelId &&
          binding.agentId === scope.agentId &&
          binding.threadId === scope.threadId
            ? scope
            : {
                ownerUserId: binding.ownerUserId,
                channelId: binding.channelId,
                agentId: binding.agentId,
                threadId: binding.threadId,
              };
        await deps.store.offerOutbox({
          ...filed,
          dedupeKey: `${input.kind}:${input.id}:binding:${binding.id}`,
          bindingId: binding.id,
          deviceId: null,
          transport: binding.transport,
          /*
           * A platform that posts as the Bot already names it, so the line without the name is sent
           * there -- unless the row is filed under another Bot's conversation (a WeChat account the
           * person last used with someone else), where the name is what says who it is about.
           */
          text:
            away &&
            binding.transport !== "sms" &&
            binding.agentId === scope.agentId
              ? away.chatText
              : input.text,
          kind: input.kind,
          requestId: input.requestId ?? null,
          ...later,
        });
        /*
         * 这一轮的回复交出去了：把那一轮的入站行置为终态。它停下等审批时被记成 `accepted`，网页聊天不会产生新的
         * 入站行，不置终态的话它会一直是「最新一条」，之后网页里发起的回复也会被当成它的而推到微信。连发合并的
         * 一轮带着好几行，都停在 `accepted`，一起收尾（`closeWaitingInbox`）；比它更早、还停着的行反正再也不会是
         * 「最新一条」，也一并收掉。
         */
        if (roundToClose)
          await deps.store.closeWaitingInbox(binding.id, "sent");
      }
    }
    if (route.allows("push") && (away?.push ?? true))
      for (const device of await deps.store.devices(scope.ownerUserId))
        await deps.store.offerOutbox({
          ...scope,
          dedupeKey: `${input.kind}:${input.id}:device:${device.id}`,
          bindingId: null,
          deviceId: device.id,
          transport: "push",
          text: input.text,
          kind: input.kind,
          requestId: input.requestId ?? null,
          ...later,
        });
  }
  /**
   * Offer one ping (proactive/ping.ts): once to each of the person's push devices, and one message
   * on each chat platform they use, into the account they used there last. That conversation's Bot
   * posts it, naming each item's Bot, and a reply there reaches that Bot as any reply does. A person
   * with no chat account connected gets the push, and the app lists the items either way. Their
   * routing for "Something needs you" picks the transports.
   *
   * AS THAT BOT, SO BY THAT BOT'S RULE. Whether an account may carry the message is the route that
   * conversation's Bot gets for its own updates, asked for `attention`: a Bot the person told to
   * notify them of nothing never posts one, and the next account they used on that platform carries
   * it instead. A platform left with none gets nothing; the push and the app still have it.
   *
   * SAFE TO OFFER AGAIN. A replica that stopped between writing a ping and marking it offered leaves
   * it to be offered again (`unoffered`). The keys are per platform and per device, not per account,
   * so a second offer sends nothing new even after the person has used another account since.
   */
  async function notifyAttention(ping: AttentionPing) {
    if (ping.items.length === 0) return;
    const routeFor = deps.routeFor ?? resolveUpdateRoute;
    const chosen = new Map<BindingTransport, DeliveryBinding>();
    const noted = { done: false };
    // A ping is the Bot reaching out on its own: held until the person's quiet hours end.
    const heldAt = await heldUntil(ping.ownerUserId);
    const later = heldAt ? { runAt: heldAt } : {};
    for (const binding of await deps.store.bindingsByUse(ping.ownerUserId)) {
      if (chosen.has(binding.transport)) continue;
      if (
        isPersonImTransport(binding.transport) &&
        !deps.providers[binding.transport]
      )
        continue;
      const carrier = await routeFor({
        ownerUserId: ping.ownerUserId,
        agentId: binding.agentId,
        kind: "attention",
      });
      if (!carrier.allows(binding.transport)) continue;
      // An account whose conversation the person lost is passed over for the next one they used.
      if (!(await deps.authoriseScope(binding))) continue;
      if (
        binding.transport === "wechat" &&
        !(await wechatOpen(ping.ownerUserId, noted))
      )
        continue;
      chosen.set(binding.transport, binding);
    }
    for (const [transport, binding] of chosen)
      await deps.store.offerOutbox({
        ownerUserId: binding.ownerUserId,
        channelId: binding.channelId,
        agentId: binding.agentId,
        threadId: binding.threadId,
        dedupeKey: `attention:${ping.pingId}:${transport}`,
        bindingId: binding.id,
        deviceId: null,
        transport,
        text: ping.text,
        kind: "attention",
        requestId: null,
        ...later,
      });
    const route = await routeFor({
      ownerUserId: ping.ownerUserId,
      kind: "attention",
    });
    if (!route.allows("push")) return;
    const devices = await deps.store.devices(ping.ownerUserId);
    if (devices.length === 0) return;
    const scope = await pingScope(ping);
    if (!scope) return;
    for (const device of devices)
      await deps.store.offerOutbox({
        ...scope,
        dedupeKey: `attention:${ping.pingId}:device:${device.id}`,
        bindingId: null,
        deviceId: device.id,
        transport: "push",
        text: `${pingHeadline(ping.items.length)}\n${ping.pushBody}`,
        kind: "attention",
        requestId: null,
        ...later,
      });
  }
  /**
   * Tell the person something about their followed work (spec 2026-11-15-delivery-loop §10): a start
   * or end briefing, or a reminder about one late card. Offered once to each of their push devices and
   * once on each chat platform they connected (Slack, Teams, SMS), as a ping is. Returns how many
   * places it was newly queued for (`queued`) and how many already held this same message for this
   * same person from an earlier try (`already`): a caller that reached nobody (both 0) keeps it for the
   * workbench. A number that replied STOP, and a platform with no provider here, are passed over and
   * not counted.
   *
   * WHERE. A chat platform's account in one of `scopes` (the card's conversation, best first) is
   * preferred, else the account the person used last on that platform; the push is filed under the
   * first of `scopes` the person can still reach, and is not sent when they can reach none. Whether
   * an account or a device may carry it is the person's routing for "Something needs you"
   * (`attention`), asked as that conversation's Bot, as a ping is.
   *
   * WHEN is the caller's to decide: work hours and the three-a-day cap are kept by the delivery
   * checker and the briefing pass before anything comes here. The rows are keyed by the person, `id`
   * and the place (`delivery_outbox.dedupe_key` is unique across the whole deployment, so a key
   * without the person would let the first person's briefing of the day shut out everybody else's);
   * offering the same message again sends nothing new.
   *
   * Queued only from the person's own frame, as `notify` is; anything else is reported and dropped.
   */
  async function notifyPerson(input: {
    ownerUserId: string;
    kind: Exclude<PersonDeliveryKind, "attention">;
    id: string;
    title: string;
    body: string;
    scopes: DeliveryScope[];
    /** The card a reminder is about, carried to the push so a tap opens it. */
    taskId?: string | null;
    /** 微信那一行末尾多带的一句（开工清点：「回复任意内容，今天的提醒就能继续发到这里」）。 */
    wechatFooter?: string;
    /** 微信那一行换成带编号的提示（传给微信出口的结构化标记，不看标题文字）。 */
    wechatPrompt?: WechatPromptRefKind;
  }): Promise<{ queued: number; already: number }> {
    const reached = { queued: 0, already: 0 };
    if (
      !trustedTenant(
        isTenantFramed() ? requireTenant() : undefined,
        input.ownerUserId,
      )
    ) {
      console.error(
        JSON.stringify({
          type: "delivery-notify-untrusted-tenant",
          kind: input.kind,
          id: input.id,
          framed: isTenantFramed(),
        }),
      );
      return reached;
    }
    const routeFor = deps.routeFor ?? resolveUpdateRoute;
    const text = input.body ? `${input.title}\n${input.body}` : input.title;
    const requestId = input.taskId ?? null;
    const key = (place: string) =>
      `${input.kind}:${input.ownerUserId}:${input.id}:${place}`;
    // A briefing or a reminder is the server reaching out on its own: held until quiet hours end.
    const heldAt = await heldUntil(input.ownerUserId);
    const later = heldAt ? { runAt: heldAt } : {};
    /*
     * One row: queued, or found there already. A key taken by a row that is not this person's
     * same message (which the person in the key rules out, short of a bug) is reported and counted
     * as nothing -- neither reached nor failed.
     */
    const offer = async (
      row: Parameters<RouterStore["offerOutbox"]>[0],
    ): Promise<void> => {
      if (await deps.store.offerOutbox({ ...row, ...later })) {
        reached.queued += 1;
        return;
      }
      const held = await deps.store.outboxByKey(row.dedupeKey);
      if (
        held &&
        held.ownerUserId === input.ownerUserId &&
        held.kind === input.kind &&
        held.transport === row.transport
      ) {
        reached.already += 1;
        return;
      }
      console.error(
        JSON.stringify({
          type: "delivery-notify-key-taken",
          kind: input.kind,
          id: input.id,
          transport: row.transport,
        }),
      );
    };
    const candidates: DeliveryBinding[] = [];
    for (const scope of input.scopes)
      candidates.push(...(await deps.store.bindingsFor(scope)));
    candidates.push(...(await deps.store.bindingsByUse(input.ownerUserId)));
    const chosen = new Map<BindingTransport, DeliveryBinding>();
    const noted = { done: false };
    for (const binding of candidates) {
      if (chosen.has(binding.transport)) continue;
      if (binding.ownerUserId !== input.ownerUserId) continue;
      /*
       * Only a place that can carry it counts as reached: a number that replied STOP is never texted
       * (its row would only be marked opted out), and a platform this deployment has no provider for
       * would only fail. Counted, either one would tell the checker the person was told when nobody
       * was, and the reminder would miss the start briefing.
       */
      if (binding.optedOutAt) continue;
      if (!deps.providers[binding.transport]) continue;
      const carrier = await routeFor({
        ownerUserId: input.ownerUserId,
        agentId: binding.agentId,
        kind: "attention",
      });
      if (!carrier.allows(binding.transport)) continue;
      if (!(await deps.authoriseScope(binding))) continue;
      if (
        binding.transport === "wechat" &&
        !(await wechatOpen(input.ownerUserId, noted))
      )
        continue;
      chosen.set(binding.transport, binding);
    }
    for (const [transport, binding] of chosen)
      await offer({
        ownerUserId: binding.ownerUserId,
        channelId: binding.channelId,
        agentId: binding.agentId,
        threadId: binding.threadId,
        dedupeKey: key(transport),
        bindingId: binding.id,
        deviceId: null,
        transport,
        text:
          transport === "wechat" && input.wechatFooter
            ? `${text}\n${input.wechatFooter}`
            : text,
        kind: input.kind,
        requestId:
          isPersonImTransport(transport) && input.wechatPrompt && requestId
            ? wechatPromptRef(input.wechatPrompt, requestId)
            : requestId,
      });
    const route = await routeFor({
      ownerUserId: input.ownerUserId,
      kind: "attention",
    });
    if (!deps.providers.push || !route.allows("push")) return reached;
    const devices = await deps.store.devices(input.ownerUserId);
    if (devices.length === 0) return reached;
    let scope: DeliveryScope | null = null;
    for (const candidate of input.scopes)
      if (
        candidate.ownerUserId === input.ownerUserId &&
        (await deps.authoriseScope(candidate))
      ) {
        scope = candidate;
        break;
      }
    if (!scope) return reached;
    for (const device of devices)
      await offer({
        ...scope,
        dedupeKey: key(`device:${device.id}`),
        bindingId: null,
        deviceId: device.id,
        transport: "push",
        text,
        kind: input.kind,
        requestId,
      });
    return reached;
  }
  /**
   * The conversation a ping's push is filed under: the check-in conversation of its newest item the
   * person can still reach, so the send is refused, as any is, once they can reach none of them.
   */
  async function pingScope(ping: AttentionPing) {
    const tried = new Set<string>();
    for (const { agentId, channelId } of await deps.store.checkInConversations(
      ping.ownerUserId,
      ping.items.map((item) => item.suggestionId),
    )) {
      const key = JSON.stringify([agentId, channelId]);
      if (tried.has(key)) continue;
      tried.add(key);
      const scope = await deps.scopeFor(ping.ownerUserId, channelId, agentId);
      if (scope) return scope;
    }
    return null;
  }
  async function receive(input: {
    source: "sms";
    realm: string;
    identity: string;
    address?: string;
    externalId: string;
    text: string;
    echo?: boolean;
  }) {
    if (input.echo) return { queued: false };
    /*
     * Which person a provider identity is bound to is nobody's question until it is answered, so
     * the lookup asks as the platform. Everything after it runs as the binding's own tenant, so the
     * inbox row and its work item are stamped with the person and run as them (G01).
     */
    const binding = await runAsTenant("platform", () =>
      deps.store.findBinding(
        input.source,
        input.realm,
        input.identity,
        input.address,
      ),
    );
    if (!binding) return { queued: false };
    const tenant = trustedTenant(binding.tenantId, binding.ownerUserId);
    if (!tenant) return { queued: false };
    return runAsTenant(tenant, async () => {
      if (!(await deps.authoriseScope(binding))) return { queued: false };
      // Opted out by STOP: their texts start no turns until they send START.
      if (binding.optedOutAt) return { queued: false };
      const result = await deps.store.offerInbox({
        ownerUserId: binding.ownerUserId,
        channelId: binding.channelId,
        agentId: binding.agentId,
        threadId: binding.threadId,
        bindingId: binding.id,
        source: input.source,
        realm: input.realm,
        externalId: input.externalId,
        text: input.text,
      });
      // The downstream event engine deduplicates independently: a provider retry can recover an
      // interrupted event insertion without re-running the conversational turn.
      return result;
    });
  }
  /**
   * One paired Slack/Teams message, run now and answered in the same AG-UI stream.
   *
   * The same canonical turn as every other delivery (`runTurn`: the owner's selected Bot, in the
   * bound Intelligence thread, with learning, governance, approvals and audit), recorded in the
   * inbox for dedupe and visibility but not queued, since the caller is waiting for the answer.
   */
  async function converse(input: {
    /** Slack/Teams 经 OpenTag 配对；`wechat` / `feishu` 由对应人级 IM 入站分流调用。 */
    transport: ChatTransport | PersonImTransport;
    realm: string;
    identity: string;
    externalId: string;
    text: string;
    signal: AbortSignal;
    /** Asked in a chat app's group (see `runTurn`). */
    audience?: "im_group";
    /** 平台给的发送时间（毫秒）。连发合并按它排先后；没有就按并进来的先后。 */
    sentAt?: number | null;
  }): Promise<ConverseResult> {
    // Looked up as the platform, then run as the binding's own tenant, as `receive` is.
    const binding = await runAsTenant("platform", () =>
      deps.store.findBinding(input.transport, input.realm, input.identity),
    );
    if (!binding) return { kind: "unbound" };
    const tenant = trustedTenant(binding.tenantId, binding.ownerUserId);
    if (!tenant) return { kind: "unbound" };
    return runAsTenant(tenant, () => converseAs(binding, input));
  }
  async function converseAs(
    binding: NonNullable<Awaited<ReturnType<RouterStore["findBinding"]>>>,
    input: {
      transport: ChatTransport | PersonImTransport;
      realm: string;
      externalId: string;
      text: string;
      signal: AbortSignal;
      audience?: "im_group";
      sentAt?: number | null;
    },
  ): Promise<ConverseResult> {
    if (!(await deps.authoriseScope(binding))) return { kind: "unbound" };
    const scope = {
      ownerUserId: binding.ownerUserId,
      channelId: binding.channelId,
      agentId: binding.agentId,
      threadId: binding.threadId,
    };
    const row = await deps.store.recordInbox({
      ...scope,
      bindingId: binding.id,
      source: input.transport,
      realm: input.realm,
      externalId: input.externalId,
      text: input.text,
    });
    if (!row) return { kind: "duplicate", binding };
    /*
     * 每条消息照旧各记一行收件箱（按平台消息 ID 去重不变），再看要不要并进同一会话正在收集的那一批。并进去的
     * 这条直接返回，由领头那条用合起来的文字跑一轮；那一轮的结局也记到这几行上。群聊里的不合并：那里每条 @ 是一件
     * 单独的事，合起来的文字也分不清是谁说的。
     */
    const merges =
      coalescer !== null &&
      COALESCED_TRANSPORTS.has(input.transport) &&
      input.audience === undefined;
    const merged = { kind: "merged" as const, binding, inboxId: row.id };
    let pieces: CoalescedPiece[] = [{ id: row.id, text: input.text }];
    if (merges) {
      const joined = coalescer.join(
        binding.id,
        { id: row.id, text: input.text, sentAt: input.sentAt },
        input.signal,
      );
      if (!joined.leader) return merged;
      // 按发送的先后排好了；领头的这条不一定排第一。
      pieces = await joined.batch;
    }
    // 叫停的话不能排在要停的那件后面。停了以后它照常开工，由员工答他。
    if (
      input.audience === undefined &&
      pieces.some(({ text }) => SAYS_STOP.test(text.trim()))
    )
      await deps.stopWork?.(scope);
    if (merges) {
      const waiting = waitingBatches.get(binding.id);
      if (waiting) {
        await waiting.add(pieces);
        return merged;
      }
    }
    const done = await inTurn(
      {
        id: row.id,
        scope,
        pieces,
        signal: input.signal,
        ...(merges ? { joinedBy: binding.id } : {}),
        ...(input.audience ? { audience: input.audience } : {}),
      },
      (batch, onStarted) =>
        answer(binding, scope, row.id, input, batch, onStarted),
      async (batch) => {
        for (const { id } of batch)
          await deps.store.setInbox(id, "failed", NEVER_FREE_REASON);
        return { ...merged, kind: "failed", message: NEVER_FREE_REASON };
      },
    );
    return done ?? merged;
  }
  /** 一批话的那一轮：跑完，答给它来的地方。对话忙着、没有开始的（`conversationBusy`）抛出来，什么都没记。 */
  async function answer(
    binding: NonNullable<Awaited<ReturnType<RouterStore["findBinding"]>>>,
    scope: DeliveryScope,
    /** 领头那条，也是这一轮的编号。 */
    inboxId: string,
    input: {
      transport: ChatTransport | PersonImTransport;
      signal: AbortSignal;
      audience?: "im_group";
    },
    pieces: CoalescedPiece[],
    onStarted: () => void,
  ): Promise<ConverseResult> {
    const followers = pieces
      .filter((piece) => piece.id !== inboxId)
      .map((piece) => piece.id);
    /*
     * 这一轮的结局记到它带的每一行上。领头那行照旧：写不进去就和以前一样当这一轮出了错。并进来的几行尽力而为：
     * 写失败只记日志，不能把已经跑完、已经有回答的一轮改判成失败（那会叫人重发，同一件事再做一遍）。
     */
    const settle = async (state: DeliveryState, error?: string) => {
      await deps.store.setInbox(inboxId, state, error);
      for (const id of followers)
        await deps.store.setInbox(id, state, error).catch((failure) =>
          console.error(
            JSON.stringify({
              type: "delivery-inbox-merged-settle-failed",
              inboxId: id,
              state,
              error: failure instanceof Error ? failure.name : "UnknownError",
            }),
          ),
        );
    };
    // Slack responsibilities are fed by the pairing route through `ingestSlackEvent`, once per
    // event, so the turn itself does not also emit one.
    const extras: InlineTurnExtras = { approvals: [], questions: [] };
    inline.set(binding.id, extras);
    try {
      const result = await deps.runTurn({
        ...scope,
        tenantId: binding.tenantId,
        runId: inboxId,
        text: joinedText(pieces),
        signal: input.signal,
        source: input.transport,
        ...(input.audience ? { audience: input.audience } : {}),
        onStarted,
      });
      await settle("sent");
      await deps.audit?.({
        ...scope,
        id: inboxId,
        kind: "inbound",
        state: "sent",
      });
      return {
        kind: extras.approvals.length || result.waiting ? "waiting" : "replied",
        binding,
        inboxId,
        replyText: replyShown(result),
        ...(result.components?.length ? { components: result.components } : {}),
        extras,
      };
    } catch (error) {
      if (conversationBusy(error)) throw error;
      // The governed turn stopped for a person: a durable approval or hand-off is now pending.
      const waiting = waitingOn(error);
      if (waiting) {
        const pending = waiting.approvalId ?? waiting.requestId;
        if (
          waiting.kind === "approval" &&
          pending &&
          !extras.approvals.includes(pending)
        )
          extras.approvals.push(pending);
        await settle("accepted", "Waiting for a person's decision.");
        return {
          kind: "waiting",
          binding,
          inboxId,
          replyText: "",
          extras,
          waiting,
        };
      }
      const message =
        error instanceof DeliveryRefusedError
          ? error.message
          : (await endedAtCut(binding.ownerUserId, inboxId))
            ? QUEUED_CUT_REASON
            : "The agent turn failed. Inspect the conversation before retrying.";
      await settle("failed", message);
      await deps.audit?.({
        ...scope,
        id: inboxId,
        kind: "inbound",
        state: "failed",
      });
      return { kind: "failed", binding, inboxId, message };
    } finally {
      if (inline.get(binding.id) === extras) inline.delete(binding.id);
    }
  }
  /** 排着队的这一条，和它等着的时候并进来的那几条（`inTurn` 记在队列里的），照先后。 */
  async function waitedTogether(
    item: WorkItem,
    row: DeliveryInbox,
  ): Promise<{ id: string; text: string }[]> {
    const ids: unknown[] = Array.isArray(item.payload.batch)
      ? item.payload.batch
      : [];
    const rows = await Promise.all(
      ids.map((id) => (id === row.id ? row : deps.store.inbox(String(id)))),
    );
    const batch = rows.filter((one) => one !== null);
    return batch.some(({ id }) => id === row.id) ? batch : [row];
  }
  /**
   * One claimed delivery, run inside `tenant`: the tenant stamped on the claimed work item. The
   * inbox or outbox row is read in that frame, so another person's row is not even visible, and a
   * row that is visible but is not that person's own (a `system` row, or one naming somebody else)
   * is left alone rather than run or sent.
   */
  async function deliver(
    item: WorkItem,
    tenant: string,
    signal: AbortSignal,
    owns: () => Promise<boolean>,
  ) {
    if (!(await owns())) return;
    if (item.kind === "delivery.inbound") {
      const row = await deps.store.inbox(item.key);
      if (row && (row.tenantId !== tenant || row.ownerUserId !== tenant)) {
        untrusted(item, "inbox row is not the item tenant's");
        return;
      }
      if (
        !row ||
        row.state === "sent" ||
        row.state === "failed" ||
        row.state === "unknown"
      )
        return;
      if (row.state === "running") {
        await deps.store.setInbox(
          row.id,
          "unknown",
          "Previous agent turn stopped after execution began; inspect conversation before retrying.",
        );
        return;
      }
      // Queued before the person's 熊宝 account was cut, or being answered as it was: it is not gone
      // on with, and they are told so where they wrote.
      const cut = async (): Promise<boolean> => {
        if (!(await stoppedInQueue(tenant))) return false;
        await deps.store.setInbox(row.id, "failed", QUEUED_CUT_REASON);
        const line = { id: `inbound-cut-${row.id}`, text: QUEUED_CUT_REASON };
        const untold = (error: unknown) =>
          console.error(
            JSON.stringify({
              type: "delivery-cut-untold",
              id: row.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        const { agentId, threadId } = row;
        await deps
          .say?.({ tenantId: tenant, agentId, threadId, ...line })
          .catch(untold);
        await notify(row, { ...line, kind: "reply" }).catch(untold);
        return true;
      };
      if (!(await deps.authoriseScope(row))) {
        await deps.store.setInbox(
          row.id,
          "failed",
          "Conversation access has been revoked.",
        );
        return;
      }
      if (row.bindingId) {
        const binding = await deps.store.binding(row.bindingId);
        if (
          !binding?.enabled ||
          binding.ownerUserId !== row.ownerUserId ||
          binding.channelId !== row.channelId ||
          binding.agentId !== row.agentId ||
          binding.threadId !== row.threadId
        ) {
          await deps.store.setInbox(
            row.id,
            "failed",
            "The source connection changed or was disconnected.",
          );
          return;
        }
      }
      if (await cut()) return;
      /*
       * 聊天软件里来的，原本在收到它的那个进程里等着，那个进程没了才由这里接着做（{@link inTurn}）：等着的时候并进来的几条
       * 一起，回复发到它来的地方。
       */
      const chat = isChatSource(row.source);
      const answers =
        chat && row.bindingId ? { answers: row.bindingId } : undefined;
      const batch = await waitedTogether(item, row);
      const settle = async (state: DeliveryState, error?: string) => {
        for (const { id } of batch) await deps.store.setInbox(id, state, error);
      };
      /*
       * 本人交代的上一件还在做：什么都没开始，放回队列，过一会儿再来。在这里等的话，别人的消息也跟着等。等太久的，告诉本人。
       */
      const waitMore = async () => {
        const since = waitingFrom(item.payload);
        if (Date.now() - since < WAIT_AT_MOST_MS) {
          await backToWaiting(
            deps.queue,
            { kind: item.kind, key: item.key, owner: deps.owner },
            { since },
          );
          return;
        }
        await settle("failed", NEVER_FREE_REASON);
        await notify(row, {
          id: row.id,
          text: NEVER_FREE_REASON,
          kind: "reply",
          ...answers,
        });
      };
      if (await stillAtWork(row)) return waitMore();
      await deps.store.setInbox(row.id, "running");
      try {
        const result = await deps.runTurn({
          ownerUserId: row.ownerUserId,
          channelId: row.channelId,
          agentId: row.agentId,
          threadId: row.threadId,
          tenantId: row.tenantId,
          runId: row.id,
          text: joinedText(batch),
          signal,
          source: row.source,
          ...(item.payload.audience === "im_group"
            ? { audience: "im_group" as const }
            : {}),
        });
        if (!(await owns())) return;
        if (result.replyText)
          await notify(row, {
            id: row.id,
            text: replyShown(result),
            kind: "reply",
            ...answers,
          });
        await settle("sent");
        await deps.audit?.({
          ownerUserId: row.ownerUserId,
          channelId: row.channelId,
          id: row.id,
          kind: "inbound",
          state: "sent",
        });
      } catch (error) {
        if (!(await owns())) return;
        if (conversationBusy(error)) {
          await deps.store.setInbox(row.id, "queued");
          return waitMore();
        }
        if (await cut().catch(() => false)) return;
        // Stopped for its person: what it waits for was sent to them already, and the answer follows theirs.
        if (chat && waitingOn(error)) {
          await settle("accepted", "Waiting for a person's decision.");
          return;
        }
        await settle(
          "failed",
          error instanceof DeliveryRefusedError
            ? error.message
            : "The agent turn failed. Inspect the conversation before retrying.",
        );
        // Over, and not tried again: put back for a while, it would keep the conversation's next message waiting.
        await deps.queue.finish({
          kind: item.kind,
          key: item.key,
          owner: deps.owner,
        });
        // A reason meant for the person is sent back the way their message came: an SMS has no reply to
        // carry it. Nor does a chat app's message whose turn ran from here.
        const told =
          error instanceof DeliveryRefusedError
            ? error.message
            : chat
              ? TURN_LEFT_UNDONE
              : undefined;
        if (told)
          await notify(row, {
            id: row.id,
            text: told,
            kind: "reply",
            ...answers,
          });
        throw error;
      }
      return;
    }
    const current = await deps.store.outbox(item.key);
    if (!current) return;
    if (current.tenantId !== tenant || current.ownerUserId !== tenant) {
      untrusted(item, "outbox row is not the item tenant's");
      return;
    }
    if (item.kind === "delivery.push-receipt") {
      if (
        current.transport !== "push" ||
        current.state !== "accepted" ||
        !current.providerId ||
        !deps.providers.push
      )
        return;
      const receipt = await deps.providers.push.receipt(current.providerId);
      if (!(await owns())) return;
      if (receipt.status === "pending") {
        await deps.store.setOutbox(
          current.id,
          "failed",
          "Expo did not provide a receipt after the receipt window.",
        );
        return;
      }
      await deps.store.setOutbox(
        current.id,
        receipt.status,
        receipt.error ?? null,
      );
      if (receipt.revokeDevice && current.deviceId)
        await deps.store.removeDevice(current.ownerUserId, current.deviceId);
      return;
    }
    if (current.state === "running") {
      await deps.store.setOutbox(
        current.id,
        "unknown",
        "Previous delivery stopped after sending began; inspect provider history before retrying.",
      );
      return;
    }
    if (current.state !== "queued") return;
    if (!(await deps.authoriseScope(current))) {
      await deps.store.setOutbox(
        current.id,
        "failed",
        "Conversation access has been revoked.",
      );
      return;
    }
    const row = await deps.store.startOutbox(current.id);
    if (!row || !(await owns())) return;
    try {
      let result: {
        id: string;
        status: "queued" | "sent" | "accepted";
        note?: string;
      };
      if (row.transport === "push") {
        const device = row.deviceId
          ? await deps.store.device(row.deviceId)
          : null;
        if (
          !device?.enabled ||
          device.ownerUserId !== row.ownerUserId ||
          !deps.providers.push
        )
          throw new DeliveryRefusedError("Push device unavailable.");
        const [title, body] = (
          PERSON_DELIVERY_KINDS as readonly DeliveryKind[]
        ).includes(row.kind)
          ? headedText(row.text)
          : [defaultPushTitle(), row.text];
        result = await deps.providers.push.send({
          token: device.token,
          title,
          body,
          channelId: row.channelId,
          kind: row.kind,
          requestId: row.requestId,
        });
      } else {
        const binding = row.bindingId
          ? await deps.store.binding(row.bindingId)
          : null;
        if (
          !binding?.enabled ||
          binding.ownerUserId !== row.ownerUserId ||
          binding.channelId !== row.channelId ||
          binding.agentId !== row.agentId ||
          binding.threadId !== row.threadId
        )
          throw new DeliveryRefusedError(
            "Connection unavailable or moved to another conversation.",
          );
        if (row.transport === "sms" && binding.optedOutAt) {
          if (!(await owns())) return;
          await deps.store.setOutbox(
            row.id,
            "opted_out",
            "The recipient replied STOP. Nothing was sent; they can reply START to resume.",
          );
          return;
        }
        const provider = deps.providers[row.transport];
        if (!provider) throw new DeliveryRefusedError("Provider unavailable.");
        const sender =
          row.transport === "sms"
            ? undefined
            : ((await deps.store.botIdentity(row.agentId)) ?? undefined);
        result = await provider.send({
          id: row.id,
          address: binding.address,
          text: row.text,
          transport: row.transport,
          ...(sender ? { sender } : {}),
          ...(isPersonImTransport(row.transport)
            ? {
                context: {
                  ownerUserId: row.ownerUserId,
                  kind: row.kind,
                  requestId: row.requestId,
                },
              }
            : {}),
        });
      }
      if (!(await owns())) return;
      await deps.store.setOutbox(
        row.id,
        result.status === "queued" ? "accepted" : result.status,
        result.note ?? null,
        result.id,
      );
      if (row.transport === "push") await deps.store.offerReceipt(row.id);
      await deps.audit?.({
        ownerUserId: row.ownerUserId,
        channelId: row.channelId,
        id: row.id,
        kind: row.transport,
        state: result.status,
      });
    } catch (error) {
      if (!(await owns())) return;
      if (
        error instanceof DeliveryProviderError &&
        error.provider === "Twilio" &&
        error.code === TWILIO_UNSUBSCRIBED
      ) {
        const binding = row.bindingId
          ? await deps.store.binding(row.bindingId)
          : null;
        if (binding) await smsOptOut(binding.realm, binding.identity, true);
        await deps.store.setOutbox(
          row.id,
          "opted_out",
          "Twilio reports this number opted out (21610). Nothing was sent.",
        );
        return;
      }
      await deps.store.setOutbox(
        row.id,
        error instanceof DeliveryProviderError && error.uncertain
          ? "unknown"
          : "failed",
        error instanceof DeliveryRefusedError ||
          error instanceof DeliveryProviderError
          ? error.message
          : "Provider delivery failed.",
      );
      if (
        error instanceof DeliveryProviderError &&
        error.code === "DeviceNotRegistered" &&
        row.deviceId
      )
        await deps.store.removeDevice(row.ownerUserId, row.deviceId);
      await deps.audit?.({
        ownerUserId: row.ownerUserId,
        channelId: row.channelId,
        id: row.id,
        kind: row.transport,
        state: "failed",
      });
    }
  }
  /** Twilio STOP/START for one number: record it on every binding for that number, and audit it. */
  async function smsOptOut(realm: string, identity: string, optedOut: boolean) {
    /*
     * A STOP is the number's, across every person bound to it, so the mark is written as the
     * platform; each binding's audit row is then written as that binding's own tenant, and a
     * binding stamped as nobody's is marked but audits nothing (G01).
     */
    return runAsTenant("platform", async () => {
      const rows = await deps.store.setSmsOptOut(realm, identity, optedOut);
      for (const row of rows) {
        const tenant = trustedTenant(row.tenantId, row.ownerUserId);
        if (!tenant) continue;
        await runAsTenant(tenant, async () =>
          deps.audit?.({
            ownerUserId: row.ownerUserId,
            channelId: row.channelId,
            id: row.id,
            kind: "sms_opt_out",
            state: optedOut ? "opted_out" : "opted_in",
          }),
        );
      }
      return rows.length;
    });
  }
  function untrusted(item: WorkItem, reason: string) {
    console.warn(
      JSON.stringify({
        type: "delivery-untrusted-tenant",
        kind: item.kind,
        id: item.key,
        reason,
      }),
    );
  }
  return {
    receive,
    converse,
    notify,
    notifyAttention,
    notifyPerson,
    smsOptOut,
    async receiveNative(
      scope: DeliveryScope,
      text: string,
      externalId: string,
    ) {
      if (!(await deps.authoriseScope(scope)))
        throw new DeliveryRefusedError("Conversation unavailable.");
      return deps.store.offerInbox({
        ...scope,
        bindingId: null,
        source: "native",
        realm: scope.ownerUserId,
        externalId,
        text,
      });
    },
    async sweep(kind: DeliveryWorkKind) {
      for (const item of await deps.queue.claim({
        kind,
        owner: deps.owner,
        leaseMs,
        limit: 1,
        maxAttempts: 5,
        // 同一段对话里的几条，先来的先做完，后来的才轮到；本进程里等着的那一批（`inTurn`）也算在里面。
        ...(kind === "delivery.inbound" ? { oneAtATimeBy: "threadId" } : {}),
      })) {
        /*
         * WHOSE DELIVERY THIS IS comes from the claimed row (G01): the tenant the database stamped
         * on the work item from the frame that offered it. A row stamped as nobody's is ended here
         * without running a turn or sending anything; every other one runs, start to finish, as
         * that tenant.
         */
        const tenant = trustedTenant(item.tenantId);
        if (!tenant) {
          untrusted(item, "work item names no person");
          await deps.queue.finish({ kind, key: item.key, owner: deps.owner });
          continue;
        }
        const controller = new AbortController();
        let lost = false;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let heartbeat: Promise<void> = Promise.resolve();
        const owns = async () => {
          if (lost) return false;
          const held = await deps.queue.renew({
            kind,
            key: item.key,
            owner: deps.owner,
            leaseMs,
          });
          if (!held) {
            lost = true;
            controller.abort();
          }
          return held;
        };
        const schedule = () => {
          timer = setTimeout(() => {
            heartbeat = (async () => {
              try {
                if ((await owns()) && !stopped) schedule();
              } catch {
                console.error(
                  JSON.stringify({
                    type: "delivery-lease-renewal-failed",
                    kind,
                    id: item.key,
                  }),
                );
                lost = true;
                controller.abort();
              }
            })();
          }, leaseMs / 3);
          timer.unref?.();
        };
        schedule();
        try {
          await runAsTenant(tenant, () =>
            withQueuedSignIn(item, tenant, () =>
              deliver(item, tenant, controller.signal, owns),
            ),
          );
          if (!lost)
            await deps.queue.finish({ kind, key: item.key, owner: deps.owner });
        } catch (error) {
          if (!lost)
            await deps.queue.release({
              kind,
              key: item.key,
              owner: deps.owner,
              delayMs: 60_000,
              reason:
                error instanceof DeliveryProviderError
                  ? error.message
                  : "Delivery processing failed.",
            });
          throw error;
        } finally {
          stopped = true;
          if (timer) clearTimeout(timer);
          await heartbeat;
        }
      }
    },
  };
}
/** A ping's push row: its title on the first line, its body after it. */
function headedText(text: string): [title: string, body: string] {
  const end = text.indexOf("\n");
  return end < 0 ? [text, ""] : [text.slice(0, end), text.slice(end + 1)];
}
export type DeliveryRouter = ReturnType<typeof createDeliveryRouter>;
