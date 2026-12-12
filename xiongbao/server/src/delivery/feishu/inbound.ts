import { and, eq } from "drizzle-orm";
import { approvalViaName } from "../../../../shared/approval-via";
import { approvalPhrase } from "../../../../shared/tool-name";
import { acpCardOf } from "../../agents/acp/permissions";
import type { AgentProfileStore } from "../../agents/profile-store";
import type { AgentActor, AgentProfile } from "../../agents/profile-types";
import {
  type ApprovalDecision,
  ApprovalForbiddenError,
  ApprovalNotFoundError,
  type ApprovalRecord,
  ApprovalRefusedError,
  type ApprovalVia,
  afterChinese,
  offersStandingRule,
} from "../../approvals/types";
import { productName, shortName } from "../../brand";
import type { ChannelStore } from "../../channels/routes";
import type { Database } from "../../db/client";
import {
  channels,
  intelligenceChannelMappings,
  tasks,
  users,
} from "../../db/schema";
import type { ChatConnection, ChatIdentity } from "../../db/schema/chat-apps";
import type { CardTurns } from "../../tasks/card-turns";
import type { Delivery } from "../../tasks/delivery";
import { DEFAULT_TIME_ZONE } from "../../tasks/delivery-tools";
import { clockOf, dueRefusalText } from "../../tasks/due-time";
import type { NudgeRuns } from "../../tasks/nudge-run";
import { returnTaskWithReason } from "../../tasks/return-task";
import { isPersonTenant, runAsTenant } from "../../tenant/context";
import type {
  ApprovalCard,
  CardActionSigner,
  HandinCard,
  OverdueCard,
  PickAgentCard,
  ResolvedCard,
} from "../cards";
import {
  deliverAfterTurn,
  INBOUND_FAILED_TEXT,
  type InboundTaskLog,
} from "../inbound-tasks";
import type { DeliveryRouter } from "../router";
import type { DeliveryScopeResolver } from "../routes";
import type { DeliveryStore } from "../store";
import { DeliveryRefusedError } from "../types";
import { readLaterTime } from "../wechat/when";
import { type FeishuCardJson, renderFeishuCard } from "./cards";
import type { FeishuClient } from "./client";
import type { ChatAppStore } from "./store";

/**
 * 飞书入站事件与交互卡片按钮回调处理器（路线图 T-11）。
 *
 * - 支持 WebSocket 长连接与验签 Webhook 双入口共用同一套业务处理。
 * - 安全边界：
 *   1. 发送者只采信事件中验签/长连接鉴权后的结构化 `open_id`。
 *   2. 群聊默认拒答并引导私聊，防止跨成员权限与共享边界泄露。
 *   3. 识别绑定身份后立刻校验 `isPersonTenant(identity.tenantId)` 并切入 `runAsTenant(identity.tenantId, ...)`；
 *      所有对话、审批、任务操作均只在该本人帧中执行。
 *   4. 卡片按钮令牌经 AES-256-GCM 解封并校验 `connectionId` 与 `ownerUserId`；审批统一经
 *      `approvals.decide(..., "feishu")`（复用单次执行原子锁与底线规则），底线操作绝不放行 `allow_conversation`。
 *   5. 入站消息经 `claimMessage` 持久去重（并在未入收件箱前的异常处 `releaseMessage`），杜绝重复派活。
 */

const PICK_LIMIT = 5;
const PICK_TOKEN_TTL_MS = 10 * 60 * 1000;
const RETURN_REASON_CHARS = 500;
const AFTER_NAME = /^[\s,，:：、]+/u;
const LINK_COMMAND = /^(?:绑定|link)[\s:：]+([A-Za-z0-9_-]{6,64})$/iu;

export type FeishuParsedMessage = {
  eventId: string | null;
  messageId: string;
  openId: string;
  chatType: string;
  messageType: string;
  text: string | null;
};

export type FeishuParsedCardAction = {
  openId: string;
  actionToken: string;
  formValue: Record<string, string>;
};

export type FeishuInboundDeps = {
  /** 回发阶段失败的日志（默认写 stderr），测试可注入。 */
  log?: InboundTaskLog;
  database?: Database;
  store: Pick<
    ChatAppStore,
    | "getConnection"
    | "identityByPlatformUser"
    | "redeemLinkCode"
    | "setLastAgent"
    | "claimMessage"
    | "releaseMessage"
  >;
  resolveSecret(
    connection: ChatConnection,
  ): Promise<{ appId: string; appSecret: string } | null>;
  client: Pick<
    FeishuClient,
    "sendText" | "sendCard" | "updateCard" | "getUserDisplayName"
  >;
  signer: CardActionSigner;
  deliveries: Pick<DeliveryStore, "bind">;
  router: Pick<DeliveryRouter, "converse">;
  channels: Pick<ChannelStore, "direct" | "list">;
  bots: Pick<AgentProfileStore, "get" | "list">;
  actorFor(userId: string): Promise<AgentActor>;
  scopeFor: DeliveryScopeResolver;
  approvals: {
    store: { get(ownerUserId: string, id: string): Promise<ApprovalRecord> };
    decide(
      ownerUserId: string,
      id: string,
      decision: ApprovalDecision,
      via?: ApprovalVia,
    ): Promise<unknown>;
  };
  delivery?: Pick<
    Delivery,
    | "review"
    | "claimReturn"
    | "releaseReturn"
    | "returnTask"
    | "cancelTask"
    | "decideExtension"
    | "editTask"
  >;
  turns?: Pick<CardTurns, "sendAsUser" | "stopRound" | "say">;
  rounds?: Pick<NudgeRuns, "nudgeNow">;
  timeZone?: (tenantId: string) => Promise<string>;
  endOfDay?: (tenantId: string) => Promise<string>;
  appUrl?: string | null;
  now?: () => Date;
};

export type FeishuCardBuilder = {
  buildApprovalCard(
    connectionId: string,
    ownerUserId: string,
    approvalId: string,
  ): Promise<ApprovalCard | null>;
  buildHandinCard(
    connectionId: string,
    ownerUserId: string,
    taskId: string,
  ): Promise<HandinCard | null>;
  buildOverdueCard(
    connectionId: string,
    ownerUserId: string,
    taskId: string,
  ): Promise<OverdueCard | null>;
};

export type FeishuCardCallbackResponse = {
  toast?: { type: "info" | "success" | "error"; content: string };
  card?: { type: "raw"; data: FeishuCardJson };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function offersFeishuConversation(
  action: ApprovalRecord["action"],
): boolean {
  const acp = acpCardOf(action);
  return acp ? acp.offerConversation === true : offersStandingRule(action);
}

function isHandedOff(action: ApprovalRecord["action"]): boolean {
  return action.policy?.behaviour === "hand_off";
}

function endsAtBoundary(name: string, text: string): boolean {
  if (!/[A-Za-z0-9]$/.test(name)) return true;
  const next = Array.from(text.slice(name.length))[0];
  return next === undefined || /[\s\p{P}\p{S}]/u.test(next);
}

function stripFeishuMentionKeys(raw: string): string {
  return raw.replace(/@_user_\d+\s*/g, "").trim();
}

export function parseFeishuMessageEvent(
  payload: Record<string, unknown>,
): FeishuParsedMessage | null {
  const header = isRecord(payload.header) ? payload.header : undefined;
  const eventType = asString(header?.event_type);
  if (eventType && eventType !== "im.message.receive_v1") return null;
  const event = isRecord(payload.event) ? payload.event : undefined;
  if (!event) return null;
  const sender = isRecord(event.sender) ? event.sender : undefined;
  const senderId = isRecord(sender?.sender_id) ? sender.sender_id : undefined;
  const openId = asString(senderId?.open_id)?.trim();
  const message = isRecord(event.message) ? event.message : undefined;
  const messageId = asString(message?.message_id)?.trim();
  const chatType = asString(message?.chat_type)?.trim() ?? "";
  const messageType = asString(message?.message_type)?.trim() ?? "";
  if (!openId || !messageId) return null;

  let text: string | null = null;
  if (messageType === "text") {
    const contentRaw = asString(message?.content) ?? "";
    try {
      const parsed: unknown = JSON.parse(contentRaw);
      if (isRecord(parsed) && typeof parsed.text === "string") {
        text = stripFeishuMentionKeys(parsed.text);
      }
    } catch {
      text = null;
    }
  }
  return {
    eventId: asString(header?.event_id) ?? null,
    messageId,
    openId,
    chatType,
    messageType,
    text,
  };
}

export function parseFeishuCardActionEvent(
  payload: Record<string, unknown>,
): FeishuParsedCardAction | null {
  const header = isRecord(payload.header) ? payload.header : undefined;
  const eventType = asString(header?.event_type);
  if (eventType && eventType !== "card.action.trigger") return null;
  const event = isRecord(payload.event) ? payload.event : payload;
  const operator = isRecord(event.operator) ? event.operator : undefined;
  const openId =
    asString(operator?.open_id)?.trim() ?? asString(event.open_id)?.trim();
  const action = isRecord(event.action) ? event.action : undefined;
  const value = isRecord(action?.value) ? action.value : undefined;
  const actionToken = asString(value?.xb_action)?.trim();
  if (!openId || !actionToken) return null;

  const formValue: Record<string, string> = {};
  if (isRecord(action?.form_value)) {
    for (const [key, val] of Object.entries(action.form_value)) {
      if (typeof val === "string") formValue[key] = val;
    }
  }
  return { openId, actionToken, formValue };
}

function appLink(base: string | null | undefined, path: string): string | null {
  const trimmed = base?.trim();
  if (!trimmed) return null;
  return `${trimmed.replace(/\/+$/, "")}${path}`;
}

export function createFeishuInbound(deps: FeishuInboundDeps) {
  const now = deps.now ?? (() => new Date());

  async function botNameFor(
    ownerUserId: string,
    agentId: string | null | undefined,
  ): Promise<string> {
    if (!agentId) return shortName();
    try {
      const actor = await deps.actorFor(ownerUserId);
      const profile = await deps.bots.get(actor, agentId);
      if (profile?.name) return profile.name;
    } catch {
      // ignore
    }
    return shortName();
  }

  async function userLabelFor(ownerUserId: string): Promise<string> {
    if (!deps.database) return "你";
    try {
      const [row] = await deps.database
        .select({ name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, ownerUserId))
        .limit(1);
      return row?.name?.trim() || row?.email?.trim() || "你";
    } catch {
      return "你";
    }
  }

  async function conversationTitleFor(
    record: ApprovalRecord,
  ): Promise<string | null> {
    if (!deps.database) return null;
    const threadId = record.action.continuation?.threadId;
    if (!threadId) return null;
    try {
      const [row] = await deps.database
        .select({ name: channels.name })
        .from(intelligenceChannelMappings)
        .innerJoin(
          channels,
          eq(channels.id, intelligenceChannelMappings.channelId),
        )
        .where(eq(intelligenceChannelMappings.threadId, threadId))
        .limit(1);
      return row?.name?.trim() || null;
    } catch {
      return null;
    }
  }

  async function loadTask(ownerUserId: string, taskId: string) {
    if (!deps.database) return null;
    const [row] = await deps.database
      .select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        agentId: tasks.executorAgentId,
        dueAt: tasks.dueAt,
      })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.tenantId, ownerUserId)))
      .limit(1);
    return row ?? null;
  }

  async function buildApprovalCard(
    connectionId: string,
    ownerUserId: string,
    approvalId: string,
  ): Promise<ApprovalCard | null> {
    let record: ApprovalRecord;
    try {
      record = await deps.approvals.store.get(ownerUserId, approvalId);
    } catch {
      return null;
    }
    if (record.status !== "pending") return null;
    const handOff = isHandedOff(record.action);
    const offerConversation =
      !handOff && offersFeishuConversation(record.action);
    const botName = await botNameFor(ownerUserId, record.action.botId);
    const conversationTitle = await conversationTitleFor(record);
    return {
      kind: "approval",
      botName,
      phrase: approvalPhrase(record.action),
      handedOff: handOff,
      offerConversation,
      conversationTitle,
      detailUrl: appLink(deps.appUrl, "/settings/approvals"),
      actions: {
        primaryToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "approval",
          refId: record.id,
          action: handOff ? "handled" : "allow_once",
        }),
        denyToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "approval",
          refId: record.id,
          action: "deny",
        }),
        ...(offerConversation
          ? {
              conversationToken: deps.signer.seal({
                connectionId,
                ownerUserId,
                kind: "approval",
                refId: record.id,
                action: "allow_conversation",
              }),
            }
          : {}),
      },
    };
  }

  async function buildHandinCard(
    connectionId: string,
    ownerUserId: string,
    taskId: string,
  ): Promise<HandinCard | null> {
    const task = await loadTask(ownerUserId, taskId);
    if (!task) return null;
    if (task.status !== "awaiting_review") return null;
    const botName = await botNameFor(ownerUserId, task.agentId);
    return {
      kind: "handin",
      botName,
      taskTitle: task.title,
      summary: null,
      detailUrl: appLink(
        deps.appUrl,
        `/tasks?task=${encodeURIComponent(task.id)}`,
      ),
      actions: {
        acceptToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "handin",
          refId: task.id,
          action: "accept",
        }),
        returnToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "handin",
          refId: task.id,
          action: "return",
        }),
      },
    };
  }

  async function buildOverdueCard(
    connectionId: string,
    ownerUserId: string,
    taskId: string,
  ): Promise<OverdueCard | null> {
    const task = await loadTask(ownerUserId, taskId);
    if (!task) return null;
    const botName = await botNameFor(ownerUserId, task.agentId);
    const timeZone = (await deps.timeZone?.(ownerUserId)) ?? DEFAULT_TIME_ZONE;
    const dueLabel = task.dueAt ? clockOf(task.dueAt, now(), timeZone) : null;
    return {
      kind: "overdue",
      botName,
      taskTitle: task.title,
      dueLabel,
      detailUrl: appLink(
        deps.appUrl,
        `/tasks?task=${encodeURIComponent(task.id)}`,
      ),
      actions: {
        nudgeToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "overdue",
          refId: task.id,
          action: "nudge",
        }),
        extendToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "overdue",
          refId: task.id,
          action: "extend",
        }),
        cancelToken: deps.signer.seal({
          connectionId,
          ownerUserId,
          kind: "overdue",
          refId: task.id,
          action: "cancel",
        }),
      },
    };
  }

  async function roster(actor: AgentActor): Promise<AgentProfile[]> {
    const [profiles, page] = await Promise.all([
      deps.bots.list(actor),
      deps.channels.list(actor, { limit: 50 }),
    ]);
    const byId = new Map(profiles.map((p) => [p.id, p]));
    const chatted = page.channels
      .filter(
        (channel) =>
          channel.agentIds.length === 1 &&
          !channel.task &&
          channel.canRename &&
          channel.lastMessageAt !== null,
      )
      .sort(
        (a, b) =>
          (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0),
      );
    const ordered: AgentProfile[] = [];
    const seen = new Set<string>();
    const add = (profile: AgentProfile | undefined) => {
      if (!profile || seen.has(profile.id)) return;
      seen.add(profile.id);
      ordered.push(profile);
    };
    for (const channel of chatted) add(byId.get(channel.agentIds[0] ?? ""));
    for (const profile of profiles) {
      if (profile.ownerUserId === actor.id) add(profile);
    }
    for (const profile of profiles) add(profile);
    return ordered;
  }

  function resolvedResponse(
    card: ResolvedCard,
    toastText: string,
    toastType: "info" | "success" | "error" = "info",
  ): FeishuCardCallbackResponse {
    return {
      toast: { type: toastType, content: toastText },
      card: { type: "raw", data: renderFeishuCard(card) },
    };
  }

  async function dispatchTurn(input: {
    connection: ChatConnection;
    creds: { appId: string; appSecret: string };
    identity: ChatIdentity;
    actor: AgentActor;
    agentId: string;
    messageId: string;
    text: string;
    signal: AbortSignal;
  }) {
    const agent = await deps.bots.get(input.actor, input.agentId);
    if (!agent) {
      await deps.client.sendText({
        ...input.creds,
        openId: input.identity.platformUserId,
        text: "这位员工已经不在了，请发送「@员工名」选择其他员工。",
      });
      return;
    }
    const channel = await deps.channels.direct(input.actor, agent.id);
    const scope = await deps.scopeFor(
      input.identity.userId,
      channel.id,
      agent.id,
    );
    if (!scope) {
      await deps.client.sendText({
        ...input.creds,
        openId: input.identity.platformUserId,
        text: `暂时联系不上【${agent.name}】，请到${shortName()}里查看。`,
      });
      return;
    }
    const bindingIdentity = `${input.identity.platformUserId}#${agent.id}`;
    try {
      await deps.deliveries.bind({
        ...scope,
        transport: "feishu",
        realm: input.connection.id,
        identity: bindingIdentity,
        address: input.identity.platformUserId,
      });
    } catch (error) {
      if (!(error instanceof DeliveryRefusedError)) throw error;
      await deps.client.sendText({
        ...input.creds,
        openId: input.identity.platformUserId,
        text: `这个飞书账号与【${agent.name}】的会话已绑定在其他${shortName()}账号上，请在网页端处理。`,
      });
      return;
    }
    await deps.store.setLastAgent(input.identity.id, agent.id);
    const result = await deps.router.converse({
      transport: "feishu",
      realm: input.connection.id,
      identity: bindingIdentity,
      externalId: input.messageId,
      text: input.text,
      signal: input.signal,
    });
    if (result.kind === "duplicate" || result.kind === "unbound") return;
    // 对话已经跑完（这条消息已处理过）：回发失败不外抛，免得释放 claim、叫人再发一次把同一件事重做一遍。
    await deliverAfterTurn({
      channel: "feishu",
      log: deps.log,
      notify: (text) =>
        deps.client.sendText({
          ...input.creds,
          openId: input.identity.platformUserId,
          text,
        }),
      deliver: async () => {
        if (result.kind === "failed") {
          await deps.client.sendText({
            ...input.creds,
            openId: input.identity.platformUserId,
            text: `【${agent.name}】暂时没能处理这条消息：${result.message}`,
          });
          return;
        }
        const parts = [
          result.replyText,
          ...result.extras.questions.map((question) => question.text),
        ]
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        if (parts.length > 0) {
          await deps.client.sendText({
            ...input.creds,
            openId: input.identity.platformUserId,
            text: `【${agent.name}】${parts.join("\n\n")}`,
          });
        }
        for (const approvalId of result.extras.approvals) {
          const card = await buildApprovalCard(
            input.connection.id,
            input.identity.userId,
            approvalId,
          );
          if (card) {
            await deps.client.sendCard({
              ...input.creds,
              openId: input.identity.platformUserId,
              card: renderFeishuCard(card),
            });
          }
        }
      },
    });
  }

  /**
   * 后台处理这条消息失败时（见 `delivery/inbound-tasks.ts`）给发消息的人回一句「请再发一次」。解析不出发送人、
   * 连接已停用或取不到密钥就不回；claim 已由 `handleMessageEvent` 在异常时释放。
   */
  async function notifyMessageFailure(payload: Record<string, unknown>) {
    const parsed = parseFeishuMessageEvent(payload);
    if (!parsed) return;
    const connection = await deps.store.getConnection("feishu");
    if (!connection || connection.status === "disabled") return;
    const creds = await deps.resolveSecret(connection);
    if (!creds) return;
    await deps.client.sendText({
      ...creds,
      openId: parsed.openId,
      text: INBOUND_FAILED_TEXT,
    });
  }

  async function handleMessageEvent(
    payload: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<{ handled: boolean; duplicate?: boolean }> {
    const parsed = parseFeishuMessageEvent(payload);
    if (!parsed) return { handled: false };
    const connection = await deps.store.getConnection("feishu");
    if (!connection || connection.status === "disabled") {
      return { handled: false };
    }
    const creds = await deps.resolveSecret(connection);
    if (!creds) return { handled: false };

    if (parsed.chatType !== "p2p") {
      await deps.client.sendText({
        ...creds,
        openId: parsed.openId,
        text: "目前只在私聊里工作，请直接私聊我并发送「@员工名 你的需求」派活。",
      });
      return { handled: true };
    }

    if (parsed.text) {
      const linkMatch = LINK_COMMAND.exec(parsed.text);
      if (linkMatch?.[1]) {
        const displayName = await deps.client.getUserDisplayName({
          ...creds,
          openId: parsed.openId,
        });
        const redeemed = await deps.store.redeemLinkCode({
          connectionId: connection.id,
          platform: "feishu",
          code: linkMatch[1],
          platformUserId: parsed.openId,
          displayName,
        });
        await deps.client.sendText({
          ...creds,
          openId: parsed.openId,
          text: redeemed.ok
            ? `已绑定${shortName()}账号，直接发消息或输入「@员工名 你的需求」即可派活。`
            : redeemed.reason === "taken"
              ? `这个飞书账号已经绑定在其他${shortName()}账号上，请先解绑后再试。`
              : `绑定码无效或已过期，请回到${shortName()}重新生成绑定码。`,
        });
        return { handled: true };
      }
    }

    const identity = await deps.store.identityByPlatformUser(
      connection.id,
      parsed.openId,
    );
    if (!identity || !isPersonTenant(identity.tenantId)) {
      await deps.client.sendText({
        ...creds,
        openId: parsed.openId,
        text: `请先在${shortName()}「我 › 通知 › 飞书」获取绑定码，并在这里发送：绑定 <绑定码>`,
      });
      return { handled: true };
    }

    return runAsTenant(identity.tenantId, async () => {
      const claimed = await deps.store.claimMessage(
        identity.id,
        parsed.messageId,
      );
      if (!claimed) return { handled: true, duplicate: true };
      try {
        if (parsed.messageType !== "text" || !parsed.text) {
          await deps.client.sendText({
            ...creds,
            openId: parsed.openId,
            text: `目前只认文字，图片和文件请在${shortName()}里发。`,
          });
          return { handled: true };
        }
        const actor = await deps.actorFor(identity.userId);
        const text = parsed.text;
        const mention = /^[@＠]\s*(.+)$/su.exec(text);
        if (mention?.[1]) {
          const after = mention[1];
          const all = await roster(actor);
          const lowered = after.toLowerCase();
          const fits = all.filter(
            (agent) =>
              agent.name &&
              lowered.startsWith(agent.name.toLowerCase()) &&
              endsAtBoundary(agent.name, after),
          );
          const longest = Math.max(
            0,
            ...fits.map((agent) => agent.name.length),
          );
          const hits = fits.filter((agent) => agent.name.length === longest);
          if (hits.length === 0) {
            await deps.client.sendText({
              ...creds,
              openId: parsed.openId,
              text: `没找到这位员工，请检查名字或在${productName()}里确认。`,
            });
            return { handled: true };
          }
          if (hits.length > 1) {
            const pickCard: PickAgentCard = {
              kind: "pick_agent",
              title: "找哪位员工？",
              hint: "有几位重名员工，请点按钮选择：",
              choices: hits.slice(0, PICK_LIMIT).map((agent) => ({
                name: agent.name,
                title: agent.title ?? null,
                token: deps.signer.seal({
                  connectionId: connection.id,
                  ownerUserId: identity.userId,
                  kind: "pick_agent",
                  refId: agent.id,
                  action: "pick",
                  ttlMs: PICK_TOKEN_TTL_MS,
                }),
              })),
            };
            await deps.client.sendCard({
              ...creds,
              openId: parsed.openId,
              card: renderFeishuCard(pickCard),
            });
            return { handled: true };
          }
          const chosen = hits[0];
          if (!chosen) return { handled: true };
          const body = after
            .slice(chosen.name.length)
            .replace(AFTER_NAME, "")
            .trim();
          if (!body) {
            await deps.store.setLastAgent(identity.id, chosen.id);
            await deps.client.sendText({
              ...creds,
              openId: parsed.openId,
              text: `已切换到【${chosen.name}】，接下来直接发消息即可派活。`,
            });
            return { handled: true };
          }
          await dispatchTurn({
            connection,
            creds,
            identity,
            actor,
            agentId: chosen.id,
            messageId: parsed.messageId,
            text: body,
            signal,
          });
          return { handled: true };
        }

        if (identity.lastAgentId) {
          const existing = await deps.bots.get(actor, identity.lastAgentId);
          if (existing) {
            await dispatchTurn({
              connection,
              creds,
              identity,
              actor,
              agentId: existing.id,
              messageId: parsed.messageId,
              text,
              signal,
            });
            return { handled: true };
          }
        }

        const candidates = (await roster(actor)).slice(0, PICK_LIMIT);
        if (candidates.length === 0) {
          await deps.client.sendText({
            ...creds,
            openId: parsed.openId,
            text: `你还没有可用员工，请先在${shortName()}里招一位员工。`,
          });
          return { handled: true };
        }
        const pickCard: PickAgentCard = {
          kind: "pick_agent",
          title: "找谁干活？",
          hint: "先点按钮选一位员工，也可以直接发送「@员工名 你的需求」：",
          choices: candidates.map((agent) => ({
            name: agent.name,
            title: agent.title ?? null,
            token: deps.signer.seal({
              connectionId: connection.id,
              ownerUserId: identity.userId,
              kind: "pick_agent",
              refId: agent.id,
              action: "pick",
              ttlMs: PICK_TOKEN_TTL_MS,
            }),
          })),
        };
        await deps.client.sendCard({
          ...creds,
          openId: parsed.openId,
          card: renderFeishuCard(pickCard),
        });
        return { handled: true };
      } catch (error) {
        await deps.store.releaseMessage(identity.id, parsed.messageId);
        throw error;
      }
    });
  }

  async function handleCardAction(
    payload: Record<string, unknown>,
  ): Promise<FeishuCardCallbackResponse> {
    const parsed = parseFeishuCardActionEvent(payload);
    if (!parsed) {
      return { toast: { type: "error", content: "无效的卡片操作。" } };
    }
    const connection = await deps.store.getConnection("feishu");
    if (!connection || connection.status === "disabled") {
      return resolvedResponse(
        {
          kind: "resolved",
          title: "连接已停用",
          summary: "这个飞书连接已停用，卡片按钮不再可用。",
          tone: "muted",
          detailUrl: appLink(deps.appUrl, "/settings"),
        },
        "这个连接已停用。",
        "error",
      );
    }
    const identity = await deps.store.identityByPlatformUser(
      connection.id,
      parsed.openId,
    );
    if (!identity || !isPersonTenant(identity.tenantId)) {
      return {
        toast: {
          type: "error",
          content: `你的飞书账号尚未绑定${shortName()}，无法执行此操作。`,
        },
      };
    }
    const claims = deps.signer.open(parsed.actionToken, {
      connectionId: connection.id,
      ownerUserId: identity.userId,
    });
    if (!claims) {
      return {
        toast: {
          type: "error",
          content: `操作令牌无效、已过期或无权限，请到${shortName()}网页端处理。`,
        },
      };
    }

    return runAsTenant(identity.tenantId, async () => {
      const detailApprovals = appLink(deps.appUrl, "/settings/approvals");
      if (claims.kind === "approval") {
        let record: ApprovalRecord;
        try {
          record = await deps.approvals.store.get(
            identity.userId,
            claims.refId,
          );
        } catch {
          return resolvedResponse(
            {
              kind: "resolved",
              title: "审批已失效",
              summary: "这条审批请求已不存在。",
              tone: "muted",
              detailUrl: detailApprovals,
            },
            "审批已不存在。",
          );
        }
        const who = await userLabelFor(identity.userId);
        if (record.status !== "pending") {
          const via = approvalViaName(record.decidedVia);
          const msg = `这条审批已由 ${who} 在 ${via} 处理，按钮已失效。`;
          return resolvedResponse(
            {
              kind: "resolved",
              title: "已处理",
              summary: msg,
              tone: "muted",
              detailUrl: detailApprovals,
            },
            msg,
          );
        }
        const handOff = isHandedOff(record.action);
        if (
          claims.action === "allow_conversation" &&
          (handOff || !offersFeishuConversation(record.action))
        ) {
          return {
            toast: {
              type: "error",
              content: "底线或单次确认操作不支持「这次对话里都允许」。",
            },
          };
        }
        const decision: ApprovalDecision =
          claims.action === "deny"
            ? "deny"
            : claims.action === "allow_conversation"
              ? "allow_conversation"
              : handOff
                ? "handled"
                : "allow_once";
        try {
          await deps.approvals.decide(
            identity.userId,
            record.id,
            decision,
            "feishu",
          );
        } catch (error) {
          if (
            !(
              error instanceof ApprovalRefusedError ||
              error instanceof ApprovalForbiddenError ||
              error instanceof ApprovalNotFoundError
            )
          ) {
            throw error;
          }
          try {
            const latest = await deps.approvals.store.get(
              identity.userId,
              record.id,
            );
            if (latest.status !== "pending") {
              const via = approvalViaName(latest.decidedVia);
              const msg = `这条审批已由 ${who} 在 ${via} 处理，按钮已失效。`;
              return resolvedResponse(
                {
                  kind: "resolved",
                  title: "已处理",
                  summary: msg,
                  tone: "muted",
                  detailUrl: detailApprovals,
                },
                msg,
              );
            }
          } catch {
            // ignore
          }
          return {
            toast: {
              type: "error",
              content: `审批未能完成，请到${shortName()}网页端查看。`,
            },
          };
        }
        const botName = await botNameFor(identity.userId, record.action.botId);
        const summary =
          decision === "deny"
            ? `已由 ${who} 在 飞书 拒绝。【${botName}】不会${afterChinese(approvalPhrase(record.action))}。`
            : decision === "allow_conversation"
              ? `已由 ${who} 在 飞书 允许本次对话，【${botName}】将继续执行。`
              : decision === "handled"
                ? `已由 ${who} 在 飞书 标记完成，【${botName}】将继续。`
                : `已由 ${who} 在 飞书 批准一次，【${botName}】将继续执行。`;
        return resolvedResponse(
          {
            kind: "resolved",
            title: decision === "deny" ? "已拒绝" : "已批准",
            summary,
            tone: decision === "deny" ? "danger" : "success",
            detailUrl: detailApprovals,
          },
          decision === "deny" ? "已拒绝" : "已批准",
          "success",
        );
      }

      if (claims.kind === "pick_agent") {
        const actor = await deps.actorFor(identity.userId);
        const agent = await deps.bots.get(actor, claims.refId);
        if (!agent) {
          return {
            toast: { type: "error", content: "这位员工已不可用，请重新选择。" },
          };
        }
        await deps.store.setLastAgent(identity.id, agent.id);
        return resolvedResponse(
          {
            kind: "resolved",
            title: "已选择员工",
            summary: `已切换到【${agent.name}】，现在直接发送文字即可派活。`,
            tone: "success",
            detailUrl: null,
          },
          `已切换到 ${agent.name}`,
          "success",
        );
      }

      const taskUrl = appLink(
        deps.appUrl,
        `/tasks?task=${encodeURIComponent(claims.refId)}`,
      );
      const task = await loadTask(identity.userId, claims.refId);
      if (!task || !deps.delivery) {
        return resolvedResponse(
          {
            kind: "resolved",
            title: "任务已结束",
            summary: "这件任务已不存在或无法操作。",
            tone: "muted",
            detailUrl: taskUrl,
          },
          "任务已不存在。",
        );
      }

      if (claims.kind === "handin") {
        if (claims.action === "accept") {
          const ok = await deps.delivery.review(
            identity.userId,
            task.id,
            `user:${identity.userId}`,
            "review",
          );
          const summary = ok
            ? `已验收通过「${task.title}」。`
            : `「${task.title}」已在别处处理，不再处于待验收状态。`;
          return resolvedResponse(
            {
              kind: "resolved",
              title: ok ? "已验收" : "已处理",
              summary,
              tone: ok ? "success" : "muted",
              detailUrl: taskUrl,
            },
            ok ? "已验收通过" : "已在别处处理",
            ok ? "success" : "info",
          );
        }
        if (claims.action === "return") {
          const reason = (parsed.formValue.return_reason ?? "").trim();
          if (!reason) {
            return {
              toast: { type: "error", content: "退回修改前请先填写退回原因。" },
            };
          }
          if (Array.from(reason).length > RETURN_REASON_CHARS) {
            return {
              toast: {
                type: "error",
                content: `退回原因请控制在 ${RETURN_REASON_CHARS} 字以内。`,
              },
            };
          }
          const returned = await returnTaskWithReason(
            { delivery: deps.delivery, turns: deps.turns },
            identity.userId,
            task.id,
            { actor: `user:${identity.userId}`, reason },
          );
          if (!returned.ok) {
            return {
              toast: {
                type: "error",
                content:
                  returned.why === "not_returnable"
                    ? "这件任务当前不是待验收状态，无法退回。"
                    : (returned.message ?? "暂时无法退回，请稍后重试。"),
              },
            };
          }
          const botName = await botNameFor(identity.userId, task.agentId);
          return resolvedResponse(
            {
              kind: "resolved",
              title: "已退回修改",
              summary: `已退回给【${botName}】：${reason}`,
              tone: "muted",
              detailUrl: taskUrl,
            },
            "已退回修改",
            "success",
          );
        }
      }

      if (claims.kind === "overdue") {
        if (claims.action === "nudge") {
          if (!deps.rounds) {
            return {
              toast: { type: "error", content: "当前暂不支持在线催办。" },
            };
          }
          const timeZone =
            (await deps.timeZone?.(identity.userId)) ?? DEFAULT_TIME_ZONE;
          const nudged = await deps.rounds.nudgeNow(identity.userId, task.id, {
            actor: `user:${identity.userId}`,
            now: now(),
            timeZone,
          });
          if (nudged.ok) {
            const botName = await botNameFor(identity.userId, task.agentId);
            return resolvedResponse(
              {
                kind: "resolved",
                title: "已再次催办",
                summary: `已向【${botName}】催办「${task.title}」。`,
                tone: "success",
                detailUrl: taskUrl,
              },
              "已发出催办",
              "success",
            );
          }
          if (nudged.why === "not_nudgeable") {
            return resolvedResponse(
              {
                kind: "resolved",
                title: "无需再催",
                summary: `「${task.title}」当前不在员工手上（未在跟进、已提交、在等你处理或已结束）。`,
                tone: "muted",
                detailUrl: taskUrl,
              },
              "这件任务当前无需再催",
              "info",
            );
          }
          return {
            toast: {
              type: "info",
              content:
                nudged.why === "running"
                  ? "员工正在处理这件任务，稍后再催。"
                  : nudged.why === "just_nudged"
                    ? "刚催过，请过一会儿再催。"
                    : nudged.why === "refused"
                      ? nudged.message
                      : "暂时无法催办，请稍后再试。",
            },
          };
        }
        if (claims.action === "extend") {
          const rawWhen = (parsed.formValue.extend_when ?? "").trim();
          if (!rawWhen) {
            return {
              toast: {
                type: "error",
                content: "请先输入新的预计时间，如「明早10点」。",
              },
            };
          }
          const at = now();
          const timeZone =
            (await deps.timeZone?.(identity.userId)) ?? DEFAULT_TIME_ZONE;
          const endOfDay = (await deps.endOfDay?.(identity.userId)) ?? null;
          const reading = readLaterTime(rawWhen, at, timeZone, { endOfDay });
          if (!reading.at) {
            return {
              toast: {
                type: "error",
                content:
                  reading.why === "unreadable"
                    ? "未能识别该时间，请输入如「明早10点」「今晚18点」。"
                    : `${dueRefusalText(reading.why)}，请换个时间再试。`,
              },
            };
          }
          const actorStr = `user:${identity.userId}` as const;
          const granted = await deps.delivery.decideExtension(
            identity.userId,
            task.id,
            {
              actor: actorStr,
              decision: "grant",
              dueAt: reading.at.toISOString(),
              now: at,
              timeZone,
            },
          );
          let resolvedDue = reading.at;
          if (granted.ok) {
            if (granted.dueAt) resolvedDue = granted.dueAt;
          } else if (granted.why === "no_request") {
            const edited = await deps.delivery.editTask(
              identity.userId,
              task.id,
              {
                actor: actorStr,
                dueAt: reading.at,
              },
            );
            if (!edited.ok) {
              return {
                toast: {
                  type: "error",
                  content:
                    edited.why === "not_followed"
                      ? "这件任务不在跟进或已经结束。"
                      : "这件任务已提交或已结束，无法修改时间。",
                },
              };
            }
            if (edited.dueAt) resolvedDue = edited.dueAt;
          } else {
            return {
              toast: {
                type: "error",
                content:
                  granted.why === "handed_in"
                    ? "这件任务已提交，退回后才能改时间。"
                    : "这件任务不在跟进或已经结束。",
              },
            };
          }
          const label = clockOf(resolvedDue, at, timeZone);
          return resolvedResponse(
            {
              kind: "resolved",
              title: "已准许延期",
              summary: `「${task.title}」的预计时间已调整至 ${label}。`,
              tone: "success",
              detailUrl: taskUrl,
            },
            `已延期至 ${label}`,
            "success",
          );
        }
        if (claims.action === "cancel") {
          const cancelled = await deps.delivery.cancelTask(
            identity.userId,
            task.id,
            `user:${identity.userId}`,
          );
          if (!cancelled) {
            return resolvedResponse(
              {
                kind: "resolved",
                title: "任务已结束",
                summary: `「${task.title}」不在跟进或已经结束。`,
                tone: "muted",
                detailUrl: taskUrl,
              },
              "这件任务不在跟进或已经结束",
              "info",
            );
          }
          if (cancelled.threadRef) {
            await deps.turns?.stopRound(identity.userId, {
              threadId: cancelled.threadRef,
              agentId: cancelled.agentId,
              runId: cancelled.runId,
            });
          }
          return resolvedResponse(
            {
              kind: "resolved",
              title: "已取消任务",
              summary: `任务「${task.title}」已取消。`,
              tone: "danger",
              detailUrl: taskUrl,
            },
            "已取消任务",
            "success",
          );
        }
      }

      return { toast: { type: "error", content: "不支持的卡片操作。" } };
    });
  }

  return {
    handleMessageEvent,
    notifyMessageFailure,
    handleCardAction,
    cards: {
      buildApprovalCard,
      buildHandinCard,
      buildOverdueCard,
    } satisfies FeishuCardBuilder,
  };
}
