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
  type DingTalkClient,
  explainDingTalkErrorCode,
  parseDingTalkSecretPayload,
  serializeDingTalkSecretPayload,
} from "./client";

/**
 * 钉钉 Stream 通道管理接口与个人绑定接口（路线图 T-12）。
 *
 * - 管理端点（`/api/delivery/dingtalk/admin*`）：受 `requireAdmin` + `enforceAdminRole` +
 *   `DINGTALK_ADMIN_PATHS` 三重保护；响应仅返回非敏配置，绝不回传明文 `appSecret`。
 * - 个人端点（`/api/delivery/dingtalk/me`、`/link-code`）：仅操作调用者本人租户行。
 */

export const DINGTALK_CREDENTIAL_KEY_ID = "dingtalk:self_built_app";

const saveConnectionSchema = z.strictObject({
  appId: z.string().trim().min(1).max(128),
  appSecret: z.string().trim().min(1).max(256).optional(),
  robotCode: z.string().trim().max(128).optional(),
  cardTemplateId: z.string().trim().max(128).optional(),
});

export type DingTalkRoutesDeps = {
  enabled: boolean;
  store: ChatAppStore;
  credentials: Pick<
    CredentialStore,
    "create" | "rotate" | "revoke" | "findLiveByKey"
  > &
    CredentialSecretReader;
  encryptionKey: string;
  client: Pick<DingTalkClient, "probeApp" | "invalidateToken">;
  deliveries: Pick<DeliveryStore, "listBindings" | "removeBinding">;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  requireAdmin: MiddlewareHandler<{ Variables: AppVariables }>;
  onConnectionChanged?: (mode: "ws" | "stopped") => void;
};

export function createDingTalkRoutes(deps: DingTalkRoutesDeps) {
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
    return raw ? parseDingTalkSecretPayload(raw) : null;
  }

  routes.get("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json({ enabled: false, connection: null });
    }
    const connection = await deps.store.getConnection("dingtalk");
    if (!connection) {
      return c.json({ enabled: true, connection: null });
    }
    const secret = await readSecret(connection);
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
        robotCode: secret?.robotCode ?? null,
        hasCardTemplateId: Boolean(secret?.cardTemplateId),
      },
    });
  });

  routes.put("/admin", deps.requireAdmin, enforceAdminRole, async (c) => {
    if (!deps.enabled) {
      return c.json(
        { error: "当前部署未开启钉钉通道（DINGTALK_ENABLED）。" },
        400,
      );
    }
    let body: z.infer<typeof saveConnectionSchema>;
    try {
      body = saveConnectionSchema.parse(await c.req.json());
    } catch {
      return c.json({ error: "请填写有效的钉钉应用配置。" }, 400);
    }

    const existing = await deps.store.getConnection("dingtalk");
    const existingSecret = existing ? await readSecret(existing) : null;

    const appSecret = body.appSecret ?? existingSecret?.appSecret;
    if (!appSecret) {
      return c.json({ error: "首次接入必须填写 Client Secret。" }, 400);
    }
    const robotCode =
      body.robotCode !== undefined
        ? body.robotCode || undefined
        : existingSecret?.robotCode;
    const cardTemplateId =
      body.cardTemplateId !== undefined
        ? body.cardTemplateId || undefined
        : existingSecret?.cardTemplateId;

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
      return c.json({ error: explainDingTalkErrorCode(code) }, 400);
    }

    const payloadPlain = serializeDingTalkSecretPayload({
      appSecret,
      ...(robotCode ? { robotCode } : {}),
      ...(cardTemplateId ? { cardTemplateId } : {}),
    });

    const live = await deps.credentials.findLiveByKey({
      kind: "chat_app",
      provider: "dingtalk",
      keyId: DINGTALK_CREDENTIAL_KEY_ID,
      target: TEAM_TENANT,
    });
    const savedCred = live
      ? await deps.credentials.rotate({
          previousCredentialId: live.id,
          kind: "chat_app",
          provider: "dingtalk",
          keyId: DINGTALK_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: body.appId, receiveMode: "ws" },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        })
      : await deps.credentials.create({
          kind: "chat_app",
          provider: "dingtalk",
          keyId: DINGTALK_CREDENTIAL_KEY_ID,
          target: TEAM_TENANT,
          metadata: { appId: body.appId, receiveMode: "ws" },
          seal: (binding) =>
            sealCredential(deps.encryptionKey, binding, payloadPlain),
        });

    if (existing && existing.appId !== body.appId) {
      deps.client.invalidateToken(existing.appId);
    }
    deps.client.invalidateToken(body.appId);

    const saved = await deps.store.upsertConnection({
      platform: "dingtalk",
      appId: body.appId,
      appName,
      credentialId: savedCred.id,
      receiveMode: "ws",
      status: "connected",
      lastConnectedAt: new Date(),
    });
    deps.onConnectionChanged?.("ws");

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
        robotCode: robotCode ?? null,
        hasCardTemplateId: Boolean(cardTemplateId),
      },
    });
  });

  routes.post(
    "/admin/disable",
    deps.requireAdmin,
    enforceAdminRole,
    async (c) => {
      const existing = await deps.store.getConnection("dingtalk");
      if (!existing) {
        return c.json({ error: "当前没有已接入的钉钉应用。" }, 404);
      }
      deps.client.invalidateToken(existing.appId);
      const updated = await deps.store.setConnectionStatus(
        existing.id,
        "disabled",
        null,
      );
      deps.onConnectionChanged?.("stopped");
      return c.json({
        enabled: deps.enabled,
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
    const existing = await deps.store.getConnection("dingtalk");
    if (existing) {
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
    } else {
      deps.onConnectionChanged?.("stopped");
    }
    const live = await deps.credentials.findLiveByKey({
      kind: "chat_app",
      provider: "dingtalk",
      keyId: DINGTALK_CREDENTIAL_KEY_ID,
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
    const connection = await deps.store.getConnection("dingtalk");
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
      return c.json({ error: "当前部署尚未开启钉钉通道。" }, 400);
    }
    const connection = await deps.store.getConnection("dingtalk");
    if (!connection || connection.status === "disabled") {
      return c.json({ error: "管理员还没有接入钉钉应用。" }, 400);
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
    const connection = await deps.store.getConnection("dingtalk");
    if (connection) {
      await deps.store.unbindUser(connection.id, c.var.actor.id);
    }
    const bindings = await deps.deliveries.listBindings(c.var.actor.id);
    for (const binding of bindings) {
      if (binding.transport === "dingtalk") {
        await deps.deliveries.removeBinding(c.var.actor.id, binding.id);
      }
    }
    return c.body(null, 204);
  });

  return routes;
}
