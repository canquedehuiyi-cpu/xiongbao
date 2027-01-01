import { randomUUID } from "node:crypto";
import { workOwner } from "@xiongbao/shared/work-owner";
import { and, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { type AuditStore, handoffInitiator } from "../audit";
import type { StartupScope } from "../auth/role-writer-lifecycle";
import type { GroupConversations } from "../channels/group";
import type { ChannelStore } from "../channels/routes";
import type { ThreadIdentity } from "../channels/thread-identity";
import type { DeploymentConfig } from "../config";
import type { MountedCopilotRuntime } from "../copilot";
import type { Database } from "../db/client";
import {
  agentProfiles,
  agents,
  channels,
  groupBotThreads,
  intelligenceChannelMappings,
  tasks,
  threads,
  workItems,
} from "../db/schema";
import type { QuotaService } from "../quota/limits";
import type { TaskProjector } from "../tasks/projector";
import { asPlatform, runAsTenant } from "../tenant/context";
import { isInSharedGroup, voidPutBack } from "../tenant/void-records";
import { VOIDED_QUEUED, VOIDED_QUEUED_ACTED } from "../tenant/voided";
import { computerChangedSince } from "../threads/called-off";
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
} from "./acp/account-cut";
import { HANDOFF_KIND, handoffRunId } from "./handoff";
import { createHandoffDelivery } from "./handoff-delivery";
import {
  createHandoffRunner,
  type HandoffWork,
  relayKey,
} from "./handoff-runner";
import { signHandoffDeliveryRun } from "./handoff-signing";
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
 * Says where a hop was asked that it was given up, as the Bot that conversation is with: only that one
 * can speak there, and a hop two Bots deep was handed on by another. `handedTo` is named in it, since
 * more than one may be given up at once.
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
        ? text.replace(
            HANDED_OVER,
            (_, disabled = "") => `${disabled}交给${name}的这件活`,
          )
        : text,
    });
  };

/** How `DROPPED_TURN`, `TURN_OF_*`, `HOP_OF_CHANGED_COMPUTER` and `VOIDED_QUEUED` begin. */
const HANDED_OVER = /^(账号停用过，)?(?:之前排队|转交出去)的这件活/;

/**
 * Says that an external employee's waiting turn was given up, where it was asked: for work handed to
 * it, the conversation that handed it on, by the card its hop opened there, and not the scratch thread
 * nobody reads; for work given with @, the conversation it was given in, whoever's that is. Work one
 * employee hands another in a group is filed the same way, but under the group: said there, as every other
 * line of it. Its hop, over
 * since the turn was queued, then no longer reads as delivered. Queued by a second try, some of it may be
 * done: it is not said to be unbegun.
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
        const [found] = await database
          .select({ card: tasks, threadId: threads.id })
          .from(tasks)
          .innerJoin(threads, eq(threads.id, tasks.channelRef))
          .where(
            and(
              eq(tasks.tenantId, tenantId),
              eq(tasks.runRef, runRef),
              eq(tasks.source, "handoff"),
            ),
          )
          .limit(1);
        if (!found) return null;
        const { card } = found;
        const hops = await database
          .select({ key: workItems.key, attempts: workItems.attempts })
          .from(workItems)
          .where(
            and(
              eq(workItems.tenantId, tenantId),
              eq(workItems.kind, HANDOFF_KIND),
              isNotNull(workItems.finishedAt),
              sql`${workItems.payload}->>'toBotId' = ${agentId}`,
            ),
          );
        // Which try of which hop queued it.
        const hop = hops
          .map(({ key, attempts }) => ({
            key,
            nth:
              1 +
              Array.from({ length: attempts }, (_, before) =>
                handoffRunId(key, before + 1),
              ).indexOf(runRef),
          }))
          .find(({ nth }) => nth > 0);
        const triedBefore = hop
          ? hop.nth > 1
          : await failedBefore(database, card);
        const why = !triedBefore
          ? text
          : text === TURN_OF_REMOVED_COMPUTER
            ? HOP_OF_CHANGED_COMPUTER
            : text === VOIDED_QUEUED || text === VOIDED_QUEUED_ACTED
              ? VOIDED_QUEUED_ACTED
              : text === DROPPED_TURN
                ? QUEUED_CUT_REASON
                : HOP_OF_ANOTHERS_EMPLOYEE;
        if (hop) {
          const row = (key: string) =>
            and(eq(workItems.kind, HANDOFF_KIND), eq(workItems.key, key));
          await database
            .update(workItems)
            .set({ lastError: why })
            .where(row(hop.key));
          // "It goes on once the computer is back", still on its way there, would be the last word.
          await database
            .update(workItems)
            .set({ finishedAt: sql`now()`, lastError: why })
            .where(
              and(
                row(relayKey(hop.key)),
                isNull(workItems.finishedAt),
                isNull(workItems.claimedBy),
              ),
            );
        }
        return { threadId: found.threadId, text: why };
      }));
    return sayWhereHopWasAsked(
      database,
      say,
    )({ ...line, threadId, ...asked, handedTo: agentId });
  };

/** Whether an earlier try of a card's hop went wrong, by the card it left: the hop's row is gone in a day. */
const failedBefore = async (
  database: Database,
  card: typeof tasks.$inferSelect,
): Promise<boolean> =>
  (
    await database
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, card.tenantId),
          eq(tasks.source, "handoff"),
          eq(tasks.status, "failed"),
          eq(tasks.title, card.title),
          sql`${tasks.executorAgentId} is not distinct from ${card.executorAgentId}`,
          sql`${tasks.channelRef} is not distinct from ${card.channelRef}`,
          sql`${tasks.parentTaskId} is not distinct from ${card.parentTaskId}`,
          lt(tasks.createdAt, card.createdAt),
        ),
      )
      .limit(1)
  ).length > 0;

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
  } = deps;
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
            // Every member reads it there: whose account it stopped with is not theirs to learn.
            text: forEveryone(input.text),
            answerId: input.answerId,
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
  const listen = () =>
    startWorkOfferedListener(config.databaseUrl, (kind) => {
      if (kind === HANDOFF_KIND) void kick();
    });
  const { startup } = deps;
  if (!startup) {
    const listener = await listen();
    repeatAfterEach(kick, 2_000);
    return listener;
  }
  const listener = await startup.acquire(listen, (opened) => opened.stop());
  startup.acquireSync(
    () => repeatAfterEach(kick, 2_000),
    (loop) => loop.stop(),
  );
  return listener;
}
