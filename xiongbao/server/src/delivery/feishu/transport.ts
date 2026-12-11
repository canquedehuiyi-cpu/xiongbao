import type { ChatConnection } from "../../db/schema/chat-apps";
import type { InteractiveCard, InteractiveCardTransport } from "../cards";
import {
  DeliveryProviderError,
  DeliveryRefusedError,
  readWechatPromptRef,
} from "../types";
import { renderFeishuCard } from "./cards";
import type { FeishuClient } from "./client";
import type { FeishuCardBuilder } from "./inbound";
import type { ChatAppStore } from "./store";

/**
 * 飞书交互卡片发件箱传输层（实现 `InteractiveCardTransport`，路线图 T-11）。
 *
 * - 审批、交付待验收、逾期提醒、开工/收工清点自动升级为飞书交互卡片发出；
 *   普通对话回复与提问按文本发出并带 `【员工名】` 前缀。
 * - 发送前强制核验目标 `open_id` 确实归属 `context.ownerUserId`，防止跨租户误投。
 * - 审批或待验收任务若在别处已处理完毕，直接记 `sent` 并写明原因，不向用户重复推卡。
 */

export type FeishuTransportDeps = {
  store: Pick<ChatAppStore, "getConnection" | "identityByPlatformUser">;
  resolveSecret(
    connection: ChatConnection,
  ): Promise<{ appId: string; appSecret: string } | null>;
  client: Pick<FeishuClient, "sendText" | "sendCard" | "updateCard">;
  cards?: () => FeishuCardBuilder | undefined;
  appUrl?: string | null;
};

function boardLink(base: string | null | undefined): string | null {
  const trimmed = base?.trim();
  if (!trimmed) return null;
  return `${trimmed.replace(/\/+$/, "")}/tasks`;
}

export function createFeishuTransport(
  deps: FeishuTransportDeps,
): InteractiveCardTransport {
  async function activeCreds(): Promise<{
    connection: ChatConnection;
    creds: { appId: string; appSecret: string };
  }> {
    const connection = await deps.store.getConnection("feishu");
    if (!connection || connection.status === "disabled") {
      throw new DeliveryRefusedError("飞书应用未接入或已停用。");
    }
    const creds = await deps.resolveSecret(connection);
    if (!creds) {
      throw new DeliveryProviderError("feishu", "missing_credentials");
    }
    return { connection, creds };
  }

  async function sendCard(input: {
    id: string;
    address: string;
    card: InteractiveCard;
  }): Promise<{ id: string; status: "queued" | "sent"; note?: string }> {
    const { creds } = await activeCreds();
    const { messageId } = await deps.client.sendCard({
      ...creds,
      openId: input.address,
      card: renderFeishuCard(input.card),
    });
    return { id: messageId || `feishu-${input.id}`, status: "sent" };
  }

  return {
    supportsInteractiveCards: true,

    sendCard,

    async updateCard(input) {
      const { creds } = await activeCreds();
      await deps.client.updateCard({
        ...creds,
        messageId: input.messageId,
        card: renderFeishuCard(input.card),
      });
    },

    async send(input) {
      const { connection, creds } = await activeCreds();
      const context = input.context;
      const identity = await deps.store.identityByPlatformUser(
        connection.id,
        input.address,
      );
      if (!identity || (context && identity.userId !== context.ownerUserId)) {
        throw new DeliveryRefusedError("飞书账号已解绑或不属于这个人。");
      }

      const builder = deps.cards?.();
      if (context && builder) {
        if (context.kind === "approval" && context.requestId) {
          const card = await builder.buildApprovalCard(
            connection.id,
            context.ownerUserId,
            context.requestId,
          );
          if (!card) {
            return {
              id: `feishu-${input.id}-settled`,
              status: "sent",
              note: "审批已在别处处理，没有发到飞书。",
            };
          }
          return sendCard({ id: input.id, address: input.address, card });
        }

        const promptRef = readWechatPromptRef(context.requestId);
        if (context.kind === "overdue" && promptRef) {
          if (promptRef.kind === "handin") {
            const card = await builder.buildHandinCard(
              connection.id,
              context.ownerUserId,
              promptRef.ref,
            );
            if (!card) {
              return {
                id: `feishu-${input.id}-settled`,
                status: "sent",
                note: "这件活已在别处处理，没有发到飞书。",
              };
            }
            return sendCard({ id: input.id, address: input.address, card });
          }
          const card = await builder.buildOverdueCard(
            connection.id,
            context.ownerUserId,
            promptRef.ref,
          );
          if (card) {
            return sendCard({ id: input.id, address: input.address, card });
          }
        }
      }

      if (
        context &&
        (context.kind === "briefing" || context.kind === "attention")
      ) {
        const lines = input.text.split("\n");
        const title =
          lines[0]?.trim() ||
          (context.kind === "briefing" ? "每日工作清点" : "提醒事项");
        const body =
          lines.length > 1 ? lines.slice(1).join("\n").trim() : input.text;
        return sendCard({
          id: input.id,
          address: input.address,
          card: {
            kind: "briefing",
            title,
            body,
            boardUrl: boardLink(deps.appUrl),
          },
        });
      }

      let text = input.text;
      if (
        input.sender &&
        context &&
        (context.kind === "reply" || context.kind === "question")
      ) {
        text = `【${input.sender.name}】${text}`;
      }
      const { messageId } = await deps.client.sendText({
        ...creds,
        openId: input.address,
        text,
      });
      return { id: messageId || `feishu-${input.id}`, status: "sent" };
    },
  };
}
