import type { InteractiveCard } from "../cards";
import { DeliveryProviderError, type ProviderFetch } from "../types";
import { renderWeComTemplateCard } from "./cards";
import { WECOM_API_ORIGIN } from "./config";

/**
 * 企业微信开放平台 HTTP 客户端（路线图 T-12）。
 *
 * 安全边界：
 * - 出站域名固定为 `https://qyapi.weixin.qq.com`，不接受用户自定义地址；
 * - `access_token` 仅存内存并在过期前 120 秒刷新，绝不落盘、绝不输出到日志或错误响应。
 */

export type WeComAppSecret = {
  corpId: string;
  agentId: number;
  corpSecret: string;
  token: string;
  encodingAesKey: string;
};

export type WeComClient = {
  probeApp(creds: {
    corpId: string;
    agentId: number;
    corpSecret: string;
  }): Promise<{ appName: string | null }>;
  sendText(
    input: Pick<WeComAppSecret, "corpId" | "agentId" | "corpSecret"> & {
      userId: string;
      text: string;
    },
  ): Promise<{ messageId: string }>;
  sendCard(
    input: Pick<WeComAppSecret, "corpId" | "agentId" | "corpSecret"> & {
      userId: string;
      card: InteractiveCard;
    },
  ): Promise<{ messageId: string }>;
  updateCard(
    input: Pick<WeComAppSecret, "corpId" | "agentId" | "corpSecret"> & {
      responseCode: string;
      card: InteractiveCard;
    },
  ): Promise<void>;
  getUserDisplayName(
    input: Pick<WeComAppSecret, "corpId" | "agentId" | "corpSecret"> & {
      userId: string;
    },
  ): Promise<string | null>;
  invalidateToken(key?: string): void;
};

const REQUEST_TIMEOUT_MS = 12_000;
const TOKEN_REFRESH_SKEW_MS = 120_000;

export function wecomConnectionAppId(corpId: string, agentId: number): string {
  return `${corpId}:${agentId}`;
}

export function serializeWeComSecretPayload(secret: WeComAppSecret): string {
  return JSON.stringify({
    corpId: secret.corpId,
    agentId: secret.agentId,
    corpSecret: secret.corpSecret,
    token: secret.token,
    encodingAesKey: secret.encodingAesKey,
  });
}

export function parseWeComSecretPayload(raw: string): WeComAppSecret | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.corpId !== "string" ||
      rec.corpId.length === 0 ||
      typeof rec.agentId !== "number" ||
      !Number.isInteger(rec.agentId) ||
      rec.agentId <= 0 ||
      typeof rec.corpSecret !== "string" ||
      rec.corpSecret.length === 0 ||
      typeof rec.token !== "string" ||
      rec.token.length === 0 ||
      typeof rec.encodingAesKey !== "string" ||
      rec.encodingAesKey.length === 0
    ) {
      return null;
    }
    return {
      corpId: rec.corpId,
      agentId: rec.agentId,
      corpSecret: rec.corpSecret,
      token: rec.token,
      encodingAesKey: rec.encodingAesKey,
    };
  } catch {
    return null;
  }
}

export function explainWeComErrorCode(code: string): string {
  switch (code) {
    case "40001":
    case "40013":
    case "40014":
    case "41002":
    case "41004":
      return "CorpID、AgentId 或应用 Secret 不正确，请核对企业微信管理后台自建应用配置。";
    case "301002":
      return "无权访问该 AgentId 对应的自建应用，请检查应用 Secret 与 AgentId 是否匹配。";
    case "60020":
      return "当前服务器出口 IP 未加入企业微信自建应用「企业可信 IP」白名单，请先在企业微信后台添加后重试。";
    case "network_error":
    case "timeout":
      return "当前服务器无法连接企业微信开放平台（qyapi.weixin.qq.com），请检查网络出站策略。";
    default:
      return `企业微信接口返回错误（${code}），请核对应用配置、可信 IP 与可见范围。`;
  }
}

export function createWeComClient(options?: {
  fetchImpl?: ProviderFetch;
  now?: () => number;
}): WeComClient {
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
        "wecom",
        name === "TimeoutError" || name === "AbortError"
          ? "timeout"
          : "network_error",
        true,
      );
    }
    if (!response.ok) {
      throw new DeliveryProviderError(
        "wecom",
        `HTTP_${response.status}`,
        response.status >= 500,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new DeliveryProviderError("wecom", "invalid_response", true);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DeliveryProviderError("wecom", "invalid_response", true);
    }
    const rec = body as Record<string, unknown>;
    const errcode = typeof rec.errcode === "number" ? rec.errcode : 0;
    if (errcode !== 0) {
      throw new DeliveryProviderError("wecom", String(errcode), false);
    }
    return rec;
  }

  async function fetchFreshToken(creds: {
    corpId: string;
    agentId: number;
    corpSecret: string;
  }): Promise<string> {
    const cacheKey = wecomConnectionAppId(creds.corpId, creds.agentId);
    const url = `${WECOM_API_ORIGIN}/cgi-bin/gettoken?corpid=${encodeURIComponent(creds.corpId)}&corpsecret=${encodeURIComponent(creds.corpSecret)}`;
    const body = await requestJson(url, { method: "GET" });
    const token =
      typeof body.access_token === "string" ? body.access_token.trim() : "";
    const expiresIn =
      typeof body.expires_in === "number" && body.expires_in > 0
        ? body.expires_in
        : 7200;
    if (!token) {
      throw new DeliveryProviderError("wecom", "missing_token", false);
    }
    tokenCache.set(cacheKey, {
      token,
      expiresAtMs:
        now() + Math.max(60_000, expiresIn * 1000 - TOKEN_REFRESH_SKEW_MS),
    });
    return token;
  }

  async function getAccessToken(creds: {
    corpId: string;
    agentId: number;
    corpSecret: string;
  }): Promise<string> {
    const cacheKey = wecomConnectionAppId(creds.corpId, creds.agentId);
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > now()) {
      return cached.token;
    }
    return fetchFreshToken(creds);
  }

  async function callWithToken(
    creds: { corpId: string; agentId: number; corpSecret: string },
    fn: (token: string) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const token = await getAccessToken(creds);
    try {
      return await fn(token);
    } catch (error) {
      if (
        error instanceof DeliveryProviderError &&
        (error.code === "40014" ||
          error.code === "42001" ||
          error.code === "40001")
      ) {
        tokenCache.delete(wecomConnectionAppId(creds.corpId, creds.agentId));
        const fresh = await fetchFreshToken(creds);
        return fn(fresh);
      }
      throw error;
    }
  }

  return {
    invalidateToken(key?: string) {
      if (key) tokenCache.delete(key);
      else tokenCache.clear();
    },

    async probeApp(creds) {
      const token = await fetchFreshToken(creds);
      const body = await requestJson(
        `${WECOM_API_ORIGIN}/cgi-bin/agent/get?access_token=${encodeURIComponent(token)}&agentid=${encodeURIComponent(String(creds.agentId))}`,
        { method: "GET" },
      );
      const name = typeof body.name === "string" ? body.name.trim() : "";
      return { appName: name || null };
    },

    async sendText(input) {
      const body = await callWithToken(input, (token) =>
        requestJson(
          `${WECOM_API_ORIGIN}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              touser: input.userId,
              msgtype: "text",
              agentid: input.agentId,
              text: { content: input.text },
            }),
          },
        ),
      );
      const messageId = typeof body.msgid === "string" ? body.msgid : "";
      return { messageId };
    },

    async sendCard(input) {
      const body = await callWithToken(input, (token) =>
        requestJson(
          `${WECOM_API_ORIGIN}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              touser: input.userId,
              msgtype: "template_card",
              agentid: input.agentId,
              template_card: renderWeComTemplateCard(input.card),
            }),
          },
        ),
      );
      const messageId = typeof body.msgid === "string" ? body.msgid : "";
      return { messageId };
    },

    async updateCard(input) {
      await callWithToken(input, (token) =>
        requestJson(
          `${WECOM_API_ORIGIN}/cgi-bin/message/update_template_card?access_token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              agentid: input.agentId,
              response_code: input.responseCode,
              template_card: renderWeComTemplateCard(input.card),
            }),
          },
        ),
      );
    },

    async getUserDisplayName(input) {
      try {
        const token = await getAccessToken(input);
        const body = await requestJson(
          `${WECOM_API_ORIGIN}/cgi-bin/user/get?access_token=${encodeURIComponent(token)}&userid=${encodeURIComponent(input.userId)}`,
          { method: "GET" },
        );
        const name = typeof body.name === "string" ? body.name.trim() : "";
        return name || null;
      } catch {
        return null;
      }
    },
  };
}
