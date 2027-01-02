import { AsyncLocalStorage } from "node:async_hooks";
import type { AbstractAgent, BaseEvent, Message } from "@ag-ui/client";
import { compactEvents, EventType } from "@ag-ui/client";
import {
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
  InMemoryAgentRunner,
  type InMemoryThread,
  type LocalThreadEndpointScope,
  ɵGLOBAL_STORE,
  ɵSERVER_THREAD_OWNER,
} from "@copilotkit/runtime/v2";
import {
  CUT_OFF_BEFORE_START,
  CUT_OFF_BY_STOP,
  isFilledIn,
  OUTCOME_UNKNOWN,
} from "@xiongbao/shared/approval-outcomes";
import { COMMAND_TIMEOUT_MS } from "@xiongbao/shared/computer-tool-words";
import { HISTORY_UNREAD } from "@xiongbao/shared/history-unread";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import type { AskedTool } from "@xiongbao/toolkit/run-turn";
import { stampTimingEvent } from "@xiongbao/toolkit/runtime/agents";
import { and, asc, desc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import {
  catchError,
  defer,
  EMPTY,
  filter,
  finalize,
  firstValueFrom,
  from,
  map,
  Observable,
  of,
  ReplaySubject,
  type Subscription,
  switchMap,
  tap,
} from "rxjs";
import { textOf } from "../agents/message-text";
import {
  type LocalReceipt,
  type LocalRunTicket,
  localDigest,
  localRunPlan,
  takeLocalRunTicket,
} from "../approvals/continuation-target-local";
import { attachmentIdsIn } from "../channels/attachment-parts";
import { markAttachmentsSent } from "../channels/attachments";
import {
  parkedNote,
  waitsAtComputer,
  wentOnNote,
} from "../computer/nobody-came";
import { continuesTurn } from "../computer/turn-artifacts";
import type { Database } from "../db/client";
import { loggable } from "../db/query-failure";
import {
  acpTurns,
  taskEvents,
  tasks,
  threadRunEvents,
  threadRunLiveness,
  threadRuns,
  threads,
} from "../db/schema";
import { SYSTEM_TENANT } from "../db/schema/tenant";
import { saidBefore } from "../delivery/line";
import type { RunStopSignal } from "../ha/replica-coordinator";
import { isPhoneTaskThread } from "../phone-tasks/turn-scope";
import { noteOnParkedStep, runAborted } from "../pipeline/parked";
import { isProjectWikiThread } from "../project-wiki/turn-scope";
import type { QuotaService } from "../quota/limits";
import {
  HELD_EVENT_COUNT,
  messagesAfter,
  RUN_STALE_MS,
} from "../recovery/interrupted-runs";
import { askedInOtherTurns, gotTo, mayHaveActed } from "../tasks/acted";
import {
  answerHandedIn,
  leftFiles,
  withAnswerAsked,
  wordsOnly,
} from "../tasks/answer-only";
import {
  createDelivery,
  type Delivery,
  firstSentenceOf,
  replyTextOf,
  runErrorOf,
} from "../tasks/delivery";
import {
  askedBeforeWait,
  endsOnQuestion,
  personCame,
  toolsAsked,
  turnFailedByStream,
} from "../tasks/delivery-stream";
import { withReceiptAsked } from "../tasks/delivery-tools";
import { deliverableFromEvents, type TaskProjector } from "../tasks/projector";
import { beginTurn, endTurn } from "../tasks/turn-cards";
import { accessLost } from "../tenant/access";
import { keepSteps } from "../tenant/acted-steps";
import {
  currentTenant,
  isPersonTenant,
  isTenantFramed,
  runAsTenant,
} from "../tenant/context";
import {
  currentSignIn,
  type SignedInWith,
  signInGone,
  stoppedInQueue,
  workSince,
} from "../tenant/sign-in-frame";
import { reasonsOfWork } from "../tenant/void-actions";
import { VOIDED_GOING_ON, VOIDED_UNSTARTED } from "../tenant/voided";
import { workingRow, workingSince } from "../tenant/working-since";
import { runErrorCode } from "../wire-codes";
import {
  accountCut,
  cutSinceNoted,
  cutsHeardOf,
  endRunsAtCut,
  NOT_STARTED_CUT_REASON,
  noteRunEndsWithAccount,
  ownAlsoEnds,
  QUEUED_CUT_REASON,
} from "../xiongbao-account/sign-in";
import { makeWayFor, takeSoFar, workGoesOn } from "./making-way";
import { isModelFree } from "./model-free";
import { ALREADY_AT_IT, WAIT_AT_MOST_MS } from "./one-at-a-time";
import { openTracker } from "./open-tracker";
import {
  FLUSH_EVERY_EVENTS,
  FLUSH_EVERY_MS,
  RunEventWriter,
} from "./run-event-writer";
import {
  endedWaiting,
  isOwnWork,
  isRunHere,
  isTimedByItself,
  nowDoneBy,
  onlyStopped,
  ownWorkOf,
  saidNothing,
  stoppedBeforeItBegan,
  stoppingForLostAccess,
  wasStopped,
  watchForStop,
  workOf,
} from "./stopped-runs";
import { watched } from "./thread-viewers";
import {
  answeredWork,
  type CarriedOn,
  carriedOnCardRef,
  carriedOnHow,
  clearPersonChat,
  entryHungRound,
  onlyOnIdleThreadRequested,
  personChatRequested,
  personsMessageRequested,
  personsWorkNow,
  runnerCardSuppressed,
  suppressedCardRef,
  targetedCard,
} from "./unattended-card";

/**
 * Which tenant owns a thread id, as this process has learned it.
 *
 * The store behind {@link InMemoryAgentRunner} is a process singleton (`ɵGLOBAL_STORE`), so one
 * runner's threads are every tenant's threads as far as the runtime's local thread endpoints can
 * tell. Row-level security guards the database, and this guards the mirror of it in memory: a thread
 * this process has never written or hydrated for the calling tenant is not listed and not read.
 * Fail-closed — another tenant's conversation reads as one that does not exist.
 *
 * Module-level rather than per-instance because what it indexes is module-level too: two runners
 * over one store need one ownership table.
 */
const threadOwners = new Map<string, string>();
/** 本副本上每个对话最近一轮是凭哪种登录跑的（`xiongbao-account/sign-in.ts`）。还没问出来的不在里面。 */
const threadSignIns = new Map<string, SignedInWith>();
const latestRuns = new Map<string, string>();

/** 本副本上这个对话最近收下的一轮，还没写下任何东西的也算；没跑过的是空的。 */
export const latestRunOf = (threadId: string): string | undefined =>
  latestRuns.get(threadId);

/**
 * Per tenant, the one load of that tenant's stored threads into the store (G01-E P18).
 *
 * After a restart the store and the index above are empty while the rows are not, so every thread
 * read would answer as if the person had never talked to anybody. Each tenant's rows are loaded the
 * first time that tenant reaches a thread, in that tenant's own frame, and once: every later access
 * (and every concurrent first one) awaits the same promise. Module-level for the reason the index is.
 */
const tenantLoads = new Map<string, Promise<void>>();

/**
 * The conversations being read back by themselves ({@link PostgresAgentRunner.restore}), by who asks and
 * thread. Whoever opens one meanwhile, or starts a turn in it, waits for the same read.
 */
const threadLoads = new Map<string, Promise<void>>();
const threadLoadKey = (tenant: string, threadId: string) =>
  `${tenant}\u0000${threadId}`;

/**
 * The conversations their person cleared from memory (`/threads/clear`) and has not gone on with: they
 * read as empty, as cleared ones always have, rather than being brought back by the next reading.
 */
const clearedThreads = new Set<string>();

/**
 * How many of one tenant's threads a load brings back: the newest, its own ahead of `system`'s. Only a
 * head start: any other is read back when it is opened ({@link PostgresAgentRunner.restore}).
 */
const LOAD_LIMIT = 500;
/** Threads read per round trip while loading, so one tenant's history is never one huge result. */
const LOAD_CHUNK = 50;

function ownedBy(threadId: string, tenant: string): boolean {
  const owner = threadOwners.get(threadId);
  return owner === tenant || owner === SYSTEM_TENANT;
}

/**
 * The runtime's own owner of a thread the index above has already let this caller reach.
 *
 * Since runtime 1.85 the in-memory runner scopes every thread to the identity whose run created it
 * (`identifyUser`'s id, or the server owner for a run started server-side) and answers nothing to
 * any other scope. The tenant index is this deployment's rule and it is wider on purpose: a person
 * reads their own threads whoever started the run (a routine, a wake-up, a hop), and `system`'s
 * threads too. So once the index has said yes, the parent is asked as the thread's own owner, and
 * its scope never narrows or widens what the index decided.
 */
function storeScope(threadId: string): LocalThreadEndpointScope {
  return { ownerId: ɵGLOBAL_STORE.ownerOf(threadId) ?? ɵSERVER_THREAD_OWNER };
}

/**
 * A run on a thread the runtime already holds goes in as that thread's own owner (see
 * {@link storeScope}); a new one is owned by the person it runs for, so the runtime's own scope
 * and the tenant index agree on it. `claim` has already decided whether the caller may run here.
 */
function asStoreOwner<T extends { threadId: string; ownerId?: string }>(
  request: T,
  tenant: string,
): T {
  const owner =
    ɵGLOBAL_STORE.ownerOf(request.threadId) ??
    request.ownerId ??
    (isPersonTenant(tenant) ? tenant : undefined);
  return owner === undefined ? request : { ...request, ownerId: owner };
}

/**
 * Why a run on somebody else's thread id did not happen.
 *
 * The same words whether the id is another tenant's or `system`'s, and no owner named: the refusal
 * says this caller may not continue that id, never whose it is.
 */
export class ThreadUnavailableError extends Error {
  override readonly name = "ThreadUnavailableError";
  constructor(message = "This conversation is not available.") {
    super(message);
  }
}

/**
 * Why a conversation was not opened, or a turn in it not started: its history could not be read from the
 * database just now. Nothing was done or written; the same can be asked again.
 */
class ThreadUnreadError extends Error {
  override readonly name = "ThreadUnreadError";
  constructor() {
    super(HISTORY_UNREAD);
  }
}

/**
 * Why a turn that may only start on an idle thread (`onlyOnIdleThread`) did not: a turn is running on
 * it, or has been accepted and is on its way in. Or why a person's message did not: work they asked for
 * before is still going on there ({@link PostgresAgentRunner.ownWork}). Nothing of the refused turn ran or
 * was written.
 */
export class ThreadBusyError extends Error {
  override readonly name = "ThreadBusyError";
  /** `said`: the person's message it refused, which they are told was not taken. */
  constructor(readonly said?: string) {
    super("A turn is already running in this conversation.");
  }
}

/** What a person sent is at work already ({@link PostgresAgentRunner.waitsBehind}): a page that lost its line sent it again. */
class AlreadyAtItError extends Error {}

/**
 * Per thread, the turns accepted here that have not reached the runtime's own `run` yet: they are
 * still asking the board, the month and the thread's row (`run`'s preface below), and the store does
 * not count them as running until they get there. Module-level for the reason the indexes above are.
 *
 * This is what makes "only if the thread is idle" one step: the question and the entry are taken in
 * the same synchronous moment a turn is subscribed, so a turn that asks while another is on its way in
 * sees it, and a turn on its way in cannot be overtaken by one that asked a moment before.
 */
const enteringRuns = new Map<string, Map<string, EnteringTurn>>();
/** Calls back as whoever stopped a turn did, in the async context of their stop, which may say what it is for. */
type Stopper = <T>(stop: () => T) => T;
/**
 * `stopped`: somebody stopped it before it began, so it is closed there instead ({@link stopEntering}).
 * `cut`: only the 熊宝 way in was cut, which is not for a turn of the person's own sign-in. Which one this
 * turn came through (`via`) is not known until it arrives (`run`), so it is noted, and decided there. Nor
 * is it for one that only came after the cut ({@link cutOf}): what the cut stopped is told by such a turn.
 */
type EnteringTurn = {
  tenant: string;
  /** Its thread had to be read back first: what comes after it waits for this, its end on the way in. */
  entered?: PromiseWithResolvers<void>;
  /** The store held what was said in the thread before, when this turn had had it read back. */
  hadHistory?: boolean;
  via?: SignedInWith;
  asksAnew?: boolean;
  /** Its person's own message, which what they say after it waits for ({@link PostgresAgentRunner.ownWork}). */
  message?: boolean;
  /** The turn whose work it goes on with, which stopped for its person ({@link carriedOnCardRef}). */
  carriesOn?: string;
  /** The calls its page answers with it ({@link answersIn}), for as long as it has not begun. */
  answers?: string[][];
  /** All of them were answered again while it waited, and the later answers go; or they are at work already. */
  answeredAgain?: boolean;
  stopped?: Stopper;
  cut?: Stopper;
  /** What its conversation says where its agent's answer would have been. */
  told?: string;
  /** Since when it is its person's: their account disabled at any moment after this ends it. */
  since?: number;
  /** 熊宝 was cut already when it asked as it came in, and nothing it came with was taken by that cut. */
  afterCut?: boolean;
  /** How many cuts had been heard of here as it came in; none noted for one held before that. */
  cutsHeard?: number;
};

/** The cut that found the turn on its way in, unless the turn only came after it. */
function cutOf(turn: EnteringTurn): Stopper | undefined {
  // Heard of since, it came while the question was on its way to the database.
  const after = turn.afterCut && turn.cutsHeard === cutsHeardOf(turn.tenant);
  return after ? undefined : turn.cut;
}

/** Whose stop the turn is to end with, as far as is known by now. */
function stopperOf(turn: EnteringTurn): Stopper | undefined {
  const { stopped, via } = turn;
  return (
    stopped ?? (via === undefined || via === "own" ? undefined : cutOf(turn))
  );
}

/**
 * Stopped before it began, a turn that asks anew -- a person's, or one the server held the conversation
 * for -- never begins: its agent is not asked at all. Any other is stopped the moment it has begun. It may
 * be the rest of work under way elsewhere (a queued external employee's, `agents/acp`), which only its
 * agent can call off, or a message that is already decided (`isModelFree`), which still gets there.
 */
function neverBegins(turn: EnteringTurn): boolean {
  return turn.asksAnew === true && stopperOf(turn) !== undefined;
}

/**
 * 熊宝 was cut before this turn began. What a person has just sent from the page is kept nowhere but in the
 * turn, and refusing it would lose their words. So it is closed like one they stopped themselves
 * ({@link neverRuns}): the words stay, with why nothing came of them. The page also asks by itself, with
 * what a tool of its own answered: the rest of work that may have sent a mail already, so that is not told
 * that nothing was done.
 */
function endsAtCut(
  turn: EnteringTurn,
  { threadId, messages }: AgentRunnerRunRequest["input"],
): void {
  if (turn.stopped) return;
  turn.stopped = turn.cut ?? stoppingForLostAccess;
  const last = messages.at(-1);
  const justSaid =
    last?.role === "user" &&
    !storeOf(threadId)?.messagesSnapshot?.some(({ id }) => id === last.id);
  turn.told = justSaid ? NOT_STARTED_CUT_REASON : QUEUED_CUT_REASON;
}

/**
 * What a turn hears that stands back for another: to come again later. Stopped meanwhile, it is over
 * instead, and noted as stopped: put back on its queue, or taken for one that had its say, it would be done
 * after all, or shown as done.
 */
function standBack(
  threadId: string,
  runId: string,
  turn: EnteringTurn,
  refusal = new ThreadBusyError(),
): Observable<BaseEvent> {
  if (!neverBegins(turn))
    return new Observable((subscriber) => subscriber.error(refusal));
  stopperOf(turn)?.(() => stoppedBeforeItBegan(runId));
  return from([
    { type: EventType.RUN_STARTED, threadId, runId } as BaseEvent,
    { type: EventType.RUN_FINISHED, threadId, runId } as BaseEvent,
  ]);
}

/** The messages that say a page's message is at work already, by how their ids begin: no part of the conversation. */
const AT_IT_ID = "already-at-it:";

/** What a page hears that sends again what is at work: as a turn that says so, so that nothing looks refused. */
function saysAtIt(threadId: string, runId: string): Observable<BaseEvent> {
  const messageId = `${AT_IT_ID}${runId}`;
  return from([
    { type: EventType.RUN_STARTED, threadId, runId },
    { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId,
      delta: ALREADY_AT_IT,
    },
    { type: EventType.TEXT_MESSAGE_END, messageId },
    { type: EventType.RUN_FINISHED, threadId, runId },
  ] as BaseEvent[]);
}

/** Whether two messages are the same one, or say the same. */
function sameWords(one: Message | undefined, other: Message): boolean {
  const words = ({ content }: Message) =>
    typeof content === "string" ? content.trim() : JSON.stringify(content);
  return (
    one?.role === "user" &&
    other.role === "user" &&
    (one.id === other.id || words(one) === words(other))
  );
}

/** Per thread, the turn that began with its page's answers, and the calls it answers. */
const answering = new Map<string, { runId: string; calls: string[][] }>();

/**
 * The calls a page answers with what it sends by itself. It brings the whole conversation along: what that holds
 * already, in these words, is no news. In other words it is, for what a card was given to hold its place counts
 * for nothing once its person has chosen. Nor is what only holds a place ({@link isFilledIn}), or an empty result
 * brought along; sent for its own sake, as the last of them, an empty one says that the page's step is done.
 *
 * The calls of one message of the employee's are together: a page goes on once it has answered all of them.
 */
function answersIn(threadId: string, messages: Message[]): string[][] {
  const held = new Map<string, string>();
  const askedIn = new Map<string, string>();
  const stored = ɵGLOBAL_STORE.peek(threadId)?.messagesSnapshot ?? [];
  for (const message of [...stored, ...messages])
    if (message.role === "assistant")
      for (const { id } of message.toolCalls ?? []) askedIn.set(id, message.id);
  for (const message of stored)
    if (message.role === "tool")
      held.set(message.toolCallId, textOf(message.content));
  const answered = messages.flatMap((message) => {
    if (message.role !== "tool") return [];
    const answer = textOf(message.content);
    return isFilledIn(answer) ||
      (answer === "" && message !== messages.at(-1)) ||
      held.get(message.toolCallId) === answer
      ? []
      : [message.toolCallId];
  });
  return [
    ...Map.groupBy(answered, (call) => askedIn.get(call) ?? call).values(),
  ];
}

/**
 * Whether there are any, and `others` answers them all again: a turn that answers one message more has work of its
 * own. Of each message one call is enough: a page opened later does not run again what only shows something (a table
 * drawn beside the question), so what it brings is the choice alone.
 */
const allAnsweredBy = (
  calls: string[][] | undefined,
  others: string[][] | undefined,
): boolean =>
  calls !== undefined &&
  calls.length > 0 &&
  calls.every((together) =>
    together.some((call) => others?.some((other) => other.includes(call))),
  );

/**
 * The threads whose turn was given up while it was still on its way in ({@link PostgresAgentRunner.windDown}):
 * a stop reaches only a turn the runtime has taken, so this one is refused when it gets there.
 */
const givenUp = new Set<string>();

/**
 * The runs whose last write of events is still on its way, by run id: noted when the turn's stream ends
 * and dropped once the write has landed or failed. See {@link whenRunPersisted}.
 */
const persisting = new Map<string, Promise<void>>();
/** The same writes, by thread then run: what {@link whenThreadPersisted} waits for. */
const persistingByThread = new Map<string, Map<string, Promise<void>>>();

/** How many of a conversation's latest turns {@link PostgresAgentRunner.hold} looks at for ones it missed. */
const CATCH_UP_RUNS = 50;

/** How long {@link whenRunPersisted} waits for a run's last write before it gives up. */
export const RUN_PERSIST_WAIT_MS = 5_000;

/**
 * Resolves once every event of the run `runId` is in the database: the turn's stream ends first, and
 * what the stream last carried is written a moment after (the rows settle through a compactor and a
 * macrotask), so a reader of a just-ended turn's events must wait for this or it misses the last of
 * them. Immediately when no write of that run is pending here (it has landed, or the run did not go
 * through this runner). False when `waitMs` passed first: the caller reads what is there.
 */
export async function whenRunPersisted(
  runId: string,
  waitMs = RUN_PERSIST_WAIT_MS,
): Promise<boolean> {
  const pending = persisting.get(runId);
  if (!pending) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  try {
    return await Promise.race([pending.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves once every run of `threadId` that ended here has its last write in the database (its
 * `messages_snapshot`, its liveness row `finished`), or once `waitMs` passed. A turn that waits on this
 * before it starts (a server-started turn that asks `isRunning` first, an idle-only turn's admission)
 * cannot land its snapshot before the earlier turn's, which carries no version and would overwrite it.
 * A person's message waits on it too, as it asks whether their earlier work is over
 * ({@link PostgresAgentRunner.ownWork}); not one that overtakes a turn still running, whose words are in the
 * conversation by then.
 */
async function whenThreadPersisted(
  threadId: string,
  waitMs = RUN_PERSIST_WAIT_MS,
): Promise<void> {
  const pending = persistingByThread.get(threadId);
  if (!pending?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, waitMs);
  });
  try {
    await Promise.race([Promise.all(pending.values()), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Per thread, the messages that came in with a turn the database may not know yet: from the moment its
 * request is here, through the time its agent is got ready, until its last write is in. What a turn was
 * given is on record only with its first batch (`FLUSH_EVERY_MS`). {@link PostgresAgentRunner.tookMessages}
 * says of them that they are on their way, so a page that lost its connection meanwhile does not offer to
 * send them again.
 */
const onTheirWay = new Map<
  string,
  Set<{
    tenant: string;
    ids: ReadonlySet<string>;
    runId: string;
    /** The runner has its turn, maybe over by now: nothing a stop could still keep from starting. */
    here?: boolean;
    /** Its person was told that it is stopped: it does not start, however long it takes to get here. */
    stopped?: boolean;
  }>
>();

/** Note them. The caller says when they are on record, or when the turn came to nothing. */
export function noteOnTheirWay(
  tenant: string,
  threadId: string,
  runId: string,
  ids: readonly string[],
): () => void {
  const note = { tenant, ids: new Set(ids), runId };
  const notes = onTheirWay.get(threadId) ?? new Set();
  notes.add(note);
  onTheirWay.set(threadId, notes);
  return () => {
    notes.delete(note);
    if (notes.size === 0 && onTheirWay.get(threadId) === notes)
      onTheirWay.delete(threadId);
  };
}

/** The runner has the turn `runId` of `tenant` from here on. True when it was stopped on its way. */
function cameIn(tenant: string, threadId: string, runId: string): boolean {
  let stopped = false;
  for (const note of onTheirWay.get(threadId) ?? [])
    if (note.tenant === tenant && note.runId === runId) {
      note.here = true;
      stopped ||= note.stopped === true;
    }
  return stopped;
}

function entering(threadId: string): boolean {
  return (enteringRuns.get(threadId)?.size ?? 0) > 0;
}

/** Whether a turn other than `runId` is on its way in on the thread. */
function enteringOthers(threadId: string, runId: string): boolean {
  const runs = enteringRuns.get(threadId);
  if (!runs) return false;
  for (const other of runs.keys()) if (other !== runId) return true;
  return false;
}

/**
 * A stop for the turns still on their way in, which the runtime's own stop does not see: `tenant`'s on
 * the thread, or `runId` alone; with `keepOwn` those of the person's own sign-in go on. True when there was
 * one to stop. The tenant is asked of the turn, because a new conversation has no owner in the index until
 * its row is written.
 */
function stopEntering(
  threadId: string,
  tenant: string,
  { runId, keepOwn }: { runId?: string; keepOwn?: boolean } = {},
): boolean {
  let any = false;
  for (const [id, turn] of enteringRuns.get(threadId) ?? [])
    if (turn.tenant === tenant && (runId === undefined || runId === id)) {
      turn[keepOwn ? "cut" : "stopped"] ??= AsyncLocalStorage.snapshot();
      turn.entered?.resolve();
      any ||= !keepOwn || turn.via !== "own";
    }
  return any;
}

/**
 * Stops that got here before their turn did, by the run id they name. The page sends its two requests
 * side by side, and the turn's is still being read (who asks, which employee) when the stop is through.
 * Kept for a minute, the latest thousand; oldest first.
 */
const stoppedAhead = new Map<
  string,
  { tenant: string; threadId: string; at: number }
>();
const STOPPED_AHEAD_MS = 60_000;
const STOPPED_AHEAD_MAX = 1_000;

function stopAhead(runId: string, tenant: string, threadId: string): void {
  stoppedAhead.delete(runId);
  stoppedAhead.set(runId, { tenant, threadId, at: Date.now() });
  for (const [id, { at }] of stoppedAhead) {
    if (
      stoppedAhead.size <= STOPPED_AHEAD_MAX &&
      Date.now() - at < STOPPED_AHEAD_MS
    )
      break;
    stoppedAhead.delete(id);
  }
}

/** Whether `tenant` stopped its turn `runId` before it came in. */
function wasStoppedAhead(
  runId: string,
  tenant: string,
  threadId: string,
): boolean {
  const stop = stoppedAhead.get(runId);
  return (
    stop !== undefined &&
    stop.tenant === tenant &&
    stop.threadId === threadId &&
    Date.now() - stop.at < STOPPED_AHEAD_MS
  );
}

/** The runtime store's view of a thread: whether a turn runs or stops there, and which. */
function storeOf(threadId: string) {
  return (
    ɵGLOBAL_STORE as unknown as {
      peek?: (threadId: string) =>
        | {
            isRunning?: boolean;
            stopRequested?: boolean;
            currentRunId?: string;
            messagesSnapshot?: readonly { id?: string }[];
          }
        | undefined;
    }
  ).peek?.(threadId);
}

/**
 * One thread out of the runtime's store. The store's own removal, so its byte accounting stays right.
 * Private in its typings; a runtime without it clears nothing rather than everything.
 */
function dropFromStore(threadId: string): void {
  const store = ɵGLOBAL_STORE as unknown as {
    peek(threadId: string): object | undefined;
    removeThread?: (threadId: string, entry: object) => void;
  };
  if (typeof store.removeThread !== "function") return;
  const entry = store.peek(threadId);
  if (entry) store.removeThread(threadId, entry);
}

/** Whether the turn `runId` is running on the thread here, or on its way in. */
function runIsLive(threadId: string, runId: string): boolean {
  if (enteringRuns.get(threadId)?.has(runId)) return true;
  const store = storeOf(threadId);
  return Boolean(store?.isRunning && store.currentRunId === runId);
}

/**
 * Whether the store holds what was said in the thread before now. A turn running there counts: its thread
 * was read back before it began, or there was nothing to read.
 */
function inMemory(threadId: string): boolean {
  return (
    storeRunning(threadId) ||
    (ɵGLOBAL_STORE.peek(threadId)?.historicRuns.length ?? 0) > 0
  );
}

/** Whether the runtime's store has a turn running, or stopping, on the thread right now. */
function storeRunning(threadId: string): boolean {
  const store = storeOf(threadId);
  return Boolean(store?.isRunning || store?.stopRequested);
}

/**
 * The turn that is to be overtaken on the thread, put into the conversation before the one that overtakes it.
 *
 * The runtime ends it and keeps nothing of it: what was asked, and as much of the answer as was said, would be
 * in nobody's history, the next turn's included. So it is committed here, in the same synchronous step,
 * closed the way a stopped turn is. The runtime's own commit of it never comes, for the thread is not its any
 * more by then; what it still says while it winds down is in its stored events alone.
 */
function keepOvertaken(threadId: string): void {
  const store = ɵGLOBAL_STORE.peek(threadId);
  const runId = store?.currentRunId;
  if (!store || !runId || !(store.isRunning || store.stopRequested)) return;
  const prior = new Set(store.messagesSnapshot.map(({ id }) => id));
  const events: BaseEvent[] = [...(store.currentEvents ?? [])];
  const seen = openTracker();
  for (const event of events) seen.see(event);
  // Overtaken before its agent said anything at all: what it was asked is kept all the same.
  if (!seen.started)
    events.unshift({
      type: EventType.RUN_STARTED,
      threadId,
      runId,
      input: {
        threadId,
        runId,
        messages: (store.agent?.messages ?? []).filter(
          ({ id }) => !prior.has(id),
        ),
      },
    } as unknown as BaseEvent);
  // An external employee goes on with it at its computer, and makes way only here (`makeWayFor`).
  const stillAtIt =
    isTimedByItself(runId) && store.isRunning && !store.stopRequested
      ? new Map(
          events.flatMap((event) =>
            event.type === EventType.TOOL_CALL_START
              ? [
                  [
                    String((event as { toolCallId?: unknown }).toolCallId),
                    OUTCOME_UNKNOWN,
                  ] as const,
                ]
              : [],
          ),
        )
      : undefined;
  // One that has ended, and is only being put away, stays as its agent left it.
  const last = (...types: EventType[]) =>
    events.findLastIndex(({ type }) => types.includes(type));
  if (
    last(EventType.RUN_FINISHED, EventType.RUN_ERROR) <
    last(EventType.RUN_STARTED)
  )
    events.push(
      ...seen.closing(CUT_OFF_BY_STOP, CUT_OFF_BEFORE_START, stillAtIt),
      {
        type: EventType.RUN_FINISHED,
        threadId,
        runId,
      } as BaseEvent,
    );
  const after = messagesAfter(store.messagesSnapshot, events);
  const now = new Map(after.map((message) => [message.id, message]));
  ɵGLOBAL_STORE.appendRun(threadId, store, {
    threadId,
    runId,
    agentId: store.agent?.agentId ?? "unknown",
    parentRunId: store.historicRuns.at(-1)?.runId ?? null,
    events: compactEvents(events),
    messages: [
      // Nothing of the conversation is dropped for it: an agent may restate only the part it was given.
      ...store.messagesSnapshot.map(
        (message) => now.get(message.id) ?? message,
      ),
      ...after.filter(({ id }) => !prior.has(id)),
    ],
    createdAt: Date.now(),
  });
}

/**
 * What a page sent and was refused because work its person asked for was still going on ({@link ThreadBusyError}),
 * by thread and message id. A page may go on drawing the sentence as said, and bring it along with the next one:
 * left in, the Bot would be asked for it twice, and the conversation would hold it twice.
 */
const refusedWords = new Set<string>();
/** Far more than are in use at a time. Past it the oldest goes, and a page that still draws that one brings it along. */
const REFUSED_WORDS_KEPT = 1_000;
const wordsKey = (threadId: string, messageId: string) =>
  `${threadId}\u0000${messageId}`;

function refuseWords({ threadId, input }: AgentRunnerRunRequest): void {
  const last = input.messages.at(-1);
  if (last?.role !== "user") return;
  refusedWords.add(wordsKey(threadId, last.id));
  const [oldest] = refusedWords;
  if (oldest !== undefined && refusedWords.size > REFUSED_WORDS_KEPT)
    refusedWords.delete(oldest);
}

/**
 * The request without what was refused before it. What it asks now, its last message, may be that again. And what
 * the conversation holds was said, whatever else was refused: a page that heard nothing back sends the same message
 * a second time, and that one is refused while the first is at work.
 */
function withoutRefused(request: AgentRunnerRunRequest): AgentRunnerRunRequest {
  const { threadId, agent, input } = request;
  const now = input.messages.at(-1);
  if (now) refusedWords.delete(wordsKey(threadId, now.id));
  const store = ɵGLOBAL_STORE.peek(threadId);
  const held = new Set(
    [...(store?.messagesSnapshot ?? []), ...(store?.agent?.messages ?? [])].map(
      ({ id }) => id,
    ),
  );
  const said = ({ id }: Message) =>
    !id.startsWith(AT_IT_ID) &&
    (held.has(id) || !refusedWords.has(wordsKey(threadId, id)));
  if (input.messages.every(said)) return request;
  agent.setMessages(agent.messages.filter(said));
  return {
    ...request,
    input: { ...input, messages: input.messages.filter(said) },
  };
}

/** How long a person's message waits for work of theirs that is just ending, or just being stopped. */
const OWN_WORK_GRACE_MS = 3_000;
/**
 * How recent the heartbeat of a turn on another replica must be to keep its person's next message waiting: two
 * beats. Less than {@link RUN_STALE_MS}, so that a server that died does not answer "still at work" for half a
 * minute after it is back.
 */
const OWN_WORK_FRESH_MS = FLUSH_EVERY_MS * 2;

/**
 * The turns whose conversation is held for them from before they start ({@link PostgresAgentRunner.hold}),
 * by run id. `started` once the runtime's own `run` has taken the turn; `givenUp` ends it there.
 */
const heldRuns = new Map<string, HeldTurn>();
type HeldTurn = { started: boolean; givenUp: Promise<void> };

/**
 * How long a stopped turn's conversation stays taken for it to wind down, before it is given up on. A
 * stop does not reach a tool in the middle of its work, and a command may run for ten minutes: the next
 * turn starts after it, not beside it.
 */
const WIND_DOWN_MS = COMMAND_TIMEOUT_MS.max + 60_000;

/**
 * Let a held turn be given up on: the runtime then sees its agent end, closes the turn's record like any
 * stopped one's and is free for the next, whatever a tool that ignores its stop still does.
 */
function endsWhenGivenUp(agent: AbstractAgent, givenUp: Promise<void>): void {
  const runAgent = agent.runAgent;
  agent.runAgent = (...input) => {
    agent.runAgent = runAgent;
    return Promise.race([
      runAgent.apply(agent, input),
      givenUp.then(() => ({ result: undefined, newMessages: [] })),
    ]);
  };
}

/** What the conversation says where a turn from the page was void before it began. */
const voidedWords = ({ messages }: AgentRunnerRunRequest["input"]): string =>
  continuesTurn(messages) ? VOIDED_GOING_ON : VOIDED_UNSTARTED;

/**
 * For a turn that is to end before it begins: the runtime closes it like any stopped one, with what the
 * person said kept in the thread, and its agent is never asked -- no model, no tool. `told` is said there
 * in its place.
 */
function neverRuns(
  agent: AbstractAgent,
  input: AgentRunnerRunRequest["input"],
  told?: string,
  beforeFinish?: () => Promise<void>,
): void {
  const runAgent = agent.runAgent;
  agent.runAgent = async (_, subscriber) => {
    agent.runAgent = runAgent;
    if (told) {
      const { threadId, runId } = input;
      const { messages, state } = agent;
      const messageId = `not-started-${runId}`;
      for (const event of [
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: told },
        { type: EventType.TEXT_MESSAGE_END, messageId },
      ] as BaseEvent[])
        subscriber?.onEvent?.({ event, messages, state, agent, input });
      agent.setMessages([
        ...messages,
        { id: messageId, role: "assistant", content: told },
      ]);
    }
    await beforeFinish?.();
    return { result: undefined, newMessages: [] };
  };
}

/**
 * A trusted continuation's run header whose terminal is not written yet (G01-E P20).
 *
 * The local continuation reserves its `thread_runs` row (`ap-local-…`, no events) before it enters
 * the runtime, and its events and count land together with its terminal. Until then the header is a
 * continuation still running — one running in this process enters the store itself, live, as it
 * finishes, so loading the empty header too would show it twice — or one whose outcome was never
 * recorded, which has nothing to replay. Ordinary runs cannot carry that prefix (`run` refuses it).
 */
function continuationInFlight(run: {
  id: string;
  eventCount: number;
}): boolean {
  return run.id.startsWith("ap-local-") && run.eventCount === 0;
}

/**
 * Whether the turn failed, as the stream itself said it did.
 *
 * `RUN_ERROR` is written by a run that could not carry on — the stall watchdog, an unreachable
 * coworker, a model that refused — and the stream then closes normally, so the observable reports a
 * completion. A branch that only asks which way the stream ended calls every one of those a success.
 *
 * One error is not a failure: the one that comes AFTER an accepted `deliver_task` and with nothing more
 * said or called after it (`tasks/delivery-stream.ts`). The delivery had landed; what failed was the
 * wrap-up that follows it (stopped, or the one model call a reminder asked for). Every other
 * `RUN_ERROR` — before the delivery, after a bounced one, with no delivery, or followed by more work —
 * still fails the turn. The error itself stays in the stream and the thread's history.
 */
const carriedFailure = turnFailedByStream;

/**
 * The lane an unattended turn's RUNNER-filed card belongs on, for an entry that owns no card of its own.
 *
 * A follow-up a Bot scheduled for itself (`agents/wake-up.ts`) opens no card first, so this runner files
 * and charges its one card exactly as it does for any entry that is not `suppressRunnerCard`ed — but
 * nobody typed the turn, and filing it as `chat` put it under 对话触发 and outside the board's 无人值守
 * filter (story C2). This says which lane and trigger to write instead; the card's lifecycle, its charge
 * and its run ref stay the runner's. Proactive research is not here because it files its own card.
 *
 * Async local storage for the reason `threads/unattended-card.ts` gives: only server code that imports
 * it can set it, so nothing a browser sends can move a person's conversation off the 对话触发 lane, and
 * every turn accepted outside the frame — every person's own turn — files `chat` with no trigger.
 */
export type RunnerCardLane = {
  source: "routine";
  triggerSource: "wake_up" | "project_wiki";
};

const runnerLane = new AsyncLocalStorage<RunnerCardLane>();

/**
 * Run `body`, and let the turns it starts file their runner card on `lane` rather than `chat`. Like
 * `suppressRunnerCard`, wrap the region that subscribes to the run: the card is opened at subscribe time.
 */
export function fileRunnerCardAs<T>(lane: RunnerCardLane, body: () => T): T {
  return runnerLane.run(lane, () => clearPersonChat(body));
}

/** The lane a turn started here would file its runner card on; undefined is a person's `chat`. */
export function runnerCardLaneNow(): RunnerCardLane | undefined {
  return runnerLane.getStore();
}

const adoptedCard = new AsyncLocalStorage<string>();

/**
 * Run `body`, and let the turn it starts finish the card already on the board under `runRef` instead
 * of filing one of its own: an external employee's turn that waited in the queue (agents/acp/agent.ts)
 * is the same piece of work as the run that queued it, which left its card open (`acp.queued`). No
 * second card, no second charge. Read at `run()`, like `fileRunnerCardAs`.
 */
export function adoptRunnerCard<T>(runRef: string, body: () => T): T {
  return adoptedCard.run(runRef, () => clearPersonChat(body));
}

/**
 * Events of an external employee's run that are kept out of the thread's stored history:
 * `acp.waiting` says every few seconds that a run is still open, which means nothing once it is over,
 * and a turn waiting days for a permission answer would otherwise store one row per beat.
 */
function transient(event: BaseEvent): boolean {
  return (
    event.type === EventType.CUSTOM &&
    (event as { name?: unknown }).name === "acp.waiting"
  );
}

/** A run that answered "queued": its card stays open for the run that does the work. */
function leftQueued(events: readonly BaseEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === EventType.CUSTOM &&
      (event as { name?: unknown }).name === "acp.queued",
  );
}

/**
 * A turn that ended on its own, as whoever watches turns end is told (期 2: automatic memory,
 * the retrospective after a long piece of work).
 */
export type FinishedTurn = {
  /** Whose thread this is: the person the turn ran for. */
  tenant: string;
  threadId: string;
  runId: string;
  agentId: string;
  /** What the turn was handed: the thread's messages going in, the person's latest among them. */
  messages: readonly Message[];
  /** The turn's own stream, in order: its tool calls and their answers, its text. */
  events: readonly BaseEvent[];
  /** The stream said it failed (`RUN_ERROR`), though it closed normally. */
  failed: boolean;
  /**
   * `chat` is a person's own turn, which opened its own card. `task` is a round of a card somebody
   * else opened or followed (a board task, a routine, a follow-up the employee scheduled).
   */
  kind: "chat" | "task";
};

/**
 * Told of a turn once it has ended, in the person's frame, after the stream has been handed on. Never
 * waited for and never allowed to fail the turn: whatever it throws is dropped here (it logs its own).
 */
export type TurnObserver = (turn: FinishedTurn) => void | Promise<void>;

/**
 * 跨副本运行态与停止协调钩子（路线图 T-15）：
 * - `publishRemoteStop`：本副本未持有目标线程的活跃轮次、但 `thread_run_liveness` 显示同租户其他副本正在执行时，
 *   通过 PostgreSQL `NOTIFY xiongbao_run_stop` 广播停止请求；
 * - `staleMs`：判定 `thread_run_liveness.heartbeat_at` 仍活跃的时间窗（默认 `RUN_STALE_MS`）。
 * - `windDownMs`：叫停了的一轮最多再占着对话多久（默认 `WIND_DOWN_MS`）。
 */
export type ReplicaRunCoordination = {
  publishRemoteStop?: (target: RunStopSignal) => Promise<boolean>;
  staleMs?: number;
  windDownMs?: number;
};

/**
 * Local-mode thread persistence (`INTELLIGENCE_MODE=local`).
 *
 * The in-memory runner keeps live run semantics (SSE mode, local thread
 * endpoints); this subclass writes every finalized run through to PostgreSQL
 * and replays a tenant's stored threads back into the shared store the first
 * time that tenant reaches one (see {@link PostgresAgentRunner.hydrate}), so a
 * restart loses nothing. `ɵGLOBAL_STORE` is the same bounded store the parent
 * commits finalized runs to, and `appendRun` is how a finished run enters it.
 */
export class PostgresAgentRunner extends InMemoryAgentRunner {
  /** The followed cards a turn may hang on (`tasks/delivery.ts`); asked only when there is a board. */
  private readonly delivery: Delivery;
  /** Who is told, one by one, when a turn ends on its own. See {@link TurnObserver}. */
  private readonly turnObservers: TurnObserver[] = [];
  private remoteStopPublisher?: ReplicaRunCoordination["publishRemoteStop"];
  private readonly livenessStaleMs: number;
  private readonly windDownMs: number;

  constructor(
    private readonly database: Database,
    private readonly board?: TaskProjector,
    /** The tenant's monthly ceiling, checked before a turn starts (ticket 022). */
    private readonly quota?: QuotaService,
    /**
     * Which machine this coworker's work will be carried out on, for the board's filter (ticket 017).
     *
     * Asked, never insisted on: a turn that cannot name a machine still runs — in cloud mode there is
     * none — so the answer here is a label for the card rather than a gate. The gate is the dispatch.
     */
    private readonly deviceOf?: (
      agentId: string,
      taskRef?: string,
      threadId?: string,
    ) => Promise<string | null>,
    coordination?: ReplicaRunCoordination,
    /**
     * 开卡之前问一次这一轮能不能开始（F03）：给出一个错误就拒绝这一轮，什么都不写，不记任务、不扣本月任务额度，
     * 这个错误就是流的失败。生产里是 `models/run-credential.ts` 的 `modelNotConnected`：内置员工没有模型可调。
     * 在调用方的租户帧里问；`run` 说是谁的哪个对话，因为对话里选的模型可能自带密钥。
     */
    private readonly preflight?: (
      agentId: string,
      run: { ownerUserId: string; threadId: string },
    ) => Promise<Error | null>,
  ) {
    super({ onConcurrentRun: "supersede" });
    this.delivery = createDelivery(database);
    this.remoteStopPublisher = coordination?.publishRemoteStop;
    this.livenessStaleMs = coordination?.staleMs ?? RUN_STALE_MS;
    this.windDownMs = coordination?.windDownMs ?? WIND_DOWN_MS;
  }

  /** 注册或更新跨副本停止广播器（启动顺序允许在 `replicaCoordinator` 初始化后挂载）。 */
  setRemoteStopPublisher(
    publisher: ReplicaRunCoordination["publishRemoteStop"],
  ): void {
    this.remoteStopPublisher = publisher;
  }

  /**
   * 查询 PostgreSQL `thread_run_liveness` 判断该线程是否在同租户的另一副本上活跃运行。
   * 必须在调用方租户帧内执行，依托 PostgreSQL RLS 保证绝不跨租户泄露运行态。
   *
   * 本进程已经结束、最后一笔写入还在路上的轮次，先等那笔写入落库（{@link whenThreadPersisted}，有上限）
   * 再查：它的存活行要等那笔写入才改成 finished，在那之前仍是新鲜的 running，一轮刚结束的线程会被
   * 当成另一副本在跑（外部员工排队的轮次在电脑回来时因此被退回队列，白等一次心跳）。是等，不是把它
   * 排除掉：那笔写入里还有线程的 `messages_snapshot`，放下一轮先跑，它的快照可能先落库，再被这一轮
   * 晚到的旧快照盖掉。等不到（超时）就照原样查，存活行仍是 running 就答在跑。
   */
  private async isRemotelyRunning(
    threadId: string,
    excludeRunId?: string,
    onlyRunId?: string,
  ): Promise<boolean> {
    const [row] = await this.liveRuns(
      threadId,
      this.livenessStaleMs,
      excludeRunId,
      onlyRunId,
    );
    return row !== undefined;
  }

  /** {@link isRemotelyRunning} 查的那些轮次；`staleMs`：心跳多久以前的就不算活着。 */
  private async liveRuns(
    threadId: string,
    staleMs: number,
    excludeRunId?: string,
    onlyRunId?: string,
  ): Promise<{ runId: string }[]> {
    if (!isTenantFramed()) return [];
    await whenThreadPersisted(threadId);
    const staleSecs = Math.max(1, staleMs / 1000);
    return this.database
      .select({ runId: threadRunLiveness.runId })
      .from(threadRunLiveness)
      .innerJoin(threadRuns, eq(threadRuns.id, threadRunLiveness.runId))
      .where(
        and(
          eq(threadRuns.threadId, threadId),
          eq(threadRunLiveness.status, "running"),
          gt(
            threadRunLiveness.heartbeatAt,
            sql`now() - make_interval(secs => ${staleSecs})`,
          ),
          ...(excludeRunId ? [ne(threadRunLiveness.runId, excludeRunId)] : []),
          ...(onlyRunId ? [eq(threadRunLiveness.runId, onlyRunId)] : []),
        ),
      );
  }

  /**
   * Whether work its person asked for is going on in the conversation, besides the turn `exceptRunId`: still
   * `working`, or `ending` -- it has had its say and is only being put away. What they say next waits for it,
   * and is never the end of it; to have it stop they press stop. A turn that came up by itself (a routine, a
   * goal) is none of theirs, and neither is one that waits for them at the computer (`ownWorkOf`).
   *
   * A message on its way in counts, if it came before the one that asks. Whose work another replica does is
   * not known here, and it cannot be overtaken from here either, so any turn alive there counts -- but an
   * external employee's, whose computer keeps its own queue.
   */
  async ownWork(
    threadId: string,
    exceptRunId?: string,
  ): Promise<"working" | "ending" | undefined> {
    for (const [runId, turn] of enteringRuns.get(threadId) ?? []) {
      if (runId === exceptRunId) break;
      if (turn.message && !stopperOf(turn)) return "working";
    }
    const runId = storeOf(threadId)?.currentRunId;
    const here = runId ? ownWorkOf(runId) : undefined;
    if (here) return here;
    const live = await this.liveRuns(
      threadId,
      Math.min(OWN_WORK_FRESH_MS, this.livenessStaleMs),
      exceptRunId,
    );
    const elsewhere = live.some(
      ({ runId }) =>
        !isRunHere(runId) && !heldRuns.has(runId) && !persisting.has(runId),
    );
    if (!elsewhere) return undefined;
    const [external] = await this.database
      .select({ turnId: acpTurns.turnId })
      .from(acpTurns)
      .where(eq(acpTurns.threadId, threadId))
      .limit(1);
    return external ? undefined : "working";
  }

  /**
   * The same for what they say, which also waits for what they said before it and is still waiting itself
   * (`delivery/line.ts`): `runId` is the turn of one that stands in that line, or of none. The line is asked
   * first, because what leaves it is running by then.
   */
  async waitsBehind(
    threadId: string,
    runId: string,
  ): Promise<"working" | "ending" | undefined> {
    return (await saidBefore(this.database, threadId, runId))
      ? "working"
      : this.ownWork(threadId, runId);
  }

  /**
   * Stops the work on the message `runId`, whichever turn does it by now: what follows its person's approval is
   * a turn of its own (`nowDoneBy`).
   */
  stopWorkOn(threadId: string, runId: string): Promise<boolean | undefined> {
    const [onItsWay] = [...(enteringRuns.get(threadId) ?? [])].find(
      ([, turn]) => turn.carriesOn === runId,
    ) ?? [nowDoneBy(runId)];
    return this.stop({ threadId, runId: onItsWay });
  }

  /** The message whose work is going on here ({@link ownWork}). */
  atWorkOn(threadId: string): Message | undefined {
    const store = ɵGLOBAL_STORE.peek(threadId);
    return store?.currentRunId && ownWorkOf(store.currentRunId)
      ? store.agent?.messages.findLast(({ role }) => role === "user")
      : undefined;
  }

  /** The turn it began with ({@link atWorkOn}): what goes on after an approval has a name of its own. */
  workAt(threadId: string): string | undefined {
    const runId = ɵGLOBAL_STORE.peek(threadId)?.currentRunId;
    return runId && ownWorkOf(runId) ? workOf(runId) : undefined;
  }

  /**
   * A person's message as it comes in: let go on once no work of theirs is before it ({@link waitsBehind}), and
   * refused ({@link ThreadBusyError}) when some still is after a moment -- enough for work that is just ending,
   * and for a stop sent side by side with the message. Refused rather than kept waiting here: until its turn
   * begins nothing of a message is written anywhere, so one that waited would be gone with the page or the
   * process that held it. A page puts a refused one back where it was typed; a chat app's has a queue.
   *
   * One that is at work already, sent again by a page that lost its line, is not taken a second time
   * ({@link AlreadyAtItError}).
   *
   * What a page sends by itself (`byPage`: the result of a tool it ran, or what its person chose on a card) is
   * nobody's to type again, and it waits here whether the page stays or not (`kept` in `run`). Answered again
   * meanwhile by a page that was opened anew, only the later answer goes; once it is at work, no other does. An
   * answer to another card is neither's, and goes in its turn. It is part of what they asked for already, so it
   * does not wait for what stands in line, which waits for that.
   */
  private async afterOwnWork(
    threadId: string,
    runId: string,
    message: Message | undefined,
    /** Sent in a page, which shows one answer to one message. */
    personChat: boolean,
    /** Its caller is gone, or it was stopped itself; or another turn brings what it answers ({@link EnteringTurn}). */
    asked: {
      gone: () => boolean;
      stopped: () => boolean;
      /** Stopped by nobody: its person's 熊宝 account was cut, which did not end the work it waits for. */
      cut: () => boolean;
      answered: () => boolean;
    },
  ): Promise<void> {
    const since = Date.now();
    const byPage = message?.role !== "user";
    for (;;) {
      const going = await (byPage
        ? this.ownWork(threadId, runId)
        : this.waitsBehind(threadId, runId));
      if (asked.answered()) throw new AlreadyAtItError();
      if (!going || asked.gone()) return;
      const waited = Date.now() - since;
      // Stopped by its own name, it is over; the work before it is not what was stopped.
      if (asked.stopped() && !(personChat && asked.cut()))
        throw new ThreadBusyError();
      // Cut, it never begins either, and says why (`endsAtCut`). An answer on a card has nobody left to hear
      // that, for the cut signs its page out: it goes on waiting, and its conversation says so once it is free.
      if (!byPage && asked.stopped()) return;
      if (!byPage && personChat && sameWords(this.atWorkOn(threadId), message))
        throw new AlreadyAtItError();
      if (waited >= (byPage ? WAIT_AT_MOST_MS : OWN_WORK_GRACE_MS)) {
        if (going === "ending") return;
        throw new ThreadBusyError(textOf(message?.content));
      }
      await Bun.sleep(waited < OWN_WORK_GRACE_MS ? 100 : 1_000);
    }
  }

  /**
   * Hear of every turn this runner runs once it ends on its own (not one a person stopped, not one
   * that threw). The one place every kind of turn passes -- a person's chat, a board card's round, a
   * routine's -- and the point where its events and the thread are complete.
   */
  observeTurns(observer: TurnObserver): void {
    this.turnObservers.push(observer);
  }

  private turnEnded(turn: FinishedTurn): void {
    if (this.turnObservers.length === 0) return;
    const person = isPersonTenant(turn.tenant);
    // One line, no content: a turn that ended and reached this point. Without a `retrospect-start` after
    // it, the observer was not raised (`person: false`) or threw before it logged.
    console.error(
      JSON.stringify({
        type: "turn-ended",
        kind: turn.kind,
        runId: turn.runId,
        failed: turn.failed,
        person,
        timestamp: new Date().toISOString(),
      }),
    );
    // Only a person's own thread: nothing is learned about, or for, the deployment's own tenants.
    if (!person) return;
    // A project wiki round reads a project's code for its handbook: nothing in it is about the person.
    if (isProjectWikiThread(turn.threadId)) return;
    // 手机派来的一轮同样：要求里可能夹着别人的聊天内容，不从里面学东西。
    if (isPhoneTaskThread(turn.threadId)) return;
    for (const observer of this.turnObservers) {
      try {
        void Promise.resolve(
          runAsTenant(turn.tenant, () => observer(turn)),
        ).catch((error) => {
          // Still dropped, as before, but not silently: the kind of failure, never its message.
          try {
            const code = (error as { code?: unknown } | null)?.code;
            const kind =
              typeof code === "string"
                ? code
                : error instanceof Error
                  ? error.name
                  : typeof error;
            console.error(
              JSON.stringify({
                type: "retro-observer-error",
                runId: turn.runId,
                error: kind.slice(0, 60),
                timestamp: new Date().toISOString(),
              }),
            );
          } catch {
            // A line that cannot be written changes nothing.
          }
        });
      } catch {
        // An observer that cannot be raised is not a reason to fail the turn.
      }
    }
  }

  /** Trusted AP entry only: reserve/start CAS happens before the runtime; a
   * complete stream is not success until the terminal transaction is acknowledged.
   * The ordinary SSE path below is intentionally unchanged apart from its reserved ID guard. */
  async runContinuation(
    ticket: LocalRunTicket,
    request: AgentRunnerRunRequest,
    signal?: AbortSignal,
  ): Promise<LocalReceipt> {
    // The AP factory supplies the existing trusted lifecycle guard's signal;
    // neither a request flag nor an omitted signal authorizes this entry.
    if (!signal) throw new Error("local_target_guard_signal_required");
    let cancelled = false;
    const checkCancellation = () => {
      if (cancelled || signal.aborted)
        throw new Error("local_target_cancelled");
    };
    checkCancellation();
    const tenant = currentTenant();
    const agent = request.agent;
    const verifyAgentInput = () => {
      if (
        request.agent !== agent ||
        agent.threadId !== request.threadId ||
        localDigest(agent.messages) !== localDigest(request.input.messages) ||
        localDigest(agent.state) !== localDigest(request.input.state)
      )
        throw new Error("local_target_agent_input_mismatch");
    };
    verifyAgentInput();
    /*
     * The tenant's stored threads go into the store before this run is appended after them (G01-E
     * P20), as `run` does. The load is once per tenant and never appends to a thread already holding
     * runs, so a continuation that reached a cold thread first would be all that thread ever showed.
     * It yields, so it is here, ahead of admission and of the await-free window below, and the
     * trusted signal is checked again after it. A failed load is logged and retried on the next
     * access; it does not refuse the continuation, whose messages are written from its input.
     */
    await this.hydrate(request.threadId).catch(() => undefined);
    checkCancellation();
    // Capacity may yield; recheck the trusted signal before the admission CAS.
    if (this.quota) await this.quota.assertCapacity(tenant, "tasksPerMonth");
    checkCancellation();
    const admitted = await takeLocalRunTicket(ticket, request, tenant);
    checkCancellation();
    verifyAgentInput();
    if (tenant !== admitted.plan.tenantId)
      throw new Error("local_target_tenant_mismatch");
    const events: BaseEvent[] = [];
    const prior = new Set(request.input.messages.map((message) => message.id));
    let failed = false;
    let captureFailed = false;
    let runtimeEntered = false;
    let subscription: Subscription | undefined;
    let rejectStream: ((error: Error) => void) | undefined;
    let stopPromise: Promise<boolean | undefined> | undefined;
    const cancel = () => {
      if (cancelled) return;
      // Set first: abortRun/stop can synchronously re-enter through the stream.
      cancelled = true;
      if (runtimeEntered) {
        try {
          agent.abortRun();
        } catch {
          /* Still stop this exact run below. */
        }
        try {
          stopPromise = this.stop({
            threadId: admitted.plan.threadId,
            runId: admitted.plan.runId,
          }).catch(() => undefined);
        } catch {
          stopPromise = Promise.resolve(undefined);
        }
        try {
          subscription?.unsubscribe();
        } catch {
          // Teardown is not authoritative completion. Always settle cancelled
          // below, without exposing SDK/driver error details.
        }
      }
      rejectStream?.(new Error("local_target_cancelled"));
    };
    signal.addEventListener("abort", cancel);
    try {
      checkCancellation();
      // FINAL full input check after the helper's async return. Promise's
      // executor and continuationStream execute synchronously below: NO await
      // separates this digest (including tools/context/forwarded/persisted
      // input messages) from the runtime entry.
      localRunPlan(admitted.plan, request);
      try {
        await new Promise<void>((resolve, reject) => {
          rejectStream = reject;
          checkCancellation();
          runtimeEntered = true;
          const stream = this.continuationStream(request);
          if (cancelled || signal.aborted) {
            cancel();
            reject(new Error("local_target_cancelled"));
            return;
          }
          subscription = stream.subscribe({
            next: (event) => {
              try {
                events.push(structuredClone(event));
              } catch {
                captureFailed = true;
              }
            },
            error: reject,
            complete: resolve,
          });
          // Covers a synchronous abort during subscribe before assignment.
          if (cancelled) subscription.unsubscribe();
        });
      } catch {
        // A cancelled/partial stream has no authoritative complete journal.
        // Leave its durable admission unresolved; never save a success receipt.
        checkCancellation();
        failed = true;
        events.push({
          type: EventType.RUN_ERROR,
          message: "Local continuation stream failed.",
          code: runErrorCode("AP_LOCAL_STREAM_ERROR"),
        });
      }
      checkCancellation();
      if (captureFailed) throw new Error("local_target_event_capture_unknown");
      const last = events.at(-1);
      if (
        !last ||
        (last.type !== EventType.RUN_FINISHED &&
          last.type !== EventType.RUN_ERROR)
      ) {
        failed = true;
        events.push({
          type: EventType.RUN_ERROR,
          message: "Local continuation has no terminal event.",
          code: runErrorCode("AP_LOCAL_TERMINAL_MISSING"),
        });
      }
      const messages = structuredClone(agent.messages);
      const replyText = messages
        .filter(
          (message) => !prior.has(message.id) && message.role === "assistant",
        )
        .flatMap((message) =>
          typeof message.content === "string" && message.content
            ? [message.content]
            : [],
        )
        .join("\n\n");
      failed ||=
        carriedFailure(events) ||
        agent.pendingInterrupts.length > 0 ||
        !replyText.trim();
      const receipt = await admitted.persist({
        events,
        messages,
        replyText,
        failed,
      });
      checkCancellation();
      threadOwners.set(request.threadId, tenant);
      /*
       * A turn carried on after an approval ends here, not in `stream`, so the observers are told here too:
       * the retrospective counts its steps with the ones before the approval's. Only one that ended well, and
       * as a `task` round: it is the rest of a turn somebody already asked, not a person's own new one.
       */
      if (!failed)
        this.turnEnded({
          tenant,
          threadId: request.threadId,
          runId: request.input.runId,
          agentId: request.agent.agentId ?? "unknown",
          messages,
          events,
          failed,
          kind: "task",
        });
      return receipt;
    } finally {
      signal.removeEventListener("abort", cancel);
      rejectStream = undefined;
      try {
        subscription?.unsubscribe();
      } catch {
        // Cleanup errors cannot replace the safe cancellation/unknown outcome.
      } finally {
        await stopPromise;
      }
    }
  }

  /** Narrow CPU seam; production always invokes the real local SDK here. */
  protected continuationStream(
    request: AgentRunnerRunRequest,
  ): Observable<BaseEvent> {
    return makeWayFor(() => this.take(asStoreOwner(request, currentTenant())));
  }

  /** The runtime's own `run`. It ends whatever runs on the thread, which is kept first ({@link keepOvertaken}). */
  private take(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    keepOvertaken(request.threadId);
    return super.run(request);
  }

  /**
   * The card of the work that asked `calls`, which a page's answer carries on: the one that turn opened or was a
   * round of. Where the asking turn is not at hand (before a restart), the card the answer would hang on.
   */
  private async askedFor(
    tenant: string,
    threadId: string,
    agentId: string,
    calls: string[],
  ): Promise<string | undefined> {
    const askedBy = ɵGLOBAL_STORE
      .peek(threadId)
      ?.historicRuns.findLast(({ events }) =>
        events.some(
          (event) =>
            event.type === EventType.TOOL_CALL_START &&
            calls.includes(String(event.toolCallId)),
        ),
      )?.runId;
    if (!askedBy)
      return (await this.delivery.openTrackedCard(tenant, threadId, agentId))
        ?.id;
    const [card] = await runAsTenant(tenant, () =>
      this.database
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.tenantId, tenant),
            eq(tasks.executorAgentId, agentId),
            // Called off before they answered, it is the answer that came last.
            ne(tasks.status, "cancelled"),
            or(
              eq(tasks.runRef, askedBy),
              and(
                eq(tasks.threadRef, threadId),
                sql`exists (select 1 from ${taskEvents} where ${taskEvents.tenantId} = ${tenant} and ${taskEvents.taskId} = ${tasks.id} and ${taskEvents.detail}->>'runId' = ${askedBy})`,
              ),
            ),
          ),
        )
        .limit(1),
    );
    return card?.id;
  }

  /** Whether its person has called the card off since, or given it to another employee. */
  private async calledOff(
    tenant: string,
    cardId: string,
    agentId: string,
  ): Promise<boolean> {
    const [card] = await runAsTenant(tenant, () =>
      this.database
        .select({ status: tasks.status, agentId: tasks.executorAgentId })
        .from(tasks)
        .where(and(eq(tasks.tenantId, tenant), eq(tasks.id, cardId)))
        .limit(1),
    );
    return card?.status === "cancelled" || card?.agentId !== agentId;
  }

  /** Whether a card is filed under `runRef` for `tenant`; a failed read answers yes (no extra charge). */
  private async cardFiled(tenant: string, runRef: string): Promise<boolean> {
    try {
      const [row] = await runAsTenant(tenant, () =>
        this.database
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenant), eq(tasks.runRef, runRef)))
          .limit(1),
      );
      return row !== undefined;
    } catch (error) {
      console.error("task card lookup failed", error);
      return true;
    }
  }

  override run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    if (request.input.runId.startsWith("ap-local-"))
      return new Observable((subscriber) =>
        subscriber.error(new Error("local_target_trusted_entry_required")),
      );
    if (personChatRequested()) request = withoutRefused(request);
    const tenant = currentTenant();
    const quota = this.quota;
    /*
     * Asked once, here, and passed down as a value — see `threads/unattended-card.ts`. An entry that
     * opened its own card has already met the ceiling (`routines/runner.ts` asks before it fires), so
     * this turn neither re-asks it nor files a second row.
     */
    const cardIsTaken = runnerCardSuppressed();
    // The key of that card, when the entry filed it under something other than the run id.
    const entryCardRef = suppressedCardRef();
    // The work it goes on with when neither says so: a person's answer to a question started it.
    const answers = answeredWork(request.input.runId);
    // Whether that entry hung the turn on a followed card first (a group turn), read here for the same reason.
    const hungByEntry = cardIsTaken && entryHungRound();
    // The followed card a person's decision started this turn for (a 退回), read here for the same reason.
    const forCard = targetedCard();
    // Read in the same breath and for the same reason: unset for every turn a person sends.
    const lane = runnerLane.getStore();
    /*
     * A person whose 熊宝 sign-in alone is cut keeps what they do through their own sign-in. Any other turn
     * accepted while it was good (false here) ends with it, whether it has started or not. One that arrives
     * after the cut from elsewhere (a chat app) is not the cut's to stop. Undefined is no such link.
     *
     * Asked before the sign-in is read: the cut takes the sessions and marks the queued work in one
     * commit, so a turn that finds it cut here also finds what the cut made of its sign-in.
     */
    // From when its request came in, or its work was taken up: a cut since then ends it, over again or not.
    const since = workSince();
    const cutOnArrival = accountCut(this.database, tenant).catch(() => false);
    const signIn = cutOnArrival
      .then(() => currentSignIn(tenant))
      .catch(() => "unknown" as const);
    const signInLost = cutOnArrival
      .then((cut) => cut === true && signInGone(tenant))
      .catch(() => true);
    // Queued before a cut: it never starts another turn, whatever became of the link since.
    const stopped = cutOnArrival
      .then(() => stoppedInQueue(tenant))
      .catch(() => false);
    // Whether the turn arrived as a person's own chat request, read here for the same reason (期 2).
    const personChat = personChatRequested();
    // Work they asked for, by whichever way it came: what they say later does not cut it short.
    const personsWork = personChat || personsWorkNow();
    // A server-started turn (a nudge, a hand-over, a 退回) that stands back rather than supersede.
    const idleOnly =
      onlyOnIdleThreadRequested() || heldRuns.has(request.input.runId);
    // What they say, from a page or from elsewhere: it waits for their own work, and for nothing else.
    const message =
      !idleOnly &&
      !isModelFree(request.agent) &&
      (personChat || personsMessageRequested(request.input.runId));
    // A queued external employee's card, or else the card of the turn this one carries on.
    const carriedOn = carriedOnCardRef(request.input.runId);
    const adopted = adoptedCard.getStore() ?? carriedOn;
    const carriedHow =
      adoptedCard.getStore() === undefined && carriedOn
        ? carriedOnHow()
        : undefined;
    // And every turn that carries another on leaves a group's card that says its work is void.
    const voidStays = adoptedCard.getStore() === undefined && !!carriedOn;
    /*
     * A thread id another tenant holds here is refused before anything else is asked: the parent's
     * `run` would supersede that tenant's live turn, append this run to their history, and the
     * write-through would then index the thread as this caller's.
     */
    const owner = threadOwners.get(request.threadId);
    if (owner !== undefined && owner !== tenant)
      return new Observable((subscriber) =>
        subscriber.error(new ThreadUnavailableError()),
      );
    const agentId = request.agent.agentId ?? "unknown";
    /*
     * Two questions before the model is called, each deferred rather than awaited because a runner
     * answers with a stream, and a refusal has to arrive as that stream failing — which is how the
     * browser already shows a run that could not start.
     *
     * Before either, whether this turn is a round of work already on the board (一件活一张卡, spec
     * 2026-11-15-delivery-loop §2): a thread whose coworker holds an open followed card hangs every
     * turn on that card. Such a turn is a taken card exactly as a `suppressRunnerCard` entry's is —
     * the card exists and was charged once when it was opened — so it neither asks the month nor files
     * a second row. An entry that already owns its card is not asked: its card is its own.
     *
     * The month comes first. A turn that runs and is then refused leaves a person charged for work
     * they got and a task card that never appeared; the ceiling on tasks per month only means
     * something if the fifty-first conversation does not happen at all. Then the thread: see `claim`.
     */
    return new Observable<BaseEvent>((subscriber) => {
      /*
       * The admission, in one synchronous step (see `enteringRuns`): a turn that may only start on an
       * idle thread is refused while one runs there or is on its way in, and every turn is on its way
       * in from here until the runtime's own `run` takes it (or it fails first).
       */
      const threadId = request.threadId;
      const runId = request.input.runId;
      const stoppedOnItsWay = cameIn(tenant, threadId, runId);
      const waiting = enteringRuns.get(threadId)?.get(runId);
      // The same request once more, as a line that dropped has it sent again: the first is done without its page.
      if (
        message &&
        personChat &&
        runIsLive(threadId, runId) &&
        !(waiting && neverBegins(waiting))
      )
        return saysAtIt(threadId, runId).subscribe(subscriber);
      // A held turn is on the list already, and may have been stopped since.
      const arriving: EnteringTurn = waiting ?? {
        tenant,
        cutsHeard: cutsHeardOf(tenant),
      };
      arriving.asksAnew =
        (personChat || heldRuns.has(runId)) && !isModelFree(request.agent);
      arriving.since ??= workingSince(tenant) ?? Date.now();
      if (
        idleOnly &&
        (storeRunning(threadId) || enteringOthers(threadId, runId))
      )
        return standBack(threadId, runId, arriving).subscribe(subscriber);
      arriving.message = message;
      arriving.carriesOn = carriedOn;
      // Sent by the page itself, it goes on without the page, as a turn that has begun does (`afterOwnWork`).
      const kept =
        message && personChat && request.input.messages.at(-1)?.role !== "user";
      const chosen = kept ? answersIn(threadId, request.input.messages) : [];
      for (const turn of enteringRuns.get(threadId)?.values() ?? [])
        if (turn !== arriving && allAnsweredBy(turn.answers, chosen))
          turn.answeredAgain = true;
      arriving.answers = chosen;
      const atWork = answering.get(threadId);
      if (
        atWork &&
        allAnsweredBy(chosen, atWork.calls) &&
        runIsLive(threadId, atWork.runId)
      )
        arriving.answeredAgain = true;
      // While a person's message waits, the thread's latest turn is still the one before it, which is at work.
      const becomesLatest = () => {
        threadSignIns.delete(threadId);
        latestRuns.set(threadId, runId);
        if (arriving.via) threadSignIns.set(threadId, arriving.via);
      };
      if (!message) becomesLatest();
      const knownSignIn = signIn.then(async (via) => {
        arriving.afterCut =
          (await cutOnArrival) === true &&
          via === "unknown" &&
          !(personChat && (await signInLost));
        arriving.via = via;
        if (latestRuns.get(threadId) === runId)
          threadSignIns.set(threadId, via);
      });
      const runs = enteringRuns.get(threadId) ?? new Map();
      runs.set(runId, arriving);
      enteringRuns.set(threadId, runs);
      if (stoppedOnItsWay || wasStoppedAhead(runId, tenant, threadId))
        stopEntering(threadId, tenant, { runId });
      let entered = false;
      const enter = () => {
        if (entered) return;
        entered = true;
        arriving.entered?.resolve();
        runs.delete(runId);
        if (runs.size === 0 && enteringRuns.get(threadId) === runs) {
          enteringRuns.delete(threadId);
          givenUp.delete(threadId);
        }
      };
      let inner: Subscription | undefined;
      let closed = false;
      const settled = noteOnTheirWay(
        tenant,
        threadId,
        runId,
        request.input.messages.map(({ id }) => id),
      );
      cameIn(tenant, threadId, runId);
      // The turn is over, or never began: gone once what there is to write of it is written.
      const ended = () =>
        void Promise.resolve(persisting.get(runId)).then(settled, settled);
      void (async () => {
        /*
         * F03：在问额度、开卡之前。注定在运行里失败的一轮（没有模型可调）不该开卡、不该扣这个月的一次任务。
         */
        // A run that calls no model (a device result, a notice) is not asked: it needs none.
        const refused = isModelFree(request.agent)
          ? null
          : await this.preflight?.(agentId, {
              ownerUserId: tenant,
              threadId: request.threadId,
            });
        if (refused) throw refused;
        const askedFor =
          this.board && !cardIsTaken && chosen.length > 0
            ? await this.askedFor(
                tenant,
                threadId,
                agentId,
                chosen.flat(),
              ).catch((error) => {
                console.error("tracked card lookup failed", error);
                return undefined;
              })
            : undefined;
        // Before anything is opened, charged or written for it.
        if (message) {
          await this.afterOwnWork(
            threadId,
            runId,
            request.input.messages.at(-1),
            personChat,
            {
              gone: () => closed && !kept,
              stopped: () => stopperOf(arriving) !== undefined,
              cut: () => !arriving.stopped && cutOf(arriving) !== undefined,
              answered: () => arriving.answeredAgain === true,
            },
          );
          // Stopped as it waited, it makes way for what its person said since.
          // Nor is one the latest whose page is gone, and which is not taken without it.
          if (!neverBegins(arriving) && !(closed && !kept)) becomesLatest();
        }
        // Called off while the answer waited, the work is not taken up again for it.
        if (askedFor && (await this.calledOff(tenant, askedFor, agentId)))
          throw new ThreadUnavailableError(
            "这件活已经取消或者换人做了，你在卡片上的答复没有再交给它。",
          );
        const followed =
          this.board && !cardIsTaken
            ? await this.delivery
                .openTrackedCard(tenant, request.threadId, agentId, forCard)
                .catch((error) => {
                  console.error("tracked card lookup failed", error);
                  return null;
                })
            : null;
        // A card already filed (and charged) is not asked about again: an entry's, a followed card,
        // or the card a queued external employee's run left open (`adoptRunnerCard`).
        /*
         * A card this turn carries on that is not there (never filed, or gone) is opened anew below, and a
         * new card is a new task: the month is asked as for any other (审计 F04).
         */
        const adoptedFiled =
          adopted && quota && !cardIsTaken && !followed
            ? await this.cardFiled(tenant, adopted)
            : true;
        const ceiling =
          cardIsTaken || followed || (adopted && adoptedFiled)
            ? undefined
            : quota;
        if (ceiling) await ceiling.assertCapacity(tenant, "tasksPerMonth");
        /*
         * A round of a card the person asked to follow that its coworker has not taken on yet (派出 ·
         * 待接下): the card the runner found, or the one an entry (a group turn) hung this run on. The
         * turn is asked for its 接活回执 in its instructions, not by a message nobody sent.
         */
        const receiptAsked = followed
          ? followed.acceptedAt === null
          : this.board && hungByEntry
            ? await this.delivery
                .awaitsReceipt(tenant, {
                  threadId: request.threadId,
                  agentId,
                  runId: request.input.runId,
                })
                .catch((error) => {
                  console.error("tracked card lookup failed", error);
                  return false;
                })
            : false;
        // The thread's stored history goes into the store before this run is appended after it.
        await this.hydrate();
        /*
         * Whatever comes while a thread is read back is let go together with the turn that asked for it, and
         * the one that gets to the runtime last is the one that stays. So each goes in after those that came
         * before it -- but for one that is stopped meanwhile, or that stands back for others anyway.
         */
        if (!idleOnly && !inMemory(threadId))
          arriving.entered = Promise.withResolvers<void>();
        await this.restore(tenant, threadId);
        for (const [id, earlier] of runs) {
          if (id === runId) break;
          await earlier.entered?.promise;
        }
        arriving.hadHistory = inMemory(threadId);
        await this.claim(request, tenant);
        // Before the turn begins: a cut that came meanwhile is for some and not for others.
        await knownSignIn;
        if (idleOnly && (await this.isRemotelyRunning(threadId, runId))) {
          throw new ThreadBusyError();
        }
        // Refused before anything is written for it. From here on `stopIfRevoked` (in `stream`) watches.
        if (await accessLost(this.database, tenant, arriving.since)) {
          if (!personChat || !arriving.asksAnew)
            throw new ThreadUnavailableError();
          // What a person has just sent from the page is kept nowhere else: it is closed like one they
          // stopped themselves (`neverRuns`), with why nothing came of it.
          arriving.stopped ??= stoppingForLostAccess;
          arriving.told = voidedWords(request.input);
          const cutSince = async () => true;
          return { followed: null, receiptAsked: false, cutSince };
        }
        /** A turn that a cut ends here: a person's own words are kept, any other's sender is told. */
        const endHere = () => {
          if (!personChat || !arriving.asksAnew)
            throw new ThreadUnavailableError(QUEUED_CUT_REASON);
          endsAtCut(arriving, request.input);
          return {
            followed: null,
            receiptAsked: false,
            cutSince: async () => true,
          };
        };
        const via = await signIn;
        const endsWithAccount =
          (await cutOnArrival) === false &&
          (via !== "own" || (await ownAlsoEnds(tenant)));
        if (
          (await stopped) ||
          // Cut while it was being got ready, whatever became of the link since.
          (cutOf(arriving) && via !== "own") ||
          ((endsWithAccount ||
            via === "xiongbao" ||
            (personChat && (await signInLost))) &&
            (await accountCut(this.database, tenant)))
        )
          return endHere();
        if (endsWithAccount) noteRunEndsWithAccount(runId, tenant, since);
        const linked = (await cutOnArrival) !== undefined;
        /** Whether a cut that came since ends this turn too. */
        const cutSince = async () =>
          (endsWithAccount &&
            (await cutSinceNoted(
              tenant,
              runId,
              () => accountCut(this.database, tenant),
              this.database,
            ))) ||
          // Queued as the cut came, taken here before it was marked, and marked since.
          (linked && (await stoppedInQueue(tenant)));
        // Cut and let back in before it got here.
        if (endsWithAccount && (await cutSince())) return endHere();
        if (givenUp.has(threadId)) throw new ThreadUnavailableError();
        return { followed, receiptAsked, cutSince };
      })().then(
        ({ followed, receiptAsked, cutSince }) => {
          if (arriving.answeredAgain || (closed && !kept)) {
            enter();
            settled();
            // Nobody hears it where the page is gone.
            saysAtIt(threadId, runId).subscribe(subscriber);
            return;
          }
          arriving.answers = undefined;
          for (const [where, turn] of answering)
            if (!runIsLive(where, turn.runId)) answering.delete(where);
          if (chosen.length > 0)
            answering.set(threadId, { runId, calls: chosen });
          // A turn that throws on its way in leaves the way in, and says so to its caller.
          try {
            inner = this.stream(
              {
                ...request,
                input: withAnswerAsked(
                  receiptAsked
                    ? withReceiptAsked(request.input)
                    : request.input,
                  // Nobody came or they declined, on a card of its own: how an answer in words counts.
                  carriedHow?.undone === true && !cardIsTaken && !followed,
                ),
              },
              tenant,
              cardIsTaken || followed !== null,
              lane,
              followed ?? undefined,
              entryCardRef,
              adopted,
              enter,
              idleOnly,
              personChat,
              voidStays,
              carriedHow,
              cutSince,
              arriving,
              personsWork,
              answers,
              ended,
            ).subscribe(subscriber);
          } catch (thrown) {
            enter();
            settled();
            subscriber.error(thrown);
          }
        },
        (thrown: unknown) => {
          enter();
          settled();
          const atIt = thrown instanceof AlreadyAtItError;
          if (!atIt && !(thrown instanceof ThreadBusyError)) {
            subscriber.error(thrown);
            return;
          }
          if (personChat && message && !neverBegins(arriving))
            refuseWords(request);
          (atIt
            ? saysAtIt(threadId, runId)
            : standBack(threadId, runId, arriving, thrown)
          ).subscribe(subscriber);
        },
      );
      return () => {
        closed = true;
        // From `stream` on the turn goes on without its caller, and is on its way in until it is taken.
        if (!inner && !kept) enter();
        inner?.unsubscribe();
      };
    });
  }

  /**
   * Make the thread this tenant's before a turn runs on it, or refuse the turn.
   *
   * The row is the record (`threads.tenant_id`, under row-level security), and the ownership index
   * is this process's mirror of it. A thread id the index already gives this tenant needs no read. One
   * it knows nothing about is claimed by writing the header row in the caller's own frame: a new id
   * becomes theirs there and then, and an id that already has a row is theirs only if the row reads
   * back with their stamp. Another tenant's row is invisible to this frame, and `system`'s is visible
   * but outside the write scope (0072), so both read as not-the-caller's and the run is refused.
   *
   * Indexed before the parent's `run` starts rather than when the write-through lands, so the
   * owner's own reconnect during a first turn finds the thread, and nobody else's run can take the
   * id in between.
   */
  private async claim(
    request: { threadId: string; agent: { agentId?: string } },
    tenant: string,
  ): Promise<void> {
    const { threadId } = request;
    const known = threadOwners.get(threadId);
    if (known === tenant) return;
    if (known !== undefined) throw new ThreadUnavailableError();
    const created = await this.database
      .insert(threads)
      .values({
        id: threadId,
        tenantId: tenant,
        agentId: request.agent.agentId ?? "unknown",
      })
      .onConflictDoNothing()
      .returning({ id: threads.id });
    if (created.length === 0) {
      const [row] = await this.database
        .select({ tenantId: threads.tenantId })
        .from(threads)
        .where(eq(threads.id, threadId))
        .limit(1);
      if (row?.tenantId !== tenant) throw new ThreadUnavailableError();
    }
    // Asked again: another of this tenant's requests, or another tenant's, may have landed first.
    const now = threadOwners.get(threadId);
    if (now !== undefined && now !== tenant) throw new ThreadUnavailableError();
    threadOwners.set(threadId, tenant);
  }

  /**
   * Take a conversation nobody is using for one turn the server starts by itself, before anything of
   * that turn is done: before its history is read, its card is opened, or anybody is told it works.
   * {@link ThreadBusyError} when a turn runs there, is on its way in, or holds it, here or on another
   * replica; nothing was written then, and the caller tries again later.
   *
   * Held until `release`, so of two such turns one starts and the other waits, whichever process each is
   * in. Two steps, because two things can be asked at once: this process in one synchronous step
   * (`enteringRuns`), the other replicas under a lock on the conversation for the length of one short
   * transaction, where the turn's own `thread_run_liveness` row says it is taken. That row is the one the
   * turn writes when it runs, so a process that dies holding it is found by its heartbeat like any other.
   *
   * A person's own message does not ask, and still goes ahead of a turn that holds the conversation and has
   * not begun: that turn is refused as it reaches the runtime (`run` treats it as idle-only) and waits like
   * the rest. What it does wait for is work they asked for that is already going on ({@link ownWork}).
   */
  async hold(turn: {
    threadId: string;
    runId: string;
    agentId: string;
  }): Promise<{ release(): Promise<void> }> {
    const { threadId, runId, agentId } = turn;
    const tenant = currentTenant();
    const owner = threadOwners.get(threadId);
    if (owner !== undefined && owner !== tenant)
      throw new ThreadUnavailableError();
    if (storeRunning(threadId) || entering(threadId))
      throw new ThreadBusyError();
    const entrants = enteringRuns.get(threadId) ?? new Map();
    entrants.set(runId, { tenant });
    enteringRuns.set(threadId, entrants);
    const { promise: givenUp, resolve: giveUp } = Promise.withResolvers<void>();
    const held: HeldTurn = { started: false, givenUp };
    heldRuns.set(runId, held);
    const letIn = () => {
      heldRuns.delete(runId);
      // Started, the turn took itself off the list; the same id is nobody else's.
      const runs = enteringRuns.get(threadId);
      runs?.delete(runId);
      if (runs?.size === 0) enteringRuns.delete(threadId);
    };
    let opened: boolean;
    try {
      // The turn before this one may still be writing the thread as it left it.
      await whenThreadPersisted(threadId);
      await this.hydrate();
      await this.claim({ threadId, agent: { agentId } }, tenant);
      opened = await this.takeThread(turn);
      await this.catchUp(tenant, threadId);
    } catch (error) {
      letIn();
      // The row may be there: the conversation is not left taken by a turn that will not come.
      if (!(error instanceof ThreadBusyError))
        await this.leaveThread(tenant, runId, true).catch(() => undefined);
      throw error;
    }
    const heartbeat = setInterval(() => {
      // From its start on, the turn's own writes are its heartbeat.
      if (held.started) return;
      void runAsTenant(tenant, () =>
        this.database
          .update(threadRunLiveness)
          .set({ heartbeatAt: sql`now()` })
          .where(
            and(
              eq(threadRunLiveness.runId, runId),
              eq(threadRunLiveness.status, "running"),
            ),
          ),
      ).catch((error) => console.error("thread hold not renewed", error));
    }, FLUSH_EVERY_MS);
    heartbeat.unref?.();
    const leave = async () => {
      clearInterval(heartbeat);
      try {
        if (held.started) await whenRunPersisted(runId);
        await this.leaveThread(tenant, runId, opened && !held.started);
      } catch (error) {
        // Its heartbeat has stopped, so the conversation is free again within `RUN_STALE_MS`.
        console.error("thread hold not given back", threadId, error);
      } finally {
        letIn();
      }
    };
    /** The turn is over for its entry, and the runtime still has it: stopped, and winding down. */
    const windingDown = () => {
      const store = storeOf(threadId);
      return (
        store?.currentRunId === runId &&
        Boolean(store.isRunning || store.stopRequested)
      );
    };
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        if (!windingDown()) return leave();
        // Not waited for by the entry, which has its answer; the next turn waits for it instead.
        void (async () => {
          const until = Date.now() + this.windDownMs;
          while (windingDown() && Date.now() < until) await Bun.sleep(100);
          if (windingDown()) {
            console.error(
              JSON.stringify({ type: "turn-abandoned", threadId, runId }),
            );
            giveUp();
            for (let tries = 0; windingDown() && tries < 500; tries += 1)
              await Bun.sleep(10);
          }
          await leave();
        })();
      },
    };
  }

  /**
   * The other replicas' half of {@link hold}: look for a turn alive on the thread and write this one's
   * rows, one caller at a time. True when the turn's row is new, false when the id already had one.
   */
  private async takeThread(turn: {
    threadId: string;
    runId: string;
    agentId: string;
  }): Promise<boolean> {
    const { threadId, runId, agentId } = turn;
    const staleSecs = Math.max(1, this.livenessStaleMs / 1000);
    return this.database.transaction(async (transaction) => {
      await transaction.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`thread:${threadId}`}, 0))`,
      );
      const [other] = await transaction
        .select({ runId: threadRunLiveness.runId })
        .from(threadRunLiveness)
        .innerJoin(threadRuns, eq(threadRuns.id, threadRunLiveness.runId))
        .where(
          and(
            eq(threadRuns.threadId, threadId),
            eq(threadRunLiveness.status, "running"),
            ne(threadRunLiveness.runId, runId),
            gt(
              threadRunLiveness.heartbeatAt,
              sql`now() - make_interval(secs => ${staleSecs})`,
            ),
          ),
        )
        .limit(1);
      if (other) throw new ThreadBusyError();
      await transaction
        .insert(threads)
        .values({ id: threadId, agentId })
        .onConflictDoNothing();
      const created = await transaction
        .insert(threadRuns)
        .values({ id: runId, threadId, agentId, eventCount: HELD_EVENT_COUNT })
        .onConflictDoNothing()
        .returning({ id: threadRuns.id });
      await transaction
        .insert(threadRunLiveness)
        .values({ runId, status: "running" })
        .onConflictDoUpdate({
          target: threadRunLiveness.runId,
          set: { status: "running", heartbeatAt: sql`now()` },
        });
      return created.length > 0;
    });
  }

  /** The end of {@link takeThread}: a turn that never started leaves no trace, any other is finished. */
  private async leaveThread(
    tenant: string,
    runId: string,
    neverStarted: boolean,
  ): Promise<void> {
    await runAsTenant(tenant, async () => {
      if (neverStarted)
        await this.database
          .delete(threadRuns)
          .where(and(eq(threadRuns.id, runId), lt(threadRuns.eventCount, 1)));
      await this.database
        .update(threadRunLiveness)
        .set({ status: "finished" })
        .where(
          and(
            eq(threadRunLiveness.runId, runId),
            eq(threadRunLiveness.status, "running"),
          ),
        );
    });
  }

  /**
   * The turns another replica ran in this conversation since this process last knew it, put into the
   * store: a turn is given the conversation from memory and writes all of it back as it ends, so without
   * them it would answer without having seen them and then write the thread as if they had not happened.
   */
  private async catchUp(tenant: string, threadId: string): Promise<void> {
    const recent = await this.database
      .select({
        id: threadRuns.id,
        eventCount: threadRuns.eventCount,
        status: threadRunLiveness.status,
      })
      .from(threadRuns)
      .leftJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
      .where(eq(threadRuns.threadId, threadId))
      .orderBy(desc(threadRuns.createdAt), desc(threadRuns.id))
      .limit(CATCH_UP_RUNS);
    const known = new Set(
      ɵGLOBAL_STORE
        .peek(threadId)
        ?.historicRuns.map((run: { runId: string }) => run.runId),
    );
    const missed: string[] = [];
    for (const run of recent) {
      if (known.has(run.id)) break;
      if (run.status === "running" || run.eventCount < 1) continue;
      if (run.id === storeOf(threadId)?.currentRunId) continue;
      missed.push(run.id);
    }
    for (const runId of missed.reverse())
      await this.adoptClosedRun(tenant, threadId, runId);
  }

  /** The turn itself, once the plan has admitted it. */
  private stream(
    request: AgentRunnerRunRequest,
    /** The tenant the plan was checked against, carried in rather than re-read. */
    tenant: string,
    /** Filed by the caller's own card, so this turn writes the thread and nothing else. */
    cardIsTaken: boolean,
    /** An unattended entry's lane for the card filed here; absent is a person's `chat` turn. */
    lane?: RunnerCardLane,
    /** The followed card this turn is a round of, when it is one (`cardIsTaken` is then true). */
    followed?: { id: string },
    /** The key the entry's own card is filed under, when it is not the run id. */
    entryCardRef?: string,
    /** The card this turn finishes instead of filing its own (`adoptRunnerCard`). */
    adopted?: string,
    /** Called the moment the runtime's own `run` takes the turn: it is no longer on its way in. */
    entered: () => void = () => {},
    /** A turn that may only start on an idle thread (`onlyOnIdleThread`). */
    idleOnly = false,
    /** The turn arrived as a person's own chat request (`asPersonChat`). */
    personChat = false,
    /** This turn carries another on: a group's card voided while it ended stays void (`keepVoidedOutside`). */
    voidStays = false,
    /** This turn carries on one that stopped for its person: how (`carryOnRunnerCard`). */
    carried: CarriedOn | undefined = undefined,
    /** Whether a cut of the person's 熊宝 account since it was accepted ends it. */
    cutSince: () => Promise<boolean | undefined> = async () => false,
    /** The turn as it came in, which may be stopped before it begins. */
    arriving: EnteringTurn = { tenant },
    /** Work its person asked for: what they say while it goes on does not end it ({@link ownWork}). */
    personsWork = personChat,
    /** The work it goes on with after its person's answer (`answerFor`). */
    answers?: string,
    /** Called once the turn is over, whether or not anybody was still listening. */
    ended: () => void = () => {},
  ): Observable<BaseEvent> {
    const { threadId } = request;
    const runId = request.input.runId;
    const cardRef = adopted ?? runId;
    /*
     * An idle-only turn asks again whether the thread is free -- here, before it writes anything, and
     * once more in the same synchronous step that hands it to the runtime (`stream` below), because the
     * runtime supersedes whatever runs there. A person's turn that arrived after this one's admission
     * and got in first is never stopped by it.
     */
    const busyHere = () =>
      storeRunning(threadId) || enteringOthers(threadId, runId);
    if (idleOnly && busyHere()) {
      ended();
      return standBack(threadId, runId, arriving);
    }
    // `RunAgentInput` carries no agent id, so the agent instance is the only place it lives; the
    // fallback is honest about a caller that ran an anonymous agent rather than inventing one.
    const agentId = request.agent.agentId ?? "unknown";
    const startedAt = Date.now();
    /** Whose access was gone at any moment since: the turn is void. */
    const since = workingSince(tenant) ?? arriving.since ?? startedAt;
    const events: BaseEvent[] = [];
    /*
     * The turn's events go to the database while it runs (期九·二), a batch every `FLUSH_EVERY_EVENTS`
     * events or `FLUSH_EVERY_MS`, whichever comes first, and the end writes the rest. Without this a
     * process that stopped in the middle of a long turn left none of it behind.
     */
    const writer = new RunEventWriter(this.database, {
      tenant,
      threadId,
      runId,
      agentId,
      startedAt,
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
    };
    // The board's chat lane: one task per turn, titled by what the person asked -- unless the turn is a
    // round of a followed card, which spans turns (`followed` above).
    const lastUser = [...request.input.messages]
      .reverse()
      .find((message) => message.role === "user");
    const title =
      typeof lastUser?.content === "string" && lastUser.content.trim()
        ? lastUser.content.trim()
        : "对话任务";
    /*
     * THE CARD IS OPENED FIRST, AND EVERY LATER PROJECTION WAITS ON THAT WRITE.
     *
     * Both halves are fire-and-forget on purpose — a board write must never hold up somebody's answer —
     * but fire-and-forget twice is a race, and the loser is a card stranded at `running` for good. The
     * fast failure is the common case rather than the rare one: a refused connection lands in
     * single-digit milliseconds while `opened` is still behind a device lookup and an INSERT, so its
     * `finished` UPDATE matches no row. Nothing corrects it later, because the turn is already over.
     */
    // Stopped by now, it opens none of its own: no work is done, and the month is not charged for it.
    const card =
      this.board && !cardIsTaken && (adopted || !neverBegins(arriving))
        ? Promise.resolve(this.deviceOf?.(agentId, cardRef, threadId))
            .catch(() => null)
            .then((deviceId) =>
              // biome-ignore lint/style/noNonNullAssertion: a board is set before any run is accepted here
              this.board!.opened({
                tenantId: tenant,
                title,
                executorAgentId: agentId,
                source: lane?.source ?? "chat",
                triggerSource: lane?.triggerSource ?? null,
                channelRef: threadId,
                runRef: cardRef,
                deviceId: deviceId ?? null,
              }),
            )
            .catch((error) => {
              if (this.quota) throw error;
              console.error("task projection failed", error);
              return null;
            })
        : undefined;
    /*
     * Hung on the card before the turn starts, as a card the turn opens is: an approval the round
     * raises is filed under this run id, and the board finds the card by it once this write has landed.
     */
    const attached = followed
      ? this.delivery
          .attachRun(
            tenant,
            followed.id,
            runId,
            // An idle-only round does not take the card from a round running here (a person's).
            idleOnly
              ? { keepIfRunning: (other) => runIsLive(threadId, other) }
              : undefined,
          )
          .catch((error) => {
            console.error("task projection failed", error);
            return true;
          })
      : undefined;
    /** Stopped before it got to its end (`stopped-runs.ts`); known once its stream is over. */
    let stopped = false;
    /** It had said all it had to say before anybody stopped it. */
    let over: (() => Promise<boolean>) | undefined;
    /*
     * A round of a followed card ends here, for the card this turn hangs on or for the card it opened
     * and followed while it ran (`accept_task`): its status stays, and the card records the round and
     * the reply's first sentence. For a card nobody follows `runEnded` matches nothing.
     */
    const roundEnded = async (
      taskId: string,
      failed: boolean,
      thrown?: unknown,
      tenantId = tenant,
      unbegun?: { notBegun: boolean; earlier: boolean; meanwhile: boolean },
    ) =>
      this.delivery.runEnded(tenantId, taskId, {
        runId,
        failed,
        workRef: entryCardRef ?? adopted ?? answers,
        ...(failed
          ? {
              ...unbegun,
              error:
                runErrorOf(events) ??
                (thrown instanceof Error ? thrown.message : undefined) ??
                (stopped ? RUN_ENDED_EARLY : undefined),
              // Its own events, for the failure hand-over: the last of them are not stored yet.
              events,
            }
          : {
              firstSentence: firstSentenceOf(replyTextOf(events)),
              inTime: (await over?.()) === true,
            }),
      });
    /** Whether it broke, rather than was stopped: a stop leaves an error of its own in some streams. */
    const broke = () =>
      carriedFailure(events) &&
      !onlyStopped(
        runId,
        events.find((event) => event.type === EventType.RUN_ERROR),
      );
    /** Stopped, not broken: a question or an approval it left open is still waited on. */
    const closed = (failed: boolean) =>
      failed && stopped && !broke() ? { stopped: true } : { failed };
    const finish = (failed: boolean, thrown?: unknown) => {
      /*
       * The cards taken on during this turn (`accept_task`, `tasks/turn-cards.ts`): above all the card
       * an entry opened for itself -- a routine's, a hop's -- which the entry closes with `finished`,
       * and `finished` leaves a followed card alone. Their round ends here, after this turn's own card,
       * which is skipped (one end per round; a second `runEnded` would write nothing anyway).
       */
      const rounds = endTurn(runId);
      /*
       * A later message took its place and its work goes on (`making-way.ts`): the run that follows the
       * work ends the round and the card. Asked again below, once whoever stopped it is through: a page's
       * run is let go of before its agent is told.
       */
      if (workGoesOn(runId)) return;
      const before = takeSoFar(tenant, cardRef, runId);
      /*
       * Carried on after its person was at the computer, it broke before it had begun, and they are told to
       * hand the work out anew (`passwords/resume.ts`): what it had just taken on is not chased as well.
       */
      const brokeAtComputer =
        failed && carried?.atComputer === true && !wasStopped(runId);
      // As `passwords/resume.ts` tells it in the conversation: of this work, and of all before it.
      const got = (ever: boolean, others: readonly AskedTool[] = []) =>
        runAsTenant(tenant, () =>
          gotTo(this.database, [
            ...askedBeforeWait(
              request.input.messages,
              request.input.context,
              ever,
            ),
            ...others,
            ...toolsAsked(events),
          ]),
        );
      const otherRounds = async (done?: string | null) => {
        if (rounds.length === 0) return;
        const notBegun = brokeAtComputer && (await got(false)) === "not begun";
        const stoppedAt = carried?.stopped;
        // And while it waited, told to by its person in the meantime.
        const others =
          notBegun && stoppedAt
            ? await runAsTenant(tenant, () =>
                askedInOtherTurns(this.database, {
                  threadId,
                  stopped: stoppedAt,
                  known: request.input.messages,
                  runId,
                  stored: () => this.peekMessages(threadId),
                }),
              )
            : [];
        const meanwhile =
          notBegun &&
          (await runAsTenant(tenant, () =>
            gotTo(
              this.database,
              others.filter(({ late }) => late),
            ),
          )) === "unclear";
        const earlier =
          notBegun && (meanwhile || (await got(true, others)) === "unclear");
        for (const round of rounds)
          if (round.taskId !== done)
            await roundEnded(round.taskId, failed, thrown, round.tenantId, {
              notBegun,
              earlier,
              meanwhile,
            });
      };
      if (followed) {
        /*
         * The board's close first, though it leaves a followed card's status alone: it is where a
         * question the round left open parks the card (`withQuestionParking`), found by this run id
         * through `active_run_ref` -- which `runEnded` then clears.
         */
        void (async () => {
          await Promise.resolve();
          if (workGoesOn(runId)) return;
          // A close that fails is logged and the round still ends: `runEnded` must always run.
          try {
            // biome-ignore lint/style/noNonNullAssertion: a followed card is only looked up with a board
            await this.board!.finished({
              tenantId: tenant,
              runRef: runId,
              ...closed(failed),
            });
          } catch (error) {
            console.error("task projection failed", error);
          }
          await roundEnded(followed.id, failed, thrown);
          await otherRounds(followed.id);
        })().catch((error) => console.error("task projection failed", error));
        return;
      }
      // Only queued: the run that does the work finishes this card (`adoptRunnerCard`).
      if (!card || (!failed && leftQueued(events))) {
        void otherRounds().catch((error) =>
          console.error("task projection failed", error),
        );
        return;
      }
      /*
       * What the turn produced rides on the card (spec A9), read from the stream before it is handed
       * on. A failed turn's half-drawn output is not something to review, so it carries none.
       */
      const earlier = new Set(
        request.input.messages.map((message) => message.id),
      );
      const produced = () => {
        // Read inside the stream's `complete`: a throw here would skip the transcript's write below.
        try {
          return deliverableFromEvents(
            [...(before?.events ?? []), ...events],
            earlier,
          );
        } catch (error) {
          console.error("task deliverable unreadable", error);
          return undefined;
        }
      };
      const deliverableRef = failed ? undefined : produced();
      // Read now: whether it was only stopped is forgotten once this run is over.
      const end = closed(failed);
      /*
       * Going on from the answer to a question is a card of its own, about that answer. What the work it was
       * asked in had done before that is not to be asked for again from here either.
       *
       * Whether the turn got anywhere. Not when it only stopped for its person again; nor, with nothing to
       * show and nothing done that could have changed something (`mayHaveActed`), when they did not do what
       * it had stopped for (`carryOnRunnerCard`) nor what it then asked, or when it said nothing.
       */
      const doneBefore = async () =>
        answers
          ? (
              await runAsTenant(tenant, () =>
                reasonsOfWork(this.database, tenant, [answers]),
              )
            ).get(answers)
          : undefined;
      const waiting = endedWaiting(events);
      const unanswered =
        !deliverableRef && carried?.undone === true && !personCame(events);
      // An answer in words, where that is all it was asked for and the coworker says it is whole, is something to show.
      const answered =
        unanswered &&
        !failed &&
        !waiting &&
        !endsOnQuestion(events, false) &&
        answerHandedIn(request.input, events);
      const nothingToShow =
        (unanswered && !answered) ||
        (!deliverableRef && saidNothing(events, earlier));
      const atComputer = waiting !== undefined && waitsAtComputer(waiting);
      const crewRunId = carried?.crewRunId;
      // What a crew's step that stays parked says of who comes back to it, or of what was done without them.
      const note = atComputer
        ? parkedNote(waiting)
        : unanswered &&
            carried?.atComputer &&
            !waiting &&
            !endsOnQuestion(events, false)
          ? wentOnNote(replyTextOf(events))
          : undefined;
      void card
        .then(async () => {
          if (workGoesOn(runId)) return;
          /*
           * Its person's account was disabled while it ran: void with the rest of what they had asked
           * for, unless it had said all it had to say before that.
           */
          const voided =
            (failed || !(await over?.())) &&
            (await accessLost(this.database, tenant, since).catch((error) => {
              console.error("access check of an ended turn failed", error);
              return false;
            }));
          // Another way may have been found: what was done, however it is told, is its person's to look at.
          const onlyTalked =
            (nothingToShow || answered) &&
            !(await runAsTenant(tenant, () =>
              mayHaveActed(this.database, events),
            ).catch(() => true));
          const undone = waiting !== undefined || (nothingToShow && onlyTalked);
          // A step that got no answer, the approved one too, may have been done all the same: 「没有动手」 is not said then.
          const unsure =
            answered &&
            onlyTalked &&
            (leftFiles(events) || (await got(false)) === "unclear");
          // Before the card: whoever hears that it closed finds the step saying so. The card closes either way.
          if (crewRunId && note && !failed && !voided)
            await runAsTenant(tenant, () =>
              noteOnParkedStep(this.database, {
                tenantId: tenant,
                runId: crewRunId,
                runRef: cardRef,
                reason: note,
              }),
            ).catch((error) =>
              console.error("crew step note not written", loggable(error)),
            );
          // biome-ignore lint/style/noNonNullAssertion: a board is set before any run is accepted here
          await this.board!.finished({
            tenantId: tenant,
            runRef: cardRef,
            ...(voided
              ? {
                  failed: true,
                  voided: arriving.told ? ("not begun" as const) : "begun",
                  voidedReason:
                    arriving.told === VOIDED_GOING_ON
                      ? VOIDED_GOING_ON
                      : await doneBefore(),
                }
              : {
                  // An automation's firing that waits at the computer has failed, as when its turn first stops there.
                  ...(atComputer && carried?.firing ? { failed: true } : end),
                  // Its person decides whether a few words were all they wanted: the card says that is all there is.
                  deliverableRef:
                    answered && onlyTalked
                      ? wordsOnly(events, unsure)
                      : deliverableRef,
                }),
            // A card that failed stays failed when nothing was done yet or it stopped to wait again.
            // A void card says so instead of keeping a generic failure.
            ...(!voided && undone ? { keepFailed: true } : {}),
            ...(crewRunId ? { crewStep: { runId: crewRunId, undone } } : {}),
            /*
             * Its person was let back while this turn was ending, and a group's card was voided with the
             * line this turn was to answer on. What the card says about the action that was done is then
             * all they are told.
             */
            ...(voidStays ? { keepVoidedOutside: threadId } : {}),
            // A question this run left open parks the card it worked for.
            ...(cardRef !== runId ? { runId } : {}),
          });
          /*
           * The card this turn opened is nobody's followed card -- unless `accept_task` took it on
           * during the turn, and then it is among the turn's rounds, written there. A plain turn's
           * card asks nothing more of the delivery loop.
           */
          await otherRounds();
        })
        .catch((error) => console.error("task projection failed", error));
    };
    const stream = (hung = true) => {
      /*
       * The last word for an idle-only turn, in the same synchronous step as the runtime's `run`: a turn
       * that got in while this one hung itself on the card (or opened one) wins, and this one stands
       * back -- its hang taken back, its card closed -- instead of superseding it. So does a stopped turn
       * that would only end there, when one that came in after it is running: it is over for whoever sent it.
       */
      const overtaken =
        !idleOnly &&
        neverBegins(arriving) &&
        latestRuns.get(threadId) !== runId &&
        storeRunning(threadId);
      /** 熊宝 was cut just now, while its card was opened: ended like one cut a moment before (`run`). */
      const cutNow = !arriving.stopped && neverBegins(arriving);
      if (cutNow && personChat) endsAtCut(arriving, request.input);
      // It takes the conversation from nobody: one of the person's original sign-in may be going on there, or
      // one the cut stopped may still be writing down what it did.
      const cutOff = arriving.told ? storeRunning(threadId) : cutNow;
      if (cutOff || overtaken || (idleOnly && (!hung || busyHere()))) {
        if (followed && hung)
          void this.delivery
            .detachRun(tenant, followed.id, runId)
            .catch((error) => console.error("task projection failed", error));
        // A card this turn opened is closed; one it adopted (a queued run's) stays for that run.
        if (card && !adopted)
          void card
            .then(() =>
              // biome-ignore lint/style/noNonNullAssertion: a card is only opened with a board
              this.board!.finished({
                tenantId: tenant,
                runRef: runId,
                failed: true,
              }),
            )
            .catch((error) => console.error("task projection failed", error));
        // Nothing of it is kept here: whoever sent it hears whether anything was done, and holds on to it.
        if (cutOff)
          return new Observable<BaseEvent>((subscriber) =>
            subscriber.error(
              new ThreadUnavailableError(arriving.told ?? QUEUED_CUT_REASON),
            ),
          );
        return standBack(threadId, runId, arriving);
      }
      /*
       * Open for the delivery tools from here to the turn's end (`finish`, or a stop: `finalize`), with
       * the key of the card it works for when that is not its own run id: an entry's, or the card a
       * queued external employee's run left open (`adoptRunnerCard`).
       */
      beginTurn(runId, entryCardRef ?? adopted);
      const held = heldRuns.get(runId);
      if (held) {
        held.started = true;
        endsWhenGivenUp(request.agent, held.givenUp);
      }
      // The store let go of the thread since it was read back: this turn is all it will hold of it.
      const letGo = arriving.hadHistory === true && !inMemory(threadId);
      const asStopped = stopperOf(arriving);
      if (neverBegins(arriving))
        neverRuns(request.agent, request.input, arriving.told, () =>
          this.keepItsFiles(tenant, request.input),
        );
      const watch = watchForStop(request.agent, runId, events, {
        ref: entryCardRef ?? cardRef,
        row: workingRow(tenant),
        since,
        lost: (until) => accessLost(this.database, tenant, since, until),
      });
      if (personsWork && !isModelFree(request.agent))
        isOwnWork(runId, arriving.carriesOn);
      // Running from here, as the store counts it; `finally` covers a `run` that throws instead.
      let started: Observable<BaseEvent>;
      try {
        started = makeWayFor(() => this.take(asStoreOwner(request, tenant)));
      } finally {
        entered();
      }
      if (asStopped) {
        const stop = () =>
          void asStopped(() =>
            super.stop({ threadId, runId, ...storeScope(threadId) }),
          );
        if (neverBegins(arriving)) stop();
        else firstValueFrom(started).then(stop, () => undefined);
      }
      /*
       * {@link stopTenant} does not see a turn on another replica that has stored nothing yet. So the turn
       * asks for itself: now that it can be stopped, and with every heartbeat for whatever was missed. One
       * carried on for a crew's step asks the same of its run, which has nobody driving it to notice.
       */
      const crewRunId = carried?.crewRunId;
      const stopIfRevoked = async () => {
        try {
          const stop = () =>
            super.stop({ threadId, runId, ...storeScope(threadId) });
          if (
            (await accessLost(this.database, tenant, since)) ||
            (await cutSince())
          )
            await stoppingForLostAccess(stop);
          else if (
            crewRunId &&
            (await runAsTenant(tenant, () =>
              runAborted(this.database, tenant, crewRunId),
            ))
          )
            await stop();
        } catch (error) {
          console.error("access check of a running turn failed", error);
        }
      };
      void stopIfRevoked();
      heartbeat = setInterval(() => {
        writer.flushSoon();
        void stopIfRevoked();
      }, FLUSH_EVERY_MS);
      heartbeat.unref?.();
      const stored = keepSteps(runId, {
        tenant,
        threadId,
        work: entryCardRef ?? cardRef,
        startedAt,
        events,
      });
      let persisted = false;
      const persistOnce = () => {
        if (persisted) return;
        persisted = true;
        this.persistLater(
          tenant,
          threadId,
          runId,
          agentId,
          events,
          startedAt,
          writer,
          request.input.messages,
          letGo,
        );
        void persisting.get(runId)?.finally(stored);
      };
      return started.pipe(
        // Stamp bare timing boundaries at live arrival (before batched persistence); replay via
        // `connect()` never passes here, and events that already carry a timestamp keep it.
        map((event) => stampTimingEvent(event)),
        tap({
          // What the thread keeps; a heartbeat is passed on and not kept (`transient`).
          next: (event) => {
            if (transient(event)) return;
            events.push(event);
            watch.saw(event);
            writer.push(event);
            // A held turn's rows are there already, and say it has not begun: its first event does.
            if (held && events.length === 1) writer.flushSoon();
            else writer.ensureLiveness();
            if (writer.pending >= FLUSH_EVERY_EVENTS) writer.flushSoon();
          },
          complete: () => {
            /*
             * Which branch the stream took says nothing about whether the turn answered. A run can fail
             * INSIDE a stream that then closes cleanly — the stall watchdog and an unreachable coworker
             * both write a `RUN_ERROR` event and end it (server/src/channels/stall-guard.ts) — so the
             * event is what has to be read. Reporting that as a success asks the person to review a
             * deliverable that was never produced.
             */
            stopHeartbeat();
            /*
             * Nor does it say whether the turn got to say what it had to: one that is stopped is closed as
             * a finished one (`stopped-runs.ts`), and half an answer is not work to review either.
             */
            stopped = watch.short();
            over = watch.over;
            const failed = stopped || broke();
            finish(failed);
            this.turnEnded({
              tenant,
              threadId,
              runId,
              agentId,
              messages: request.input.messages,
              events,
              failed,
              // Explicit, not inferred from the card: a person's chat is a turn that arrived as one, and
              // an entry's own turn (a group's, a routine's, a hop to another employee) is never one.
              kind:
                personChat && !cardIsTaken && !lane && !adopted
                  ? "chat"
                  : "task",
            });
            // The parent commits the run during teardown; one macrotask later
            // the snapshot is readable and goes to PostgreSQL.
            persistOnce();
          },
          error: (thrown: unknown) => {
            stopHeartbeat();
            finish(true, thrown);
            // What was already written is closed off; a turn that wrote nothing still writes nothing.
            if (writer.started) persistOnce();
          },
        }),
        finalize(() => {
          stopHeartbeat();
          if (writer.started) persistOnce();
          if (!persisted) stored();
          endTurn(runId);
          watch.release();
        }),
      );
    };
    /** Disabled while its card was opened: its person reads why, as when it was a moment before (`run`). */
    const toldWhy = async () => {
      if (
        personChat &&
        arriving.stopped &&
        arriving.asksAnew &&
        (await accessLost(this.database, tenant, since).catch(() => false))
      )
        arriving.told = voidedWords(request.input);
    };
    const before: Promise<unknown> | undefined = card ?? attached;
    const turn = before
      ? from(
          before.then(async (value) => {
            await toldWhy();
            return value;
          }),
        ).pipe(switchMap((value) => stream(value !== false)))
      : stream();
    /*
     * THE SERVER FOLLOWS ITS OWN TURN TO THE END, WHOEVER IS WATCHING.
     *
     * The parent runs the agent on its own whatever the caller does, but everything above that
     * closes the turn — the thread's history written to PostgreSQL, the board card finished, the
     * delivery rounds ended — hangs on this stream completing. When the browser that started the
     * turn went away (closed, reloaded, a laptop lid), its subscription went with it, the stream was
     * torn down mid-turn, and none of that ran: the answer never reached the thread's stored history
     * (gone after a restart) and the card stayed `running` (the coworker "busy") for good. An external
     * employee waits on its hirer's permission for hours, so for it that was the ordinary case.
     *
     * So the turn is subscribed here, and the caller is handed a replay of it: leaving stops the
     * caller hearing it, never the turn ending. A turn is stopped through `stop` (`abortRun`), as
     * before, never by unsubscribing.
     */
    const kept = new ReplaySubject<BaseEvent>();
    // One that ends before the runtime took it is not on its way in any more either.
    turn
      .pipe(
        finalize(() => {
          entered();
          ended();
        }),
      )
      .subscribe(kept);
    // Whoever holds the stream is looking at the thread for as long as they hold it (`thread-viewers.ts`).
    return watched(tenant, threadId, kept.asObservable());
  }

  /**
   * {@link persist}, one macrotask from now, and noted for {@link whenRunPersisted} from this moment: a
   * caller that follows the turn's end asks for the run's events before that macrotask has even begun.
   *
   * The thread's messages are taken now: the runtime has committed the turn by the time its stream ends,
   * and from then on the store may let go of the thread.
   */
  private persistLater(
    tenant: string,
    threadId: string,
    runId: string,
    agentId: string,
    events: BaseEvent[],
    startedAt: number,
    writer: RunEventWriter,
    given: readonly Message[],
    letGo: boolean,
  ): void {
    const history = this.historyAfter(threadId, runId, given);
    let settled!: () => void;
    const pending = new Promise<void>((resolve) => {
      settled = resolve;
    });
    persisting.set(runId, pending);
    const ofThread = persistingByThread.get(threadId) ?? new Map();
    ofThread.set(runId, pending);
    persistingByThread.set(threadId, ofThread);
    setTimeout(() => {
      void this.persist(
        tenant,
        threadId,
        runId,
        agentId,
        events,
        startedAt,
        writer,
        history,
        letGo,
      ).finally(() => {
        // Written or failed: either way nobody is left waiting for it.
        settled();
        if (persisting.get(runId) === pending) persisting.delete(runId);
        const left = persistingByThread.get(threadId);
        if (left?.get(runId) === pending) left.delete(runId);
        if (left?.size === 0) persistingByThread.delete(threadId);
      });
    }, 0);
  }

  private async persist(
    tenant: string,
    threadId: string,
    runId: string,
    agentId: string,
    events: BaseEvent[],
    startedAt: number,
    /** The turn's writer, which already holds `events`; without one all of them are written here. */
    writer?: RunEventWriter,
    history = this.historyAfter(threadId, runId),
    /** Whether the store had nothing of what was said before, while the rows do. */
    letGo = false,
  ): Promise<void> {
    threadOwners.set(threadId, tenant);
    const out =
      writer ??
      new RunEventWriter(this.database, {
        tenant,
        threadId,
        runId,
        agentId,
        startedAt,
      });
    if (!writer) for (const event of events) out.push(event);
    await out.finish(history?.messages, history?.dropped);
    if (!out.storedMore && !letGo) return;
    // The store had less of the thread than its rows do, which now have all of it: so does the store.
    try {
      await runAsTenant(tenant, () => this.loadStored(tenant, threadId, true));
    } catch (error) {
      console.error("thread hydration failed", threadId, loggable(error));
    }
  }

  /**
   * What the store holds of the thread as the turn `runId` ends, and which of the messages the turn was
   * `given` are gone because its agent dropped them. A turn the store did not take (superseded) dropped none.
   */
  private historyAfter(
    threadId: string,
    runId: string,
    given: readonly Message[] = [],
  ): { messages: Message[]; dropped: ReadonlySet<string> } | undefined {
    try {
      const messages = this.peekMessages(threadId);
      const taken = ɵGLOBAL_STORE
        .peek(threadId)
        ?.historicRuns.some((run: { runId: string }) => run.runId === runId);
      const kept = new Set(messages.map((message) => message.id));
      return {
        messages,
        dropped: new Set(
          taken
            ? given.map(({ id }) => id).filter((id) => !kept.has(id))
            : undefined,
        ),
      };
    } catch (error) {
      console.error("thread persistence failed", threadId, loggable(error));
      return undefined;
    }
  }

  /**
   * The thread's messages, unguarded by tenancy.
   *
   * `getThreadMessages` below is the guard, and a write-through belongs on the other side of it:
   * this reads the store the parent just committed to, for the tenant that owns it.
   */
  private peekMessages(threadId: string): Message[] {
    return super.getThreadMessages(threadId, storeScope(threadId));
  }

  /**
   * Load the calling tenant's stored threads back into the live store, once per tenant per process.
   *
   * Nothing calls this at boot: there is no frame at boot, and no single tenant whose threads they
   * are. It is awaited wherever a tenant first reaches a thread — every signed-in runtime request
   * (`mountCopilotRuntime`), a run, a trusted local continuation (`runContinuation`) and the local
   * platform's history read — in that tenant's frame, and the reads below are re-entered in that
   * frame explicitly. Row-level security decides what loads, and the query asks for the caller's own
   * stamp and `system`'s besides, so even a frame that reads across tenants (`platform`) could not
   * load somebody else's here; a frame that is not a person's loads nothing at all.
   *
   * Idempotent per tenant and safe under concurrent first requests: the promise is shared, so a
   * tenant's rows are read once. A load that fails is forgotten, so the next access tries again, and
   * a thread already holding runs in the store is never appended to a second time.
   *
   * With `threadId`, that conversation is there as well once this resolves ({@link restore}): whoever
   * reads one names it. The load brings back a person's newest only, and the store lets go of any.
   */
  async hydrate(threadId?: string): Promise<void> {
    const tenant = currentTenant();
    if (!isPersonTenant(tenant)) return;
    await this.loadTenant(tenant);
    if (threadId !== undefined && !clearedThreads.has(threadId))
      await this.restore(tenant, threadId);
  }

  /**
   * One conversation back in the store from its rows, when this process does not hold it: the store keeps
   * a thousand of them, and so many characters, for the whole deployment together, and lets go of the one
   * used longest ago. Without this it read as empty, and a turn in it was written back over its history.
   *
   * Unlike {@link loadTenant} this fails when the rows cannot be read: a conversation shown as empty, or
   * gone on with as if it were new, is worse than one that says it cannot be opened now.
   */
  private restore(tenant: string, threadId: string): Promise<void> {
    clearedThreads.delete(threadId);
    if (inMemory(threadId)) return Promise.resolve();
    const key = threadLoadKey(tenant, threadId);
    const pending = threadLoads.get(key);
    if (pending) return pending;
    const load = runAsTenant(tenant, async () => {
      // What it last said may still be on its way to the rows.
      await whenThreadPersisted(threadId);
      await this.loadStored(tenant, threadId);
    })
      .catch((error: unknown) => {
        console.error("thread hydration failed", threadId, loggable(error));
        throw new ThreadUnreadError();
      })
      .finally(() => threadLoads.delete(key));
    threadLoads.set(key, load);
    return load;
  }

  private loadTenant(tenant: string): Promise<void> {
    const pending = tenantLoads.get(tenant);
    if (pending) return pending;
    const load: Promise<void> = runAsTenant(tenant, () =>
      this.loadStored(tenant),
    ).catch((error: unknown) => {
      if (tenantLoads.get(tenant) === load) tenantLoads.delete(tenant);
      console.error("thread hydration failed", loggable(error));
    });
    tenantLoads.set(tenant, load);
    return load;
  }

  /**
   * The tenant's newest threads, or `threadId` alone, from the rows into the store. One held here already is
   * left as it is, unless it is to be read `anew` -- and then too while it has more than the rows that were
   * read: a turn has ended since, which sees to this itself once it is written.
   */
  private async loadStored(
    tenant: string,
    threadId?: string,
    anew = false,
  ): Promise<void> {
    const stored = await this.database
      .select({
        id: threads.id,
        tenantId: threads.tenantId,
        messages: threads.messagesSnapshot,
      })
      .from(threads)
      .where(
        and(
          or(eq(threads.tenantId, tenant), eq(threads.tenantId, SYSTEM_TENANT)),
          threadId === undefined ? undefined : eq(threads.id, threadId),
        ),
      )
      .orderBy(
        desc(sql`${threads.tenantId} = ${tenant}`),
        desc(threads.updatedAt),
      )
      .limit(LOAD_LIMIT);
    // Oldest first into the store, so its LRU order ends with the conversations used last.
    const loadable = stored
      .filter(
        (row) => row.tenantId === tenant || row.tenantId === SYSTEM_TENANT,
      )
      .reverse();
    for (let at = 0; at < loadable.length; at += LOAD_CHUNK) {
      const chunk = loadable.slice(at, at + LOAD_CHUNK);
      const ids = chunk.map((row) => row.id);
      const runs = await this.database
        .select({
          id: threadRuns.id,
          threadId: threadRuns.threadId,
          agentId: threadRuns.agentId,
          eventCount: threadRuns.eventCount,
          // No row in `thread_run_liveness` is a finished turn.
          status: threadRunLiveness.status,
          createdAt: threadRuns.createdAt,
        })
        .from(threadRuns)
        .leftJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
        .where(inArray(threadRuns.threadId, ids))
        .orderBy(asc(threadRuns.createdAt), asc(threadRuns.id));
      const runsOf = new Map<string, typeof runs>();
      for (const run of runs) {
        if (continuationInFlight(run)) continue;
        /*
         * A turn still being written is not history yet: it is live in the process running it, or its
         * process is gone and the restart sweep has not closed it (`recovery/interrupted-runs.ts`),
         * which hands it to `adoptClosedRun` once it has.
         */
        if (run.status === "running") continue;
        const list = runsOf.get(run.threadId) ?? [];
        list.push(run);
        runsOf.set(run.threadId, list);
      }
      /*
       * The store keeps a thread's latest turns only, a hundred of them, with all its messages. What was said
       * and done in the ones before those is not read: a long conversation's is many times what stays of it.
       */
      const most = ɵGLOBAL_STORE.ɵlimits.maxRunsPerThread || Infinity;
      const whole = new Set(ids);
      const latest = [...runsOf].flatMap(([id, list]) => {
        if (list.length <= most) return [];
        const kept = list.slice(-most);
        whole.delete(id);
        runsOf.set(id, kept);
        return and(
          eq(threadRunEvents.threadId, id),
          inArray(
            threadRunEvents.runId,
            kept.map((run) => run.id),
          ),
        );
      });
      const eventRows = await this.database
        .select({
          runId: threadRunEvents.runId,
          event: threadRunEvents.event,
        })
        .from(threadRunEvents)
        .where(or(inArray(threadRunEvents.threadId, [...whole]), ...latest))
        .orderBy(asc(threadRunEvents.runId), asc(threadRunEvents.seq));
      const eventsOf = new Map<string, BaseEvent[]>();
      for (const row of eventRows) {
        if (transient(row.event as BaseEvent)) continue;
        const list = eventsOf.get(row.runId) ?? [];
        list.push(row.event as BaseEvent);
        eventsOf.set(row.runId, list);
      }
      // No await from here to the end of the chunk: each thread is checked and filled in one go.
      for (const thread of chunk) {
        if (anew && !storeRunning(thread.id)) {
          const read = new Set((thread.messages as Message[]).map((m) => m.id));
          if (this.peekMessages(thread.id).every(({ id }) => read.has(id)))
            dropFromStore(thread.id);
        }
        this.replay(thread, runsOf.get(thread.id) ?? [], eventsOf);
      }
    }
  }

  /**
   * A turn the restart sweep has just closed, put into the conversation this process holds.
   *
   * Loading skips a turn that is still `running`, so one the sweep closes after its tenant was loaded
   * would not be in memory until the next restart. A tenant this process has not loaded needs
   * nothing: its first load reads the closed turn from the rows with the rest.
   */
  async adoptClosedRun(
    tenant: string,
    threadId: string,
    runId: string,
  ): Promise<void> {
    const loading = tenantLoads.get(tenant);
    if (!loading) return;
    await loading;
    await runAsTenant(tenant, async () => {
      const [thread] = await this.database
        .select({
          tenantId: threads.tenantId,
          messages: threads.messagesSnapshot,
        })
        .from(threads)
        .where(eq(threads.id, threadId))
        .limit(1);
      const [run] = await this.database
        .select({
          agentId: threadRuns.agentId,
          createdAt: threadRuns.createdAt,
          status: threadRunLiveness.status,
        })
        .from(threadRuns)
        .leftJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
        .where(eq(threadRuns.id, runId))
        .limit(1);
      if (!thread || !run || run.status === "running") return;
      const owner = threadOwners.get(threadId);
      if (owner !== undefined && owner !== thread.tenantId) return;
      threadOwners.set(threadId, thread.tenantId);
      const rows = await this.database
        .select({ event: threadRunEvents.event })
        .from(threadRunEvents)
        .where(eq(threadRunEvents.runId, runId))
        .orderBy(asc(threadRunEvents.seq));
      // Alone it would pass for the whole conversation.
      if (!inMemory(threadId)) return this.restore(tenant, threadId);
      const writer = ɵGLOBAL_STORE.getOrCreate(
        threadId,
        thread.tenantId === SYSTEM_TENANT
          ? ɵSERVER_THREAD_OWNER
          : thread.tenantId,
      );
      if (writer.historicRuns.some((held) => held.runId === runId)) return;
      ɵGLOBAL_STORE.appendRun(threadId, writer, {
        threadId,
        runId,
        agentId: run.agentId,
        parentRunId: writer.historicRuns.at(-1)?.runId ?? null,
        events: rows
          .map((row) => row.event as BaseEvent)
          .filter((event) => !transient(event)),
        messages: thread.messages as Message[],
        createdAt: run.createdAt.getTime(),
      });
    });
  }

  /**
   * One stored thread into the store and the index, unless this process already holds it.
   *
   * The entry is created before the runs are appended: the store's `appendRun` drops a run for a
   * thread it holds no entry for. A thread already holding runs (another tenant's load brought a
   * `system` thread in, or a turn landed first) is left as it is, so nothing is ever appended twice;
   * and one the index gives somebody else is not touched.
   */
  private replay(
    thread: { id: string; tenantId: string; messages: unknown[] },
    runs: readonly { id: string; agentId: string; createdAt: Date }[],
    eventsOf: ReadonlyMap<string, BaseEvent[]>,
  ): void {
    const owner = threadOwners.get(thread.id);
    if (owner !== undefined && owner !== thread.tenantId) return;
    threadOwners.set(thread.id, thread.tenantId);
    if (runs.length === 0) return;
    if ((ɵGLOBAL_STORE.peek(thread.id)?.historicRuns.length ?? 0) > 0) return;
    // The entry the runs are appended to: the store drops a run whose writer is no longer the entry.
    // A person's thread is theirs in the runtime's own scope too; `system`'s stays the server's.
    const writer = ɵGLOBAL_STORE.getOrCreate(
      thread.id,
      thread.tenantId === SYSTEM_TENANT
        ? ɵSERVER_THREAD_OWNER
        : thread.tenantId,
    );
    const snapshot = thread.messages as Message[];
    runs.forEach((run, index) => {
      ɵGLOBAL_STORE.appendRun(thread.id, writer, {
        threadId: thread.id,
        runId: run.id,
        agentId: run.agentId,
        parentRunId: runs[index - 1]?.id ?? null,
        events: eventsOf.get(run.id) ?? [],
        // appendRun hoists the LAST run's messages to the thread level;
        // earlier runs carry none, matching how a live run commits.
        messages: index === runs.length - 1 ? snapshot : [],
        createdAt: run.createdAt.getTime(),
      });
    });
  }

  /**
   * The thread's stored header, or null when this tenant holds no such thread.
   *
   * A database read rather than the in-memory store, because "does this conversation exist" is
   * asked across a restart: the store is cold until a run or the tenant's first access (`hydrate`)
   * puts the thread in it, while the row is the record. Row-level security is the scope, so another
   * tenant's thread answers null.
   */
  async storedThread(
    threadId: string,
  ): Promise<{ name: string | null; createdAt: Date } | null> {
    const [row] = await this.database
      .select({ name: threads.name, createdAt: threads.createdAt })
      .from(threads)
      .where(eq(threads.id, threadId))
      .limit(1);
    return row ? { name: row.name, createdAt: row.createdAt } : null;
  }

  /**
   * The runtime's local thread endpoints read these three synchronously, straight out of the shared
   * store. Each is filtered through the ownership index above, so what one tenant can list or open
   * in local mode is what that tenant's own runs and hydrations put there.
   */
  override listThreads(): InMemoryThread[] {
    const tenant = currentTenant();
    // The parent lists one owner's threads per call (see `storeScope`): asked once per owner of a
    // thread the index gives this tenant, and filtered by the index again.
    const owners = new Set<string>();
    for (const [threadId] of threadOwners)
      if (ownedBy(threadId, tenant)) owners.add(storeScope(threadId).ownerId);
    const listed = new Map<string, InMemoryThread>();
    for (const ownerId of owners)
      for (const thread of super.listThreads({ ownerId }))
        if (ownedBy(thread.id, tenant)) listed.set(thread.id, thread);
    return [...listed.values()].sort(
      (left, right) =>
        new Date(right.updatedAt).getTime() -
        new Date(left.updatedAt).getTime(),
    );
  }

  override getThreadMessages(threadId: string): Message[] {
    if (!ownedBy(threadId, currentTenant())) return [];
    return super.getThreadMessages(threadId, storeScope(threadId));
  }

  override getThreadEvents(threadId: string): BaseEvent[] {
    if (!ownedBy(threadId, currentTenant())) return [];
    return super.getThreadEvents(threadId, storeScope(threadId));
  }

  /**
   * Whether the caller may run on this thread id, asked by the runtime before a run starts. The
   * tenant index decides where it knows the thread — only its own tenant may write to it, never
   * `system`'s — and the parent's record where it does not. `claim` asks again against the row.
   */
  override isThreadAccessible(
    threadId: string,
    scope: LocalThreadEndpointScope,
  ): boolean {
    const owner = threadOwners.get(threadId);
    if (owner !== undefined)
      return isTenantFramed() && owner === currentTenant();
    return super.isThreadAccessible(threadId, scope);
  }

  /**
   * `/agent/:id/connect` replays a thread straight out of the shared store, by thread id alone — the
   * Bot in the path is not the thread's. Guarded the way the three reads above are: a thread this
   * tenant does not hold answers what an id nobody ever ran answers, a stream that completes empty.
   */
  override connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    const tenant = currentTenant();
    const { threadId } = request;
    const replay = () => {
      if (!ownedBy(threadId, tenant)) return EMPTY;
      // A reconnect replays what the thread said, not the heartbeats of a run (`transient`).
      return watched(
        tenant,
        threadId,
        super
          .connect({ ...request, ...storeScope(threadId) })
          .pipe(filter((event) => !transient(event))),
      );
    };
    if (inMemory(threadId)) return replay();
    return defer(() => runAsTenant(tenant, () => this.hydrate(threadId))).pipe(
      switchMap(replay),
      // Said on the stream: one that only breaks off reads in English, and an empty one as a new conversation.
      catchError((error: unknown) => {
        if (!(error instanceof ThreadUnreadError)) throw error;
        const { message } = error;
        return of({ type: EventType.RUN_ERROR, message } as BaseEvent);
      }),
    );
  }

  /**
   * Whether somebody else's thread is mid-turn is not this caller's to learn. A turn accepted here and
   * still on its way into the runtime (`enteringRuns`) counts as running: it is about to be. When no
   * local turn is active, falls back to fresh `thread_run_liveness` rows inside the caller's tenant
   * frame so multi-replica deployments share one authoritative running state (路线图 T-15).
   */
  override async isRunning(
    request: AgentRunnerIsRunningRequest,
  ): Promise<boolean> {
    const tenant = currentTenant();
    const owner = threadOwners.get(request.threadId);
    if (owner !== undefined && owner !== tenant && owner !== SYSTEM_TENANT)
      return false;
    if (owner !== undefined) {
      if (entering(request.threadId)) return true;
      if (
        await super.isRunning({ ...request, ...storeScope(request.threadId) })
      )
        return true;
    }
    if (!isTenantFramed()) return false;
    return this.isRemotelyRunning(request.threadId);
  }

  /**
   * Which of a person's messages reached a turn of their thread: asked by a page that never heard back
   * (`channels/taken.ts`). `since` is when the oldest was sent, by the page's clock.
   *
   * Read from what every turn records first, the messages it was given, so a turn that broke off, was
   * stopped or never began ({@link neverRuns}) answers as one that ended well does. A turn with a row and
   * no such record is one whose process went down in its first seconds: what it was given is not known.
   *
   * `arriving` are those of them that are here and not on record yet: {@link noteOnTheirWay} in this
   * process, and any not seen elsewhere while a turn of another replica has yet to record what it was given.
   */
  async tookMessages(
    threadId: string,
    ids: readonly string[],
    since: number,
  ): Promise<{
    running: boolean;
    taken: string[];
    unclear: boolean;
    arriving: string[];
  }> {
    // Read first: one that is settled while the rows are read is in them, or came to nothing.
    const tenant = currentTenant();
    const here = [...(onTheirWay.get(threadId) ?? [])].filter(
      (note) => note.tenant === tenant,
    );
    const mine = new Set<string | undefined>([
      ...(enteringRuns.get(threadId)?.keys() ?? []),
      storeOf(threadId)?.currentRunId,
    ]);
    const running = await this.isRunning({ threadId });
    await whenThreadPersisted(threadId);
    // Both columns hold their JSON as a string (the driver writes it so), or as itself.
    const event = sql`(${threadRunEvents.event} #>> '{}')::jsonb`;
    const given = sql<string>`jsonb_path_query(${event}, '$.input.messages[*].id') #>> '{}'`;
    const kept = sql<string>`jsonb_path_query((${threads.messagesSnapshot} #>> '{}')::jsonb, '$[*].id') #>> '{}'`;
    const started = and(
      eq(threadRunEvents.threadId, threadId),
      // The first thing a turn records, with room for a note written ahead of it.
      lt(threadRunEvents.seq, 4),
      sql`${event} ->> 'type' = ${EventType.RUN_STARTED}`,
    );
    const staleSecs = Math.max(1, this.livenessStaleMs / 1000);
    const [inRuns, inThread, unrecorded] = await Promise.all([
      this.database.select({ id: given }).from(threadRunEvents).where(started),
      this.database
        .select({ id: kept })
        .from(threads)
        .where(eq(threads.id, threadId)),
      this.database
        .select({
          id: threadRuns.id,
          live: sql<boolean>`coalesce(${threadRunLiveness.status} = 'running' and ${threadRunLiveness.heartbeatAt} > now() - make_interval(secs => ${staleSecs}), false)`,
        })
        .from(threadRuns)
        .leftJoin(threadRunLiveness, eq(threadRunLiveness.runId, threadRuns.id))
        .where(
          and(
            eq(threadRuns.threadId, threadId),
            // The page's clock is not this one.
            gt(threadRuns.createdAt, new Date(since - 10 * 60_000)),
            sql`${threadRuns.id} not like 'ap-local-%'`,
            sql`not exists (${this.database
              .select({ one: sql`1` })
              .from(threadRunEvents)
              .where(and(started, eq(threadRunEvents.runId, threadRuns.id)))})`,
          ),
        ),
    ]);
    const seen = new Set([...inRuns, ...inThread].map(({ id }) => id));
    // What a turn of this process was given is known here (`here`); of another's only that it has begun.
    const begunElsewhere = unrecorded.some(
      ({ live, id }) => live && !mine.has(id) && !runIsLive(threadId, id),
    );
    const arriving = ids.filter(
      (id) =>
        !seen.has(id) &&
        (begunElsewhere || here.some((note) => note.ids.has(id))),
    );
    return {
      // One whose agent is still being got ready is about to run, whether or not it was asked about. A note
      // may outlive its turn (the response nobody reads any more), so only one that is not on record counts.
      running:
        running ||
        arriving.length > 0 ||
        here.some((note) => [...note.ids].some((id) => !seen.has(id))),
      taken: ids.filter((id) => seen.has(id)),
      // One that is running has written nothing yet: it will have by the next time it is asked. Another
      // that went down is no clearer for it.
      unclear: running
        ? unrecorded.some(({ live, id }) => !live && !runIsLive(threadId, id))
        : unrecorded.length > 0,
      arriving,
    };
  }

  /**
   * The files of a message whose turn ended before it began. The message stays in the thread, and nobody
   * asked its agent, which is where files are otherwise marked as sent: unmarked, the sweep takes them a day
   * later (`scripts/cull-staged-attachments.ts`) from under a message that still shows them.
   */
  private async keepItsFiles(
    tenant: string,
    { threadId, messages }: AgentRunnerRunRequest["input"],
  ): Promise<void> {
    const last = messages.at(-1);
    const ids = last?.role === "user" ? attachmentIdsIn(last.content) : [];
    if (ids.length === 0) return;
    await runAsTenant(tenant, () =>
      markAttachmentsSent(this.database, { actorId: tenant, threadId }, ids),
    ).catch((error) =>
      console.error("files of an unstarted turn not kept", loggable(error)),
    );
  }

  /**
   * For a caller that is done with its own thread, whatever became of the turn on it: ends a turn still
   * going there, and resolves once none is and what the last one said is written. True then, false when
   * `waitMs` passed first; a turn still on its way in is refused on arrival even after that.
   *
   * A stop answers at once and the stopped turn still writes the thread as it ends, and a stop asked while
   * the turn was on its way in stopped nothing. Whoever deletes the thread waits for this first. Turns on
   * another replica are not reached.
   */
  async windDown(threadId: string, waitMs = 30_000): Promise<boolean> {
    const end = Date.now() + waitMs;
    const theirs = () => {
      const owner = threadOwners.get(threadId);
      return owner !== undefined && owner !== currentTenant();
    };
    while (!theirs() && (entering(threadId) || storeRunning(threadId))) {
      if (entering(threadId)) givenUp.add(threadId);
      else await super.stop({ threadId, ...storeScope(threadId) });
      if (Date.now() >= end) return false;
      await Bun.sleep(100);
    }
    await whenThreadPersisted(threadId);
    return true;
  }

  /**
   * Takes the caller's own thread out of this process's memory, for whoever has deleted its row: the
   * runtime answers reads and replays from here. Left alone while a turn is on it. As in
   * {@link clearThreads} the ownership entry stays, so nobody else can take the id.
   *
   * Again once a load still on its way is through: it may have read the row before it was deleted.
   */
  forget(threadId: string): void {
    if (!isTenantFramed()) return;
    const tenant = currentTenant();
    const drop = () => {
      if (threadOwners.get(threadId) !== tenant) return;
      if (entering(threadId) || storeRunning(threadId)) return;
      dropFromStore(threadId);
    };
    drop();
    void tenantLoads.get(tenant)?.then(drop);
    void threadLoads
      .get(threadLoadKey(tenant, threadId))
      ?.then(drop, () => undefined);
  }

  /**
   * Stopping a turn is a write on the thread, so it takes the write scope: a thread the index gives
   * another tenant (`system` included), or asked outside any frame, answers "no active run", as an
   * unknown one does. A thread the index does not know yet is left to the parent, which is what a
   * local continuation's own cancellation stops before its write-through lands.
   *
   * A turn still on its way in (`enteringRuns`) is stopped too, before it begins (`stream`). So is one whose
   * request is not through to this process yet, when the stop names its run: "no active run" is the answer
   * then. One that would have stood back for another turn and waited is over as well.
   *
   * When no local run was stopped and `thread_run_liveness` reports a fresh running turn on another
   * replica for this tenant, broadcasts `xiongbao_run_stop` over PostgreSQL NOTIFY (路线图 T-15). The
   * broadcast names no run, so a stop that does is sent only for a turn that is that run.
   */
  override async stop({
    keepOwn,
    ...request
  }: AgentRunnerStopRequest & {
    /** Leaves what the person does through their own sign-in ({@link stopTenant}). */
    keepOwn?: boolean;
  }): Promise<boolean | undefined> {
    const owner = threadOwners.get(request.threadId);
    if (owner !== undefined && (!isTenantFramed() || owner !== currentTenant()))
      return false;
    const { threadId, runId } = request;
    const stoppedEntering =
      isTenantFramed() &&
      stopEntering(threadId, currentTenant(), { runId, keepOwn });
    if (keepOwn && threadSignIns.get(threadId) === "own")
      return stoppedEntering;
    if (runId && isTenantFramed() && !runIsLive(threadId, runId))
      stopAhead(runId, currentTenant(), threadId);
    // Its agent may still be getting ready. A page that lost its connection names no run.
    const stoppedOnItsWay =
      !keepOwn && isTenantFramed()
        ? [...(onTheirWay.get(threadId) ?? [])].filter(
            (note) =>
              note.tenant === currentTenant() &&
              !note.here &&
              (!runId || note.runId === runId),
          )
        : [];
    for (const note of stoppedOnItsWay) note.stopped = true;
    const stoppedLocally = await super.stop({
      ...request,
      ...storeScope(request.threadId),
    });
    if (stoppedLocally) return stoppedLocally;
    if (isTenantFramed() && this.remoteStopPublisher) {
      if (await this.isRemotelyRunning(threadId, undefined, runId)) {
        const stoppedThere = await this.remoteStopPublisher({
          tenantId: currentTenant(),
          threadId: request.threadId,
          ...(keepOwn ? { accessLost: "account" as const } : {}),
        });
        return stoppedThere || stoppedEntering;
      }
    }
    return stoppedLocally || stoppedEntering || stoppedOnItsWay.length > 0;
  }

  /**
   * 接收来自其他副本的 `xiongbao_run_stop` 通知并在本副本内中止对应轮次（路线图 T-15）。
   * 仅作用于本副本已登记且归属 `tenantId` 的活跃线程，绝不回环广播。
   */
  async stopFromRemote({
    tenantId,
    threadId,
    accessLost,
  }: RunStopSignal): Promise<boolean> {
    // 断开的那个副本只记得自己那边的：这边该停的也从此算断开了，账号马上又恢复了也一样。
    if (accessLost) endRunsAtCut(tenantId);
    if (threadOwners.get(threadId) !== tenantId) return false;
    if (!storeRunning(threadId) && !entering(threadId)) return false;
    const keepOwn = accessLost === "account";
    const stop = async () => {
      const stoppedEntering = stopEntering(threadId, tenantId, { keepOwn });
      if (keepOwn && threadSignIns.get(threadId) === "own")
        return stoppedEntering;
      const running = await runAsTenant(tenantId, () =>
        super.stop({ threadId, ...storeScope(threadId) }),
      );
      return Boolean(running) || stoppedEntering;
    };
    return accessLost ? stoppingForLostAccess(stop) : stop();
  }

  /**
   * 停下一个租户正在跑的每一轮：聊天、看板和定时任务都经过这里。熊宝账号停用时用，对话留着，只是不再往下跑。
   *
   * 本副本的看内存（还没写下存活行的也算），别的副本的看 `thread_run_liveness`，再各走一遍 {@link stop}。
   * 别的副本上还没写下存活行的，这里停不到；每一轮开跑时和跑着时会自己问（`stream` 里的 `stopIfRevoked`），
   * 所以要先停人、再来停这些。
   * 答停下了几轮。
   *
   * `keepOwn`：只断开熊宝账号这条登录的路时用，凭原来的登录跑着的（{@link threadSignIns}）留下，看不出来的一样停。
   * 还在进来的先记着，它是凭哪种登录来的要等它到了才知道（{@link EnteringTurn}）。
   * 别的副本上的是凭哪种登录跑的，只有它那边知道：把为什么停一起传过去，由它自己看（{@link stopFromRemote}）。
   */
  async stopTenant(
    tenantId: string,
    { keepOwn = false }: { keepOwn?: boolean } = {},
  ): Promise<number> {
    return runAsTenant(tenantId, async () => {
      const running = new Set<string>();
      for (const [threadId, owner] of threadOwners)
        if (
          owner === tenantId &&
          (storeRunning(threadId) || entering(threadId))
        )
          running.add(threadId);
      // 新对话还没写进库，归属表里查不到它的主人：还在进来的，看是谁带进来的。
      for (const [threadId, turns] of enteringRuns)
        if ([...turns.values()].some(({ tenant }) => tenant === tenantId))
          running.add(threadId);
      const staleSecs = Math.max(1, this.livenessStaleMs / 1000);
      const rows = await this.database
        .selectDistinct({ threadId: threadRuns.threadId })
        .from(threadRunLiveness)
        .innerJoin(threadRuns, eq(threadRuns.id, threadRunLiveness.runId))
        .where(
          and(
            eq(threadRunLiveness.tenantId, tenantId),
            eq(threadRunLiveness.status, "running"),
            gt(
              threadRunLiveness.heartbeatAt,
              sql`now() - make_interval(secs => ${staleSecs})`,
            ),
          ),
        );
      const stopped = await Promise.all([
        ...[...running].map((threadId) =>
          stoppingForLostAccess(() => this.stop({ threadId, keepOwn })),
        ),
        ...rows
          .filter(({ threadId }) => !running.has(threadId))
          .map(({ threadId }) =>
            this.remoteStopPublisher?.({
              tenantId,
              threadId,
              accessLost: keepOwn ? "account" : "all",
            }),
          ),
      ]);
      return stopped.filter(Boolean).length;
    });
  }

  /**
   * `/threads/clear`: the caller's own conversations out of the in-memory store, and nobody else's.
   *
   * The inherited method empties the whole process-wide store — every tenant's live history and
   * connect replay, for whoever pressed Clear. Like it, this touches memory only (the stored rows
   * are the record and stay), and takes the write scope: a thread the index gives exactly this
   * tenant, not `system`'s. The ownership entries stay, so a cleared id is still this tenant's and
   * nobody else can take it. Outside a frame nothing is cleared.
   *
   * One with a turn running stays, as in the inherited method: taken out, what the turn says would have
   * nowhere to go. So does one with a turn on its way in: it is being gone on with. A cleared one that is
   * gone on with is whole again, as its rows are.
   */
  override clearThreads(): void {
    if (!isTenantFramed()) return;
    const tenant = currentTenant();
    for (const [threadId, owner] of threadOwners)
      if (owner === tenant && !storeRunning(threadId) && !entering(threadId)) {
        dropFromStore(threadId);
        clearedThreads.add(threadId);
      }
  }
}
