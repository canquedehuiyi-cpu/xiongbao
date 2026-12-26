import { DESKTOP_LIMITS } from "../../../shared/desktop-control";
import { type ControlChannel, sessionLabel } from "./control";

/**
 * The desktop session, as the device holds it (plan docs/plans/2026-11-12-desktop-write.md, Task 13;
 * design decision 5; ruling C5).
 *
 * THE DEVICE IS THE AUTHORITY. The server mints the token after the owner approves and hands it over
 * with `desktop.session_start`; every write carries it back. The device keeps exactly one session:
 * a new one ends the old (`replaced`). It ends after `sessionIdleMs` without a write, after
 * `sessionMaxMs` in all, when the owner stops it (hotkey, mouse, tray button), and when the server
 * ends it.
 *
 * NOT WRITABLE UNTIL THE DEVICE'S GUARD IS UP. `start` says `session-started` and waits up to
 * `sessionReadyMs` for the device to confirm its banner, stop key and mouse check, and that the mouse
 * is at rest; until then `check` is `"none"`. Without that confirmation the session ends (`ended`)
 * and `start` answers why.
 *
 * The token never leaves this module except to the server, through `status`: on stdout a session is
 * its label.
 */

/**
 * `started`, or why the session ended before it began, as the message code to refuse with: the
 * person stopped it, the mouse never rested, or the guard did not come up (also: replaced, aborted).
 */
export type StartOutcome =
  | "started"
  | "stopped"
  | "mouse_moving"
  | "guard_unready";

export type DesktopSessions = {
  /**
   * 已有会话就先以 "replaced" 结束。Says `session-started` and waits for the device's guard. Anything
   * but `started` means the session has already ended, also when `signal` (the action's own) was
   * aborted while it waited.
   */
  start(
    input: {
      token: string;
      botId: string;
      actorId: string;
    },
    signal?: AbortSignal,
  ): Promise<StartOutcome>;
  status(botId: string, actorId: string): { token: string } | undefined;
  /**
   * How the last session came to its end, when it was this coworker's and person's and was stopped,
   * ran out of time or lost its connection: the server decides from it whether an approval was given
   * after that end.
   */
  ended(botId: string, actorId: string): SessionEnd | undefined;
  /**
   * The connection to the server is gone, and the session with it: what the person agreed to was this
   * server working now, not whenever the line comes back. The banner goes away too.
   */
  linkLost(): void;
  /** ok 时续期闲置时间。 */
  check(
    token: unknown,
    botId: string,
    actorId: string,
  ): "ok" | "stopped" | "expired" | "none";
  end(token: string): void;
  /** 当前会话期间的中止信号：叫停时中止，让在途动作立即停下。 */
  readonly signal: AbortSignal | undefined;
  /** 最近一次叫停，等下一次心跳带走后清除。 */
  takeStopped(): StopRecord | undefined;
  /** A heartbeat that took the record but could not be sent hands it back; a newer stop wins. */
  returnStopped(record: StopRecord): void;
};

/**
 * `reason`: how the person stopped it (`mouse`, `hotkey`, ...), `expired`, or `disconnected`. `at` is
 * this device's clock, the same number the heartbeat's `StopRecord` carries for that stop: the server
 * tells by it that both are about one stop, and compares it with nothing else.
 */
export type SessionEnd = { reason: string; at: number; agoMs: number };

export type StopRecord = {
  botId: string;
  actorId: string;
  reason: string;
  at: number;
};

type EndReason = "stopped" | "expired" | "disconnected" | "ended" | "replaced";

type Session = {
  token: string;
  botId: string;
  actorId: string;
  startedAt: number;
  lastUsed: number;
  ready: boolean;
  controller: AbortController;
  /** Settles `start`'s wait early when the session ends before the device answered. */
  cancel: () => void;
};

export function createDesktopSessions(opts: {
  control: ControlChannel;
  now?: () => number;
  idleMs?: number;
  maxMs?: number;
}): DesktopSessions {
  const { control } = opts;
  const now = opts.now ?? Date.now;
  const idleMs = opts.idleMs ?? DESKTOP_LIMITS.sessionIdleMs;
  const maxMs = opts.maxMs ?? DESKTOP_LIMITS.sessionMaxMs;

  let current: Session | undefined;
  /** The last session that was stopped, expired or cut off: a late write (or the server) learns why. */
  let lastEnded:
    | {
        session: Session;
        reason: "stopped" | "expired" | "disconnected";
        /** How it was stopped, or the reason itself. */
        how: string;
        at: number;
      }
    | undefined;
  let stopped: StopRecord | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (
    session: Session,
    reason: EndReason,
    how: string = reason,
    at = now(),
  ) => {
    if (current !== session) return;
    current = undefined;
    if (timer) clearTimeout(timer);
    timer = undefined;
    lastEnded =
      reason === "stopped" || reason === "expired" || reason === "disconnected"
        ? { session, reason, how, at }
        : undefined;
    control.emit({ event: "session-ended", reason });
    session.controller.abort();
    session.cancel();
  };

  const deadline = (session: Session) =>
    Math.min(session.lastUsed + idleMs, session.startedAt + maxMs);

  /** Ends the current session if its time is up; true when it did. */
  const expire = (): boolean => {
    const session = current;
    if (!session?.ready) return false;
    const due = deadline(session);
    if (now() < due) return false;
    finish(session, "expired", "expired", due);
    return true;
  };

  /**
   * Ends a session the moment its time is up, even with nothing calling `check`, so the device's
   * banner goes away. Rescheduled from the latest use whenever it fires early.
   */
  const schedule = () => {
    if (timer) clearTimeout(timer);
    const session = current;
    if (!session?.ready) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        if (!expire()) schedule();
      },
      Math.max(0, deadline(session) - now()),
    );
    (timer as { unref?: () => void }).unref?.();
  };

  control.onStop((reason) => {
    const session = current;
    if (!session) return;
    const at = now();
    stopped = {
      botId: session.botId,
      actorId: session.actorId,
      reason,
      at,
    };
    finish(session, "stopped", reason, at);
  });

  return {
    async start(input, signal) {
      if (signal?.aborted) return "guard_unready";
      if (current) finish(current, "replaced");
      const at = now();
      let cancel: () => void = () => {};
      const cancelled = new Promise<"cancelled">((resolve) => {
        cancel = () => resolve("cancelled");
      });
      const session: Session = {
        token: input.token,
        botId: input.botId,
        actorId: input.actorId,
        startedAt: at,
        lastUsed: at,
        ready: false,
        controller: new AbortController(),
        cancel,
      };
      current = session;
      const label = sessionLabel(input.token);
      const answered = control.waitReady(label);
      control.emit({ event: "session-started", label });
      const onAbort = () => finish(session, "ended");
      signal?.addEventListener("abort", onAbort, { once: true });
      let outcome: Awaited<typeof answered> | "cancelled";
      try {
        outcome = await Promise.race([answered, cancelled]);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (current !== session)
        // A session that never began does not expire: ended with a record, it was stopped.
        return lastEnded?.session === session && lastEnded.reason === "stopped"
          ? "stopped"
          : "guard_unready";
      if (outcome !== "ready") {
        finish(session, "ended");
        return outcome === "mouse_moving" ? "mouse_moving" : "guard_unready";
      }
      session.ready = true;
      session.lastUsed = now();
      schedule();
      return "started";
    },
    status(botId, actorId) {
      expire();
      const session = current;
      if (!session?.ready) return undefined;
      if (session.botId !== botId || session.actorId !== actorId)
        return undefined;
      return { token: session.token };
    },
    ended(botId, actorId) {
      expire();
      if (current || !lastEnded) return undefined;
      const { session, how, at } = lastEnded;
      if (session.botId !== botId || session.actorId !== actorId)
        return undefined;
      return { reason: how, at, agoMs: Math.max(0, now() - at) };
    },
    check(token, botId, actorId) {
      if (typeof token !== "string") return "none";
      expire();
      const session = current;
      if (
        session?.ready &&
        session.token === token &&
        session.botId === botId &&
        session.actorId === actorId
      ) {
        session.lastUsed = now();
        return "ok";
      }
      if (
        lastEnded?.session.token === token &&
        lastEnded.reason !== "disconnected"
      )
        return lastEnded.reason;
      return "none";
    },
    end(token) {
      if (current?.token === token) finish(current, "ended");
    },
    linkLost() {
      if (current && !expire()) finish(current, "disconnected");
    },
    get signal() {
      return current?.controller.signal;
    },
    takeStopped() {
      const taken = stopped;
      stopped = undefined;
      return taken;
    },
    returnStopped(record) {
      stopped ??= record;
    },
  };
}
