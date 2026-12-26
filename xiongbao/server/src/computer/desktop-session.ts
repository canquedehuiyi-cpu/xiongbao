import { createHash, randomBytes } from "node:crypto";
import type { AuditInitiator } from "@xiongbao/toolkit/initiator";
import {
  DESKTOP_LIMITS,
  type DesktopPlatform,
} from "../../../shared/desktop-control";
import type { ApprovalContinuation } from "../approvals/types";

/**
 * The desktop session as this server replica knows it (desktop write, phase 2; plan design
 * decision 5).
 *
 * THE DEVICE IS AUTHORITATIVE. The server mints a token once the owner approved opening a session,
 * hands it to the device with `desktop.session_start`, and every write carries it. The device keeps
 * exactly one session and ends it itself (15 minutes idle, 60 minutes in all, the owner's stop). Each
 * replica only remembers, in memory, the token it minted or learned from the device; a replica that
 * has none asks the device (`desktop.session_status`), and a device that has none means asking the
 * owner again. Nothing here is written to the database, a row or an approval.
 *
 * ONE TASK, ONE CONNECTION (2026-12-25, the owner's rule). A session is what the owner agreed to in
 * one task: another conversation, or a routine in the same one, has none and asks, although the
 * device holds one for the same Bot and person. Nor does a session outlive the device's connection.
 * The token itself says which task it was minted for and when (`mintDesktopSessionToken`), so any
 * replica, and one that restarted, can tell without remembering anything.
 *
 * The token is a credential for the owner's screen: never logged, never put in an audit row, an
 * approval request or an error message.
 */

/** What `desktop.session_status` answers. `session` only when the device could be written to. */
export type DesktopSessionStatus = {
  writable: boolean;
  reason?: string;
  platform?: DesktopPlatform;
  /** `tellsEnd`: this device says how a session ended (`ended`): newer than 0.2.28. */
  session?: { token: string; tellsEnd?: boolean };
  /**
   * With no session: how the last one for this Bot and person was stopped (`mouse`, `hotkey`,
   * `button`), that it ran out (`expired`) or lost its connection (`disconnected`), and how long ago
   * by the device's own clock. `at` is that clock's time of it, as the stop's heartbeat carries it
   * (`DesktopStopHeard`): only good for telling whether both speak of the same stop.
   */
  ended?: { reason: string; at?: number; agoMs: number };
};

/** A stop as its heartbeat told it: how, when by the device's clock, and when it got here by ours. */
export type DesktopStopHeard = { reason: string; at: number; heardAt: number };

/**
 * This replica's memory of the sessions it opened or learned. NOT AUTHORITATIVE: every write asks the
 * device (`desktop.session_status`) and the device's answer replaces what is here, so a token kept
 * here is never used on its own. It serves the heartbeat's stop notice (forget the session at once,
 * and remember when the notice came) and, with the write gate's in-flight openings, lets a second
 * write for the same key reuse the session the first one is opening instead of asking and minting
 * again.
 */
export type DesktopSessionCache = {
  /** The token for `key`, or undefined when there is none or it is past idle or total time. */
  get(key: string): string | undefined;
  /** A session just opened (or learned from the device): its clock starts now. */
  set(key: string, token: string): void;
  /** A write in the session: the idle clock starts again. The total clock does not. */
  touch(key: string): void;
  drop(key: string): void;
  /**
   * A heartbeat told of a stop: kept as the latest one for `key`, past `drop`. When it got here is the
   * latest the owner can have stopped, whatever a later question to the device takes.
   */
  stopped(key: string, stop: DesktopStopHeard): void;
  /** The latest stop heard of, which need not be the device's latest: compare `at`. */
  lastStop(key: string): DesktopStopHeard | undefined;
};

/** Sessions, and stops, remembered per replica; the oldest is dropped beyond this. */
export const DESKTOP_SESSIONS_CACHE_LIMIT = 1000;

/** A session token as the device accepts it: `randomBytes(32)` in hex. */
export const DESKTOP_SESSION_TOKEN = /^[0-9a-f]{64}$/;

/** One session per owner's machine, Bot and person. */
export function desktopSessionKey(
  machine: { tenantId: string; deviceId: string },
  botId: string,
  actorId: string,
): string {
  return `${machine.tenantId}/${machine.deviceId}/${botId}/${actorId}`;
}

export function createDesktopSessionCache(
  opts: { now?: () => number } = {},
): DesktopSessionCache {
  const now = opts.now ?? Date.now;
  const sessions = new Map<
    string,
    { token: string; started: number; used: number }
  >();
  const stops = new Map<string, DesktopStopHeard>();
  /** Put last; a Map iterates in insertion order, so its first key is always the oldest. */
  const keep = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > DESKTOP_SESSIONS_CACHE_LIMIT) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const live = (key: string) => {
    const entry = sessions.get(key);
    if (!entry) return undefined;
    const at = now();
    if (
      at - entry.used > DESKTOP_LIMITS.sessionIdleMs ||
      at - entry.started > DESKTOP_LIMITS.sessionMaxMs
    ) {
      sessions.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    get: (key) => live(key)?.token,
    set(key, token) {
      const at = now();
      keep(sessions, key, { token, started: at, used: at });
    },
    touch(key) {
      const entry = live(key);
      if (entry) entry.used = now();
    },
    drop(key) {
      sessions.delete(key);
    },
    stopped: (key, stop) => keep(stops, key, stop),
    lastStop: (key) => stops.get(key),
  };
}

const startedBy = (initiator: AuditInitiator | undefined): string => {
  // No initiator means a person, as on an audit row.
  if (!initiator || initiator.kind === "person") return "person";
  const { kind } = initiator;
  const id = "id" in initiator ? initiator.id : "";
  return initiator.kind === "handoff"
    ? `${kind}:${id}<${startedBy(initiator.origin)}`
    : `${kind}:${id}`;
};

/**
 * The task a call belongs to: its conversation and what started it (a person's own turns, or one
 * routine's firing in the same conversation). Not the run: the turn that goes on after an approval is
 * another run of the same task.
 */
export function desktopTaskOf(
  context: Pick<ApprovalContinuation, "threadId" | "initiator"> | undefined,
): string {
  return JSON.stringify([
    context?.threadId ?? "",
    startedBy(context?.initiator),
  ]);
}

/** Token layout, in hex digits: when it was minted (ms), randomness, what it is bound to. */
const TIME = 12;
const RANDOM = 24;
const boundTo = (head: string, key: string, task: string) =>
  createHash("sha256")
    .update(JSON.stringify([head, key, task]))
    .digest("hex")
    .slice(0, 64 - TIME - RANDOM);

/**
 * A new session token for one task on one machine: 32 bytes in hex, 12 of them random, which is what
 * keeps it from being guessed. The rest only says when and for which task it was minted. It needs no
 * secret: the device is the one that accepts a token, and it accepts only the one it was handed.
 */
export function mintDesktopSessionToken(
  key: string,
  task: string,
  at: number = Date.now(),
): string {
  const head = `${Math.max(0, at).toString(16).padStart(TIME, "0")}${randomBytes(RANDOM / 2).toString("hex")}`;
  return `${head}${boundTo(head, key, task)}`;
}

/** When the token was minted, if it was minted for this task on this machine; else undefined. */
export function desktopSessionMintedAt(
  token: string,
  key: string,
  task: string,
): number | undefined {
  if (!DESKTOP_SESSION_TOKEN.test(token)) return undefined;
  const head = token.slice(0, TIME + RANDOM);
  return token.slice(TIME + RANDOM) === boundTo(head, key, task)
    ? Number.parseInt(token.slice(0, TIME), 16)
    : undefined;
}
