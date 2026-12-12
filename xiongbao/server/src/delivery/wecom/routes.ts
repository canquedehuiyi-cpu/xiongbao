import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AppVariables, requireAdmin } from "../../auth/guards";
import {
  type CredentialSecretReader,
  type CredentialStore,
  sealCredential,
} from "../../credentials";
import { TEAM_TENANT } from "../../db/schema/tenant";
import type { ChatAppStore } from "../feishu/store";
import type { DeliveryStore } from "../store";
import { DeliveryProviderError } from "../types";
import {
  explainWeComErrorCode,
  parseWeComSecretPayload,
  serializeWeComSecretPayload,
  type WeComAppSecret,
  type WeComClient,
  wecomConnectionAppId,
} from "./client";
import {
  decryptWeComMessage,
  isValidWeComEncodingAesKey,
  parseWeComXml,
  verifyWeComSignature,
  WeComCryptoError,
} from "./crypto";

/**
 * 企业微信通道管理接口、个人绑定接口与 WXBizMsgCrypt 验签回调接口（路线图 T-12）。
 *
 * - 管理端点（`/api/delivery/wecom/admin*`）：受 `requireAdmin` + `enforceAdminRole` +
 *   `WECOM_ADMIN_PATHS` 三重保护；响应绝不回传 `corpSecret` / `token` / `encodingAesKey`。
 * - Webhook 端点（`/api/delivery/webhooks/wecom`）：
 *   - `GET`：企业微信后台回调 URL 校验（验证 `msg_signature` 并解密返回明文 `echostr`）；
 *   - `POST`：校验 SHA-1 签名、AES-256-CBC 解密并校验 `receiveId === corpId` 后分发消息或模板卡片事件。
 */

export const WECOM_CREDENTIAL_KEY_ID = "wecom:self_built_app";

const saveConnectionSchema = z.strictObject({
  corpId: z.string().trim().min(1).max(128),
  agentId: z.number().int().positive().max(2_147_483_647),
  corpSecret: z.string().trim().min(1).max(256).optional(),
  token: z.string().trim().min(1).max(128).optional(),
  encodingAesKey: z.string().trim().min(1).max(128).optional(),
});

export type WeComRoutesDeps = {
  enabled: boolean;
  store: ChatAppStore;
  credentials: Pick<
    CredentialStore,
    "create" | "rotate" | "revoke" | "findLiveByKey"
  > &
    CredentialSecretReader;
  encryptionKey: string;
  client: Pick<WeComClient, "probeApp" | "invalidateToken">;
  deliveries: Pick<DeliveryStore, "listBindings" | "removeBinding">;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  requireAdmin: MiddlewareHandler<{ Variables: AppVariables }>;
};

export type WeComWebhookDeps = {
  enabled: boolean;
  store: Pick<ChatAppStore, "getConnection">;
  resolveSecret(): Promise<WeComAppSecret | null>;
  onXmlEvent(fields: Record<string, string>): Promise<unknown>;
  /** 当前时间（毫秒），测试注入；默认 `Date.now`。 */
  now?: () => number;
};

/** 企业微信回调 URL 上 timestamp 允许的偏差（秒），防止截获的旧请求被重放。 */
export const WECOM_WEBHOOK_MAX_SKEW_SEC = 300;

function freshWeComTimestamp(timestamp: string, nowMs: number): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  return (
    Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) <=
    WECOM_WEBHOOK_MAX_SKEW_SEC
  );
}

function splitWeComAppId(appId: string): {
  corpId: string;
  agentId: number | null;
} {
  const idx = appId.lastIndexOf(":");
  if (idx === -1) return { corpId: appId, agentId: null };
  const parsed = Number(appId.slice(idx + 1));
  return {
    corpId: appId.slice(0, idx),
    agentId: Number.isInteger(parsed) && parsed > 0 ? parsed : null,
  };
}

export function createWeComRoutes(deps: WeComRoutesDeps) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", bodyLimit({ maxSize: 64 * 1024 }));

  const enforceAdminRole: MiddlewareHandler<{
    Variables: AppVariables;
  }> = async (c, next) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    await next();
  };

  async function readSecret(connection: { credentialId: string | null }) {
    const raw = await deps.store.readConnectionSecretRaw(
      connection,
      deps.credentials,
      deps.encryptionKey,
    );
    return raw ? parseWeComSecretPayload(raw) : null;
  }

  routes.get("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json({ enabled: false, connection: null });
    }
    const connection = await deps.store.getConnection("wecom");
    if (!connection) {
      return c.json({ enabled: true, connection: null });
    }
    const secret = await readSecret(connection);
    const parsedId = splitWeComAppId(connection.appId);
    return c.json({
      enabled: true,
      connection: {
        id: connection.id,
        corpId: secret?.corpId ?? parsedId.corpId,
        agentId: secret?.agentId ?? parsedId.agentId,
        appName: connection.appName,
        receiveMode: connection.receiveMode,
        status: connection.status,
        lastError: connection.lastError,
        lastConnectedAt: connection.lastConnectedAt,
        hasCallbackConfig: Boolean(secret?.token && secret?.encodingAesKey),
      },
    });
  });

  routes.put("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json(
        { error: "当前部署未开启企业微信通道（WECOM_ENABLED）。" },
        400,
      );
    }
    let body: z.infer<typeof saveConnectionSchema>;
    try {
      body = saveConnectionSchema.parse(await c.req.json());
    } catch {
      return c.json({ error: "请填写有效的企业微信自建应用配置。" }, 400);
    }

    const existing = await deps.store.getConnection("wecom");
    const existingSecret = existing ? await readSecret(existing) : null;

    const corpSecret = body.corpSecret ?? existingSecret?.corpSecret;
    if (!corpSecret) {
      return c.json({ error: "首次接入必须填写应用 Secret。" }, 400);
    }
    const token = body.token ?? existingSecret?.token;
    if (!token) {
      return c.json({ error: "首次接入必须填写接收消息回调 Token。" }, 400);
    }
    const encodingAesKey =
      body.encodingAesKey ?? existingSecret?.encodingAesKey;
    if (!encodingAesKey || !isValidWeComEncodingAesKey(encodingAesKey)) {
      return c.json(
        { error: "请填写有效的 43 位 EncodingAESKey 用于回调消息加解密。" },
        400,
      );
    }

    let appName: string | null = null;
    try {
      const probed = await deps.client.probeApp({
        corpId: body.corpId,
        agentId: body.agentId,
        corpSecret,
      });
      appName = probed.appName;
    } catch (error) {
      const code =
        error instanceof DeliveryProviderError ? error.code : "unknown";
      return c.json({ error: explainWeComErrorCode(code) }, 400);
    }

    const combinedAppId = wecomConnectionAppId(body.corpId, body.agentId);
    const payloadPlain = serializeWeComSecretPayload({
      corpId: body.corpId,
      agentId: body.agentId,
      corpSecret,
      token,
      encodingAesKey,
    });

    const live = await deps.credentials.findLiveByKey({
      kind: "chat_app",
      provider: "wecom",
      keyId: WECOM_CREDENTIAL_KEY_ID,
      target: TEAM_TENANT,
    });
    const savedCred = live
      ? await deps.credentials.rotate({
          previousCredentialId: live.id,
          kind: "chat_app",
          provider: "wecom",
          keyId: WECOM_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: combinedAppId, receiveMode: "webhook" },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        })
      : await deps.credentials.create({
          kind: "chat_app",
          provider: "wecom",
          keyId: WECOM_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: combinedAppId, receiveMode: "webhook" },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        });

    if (existing && existing.appId !== combinedAppId) {
      deps.client.invalidateToken(existing.appId);
    }
    deps.client.invalidateToken(combinedAppId);

    const saved = await deps.store.upsertConnection({
      platform: "wecom",
      appId: combinedAppId,
      appName,
      credentialId: savedCred.id,
      receiveMode: "webhook",
      status: "connected",
      lastConnectedAt: new Date(),
    });

    return c.json({
      enabled: true,
      connection: {
        id: saved.id,
        corpId: body.corpId,
        agentId: body.agentId,
        appName: saved.appName,
        receiveMode: saved.receiveMode,
        status: saved.status,
        lastError: saved.lastError,
        lastConnectedAt: saved.lastConnectedAt,
        hasCallbackConfig: true,
      },
    });
  });

  routes.post(
    "/admin/disable",
    deps.requireAdmin,
    enforceAdminRole,
    async (c) => {
      const existing = await deps.store.getConnection("wecom");
      if (!existing) {
        return c.json({ error: "当前没有已接入的企业微信应用。" }, 404);
      }
      deps.client.invalidateToken(existing.appId);
      const updated = await deps.store.setConnectionStatus(
        existing.id,
        "disabled",
        null,
      );
      const parsedId = splitWeComAppId(existing.appId);
      return c.json({
        enabled: deps.enabled,
        connection: updated
          ? {
              id: updated.id,
              corpId: parsedId.corpId,
              agentId: parsedId.agentId,
              appName: updated.appName,
              receiveMode: updated.receiveMode,
              status: updated.status,
              lastError: updated.lastError,
              lastConnectedAt: updated.lastConnectedAt,
            }
          : null,
      });
    },
  );

  routes.delete("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    const existing = await deps.store.getConnection("wecom");
    if (existing) {
      deps.client.invalidateToken(existing.appId);
      if (existing.credentialId) {
        await deps.credentials.revoke(
          existing.credentialId,
          undefined,
          TEAM_TENANT,
        );
      }
      await deps.store.deleteConnection(existing.id);
    }
    const live = await deps.credentials.findLiveByKey({
      kind: "chat_app",
      provider: "wecom",
      keyId: WECOM_CREDENTIAL_KEY_ID,
      target: TEAM_TENANT,
    });
    if (live) {
      await deps.credentials.revoke(live.id, undefined, TEAM_TENANT);
    }
    return c.body(null, 204);
  });

  routes.get("/me", deps.requireUser, async (c) => {
    if (!deps.enabled) {
      return c.json({ available: false, appName: null, bound: null });
    }
    const connection = await deps.store.getConnection("wecom");
    if (!connection || connection.status === "disabled") {
      return c.json({ available: false, appName: null, bound: null });
    }
    const identity = await deps.store.identityForUser(
      connection.id,
      c.var.actor.id,
    );
    return c.json({
      available: true,
      appName: connection.appName,
      bound: identity
        ? {
            displayName: identity.displayName,
            boundAt: identity.boundAt,
          }
        : null,
    });
  });

  routes.post("/link-code", deps.requireUser, async (c) => {
    if (!deps.enabled) {
      return c.json({ error: "当前部署尚未开启企业微信通道。" }, 400);
    }
    const connection = await deps.store.getConnection("wecom");
    if (!connection || connection.status === "disabled") {
      return c.json({ error: "管理员还没有接入企业微信应用。" }, 400);
    }
    const issued = await deps.store.createLinkCode({
      connectionId: connection.id,
      userId: c.var.actor.id,
    });
    return c.json({
      code: issued.code,
      command: `绑定 ${issued.code}`,
      expiresAt: issued.expiresAt,
      appName: connection.appName,
    });
  });

  routes.delete("/me", deps.requireUser, async (c) => {
    const connection = await deps.store.getConnection("wecom");
    if (connection) {
      await deps.store.unbindUser(connection.id, c.var.actor.id);
    }
    const bindings = await deps.deliveries.listBindings(c.var.actor.id);
    for (const binding of bindings) {
      if (binding.transport === "wecom") {
        await deps.deliveries.removeBinding(c.var.actor.id, binding.id);
      }
    }
    return c.body(null, 204);
  });

  return routes;
}

export function createWeComWebhookRoutes(deps: WeComWebhookDeps) {
  const routes = new Hono();
  const now = deps.now ?? Date.now;
  routes.use("*", bodyLimit({ maxSize: 256 * 1024 }));

  routes.get("/", async (c) => {
    if (!deps.enabled) return c.text("disabled", 404);
    const connection = await deps.store.getConnection("wecom");
    if (!connection || connection.status === "disabled") {
      return c.text("unavailable", 404);
    }
    const secret = await deps.resolveSecret();
    if (!secret) return c.text("unconfigured", 401);

    const signature = c.req.query("msg_signature") ?? "";
    const timestamp = c.req.query("timestamp") ?? "";
    const nonce = c.req.query("nonce") ?? "";
    const echostr = c.req.query("echostr") ?? "";

    if (
      !freshWeComTimestamp(timestamp, now()) ||
      !verifyWeComSignature({
        token: secret.token,
        timestamp,
        nonce,
        encrypt: echostr,
        signature,
      })
    ) {
      return c.text("invalid signature", 401);
    }

    try {
      const plain = decryptWeComMessage({
        encodingAesKey: secret.encodingAesKey,
        corpId: secret.corpId,
        encrypt: echostr,
      });
      return c.text(plain, 200);
    } catch (error) {
      if (error instanceof WeComCryptoError) {
        return c.text("decrypt failed", 401);
      }
      throw error;
    }
  });

  routes.post("/", async (c) => {
    if (!deps.enabled) return c.text("disabled", 404);
    const connection = await deps.store.getConnection("wecom");
    if (!connection || connection.status === "disabled") {
      return c.text("unavailable", 404);
    }
    const secret = await deps.resolveSecret();
    if (!secret) return c.text("unconfigured", 401);

    const signature = c.req.query("msg_signature") ?? "";
    const timestamp = c.req.query("timestamp") ?? "";
    const nonce = c.req.query("nonce") ?? "";
    const rawXml = await c.req.text();

    let outer: Record<string, string>;
    try {
      outer = parseWeComXml(rawXml);
    } catch {
      return c.text("invalid xml", 400);
    }
    const encrypt = outer.Encrypt ?? "";
    if (
      !encrypt ||
      !freshWeComTimestamp(timestamp, now()) ||
      !verifyWeComSignature({
        token: secret.token,
        timestamp,
        nonce,
        encrypt,
        signature,
      })
    ) {
      return c.text("invalid signature", 401);
    }

    let innerFields: Record<string, string>;
    try {
      const decryptedXml = decryptWeComMessage({
        encodingAesKey: secret.encodingAesKey,
        corpId: secret.corpId,
        encrypt,
      });
      innerFields = parseWeComXml(decryptedXml);
    } catch (error) {
      if (error instanceof WeComCryptoError) {
        return c.text("decrypt failed", 401);
      }
      throw error;
    }

    await deps.onXmlEvent(innerFields);
    return c.text("success", 200);
  });

  return routes;
}
