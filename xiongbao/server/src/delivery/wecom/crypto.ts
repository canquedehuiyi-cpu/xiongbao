import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * 企业微信回调官方验签与 AES-256-CBC（WXBizMsgCrypt）加解密与 XXE 安全 XML 解析（路线图 T-12）。
 *
 * 安全铁律：
 * - SHA-1 回调签名与解密末尾 `receiveId === corpId` 均采用常量时间比较（`timingSafeEqual`）；
 * - PKCS#7（32 字节块）去填充逐字节全量校验，拒绝异常填充；
 * - XML 解析器显式拒绝 `<!DOCTYPE` 与 `<!ENTITY`，完全杜绝 XXE 与实体膨胀攻击。
 */

const WECOM_BLOCK_SIZE = 32;
const ENCODING_AES_KEY_PATTERN = /^[A-Za-z0-9+/]{43}$/;
const SHA1_HEX_PATTERN = /^[0-9a-f]{40}$/i;

export class WeComCryptoError extends Error {
  override name = "WeComCryptoError";
  constructor(
    readonly code:
      | "invalid_aes_key"
      | "invalid_signature"
      | "decrypt_failed"
      | "corp_mismatch"
      | "invalid_xml",
    message: string,
  ) {
    super(message);
  }
}

export function isValidWeComEncodingAesKey(value: string): boolean {
  if (!ENCODING_AES_KEY_PATTERN.test(value)) return false;
  try {
    return Buffer.from(`${value}=`, "base64").byteLength === 32;
  } catch {
    return false;
  }
}

function decodeAesKey(encodingAesKey: string): Buffer {
  if (!ENCODING_AES_KEY_PATTERN.test(encodingAesKey)) {
    throw new WeComCryptoError(
      "invalid_aes_key",
      "EncodingAESKey 格式无效（应为 43 位 Base64 字符）。",
    );
  }
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.byteLength !== 32) {
    throw new WeComCryptoError(
      "invalid_aes_key",
      "EncodingAESKey 解码长度无效。",
    );
  }
  return key;
}

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function computeWeComSignature(input: {
  token: string;
  timestamp: string;
  nonce: string;
  encrypt: string;
}): string {
  const joined = [input.token, input.timestamp, input.nonce, input.encrypt]
    .sort()
    .join("");
  return createHash("sha1").update(joined, "utf8").digest("hex");
}

export function verifyWeComSignature(input: {
  token: string;
  timestamp: string;
  nonce: string;
  encrypt: string;
  signature: string;
}): boolean {
  if (
    !input.token ||
    !input.timestamp ||
    !input.nonce ||
    !input.encrypt ||
    !SHA1_HEX_PATTERN.test(input.signature)
  ) {
    return false;
  }
  const expected = computeWeComSignature(input);
  return safeEqualUtf8(expected, input.signature.toLowerCase());
}

export function encryptWeComMessage(input: {
  encodingAesKey: string;
  corpId: string;
  message: string;
  nonce16?: Buffer;
}): string {
  const aesKey = decodeAesKey(input.encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const prefix =
    input.nonce16 && input.nonce16.byteLength === 16
      ? input.nonce16
      : randomBytes(16);
  const msgBuf = Buffer.from(input.message, "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(msgBuf.byteLength, 0);
  const corpBuf = Buffer.from(input.corpId, "utf8");
  const body = Buffer.concat([prefix, lenBuf, msgBuf, corpBuf]);
  const padLen =
    WECOM_BLOCK_SIZE - (body.byteLength % WECOM_BLOCK_SIZE) || WECOM_BLOCK_SIZE;
  const padding = Buffer.alloc(padLen, padLen);
  const plain = Buffer.concat([body, padding]);
  const cipher = createCipheriv("aes-256-cbc", aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString(
    "base64",
  );
}

export function decryptWeComMessage(input: {
  encodingAesKey: string;
  corpId: string;
  encrypt: string;
}): string {
  const aesKey = decodeAesKey(input.encodingAesKey);
  const iv = aesKey.subarray(0, 16);
  const ciphertext = Buffer.from(input.encrypt, "base64");
  if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
    throw new WeComCryptoError("decrypt_failed", "密文长度无效。");
  }
  let padded: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-cbc", aesKey, iv);
    decipher.setAutoPadding(false);
    padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new WeComCryptoError("decrypt_failed", "密文解密失败。");
  }
  if (padded.byteLength < 20) {
    throw new WeComCryptoError("decrypt_failed", "解密明文长度异常。");
  }
  const padLen = padded[padded.byteLength - 1] ?? 0;
  if (padLen < 1 || padLen > WECOM_BLOCK_SIZE || padLen > padded.byteLength) {
    throw new WeComCryptoError("decrypt_failed", "PKCS#7 填充无效。");
  }
  let badPad = 0;
  for (let i = padded.byteLength - padLen; i < padded.byteLength; i += 1) {
    badPad |= (padded[i] ?? 0) ^ padLen;
  }
  if (badPad !== 0) {
    throw new WeComCryptoError("decrypt_failed", "PKCS#7 填充校验失败。");
  }
  const plain = padded.subarray(0, padded.byteLength - padLen);
  if (plain.byteLength < 20) {
    throw new WeComCryptoError("decrypt_failed", "解密内容结构不完整。");
  }
  const msgLen = plain.readUInt32BE(16);
  if (20 + msgLen > plain.byteLength) {
    throw new WeComCryptoError("decrypt_failed", "消息长度越界。");
  }
  const message = plain.subarray(20, 20 + msgLen).toString("utf8");
  const receiveId = plain.subarray(20 + msgLen).toString("utf8");
  if (!safeEqualUtf8(receiveId, input.corpId)) {
    throw new WeComCryptoError(
      "corp_mismatch",
      "回调 CorpID 与当前应用不匹配。",
    );
  }
  return message;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * 轻量且抗 XXE 的企业微信 XML 扁平字段解析器：
 * 仅解析 `<Tag><![CDATA[...]]></Tag>` 或 `<Tag>...</Tag>`，严禁 DTD / 外部实体。
 */
export function parseWeComXml(xml: string): Record<string, string> {
  if (
    typeof xml !== "string" ||
    xml.length === 0 ||
    /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)
  ) {
    throw new WeComCryptoError("invalid_xml", "XML 载荷不合法或包含禁用声明。");
  }
  const rootMatch = /<xml\b[^>]*>([\s\S]*?)<\/xml>/i.exec(xml);
  if (!rootMatch?.[1]) {
    throw new WeComCryptoError("invalid_xml", "缺少 <xml> 根节点。");
  }
  const inner = rootMatch[1];
  const fields: Record<string, string> = {};
  const tagPattern =
    /<([A-Za-z0-9_]+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/g;
  for (const match of inner.matchAll(tagPattern)) {
    const key = match[1];
    if (!key) continue;
    const raw = match[2] !== undefined ? match[2] : unescapeXml(match[3] ?? "");
    fields[key] = raw;
  }
  return fields;
}
