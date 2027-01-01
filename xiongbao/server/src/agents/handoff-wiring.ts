import { randomUUID } from "node:crypto";
import { RUN_ENDED_EARLY } from "@xiongbao/shared/run-stop";
import { workOwner } from "@xiongbao/shared/work-owner";
import {
  and,
  desc,
  eq,
  inArray,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type AuditStore, handoffInitiator } from "../audit";
import type { StartupScope } from "../auth/role-writer-lifecycle";
import type { GroupConversations } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import type { ThreadIdentity } from "../channels/thread-identity";
import type { DeploymentConfig } from "../config";
import type { MountedCopilotRuntime } from "../copilot";
import type { Database } from "../db/client";
import {
  acpTurns,
  agentProfiles,
  agents,
  channelAgents,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  tasks,
  threads,
  workItems,
} from "../db/schema";
import type { QuotaService } from "../quota/limits";
import { appendTaskEvent } from "../tasks/events";
import type { TaskProjector } from "../tasks/projector";
import { accessLost } from "../tenant/access";
import { asPlatform, runAsTenant } from "../tenant/context";
import { isInSharedGroup, voidPutBack } from "../tenant/void-records";
import { VOIDED_QUEUED, VOIDED_QUEUED_ACTED } from "../tenant/voided";
import {
  computerChangedSince,
  turnTakenBack,
  writeTakenBack,
} from "../threads/called-off";
import { type HoldConversation, heldLock } from "../threads/one-at-a-time";
import { repeatAfterEach } from "../work/loop";
import {
  createWorkQueue,
  startWorkOfferedListener,
  type WorkOfferedListener,
} from "../work/queue";
import { forEveryone, QUEUED_CUT_REASON } from "../xiongbao-account/sign-in";
import {
  DROPPED_TURN,
  type DroppedTurn,
  HOP_OF_ANOTHERS_EMPLOYEE,
  HOP_OF_CHANGED_COMPUTER,
  TURN_OF_REMOVED_COMPUTER,
  toldOfDropped,
  untellDropped,
  whyDropped,
} from "./acp/account-cut";
import { isExternalEmployee } from "./acp/external";
import { begunOnCard, couldNotFinish, LEFT_WORK } from "./acp/left-work";
import type { AcpClosedTurn, AcpRelay } from "./acp/relay";
import {
  ACTIVE_ACP_TURN_STATUSES,
  acpPromptOf,
  CUT_MARKS,
  cutMark,
  FINAL_ACP_TURN_STATUSES,
  goneOnFromCard,
  isFinalAcpTurnStatus,
  oneAtATimeFor,
  onOpenCard,
} from "./acp/turns";
import {
  GOES_ON_FROM_CARD,
  HANDOFF_KIND,
  handoffRunId,
  TAKEN_BACK_ON_CARD,
} from "./handoff";
import {
  createHandoffDelivery,
  doneWithoutAWord,
  pausedHalfway,
  stillAtIt,
} from "./handoff-delivery";
import {
  createHandoffRunner,
  type GivenUp,
  type GivenUpAs,
  type HandoffWork,
  offerAnswerHome,
  relayKey,
} from "./handoff-runner";
import { signHandoffDeliveryRun } from "./handoff-signing";
import { hopOf } from "./hop-of-run";
import { createBotLifecycleStore, voidedWhy } from "./lifecycle";
import type { AgentActor } from "./profile-types";
import { loadDeviceAcpEmployee } from "./runtime-agents";
import { serverTurnAdmission } from "./turn-admission";

/**
 * Why a hop waiting on its busy conversation has nowhere left to go, read from this deployment's
 * own rows, or null while it does.
 *
 * Only a hop that answers in a conversation (`answerIn`) waits on one. Gone means positively gone:
 * the Bot that would speak was deleted, or the conversation the thread belongs to was. A thread this
 * cannot place is waited for, since a lock nobody renews lapses on its own within two minutes.
 */
export function answerGoneFrom(database: Database) {
  return async (work: HandoffWork): Promise<string | null> => {
    const threadId = work.answerIn;
    if (!threadId) return null;
    const [bot] = await database
      .select({ deletedAt: agentProfiles.deletedAt })
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, work.toBotId))
      .limit(1);
    if (bot?.deletedAt) return "the Bot it was to speak as was deleted";
    const [direct] = await database
      .select({ deletedAt: channels.deletedAt })
      .from(intelligenceChannelMappings)
      .innerJoin(
        channels,
        eq(channels.id, intelligenceChannelMappings.channelId),
      )
      .where(eq(intelligenceChannelMappings.threadId, threadId))
      .limit(1);
    const [group] = direct
      ? []
      : await database
          .select({ deletedAt: channels.deletedAt })
          .from(groupBotThreads)
          .innerJoin(channels, eq(channels.id, groupBotThreads.channelId))
          .where(eq(groupBotThreads.threadId, threadId))
          .limit(1);
    if ((direct ?? group)?.deletedAt)
      return "the conversation it was going to was deleted";
    return null;
  };
}

/** Whether the conversation an answer goes home to is in a group others are in. */
export const answerIsSharedIn = (database: Database) => (work: HandoffWork) =>
  runAsTenant("platform", async () => {
    if (!work.answerIn) return false;
    const [row] = (await database.execute(
      sql`select ${isInSharedGroup(work.answerIn)} as shared`,
    )) as unknown as { shared: boolean }[];
    return row?.shared === true;
  });

type Line = {
  tenantId: string;
  agentId: string;
  threadId: string;
  id: string;
  text: string;
  ownRoundOf?: string;
};

/**
 * Says where a hop was asked what became of it, as the Bot that conversation is with: only that one can
 * speak there, and a hop two Bots deep was handed on by another. `handedTo` is named in it, since more
 * than one may be given up at once, and the Bot that speaks has work of its own.
 */
export const sayWhereHopWasAsked =
  (database: Database, say: (line: Line) => Promise<boolean>) =>
  async (
    asked: Omit<Line, "text"> & { text?: string; handedTo?: string },
  ): Promise<boolean> => {
    const { handedTo, text = QUEUED_CUT_REASON, ...line } = asked;
    const { thread, name } = await runAsTenant(line.tenantId, async () => {
      const [thread] = await database
        .select({ agentId: threads.agentId })
        .from(threads)
        .where(eq(threads.id, line.threadId))
        .limit(1);
      // In its own conversation the employee speaks of itself, also before its first run made the row.
      const other =
        (thread?.agentId ?? line.agentId) === handedTo ? undefined : handedTo;
      // Read past the frame: one that is its hirer's alone again was still theirs to hand work to.
      const names =
        other && (await asPlatform(() => botNamesFrom(database)([other])));
      return { thread, name: names ? names.get(other) : undefined };
    });
    return say({
      ...line,
      ...(thread ? { agentId: thread.agentId } : {}),
      text: name
        ? HANDED_OVER.test(text)
          ? text.replace(
              HANDED_OVER,
              (_, disabled = "") => `${disabled}交给${name}的这件活`,
            )
          : // Anywhere else in the sentence where that does not begin with the work (`LEFT_WORK`).
            text.replace("这件活", () => `交给${name}的这件活`)
        : text,
    });
  };

/** How `DROPPED_TURN`, `TURN_OF_*`, `HOP_OF_CHANGED_COMPUTER` and `VOIDED_QUEUED` begin. */
const HANDED_OVER = /^(账号停用过，)?(?:之前排队|转交出去)的这件活/;

/**
 * The work an external employee had from the hop whose turn ran as `runRef`: where it was asked, who has it
 * and what it is, by its turn and its card, which outlive the hop's row. By the turn first: the card goes
 * with the work where its person gives that to somebody else. Null: that run was no hop's, or the
 * conversation that asked is gone. Work one employee hands another in a group is filed the same way, but
 * under the group, where its answer goes as every other there. In the person's own frame.
 */
const handedOver = async (
  database: Database,
  tenantId: string,
  runRef: string,
  hop?: HandoffWork,
) => {
  const [turn] = await database
    .select()
    .from(acpTurns)
    .where(
      and(
        eq(acpTurns.tenantId, tenantId),
        sql`${acpTurns.prompt}->>'runRef' = ${runRef}`,
      ),
    )
    .orderBy(desc(acpTurns.createdAt))
    .limit(1);
  const [card] = await database
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.runRef, runRef),
        eq(tasks.source, "handoff"),
      ),
    )
    .limit(1);
  const askedIn =
    hop?.threadId ?? (turn && acpPromptOf(turn).askedIn) ?? card?.channelRef;
  const doneBy = hop?.toBotId ?? turn?.agentId ?? card?.executorAgentId;
  if (!askedIn || !doneBy) return null;
  const [asked] = await database
    .select({ by: threads.agentId })
    .from(threads)
    .where(eq(threads.id, askedIn))
    .limit(1);
  return asked ? { turn, card, askedIn, askedBy: asked.by, doneBy } : null;
};

type HandedOver = NonNullable<Awaited<ReturnType<typeof handedOver>>>;

/** What a hop said of its work is made good: it owes nothing more (`endsOwingFrom`). */
const owesNothing = (database: Pick<Database, "update">, which: SQL) =>
  database
    .update(workItems)
    .set({ payload: sql`${workItems.payload} - 'owes'` })
    .where(and(eq(workItems.kind, HANDOFF_KIND), which));

/**
 * What a hop said of its work while it went on (「电脑回来后自动继续」, 「做完会告诉你」) is out of date: not said any
 * more where it is still on its way, as it would be the last word. What it promised is owed until it is said.
 */
const interimOver = (
  database: Pick<Database, "update">,
  which: SQL,
  why: string,
) =>
  database
    .update(workItems)
    .set({
      finishedAt: sql`coalesce(${workItems.finishedAt}, now())`,
      // Claimed and not begun, its runner asks once more first, and finds that it is not its own.
      claimedBy: null,
      leaseUntil: null,
      lastError: sql`case when ${workItems.finishedAt} is null then ${why}::text else ${workItems.lastError} end`,
    })
    .where(and(eq(workItems.kind, HANDOFF_KIND), which));

/** What the hop that handed out the run `runRef` said so: by the run where the hop's own row is gone. */
const interimOf = (hop: { key: string } | undefined, runRef: string): SQL =>
  hop
    ? eq(workItems.key, relayKey(hop.key))
    : sql`${workItems.payload}->>'owes' = ${runRef}`;

/** What is said of a turn that was dropped (`text`), where an earlier try of its hop may have done some of it. */
const droppedOf = (text: string, triedBefore: boolean): string => {
  if (!triedBefore) return text;
  switch (text) {
    case TURN_OF_REMOVED_COMPUTER:
      return HOP_OF_CHANGED_COMPUTER;
    case VOIDED_QUEUED:
    case VOIDED_QUEUED_ACTED:
      return VOIDED_QUEUED_ACTED;
    case DROPPED_TURN:
      return QUEUED_CUT_REASON;
    default:
      return HOP_OF_ANOTHERS_EMPLOYEE;
  }
};

/** Says what was dropped of this person's and not yet told (`createDroppedTurnNotices`). Once, whoever asks. */
type TellDropped = ((tenantId: string) => Promise<void>) | undefined;

/**
 * Ends a hop whose work an external employee goes on with, and puts on its way what is said of that, in one
 * step: whoever brings home what comes of it (`handedWorkComesBack`) finds the hop open, or both. So that
 * sentence never follows the answer, and what it promises is known to be owed (`owes`, by which run) until it
 * is brought home, also where the server goes in between (`bringHomeWhatIsOwed`). Dropped by then, with its
 * computer or its account, it does not go on, and its notice says so.
 */
const endsOwingFrom =
  ({
    database,
    tellDropped,
  }: {
    database: Database;
    tellDropped?: TellDropped;
  }) =>
  async ({
    work,
    key,
    owner,
    runId,
    text,
  }: {
    work: HandoffWork;
    key: string;
    owner: string;
    runId: string;
    text: string;
  }): Promise<boolean> => {
    let dropped = false;
    const ended = await database.transaction(async (transaction) => {
      const queue = createWorkQueue(transaction as unknown as Database);
      const kind = HANDOFF_KIND;
      // Held until this is written down: dropped after that, the notice finds the hop over, and this line.
      const [turn] = await transaction
        .select({ prompt: acpTurns.prompt })
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.tenantId, work.actorId),
            sql`${acpTurns.prompt}->>'runRef' = ${runId}`,
          ),
        )
        .orderBy(desc(acpTurns.createdAt))
        .limit(1)
        .for("share");
      const prompt = turn && acpPromptOf(turn);
      dropped = prompt?.dropped === true;
      const reason =
        prompt && dropped
          ? droppedOf(
              whyDropped(work.actorId, prompt),
              runId !== handoffRunId(key, 1),
            )
          : null;
      if (!(await queue.finish({ kind, key, owner, reason }))) return false;
      const [home] = await transaction
        .select({ key: workItems.key })
        .from(workItems)
        .where(
          and(eq(workItems.kind, kind), eq(workItems.key, relayKey(runId))),
        )
        .limit(1);
      if (!home && !dropped)
        await offerAnswerHome(queue, work, key, text, { owes: runId });
      return true;
    });
    if (dropped) await tellDropped?.(work.actorId);
    return ended;
  };

/**
 * Says that an external employee's waiting turn was given up, where it was asked: for work handed to
 * it, the conversation that handed it on, by the card its hop opened there, and not the scratch thread
 * nobody reads; for work given with @, the conversation it was given in, whoever's that is. Work one
 * employee hands another in a group is filed the same way, but under the group: said there, as every other
 * line of it. Its hop, over since the turn was queued, then no longer reads as delivered. Queued by a
 * second try, some of it may be done: it is not said to be unbegun.
 */
export const sayWhereTurnWasAsked =
  (database: Database, say: (line: Line) => Promise<boolean>) =>
  async (turn: DroppedTurn): Promise<boolean> => {
    const { tenantId, agentId, threadId, turnId, runRef, text, ownRoundOf } =
      turn;
    const line = {
      tenantId,
      agentId,
      id: `acp-dropped-${turnId}`,
      text,
      ...(ownRoundOf ? { ownRoundOf } : {}),
    };
    const asked =
      runRef &&
      (await runAsTenant(tenantId, async () => {
        const found = await handedOver(database, tenantId, runRef);
        if (!found) return null;
        const hop = await hopOf(database, tenantId, agentId, runRef);
        const why = droppedOf(text, await triedBefore(database, hop, found));
        if (hop) {
          await database
            .update(workItems)
            .set({ lastError: why })
            .where(
              and(eq(workItems.kind, HANDOFF_KIND), eq(workItems.key, hop.key)),
            );
        }
        const interim = interimOf(hop, runRef);
        await interimOver(database, interim, why);
        return { now: { threadId: found.askedIn, text: why }, interim };
      }));
    const said = await sayWhereHopWasAsked(
      database,
      say,
    )({ ...line, threadId, ...(asked ? asked.now : {}), handedTo: agentId });
    if (said && asked)
      await runAsTenant(tenantId, () => owesNothing(database, asked.interim));
    return said;
  };

/**
 * The roster line of an answer an external employee gave after its turn had waited: said of the channel its
 * conversation is, by the employee that channel is with (the conversation's first run may have been another's).
 * Given the work there with @ (`channels/dispatch.ts`), it is named in the line, as where it answers at once.
 * Null: no channel of its own.
 */
export const rosterLineFrom =
  (database: Database) =>
  async (answer: { threadId: string; agentId: string; text: string }) => {
    const [channel] = await database
      .select({
        channelId: intelligenceChannelMappings.channelId,
        agentId: channelAgents.agentId,
      })
      .from(intelligenceChannelMappings)
      .innerJoin(
        channelAgents,
        eq(channelAgents.channelId, intelligenceChannelMappings.channelId),
      )
      .where(eq(intelligenceChannelMappings.threadId, answer.threadId))
      // As itself, where it is one of several there.
      .orderBy(desc(eq(channelAgents.agentId, answer.agentId)))
      .limit(1);
    if (!channel) return null;
    if (channel.agentId === answer.agentId)
      return { ...channel, text: answer.text };
    const names = await botNamesFrom(database)([answer.agentId]);
    return {
      ...channel,
      text: `${names.get(answer.agentId) ?? "外部员工"}：${answer.text}`,
    };
  };

/**
 * Whether an earlier try of a card's hop went wrong, by what it left: a card of its own, or its line on the card
 * that went on with the next (`withItsCard`). The hop's row is gone in a day.
 */
const failedBefore = async (
  database: Database,
  card: typeof tasks.$inferSelect,
  // Not as the card has them: both change as its person gives it to another.
  { turn, doneBy, askedIn }: Pick<HandedOver, "turn" | "doneBy" | "askedIn">,
): Promise<boolean> =>
  (
    await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, card.tenantId),
          or(
            and(
              eq(tasks.id, card.id),
              begunOnCard(card.tenantId, { besides: turn?.turnId }),
            ),
            and(
              eq(tasks.source, "handoff"),
              eq(tasks.status, "failed"),
              eq(tasks.title, card.title),
              eq(tasks.executorAgentId, doneBy),
              eq(tasks.channelRef, askedIn),
              sql`${tasks.parentTaskId} is not distinct from ${card.parentTaskId}`,
              lt(tasks.createdAt, card.createdAt),
            ),
          ),
        ),
      )
      .limit(1)
  ).length > 0;

/** Whether this work's run was not the first try of its hop (`hopOf`), so that some of it may be done. */
const triedBefore = async (
  database: Database,
  hop: { nth: number } | undefined,
  found: HandedOver,
): Promise<boolean> =>
  hop
    ? hop.nth > 1
    : found.card !== undefined &&
      (await failedBefore(database, found.card, found));

/** Whether a computer had begun the work of a hop, in this try (`runRef`) or in one before it. */
const wasBegun = async (
  database: Database,
  tenantId: string,
  runRef: string,
  found: HandedOver,
): Promise<boolean> => {
  const { turn, doneBy } = found;
  if (turn && acpPromptOf(turn).claimedAt !== undefined) return true;
  const hop = await hopOf(database, tenantId, doneBy, runRef, { open: true });
  return triedBefore(database, hop, found);
};

/**
 * Whether the external employee a hop is for works on a computer of the person's that was removed, or was
 * another account's, since the hop was offered: both by the database's clock. In the person's own frame.
 */
export const hopComputerChangedFrom =
  (database: Database) =>
  async (work: HandoffWork, key: string): Promise<boolean> => {
    const employee = await loadDeviceAcpEmployee(database, work.toBotId);
    if (!employee || employee.runtime === "cloud") return false;
    const [hop] = await database
      .select({ offeredAt: workItems.createdAt })
      .from(workItems)
      .where(and(eq(workItems.kind, HANDOFF_KIND), eq(workItems.key, key)))
      .limit(1);
    return (
      hop !== undefined &&
      computerChangedSince(
        database,
        work.actorId,
        employee.deviceId,
        hop.offeredAt,
      )
    );
  };

/** How often what came of handed-over work is tried to be brought home, where the database does not take it. */
const HOME_TRIES = 3;
const HOME_AGAIN_MS = 500;

/** What became of work an external employee had from a hop (`runRef`: the run of its try). */
type HandedBack = {
  tenantId: string;
  runRef?: string | undefined;
  /** Its answer, or why there is none. Empty: it ended without a word. */
  text: string;
  /** The run is over and the work is not: another run brings home what comes of it. */
  goesOn?: boolean;
  /** `text` is not its answer, but how the work it had begun ended, as this server says it. */
  ended?: boolean;
  /**
   * The hop itself (its `work`) goes no further, and `text` is why. That is said whatever became of the run, which
   * may never have got as far as the computer, and where the hop was asked for, wherever its card is by now.
   */
  byItsHop?: HandoffWork;
};

/**
 * Brings home what became of work an external employee had from a hop that is over: its computer was off and
 * the work waited, or it took longer than a hop waits. Through the queue, as an answer in time goes, and read
 * off the work itself ({@link handedOver}), which outlives the hop's row. False: the run was no hop's. Whoever
 * tells it, and however often, it is said once; and not at all of work its person stopped, nor of a turn that
 * was dropped before it began, which its notice says (`sayWhereTurnWasAsked`).
 */
export const handedWorkComesBack = (database: Database) => {
  const bring = bringsHome(database);
  return async (back: HandedBack): Promise<boolean> => {
    for (let left = HOME_TRIES - 1; ; left -= 1)
      try {
        return await bring(back);
      } catch (error) {
        // Nobody else has these words.
        if (left === 0) throw error;
        await Bun.sleep(HOME_AGAIN_MS);
      }
  };
};

const bringsHome =
  (database: Database) =>
  ({
    tenantId,
    runRef,
    text,
    goesOn,
    ended,
    byItsHop,
  }: HandedBack): Promise<boolean> =>
    runAsTenant(tenantId, async () => {
      const found =
        runRef && (await handedOver(database, tenantId, runRef, byItsHop));
      if (!found) return false;
      const { turn, askedBy, askedIn, doneBy } = found;
      if (
        !byItsHop &&
        (goesOn ||
          (turn && acpPromptOf(turn).dropped) ||
          (await turnTakenBack(database, tenantId, runRef)))
      )
        return true;
      const names = await botNamesFrom(database)([askedBy, doneBy]);
      const [fromName, toName] = [names.get(askedBy), names.get(doneBy)];
      const name = toName ?? doneBy;
      const why = byItsHop
        ? null
        : await whyNotDone(database, tenantId, runRef, found, name);
      const halfway =
        !byItsHop &&
        text.endsWith(CANCELLED) &&
        (await wasBegun(database, tenantId, runRef, found));
      const words = halfway
        ? // Instead of the line on a run that was stopped, which says to check first as well.
          text
            .slice(0, -CANCELLED.length)
            .replace(RUN_ENDED_EARLY, "")
            .trimStart() + cancelledHalfway(name)
        : text.replace(GO_ON, "要接着做，请再交代一次。");
      const said = why ?? (words || doneWithoutAWord(name));
      // This server's own words: for everybody in a group, as its other lines there are (`sayFixed`).
      const fixed =
        ended === true ||
        why !== null ||
        ["", doneWithoutAWord(name), couldNotFinish(name)].includes(text);
      const answer =
        fixed && (await isInGroup(database, askedIn))
          ? forEveryone(said)
          : said;
      await database.transaction(async (transaction) => {
        const hop = await hopOf(transaction, tenantId, doneBy, runRef, {
          open: true,
        });
        // One after the other with the hop's own end (`endsOwingFrom`).
        const [asked] = hop
          ? await transaction
              .select({
                payload: workItems.payload,
                finishedAt: workItems.finishedAt,
              })
              .from(workItems)
              .where(
                and(
                  eq(workItems.kind, HANDOFF_KIND),
                  eq(workItems.key, hop.key),
                ),
              )
              .for("update")
          : [];
        // Ended meanwhile, by its person or another server: nothing more is said of it.
        if (byItsHop && (!asked || asked.finishedAt)) return;
        const interim = interimOf(hop, runRef);
        await interimOver(transaction, interim, "its answer came");
        await owesNothing(transaction, interim);
        await offerAnswerHome(
          createWorkQueue(transaction as unknown as Database),
          {
            runId: runRef,
            depth: 1,
            task: found.card?.title ?? "",
            ...(asked?.payload as Partial<HandoffWork> | undefined),
            fromBotId: askedBy,
            toBotId: doneBy,
            actorId: tenantId,
            threadId: askedIn,
            ...(fromName ? { fromName } : {}),
            ...(toName ? { toName } : {}),
          },
          runRef,
          answer,
          // In time, it is the answer the conversation waits for still.
          { fixed, ...(hop && !asked?.finishedAt ? { hop: hop.key } : {}) },
        );
      });
      return true;
    });

/** Whether this conversation is a Bot's in a group: what comes home to it is read by everybody there. */
const isInGroup = async (
  database: Database,
  threadId: string,
): Promise<boolean> =>
  (
    await database
      .select({ threadId: groupBotThreads.threadId })
      .from(groupBotThreads)
      .where(eq(groupBotThreads.threadId, threadId))
      .limit(1)
  ).length > 0;

/** In the notice of a turn that had its time (`timeUpNotice`): where the work was asked, another one reads it. */
const GO_ON = /要接着做，请回复「继续」。/;

/** Its person gave the work to somebody else. Once `begun`, its computer may have done it all the same. */
const givenToAnother = (name: string, begun: boolean) =>
  `这件活换人接手了，${name}${begun ? "这边已经停下。做没做完请先核对。" : "没有开始做。"}`;
/** On the card of work that goes on from there, as its hop is over and no round has it. */
const NOT_DONE_ON_CARD =
  "转交过去的这一次没有做完就停了，不会再自己重做。要接着做请再催一下";
/** Its person cancelled it. */
const CANCELLED = "这件活已取消。";
/** The same once its computer had begun it. */
const cancelledHalfway = (name: string) =>
  `这件活已取消，${name}这边已经停下。做没做完请先核对。`;
/** What its person did with the card they follow, for which its hop goes no further. Of `name`, who had it. */
const OVER_ON_CARD: Record<
  "cancelled" | "moved" | "onCard" | "handedIn",
  (name: string, begun: boolean) => string
> = {
  cancelled: (name, begun) => (begun ? cancelledHalfway(name) : CANCELLED),
  moved: givenToAnother,
  // Often said only once the round that went on from there is over: true however that one stands by then.
  onCard: (name) =>
    `转交给${name}的这一次没有做成。这件活转到看板的卡上了，这里不会再自己重做一遍：有没有人在做请看那张卡，没有的话请在卡上再催一下。`,
  handedIn: (name) => `这件活${name}已经交了，结果在那张卡里。`,
};

/**
 * Why the turn of a hop's try ended before it was done, where that came from outside it: the run that followed
 * it only saw that it was stopped. Null: it was done, or how it ended says it all.
 */
const whyNotDone = async (
  database: Database,
  tenantId: string,
  runRef: string,
  found: HandedOver,
  name: string,
): Promise<string | null> => {
  const { turn, card, doneBy } = found;
  if (!turn || turn.status === "done") return null;
  const { accountCut, claimedAt } = acpPromptOf(turn);
  if (accountCut) return QUEUED_CUT_REASON;
  const { deviceId, createdAt } = turn;
  if (await computerChangedSince(database, tenantId, deviceId, createdAt))
    return (
      claimedAt ? HOP_OF_CHANGED_COMPUTER : TURN_OF_REMOVED_COMPUTER
    ).replace(HANDED_OVER, "这件活");
  if (card?.executorAgentId && card.executorAgentId !== doneBy)
    return givenToAnother(
      name,
      await wasBegun(database, tenantId, runRef, found),
    );
  if (!claimedAt) return null;
  // Stopped with the whole account, which the run that followed it only saw as a stop.
  const endedAt = isFinalAcpTurnStatus(turn.status)
    ? turn.updatedAt.getTime()
    : undefined;
  if (await accessLost(database, tenantId, claimedAt, endedAt))
    return voidedWhy(tenantId, runRef);
  const { paused } = await createBotLifecycleStore(database).get(
    tenantId,
    doneBy,
  );
  return paused ? pausedHalfway(name) : null;
};

/** It was done, and what was said of it went with the server that was to bring it home. */
const ANSWER_LOST =
  "这件活做完了，做完时说的话没有传回来，结果请到它的电脑上核对。";

/** What to bring home of a hop's turn that is over and that no run followed to its end (`closed` in relay.ts). */
export const endedUnfollowed = ({
  status,
  failed,
  why,
}: Pick<AcpClosedTurn, "status" | "failed" | "why">): string => {
  if (status === "done") return failed ? LEFT_WORK.failed : ANSWER_LOST;
  if (why === "cancelled") return CANCELLED;
  return LEFT_WORK[why ?? "stopped"];
};

/** Brings that home (`createLeftWork`'s `bringBack`). */
export const handedWorkEnds = (database: Database) => {
  const comesBack = handedWorkComesBack(database);
  return ({
    tenantId,
    runRef,
    ...turn
  }: Pick<AcpClosedTurn, "tenantId" | "status" | "failed" | "why"> & {
    runRef?: string | undefined;
  }): Promise<boolean> =>
    comesBack({ tenantId, runRef, text: endedUnfollowed(turn), ended: true });
};

/** The card of a hop's try that is over and that nobody followed to its end: closed with the server that went. */
const closesCard =
  ({
    database,
    board,
  }: {
    database: Database;
    board?: Pick<TaskProjector, "finished"> | undefined;
  }) =>
  async (tenantId: string, runRef: string, failed: boolean): Promise<void> => {
    const [card] = await runAsTenant(tenantId, () =>
      database
        .select({ status: tasks.status })
        .from(tasks)
        .where(and(eq(tasks.tenantId, tenantId), eq(tasks.runRef, runRef)))
        .limit(1),
    );
    // Handed in already: what was made for it stays.
    if (card && card.status !== "awaiting_review")
      await board?.finished({
        tenantId,
        runRef,
        failed,
        ...(failed ? { onlyUnsettled: true } : {}),
      });
  };

/**
 * Brings home what came of a hop's turn that is over (`runRef`), where whoever followed it went before it did,
 * and says the same on its card.
 */
const closesUnfollowed = (deps: {
  database: Database;
  board?: Pick<TaskProjector, "finished"> | undefined;
}) => {
  const ends = handedWorkEnds(deps.database);
  const closes = closesCard(deps);
  return async ({
    tenantId,
    runRef,
    ...ended
  }: Pick<AcpClosedTurn, "tenantId" | "status" | "failed"> & {
    runRef: string;
  }) => {
    await closes(
      tenantId,
      runRef,
      ended.status !== "done" || ended.failed === true,
    );
    await ends({ tenantId, runRef, ...ended });
  };
};

/**
 * Brings home what is still owed of handed-over work (`endsOwingFrom`) that has been over for a while: the
 * server that was to do it went at that moment, or the database did not take it. Nobody else looks at such a
 * turn again. Returns how many.
 */
export const bringHomeWhatIsOwed = (deps: {
  database: Database;
  board?: Pick<TaskProjector, "finished"> | undefined;
  tellDropped?: TellDropped;
}) => {
  const { database, tellDropped } = deps;
  const closes = closesUnfollowed(deps);
  return async (): Promise<number> => {
    // Everybody's: which work it is and how it ended, no more. What follows is done in each person's own frame.
    const owed = await runAsTenant("platform", () =>
      database
        .select({
          key: workItems.key,
          tenantId: acpTurns.tenantId,
          runRef: sql<string>`${workItems.payload}->>'owes'`,
          status: acpTurns.status,
          failed: sql<boolean>`coalesce((${acpTurns.prompt}->>'failed')::boolean, false)`,
          dropped: sql<boolean>`coalesce(${cutMark} in (${CUT_MARKS.untold}, ${CUT_MARKS.told}), false)`,
        })
        .from(workItems)
        .innerJoin(
          acpTurns,
          and(
            eq(acpTurns.tenantId, workItems.tenantId),
            sql`${acpTurns.prompt}->>'runRef' = ${workItems.payload}->>'owes'`,
          ),
        )
        .where(
          and(
            eq(workItems.kind, HANDOFF_KIND),
            sql`${workItems.payload}->>'owes' is not null`,
            inArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
            sql`${acpTurns.updatedAt} < now() - interval '1 minute'`,
          ),
        )
        // Not the same ones each time: what cannot be brought home would hold everybody else's place.
        .orderBy(sql`random()`)
        .limit(50),
    );
    const bring = async ({
      key,
      failed,
      dropped,
      ...turn
    }: (typeof owed)[number]) => {
      const { tenantId, runRef } = turn;
      const own = <T>(body: () => Promise<T>) => runAsTenant(tenantId, body);
      if (dropped) {
        // Owed still, it was not said, also where it is marked as told: the server went in between.
        await own(() => untellDropped(database, tenantId, runRef));
        await tellDropped?.(tenantId);
        // Its conversation is busy: the next round.
        if (!(await own(() => toldOfDropped(database, tenantId, runRef))))
          return;
      } else await closes({ ...turn, ...(failed ? { failed } : {}) });
      // Also where nothing is said of it, its person having stopped it.
      await own(() => owesNothing(database, eq(workItems.key, key)));
    };
    // The next round tries it again. Everybody else's does not wait for it.
    for (const each of owed)
      await bring(each).catch((error: unknown) =>
        console.error(
          "What is owed of a hop could not be brought home.",
          error,
        ),
      );
    return owed.length;
  };
};

/** How long ago a turn ended whose run may still be handing in, and about to bring its answer home. */
const JUST_OVER = sql`interval '15 seconds'`;

/**
 * How it stands with the work an external employee had from a hop's tries (`runIds`, oldest first): by the one
 * still open, or else by the last. Null: nobody had it. In the person's own frame.
 */
const lastTry = async (
  database: Database,
  work: HandoffWork,
  runIds: string[],
  key: string,
) => {
  const runRef = sql<string>`${acpTurns.prompt}->>'runRef'`;
  const had = await database
    .select({
      name: agents.name,
      status: acpTurns.status,
      prompt: acpTurns.prompt,
      runRef,
      card: sql<
        string | null
      >`(select ${tasks.status} from ${tasks} where ${tasks.tenantId} = ${acpTurns.tenantId} and ${tasks.runRef} = ${runRef} limit 1)`,
      justOver: sql<boolean>`${acpTurns.updatedAt} > now() - ${JUST_OVER}`,
    })
    .from(acpTurns)
    .innerJoin(agents, eq(agents.id, acpTurns.agentId))
    .where(
      and(
        eq(acpTurns.tenantId, work.actorId),
        eq(acpTurns.agentId, work.toBotId),
        inArray(runRef, runIds),
      ),
    )
    .orderBy(desc(acpTurns.createdAt));
  const open = had.find(({ status }) => !isFinalAcpTurnStatus(status));
  const last = open ?? had[0];
  if (!last) return null;
  const rows = await database
    .select({ key: workItems.key, payload: workItems.payload })
    .from(workItems)
    .where(
      and(
        eq(workItems.kind, HANDOFF_KIND),
        inArray(workItems.key, [key, relayKey(last.runRef)]),
      ),
    );
  const { failed, claimedAt, dropped } = acpPromptOf(last);
  // Not by the hop's last error, which may be an earlier try's, or of what came after the work was done.
  const { failedTry } = (rows.find((row) => row.key === key)?.payload ??
    {}) as { failedTry?: number };
  const wrong =
    last.status === "done"
      ? // The version before did not write either down, and its card says how that try went.
        failed === true || (!claimedAt && last.card === "failed")
      : !open && (failedTry ?? 0) > runIds.indexOf(last.runRef);
  /** What came of it is on its way home already, or its notice says it. */
  const said = dropped === true || rows.some((row) => row.key !== key);
  return {
    runRef: last.runRef,
    name: last.name,
    status: last.status,
    open: open !== undefined,
    done: last.status === "done" && !wrong,
    said,
    /** That try went wrong by itself: the hop goes on, or says so. */
    wentWrong: wrong && !said,
    dropped: dropped === true,
    /** Whoever followed it may be about to say how it ended. */
    justOver: last.justOver,
  };
};

/**
 * For a hop that is given up (`why`) after these tries of it: brings home what became of the work, and closes
 * its card where that is left. `soon`: it ended just now, and not because of this. `done`: it was done all the
 * same. `open`: it is not over, and goes on over a pause (`paused`). `why`: over as its card has it, for this rather
 * than what it is given up for. False: nobody had it, or its try went wrong, and only the hop says what became of it.
 */
const givenUpAfter = (deps: {
  database: Database;
  board?: Pick<TaskProjector, "finished"> | undefined;
  tellDropped?: TellDropped;
}) => {
  const { database, tellDropped } = deps;
  const comesBack = handedWorkComesBack(database);
  const endsWithItsCard = endsWithItsCardFrom(database);
  const closes = closesCard(deps);
  return async (
    work: HandoffWork,
    runIds: string[],
    key: string,
    why: string,
    { atWork, paused }: GivenUp,
  ): Promise<GivenUpAs> => {
    const last = await lastTry(database, work, runIds, key);
    if (last?.open && paused) return "open";
    if (last?.wentWrong && !atWork)
      await closes(work.actorId, last.runRef, true);
    if (!last || last.wentWrong) {
      const over = (await isExternalEmployee(
        database,
        work.actorId,
        work.toBotId,
      ))
        ? await endsWithItsCard(work, { runIds, last: last?.runRef })
        : null;
      if (over?.why) return { why: over.why };
      if (over) return over.handedIn ? "done" : "said";
    }
    if (!last) return false;
    const { runRef, done } = last;
    if (last.wentWrong) {
      // The hop says why it goes no further, but for a pause.
      if (!paused) return false;
      const ended = { runRef, text: pausedHalfway(last.name), ended: true };
      const said = { ...ended, tenantId: work.actorId, byItsHop: work };
      return (await comesBack(said)) && "said";
    }
    if (last.dropped) await tellDropped?.(work.actorId);
    if (!last.said) {
      if (!last.open && !atWork) {
        if (last.justOver) return "soon";
        await closes(work.actorId, runRef, !done);
      }
      const text = done ? ANSWER_LOST : why;
      const ended = { tenantId: work.actorId, runRef, text, ended: true };
      if (!(await comesBack(ended))) return false;
    }
    return done ? "done" : "said";
  };
};

/** Whether an external employee's computer had done the work of this run (`workIsDone` in handoff-delivery.ts). */
const workIsDoneFrom =
  (database: Database) =>
  ({ actorId, runId }: { actorId: string; runId: string }): Promise<boolean> =>
    runAsTenant(actorId, async () => {
      const [turn] = await database
        .select()
        .from(acpTurns)
        .where(
          and(
            eq(acpTurns.tenantId, actorId),
            sql`${acpTurns.prompt}->>'runRef' = ${runId}`,
          ),
        )
        .orderBy(desc(acpTurns.createdAt))
        .limit(1);
      return turn?.status === "done" && !acpPromptOf(turn).failed;
    });

/**
 * What its person did with the card they follow, where an external employee's tries of a hop so far (`runIds`)
 * went wrong. Followed still, the card goes on with the `next` one, where there is to be one: what stops the card
 * stops the work, and nobody is asked to do what another card has. `over`: the hop goes no further, as they
 * cancelled it, gave it to somebody else, have what was made of it there, or had it go on from the card at all
 * (`goneOnFromCard`): the work is the card's from then on, whatever came of that and whoever stopped it. Begun again
 * by itself, it would be done twice, or after a stop. Its card stays with the last try that had the work (`last`)
 * then. In the person's own frame.
 */
const withItsCard = (
  database: Database,
  { actorId: tenantId, toBotId }: HandoffWork,
  {
    runIds,
    last,
    next,
  }: {
    runIds: string[];
    last: string | undefined;
    next?: string | undefined;
  },
): Promise<{
  runRef: string;
  over: keyof typeof OVER_ON_CARD;
  begun: boolean;
} | null> =>
  database.transaction(async (transaction) => {
    const [held] = await transaction
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.source, "handoff"),
          eq(tasks.tracked, true),
          inArray(tasks.runRef, runIds),
        ),
      )
      .orderBy(desc(tasks.createdAt))
      .limit(1)
      .for("update");
    if (!held) return null;
    // Asked once it is held: a nudge that had it until then is on it by now.
    const [card] = await transaction
      .select({
        id: tasks.id,
        status: tasks.status,
        by: tasks.executorAgentId,
        lastError: tasks.lastError,
        runRef: tasks.runRef,
        round: tasks.activeRunRef,
        threadRef: tasks.threadRef,
        handover: tasks.handoverPendingAt,
        // Within another, or their columns would be written without their tables here.
        begun: sql<boolean>`${begunOnCard(tenantId, { by: toBotId })}`,
        goneOn: sql<boolean>`${goneOnFromCard(tenantId)}`,
      })
      .from(tasks)
      .where(eq(tasks.id, held.id));
    if (!card?.runRef) return null;
    const over =
      card.status === "cancelled"
        ? "cancelled"
        : card.by !== toBotId
          ? "moved"
          : card.status === "awaiting_review" || card.status === "done"
            ? "handedIn"
            : card.goneOn
              ? "onCard"
              : null;
    const runRef = (over ? last : next) ?? card.runRef;
    if (card.status !== "failed" && runRef !== card.runRef)
      await transaction
        .update(tasks)
        .set({ runRef, updatedAt: sql`now()` })
        .where(eq(tasks.id, card.id));
    // No round has it, none waits for its computer (another card's in this conversation is no round of it), and
    // nothing it says so far has gone wrong: the card says so itself, or it would read as work somebody is at.
    const quiet =
      over === "onCard" &&
      card.status === "running" &&
      !card.round &&
      // Given back, and its conversation busy: the checker begins that round by itself.
      !card.handover &&
      !card.lastError &&
      (await transaction.$count(
        acpTurns,
        and(
          eq(acpTurns.tenantId, tenantId),
          eq(acpTurns.threadId, card.threadRef ?? ""),
          eq(acpTurns.agentId, toBotId),
          notInArray(acpTurns.status, [...FINAL_ACP_TURN_STATUSES]),
          sql`not ${onOpenCard(card.id)}`,
        ),
      )) === 0;
    if (quiet) {
      const error = NOT_DONE_ON_CARD;
      await transaction
        .update(tasks)
        .set({ lastError: error, updatedAt: sql`now()` })
        .where(eq(tasks.id, card.id));
      await appendTaskEvent(transaction, {
        tenantId,
        taskId: card.id,
        kind: "run_failed",
        actor: "system",
        detail: { runId: runRef, error },
      });
    }
    return over && { runRef, over, begun: card.begun };
  });

/** How a hop ended with its card (`endsWithItsCardFrom`). */
type EndedWithCard = {
  runRef: string;
  /** What was made of its work is on the card: it reads as the work it is. */
  handedIn: boolean;
  /** Why it is over, where its card says what came of it, or none of its tries had begun the work. */
  why?: string;
};

/**
 * Ends a hop as its person had its card end, or go on (`withItsCard`), and says so where it was asked. Null:
 * nothing of the kind, and the hop goes on, or says itself why it does not.
 */
const endsWithItsCardFrom = (database: Database) => {
  const comesBack = handedWorkComesBack(database);
  return async (
    work: HandoffWork,
    tries: Parameters<typeof withItsCard>[2],
  ): Promise<EndedWithCard | null> => {
    const { actorId: tenantId, toBotId } = work;
    const ended = await withItsCard(database, work, tries);
    if (!ended) return null;
    const { runRef, over } = ended;
    const names = await botNamesFrom(database)([toBotId]);
    const tried = tries.last !== undefined;
    const text = OVER_ON_CARD[over](
      names.get(toBotId) ?? toBotId,
      tried || ended.begun,
    );
    await comesBack({ tenantId, runRef, text, ended: true, byItsHop: work });
    const handedIn = over === "handedIn";
    if (over === "onCard") return { runRef, handedIn, why: GOES_ON_FROM_CARD };
    if (tried || handedIn) return { runRef, handedIn };
    return { runRef, handedIn, why: TAKEN_BACK_ON_CARD };
  };
};

/** Ends a hop whose last try went wrong as its card has it, if that is how it ends (`endsWithItsCardFrom`). */
const overOnItsCard = (database: Database) => {
  const endsWithItsCard = endsWithItsCardFrom(database);
  return async (
    work: HandoffWork,
    runIds: string[],
    key: string,
  ): Promise<EndedWithCard | null> => {
    const { actorId, toBotId } = work;
    if (!(await isExternalEmployee(database, actorId, toBotId))) return null;
    const last = await lastTry(database, work, runIds, key);
    // Somebody else says what comes of it, or has.
    if (last && (last.open || last.done || last.said)) return null;
    return endsWithItsCard(work, { runIds, last: last?.runRef });
  };
};

/**
 * What to say of a hop that is tried again though the external employee it is for had the work from an earlier
 * try (one of the runs `runIds`): it is waiting there or under way still. No text: it is over, and what came of
 * it is on its way home, which this sees to where the server that began it went first, or its person had its card
 * end or go on (`why`, where the hop ends for that). `soon`: it ended just now. Null: nobody had it, or the try that
 * had it last went wrong, and is tried again as ever. In the person's own frame.
 */
const alreadyAtItFrom = (deps: {
  database: Database;
  board?: Pick<TaskProjector, "finished"> | undefined;
}) => {
  const { database } = deps;
  const closes = closesUnfollowed(deps);
  const endsWithItsCard = endsWithItsCardFrom(database);
  return async (
    work: HandoffWork,
    runIds: string[],
    key: string,
  ): Promise<
    { runId: string; text: string; why?: string | undefined } | "soon" | null
  > => {
    const { actorId: tenantId, toBotId } = work;
    if (!(await isExternalEmployee(database, tenantId, toBotId))) return null;
    const runRef = sql<string>`${acpTurns.prompt}->>'runRef'`;
    const turnOf = (runs: string[]) =>
      and(eq(acpTurns.tenantId, tenantId), inArray(runRef, runs));
    const begun = new Set(
      (
        await database.select({ runRef }).from(acpTurns).where(turnOf(runIds))
      ).map((turn) => turn.runRef),
    );
    // The server of an earlier try may yet be about to hand its work over: it finds that it is not to
    // (`enqueue` in acp/turns.ts), or had done so by the time this is written down.
    for (const runId of runIds)
      if (!begun.has(runId))
        await database.transaction(async (transaction) => {
          await oneAtATimeFor(transaction, tenantId, runId);
          const [put] = await transaction
            .select({ id: acpTurns.id })
            .from(acpTurns)
            .where(turnOf([runId]))
            .limit(1);
          if (!put)
            await writeTakenBack(transaction, tenantId, `turn:${runId}`, {
              why: "stopped",
            });
        });
    const last = await lastTry(database, work, runIds, key);
    if (!last || last.wentWrong) {
      if (last) await closesCard(deps)(tenantId, last.runRef, true);
      const over = await endsWithItsCard(work, {
        runIds,
        last: last?.runRef,
        next: handoffRunId(key, runIds.length + 1),
      });
      return over && { runId: over.runRef, text: "", why: over.why };
    }
    if (last.open) return { runId: last.runRef, text: stillAtIt(last.name) };
    if (!last.said) {
      if (last.justOver) return "soon";
      await closes({ tenantId, runRef: last.runRef, status: last.status });
    }
    return { runId: last.runRef, text: "" };
  };
};

/**
 * Ends what this external employee still has under way, however long it has been at it, whoever gave it the work
 * and whichever server began it: for a pause, which reaches only the runs it knows of (`lifecycle.ts`), and not
 * one that follows work that had waited for the computer. Returns how many.
 */
export const endWorkUnderWay =
  (database: Database, relay: Pick<AcpRelay, "cancelTurn">) =>
  async (tenantId: string, agentId: string): Promise<number> => {
    const open = await database
      .select({ turnId: acpTurns.turnId })
      .from(acpTurns)
      .where(
        and(
          eq(acpTurns.tenantId, tenantId),
          eq(acpTurns.agentId, agentId),
          inArray(acpTurns.status, [...ACTIVE_ACP_TURN_STATUSES]),
        ),
      );
    const ended = await Promise.allSettled(
      open.map(({ turnId }) => relay.cancelTurn(tenantId, turnId, "paused")),
    );
    for (const each of ended)
      if (each.status === "rejected")
        console.error("A paused Bot's work could not be ended.", each.reason);
    return ended.filter(
      (each) => each.status === "fulfilled" && each.value === "cancelled",
    ).length;
  };

/** How often what is owed of handed-over work is looked for (`bringHomeWhatIsOwed`). */
const OWED_EVERY_MS = 60_000;

/**
 * The display names of these Bots, by id, read from this deployment's own rows. A Bot that is gone
 * is left out, and the caller says "another Bot" for it.
 */
export function botNamesFrom(database: Database) {
  return async (
    botIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> =>
    new Map(
      (
        await database
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(inArray(agents.id, [...botIds]))
      ).map((row) => [row.id, row.name]),
    );
}

/**
 * Handing work between Bots, started on this replica: the runner that claims hops, the delivery
 * that runs the addressed Bot, and the loop and queue wake-up that drive them.
 *
 * Moved out of index.ts verbatim. Returns the queue's wake-up listener, which index.ts holds so its
 * shutdown can give the connection back. Called only where handing work between Bots is on.
 *
 * This product's additions: a hop is board work under the run that asked (ticket 020: `board`), paid for
 * by the plan (ticket 022: `quota`); and where the server has a startup scope (`startup`), the
 * listener and the loop are owned by it, so a stopped startup stops them too. The runner is the one
 * the mounted runtime runs a person's turns through (the local thread store, R0).
 */
export async function startHandoffDelivery(deps: {
  config: DeploymentConfig;
  database: Database;
  bootAuditStore: AuditStore;
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  copilotRuntime: Pick<
    MountedCopilotRuntime,
    "agentFor" | "history" | "threadLock" | "threadRunner"
  >;
  threadIdentity: ThreadIdentity;
  groupConversations: GroupConversations;
  channelStore: ChannelStore;
  board?: TaskProjector;
  quota?: QuotaService;
  /** F03：员工有没有模型可调，见 `createHandoffDelivery` 的同名选项。 */
  modelNotConnected?: (agentId: string) => Promise<Error | null>;
  /** Take the conversation a hop runs in (`threads/one-at-a-time.ts`). */
  hold?: HoldConversation;
  /** Says a line where the hop was asked. False: that conversation is mid-run. */
  say?: (line: Line) => Promise<boolean>;
  /** How long a hop waits for its answer. Overridden by tests; see `createHandoffDelivery`. */
  hopWaitsMs?: number;
  /** Overridden by tests: {@link OWED_EVERY_MS}. */
  owedEveryMs?: number;
  tellDropped?: TellDropped;
  startup?: Pick<StartupScope, "acquire" | "acquireSync">;
}): Promise<WorkOfferedListener> {
  const {
    config,
    database,
    bootAuditStore,
    actorFor,
    copilotRuntime,
    threadIdentity,
    groupConversations,
    channelStore,
    say,
    owedEveryMs = OWED_EVERY_MS,
  } = deps;
  const comesBack = handedWorkComesBack(database);
  const runner = createHandoffRunner({
    queue: createWorkQueue(database),
    owner: workOwner("handoff"),
    auditStore: bootAuditStore,
    /*
     * The signed statement of the run the addressed Bot is about to start, carrying how deep the
     * chain has gone. Minted here, where the key lives, and one deeper than the run that asked.
     */
    sign: (work, claim) =>
      signHandoffDeliveryRun(work, config.keyEncryptionKey, undefined, claim),
    // The asking conversation, told what it is waiting on once the queue has moved for a hop.
    onSettled: (work) => channelStore.signalWork(work.threadId),
    answerGone: answerGoneFrom(database),
    answerIsShared: answerIsSharedIn(database),
    putBackIsVoid: (userId, runId) => voidPutBack(database, userId, runId),
    computerChanged: hopComputerChangedFrom(database),
    alreadyAtIt: alreadyAtItFrom(deps),
    endsOwing: endsOwingFrom(deps),
    comesBack: ({ actorId, runId, text }) =>
      comesBack({ tenantId: actorId, runRef: runId, text }),
    givenUpAfter: givenUpAfter(deps),
    overOnItsCard: overOnItsCard(database),
    ...(say ? { sayStopped: sayWhereHopWasAsked(database, say) } : {}),
    delivery: createHandoffDelivery({
      admission: serverTurnAdmission,
      // The hop is board work under the run that asked for it (ticket 020)...
      ...(deps.board ? { board: deps.board } : {}),
      // ...and board work the plan pays for, asked here because the hop's card is the hop's charge.
      ...(deps.quota ? { quota: deps.quota } : {}),
      // F03：没有模型可调的一跳，在问额度、开卡之前就停下。
      ...(deps.modelNotConnected
        ? { modelNotConnected: deps.modelNotConnected }
        : {}),
      /*
       * Built as the person, WITH THEIR ROLE. The desk resolved it to decide the hop was allowed; a
       * delivery that then rebuilt them as an ordinary user could not find the Bot the desk had just
       * agreed to, and the person was told it never answered.
       */
      agentFor: async ({ actorId, botId, fromBotId, initiator, threadId }) => {
        const actor = await actorFor(actorId).catch(() => null);
        if (!actor) {
          throw new Error(
            "who this is for could not be confirmed, so the Bot was not run",
          );
        }
        return copilotRuntime.agentFor({
          actor,
          botId,
          initiator: handoffInitiator(fromBotId, initiator),
          ...(threadId ? { threadId } : {}),
        });
      },
      history: copilotRuntime.history,
      // The conversation is held for the hop: an answer going home waits for what runs there.
      lock: deps.hold
        ? heldLock(copilotRuntime.threadLock, deps.hold)
        : copilotRuntime.threadLock,
      /*
       * A scratch thread of the addressed Bot's own, one per hop.
       *
       * An Intelligence thread has exactly one agent, so a second Bot cannot answer inside the first
       * Bot's conversation however it asks. Its turn runs here instead, unmapped to any channel, and
       * what it said comes back to the conversation that asked through the relay, written there
       * word for word as its own message. Minted with the deployment's own identity, like every
       * thread this deployment starts.
       */
      mintThreadId: () => threadIdentity.mint(),
      /*
       * The roster, told that a relayed answer landed. The delivery knows only the thread it ran
       * in; this resolves which channel shows that thread — a scratch thread maps to nothing and
       * announces nowhere, which is the point of a scratch thread.
       */
      announce: async (input) => {
        const [mapped] = await database
          .select({ channelId: intelligenceChannelMappings.channelId })
          .from(intelligenceChannelMappings)
          .where(eq(intelligenceChannelMappings.threadId, input.threadId))
          .limit(1);
        // A Bot's group thread maps to no channel; its answer goes to the shared transcript, marked
        // as the answering Bot's rather than the thread's own.
        if (!mapped) {
          await groupConversations.announceHandoff({
            threadId: input.threadId,
            actorId: input.actorId,
            agentId: input.answeredBy ?? input.agentId,
            // Every member reads it there: whose account it stopped with is not theirs to learn. Only where
            // these are this server's own words (`fixed`), or may hold some (`handoff-home.ts`): what an
            // employee answered itself stays as it is.
            text:
              input.fixed || input.answerId
                ? forEveryone(input.text)
                : input.text,
            answerId: input.answerId,
            ...(input.fixed ? { fixed: input.fixed } : {}),
          });
          return;
        }
        const actor = await actorFor(input.actorId).catch(() => null);
        if (!actor) return;
        await channelStore.recordActivity(actor, mapped.channelId, {
          text: input.text,
          agentId: input.agentId,
          at: new Date(),
        });
      },
      // The asking conversation shown as working while a hop runs in it. Keyed by thread, resolved
      // to its channel by the store; a scratch thread maps to none and signals nowhere.
      setBusy: (input) => channelStore.signalBusy(input.threadId, input.busy),
      // Who answered, for another Bot's answer in the conversation a forward hop quotes.
      botNames: botNamesFrom(database),
      newRunId: () => randomUUID(),
      // An external employee's work goes on when the hop stops waiting for it, and is brought home then.
      externalEmployee: async (botId) =>
        (await loadDeviceAcpEmployee(database, botId))?.name ?? null,
      workIsDone: workIsDoneFrom(database),
      comesBack: ({ actorId, runId, text, goesOn }) =>
        comesBack({ tenantId: actorId, runRef: runId, text, goesOn }),
      ...(deps.hopWaitsMs === undefined ? {} : { deadlineMs: deps.hopWaitsMs }),
      // The deployment's own runner, which is what the mounted runtime is running a person's turns
      // through, so the hop writes to the same store (R0: local threads).
      runner: copilotRuntime.threadRunner() as never,
    }),
  });

  const sweep = async () => {
    try {
      const report = await runner.sweep();
      if (report.delivered.length > 0 || report.skipped.length > 0) {
        console.info(JSON.stringify({ type: "bot-handoff", ...report }));
      }
    } catch (error) {
      // A sweep that failed must not take the loop with it: the next one may find the database back.
      console.warn(
        "[handoff] a sweep could not run:",
        error instanceof Error ? error.message : error,
      );
    }
  };

  /*
   * ONE SWEEP AT A TIME ON THIS REPLICA, from both callers below. A sweep poked while one is
   * running is remembered rather than started, and runs once the current one ends — a wake-up
   * that arrived mid-sweep may be for a hop the running sweep's claim already missed.
   */
  let sweeping = false;
  let sweepAgain = false;
  const kick = async () => {
    if (sweeping) {
      sweepAgain = true;
      return;
    }
    sweeping = true;
    try {
      do {
        sweepAgain = false;
        await sweep();
      } while (sweepAgain);
    } finally {
      sweeping = false;
    }
  };

  /*
   * Woken by the queue itself, from any replica: a person is waiting through every hop, and the
   * poll below would spend up to two seconds per leg doing nothing. The poll stays as the
   * backstop — a notification is a latency optimisation, and one lost in transit costs one
   * interval, never the work. See repeatAfterEach for why an interval must not be used: an
   * interval would start another sweep every two seconds while a five-minute delivery runs, each
   * claiming a different batch, and this replica's concurrent agent runs would grow with the
   * backlog rather than stopping at the limit it was asked for.
   */
  const owed = bringHomeWhatIsOwed(deps);
  const bringOwed = () =>
    owed().then(
      () => undefined,
      (error: unknown) =>
        console.warn(
          "[handoff] what is owed could not be brought home:",
          error,
        ),
    );
  const listen = () =>
    startWorkOfferedListener(config.databaseUrl, (kind) => {
      if (kind === HANDOFF_KIND) void kick();
    });
  const { startup } = deps;
  if (!startup) {
    const listener = await listen();
    repeatAfterEach(kick, 2_000);
    repeatAfterEach(bringOwed, owedEveryMs);
    return listener;
  }
  const listener = await startup.acquire(listen, (opened) => opened.stop());
  startup.acquireSync(
    () => repeatAfterEach(kick, 2_000),
    (loop) => loop.stop(),
  );
  startup.acquireSync(
    () => repeatAfterEach(bringOwed, owedEveryMs),
    (loop) => loop.stop(),
  );
  return listener;
}
