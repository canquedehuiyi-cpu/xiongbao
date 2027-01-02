/**
 * Delivering a hop: running the Bot that was addressed, and putting its answer in the conversation.
 *
 * The other half of `handoff.ts`. Deciding happens inside somebody's run and has to be quick and
 * fail closed; delivering is a whole agent turn against a model, and it has to survive the pod it
 * started on. So the two are separated by the queue rather than by a function call.
 *
 * CLAIMED, NOT ASSIGNED. Any replica may take any hop, which is what makes this work on a cluster
 * where the Bot being addressed is very unlikely to be on the pod that addressed it. The lease is
 * renewed for as long as the run takes, because a run is minutes and a lease that lapses mid-answer
 * hands the same hop to a second replica and bills for it twice.
 */
import {
  type AuditInitiator,
  type AuditStore,
  recordAuditEvent,
} from "../audit";
import { cutAtCodeUnits } from "../channels/text";
import { CONSENT_DUE_MESSAGE } from "../legal/gate";
import {
  assertPersonTenant,
  runAsTenant,
  runWaitingAsTenant,
  TenantContextError,
} from "../tenant/context";
import {
  stoppedInQueue,
  withQueuedSignIn,
  withWorkSignIn,
} from "../tenant/sign-in-frame";
import { VOIDED_REASON } from "../tenant/voided";
import { HANDED_ON } from "../threads/called-off";
import { conversationBusy, steadyRunId } from "../threads/one-at-a-time";
import { untilRecorded } from "../threads/stopped-runs";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../work/queue";
import { QUEUED_CUT_REASON } from "../xiongbao-account/sign-in";
import {
  HOP_OF_CHANGED_COMPUTER,
  TURN_OF_REMOVED_COMPUTER,
} from "./acp/account-cut";
import { isEndpointRefusal } from "./endpoint";
import { HANDOFF_KIND, handoffRunId } from "./handoff";
import {
  BotPausedError,
  voidedAt,
  voidedWhy,
  whyNotRun,
  workVoided,
} from "./lifecycle";

/** What a hop carries, as `handoff.ts` wrote it. */
export type HandoffWork = {
  fromBotId: string;
  toBotId: string;
  actorId: string;
  threadId: string;
  runId: string;
  depth: number;
  /** What started the original run, preserved across queued delivery and relay hops. */
  initiator?: AuditInitiator;
  /** When the person allowed this hop, where they were asked. It may have waited its turn since. */
  allowedAt?: string;
  task: string;
  constraints?: string;
  expecting?: string;
  /** The asking Bot's display name, for the line a person reads. Absent falls back to its id. */
  fromName?: string;
  /** The addressed Bot's display name, for the same reason. */
  toName?: string;
  /**
   * Where the answer belongs, when it is not the addressed Bot's own conversation.
   *
   * Set on the one kind of hop that goes backwards: telling the asking Bot, in the conversation the
   * person is actually watching, that the Bot it asked never answered. That conversation belongs to
   * the asking Bot, which is why it can speak in it at all.
   */
  answerIn?: string;
  /**
   * What the Bot that was asked said, word for word, on a hop carrying it home.
   *
   * Present, the hop writes these words into `answerIn` as that Bot's own message (`fromBotId` is
   * the Bot that said them) and no model runs. Absent on a relay queued before this existed, which
   * is delivered the old way, by running the asking Bot on `task`.
   */
  answer?: string;
  /**
   * Which answer this is, when it was not the hop's own: the same words said about a second step are a
   * second line where they are told, and the same answer told again is not.
   */
  answerId?: string;
  /** `answer` is this server's own words of how that Bot's work ended, which are known by this id in a group. */
  fixed?: string;
};

export type HandoffDelivery = {
  /**
   * Run the addressed Bot against the conversation, and resolve when its turn is on record.
   *
   * Rejecting means the hop did not happen and is worth another go. Resolving means it did, whatever
   * the Bot said: a Bot that answers "I could not find that" has answered, and retrying would ask it
   * the same question again and bill for the same non-answer.
   *
   * Resolves with what the Bot said, because its turn runs in a scratch thread nobody is shown:
   * the words it comes back with exist for the relay or not at all. Null means a turn of nothing
   * but tool calls, which is a turn that happened and nothing worth carrying back.
   */
  deliver: (input: {
    work: HandoffWork;
    /** The message the addressed Bot sees, already attributed by the deployment. */
    message: string;
    /**
     * The one line of it that belongs in the transcript, if any.
     *
     * TWO TEXTS, because they have two readers. The model needs the envelope: who is asking, the
     * task, its constraints, what a good answer looks like, and an instruction about who to write
     * for. A person scrolling their conversation with the addressed Bot needs to know why it
     * suddenly said something, in one sentence. Persisting the envelope puts a paragraph of
     * machine instructions in their transcript, in a bubble that looks like something they wrote.
     *
     * Absent means nothing is kept, which is right for a Bot going back to its own conversation to
     * report a failure: what it says already explains why it spoke, and the instruction that made it
     * speak is addressed to a model.
     */
    shown?: string;
    /** The signed statement of the run it is starting, carrying its depth. */
    assertion: string;
    /** When it was handed on: a pause of the addressed Bot's from before then is not about it. */
    sentAt?: Date;
    /** The run id to ask for. The same for each try that found the conversation busy. */
    runId?: string;
    /** Whether the hop is still this runner's, asked again once it has waited for the conversation. */
    stillDue?: () => Promise<boolean>;
  }) => Promise<{
    answer: string | null;
    /** An external employee's: nobody else's try does this work again while its turn is open. */
    external?: boolean;
    /** It is still at it: `answer` says so, and is not what came of the work. */
    waiting?: boolean;
    /** It ended before it was done. */
    cutShort?: boolean;
    /** What went wrong, where `answer` says so: an external employee's. Anybody else's is thrown. */
    error?: unknown;
  }>;
};

export type HandoffRunReport = {
  delivered: string[];
  skipped: { key: string; reason: string }[];
};

/**
 * How often a claim is refreshed while a hop is being delivered.
 *
 * Comfortably inside the lease, because a renewal that lands after it has lapsed is not a renewal:
 * the item has already gone to somebody else, and this one is now the second replica running it.
 */
const RENEW_EVERY_MS = 20_000;

/**
 * The waits between tries of a hop whose conversation is busy: five seconds, doubling, never more
 * than a minute. The delivery has already waited up to `BUSY_WAIT_MS` for it each time.
 */
const BUSY_RETRY_FIRST_MS = 5_000;
const BUSY_RETRY_MAX_MS = 60_000;

/** An answer for somebody whose account is disabled is looked at again this often; their return says so too. */
const OUT_RETRY_MS = 10 * 60_000;

/**
 * An answer already given, only to be written where it was asked: no model runs. What was said before its
 * person's account was disabled was done, so it is not void with what was still to do. It waits until they
 * are back (`answersGoingHome`, tenant/void-waiting.ts).
 */
const goesHome = (work: HandoffWork): boolean =>
  Boolean(work.answerIn && work.answer);

/**
 * How long a hop that is over is kept before it is dropped.
 *
 * Long past the point where its key still has to stop a duplicate — that is the asking run's own
 * lifetime, minutes — and short enough that this table holds about a day of work rather than all of
 * it. Both the finished ones and the ones that ran out of attempts: the second is a terminal state
 * somebody can query, and a day is long enough to query it in.
 */
const REAP_OLDER_THAN_MS = 24 * 60 * 60 * 1_000;
/**
 * And when its work was asked for. A step that waits for a computer carries that itself, and one a person
 * allows counts from then. It is read while the addressed Bot's turn may go on with nobody having come back to
 * it, which is as long as a question to them stays open: nothing ends one, so far longer than any is left.
 */
const HANDED_ON_KEPT_MS = 90 * 24 * 60 * 60 * 1_000;

/** When a hop is looked at again whose work ended only just now, and is being brought home (`alreadyAtIt`). */
const SOON_MS = 15_000;

/** Why work an external employee had from an earlier try goes no further, its person having paused it since. */
const PAUSED_SINCE = "这件活停了，不会自己接着做。做没做完请先核对。";

/** How a hop is given up on, for the work it was for (`givenUpAfter`). */
export type GivenUp = {
  /** The last of its tries was at that work here, as the hop was given up. */
  atWork: boolean;
  /** Its employee was paused: work that is not over goes on once it is not, and of a try that went wrong that is why. */
  paused?: boolean;
};

/** What became of a hop that is given up (`givenUpAfter`). */
export type GivenUpAs =
  | "said"
  | "done"
  | "soon"
  | "open"
  | { why: string }
  | false;

/**
 * The queue's key of a hop's answer going home. Outside the run's fan-out prefix and keyed on the hop, for
 * the same two reasons as the notice of one that failed: a relay is not a Bot this run asked for, and one
 * run may legally ask the same Bot two different things.
 */
export const relayKey = (hopKey: string) => `relay:${hopKey}`;

export function createHandoffRunner(options: {
  queue: WorkQueue;
  delivery: HandoffDelivery;
  /** Who this replica is, for the lease. */
  owner: string;
  /** How the deployment signs what the addressed Bot's run is. */
  sign: (work: HandoffWork, claim: { key: string; owner: string }) => string;
  auditStore: AuditStore;
  /** How long a claim lasts before anything may take it back. */
  leaseMs?: number;
  /** How many hops one sweep will take. */
  limit?: number;
  /** After how many tries a hop is given up on. Told to `claim` as well as gating the notice. */
  maxAttempts?: number;
  /**
   * Why a hop waiting on a busy conversation is no longer wanted there, or null while it is.
   *
   * A busy conversation is waited out for as long as it takes, so something has to say when there
   * is no longer anything to wait for: the conversation was deleted, or the Bot that would speak in
   * it was. Answered only from positive evidence; a conversation it cannot place is waited for.
   */
  answerGone?: (work: HandoffWork) => Promise<string | null>;
  /**
   * Whether an answer going home goes to a group others are in. There it is void with the rest once its
   * person's account was disabled (`answersGoingHome`, tenant/void-waiting.ts).
   */
  answerIsShared?: (work: HandoffWork) => Promise<boolean>;
  /** A try that is void before it began: the card of one that was put back to wait says so. */
  putBackIsVoid?: (userId: string, runId: string) => Promise<void>;
  /**
   * Whether the external employee a hop is for works on a computer that was removed, or was another
   * account's, since the hop (`key`) was offered: it is not begun there, nor again, paired anew or not.
   */
  computerChanged?: (work: HandoffWork, key: string) => Promise<boolean>;
  /**
   * What to say where a hop (`key`) is tried again though the external employee it is for had the work from an
   * earlier try (one of the runs `runIds`), its server having gone in between: the same work is not given
   * out twice, and its answer comes home from the turn that has it (`runId`). No text: it is home already, or
   * its person had its card end or go on, `why` where the hop ends for that. `soon`: it ended only just now, and
   * whoever followed it may be about to say how. Null: the work is to be given out.
   */
  alreadyAtIt?: (
    work: HandoffWork,
    runIds: string[],
    key: string,
  ) => Promise<
    { runId: string; text: string; why?: string | undefined } | "soon" | null
  >;
  /**
   * Ends a hop (`key`) whose work goes on, and puts on its way what is said of that (`text`), in one step: what
   * comes of it is owed by the run `runId` from then on. False: the hop was not ours any more. Absent: the two
   * are done one after the other.
   */
  endsOwing?: (input: {
    work: HandoffWork;
    key: string;
    owner: string;
    runId: string;
    text: string;
  }) => Promise<boolean>;
  /**
   * Brings home what came of an external employee's work (at the try `runId`): all of it goes this one way,
   * whichever server saw it end, so that it is said once. False: it had no such work.
   */
  comesBack?: (input: {
    actorId: string;
    runId: string;
    text: string;
  }) => Promise<boolean>;
  /**
   * The same of a hop (`key`) that is given up (`why`), for the work of its tries (the runs `runIds`), which
   * another server may have seen end too. `done`: that work was done all the same. `soon`: as for
   * `alreadyAtIt`. `open`: it is not over, where that is to be left (`paused`). `why`: its person had its card
   * end or go on, which is why it is over. False: nobody but the hop says what became of it.
   */
  givenUpAfter?: (
    work: HandoffWork,
    runIds: string[],
    key: string,
    why: string,
    how: GivenUp,
  ) => Promise<GivenUpAs>;
  /**
   * The same of a hop whose last try went wrong, where its person cancelled its card meanwhile, gave it to another,
   * or has it there: it is not that nobody answered. Null: nothing of the kind.
   */
  overOnItsCard?: (
    work: HandoffWork,
    runIds: string[],
    key: string,
  ) => Promise<{ handedIn: boolean; why?: string } | null>;
  /** The first wait after a busy conversation, doubled each time up to `BUSY_RETRY_MAX_MS`. */
  busyRetryFirstMs?: number;
  /**
   * How often a claim is refreshed. Comfortably inside the lease.
   *
   * Injectable so the thing it protects against can be driven in a test in milliseconds rather than
   * in minutes. What it protects against is a batch whose tail expires while its head is delivering,
   * which is a matter of one duration outrunning another and does not care about the scale.
   */
  renewEveryMs?: number;
  /**
   * The queue moved for a hop: finished, released for another try, or dropped. Told after the row
   * changed, with the relay already queued, so the conversation that asked can be told what it is
   * waiting on now. The delivery's own busy signal fires inside the run, while the row still says
   * the hop is in flight, so it cannot be the one that says it is over. Best-effort: never thrown.
   */
  onSettled?: (work: HandoffWork) => Promise<void>;
  /**
   * Says in the conversation that asked that a hop queued before its person's 熊宝 account was cut, or
   * before its computer changed, was given up. False: that conversation is mid-run, and the hop
   * waits to be given up until it is not.
   */
  sayStopped?: (line: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    /** Absent where the account was cut. */
    text?: string;
    /** Who the hop was for. */
    handedTo?: string;
  }) => Promise<boolean>;
}) {
  const {
    queue,
    delivery,
    owner,
    sign,
    auditStore,
    leaseMs = 60_000,
    limit = 5,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    renewEveryMs = RENEW_EVERY_MS,
    busyRetryFirstMs = BUSY_RETRY_FIRST_MS,
    answerGone,
    answerIsShared,
    putBackIsVoid,
    computerChanged,
    alreadyAtIt,
    endsOwing,
    comesBack,
    givenUpAfter,
    overOnItsCard,
    onSettled,
    sayStopped,
  } = options;

  /**
   * The hop recorded as never delivered, and over. The row a person's unanswered question ends on,
   * so it says why in words: never a silent drop.
   */
  const notDelivered = async (
    report: HandoffRunReport,
    work: HandoffWork,
    item: { key: string; attempts: number },
    reason: string,
    startedAt?: number,
  ) => {
    // Kept on the row, which is how the Bot's activity tells it from one that was delivered.
    await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner, reason });
    report.skipped.push({ key: item.key, reason });
    await settled(work);
    await recordAuditEvent(auditStore, {
      eventType: "agent.handoff_failed",
      targetType: "agent",
      targetId: work.toBotId,
      ...(work.actorId ? { actorUserId: work.actorId } : {}),
      initiator: { kind: "handoff", id: work.fromBotId },
      payload: {
        bot: work.fromBotId,
        from: work.fromBotId,
        to: work.toBotId,
        run: work.runId,
        attempt: item.attempts,
        reason: `not delivered: ${reason}`,
        final: true,
        ...(startedAt === undefined ? {} : { ms: Date.now() - startedAt }),
      },
    });
  };

  /** What came of an external employee's work at the `nth` try of a hop, on its way home. Never thrown. */
  const bringsHome = async (
    work: HandoffWork,
    key: string,
    nth: number,
    text: string,
  ): Promise<boolean> => {
    try {
      return (
        (await comesBack?.({
          actorId: work.actorId,
          runId: handoffRunId(key, nth),
          text,
        })) ?? false
      );
    } catch (failure) {
      console.warn("Could not bring home what came of a hop.", failure);
      return false;
    }
  };

  /** The runs of the first `tries` tries of a hop, oldest first. */
  const runsOf = (key: string, tries: number) =>
    Array.from({ length: tries }, (_, before) => handoffRunId(key, before + 1));

  /** What became of a hop's work is on its way home, or said (`givenUpAfter`). False: nobody else says it. */
  const workGoesHome = async (
    work: HandoffWork,
    key: string,
    tries: number,
    why: string,
    how: GivenUp,
  ): Promise<GivenUpAs> => {
    if (work.answerIn || tries === 0) return false;
    try {
      return (
        (await givenUpAfter?.(work, runsOf(key, tries), key, why, how)) ?? false
      );
    } catch (failure) {
      console.warn("Could not bring home that a hop was stopped.", failure);
      return false;
    }
  };

  /** Put back, uncounted: its work ended just now, and whoever followed it may be about to say how. */
  const lookedAtSoon = async (
    report: HandoffRunReport,
    item: { key: string },
  ) => {
    await queue.release({
      kind: HANDOFF_KIND,
      key: item.key,
      owner,
      delayMs: SOON_MS,
      uncounted: true,
    });
    report.skipped.push({
      key: item.key,
      reason: "its work is over, and is being brought home",
    });
  };

  const wasDelivered = async (work: HandoffWork, startedAt: number) => {
    await settled(work);
    await recordAuditEvent(auditStore, {
      eventType: "agent.handoff_delivered",
      targetType: "agent",
      targetId: work.toBotId,
      ...(work.actorId ? { actorUserId: work.actorId } : {}),
      initiator: { kind: "handoff", id: work.fromBotId },
      payload: {
        // See the same key on `agent.handoff_offered`: the Audit screen's Bot column reads
        // `payload.bot`, so a row without it names no Bot.
        bot: work.fromBotId,
        from: work.fromBotId,
        to: work.toBotId,
        run: work.runId,
        depth: work.depth,
        ms: Date.now() - startedAt,
      },
    });
  };

  /** Ends a hop that is given up (`why`) as what became of its work has it (`workGoesHome`). */
  const givenUp = async (
    report: HandoffRunReport,
    work: HandoffWork,
    item: { key: string; attempts: number },
    why: string,
    home: GivenUpAs,
    startedAt?: number,
  ) => {
    if (home === "soon") return lookedAtSoon(report, item);
    if (home !== "done") {
      const reason = typeof home === "object" ? home.why : why;
      return notDelivered(report, work, item, reason, startedAt);
    }
    // Nothing of it was stopped: it reads as the work it is.
    await queue.finish({
      kind: HANDOFF_KIND,
      key: item.key,
      owner,
      reason: null,
    });
    report.delivered.push(work.toBotId);
    await wasDelivered(work, startedAt ?? Date.now());
  };

  /**
   * A hop its person's 熊宝 account was cut on, or whose computer changed, waiting or being answered: said
   * where it was asked, and over. While that conversation is mid-run it waits to be said. False: neither.
   * `wentWrong`: after a try that did, not before one.
   */
  const givenUpAtCut = async (
    report: HandoffRunReport,
    work: HandoffWork,
    item: { key: string; attempts: number },
    tenant: string,
    wentWrong?: { startedAt?: number },
  ): Promise<boolean> => {
    const startedAt = wentWrong?.startedAt;
    const cut = await stoppedInQueue(tenant);
    let changed = false;
    try {
      if (!cut && !work.answerIn)
        changed = (await computerChanged?.(work, item.key)) ?? false;
    } catch (error) {
      console.warn("Could not ask whether a hop's computer changed.", error);
      // After a try, whatever went wrong is dealt with as ever: it is asked again before the next one.
      if (wentWrong) return false;
      // Nothing begins without an answer, and the other hops claimed with this one do not wait for it.
      const reason =
        error instanceof Error ? error.message : "could not be looked up";
      await queue.release({
        kind: HANDOFF_KIND,
        key: item.key,
        owner,
        delayMs: busyRetryFirstMs,
        reason,
        uncounted: true,
      });
      report.skipped.push({ key: item.key, reason });
      return true;
    }
    const why = cut
      ? QUEUED_CUT_REASON
      : changed
        ? // Begun before, as far as anybody can tell: some of it may be done.
          item.attempts > 1 || startedAt !== undefined
          ? HOP_OF_CHANGED_COMPUTER
          : TURN_OF_REMOVED_COMPUTER
        : undefined;
    if (!why) return false;
    const atWork = startedAt !== undefined;
    const home = await workGoesHome(
      work,
      item.key,
      atWork ? item.attempts : item.attempts - 1,
      why,
      { atWork },
    );
    if (home) {
      await givenUp(report, work, item, why, home, startedAt);
      return true;
    }
    const said = await sayStopped?.({
      tenantId: tenant,
      threadId: work.threadId,
      // A notice is the asking Bot's to say already; a hop is said by the Bot that asked.
      agentId: work.answerIn ? work.toBotId : work.fromBotId,
      id: `handoff-cut-${item.key}`,
      ...(why === QUEUED_CUT_REASON
        ? {}
        : { text: why, handedTo: work.toBotId }),
    }).catch((error: unknown) =>
      console.warn("Could not say that a hop was stopped.", error),
    );
    if (said === false) {
      await queue.release({
        kind: HANDOFF_KIND,
        key: item.key,
        owner,
        delayMs: busyRetryFirstMs,
        reason: why,
        // A first try that did begin stays counted, or the next claim would say that nothing had.
        uncounted: startedAt === undefined || item.attempts > 1,
        // Its run is not to be taken for one that never was (`putBackIsVoid`).
        ...(startedAt === undefined ? {} : { payload: { begun: true } }),
      });
      report.skipped.push({ key: item.key, reason: why });
    } else await notDelivered(report, work, item, why, startedAt);
    return true;
  };

  const waitForThem = async (report: HandoffRunReport, key: string) => {
    await queue.release({
      kind: HANDOFF_KIND,
      key,
      owner,
      delayMs: OUT_RETRY_MS,
      uncounted: true,
    });
    report.skipped.push({ key, reason: "its person's account is disabled" });
  };

  /**
   * Its person's account was disabled since the hop was accepted, back by now or not, and it was asked in a
   * group others are in: the answer is not posted there, as one that was queued by then is not.
   */
  const offInGroup = async (work: HandoffWork): Promise<boolean> =>
    (await workVoided(work.actorId)) &&
    (await answerIsShared?.({ ...work, answerIn: work.threadId }).catch(
      () => false,
    )) === true;

  const settled = async (work: HandoffWork) => {
    try {
      await onSettled?.(work);
    } catch {
      // A conversation that has not heard is corrected by its next event or its next read; a hop
      // reported as failed for it would be run again.
    }
  };

  /**
   * Put the failure in front of the person, by running the Bot that asked in the conversation they
   * are watching.
   *
   * THROUGH THE SAME QUEUE, not by writing a line somewhere. The asking Bot is the only thing that
   * can speak in that conversation, and what the person needs is a sentence in its voice saying who
   * it asked and that nothing came back. A row written past the Bot would be a message from nobody.
   *
   * Marked with `answerIn`, which is also what stops this recursing: a notice that fails is not
   * itself worth a notice, and the check above skips any hop that carries one.
   */
  /**
   * Put the answer in front of the person, in the conversation they are watching, as the answering
   * Bot's own message.
   *
   * WORD FOR WORD, UNDER ITS OWN NAME. The platform gives a thread exactly one agent, so the
   * answering Bot cannot run in the asking Bot's thread; its words are written there by the
   * deployment instead, on a message whose id names the Bot that said them (see
   * `answerMessageId`). This used to run the asking Bot to say the answer over in its own voice: a
   * second model call, the answer paraphrased, and nothing in the conversation from the Bot the
   * person was told would answer, which is the opposite of what the Bot's settings promise.
   *
   * `task` still carries the old instruction, so a replica running the previous release that claims
   * this mid-upgrade delivers it the old way rather than reading the question as its own task.
   *
   * The same `answerIn` marker that stops a notice recursing stops a relay relaying: a hop that
   * carries one enqueues nothing when it lands. The answer is clipped rather than trusted to be a
   * paragraph, because a Bot that came back with a book would otherwise put a book in the person's
   * conversation, and in every prompt that reads it afterwards.
   */
  const relay = (work: HandoffWork, key: string, answer: string) =>
    offerAnswerHome(queue, work, key, answer);

  /*
   * What the asking Bot is told when a hop failed for good: by the asked Bot's name, and plainly whose
   * problem it is, so a reason such as 「还没接入模型」 is not read as the asking Bot's own (F03 复核).
   */
  const neverAnswered = (name: string, reason: string, theirs: boolean) => {
    const said = /[.。!！?？]$/.test(reason) ? reason : `${reason}.`;
    // Only a reason known to be the other Bot's is put on it; a refusal may be about this person.
    const why = theirs
      ? `The problem is with ${name}, not with you: ${said}`
      : `The reason: ${said}`;
    return `You asked ${name} to help with this and it never answered. ${why} Tell the person plainly that ${name} did not come back, say what you had asked it for, and offer what you can do yourself.`;
  };

  const tell = (
    work: HandoffWork,
    key: string,
    reason: string,
    /** The reason is the asked Bot's own (it has no model to answer with). */
    theirs = false,
  ) =>
    queue.offer({
      kind: HANDOFF_KIND,
      /*
       * OUTSIDE THE RUN'S OWN PREFIX, and carrying the failed hop's key.
       *
       * Outside, because the fan-out cap counts every row whose key starts with `${runId}:` and a
       * notice is not one of the Bots this run asked for. A hop that failed for good while the run
       * was still going would otherwise spend a third of a three-Bot budget on the message saying
       * so, and the run's next legitimate ask would be refused with "this turn has already asked 3
       * Bots" after asking two.
       *
       * Carrying the hop's key, because one run may legally ask the same Bot two different things.
       * Keyed on the Bot alone both notices are the same work to `offer`, the second is dropped on
       * conflict, and the person hears about one of their two lost questions with the other's
       * reason — for a whole day, until `reap` drops the row that is blocking it.
       */
      key: `notice:${key}`,
      payload: {
        fromBotId: work.toBotId,
        toBotId: work.fromBotId,
        actorId: work.actorId,
        threadId: work.threadId,
        runId: work.runId,
        depth: work.depth,
        ...(work.initiator ? { initiator: work.initiator } : {}),
        answerIn: work.threadId,
        task: neverAnswered(
          work.toName ?? work.toBotId,
          forThePerson(reason),
          theirs,
        ),
      } as unknown as Record<string, unknown>,
    });

  return {
    /**
     * Drop hops that are over, long after they were.
     *
     * NOTHING ELSE REAPS THIS KIND. A finished hop is kept rather than deleted, because a key that
     * is still there is what makes `offer` idempotent and stops a retried delivery running the other
     * Bot twice. Kept for ever, though, the table only grows — and the fan-out cap counts rows under
     * a run's prefix with a `LIKE` that no index serves, so every offer pays for every hop the
     * deployment has ever made.
     *
     * The window is what keeps both true at once. Idempotency only has to hold while the asking run
     * could still offer the same hop again, which is minutes; a day is far past that and still short
     * enough that the table reflects roughly a day's work.
     */
    async reap(): Promise<number> {
      const hops = await queue.purge({
        kind: HANDOFF_KIND,
        olderThanMs: REAP_OLDER_THAN_MS,
        maxAttempts,
        // 「做完会告诉你」: what came of the work is still to be said, and this is what says so.
        keepWith: "owes",
      });
      return (
        hops +
        (await queue.purge({ kind: HANDED_ON, olderThanMs: HANDED_ON_KEPT_MS }))
      );
    },

    /** Deliver whatever this replica can claim. */
    async sweep(): Promise<HandoffRunReport> {
      const claimed = await queue.claim({
        kind: HANDOFF_KIND,
        owner,
        leaseMs,
        limit,
        keepUntilAgreed: true,
        /*
         * The same ceiling the notice below is gated on, because two different ceilings is two
         * different ideas of when a hop is over.
         *
         * `claim` stops serving a row at its own cutoff. Set higher here than there and the row is
         * never handed out again, `attempts` never reaches this number, and the notice that exists
         * to stop a person waiting for ever is never sent: the silent stop, arriving through the
         * feature built to prevent it. Set lower and the person is told it failed for good while
         * the queue keeps handing it out, so the Bot may answer after they were told it would not.
         */
        maxAttempts,
      });
      const report: HandoffRunReport = { delivered: [], skipped: [] };

      /*
       * EVERY CLAIMED HOP IS RENEWED, not just the one being delivered.
       *
       * A claim leases the whole batch from one moment and this loop delivers them one at a time, so
       * a heartbeat started per item leaves the rest of the batch on a lease that is quietly running
       * out while the first delivery runs. A delivery is minutes and the lease is one, so the tail of
       * every batch expired, was claimed by another replica, and was delivered twice: two model
       * calls, two answers in the person's conversation, and both replicas reporting success.
       *
       * Reproduced against a real PostgreSQL with two replicas, which is the only way this shows up:
       * the item in flight is fine, and the ones waiting behind it are not.
       */
      const ours = new Set(claimed.map((item) => item.key));
      const heartbeat = setInterval(() => {
        for (const key of ours) {
          void queue
            .renew({ kind: HANDOFF_KIND, key, owner, leaseMs })
            .then((kept) => {
              // False means it went to somebody else. Dropped rather than renewed again, so the
              // loop below knows not to spend a model call on work it no longer holds.
              if (!kept) ours.delete(key);
            })
            .catch(() => {});
        }
      }, renewEveryMs);

      try {
        for (const item of claimed) {
          const work = item.payload as unknown as HandoffWork;
          if (!work?.toBotId || !work.threadId) {
            /*
             * A hop nothing can be done with. Finished rather than released, because releasing it puts
             * the same unusable row back on the queue for ever.
             */
            await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            report.skipped.push({ key: item.key, reason: "not a hop" });
            continue;
          }
          /*
           * WHOSE HOP THIS IS comes from the row, never from the payload alone (G01). The tenant
           * stamped on the claimed row is what the database wrote from the run that offered it; the
           * payload's person may only agree with it. A hop stamped as nobody's has no person to
           * deliver for or tell, so it is ended here: run on, its trail and its follow-on hops would
           * be filed as `system`, which every tenant can read. It still leaves one row, the
           * platform's, so a dropped hop is a fact somebody can find rather than a silence. That row
           * names no person: the only one on offer is the payload's, which is exactly what was not
           * trusted.
           */
          let tenant: string;
          try {
            tenant = assertPersonTenant(item.tenantId, work.actorId ?? null);
          } catch (error) {
            if (!(error instanceof TenantContextError)) throw error;
            await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            ours.delete(item.key);
            console.warn(
              JSON.stringify({
                type: "handoff-untrusted-tenant",
                key: item.key,
              }),
            );
            await runAsTenant("platform", () =>
              recordAuditEvent(auditStore, {
                eventType: "agent.handoff_failed",
                targetType: "agent",
                targetId: work.toBotId,
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  reason: "tenant_unresolved",
                },
              }),
            ).catch((failure: unknown) =>
              console.warn(
                "Could not record a hop dropped for want of a tenant.",
                failure,
              ),
            );
            report.skipped.push({ key: item.key, reason: "tenant_unresolved" });
            continue;
          }
          const home = goesHome(work);
          /** It is not void, however long its person was out. */
          const kept =
            home &&
            // In a group too, where it is this server's own words: how the work ended, and not what it came to.
            (Boolean(work.fixed) ||
              !(await answerIsShared?.(work).catch(() => false)));
          const tries = Array.from({ length: item.attempts }, (_, at) =>
            steadyRunId(HANDOFF_KIND, item.key, at + 1),
          );
          // And what the employee who handed it on had done: asked for again, that would be done twice.
          if (work.runId) tries.push(work.runId);
          const runId = steadyRunId(HANDOFF_KIND, item.key, item.attempts);
          // One put back after it had begun, to be told of, is no such try (`givenUpAtCut`).
          const notBegun = async () => {
            if (!(item.payload as { begun?: unknown }).begun)
              await putBackIsVoid?.(tenant, runId);
          };
          const deliverHop = async () => {
            // A hop to a Bot its person paused, or of somebody whose account was disabled, is dropped, not
            // delivered, and recorded as such. See agents/lifecycle.ts.
            let refused = await whyNotRun(work.actorId, work.toBotId);
            // This server's own words are not that Bot's, and are said as where a turn was dropped.
            if (
              work.fixed &&
              refused !== CONSENT_DUE_MESSAGE &&
              refused !== VOIDED_REASON
            )
              refused = null;
            // New terms to agree to since it was claimed: it stays, and goes on once they are.
            if (refused === CONSENT_DUE_MESSAGE) {
              ours.delete(item.key);
              await queue.release({
                kind: HANDOFF_KIND,
                key: item.key,
                owner,
                delayMs: 0,
                reason: refused,
                uncounted: true,
              });
              report.skipped.push({ key: item.key, reason: refused });
              return;
            }
            if (refused === VOIDED_REASON) {
              ours.delete(item.key);
              if (kept) return waitForThem(report, item.key);
              await notBegun();
              // A try before this one may have done something.
              refused = await voidedWhy(work.actorId, ...tries);
              await notDelivered(report, work, item, refused);
              return;
            }
            if (refused) {
              // An external employee may have had it from an earlier try, whose server went: done or not, that
              // is said. Waiting for its computer, it stays there, as all that waits does over a pause.
              const itsWork = await workGoesHome(
                work,
                item.key,
                item.attempts - 1,
                PAUSED_SINCE,
                { atWork: false, paused: true },
              );
              if (itsWork !== "open") {
                ours.delete(item.key);
                await givenUp(report, work, item, refused, itsWork);
                return;
              }
            }
            // Queued before the person's 熊宝 account was cut, or its computer changed: it starts nothing,
            // now or later.
            if (await givenUpAtCut(report, work, item, tenant)) {
              ours.delete(item.key);
              return;
            }

            /*
             * A hop that has already been tried is not a fresh one, and the difference matters here more
             * than anywhere else this queue is used: a first attempt has certainly not run the other
             * Bot, while a second may already have run it, spent a model call and posted an answer
             * before its owner died. Recorded rather than guessed at, so somebody reading the trail can
             * tell a duplicate answer from a mystery.
             */
            if (item.attempts > 1) {
              await recordAuditEvent(auditStore, {
                eventType: "agent.handoff_retried",
                targetType: "agent",
                targetId: work.toBotId,
                ...(work.actorId ? { actorUserId: work.actorId } : {}),
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  // See the same key on `agent.handoff_delivered` below: the Audit screen's Bot
                  // column reads `payload.bot`, so a row without it names no Bot.
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  note: "A previous attempt may already have run this Bot.",
                },
              });
            }

            /*
             * How long the hop took, recorded either way. A hop is a run nobody is watching, so the
             * trail is the only place its duration is visible: "delivered in 4s" and "delivered in 4m"
             * are the same row otherwise, and the second is what a person waiting was actually shown.
             */
            const startedAt = Date.now();
            /*
             * Still ours, ASKED OF THE DATABASE, immediately before a model call rather than after it.
             *
             * Consulting the heartbeat's own set would only catch a renewal that had been attempted
             * and refused. A process paused long enough for the lease to lapse never attempted one, so
             * its set still says the hop is his, and he delivers it on top of whoever has since taken
             * it. The renewal is the question and the answer at once, and it puts a fresh lease under
             * the delivery about to start, which is the moment one is most needed.
             *
             * Running a hop that is no longer ours is the expensive half of a duplicate: a whole agent
             * turn, billed, ending in a second answer in somebody's conversation.
             */
            const stillDue = () =>
              queue.renew({
                kind: HANDOFF_KIND,
                key: item.key,
                owner,
                leaseMs,
              });
            if (!(await stillDue())) {
              ours.delete(item.key);
              report.skipped.push({
                key: item.key,
                reason: "the lease went elsewhere",
              });
              return;
            }

            /** What an external employee's failed try came to, for whoever still waits for it. */
            let failedWith: string | null = null;
            /** What it answered: whatever goes wrong here from then on, it does not do the work again for it. */
            let answered: string | null = null;
            const comesHome = (text: string) =>
              bringsHome(work, item.key, item.attempts, text);
            try {
              const shown = summarise(work);
              const hasIt =
                item.attempts > 1 && !work.answerIn
                  ? await alreadyAtIt?.(
                      work,
                      runsOf(item.key, item.attempts - 1),
                      item.key,
                    )
                  : null;
              if (hasIt === "soon") {
                ours.delete(item.key);
                await lookedAtSoon(report, item);
                return;
              }
              if (hasIt?.why) {
                ours.delete(item.key);
                await notDelivered(report, work, item, hasIt.why);
                return;
              }
              const { answer, external, waiting, cutShort, ...ended } = hasIt
                ? { answer: hasIt.text || null, external: true, waiting: true }
                : await delivery.deliver({
                    work,
                    message: attribute(work),
                    ...(shown ? { shown } : {}),
                    assertion: sign(work, { key: item.key, owner }),
                    ...(item.createdAt ? { sentAt: item.createdAt } : {}),
                    runId,
                    stillDue,
                  });
              if ("error" in ended) {
                failedWith = answer;
                throw ended.error;
              }
              // Its computer was removed while it was at work there: that is what is said, not half an answer.
              if (
                cutShort &&
                (await givenUpAtCut(report, work, item, tenant, { startedAt }))
              ) {
                ours.delete(item.key);
                return;
              }
              if (external && !waiting) answered = answer;
              const broughtHome =
                answered !== null &&
                !work.answerIn &&
                !(await offInGroup(work)) &&
                (await comesHome(answered));
              const owing = waiting && !work.answerIn && answer && endsOwing;
              const finished = owing
                ? await owing({
                    work,
                    key: item.key,
                    owner,
                    runId: hasIt?.runId ?? runId,
                    text: answer,
                  })
                : await queue.finish({
                    kind: HANDOFF_KIND,
                    key: item.key,
                    owner,
                    reason: null,
                  });
              ours.delete(item.key);
              /*
               * `finish` answering false means the lease went elsewhere while this ran, so another
               * replica may have delivered the same hop. The turn happened either way and the trail has
               * to say so; what it must not say is that this replica finished the work, because it did
               * not, and a person reading two similar answers would have nothing to tell a duplicate
               * from a mystery.
               */
              if (!finished) {
                report.skipped.push({
                  key: item.key,
                  reason: "delivered, but the lease had gone elsewhere",
                });
                await recordAuditEvent(auditStore, {
                  eventType: "agent.handoff_retried",
                  targetType: "agent",
                  targetId: work.toBotId,
                  ...(work.actorId ? { actorUserId: work.actorId } : {}),
                  initiator: { kind: "handoff", id: work.fromBotId },
                  payload: {
                    // See the same key on `agent.handoff_delivered` below.
                    bot: work.fromBotId,
                    from: work.fromBotId,
                    to: work.toBotId,
                    run: work.runId,
                    attempt: item.attempts,
                    note: "This replica delivered a hop whose lease had already gone elsewhere. Another may have delivered it too.",
                  },
                });
                return;
              }
              report.delivered.push(work.toBotId);
              /*
               * The answer goes home through the queue, like the turn that produced it: durable, so a
               * pod dying between the turn and the relay loses the relay to a retry rather than for
               * ever. Only for a forward hop with words to carry — a relay of a relay is the loop the
               * `answerIn` check exists to stop, and a wordless turn has nothing to say.
               */
              if (
                !work.answerIn &&
                answer &&
                !owing &&
                !broughtHome &&
                !(await offInGroup(work))
              ) {
                await relay(work, item.key, answer).catch((failure) => {
                  // The turn happened and is on record; a relay that cannot be queued must not undo
                  // that by failing the hop into a retry and a second turn.
                  console.warn(
                    "Could not queue the relay for a delivered hop.",
                    failure,
                  );
                });
              }
              // After the relay is queued, so the conversation reads as still waiting on the answer.
              await wasDelivered(work, startedAt);
            } catch (error) {
              // Void with the rest: its person's account was disabled while it ran. Nobody is told by a
              // Bot, whose notice would be a turn of its own once they are back.
              if (await workVoided(work.actorId)) {
                ours.delete(item.key);
                if (kept) return waitForThem(report, item.key);
                if (voidedAt(error) === "not begun") await notBegun();
                await notDelivered(
                  report,
                  work,
                  item,
                  await voidedWhy(work.actorId, ...tries),
                  startedAt,
                );
                return;
              }
              // Being answered as it was cut, or its computer changed: not tried again, and said where it
              // was asked. Where its conversation was busy, or it was refused at the door, it had not begun.
              const wentWrong =
                voidedAt(error) === "begun" ? { startedAt } : {};
              if (await givenUpAtCut(report, work, item, tenant, wentWrong)) {
                ours.delete(item.key);
                return;
              }
              const reason =
                error instanceof Error
                  ? error.message
                  : "could not be delivered";
              /*
               * A CONVERSATION SOMEBODY ELSE IS RUNNING IN IS NOT A FAILURE, and does not spend an
               * attempt: nothing was started, and the attempts are for things that went wrong. A
               * relay counted down by a person's long run used to run out of attempts and was dropped
               * with nobody told, the answer lost. Now it is put back uncounted and tried again,
               * backing off to a minute between tries, until the conversation frees, or until there
               * is no conversation or Bot left to answer in, which is recorded as not delivered.
               */
              if (conversationBusy(error)) {
                ours.delete(item.key);
                const gone = await answerGone?.(work).catch(() => null);
                if (gone) {
                  await notDelivered(report, work, item, gone, startedAt);
                  return;
                }
                const waited = Number(
                  (item.payload as { busyRetries?: unknown }).busyRetries ?? 0,
                );
                const busyRetries = Number.isFinite(waited) ? waited : 0;
                await queue.release({
                  kind: HANDOFF_KIND,
                  key: item.key,
                  owner,
                  delayMs: Math.min(
                    busyRetryFirstMs * 2 ** busyRetries,
                    BUSY_RETRY_MAX_MS,
                  ),
                  reason,
                  uncounted: true,
                  payload: { busyRetries: busyRetries + 1 },
                });
                report.skipped.push({ key: item.key, reason });
                await settled(work);
                return;
              }
              // Paused while it was at work: that is how it ends, as it does once the hop is over. Tried
              // again, it would be dropped without a word, or begun anew where its person has it go on.
              const paused =
                failedWith && error instanceof BotPausedError
                  ? await whyNotRun(work.actorId, work.toBotId)
                  : undefined;
              if (failedWith && paused && paused !== CONSENT_DUE_MESSAGE) {
                ours.delete(item.key);
                await notDelivered(report, work, item, paused, startedAt);
                await comesHome(failedWith);
                return;
              }
              // It did the work, and only writing that down went wrong.
              if (answered) await comesHome(answered);
              /*
               * The last try, so the person is told rather than left waiting.
               *
               * Enqueued before the release, because the release is what makes this attempt the last
               * one: after it the row will never be claimed again and nothing else will ever look at
               * this hop. A person who was told their question had been handed on, and then hears
               * nothing for ever, has no way to tell a slow Bot from a broken one.
               */
              // The deployment's controls refused it (Use Bots, the model allowlist), or the other
              // Bot's address is one this deployment will not dial. Trying again in a minute gets the
              // same answer, so this is the last try, whatever the count says. Retrying a refused
              // address left the person watching "Asking …" for five minutes before being told.
              // F03：被转交的员工没有模型可调（ModelNotConnectedError，见 handoff-delivery 的预检），
              // 一分钟后再试还是一样，也就是最后一次：告诉对方，结束这一跳。
              const refused =
                (error instanceof Error &&
                  (error.name === "CapabilityRefusedError" ||
                    error.name === "ModelNotConnectedError")) ||
                isEndpointRefusal(error);
              const last =
                (refused || item.attempts >= maxAttempts) &&
                !work.answerIn &&
                !answered;
              const over =
                last &&
                (await overOnItsCard?.(
                  work,
                  runsOf(item.key, item.attempts),
                  item.key,
                ).catch((failure: unknown) =>
                  console.warn("Could not look at a hop's card.", failure),
                ));
              if (over) {
                ours.delete(item.key);
                const home = over.handedIn ? "done" : "said";
                const why = over.why ?? reason;
                await givenUp(report, work, item, why, home, startedAt);
                return;
              }
              if (last) {
                await tell(
                  work,
                  item.key,
                  reason,
                  error instanceof Error &&
                    error.name === "ModelNotConnectedError",
                ).catch((failure) => {
                  // A notice that cannot be queued must not take the release with it: leaving the row
                  // claimed would be worse than a hop nobody was told about.
                  console.warn(
                    "Could not queue the notice for a hop that failed for good.",
                    failure,
                  );
                });
              }
              /*
               * Released and pushed out rather than dropped. The work still wants doing, and whatever
               * refused it once will probably refuse it again in the next second. A refusal by the
               * controls is the exception: it is final, so the work ends here.
               */
              const released = refused
                ? await queue.finish({
                    kind: HANDOFF_KIND,
                    key: item.key,
                    owner,
                  })
                : await queue.release({
                    kind: HANDOFF_KIND,
                    key: item.key,
                    owner,
                    delayMs: 60_000,
                    reason,
                    // Which try it was that went wrong (`alreadyAtItFrom` in handoff-wiring.ts).
                    ...(failedWith
                      ? { payload: { failedTry: item.attempts } }
                      : {}),
                  });
              // Whoever has the hop now said that it was still being done, and leaves the end to this.
              if (!released && failedWith) await comesHome(failedWith);
              ours.delete(item.key);
              report.skipped.push({ key: item.key, reason });
              await settled(work);
              await recordAuditEvent(auditStore, {
                eventType: "agent.handoff_failed",
                targetType: "agent",
                targetId: work.toBotId,
                ...(work.actorId ? { actorUserId: work.actorId } : {}),
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  // See the same key on `agent.handoff_delivered` above. This row is the one a
                  // person's unanswered question ends on, so a Bot column showing a dash on it is
                  // the worst place in the set to have one.
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  reason,
                  ms: Date.now() - startedAt,
                },
              });
            }
          };
          // Neither a cut nor a ban that is over by now, while it waited, holds an answer back.
          const run = () =>
            home
              ? withWorkSignIn(tenant, "unknown", deliverHop)
              : withQueuedSignIn(item, tenant, deliverHop);
          await untilRecorded(() =>
            kept
              ? runAsTenant(tenant, run)
              : runWaitingAsTenant(tenant, item, run),
          );
        }
      } finally {
        clearInterval(heartbeat);
      }

      return report;
    },
  };
}

/**
 * How much of an answer one relay will carry.
 *
 * Generous, because with the answer living nowhere a person is shown, what the relay drops is gone:
 * the scratch thread that holds the rest is never mapped to a channel. The cap exists for the Bot
 * that comes back with a book — an answer that size swamps the relaying run's prompt, and the
 * asking Bot was told what a good answer looks like precisely so this stays a paragraph.
 */
const RELAY_ANSWER_LIMIT = 12_000;

function clip(answer: string): string {
  if (answer.length <= RELAY_ANSWER_LIMIT) return answer;
  return `${cutAtCodeUnits(answer, RELAY_ANSWER_LIMIT)}\n\n[…the answer was cut here for length]`;
}

/** What is queued to carry a hop's answer back to where it was asked. */
export const answerGoingHome = (
  work: HandoffWork,
  answer: string,
): Record<string, unknown> => ({
  fromBotId: work.toBotId,
  toBotId: work.fromBotId,
  actorId: work.actorId,
  threadId: work.threadId,
  runId: work.runId,
  depth: work.depth,
  ...(work.initiator ? { initiator: work.initiator } : {}),
  ...(work.toName ? { fromName: work.toName } : {}),
  ...(work.fromName ? { toName: work.fromName } : {}),
  answerIn: work.threadId,
  answer: clip(answer),
  task: `You asked ${work.toName ?? work.toBotId} to help with this: ${work.task}\n\nIt answered:\n\n${clip(answer)}\n\nGive the person the outcome. Keep what matters, drop the pleasantries, and say it came from ${work.toName ?? work.toBotId}.`,
});

/**
 * An answer, on its way home through the queue (`relay` in the runner above says why there). `key` is the
 * hop's, or the run's for an answer that comes after its hop was over: that hop may have said something
 * already, under its own key.
 */
export const offerAnswerHome = (
  queue: Pick<WorkQueue, "offer">,
  work: HandoffWork,
  key: string,
  answer: string,
  {
    owes,
    fixed,
    hop,
  }: {
    /** It only says that the work goes on: the run that owes what comes of it. */
    owes?: string;
    /** This server's own words, and not the Bot's: in a group nobody is asked whether they may be shared. */
    fixed?: boolean;
    /** The hop that waits for it still, where `key` is not that one's: one wait on the page (`workIn`). */
    hop?: string;
  } = {},
) =>
  queue.offer({
    kind: HANDOFF_KIND,
    key: relayKey(key),
    payload: {
      ...answerGoingHome(work, answer),
      ...(owes ? { owes } : {}),
      // The same where it is tried again, so that it is not said twice there.
      ...(fixed ? { fixed: `handoff-fixed-${key}` } : {}),
      ...(hop ? { hop } : {}),
    },
  });

/**
 * The same failure, in words that can be said out loud.
 *
 * The reason on a failed hop is whatever threw, and one of the things that throws is the platform
 * client, whose message is `Intelligence platform error 409: {"error":{...}}` — a response body,
 * verbatim. That reason is interpolated into the notice a Bot then paraphrases to a person, so an
 * internal error envelope ends up in somebody's chat. The trail keeps the whole thing; the sentence
 * gets the shape of the problem.
 */
function forThePerson(reason: string): string {
  const platform = reason.match(/^Intelligence platform error (\d{3})\b/);
  if (platform) {
    return `the platform answered ${platform[1]} (the full response is in the trail)`;
  }
  return reason;
}

/**
 * What the addressed Bot is shown.
 *
 * WHO IS ASKING IS STAMPED HERE, from the row this deployment wrote, and never taken from anything a
 * model produced. A Bot able to write its own attribution is a Bot able to claim to be another one,
 * and the whole point of naming the sender is that the answer can be trusted to say who wanted it.
 *
 * The parts stay parts. The asking model was made to name the task, its constraints and what a good
 * answer looks like precisely so the receiving one does not have to infer them out of a paragraph,
 * and flattening them back into prose here would throw that away at the last step.
 */
function attribute(work: HandoffWork): string {
  /*
   * A notice is not a request for help, and must not read as one.
   *
   * This one goes to the Bot that ASKED, in the conversation it is already in, and its whole content
   * is what became of the hop. Dressed in the wording below it would tell a Bot that the Bot it
   * asked has now asked it for something, which is the beginning of a loop rather than the end of
   * one.
   */
  if (work.answerIn) {
    return `${work.task}\n\nSay this in your own words to the person in this conversation, in a sentence or two. Do not hand it to another Bot.`;
  }
  /*
   * BY NAME, AND IT IS TOLD WHICH ONE IT IS. A Bot's own prompt does not have to say its name, and
   * the person's words it reads alongside this were said to the asking Bot: "ask the Knowledge Bot,
   * do not answer it yourself", read by a Bot that was never told it is Knowledge, sent it looking
   * for a Knowledge Bot, and it answered that there was none.
   */
  const asker = work.fromName ?? work.fromBotId;
  const self = work.toName ?? work.toBotId;
  const lines = [
    `You are ${self}. ${asker}, another Bot, has asked you to help with this, on behalf of the person it is talking to.`,
    "",
    `Task: ${work.task}`,
  ];
  if (work.constraints) lines.push(`Constraints: ${work.constraints}`);
  if (work.expecting)
    lines.push(`What a good answer looks like: ${work.expecting}`);
  lines.push(
    "",
    `Answer it yourself, as ${self}, with what you can reach. Your answer is shown to the person in their conversation with ${asker}, under your own name, so write it for them rather than for the Bot that asked.`,
  );
  return lines.join("\n");
}

/**
 * The same hop, in one line, for the person who will scroll past it.
 *
 * They did not send this and it is not addressed to them: their conversation with one Bot has a
 * message in it because a different Bot asked for something. So it says exactly that, and leaves the
 * constraints and the shape-of-answer notes out. Those are instructions to a model, and reading
 * somebody else's instructions to a model is how a transcript stops being a conversation.
 */
function summarise(work: HandoffWork): string | null {
  /*
   * Nothing, for a Bot going back to its own conversation to say a hop failed. Its own sentence is
   * the whole message; the text that prompted it is an instruction to a model, and shown here it
   * appears as something the person typed and then had read back to them.
   */
  if (work.answerIn) return null;
  return `${work.fromName ?? work.fromBotId} asked ${work.toName ?? work.toBotId} for this on your behalf: ${work.task}`;
}
