/**
 * A Bot's lifecycle as one person runs it: pause and resume, reset, how loudly it may reach them,
 * and where each kind of update goes.
 *
 * PAUSE IS ENFORCED WHERE WORK STARTS, not where it is requested. Every place that starts a Bot's
 * turn without a person typing — a routine firing, a responsibility's event, a hop from another Bot,
 * a follow-up the Bot scheduled for itself, every headless turn — asks {@link isBotPaused} (or
 * {@link guardBotTurn}, which also makes the turn stoppable) immediately before it starts. A queue
 * that was filled before the pause therefore drains into skips rather than into turns.
 *
 * A person whose access was taken away counts as having paused every Bot. What starts work asks that
 * itself, and earlier, to say why it skipped; asked again here it also reaches a turn that had passed
 * that question and was not yet running when the access went, which nothing else would stop.
 *
 * So does a person who has not agreed to the published terms (`legal/gate.ts`); the reason says so.
 *
 * FAILS CLOSED. When the deployment has wired this module and the question cannot be answered, the
 * answer is "paused": a Bot that might have been stopped must not be started on a guess.
 *
 * A process that never wired it (a unit test of some other module) answers "not paused", because
 * there is nobody who could have paused anything.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Database } from "../db/client";
import { botLifecycle, updateRoutingPreferences } from "../db/schema/lifecycle";
import type { DispatchTarget } from "../devices/channel";
import { giveUpWaiting } from "../devices/queue";
import { CONSENT_DUE_MESSAGE, consentDue } from "../legal/gate";
import { currentTenant, runAsTenant } from "../tenant/context";

/** The sentence every skipped dispatch records, so the trail and the run rows say the same thing. */
export const BOT_PAUSED_REASON = "The Bot is paused, so it did not run.";

export class BotPausedError extends Error {
  override name = "BotPausedError";
  constructor(reason: string = BOT_PAUSED_REASON) {
    super(reason);
  }
}

export type BotNotify = "all" | "needs_input" | "none";
/**
 * The kinds of update a person routes. `attention` is a ping: what their Bots' check-ins found that
 * needs them, at most once an hour, every Bot in one message ("Something needs you").
 */
export type UpdateKind = "progress" | "decision" | "question" | "attention";
export type UpdateTransport =
  | "slack"
  | "teams"
  | "sms"
  | "push"
  | "wechat"
  | "feishu"
  | "dingtalk"
  | "wecom";
export const UPDATE_KINDS: readonly UpdateKind[] = [
  "progress",
  "decision",
  "question",
  "attention",
];
export const UPDATE_TRANSPORTS: readonly UpdateTransport[] = [
  "slack",
  "teams",
  "sms",
  "push",
  "wechat",
  "feishu",
  "dingtalk",
  "wecom",
];

/**
 * `tenant` is the frame the turn was started in, which is the tenant its pause row lives in (G01).
 * The cross-replica watcher has no frame of its own, so it re-reads each pause as that tenant.
 */
type RunningTurn = {
  controller: AbortController;
  startedAt: number;
  tenant: string;
};

/**
 * How long a turn registered by {@link guardBotTurn} is kept after it started.
 *
 * The turn runner never reports that it finished (the guard is one line at its top), so entries are
 * dropped by age: twice the longest a headless turn may run. Aborting one that already finished is
 * harmless, so erring long costs nothing but a map entry.
 */
const TURN_RETENTION_MS = 10 * 60_000;
/** How often running turns are checked against pauses made on other replicas. */
const CROSS_REPLICA_CHECK_MS = 5_000;
/**
 * How many checks in a row may fail before the watcher stops a pair's turns. A turn never STARTS
 * on an unreadable pause, but one slow query must not stop every turn on the replica, for every
 * person and Bot. Three checks is fifteen seconds of a database that stays unreadable.
 */
const UNREADABLE_CHECKS_BEFORE_STOP = 3;

const state: {
  database?: Database;
  accessRevokedOf?: (userId: string) => Promise<boolean>;
  running: Map<string, Set<RunningTurn>>;
  /** Consecutive failed pause reads per pair, reset by the next read that answers. */
  unreadable: Map<string, number>;
  watcher?: ReturnType<typeof setInterval>;
} = { running: new Map(), unreadable: new Map() };

const keyOf = (ownerUserId: string, agentId: string) =>
  JSON.stringify([ownerUserId, agentId]);

/** Wire the pause switch to the deployment's database. Called once at start-up. */
export function configureBotLifecycle(options: {
  database: Database;
  /** Whether this person's access was taken away (`tenant/access.ts`). */
  accessRevokedOf?: (userId: string) => Promise<boolean>;
}) {
  state.database = options.database;
  state.accessRevokedOf = options.accessRevokedOf;
}

/** For tests: run the cross-replica check now instead of waiting for its interval. */
export const checkRunningTurnsForTests = () => checkRunningTurns();

/** For tests: forget the wiring and every tracked turn. */
export function resetBotLifecycleForTests() {
  state.database = undefined;
  state.accessRevokedOf = undefined;
  state.running.clear();
  state.unreadable.clear();
  if (state.watcher) clearInterval(state.watcher);
  state.watcher = undefined;
}

/**
 * Why nothing may start: this person paused this Bot, lost their access, or has not agreed to the terms.
 * `null` when nothing stops it, `undefined` when the read failed (and is logged).
 */
async function readPause(
  database: Database,
  ownerUserId: string,
  agentId: string,
): Promise<string | null | undefined> {
  try {
    const [row] = await database
      .select({ pausedAt: botLifecycle.pausedAt })
      .from(botLifecycle)
      .where(
        and(
          eq(botLifecycle.ownerUserId, ownerUserId),
          eq(botLifecycle.agentId, agentId),
        ),
      )
      .limit(1);
    if (row?.pausedAt || (await state.accessRevokedOf?.(ownerUserId)) === true)
      return BOT_PAUSED_REASON;
    return (await consentDue(ownerUserId)) ? CONSENT_DUE_MESSAGE : null;
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "bot-pause-check-failed",
        agentId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return undefined;
  }
}

/**
 * Why this person's Bot must not start now, as the skipped run records it, or `null` when it may.
 *
 * Fails closed once wired: a read that throws answers "paused" and says why in the log.
 */
export async function botPauseReason(
  ownerUserId: string,
  agentId: string,
): Promise<string | null> {
  const database = state.database;
  if (!database) return null;
  const reason = await readPause(database, ownerUserId, agentId);
  return reason === undefined ? BOT_PAUSED_REASON : reason;
}

/** Whether this person's Bot must not start now. See {@link botPauseReason}. */
export async function isBotPaused(
  ownerUserId: string,
  agentId: string,
): Promise<boolean> {
  return (await botPauseReason(ownerUserId, agentId)) !== null;
}

/**
 * The guard at the top of a headless turn: refuse if paused, otherwise hand back a signal that
 * aborts when this person pauses the Bot, on this replica at once and on any other within seconds.
 */
export async function guardBotTurn(input: {
  ownerUserId: string;
  agentId: string;
  signal?: AbortSignal;
}): Promise<AbortSignal> {
  const reason = await botPauseReason(input.ownerUserId, input.agentId);
  if (reason) throw new BotPausedError(reason);
  const controller = new AbortController();
  // Read from the frame the guard itself just read the pause in, never from the input.
  const tenant = currentTenant();
  const key = keyOf(input.ownerUserId, input.agentId);
  const now = Date.now();
  const turns = state.running.get(key) ?? new Set<RunningTurn>();
  for (const turn of turns)
    if (now - turn.startedAt > TURN_RETENTION_MS) turns.delete(turn);
  turns.add({ controller, startedAt: now, tenant });
  state.running.set(key, turns);
  startWatcher();
  return input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
}

/** Stop every turn this replica is running for this person and Bot. Returns how many. */
function stopRunningTurns(key: string): number {
  const turns = state.running.get(key);
  if (!turns) return 0;
  let stopped = 0;
  for (const turn of turns) {
    if (Date.now() - turn.startedAt <= TURN_RETENTION_MS) stopped += 1;
    // In the frame it was started in: one that lands from the watcher's, or from another person's, is
    // not theirs to stop, and the turn is then filed as broken off, whatever it had already asked.
    runAsTenant(turn.tenant, () => turn.controller.abort(new BotPausedError()));
  }
  state.running.delete(key);
  state.unreadable.delete(key);
  return stopped;
}

/**
 * Pauses made on another replica reach the turns running here through this poll.
 *
 * Only while something is being tracked, and unref'd, so an idle process pays nothing and a
 * one-shot process is never held open by it.
 */
function startWatcher() {
  if (state.watcher) return;
  state.watcher = setInterval(() => {
    void checkRunningTurns();
  }, CROSS_REPLICA_CHECK_MS);
  state.watcher.unref?.();
}

async function checkRunningTurns() {
  const now = Date.now();
  for (const [key, turns] of state.running) {
    for (const turn of turns)
      if (now - turn.startedAt > TURN_RETENTION_MS) turns.delete(turn);
    if (turns.size === 0) {
      state.running.delete(key);
      state.unreadable.delete(key);
    }
  }
  if (state.running.size === 0) {
    if (state.watcher) clearInterval(state.watcher);
    state.watcher = undefined;
    return;
  }
  const database = state.database;
  if (!database) return;
  for (const [key, turns] of [...state.running]) {
    const [ownerUserId, agentId] = JSON.parse(key) as [string, string];
    /*
     * Each pause is read as the tenant its turns were started in (G01). The interval has no frame of
     * its own — or, worse, the frame of whichever person's turn happened to start it — so a read left
     * to it ran as `system`, or as that one person, and row-level security hid every other person's
     * pause row: the read answered "not paused" and a pause made on another replica never stopped the
     * turn running here.
     */
    const answers: (string | null | undefined)[] = [];
    for (const tenant of new Set([...turns].map((turn) => turn.tenant)))
      answers.push(
        await runAsTenant(tenant, () =>
          readPause(database, ownerUserId, agentId),
        ),
      );
    const paused = answers.includes(undefined)
      ? undefined
      : answers.some((answer) => answer !== null);
    if (paused === undefined) {
      const failures = (state.unreadable.get(key) ?? 0) + 1;
      state.unreadable.set(key, failures);
      if (failures >= UNREADABLE_CHECKS_BEFORE_STOP) stopRunningTurns(key);
      continue;
    }
    state.unreadable.delete(key);
    if (paused) stopRunningTurns(key);
  }
}

export type BotLifecycleState = {
  agentId: string;
  paused: boolean;
  pausedAt: Date | null;
  notify: BotNotify;
};

export type BotLifecycleStore = ReturnType<typeof createBotLifecycleStore>;

/** The per-person rows, read and written. Authorization (may this person reach the Bot) is the caller's. */
export function createBotLifecycleStore(
  database: Database,
  /** What waited for these computers was given up by a pause: the conversations it came from are told. */
  onGivenUp?: (computers: DispatchTarget[]) => void,
  /**
   * Ends what goes on with no run of it known here: work handed to an external employee, which goes on at its
   * computer after a restart, and for longer than a run is tracked. In the person's frame. Returns how many.
   */
  endUnderWay?: (ownerUserId: string, agentId: string) => Promise<number>,
) {
  const upsert = (
    ownerUserId: string,
    agentId: string,
    values: { pausedAt?: Date | null; notify?: BotNotify },
    handle: Pick<Database, "insert"> = database,
  ) =>
    handle
      .insert(botLifecycle)
      .values({ ownerUserId, agentId, ...values })
      .onConflictDoUpdate({
        target: [botLifecycle.ownerUserId, botLifecycle.agentId],
        set: { ...values, updatedAt: sql`now()` },
      });

  return {
    async get(
      ownerUserId: string,
      agentId: string,
    ): Promise<BotLifecycleState> {
      const [row] = await database
        .select()
        .from(botLifecycle)
        .where(
          and(
            eq(botLifecycle.ownerUserId, ownerUserId),
            eq(botLifecycle.agentId, agentId),
          ),
        )
        .limit(1);
      return {
        agentId,
        paused: Boolean(row?.pausedAt),
        pausedAt: row?.pausedAt ?? null,
        notify: row?.notify ?? "all",
      };
    },

    /** Every Bot this person has paused, for the roster's badges. */
    async pausedFor(ownerUserId: string): Promise<string[]> {
      const rows = await database
        .select({ agentId: botLifecycle.agentId })
        .from(botLifecycle)
        .where(
          and(
            eq(botLifecycle.ownerUserId, ownerUserId),
            isNotNull(botLifecycle.pausedAt),
          ),
        );
      return rows.map((row) => row.agentId);
    },

    async notifyFor(
      ownerUserId: string,
      agentIds: string[],
    ): Promise<Record<string, BotNotify>> {
      if (agentIds.length === 0) return {};
      const rows = await database
        .select({ agentId: botLifecycle.agentId, notify: botLifecycle.notify })
        .from(botLifecycle)
        .where(
          and(
            eq(botLifecycle.ownerUserId, ownerUserId),
            inArray(botLifecycle.agentId, agentIds),
          ),
        );
      return Object.fromEntries(rows.map((row) => [row.agentId, row.notify]));
    },

    /**
     * Pause, and stop what this replica is running for the pair right now. Other replicas stop
     * theirs on their next check. Returns how many running turns were stopped here.
     *
     * What the Bot left waiting for a computer that is away is given up with it: it would run when that
     * computer comes online, and after a resume nobody would expect it any more.
     */
    async pause(ownerUserId: string, agentId: string): Promise<number> {
      const givenUp = await database.transaction(async (transaction) => {
        await upsert(
          ownerUserId,
          agentId,
          { pausedAt: new Date() },
          transaction,
        );
        return giveUpWaiting(transaction, ownerUserId, { botId: agentId });
      });
      const stopped = stopRunningTurns(keyOf(ownerUserId, agentId));
      if (givenUp.length > 0) onGivenUp?.(givenUp);
      // The same work, as a rule, seen from its other end.
      const ended = await endUnderWay?.(ownerUserId, agentId).catch(
        (error: unknown) => {
          console.error("What a paused Bot was at could not be ended.", error);
          return 0;
        },
      );
      return Math.max(stopped, ended ?? 0);
    },

    async resume(ownerUserId: string, agentId: string): Promise<void> {
      await upsert(ownerUserId, agentId, { pausedAt: null });
    },

    async setNotify(
      ownerUserId: string,
      agentId: string,
      notify: BotNotify,
    ): Promise<void> {
      await upsert(ownerUserId, agentId, { notify });
    },

    /** Where each kind of update goes. A kind with no row goes everywhere the person is reachable, except the opt-in transports (wechat). */
    async routing(
      ownerUserId: string,
    ): Promise<Record<UpdateKind, UpdateTransport[] | "all">> {
      const rows = await database
        .select()
        .from(updateRoutingPreferences)
        .where(eq(updateRoutingPreferences.ownerUserId, ownerUserId));
      const byKind = new Map(rows.map((row) => [row.kind, row.transports]));
      return Object.fromEntries(
        UPDATE_KINDS.map((kind) => [kind, byKind.get(kind) ?? "all"]),
      ) as Record<UpdateKind, UpdateTransport[] | "all">;
    },

    async setRouting(
      ownerUserId: string,
      kind: UpdateKind,
      transports: UpdateTransport[] | "all",
    ): Promise<void> {
      if (transports === "all") {
        await database
          .delete(updateRoutingPreferences)
          .where(
            and(
              eq(updateRoutingPreferences.ownerUserId, ownerUserId),
              eq(updateRoutingPreferences.kind, kind),
            ),
          );
        return;
      }
      const unique = [...new Set(transports)];
      await database
        .insert(updateRoutingPreferences)
        .values({ ownerUserId, kind, transports: unique })
        .onConflictDoUpdate({
          target: [
            updateRoutingPreferences.ownerUserId,
            updateRoutingPreferences.kind,
          ],
          set: { transports: unique, updatedAt: sql`now()` },
        });
    },
  };
}

/**
 * 要本人亲手打开才发的渠道。"all"（没有路由行的默认）不含它们，只有显式列出才算。
 * 微信：绑定不等于同意收通知（用户 2026-11-16 决定）。App 的 `update-routing.tsx` 里按同一规则显示开关。
 */
export const OPT_IN_TRANSPORTS: readonly UpdateTransport[] = ["wechat"];

export function routeAllows(
  transports: UpdateTransport[] | "all",
  transport: UpdateTransport,
): boolean {
  if (transports === "all") return !OPT_IN_TRANSPORTS.includes(transport);
  return transports.includes(transport);
}

/** What the delivery router calls its kinds, as the update kinds a person routes. */
const KIND_OF_DELIVERY: Record<
  "reply" | "question" | "approval" | "attention",
  UpdateKind
> = {
  reply: "progress",
  approval: "decision",
  question: "question",
  attention: "attention",
};

/**
 * What a delivery asks the route for. One Bot's reply, question or approval names that Bot. So does
 * a ping's chat message: it is posted in one Bot's conversation, as that Bot, so a Bot the person
 * told to notify them of nothing must not carry it. A ping's push names none: it folds several Bots'
 * items, and each Bot's notification preference was applied to its own items before the ping was
 * written (a Bot set to notify nothing contributes no item to one, see proactive/ping.ts), so only
 * the person's routing is left to decide it.
 */
export type UpdateRouteInput =
  | {
      ownerUserId: string;
      agentId: string;
      kind: "reply" | "question" | "approval";
    }
  | { ownerUserId: string; agentId?: string; kind: "attention" };

export type UpdateRoute = {
  /** Which update kind this delivery is, as the person's preferences name it. */
  kind: UpdateKind;
  /** Whether this delivery may leave the web at all (the per-Bot notification preference). */
  notify: boolean;
  /** Whether a transport may carry this delivery. Call once per binding or device. */
  allows: (transport: UpdateTransport) => boolean;
};

/**
 * The one lookup the delivery router consults before offering an outbox row.
 *
 * Combines the per-Bot notification preference (`none` sends nothing, `needs_input` sends
 * questions and approvals only) with the person's routing by kind. The web inbox and the sidebar
 * badges are not governed by this: they always show everything.
 *
 * FAILS OPEN TO THE DEFAULT, deliberately, and only here: a notification is a courtesy about work
 * that already happened, and a read that fails must not silently swallow a question somebody is
 * waiting to be asked. Unwired, it allows everything, which is the behaviour before this existed.
 */
export async function resolveUpdateRoute(
  input: UpdateRouteInput,
): Promise<UpdateRoute> {
  const kind = KIND_OF_DELIVERY[input.kind];
  const everything: UpdateRoute = {
    kind,
    notify: true,
    allows: (transport) => routeAllows("all", transport),
  };
  const database = state.database;
  if (!database) return everything;
  try {
    const store = createBotLifecycleStore(database);
    const [level, routing] = await Promise.all([
      input.agentId
        ? store.get(input.ownerUserId, input.agentId).then((row) => row.notify)
        : Promise.resolve<BotNotify>("all"),
      store.routing(input.ownerUserId),
    ]);
    const notify =
      level === "all" || (level === "needs_input" && kind !== "progress");
    const transports = routing[kind];
    return {
      kind,
      notify,
      allows: (transport) => notify && routeAllows(transports, transport),
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        type: "update-route-lookup-failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return everything;
  }
}
