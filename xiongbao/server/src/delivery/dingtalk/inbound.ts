import type {
  ChatAppEngineDeps,
  ChatCardBuilder,
  NormalizedCardAction,
  NormalizedChatMessage,
} from "../chat-app/engine";
import { createChatAppEngine } from "../chat-app/engine";
import { type DingTalkCardData, renderDingTalkCardData } from "./cards";
import type { DingTalkAppCreds, DingTalkClient } from "./client";

/**
 * 钉钉 Stream 入站消息与交互卡片按钮回调处理器（路线图 T-12）。
 *
 * 复用 `delivery/chat-app/engine.ts` 的租户隔离、去重、派活、审批与任务闭环逻辑，
 * 本文件仅负责钉钉 Stream 载荷解析与卡片回执格式化。
 */

export type DingTalkCardCallbackResponse = {
  toast: { type: "info" | "success" | "error"; content: string };
  cardUpdateOptions?: { updateCardDataByKey: boolean };
  cardData?: DingTalkCardData;
};

export type DingTalkInboundDeps = Omit<
  ChatAppEngineDeps<DingTalkAppCreds>,
  "platform" | "sendText" | "sendCard" | "getUserDisplayName"
> & {
  client: Pick<DingTalkClient, "sendText" | "sendCard" | "getUserDisplayName">;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** 钉钉的 `createAt`（毫秒，数字或数字字符串）；认不出就不写。 */
function epochMs(value: unknown): number | null {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0
    ? parsed
    : null;
}

export function parseDingTalkMessagePayload(
  payload: Record<string, unknown>,
): NormalizedChatMessage | null {
  const messageId = asString(payload.msgId)?.trim();
  const platformUserId =
    asString(payload.senderStaffId)?.trim() ||
    asString(payload.senderId)?.trim();
  if (!messageId || !platformUserId) return null;

  const conversationType = String(payload.conversationType ?? "").trim();
  const isPrivateChat = conversationType === "1";
  const msgtype = asString(payload.msgtype)?.trim() ?? "";
  const textObj = isRecord(payload.text) ? payload.text : undefined;
  const rawText =
    msgtype === "text" ? (asString(textObj?.content)?.trim() ?? null) : null;

  return {
    messageId,
    platformUserId,
    isPrivateChat,
    isText: msgtype === "text",
    text: rawText && rawText.length > 0 ? rawText : null,
    sentAt: epochMs(payload.createAt),
  };
}

export function parseDingTalkCardActionPayload(
  payload: Record<string, unknown>,
): NormalizedCardAction | null {
  const platformUserId =
    asString(payload.userId)?.trim() || asString(payload.senderStaffId)?.trim();
  if (!platformUserId) return null;

  let contentObj: Record<string, unknown> | undefined;
  if (typeof payload.content === "string") {
    try {
      const parsed: unknown = JSON.parse(payload.content);
      if (isRecord(parsed)) contentObj = parsed;
    } catch {
      return null;
    }
  } else if (isRecord(payload.content)) {
    contentObj = payload.content;
  }
  const privateData = isRecord(contentObj?.cardPrivateData)
    ? contentObj.cardPrivateData
    : contentObj;
  const params = isRecord(privateData?.params)
    ? privateData.params
    : privateData;
  const actionToken = asString(params?.xb_action)?.trim();
  if (!actionToken) return null;

  const formValue: Record<string, string> = {};
  if (isRecord(params)) {
    for (const [key, val] of Object.entries(params)) {
      if (key !== "xb_action" && typeof val === "string") {
        formValue[key] = val;
      }
    }
  }
  return { platformUserId, actionToken, formValue };
}

export function createDingTalkInbound(deps: DingTalkInboundDeps) {
  const engine = createChatAppEngine<DingTalkAppCreds>({
    ...deps,
    platform: "dingtalk",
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
    async handleMessageEvent(
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      const parsed = parseDingTalkMessagePayload(payload);
      if (!parsed) return { handled: false };
      return engine.handleMessage(parsed, signal);
    },
    /** 后台处理失败时回告发消息的人（见 `delivery/inbound-tasks.ts`）。 */
    async notifyMessageFailure(payload: Record<string, unknown>) {
      const parsed = parseDingTalkMessagePayload(payload);
      if (parsed) await engine.notifyMessageFailure(parsed);
    },
    async handleCardAction(
      payload: Record<string, unknown>,
    ): Promise<DingTalkCardCallbackResponse> {
      const parsed = parseDingTalkCardActionPayload(payload);
      if (!parsed) {
        return { toast: { type: "error", content: "无效的卡片操作。" } };
      }
      const outcome = await engine.handleCardAction(parsed);
      if (!outcome.resolvedCard && outcome.toast.content) {
        const connection = await deps.store.getConnection("dingtalk");
        const creds =
          connection && connection.status !== "disabled"
            ? await deps.resolveSecret(connection)
            : null;
        if (creds) {
          await deps.client
            .sendText({
              ...creds,
              userId: parsed.platformUserId,
              text: outcome.toast.content,
            })
            .catch(() => {});
        }
      }
      return {
        toast: outcome.toast,
        ...(outcome.resolvedCard
          ? {
              cardUpdateOptions: { updateCardDataByKey: true },
              cardData: renderDingTalkCardData(outcome.resolvedCard),
            }
          : {}),
      };
    },
    cards: engine.cards satisfies ChatCardBuilder,
  };
}
