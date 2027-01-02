import {
  actionFingerprint,
  changesNothing,
  READ_ONLY_RUNNER_ACTIONS,
} from "../../../shared/runner-actions";

export { actionFingerprint } from "../../../shared/runner-actions";

import { randomUUID } from "node:crypto";
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import { dropAcpTurnsOf } from "../agents/acp/account-cut";
import type { Database } from "../db/client";
import {
  deliveryInbox,
  registeredDevices,
  threadRuns,
  workItems,
} from "../db/schema";
import { accessLost } from "../tenant/access";
import { actAs } from "../tenant/act-as";
import { runAsTenant } from "../tenant/context";
import type { SignedInWith } from "../tenant/sign-in-frame";
import {
  type About,
  askedAt,
  CALLED_OFF,
  type CalledOff,
  calledOff,
  computerChangedSince,
  handOver,
  type Moment,
  momentAgo,
  removedComputers,
  sentFrom,
  writeTakenBack,
} from "../threads/called-off";
import { refusedAtCut, refusedSinceAsked } from "../xiongbao-account/sign-in";
import type { DispatchTarget } from "./channel";

export function runnerQueueKind(target: DispatchTarget): string {
  return `runner.action/${target.tenantId}/${target.deviceId}`;
}
/** One change at a time to one device's queue, until the transaction ends. */
export const deviceLock = (kind: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${kind}, 0))`;
export const QUEUE_ATTENTION_THRESHOLD = 20;
/** How long a sent action counts as under way without a word from the process that sent it. */
const LEASE_MS = 120_000;
const UNKNOWN = "outcome_unknown";
/** A concluded action the device answered as failed, or that never reached it: nothing to check. */
const FAILED = "failed";

/**
 * What an action whose answer was lost is concluded as.
 *
 * Unknown, which pauses the device for its owner to check, unless the action changes nothing on the
 * machine (`READ_ONLY_RUNNER_ACTIONS`): a screenshot or a file read that never answered left nothing
 * half-done, so it is a failure the Bot may ask again (v0.2.21 验收用例 37、47、52).
 */
const lostOutcome = (action: string) =>
  changesNothing(action) ? FAILED : UNKNOWN;
/** The action a queue row asks for, in SQL; a row without one reads as the empty string. */
const rowAction = sql<string>`coalesce(${workItems.payload}->>'action', '')`;

/**
 * Whether a failure says what happened, so nobody has to check the machine.
 *
 * Only an error that says so itself counts: a device's own answer without `outcomeUnknown`
 * (`DeviceActionError`), a refusal before anything was sent, or a device that was gone before the
 * frame was written (`DeviceOfflineError`) — each carries `outcomeUnknown === false`. Read by field,
 * not by class, because those classes live in `./channel`, which imports this file. Anything else —
 * a timeout, a connection lost mid-action, an error nobody classified — may have left the action
 * half-done, and pauses the device as before.
 */
function outcomeKnown(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { outcomeUnknown?: unknown }).outcomeUnknown === false
  );
}

/**
 * Who was told "queued" and where, so the outcome can reach that conversation once it is known.
 *
 * Held by the server from the governed call that queued the action (the Bot, the person, the run's
 * thread), never read from the action's own payload, and kept beside the action rather than inside
 * it: it is not part of what the machine is asked to do, nor of the fingerprint that fences a
 * different request reusing the same key.
 */
export type QueuedOrigin = {
  botId: string;
  actorId: string;
  threadId: string;
  toolCallId?: string;
  /** The turn that asked, and what had arranged it (`arrangementOf`): what can still be taken back. */
  runId?: string;
  by?: string;
  /** The turn that one is still part of, where nobody came back to it after a wait (`goesOn` in audit.ts). */
  turn?: string;
  /**
   * The message its turn works on, by that one's card (`entryCardRefOf`): what goes on after an approval is a
   * turn of its own, and says nowhere else whose it is.
   */
  card?: string;
  /** When the person approved it or came back to its turn, where they did. */
  decidedAt?: string;
  /** When they approved this very step, where it was asked about. */
  approvedAt?: string;
  /** When they came back to that turn while it waited for them on the spot, and went on as the same turn. */
  cameBackAt?: string;
  /** When a colleague was sent it, and when the person allowed that (`handOver`), written by the queue. */
  sentAt?: string;
  allowedAt?: string;
  /** When it was asked for (`askedAt`), written by the queue. */
  askedAt?: string;
};
export type QueuedAction = {
  key: string;
  action: string;
  payload: unknown;
  origin?: QueuedOrigin;
  /** 凭哪种登录要做的（`xiongbao-account/sign-in.ts`）；没写的算看不出。 */
  signedInWith?: SignedInWith;
  /** 请同事的员工做的：请的那个人是凭哪种登录请的（`asked-elsewhere.ts`）。 */
  askedWith?: SignedInWith;
  /** How long its caller would wait for the answer, kept for when the backlog sends it later. */
  timeoutMs?: number;
};
/** A concluded queued action whose outcome is owed to the conversation that asked for it. */
export type QueuedNotice = {
  key: string;
  /** When it ended. What was given up with one press ended at the same moment, on every computer. */
  endedAt?: string;
  /** Never sent: its computer was removed, or became somebody else's, while it waited ({@link dropWaiting}). */
  removed?: true;
  action: string;
  payload: unknown;
  origin: QueuedOrigin;
  receipt: ActionReceipt;
  /** Never sent: an account it was for was disabled while it waited (`tenant/void-waiting.ts`). */
  voided?: true;
  /** 还没发给电脑，熊宝账号就断开了，作废的（{@link dropWaitingActions}）。 */
  accountCut?: boolean;
  /** Never sent: the person took the work back while it waited ({@link giveUpWaiting}, `drain`). */
  calledOff?: CalledOff;
};
const NOTICE_LEASE_MS = 120_000;
const NOTICE_BATCH = 25;
const ORIGIN_FIELD_MAX = 512;

function originOf(value: unknown): QueuedOrigin | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const field = (name: string) => {
    const text = body[name];
    return typeof text === "string" &&
      text.trim() !== "" &&
      text.length <= ORIGIN_FIELD_MAX
      ? text
      : null;
  };
  const botId = field("botId");
  const actorId = field("actorId");
  const threadId = field("threadId");
  if (!botId || !actorId || !threadId) return null;
  const origin: QueuedOrigin = { botId, actorId, threadId };
  for (const name of [
    "toolCallId",
    "runId",
    "by",
    "turn",
    "card",
    "decidedAt",
    "approvedAt",
    "cameBackAt",
    "sentAt",
    "allowedAt",
    "askedAt",
  ] as const) {
    const value = field(name);
    if (value) origin[name] = value;
  }
  return origin;
}
/** Who an action in the queue was asked for by, where it says. */
const askerOf = ({ payload }: { payload: unknown }): string =>
  originOf((payload as Record<string, unknown> | null)?.origin)?.actorId ?? "";
/** An action that waited behind another until its caller's time ran out: withdrawn, never sent. */
export const DEVICE_BUSY =
  "这台设备一直在做别的操作，等到时间用完也没轮到这一步，所以没有执行，之后也不会自动执行。需要的话请重新发起。";
/** An action stopped while it waited behind another: withdrawn, never sent. */
export const DEVICE_STOPPED =
  "还没轮到这一步就停下了，所以没有执行，之后也不会自动执行。需要的话请重新发起。";
/** The same as {@link ACTION_CUT} for a step asked of a colleague's employee: what it answers may be read by a whole group. */
export const ASKED_ACTION_CUT =
  "这一步已经作废，没有执行，之后也不会自动执行。需要的话请重新交代。";
/** An action for an offline device, asked for by a sign-in that is gone by now: never queued. */
export const ACTION_CUT =
  "熊宝账号已停用或注销，这一步没有执行，之后也不会自动执行。需要的话请用原来的登录重新发起。";
/** An action the person took back before it reached a device: neither sent nor queued. */
export const notDone = (why: CalledOff) =>
  `还没轮到这一步，${CALLED_OFF[why]}，所以没有执行，也没有排队，之后不会自动执行。需要的话请重新发起。`;
/** What a paused device answers every new action with until its owner has checked and resumed it. */
export const DEVICE_PAUSED =
  "这台设备已暂停：有一项操作可能已经执行，但没有收到结果。请设备的主人先在「设置 › 电脑与设备」里核查并恢复，再让员工继续操作这台设备。";

export class DeviceDeliveryError extends Error {
  constructor(
    message: string,
    readonly outcomeUnknown = true,
  ) {
    super(message);
    this.name = "DeviceDeliveryError";
  }
}

export type ActionReceipt = {
  state: "waiting" | "running" | "completed" | "unknown" | "failed";
  output?: unknown;
  /** Taken back while it waited (`droppedAtCut`): never sent. */
  dropped?: true;
};
export type DeviceActionReview = {
  key: string;
  action: string;
  payload: unknown;
  createdAt: string;
  updatedAt: string;
  review: { at: string; by: string; resolution: string; note: string } | null;
};
export type DeviceQueue = {
  enqueue: (
    target: DispatchTarget,
    item: QueuedAction,
    /**
     * A caller that will claim and send this action itself right now. Only that caller may send it: the
     * backlog drain never takes it. If the caller goes away, the hold lapses `untilMs` from now and the
     * action is over, failed: its caller was told so or is gone, and it must not run by itself later.
     */
    heldFor?: { owner: string; untilMs: number },
  ) => Promise<"queued" | "already" | "refused">;
  pending: (target: DispatchTarget) => Promise<number>;
  uncertain: (target: DispatchTarget) => Promise<number>;
  /** Whether what is sent without waiting here was approved for the computer as it was before, and not as it is. */
  outlived: (target: DispatchTarget, origin: QueuedOrigin) => Promise<boolean>;
  reviews: (target: DispatchTarget) => Promise<DeviceActionReview[]>;
  review: (
    target: DispatchTarget,
    key: string,
    input: {
      resolution: "checked_executed" | "checked_not_executed";
      note: string;
    },
  ) => Promise<boolean>;
  receipt: (
    target: DispatchTarget,
    key: string,
  ) => Promise<ActionReceipt | null>;
  executeOnce: <T>(
    target: DispatchTarget,
    item: QueuedAction,
    execute: () => Promise<T>,
    timeoutMs?: number,
    /** The caller's Stop: an action still waiting for its turn is withdrawn at once, never sent. */
    caller?: AbortSignal,
  ) => Promise<T>;
  drain: (
    target: DispatchTarget,
    owner: string,
    execute: (item: QueuedAction) => Promise<unknown>,
  ) => Promise<number>;
  /**
   * Lease the concluded actions whose outcome has not yet been told to the conversation that queued
   * them. A lease, not a flag, so two replicas flushing the same device never both hold one, and a
   * process that dies holding it gives it back when the lease runs out.
   */
  claimNotices: (
    target: DispatchTarget,
    owner: string,
  ) => Promise<QueuedNotice[]>;
  /**
   * Settle a leased notice: `posted` or `skipped` is final, `null` hands it back to be tried again, after
   * those not tried yet.
   * False when the lease was no longer this owner's.
   */
  settleNotice: (
    target: DispatchTarget,
    key: string,
    owner: string,
    outcome: "posted" | "skipped" | null,
  ) => Promise<boolean>;
};

/** Not sent and in nobody's hands: what may still be given up. */
const WAITING = and(
  isNull(workItems.finishedAt),
  eq(workItems.attempts, 0),
  isNull(workItems.claimedBy),
);

type Handle = Pick<Database, "selectDistinct" | "update" | "execute">;
/** When a waiting action was asked for; one queued by an older server says only when it was queued. */
const ROW_ASKED_AT = sql`coalesce((${workItems.payload}->'origin'->>'askedAt')::timestamptz, ${workItems.createdAt})`;

/**
 * 这个人还等着电脑上线的操作里，`which` 说的那些作废，记上是为什么。答有哪几台电脑。
 *
 * 在这个人自己的帧里、在一笔事务里调，而且要在改队列里别的行之前：发之前先拿每台电脑的锁，才不会和刚连上、正在
 * 领活的撞上。
 */
async function giveUp(
  transaction: Handle,
  tenantId: string,
  which: SQL | undefined,
  why: SQL,
): Promise<DispatchTarget[]> {
  const prefix = runnerQueueKind({ tenantId, deviceId: "" });
  const waiting = and(
    eq(workItems.tenantId, tenantId),
    sql`starts_with(${workItems.kind}, ${prefix})`,
    WAITING,
    which,
  );
  const devices = await transaction
    .selectDistinct({ kind: workItems.kind })
    .from(workItems)
    .where(waiting)
    .orderBy(workItems.kind);
  for (const { kind } of devices) await transaction.execute(deviceLock(kind));
  if (devices.length === 0) return [];
  // Only where the lock is held: what has been queued for another computer since may just be going out.
  const gone = await transaction
    .update(workItems)
    .set(givenUp(why))
    .where(
      and(
        waiting,
        inArray(
          workItems.kind,
          devices.map(({ kind }) => kind),
        ),
      ),
    )
    .returning({ kind: workItems.kind });
  // Not where it had just gone out by the time the lock was had: there it is being done.
  return devices
    .filter(({ kind }) => gone.some((each) => each.kind === kind))
    .map(({ kind }) => ({ tenantId, deviceId: kind.slice(prefix.length) }));
}

/** Concluded without having been sent, and why. */
const givenUp = (why: SQL) => ({
  finishedAt: sql`now()`,
  updatedAt: sql`now()`,
  lastError: FAILED,
  payload: sql`${workItems.payload} || ${why}`,
});
/**
 * The person's own reason; a colleague who had asked an employee of theirs reads that it stopped, not why.
 */
const calledOffFor = (tenantId: string, why: CalledOff) =>
  sql`jsonb_build_object('calledOff', case
    when ${workItems.payload}->'origin'->>'actorId' = ${tenantId} then ${why}::text
    else ${"withdrawn" satisfies CalledOff}::text end)`;

/**
 * 熊宝账号断开或停用时，还等着电脑上线的操作作废：批准早就记成执行过了，不拦的话，电脑一连上就会执行。`keepOwn`：
 * 凭原来的登录要做的照做，看不出的不做；对话里会写没有执行，要做就重新发起。已经发给电脑的不动，正有人等着结果的
 * 由它自己收尾。怎么调见 {@link giveUp}。
 */
export async function dropWaitingActions(
  transaction: Handle,
  userId: string,
  { keepOwn }: { keepOwn: boolean },
): Promise<void> {
  await giveUp(
    transaction,
    userId,
    keepOwn
      ? sql`${workItems.payload}->>'signedInWith' is distinct from 'own'`
      : undefined,
    sql`'{"droppedAtCut": true}'::jsonb`,
  );
}

/**
 * A conversation the person pressed 「停止」 in, how many milliseconds ago, and the turn they pressed it on
 * where the page knows it.
 */
export type StoppedConversation = {
  threadId: string;
  ago?: number;
  runId?: string;
};

/**
 * When that was. A press may be on its way here for a while, and what they had lined up begins as soon as the
 * turn has ended: whatever `ago` says, it took back that turn, and nothing of the one after it, also where
 * the moment that one began has been through a `Date`.
 */
async function pressedAt(
  handle: Handle,
  { threadId, ago = 0, runId }: StoppedConversation,
): Promise<string> {
  const pressed = await momentAgo(handle, ago);
  if (!runId) return pressed;
  const [found] = await handle.execute<{ at: string }>(sql`
    with stopped as (
      select created_at from ${threadRuns} where thread_id = ${threadId} and id = ${runId})
    select least(
      greatest(${pressed}::text::timestamptz, (select created_at from stopped)),
      (select min(created_at) - interval '1 millisecond' from ${threadRuns}
        where thread_id = ${threadId} and created_at > (select created_at from stopped)))::text as at`);
  return (found as { at: string }).at;
}

/**
 * What waits for a computer that is away and was asked for in these conversations, or by a colleague they
 * handed something to: in which thread, for which computer, how many steps. In the person's own frame.
 */
export async function waitingFrom(
  handle: Handle,
  tenantId: string,
  conversations: readonly string[],
): Promise<{ threadId: string; deviceId: string; steps: number }[]> {
  const prefix = runnerQueueKind({ tenantId, deviceId: "" });
  const waiting = await handle.execute<{
    thread: string;
    kind: string;
    steps: number;
  }>(sql`select payload->'origin'->>'threadId' as thread, kind, count(*)::int as steps
    from ${workItems} where ${and(
      eq(workItems.tenantId, tenantId),
      sql`starts_with(${workItems.kind}, ${prefix})`,
      WAITING,
      sql`${workItems.payload}->'origin'->>'threadId' is not null`,
    )} group by 1, 2`);
  const theirs = new Map<string, boolean>();
  for (const { thread } of waiting)
    if (!theirs.has(thread))
      theirs.set(
        thread,
        conversations.includes(thread) ||
          (await sentFrom(handle, tenantId, thread, conversations)),
      );
  return waiting
    .filter(({ thread }) => theirs.get(thread))
    .map(({ thread, kind, steps }) => ({
      threadId: thread,
      deviceId: kind.slice(prefix.length),
      steps,
    }));
}

/**
 * Going on with a computer in a conversation, where that is not plainly leaving another one for it just now:
 * they left none, or it was left at some moment before, or it is not known when. For what does not say which
 * computer it was approved for; what does is held to that one.
 */
export type Left = "none" | { at?: Moment | undefined; why: CalledOff };

/**
 * The person took back what they had asked for: they paused an employee, pressed 「停止」 in a
 * conversation, or said on its card not to connect a computer, or to go on with another one
 * (`deviceId`). What waits there for a computer that is away is given up, so that it neither runs when
 * that computer comes online, nor when the employee is resumed. It is written down as well
 * (`writeTakenBack`), for a step that was asked for before and is still on its way to the queue.
 *
 * What they take back elsewhere (a cancelled task, a hand-over, a goal, a routine, a crew's run, the
 * conversation itself) is seen when it would be sent (`drain`).
 *
 * Answers the computers it waited for, whose conversations are to be told ({@link QueuedNotice}).
 */
export async function giveUpWaiting(
  transaction: Handle,
  tenantId: string,
  of:
    | { botId: string }
    | StoppedConversation
    | {
        cardIn: readonly string[];
        deviceId?: string | undefined;
        left?: ReadonlyMap<string, Left>;
        /** What these conversations sent out goes with them. */
        own?: boolean;
      },
): Promise<DispatchTarget[]> {
  const bot = "botId" in of;
  const card = "cardIn" in of;
  const deviceId = card ? of.deviceId : undefined;
  const why: CalledOff = bot
    ? "paused"
    : card
      ? deviceId
        ? "moved"
        : "declined"
      : "stopped";
  const at = await (bot || card
    ? momentAgo(transaction, 0)
    : pressedAt(transaction, of));
  const threadIds = bot ? [] : card ? of.cardIn : [of.threadId];
  for (const scope of bot
    ? ([`bot:${of.botId}`] as const)
    : threadIds.map((id) =>
        card ? (`computer:${id}` as const) : (`thread:${id}` as const),
      ))
    await writeTakenBack(transaction, tenantId, scope, {
      at,
      why,
      ...(deviceId ? { deviceId } : {}),
      ...("runId" in of && of.runId ? { runId: of.runId } : {}),
    });
  if (card) {
    const theirs = await transaction
      .selectDistinct({ id: registeredDevices.deviceId })
      .from(registeredDevices)
      .where(eq(registeredDevices.tenantId, tenantId));
    const others = new Set([
      ...theirs.map(({ id }) => id),
      ...(await removedComputers(transaction, tenantId)),
    ]);
    if (deviceId) others.delete(deviceId);
    for (const id of of.cardIn) {
      for (const other of others)
        await writeTakenBack(transaction, tenantId, `left:${id}/${other}`, {
          at,
          why,
        });
      const left = of.left?.get(id);
      if (left !== "none")
        await writeTakenBack(transaction, tenantId, `left:${id}`, {
          at: left?.at ?? at,
          why: left?.why ?? why,
        });
    }
  }
  if (!bot && threadIds.length === 0) return [];
  const sentOut =
    card && of.own ? await waitingFrom(transaction, tenantId, threadIds) : [];
  const asked = [...threadIds, ...sentOut.map((each) => each.threadId)];
  return giveUp(
    transaction,
    tenantId,
    and(
      bot
        ? sql`${workItems.payload}->'origin'->>'botId' = ${of.botId}`
        : inArray(sql`${workItems.payload}->'origin'->>'threadId'`, asked),
      sql`${ROW_ASKED_AT} <= ${at}::text::timestamptz`,
      deviceId
        ? ne(workItems.kind, runnerQueueKind({ tenantId, deviceId }))
        : undefined,
    ),
    calledOffFor(tenantId, why),
  );
}

/**
 * 「停下」 said in a chat app, about what it is no longer joined to (`delivery/chat-stop.ts`): what these turns
 * have waiting for a computer that is away. Either one `turn`, which was stopped, or every one of what the
 * person said to this employee in that chat (`bindingId`), in whichever conversation that was and however long
 * ago it ended. What went on after an approval is the same turn (`card`). What was asked for elsewhere in those conversations is left alone. In the person's own frame;
 * answers as {@link giveUpWaiting}.
 */
export async function giveUpTurns(
  transaction: Handle,
  tenantId: string,
  of: StoppedTurns,
): Promise<DispatchTarget[]> {
  const asked = sql`(${workItems.payload}->'origin'->>'runId', ${workItems.payload}->'origin'->>'turn',
    ${workItems.payload}->'origin'->>'card')`;
  if ("turn" in of)
    // For a step of it that is still on its way to the queue.
    await writeTakenBack(transaction, tenantId, `turn:${of.turn}`, {
      why: "stopped",
    });
  return giveUp(
    transaction,
    tenantId,
    "turn" in of
      ? sql`${of.turn} in ${asked}`
      : sql`exists (select 1 from ${deliveryInbox} said
          where said.tenant_id = ${tenantId} and said.owner_user_id = ${tenantId} and said.binding_id = ${of.bindingId}
            and said.agent_id = ${of.agentId} and said.id in ${asked})`,
    calledOffFor(tenantId, "stopped"),
  );
}
export type StoppedTurns =
  | { turn: string }
  | { bindingId: string; agentId: string };

/**
 * A removed computer takes what still waits for it along. The approval behind a waiting action was
 * spent when it was asked for, so the same computer paired again, weeks later, would carry it out the
 * moment it connects. Called where a computer is removed, so its conversation hears of it, and where
 * one is paired that is not on the list, for whatever slipped in between, or that somebody else had
 * paired: what one person asked for is not carried out on what is now another's. The work an external
 * employee has queued for it goes the same way.
 *
 * What was sent already, and what a live call holds, conclude themselves; what is uncertain stays
 * uncertain, and still pauses that computer if it is ever paired again.
 */
export async function dropWaiting(
  transaction: Pick<Database, "update" | "execute">,
  target: DispatchTarget,
): Promise<void> {
  await transaction.execute(deviceLock(runnerQueueKind(target)));
  await transaction
    .update(workItems)
    .set(givenUp(sql`'{"removed": true}'::jsonb`))
    .where(
      and(
        eq(workItems.tenantId, target.tenantId),
        eq(workItems.kind, runnerQueueKind(target)),
        WAITING,
      ),
    );
  await dropAcpTurnsOf(transaction, target);
}

/**
 * A committed claim precedes dispatch. Once claimed, an action is never automatically executed by
 * another owner. Losing a reply or a process leaves an explicit unknown receipt, not fresh work.
 * Device kinds have no purge job: completed identities continue to fence late retries.
 */
export function createDeviceQueue(
  database: Database,
  /** Only for tests. */
  options: { leaseMs?: number } = {},
): DeviceQueue {
  const leaseMs = options.leaseMs ?? LEASE_MS;
  type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
  const keyOf = (target: DispatchTarget, key: string) =>
    `${runnerQueueKind(target)}:${key}`;
  const match = (target: DispatchTarget, key: string) =>
    and(
      eq(workItems.tenantId, target.tenantId),
      eq(workItems.kind, runnerQueueKind(target)),
      eq(workItems.key, keyOf(target, key)),
    );
  const deviceMatch = (target: DispatchTarget) =>
    and(
      eq(workItems.tenantId, target.tenantId),
      eq(workItems.kind, runnerQueueKind(target)),
    );
  /*
   * What pauses the device: an unknown outcome nobody has reviewed. A read recorded as unknown by an
   * older server is not counted, since it changed nothing there is to check; this is what lets a
   * device paused over a lost screenshot take work again after an upgrade.
   */
  const unresolved = (target: DispatchTarget) =>
    and(
      deviceMatch(target),
      eq(workItems.lastError, UNKNOWN),
      sql`${workItems.payload}->'review' is null`,
      notInArray(rowAction, [...READ_ONLY_RUNNER_ACTIONS]),
    );
  const withDevice = <T>(
    target: DispatchTarget,
    body: (tx: Transaction) => Promise<T>,
    first?: (tx: Transaction) => Promise<void>,
  ) =>
    runAsTenant(target.tenantId, () =>
      database.transaction(async (tx) => {
        await first?.(tx);
        await tx.execute(deviceLock(runnerQueueKind(target)));
        await tx
          .update(workItems)
          .set({
            finishedAt: sql`now()`,
            claimedBy: null,
            leaseUntil: null,
            updatedAt: sql`now()`,
            // Never sent (a live call's, whose hold lapsed): nothing happened, so nothing is unknown.
            lastError: sql`case when ${workItems.attempts} = 0 or ${inArray(rowAction, [...READ_ONLY_RUNNER_ACTIONS])} then ${FAILED} else ${UNKNOWN} end`,
          })
          .where(
            and(
              deviceMatch(target),
              isNull(workItems.finishedAt),
              sql`(${workItems.attempts} > 0 or ${workItems.claimedBy} is not null)`,
              sql`(${workItems.leaseUntil} is null or ${workItems.leaseUntil} <= now())`,
            ),
          );
        return body(tx);
      }),
    );
  /**
   * Send a claimed action, holding its lease until the answer. A command may take ten minutes; not
   * renewed, its lease ran out first, and a command that went well was recorded as lost and paused the
   * device. Only this process going away, or losing the database for the whole lease, lets it lapse.
   */
  const whileHeld = async <T>(
    target: DispatchTarget,
    key: string,
    owner: string,
    send: () => Promise<T>,
  ): Promise<T> => {
    const timer = setInterval(() => {
      void runAsTenant(target.tenantId, () =>
        database
          .update(workItems)
          .set({
            leaseUntil: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
          })
          .where(
            and(
              match(target, key),
              eq(workItems.claimedBy, owner),
              isNull(workItems.finishedAt),
              sql`${workItems.leaseUntil} > now()`,
            ),
          ),
      ).catch(() => undefined);
    }, leaseMs / 3);
    timer.unref?.();
    try {
      return await send();
    } finally {
      clearInterval(timer);
    }
  };
  /** Take back an action this call queued and never sent. False when it was sent after all. */
  const withdraw = (target: DispatchTarget, key: string, owner: string) =>
    withDevice(target, async (tx) => {
      const [row] = await tx
        .update(workItems)
        .set({
          finishedAt: sql`now()`,
          claimedBy: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
          lastError: FAILED,
        })
        .where(
          and(
            match(target, key),
            eq(workItems.claimedBy, owner),
            eq(workItems.attempts, 0),
            isNull(workItems.finishedAt),
          ),
        )
        .returning({ key: workItems.key });
      return !!row;
    });
  /** An action that was never sent and is not going to be: {@link QueuedNotice.voided}. */
  const voidUnsent = (target: DispatchTarget, key: string) =>
    withDevice(target, (tx) =>
      tx
        .update(workItems)
        .set(givenUp(sql`'{"voided": true}'::jsonb`))
        .where(
          and(
            match(target, key),
            isNull(workItems.finishedAt),
            eq(workItems.attempts, 0),
            isNull(workItems.claimedBy),
          ),
        ),
    );
  /** The origin with when it was asked for, read before the device is held: it is another frame's to say. */
  const stamped = async (
    value: QueuedOrigin | undefined,
  ): Promise<QueuedOrigin | undefined> => {
    const origin = originOf(value);
    if (!origin) return undefined;
    return runAsTenant(origin.actorId, async () => ({
      ...origin,
      askedAt: await askedAt(database, origin),
      ...(await handOver(database, origin)),
    }));
  };
  /**
   * Whether this very step was approved before the computer was removed or was another account's, and was
   * only on its way here by then. What its turn goes on to do, which nobody had to approve, is not that.
   * Removing and pairing hold the device too: either they void the action, or their mark is seen here.
   */
  const outlivesComputer = async (
    tx: Transaction,
    { tenantId, deviceId }: DispatchTarget,
    { approvedAt }: QueuedOrigin,
  ): Promise<boolean> =>
    approvedAt !== undefined &&
    (await computerChangedSince(tx, tenantId, deviceId, approvedAt));
  /**
   * Whether what was asked for from here has been taken back since ({@link calledOff}): by the person it
   * was done for, who may be a colleague using an employee of the computer's owner, or by that owner.
   * Asked while the device is held, in the frame of each in turn on this one connection.
   */
  const takenBack = async (
    tx: Transaction,
    { tenantId, deviceId }: DispatchTarget,
    origin: QueuedOrigin,
    since: string | Date,
    about: About,
  ): Promise<CalledOff | undefined> => {
    const { botId: agentId, actorId, threadId, cameBackAt } = origin;
    const work = {
      agentId,
      threadId,
      runId: origin.runId,
      turn: origin.turn,
      card: origin.card,
      by: origin.by,
      unsaid: !origin.askedAt,
      decidedAt: origin.decidedAt,
      cameBackAt,
      sentAt: origin.sentAt,
      allowedAt: origin.allowedAt,
      deviceId,
    };
    if (await outlivesComputer(tx, { tenantId, deviceId }, origin))
      return "unsure";
    if (actorId === tenantId)
      return calledOff(tx, tenantId, work, since, about);
    await actAs(tx, actorId);
    // It is the owner's computer: what the person said of their own ones takes nothing of this back.
    const theirs = await calledOff(
      tx,
      actorId,
      { ...work, noComputer: true },
      since,
      about,
    );
    await actAs(tx, tenantId);
    if (theirs) return theirs;
    const owners = await calledOff(
      tx,
      tenantId,
      { agentId, threadId, cameBackAt, sentAt: origin.sentAt, deviceId },
      since,
      about,
    );
    return owners && "withdrawn";
  };
  const assertUnpaused = async (tx: Transaction, target: DispatchTarget) => {
    const [unknown] = await tx
      .select({ key: workItems.key })
      .from(workItems)
      .where(unresolved(target))
      .limit(1);
    // About an earlier action: this one was never sent.
    if (unknown) throw new DeviceDeliveryError(DEVICE_PAUSED, false);
  };
  const read = (target: DispatchTarget, key: string) =>
    runAsTenant(
      target.tenantId,
      async () =>
        (
          await database
            .select()
            .from(workItems)
            .where(match(target, key))
            .limit(1)
        )[0],
    );
  const receiptOf = (row: typeof workItems.$inferSelect): ActionReceipt => ({
    state:
      row.lastError === UNKNOWN
        ? "unknown"
        : row.lastError
          ? "failed"
          : row.finishedAt
            ? "completed"
            : row.attempts > 0
              ? "running"
              : "waiting",
    ...(row.finishedAt && !row.lastError
      ? { output: (row.payload as Record<string, unknown>).result ?? null }
      : {}),
    ...((row.payload as Record<string, unknown>).droppedAtCut
      ? { dropped: true as const }
      : {}),
  });
  const replay = <T>(receipt: ActionReceipt): T => {
    if (receipt.state === "completed") return receipt.output as T;
    // Taken back while the computer was away: it never got there.
    if (receipt.dropped) throw new DeviceDeliveryError(ASKED_ACTION_CUT, false);
    throw new DeviceDeliveryError(
      receipt.state === "failed"
        ? "设备拒绝了这项操作，不会重放。"
        : "这项操作可能已经执行，但没有收到结果。请先在设备上核查，再发起新的操作。",
      receipt.state !== "failed",
    );
  };
  const conclude = (
    target: DispatchTarget,
    key: string,
    owner: string,
    output: unknown,
    error?: string,
  ) =>
    withDevice(target, async (tx) => {
      const [row] = await tx
        .update(workItems)
        .set({
          finishedAt: sql`now()`,
          claimedBy: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
          lastError: error ?? null,
          ...(!error
            ? {
                payload: sql`${workItems.payload} || ${{ result: output ?? null }}::jsonb`,
              }
            : {}),
        })
        .where(
          and(
            match(target, key),
            eq(workItems.claimedBy, owner),
            isNull(workItems.finishedAt),
          ),
        )
        .returning({ key: workItems.key });
      if (!row)
        throw new DeviceDeliveryError(
          "The action receipt could not be confirmed. It will not be replayed.",
        );
    });
  const self: DeviceQueue = {
    async enqueue(target, item, heldFor) {
      const fingerprint = actionFingerprint(item.action, item.payload);
      const origin = await stamped(item.origin);
      const { signedInWith } = item;
      const asker = item.askedWith && origin?.actorId;
      /*
       * 凭熊宝登录要做的，先等得到正在提交的断开，再拿电脑的锁：断开时也是这个顺序。断开以后排进来的，就没有谁再来
       * 作废它了。别人请这台电脑的员工做的，等的是他那边的断开。
       */
      let refused = false;
      const asksFirst =
        signedInWith === "xiongbao" || asker
          ? async (tx: Transaction) => {
              refused =
                (signedInWith === "xiongbao" &&
                  (await refusedAtCut(tx, target.tenantId, signedInWith))) ||
                (asker !== undefined &&
                  (await refusedSinceAsked(tx, target.tenantId, {
                    userId: asker,
                    via: item.askedWith ?? "unknown",
                  })));
            }
          : undefined;
      return withDevice(
        target,
        async (tx) => {
          const [row] = await tx
            .select()
            .from(workItems)
            .where(match(target, item.key))
            .limit(1);
          if (row) {
            const body = row.payload as Record<string, unknown>;
            if (
              (body.fingerprint ??
                actionFingerprint(String(body.action ?? ""), body.payload)) !==
              fingerprint
            )
              throw new DeviceDeliveryError(
                "This action id already belongs to a different request.",
                false,
              );
            return "already";
          }
          // Not before: one that is there already may have been sent, and done, before the cut.
          if (refused)
            throw new DeviceDeliveryError(
              asker ? ASKED_ACTION_CUT : ACTION_CUT,
              false,
            );
          await assertUnpaused(tx, target);
          const off =
            origin?.askedAt &&
            (await takenBack(tx, target, origin, origin.askedAt, "waiting"));
          if (off) throw new DeviceDeliveryError(notDone(off), false);
          await tx.insert(workItems).values({
            tenantId: target.tenantId,
            kind: runnerQueueKind(target),
            key: keyOf(target, item.key),
            payload: {
              tenantId: target.tenantId,
              deviceId: target.deviceId,
              action: item.action,
              payload: item.payload ?? null,
              fingerprint,
              ...(origin ? { origin } : {}),
              ...(item.signedInWith ? { signedInWith: item.signedInWith } : {}),
              ...(item.askedWith ? { askedWith: item.askedWith } : {}),
              ...(item.timeoutMs ? { timeoutMs: item.timeoutMs } : {}),
            },
            ...(heldFor
              ? {
                  claimedBy: heldFor.owner,
                  leaseUntil: sql`now() + make_interval(secs => ${heldFor.untilMs / 1000})`,
                }
              : {}),
          });
          return "queued";
        },
        asksFirst,
      );
    },
    async receipt(target, key) {
      await withDevice(target, async () => undefined);
      const row = await read(target, key);
      return row ? receiptOf(row) : null;
    },
    async pending(target) {
      const [row] = await runAsTenant(target.tenantId, () =>
        database
          .select({ value: count() })
          .from(workItems)
          .where(
            and(
              eq(workItems.tenantId, target.tenantId),
              eq(workItems.kind, runnerQueueKind(target)),
              isNull(workItems.finishedAt),
            ),
          ),
      );
      return row?.value ?? 0;
    },
    outlived: (target, origin) =>
      withDevice(target, (tx) => outlivesComputer(tx, target, origin)),
    async uncertain(target) {
      const [row] = await withDevice(target, (tx) =>
        tx.select({ value: count() }).from(workItems).where(unresolved(target)),
      );
      return row?.value ?? 0;
    },
    async reviews(target) {
      const rows = await withDevice(target, (tx) =>
        tx
          .select()
          .from(workItems)
          .where(
            and(
              deviceMatch(target),
              eq(workItems.lastError, UNKNOWN),
              notInArray(rowAction, [...READ_ONLY_RUNNER_ACTIONS]),
            ),
          )
          .orderBy(
            sql`(${workItems.payload}->'review' is null) desc`,
            sql`${workItems.updatedAt} desc`,
          )
          .limit(100),
      );
      return rows.map((row) => {
        const body = row.payload as Record<string, unknown>;
        return {
          key: row.key.slice(`${runnerQueueKind(target)}:`.length),
          action: String(body.action ?? ""),
          payload: body.payload,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
          review: (body.review as DeviceActionReview["review"]) ?? null,
        };
      });
    },
    async review(target, key, input) {
      if (
        !input.note.trim() ||
        input.note.length > 2000 ||
        !["checked_executed", "checked_not_executed"].includes(input.resolution)
      )
        return false;
      return withDevice(target, async (tx) => {
        const [row] = await tx
          .update(workItems)
          .set({
            payload: sql`${workItems.payload} || jsonb_build_object('review', jsonb_build_object('at', now(), 'by', ${target.tenantId}::text, 'resolution', ${input.resolution}::text, 'note', ${input.note.trim()}::text))`,
            updatedAt: sql`now()`,
          })
          .where(and(match(target, key), unresolved(target)))
          .returning({ key: workItems.key });
        return !!row;
      });
    },
    async executeOnce<T>(
      target: DispatchTarget,
      item: QueuedAction,
      execute: () => Promise<T>,
      timeoutMs = 60_000,
      caller?: AbortSignal,
    ) {
      const owner = randomUUID();
      const deadline = Date.now() + timeoutMs;
      // Not kept with the row: its caller hears how it went, and the conversation is told nothing more.
      const { origin: asked, ...held } = item;
      const origin = await stamped(asked);
      /*
       * Held for this call while it waits to claim it. A connect starts a drain of the backlog
       * (`attach` → `flush` → `drain`), and without the hold that drain could take the action between
       * this write and the claim below, run it as backlog, and conclude a plain failure as "outcome
       * unknown" — pausing the device over, say, a missing file. Held past this call's own deadline, so
       * that while it lives it is the one that says how its wait ended.
       */
      await self.enqueue(target, held, { owner, untilMs: timeoutMs + leaseMs });
      // The caller hears an error, so the action must not be carried out once the device is free.
      const withdrawn = async (error: unknown): Promise<never> => {
        await withdraw(target, item.key, owner).catch(() => undefined);
        throw error;
      };
      for (;;) {
        const receipt = await self.receipt(target, item.key).catch(withdrawn);
        if (
          receipt &&
          receipt.state !== "running" &&
          receipt.state !== "waiting"
        )
          return replay<T>(receipt);
        const claimed = await withDevice(target, async (tx) => {
          await assertUnpaused(tx, target);
          const [active] = await tx
            .select({ key: workItems.key })
            .from(workItems)
            .where(
              and(
                deviceMatch(target),
                isNull(workItems.finishedAt),
                sql`${workItems.attempts} > 0`,
              ),
            )
            .limit(1);
          if (active) return false;
          const off =
            origin?.askedAt &&
            (await takenBack(tx, target, origin, origin.askedAt, "running"));
          if (off) throw new DeviceDeliveryError(notDone(off), false);
          const [row] = await tx
            .update(workItems)
            .set({
              claimedBy: owner,
              leaseUntil: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
              attempts: 1,
              updatedAt: sql`now()`,
            })
            .where(
              and(
                match(target, item.key),
                isNull(workItems.finishedAt),
                eq(workItems.attempts, 0),
                sql`(${workItems.claimedBy} is null or ${workItems.claimedBy} = ${owner})`,
              ),
            )
            .returning({ key: workItems.key });
          return !!row;
        }).catch(withdrawn);
        if (claimed) {
          let output: T;
          try {
            output = await whileHeld(target, item.key, owner, execute);
          } catch (error) {
            /*
             * A failure the device reported, or one before anything was sent, is concluded as failed:
             * the caller hears why and the device takes the next action. Only an outcome nobody knows
             * pauses it. The backlog `drain` below is stricter on purpose: queued actions may depend
             * on one another, so any failure there stops it for a person to look at.
             */
            await conclude(
              target,
              item.key,
              owner,
              null,
              outcomeKnown(error) ? FAILED : lostOutcome(item.action),
            ).catch(() => undefined);
            throw error;
          }
          try {
            await conclude(target, item.key, owner, output);
          } catch (error) {
            await conclude(
              target,
              item.key,
              owner,
              null,
              lostOutcome(item.action),
            ).catch(() => undefined);
            throw error;
          }
          return output;
        }
        if (caller?.aborted || Date.now() >= deadline) {
          /*
           * Left waiting, it would run by itself later, hours after its caller was told it did not
           * happen and may have done something else instead.
           */
          if (await withdraw(target, item.key, owner))
            throw new DeviceDeliveryError(
              caller?.aborted ? DEVICE_STOPPED : DEVICE_BUSY,
              false,
            );
          throw new DeviceDeliveryError(
            "This action is already in flight; its result is not confirmed. It will not be replayed.",
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    async drain(target, owner, execute) {
      let done = 0;
      /** The row somebody else asked for, once they were found to have had access all the time it waited. */
      let askedAbout: string | undefined;
      for (; done < 25; ) {
        const item = await withDevice(target, async (tx) => {
          const [blocked] = await tx
            .select({ key: workItems.key })
            .from(workItems)
            .where(
              sql`${unresolved(target)} or (${deviceMatch(target)} and ${workItems.finishedAt} is null and ${workItems.attempts} > 0)`,
            )
            .limit(1);
          if (blocked) return null;
          const [next] = await tx
            .select()
            .from(workItems)
            .where(
              and(
                deviceMatch(target),
                isNull(workItems.finishedAt),
                eq(workItems.attempts, 0),
                sql`${workItems.runAt} <= now()`,
                // Not a live call's: only that call sends it (see `enqueue`).
                isNull(workItems.claimedBy),
              ),
            )
            .orderBy(workItems.createdAt, workItems.key)
            .limit(1);
          if (!next) return null;
          const asker = askerOf(next);
          if (asker && asker !== target.tenantId && next.key !== askedAbout)
            return next;
          const origin = originOf(
            (next.payload as Record<string, unknown>).origin,
          );
          const off =
            origin &&
            (await takenBack(
              tx,
              target,
              origin,
              origin.askedAt ?? next.createdAt,
              "waiting",
            ));
          if (off) {
            await tx
              .update(workItems)
              .set(givenUp(sql`jsonb_build_object('calledOff', ${off}::text)`))
              .where(and(deviceMatch(target), eq(workItems.key, next.key)));
            return "taken back";
          }
          const [claimed] = await tx
            .update(workItems)
            .set({
              claimedBy: owner,
              attempts: 1,
              leaseUntil: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
              updatedAt: sql`now()`,
            })
            .where(
              match(
                target,
                next.key.slice(`${runnerQueueKind(target)}:`.length),
              ),
            )
            .returning();
          return claimed;
        });
        if (!item) return done;
        if (item === "taken back") continue;
        const key = item.key.slice(`${runnerQueueKind(target)}:`.length);
        if (item.attempts === 0) {
          /*
           * Not taken yet. A colleague asked for it through an employee of this computer's owner, and
           * nothing about the computer says what became of them: disabled now, or since they asked, and
           * it is not done any more. Asked outside the owner's transaction, which cannot see the colleague.
           */
          if (
            await accessLost(database, askerOf(item), item.createdAt.getTime())
          )
            await voidUnsent(target, key);
          else askedAbout = item.key;
          continue;
        }
        const body = item.payload as {
          action?: string;
          payload?: unknown;
          timeoutMs?: number;
        };
        const lost = lostOutcome(String(body.action ?? ""));
        if (item.attempts !== 1) {
          await conclude(target, key, owner, null, lost);
          return done;
        }
        try {
          const output = await whileHeld(target, key, owner, () =>
            execute({
              key,
              action: String(body.action ?? ""),
              payload: body.payload,
              ...(typeof body.timeoutMs === "number"
                ? { timeoutMs: body.timeoutMs }
                : {}),
            }),
          );
          await conclude(target, key, owner, output);
        } catch {
          // Stops the drain either way: what waited after it may depend on it.
          await conclude(target, key, owner, null, lost).catch(() => undefined);
          return done;
        }
        done += 1;
      }
      return done;
    },
    async claimNotices(target, owner) {
      const rows = await withDevice(target, async (tx) => {
        const due = sql`${workItems.key} in (select ${workItems.key} from ${workItems} where ${and(
          deviceMatch(target),
          isNotNull(workItems.finishedAt),
          sql`${workItems.payload}->'origin' is not null`,
          sql`(${workItems.payload}->'notice' is null or (${workItems.payload}->'notice'->>'state' = 'leased' and (${workItems.payload}->'notice'->>'until')::timestamptz <= now()))`,
        )} order by ${workItems.payload}->>'noticeAfter' nulls first, ${workItems.finishedAt}, ${workItems.key} limit ${NOTICE_BATCH})`;
        return tx
          .update(workItems)
          .set({
            payload: sql`${workItems.payload} || jsonb_build_object('notice', jsonb_build_object('state', 'leased', 'by', ${owner}::text, 'until', now() + make_interval(secs => ${NOTICE_LEASE_MS / 1000})))`,
            updatedAt: sql`now()`,
          })
          .where(and(deviceMatch(target), due))
          .returning();
      });
      return rows.flatMap((row) => {
        const body = row.payload as Record<string, unknown>;
        const origin = originOf(body.origin);
        if (!origin) return [];
        return [
          {
            key: row.key.slice(`${runnerQueueKind(target)}:`.length),
            ...(row.finishedAt
              ? { endedAt: row.finishedAt.toISOString() }
              : {}),
            ...(body.removed === true ? { removed: true as const } : {}),
            action: String(body.action ?? ""),
            payload: body.payload,
            origin,
            receipt: receiptOf(row),
            ...(body.voided === true ? { voided: true as const } : {}),
            ...(body.droppedAtCut === true ? { accountCut: true } : {}),
            ...(typeof body.calledOff === "string"
              ? { calledOff: body.calledOff as CalledOff }
              : {}),
          },
        ];
      });
    },
    async settleNotice(target, key, owner, outcome) {
      const [row] = await withDevice(target, (tx) =>
        tx
          .update(workItems)
          .set({
            payload: outcome
              ? sql`${workItems.payload} || jsonb_build_object('notice', jsonb_build_object('state', ${outcome}::text, 'at', now()))`
              : // Due at once, behind those not tried yet: a full batch of one person's, who cannot be told
                // anything for now, would be all that is ever taken.
                sql`${workItems.payload} - 'notice' || jsonb_build_object('noticeAfter', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US'))`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              match(target, key),
              sql`${workItems.payload}->'notice'->>'state' = 'leased'`,
              sql`${workItems.payload}->'notice'->>'by' = ${owner}::text`,
            ),
          )
          .returning({ key: workItems.key }),
      );
      return !!row;
    },
  };
  return self;
}
