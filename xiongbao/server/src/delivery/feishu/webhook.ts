import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

/**
 * 飞书 HTTP Webhook 事件订阅与卡片回调验签 / 解密（路线图 T-11）。
 *
 * - 严格按飞书开放平台 v2 规则执行：
 *   1. 若配置了 `encryptKey`，必须校验 `X-Lark-Request-Timestamp`（默认 5 分钟防重放窗口）、
 *      `X-Lark-Request-Nonce` 与 `X-Lark-Signature = sha256(timestamp + nonce + encryptKey + rawBody)`
 *      （常量时间比较）；若请求体含 `encrypt` 字段，则以 `sha256(encryptKey)` 作为 AES-256-CBC 密钥、
 *      密文前 16 字节作为 IV 解密后再解析 JSON。
 *   2. 若仅配置了 `verificationToken`（未启用加密），使用常量时间比较校验顶层 `token` 或 `header.token`。
 *   3. 若既未配置 `encryptKey` 也未配置 `verificationToken`，一律拒绝（fail-closed），绝不接受未鉴权回调。
 */

export const DEFAULT_WEBHOOK_MAX_SKEW_MS = 5 * 60 * 1000;

export class FeishuWebhookAuthError extends Error {
  override name = "FeishuWebhookAuthError";
}

function safeEqualText(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function computeFeishuWebhookSignature(input: {
  timestamp: string;
  nonce: string;
  encryptKey: string;
  rawBody: string;
}): string {
  return createHash("sha256")
    .update(input.timestamp)
    .update(input.nonce)
    .update(input.encryptKey)
    .update(input.rawBody)
    .digest("hex");
}

export function verifyFeishuWebhookSignature(input: {
  timestamp: string | null | undefined;
  nonce: string | null | undefined;
  signature: string | null | undefined;
  encryptKey: string;
  rawBody: string;
  nowMs?: number;
  maxSkewMs?: number;
}): boolean {
  const timestamp = input.timestamp?.trim();
  const nonce = input.nonce?.trim();
  const signature = input.signature?.trim().toLowerCase();
  if (!timestamp || !nonce || !signature) return false;
  if (!/^\d{9,13}$/.test(timestamp)) return false;
  const parsedSec = Number(timestamp);
  if (!Number.isFinite(parsedSec)) return false;
  const tsMs = timestamp.length > 10 ? parsedSec : parsedSec * 1000;
  const nowMs = input.nowMs ?? Date.now();
  const maxSkewMs = input.maxSkewMs ?? DEFAULT_WEBHOOK_MAX_SKEW_MS;
  if (Math.abs(nowMs - tsMs) > maxSkewMs) return false;
  const expected = computeFeishuWebhookSignature({
    timestamp,
    nonce,
    encryptKey: input.encryptKey,
    rawBody: input.rawBody,
  });
  return safeEqualText(signature, expected);
}

export function decryptFeishuWebhookPayload(
  encryptBase64: string,
  encryptKey: string,
): Record<string, unknown> {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const raw = Buffer.from(encryptBase64, "base64");
  if (raw.length < 32 || (raw.length - 16) % 16 !== 0) {
    throw new FeishuWebhookAuthError("飞书回调密文格式无效。");
  }
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  let plaintext: string;
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new FeishuWebhookAuthError("飞书回调密文解密失败。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new FeishuWebhookAuthError("飞书回调解密内容不是有效 JSON。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FeishuWebhookAuthError("飞书回调解密内容不是对象。");
  }
  return parsed as Record<string, unknown>;
}

function headerLookup(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

export function verifyAndDecodeFeishuWebhook(input: {
  headers: Headers | Record<string, string | undefined>;
  rawBody: string;
  encryptKey?: string;
  verificationToken?: string;
  nowMs?: number;
  maxSkewMs?: number;
}): Record<string, unknown> {
  const encryptKey = input.encryptKey?.trim() || "";
  const verificationToken = input.verificationToken?.trim() || "";
  if (!encryptKey && !verificationToken) {
    throw new FeishuWebhookAuthError(
      "未配置飞书 Webhook 签名密钥或校验令牌，已拒绝回调。",
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(input.rawBody);
  } catch {
    throw new FeishuWebhookAuthError("飞书回调请求体不是有效 JSON。");
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new FeishuWebhookAuthError("飞书回调请求体必须是 JSON 对象。");
  }
  const outer = parsedRaw as Record<string, unknown>;

  if (encryptKey) {
    const sigOk = verifyFeishuWebhookSignature({
      timestamp: headerLookup(input.headers, "x-lark-request-timestamp"),
      nonce: headerLookup(input.headers, "x-lark-request-nonce"),
      signature: headerLookup(input.headers, "x-lark-signature"),
      encryptKey,
      rawBody: input.rawBody,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.maxSkewMs !== undefined ? { maxSkewMs: input.maxSkewMs } : {}),
    });
    if (!sigOk) {
      throw new FeishuWebhookAuthError("飞书 Webhook 签名校验失败或已过期。");
    }
  }

  let payload: Record<string, unknown> = outer;
  if (typeof outer.encrypt === "string") {
    if (!encryptKey) {
      throw new FeishuWebhookAuthError(
        "收到加密飞书回调，但未配置 Encrypt Key。",
      );
    }
    payload = decryptFeishuWebhookPayload(outer.encrypt, encryptKey);
  } else if (encryptKey && !verificationToken) {
    // 仅配了 encryptKey 时也已通过上面的 X-Lark-Signature 验签，允许明文签名回调。
  }

  if (verificationToken) {
    const header =
      payload.header &&
      typeof payload.header === "object" &&
      !Array.isArray(payload.header)
        ? (payload.header as Record<string, unknown>)
        : undefined;
    const candidate =
      typeof header?.token === "string"
        ? header.token
        : typeof payload.token === "string"
          ? payload.token
          : undefined;
    if (!candidate || !safeEqualText(candidate, verificationToken)) {
      throw new FeishuWebhookAuthError("飞书 Webhook 校验令牌不匹配。");
    }
  }

  return payload;
}
