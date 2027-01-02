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
  refusalForPerson,
  unshownWords,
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
import { isVoided, VOIDED_STEP } from "../../tenant/voided";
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
 *   2. 群聊只接 @ 了机器人、且发消息的人已绑定的消息，按那个人自己派活（`handleGroupMessage`）：
 *      在这个群话题自己的对话里跑，不用本人私聊那段对话，不带本人的私人记忆；审批私聊发给本人。
 *   3. 识别绑定身份后立刻校验 `isPersonTenant(identity.tenantId)` 并切入 `runAsTenant(identity.tenantId, ...)`；
 *      所有对话、审批、任务操作均只在该本人帧中执行。
 *   4. 卡片按钮令牌经 AES-256-GCM 解封并校验 `connectionId` 与 `ownerUserId`；审批统一经
 *      `approvals.decide(..., "feishu")`（复用单次执行原子锁与底线规则），底线操作绝不放行 `allow_conversation`。
 *   5. 入站消息经 `claimMessage` 持久去重（并在未入收件箱前的异常处 `releaseMessage`），杜绝重复派活。
 */

const PICK_LIMIT = 5;
/** 群里一条回复最多这么长，更长的截断并指向网页里的完整对话：群聊里刷屏没人看。 */
const GROUP_REPLY_CHARS = 800;
/** 群聊话题对话名里取正文的前这么多字。 */
const GROUP_TITLE_CHARS = 20;
/** 没绑定的人在群里 @ 机器人：每人每群每天只提醒一次；记这么多条后清空重来。 */
const GROUP_NUDGE_MEMORY = 5_000;
const PICK_TOKEN_TTL_MS = 10 * 60 * 1000;
const RETURN_REASON_CHARS = 500;
const AFTER_NAME = /^[\s,，:：、]+/u;
const LINK_COMMAND = /^(?:绑定|link)[\s:：]+([A-Za-z0-9_-]{6,64})$/iu;

/** 群消息里的一处 @：`key` 是正文里的占位（`@_user_1`），`openId` 是被 @ 的人或机器人。 */
export type FeishuMention = {
  key: string;
  openId: string | null;
  name: string;
};

export type FeishuParsedMessage = {
  eventId: string | null;
  messageId: string;
  openId: string;
  chatType: string;
  messageType: string;
  /** 去掉所有 @ 占位后的文字（私聊用）。 */
  text: string | null;
  /** 群聊：群 id；私聊也有，但不用。 */
  chatId: string | null;
  /** 群聊：这条消息所在话题的根消息；不在话题里时为 null。 */
  rootId: string | null;
  /** 群聊：这条消息里的 @。 */
  mentions: FeishuMention[];
  /** 带 @ 占位的原文，群聊按 `mentions` 还原成「@名字」。 */
  rawText: string | null;
  /** 消息的发送时间（`message.create_time`，毫秒）。连发合并按它排先后。 */
  sentAt: number | null;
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
    | "revokeLinkCode"
    | "setLastAgent"
    | "claimMessage"
    | "releaseMessage"
  >;
  resolveSecret(
    connection: ChatConnection,
  ): Promise<{ appId: string; appSecret: string } | null>;
  client: Pick<
    FeishuClient,
    | "sendText"
    | "sendCard"
    | "updateCard"
    | "getUserDisplayName"
    | "replyText"
    | "botOpenId"
  >;
  signer: CardActionSigner;
  deliveries: Pick<DeliveryStore, "bind">;
  router: Pick<DeliveryRouter, "converse">;
  channels: Pick<
    ChannelStore,
    "direct" | "list" | "forImThread" | "imThreadAgent"
  >;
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
  let rawText: string | null = null;
  if (messageType === "text") {
    const contentRaw = asString(message?.content) ?? "";
    try {
      const parsed: unknown = JSON.parse(contentRaw);
      if (isRecord(parsed) && typeof parsed.text === "string") {
        rawText = parsed.text;
        text = stripFeishuMentionKeys(parsed.text);
      }
    } catch {
      text = null;
    }
  }
  const mentions: FeishuMention[] = [];
  if (Array.isArray(message?.mentions)) {
    for (const item of message.mentions) {
      if (!isRecord(item)) continue;
      const key = asString(item.key)?.trim();
      if (!key) continue;
      const id = isRecord(item.id) ? item.id : undefined;
      mentions.push({
        key,
        openId: asString(id?.open_id)?.trim() || null,
        name: asString(item.name)?.trim() ?? "",
      });
    }
  }
  const created = Number(asString(message?.create_time));
  return {
    eventId: asString(header?.event_id) ?? null,
    messageId,
    openId,
    chatType,
    messageType,
    text,
    chatId: asString(message?.chat_id)?.trim() || null,
    rootId: asString(message?.root_id)?.trim() || null,
    mentions,
    rawText,
    sentAt: Number.isFinite(created) && created > 0 ? created : null,
  };
}

/**
 * 群消息是不是 @ 了这个机器人：只认机器人自己的 open_id。取不到机器人信息时一律不算（不接活）：
 * 应用开了「读取群里全部消息」时，@ 同事的消息也会推过来，不能当成对机器人说的。只 @所有人 也不算。
 */
export function feishuMentionsBot(
  mentions: readonly FeishuMention[],
  botOpenId: string | null,
): boolean {
  if (!botOpenId) return false;
  return mentions.some((mention) => mention.openId === botOpenId);
}

/**
 * 群消息去掉对机器人的 @ 之后，开头是不是 @ 了群里的某个人（不是员工名）：只看开头那一处 @ 占位，
 * 正文里别处 @ 的人不算。
 */
export function feishuLeadsWithPerson(
  rawText: string,
  mentions: readonly FeishuMention[],
  botOpenId: string | null,
): boolean {
  const byKey = new Map(mentions.map((mention) => [mention.key, mention]));
  let rest = rawText.trimStart();
  for (;;) {
    const lead = /^@_(?:user_\d+|all)/.exec(rest)?.[0];
    if (!lead) return false;
    const mention = byKey.get(lead);
    if (mention && mention.openId === botOpenId) {
      rest = rest.slice(lead.length).trimStart();
      continue;
    }
    return lead === "@_all" || mention !== undefined;
  }
}

/**
 * 群消息去掉对机器人的 @ 后的正文：@ 别人的占位还原成「@名字」，@所有人还原成「@所有人」，免得意思变了。
 * 不知道机器人的 open_id 时去掉所有 @ 占位（和私聊一样）。
 */
/**
 * 飞书文本消息里的「<at user_id="…">」会被当成真的 @（`user_id="all"` 就是 @所有人）。发到群里的员工回复
 * 在 `<` 后插一个零宽空格，看起来一样，但不再是标签。
 */
export function withoutFeishuAtTags(text: string): string {
  return text.replace(/<(?=\s*at\b)/giu, "<\u200b");
}

export function feishuGroupBody(
  rawText: string,
  mentions: readonly FeishuMention[],
  botOpenId: string | null,
): string {
  if (!botOpenId) return stripFeishuMentionKeys(rawText);
  const byKey = new Map(mentions.map((mention) => [mention.key, mention]));
  return rawText
    .replace(/@_(?:user_\d+|all)/g, (key) => {
      if (key === "@_all") return "@所有人";
      const mention = byKey.get(key);
      if (!mention || mention.openId === botOpenId) return "";
      return mention.name ? `@${mention.name}` : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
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

/** 一个群话题的 key：每人每位员工在这个话题里一段专属对话（`ChannelStore.forImThread`）。 */
function feishuThreadKey(
  connectionId: string,
  chatId: string,
  rootId: string,
): string {
  return `feishu:${connectionId}:${chatId}:${rootId}`;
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
      unshown: unshownWords(record.action),
      // 等着批的在「待审批」里；设置页只有规则，看不到这一条。
      detailUrl: appLink(deps.appUrl, "/approvals"),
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
    sentAt: number | null;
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
      sentAt: input.sentAt,
      called: `@${agent.name}`,
      acknowledge: (text) =>
        deps.client.sendText({
          ...input.creds,
          openId: input.identity.platformUserId,
          text: `【${agent.name}】${text}`,
        }),
    });
    // 并进了前一条的那一轮（连发合并）：那一轮一起回答，这条不再回。
    if (
      result.kind === "duplicate" ||
      result.kind === "unbound" ||
      result.kind === "merged"
    )
      return;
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
    if (parsed.chatType !== "p2p") {
      // 群里只回 @ 了机器人的消息，在它的话题里回，不私聊一个可能没绑定的人。
      const botOpenId = await deps.client.botOpenId(creds);
      if (!feishuMentionsBot(parsed.mentions, botOpenId)) return;
      await deps.client.replyText({
        ...creds,
        messageId: parsed.messageId,
        text: INBOUND_FAILED_TEXT,
        inThread: true,
      });
      return;
    }
    await deps.client.sendText({
      ...creds,
      openId: parsed.openId,
      text: INBOUND_FAILED_TEXT,
    });
  }

  /** 没绑定的人在群里 @ 机器人：`群:人` → 上次提醒的日期（UTC）。只在本进程里记，重启后最多多提醒一次。 */
  const groupNudges = new Map<string, string>();
  /** 群里已经回过提醒的消息 id（`firstGroupNotice`）。 */
  const groupNotices = new Set<string>();

  /** 群里同一条消息只回一次提醒（飞书重投同一事件时不再回）。 */
  function firstGroupNotice(messageId: string): boolean {
    if (groupNotices.has(messageId)) return false;
    if (groupNotices.size >= GROUP_NUDGE_MEMORY) groupNotices.clear();
    groupNotices.add(messageId);
    return true;
  }

  function firstGroupNudgeToday(chatId: string, openId: string): boolean {
    const day = now().toISOString().slice(0, 10);
    const key = `${chatId}:${openId}`;
    if (groupNudges.get(key) === day) return false;
    if (groupNudges.size >= GROUP_NUDGE_MEMORY) groupNudges.clear();
    groupNudges.set(key, day);
    return true;
  }

  /** 群里的一条回复：太长就截断，并指向网页里的完整对话。 */
  function clipForGroup(text: string, link: string | null): string {
    const chars = Array.from(text);
    if (chars.length <= GROUP_REPLY_CHARS) return text;
    const head = chars.slice(0, GROUP_REPLY_CHARS).join("").trimEnd();
    return `${head}……\n（回复太长，完整内容请到${shortName()}里看${link ? `：${link}` : "。"}）`;
  }

  /**
   * 群里这条消息找哪位员工：开头「@员工名」按名字找（同私聊）；否则在已有话题里找这个人在这个话题
   * 最近派活的那位（回答员工在话题里的提问）；再否则找这个人最近派活的那位。开头的「@名字」是群里
   * @ 的某个人（不是员工）时不当员工名。找不到时给一句回群里的话。
   */
  async function groupAgentFor(input: {
    actor: AgentActor;
    identity: ChatIdentity;
    body: string;
    /** 开头是 @ 群里某个人的占位（`feishuLeadsWithPerson`）。 */
    leadsWithPerson: boolean;
    /** 这条消息在已有话题里时，话题的 key（`feishu:<连接>:<群>:<根消息>`）。 */
    threadKey: string | null;
  }): Promise<{ agent: AgentProfile; text: string } | { say: string }> {
    const mention = /^[@＠]\s*(.+)$/su.exec(input.body);
    const after = mention?.[1];
    if (after !== undefined && !input.leadsWithPerson) {
      const all = await roster(input.actor);
      const lowered = after.toLowerCase();
      const fits = all.filter(
        (agent) =>
          agent.name &&
          lowered.startsWith(agent.name.toLowerCase()) &&
          endsAtBoundary(agent.name, after),
      );
      const longest = Math.max(0, ...fits.map((agent) => agent.name.length));
      const hits = fits.filter((agent) => agent.name.length === longest);
      if (hits.length === 0)
        return {
          say: `没找到这位员工，请检查名字或在${productName()}里确认。`,
        };
      if (hits.length > 1)
        return {
          say: "有几位重名员工，请先私聊我用「@员工名」选一位，之后在群里 @我 就会找这位员工。",
        };
      const chosen = hits[0];
      if (!chosen) return { say: "没找到这位员工。" };
      const text = after
        .slice(chosen.name.length)
        .replace(AFTER_NAME, "")
        .trim();
      if (!text)
        return {
          say: `要【${chosen.name}】做什么？请在「@${chosen.name}」后面接着写需求。`,
        };
      return { agent: chosen, text };
    }
    if (input.threadKey) {
      const inThread = await deps.channels.imThreadAgent(
        input.actor,
        input.threadKey,
      );
      const agent = inThread
        ? await deps.bots.get(input.actor, inThread)
        : null;
      if (agent) return { agent, text: input.body };
    }
    if (input.identity.lastAgentId) {
      const existing = await deps.bots.get(
        input.actor,
        input.identity.lastAgentId,
      );
      if (existing) return { agent: existing, text: input.body };
    }
    return {
      say: "请写「@员工名 你的需求」，我才知道找哪位员工。",
    };
  }

  /**
   * 群里一条 @ 机器人的消息，由已绑定的本人发出：在这个群话题自己的对话里跑本人的员工
   * （`forImThread`，不是本人的私聊），不带本人的私人记忆（`audience: "im_group"`）。
   *
   * 回复和提问回到群里这个话题；审批卡私聊发给本人，审批之后的结果也只私聊发（绑定的地址是本人
   * 的飞书账号，发件箱出口只发给本人）。
   */
  async function dispatchGroupTurn(input: {
    connection: ChatConnection;
    creds: { appId: string; appSecret: string };
    identity: ChatIdentity;
    actor: AgentActor;
    agent: AgentProfile;
    chatId: string;
    rootId: string;
    messageId: string;
    text: string;
    signal: AbortSignal;
    reply: (text: string) => Promise<unknown>;
  }) {
    const { agent } = input;
    const key = feishuThreadKey(
      input.connection.id,
      input.chatId,
      input.rootId,
    );
    const excerpt = Array.from(input.text.replace(/\s+/g, " ").trim())
      .slice(0, GROUP_TITLE_CHARS)
      .join("");
    const channel = await deps.channels.forImThread(
      input.actor,
      { key, title: `飞书群聊：${excerpt}` },
      agent.id,
    );
    const scope = await deps.scopeFor(
      input.identity.userId,
      channel.id,
      agent.id,
    );
    if (!scope) {
      await input.reply(
        `暂时联系不上【${agent.name}】，请到${shortName()}里查看。`,
      );
      return;
    }
    const bindingIdentity = `${input.identity.platformUserId}#${agent.id}#${key}`;
    try {
      await deps.deliveries.bind({
        ...scope,
        transport: "feishu",
        realm: input.connection.id,
        identity: bindingIdentity,
        // 本人的飞书账号，不是群：审批之后的结果、提醒等后来才发的话只私聊发给本人。
        address: input.identity.platformUserId,
      });
    } catch (error) {
      if (!(error instanceof DeliveryRefusedError)) throw error;
      await input.reply(
        `这个飞书账号与【${agent.name}】的会话已绑定在其他${shortName()}账号上，请在网页端处理。`,
      );
      return;
    }
    // 和私聊一样记下最近派活的员工：群里下一条没点名的 @ 就找这位。
    await deps.store.setLastAgent(input.identity.id, agent.id);
    const result = await deps.router.converse({
      transport: "feishu",
      realm: input.connection.id,
      identity: bindingIdentity,
      externalId: input.messageId,
      text: input.text,
      signal: input.signal,
      audience: "im_group",
      acknowledge: (text) => input.reply(`【${agent.name}】${text}`),
    });
    // 群里的不做连发合并（router.ts），这里不会是 merged；写上只为把它排除在外。
    if (
      result.kind === "duplicate" ||
      result.kind === "unbound" ||
      result.kind === "merged"
    )
      return;
    await deliverAfterTurn({
      channel: "feishu",
      log: deps.log,
      notify: (text) => input.reply(text),
      deliver: async () => {
        if (result.kind === "failed") {
          // 原因只私聊给本人：里面可能有内部信息，群里只说没处理成。
          await deps.client.sendText({
            ...input.creds,
            openId: input.identity.platformUserId,
            text: `【${agent.name}】群里这条没处理成：${result.message}`,
          });
          await input.reply(
            `【${agent.name}】这条没处理成，原因已私聊发给你，请稍后再试。`,
          );
          return;
        }
        const link = appLink(
          deps.appUrl,
          `/channel/${encodeURIComponent(channel.id)}`,
        );
        const said = result.replyText.trim();
        if (said)
          await input.reply(clipForGroup(`【${agent.name}】${said}`, link));
        const questions = result.extras.questions
          .map((question) => question.text.trim())
          .filter((text) => text.length > 0);
        for (const question of questions) {
          await input.reply(
            clipForGroup(
              `【${agent.name}】${question}\n（在这个话题里 @我 回答）`,
              link,
            ),
          );
        }
        let cards = 0;
        for (const approvalId of result.extras.approvals) {
          const card = await buildApprovalCard(
            input.connection.id,
            input.identity.userId,
            approvalId,
          );
          if (!card) continue;
          await deps.client.sendCard({
            ...input.creds,
            openId: input.identity.platformUserId,
            card: renderFeishuCard(card),
          });
          cards += 1;
        }
        if (cards > 0) {
          await input.reply(
            `【${agent.name}】有一步要你确认，已私聊发给你；确认后的结果也会私聊发你。`,
          );
        } else if (
          result.kind === "waiting" &&
          !said &&
          questions.length === 0
        ) {
          await input.reply(
            `【${agent.name}】还在等一步，接下来的进展会私聊发给你。`,
          );
        }
      },
    });
  }

  /**
   * 群聊准入（借鉴 DeepSeek super-agent）：
   *
   * - 没 @ 机器人的群消息：不是对它说的，一律不理（应用只开「接收群聊中 @ 机器人的消息」时根本收不到）。
   * - @ 了机器人、发消息的人没绑定：在话题里提醒去私聊绑定，每人每群每天一次。
   * - @ 了机器人、发消息的人已绑定：按本人派活，见 `dispatchGroupTurn`。
   * - 在群里发绑定码（不管 @ 没 @ 机器人）：不兑换，立即作废，提醒私聊并重新生成。
   */
  async function handleGroupMessage(
    parsed: FeishuParsedMessage,
    connection: ChatConnection,
    creds: { appId: string; appSecret: string },
    signal: AbortSignal,
  ): Promise<{ handled: boolean; duplicate?: boolean }> {
    const chatId = parsed.chatId;
    if (!chatId) return { handled: true };
    const botOpenId = await deps.client.botOpenId(creds);
    // 发到群里的话：员工写的「<at …>」在飞书文本里会变成真的 @（甚至 @所有人），先拆掉。
    const reply = (text: string) =>
      deps.client.replyText({
        ...creds,
        messageId: parsed.messageId,
        text: withoutFeishuAtTags(text),
        inThread: true,
      });
    const body =
      parsed.rawText === null
        ? null
        : feishuGroupBody(parsed.rawText, parsed.mentions, botOpenId);
    const addressed = feishuMentionsBot(parsed.mentions, botOpenId);
    const posted = body === null ? null : LINK_COMMAND.exec(body);
    if (posted?.[1]) {
      /*
       * Everyone in the group has seen it, so it is spent before anything is said: a member who DMs it
       * a moment later must not bind their own account to the poster's. Whether or not it @-mentions
       * the bot: an app allowed to read every group message gets one that does not. Only one said to
       * the bot is answered (once per message), and told it was spent only if it was a live code.
       */
      const revoked = await deps.store.revokeLinkCode({
        connectionId: connection.id,
        code: posted[1],
      });
      if (addressed && firstGroupNotice(parsed.messageId))
        await reply(
          revoked
            ? `绑定码请私聊发给我，不要发在群里。这个码已经被群里的人看到，已经作废了，请回到${shortName()}重新生成一个再私聊发我。`
            : "绑定码请私聊发给我，不要发在群里。",
        );
      return { handled: true };
    }
    if (!addressed) {
      // 取不到机器人自己是谁时不知道是不是 @ 了它：不接，但记一笔，好查「群里 @ 了没反应」。
      if (botOpenId === null)
        deps.log?.({ type: "feishu-group-bot-unknown", channel: "feishu" });
      return { handled: true };
    }
    const identity = await deps.store.identityByPlatformUser(
      connection.id,
      parsed.openId,
    );
    if (!identity || !isPersonTenant(identity.tenantId)) {
      if (firstGroupNudgeToday(chatId, parsed.openId)) {
        await reply(
          `请先私聊我完成绑定：在${shortName()}「我 › 通知 › 飞书」获取绑定码，私聊发给我「绑定 <绑定码>」。绑定后在群里 @我 就能派活。`,
        );
      }
      return { handled: true };
    }
    return runAsTenant(identity.tenantId, async () => {
      const claimed = await deps.store.claimMessage(
        identity.id,
        parsed.messageId,
      );
      if (!claimed) return { handled: true, duplicate: true };
      try {
        if (parsed.messageType !== "text" || body === null) {
          await reply(`目前只认文字，图片和文件请在${shortName()}里发。`);
          return { handled: true };
        }
        if (!body) {
          await reply(
            "要我做什么？在群里 @我 时接着写需求，比如「@员工名 你的需求」。",
          );
          return { handled: true };
        }
        const actor = await deps.actorFor(identity.userId);
        const picked = await groupAgentFor({
          actor,
          identity,
          body,
          leadsWithPerson: feishuLeadsWithPerson(
            parsed.rawText ?? "",
            parsed.mentions,
            botOpenId,
          ),
          threadKey: parsed.rootId
            ? feishuThreadKey(connection.id, chatId, parsed.rootId)
            : null,
        });
        if ("say" in picked) {
          await reply(picked.say);
          return { handled: true };
        }
        await dispatchGroupTurn({
          connection,
          creds,
          identity,
          actor,
          agent: picked.agent,
          chatId,
          rootId: parsed.rootId ?? parsed.messageId,
          messageId: parsed.messageId,
          text: picked.text,
          signal,
          reply,
        });
        return { handled: true };
      } catch (error) {
        await deps.store.releaseMessage(identity.id, parsed.messageId);
        throw error;
      }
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
      return handleGroupMessage(parsed, connection, creds, signal);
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
            sentAt: parsed.sentAt,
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
              sentAt: parsed.sentAt,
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
          const msg = isVoided(record)
            ? VOIDED_STEP
            : `这条审批已由 ${who} 在 ${via} 处理，按钮已失效。`;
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
              const msg = isVoided(latest)
                ? VOIDED_STEP
                : `这条审批已由 ${who} 在 ${via} 处理，按钮已失效。`;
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
              content:
                refusalForPerson(error) ??
                `审批未能完成，请到${shortName()}网页端查看。`,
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
              runRef: cancelled.runRef,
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
