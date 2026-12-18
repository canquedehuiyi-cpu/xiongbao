import { DeliveryProviderError, type ProviderFetch } from "../types";
import { FEISHU_API_ORIGIN, isAllowedFeishuWsUrl } from "./config";

/**
 * 飞书开放平台 HTTP 客户端（固定域名 `https://open.feishu.cn`）。
 *
 * - `tenant_access_token` 仅保存在进程内存缓存中，提前 5 分钟刷新、停用/删连接时立即作废，绝不落库。
 * - 所有抛出的错误与返回值都不含 `appSecret`、`encryptKey`、`verificationToken` 与 `tenant_access_token`。
 */

export type FeishuAppSecret = {
  appSecret: string;
  encryptKey?: string;
  verificationToken?: string;
};

export type FeishuWsEndpoint = {
  url: string;
  clientConfig: {
    reconnectCount: number;
    reconnectIntervalSec: number;
    reconnectNonceSec: number;
    pingIntervalSec: number;
  };
};

export type FeishuClient = {
  probeApp(input: {
    appId: string;
    appSecret: string;
  }): Promise<{ appName: string | null }>;
  getWsEndpoint(input: {
    appId: string;
    appSecret: string;
  }): Promise<FeishuWsEndpoint>;
  sendText(input: {
    appId: string;
    appSecret: string;
    openId: string;
    text: string;
  }): Promise<{ messageId: string }>;
  sendCard(input: {
    appId: string;
    appSecret: string;
    openId: string;
    card: Record<string, unknown>;
  }): Promise<{ messageId: string }>;
  updateCard(input: {
    appId: string;
    appSecret: string;
    messageId: string;
    card: Record<string, unknown>;
  }): Promise<void>;
  getUserDisplayName(input: {
    appId: string;
    appSecret: string;
    openId: string;
  }): Promise<string | null>;
  /**
   * 回复一条消息（群聊准入）：`inThread` 时开成话题（或回到这条消息所在的话题），群里其他人的消息
   * 不会被这条回复打断。
   */
  replyText(input: {
    appId: string;
    appSecret: string;
    messageId: string;
    text: string;
    inThread: boolean;
  }): Promise<{ messageId: string }>;
  /**
   * 这个应用的机器人自己的 `open_id`，用来判断群消息 @ 的是不是它；取不到时为 null。按应用缓存，
   * 机器人的 open_id 在应用内不变。
   */
  botOpenId(input: {
    appId: string;
    appSecret: string;
  }): Promise<string | null>;
  invalidateToken(appId: string): void;
};

export function parseFeishuSecretPayload(raw: string): FeishuAppSecret {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Feishu secret envelope");
  }
  const record = parsed as Record<string, unknown>;
  const appSecret =
    typeof record.appSecret === "string" ? record.appSecret.trim() : "";
  if (!appSecret) {
    throw new Error("Missing Feishu appSecret");
  }
  const encryptKey =
    typeof record.encryptKey === "string" && record.encryptKey.trim().length > 0
      ? record.encryptKey.trim()
      : undefined;
  const verificationToken =
    typeof record.verificationToken === "string" &&
    record.verificationToken.trim().length > 0
      ? record.verificationToken.trim()
      : undefined;
  return {
    appSecret,
    ...(encryptKey ? { encryptKey } : {}),
    ...(verificationToken ? { verificationToken } : {}),
  };
}

export function serializeFeishuSecretPayload(secret: FeishuAppSecret): string {
  return JSON.stringify({
    appSecret: secret.appSecret,
    ...(secret.encryptKey ? { encryptKey: secret.encryptKey } : {}),
    ...(secret.verificationToken
      ? { verificationToken: secret.verificationToken }
      : {}),
  });
}

export function explainFeishuErrorCode(code: number | string): string {
  const numeric = typeof code === "number" ? code : Number(code);
  switch (numeric) {
    case 10003:
    case 10014:
    case 20001:
      return "飞书 App ID 或 App Secret 不正确，请核对自建应用凭据。";
    case 99991663:
    case 99991664:
      return "飞书访问令牌已失效，请稍后重试或重新核对应用凭据。";
    case 99991672:
    case 230002:
      return "飞书应用缺少消息发送或机器人权限，请在开放平台开启权限并重新发布版本。";
    default:
      return `飞书开放平台返回错误（code=${String(code)}），请检查应用状态与权限配置。`;
  }
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

type TokenEntry = {
  token: string;
  expiresAtMs: number;
};

function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/** 机器人信息里没有 open_id（多半没开机器人能力）时隔多久再试（`botOpenId`）。 */
const BOT_OPEN_ID_RETRY_MS = 60_000;
/** 接口报错（网络抖动、偶发失败）时只等这么久再问：这期间群里 @ 机器人的消息接不了。 */
const BOT_OPEN_ID_ERROR_RETRY_MS = 5_000;

export function createFeishuClient(
  options: { fetch?: ProviderFetch; origin?: string; now?: () => number } = {},
): FeishuClient {
  const doFetch: ProviderFetch = options.fetch ?? fetch;
  const origin = (options.origin ?? FEISHU_API_ORIGIN).replace(/\/+$/, "");
  const now = options.now ?? Date.now;
  const tokenCache = new Map<string, TokenEntry>();
  const inflight = new Map<string, Promise<string>>();
  /** 每个应用的机器人 open_id（`botOpenId`），应用内不变。 */
  const botOpenIds = new Map<string, string>();
  /** 取机器人 open_id 失败的应用，到这个时间前不再请求，免得每条群消息都打一次接口。 */
  const botOpenIdRetryAt = new Map<string, number>();

  async function callJson(
    path: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await doFetch(`${origin}${path}`, init);
    } catch {
      throw new DeliveryProviderError("feishu", "network_error", true);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new DeliveryProviderError(
        "feishu",
        `HTTP_${response.status}`,
        response.status >= 500,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DeliveryProviderError("feishu", "invalid_response", true);
    }
    const record = body as Record<string, unknown>;
    const code = typeof record.code === "number" ? record.code : 0;
    if (!response.ok || code !== 0) {
      throw new DeliveryProviderError(
        "feishu",
        code !== 0 ? String(code) : `HTTP_${response.status}`,
        response.status >= 500,
      );
    }
    return record;
  }

  async function fetchTenantToken(
    appId: string,
    appSecret: string,
  ): Promise<string> {
    const cached = tokenCache.get(appId);
    if (cached && cached.expiresAtMs - now() > TOKEN_REFRESH_MARGIN_MS) {
      return cached.token;
    }
    const running = inflight.get(appId);
    if (running) return running;
    const promise = (async () => {
      try {
        const record = await callJson(
          "/open-apis/auth/v3/tenant_access_token/internal",
          {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
          },
        );
        const token =
          typeof record.tenant_access_token === "string"
            ? record.tenant_access_token
            : "";
        if (!token) {
          throw new DeliveryProviderError("feishu", "missing_token", true);
        }
        const expireSec = readNumber(record.expire, 7200);
        tokenCache.set(appId, {
          token,
          expiresAtMs: now() + expireSec * 1000,
        });
        return token;
      } finally {
        inflight.delete(appId);
      }
    })();
    inflight.set(appId, promise);
    return promise;
  }

  async function authedJson(
    appId: string,
    appSecret: string,
    path: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    const token = await fetchTenantToken(appId, appSecret);
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json; charset=utf-8");
    }
    try {
      return await callJson(path, { ...init, headers });
    } catch (error) {
      // 令牌失效码（99991663 / 99991664）清缓存后重试一次。
      if (
        error instanceof DeliveryProviderError &&
        (error.code === "99991663" || error.code === "99991664")
      ) {
        tokenCache.delete(appId);
        const refreshed = await fetchTenantToken(appId, appSecret);
        headers.set("authorization", `Bearer ${refreshed}`);
        return callJson(path, { ...init, headers });
      }
      throw error;
    }
  }

  return {
    async probeApp({ appId, appSecret }) {
      tokenCache.delete(appId);
      await fetchTenantToken(appId, appSecret);
      try {
        const record = await authedJson(
          appId,
          appSecret,
          "/open-apis/bot/v3/info",
          { method: "GET" },
        );
        const bot =
          record.bot &&
          typeof record.bot === "object" &&
          !Array.isArray(record.bot)
            ? (record.bot as Record<string, unknown>)
            : undefined;
        const appName =
          typeof bot?.app_name === "string" && bot.app_name.trim().length > 0
            ? bot.app_name.trim()
            : null;
        // 顺手记下机器人自己的 open_id：群里判断「是不是 @ 了我」用它，不用等第一条群消息再问。
        if (typeof bot?.open_id === "string" && bot.open_id.trim()) {
          botOpenIds.set(appId, bot.open_id.trim());
          botOpenIdRetryAt.delete(appId);
        }
        return { appName };
      } catch {
        // 部分未单独勾选机器人信息接口的应用只要换出 tenant_access_token 也算连通。
        return { appName: null };
      }
    },

    async getWsEndpoint({ appId, appSecret }) {
      const record = await callJson("/callback/ws/endpoint", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          locale: "zh",
        },
        body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      });
      const data =
        record.data &&
        typeof record.data === "object" &&
        !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : undefined;
      const url = typeof data?.URL === "string" ? data.URL : "";
      if (!url || !isAllowedFeishuWsUrl(url)) {
        throw new DeliveryProviderError("feishu", "invalid_ws_url", false);
      }
      const cfg =
        data?.ClientConfig &&
        typeof data.ClientConfig === "object" &&
        !Array.isArray(data.ClientConfig)
          ? (data.ClientConfig as Record<string, unknown>)
          : undefined;
      return {
        url,
        clientConfig: {
          reconnectCount: readNumber(cfg?.ReconnectCount, -1),
          reconnectIntervalSec: readNumber(cfg?.ReconnectInterval, 120),
          reconnectNonceSec: readNumber(cfg?.ReconnectNonce, 30),
          pingIntervalSec: readNumber(cfg?.PingInterval, 120),
        },
      };
    },

    async sendText({ appId, appSecret, openId, text }) {
      const record = await authedJson(
        appId,
        appSecret,
        "/open-apis/im/v1/messages?receive_id_type=open_id",
        {
          method: "POST",
          body: JSON.stringify({
            receive_id: openId,
            msg_type: "text",
            content: JSON.stringify({ text }),
          }),
        },
      );
      const data =
        record.data &&
        typeof record.data === "object" &&
        !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : undefined;
      const messageId =
        typeof data?.message_id === "string" ? data.message_id : "";
      return { messageId };
    },

    async sendCard({ appId, appSecret, openId, card }) {
      const record = await authedJson(
        appId,
        appSecret,
        "/open-apis/im/v1/messages?receive_id_type=open_id",
        {
          method: "POST",
          body: JSON.stringify({
            receive_id: openId,
            msg_type: "interactive",
            content: JSON.stringify(card),
          }),
        },
      );
      const data =
        record.data &&
        typeof record.data === "object" &&
        !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : undefined;
      const messageId =
        typeof data?.message_id === "string" ? data.message_id : "";
      return { messageId };
    },

    async updateCard({ appId, appSecret, messageId, card }) {
      await authedJson(
        appId,
        appSecret,
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ content: JSON.stringify(card) }),
        },
      );
    },

    async getUserDisplayName({ appId, appSecret, openId }) {
      try {
        const record = await authedJson(
          appId,
          appSecret,
          `/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`,
          { method: "GET" },
        );
        const data =
          record.data &&
          typeof record.data === "object" &&
          !Array.isArray(record.data)
            ? (record.data as Record<string, unknown>)
            : undefined;
        const user =
          data?.user &&
          typeof data.user === "object" &&
          !Array.isArray(data.user)
            ? (data.user as Record<string, unknown>)
            : undefined;
        const name =
          typeof user?.name === "string" && user.name.trim().length > 0
            ? user.name.trim()
            : null;
        return name;
      } catch {
        return null;
      }
    },

    async replyText({ appId, appSecret, messageId, text, inThread }) {
      const record = await authedJson(
        appId,
        appSecret,
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
        {
          method: "POST",
          body: JSON.stringify({
            msg_type: "text",
            content: JSON.stringify({ text }),
            reply_in_thread: inThread,
          }),
        },
      );
      const data =
        record.data &&
        typeof record.data === "object" &&
        !Array.isArray(record.data)
          ? (record.data as Record<string, unknown>)
          : undefined;
      return {
        messageId: typeof data?.message_id === "string" ? data.message_id : "",
      };
    },

    async botOpenId({ appId, appSecret }) {
      const cached = botOpenIds.get(appId);
      if (cached) return cached;
      if ((botOpenIdRetryAt.get(appId) ?? 0) > now()) return null;
      try {
        const record = await authedJson(
          appId,
          appSecret,
          "/open-apis/bot/v3/info",
          { method: "GET" },
        );
        const bot =
          record.bot &&
          typeof record.bot === "object" &&
          !Array.isArray(record.bot)
            ? (record.bot as Record<string, unknown>)
            : undefined;
        const openId =
          typeof bot?.open_id === "string" && bot.open_id.trim().length > 0
            ? bot.open_id.trim()
            : null;
        if (openId) botOpenIds.set(appId, openId);
        else botOpenIdRetryAt.set(appId, now() + BOT_OPEN_ID_RETRY_MS);
        return openId;
      } catch {
        botOpenIdRetryAt.set(appId, now() + BOT_OPEN_ID_ERROR_RETRY_MS);
        return null;
      }
    },

    invalidateToken(appId) {
      tokenCache.delete(appId);
      botOpenIds.delete(appId);
      botOpenIdRetryAt.delete(appId);
    },
  };
}
