import { AsyncLocalStorage } from "node:async_hooks";
import type { DeviceChannel, DispatchTarget } from "../../devices/channel";
import { consentDue } from "../../legal/gate";
import { RUN_STALE_MS } from "../../recovery/interrupted-runs";
import {
  type AcpTurnRow,
  type AcpTurnStore,
  acpPromptOf,
  isFinalAcpTurnStatus,
} from "./turns";

/**
 * The `acp.*` frames between the server and the runners (shared/acp.ts): up from a device to
 * whoever follows a turn, down from the server to a device, and the queued turns of a device that
 * has come back.
 *
 * A FRAME IS THE SOCKET'S TENANT'S AND DEVICE'S, OR NOBODY'S. The tenant and device are the
 * socket's (`from`), never the frame's. A frame of a turn is taken in only when that turn is this
 * tenant's, queued for this device, and of the employee and thread the frame names; a frame of no
 * turn (`acp.session`, an `acp.error` of an open) only when this device has had a turn of that
 * employee in that thread. Anything else is dropped and logged.
 *
 * THE DEVICE REPEATS ITSELF. On every reconnect the runner sends `acp.inventory` first, then
 * everything it kept: every frame of every turn not over yet, and of every ended turn whose end it
 * has no proof of delivery for; then the permission requests it still waits on. So an
 * `acp.update` whose `seq` is not above the last one taken in for its turn is dropped (a gap is
 * fine: past its buffer limit the device compacts and `seq` skips), an ack or an end of a turn that
 * is already over is dropped, and a frame of no turn that was already taken in is dropped until the
 * server sends that lane a new `acp.open`.
 *
 * IN ORDER, PER DEVICE. Taking a frame in can ask the database (whose turn is it), so everything of
 * one device (its frames, and the work of `resumeQueued`) runs on one chain, one step after
 * another. `drain` waits for that chain: the runner lets an ended turn's frames go when a
 * heartbeat's ack comes back, so the heartbeat is acked only once what came before it is taken in.
 *
 * RECONCILING. `acp.inventory` lists every turn the runner process remembers. A turn the server
 * has as `sent`, `running` or `awaiting` on that device that the inventory does not list is gone
 * (the runner restarted, or never got it) and becomes `interrupted`, unless it was prompted on the
 * very connection the inventory came on (the runner wrote its inventory before that prompt
 * arrived) or is being started right now. A turn listed as `ended` whose end does not come with
 * the replay (its frames were let go) becomes `interrupted` too, two heartbeats later. A truncated
 * inventory (`truncated: true`, the runner could not fit it in one frame) interrupts nothing.
 * Whoever follows a turn ended this way gets an `acp.turn.end` with `interrupted: true` and
 * `reconciled: true`. One cancel can stop an employee's whole process, so several turns of one
 * employee can end `interrupted` together; each is ended once.
 *
 * NOBODY FOLLOWS IT HERE (an orphan). A turn's run lives in the process that started it. After this
 * server restarted (every deploy of a single replica), or when the device reconnects to another
 * server of the deployment, a frame or an inventory entry can arrive for a turn that is still live in
 * the database with no run of this process following it (`subscribe` with `run: true`) and none
 * being started. Its frames are not swallowed: `adoptTurn` starts a run that follows the turn from
 * here on (posted into its thread, finishing the board card the turn answers for), and the frame is
 * then taken in for it. The updates the gone run had already taken in (up to `lastSeq`) are lost with
 * it, so the adopting run gets their replay too, once each, without moving `lastSeq` (`replayTo`).
 * One adoption per turn: a frame that comes while one is under way waits for it. A permission request with no run to carry it goes straight to `permission`
 * (the bridge), so its hirer still gets the card. A turn that cannot be adopted (its employee is
 * gone, moved, or the thread is not its own any more) is cancelled on the device (`acp.cancel`) and
 * ended `interrupted`. An adoption that throws takes nothing in (the device sends it all again).
 *
 * THE CONVERSATION MAY BE SOMEBODY ELSE'S JUST NOW. Work given with @ runs in another employee's
 * conversation, and that one may be answering there for minutes (`ConversationTaken`). Nothing is wrong
 * with the connection then, and it is not closed over it: other employees' commands run on it. The turn's
 * frames are kept (`held`), in order, and taken in as soon as a run can follow it; only what it asks its
 * person goes to them at once (`permission`), and what is said of that is kept in its place.
 * Where it is the turn's own run that has the conversation, on another server, nothing is kept: the computer
 * dials again, until it reaches that one.
 *
 * DONE THERE, NOT TOLD YET. A turn whose end is among the kept frames is over: the computer has let go of
 * it. No stop, pause, removal or inventory ends it another way then; what it said comes once the
 * conversation is free.
 *
 * NOR IS A SILENT ONE LEFT WITHOUT A RUN. A Stop, a cut and its time limit reach a turn only through the
 * run that follows it, and a turn can work for minutes without a frame. One whose run made way for a later
 * message is followed again as soon as the conversation is free (`followAgain`), and every heartbeat looks
 * for others.
 *
 * WHEN NOBODY WAS FOLLOWING A TURN THAT ENDS, `closed` is told (its open approvals expire, the card
 * the turn answers for is closed). `cancelTurn` (the hirer's stop of a queued or running turn, also
 * the way out of anything left stuck) ends a turn `cancelled` here and tells the device.
 *
 * STOPPED HERE, STILL RUNNING THERE. A turn the server already ended (`cancelled`, or `interrupted`)
 * that the device still works on (its inventory lists it running or awaiting, or it sends updates or
 * permission requests for it) is cancelled on the device: once per connection, so the device's lane
 * is not held behind a turn nobody waits for. A run that was told to stop says so at once
 * (`stopTurn`): from that moment on its turn has nobody following it and is not an orphan either, so
 * no frame of it starts another run, whatever the computer had already sent.
 *
 * EVERY JOB HAS A DEADLINE (`jobTimeoutMs`). A query that hangs must not hold one device's chain for
 * ever (every later frame and heartbeat of the device waits on it, reconnecting included): past the
 * deadline the job counts as failed (its frame is not taken in, so `drain` answers false and the
 * device sends it again on its next connection) and the chain goes on. A job given up on changes
 * nothing afterwards: every result it still awaits is refused (`guarded`), so a late status write
 * neither delivers nor moves `lastSeq`, and a late claim is put back in the queue.
 */

/** Where an up frame came from: the socket's tenant and device, and which connection of it. */
export type AcpFrameSource = DispatchTarget & { connectionId?: string };

export type AcpFrameListener = (frame: Record<string, unknown>) => void;

export type AcpRelay = {
  /** An `acp.*` frame from a runner's socket. Never throws; what is not taken in is logged. */
  fromRunner(from: AcpFrameSource, frame: Record<string, unknown>): void;
  /**
   * Every frame taken in for this turn, from now on: its own (ack, updates, permission requests,
   * errors, its end, once) and those of no turn of its lane while it is not over (`acp.session`, an
   * open's `acp.error`). A turn the inventory shows gone gets a made-up end (`reconciled: true`).
   * `run: true`: this listener is the run that carries the turn (an orphan is one with none).
   * `done`: the device said that the turn is done, which is being written down; its end comes after that.
   */
  subscribe(
    turnId: string,
    listener: AcpFrameListener,
    options?: { run?: boolean; done?: () => void },
  ): () => void;
  /** Writes a frame to the device from this process now; false when it is not connected here. */
  send(target: DispatchTarget, frame: Record<string, unknown>): boolean;
  /**
   * The run that carries this turn was told to stop: the device is told now, and the turn is ended
   * `cancelled` here (its run closes its own card). From this call on nobody goes on with it. False
   * when the device is not connected here: the row is the caller's to end, and the device is told once
   * it is back.
   */
  stopTurn(
    target: DispatchTarget,
    turn: { agentId: string; threadId: string; turnId: string },
  ): boolean;
  /**
   * When this device last connected here (its inventory, `Date.now()`): from then on it sends again
   * everything it kept, a turn that ended while it was away above all.
   */
  backAt(target: DispatchTarget): number | undefined;
  /** Frames of this turn that came while another run had its conversation have yet to reach its run. */
  holds(turnId: string): boolean;
  /**
   * The run that carried this turn made way for a later message, and the turn goes on: another run
   * follows it as soon as the conversation is free, without waiting for its next word. Never throws.
   */
  followAgain(target: DispatchTarget, turnId: string): Promise<void>;
  /**
   * The device is not allowed on any more and its connection is about to be closed (`leaving` in
   * devices/channel.ts). When its person's access was taken away (`suspended`), every turn on it is
   * told to stop first: once the connection is gone it goes on by itself, and is not let back in to
   * hear it. Only told: the runs here are ended by whoever stops them (`stopIfRevoked` in
   * threads/postgres-runner.ts), and the rows stay as they are. When the owner took the device itself
   * away (`removed`), nobody else ends them: every turn on it and every one that waits for it is
   * cancelled (`cancelTurn`), so that none is gone on with when the same computer comes back later. For
   * any other reason nothing is stopped: a computer paired again comes back and goes on. Never throws,
   * and never keeps the connection open long. True: what the device is doing had to stop.
   */
  leave(target: DispatchTarget): Promise<boolean>;
  /**
   * Called once per heartbeat. Starts, through `startQueuedTurn`, the oldest queued turn of every
   * lane of this device with no turn on the device, and answers how many started; one at work there
   * that no run follows is followed again. A turn is
   * claimed (`queued` → `sent`) before `startQueuedTurn` gets it, and put back in the queue when
   * that throws. Also called by the relay itself whenever a turn ends.
   */
  resumeQueued(target: DispatchTarget): Promise<number>;
  /**
   * Resolves once every frame from this device so far has been dealt with: false when a frame of
   * this connection (`target.connectionId`) could not be taken in (the database failed) since this
   * connection's last `drain`, true otherwise.
   */
  drain(target: AcpFrameSource): Promise<boolean>;
  /**
   * Stops one of the tenant's turns: a queued one never runs, a running one is cancelled on its
   * device (`acp.cancel`, when connected here) and ended `cancelled` here at once, so its lane goes
   * on. Whoever follows it gets an `acp.turn.end` with `stopReason: "cancelled"`; `closed` is told, and
   * why (`paused`: not its person's own stop of this piece of work).
   */
  cancelTurn(
    tenantId: string,
    turnId: string,
    why?: "cancelled" | "paused",
  ): Promise<AcpCancelOutcome>;
};

/** `cancelTurn`: stopped now, already over, or no such turn of this tenant. */
export type AcpCancelOutcome = "cancelled" | "over" | "missing";

/** A turn that ended here, for `closed`. */
export type AcpClosedTurn = {
  tenantId: string;
  deviceId: string;
  agentId: string;
  threadId: string;
  turnId: string;
  /** The board card the turn answers for (`acpPromptOf(row).runRef`). */
  runRef?: string;
  status: AcpTurnRow["status"];
  /**
   * What ended it, where the computer did not: its person cancelled it or paused the employee (`paused`), its
   * computer was taken away while it was at work (`removed`) or still waiting (`unstarted`), or is back without
   * it (`lost`); its turn had come and there was nowhere to do it any more (`gone`), or nobody to go on with it
   * once it was at work (`left`). `stopped`: the computer did, before it was done.
   */
  why?:
    | "cancelled"
    | "paused"
    | "removed"
    | "unstarted"
    | "lost"
    | "gone"
    | "left"
    | "stopped";
  /** It was done, and ended in an error (`AcpTurnPrompt.failed`). */
  failed?: true;
  /** A run followed it until it knew that the work was done, and left before that was written: it says what it was told. */
  handedIn?: true;
};

/** A deadline for one job of a device's chain (see the header). */
export const ACP_RELAY_JOB_TIMEOUT_MS = 10_000;

export type AcpRelayDeps = {
  channel: Pick<DeviceChannel, "notify" | "isReachable" | "connectionOf">;
  turns: AcpTurnStore;
  /**
   * Starts a claimed turn (status `sent`): sends its `acp.open` / `acp.prompt` through `send`, and
   * resolves once the prompt is written (not when the turn ends). A throw puts the turn back.
   */
  startQueuedTurn: (row: AcpTurnRow) => Promise<void>;
  /**
   * A live turn no run of this process follows (see the header): starts one that follows it and
   * resolves true once it is subscribed, or false when the turn cannot go on (the relay cancels
   * it). A throw takes the frame not in. Absent: frames are taken in for whoever listens, as before.
   */
  adoptTurn?: (row: AcpTurnRow) => Promise<boolean>;
  /**
   * A permission request taken in with no run to carry it: straight to the permission bridge. `say`: where
   * what the bridge says of it goes, until a run follows the turn.
   */
  permission?: (
    row: AcpTurnRow,
    frame: Record<string, unknown>,
    say?: (text: string) => void,
  ) => void;
  /**
   * A turn ended here: `followed` says whether a run of this process was following it (that run
   * closes its card; nobody else does otherwise). Never throws into the relay.
   */
  closed?: (turn: AcpClosedTurn, info: { followed: boolean }) => Promise<void>;
  /** Whether this tenant's person has lost their access altogether (`leave`). Absent: nobody has. */
  suspended?: (tenantId: string) => Promise<boolean>;
  /** Whether its owner took this device away (`leave`). Absent: nobody did. */
  removed?: (target: DispatchTarget) => Promise<boolean>;
  /** `ACP_RELAY_JOB_TIMEOUT_MS` unless set. */
  jobTimeoutMs?: number;
  /** How long a run passes for going on once its server is gone: `RUN_STALE_MS` unless set. */
  runStaleMs?: number;
  log?: (message: string) => void;
};

type Frame = Record<string, unknown>;
type Ending = Pick<AcpClosedTurn, "why" | "failed" | "handedIn">;

/** Why a turn is not followed yet: another run has its conversation. It is not the frame's fault. */
export class ConversationTaken extends Error {
  override name = "ConversationTaken";
  constructor(
    message: string,
    /** It is the turn's own run that has it. */
    readonly byItsOwnRun = false,
  ) {
    super(message);
  }
}

/** What the relay holds about a turn that is not over. */
type Turn = {
  tenantId: string;
  deviceId: string;
  agentId: string;
  threadId: string;
  turnId: string;
  status: AcpTurnRow["status"];
  lastSeq: number;
  /** The board card the turn answers for. */
  runRef?: string;
  /** Kept to hand to `adoptTurn` / `permission` without reading it again. */
  row: AcpTurnRow;
  /** Permission requests waiting for an answer. */
  requests: Set<string>;
  /** Errors taken in for this turn, serialized: a replay of one is dropped. */
  errors: Set<string>;
  saving: boolean;
  dirty: boolean;
  /**
   * Adopted after a restart: the updates up to here were taken in by a run that is gone, and the run
   * that follows the turn now gets their replay once each (`replayed`: the last one a run of this
   * process got; a run that made way has said what it had).
   */
  replayTo?: number;
  replayed: number;
};

/** How long `leave` may take: access that was taken away is not kept open for it. */
const LEAVE_MS = 2_000;
/** After a read that failed, `leave` asks again this much later. */
const LEAVE_RETRY_MS = 200;
/** When `followAgain` tries; after that the heartbeats do. */
const FOLLOW_AGAIN_MS = [100, 200, 400, 800, 1_600, 3_200, 6_400];
/** What a frame of such a turn waits for the conversation, before each further try to follow it. */
const FOLLOW_SOON_MS = [25, 50, 100, 200, 400, 800];
/** How often a turn whose frames are held is tried again. */
const HELD_AGAIN_MS = 1_000;
/** What is held for one turn at most: past either, its oldest updates go (the device keeps fewer). */
const HELD_KEPT = 10_000;
const HELD_BYTES_KEPT = 32 * 1024 * 1024;
const HELD_CUT = "这中间说的太多，前面一部分没有留下来。";
/** A run that left its turn may still have the conversation this long, to hand in what it had. */
const LEAVING_MS = 60_000;
/** Heartbeats after an inventory before a turn it listed as ended, with no end since, is gone. */
const ENDED_GRACE_BEATS = 2;
/** Frames of no turn remembered per lane, to drop their replays. */
const TURNLESS_KEPT = 32;
/** Turns found over, remembered so a replay of their frames does not ask the database each time. */
const FINALS_KEPT = 1000;
/** (connection, turn) pairs a cancel already went to, remembered at most. */
const CANCELS_KEPT = 1000;

class RelayJobTimeout extends Error {
  override name = "RelayJobTimeout";
}

/**
 * `work`, or a rejection once `ms` have passed (`expired` is called then). `work` itself is left to
 * settle on its own: what it awaits afterwards is refused (`guarded`), so it changes nothing more.
 */
function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  expired: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired();
      reject(
        new RelayJobTimeout(
          `a job took longer than ${ms} ms and was given up on`,
        ),
      );
    }, ms);
    timer.unref?.();
  });
  // A late failure of the abandoned job is not an unhandled rejection.
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const keyOf = (target: DispatchTarget) =>
  JSON.stringify([target.tenantId, target.deviceId]);

const laneOf = (
  target: DispatchTarget,
  agentId: string,
  threadId: string,
): string =>
  JSON.stringify([target.tenantId, target.deviceId, agentId, threadId]);

/** Frames that belong to one turn and carry its `turnId`. */
const TURN_FRAMES = new Set([
  "acp.turn.ack",
  "acp.update",
  "acp.permission.request",
  "acp.turn.end",
]);

/** What was said of a turn while no run followed it, among the frames held for it. */
export const ACP_SAID = "acp.said";

/** A turn's frames while another run has its conversation (see the header), in the order they came. */
type Held = {
  from: AcpFrameSource;
  frames: { frame: Frame; bytes: number }[];
  bytes: number;
  /** The last update's `seq`: the device sends them again on every connection. */
  lastSeq: number;
  /** Its end is among them. */
  ended: boolean;
  /** Its oldest updates had to go. */
  cut: boolean;
};

export function createAcpRelay(deps: AcpRelayDeps): AcpRelay {
  const { channel, startQueuedTurn } = deps;
  /**
   * The job of a device's chain this code runs in. Once it is given up on (`expired`), every result it
   * still awaits is refused, so a job that finishes late changes nothing: no status, no `lastSeq`, no
   * delivery. A claim that lands late is put back.
   */
  const jobScope = new AsyncLocalStorage<{ expired: boolean }>();
  function guarded<T>(work: Promise<T>, late?: (value: T) => void): Promise<T> {
    const scope = jobScope.getStore();
    if (!scope) return work;
    return work.then((value) => {
      if (!scope.expired) return value;
      late?.(value);
      throw new RelayJobTimeout(
        "a job given up on finished late; what it found is dropped",
      );
    });
  }
  /** The store itself, for writes that belong to no job (`saveSeq`, putting a claim back). */
  const store = deps.turns;
  /** The store as a job of the chain uses it (`guarded`). */
  const turns = new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args) as Promise<unknown>;
        if (property !== "claim") return guarded(out);
        return guarded(out, (row) => {
          if (row)
            void store
              .unclaim(args[0] as string, args[1] as string)
              .catch(() => undefined);
        });
      };
    },
  }) as AcpTurnStore;
  /** turnId → its adoption still under way, shared by every frame that waits for it. */
  const adopting = new Map<string, Promise<boolean>>();
  const log = deps.log ?? ((message: string) => console.warn(message));
  const { jobTimeoutMs = ACP_RELAY_JOB_TIMEOUT_MS, runStaleMs = RUN_STALE_MS } =
    deps;
  const startedAt = Date.now();

  const chains = new Map<string, Promise<void>>();
  /**
   * device → the connections (or, for a source without one, the device itself) whose frame could
   * not be taken in since that connection's last `drain`. Per connection: a failure on a connection that
   * is gone was replayed on the new one, and must not close that one too.
   */
  const failed = new Map<string, Set<string>>();
  const failKey = (source: AcpFrameSource) =>
    source.connectionId === undefined ? "" : source.connectionId;
  const known = new Map<string, Turn>();
  const listeners = new Map<string, Set<AcpFrameListener>>();
  /** turnId → who is told as soon as the device says it is done (`subscribe` with `done`). */
  const whenDone = new Map<string, () => void>();
  /** turnId → how many of its listeners are runs carrying it (`subscribe` with `run: true`). */
  const runs = new Map<string, number>();
  /** turnId → a turn found over (see `FINALS_KEPT`). */
  const finals = new Map<string, Turn>();
  /** Turns whose run was told to stop (`stopTurn`), until they are over in the database. */
  const stopping = new Set<string>();
  /** `[connection, turnId]` → a cancel already sent there for a turn the server ended. */
  const cancelled = new Map<string, true>();
  /** turnId → the connection its `acp.prompt` last went out on. */
  const promptedOn = new Map<string, string | null>();
  /** Claimed by `resumeQueued`, `startQueuedTurn` not settled yet. */
  const starting = new Set<string>();
  /** turnId → the connection a frame of it was last not taken in on: nothing after it is, there. */
  const missedOn = new Map<string, string>();
  const held = new Map<string, Held>();
  /** turnId → when the last run of this process that carried it let go of it. */
  const leftAt = new Map<string, number>();
  /** device → when its last inventory came. */
  const back = new Map<string, number>();
  /** device → turnId → heartbeats left before a turn listed `ended` with no end is gone. */
  const endedPending = new Map<string, Map<string, number>>();
  /** lane → frames of no turn taken in since the lane's last `acp.open`. */
  const turnless = new Map<string, Set<string>>();
  /** (tenant, device, requestId) → turnId: a request id is the device's, never global. */
  const requestTurn = new Map<string, string>();
  const requestKey = (target: DispatchTarget, requestId: string) =>
    JSON.stringify([target.tenantId, target.deviceId, requestId]);

  /** A frame of this connection was not taken in: its next `drain` says so. */
  function notTakenIn(source: AcpFrameSource) {
    const key = keyOf(source);
    const set = failed.get(key) ?? new Set<string>();
    set.add(failKey(source));
    failed.set(key, set);
  }

  /** Runs `job` after everything queued for this device. `critical`: a failure fails `drain`. */
  function serial<T>(
    target: AcpFrameSource,
    job: () => Promise<T>,
    critical: boolean,
  ): Promise<T> {
    const key = keyOf(target);
    const run = (chains.get(key) ?? Promise.resolve()).then(() => {
      const scope = { expired: false };
      return withDeadline(jobScope.run(scope, job), jobTimeoutMs, () => {
        scope.expired = true;
      });
    });
    const tail = run.then(
      () => undefined,
      (error) => {
        if (critical) notTakenIn(target);
        log(
          `acp: ${target.tenantId}/${target.deviceId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  function deliver(turnId: string, frame: Frame) {
    for (const listener of [...(listeners.get(turnId) ?? [])]) {
      try {
        listener(frame);
      } catch (error) {
        log(
          `acp: a listener of turn ${turnId} threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  const followed = (turnId: string) => (runs.get(turnId) ?? 0) > 0;

  const fromRow = (row: AcpTurnRow): Turn => ({
    tenantId: row.tenantId,
    deviceId: row.deviceId,
    agentId: row.agentId,
    threadId: row.threadId,
    turnId: row.turnId,
    status: row.status,
    lastSeq: row.lastSeq,
    ...(acpPromptOf(row).runRef ? { runRef: acpPromptOf(row).runRef } : {}),
    row,
    replayed: 0,
    requests: new Set(),
    errors: new Set(),
    saving: false,
    dirty: false,
  });

  /** Everything held about a turn that is over. */
  function forget(turn: Turn) {
    if (known.get(turn.turnId) === turn) known.delete(turn.turnId);
    if (isFinalAcpTurnStatus(turn.status))
      remember(finals, turn.turnId, turn, FINALS_KEPT);
    promptedOn.delete(turn.turnId);
    missedOn.delete(turn.turnId);
    held.delete(turn.turnId);
    stopping.delete(turn.turnId);
    for (const requestId of turn.requests)
      requestTurn.delete(requestKey(turn, requestId));
    endedPending.get(keyOf(turn))?.delete(turn.turnId);
  }

  /** The turn, when it is this source's: its tenant and device, and the frame's employee and thread. */
  async function own(
    from: DispatchTarget,
    agentId: string,
    threadId: string,
    turnId: string,
  ): Promise<Turn | null> {
    let turn = known.get(turnId);
    const over = finals.get(turnId);
    if (!turn && over && over.tenantId === from.tenantId) turn = over;
    if (!turn) {
      const row = await turns.get(from.tenantId, turnId);
      if (!row) return null;
      turn = fromRow(row);
      if (!isFinalAcpTurnStatus(row.status)) known.set(turnId, turn);
      else remember(finals, turnId, turn, FINALS_KEPT);
    }
    if (
      turn.tenantId !== from.tenantId ||
      turn.deviceId !== from.deviceId ||
      turn.agentId !== agentId ||
      turn.threadId !== threadId
    )
      return null;
    return turn;
  }

  async function setStatus(
    turn: Turn,
    status: AcpTurnRow["status"],
    failed = false,
  ): Promise<boolean> {
    const changed = await turns.setStatus(
      turn.tenantId,
      turn.turnId,
      status,
      turn.lastSeq,
      failed,
    );
    if (changed) turn.status = status;
    // Already final (ended or cancelled elsewhere): nothing of it is taken in any more.
    else forget(turn);
    return changed;
  }

  /** `lastSeq` written behind the stream, one write at a time per turn. */
  function saveSeq(turn: Turn) {
    if (turn.saving) {
      turn.dirty = true;
      return;
    }
    turn.saving = true;
    const seq = turn.lastSeq;
    store
      .recordSeq(turn.tenantId, turn.turnId, seq)
      .catch((error) =>
        log(
          `acp: lastSeq of turn ${turn.turnId}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        turn.saving = false;
        if (turn.dirty && known.get(turn.turnId) === turn) {
          turn.dirty = false;
          saveSeq(turn);
        }
      });
  }

  /**
   * The turn is over: final in the database first, then told, then forgotten. Nobody following it
   * here (`closed`), or `always`: `closed` is told too.
   */
  async function finish(
    turn: Turn,
    status: AcpTurnRow["status"],
    frame: Frame,
    { always = false, why }: { always?: boolean } & Ending = {},
  ): Promise<void> {
    // The run a stop ended closes its own card, as one still following would.
    const carried = followed(turn.turnId) || stopping.has(turn.turnId);
    const wentWrong = frame.stopReason === "error";
    // Its run knows at once: one that makes way while this is written hands in what was done.
    const hears =
      status === "done" && !wentWrong ? whenDone.get(turn.turnId) : undefined;
    hears?.();
    if (!(await setStatus(turn, status, wentWrong))) return;
    // Its run may have made way for a later message meanwhile: then nobody closes its card.
    const kept =
      carried && (followed(turn.turnId) || stopping.has(turn.turnId));
    deliver(turn.turnId, frame);
    forget(turn);
    if (!kept || always)
      await tellClosed(turn, kept, {
        ...(why ? { why } : {}),
        ...(wentWrong && status === "done" ? { failed: true as const } : {}),
        ...(hears ? { handedIn: true as const } : {}),
      });
    void resume(turn, false).catch(() => undefined);
  }

  async function tellClosed(turn: Turn, carried: boolean, ending: Ending) {
    if (!deps.closed) return;
    try {
      await guarded(
        deps.closed(
          {
            tenantId: turn.tenantId,
            deviceId: turn.deviceId,
            agentId: turn.agentId,
            threadId: turn.threadId,
            turnId: turn.turnId,
            ...(turn.runRef ? { runRef: turn.runRef } : {}),
            status: turn.status,
            ...ending,
          },
          { followed: carried },
        ),
      );
    } catch (error) {
      // Given up on: the job stops here.
      if (error instanceof RelayJobTimeout) throw error;
      log(
        `acp: what turn ${turn.turnId} left behind could not be closed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Tells the device to stop a turn the server no longer waits for. `force`: whatever was sent
   * before; otherwise once per connection (a replay of its frames would ask again and again). False:
   * the device is not connected here.
   */
  function cancelOnDevice(
    target: DispatchTarget,
    turn: Pick<Turn, "agentId" | "threadId" | "turnId">,
    force = false,
  ): boolean {
    const connection = channel.connectionOf(target);
    const key = JSON.stringify([connection, turn.turnId]);
    if (!force && cancelled.has(key)) return true;
    const sent = channel.notify(target, {
      type: "acp.cancel",
      agentId: turn.agentId,
      threadId: turn.threadId,
      turnId: turn.turnId,
    });
    if (sent) remember(cancelled, key, true, CANCELS_KEPT);
    return sent;
  }

  const endCancelled = (turn: Turn, ending: Ending = {}) =>
    finish(
      turn,
      "cancelled",
      {
        type: "acp.turn.end",
        agentId: turn.agentId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        stopReason: "cancelled",
      },
      { always: true, ...ending },
    );

  /**
   * A run of this process follows this live turn, or it is ended here (false: its frame is not taken
   * in). See NOBODY FOLLOWS IT HERE in the header.
   */
  async function follow(from: DispatchTarget, turn: Turn): Promise<boolean> {
    // Its run was told to stop and the row does not say so yet: over all the same.
    if (stopping.has(turn.turnId)) {
      cancelOnDevice(from, turn);
      await endCancelled(turn);
      return false;
    }
    if (!deps.adoptTurn) return true;
    if (followed(turn.turnId) || starting.has(turn.turnId)) return true;
    // Read again: it may have ended on another server, and the adopted run starts from the stored row.
    const row = await turns.get(turn.tenantId, turn.turnId);
    if (!row || isFinalAcpTurnStatus(row.status)) {
      if (row) turn.status = row.status;
      forget(turn);
      if (row?.status === "cancelled" || row?.status === "interrupted")
        cancelOnDevice(from, turn);
      return false;
    }
    turn.row = row;
    if (await guarded(adoption(turn, row, deps.adoptTurn))) {
      if (followed(turn.turnId)) return true;
      throw new Error(`turn ${turn.turnId}: the run that adopted it is gone`);
    }
    log(
      `acp: turn ${turn.turnId} has no run, employee or thread to go on in any more; cancelled on its device`,
    );
    cancelOnDevice(from, turn, true);
    // Of one that an account's cut ended, that says why.
    await interrupt(
      turn,
      acpPromptOf(row).accountCut === true ? {} : { why: "left" },
    );
    return false;
  }

  /**
   * {@link follow} for a frame that came in: the later message that has the conversation just now only
   * says that it waits, so the frame waits a moment for it rather than for the computer's next connection.
   */
  async function followSoon(from: DispatchTarget, turn: Turn) {
    for (const wait of FOLLOW_SOON_MS) {
      try {
        return await follow(from, turn);
      } catch (error) {
        // Given up on: the job stops here.
        if (error instanceof RelayJobTimeout) throw error;
      }
      await guarded(Bun.sleep(wait));
    }
    return follow(from, turn);
  }

  /** Keeps a frame of this turn until a run can follow it. What it asks its person does not wait. */
  async function hold(from: AcpFrameSource, turn: Turn, frame: Frame) {
    const { turnId } = turn;
    const before = held.get(turnId);
    const waiting: Held = before ?? {
      from,
      frames: [],
      bytes: 0,
      lastSeq: 0,
      ended: false,
      cut: false,
    };
    const { seq } = frame;
    if (frame.type === "acp.update" && typeof seq === "number") {
      if (seq <= waiting.lastSeq) return;
      waiting.lastSeq = seq;
    }
    waiting.from = from;
    keep(waiting, frame);
    if (!before) {
      held.set(turnId, waiting);
      void catchUp(from, turnId);
    }
    const requestId = text(frame.requestId);
    if (frame.type !== "acp.permission.request" || !requestId) return;
    turn.requests.add(requestId);
    requestTurn.set(requestKey(turn, requestId), turnId);
    if (turn.status === "awaiting" || (await setStatus(turn, "awaiting")))
      deps.permission?.(turn.row, frame, (said) => {
        const note = { type: ACP_SAID, text: said };
        if (held.get(turnId) === waiting) keep(waiting, note);
        else deliver(turnId, note);
      });
  }

  function keep(waiting: Held, frame: Frame) {
    const { frames } = waiting;
    const end = frame.type === "acp.turn.end";
    if (end && waiting.ended) return;
    const bytes = JSON.stringify(frame).length;
    // Nothing comes after the end.
    frames.splice(waiting.ended ? -1 : frames.length, 0, { frame, bytes });
    waiting.bytes += bytes;
    if (end) waiting.ended = true;
    while (frames.length > HELD_KEPT || waiting.bytes > HELD_BYTES_KEPT) {
      const oldest = frames.findIndex(
        (each) => each.frame.type === "acp.update",
      );
      if (oldest === -1) return;
      waiting.bytes -= frames.splice(oldest, 1)[0]?.bytes ?? 0;
      if (waiting.cut) continue;
      waiting.cut = true;
      frames.unshift({ frame: { type: ACP_SAID, text: HELD_CUT }, bytes: 0 });
    }
  }

  /** The computer is done with it, and what it said waits for the conversation (see the header). */
  const doneThere = (turnId: string) => held.get(turnId)?.ended === true;

  /**
   * Another server's run follows it: that one is to have its frames, so the computer is to dial again. Not
   * soon after this server started: then it may as well be a run of the one before it, which is gone.
   */
  const followedElsewhere = (turnId: string, error: ConversationTaken) =>
    error.byItsOwnRun &&
    Date.now() - startedAt > runStaleMs &&
    Date.now() - (leftAt.get(turnId) ?? 0) > LEAVING_MS;

  /** Tries until nothing is held for this turn any more: a run follows it, or it is over. */
  async function catchUp(from: DispatchTarget, turnId: string) {
    while (held.has(turnId)) {
      await Bun.sleep(HELD_AGAIN_MS);
      await serial(from, () => takeUp(from, turnId), false).catch(
        () => undefined,
      );
    }
  }

  /**
   * A run follows the turn: it gets what was held for it, as if it came now. What cannot be taken in stays
   * held, with all that came after it, and is tried again (`catchUp`): the device may have let go of it.
   */
  async function release(turnId: string) {
    const waiting = held.get(turnId);
    if (!waiting) return;
    for (let next = waiting.frames[0]; next; next = waiting.frames[0]) {
      const { frame, bytes } = next;
      if (frame.type === ACP_SAID) deliver(turnId, frame);
      // Not one that was asked and answered meanwhile.
      else if (
        frame.type !== "acp.permission.request" ||
        known.get(turnId)?.requests.has(text(frame.requestId) ?? "")
      )
        await onTurnFrame(waiting.from, frame, true);
      waiting.frames.shift();
      waiting.bytes -= bytes;
    }
    if (held.get(turnId) === waiting) held.delete(turnId);
  }

  /**
   * One adoption per turn: a frame that comes while an earlier one is still under way (its job was
   * given up on) waits for that one instead of starting a second run. The run it starts gets the
   * replay of what the gone run had taken in.
   */
  function adoption(
    turn: Turn,
    row: AcpTurnRow,
    adopt: (row: AcpTurnRow) => Promise<boolean>,
  ): Promise<boolean> {
    const running = adopting.get(turn.turnId);
    if (running) return running;
    const started = jobScope
      .exit(() => adopt(row))
      .then((ok) => {
        if (ok && turn.lastSeq > 0) turn.replayTo = turn.lastSeq;
        return ok;
      });
    adopting.set(turn.turnId, started);
    void started
      .finally(() => {
        if (adopting.get(turn.turnId) === started) adopting.delete(turn.turnId);
      })
      .catch(() => undefined);
    return started;
  }

  /** A run follows this turn from now on, or it is over. False: not yet (the conversation is taken). */
  async function takeUp(from: DispatchTarget, turnId: string) {
    if (followed(turnId) || starting.has(turnId)) {
      await release(turnId);
      return true;
    }
    const row = await turns.get(from.tenantId, turnId);
    if (!row || row.status === "queued" || isFinalAcpTurnStatus(row.status)) {
      held.delete(turnId);
      return true;
    }
    const turn = known.get(turnId) ?? fromRow(row);
    known.set(turnId, turn);
    try {
      await follow(from, turn);
    } catch (error) {
      // Given up on: the job stops here.
      if (error instanceof RelayJobTimeout) throw error;
      return false;
    }
    await release(turnId);
    return true;
  }

  /** An update the gone run had taken in that the adopting run has not had yet. */
  const replayWanted = (turn: Turn, seq: number) =>
    turn.replayTo !== undefined && seq <= turn.replayTo && seq > turn.replayed;

  async function interrupt(turn: Turn, ending: Ending = {}): Promise<void> {
    await finish(
      turn,
      "interrupted",
      {
        type: "acp.turn.end",
        agentId: turn.agentId,
        threadId: turn.threadId,
        turnId: turn.turnId,
        stopReason: "interrupted",
        interrupted: true,
        reconciled: true,
      },
      ending,
    );
  }

  const arrived = (turn: Turn) =>
    turn.status === "queued" || turn.status === "sent";

  /** `released`: it was held, and it is its turn now. */
  async function onTurnFrame(
    from: AcpFrameSource,
    frame: Frame,
    released = false,
  ) {
    const type = frame.type as string;
    const agentId = text(frame.agentId);
    const threadId = text(frame.threadId);
    const turnId = text(frame.turnId);
    if (!agentId || !threadId || !turnId) {
      log(`acp: dropped a ${type} without its employee, thread or turn`);
      return;
    }
    const turn = await own(from, agentId, threadId, turnId);
    if (!turn) {
      log(
        `acp: dropped ${type} of turn ${turnId} from ${from.tenantId}/${from.deviceId}: not this device's turn`,
      );
      return;
    }
    // A turn that is over takes nothing in: what comes now is a replay. A device still working on a
    // turn the server stopped (it sends updates or asks) is told to stop.
    if (isFinalAcpTurnStatus(turn.status)) {
      if (
        (type === "acp.update" || type === "acp.permission.request") &&
        (turn.status === "cancelled" || turn.status === "interrupted")
      )
        cancelOnDevice(from, turn);
      return;
    }
    // An update already taken in: dropped, unless the run that adopts the turn here (after a restart)
    // has not had it yet. Replays only deliver: no status, no `lastSeq`.
    const replay =
      type === "acp.update" &&
      typeof frame.seq === "number" &&
      frame.seq <= turn.lastSeq;
    if (replay && followed(turnId) && !replayWanted(turn, frame.seq as number))
      return;
    // Behind those that came before it.
    if (!released && held.has(turnId)) return hold(from, turn, frame);
    try {
      if (!(await followSoon(from, turn))) return;
    } catch (error) {
      if (
        released ||
        !(error instanceof ConversationTaken) ||
        followedElsewhere(turnId, error)
      )
        throw error;
      return hold(from, turn, frame);
    }
    if (replay) {
      const seq = frame.seq as number;
      if (replayWanted(turn, seq)) {
        turn.replayed = seq;
        deliver(turnId, frame);
      }
      return;
    }

    if (type === "acp.turn.ack") {
      if (!arrived(turn)) return;
      if (await setStatus(turn, "running")) deliver(turnId, frame);
      return;
    }
    if (type === "acp.update") {
      const seq = frame.seq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
        log(`acp: dropped an update of turn ${turnId} with no usable seq`);
        return;
      }
      if (seq <= turn.lastSeq) return;
      // Taken in only once the status is written: a write that fails leaves `lastSeq` where it was,
      // so the replay that follows the closed socket is not mistaken for a repeat.
      if (arrived(turn) && !(await setStatus(turn, "running"))) return;
      // Asked again after the wait: `lastSeq` only ever goes up, and each update goes out once.
      if (seq <= turn.lastSeq) return;
      turn.lastSeq = seq;
      // Past what the gone run had: the replay for the adopting run is over.
      turn.replayTo = undefined;
      turn.replayed = seq;
      deliver(turnId, frame);
      saveSeq(turn);
      return;
    }
    if (type === "acp.permission.request") {
      const requestId = text(frame.requestId);
      if (!requestId) {
        log(`acp: dropped a permission request of turn ${turnId} with no id`);
        return;
      }
      turn.requests.add(requestId);
      requestTurn.set(requestKey(turn, requestId), turnId);
      if (turn.status !== "awaiting" && !(await setStatus(turn, "awaiting")))
        return;
      // Every report, repeats included: one the device sends again after a reconnect is still
      // waiting. Whoever opens the approval keys it by `requestId`.
      deliver(turnId, frame);
      // No run to carry it (nothing adopts here): the bridge gets it all the same.
      if (!followed(turnId)) deps.permission?.(turn.row, frame);
      return;
    }
    if (type === "acp.error") {
      const serialized = JSON.stringify(frame);
      if (turn.errors.has(serialized)) return;
      turn.errors.add(serialized);
      deliver(turnId, frame);
      return;
    }
    // acp.turn.end
    const status =
      frame.interrupted === true
        ? "interrupted"
        : frame.stopReason === "cancelled"
          ? "cancelled"
          : "done";
    await finish(
      turn,
      status,
      frame,
      status === "interrupted" ? { why: "stopped" } : {},
    );
  }

  /** `acp.session`, or an `acp.error` of an open: to the lane's turns that are not over. */
  async function onLaneFrame(from: AcpFrameSource, frame: Frame) {
    const type = frame.type as string;
    const agentId = text(frame.agentId);
    const threadId = text(frame.threadId);
    if (!agentId || !threadId) {
      log(`acp: dropped a ${type} without its employee or thread`);
      return;
    }
    const open = await turns.openInLane(
      from.tenantId,
      from.deviceId,
      agentId,
      threadId,
    );
    if (open === null) {
      log(
        `acp: dropped ${type} from ${from.tenantId}/${from.deviceId}: no turn of ${agentId} in ${threadId} on this device`,
      );
      return;
    }
    const lane = laneOf(from, agentId, threadId);
    const serialized = JSON.stringify(frame);
    const seen = turnless.get(lane) ?? new Set<string>();
    if (seen.has(serialized)) return;
    seen.add(serialized);
    if (seen.size > TURNLESS_KEPT) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    turnless.set(lane, seen);
    for (const row of open) deliver(row.turnId, frame);
  }

  async function onInventory(from: AcpFrameSource, frame: Frame) {
    const listed = new Map<string, Frame>();
    if (Array.isArray(frame.turns)) {
      for (const item of frame.turns) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Frame;
        const turnId = text(entry.turnId);
        if (turnId) listed.set(turnId, entry);
      }
    }
    const truncated = frame.truncated === true;
    const rows = await turns.activeForDevice(from.tenantId, from.deviceId);
    const pending = new Map<string, number>();
    for (const row of rows) {
      const turn = known.get(row.turnId) ?? fromRow(row);
      if (isFinalAcpTurnStatus(turn.status)) continue;
      known.set(row.turnId, turn);
      const item = listed.get(row.turnId);
      // Listed under another employee or thread is not this turn.
      const state =
        item && item.agentId === row.agentId && item.threadId === row.threadId
          ? item.state
          : null;
      if (state === "running" || state === "awaiting") {
        if (turn.status !== state && !(await setStatus(turn, state))) continue;
        // Still working on the device: somebody here follows it from now on, or it is stopped.
        try {
          await follow(from, turn);
        } catch (error) {
          // The heartbeats and its own frames try again.
          if (
            !(error instanceof ConversationTaken) ||
            followedElsewhere(row.turnId, error)
          )
            throw error;
          continue;
        }
        await release(row.turnId).catch((error: unknown) => {
          // Given up on: the job stops here. Otherwise `catchUp` tries again.
          if (error instanceof RelayJobTimeout) throw error;
        });
        continue;
      }
      if (state === "ended") {
        pending.set(row.turnId, ENDED_GRACE_BEATS);
        continue;
      }
      if (truncated || starting.has(row.turnId) || doneThere(row.turnId))
        continue;
      const prompted = promptedOn.get(row.turnId);
      if (from.connectionId !== undefined && prompted === from.connectionId)
        continue;
      await interrupt(turn, { why: "lost" });
    }
    endedPending.set(keyOf(from), pending);
    // Listed as still working, but over on the server (stopped while the device was away): stopped.
    const active = new Set(rows.map((row) => row.turnId));
    for (const [turnId, item] of listed) {
      if (active.has(turnId)) continue;
      if (item.state !== "running" && item.state !== "awaiting") continue;
      const agentId = text(item.agentId);
      const threadId = text(item.threadId);
      if (!agentId || !threadId) continue;
      const turn = await own(from, agentId, threadId, turnId);
      if (!turn) continue;
      // What this process remembers of it may be older than the row: a stop writes that by itself.
      const status = isFinalAcpTurnStatus(turn.status)
        ? turn.status
        : (await turns.get(from.tenantId, turnId))?.status;
      if (status && isFinalAcpTurnStatus(status)) cancelOnDevice(from, turn);
    }
  }

  /** A heartbeat: turns listed `ended` by an inventory whose end has not come since. */
  async function settleEnded(target: DispatchTarget) {
    const pending = endedPending.get(keyOf(target));
    if (!pending) return;
    for (const [turnId, left] of [...pending]) {
      // Its end may be among what is held for it.
      if (held.has(turnId)) continue;
      if (left > 1) {
        pending.set(turnId, left - 1);
        continue;
      }
      pending.delete(turnId);
      const turn =
        known.get(turnId) ??
        (await turns
          .get(target.tenantId, turnId)
          .then((row) => (row ? fromRow(row) : null)));
      if (!turn || isFinalAcpTurnStatus(turn.status)) continue;
      await interrupt(turn, { why: "lost" });
    }
    if (pending.size === 0) endedPending.delete(keyOf(target));
  }

  /**
   * A heartbeat: turns at work on the device that no run follows. Not one the device has not answered
   * for yet (its run may be about to follow it), nor one that is ending (`settleEnded`).
   */
  async function takeUpLeft(target: DispatchTarget) {
    const ending = endedPending.get(keyOf(target));
    for (const row of await turns.activeForDevice(
      target.tenantId,
      target.deviceId,
    ))
      if (row.status !== "sent" && !ending?.has(row.turnId))
        await takeUp(target, row.turnId);
  }

  async function resume(
    target: DispatchTarget,
    beat: boolean,
  ): Promise<number> {
    const { tenantId, deviceId } = target;
    const source = { tenantId, deviceId };
    // Queued turns wait until their hirer agrees to the terms in force; every start would be refused.
    const waitsForConsent = await consentDue(tenantId);
    /** Claimed by the job so far: put back if it fails or is given up on. */
    const picked: AcpTurnRow[] = [];
    let claimed: AcpTurnRow[];
    try {
      claimed = await serial(
        source,
        async () => {
          if (beat) await settleEnded(source);
          if (!channel.isReachable(source)) return [];
          // Already on the computer: followed all the same, or no Stop would reach it.
          if (beat) await takeUpLeft(source);
          if (waitsForConsent) return [];
          const queued = await turns.queuedForDevice(tenantId, deviceId);
          if (queued.length === 0) return [];
          const busy = new Set(
            (await turns.activeForDevice(tenantId, deviceId)).map((row) =>
              laneOf(source, row.agentId, row.threadId),
            ),
          );
          for (const row of queued) {
            const lane = laneOf(source, row.agentId, row.threadId);
            if (busy.has(lane)) continue;
            // The lane's oldest queued turn, and nothing after it in the same lane.
            busy.add(lane);
            const got = await turns.claim(tenantId, row.turnId);
            if (!got) continue;
            starting.add(got.turnId);
            known.set(got.turnId, fromRow(got));
            picked.push(got);
          }
          return [...picked];
        },
        false,
      );
    } catch (error) {
      for (const row of picked) {
        starting.delete(row.turnId);
        const turn = known.get(row.turnId);
        if (turn) forget(turn);
        await store.unclaim(tenantId, row.turnId).catch(() => undefined);
      }
      throw error;
    }
    const outcomes = await Promise.allSettled(
      claimed.map((row) => startQueuedTurn(row)),
    );
    let started = 0;
    for (const [index, outcome] of outcomes.entries()) {
      const row = claimed[index] as AcpTurnRow;
      starting.delete(row.turnId);
      if (outcome.status === "fulfilled") {
        started += 1;
        continue;
      }
      log(
        `acp: turn ${row.turnId} could not be started and waits again: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
      );
      const turn = known.get(row.turnId);
      if (turn) forget(turn);
      await store.unclaim(tenantId, row.turnId).catch(() => undefined);
    }
    return started;
  }

  /**
   * `cancelTurn`. `again`: the device is told whatever it was told before on this connection. `removed`:
   * because its computer was taken away.
   */
  async function cancelRow(
    tenantId: string,
    turnId: string,
    why: "cancelled" | "paused" | "removed",
    again = false,
  ): Promise<AcpCancelOutcome> {
    const found = await turns.get(tenantId, turnId);
    if (!found) return "missing";
    const target = { tenantId, deviceId: found.deviceId };
    return serial(
      target,
      async (): Promise<AcpCancelOutcome> => {
        const row = await turns.get(tenantId, turnId);
        if (!row) return "missing";
        if (isFinalAcpTurnStatus(row.status) || doneThere(turnId))
          return "over";
        const turn = known.get(turnId) ?? fromRow(row);
        // On the device already (or being started there): it is told to stop.
        if (row.status !== "queued")
          cancelOnDevice(target, turn, again && !stopping.has(turnId));
        await endCancelled(turn, {
          why: why === "removed" && row.status === "queued" ? "unstarted" : why,
        });
        return turn.status === "cancelled" ? "cancelled" : "over";
      },
      false,
    );
  }

  const relay: AcpRelay = {
    fromRunner(from, frame) {
      const type = frame.type;
      if (typeof type !== "string" || !type.startsWith("acp.")) return;
      let job: () => Promise<void>;
      const turnId = text(frame.turnId);
      if (type === "acp.inventory") {
        back.set(keyOf(from), Date.now());
        job = () => onInventory(from, frame);
      } else if (
        TURN_FRAMES.has(type) ||
        (type === "acp.error" && frame.turnId !== undefined)
      )
        job = async () => {
          // Taken in now, it would pass for the ones missing before it: they all come again.
          const missed = turnId ? missedOn.get(turnId) : undefined;
          if (missed !== undefined && missed === from.connectionId) return;
          await onTurnFrame(from, frame);
        };
      else if (type === "acp.session" || type === "acp.error")
        job = () => onLaneFrame(from, frame);
      else {
        log(`acp: dropped an unknown ${type} frame`);
        return;
      }
      void serial(from, job, true).catch(() => {
        if (turnId && from.connectionId)
          remember(missedOn, turnId, from.connectionId, CANCELS_KEPT);
      });
    },

    subscribe(turnId, listener, options) {
      const set = listeners.get(turnId) ?? new Set<AcpFrameListener>();
      // The same function twice is one listener (a Set), and one run.
      const fresh = !set.has(listener);
      set.add(listener);
      listeners.set(turnId, set);
      const told = options?.done;
      if (told) whenDone.set(turnId, told);
      const isRun = options?.run === true && fresh;
      if (isRun) runs.set(turnId, (runs.get(turnId) ?? 0) + 1);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        if (told && whenDone.get(turnId) === told) whenDone.delete(turnId);
        set.delete(listener);
        if (set.size === 0 && listeners.get(turnId) === set)
          listeners.delete(turnId);
        if (isRun) {
          const left = (runs.get(turnId) ?? 1) - 1;
          if (left > 0) runs.set(turnId, left);
          else runs.delete(turnId);
          remember(leftAt, turnId, Date.now(), FINALS_KEPT);
        }
      };
    },

    send(target, frame) {
      const connection = channel.connectionOf(target);
      if (!channel.notify(target, frame)) return false;
      const agentId = text(frame.agentId);
      if (frame.type === "acp.prompt") {
        const turnId = text(frame.turnId);
        if (turnId) promptedOn.set(turnId, connection);
      } else if (frame.type === "acp.open") {
        const threadId = text(frame.threadId);
        if (agentId && threadId)
          turnless.delete(laneOf(target, agentId, threadId));
      } else if (frame.type === "acp.permission.answer") {
        const requestId = text(frame.requestId);
        const key = requestId ? requestKey(target, requestId) : null;
        const turnId = key ? requestTurn.get(key) : undefined;
        const found = turnId ? known.get(turnId) : undefined;
        // Only a turn of the device the answer goes to.
        const turn =
          found &&
          found.tenantId === target.tenantId &&
          found.deviceId === target.deviceId
            ? found
            : undefined;
        if (key && turn) requestTurn.delete(key);
        if (turn && requestId) {
          turn.requests.delete(requestId);
          if (turn.requests.size === 0 && turn.status === "awaiting")
            void serial(
              target,
              async () => {
                if (turn.status === "awaiting" && turn.requests.size === 0)
                  await setStatus(turn, "running");
              },
              false,
            ).catch(() => undefined);
        }
      }
      return true;
    },

    stopTurn(target, turn) {
      // Over by itself meanwhile: there is nothing to stop.
      if (finals.has(turn.turnId)) return true;
      stopping.add(turn.turnId);
      if (!cancelOnDevice(target, turn, true)) return false;
      // Failed (the database): the turn's next frame ends it (`follow`).
      void relay
        .cancelTurn(target.tenantId, turn.turnId)
        .catch(() => undefined);
      return true;
    },

    backAt: (target) => back.get(keyOf(target)),

    holds: (turnId) => held.has(turnId),

    async followAgain(target, turnId) {
      // The message it made way for only says that it waits: the conversation is free in a moment.
      for (const wait of FOLLOW_AGAIN_MS) {
        await Bun.sleep(wait);
        const done = await serial(
          target,
          () => takeUp(target, turnId),
          false,
        ).catch(() => false);
        if (done) return;
      }
    },

    async leave({ tenantId, deviceId }) {
      const target = { tenantId, deviceId };
      const until = Date.now() + LEAVE_MS;
      let stop = false;
      const tell = async () => {
        const suspended = (await deps.suspended?.(tenantId)) === true;
        if (!suspended && !(await deps.removed?.(target))) return;
        stop = true;
        const active = await store.activeForDevice(tenantId, deviceId);
        // Too late: the connection there is now may be another one.
        if (Date.now() < until) {
          for (const row of active)
            if (!doneThere(row.turnId)) cancelOnDevice(target, row);
          // The rows may be over already: another server took the device away.
          for (const turn of known.values())
            if (
              turn.tenantId === tenantId &&
              turn.deviceId === deviceId &&
              turn.status !== "queued" &&
              !doneThere(turn.turnId)
            )
              cancelOnDevice(target, turn);
        }
        if (suspended) return;
        // Asked again until none is left: a message may come in meanwhile.
        do {
          // What waits first: a turn that ends lets the next one of its lane start.
          const open = [
            ...(await store.queuedForDevice(tenantId, deviceId)),
            ...(await store.activeForDevice(tenantId, deviceId)),
          ].filter((row) => !doneThere(row.turnId));
          if (open.length === 0) return;
          for (const row of open)
            await cancelRow(tenantId, row.turnId, "removed");
        } while (Date.now() < until);
      };
      // It is not let back in to hear it later, so one failed read is not the end of it.
      const told = async (): Promise<void> => {
        try {
          await tell();
        } catch (error) {
          if (Date.now() + LEAVE_RETRY_MS >= until) throw error;
          await Bun.sleep(LEAVE_RETRY_MS);
          await told();
        }
      };
      await withDeadline(told(), LEAVE_MS, () => undefined).catch(
        (error: unknown) =>
          log(
            `acp: ${tenantId}/${deviceId} could not be told to stop before it was let go: ${error instanceof Error ? error.message : String(error)}`,
          ),
      );
      return stop;
    },

    resumeQueued(target) {
      return resume(target, true);
    },

    cancelTurn(tenantId, turnId, why = "cancelled") {
      return cancelRow(tenantId, turnId, why, true);
    },

    async drain(target) {
      const key = keyOf(target);
      await (chains.get(key) ?? Promise.resolve());
      const marks = failed.get(key);
      // Only this connection's mark: another connection's is for that one's own drain to report.
      const ok = !marks?.delete(failKey(target));
      if (marks?.size === 0) failed.delete(key);
      return ok;
    },
  };
  return relay;
}
