import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { BindingTransport, DeliverySender, TextTransport } from "./types";

/**
 * 路线图 T-11 / T-12：与具体 IM 平台解耦的通用交互卡片模型、`InteractiveCardTransport` 协议，
 * 以及不透明加密动作令牌（AES-256-GCM）。
 *
 * - 按钮回调载荷只携带由服务器签发的不透明加密令牌，绝不在外部平台卡片 JSON 中暴露审批 ID、
 *   卡片 ID 或内部用户 ID；回调验签并解封后必须核对 `connectionId`、`ownerUserId` 与过期时间，
 *   防止跨租户、跨用户或过期重放。
 * - `InteractiveCardTransport` 继承 `TextTransport`，飞书（T-11）、企业微信 / 钉钉（T-12）共用
 *   同一套业务卡片模型与回调处理，避免每新增一个通道重复散改业务代码。
 */

/** 支持人级身份绑定与双向对话的国内 IM 通道。 */
export const PERSON_IM_TRANSPORTS = [
  "wechat",
  "feishu",
  "dingtalk",
  "wecom",
] as const;
export type PersonImTransport = (typeof PERSON_IM_TRANSPORTS)[number];

export function isPersonImTransport(
  transport: string,
): transport is PersonImTransport {
  return (PERSON_IM_TRANSPORTS as readonly string[]).includes(transport);
}

export function personImLabel(transport: PersonImTransport): string {
  switch (transport) {
    case "feishu":
      return "飞书";
    case "dingtalk":
      return "钉钉";
    case "wecom":
      return "企业微信";
    case "wechat":
      return "微信";
  }
}

export type CardActionKind = "approval" | "handin" | "overdue" | "pick_agent";

export type ApprovalCardAction =
  | "allow_once"
  | "deny"
  | "allow_conversation"
  | "handled";

export type HandinCardAction = "accept" | "return";

export type OverdueCardAction = "nudge" | "extend" | "cancel";

export type PickAgentCardAction = "pick";

export type CardActionName =
  | ApprovalCardAction
  | HandinCardAction
  | OverdueCardAction
  | PickAgentCardAction;

export type ApprovalCard = {
  kind: "approval";
  botName: string;
  phrase: string;
  handedOff: boolean;
  offerConversation: boolean;
  conversationTitle: string | null;
  /** 卡片上没列出来的内容有多少、去哪里看全（`unshownWords`）；没有别的内容时不写。 */
  unshown?: string | null;
  detailUrl: string | null;
  actions: {
    primaryToken: string;
    denyToken: string;
    conversationToken?: string;
  };
};

export type HandinCard = {
  kind: "handin";
  botName: string;
  taskTitle: string;
  summary: string | null;
  detailUrl: string | null;
  actions: {
    acceptToken: string;
    returnToken: string;
  };
};

export type OverdueCard = {
  kind: "overdue";
  botName: string;
  taskTitle: string;
  dueLabel: string | null;
  detailUrl: string | null;
  actions: {
    nudgeToken: string;
    extendToken: string;
    cancelToken: string;
  };
};

export type BriefingCard = {
  kind: "briefing";
  title: string;
  body: string;
  boardUrl: string | null;
};

export type PickAgentCard = {
  kind: "pick_agent";
  title: string;
  hint: string;
  choices: {
    name: string;
    title: string | null;
    token: string;
  }[];
};

export type ResolvedCard = {
  kind: "resolved";
  title: string;
  summary: string;
  tone: "success" | "muted" | "danger";
  detailUrl: string | null;
};

export type InteractiveCard =
  | ApprovalCard
  | HandinCard
  | OverdueCard
  | BriefingCard
  | PickAgentCard
  | ResolvedCard;

export type InteractiveCardTransport = TextTransport & {
  readonly supportsInteractiveCards: true;
  sendCard(input: {
    id: string;
    address: string;
    card: InteractiveCard;
    transport?: BindingTransport;
    sender?: DeliverySender;
  }): Promise<{ id: string; status: "queued" | "sent"; note?: string }>;
  updateCard?(input: {
    messageId: string;
    card: InteractiveCard;
  }): Promise<void>;
};

export function isInteractiveCardTransport(
  transport: TextTransport | undefined,
): transport is InteractiveCardTransport {
  return Boolean(
    transport &&
      "supportsInteractiveCards" in transport &&
      (transport as Partial<InteractiveCardTransport>)
        .supportsInteractiveCards === true &&
      typeof (transport as Partial<InteractiveCardTransport>).sendCard ===
        "function",
  );
}

/** 供无交互卡片能力的通道或通知预览使用的纯文本降级格式。 */
export function formatCardFallbackText(card: InteractiveCard): string {
  switch (card.kind) {
    case "approval": {
      const where = card.conversationTitle
        ? `（在「${card.conversationTitle}」里）`
        : "";
      const head = card.handedOff
        ? `【${card.botName}】需要你亲自做：${card.phrase}`
        : `【${card.botName}】想要 ${card.phrase}`;
      const unshown = card.unshown ? `\n${card.unshown}` : "";
      const tail = card.detailUrl ? `\n详情：${card.detailUrl}` : "";
      return `${head}${where}${unshown}${tail}`;
    }
    case "handin": {
      const summary = card.summary ? `\n${card.summary}` : "";
      const tail = card.detailUrl ? `\n打开卡片：${card.detailUrl}` : "";
      return `【${card.botName}】已提交「${card.taskTitle}」，待验收。${summary}${tail}`;
    }
    case "overdue": {
      const due = card.dueLabel ? `（原定 ${card.dueLabel}）` : "";
      const tail = card.detailUrl ? `\n打开卡片：${card.detailUrl}` : "";
      return `【${card.botName}】的「${card.taskTitle}」已逾期${due}。${tail}`;
    }
    case "briefing": {
      const tail = card.boardUrl ? `\n打开看板：${card.boardUrl}` : "";
      return `${card.title}\n${card.body}${tail}`;
    }
    case "pick_agent": {
      const list = card.choices
        .map((choice, index) =>
          choice.title
            ? `${index + 1}. ${choice.name}（${choice.title}）`
            : `${index + 1}. ${choice.name}`,
        )
        .join("\n");
      return `${card.title}\n${card.hint}\n${list}`;
    }
    case "resolved": {
      const tail = card.detailUrl ? `\n详情：${card.detailUrl}` : "";
      return `${card.title}\n${card.summary}${tail}`;
    }
  }
}

export type CardActionClaims = {
  connectionId: string;
  ownerUserId: string;
  kind: CardActionKind;
  refId: string;
  action: CardActionName;
  expiresAtMs: number;
};

export type CardActionSigner = {
  seal(
    input: Omit<CardActionClaims, "expiresAtMs"> & {
      ttlMs?: number;
      /**
       * 生成紧凑格式（`xbca2.`）：将 `connectionId` 与 `ownerUserId` 绑定进 GCM AAD，
       * 使常规 UUID 令牌总长度严格控制在 128 字符以内，满足企业微信模板卡片 `button_list[].key` 上限。
       */
      compact?: boolean;
    },
  ): string;
  open(
    token: string,
    expected: { connectionId: string; ownerUserId: string },
  ): CardActionClaims | null;
};

const CARD_TOKEN_AAD = Buffer.from("xiongbao.card-action.v1", "utf8");
const CARD_TOKEN_PREFIX = "xbca1.";
const COMPACT_TOKEN_PREFIX = "xbca2.";
const DEFAULT_CARD_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const KIND_LIST: readonly CardActionKind[] = [
  "approval",
  "handin",
  "overdue",
  "pick_agent",
];
const ACTION_LIST: readonly CardActionName[] = [
  "allow_once",
  "deny",
  "allow_conversation",
  "handled",
  "accept",
  "return",
  "nudge",
  "extend",
  "cancel",
  "pick",
];

function compactAad(connectionId: string, ownerUserId: string): Buffer {
  return Buffer.from(
    `xiongbao.card-action.v2\0${connectionId}\0${ownerUserId}`,
    "utf8",
  );
}

function deriveCardKey(secret: string): Buffer {
  return createHash("sha256")
    .update("xiongbao.card-action.key.v1:")
    .update(secret)
    .digest();
}

/**
 * 签发并校验不透明加密按钮动作令牌（AES-256-GCM）。
 * 外部平台仅看到随机密文，无法反推出内部审批 ID、任务 ID 或用户 ID；
 * 解封时强校验 `connectionId`、`ownerUserId` 与有效期。
 * 支持标准格式（`xbca1.`）与紧凑 AAD 绑定格式（`xbca2.`，适配企业微信 128 字节 `EventKey` 上限）。
 */
export function createCardActionSigner(
  secret: string,
  now: () => number = Date.now,
): CardActionSigner {
  const key = deriveCardKey(secret);
  return {
    seal(input) {
      const ttlMs = input.ttlMs ?? DEFAULT_CARD_TOKEN_TTL_MS;
      if (input.compact) {
        const kindIdx = KIND_LIST.indexOf(input.kind);
        const actionIdx = ACTION_LIST.indexOf(input.action);
        if (kindIdx !== -1 && actionIdx !== -1) {
          const expiresAtMs = now() + ttlMs;
          const expSec = Math.max(
            0,
            Math.min(
              0xffffffff,
              ttlMs <= 0
                ? Math.floor(expiresAtMs / 1000)
                : Math.ceil(expiresAtMs / 1000),
            ),
          );
          const refBytes = Buffer.from(input.refId, "utf8");
          const plain = Buffer.allocUnsafe(6 + refBytes.byteLength);
          plain[0] = kindIdx;
          plain[1] = actionIdx;
          plain.writeUInt32BE(expSec, 2);
          refBytes.copy(plain, 6);
          const iv = randomBytes(IV_BYTES);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          cipher.setAAD(compactAad(input.connectionId, input.ownerUserId));
          const encrypted = Buffer.concat([
            cipher.update(plain),
            cipher.final(),
          ]);
          const tag = cipher.getAuthTag();
          return `${COMPACT_TOKEN_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`;
        }
      }
      const payload = JSON.stringify({
        v: 1,
        c: input.connectionId,
        u: input.ownerUserId,
        k: input.kind,
        r: input.refId,
        a: input.action,
        e: now() + ttlMs,
      });
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(CARD_TOKEN_AAD);
      const encrypted = Buffer.concat([
        cipher.update(payload, "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      return `${CARD_TOKEN_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString("base64url")}`;
    },
    open(token, expected) {
      if (typeof token !== "string") return null;
      if (token.startsWith(COMPACT_TOKEN_PREFIX)) {
        const body = token.slice(COMPACT_TOKEN_PREFIX.length);
        if (body.length < 40 || body.length > 4096) return null;
        let raw: Buffer;
        try {
          raw = Buffer.from(body, "base64url");
        } catch {
          return null;
        }
        if (raw.length <= IV_BYTES + TAG_BYTES + 6) return null;
        const iv = raw.subarray(0, IV_BYTES);
        const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
        const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
        let plain: Buffer;
        try {
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAAD(
            compactAad(expected.connectionId, expected.ownerUserId),
          );
          decipher.setAuthTag(tag);
          plain = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
          ]);
        } catch {
          return null;
        }
        if (plain.byteLength <= 6) return null;
        const kind = KIND_LIST[plain[0] ?? 255];
        const action = ACTION_LIST[plain[1] ?? 255];
        if (!kind || !action) return null;
        const expiresAtMs = plain.readUInt32BE(2) * 1000;
        if (expiresAtMs <= now()) return null;
        const refId = plain.subarray(6).toString("utf8");
        if (!refId) return null;
        return {
          connectionId: expected.connectionId,
          ownerUserId: expected.ownerUserId,
          kind,
          refId,
          action,
          expiresAtMs,
        };
      }
      if (!token.startsWith(CARD_TOKEN_PREFIX)) {
        return null;
      }
      const body = token.slice(CARD_TOKEN_PREFIX.length);
      if (body.length < 40 || body.length > 4096) return null;
      let raw: Buffer;
      try {
        raw = Buffer.from(body, "base64url");
      } catch {
        return null;
      }
      if (raw.length <= IV_BYTES + TAG_BYTES) return null;
      const iv = raw.subarray(0, IV_BYTES);
      const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
      const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
      let decoded: unknown;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(CARD_TOKEN_AAD);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]).toString("utf8");
        decoded = JSON.parse(plain);
      } catch {
        return null;
      }
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        return null;
      }
      const record = decoded as Record<string, unknown>;
      if (record.v !== 1) return null;
      if (
        typeof record.c !== "string" ||
        typeof record.u !== "string" ||
        typeof record.k !== "string" ||
        typeof record.r !== "string" ||
        typeof record.a !== "string" ||
        typeof record.e !== "number"
      ) {
        return null;
      }
      if (
        record.c !== expected.connectionId ||
        record.u !== expected.ownerUserId ||
        record.e <= now()
      ) {
        return null;
      }
      return {
        connectionId: record.c,
        ownerUserId: record.u,
        kind: record.k as CardActionKind,
        refId: record.r,
        action: record.a as CardActionName,
        expiresAtMs: record.e,
      };
    },
  };
}
