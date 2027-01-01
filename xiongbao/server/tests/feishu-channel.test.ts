import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import {
  type ApprovalRecord,
  ApprovalRefusedError,
  approvalAction,
} from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import type { ChatConnection, ChatIdentity } from "../src/db/schema/chat-apps";
import {
  createCardActionSigner,
  formatCardFallbackText,
  isInteractiveCardTransport,
} from "../src/delivery/cards";
import { renderFeishuCard } from "../src/delivery/feishu/cards";
import {
  createFeishuClient,
  type FeishuWsEndpoint,
} from "../src/delivery/feishu/client";
import {
  feishuEnabled,
  isAllowedFeishuWsUrl,
} from "../src/delivery/feishu/config";
import { createFeishuInbound } from "../src/delivery/feishu/inbound";
import {
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_FRAME_CONTROL,
  FEISHU_FRAME_DATA,
  getFrameHeader,
  makeControlPingFrame,
  makeDataAckFrame,
} from "../src/delivery/feishu/proto";
import {
  createFeishuRoutes,
  createFeishuWebhookRoutes,
} from "../src/delivery/feishu/routes";
import type { ChatAppStore } from "../src/delivery/feishu/store";
import { createFeishuTransport } from "../src/delivery/feishu/transport";
import {
  computeFeishuWebhookSignature,
  FeishuWebhookAuthError,
  verifyAndDecodeFeishuWebhook,
} from "../src/delivery/feishu/webhook";
import {
  createFeishuWsRunner,
  type FeishuWsSocket,
} from "../src/delivery/feishu/ws";
import { deliveryMessageId } from "../src/delivery/message-id";
import { wechatPromptRef } from "../src/delivery/types";
import { CONSENT_DUE_MESSAGE } from "../src/legal/gate";
import {
  createStaleAdminGate,
  FEISHU_ADMIN_PATHS,
} from "../src/plugins/admin-session-gate";
import { currentTenant } from "../src/tenant/context";

function encryptFeishuBody(
  payload: Record<string, unknown>,
  encryptKey: string,
): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, encrypted]).toString("base64");
}

function makeFakeSocket() {
  const sent: Uint8Array[] = [];
  let state = 0;
  let closed = false;
  const socket: FeishuWsSocket = {
    binaryType: "arraybuffer",
    get readyState() {
      return state;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      sent.push(Uint8Array.from(data));
    },
    close() {
      if (closed) return;
      closed = true;
      state = 3;
      socket.onclose?.({});
    },
  };
  return {
    socket,
    sent,
    open() {
      state = 1;
      socket.onopen?.({});
    },
    receive(bytes: Uint8Array) {
      socket.onmessage?.({ data: bytes });
    },
    drop() {
      state = 3;
      socket.onclose?.({});
    },
  };
}

describe("飞书通道开关、白名单与消息前缀", () => {
  test("FEISHU_ENABLED 默认关闭，仅显式 true/1/on 开启", () => {
    expect(feishuEnabled(undefined)).toBe(false);
    expect(feishuEnabled("")).toBe(false);
    expect(feishuEnabled("false")).toBe(false);
    expect(feishuEnabled("0")).toBe(false);
    expect(feishuEnabled("off")).toBe(false);
    expect(feishuEnabled("true")).toBe(true);
    expect(feishuEnabled("1")).toBe(true);
    expect(feishuEnabled("ON")).toBe(true);
  });

  test("长连接地址白名单仅放行 wss://*.feishu.cn 并拒绝 SSRF 与凭据 URL", () => {
    expect(
      isAllowedFeishuWsUrl(
        "wss://msg-frontier.feishu.cn/ws/v2?service_id=12345",
      ),
    ).toBe(true);
    expect(isAllowedFeishuWsUrl("wss://open.feishu.cn/ws")).toBe(true);
    expect(isAllowedFeishuWsUrl("ws://open.feishu.cn/ws")).toBe(false);
    expect(isAllowedFeishuWsUrl("https://open.feishu.cn/ws")).toBe(false);
    expect(isAllowedFeishuWsUrl("wss://evil.example.com/feishu.cn")).toBe(
      false,
    );
    expect(isAllowedFeishuWsUrl("wss://user:pass@open.feishu.cn/ws")).toBe(
      false,
    );
    expect(deliveryMessageId("feishu", "run-9")).toBe("delivery:feishu:run-9");
  });
});

describe("飞书 pbbp2 Protobuf 编解码", () => {
  test("完整往返 64 位 seqId/logId、重复 headers、二进制载荷与 ACK 帧", () => {
    const raw = {
      seqId: 9007199254740995n,
      logId: 42n,
      service: 33554678,
      method: FEISHU_FRAME_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg-proto-1" },
        { key: "sum", value: "1" },
        { key: "seq", value: "0" },
      ],
      payloadEncoding: "utf-8",
      payloadType: "application/json",
      payload: new TextEncoder().encode('{"hello":"飞书"}'),
      logIdNew: "log-new-9",
    };
    const decoded = decodeFeishuFrame(encodeFeishuFrame(raw));
    expect(decoded.seqId).toBe(raw.seqId);
    expect(decoded.logId).toBe(raw.logId);
    expect(decoded.service).toBe(raw.service);
    expect(decoded.method).toBe(FEISHU_FRAME_DATA);
    expect(getFrameHeader(decoded, "message_id")).toBe("msg-proto-1");
    expect(decoded.payloadEncoding).toBe("utf-8");
    expect(decoded.payloadType).toBe("application/json");
    expect(decoded.logIdNew).toBe("log-new-9");
    expect(new TextDecoder().decode(decoded.payload)).toBe('{"hello":"飞书"}');

    const ping = decodeFeishuFrame(
      encodeFeishuFrame(makeControlPingFrame(777)),
    );
    expect(ping.method).toBe(FEISHU_FRAME_CONTROL);
    expect(ping.service).toBe(777);
    expect(getFrameHeader(ping, "type")).toBe("ping");

    const ack = decodeFeishuFrame(
      encodeFeishuFrame(makeDataAckFrame(decoded, 200, { ok: true }, 12)),
    );
    expect(getFrameHeader(ack, "biz_rt")).toBe("12");
    const ackBody = JSON.parse(new TextDecoder().decode(ack.payload)) as {
      code: number;
      data: string;
    };
    expect(ackBody.code).toBe(200);
    expect(
      JSON.parse(Buffer.from(ackBody.data, "base64").toString("utf8")),
    ).toEqual({
      ok: true,
    });

    expect(() => decodeFeishuFrame(Uint8Array.from([0x08, 0x80]))).toThrow();
  });
});

describe("飞书 Webhook 验签、防重放与 AES-256-CBC 解密", () => {
  const encryptKey = "feishu-encrypt-secret-0123456789";
  const verificationToken = "feishu-verify-token-xyz";
  const fixedNowMs = 1_800_000_000_000;
  const fixedTs = String(Math.floor(fixedNowMs / 1000));

  test("合法签名与 AES-256-CBC 加密请求体可正确解包，篡改与超时均被拒绝", () => {
    const inner = {
      type: "url_verification",
      challenge: "chal-123",
      token: verificationToken,
    };
    const rawBody = JSON.stringify({
      encrypt: encryptFeishuBody(inner, encryptKey),
    });
    const nonce = "nonce-abc";
    const signature = computeFeishuWebhookSignature({
      timestamp: fixedTs,
      nonce,
      encryptKey,
      rawBody,
    });

    const decoded = verifyAndDecodeFeishuWebhook({
      headers: {
        "x-lark-request-timestamp": fixedTs,
        "x-lark-request-nonce": nonce,
        "x-lark-signature": signature,
      },
      rawBody,
      encryptKey,
      verificationToken,
      nowMs: fixedNowMs,
    });
    expect(decoded).toEqual(inner);

    // 篡改签名拒绝
    expect(() =>
      verifyAndDecodeFeishuWebhook({
        headers: {
          "x-lark-request-timestamp": fixedTs,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": "0".repeat(64),
        },
        rawBody,
        encryptKey,
        verificationToken,
        nowMs: fixedNowMs,
      }),
    ).toThrow(FeishuWebhookAuthError);

    // 超过 5 分钟防重放窗口拒绝
    expect(() =>
      verifyAndDecodeFeishuWebhook({
        headers: {
          "x-lark-request-timestamp": fixedTs,
          "x-lark-request-nonce": nonce,
          "x-lark-signature": signature,
        },
        rawBody,
        encryptKey,
        verificationToken,
        nowMs: fixedNowMs + 6 * 60 * 1000,
      }),
    ).toThrow(FeishuWebhookAuthError);

    // 未配置任何密钥时 fail-closed 拒绝
    expect(() =>
      verifyAndDecodeFeishuWebhook({
        headers: {},
        rawBody: JSON.stringify({ type: "url_verification", challenge: "x" }),
        nowMs: fixedNowMs,
      }),
    ).toThrow(FeishuWebhookAuthError);
  });
});

describe("通用交互卡片与不透明动作令牌安全约束", () => {
  test("动作令牌不泄露内部 ID，严格校验连接、用户、篡改与过期", () => {
    let clock = 1_800_000_000_000;
    const signer = createCardActionSigner("super-secret-key", () => clock);
    const token = signer.seal({
      connectionId: "conn-1",
      ownerUserId: "user-alice",
      kind: "approval",
      refId: "appr-secret-999",
      action: "allow_once",
      ttlMs: 60_000,
    });

    // 密文解 base64 也不包含明文审批 ID 或用户 ID
    expect(token.startsWith("xbca1.")).toBe(true);
    const decodedBytes = Buffer.from(token.slice(6), "base64url").toString(
      "latin1",
    );
    expect(decodedBytes).not.toContain("appr-secret-999");
    expect(decodedBytes).not.toContain("user-alice");

    const opened = signer.open(token, {
      connectionId: "conn-1",
      ownerUserId: "user-alice",
    });
    expect(opened).toEqual({
      connectionId: "conn-1",
      ownerUserId: "user-alice",
      kind: "approval",
      refId: "appr-secret-999",
      action: "allow_once",
      expiresAtMs: clock + 60_000,
    });

    // 跨用户重放失败
    expect(
      signer.open(token, { connectionId: "conn-1", ownerUserId: "user-bob" }),
    ).toBeNull();
    // 跨连接重放失败
    expect(
      signer.open(token, { connectionId: "conn-2", ownerUserId: "user-alice" }),
    ).toBeNull();
    // 篡改密文失败。改中间一个字符：末尾字符有几位不进解码，改了也可能解出同样的字节。
    const middle = Math.floor(token.length / 2);
    const tampered = `${token.slice(0, middle)}${token[middle] === "A" ? "B" : "A"}${token.slice(middle + 1)}`;
    expect(
      signer.open(tampered, {
        connectionId: "conn-1",
        ownerUserId: "user-alice",
      }),
    ).toBeNull();
    // 过期失败
    clock += 61_000;
    expect(
      signer.open(token, {
        connectionId: "conn-1",
        ownerUserId: "user-alice",
      }),
    ).toBeNull();
  });

  test("底线审批卡片仅渲染两个按钮，绝不出现「这次对话里都允许」；已处理卡无按钮", () => {
    const baseline = renderFeishuCard({
      kind: "approval",
      botName: "代码熊",
      phrase: "删除 ~/build 目录",
      handedOff: false,
      offerConversation: false,
      conversationTitle: "构建修复",
      detailUrl: "https://xb.example/settings/approvals",
      actions: {
        primaryToken: "xbca1.allow",
        denyToken: "xbca1.deny",
        conversationToken: "xbca1.should_never_render",
      },
    });
    const serializedBaseline = JSON.stringify(baseline);
    expect(serializedBaseline).toContain("批准一次");
    expect(serializedBaseline).toContain("拒绝");
    expect(serializedBaseline).not.toContain("这次对话里都允许");
    expect(serializedBaseline).not.toContain("xbca1.should_never_render");

    const standard = renderFeishuCard({
      kind: "approval",
      botName: "代码熊",
      phrase: "写入 README.md",
      handedOff: false,
      offerConversation: true,
      conversationTitle: null,
      detailUrl: null,
      actions: {
        primaryToken: "xbca1.allow",
        denyToken: "xbca1.deny",
        conversationToken: "xbca1.conv",
      },
    });
    expect(JSON.stringify(standard)).toContain("这次对话里都允许");

    const resolved = renderFeishuCard({
      kind: "resolved",
      title: "已处理",
      summary: "这条审批已由 Alice 在 网页 处理，按钮已失效。",
      tone: "muted",
      detailUrl: null,
    });
    expect(JSON.stringify(resolved)).not.toContain('"tag":"button"');
    expect(
      formatCardFallbackText({
        kind: "briefing",
        title: "开工清点",
        body: "待验收 1 件",
        boardUrl: "https://xb.example/tasks",
      }),
    ).toContain("开工清点");
  });
});

describe("飞书客户端与长连接分片重组 / 断线重连", () => {
  test("tenant_access_token 内存缓存、失效码自动刷新且不泄露 appSecret", async () => {
    const APP_SECRET = "cli-super-secret-do-not-leak-999";
    let tokenCalls = 0;
    let sendCalls = 0;
    const client = createFeishuClient({
      fetch: async (url) => {
        const textUrl = String(url);
        if (textUrl.endsWith("/tenant_access_token/internal")) {
          tokenCalls += 1;
          return Response.json({
            code: 0,
            tenant_access_token: `tok-${tokenCalls}`,
            expire: 7200,
          });
        }
        if (textUrl.includes("/im/v1/messages")) {
          sendCalls += 1;
          if (sendCalls === 1) {
            return Response.json({ code: 99991663, msg: "token expired" });
          }
          return Response.json({
            code: 0,
            data: { message_id: "om_sent_1" },
          });
        }
        return Response.json(
          { code: 10014, msg: "bad secret" },
          { status: 400 },
        );
      },
    });

    const sent = await client.sendText({
      appId: "cli_app_1",
      appSecret: APP_SECRET,
      openId: "ou_1",
      text: "你好",
    });
    expect(sent.messageId).toBe("om_sent_1");
    expect(tokenCalls).toBe(2);

    // 缓存命中不重复换 token
    await client.sendText({
      appId: "cli_app_1",
      appSecret: APP_SECRET,
      openId: "ou_1",
      text: "第二条",
    });
    expect(tokenCalls).toBe(2);

    // 主动失效后重新换取
    client.invalidateToken("cli_app_1");
    await client.sendText({
      appId: "cli_app_1",
      appSecret: APP_SECRET,
      openId: "ou_1",
      text: "第三条",
    });
    expect(tokenCalls).toBe(3);

    // 失败错误绝不包含 appSecret 明文
    const failClient = createFeishuClient({
      fetch: async () =>
        Response.json(
          { code: 10014, msg: `invalid ${APP_SECRET}` },
          { status: 400 },
        ),
    });
    let thrownMessage = "";
    try {
      await failClient.probeApp({ appId: "cli_bad", appSecret: APP_SECRET });
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }
    expect(thrownMessage.length).toBeGreaterThan(0);
    expect(thrownMessage).not.toContain(APP_SECRET);
  });

  test("机器人 open_id：连通检查时记下；接口报错只等 5 秒再问，没有 open_id 等 60 秒", async () => {
    let clock = 1_000_000;
    let infoCalls = 0;
    let info: "ok" | "error" | "empty" = "error";
    const client = createFeishuClient({
      now: () => clock,
      fetch: async (url) => {
        const textUrl = String(url);
        if (textUrl.endsWith("/tenant_access_token/internal"))
          return Response.json({
            code: 0,
            tenant_access_token: "tok",
            expire: 7200,
          });
        if (textUrl.endsWith("/bot/v3/info")) {
          infoCalls += 1;
          if (info === "error")
            return Response.json({ code: 500, msg: "busy" }, { status: 500 });
          return Response.json({
            code: 0,
            bot:
              info === "ok"
                ? { app_name: "熊宝", open_id: "ou_bot_probe" }
                : { app_name: "熊宝" },
          });
        }
        return Response.json({ code: 0 });
      },
    });
    const creds = { appId: "cli_bot", appSecret: "sec" };

    // 网络抖动：5 秒内不再问，之后再问
    expect(await client.botOpenId(creds)).toBeNull();
    expect(await client.botOpenId(creds)).toBeNull();
    expect(infoCalls).toBe(1);
    clock += 5_001;
    info = "empty";
    expect(await client.botOpenId(creds)).toBeNull();
    expect(infoCalls).toBe(2);
    // 没有 open_id：60 秒内不再问
    clock += 5_001;
    expect(await client.botOpenId(creds)).toBeNull();
    expect(infoCalls).toBe(2);

    // 连通检查顺手记下，之后不用再问
    info = "ok";
    await client.probeApp(creds);
    const calls = infoCalls;
    expect(await client.botOpenId(creds)).toBe("ou_bot_probe");
    expect(infoCalls).toBe(calls);
  });

  test("长连接支持多帧分片重组、ACK 回写卡片更新与断线指数退避重连", async () => {
    const sockets: ReturnType<typeof makeFakeSocket>[] = [];
    const seenEvents: Record<string, unknown>[] = [];
    const runner = createFeishuWsRunner({
      client: {
        getWsEndpoint: async () => ({
          url: "wss://msg-frontier.feishu.cn/ws/v2?service_id=42",
          clientConfig: {
            reconnectCount: -1,
            reconnectIntervalSec: 1,
            reconnectNonceSec: 0,
            pingIntervalSec: 60,
          },
        }),
      },
      resolveCredentials: async () => ({
        appId: "cli_ws_1",
        appSecret: "sec_ws_1",
      }),
      createSocket: () => {
        const fake = makeFakeSocket();
        sockets.push(fake);
        return fake.socket;
      },
      onEvent: async ({ payload }) => {
        seenEvents.push(payload);
        return {
          code: 200,
          responseData: { toast: { type: "success", content: "ok" } },
        };
      },
      baseReconnectMs: 15,
      maxReconnectMs: 60,
      log: () => {},
    });

    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sockets).toHaveLength(1);
    const first = sockets[0]!;
    first.open();
    expect(runner.state().connected).toBe(true);
    expect(runner.state().serviceId).toBe(42);

    // 发送拆分两片的大 JSON 事件帧
    const fullBytes = new TextEncoder().encode(
      JSON.stringify({
        header: { event_type: "card.action.trigger" },
        tag: "split-ok",
      }),
    );
    const mid = Math.floor(fullBytes.length / 2);
    first.receive(
      encodeFeishuFrame({
        seqId: 1n,
        logId: 1n,
        service: 42,
        method: FEISHU_FRAME_DATA,
        headers: [
          { key: "type", value: "card" },
          { key: "message_id", value: "chunk-msg-1" },
          { key: "sum", value: "2" },
          { key: "seq", value: "0" },
        ],
        payload: fullBytes.subarray(0, mid),
      }),
    );
    expect(seenEvents).toHaveLength(0);

    first.receive(
      encodeFeishuFrame({
        seqId: 2n,
        logId: 2n,
        service: 42,
        method: FEISHU_FRAME_DATA,
        headers: [
          { key: "type", value: "card" },
          { key: "message_id", value: "chunk-msg-1" },
          { key: "sum", value: "2" },
          { key: "seq", value: "1" },
        ],
        payload: fullBytes.subarray(mid),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(seenEvents).toHaveLength(1);
    expect(seenEvents[0]?.tag).toBe("split-ok");
    expect(first.sent).toHaveLength(1);
    const ackFrame = decodeFeishuFrame(first.sent[0]!);
    const ackPayload = JSON.parse(
      new TextDecoder().decode(ackFrame.payload),
    ) as { code: number; data: string };
    expect(ackPayload.code).toBe(200);
    expect(
      JSON.parse(Buffer.from(ackPayload.data, "base64").toString("utf8")),
    ).toEqual({ toast: { type: "success", content: "ok" } });

    // 模拟意外断开并验证自动重连
    first.drop();
    expect(runner.state().connected).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    await runner.stop();
  });

  test("长连接在 getWsEndpoint 进行中收到 reconnectNow 会作废旧尝试并立即改连新凭据", async () => {
    let activeAppId = "cli_old";
    const pendingResolvers: Array<(value: FeishuWsEndpoint) => void> = [];
    const requestedAppIds: string[] = [];
    const openedUrls: string[] = [];

    const runner = createFeishuWsRunner({
      resolveCredentials: async () => ({
        appId: activeAppId,
        appSecret: "sec",
      }),
      client: {
        getWsEndpoint: async (creds) => {
          requestedAppIds.push(creds.appId);
          if (creds.appId === "cli_old") {
            return new Promise<FeishuWsEndpoint>((resolve) => {
              pendingResolvers.push(resolve);
            });
          }
          return {
            url: "wss://msg-frontier.feishu.cn/ws/v2?service_id=99",
            clientConfig: {
              reconnectCount: -1,
              reconnectIntervalSec: 120,
              reconnectNonceSec: 30,
              pingIntervalSec: 120,
            },
          };
        },
      },
      createSocket: (url) => {
        openedUrls.push(url);
        const fake = makeFakeSocket();
        queueMicrotask(() => fake.open());
        return fake.socket;
      },
      onEvent: async () => ({ code: 200 }),
      log: () => {},
    });

    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(requestedAppIds).toEqual(["cli_old"]);

    // 旧 endpoint 尚未返回时管理员切换应用并触发 reconnectNow
    activeAppId = "cli_new";
    runner.reconnectNow();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(requestedAppIds).toEqual(["cli_old", "cli_new"]);
    expect(openedUrls).toEqual([
      "wss://msg-frontier.feishu.cn/ws/v2?service_id=99",
    ]);

    // 迟到的旧 endpoint 响应被代际号丢弃，不得新建旧 socket
    for (const resolveOld of pendingResolvers) {
      resolveOld({
        url: "wss://msg-frontier.feishu.cn/ws/v2?service_id=1",
        clientConfig: {
          reconnectCount: -1,
          reconnectIntervalSec: 120,
          reconnectNonceSec: 30,
          pingIntervalSec: 120,
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openedUrls).toEqual([
      "wss://msg-frontier.feishu.cn/ws/v2?service_id=99",
    ]);
    expect(runner.state().serviceId).toBe(99);
    await runner.stop();
  });
});

describe("飞书入站派活、幂等去重、跨租户隔离、卡片审批与发件箱出口", () => {
  test("全闭环：私聊 @员工派活、重复消息幂等、群里没绑定的人只提醒绑定、卡片一键审批、跨人重放拦截、已处理同步与发件箱卡片", async () => {
    const connection: ChatConnection = {
      id: "chatconn_1",
      tenantId: "platform",
      platform: "feishu",
      appId: "cli_live",
      appName: "熊宝助理",
      credentialId: "00000000-0000-4000-8000-000000000001",
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const aliceIdentity: ChatIdentity = {
      id: "chatid_alice",
      tenantId: "user-alice",
      connectionId: connection.id,
      userId: "user-alice",
      platform: "feishu",
      platformUserId: "ou_alice",
      displayName: "Alice",
      lastAgentId: null,
      recentMessageIds: [],
      boundAt: new Date(),
      updatedAt: new Date(),
    };
    const bobIdentity: ChatIdentity = {
      id: "chatid_bob",
      tenantId: "user-bob",
      connectionId: connection.id,
      userId: "user-bob",
      platform: "feishu",
      platformUserId: "ou_bob",
      displayName: "Bob",
      lastAgentId: null,
      recentMessageIds: [],
      boundAt: new Date(),
      updatedAt: new Date(),
    };

    const seenMessageIds = new Set<string>();
    const identities = new Map<string, ChatIdentity>([
      ["ou_alice", aliceIdentity],
      ["ou_bob", bobIdentity],
    ]);
    const sentTexts: { openId: string; text: string }[] = [];
    const sentCards: { openId: string; card: Record<string, unknown> }[] = [];
    const observedTenants: string[] = [];
    const decidedCalls: {
      owner: string;
      id: string;
      decision: string;
      via: string | undefined;
    }[] = [];
    let decideRefuses: string | null = null;

    const approvalsById = new Map<string, ApprovalRecord>();
    const openApproval = (id: string, baseline: boolean): ApprovalRecord => {
      const toolName = baseline ? "shell/exec" : "files/write";
      const record: ApprovalRecord = {
        id,
        ownerUserId: "user-alice",
        action: approvalAction({
          actorId: "user-alice",
          botId: "bot-code",
          toolRef: toolName,
          effect: "write",
          scope: baseline ? "rm -rf /" : "README.md",
          args: { path: "README.md" },
          continuation: {
            runId: `run-${id}`,
            threadId: "th_1",
            toolCallId: `tc-${id}`,
            toolName,
            args: { path: "README.md" },
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
          ...(baseline
            ? {
                policy: {
                  behaviour: "ask" as const,
                  source: "destructive_tool" as const,
                  label: "破坏性命令",
                },
              }
            : {}),
        }),
        status: "pending",
        decision: null,
        decidedVia: null,
        result: null,
        createdAt: new Date(),
        decidedAt: null,
        consumedAt: null,
        completedAt: null,
      };
      approvalsById.set(id, record);
      return record;
    };
    openApproval("appr-normal", false);
    openApproval("appr-baseline", true);

    const store: Pick<
      ChatAppStore,
      | "getConnection"
      | "identityByPlatformUser"
      | "redeemLinkCode"
      | "revokeLinkCode"
      | "setLastAgent"
      | "claimMessage"
      | "releaseMessage"
    > = {
      getConnection: async () => connection,
      identityByPlatformUser: async (_cid, openId) =>
        identities.get(openId) ?? null,
      redeemLinkCode: async () => ({ ok: false, reason: "invalid_or_expired" }),
      revokeLinkCode: async () => false,
      setLastAgent: async (id, agentId) => {
        if (id === aliceIdentity.id) aliceIdentity.lastAgentId = agentId;
      },
      claimMessage: async (identityId, messageId) => {
        const key = `${identityId}:${messageId}`;
        if (seenMessageIds.has(key)) return false;
        seenMessageIds.add(key);
        return true;
      },
      releaseMessage: async (identityId, messageId) => {
        seenMessageIds.delete(`${identityId}:${messageId}`);
      },
    };

    const aliceBinding = {
      id: "bind_1",
      tenantId: "user-alice",
      ownerUserId: "user-alice",
      channelId: "ch_1",
      agentId: "bot-code",
      threadId: "th_1",
      transport: "feishu" as const,
      realm: connection.id,
      identity: "ou_alice#bot-code",
      address: "ou_alice",
      mentionId: null,
      enabled: true,
      optedOutAt: null,
      createdAt: new Date(),
    };

    const signer = createCardActionSigner("feishu-test-encryption-key");
    const inbound = createFeishuInbound({
      store,
      resolveSecret: async () => ({
        appId: connection.appId,
        appSecret: "sec_live",
      }),
      client: {
        sendText: async (input) => {
          sentTexts.push({ openId: input.openId, text: input.text });
          return { messageId: `om_t_${sentTexts.length}` };
        },
        sendCard: async (input) => {
          sentCards.push({ openId: input.openId, card: input.card });
          return { messageId: `om_c_${sentCards.length}` };
        },
        updateCard: async () => {},
        getUserDisplayName: async () => "Alice",
        replyText: async (input) => {
          sentTexts.push({
            openId: `thread:${input.messageId}`,
            text: input.text,
          });
          return { messageId: `om_r_${sentTexts.length}` };
        },
        botOpenId: async () => "ou_bot",
      },
      signer,
      deliveries: {
        bind: async () => aliceBinding,
      },
      router: {
        converse: async (input) => {
          observedTenants.push(currentTenant());
          await input.acknowledge?.(
            `收到，做完手上这件就做。回：${input.called} 停下`,
          );
          if (input.text.includes("提问")) {
            return {
              kind: "waiting",
              binding: aliceBinding,
              inboxId: "in_q",
              replyText: "",
              extras: {
                approvals: [],
                questions: [{ id: "q1", text: "请确认要发布到哪个分支？" }],
              },
            };
          }
          return {
            kind: "waiting",
            binding: aliceBinding,
            inboxId: "in_1",
            replyText: "正在检查，先需要你确认写入 README.md。",
            extras: { approvals: ["appr-normal"], questions: [] },
          };
        },
      },
      channels: {
        direct: async () =>
          ({
            id: "ch_1",
            name: "代码熊",
            agentIds: ["bot-code"],
            task: null,
            canRename: true,
            lastMessageAt: null,
          }) as never,
        list: async () => ({ channels: [], nextCursor: null }),
        forImThread: async () =>
          ({
            id: "ch_group",
            agentIds: ["bot-code"],
          }) as never,
        imThreadAgent: async () => null,
      },
      bots: {
        get: async (_actor, id) =>
          id === "bot-code"
            ? ({
                id: "bot-code",
                name: "代码熊",
                title: "全栈工程师",
                ownerUserId: "user-alice",
              } as never)
            : null,
        list: async () => [
          {
            id: "bot-code",
            name: "代码熊",
            title: "全栈工程师",
            ownerUserId: "user-alice",
          } as never,
        ],
      },
      actorFor: async (userId) => ({
        id: userId,
        email: `${userId}@example.com`,
        role: "user",
      }),
      scopeFor: async (ownerUserId, channelId, agentId) => ({
        ownerUserId,
        channelId,
        agentId,
        threadId: "th_1",
      }),
      approvals: {
        store: {
          get: async (_owner, id) => {
            const rec = approvalsById.get(id);
            if (!rec) throw new Error("not found");
            return rec;
          },
        },
        decide: async (owner, id, decision, via) => {
          observedTenants.push(currentTenant());
          if (decideRefuses) throw new ApprovalRefusedError(decideRefuses);
          decidedCalls.push({ owner, id, decision, via });
          const rec = approvalsById.get(id);
          if (rec) {
            rec.status = decision === "deny" ? "denied" : "approved";
            rec.decision = decision;
            rec.decidedVia = via ?? null;
          }
        },
      },
      appUrl: "https://xb.example",
    });

    // 1. 群里没绑定的人 @ 机器人：只在话题里提醒去私聊绑定，不派发给任何员工（群聊准入详见 feishu-group.test.ts）
    await inbound.handleMessageEvent({
      header: { event_type: "im.message.receive_v1", event_id: "ev-group" },
      event: {
        sender: { sender_id: { open_id: "ou_carol" } },
        message: {
          message_id: "om_group_1",
          chat_id: "oc_team",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({ text: "@_user_1 @代码熊 查报错" }),
          mentions: [
            { key: "@_user_1", id: { open_id: "ou_bot" }, name: "熊宝助理" },
          ],
        },
      },
    });
    expect(sentTexts[0]).toEqual({
      openId: "thread:om_group_1",
      text: expect.stringContaining("请先私聊我完成绑定"),
    });
    expect(observedTenants).toHaveLength(0);

    // 2. 私聊 @代码熊 派活 → 在 user-alice 租户帧运行并回发回复 + 交互审批卡
    const dmEvent = {
      header: { event_type: "im.message.receive_v1", event_id: "ev-dm-1" },
      event: {
        sender: { sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_dm_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "@代码熊 帮我改下 README" }),
        },
      },
    };
    const firstDm = await inbound.handleMessageEvent(dmEvent);
    expect(firstDm).toEqual({ handled: true });
    expect(observedTenants).toEqual(["user-alice"]);
    expect(sentTexts[1]).toEqual({
      openId: "ou_alice",
      text: "【代码熊】收到，做完手上这件就做。回：@代码熊 停下",
    });
    expect(sentTexts[2]?.text).toContain("【代码熊】正在检查");
    expect(sentCards).toHaveLength(1);

    // 3. 同一条 message_id 重复投递 → 幂等去重，不再重复调用员工
    const dupDm = await inbound.handleMessageEvent(dmEvent);
    expect(dupDm).toEqual({ handled: true, duplicate: true });
    expect(observedTenants).toHaveLength(1);

    // 3b. 员工仅发起内联提问（replyText 为空、extras.questions 非空）→ 必须将提问文案发回飞书
    const questionDm = await inbound.handleMessageEvent({
      header: { event_type: "im.message.receive_v1", event_id: "ev-dm-q" },
      event: {
        sender: { sender_id: { open_id: "ou_alice" } },
        message: {
          message_id: "om_dm_q1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "请发起提问" }),
        },
      },
    });
    expect(questionDm).toEqual({ handled: true });
    expect(sentTexts.at(-1)?.text).toBe("【代码熊】请确认要发布到哪个分支？");

    // 4. 拿到审批卡的按钮不透明令牌：Bob 跨人重放必须被拒绝
    const elements = sentCards[0]?.card.elements as Array<{
      tag: string;
      actions?: Array<{
        text?: { content: string };
        value?: { xb_action: string };
      }>;
    }>;
    const actionBlock = elements.find((el) => el.tag === "action");
    const allowBtn = actionBlock?.actions?.find(
      (btn) => btn.text?.content === "批准一次",
    );
    const allowToken = allowBtn?.value?.xb_action ?? "";
    expect(allowToken.startsWith("xbca1.")).toBe(true);
    expect(JSON.stringify(sentCards[0]?.card)).not.toContain("appr-normal");
    // 卡片上只有动作：没列出来的有多少、去哪里看全，写在卡片上；「打开」去的就是列着它的那一页
    expect(JSON.stringify(sentCards[0]?.card)).toContain(
      "请到熊宝的「待审批」里看全再决定，这里没列出：Path 9 字。",
    );
    expect(JSON.stringify(sentCards[0]?.card)).toContain(
      '"https://xb.example/approvals"',
    );

    const bobReplay = await inbound.handleCardAction({
      header: { event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_bob" },
        action: { value: { xb_action: allowToken } },
      },
    });
    expect(bobReplay.toast?.type).toBe("error");
    expect(decidedCalls).toHaveLength(0);

    // 4b. 审批服务不让（还没同意协议等）：中文原因照说，英文的换成兜底；卡片不更新，按钮留着，下一步照样能批
    const refusedToast = async (reason: string) => {
      decideRefuses = reason;
      const refused = await inbound.handleCardAction({
        header: { event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_alice" },
          action: { value: { xb_action: allowToken } },
        },
      });
      decideRefuses = null;
      expect(refused.card).toBeUndefined();
      return refused.toast;
    };
    expect(await refusedToast(CONSENT_DUE_MESSAGE)).toEqual({
      type: "error",
      content: CONSENT_DUE_MESSAGE,
    });
    expect(await refusedToast("Approvals are unavailable.")).toEqual({
      type: "error",
      content: "审批未能完成，请到熊宝网页端查看。",
    });
    expect(decidedCalls).toHaveLength(0);

    // 5. Alice 本人点击「批准一次」→ 经 approvals.decide(..., "feishu") 记录并更新为无按钮已批准卡
    const aliceApprove = await inbound.handleCardAction({
      header: { event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_alice" },
        action: { value: { xb_action: allowToken } },
      },
    });
    expect(aliceApprove.toast?.type).toBe("success");
    expect(decidedCalls).toEqual([
      {
        owner: "user-alice",
        id: "appr-normal",
        decision: "allow_once",
        via: "feishu",
      },
    ]);
    expect(JSON.stringify(aliceApprove.card?.data)).toContain("已批准");
    expect(JSON.stringify(aliceApprove.card?.data)).not.toContain("xb_action");

    // 6. 再次点击已处理审批（或网页先处理过）→ 提示已处理、按钮失效、不二次决策
    const secondClick = await inbound.handleCardAction({
      header: { event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_alice" },
        action: { value: { xb_action: allowToken } },
      },
    });
    expect(JSON.stringify(secondClick.card?.data)).toContain("飞书");
    expect(decidedCalls).toHaveLength(1);

    // 7. 底线操作伪造 allow_conversation 令牌（即使人为签发）仍被二次防线拦截
    const forgedConvToken = signer.seal({
      connectionId: connection.id,
      ownerUserId: "user-alice",
      kind: "approval",
      refId: "appr-baseline",
      action: "allow_conversation",
    });
    const baselineReject = await inbound.handleCardAction({
      header: { event_type: "card.action.trigger" },
      event: {
        operator: { open_id: "ou_alice" },
        action: { value: { xb_action: forgedConvToken } },
      },
    });
    expect(baselineReject.toast?.type).toBe("error");
    expect(decidedCalls).toHaveLength(1);

    // 8. 发件箱 InteractiveCardTransport：跨用户拦截 + 已处理审批跳过 + 清点卡片
    const transport = createFeishuTransport({
      store,
      resolveSecret: async () => ({
        appId: connection.appId,
        appSecret: "sec_live",
      }),
      client: {
        sendText: async (input) => {
          sentTexts.push({ openId: input.openId, text: input.text });
          return { messageId: "om_out_t" };
        },
        sendCard: async (input) => {
          sentCards.push({ openId: input.openId, card: input.card });
          return { messageId: "om_out_c" };
        },
        updateCard: async () => {},
      },
      cards: () => inbound.cards,
      appUrl: "https://xb.example",
    });
    expect(isInteractiveCardTransport(transport)).toBe(true);

    // 跨用户地址（ou_bob 发给 user-alice 的消息）必须拒绝
    let crossErr = "";
    try {
      await transport.send({
        id: "out-cross",
        address: "ou_bob",
        text: "secret",
        context: {
          ownerUserId: "user-alice",
          kind: "reply",
          requestId: null,
        },
      });
    } catch (error) {
      crossErr = error instanceof Error ? error.message : String(error);
    }
    expect(crossErr).toContain("不属于这个人");

    // 已处理的审批不重复推送
    const settledRes = await transport.send({
      id: "out-settled",
      address: "ou_alice",
      text: "fallback",
      context: {
        ownerUserId: "user-alice",
        kind: "approval",
        requestId: "appr-normal",
      },
    });
    expect(settledRes.status).toBe("sent");
    expect(settledRes.note).toContain("审批已在别处处理");

    // 开工清点升级为飞书卡片
    const beforeCards = sentCards.length;
    await transport.send({
      id: "out-brief",
      address: "ou_alice",
      text: "今日开工清点\n2 件进行中，1 件待验收",
      context: {
        ownerUserId: "user-alice",
        kind: "briefing",
        requestId: wechatPromptRef("overdue", "t1"),
      },
    });
    expect(sentCards.length).toBe(beforeCards + 1);
    expect(JSON.stringify(sentCards[sentCards.length - 1]?.card)).toContain(
      "今日开工清点",
    );
  });

  test("管理路由与 Webhook 路由不泄露明文密钥，陈旧管理员会话被 FEISHU_ADMIN_PATHS 拦截", async () => {
    const SECRET_VALUE = "sec-never-in-http-response-777";
    const ENCRYPT_KEY = "enc-never-in-http-response-888";
    const VERIFY_TOKEN = "ver-never-in-http-response-999";

    let savedConn: ChatConnection | null = null;
    const storeStub: ChatAppStore = {
      getConnection: async () => savedConn,
      readConnectionSecretRaw: async () => null,
      readConnectionSecret: async () => ({
        appSecret: SECRET_VALUE,
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
      }),
      upsertConnection: async (input) => {
        savedConn = {
          id: "chatconn_r1",
          tenantId: "platform",
          platform: input.platform,
          appId: input.appId,
          appName: input.appName,
          credentialId: input.credentialId,
          receiveMode: input.receiveMode,
          status: input.status ?? "connected",
          lastError: null,
          lastConnectedAt: input.lastConnectedAt ?? new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        return savedConn;
      },
      setConnectionStatus: async (_id, status) => {
        if (!savedConn) return null;
        savedConn = { ...savedConn, status };
        return savedConn;
      },
      deleteConnection: async () => {
        savedConn = null;
      },
      identityForUser: async () => null,
      identityByPlatformUser: async () => null,
      createLinkCode: async () => ({
        code: "XB-1234567890AB",
        tenantId: "user-a",
        connectionId: "chatconn_r1",
        userId: "user-a",
        expiresAt: new Date(Date.now() + 600_000),
        consumedAt: null,
        createdAt: new Date(),
      }),
      redeemLinkCode: async () => ({ ok: false, reason: "invalid_or_expired" }),
      revokeLinkCode: async () => false,
      unbindUser: async () => true,
      setLastAgent: async () => {},
      claimMessage: async () => true,
      releaseMessage: async () => {},
    };

    const asAdmin: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", { id: "admin-1", email: "admin@test", role: "admin" });
      await next();
    };
    const asMember: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", { id: "user-a", email: "a@test", role: "user" });
      await next();
    };

    const routes = createFeishuRoutes({
      enabled: true,
      store: storeStub,
      credentials: {
        create: async (input) => {
          if ("seal" in input && input.seal) {
            const sealed = await input.seal({
              tenantId: "team",
              id: "00000000-0000-4000-8000-000000000002",
              kind: input.kind,
            });
            expect(sealed).not.toContain(SECRET_VALUE);
          }
          return {
            id: "00000000-0000-4000-8000-000000000002",
            revokedAt: null,
          };
        },
        rotate: async (input) => {
          if ("seal" in input && input.seal) {
            await input.seal({
              tenantId: "team",
              id: "00000000-0000-4000-8000-000000000002",
              kind: input.kind,
            });
          }
          return {
            id: "00000000-0000-4000-8000-000000000002",
            revokedAt: null,
          };
        },
        revoke: async () => new Date(),
        findLiveByKey: async () => null,
        readSecret: async () => null,
      },
      encryptionKey: Buffer.alloc(32, 7).toString("base64"),
      client: {
        probeApp: async () => ({ appName: "测试飞书应用" }),
        invalidateToken: () => {},
      },
      deliveries: {
        listBindings: async () => [],
        removeBinding: async () => {},
      },
      requireUser: asMember,
      requireAdmin: asAdmin,
    });

    const putRes = await routes.request(
      new Request("http://xb.test/admin", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          appId: "cli_test_app",
          appSecret: SECRET_VALUE,
          receiveMode: "webhook",
          encryptKey: ENCRYPT_KEY,
          verificationToken: VERIFY_TOKEN,
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    expect(putText).toContain("测试飞书应用");
    expect(putText).not.toContain(SECRET_VALUE);
    expect(putText).not.toContain(ENCRYPT_KEY);
    expect(putText).not.toContain(VERIFY_TOKEN);

    // 普通成员访问 /admin* 全部被 403 拒绝（即使上游 requireAdmin 中间件像 app.ts requireAdminUser 那样只挂能力不拦角色）
    const memberRoutes = createFeishuRoutes({
      enabled: true,
      store: storeStub,
      credentials: {
        create: async () => ({
          id: "00000000-0000-4000-8000-000000000002",
          revokedAt: null,
        }),
        rotate: async () => ({
          id: "00000000-0000-4000-8000-000000000002",
          revokedAt: null,
        }),
        revoke: async () => new Date(),
        findLiveByKey: async () => null,
        readSecret: async () => null,
      },
      encryptionKey: Buffer.alloc(32, 7).toString("base64"),
      client: {
        probeApp: async () => ({ appName: "测试飞书应用" }),
        invalidateToken: () => {},
      },
      deliveries: {
        listBindings: async () => [],
        removeBinding: async () => {},
      },
      requireUser: asMember,
      requireAdmin: asMember,
    });
    expect(
      (await memberRoutes.request(new Request("http://xb.test/admin"))).status,
    ).toBe(403);
    expect(
      (
        await memberRoutes.request(
          new Request("http://xb.test/admin", { method: "DELETE" }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await memberRoutes.request(
          new Request("http://xb.test/admin/disable", { method: "POST" }),
        )
      ).status,
    ).toBe(403);

    // FEISHU_ADMIN_PATHS 拦截无能力陈旧管理员会话
    const gated = createStaleAdminGate(asAdmin, FEISHU_ADMIN_PATHS);
    const fakeReq = new Request("http://xb.test/api/delivery/feishu/admin", {
      method: "PUT",
    });
    const staleApp = new (await import("hono")).Hono<{
      Variables: AppVariables;
    }>();
    staleApp.use("/api/delivery/feishu/*", gated);
    staleApp.put("/api/delivery/feishu/admin", (c) => c.json({ ok: true }));
    const staleRes = await staleApp.request(fakeReq);
    expect(staleRes.status).toBe(403);

    // Webhook 验签 url_verification 放行，未签名拒绝；ws 模式下 Webhook 返回 404
    const webhook = createFeishuWebhookRoutes({
      enabled: true,
      store: storeStub,
      resolveSecret: async () => ({
        appSecret: SECRET_VALUE,
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
      }),
      onMessage: async () => {},
      onCardAction: async () => ({}),
    });
    const unsigned = await webhook.request(
      new Request("http://xb.test/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "c1" }),
      }),
    );
    expect(unsigned.status).toBe(401);

    const nowSec = String(Math.floor(Date.now() / 1000));
    const encRaw = JSON.stringify({
      encrypt: encryptFeishuBody(
        {
          type: "url_verification",
          challenge: "challenge-ok",
          token: VERIFY_TOKEN,
        },
        ENCRYPT_KEY,
      ),
    });
    const sig = computeFeishuWebhookSignature({
      timestamp: nowSec,
      nonce: "n1",
      encryptKey: ENCRYPT_KEY,
      rawBody: encRaw,
    });
    const verified = await webhook.request(
      new Request("http://xb.test/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": nowSec,
          "x-lark-request-nonce": "n1",
          "x-lark-signature": sig,
        },
        body: encRaw,
      }),
    );
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({ challenge: "challenge-ok" });

    // 长连接模式下 Webhook 路由不接收流量
    const wsOnlyWebhook = createFeishuWebhookRoutes({
      enabled: true,
      store: {
        getConnection: async () => ({
          id: "conn-ws",
          tenantId: "platform",
          platform: "feishu",
          appId: "cli_ws",
          appName: "长连接应用",
          credentialId: null,
          receiveMode: "ws",
          status: "connected",
          lastError: null,
          lastConnectedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      resolveSecret: async () => ({
        appSecret: SECRET_VALUE,
        encryptKey: ENCRYPT_KEY,
        verificationToken: VERIFY_TOKEN,
      }),
      onMessage: async () => {},
      onCardAction: async () => ({}),
    });
    const wsBlocked = await wsOnlyWebhook.request(
      new Request("http://xb.test/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lark-request-timestamp": nowSec,
          "x-lark-request-nonce": "n1",
          "x-lark-signature": sig,
        },
        body: encRaw,
      }),
    );
    expect(wsBlocked.status).toBe(404);
  });

  test("逾期卡片：再催被拒时保留卡片可重试，取消任务时同步调用 stopRound 停下正在跑的一轮", async () => {
    const connection: ChatConnection = {
      id: "chatconn_overdue",
      tenantId: "platform",
      platform: "feishu",
      appId: "cli_overdue",
      appName: "测试飞书",
      credentialId: null,
      receiveMode: "ws",
      status: "connected",
      lastError: null,
      lastConnectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const aliceIdentity: ChatIdentity = {
      id: "chatid_overdue_alice",
      tenantId: "user-alice",
      connectionId: connection.id,
      userId: "user-alice",
      platform: "feishu",
      platformUserId: "ou_alice",
      displayName: "Alice",
      lastAgentId: "bot-code",
      recentMessageIds: [],
      boundAt: new Date(),
      updatedAt: new Date(),
    };
    const stoppedRounds: {
      tenantId: string;
      threadId: string;
      agentId: string | null;
      runId: string | null;
      runRef: string | null | undefined;
    }[] = [];
    const signer = createCardActionSigner("feishu-overdue-test-key");
    const taskRow = {
      id: "task-late-1",
      title: "整理季度财报",
      dueAt: new Date("2026-12-11T09:00:00Z"),
      agentId: "bot-code",
      status: "running",
      tracked: true,
    };
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [taskRow],
          }),
        }),
      }),
    };

    const inbound = createFeishuInbound({
      store: {
        getConnection: async () => connection,
        identityByPlatformUser: async (_cid, openId) =>
          openId === "ou_alice" ? aliceIdentity : null,
        redeemLinkCode: async () => ({
          ok: false,
          reason: "invalid_or_expired",
        }),
        revokeLinkCode: async () => false,
        setLastAgent: async () => {},
        claimMessage: async () => true,
        releaseMessage: async () => {},
      },
      resolveSecret: async () => ({ appId: "cli_overdue", appSecret: "sec" }),
      client: {
        sendText: async () => ({ messageId: "m1" }),
        sendCard: async () => ({ messageId: "m2" }),
        updateCard: async () => {},
        getUserDisplayName: async () => "Alice",
        replyText: async () => ({ messageId: "m3" }),
        botOpenId: async () => "ou_bot",
      },
      signer,
      deliveries: {
        bind: async () => ({
          id: "bind_o",
          tenantId: "user-alice",
          ownerUserId: "user-alice",
          channelId: "ch_1",
          agentId: "bot-code",
          threadId: "th_1",
          transport: "feishu",
          realm: connection.id,
          identity: "ou_alice#bot-code",
          address: "ou_alice",
          mentionId: null,
          enabled: true,
          optedOutAt: null,
          createdAt: new Date(),
        }),
      },
      router: {
        converse: async () => ({ kind: "unbound" }),
      },
      channels: {
        direct: async () => ({ id: "ch_1" }) as never,
        list: async () => ({ channels: [], nextCursor: null }),
        forImThread: async () => ({ id: "ch_group" }) as never,
        imThreadAgent: async () => null,
      },
      bots: {
        get: async () =>
          ({
            id: "bot-code",
            name: "代码熊",
            title: "工程师",
            ownerUserId: "user-alice",
          }) as never,
        list: async () => [],
      },
      actorFor: async (id) => ({ id, email: `${id}@test`, role: "user" }),
      scopeFor: async () => null,
      approvals: {
        store: {
          get: async () => {
            throw new Error("unused");
          },
        },
        decide: async () => {},
      },
      database: fakeDb as never,
      delivery: {
        review: async () => ({ ok: true }) as never,
        returnTask: async () => ({ ok: false, why: "not_returnable" }) as never,
        claimReturn: async () => ({ ok: false, why: "not_returnable" }),
        releaseReturn: async () => {},
        decideExtension: async () => ({ ok: false, why: "no_request" }),
        editTask: async () => ({ ok: false, why: "not_followed" }),
        cancelTask: async () => ({
          threadRef: "th_active_9",
          agentId: "bot-code",
          runId: "run_active_9",
          runRef: "run_first_9",
        }),
      },
      turns: {
        sendAsUser: async () => ({ ok: true }) as never,
        say: async () => {},
        stopRound: async (tenantId, target) => {
          stoppedRounds.push({
            tenantId,
            threadId: target.threadId,
            agentId: target.agentId,
            runId: target.runId,
            runRef: target.runRef,
          });
        },
      },
      rounds: {
        nudgeNow: async () => ({ ok: false, why: "just_nudged" }),
      },
    });

    const nudgeToken = signer.seal({
      connectionId: connection.id,
      ownerUserId: "user-alice",
      kind: "overdue",
      refId: taskRow.id,
      action: "nudge",
    });
    const nudgeResp = await inbound.handleCardAction({
      operator: { open_id: "ou_alice" },
      action: { value: { xb_action: nudgeToken } },
    });
    // 刚催过属于可重试拒绝：不得替换掉卡片，只返回提示 toast
    expect(nudgeResp.card).toBeUndefined();
    expect(nudgeResp.toast?.content).toContain("刚催过");

    const cancelToken = signer.seal({
      connectionId: connection.id,
      ownerUserId: "user-alice",
      kind: "overdue",
      refId: taskRow.id,
      action: "cancel",
    });
    const cancelResp = await inbound.handleCardAction({
      operator: { open_id: "ou_alice" },
      action: { value: { xb_action: cancelToken } },
    });
    expect(stoppedRounds).toEqual([
      {
        tenantId: "user-alice",
        threadId: "th_active_9",
        agentId: "bot-code",
        runId: "run_active_9",
        runRef: "run_first_9",
      },
    ]);
    expect(cancelResp.card).toBeDefined();
    expect(cancelResp.toast?.content).toContain("已取消任务");
  });
});
