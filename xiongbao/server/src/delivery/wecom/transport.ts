import type { ChatConnection } from "../../db/schema/chat-apps";
import type { InteractiveCardTransport } from "../cards";
import type { ChatCardBuilder } from "../chat-app/engine";
import { createChatAppTransport } from "../chat-app/transport";
import type { ChatAppStore } from "../feishu/store";
import type { WeComAppSecret, WeComClient } from "./client";

/** 企业微信模板卡片发件箱传输层（复用通用 `createChatAppTransport`，路线图 T-12）。 */
export type WeComTransportDeps = {
  store: Pick<ChatAppStore, "getConnection" | "identityByPlatformUser">;
  resolveSecret(connection: ChatConnection): Promise<WeComAppSecret | null>;
  client: Pick<WeComClient, "sendText" | "sendCard">;
  cards?: () => ChatCardBuilder | undefined;
  appUrl?: string | null;
};

export function createWeComTransport(
  deps: WeComTransportDeps,
): InteractiveCardTransport {
  return createChatAppTransport<WeComAppSecret>({
    platform: "wecom",
    store: deps.store,
    resolveSecret: deps.resolveSecret,
    sendText(creds, userId, text) {
      return deps.client.sendText({ ...creds, userId, text });
    },
    sendCard(creds, userId, card) {
      return deps.client.sendCard({ ...creds, userId, card });
    },
    cards: deps.cards,
    appUrl: deps.appUrl,
  });
}
