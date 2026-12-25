/**
 * A stand-in for the Xiongbao server on this machine only: enough of `/api/runner/*` for a real device to
 * pair, connect and be handed desktop actions. No model, no database, no approval cards, and nothing is
 * sent on: what the device answers, pictures included, ends in this process.
 *
 * It listens on 127.0.0.1 and nowhere else, and refuses anything a web page sends (an `Origin` header).
 * Any pairing code and any token are taken: whoever connects here is only ever asked, never answered with
 * something worth having.
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";

export type DeviceResult = { ok: boolean; output?: unknown; error?: string };
/** The device's report that the person stopped the session, as its heartbeat carries it. */
export type StopReport = {
  botId: string;
  actorId: string;
  reason: string;
  at: number;
};

export const LOOPBACK = "127.0.0.1";
const ACTION_TIMEOUT_MS = 90_000;
/** A picture is at most 1280 pixels on its longer side, but it travels as base64 in one frame. */
const FRAME_MAX = 64 * 1024 * 1024;

type Waiting = {
  settle: (result: DeviceResult) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type StandIn = ReturnType<typeof startStandIn>;

export function startStandIn({
  port,
  timeoutMs = ACTION_TIMEOUT_MS,
}: {
  port: number;
  timeoutMs?: number;
}) {
  let device: ServerWebSocket<undefined> | undefined;
  let beats = 0;
  const stops: StopReport[] = [];
  const waiting = new Map<string, Waiting>();
  const listeners = new Set<() => void>();

  const settle = (id: string, result: DeviceResult) => {
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    clearTimeout(entry.timer);
    entry.settle(result);
  };

  const server = Bun.serve({
    hostname: LOOPBACK,
    port,
    async fetch(request, self) {
      if (request.headers.has("origin"))
        return new Response("Not for web pages.", { status: 403 });
      const { pathname } = new URL(request.url);
      if (pathname === "/api/runner/register" && request.method === "POST")
        return Response.json({ token: randomBytes(24).toString("hex") });
      if (pathname === "/api/runner/ws")
        return self.upgrade(request)
          ? undefined
          : new Response("Expected a WebSocket.", { status: 426 });
      // The device app opens its 「工作台」 window on the server's address once it is paired.
      if (pathname === "/")
        return new Response(
          "<!doctype html><meta charset=utf-8><title>本机验收</title><p>这是本机验收用的替身服务器，可以关掉这个窗口。",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      return new Response("Not found.", { status: 404 });
    },
    websocket: {
      maxPayloadLength: FRAME_MAX,
      open(socket) {
        device?.close(1000, "another device connected");
        device = socket;
      },
      message(socket, data) {
        if (socket !== device) return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(String(data));
        } catch {
          return;
        }
        if (frame.type === "heartbeat") {
          beats += 1;
          if (frame.desktopStopped)
            stops.push(frame.desktopStopped as StopReport);
          socket.send(JSON.stringify({ type: "ack" }));
          for (const listener of listeners) listener();
        } else if (frame.type === "result" && typeof frame.id === "string")
          settle(frame.id, {
            ok: frame.ok === true,
            output: frame.output,
            ...(typeof frame.error === "string" ? { error: frame.error } : {}),
          });
      },
      close(socket) {
        if (socket !== device) return;
        device = undefined;
        beats = 0;
        for (const id of [...waiting.keys()])
          settle(id, { ok: false, error: "the device disconnected" });
      },
    },
  });

  return {
    /** The address the device is paired to. */
    url: `http://${LOOPBACK}:${server.port}`,
    /** Every stop the device has reported, oldest first. */
    stops: stops as readonly StopReport[],

    /** One action, sent once. Its key is its own, so the device's journal never answers for another. */
    act(
      action: string,
      payload: Record<string, unknown>,
    ): Promise<DeviceResult> {
      const id = randomUUID();
      return new Promise((resolve) => {
        if (!device)
          return resolve({ ok: false, error: "no device is connected" });
        waiting.set(id, {
          settle: resolve,
          timer: setTimeout(
            () =>
              settle(id, {
                ok: false,
                error: `no answer in ${timeoutMs / 1000} s`,
              }),
            timeoutMs,
          ),
        });
        device.send(
          JSON.stringify({ type: "action", id, key: id, action, payload }),
        );
      });
    },

    /** Resolves true at the first heartbeat of a connected device, false after `ms`. */
    connected(ms: number): Promise<boolean> {
      if (device && beats > 0) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (is: boolean) => {
          clearTimeout(timer);
          listeners.delete(heard);
          resolve(is);
        };
        const heard = () => done(true);
        const timer = setTimeout(() => done(false), ms);
        listeners.add(heard);
      });
    },

    stop(): Promise<void> {
      return server.stop(true);
    },
  };
}
