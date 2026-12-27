/**
 * 管理员在网页上保存飞书、钉钉的配置，服务当场重连（`reconnectNow`）。连接以后一直开着，从它进来的每一句都是刚收下的，不是
 * 管理员保存的那一刻收下的，也不算他的登录：算错了，熊宝账号断开又恢复过的人，说什么都会当成断开前收下的退回去。
 * 真的：长连接（Bun 的 WebSocket 连本机一个服务）。
 */
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createDingTalkWsRunner } from "../src/delivery/dingtalk/ws";
import {
  encodeFeishuFrame,
  FEISHU_FRAME_DATA,
} from "../src/delivery/feishu/proto";
import { createFeishuWsRunner } from "../src/delivery/feishu/ws";
import {
  NOBODY,
  signInFrame,
  withSignInFrame,
  workSince,
} from "../src/tenant/sign-in-frame";

/** 平台那头：连上来的长连接，`push` 往里发一条，`drop` 断掉。 */
function platform() {
  const open = new Set<Bun.ServerWebSocket<unknown>>();
  let connected = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    fetch: (request, self) =>
      self.upgrade(request) ? undefined : new Response("no", { status: 400 }),
    websocket: {
      open: (socket) => {
        open.add(socket);
        connected.resolve();
      },
      close: (socket) => {
        open.delete(socket);
      },
      message: () => {},
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}/?service_id=1&ticket=t`,
    connected: () => connected.promise,
    push: (data: string | Uint8Array) => {
      for (const socket of open) socket.send(data);
    },
    drop: () => {
      connected = Promise.withResolvers();
      for (const socket of open) socket.close();
    },
    stop: () => server.stop(true),
  };
}

type Heard = () => Promise<void>;
const APPS = {
  飞书: (url: string, heard: Heard) => ({
    connection: createFeishuWsRunner({
      client: {
        getWsEndpoint: async () => ({
          url,
          clientConfig: {
            reconnectCount: -1,
            reconnectIntervalSec: 1,
            reconnectNonceSec: 0,
            pingIntervalSec: 60,
          },
        }),
      },
      resolveCredentials: async () => ({ appId: "a", appSecret: "s" }),
      baseReconnectMs: 10,
      onEvent: async () => {
        await heard();
        return { code: 200 };
      },
      log: () => {},
    }),
    message: () =>
      encodeFeishuFrame({
        seqId: 1n,
        logId: 1n,
        service: 1,
        method: FEISHU_FRAME_DATA,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: randomUUID() },
        ],
        payload: new TextEncoder().encode("{}"),
      }),
  }),
  钉钉: (url: string, heard: Heard) => ({
    connection: createDingTalkWsRunner({
      client: { openStreamConnection: async () => ({ url }) },
      resolveConfig: async () => ({
        connectionId: "c",
        appId: "a",
        appSecret: "s",
      }),
      onMessage: heard,
      onCardAction: async () => ({}),
      log: () => {},
    } as unknown as Parameters<typeof createDingTalkWsRunner>[0]),
    message: () =>
      JSON.stringify({
        type: "CALLBACK",
        headers: {
          topic: "/v1.0/im/bot/messages/get",
          messageId: randomUUID(),
        },
        data: "{}",
      }),
  }),
};

test.each(["飞书", "钉钉"] as const)(
  "%s：保存配置时重连的，以后进来的每一句都从收到时算起，不算管理员的登录",
  async (app) => {
    const there = platform();
    let heard = Promise.withResolvers<object>();
    const { connection, message } = APPS[app](there.url, async () => {
      heard.resolve({ since: workSince(), by: await signInFrame() });
    });
    const says = async () => {
      heard = Promise.withResolvers();
      const sent = Date.now();
      there.push(message());
      const { since, by } = (await heard.promise) as {
        since: number;
        by: unknown;
      };
      expect(since).toBeGreaterThanOrEqual(sent);
      expect(by).toEqual(NOBODY);
    };
    try {
      await withSignInFrame(
        async () => ({ userId: "admin", via: "own" }),
        async () => connection.reconnectNow(),
      );
      await there.connected();
      await Bun.sleep(20);
      await says();
      // 断线以后自己重连的也一样。
      there.drop();
      await there.connected();
      await Bun.sleep(20);
      await says();
    } finally {
      await connection.stop();
      await there.stop();
    }
  },
  20_000,
);
