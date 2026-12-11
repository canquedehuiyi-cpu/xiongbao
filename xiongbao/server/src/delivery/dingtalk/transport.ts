import type { ChatConnection } from "../../db/schema/chat-apps";
import type { InteractiveCardTransport } from "../cards";
import type { ChatCardBuilder } from "../chat-app/engine";
import { createChatAppTransport } from "../chat-app/transport";
import type { ChatAppStore } from "../feishu/store";
import type { DingTalkAppCreds, DingTalkClient } from "./client";

/** 钉钉交互卡片发件箱传输层（复用通用 `createChatAppTransport`，路线图 T-12）。 */
export type DingTalkTransportDeps = {
  store: Pick<ChatAppStore, "getConnection" | "identityByPlatformUser">;
  resolveSecret(connection: ChatConnection): Promise<DingTalkAppCreds | null>;
  client: Pick<DingTalkClient, "sendText" | "sendCard" | "updateCard">;
  cards?: () => ChatCardBuilder | undefined;
  appUrl?: string | null;
};

export function createDingTalkTransport(
  deps: DingTalkTransportDeps,
): InteractiveCardTransport {
  return createChatAppTransport<DingTalkAppCreds>({
    platform: "dingtalk",
    store: deps.store,
    resolveSecret: deps.resolveSecret,
    sendText(creds, userId, text) {
      return deps.client.sendText({ ...creds, userId, text });
    },
    sendCard(creds, userId, card) {
      return deps.client.sendCard({ ...creds, userId, card });
    },
    updateCard(creds, outTrackId, card) {
      return deps.client.updateCard({ ...creds, outTrackId, card });
    },
    cards: deps.cards,
    appUrl: deps.appUrl,
  });
}
