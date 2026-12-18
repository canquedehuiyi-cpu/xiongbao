import type {
  ChatAppEngineDeps,
  ChatCardActionOutcome,
  ChatCardBuilder,
  NormalizedChatMessage,
} from "../chat-app/engine";
import { createChatAppEngine } from "../chat-app/engine";
import type { WeComAppSecret, WeComClient } from "./client";

/**
 * 企业微信入站 XML 消息与模板卡片按钮事件处理器（路线图 T-12）。
 *
 * - 启用 `compactTokens: true` 签发 `xbca2.` 紧凑加密令牌（严格 `<= 128` 字节，适配企业微信 `EventKey` 限制）；
 * - 卡片点击后：若返回 `resolvedCard` 且带 `ResponseCode`，立即调用 `update_template_card` 将卡片更新为
 *   无按钮已处理态；若为可重试提示或错误，则主动发送文字回执告知用户。
 */

export type WeComInboundDeps = Omit<
  ChatAppEngineDeps<WeComAppSecret>,
  "platform" | "compactTokens" | "sendText" | "sendCard" | "getUserDisplayName"
> & {
  client: Pick<
    WeComClient,
    "sendText" | "sendCard" | "updateCard" | "getUserDisplayName"
  >;
};

export function parseWeComMessageFields(
  fields: Record<string, string>,
): NormalizedChatMessage | null {
  const msgType = (fields.MsgType ?? "").trim().toLowerCase();
  if (!msgType || msgType === "event") return null;
  const platformUserId = (fields.FromUserName ?? "").trim();
  const msgId = (fields.MsgId ?? "").trim();
  const createTime = (fields.CreateTime ?? "").trim();
  const messageId =
    msgId || (createTime ? `${platformUserId}:${createTime}` : "");
  if (!platformUserId || !messageId) return null;
  const isText = msgType === "text";
  const text = isText ? (fields.Content ?? "").trim() : null;
  return {
    messageId,
    platformUserId,
    // 企业微信自建应用推送均为员工与应用的 1:1 单聊会话
    isPrivateChat: true,
    isText,
    text: text && text.length > 0 ? text : null,
    // CreateTime 是秒：同一秒里连发的几条再按并进来的先后排。
    sentAt: /^\d{1,12}$/.test(createTime) ? Number(createTime) * 1000 : null,
  };
}

export function parseWeComCardEventFields(fields: Record<string, string>): {
  platformUserId: string;
  actionToken: string;
  responseCode: string | null;
} | null {
  const msgType = (fields.MsgType ?? "").trim().toLowerCase();
  const event = (fields.Event ?? "").trim().toLowerCase();
  if (msgType !== "event" || event !== "template_card_event") return null;
  const platformUserId = (fields.FromUserName ?? "").trim();
  const actionToken = (fields.EventKey ?? "").trim();
  if (!platformUserId || !actionToken) return null;
  const responseCode = (fields.ResponseCode ?? "").trim() || null;
  return { platformUserId, actionToken, responseCode };
}

export function createWeComInbound(deps: WeComInboundDeps) {
  const engine = createChatAppEngine<WeComAppSecret>({
    ...deps,
    platform: "wecom",
    compactTokens: true,
    async sendText(creds, userId, text) {
      await deps.client.sendText({ ...creds, userId, text });
    },
    async sendCard(creds, userId, card) {
      await deps.client.sendCard({ ...creds, userId, card });
    },
    async getUserDisplayName(creds, userId) {
      return deps.client.getUserDisplayName({ ...creds, userId });
    },
  });

  return {
    async handleXmlEvent(
      fields: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<
      | { kind: "ignored" }
      | { kind: "message"; handled: boolean; duplicate?: boolean }
      | { kind: "card_action"; outcome: ChatCardActionOutcome }
    > {
      const cardEvent = parseWeComCardEventFields(fields);
      if (cardEvent) {
        const outcome = await engine.handleCardAction({
          platformUserId: cardEvent.platformUserId,
          actionToken: cardEvent.actionToken,
        });
        const connection = await deps.store.getConnection("wecom");
        const creds =
          connection && connection.status !== "disabled"
            ? await deps.resolveSecret(connection)
            : null;
        if (creds) {
          if (outcome.resolvedCard && cardEvent.responseCode) {
            try {
              await deps.client.updateCard({
                ...creds,
                responseCode: cardEvent.responseCode,
                card: outcome.resolvedCard,
              });
            } catch {
              // 卡片更新失败时补发一条简短结果回执，确保操作可见
              await deps.client
                .sendText({
                  ...creds,
                  userId: cardEvent.platformUserId,
                  text: outcome.resolvedCard.summary,
                })
                .catch(() => {});
            }
          } else if (outcome.resolvedCard?.summary || outcome.toast.content) {
            await deps.client
              .sendText({
                ...creds,
                userId: cardEvent.platformUserId,
                text: outcome.resolvedCard?.summary || outcome.toast.content,
              })
              .catch(() => {});
          }
        }
        return { kind: "card_action", outcome };
      }

      const message = parseWeComMessageFields(fields);
      if (!message) return { kind: "ignored" };
      const result = await engine.handleMessage(message, signal);
      return { kind: "message", ...result };
    },
    /** 后台处理消息失败时回告发消息的人（见 `delivery/inbound-tasks.ts`）；事件（含卡片点击）不回。 */
    async notifyMessageFailure(fields: Record<string, string>) {
      const message = parseWeComMessageFields(fields);
      if (message) await engine.notifyMessageFailure(message);
    },
    cards: engine.cards satisfies ChatCardBuilder,
  };
}
