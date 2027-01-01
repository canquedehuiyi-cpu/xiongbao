import { outsideRequest } from "../../tenant/sign-in-frame";
import type { DingTalkClient } from "./client";
import type { DingTalkCardCallbackResponse } from "./inbound";

/**
 * 钉钉 Stream 模式 WebSocket 长连接保活与事件分发器（路线图 T-12）。
 *
 * - 私有化部署无需暴露公网 HTTPS 回调地址，主动向钉钉开放平台建立出站 WSS 长连接；
 * - 处理 `SYSTEM`（`ping` 实时回执 / `disconnect` 主动重连）与 `CALLBACK`（私聊机器人消息、交互卡片回调）；
 * - 采用代次计数器 `generation` 隔离并发重连，确保管理员切换凭据后旧连接尝试立刻作废。
 */

export const DINGTALK_TOPIC_BOT_MESSAGE = "/v1.0/im/bot/messages/get";
export const DINGTALK_TOPIC_CARD_CALLBACK = "/v1.0/card/instances/callback";

export type DingTalkStreamSocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
};

export type DingTalkWsRunnerDeps = {
  client: Pick<DingTalkClient, "openStreamConnection">;
  resolveConfig(): Promise<{
    connectionId: string;
    appId: string;
    appSecret: string;
  } | null>;
  onMessage(payload: Record<string, unknown>): Promise<unknown>;
  onCardAction(
    payload: Record<string, unknown>,
  ): Promise<DingTalkCardCallbackResponse>;
  onStatus?(
    connectionId: string,
    status: "connected" | "error",
    error?: string | null,
  ): Promise<void>;
  createWebSocket?: (url: string) => DingTalkStreamSocket;
  log?: (entry: Record<string, unknown>) => void;
};

export type DingTalkWsRunner = {
  start(): void;
  stop(): Promise<void>;
  reconnectNow(): void;
};

const INITIAL_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function defaultCreateWebSocket(url: string): DingTalkStreamSocket {
  const ws = new WebSocket(url);
  return {
    send(data) {
      ws.send(data);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
    addEventListener(type: string, listener: (event: unknown) => void) {
      ws.addEventListener(type, listener as EventListener);
    },
  } as DingTalkStreamSocket;
}

export function createDingTalkWsRunner(
  deps: DingTalkWsRunnerDeps,
): DingTalkWsRunner {
  const createSocket = deps.createWebSocket ?? defaultCreateWebSocket;
  const log =
    deps.log ??
    ((entry: Record<string, unknown>) => console.info(JSON.stringify(entry)));

  let running = false;
  let generation = 0;
  let socket: DingTalkStreamSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = INITIAL_BACKOFF_MS;

  function clearTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket() {
    if (socket) {
      const current = socket;
      socket = null;
      try {
        current.close(1000, "reconnect");
      } catch {
        // ignore
      }
    }
  }

  function scheduleReconnect(attemptGen: number, delayMs?: number) {
    if (!running || attemptGen !== generation) return;
    clearTimer();
    const wait = delayMs ?? backoffMs;
    backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.8));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect(attemptGen);
    }, wait);
  }

  function sendAck(
    ws: DingTalkStreamSocket,
    messageId: string,
    data: string,
    code = 200,
    message = "OK",
  ) {
    try {
      ws.send(
        JSON.stringify({
          code,
          headers: {
            contentType: "application/json",
            messageId,
          },
          message,
          data,
        }),
      );
    } catch {
      // ignore send errors on closing socket
    }
  }

  async function handleIncomingFrame(
    ws: DingTalkStreamSocket,
    raw: unknown,
    attemptGen: number,
  ) {
    if (attemptGen !== generation) return;
    const text =
      typeof raw === "string"
        ? raw
        : raw instanceof ArrayBuffer
          ? new TextDecoder().decode(new Uint8Array(raw))
          : ArrayBuffer.isView(raw)
            ? new TextDecoder().decode(
                new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
              )
            : "";
    if (!text) return;

    let frame: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return;
      frame = parsed;
    } catch {
      return;
    }

    const type = asString(frame.type) ?? "";
    const headers = isRecord(frame.headers) ? frame.headers : {};
    const topic = asString(headers.topic) ?? "";
    const messageId = asString(headers.messageId) ?? "";
    const rawData = asString(frame.data) ?? "{}";

    if (type === "SYSTEM") {
      if (topic === "ping") {
        sendAck(ws, messageId, rawData);
        return;
      }
      if (topic === "disconnect") {
        closeSocket();
        scheduleReconnect(attemptGen, INITIAL_BACKOFF_MS);
        return;
      }
      return;
    }

    if (type !== "CALLBACK" && type !== "EVENT") return;

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawData);
      if (!isRecord(parsed)) {
        sendAck(ws, messageId, JSON.stringify({ response: {} }));
        return;
      }
      payload = parsed;
    } catch {
      sendAck(ws, messageId, JSON.stringify({ response: {} }));
      return;
    }

    if (topic === DINGTALK_TOPIC_BOT_MESSAGE) {
      // 先回 ACK 防止钉钉超时重发，异步执行对话交办（业务层另有持久去重兜底）
      sendAck(ws, messageId, JSON.stringify({ response: {} }));
      try {
        await deps.onMessage(payload);
      } catch (error) {
        log({
          type: "dingtalk-ws-message-error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (topic === DINGTALK_TOPIC_CARD_CALLBACK) {
      try {
        const result = await deps.onCardAction(payload);
        const ackPayload: Record<string, unknown> = {
          ...(result.cardUpdateOptions
            ? { cardUpdateOptions: result.cardUpdateOptions }
            : {}),
          ...(result.cardData ? { cardData: result.cardData } : {}),
        };
        sendAck(ws, messageId, JSON.stringify(ackPayload));
      } catch (error) {
        log({
          type: "dingtalk-ws-card-error",
          error: error instanceof Error ? error.message : String(error),
        });
        sendAck(ws, messageId, JSON.stringify({}), 500, "ERROR");
      }
      return;
    }

    sendAck(ws, messageId, JSON.stringify({ response: {} }));
  }

  async function connect(attemptGen: number) {
    if (!running || attemptGen !== generation) return;
    clearTimer();
    let connectionId: string | null = null;
    try {
      const cfg = await deps.resolveConfig();
      if (!running || attemptGen !== generation) return;
      if (!cfg) {
        closeSocket();
        return;
      }
      connectionId = cfg.connectionId;
      const { url } = await deps.client.openStreamConnection({
        appId: cfg.appId,
        appSecret: cfg.appSecret,
      });
      if (!running || attemptGen !== generation) return;

      closeSocket();
      const ws = createSocket(url);
      socket = ws;

      ws.addEventListener("open", () => {
        if (attemptGen !== generation || socket !== ws) return;
        backoffMs = INITIAL_BACKOFF_MS;
        void deps.onStatus?.(cfg.connectionId, "connected", null);
      });

      ws.addEventListener("message", (event) => {
        if (attemptGen !== generation || socket !== ws) return;
        void handleIncomingFrame(ws, event.data, attemptGen);
      });

      ws.addEventListener("error", () => {
        if (attemptGen !== generation || socket !== ws) return;
        log({ type: "dingtalk-ws-socket-error" });
      });

      ws.addEventListener("close", () => {
        if (attemptGen !== generation || socket !== ws) return;
        socket = null;
        scheduleReconnect(attemptGen);
      });
    } catch (error) {
      if (attemptGen !== generation || !running) return;
      const reason = error instanceof Error ? error.message : String(error);
      log({ type: "dingtalk-ws-connect-error", error: reason });
      if (connectionId) {
        void deps.onStatus?.(connectionId, "error", reason);
      }
      scheduleReconnect(attemptGen);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      backoffMs = INITIAL_BACKOFF_MS;
      generation += 1;
      void connect(generation);
    },

    async stop() {
      running = false;
      generation += 1;
      clearTimer();
      closeSocket();
    },

    reconnectNow() {
      running = true;
      backoffMs = INITIAL_BACKOFF_MS;
      generation += 1;
      clearTimer();
      closeSocket();
      // 管理员保存配置时叫起来的，连上以后一直开着。
      outsideRequest(() => void connect(generation));
    },
  };
}
