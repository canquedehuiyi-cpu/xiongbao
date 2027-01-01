import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { approvalViaName } from "../../shared/approval-via";
import type { AgentProfile } from "../src/agents/profile-types";
import {
  type ApprovalDecision,
  type ApprovalRecord,
  ApprovalRefusedError,
  type ApprovalVia,
  approvalAction,
} from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import type {
  CredentialSecretReader,
  CredentialStore,
} from "../src/credentials";
import type {
  ChatAppPlatform,
  ChatConnection,
  ChatIdentity,
  ChatLinkCode,
} from "../src/db/schema/chat-apps";
import {
  createCardActionSigner,
  formatCardFallbackText,
  isInteractiveCardTransport,
  personImLabel,
} from "../src/delivery/cards";
import {
  type DingTalkCardActionButton,
  renderDingTalkCardData,
  renderDingTalkMarkdown,
} from "../src/delivery/dingtalk/cards";
import {
  createDingTalkClient,
  explainDingTalkErrorCode,
  parseDingTalkSecretPayload,
  serializeDingTalkSecretPayload,
} from "../src/delivery/dingtalk/client";
import {
  dingtalkEnabled,
  isAllowedDingTalkWsUrl,
} from "../src/delivery/dingtalk/config";
import { createDingTalkInbound } from "../src/delivery/dingtalk/inbound";
import { createDingTalkRoutes } from "../src/delivery/dingtalk/routes";
import { createDingTalkTransport } from "../src/delivery/dingtalk/transport";
import {
  createDingTalkWsRunner,
  DINGTALK_TOPIC_BOT_MESSAGE,
  DINGTALK_TOPIC_CARD_CALLBACK,
  type DingTalkStreamSocket,
} from "../src/delivery/dingtalk/ws";
import type { ChatAppStore } from "../src/delivery/feishu/store";
import { deliveryMessageId } from "../src/delivery/message-id";
import { DeliveryRefusedError } from "../src/delivery/types";
import { renderWeComTemplateCard } from "../src/delivery/wecom/cards";
import {
  createWeComClient,
  explainWeComErrorCode,
  parseWeComSecretPayload,
  serializeWeComSecretPayload,
  wecomConnectionAppId,
} from "../src/delivery/wecom/client";
import { wecomEnabled } from "../src/delivery/wecom/config";
import {
  computeWeComSignature,
  decryptWeComMessage,
  encryptWeComMessage,
  isValidWeComEncodingAesKey,
  parseWeComXml,
  verifyWeComSignature,
} from "../src/delivery/wecom/crypto";
import { createWeComInbound } from "../src/delivery/wecom/inbound";
import {
  createWeComRoutes,
  createWeComWebhookRoutes,
} from "../src/delivery/wecom/routes";
import { createWeComTransport } from "../src/delivery/wecom/transport";
import { CONSENT_DUE_MESSAGE } from "../src/legal/gate";
import {
  createStaleAdminGate,
  DINGTALK_ADMIN_PATHS,
  WECOM_ADMIN_PATHS,
} from "../src/plugins/admin-session-gate";
import { runAsTenant, withCapability } from "../src/tenant/context";

/**
 * 钉钉 Stream 与企业微信自建应用原生 IM 通道全链路单元测试（路线图 T-12）。
 */

const TEST_WECOM_AES_KEY = randomBytes(32)
  .toString("base64")
  .replace(/=+$/, "");

function createMemoryChatStore(): {
  store: ChatAppStore;
  connections: Map<ChatAppPlatform, ChatConnection>;
  identities: Map<string, ChatIdentity>;
  linkCodes: Map<string, ChatLinkCode>;
} {
  const connections = new Map<ChatAppPlatform, ChatConnection>();
  const identities = new Map<string, ChatIdentity>();
  const linkCodes = new Map<string, ChatLinkCode>();
  let seq = 0;

  const store: ChatAppStore = {
    async getConnection(platform) {
      return connections.get(platform) ?? null;
    },
    async readConnectionSecretRaw() {
      return null;
    },
    async readConnectionSecret() {
      return null;
    },
    async upsertConnection(input) {
      const now = new Date();
      const existing = connections.get(input.platform);
      const id =
        existing && existing.appId === input.appId
          ? existing.id
          : `chatconn_${++seq}`;
      const conn: ChatConnection = {
        id,
        tenantId: "platform",
        platform: input.platform,
        appId: input.appId,
        appName: input.appName,
        credentialId: input.credentialId,
        receiveMode: input.receiveMode,
        status: input.status ?? "connected",
        lastError: null,
        lastConnectedAt: input.lastConnectedAt ?? now,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      connections.set(input.platform, conn);
      return conn;
    },
    async setConnectionStatus(connectionId, status, lastError = null) {
      for (const conn of connections.values()) {
        if (conn.id === connectionId) {
          conn.status = status;
          conn.lastError = lastError;
          return conn;
        }
      }
      return null;
    },
    async deleteConnection(connectionId) {
      for (const [platform, conn] of connections.entries()) {
        if (conn.id === connectionId) connections.delete(platform);
      }
    },
    async identityForUser(connectionId, userId) {
      for (const id of identities.values()) {
        if (id.connectionId === connectionId && id.userId === userId) return id;
      }
      return null;
    },
    async identityByPlatformUser(connectionId, platformUserId) {
      for (const id of identities.values()) {
        if (
          id.connectionId === connectionId &&
          id.platformUserId === platformUserId
        ) {
          return id;
        }
      }
      return null;
    },
    async createLinkCode(input) {
      const code = `XB-TEST${++seq}`;
      const row: ChatLinkCode = {
        code,
        tenantId: input.userId,
        connectionId: input.connectionId,
        userId: input.userId,
        expiresAt: new Date(Date.now() + (input.ttlMs ?? 600_000)),
        consumedAt: null,
        createdAt: new Date(),
      };
      linkCodes.set(code, row);
      return row;
    },
    async redeemLinkCode(input) {
      const code = linkCodes.get(input.code.trim().toUpperCase());
      if (
        !code ||
        code.connectionId !== input.connectionId ||
        code.consumedAt ||
        code.expiresAt.getTime() <= Date.now()
      ) {
        return { ok: false, reason: "invalid_or_expired" };
      }
      for (const existing of identities.values()) {
        if (
          existing.connectionId === input.connectionId &&
          existing.platformUserId === input.platformUserId &&
          existing.userId !== code.userId
        ) {
          return { ok: false, reason: "taken" };
        }
      }
      code.consumedAt = new Date();
      const id: ChatIdentity = {
        id: `chatid_${++seq}`,
        tenantId: code.userId,
        connectionId: input.connectionId,
        userId: code.userId,
        platform: input.platform,
        platformUserId: input.platformUserId,
        displayName: input.displayName ?? null,
        lastAgentId: null,
        recentMessageIds: [],
        boundAt: new Date(),
        updatedAt: new Date(),
      };
      identities.set(id.id, id);
      return { ok: true, identity: id };
    },
    async revokeLinkCode(input) {
      const code = linkCodes.get(input.code.trim().toUpperCase());
      if (!code || code.connectionId !== input.connectionId || code.consumedAt)
        return false;
      code.consumedAt = new Date();
      return true;
    },
    async unbindUser(connectionId, userId) {
      for (const [key, id] of identities.entries()) {
        if (id.connectionId === connectionId && id.userId === userId) {
          identities.delete(key);
          return true;
        }
      }
      return false;
    },
    async setLastAgent(identityId, agentId) {
      const id = identities.get(identityId);
      if (id) id.lastAgentId = agentId;
    },
    async claimMessage(identityId, messageId) {
      const id = identities.get(identityId);
      if (!id) return false;
      if (id.recentMessageIds.includes(messageId)) return false;
      id.recentMessageIds = [...id.recentMessageIds, messageId];
      return true;
    },
    async releaseMessage(identityId, messageId) {
      const id = identities.get(identityId);
      if (!id) return;
      id.recentMessageIds = id.recentMessageIds.filter((m) => m !== messageId);
    },
  };
  return { store, connections, identities, linkCodes };
}

function makeApprovalRecord(overrides: {
  id: string;
  ownerUserId: string;
  botId: string;
  status?: ApprovalRecord["status"];
  decidedVia?: ApprovalVia | null;
  behaviour?: "ask" | "hand_off" | "deny" | "allow";
  toolRef?: string;
}): ApprovalRecord {
  return {
    id: overrides.id,
    ownerUserId: overrides.ownerUserId,
    status: overrides.status ?? "pending",
    decision: null,
    result: null,
    decidedAt: null,
    decidedVia: overrides.decidedVia ?? null,
    consumedAt: null,
    completedAt: null,
    createdAt: new Date(),
    action: {
      ...approvalAction({
        actorId: overrides.ownerUserId,
        botId: overrides.botId,
        toolRef: overrides.toolRef ?? "files/write",
        effect: "write",
        scope: "report.md",
        args: { path: "report.md" },
        continuation: {
          runId: "run-1",
          threadId: "thread-1",
          toolCallId: "tc-1",
          toolName: overrides.toolRef ?? "files/write",
          args: { path: "report.md" },
          messages: [],
          state: {},
          context: [],
          forwardedProps: {},
        },
      }),
      policy: {
        behaviour: overrides.behaviour ?? "ask",
        source: "team_rule",
        reason: "need approval",
      },
    },
  };
}

describe("T-12 通道开关、白名单与紧凑 AAD 动作令牌（xbca2）", () => {
  test("DINGTALK_ENABLED / WECOM_ENABLED 默认关闭，且 WSS 白名单防 SSRF", () => {
    expect(dingtalkEnabled(undefined)).toBe(false);
    expect(dingtalkEnabled("")).toBe(false);
    expect(dingtalkEnabled("false")).toBe(false);
    expect(dingtalkEnabled("true")).toBe(true);
    expect(dingtalkEnabled("1")).toBe(true);
    expect(dingtalkEnabled("ON")).toBe(true);

    expect(wecomEnabled(undefined)).toBe(false);
    expect(wecomEnabled("off")).toBe(false);
    expect(wecomEnabled("true")).toBe(true);
    expect(wecomEnabled("1")).toBe(true);

    expect(
      isAllowedDingTalkWsUrl("wss://wss-open-connection.dingtalk.com/connect"),
    ).toBe(true);
    expect(isAllowedDingTalkWsUrl("ws://wss.dingtalk.com/connect")).toBe(false);
    expect(isAllowedDingTalkWsUrl("wss://evil.example.com/dingtalk.com")).toBe(
      false,
    );
    expect(
      isAllowedDingTalkWsUrl("wss://user:pass@wss.dingtalk.com/connect"),
    ).toBe(false);

    expect(approvalViaName("dingtalk")).toBe("钉钉");
    expect(approvalViaName("wecom")).toBe("企业微信");
    expect(personImLabel("dingtalk")).toBe("钉钉");
    expect(personImLabel("wecom")).toBe("企业微信");
    expect(deliveryMessageId("dingtalk", "run-1")).toBe(
      "delivery:dingtalk:run-1",
    );
    expect(deliveryMessageId("wecom", "run-2")).toBe("delivery:wecom:run-2");
  });

  test("紧凑 xbca2 令牌严格 <= 128 字符，绑定 connectionId/ownerUserId 且拒绝篡改与过期", () => {
    let clock = 1_797_000_000_500;
    const signer = createCardActionSigner(
      "t12-card-signing-secret",
      () => clock,
    );
    const uuidRef = "550e8400-e29b-41d4-a716-446655440000";
    const token = signer.seal({
      connectionId: "chatconn_12345678-1234-1234-1234-1234567890ab",
      ownerUserId: "user_alice_tenant_01",
      kind: "approval",
      refId: uuidRef,
      action: "allow_once",
      ttlMs: 60_000,
      compact: true,
    });

    expect(token.startsWith("xbca2.")).toBe(true);
    expect(token.length).toBeLessThanOrEqual(128);
    expect(token).not.toContain(uuidRef);
    expect(token).not.toContain("user_alice_tenant_01");

    const ok = signer.open(token, {
      connectionId: "chatconn_12345678-1234-1234-1234-1234567890ab",
      ownerUserId: "user_alice_tenant_01",
    });
    expect(ok?.kind).toBe("approval");
    expect(ok?.refId).toBe(uuidRef);
    expect(ok?.action).toBe("allow_once");

    // 换人或换连接解封必须失败（GCM AAD 强绑定）
    expect(
      signer.open(token, {
        connectionId: "chatconn_12345678-1234-1234-1234-1234567890ab",
        ownerUserId: "user_bob_tenant_02",
      }),
    ).toBeNull();
    expect(
      signer.open(token, {
        connectionId: "chatconn_other",
        ownerUserId: "user_alice_tenant_01",
      }),
    ).toBeNull();

    // 过期后必须失效
    clock += 65_000;
    expect(
      signer.open(token, {
        connectionId: "chatconn_12345678-1234-1234-1234-1234567890ab",
        ownerUserId: "user_alice_tenant_01",
      }),
    ).toBeNull();
  });
});

describe("企业微信 WXBizMsgCrypt 加解密、验签与 XXE 防护", () => {
  const token = "wecom_cb_token_abc";
  const corpId = "ww1234567890abcdef";

  test("SHA-1 签名、AES-256-CBC（32字节 PKCS#7）加解密与 XML 解析往返一致", () => {
    expect(isValidWeComEncodingAesKey(TEST_WECOM_AES_KEY)).toBe(true);
    expect(isValidWeComEncodingAesKey("too-short")).toBe(false);

    const xml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName><CreateTime>1797000001</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[@代码熊 查一下日志 & 汇报]]></Content><MsgId>10001</MsgId></xml>`;
    const encrypt = encryptWeComMessage({
      encodingAesKey: TEST_WECOM_AES_KEY,
      corpId,
      message: xml,
    });
    const timestamp = "1797000001";
    const nonce = "nonce-99";
    const sig = computeWeComSignature({ token, timestamp, nonce, encrypt });

    expect(
      verifyWeComSignature({
        token,
        timestamp,
        nonce,
        encrypt,
        signature: sig,
      }),
    ).toBe(true);
    expect(
      verifyWeComSignature({
        token,
        timestamp,
        nonce,
        encrypt,
        signature: "0".repeat(40),
      }),
    ).toBe(false);

    const decrypted = decryptWeComMessage({
      encodingAesKey: TEST_WECOM_AES_KEY,
      corpId,
      encrypt,
    });
    expect(decrypted).toBe(xml);

    const fields = parseWeComXml(decrypted);
    expect(fields.FromUserName).toBe("zhangsan");
    expect(fields.MsgType).toBe("text");
    expect(fields.Content).toBe("@代码熊 查一下日志 & 汇报");
    expect(fields.MsgId).toBe("10001");

    // 错误 CorpID 必须拒绝
    expect(() =>
      decryptWeComMessage({
        encodingAesKey: TEST_WECOM_AES_KEY,
        corpId: "ww_other_corp",
        encrypt,
      }),
    ).toThrow();

    // XXE / DOCTYPE 声明必须拒绝
    expect(() =>
      parseWeComXml(
        `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><xml><Content>&xxe;</Content></xml>`,
      ),
    ).toThrow();
  });
});

describe("钉钉 Stream 客户端、卡片渲染与 WebSocket 长连接", () => {
  test("卡片渲染不暴露内部 ID，底线审批禁用「这次对话里都允许」，已处理卡片无操作按钮", () => {
    const baselineCard = renderDingTalkCardData({
      kind: "approval",
      botName: "代码熊",
      phrase: "删除生产目录",
      handedOff: false,
      offerConversation: false,
      conversationTitle: "维护对话",
      detailUrl: "https://app.example.com/settings/approvals",
      actions: {
        primaryToken: "xbca1.primary",
        denyToken: "xbca1.deny",
      },
    });
    const actions = JSON.parse(
      baselineCard.cardParamMap.actions ?? "[]",
    ) as DingTalkCardActionButton[];
    expect(actions.map((a) => a.label)).toContain("批准一次");
    expect(actions.map((a) => a.label)).toContain("拒绝");
    expect(actions.map((a) => a.label)).not.toContain("这次对话里都允许");

    const resolved = renderDingTalkCardData({
      kind: "resolved",
      title: "已批准",
      summary: "已由 Alice 在 钉钉 批准一次。",
      tone: "success",
      detailUrl: null,
    });
    expect(JSON.parse(resolved.cardParamMap.actions ?? "[]")).toEqual([]);

    const md = renderDingTalkMarkdown({
      kind: "handin",
      botName: "代码熊",
      taskTitle: "周报汇总",
      summary: "已完成 3 份数据校验",
      detailUrl: "https://app.example.com/tasks?task=t1",
      actions: { acceptToken: "t1", returnToken: "t2" },
    });
    expect(md.title).toBe("交付待验收");
    expect(md.text).toContain("周报汇总");
  });

  test("审批卡片和纯文字写明没列出来的内容有多少、去哪里看全", () => {
    const unshown =
      "请到熊宝的「待审批」里看全再决定，这里没列出：To 25 人、Body 1320 字。";
    for (const handedOff of [false, true]) {
      const card = {
        kind: "approval" as const,
        botName: "代码熊",
        phrase: "在 Mail 里用「send email」",
        handedOff,
        offerConversation: !handedOff,
        conversationTitle: "跟进客户",
        unshown,
        detailUrl: "https://app.example.com/approvals",
        actions: { primaryToken: "xbca1.primary", denyToken: "xbca1.deny" },
      };
      expect(JSON.stringify(renderDingTalkCardData(card))).toContain(unshown);
      expect(renderDingTalkMarkdown(card).text).toContain(unshown);
      expect(JSON.stringify(renderWeComTemplateCard(card))).toContain(unshown);
      // 企业微信的说明文字太长时可能显示不全：底部的链接也写明去哪里看全。
      expect(renderWeComTemplateCard(card).jump_list).toEqual([
        {
          type: 1,
          title: "到「待审批」里看全",
          url: "https://app.example.com/approvals",
        },
      ]);
      expect(formatCardFallbackText(card)).toContain(unshown);
      // 点击这类没有别的内容的动作，不多这一句。
      for (const nothing of [
        renderDingTalkCardData({ ...card, unshown: null }),
        renderWeComTemplateCard({ ...card, unshown: null }),
        formatCardFallbackText({ ...card, unshown: null }),
      ])
        expect(JSON.stringify(nothing)).not.toContain("待审批");
    }
  });

  test("钉钉客户端建连、发送文本/模板卡片/Markdown 降级与凭据序列化", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const client = createDingTalkClient({
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url: u, method: init?.method ?? "GET", body });
        if (u.endsWith("/v1.0/oauth2/accessToken")) {
          return Response.json({ accessToken: "dt_tok_1", expireIn: 7200 });
        }
        if (u.endsWith("/v1.0/gateway/connections/open")) {
          return Response.json({
            endpoint: "wss://wss-open-connection.dingtalk.com/connect",
            ticket: "tk_abc",
          });
        }
        if (u.endsWith("/v1.0/robot/oToMessages/batchSend")) {
          return Response.json({ processQueryKey: "pqk_1" });
        }
        if (u.endsWith("/v1.0/card/instances/createAndDeliver")) {
          return Response.json({ result: true });
        }
        return Response.json({}, { status: 404 });
      },
    });

    const serialized = serializeDingTalkSecretPayload({
      appSecret: "sec_dt_1",
      robotCode: "rob_1",
      cardTemplateId: "tpl_1",
    });
    expect(parseDingTalkSecretPayload(serialized)).toEqual({
      appSecret: "sec_dt_1",
      robotCode: "rob_1",
      cardTemplateId: "tpl_1",
    });

    const ws = await client.openStreamConnection({
      appId: "ding_app",
      appSecret: "sec_dt_1",
    });
    expect(ws.url).toBe(
      "wss://wss-open-connection.dingtalk.com/connect?ticket=tk_abc",
    );

    const textRes = await client.sendText({
      appId: "ding_app",
      appSecret: "sec_dt_1",
      userId: "staff_1",
      text: "你好",
    });
    expect(textRes.messageId).toBe("pqk_1");

    // 有 cardTemplateId 走交互卡片接口，无 cardTemplateId 降级 sampleMarkdown
    const cardRes = await client.sendCard({
      appId: "ding_app",
      appSecret: "sec_dt_1",
      cardTemplateId: "tpl_1",
      userId: "staff_1",
      card: {
        kind: "briefing",
        title: "开工清点",
        body: "待办 2 件",
        boardUrl: null,
      },
    });
    expect(cardRes.messageId.startsWith("xb_dt_")).toBe(true);

    await client.sendCard({
      appId: "ding_app",
      appSecret: "sec_dt_1",
      userId: "staff_1",
      card: {
        kind: "briefing",
        title: "开工清点",
        body: "待办 2 件",
        boardUrl: null,
      },
    });
    expect(
      calls.some((c) =>
        c.url.endsWith("/v1.0/card/instances/createAndDeliver"),
      ),
    ).toBe(true);
    expect(
      calls.filter((c) => c.url.endsWith("/v1.0/robot/oToMessages/batchSend")),
    ).toHaveLength(2);
    expect(explainDingTalkErrorCode("invalidClient")).toContain(
      "Client Secret",
    );
  });

  test("钉钉 Stream Runner 处理 ping / 消息 / 卡片回调，且 reconnectNow 作废旧建连尝试", async () => {
    const sentFrames: Record<string, unknown>[] = [];
    const openedUrls: string[] = [];
    const sockets: {
      listeners: Record<string, ((event: unknown) => void)[]>;
    }[] = [];

    let firstGateResolve: ((val: { url: string }) => void) | undefined;
    let callCount = 0;

    const receivedMessages: Record<string, unknown>[] = [];
    const runner = createDingTalkWsRunner({
      client: {
        openStreamConnection: async () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise((resolve) => {
              firstGateResolve = resolve;
            });
          }
          return {
            url: "wss://wss-open-connection.dingtalk.com/connect?ticket=new",
          };
        },
      },
      resolveConfig: async () => ({
        connectionId: "conn_dt_1",
        appId: "ding_app",
        appSecret: "sec_dt",
      }),
      onMessage: async (payload) => {
        receivedMessages.push(payload);
      },
      onCardAction: async () => ({
        toast: { type: "success", content: "已批准" },
        cardUpdateOptions: { updateCardDataByKey: true },
        cardData: { cardParamMap: { title: "已批准", actions: "[]" } },
      }),
      createWebSocket: (url) => {
        openedUrls.push(url);
        const listeners: Record<string, ((event: unknown) => void)[]> = {};
        sockets.push({ listeners });
        const sock = {
          send(data: string) {
            sentFrames.push(JSON.parse(data) as Record<string, unknown>);
          },
          close() {},
          addEventListener(type: string, listener: (event: unknown) => void) {
            listeners[type] = [...(listeners[type] ?? []), listener];
          },
        } as DingTalkStreamSocket;
        return sock;
      },
      log: () => {},
    });

    runner.start();
    // 等待第一次建连真正进入 openStreamConnection 飞行中，管理员立刻触发 reconnectNow
    await new Promise((r) => setTimeout(r, 10));
    expect(callCount).toBe(1);
    runner.reconnectNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(openedUrls).toEqual([
      "wss://wss-open-connection.dingtalk.com/connect?ticket=new",
    ]);

    // 旧建连此时返回，应被代次计数器直接丢弃
    firstGateResolve?.({
      url: "wss://wss-open-connection.dingtalk.com/connect?ticket=stale",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(openedUrls).toHaveLength(1);

    const emitMsg = (frame: Record<string, unknown>) => {
      for (const fn of sockets[0]?.listeners.message ?? []) {
        fn({ data: JSON.stringify(frame) });
      }
    };

    emitMsg({
      type: "SYSTEM",
      headers: { topic: "ping", messageId: "m_ping" },
      data: '{"opaque":"ok"}',
    });
    emitMsg({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_BOT_MESSAGE, messageId: "m_bot" },
      data: JSON.stringify({
        msgId: "dm_1",
        senderStaffId: "staff_alice",
        conversationType: "1",
        msgtype: "text",
        text: { content: "你好" },
      }),
    });
    emitMsg({
      type: "CALLBACK",
      headers: { topic: DINGTALK_TOPIC_CARD_CALLBACK, messageId: "m_card" },
      data: JSON.stringify({
        userId: "staff_alice",
        content: JSON.stringify({
          cardPrivateData: { params: { xb_action: "tok" } },
        }),
      }),
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(receivedMessages).toHaveLength(1);
    expect(
      sentFrames.some(
        (f) => (f.headers as Record<string, unknown>)?.messageId === "m_ping",
      ),
    ).toBe(true);
    expect(
      sentFrames.some(
        (f) => (f.headers as Record<string, unknown>)?.messageId === "m_bot",
      ),
    ).toBe(true);
    const cardAck = sentFrames.find(
      (f) => (f.headers as Record<string, unknown>)?.messageId === "m_card",
    );
    expect(cardAck?.code).toBe(200);
    expect(String(cardAck?.data)).toContain("cardUpdateOptions");

    await runner.stop();
  });

  test("钉钉 Stream Runner：滞后的 resolveConfig 完成时绝不关闭已被 reconnectNow 建立的新连接", async () => {
    let firstCfgResolve:
      | ((
          val: {
            connectionId: string;
            appId: string;
            appSecret: string;
          } | null,
        ) => void)
      | undefined;
    let resolveCount = 0;
    let newSocketClosed = false;
    const openedUrls: string[] = [];

    const runner = createDingTalkWsRunner({
      client: {
        openStreamConnection: async ({ appId }) => ({
          url: `wss://wss-open-connection.dingtalk.com/connect?app=${appId}`,
        }),
      },
      resolveConfig: async () => {
        resolveCount += 1;
        if (resolveCount === 1) {
          return new Promise((resolve) => {
            firstCfgResolve = resolve;
          });
        }
        return {
          connectionId: "conn_new",
          appId: "app_new",
          appSecret: "sec_new",
        };
      },
      onMessage: async () => {},
      onCardAction: async () => ({ toast: { type: "info", content: "ok" } }),
      createWebSocket: (url) => {
        openedUrls.push(url);
        return {
          send() {},
          close() {
            newSocketClosed = true;
          },
          addEventListener() {},
        } as DingTalkStreamSocket;
      },
      log: () => {},
    });

    runner.start();
    // 第一次 resolveConfig 尚未返回时触发 reconnectNow，新尝试立即建连成功
    runner.reconnectNow();
    await new Promise((r) => setTimeout(r, 20));
    expect(openedUrls).toEqual([
      "wss://wss-open-connection.dingtalk.com/connect?app=app_new",
    ]);
    expect(newSocketClosed).toBe(false);

    // 滞后的第一次 resolveConfig 返回（无论有值或 null），都不得误关新连接
    firstCfgResolve?.({
      connectionId: "conn_old",
      appId: "app_old",
      appSecret: "sec_old",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(newSocketClosed).toBe(false);
    expect(openedUrls).toHaveLength(1);

    await runner.stop();
  });
});

describe("钉钉与企业微信端到端入站闭环、传输层与审批底线守卫", () => {
  test("钉钉：私聊绑定 → @员工派活 → 重复去重 → 卡片一键审批与底线拒绝", async () => {
    const { store } = createMemoryChatStore();
    const conn = await store.upsertConnection({
      platform: "dingtalk",
      appId: "ding_app_1",
      appName: "测试钉钉机器人",
      credentialId: "cred-dt-1",
      receiveMode: "ws",
    });

    const sentTexts: { userId: string; text: string }[] = [];
    const sentCards: { userId: string; kind: string }[] = [];
    const decided: {
      id: string;
      decision: ApprovalDecision;
      via?: ApprovalVia;
    }[] = [];
    const signer = createCardActionSigner("dingtalk-e2e-key");
    let decideRefuses: string | null = null;

    const approvalsMap = new Map<string, ApprovalRecord>();
    const normalApproval = makeApprovalRecord({
      id: "apr_dt_1",
      ownerUserId: "alice",
      botId: "bot_coder",
    });
    approvalsMap.set(normalApproval.id, normalApproval);

    const bot: AgentProfile = {
      id: "bot_coder",
      name: "代码熊",
      title: "工程师",
      ownerUserId: "alice",
    } as AgentProfile;

    const inbound = createDingTalkInbound({
      store,
      resolveSecret: async () => ({
        appId: conn.appId,
        appSecret: "dt_secret",
      }),
      client: {
        sendText: async ({ userId, text }) => {
          sentTexts.push({ userId, text });
          return { messageId: "m1" };
        },
        sendCard: async ({ userId, card }) => {
          sentCards.push({ userId, kind: card.kind });
          return { messageId: "c1" };
        },
        getUserDisplayName: async () => "Alice钉钉",
      },
      signer,
      deliveries: {
        bind: async () => ({}) as never,
      },
      router: {
        converse: async ({ acknowledge, called }) => {
          await acknowledge?.(`收到，做完手上这件就做。回：${called} 停下`);
          return {
            kind: "replied",
            binding: {} as never,
            inboxId: "inb_dt_1",
            replyText: "已查完日志",
            extras: {
              approvals: ["apr_dt_1"],
              questions: [{ id: "q1", text: "要继续修复吗？" }],
            },
          };
        },
      },
      channels: {
        direct: async () => ({ id: "ch_direct" }) as never,
        list: async () => ({ channels: [], nextCursor: null }),
      },
      bots: {
        get: async (_actor, id) => (id === bot.id ? bot : null),
        list: async () => [bot],
      },
      appUrl: "https://xb.example",
      actorFor: async (userId) => ({ id: userId, role: "user" }),
      scopeFor: async (ownerUserId, channelId, agentId) => ({
        ownerUserId,
        channelId,
        agentId,
        threadId: "thread-1",
      }),
      approvals: {
        store: {
          get: async (_owner, id) => {
            const rec = approvalsMap.get(id);
            if (!rec) throw new Error("not found");
            return rec;
          },
        },
        decide: async (_owner, id, decision, via) => {
          if (decideRefuses) throw new ApprovalRefusedError(decideRefuses);
          const rec = approvalsMap.get(id);
          if (rec) {
            rec.status = decision === "deny" ? "denied" : "approved";
            rec.decidedVia = via ?? null;
          }
          decided.push({ id, decision, via });
        },
      },
    });

    // 1. 群聊拒答
    await inbound.handleMessageEvent({
      msgId: "grp_1",
      senderStaffId: "staff_alice",
      conversationType: "2",
      msgtype: "text",
      text: { content: "@代码熊 你好" },
    });
    expect(sentTexts.at(-1)?.text).toContain("只在私聊里工作");

    // 2. 私聊兑现绑定码
    const issued = await store.createLinkCode({
      connectionId: conn.id,
      userId: "alice",
    });
    await inbound.handleMessageEvent({
      msgId: "bind_1",
      senderStaffId: "staff_alice",
      conversationType: "1",
      msgtype: "text",
      text: { content: `绑定 ${issued.code}` },
    });
    expect(sentTexts.at(-1)?.text).toContain("已绑定");

    // 3. @代码熊 派活：回复正文 + extras.questions 合并发出，并发送审批卡
    const first = await inbound.handleMessageEvent({
      msgId: "task_1",
      senderStaffId: "staff_alice",
      conversationType: "1",
      msgtype: "text",
      text: { content: "@代码熊 帮我排查构建" },
    });
    expect(first).toEqual({ handled: true });
    // 员工手上还有一件：先回的那一句在答复前面。
    expect(sentTexts.at(-2)).toEqual({
      userId: "staff_alice",
      text: "【代码熊】收到，做完手上这件就做。回：@代码熊 停下",
    });
    expect(sentTexts.at(-1)?.text).toContain("已查完日志");
    expect(sentTexts.at(-1)?.text).toContain("要继续修复吗？");
    expect(sentCards.at(-1)?.kind).toBe("approval");

    // 4. 重复 msgId 去重
    const dup = await inbound.handleMessageEvent({
      msgId: "task_1",
      senderStaffId: "staff_alice",
      conversationType: "1",
      msgtype: "text",
      text: { content: "@代码熊 帮我排查构建" },
    });
    expect(dup).toEqual({ handled: true, duplicate: true });

    // 5. 卡片按钮点击「批准一次」→ decidedVia === "dingtalk"
    const approvalCard = await inbound.cards.buildApprovalCard(
      conn.id,
      "alice",
      "apr_dt_1",
    );
    // 没列出来的内容有多少、去哪里看全；「打开」去的就是列着它的那一页。
    expect(approvalCard).toMatchObject({
      unshown: "请到熊宝的「待审批」里看全再决定，这里没列出：Path 9 字。",
      detailUrl: "https://xb.example/approvals",
    });

    // 5a. 审批服务不让（还没同意协议等）：中文原因照说，英文的换成兜底；卡片不更新，下一步照样能批
    const refusedAnswer = async (reason: string) => {
      decideRefuses = reason;
      const refused = await inbound.handleCardAction({
        userId: "staff_alice",
        content: JSON.stringify({
          cardPrivateData: {
            params: { xb_action: approvalCard?.actions.primaryToken },
          },
        }),
      });
      decideRefuses = null;
      expect(refused.cardData).toBeUndefined();
      return refused.toast;
    };
    expect(await refusedAnswer(CONSENT_DUE_MESSAGE)).toEqual({
      type: "error",
      content: CONSENT_DUE_MESSAGE,
    });
    expect(await refusedAnswer("Approvals are unavailable.")).toEqual({
      type: "error",
      content: "审批未能完成，请到熊宝网页端查看。",
    });
    expect(decided).toEqual([]);

    const res = await inbound.handleCardAction({
      userId: "staff_alice",
      content: JSON.stringify({
        cardPrivateData: {
          params: { xb_action: approvalCard?.actions.primaryToken },
        },
      }),
    });
    expect(res.toast.type).toBe("success");
    expect(res.cardData?.cardParamMap.title).toBe("已批准");
    expect(decided).toEqual([
      { id: "apr_dt_1", decision: "allow_once", via: "dingtalk" },
    ]);

    // 5b. 无效/过期卡片令牌（无 cardData 更新）必须直接向用户发送文字反馈，避免回调静默丢失
    const textCountBeforeBadCard = sentTexts.length;
    const badRes = await inbound.handleCardAction({
      userId: "staff_alice",
      content: JSON.stringify({
        cardPrivateData: {
          params: {
            xb_action: "xbca1.tampered_invalid_token_value_1234567890",
          },
        },
      }),
    });
    expect(badRes.toast.type).toBe("error");
    expect(badRes.cardData).toBeUndefined();
    expect(sentTexts.length).toBe(textCountBeforeBadCard + 1);
    expect(sentTexts.at(-1)?.userId).toBe("staff_alice");
    expect(sentTexts.at(-1)?.text).toContain("令牌无效");

    // 6. 传输层核验目标身份归属（拒绝跨用户投递）
    const transport = createDingTalkTransport({
      store,
      resolveSecret: async () => ({
        appId: conn.appId,
        appSecret: "dt_secret",
      }),
      client: {
        sendText: async () => ({ messageId: "tx_1" }),
        sendCard: async () => ({ messageId: "cx_1" }),
        updateCard: async () => {},
      },
      cards: () => inbound.cards,
    });
    expect(isInteractiveCardTransport(transport)).toBe(true);
    await expect(
      transport.send({
        id: "out_1",
        address: "staff_alice",
        text: "跨租户测试",
        context: { ownerUserId: "bob", kind: "reply", requestId: null },
      }),
    ).rejects.toBeInstanceOf(DeliveryRefusedError);
  });

  test("企业微信：模板卡片紧凑令牌 <= 128 字符，GET 验签回显与 POST 加密消息/审批卡片闭环", async () => {
    const { store } = createMemoryChatStore();
    const corpId = "ww_corp_e2e";
    const agentId = 1000002;
    const cbToken = "cb_tok_wecom_e2e";
    const secretPayload = {
      corpId,
      agentId,
      corpSecret: "wecom_super_secret",
      token: cbToken,
      encodingAesKey: TEST_WECOM_AES_KEY,
    };
    const conn = await store.upsertConnection({
      platform: "wecom",
      appId: wecomConnectionAppId(corpId, agentId),
      appName: "企业微信助手",
      credentialId: "cred-wc-1",
      receiveMode: "webhook",
    });

    const issued = await store.createLinkCode({
      connectionId: conn.id,
      userId: "alice",
    });
    await store.redeemLinkCode({
      connectionId: conn.id,
      platform: "wecom",
      code: issued.code,
      platformUserId: "wc_alice",
      displayName: "Alice企微",
    });

    const signer = createCardActionSigner("wecom-e2e-key");
    const updatedCards: { responseCode: string; kind: string }[] = [];
    const decided: {
      id: string;
      decision: ApprovalDecision;
      via?: ApprovalVia;
    }[] = [];
    const approvalRec = makeApprovalRecord({
      id: "550e8400-e29b-41d4-a716-446655440099",
      ownerUserId: "alice",
      botId: "bot_coder",
      behaviour: "hand_off",
    });

    const inbound = createWeComInbound({
      store,
      resolveSecret: async () => secretPayload,
      client: {
        sendText: async () => ({ messageId: "wc_t1" }),
        sendCard: async () => ({ messageId: "wc_c1" }),
        updateCard: async ({ responseCode, card }) => {
          updatedCards.push({ responseCode, kind: card.kind });
        },
        getUserDisplayName: async () => "Alice企微",
      },
      signer,
      deliveries: { bind: async () => ({}) as never },
      router: {
        converse: async () => ({
          kind: "replied",
          binding: {} as never,
          inboxId: "inb_wc_1",
          replyText: "收到",
          extras: { approvals: [], questions: [] },
        }),
      },
      channels: {
        direct: async () => ({ id: "ch_wc" }) as never,
        list: async () => ({ channels: [], nextCursor: null }),
      },
      bots: {
        get: async () =>
          ({
            id: "bot_coder",
            name: "代码熊",
            ownerUserId: "alice",
          }) as AgentProfile,
        list: async () => [],
      },
      actorFor: async (userId) => ({ id: userId, role: "user" }),
      scopeFor: async (ownerUserId, channelId, agentId) => ({
        ownerUserId,
        channelId,
        agentId,
        threadId: "th_wc",
      }),
      approvals: {
        store: {
          get: async () => approvalRec,
        },
        decide: async (_owner, id, decision, via) => {
          approvalRec.status = "approved";
          approvalRec.decidedVia = via ?? null;
          decided.push({ id, decision, via });
        },
      },
    });

    // 构建企业微信审批卡片并校验按钮 key 长度 <= 128 且 hand_off 无「本次对话允许」
    const card = await inbound.cards.buildApprovalCard(
      conn.id,
      "alice",
      approvalRec.id,
    );
    expect(card).not.toBeNull();
    const wcCard = renderWeComTemplateCard(card!);
    const btns = wcCard.button_list as { text: string; key: string }[];
    expect(btns.map((b) => b.text)).toEqual(["我已完成", "不做"]);
    for (const btn of btns) {
      expect(btn.key.startsWith("xbca2.")).toBe(true);
      expect(btn.key.length).toBeLessThanOrEqual(128);
    }

    // 挂载 Webhook 路由测试 GET echostr 验签 + POST 加密 template_card_event
    const webhookApp = new Hono();
    webhookApp.route(
      "/api/delivery/webhooks/wecom",
      createWeComWebhookRoutes({
        enabled: true,
        store,
        resolveSecret: async () => secretPayload,
        // 下面的签名用固定 timestamp，路由校验 ±300 秒时间窗，时钟钉在它附近
        now: () => 1797000010 * 1000,
        onXmlEvent: async (fields) => {
          await inbound.handleXmlEvent(fields);
        },
      }),
    );

    const echoEncrypt = encryptWeComMessage({
      encodingAesKey: TEST_WECOM_AES_KEY,
      corpId,
      message: "echo_verify_12345",
    });
    const ts = "1797000010";
    const nonce = "nc_1";
    const echoSig = computeWeComSignature({
      token: cbToken,
      timestamp: ts,
      nonce,
      encrypt: echoEncrypt,
    });
    const getRes = await webhookApp.request(
      `/api/delivery/webhooks/wecom?msg_signature=${echoSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echoEncrypt)}`,
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("echo_verify_12345");

    // 伪造签名必须 401
    const badGet = await webhookApp.request(
      `/api/delivery/webhooks/wecom?msg_signature=${"f".repeat(40)}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(echoEncrypt)}`,
    );
    expect(badGet.status).toBe(401);

    // POST 加密模板卡片点击事件 → 审批以 via="wecom" 落定并触发 updateCard
    const innerEventXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[wc_alice]]></FromUserName><CreateTime>1797000011</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[${btns[0]?.key}]]></EventKey><ResponseCode><![CDATA[resp_code_xyz]]></ResponseCode></xml>`;
    const postEncrypt = encryptWeComMessage({
      encodingAesKey: TEST_WECOM_AES_KEY,
      corpId,
      message: innerEventXml,
    });
    const postSig = computeWeComSignature({
      token: cbToken,
      timestamp: ts,
      nonce,
      encrypt: postEncrypt,
    });
    const postRes = await webhookApp.request(
      `/api/delivery/webhooks/wecom?msg_signature=${postSig}&timestamp=${ts}&nonce=${nonce}`,
      {
        method: "POST",
        headers: { "content-type": "application/xml" },
        body: `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${postEncrypt}]]></Encrypt></xml>`,
      },
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.text()).toBe("success");
    expect(decided).toEqual([
      { id: approvalRec.id, decision: "handled", via: "wecom" },
    ]);
    expect(updatedCards).toEqual([
      { responseCode: "resp_code_xyz", kind: "resolved" },
    ]);

    // 校验企业微信传输层与错误码映射
    const wcTransport = createWeComTransport({
      store,
      resolveSecret: async () => secretPayload,
      client: {
        sendText: async () => ({ messageId: "m_wc" }),
        sendCard: async () => ({ messageId: "c_wc" }),
      },
      cards: () => inbound.cards,
    });
    expect(isInteractiveCardTransport(wcTransport)).toBe(true);
    expect(explainWeComErrorCode("60020")).toContain("企业可信 IP");

    const wcClient = createWeComClient({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/cgi-bin/gettoken")) {
          return Response.json({
            errcode: 0,
            access_token: "wc_tok_1",
            expires_in: 7200,
          });
        }
        if (u.includes("/cgi-bin/agent/get")) {
          return Response.json({ errcode: 0, name: "企业办公助手" });
        }
        return Response.json({ errcode: 0, msgid: "msg_wc_99" });
      },
    });
    expect(
      await wcClient.probeApp({ corpId, agentId, corpSecret: "sec" }),
    ).toEqual({ appName: "企业办公助手" });
    expect(
      parseWeComSecretPayload(serializeWeComSecretPayload(secretPayload)),
    ).toEqual(secretPayload);
  });
});

describe("管理路由安全边界：不泄露密钥、非管理员 403、陈旧管理员会话被拦截", () => {
  const encryptionKey = Buffer.alloc(32, 7).toString("base64");

  function makeCredStore(): Pick<
    CredentialStore,
    "create" | "rotate" | "revoke" | "findLiveByKey"
  > &
    CredentialSecretReader {
    const secrets = new Map<string, string>();
    const live = new Map<string, { id: string; revokedAt: Date | null }>();
    let seq = 0;
    const create: CredentialStore["create"] = async (input) => {
      const id = `00000000-0000-0000-0000-00000000000${++seq}`;
      const encrypted = input.seal
        ? await input.seal({
            id,
            tenantId: "team",
            kind: input.kind,
          })
        : (input.encryptedValue ?? "");
      secrets.set(id, encrypted);
      const rec = { id, revokedAt: null };
      live.set(input.keyId, rec);
      return rec;
    };
    return {
      async findLiveByKey(input) {
        return live.get(input.keyId) ?? null;
      },
      create,
      async rotate(input) {
        return create(input);
      },
      async revoke() {
        return new Date();
      },
      async readSecret(id) {
        const enc = secrets.get(id);
        if (!enc) return null;
        return {
          id,
          tenantId: "team",
          kind: "chat_app",
          encryptedValue: enc,
          revokedAt: null,
        };
      },
    };
  }

  test("钉钉与企业微信管理路由阻止普通成员（403）、拦截陈旧管理员会话且响应绝不泄露明文密钥", async () => {
    const { store } = createMemoryChatStore();
    const creds = makeCredStore();
    let role: "admin" | "user" = "user";
    let withAdminCap = false;

    const asActor: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", {
        id: "u1",
        email: "u1@example.com",
        name: "测试用户",
        role,
      });
      const run = () => runAsTenant("u1", () => next());
      if (withAdminCap) {
        await withCapability("u1", run);
      } else {
        await run();
      }
    };

    const app = new Hono<{ Variables: AppVariables }>();
    app.use(
      "/api/delivery/dingtalk/*",
      createStaleAdminGate(asActor, DINGTALK_ADMIN_PATHS),
    );
    app.use(
      "/api/delivery/wecom/*",
      createStaleAdminGate(asActor, WECOM_ADMIN_PATHS),
    );
    app.route(
      "/api/delivery/dingtalk",
      createDingTalkRoutes({
        enabled: true,
        store,
        credentials: creds,
        encryptionKey,
        client: {
          probeApp: async () => ({ appName: "钉钉应用" }),
          invalidateToken: () => {},
        },
        deliveries: {
          listBindings: async () => [],
          removeBinding: async () => {},
        },
        requireUser: asActor,
        requireAdmin: asActor,
      }),
    );
    app.route(
      "/api/delivery/wecom",
      createWeComRoutes({
        enabled: true,
        store,
        credentials: creds,
        encryptionKey,
        client: {
          probeApp: async () => ({ appName: "企微应用" }),
          invalidateToken: () => {},
        },
        deliveries: {
          listBindings: async () => [],
          removeBinding: async () => {},
        },
        requireUser: asActor,
        requireAdmin: asActor,
      }),
    );

    // 普通成员访问管理员端点必须 403
    expect((await app.request("/api/delivery/dingtalk/admin")).status).toBe(
      403,
    );
    expect((await app.request("/api/delivery/wecom/admin")).status).toBe(403);

    // 管理员但无 admin capability（陈旧会话）被 StaleAdminGate 拦截 403
    role = "admin";
    withAdminCap = false;
    expect((await app.request("/api/delivery/dingtalk/admin")).status).toBe(
      403,
    );
    expect((await app.request("/api/delivery/wecom/admin")).status).toBe(403);

    // 持有效 admin capability 保存配置，响应正文绝不含明文密钥
    withAdminCap = true;
    const dtSecret = "SUPER_SECRET_DINGTALK_999";
    const dtSave = await app.request("/api/delivery/dingtalk/admin", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appId: "ding_client_1",
        appSecret: dtSecret,
        robotCode: "rob_1",
      }),
    });
    expect(dtSave.status).toBe(200);
    const dtText = await dtSave.text();
    expect(dtText).not.toContain(dtSecret);

    const wcSecret = "SUPER_SECRET_WECOM_888";
    const wcToken = "SUPER_TOKEN_WECOM_777";
    const wcSave = await app.request("/api/delivery/wecom/admin", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        corpId: "ww_corp_1",
        agentId: 1000010,
        corpSecret: wcSecret,
        token: wcToken,
        encodingAesKey: TEST_WECOM_AES_KEY,
      }),
    });
    expect(wcSave.status).toBe(200);
    const wcText = await wcSave.text();
    expect(wcText).not.toContain(wcSecret);
    expect(wcText).not.toContain(wcToken);
    expect(wcText).not.toContain(TEST_WECOM_AES_KEY);
  });
});
