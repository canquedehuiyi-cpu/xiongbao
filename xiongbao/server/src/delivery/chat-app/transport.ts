import type {
  ChatAppPlatform,
  ChatConnection,
} from "../../db/schema/chat-apps";
import {
  type InteractiveCard,
  type InteractiveCardTransport,
  personImLabel,
} from "../cards";
import type { ChatAppStore } from "../feishu/store";
import {
  DeliveryProviderError,
  DeliveryRefusedError,
  readWechatPromptRef,
} from "../types";
import type { ChatCardBuilder } from "./engine";

/**
 * 通用企业 IM 交互卡片发件箱传输层工厂（实现 `InteractiveCardTransport`，路线图 T-11 / T-12）。
 *
 * - 统一承载连接状态检查、目标平台用户归属校验（防跨租户误投）、审批 / 交付 / 逾期 / 每日清点
 *   自动升格为平台卡片、已处理跳过与普通回复 `【员工名】` 署名。
 */

export type ChatAppTransportDeps<TCreds> = {
  platform: ChatAppPlatform;
  store: Pick<ChatAppStore, "getConnection" | "identityByPlatformUser">;
  resolveSecret(connection: ChatConnection): Promise<TCreds | null>;
  sendText(
    creds: TCreds,
    platformUserId: string,
    text: string,
  ): Promise<{ messageId: string }>;
  sendCard(
    creds: TCreds,
    platformUserId: string,
    card: InteractiveCard,
  ): Promise<{ messageId: string }>;
  updateCard?(
    creds: TCreds,
    messageId: string,
    card: InteractiveCard,
  ): Promise<void>;
  cards?: () => ChatCardBuilder | undefined;
  appUrl?: string | null;
};

function boardLink(base: string | null | undefined): string | null {
  const trimmed = base?.trim();
  if (!trimmed) return null;
  return `${trimmed.replace(/\/+$/, "")}/tasks`;
}

export function createChatAppTransport<TCreds>(
  deps: ChatAppTransportDeps<TCreds>,
): InteractiveCardTransport {
  const label = personImLabel(deps.platform);

  async function activeCreds(): Promise<{
    connection: ChatConnection;
    creds: TCreds;
  }> {
    const connection = await deps.store.getConnection(deps.platform);
    if (!connection || connection.status === "disabled") {
      throw new DeliveryRefusedError(`${label}应用未接入或已停用。`);
    }
    const creds = await deps.resolveSecret(connection);
    if (!creds) {
      throw new DeliveryProviderError(deps.platform, "missing_credentials");
    }
    return { connection, creds };
  }

  async function sendCard(input: {
    id: string;
    address: string;
    card: InteractiveCard;
  }): Promise<{ id: string; status: "queued" | "sent"; note?: string }> {
    const { creds } = await activeCreds();
    const { messageId } = await deps.sendCard(creds, input.address, input.card);
    return { id: messageId || `${deps.platform}-${input.id}`, status: "sent" };
  }

  return {
    supportsInteractiveCards: true,

    sendCard,

    ...(deps.updateCard
      ? {
          async updateCard(input: {
            messageId: string;
            card: InteractiveCard;
          }) {
            const { creds } = await activeCreds();
            await deps.updateCard?.(creds, input.messageId, input.card);
          },
        }
      : {}),

    async send(input) {
      const { connection, creds } = await activeCreds();
      const context = input.context;
      const identity = await deps.store.identityByPlatformUser(
        connection.id,
        input.address,
      );
      if (!identity || (context && identity.userId !== context.ownerUserId)) {
        throw new DeliveryRefusedError(`${label}账号已解绑或不属于这个人。`);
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
              id: `${deps.platform}-${input.id}-settled`,
              status: "sent",
              note: `审批已在别处处理，没有发到${label}。`,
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
                id: `${deps.platform}-${input.id}-settled`,
                status: "sent",
                note: `这件活已在别处处理，没有发到${label}。`,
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
      const { messageId } = await deps.sendText(creds, input.address, text);
      return {
        id: messageId || `${deps.platform}-${input.id}`,
        status: "sent",
      };
    },
  };
}
