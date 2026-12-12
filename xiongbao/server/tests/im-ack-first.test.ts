import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import type { AgentProfile } from "../src/agents/profile-types";
import { type ApprovalRecord, approvalAction } from "../src/approvals/types";
import { shortName } from "../src/brand";
import type { ChatConnection } from "../src/db/schema/chat-apps";
import { createCardActionSigner } from "../src/delivery/cards";
import { createChatAppEngine } from "../src/delivery/chat-app/engine";
import { createDingTalkInbound } from "../src/delivery/dingtalk/inbound";
import { createFeishuInbound } from "../src/delivery/feishu/inbound";
import {
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_FRAME_DATA,
} from "../src/delivery/feishu/proto";
import { createFeishuWebhookRoutes } from "../src/delivery/feishu/routes";
import {
  createFeishuWsRunner,
  type FeishuWsSocket,
} from "../src/delivery/feishu/ws";
import {
  backgroundMessageHandler,
  createFeishuWsEventHandler,
  createInboundTasks,
  createWeComXmlEventHandler,
  INBOUND_FAILED_TEXT,
  InboundTasksClosedError,
} from "../src/delivery/inbound-tasks";
import {
  computeWeComSignature,
  encryptWeComMessage,
} from "../src/delivery/wecom/crypto";
import { createWeComInbound } from "../src/delivery/wecom/inbound";
import { createWeComWebhookRoutes } from "../src/delivery/wecom/routes";

/**
 * 原生 IM 通道「先回 ACK、后台跑对话」：飞书 WS / 飞书 Webhook / 企业微信 Webhook 的文本消息在验签解密后
 * 立即回平台，对话在后台任务登记表里跑；失败时回告用户、停机时等在跑的轮次（有上限）；企业微信回调校验
 * timestamp 时间窗。
 */

const never = () => new Promise<never>(() => {});
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function within<T>(promise: T | Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超过 ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function connectionOf(
  platform: ChatConnection["platform"],
  receiveMode: ChatConnection["receiveMode"] = "webhook",
): ChatConnection {
  return {
    id: `conn-${platform}`,
    tenantId: "platform",
    platform,
    appId: `app-${platform}`,
    appName: "测试应用",
    credentialId: null,
    receiveMode,
    status: "connected",
    lastError: null,
    lastConnectedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function feishuMessagePayload(messageId = "om_1") {
  return {
    schema: "2.0",
    header: {
      event_type: "im.message.receive_v1",
      event_id: `ev-${messageId}`,
      token: "verify-token",
    },
    event: {
      sender: { sender_id: { open_id: "ou_alice" } },
      message: {
        message_id: messageId,
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "你好" }),
      },
    },
  };
}

function makeFakeSocket() {
  const sent: Uint8Array[] = [];
  let state = 0;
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
      state = 3;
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
  };
}

describe("后台任务登记表：在跑集合、失败回告与 drain", () => {
  test("run 立即返回，任务结束后从集合移除", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    let finish!: () => void;
    tasks.run({
      channel: "feishu",
      work: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    expect(tasks.size()).toBe(1);
    await tick();
    finish();
    await tick();
    expect(tasks.size()).toBe(0);
  });

  test("任务失败：记日志并调用 onFailure；onFailure 自己失败也不外抛", async () => {
    const logs: Record<string, unknown>[] = [];
    const tasks = createInboundTasks({ log: (event) => logs.push(event) });
    const failures: unknown[] = [];
    tasks.run({
      channel: "wecom",
      work: async () => {
        throw new TypeError("boom");
      },
      onFailure: (error) => {
        failures.push(error);
      },
    });
    tasks.run({
      channel: "dingtalk",
      work: async () => {
        throw new Error("boom-2");
      },
      onFailure: async () => {
        throw new Error("notify failed");
      },
    });
    await tick(5);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(TypeError);
    expect(logs.map((event) => [event.type, event.channel])).toEqual([
      ["inbound-task-failed", "wecom"],
      ["inbound-task-failed", "dingtalk"],
      ["inbound-task-notify-failed", "dingtalk"],
    ]);
    expect(tasks.size()).toBe(0);
  });

  test("drain 等在跑任务结束；之后不再接新任务", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    let done = false;
    tasks.run({
      channel: "feishu",
      work: async () => {
        await tick(40);
        done = true;
      },
    });
    const result = await within(tasks.drain(1_000), 900);
    expect(done).toBe(true);
    expect(result).toEqual({ drained: true, pending: 0 });
    let ran = false;
    expect(() =>
      tasks.run({
        channel: "feishu",
        work: async () => {
          ran = true;
        },
      }),
    ).toThrow(InboundTasksClosedError);
    await tick();
    expect(ran).toBe(false);
  });

  test("drain 超时不挂起：中止在跑任务的 signal，短暂收尾后返回", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    let signalSeen: AbortSignal | undefined;
    tasks.run({
      channel: "feishu",
      work: (signal) => {
        signalSeen = signal;
        return never();
      },
    });
    const started = Date.now();
    const result = await within(tasks.drain(50, { settleMs: 20 }), 1_000);
    expect(Date.now() - started).toBeLessThan(500);
    expect(result).toEqual({ drained: false, pending: 1 });
    expect(signalSeen?.aborted).toBe(true);
  });

  test("中止后任务能在收尾期内结束的，算作已收尾", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    tasks.run({
      channel: "dingtalk",
      work: (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve());
        }),
    });
    const result = await within(tasks.drain(20, { settleMs: 500 }), 1_000);
    expect(result).toEqual({ drained: false, pending: 0 });
  });

  test("drain 先停接入口（长连接）再等在跑任务；入口卡住也不超出上限", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const order: string[] = [];
    tasks.addIntake(async () => {
      order.push("intake-stopped");
    });
    tasks.addIntake(() => never());
    tasks.run({
      channel: "feishu",
      work: async () => {
        await tick(30);
        order.push("task-done");
      },
    });
    const started = Date.now();
    const result = await within(tasks.drain(200, { settleMs: 20 }), 1_000);
    expect(Date.now() - started).toBeLessThan(600);
    expect(order).toEqual(["intake-stopped", "task-done"]);
    expect(result).toEqual({ drained: true, pending: 0 });
  });

  test("空集合 drain 立即返回", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    expect(await within(tasks.drain(10_000), 100)).toEqual({
      drained: true,
      pending: 0,
    });
  });
});

describe("后台消息处理器：立即返回、失败回告、停机后拒收", () => {
  test("处理函数永不 resolve 时处理器立即返回；失败时按原载荷回告", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const notified: unknown[] = [];
    const slow = backgroundMessageHandler<{ id: string }>({
      tasks,
      channel: "dingtalk",
      handle: () => never(),
      notifyFailure: async (payload) => {
        notified.push(payload);
      },
    });
    await within(slow({ id: "a" }), 50);
    expect(tasks.size()).toBe(1);

    const failing = backgroundMessageHandler<{ id: string }>({
      tasks,
      channel: "dingtalk",
      handle: async () => {
        throw new Error("converse failed");
      },
      notifyFailure: async (payload) => {
        notified.push(payload);
      },
    });
    await failing({ id: "b" });
    await tick(5);
    expect(notified).toEqual([{ id: "b" }]);
  });

  test("停机开始后处理器抛错，交由平台稍后重推", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    tasks.close();
    const handler = backgroundMessageHandler<{ id: string }>({
      tasks,
      channel: "feishu",
      handle: async () => {},
      notifyFailure: async () => {},
    });
    await expect(handler({ id: "x" })).rejects.toBeInstanceOf(
      InboundTasksClosedError,
    );
  });
});

describe("飞书：文本消息先回 ACK，卡片回调仍同步", () => {
  test("WS：消息处理永不结束也立即回 200 ACK；卡片 responseData 随 ACK 返回", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const cardCalls: unknown[] = [];
    const onEvent = createFeishuWsEventHandler({
      tasks,
      inbound: {
        handleMessageEvent: () => never(),
        handleCardAction: async (payload) => {
          cardCalls.push(payload);
          return { toast: { type: "success", content: "已处理" } };
        },
        notifyMessageFailure: async () => {},
      },
    });
    const sockets: ReturnType<typeof makeFakeSocket>[] = [];
    const runner = createFeishuWsRunner({
      client: {
        getWsEndpoint: async () => ({
          url: "wss://msg-frontier.feishu.cn/ws/v2?service_id=7",
          clientConfig: {
            reconnectCount: -1,
            reconnectIntervalSec: 1,
            reconnectNonceSec: 0,
            pingIntervalSec: 60,
          },
        }),
      },
      resolveCredentials: async () => ({ appId: "cli_1", appSecret: "s" }),
      createSocket: () => {
        const fake = makeFakeSocket();
        sockets.push(fake);
        return fake.socket;
      },
      onEvent,
      log: () => {},
    });
    runner.start();
    await tick(10);
    const ws = sockets[0]!;
    ws.open();

    ws.receive(
      encodeFeishuFrame({
        seqId: 1n,
        logId: 1n,
        service: 7,
        method: FEISHU_FRAME_DATA,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "frame-msg-1" },
        ],
        payload: new TextEncoder().encode(
          JSON.stringify(feishuMessagePayload()),
        ),
      }),
    );
    await tick(10);
    const ackFrames = ws.sent
      .map((bytes) => decodeFeishuFrame(bytes))
      .filter((frame) => frame.method === FEISHU_FRAME_DATA);
    expect(ackFrames).toHaveLength(1);
    const ack = JSON.parse(new TextDecoder().decode(ackFrames[0]!.payload)) as {
      code: number;
    };
    expect(ack.code).toBe(200);
    expect(tasks.size()).toBe(1);

    const card = await within(
      onEvent({
        eventType: "card",
        messageId: undefined,
        payload: {
          header: { event_type: "card.action.trigger" },
          event: {},
        },
      }),
      200,
    );
    expect(cardCalls).toHaveLength(1);
    expect(card).toEqual({
      code: 200,
      responseData: { toast: { type: "success", content: "已处理" } },
    });
    await runner.stop();
  });

  test("Webhook：消息处理永不结束也立即回 200", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const routes = createFeishuWebhookRoutes({
      enabled: true,
      store: { getConnection: async () => connectionOf("feishu") },
      resolveSecret: async () => ({
        appSecret: "s",
        encryptKey: "",
        verificationToken: "verify-token",
      }),
      onMessage: backgroundMessageHandler({
        tasks,
        channel: "feishu",
        handle: () => never(),
        notifyFailure: async () => {},
      }),
      onCardAction: async () => ({}),
    });
    const res = await within(
      routes.request(
        new Request("http://xb.test/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(feishuMessagePayload()),
        }),
      ),
      200,
    );
    expect(res.status).toBe(200);
    expect(tasks.size()).toBe(1);
  });

  test("入站 notifyMessageFailure 给发消息的人回一句中文", async () => {
    const sent: { openId: string; text: string }[] = [];
    const inbound = createFeishuInbound({
      store: {
        getConnection: async () => connectionOf("feishu", "ws"),
      },
      resolveSecret: async () => ({ appId: "cli_1", appSecret: "s" }),
      client: {
        sendText: async (input: { openId: string; text: string }) => {
          sent.push({ openId: input.openId, text: input.text });
          return { messageId: "m" };
        },
      },
    } as never);
    await inbound.notifyMessageFailure(feishuMessagePayload());
    expect(sent).toEqual([{ openId: "ou_alice", text: INBOUND_FAILED_TEXT }]);
    // 解析不出发送人时什么都不发
    await inbound.notifyMessageFailure({ header: {}, event: {} });
    expect(sent).toHaveLength(1);
  });
});

describe("企业微信 Webhook：文本消息先回 success，卡片事件仍同步", () => {
  const corpId = "ww_ack_first";
  const cbToken = "cb_ack_first";
  const aesKey = randomBytes(32).toString("base64").replace(/=+$/, "");
  const secret = {
    corpId,
    agentId: 1000002,
    corpSecret: "sec",
    token: cbToken,
    encodingAesKey: aesKey,
  };
  const NOW_SEC = 1_797_000_010;

  function signedPost(innerXml: string, timestamp = String(NOW_SEC)) {
    const encrypt = encryptWeComMessage({
      encodingAesKey: aesKey,
      corpId,
      message: innerXml,
    });
    const nonce = "nc";
    const sig = computeWeComSignature({
      token: cbToken,
      timestamp,
      nonce,
      encrypt,
    });
    return new Request(
      `http://xb.test/?msg_signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`,
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt></xml>`,
      },
    );
  }

  function signedGet(timestamp: string) {
    const echostr = encryptWeComMessage({
      encodingAesKey: aesKey,
      corpId,
      message: "echo-ok",
    });
    const sig = computeWeComSignature({
      token: cbToken,
      timestamp,
      nonce: "nc",
      encrypt: echostr,
    });
    return new Request(
      `http://xb.test/?msg_signature=${sig}&timestamp=${timestamp}&nonce=nc&echostr=${encodeURIComponent(echostr)}`,
    );
  }

  const textXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[wc_alice]]></FromUserName><CreateTime>${NOW_SEC}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content><MsgId>20001</MsgId></xml>`;
  const cardXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[wc_alice]]></FromUserName><CreateTime>${NOW_SEC}</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[xbca2.token]]></EventKey><ResponseCode><![CDATA[rc]]></ResponseCode></xml>`;

  test("文本消息：处理永不结束也立即回 success；卡片事件等处理完才回", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const order: string[] = [];
    const app = new Hono();
    app.route(
      "/",
      createWeComWebhookRoutes({
        enabled: true,
        store: { getConnection: async () => connectionOf("wecom") },
        resolveSecret: async () => secret,
        now: () => NOW_SEC * 1000,
        onXmlEvent: createWeComXmlEventHandler({
          tasks,
          inbound: {
            handleXmlEvent: async (fields) => {
              if (fields.MsgType === "event") {
                await tick(20);
                order.push("card-done");
                return {
                  kind: "card_action",
                  outcome: { toast: { type: "success", content: "" } },
                };
              }
              return never();
            },
            notifyMessageFailure: async () => {},
          },
        }),
      }),
    );
    const res = await within(app.request(signedPost(textXml)), 200);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("success");
    expect(tasks.size()).toBe(1);

    const cardRes = await app.request(signedPost(cardXml));
    order.push("responded");
    expect(cardRes.status).toBe(200);
    expect(order).toEqual(["card-done", "responded"]);
    expect(tasks.size()).toBe(1);
  });

  test("文本消息后台失败：回告发消息的人", async () => {
    const tasks = createInboundTasks({ log: () => {} });
    const notified: Record<string, string>[] = [];
    const onXmlEvent = createWeComXmlEventHandler({
      tasks,
      inbound: {
        handleXmlEvent: async () => {
          throw new Error("converse failed");
        },
        notifyMessageFailure: async (fields) => {
          notified.push(fields);
        },
      },
    });
    await onXmlEvent({ MsgType: "text", FromUserName: "wc_alice", MsgId: "1" });
    await tick(5);
    expect(notified).toEqual([
      { MsgType: "text", FromUserName: "wc_alice", MsgId: "1" },
    ]);
  });

  test("timestamp 超出 ±300 秒被拒（GET/POST），窗口内通过", async () => {
    const seen: Record<string, string>[] = [];
    const routes = createWeComWebhookRoutes({
      enabled: true,
      store: { getConnection: async () => connectionOf("wecom") },
      resolveSecret: async () => secret,
      now: () => NOW_SEC * 1000,
      onXmlEvent: async (fields) => {
        seen.push(fields);
      },
    });
    const stale = String(NOW_SEC - 301);
    const future = String(NOW_SEC + 301);
    const edge = String(NOW_SEC - 300);

    expect((await routes.request(signedGet(stale))).status).toBe(401);
    expect((await routes.request(signedGet(future))).status).toBe(401);
    expect((await routes.request(signedGet("abc"))).status).toBe(401);
    const okGet = await routes.request(signedGet(edge));
    expect(okGet.status).toBe(200);
    expect(await okGet.text()).toBe("echo-ok");

    expect((await routes.request(signedPost(textXml, stale))).status).toBe(401);
    expect(seen).toHaveLength(0);
    const okPost = await routes.request(signedPost(textXml, edge));
    expect(okPost.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("入站 notifyMessageFailure 给发消息的人回一句中文；卡片事件不回", async () => {
    const sent: { userId: string; text: string }[] = [];
    const inbound = createWeComInbound({
      store: { getConnection: async () => connectionOf("wecom") },
      resolveSecret: async () => secret,
      client: {
        sendText: async (input: { userId: string; text: string }) => {
          sent.push({ userId: input.userId, text: input.text });
          return { messageId: "m" };
        },
      },
    } as never);
    await inbound.notifyMessageFailure({
      MsgType: "text",
      FromUserName: "wc_alice",
      MsgId: "1",
      Content: "你好",
    });
    await inbound.notifyMessageFailure({
      MsgType: "event",
      Event: "template_card_event",
      FromUserName: "wc_alice",
      EventKey: "k",
    });
    expect(sent).toEqual([{ userId: "wc_alice", text: INBOUND_FAILED_TEXT }]);
  });
});

describe("钉钉：失败回告复用同一机制", () => {
  test("入站 notifyMessageFailure 给发消息的人回一句中文", async () => {
    const sent: { userId: string; text: string }[] = [];
    const inbound = createDingTalkInbound({
      store: { getConnection: async () => connectionOf("dingtalk", "ws") },
      resolveSecret: async () => ({ appId: "ding_1", appSecret: "s" }),
      client: {
        sendText: async (input: { userId: string; text: string }) => {
          sent.push({ userId: input.userId, text: input.text });
          return { messageId: "m" };
        },
      },
    } as never);
    await inbound.notifyMessageFailure({
      msgId: "msg-1",
      senderStaffId: "staff_alice",
      conversationType: "1",
      msgtype: "text",
      text: { content: "你好" },
    });
    expect(sent).toEqual([
      { userId: "staff_alice", text: INBOUND_FAILED_TEXT },
    ]);
  });

  test("连接已停用时不回告", async () => {
    const sent: unknown[] = [];
    const engine = createChatAppEngine({
      platform: "dingtalk",
      store: {
        getConnection: async () => ({
          ...connectionOf("dingtalk", "ws"),
          status: "disabled",
        }),
      },
      resolveSecret: async () => ({ appId: "a", appSecret: "s" }),
      sendText: async (...args: unknown[]) => {
        sent.push(args);
      },
    } as never);
    await engine.notifyMessageFailure({
      messageId: "m",
      platformUserId: "u",
      isPrivateChat: true,
      isText: true,
      text: "hi",
    });
    expect(sent).toHaveLength(0);
  });
});

describe("对话跑完后回发失败：不叫人重发，也不释放 claim", () => {
  /** 回发阶段失败时回的那句话：不诱导用户再发一次。 */
  const incompleteText = () =>
    `回复没能完整发到这里，请到${shortName()}里打开这个会话查看结果。`;

  const bot = {
    id: "bot_mail",
    name: "邮件熊",
    title: "助理",
    ownerUserId: "alice",
  } as AgentProfile;

  function pendingApproval(id: string): ApprovalRecord {
    return {
      id,
      ownerUserId: "alice",
      status: "pending",
      decision: null,
      result: null,
      decidedAt: null,
      decidedVia: null,
      consumedAt: null,
      completedAt: null,
      createdAt: new Date(),
      action: {
        ...approvalAction({
          actorId: "alice",
          botId: bot.id,
          toolRef: "mail/send",
          effect: "write",
          scope: "mail",
          args: { to: "bob@example.com" },
          continuation: {
            runId: "run-1",
            threadId: "thread-1",
            toolCallId: "tc-1",
            toolName: "mail/send",
            args: { to: "bob@example.com" },
            messages: [],
            state: {},
            context: [],
            forwardedProps: {},
          },
        }),
        policy: { behaviour: "ask", source: "team_rule", reason: "需要审批" },
      },
    };
  }

  const repliedWithApproval = async () => ({
    kind: "replied" as const,
    binding: {} as never,
    inboxId: "inb_1",
    replyText: "好的，我去申请权限",
    extras: { approvals: ["ap1"], questions: [] },
  });

  type Scenario = {
    converse: () => Promise<unknown>;
    /** 返回 true 表示这次发送要抛错（模拟平台 API 报错）。 */
    failText?: (text: string) => boolean;
    failCard?: boolean;
  };

  type Outcome = {
    /** 尝试发出的文字（不论成功与否），按顺序。 */
    texts: string[];
    cards: number;
    released: string[];
    logs: Record<string, unknown>[];
  };

  /** 各平台共用的依赖（store / 路由 / 员工 / 审批），发送函数由各平台自己接。 */
  function sharedDeps(
    platform: ChatConnection["platform"],
    platformUserId: string,
    scenario: Scenario,
    released: string[],
    logs: Record<string, unknown>[],
  ) {
    return {
      log: (event: Record<string, unknown>) => logs.push(event),
      store: {
        getConnection: async () => connectionOf(platform, "ws"),
        identityByPlatformUser: async () => ({
          id: "ident-1",
          connectionId: `conn-${platform}`,
          platform,
          platformUserId,
          userId: "alice",
          tenantId: "alice",
          displayName: null,
          lastAgentId: bot.id,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        claimMessage: async () => true,
        releaseMessage: async (_identityId: string, messageId: string) => {
          released.push(messageId);
        },
        setLastAgent: async () => {},
        redeemLinkCode: async () => ({ ok: false, reason: "invalid" }),
      },
      signer: createCardActionSigner("im-ack-first-key"),
      deliveries: { bind: async () => ({}) as never },
      router: { converse: scenario.converse },
      channels: {
        direct: async () => ({ id: "ch_direct" }) as never,
        list: async () => ({ channels: [], nextCursor: null }),
      },
      bots: {
        get: async (_actor: unknown, id: string) =>
          id === bot.id ? bot : null,
        list: async () => [bot],
      },
      actorFor: async (userId: string) => ({ id: userId, role: "user" }),
      scopeFor: async (
        ownerUserId: string,
        channelId: string,
        agentId: string,
      ) => ({ ownerUserId, channelId, agentId, threadId: "thread-1" }),
      approvals: {
        store: {
          get: async (_owner: string, id: string) => pendingApproval(id),
        },
        decide: async () => {},
      },
    };
  }

  /** 钉钉 / 企业微信共用 `createChatAppEngine`，按平台各跑一遍；消息走真实的后台任务登记表。 */
  async function runEngine(
    platform: "dingtalk" | "wecom",
    scenario: Scenario,
  ): Promise<Outcome> {
    const out: Outcome = { texts: [], cards: 0, released: [], logs: [] };
    const engine = createChatAppEngine({
      platform,
      ...sharedDeps(platform, "u_alice", scenario, out.released, out.logs),
      resolveSecret: async () => ({ token: "t" }),
      sendText: async (_creds: unknown, _to: string, text: string) => {
        out.texts.push(text);
        if (scenario.failText?.(text)) throw new Error("text api 500");
      },
      sendCard: async () => {
        out.cards += 1;
        if (scenario.failCard) throw new Error("card api 500");
      },
      getUserDisplayName: async () => null,
    } as never);
    const tasks = createInboundTasks({ log: (event) => out.logs.push(event) });
    const handler = backgroundMessageHandler({
      tasks,
      channel: platform,
      handle: (parsed: Parameters<typeof engine.handleMessage>[0], signal) =>
        engine.handleMessage(parsed, signal),
      notifyFailure: (parsed) => engine.notifyMessageFailure(parsed),
    });
    await handler({
      messageId: "msg-1",
      platformUserId: "u_alice",
      isPrivateChat: true,
      isText: true,
      text: "帮我发邮件",
    });
    expect((await tasks.drain(1_000)).drained).toBe(true);
    return out;
  }

  async function runFeishu(scenario: Scenario): Promise<Outcome> {
    const out: Outcome = { texts: [], cards: 0, released: [], logs: [] };
    const inbound = createFeishuInbound({
      ...sharedDeps("feishu", "ou_alice", scenario, out.released, out.logs),
      resolveSecret: async () => ({ appId: "cli_1", appSecret: "s" }),
      client: {
        sendText: async (input: { text: string }) => {
          out.texts.push(input.text);
          if (scenario.failText?.(input.text)) throw new Error("text api 500");
          return { messageId: "m" };
        },
        sendCard: async () => {
          out.cards += 1;
          if (scenario.failCard) throw new Error("card api 500");
          return { messageId: "c" };
        },
        updateCard: async () => {},
        getUserDisplayName: async () => null,
      },
    } as never);
    const tasks = createInboundTasks({ log: (event) => out.logs.push(event) });
    const handler = backgroundMessageHandler<Record<string, unknown>>({
      tasks,
      channel: "feishu",
      handle: (payload, signal) => inbound.handleMessageEvent(payload, signal),
      notifyFailure: (payload) => inbound.notifyMessageFailure(payload),
    });
    await handler(feishuMessagePayload("om_1"));
    expect((await tasks.drain(1_000)).drained).toBe(true);
    return out;
  }

  const platforms: {
    name: string;
    messageId: string;
    run: (scenario: Scenario) => Promise<Outcome>;
  }[] = [
    {
      name: "钉钉",
      messageId: "msg-1",
      run: (scenario) => runEngine("dingtalk", scenario),
    },
    {
      name: "企业微信",
      messageId: "msg-1",
      run: (scenario) => runEngine("wecom", scenario),
    },
    { name: "飞书", messageId: "om_1", run: runFeishu },
  ];

  for (const platform of platforms) {
    test(`${platform.name}：回复已发出、审批卡片发送失败 → 不回「请再发一次」、claim 不释放、改回一句查看结果`, async () => {
      const out = await platform.run({
        converse: repliedWithApproval,
        failCard: true,
      });
      expect(out.cards).toBe(1);
      expect(out.texts).toEqual([
        "【邮件熊】好的，我去申请权限",
        incompleteText(),
      ]);
      expect(out.texts).not.toContain(INBOUND_FAILED_TEXT);
      expect(out.released).toEqual([]);
      expect(out.logs.map((event) => event.type)).toEqual([
        "inbound-reply-delivery-failed",
      ]);
    });

    test(`${platform.name}：回复本身发送失败、连补的那句也发不出 → 只记日志，不释放 claim、不回「请再发一次」`, async () => {
      const out = await platform.run({
        converse: repliedWithApproval,
        failText: () => true,
      });
      expect(out.texts).toEqual([
        "【邮件熊】好的，我去申请权限",
        incompleteText(),
      ]);
      expect(out.released).toEqual([]);
      expect(out.logs.map((event) => event.type)).toEqual([
        "inbound-reply-delivery-failed",
        "inbound-reply-incomplete-notify-failed",
      ]);
    });

    test(`${platform.name}：对话还没跑完就失败 → 仍回「请再发一次」并释放 claim`, async () => {
      const out = await platform.run({
        converse: async () => {
          throw new Error("converse failed");
        },
      });
      expect(out.cards).toBe(0);
      expect(out.texts).toEqual([INBOUND_FAILED_TEXT]);
      expect(out.released).toEqual([platform.messageId]);
      expect(out.logs.map((event) => event.type)).toEqual([
        "inbound-task-failed",
      ]);
    });
  }
});
