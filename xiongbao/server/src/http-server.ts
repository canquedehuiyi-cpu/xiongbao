import { DICTATION_HTTP_IDLE_SECONDS } from "@xiongbao/shared/dictation";
import { serve } from "bun";
import type { AcpRelay } from "./agents/acp/relay";
import { computerAccessCheck } from "./agents/computer-access";
import type { AgentProfileStore } from "./agents/profile-store";
import type { XiongBaoRole } from "./auth/roles";
import { botBrowserRequestSeconds } from "./browser/bot-browser";
import type { ChannelEventHub } from "./channels/events";
import { websocket as channelSocket } from "./channels/socket";
import type { ComputerGateway } from "./computer/gateway";
import { computerSocketPath } from "./computer/stream-path";
import {
  type DeviceScreenSocketData,
  handleComputerStreamUpgrade,
  type StreamViewer,
} from "./computer/stream-upgrade";
import type { DeploymentConfig } from "./config";
import type {
  AppSocketData,
  ContentSockets,
  SocketUpgrade,
} from "./content/server";
import type { DeviceChannel } from "./devices/channel";
import type { DeviceScreens } from "./devices/screen";
import {
  type RunnerMessageOptions,
  runnerClose,
  runnerMessage,
  runnerOpen,
} from "./devices/socket";
import type { DeviceOwner, DeviceStore } from "./devices/store";
import {
  CROSS_SITE_REFUSAL,
  crossSiteRequest,
  type FrontDoorBindings,
  isWebSocketUpgrade,
  type NetworkCaller,
  singleUserRefusal,
  trustedOrigin,
} from "./request-trust";

/**
 * The server's front door: one Bun server that hands ordinary requests to the Hono app, proxies the
 * computer's live stream, and carries channel activity over websockets.
 *
 * Moved out of index.ts verbatim, with what it reads passed in.
 *
 * This product's own sockets ride on the same handler: a paired machine's runner (`/api/runner/ws`, its
 * device token in the query), and a person watching a coworker on such a machine, whose frames come up
 * the runner's socket (devices/screen.ts). The live screen's upgrade is answered in the signed-in
 * person's frame (computer/stream-upgrade.ts, G01-E P4).
 */

/** What each proxied socket carries: where to connect inward, and the socket once opened. */
type StreamData = {
  upstream: string;
  viewer: StreamViewer;
  inward?: WebSocket;
  /** Input that arrived before the socket to the computer had opened, sent once it does. */
  early?: string[];
  /** The computer counts the frames the screen confirms (it said so in its hello). */
  confirms?: boolean;
  /** The person's screen has confirmed a frame, so it confirms every frame it receives. */
  viewerConfirms?: boolean;
  /** Frames let go before the screen had confirmed one, not yet said to the computer. See `frameLetGo`. */
  unsaidConfirms?: number;
  /** The newest frame not sent yet, because the browser was still receiving the ones before it. */
  heldFrame?: string;
  /** Looks again for room for `heldFrame`; see `sendHeldFrame`. */
  heldRetry?: ReturnType<typeof setTimeout>;
};

/**
 * How much a proxied socket may hold for a person who is not reading it, before it is closed.
 *
 * The terminal's own flow control (agent-computer/src/live-shell.ts) keeps what is in flight far
 * below this. A socket past it is a browser that has stopped reading, and closing it costs that
 * viewer a reconnect, which redraws its terminal from the computer's copy of the screen.
 */
const MAX_PROXY_BUFFER = 8 * 1024 * 1024;

/** Whether a proxied socket is a Bot's terminal rather than its live screen, from where it goes. */
function isTerminalUpstream(upstream: string): boolean {
  try {
    return new URL(upstream).pathname.endsWith("/terminal");
  } catch {
    return false;
  }
}

/**
 * Carry a terminal's frames outward as they came: its output binary, its control messages text. The
 * terminal's own flow control keeps what is in flight small; a person's side holding more than
 * `MAX_PROXY_BUFFER` has stopped reading, and is closed so its terminal reconnects and is redrawn.
 */
function carryTerminal(
  ws: {
    send(data: string | Uint8Array): number;
    getBufferedAmount(): number;
    close(): void;
  },
  inward: WebSocket,
): void {
  inward.binaryType = "arraybuffer";
  inward.onmessage = (event) => {
    try {
      const data = event.data;
      const sent = ws.send(
        typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer),
      );
      if (sent === 0 || ws.getBufferedAmount() > MAX_PROXY_BUFFER)
        throw new Error("The person's side has stopped reading.");
    } catch {
      inward.close();
      ws.close();
    }
  };
}

/**
 * A runner's socket: which machine it is, and whose.
 *
 * Attached at upgrade, after the device token was checked — the only credential a runner ever
 * presents, because a websocket upgrade carries no session cookie to guard it with.
 */
type RunnerSocket = {
  runner: DeviceOwner;
};

/**
 * Bun takes exactly one WebSocket handler for the server, and several features need one: the app
 * proxies the computer stream, pushes channel activity through Hono's adapter, and keeps a socket to
 * each paired machine's runner and to each person watching a coworker on one. So this one dispatches
 * on what the upgrade attached, a stream carries `upstream`, a runner `runner`, a device screen
 * `screen`, and a Hono socket none of them, rather than any feature quietly taking the slot and
 * breaking the others on connect.
 */
type ChannelSocket = Parameters<typeof channelSocket.open>[0];
type SocketData =
  | StreamData
  | ChannelSocket["data"]
  | RunnerSocket
  | DeviceScreenSocketData
  | AppSocketData;

/** How every screencast frame from the computer starts: `JSON.stringify({ type: "frame", ... })`. */
const FRAME_PREFIX = '{"type":"frame"';

/** What a person's screen sends as a frame reaches it; the proxy says it for a frame it let go. */
const FRAME_RECEIVED = '{"type":"frame-received"}';

/** How many inputs are held while the socket to the computer opens. A person, not a script, fills it. */
const EARLY_INPUT_LIMIT = 256;

/** How much may sit unsent to a person's browser before a new frame is held back: about one frame. */
const STREAM_BUFFER_LIMIT = 128 * 1024;

/** How often a held frame looks again for room, besides when Bun says the socket drained. */
const HELD_FRAME_RETRY_MS = 50;

type HeldFrameSocket = {
  data: StreamData;
  getBufferedAmount(): number;
  send(message: string): unknown;
};

/**
 * Send the frame held for this browser, once the frames ahead of it have gone.
 *
 * Held, not dropped. The frame that arrives while the browser is still receiving is often the last one
 * the page makes, and Chrome sends nothing more for a page that has gone still: dropped, the screen
 * stayed on the page as it was a moment before it stopped, for as long as it stayed still.
 *
 * Bun's `drain` is the quick way to hear there is room, and not the only one: a frame sent from inside
 * `drain` that did not fit was, about one time in twenty, followed by no further `drain` at all, and
 * the held frame waited for ever. So while one is held, the socket is also looked at again shortly.
 */
function sendHeldFrame(ws: HeldFrameSocket) {
  const held = ws.data.heldFrame;
  if (held === undefined) return;
  if (ws.getBufferedAmount() > STREAM_BUFFER_LIMIT) {
    ws.data.heldRetry ??= setTimeout(() => {
      ws.data.heldRetry = undefined;
      sendHeldFrame(ws);
    }, HELD_FRAME_RETRY_MS);
    return;
  }
  clearTimeout(ws.data.heldRetry);
  ws.data.heldRetry = undefined;
  ws.data.heldFrame = undefined;
  try {
    ws.send(held);
  } catch {
    ws.data.inward?.close();
  }
}

/**
 * A frame let go because a newer one replaced it while it was held, said as received to a computer
 * that counts the frames on their way, so it does not wait on one that is never coming.
 *
 * Only once the person's screen has itself confirmed a frame. The computer starts counting at the
 * first confirmation it hears, and a screen loaded before confirmations existed never sends one: told
 * of a let-go frame on its behalf, the computer counted frames that screen would never confirm and
 * fell to one frame every two seconds. Those let go before then are kept count of and said right
 * after the screen's first confirmation, so the computer's count still comes out exact.
 */
function frameLetGo(stream: StreamData) {
  if (!stream.confirms) return;
  if (!stream.viewerConfirms) {
    stream.unsaidConfirms = (stream.unsaidConfirms ?? 0) + 1;
    return;
  }
  if (stream.inward?.readyState === WebSocket.OPEN)
    stream.inward.send(FRAME_RECEIVED);
}

/**
 * What a runner's socket hands on beyond its frames: a heartbeat's desktop stop goes to the gateway,
 * whose desktop write gate holds this replica's sessions (desktop write, phase 2). No gateway, nothing.
 */
/**
 * Idle seconds allowed on a request forwarded to a program: a little over the computer's own 120 s
 * between chunks, so the computer's limit decides, and not 0, which would let a connection that has
 * gone quiet stay open for ever. Bun accepts up to 255.
 */
const PROGRAM_IDLE_SECONDS = 130;

export function runnerMessageOptions(
  computerGateway: ComputerGateway | undefined,
): RunnerMessageOptions {
  const stopped = computerGateway?.desktopStopped?.bind(computerGateway);
  return stopped ? { onDesktopStopped: stopped } : {};
}

export function startHttpServer(deps: {
  port: number;
  config: DeploymentConfig;
  resolveRequestActor: (
    request: Request,
  ) => Promise<{ id: string; name: string; role: XiongBaoRole }>;
  agentProfileStore: AgentProfileStore;
  computerGateway: ComputerGateway | undefined;
  /** 看屏幕的人登录被收回时，断开他的连接。 */
  signOuts?: Pick<ChannelEventHub, "closeOnSignOut">;
  /**
   * The tenant's own machines (devices/*): the runner sockets, and the live screens relayed from
   * them. Absent, `/api/runner/ws` is answered by the app like any other path.
   */
  devices?: {
    store: DeviceStore;
    channel: DeviceChannel;
    screens: DeviceScreens;
    /** The external agents' `acp.*` frames on the runner sockets (agents/acp/relay.ts). */
    acp?: AcpRelay;
  };
  app: {
    fetch: (
      request: Request,
      env: FrontDoorBindings,
    ) => Response | Promise<Response>;
  };
  /**
   * The content server (content/server.ts), when `config.content` names one. With a domain it is
   * reached on this listener, for any `Host` under `.<domain>`; with only a port it gets a listener of
   * its own, which answers nothing but it. It is never handed the app's bindings or sockets.
   */
  content?: {
    fetch(
      request: Request,
      upgrade?: SocketUpgrade,
      forwardingToProgram?: () => void,
    ): Response | undefined | Promise<Response | undefined>;
    /** The handlers of the sockets it upgrades (a program's WebSocket); without them it upgrades none. */
    sockets?: ContentSockets;
  };
}): { stop(closeActiveConnections?: boolean): Promise<void> } {
  const {
    port,
    config,
    resolveRequestActor,
    agentProfileStore,
    computerGateway,
    devices,
    app,
    content,
    signOuts,
  } = deps;
  /** 每条看屏幕的连接断开以后，不用再替它等「登录被收回」。 */
  const settled = new WeakMap<object, () => void>();
  // Optional-chained: a test hands in a config of only what it exercises.
  const contentPort = config.content?.port;
  const contentDomain = config.content?.domain?.toLowerCase();
  const runnerOptions: RunnerMessageOptions = {
    ...runnerMessageOptions(computerGateway),
    ...(devices?.acp ? { acp: devices.acp } : {}),
  };

  /**
   * The live screen, proxied.
   *
   * Proxied rather than connected directly. `agent-computer` authenticates its callers with a
   * shared token, not with a person's session, and it must never be reachable from a browser. So the
   * socket terminates here, behind the same session guard as every other route, and this process opens
   * a second socket inward carrying the token.
   *
   * Not a Hono route because an upgrade is not a request/response: Bun hands it over before Hono sees a
   * body, so it is handled in `fetch` ahead of the app.
   */
  const toStreamUrl = (
    baseUrl: string,
    seat: { botId: string; personId?: string },
    token: string | undefined,
    socket: "stream" | "terminal" = "stream",
  ) =>
    // The Bot travels in the query, because a websocket upgrade carries no custom header for the
    // computer to read and every call it serves is per Bot. So does the person, on the one computer
    // many people share, where the seat is the pair. The secret travels the same way and for the
    // same reason, this socket is the one a person can type into, so it is the last thing that should
    // be reachable without it. The secret of that computer, which on a computer of one person's own
    // is its own token and never the deployment's (computer/computer-token.ts).
    `${baseUrl.replace(/^http/, "ws").replace(/\/$/, "")}/${socket}?bot=${encodeURIComponent(seat.botId)}${seat.personId ? `&person=${encodeURIComponent(seat.personId)}` : ""}&token=${encodeURIComponent(token ?? "")}`;

  const trusted = trustedOrigin(config);

  const isProxiedStream = (data: SocketData): data is StreamData =>
    typeof (data as StreamData).upstream === "string";

  const isRunnerSocket = (data: SocketData): data is RunnerSocket =>
    typeof (data as RunnerSocket).runner === "object" &&
    (data as RunnerSocket).runner !== null;
  /** A person watching a coworker on a tenant's own machine; see `handleComputerStreamUpgrade`. */
  const isDeviceScreen = (data: SocketData): data is DeviceScreenSocketData =>
    typeof (data as DeviceScreenSocketData).screen === "object" &&
    (data as DeviceScreenSocketData).screen !== null;

  // Hono owns the socket's data once it has upgraded it; this hands its own back to it.
  const asChannelSocket = (ws: { data: SocketData }) =>
    ws as unknown as ChannelSocket;

  /*
   * The content server's own port, only in port mode (a domain, when there is one, decides the mode
   * and is served from the main listener below). Same listening address as the main one: `serve` is
   * given no hostname here, so both take Bun's default. A request here is never a websocket upgrade
   * and never reaches the app.
   */
  const contentListener =
    content && contentPort !== undefined && contentDomain === undefined
      ? serve<AppSocketData>({
          port: contentPort,
          fetch: (request, server) =>
            content.fetch(
              request,
              content.sockets
                ? (incoming, options) =>
                    server.upgrade(incoming, {
                      data: options.data,
                      ...(options.headers ? { headers: options.headers } : {}),
                    })
                : undefined,
              () => server.timeout(request, PROGRAM_IDLE_SECONDS),
            ) as Response | Promise<Response>,
          websocket: {
            open: (ws) => content.sockets?.open(ws),
            message: (ws, raw) => content.sockets?.message(ws, raw),
            close: (ws, code, reason) =>
              content.sockets?.close(ws, code, reason),
          },
        })
      : undefined;
  const isContentSocket = (data: SocketData): data is AppSocketData =>
    content?.sockets?.isSocket(data) === true;

  // Answered so a test can stop the server it started; the deployment keeps it for its whole life.
  const main = serve<SocketData>({
    port,
    async fetch(request, server) {
      const url = new URL(request.url);
      /*
       * Domain mode: a name under the content domain is the content server's, and nothing else
       * (the app is on another name). Decided on the host before any other route can look at it, so
       * an employee's page never meets the app's API on that name.
       */
      if (
        content &&
        contentDomain !== undefined &&
        url.hostname.toLowerCase().endsWith(`.${contentDomain}`)
      ) {
        return (await content.fetch(
          request,
          content.sockets
            ? (incoming, options) =>
                server.upgrade(incoming, {
                  data: options.data,
                  ...(options.headers ? { headers: options.headers } : {}),
                })
            : undefined,
          () => server.timeout(request, PROGRAM_IDLE_SECONDS),
        )) as Response;
      }
      /*
       * The connection this came on, read here because only the server that accepted it can say. Handed
       * to the app as a binding and never on the request: see `callerOf`.
       */
      const caller: NetworkCaller = {
        address: server.requestIP(request)?.address ?? null,
      };
      /*
       * Every socket, before anything answers it: the live screen below, the channel events Hono
       * upgrades, and whatever upgrades next. A browser lets any page open a socket to any address,
       * with the person's cookies, and leaves it to the server to look at `Origin`.
       */
      if (
        isWebSocketUpgrade(request.headers) &&
        crossSiteRequest(request, trusted)
      ) {
        return Response.json({ error: CROSS_SITE_REFUSAL }, { status: 403 });
      }
      if (url.pathname === "/api/audio/transcriptions") {
        server.timeout(request, DICTATION_HTTP_IDLE_SECONDS);
      }
      if (url.pathname === "/api/voice/calls") server.timeout(request, 30);
      if (url.pathname === "/api/voice/sessions") server.timeout(request, 30);
      // A Bot's browser's routes wait on its computer for longer than Bun's 10 s: a clear, a slow page. Kept open for
      // each route's own budget, so its answer, or its sentence, reaches the person (browser/bot-browser.ts).
      const browserSeconds = botBrowserRequestSeconds(url.pathname);
      if (browserSeconds !== undefined) server.timeout(request, browserSeconds);
      if (devices && url.pathname === "/api/runner/ws") {
        // The device token, from the query: an upgrade carries no custom header for the guard to read,
        // which is the same reason the stream Bot travels in the query too.
        const owner = await devices.store.deviceForToken(
          url.searchParams.get("token") ?? "",
        );
        if (!owner) {
          return new Response("Not a registered device.", { status: 401 });
        }
        const upgraded = server.upgrade(request, {
          data: {
            runner: {
              tenantId: owner.tenantId,
              deviceId: owner.deviceId,
              id: owner.id,
              account: owner.account,
              credentialVersion: owner.credentialVersion,
            },
          } as SocketData,
        });
        if (!upgraded) {
          return new Response("Expected a WebSocket upgrade.", {
            status: 400,
          });
        }
        return undefined as unknown as Response;
      }
      /*
       * The live screen and the terminal (the Bot's live shell). The same doors for both: whoever may
       * watch a Bot's screen may watch its terminal, and typing into either is the computer's own
       * question, asked of the wheel. Answered in the signed-in person's frame (G01-E P4).
       */
      const named = computerSocketPath(url.pathname);
      if (named && isWebSocketUpgrade(request.headers)) {
        const answer = await handleComputerStreamUpgrade(
          {
            // A device-mode deployment has a computer for every coworker: the tenant's own machine.
            computerConfigured:
              Boolean(config.computer) || config.tenantRuntime === "device",
            refuse: (incoming) =>
              config.singleUser
                ? singleUserRefusal(incoming, caller, config.singleUserAccess)
                : null,
            resolveRequestActor,
            accessCheck: computerAccessCheck(agentProfileStore),
            locate: computerGateway
              ? async (botId, viewerId) =>
                  computerGateway.locate(
                    await computerGateway.seatFor(botId, viewerId),
                    viewerId,
                  )
              : undefined,
            toStreamUrl: async (base, botId, viewerId, socket) => {
              if (!computerGateway)
                throw new Error("No computer address is configured.");
              const seat = await computerGateway.seatFor(botId, viewerId);
              return toStreamUrl(
                base,
                computerGateway.addressOf(seat),
                computerGateway.tokenFor(seat),
                socket,
              );
            },
          },
          request,
          server as unknown as Parameters<
            typeof handleComputerStreamUpgrade
          >[2],
        );
        return answer ?? (undefined as unknown as Response);
      }
      return app.fetch(request, { server, caller });
    },
    websocket: {
      open(ws) {
        if (isContentSocket(ws.data)) {
          content?.sockets?.open(ws as never);
          return;
        }
        if (devices && isRunnerSocket(ws.data)) {
          // Alive from the moment it arrives, so the owner's screen stops spinning at once rather than
          // after the first beat — and registered as reachable, so an action can be sent to it.
          void runnerOpen(
            ws as unknown as Parameters<typeof runnerOpen>[0],
            devices.store,
            devices.channel,
            devices.screens,
            devices.acp,
          ).catch(() => ws.close(1008, "Device access could not be verified."));
          return;
        }
        const viewer =
          isProxiedStream(ws.data) || isDeviceScreen(ws.data)
            ? ws.data.viewer
            : undefined;
        if (signOuts && viewer)
          settled.set(
            ws.data,
            signOuts.closeOnSignOut(
              viewer.id,
              () => ws.close(4401, "signed out"),
              viewer.signIn,
            ),
          );
        if (devices && isDeviceScreen(ws.data)) {
          try {
            devices.screens.subscribe(ws, ws.data.screen);
          } catch (error) {
            ws.send(
              JSON.stringify({
                type: "error",
                error:
                  error instanceof Error
                    ? error.message
                    : "The screen could not be started.",
              }),
            );
            ws.close();
          }
          return;
        }
        if (!isProxiedStream(ws.data)) {
          channelSocket.open(asChannelSocket(ws));
          return;
        }
        const stream = ws.data;
        const inward = new WebSocket(stream.upstream);
        stream.inward = inward;
        // Frames outward, input inward. A frame the browser is too slow for is not queued, because a
        // stale frame is worse than a late one. Bun queues whatever `send` cannot write yet, so that is
        // decided here: while the frames before it are still going out, a new one is held, a newer one
        // replaces it, and the newest goes when there is room (`drain` below). Anything that is not a
        // frame, such as an error the person has to read, always goes at once.
        inward.onmessage = (event) => {
          const message = String(event.data);
          // Only a computer that said it counts confirmations is sent one for a frame let go.
          if (message.startsWith('{"type":"hello"'))
            stream.confirms = message.includes('"confirmFrames":true');
          if (message.startsWith(FRAME_PREFIX)) {
            if (stream.heldFrame !== undefined) frameLetGo(stream);
            stream.heldFrame = message;
            sendHeldFrame(ws as typeof ws & { data: StreamData });
            return;
          }
          try {
            ws.send(message);
          } catch {
            inward.close();
          }
        };
        inward.onopen = () => {
          for (const message of stream.early ?? []) inward.send(message);
          stream.early = undefined;
        };
        inward.onclose = () => ws.close();
        inward.onerror = () => ws.close();
        // The terminal's output is binary, and is carried as it came rather than as the screen's text.
        if (isTerminalUpstream(stream.upstream)) carryTerminal(ws, inward);
      },
      message(ws, raw) {
        if (isContentSocket(ws.data)) {
          content?.sockets?.message(ws as never, raw);
          return;
        }
        if (devices && isRunnerSocket(ws.data)) {
          void runnerMessage(
            ws as unknown as Parameters<typeof runnerMessage>[0],
            devices.store,
            devices.channel,
            raw,
            devices.screens,
            runnerOptions,
          );
          return;
        }
        if (devices && isDeviceScreen(ws.data)) {
          devices.screens.input(ws, raw);
          return;
        }
        if (!isProxiedStream(ws.data)) {
          channelSocket.message(asChannelSocket(ws), raw);
          return;
        }
        const stream = ws.data;
        const inward = stream.inward;
        const message = String(raw);
        // A click made the moment the screen appeared used to be lost here, before the socket to the
        // computer had finished opening. Held until it has, in order, and only that long.
        if (inward?.readyState === WebSocket.CONNECTING) {
          stream.early ??= [];
          if (stream.early.length < EARLY_INPUT_LIMIT)
            stream.early.push(message);
          return;
        }
        if (inward?.readyState !== WebSocket.OPEN) return;
        inward.send(message);
        // The screen's first confirmation: the frames let go before it can be said now. See `frameLetGo`.
        if (message === FRAME_RECEIVED && !stream.viewerConfirms) {
          stream.viewerConfirms = true;
          for (let i = 0; i < (stream.unsaidConfirms ?? 0); i += 1)
            inward.send(FRAME_RECEIVED);
          stream.unsaidConfirms = undefined;
        }
      },
      /** Room to the browser again: the frame held while it was busy goes now. */
      drain(ws) {
        if (isProxiedStream(ws.data))
          sendHeldFrame(ws as typeof ws & { data: StreamData });
      },
      close(ws, code, reason) {
        if (isContentSocket(ws.data)) {
          content?.sockets?.close(ws as never, code, reason);
          return;
        }
        settled.get(ws.data)?.();
        if (devices && isRunnerSocket(ws.data)) {
          // Nothing to record for presence: a device that stops being heard from is offline a minute
          // later. The dispatch channel is different — an entry left behind would accept actions that
          // can never be answered — so its registration is released.
          runnerClose(
            ws as unknown as Parameters<typeof runnerClose>[0],
            devices.channel,
          );
          return;
        }
        if (devices && isDeviceScreen(ws.data)) {
          devices.screens.unsubscribe(ws);
          return;
        }
        if (!isProxiedStream(ws.data)) {
          channelSocket.close(asChannelSocket(ws), code, reason);
          return;
        }
        clearTimeout(ws.data.heldRetry);
        ws.data.heldFrame = undefined;
        ws.data.inward?.close();
      },
    },
  });
  if (!contentListener) return main;
  return {
    async stop(closeActiveConnections) {
      await contentListener.stop(closeActiveConnections);
      await main.stop(closeActiveConnections);
    },
  };
}
