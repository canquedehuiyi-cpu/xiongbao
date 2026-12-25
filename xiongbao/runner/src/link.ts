/**
 * The runner's one long-lived connection: is the other end still there, and how soon to dial again.
 *
 * A LINK CAN DIE WITHOUT SAYING SO. A laptop that slept, a switch of Wi-Fi, a router that forgot the
 * connection: no `close` arrives, and a write to such a socket succeeds until the system gives up
 * minutes later. For that long the machine looks connected in its tray while nothing reaches it. The
 * server answers every heartbeat, so a heartbeat that stays unanswered is the sign.
 *
 * Nothing here knows what the frames mean. `index.ts` says what to do when the link opens and ends.
 */

export type LinkTiming = {
  /** How often a heartbeat goes up. */
  intervalMs: number;
  /** How often the link is looked at. */
  checkMs: number;
  /** How long a heartbeat may stay unanswered, with nothing else heard, before the link is given up. */
  quietMs: number;
  /** The same, for the heartbeat sent right after the machine woke up: the link is probably gone. */
  wokenMs: number;
  /** How long a dial may take before it is given up. */
  dialMs: number;
};

export function linkTiming(intervalMs: number): LinkTiming {
  return {
    intervalMs,
    checkMs: Math.min(5_000, intervalMs),
    quietMs: 2 * intervalMs,
    wokenMs: 10_000,
    dialMs: 30_000,
  };
}

export type LinkVerdict = "fine" | "ask" | "gone";

/**
 * Whether the other end still answers. Told about every frame heard and every heartbeat sent; asked
 * on a timer.
 *
 * ANY frame counts, not only the heartbeat's answer. So does a send buffer that is going down: a large
 * screenshot on a slow line holds the heartbeat behind it for longer than the limit, and that line is
 * slow, not dead.
 */
export function createLinkWatch(
  timing: LinkTiming,
  now: () => number = Date.now,
) {
  /** When the oldest heartbeat still unanswered went up; undefined when nothing is owed. */
  let askedAt: number | undefined;
  let limitMs = timing.quietMs;
  let lastLook = now();
  let lastBuffered = 0;

  return {
    heard(): void {
      askedAt = undefined;
      limitMs = timing.quietMs;
    },
    beatSent(): void {
      askedAt ??= now();
    },
    /** `ask`: the machine was asleep, so send a heartbeat now rather than at the next turn. */
    look(buffered: number): LinkVerdict {
      const at = now();
      const since = at - lastLook;
      const draining = buffered < lastBuffered;
      lastLook = at;
      lastBuffered = buffered;
      // The clock was set back: count again from here.
      if (since < 0 && askedAt !== undefined) askedAt = at;
      if (since > timing.checkMs + timing.wokenMs) {
        // Asleep, or stopped, for a while. What was owed before says nothing about the line now.
        askedAt = undefined;
        limitMs = Math.min(timing.wokenMs, timing.quietMs);
        return "ask";
      }
      if (askedAt === undefined) return "fine";
      if (draining) {
        askedAt = at;
        return "fine";
      }
      return at - askedAt >= limitMs ? "gone" : "fine";
    },
  };
}

/** A link up this long was a working one, so the next dial starts from the short wait again. */
export const STEADY_MS = 30_000;
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;

/**
 * How long to wait before each dial: longer each time, capped, so a deployment that is down costs one
 * request every half minute. A link that ended soon after it opened keeps the wait growing: a device
 * whose access was revoked is let in and closed at once, every time.
 */
export function createRedialWait() {
  let next = FIRST_WAIT_MS;
  return {
    /** The wait after a link that was up for `upMs`; 0 for a dial that never opened. */
    after(upMs: number): number {
      if (upMs >= STEADY_MS) next = FIRST_WAIT_MS;
      const wait = next;
      next = Math.min(next * 2, LONGEST_WAIT_MS);
      return wait;
    },
  };
}

export type LinkHandlers = {
  /** It is open. The first heartbeat is this handler's to send, with `beat`; the timer sends the rest. */
  opened(socket: WebSocket, beat: () => void): void;
  /** Send one heartbeat. A throw ends the link. */
  beat(socket: WebSocket): void;
  frame(socket: WebSocket, text: string): void;
  /** Called once, however it ended. `wasOpen` is false for a dial that failed. */
  ended(wasOpen: boolean): void;
};

/**
 * One connection's life, resolved when it is over with how long it was open.
 *
 * Over means over: once it ended, a late event of the same socket does nothing. The next connection
 * is already up by the time a dead one's `close` arrives.
 */
export function holdLink(
  url: string,
  timing: LinkTiming,
  handlers: LinkHandlers,
): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    const watch = createLinkWatch(timing);
    let beats: ReturnType<typeof setInterval> | undefined;
    let looks: ReturnType<typeof setInterval> | undefined;
    let openedAt: number | undefined;
    let over = false;

    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(dial);
      clearInterval(beats);
      clearInterval(looks);
      handlers.ended(openedAt !== undefined);
      try {
        // Without the closing handshake: a dead line never answers one. (Bun's own; not in the DOM type.)
        (socket as WebSocket & { terminate(): void }).terminate();
      } catch {
        // Already gone, which is what closing means.
      }
      resolve(openedAt === undefined ? 0 : performance.now() - openedAt);
    };
    const dial = setTimeout(end, timing.dialMs);

    const beat = () => {
      if (over) return;
      try {
        handlers.beat(socket);
        watch.beatSent();
      } catch {
        end();
      }
    };

    socket.addEventListener("open", () => {
      if (over) return;
      clearTimeout(dial);
      openedAt = performance.now();
      handlers.opened(socket, beat);
      if (over) return;
      beats = setInterval(beat, timing.intervalMs);
      looks = setInterval(() => {
        const verdict = watch.look(socket.bufferedAmount);
        if (verdict === "ask") beat();
        else if (verdict === "gone") end();
      }, timing.checkMs);
    });
    socket.addEventListener("message", (event) => {
      if (over) return;
      watch.heard();
      handlers.frame(socket, String(event.data));
    });
    socket.addEventListener("close", end);
    socket.addEventListener("error", end);
  });
}
