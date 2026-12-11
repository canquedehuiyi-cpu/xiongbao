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
import type { DeliveryStore } from "../store";
import { DeliveryProviderError } from "../types";
import {
  explainFeishuErrorCode,
  type FeishuAppSecret,
  type FeishuClient,
  serializeFeishuSecretPayload,
} from "./client";
import type { FeishuCardCallbackResponse } from "./inbound";
import type { ChatAppStore } from "./store";
import {
  FeishuWebhookAuthError,
  verifyAndDecodeFeishuWebhook,
} from "./webhook";

/**
 * 飞书通道管理接口、个人绑定接口与验签 Webhook 接口（路线图 T-11）。
 *
 * - 管理端点（`/api/delivery/feishu/admin*`）：仅管理员可访问（受 `requireAdmin` + `FEISHU_ADMIN_PATHS` 双重保护）；
 *   响应仅返回 `appId`、`appName`、`receiveMode`、`status`、`hasEncryptKey`、`hasVerificationToken`，绝不回传明文密钥。
 * - 个人端点（`/api/delivery/feishu/me`、`/link-code`）：仅操作调用者本人行。
 * - Webhook 端点（`/api/delivery/webhooks/feishu`）：先按 `verifyAndDecodeFeishuWebhook` 验签/解密再分发，
 *   任何未配置签名密钥或校验失败的请求直接 401 拒绝。
 */

export const FEISHU_CREDENTIAL_KEY_ID = "feishu:self_built_app";

const saveConnectionSchema = z.strictObject({
  appId: z.string().trim().min(1).max(128),
  appSecret: z.string().trim().min(1).max(256).optional(),
  receiveMode: z.enum(["ws", "webhook"]).default("ws"),
  encryptKey: z.string().trim().max(256).optional(),
  verificationToken: z.string().trim().max(256).optional(),
});

export type FeishuRoutesDeps = {
  enabled: boolean;
  store: ChatAppStore;
  credentials: Pick<
    CredentialStore,
    "create" | "rotate" | "revoke" | "findLiveByKey"
  > &
    CredentialSecretReader;
  encryptionKey: string;
  client: Pick<FeishuClient, "probeApp" | "invalidateToken">;
  deliveries: Pick<DeliveryStore, "listBindings" | "removeBinding">;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  requireAdmin: MiddlewareHandler<{ Variables: AppVariables }>;
  onConnectionChanged?: (mode: "ws" | "webhook" | "stopped") => void;
};

export type FeishuWebhookDeps = {
  enabled: boolean;
  store: Pick<ChatAppStore, "getConnection">;
  resolveSecret(): Promise<FeishuAppSecret | null>;
  onMessage(payload: Record<string, unknown>): Promise<unknown>;
  onCardAction(
    payload: Record<string, unknown>,
  ): Promise<FeishuCardCallbackResponse>;
};

export function createFeishuRoutes(deps: FeishuRoutesDeps) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", bodyLimit({ maxSize: 64 * 1024 }));

  const enforceAdminRole: MiddlewareHandler<{
    Variables: AppVariables;
  }> = async (c, next) => {
    const denied = requireAdmin(c);
    if (denied) return denied;
    await next();
  };

  routes.get("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json({ enabled: false, connection: null });
    }
    const connection = await deps.store.getConnection("feishu");
    if (!connection) {
      return c.json({ enabled: true, connection: null });
    }
    const secret = await deps.store.readConnectionSecret(
      connection,
      deps.credentials,
      deps.encryptionKey,
    );
    return c.json({
      enabled: true,
      connection: {
        id: connection.id,
        appId: connection.appId,
        appName: connection.appName,
        receiveMode: connection.receiveMode,
        status: connection.status,
        lastError: connection.lastError,
        lastConnectedAt: connection.lastConnectedAt,
        hasEncryptKey: Boolean(secret?.encryptKey),
        hasVerificationToken: Boolean(secret?.verificationToken),
      },
    });
  });

  routes.put("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json(
        { error: "当前部署未开启飞书通道（FEISHU_ENABLED）。" },
        400,
      );
    }
    let body: z.infer<typeof saveConnectionSchema>;
    try {
      body = saveConnectionSchema.parse(await c.req.json());
    } catch {
      return c.json({ error: "请填写有效的飞书应用配置。" }, 400);
    }

    const existing = await deps.store.getConnection("feishu");
    const existingSecret = existing
      ? await deps.store.readConnectionSecret(
          existing,
          deps.credentials,
          deps.encryptionKey,
        )
      : null;

    const appSecret = body.appSecret ?? existingSecret?.appSecret;
    if (!appSecret) {
      return c.json({ error: "首次接入必须填写 App Secret。" }, 400);
    }
    const encryptKey =
      body.encryptKey !== undefined
        ? body.encryptKey || undefined
        : existingSecret?.encryptKey;
    const verificationToken =
      body.verificationToken !== undefined
        ? body.verificationToken || undefined
        : existingSecret?.verificationToken;

    if (body.receiveMode === "webhook" && !encryptKey && !verificationToken) {
      return c.json(
        {
          error:
            "使用 Webhook 回调模式时，请至少配置 Encrypt Key 或 Verification Token 用于回调验签。",
        },
        400,
      );
    }

    let appName: string | null = null;
    try {
      const probed = await deps.client.probeApp({
        appId: body.appId,
        appSecret,
      });
      appName = probed.appName;
    } catch (error) {
      const code =
        error instanceof DeliveryProviderError ? error.code : "unknown";
      return c.json({ error: explainFeishuErrorCode(code) }, 400);
    }

    const payloadPlain = serializeFeishuSecretPayload({
      appSecret,
      ...(encryptKey ? { encryptKey } : {}),
      ...(verificationToken ? { verificationToken } : {}),
    });

    const live = await deps.credentials.findLiveByKey({
      kind: "chat_app",
      provider: "feishu",
      keyId: FEISHU_CREDENTIAL_KEY_ID,
      target: TEAM_TENANT,
    });
    const savedCred = live
      ? await deps.credentials.rotate({
          previousCredentialId: live.id,
          kind: "chat_app",
          provider: "feishu",
          keyId: FEISHU_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: body.appId, receiveMode: body.receiveMode },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        })
      : await deps.credentials.create({
          kind: "chat_app",
          provider: "feishu",
          keyId: FEISHU_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: body.appId, receiveMode: body.receiveMode },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        });

    if (existing && existing.appId !== body.appId) {
      deps.client.invalidateToken(existing.appId);
    }
    const saved = await deps.store.upsertConnection({
      platform: "feishu",
      appId: body.appId,
      appName,
      credentialId: savedCred.id,
      receiveMode: body.receiveMode,
      status: "connected",
      lastConnectedAt: new Date(),
    });
    deps.onConnectionChanged?.(body.receiveMode);

    return c.json({
      enabled: true,
      connection: {
        id: saved.id,
        appId: saved.appId,
        appName: saved.appName,
        receiveMode: saved.receiveMode,
        status: saved.status,
        lastError: saved.lastError,
        lastConnectedAt: saved.lastConnectedAt,
        hasEncryptKey: Boolean(encryptKey),
        hasVerificationToken: Boolean(verificationToken),
      },
    });
  });

  routes.post(
    "/admin/disable",
    deps.requireAdmin,
    enforceAdminRole,
    async (c) => {
      const existing = await deps.store.getConnection("feishu");
      if (!existing)
        return c.json({ error: "当前没有已接入的飞书应用。" }, 404);
      deps.client.invalidateToken(existing.appId);
      const updated = await deps.store.setConnectionStatus(
        existing.id,
        "disabled",
        null,
      );
      deps.onConnectionChanged?.("stopped");
      return c.json({
        connection: updated
          ? {
              id: updated.id,
              appId: updated.appId,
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
    const existing = await deps.store.getConnection("feishu");
    if (!existing) return c.body(null, 204);
    deps.client.invalidateToken(existing.appId);
    deps.onConnectionChanged?.("stopped");
    if (existing.credentialId) {
      await deps.credentials.revoke(
        existing.credentialId,
        undefined,
        TEAM_TENANT,
      );
    }
    await deps.store.deleteConnection(existing.id);
    return c.body(null, 204);
  });

  routes.get("/me", deps.requireUser, async (c) => {
    if (!deps.enabled) {
      return c.json({ available: false, appName: null, bound: null });
    }
    const connection = await deps.store.getConnection("feishu");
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
      return c.json({ error: "当前部署没有开启飞书。" }, 400);
    }
    const connection = await deps.store.getConnection("feishu");
    if (!connection || connection.status === "disabled") {
      return c.json({ error: "管理员还没有接入飞书应用。" }, 400);
    }
    const issued = await deps.store.createLinkCode({
      connectionId: connection.id,
      userId: c.var.actor.id,
    });
    return c.json({
      code: issued.code,
      expiresAt: issued.expiresAt,
      command: `绑定 ${issued.code}`,
    });
  });

  routes.delete("/me", deps.requireUser, async (c) => {
    const connection = await deps.store.getConnection("feishu");
    if (connection) {
      await deps.store.unbindUser(connection.id, c.var.actor.id);
    }
    const bindings = await deps.deliveries.listBindings(c.var.actor.id);
    for (const binding of bindings) {
      if (binding.transport === "feishu") {
        await deps.deliveries.removeBinding(c.var.actor.id, binding.id);
      }
    }
    return c.body(null, 204);
  });

  return routes;
}

export function createFeishuWebhookRoutes(deps: FeishuWebhookDeps) {
  const routes = new Hono();
  routes.use("*", bodyLimit({ maxSize: 256 * 1024 }));

  routes.post("/", async (c) => {
    if (!deps.enabled) {
      return c.json({ error: "Feishu channel disabled" }, 404);
    }
    const connection = await deps.store.getConnection("feishu");
    if (
      !connection ||
      connection.status === "disabled" ||
      connection.receiveMode !== "webhook"
    ) {
      return c.json({ error: "Feishu webhook inactive" }, 404);
    }
    const secret = await deps.resolveSecret();
    if (!secret) {
      return c.json(
        { error: "Feishu webhook authentication unavailable" },
        401,
      );
    }
    const rawBody = await c.req.text();
    let payload: Record<string, unknown>;
    try {
      payload = verifyAndDecodeFeishuWebhook({
        headers: c.req.raw.headers,
        rawBody,
        encryptKey: secret.encryptKey,
        verificationToken: secret.verificationToken,
      });
    } catch (error) {
      if (error instanceof FeishuWebhookAuthError) {
        return c.json({ error: error.message }, 401);
      }
      throw error;
    }

    if (
      payload.type === "url_verification" &&
      typeof payload.challenge === "string"
    ) {
      return c.json({ challenge: payload.challenge });
    }

    const header =
      payload.header &&
      typeof payload.header === "object" &&
      !Array.isArray(payload.header)
        ? (payload.header as Record<string, unknown>)
        : undefined;
    const eventType =
      typeof header?.event_type === "string" ? header.event_type : "";

    if (
      eventType === "card.action.trigger" ||
      (payload.action && typeof payload.action === "object")
    ) {
      const reply = await deps.onCardAction(payload);
      return c.json(reply);
    }
    if (eventType === "im.message.receive_v1") {
      await deps.onMessage(payload);
      return c.json({ ok: true });
    }
    return c.json({ ok: true });
  });

  return routes;
}
