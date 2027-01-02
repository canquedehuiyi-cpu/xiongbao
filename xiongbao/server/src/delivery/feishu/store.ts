import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import {
  type CredentialSecretReader,
  decryptCredentialForUse,
} from "../../credentials";
import type { Database } from "../../db/client";
import {
  type ChatAppPlatform,
  type ChatConnection,
  type ChatConnectionStatus,
  type ChatIdentity,
  type ChatLinkCode,
  type ChatReceiveMode,
  chatConnections,
  chatIdentities,
  chatLinkCodes,
} from "../../db/schema/chat-apps";
import { deliveryBindings } from "../../db/schema/delivery";
import { accessNotRevoked } from "../../tenant/access";
import { isPersonTenant, runAsTenant } from "../../tenant/context";
import { type FeishuAppSecret, parseFeishuSecretPayload } from "./client";

/**
 * 飞书 / 企业自建聊天应用存储层（路线图 T-11，并为 T-12 复用）。
 *
 * 租户隔离约束：
 * - `chat_connections` 为部署级行（`tenant_id = 'platform'`），仅在集中入口 `asStorePlatform` 内读写。
 * - `chat_identities` 与 `chat_link_codes` 为个人租户行；除入站识别发送者身份及原子兑现绑定码需跨帧查找外，
 *   本人读写（查自己绑定、签发绑定码、解绑、去重、记最近员工）全部在调用者本人租户帧内执行。
 */

export const CHAT_LINK_CODE_TTL_MS = 10 * 60 * 1000;
export const CHAT_SEEN_MESSAGES = 500;

export type RedeemLinkCodeResult =
  | { ok: true; identity: ChatIdentity }
  | { ok: false; reason: "invalid_or_expired" | "taken" };

export type ChatAppStore = {
  getConnection(platform: ChatAppPlatform): Promise<ChatConnection | null>;
  readConnectionSecretRaw(
    connection: Pick<ChatConnection, "credentialId">,
    credentials: CredentialSecretReader,
    encryptionKey: string,
  ): Promise<string | null>;
  readConnectionSecret(
    connection: Pick<ChatConnection, "credentialId">,
    credentials: CredentialSecretReader,
    encryptionKey: string,
  ): Promise<FeishuAppSecret | null>;
  upsertConnection(input: {
    platform: ChatAppPlatform;
    appId: string;
    appName: string | null;
    credentialId: string;
    receiveMode: ChatReceiveMode;
    status?: ChatConnectionStatus;
    lastConnectedAt?: Date | null;
  }): Promise<ChatConnection>;
  setConnectionStatus(
    connectionId: string,
    status: ChatConnectionStatus,
    lastError?: string | null,
    lastConnectedAt?: Date | null,
  ): Promise<ChatConnection | null>;
  deleteConnection(connectionId: string): Promise<void>;
  identityForUser(
    connectionId: string,
    userId: string,
  ): Promise<ChatIdentity | null>;
  identityByPlatformUser(
    connectionId: string,
    platformUserId: string,
  ): Promise<ChatIdentity | null>;
  createLinkCode(input: {
    connectionId: string;
    userId: string;
    ttlMs?: number;
  }): Promise<ChatLinkCode>;
  redeemLinkCode(input: {
    connectionId: string;
    platform: ChatAppPlatform;
    code: string;
    platformUserId: string;
    displayName?: string | null;
  }): Promise<RedeemLinkCodeResult>;
  /**
   * Spends a link code nobody redeemed, so it binds no one: one posted where others saw it (a group
   * chat). Whatever the code, it only ever names a code of this connection. Whether one was spent.
   */
  revokeLinkCode(input: {
    connectionId: string;
    code: string;
  }): Promise<boolean>;
  unbindUser(connectionId: string, userId: string): Promise<boolean>;
  setLastAgent(identityId: string, agentId: string | null): Promise<void>;
  claimMessage(identityId: string, messageId: string): Promise<boolean>;
  releaseMessage(identityId: string, messageId: string): Promise<void>;
};

class LinkConflictError extends Error {
  constructor(readonly reason: "invalid_or_expired" | "taken") {
    super(reason);
  }
}

export function createChatAppStore(
  database: Database,
  now: () => Date = () => new Date(),
): ChatAppStore {
  /**
   * 本文件唯一的 `platform` 帧入口（在 `tenant-invariants.test.ts` `SRC_DOORS` 备案为 1 处）：
   * 仅操作 `chat_connections`、`chat_identities`、`chat_link_codes` 三张表，绝不在此帧内执行
   * 对话、审批或任务等业务操作；找到身份后立刻切回该用户自己的租户帧。
   */
  const asStorePlatform = <T>(fn: () => Promise<T>): Promise<T> =>
    runAsTenant("platform", fn);

  async function readConnectionSecretRaw(
    connection: Pick<ChatConnection, "credentialId">,
    credentials: CredentialSecretReader,
    encryptionKey: string,
  ): Promise<string | null> {
    if (!connection.credentialId) return null;
    const credentialId = connection.credentialId;
    return asStorePlatform(async () => {
      try {
        return await decryptCredentialForUse(
          encryptionKey,
          credentials,
          credentialId,
        );
      } catch {
        return null;
      }
    });
  }

  return {
    async getConnection(platform) {
      return asStorePlatform(async () => {
        const [row] = await database
          .select()
          .from(chatConnections)
          .where(eq(chatConnections.platform, platform))
          .limit(1);
        return row ?? null;
      });
    },

    readConnectionSecretRaw,

    async readConnectionSecret(connection, credentials, encryptionKey) {
      const raw = await readConnectionSecretRaw(
        connection,
        credentials,
        encryptionKey,
      );
      if (!raw) return null;
      return parseFeishuSecretPayload(raw);
    },

    async upsertConnection(input) {
      return asStorePlatform(async () =>
        database.transaction(async (tx) => {
          const at = now();
          const existing = await tx
            .select()
            .from(chatConnections)
            .where(eq(chatConnections.platform, input.platform))
            .limit(1);
          const current = existing[0];
          if (current && current.appId === input.appId) {
            const [updated] = await tx
              .update(chatConnections)
              .set({
                appId: input.appId,
                appName: input.appName,
                credentialId: input.credentialId,
                receiveMode: input.receiveMode,
                status: input.status ?? "connected",
                lastError: null,
                lastConnectedAt: input.lastConnectedAt ?? at,
                updatedAt: at,
              })
              .where(eq(chatConnections.id, current.id))
              .returning();
            if (!updated) throw new Error("Failed to update chat connection");
            return updated;
          }
          // 更换 App ID 时旧应用的 open_id 与卡片令牌全部失效：删除关联 delivery_bindings 并级联清空旧绑定与绑定码
          if (current) {
            await tx
              .delete(deliveryBindings)
              .where(
                and(
                  sql`${deliveryBindings.transport} = ${current.platform}`,
                  eq(deliveryBindings.realm, current.id),
                ),
              );
            await tx
              .delete(chatConnections)
              .where(eq(chatConnections.id, current.id));
          }
          const [inserted] = await tx
            .insert(chatConnections)
            .values({
              id: `chatconn_${randomUUID()}`,
              tenantId: "platform",
              platform: input.platform,
              appId: input.appId,
              appName: input.appName,
              credentialId: input.credentialId,
              receiveMode: input.receiveMode,
              status: input.status ?? "connected",
              lastError: null,
              lastConnectedAt: input.lastConnectedAt ?? at,
              createdAt: at,
              updatedAt: at,
            })
            .returning();
          if (!inserted) throw new Error("Failed to create chat connection");
          return inserted;
        }),
      );
    },

    async setConnectionStatus(
      connectionId,
      status,
      lastError = null,
      lastConnectedAt,
    ) {
      return asStorePlatform(async () => {
        const at = now();
        const [updated] = await database
          .update(chatConnections)
          .set({
            status,
            lastError,
            ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
            updatedAt: at,
          })
          .where(eq(chatConnections.id, connectionId))
          .returning();
        return updated ?? null;
      });
    },

    async deleteConnection(connectionId) {
      await asStorePlatform(async () =>
        database.transaction(async (tx) => {
          const [existing] = await tx
            .select({ platform: chatConnections.platform })
            .from(chatConnections)
            .where(eq(chatConnections.id, connectionId))
            .limit(1);
          if (existing) {
            await tx
              .delete(deliveryBindings)
              .where(
                and(
                  sql`${deliveryBindings.transport} = ${existing.platform}`,
                  eq(deliveryBindings.realm, connectionId),
                ),
              );
          }
          await tx
            .delete(chatConnections)
            .where(eq(chatConnections.id, connectionId));
        }),
      );
    },

    async identityForUser(connectionId, userId) {
      const [row] = await database
        .select()
        .from(chatIdentities)
        .where(
          and(
            eq(chatIdentities.connectionId, connectionId),
            eq(chatIdentities.userId, userId),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async identityByPlatformUser(connectionId, platformUserId) {
      return asStorePlatform(async () => {
        const [row] = await database
          .select()
          .from(chatIdentities)
          .where(
            and(
              eq(chatIdentities.connectionId, connectionId),
              eq(chatIdentities.platformUserId, platformUserId),
            ),
          )
          .limit(1);
        return row ?? null;
      });
    },

    async createLinkCode(input) {
      const at = now();
      const code = `XB-${randomBytes(6).toString("hex").toUpperCase()}`;
      const expiresAt = new Date(
        at.getTime() + (input.ttlMs ?? CHAT_LINK_CODE_TTL_MS),
      );
      const [row] = await database
        .insert(chatLinkCodes)
        .values({
          code,
          tenantId: input.userId,
          connectionId: input.connectionId,
          userId: input.userId,
          expiresAt,
          createdAt: at,
        })
        .returning();
      if (!row) throw new Error("Failed to issue chat link code");
      return row;
    },

    async revokeLinkCode(input) {
      const normalized = input.code.trim().toUpperCase();
      if (!normalized) return false;
      // A deployment row's code, read and spent as the redeem below does: the sender may be anyone.
      const spent = await asStorePlatform(() =>
        database
          .update(chatLinkCodes)
          .set({ consumedAt: now() })
          .where(
            and(
              eq(chatLinkCodes.code, normalized),
              eq(chatLinkCodes.connectionId, input.connectionId),
              isNull(chatLinkCodes.consumedAt),
            ),
          )
          .returning({ code: chatLinkCodes.code }),
      );
      return spent.length > 0;
    },

    async redeemLinkCode(input) {
      const normalized = input.code.trim().toUpperCase();
      if (!normalized) return { ok: false, reason: "invalid_or_expired" };
      try {
        const identity = await asStorePlatform(async () =>
          database.transaction(async (tx) => {
            const at = now();
            const [claimed] = await tx
              .update(chatLinkCodes)
              .set({ consumedAt: at })
              .where(
                and(
                  eq(chatLinkCodes.code, normalized),
                  eq(chatLinkCodes.connectionId, input.connectionId),
                  isNull(chatLinkCodes.consumedAt),
                  gt(chatLinkCodes.expiresAt, at),
                  accessNotRevoked(chatLinkCodes.userId),
                ),
              )
              .returning();
            if (!claimed || !isPersonTenant(claimed.tenantId)) {
              throw new LinkConflictError("invalid_or_expired");
            }
            const [existingHolder] = await tx
              .select()
              .from(chatIdentities)
              .where(
                and(
                  eq(chatIdentities.connectionId, input.connectionId),
                  eq(chatIdentities.platformUserId, input.platformUserId),
                ),
              )
              .limit(1);
            if (existingHolder && existingHolder.userId !== claimed.userId) {
              throw new LinkConflictError("taken");
            }
            const [existingForUser] = await tx
              .select()
              .from(chatIdentities)
              .where(
                and(
                  eq(chatIdentities.connectionId, input.connectionId),
                  eq(chatIdentities.userId, claimed.userId),
                ),
              )
              .limit(1);
            if (existingForUser) {
              const switchedAccount =
                existingForUser.platformUserId !== input.platformUserId;
              if (switchedAccount) {
                await tx
                  .delete(deliveryBindings)
                  .where(
                    and(
                      eq(deliveryBindings.ownerUserId, claimed.userId),
                      sql`${deliveryBindings.transport} = ${input.platform}`,
                      eq(deliveryBindings.realm, input.connectionId),
                    ),
                  );
              }
              const [updated] = await tx
                .update(chatIdentities)
                .set({
                  platformUserId: input.platformUserId,
                  displayName: switchedAccount
                    ? (input.displayName ?? null)
                    : (input.displayName ?? existingForUser.displayName),
                  boundAt: at,
                  updatedAt: at,
                })
                .where(eq(chatIdentities.id, existingForUser.id))
                .returning();
              if (!updated) throw new Error("Failed to update chat identity");
              return updated;
            }
            const [inserted] = await tx
              .insert(chatIdentities)
              .values({
                id: `chatid_${randomUUID()}`,
                tenantId: claimed.tenantId,
                connectionId: input.connectionId,
                userId: claimed.userId,
                platform: input.platform,
                platformUserId: input.platformUserId,
                displayName: input.displayName ?? null,
                boundAt: at,
                updatedAt: at,
              })
              .returning();
            if (!inserted) throw new Error("Failed to insert chat identity");
            return inserted;
          }),
        );
        return { ok: true, identity };
      } catch (error) {
        if (error instanceof LinkConflictError) {
          return { ok: false, reason: error.reason };
        }
        throw error;
      }
    },

    async unbindUser(connectionId, userId) {
      const deleted = await database
        .delete(chatIdentities)
        .where(
          and(
            eq(chatIdentities.connectionId, connectionId),
            eq(chatIdentities.userId, userId),
          ),
        )
        .returning({ id: chatIdentities.id });
      return deleted.length > 0;
    },

    async setLastAgent(identityId, agentId) {
      await database
        .update(chatIdentities)
        .set({ lastAgentId: agentId, updatedAt: now() })
        .where(eq(chatIdentities.id, identityId));
    },

    async claimMessage(identityId, messageId) {
      const [row] = await database
        .update(chatIdentities)
        .set({
          recentMessageIds: sql`(array_append(${chatIdentities.recentMessageIds}, ${messageId}::text))[greatest(1, cardinality(${chatIdentities.recentMessageIds}) + 2 - ${CHAT_SEEN_MESSAGES}::integer):]`,
          updatedAt: now(),
        })
        .where(
          and(
            eq(chatIdentities.id, identityId),
            sql`not (${messageId}::text = any(${chatIdentities.recentMessageIds}))`,
          ),
        )
        .returning({ id: chatIdentities.id });
      return Boolean(row);
    },

    async releaseMessage(identityId, messageId) {
      await database
        .update(chatIdentities)
        .set({
          recentMessageIds: sql`array_remove(${chatIdentities.recentMessageIds}, ${messageId}::text)`,
        })
        .where(eq(chatIdentities.id, identityId));
    },
  };
}
