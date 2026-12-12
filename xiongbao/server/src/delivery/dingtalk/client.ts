import { randomUUID } from "node:crypto";
import type { InteractiveCard } from "../cards";
import { DeliveryProviderError, type ProviderFetch } from "../types";
import { renderDingTalkCardData, renderDingTalkMarkdown } from "./cards";
import {
  DINGTALK_API_ORIGIN,
  DINGTALK_OAPI_ORIGIN,
  isAllowedDingTalkWsUrl,
} from "./config";

/**
 * 钉钉开放平台 HTTP 客户端（路线图 T-12）。
 *
 * 安全边界：
 * - 出站域名固定为 `https://api.dingtalk.com` 与 `https://oapi.dingtalk.com`，不接受用户自定义地址；
 * - `accessToken` 仅存内存并在过期前 120 秒刷新，绝不落盘、绝不输出到日志或错误文本；
 * - Stream 建连返回的 `endpoint` 经 `isAllowedDingTalkWsUrl` 强校验。
 */

export type DingTalkAppSecret = {
  appSecret: string;
  robotCode?: string;
  cardTemplateId?: string;
};

export type DingTalkAppCreds = DingTalkAppSecret & {
  appId: string;
};

export type DingTalkStreamEndpoint = {
  url: string;
};

export type DingTalkClient = {
  probeApp(creds: {
    appId: string;
    appSecret: string;
  }): Promise<{ appName: string | null }>;
  openStreamConnection(creds: {
    appId: string;
    appSecret: string;
  }): Promise<DingTalkStreamEndpoint>;
  sendText(
    input: DingTalkAppCreds & { userId: string; text: string },
  ): Promise<{ messageId: string }>;
  sendCard(
    input: DingTalkAppCreds & { userId: string; card: InteractiveCard },
  ): Promise<{ messageId: string }>;
  updateCard(
    input: DingTalkAppCreds & { outTrackId: string; card: InteractiveCard },
  ): Promise<void>;
  getUserDisplayName(
    input: DingTalkAppCreds & { userId: string },
  ): Promise<string | null>;
  invalidateToken(appId?: string): void;
};

const REQUEST_TIMEOUT_MS = 12_000;
const TOKEN_REFRESH_SKEW_MS = 120_000;

export function serializeDingTalkSecretPayload(
  secret: DingTalkAppSecret,
): string {
  return JSON.stringify({
    appSecret: secret.appSecret,
    ...(secret.robotCode ? { robotCode: secret.robotCode } : {}),
    ...(secret.cardTemplateId ? { cardTemplateId: secret.cardTemplateId } : {}),
  });
}

export function parseDingTalkSecretPayload(
  raw: string,
): DingTalkAppSecret | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.appSecret !== "string" || rec.appSecret.length === 0) {
      return null;
    }
    return {
      appSecret: rec.appSecret,
      ...(typeof rec.robotCode === "string" && rec.robotCode.length > 0
        ? { robotCode: rec.robotCode }
        : {}),
      ...(typeof rec.cardTemplateId === "string" &&
      rec.cardTemplateId.length > 0
        ? { cardTemplateId: rec.cardTemplateId }
        : {}),
    };
  } catch {
    return null;
  }
}

export function explainDingTalkErrorCode(code: string): string {
  switch (code) {
    case "invalidParameter":
    case "invalidClient":
    case "HTTP_400":
    case "HTTP_401":
      return "Client ID 或 Client Secret 不正确，请核对钉钉开发者后台应用凭据。";
    case "Forbidden.AccessDenied.AccessTokenPermissionDenied":
    case "HTTP_403":
      return "钉钉应用缺少对应接口权限，请在开发者后台开通机器人消息与卡片权限并发布版本。";
    case "invalid_ws_url":
      return "钉钉返回的 Stream 长连接地址不在官方域名白名单内，已拒绝连接。";
    case "network_error":
    case "timeout":
      return "当前服务器无法连接钉钉开放平台（api.dingtalk.com），请检查网络出站策略。";
    default:
      return `钉钉接口返回错误（${code}），请核对应用配置与权限状态。`;
  }
}

export function createDingTalkClient(options?: {
  fetchImpl?: ProviderFetch;
  now?: () => number;
}): DingTalkClient {
  const fetchImpl: ProviderFetch = options?.fetchImpl ?? fetch;
  const now = options?.now ?? Date.now;
  const tokenCache = new Map<string, { token: string; expiresAtMs: number }>();

  async function requestJson(
    url: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      throw new DeliveryProviderError(
        "dingtalk",
        name === "TimeoutError" || name === "AbortError"
          ? "timeout"
          : "network_error",
        true,
      );
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      if (!response.ok) {
        throw new DeliveryProviderError(
          "dingtalk",
          `HTTP_${response.status}`,
          response.status >= 500,
        );
      }
      throw new DeliveryProviderError("dingtalk", "invalid_response", true);
    }

    if (!response.ok) {
      const apiCode =
        typeof body.code === "string" && body.code.length > 0
          ? body.code
          : `HTTP_${response.status}`;
      throw new DeliveryProviderError(
        "dingtalk",
        apiCode,
        response.status >= 500,
      );
    }
    return body;
  }

  async function fetchFreshToken(creds: {
    appId: string;
    appSecret: string;
  }): Promise<{ token: string; expiresAtMs: number }> {
    const body = await requestJson(
      `${DINGTALK_API_ORIGIN}/v1.0/oauth2/accessToken`,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          appKey: creds.appId,
          appSecret: creds.appSecret,
        }),
      },
    );
    const token =
      typeof body.accessToken === "string" ? body.accessToken.trim() : "";
    const expireSec =
      typeof body.expireIn === "number" && body.expireIn > 0
        ? body.expireIn
        : 7200;
    if (!token) {
      throw new DeliveryProviderError("dingtalk", "missing_token", false);
    }
    const expiresAtMs =
      now() + Math.max(60_000, expireSec * 1000 - TOKEN_REFRESH_SKEW_MS);
    tokenCache.set(creds.appId, { token, expiresAtMs });
    return { token, expiresAtMs };
  }

  async function getAccessToken(creds: {
    appId: string;
    appSecret: string;
  }): Promise<string> {
    const cached = tokenCache.get(creds.appId);
    if (cached && cached.expiresAtMs > now()) {
      return cached.token;
    }
    const fresh = await fetchFreshToken(creds);
    return fresh.token;
  }

  async function callWithToken(
    creds: { appId: string; appSecret: string },
    fn: (token: string) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const token = await getAccessToken(creds);
    try {
      return await fn(token);
    } catch (error) {
      if (
        error instanceof DeliveryProviderError &&
        (error.code === "HTTP_401" ||
          error.code === "InvalidAuthentication" ||
          error.code === "invalidToken")
      ) {
        tokenCache.delete(creds.appId);
        const fresh = await fetchFreshToken(creds);
        return fn(fresh.token);
      }
      throw error;
    }
  }

  return {
    invalidateToken(appId?: string) {
      if (appId) tokenCache.delete(appId);
      else tokenCache.clear();
    },

    async probeApp(creds) {
      await fetchFreshToken(creds);
      return { appName: null };
    },

    async openStreamConnection(creds) {
      const body = await requestJson(
        `${DINGTALK_API_ORIGIN}/v1.0/gateway/connections/open`,
        {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            clientId: creds.appId,
            clientSecret: creds.appSecret,
            subscriptions: [
              { type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" },
              { type: "CALLBACK", topic: "/v1.0/card/instances/callback" },
            ],
            ua: "xiongbao-dingtalk-stream/1.0",
          }),
        },
      );
      const endpoint =
        typeof body.endpoint === "string" ? body.endpoint.trim() : "";
      const ticket = typeof body.ticket === "string" ? body.ticket.trim() : "";
      if (!endpoint || !ticket || !isAllowedDingTalkWsUrl(endpoint)) {
        throw new DeliveryProviderError("dingtalk", "invalid_ws_url", false);
      }
      const sep = endpoint.includes("?") ? "&" : "?";
      return {
        url: `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`,
      };
    },

    async sendText(input) {
      const body = await callWithToken(input, (token) =>
        requestJson(`${DINGTALK_API_ORIGIN}/v1.0/robot/oToMessages/batchSend`, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-acs-dingtalk-access-token": token,
          },
          body: JSON.stringify({
            robotCode: input.robotCode || input.appId,
            userIds: [input.userId],
            msgKey: "sampleText",
            msgParam: JSON.stringify({ content: input.text }),
          }),
        }),
      );
      const messageId =
        typeof body.processQueryKey === "string" ? body.processQueryKey : "";
      return { messageId };
    },

    async sendCard(input) {
      if (input.cardTemplateId) {
        const outTrackId = `xb_dt_${randomUUID()}`;
        await callWithToken(input, (token) =>
          requestJson(
            `${DINGTALK_API_ORIGIN}/v1.0/card/instances/createAndDeliver`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json; charset=utf-8",
                "x-acs-dingtalk-access-token": token,
              },
              body: JSON.stringify({
                cardTemplateId: input.cardTemplateId,
                outTrackId,
                callbackType: "STREAM",
                openSpaceId: `dtv1.card//IM_ROBOT.${input.userId}`,
                imRobotOpenSpaceModel: { supportForward: false },
                imRobotOpenDeliverModel: {
                  spaceType: "IM_ROBOT",
                  robotCode: input.robotCode || input.appId,
                },
                cardData: renderDingTalkCardData(input.card),
              }),
            },
          ),
        );
        return { messageId: outTrackId };
      }

      const md = renderDingTalkMarkdown(input.card);
      const body = await callWithToken(input, (token) =>
        requestJson(`${DINGTALK_API_ORIGIN}/v1.0/robot/oToMessages/batchSend`, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-acs-dingtalk-access-token": token,
          },
          body: JSON.stringify({
            robotCode: input.robotCode || input.appId,
            userIds: [input.userId],
            msgKey: "sampleMarkdown",
            msgParam: JSON.stringify(md),
          }),
        }),
      );
      const messageId =
        typeof body.processQueryKey === "string" ? body.processQueryKey : "";
      return { messageId };
    },

    async updateCard(input) {
      await callWithToken(input, (token) =>
        requestJson(`${DINGTALK_API_ORIGIN}/v1.0/card/instances`, {
          method: "PUT",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-acs-dingtalk-access-token": token,
          },
          body: JSON.stringify({
            outTrackId: input.outTrackId,
            cardData: renderDingTalkCardData(input.card),
          }),
        }),
      );
    },

    async getUserDisplayName(input) {
      try {
        const token = await getAccessToken(input);
        const body = await requestJson(
          `${DINGTALK_OAPI_ORIGIN}/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ userid: input.userId }),
          },
        );
        const errcode = typeof body.errcode === "number" ? body.errcode : 0;
        if (errcode !== 0) return null;
        const result =
          body.result && typeof body.result === "object"
            ? (body.result as Record<string, unknown>)
            : null;
        const name = typeof result?.name === "string" ? result.name.trim() : "";
        return name || null;
      } catch {
        return null;
      }
    },
  };
}
