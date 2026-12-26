import { outsideRequest } from "../../tenant/sign-in-frame";
import type { FeishuClient, FeishuWsEndpoint } from "./client";
import {
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_FRAME_CONTROL,
  FEISHU_FRAME_DATA,
  type FeishuFrame,
  getFrameHeader,
  makeControlPingFrame,
  makeDataAckFrame,
} from "./proto";

/**
 * 飞书 WebSocket 长连接客户端（免公网 HTTPS 回调，路线图 T-11）。
 *
 * - 支持 `pbbp2` 控制帧（ping / pong 心跳间隔同步）与数据帧（单帧与多帧分片重组）。
 * - 数据帧处理完毕后立即回发携带处理耗时（`biz_rt`）与状态码的 ACK 帧；卡片按钮回调
 *   可通过返回值直接同步更新飞书卡片。
 * - 断线采用指数退避（含随机抖动）自动重连；`stop()` 立即关闭连接并清理全部定时器与分片缓存。
 */

export type FeishuWsSocket = {
  binaryType: string;
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
};

export type FeishuWsEventResult = {
  code?: number;
  responseData?: Record<string, unknown>;
};

export type FeishuWsRunnerDeps = {
  client: Pick<FeishuClient, "getWsEndpoint">;
  resolveCredentials(): Promise<{ appId: string; appSecret: string } | null>;
  onEvent(input: {
    eventType: string;
    messageId: string | undefined;
    payload: Record<string, unknown>;
  }): Promise<FeishuWsEventResult | undefined>;
  createSocket?: (url: string) => FeishuWsSocket;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
};

export type FeishuWsRunner = {
  start(): void;
  stop(): Promise<void>;
  reconnectNow(): void;
  state(): {
    connected: boolean;
    attempts: number;
    serviceId: number;
  };
};

const MAX_CHUNK_PARTS = 64;
const MAX_ASSEMBLED_BYTES = 2 * 1024 * 1024;
const CHUNK_CACHE_TTL_MS = 30_000;
const WS_OPEN_STATE = 1;
const decoder = new TextDecoder();

type PendingChunks = {
  sum: number;
  parts: Map<number, Uint8Array>;
  totalBytes: number;
  createdAtMs: number;
};

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function serviceIdFromUrl(rawUrl: string): number {
  try {
    const parsed = new URL(rawUrl);
    const raw = parsed.searchParams.get("service_id");
    const num = raw ? Number(raw) : 0;
    return Number.isSafeInteger(num) ? num : 0;
  } catch {
    return 0;
  }
}

export function createFeishuWsRunner(deps: FeishuWsRunnerDeps): FeishuWsRunner {
  const createSocket =
    deps.createSocket ??
    ((url: string) => new WebSocket(url) as unknown as FeishuWsSocket);
  const baseReconnectMs = deps.baseReconnectMs ?? 2_000;
  const maxReconnectMs = deps.maxReconnectMs ?? 60_000;
  const now = deps.now ?? Date.now;
  const log =
    deps.log ??
    ((entry: Record<string, unknown>) => {
      console.warn(JSON.stringify(entry));
    });

  let stopped = true;
  let connected = false;
  let attempts = 0;
  let serviceId = 0;
  let pingIntervalMs = 120_000;
  let socket: FeishuWsSocket | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let inFlightGeneration: number | null = null;
  const chunks = new Map<string, PendingChunks>();

  function clearTimers() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function pruneStaleChunks() {
    const cutoff = now() - CHUNK_CACHE_TTL_MS;
    for (const [id, entry] of chunks) {
      if (entry.createdAtMs < cutoff) chunks.delete(id);
    }
  }

  function assemblePayload(frame: FeishuFrame): Uint8Array | null {
    const payload = frame.payload ?? new Uint8Array(0);
    const sum = Number(getFrameHeader(frame, "sum") ?? "1");
    const seq = Number(getFrameHeader(frame, "seq") ?? "0");
    const messageId = getFrameHeader(frame, "message_id");
    if (
      !Number.isInteger(sum) ||
      sum <= 1 ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= sum ||
      sum > MAX_CHUNK_PARTS ||
      !messageId
    ) {
      return sum > 1 ? null : payload;
    }
    pruneStaleChunks();
    let entry = chunks.get(messageId);
    if (!entry || entry.sum !== sum) {
      entry = { sum, parts: new Map(), totalBytes: 0, createdAtMs: now() };
      chunks.set(messageId, entry);
    }
    if (!entry.parts.has(seq)) {
      if (entry.totalBytes + payload.length > MAX_ASSEMBLED_BYTES) {
        chunks.delete(messageId);
        return null;
      }
      entry.parts.set(seq, payload);
      entry.totalBytes += payload.length;
    }
    if (entry.parts.size < sum) return null;
    chunks.delete(messageId);
    const merged = new Uint8Array(entry.totalBytes);
    let offset = 0;
    for (let index = 0; index < sum; index++) {
      const part = entry.parts.get(index);
      if (!part) return null;
      merged.set(part, offset);
      offset += part.length;
    }
    return merged;
  }

  function startPingLoop() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(
      () => {
        if (!socket || socket.readyState !== WS_OPEN_STATE) return;
        try {
          socket.send(encodeFeishuFrame(makeControlPingFrame(serviceId)));
        } catch {
          // 发送失败交由 onclose 重连路径处理。
        }
      },
      Math.max(5_000, pingIntervalMs),
    );
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const exp = Math.min(attempts, 6);
    const delay = Math.min(maxReconnectMs, baseReconnectMs * 2 ** exp);
    attempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect(generation);
    }, delay);
  }

  async function handleDataFrame(
    frame: FeishuFrame,
    activeSocket: FeishuWsSocket,
  ) {
    const assembled = assemblePayload(frame);
    if (!assembled) return;
    const messageId = getFrameHeader(frame, "message_id");
    const eventType = getFrameHeader(frame, "type") ?? "event";
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(assembled));
    } catch {
      if (activeSocket.readyState === WS_OPEN_STATE) {
        activeSocket.send(encodeFeishuFrame(makeDataAckFrame(frame, 400)));
      }
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (activeSocket.readyState === WS_OPEN_STATE) {
        activeSocket.send(encodeFeishuFrame(makeDataAckFrame(frame, 400)));
      }
      return;
    }
    const started = now();
    let result: FeishuWsEventResult | undefined;
    try {
      result =
        (await deps.onEvent({
          eventType,
          messageId,
          payload: parsed as Record<string, unknown>,
        })) ?? undefined;
    } catch (error) {
      log({
        type: "feishu-ws-event-error",
        error: error instanceof Error ? error.name : "UnknownError",
      });
      if (activeSocket.readyState === WS_OPEN_STATE) {
        activeSocket.send(
          encodeFeishuFrame(
            makeDataAckFrame(frame, 500, undefined, now() - started),
          ),
        );
      }
      return;
    }
    if (activeSocket.readyState === WS_OPEN_STATE) {
      activeSocket.send(
        encodeFeishuFrame(
          makeDataAckFrame(
            frame,
            result?.code ?? 200,
            result?.responseData,
            now() - started,
          ),
        ),
      );
    }
  }

  function handleControlFrame(frame: FeishuFrame) {
    const kind = getFrameHeader(frame, "type");
    if (kind !== "pong" || !frame.payload || frame.payload.length === 0) return;
    try {
      const parsed: unknown = JSON.parse(decoder.decode(frame.payload));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const cfg = parsed as Record<string, unknown>;
        if (
          typeof cfg.PingInterval === "number" &&
          Number.isFinite(cfg.PingInterval) &&
          cfg.PingInterval >= 5
        ) {
          const nextMs = cfg.PingInterval * 1000;
          if (nextMs !== pingIntervalMs) {
            pingIntervalMs = nextMs;
            startPingLoop();
          }
        }
      }
    } catch {
      // 忽略无法解析的 pong 控制载荷。
    }
  }

  async function connect(attemptGen: number) {
    if (
      stopped ||
      attemptGen !== generation ||
      inFlightGeneration === attemptGen
    ) {
      return;
    }
    inFlightGeneration = attemptGen;
    try {
      const creds = await deps.resolveCredentials();
      if (stopped || attemptGen !== generation) return;
      if (!creds) {
        scheduleReconnect();
        return;
      }
      const endpoint: FeishuWsEndpoint = await deps.client.getWsEndpoint(creds);
      if (stopped || attemptGen !== generation) return;
      serviceId = serviceIdFromUrl(endpoint.url);
      pingIntervalMs =
        Math.max(5, endpoint.clientConfig.pingIntervalSec) * 1000;
      const ws = createSocket(endpoint.url);
      ws.binaryType = "arraybuffer";
      socket = ws;

      ws.onopen = () => {
        if (socket !== ws || stopped || attemptGen !== generation) {
          ws.close();
          return;
        }
        connected = true;
        attempts = 0;
        startPingLoop();
      };

      ws.onmessage = (event) => {
        if (socket !== ws || stopped || attemptGen !== generation) return;
        const bytes = toUint8Array(event.data);
        if (!bytes) return;
        let frame: FeishuFrame;
        try {
          frame = decodeFeishuFrame(bytes);
        } catch {
          return;
        }
        if (frame.method === FEISHU_FRAME_CONTROL) {
          handleControlFrame(frame);
        } else if (frame.method === FEISHU_FRAME_DATA) {
          void handleDataFrame(frame, ws);
        }
      };

      ws.onerror = () => {
        // onclose 会紧随触发重连，此处只记非敏感类型日志。
        log({ type: "feishu-ws-socket-error" });
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        connected = false;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!stopped && attemptGen === generation) scheduleReconnect();
      };
    } catch (error) {
      if (attemptGen !== generation) return;
      log({
        type: "feishu-ws-connect-error",
        error: error instanceof Error ? error.name : "UnknownError",
      });
      if (!stopped) scheduleReconnect();
    } finally {
      if (inFlightGeneration === attemptGen) {
        inFlightGeneration = null;
      }
    }
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      attempts = 0;
      generation += 1;
      void connect(generation);
    },

    async stop() {
      stopped = true;
      generation += 1;
      connected = false;
      clearTimers();
      chunks.clear();
      const active = socket;
      socket = null;
      if (active) {
        try {
          active.close(1000, "shutdown");
        } catch {
          // 忽略已关闭连接。
        }
      }
    },

    reconnectNow() {
      stopped = false;
      generation += 1;
      clearTimers();
      attempts = 0;
      const active = socket;
      socket = null;
      connected = false;
      if (active) {
        try {
          active.close(1000, "reconnect");
        } catch {
          // ignore
        }
      }
      // 管理员保存配置时叫起来的，连上以后一直开着。
      outsideRequest(() => void connect(generation));
    },

    state() {
      return { connected, attempts, serviceId };
    },
  };
}
