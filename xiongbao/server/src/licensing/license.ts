import { createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * 私有化商业授权离线校验引擎（路线图 T-17）：
 *
 * - 使用 Node/Bun 内置 Ed25519 非对称签名（零第三方依赖），支持完全断网的私有化内网部署验签；
 * - 令牌格式：`xb1.<base64url(utf8 JSON payload)>.<base64url(64B Ed25519 signature)>`；
 * - 兼容开源/社区默认模式：未配置 `XIONGBAO_LICENSE_KEY` 且未开启 `XIONGBAO_LICENSE_ENFORCE=on` 时，
 *   以社区版状态平滑运行，不阻断既有个人版/开源部署与 CI 流程；
 * - 校验维度：Ed25519 签名、生效时间（`issuedAt`）、到期时间与宽限期（`expiresAt` + `graceDays`）、
 *   席位上限（`seats`，`0` 表示不限席位）以及模块特性开关（`features`）。
 */

export const LICENSE_TOKEN_PREFIX = "xb1";

export const LICENSE_EDITIONS = ["community", "team", "enterprise"] as const;
export type LicenseEdition = (typeof LICENSE_EDITIONS)[number];

export const licensePayloadSchema = z.strictObject({
  version: z.literal(1),
  licenseId: z.string().trim().min(1).max(128),
  customer: z.string().trim().min(1).max(200),
  edition: z.enum(LICENSE_EDITIONS),
  /** 最大授权席位数（0 表示不限席位）。 */
  seats: z.number().int().min(0).max(1_000_000),
  /** ISO-8601 UTC 生效时间。 */
  issuedAt: z.string().datetime({ offset: true }),
  /** ISO-8601 UTC 到期时间。 */
  expiresAt: z.string().datetime({ offset: true }),
  /** 到期后只读/告警宽限天数（默认 7 天，0–90 天）。 */
  graceDays: z.number().int().min(0).max(90).default(7),
  /** 已开通的企业特性开关（如 `multi_replica_ha`、`scim_rbac`、`im_channels`、`department_billing`）。 */
  features: z.array(z.string().trim().min(1).max(80)).max(100).default([]),
});

export type LicensePayload = z.infer<typeof licensePayloadSchema>;

export type LicenseStatus =
  | "community_unlicensed"
  | "active"
  | "grace"
  | "expired"
  | "not_yet_valid"
  | "seat_limit_exceeded"
  | "invalid"
  | "missing";

export type LicenseState = {
  enforced: boolean;
  valid: boolean;
  status: LicenseStatus;
  edition: LicenseEdition;
  licenseId: string | null;
  customer: string | null;
  seats: {
    limit: number | null;
    used: number | null;
    exceeded: boolean;
  };
  issuedAt: string | null;
  expiresAt: string | null;
  daysRemaining: number | null;
  features: string[];
  reason: string | null;
};

/** 使用 Ed25519 私钥 PEM 签发离线授权令牌（供发证工具与测试使用）。 */
export function signLicenseToken(
  payload: Omit<LicensePayload, "graceDays" | "features"> & {
    graceDays?: number;
    features?: string[];
  },
  privateKeyPem: string,
): string {
  const parsed = licensePayloadSchema.parse(payload);
  const encodedPayload = Buffer.from(JSON.stringify(parsed), "utf8").toString(
    "base64url",
  );
  const signingInput = Buffer.from(
    `${LICENSE_TOKEN_PREFIX}.${encodedPayload}`,
    "utf8",
  );
  const signature = sign(null, signingInput, privateKeyPem).toString(
    "base64url",
  );
  return `${LICENSE_TOKEN_PREFIX}.${encodedPayload}.${signature}`;
}

export type VerifiedLicenseResult =
  | { ok: true; payload: LicensePayload }
  | { ok: false; error: string };

/** 离线校验授权令牌的格式、Ed25519 签名与载荷 Schema。 */
export function verifyLicenseToken(
  token: string,
  publicKeyPem: string,
): VerifiedLicenseResult {
  const trimmed = token.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts[0] !== LICENSE_TOKEN_PREFIX) {
    return {
      ok: false,
      error: "授权令牌格式无效，应为 xb1.<payload>.<signature>。",
    };
  }
  const encodedPayload = parts[1] ?? "";
  const encodedSig = parts[2] ?? "";
  if (!encodedPayload || !encodedSig) {
    return { ok: false, error: "授权令牌缺少载荷或签名段。" };
  }

  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    return { ok: false, error: "授权验签公钥（Ed25519 PEM）无法解析。" };
  }

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(encodedSig, "base64url");
  } catch {
    return { ok: false, error: "授权签名编码无效。" };
  }
  if (sigBytes.length !== 64) {
    return { ok: false, error: "授权签名长度异常（Ed25519 应为 64 字节）。" };
  }

  const signingInput = Buffer.from(
    `${LICENSE_TOKEN_PREFIX}.${encodedPayload}`,
    "utf8",
  );
  let verified = false;
  try {
    verified = verify(null, signingInput, publicKey, sigBytes);
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, error: "授权签名校验未通过，令牌可能已被篡改。" };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    );
  } catch {
    return { ok: false, error: "授权载荷不是合法 JSON。" };
  }

  const parsed = licensePayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      error: `授权载荷字段不合法：${parsed.error.issues[0]?.message ?? "schema error"}`,
    };
  }
  if (Date.parse(parsed.data.expiresAt) <= Date.parse(parsed.data.issuedAt)) {
    return { ok: false, error: "授权到期时间必须晚于签发时间。" };
  }

  return { ok: true, payload: parsed.data };
}

function readEnvOrFile(
  env: Readonly<Record<string, string | undefined>>,
  directKey: string,
  fileKey: string,
): { value: string | null; readError: string | null } {
  const direct = env[directKey]?.trim();
  if (direct) return { value: direct.replaceAll("\\n", "\n"), readError: null };
  const filePath = env[fileKey]?.trim();
  if (!filePath) return { value: null, readError: null };
  try {
    const content = readFileSync(filePath, "utf8").trim();
    return { value: content || null, readError: null };
  } catch {
    return { value: null, readError: `无法读取授权配置文件 ${fileKey}。` };
  }
}

/**
 * 解析当前部署的商业授权状态：
 * - `XIONGBAO_LICENSE_KEY` / `XIONGBAO_LICENSE_KEY_FILE`：离线签名授权令牌；
 * - `XIONGBAO_LICENSE_PUBLIC_KEY` / `XIONGBAO_LICENSE_PUBLIC_KEY_FILE`：Ed25519 验签公钥 PEM；
 * - `XIONGBAO_LICENSE_ENFORCE=on`：是否强制要求有效商业授权（默认 `off`，保持开源社区版兼容）。
 */
export function resolveLicenseState(
  env: Readonly<Record<string, string | undefined>> = process.env,
  activeSeats: number | null = null,
  nowMs: number = Date.now(),
): LicenseState {
  const enforced =
    (env.XIONGBAO_LICENSE_ENFORCE ?? "").trim().toLowerCase() === "on" ||
    (env.XIONGBAO_LICENSE_ENFORCE ?? "").trim() === "1";

  const keyRes = readEnvOrFile(
    env,
    "XIONGBAO_LICENSE_KEY",
    "XIONGBAO_LICENSE_KEY_FILE",
  );
  const pubRes = readEnvOrFile(
    env,
    "XIONGBAO_LICENSE_PUBLIC_KEY",
    "XIONGBAO_LICENSE_PUBLIC_KEY_FILE",
  );

  if (keyRes.readError || pubRes.readError) {
    return {
      enforced,
      valid: !enforced,
      status: "invalid",
      edition: "community",
      licenseId: null,
      customer: null,
      seats: { limit: null, used: activeSeats, exceeded: false },
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      features: [],
      reason: keyRes.readError ?? pubRes.readError,
    };
  }

  if (!keyRes.value) {
    return {
      enforced,
      valid: !enforced,
      status: enforced ? "missing" : "community_unlicensed",
      edition: "community",
      licenseId: null,
      customer: null,
      seats: { limit: null, used: activeSeats, exceeded: false },
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      features: [],
      reason: enforced
        ? "已开启 XIONGBAO_LICENSE_ENFORCE，但未配置 XIONGBAO_LICENSE_KEY。"
        : null,
    };
  }

  if (!pubRes.value) {
    return {
      enforced,
      valid: false,
      status: "invalid",
      edition: "community",
      licenseId: null,
      customer: null,
      seats: { limit: null, used: activeSeats, exceeded: false },
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      features: [],
      reason:
        "已配置 XIONGBAO_LICENSE_KEY，但缺少 XIONGBAO_LICENSE_PUBLIC_KEY 验签公钥。",
    };
  }

  const verified = verifyLicenseToken(keyRes.value, pubRes.value);
  if (!verified.ok) {
    return {
      enforced,
      valid: false,
      status: "invalid",
      edition: "community",
      licenseId: null,
      customer: null,
      seats: { limit: null, used: activeSeats, exceeded: false },
      issuedAt: null,
      expiresAt: null,
      daysRemaining: null,
      features: [],
      reason: verified.error,
    };
  }

  const { payload } = verified;
  const issuedMs = Date.parse(payload.issuedAt);
  const expiresMs = Date.parse(payload.expiresAt);
  const graceEndMs = expiresMs + payload.graceDays * 24 * 60 * 60 * 1000;
  const seatLimit = payload.seats === 0 ? null : payload.seats;
  const seatExceeded =
    seatLimit !== null && activeSeats !== null && activeSeats > seatLimit;
  const daysRemaining = Math.ceil((expiresMs - nowMs) / (24 * 60 * 60 * 1000));

  let status: LicenseStatus = "active";
  let valid = true;
  let reason: string | null = null;

  if (nowMs < issuedMs) {
    status = "not_yet_valid";
    valid = false;
    reason = `授权尚未到生效时间（${payload.issuedAt}）。`;
  } else if (nowMs > graceEndMs) {
    status = "expired";
    valid = false;
    reason = `商业授权已于 ${payload.expiresAt} 到期并超过 ${payload.graceDays} 天宽限期。`;
  } else if (nowMs > expiresMs) {
    status = "grace";
    valid = true;
    reason = `商业授权已于 ${payload.expiresAt} 到期，当前处于 ${payload.graceDays} 天宽限期内，请尽快续期。`;
  } else if (seatExceeded) {
    status = "seat_limit_exceeded";
    valid = false;
    reason = `当前活跃成员数（${activeSeats}）已超过授权席位上限（${seatLimit}）。`;
  }

  return {
    enforced,
    valid,
    status,
    edition: payload.edition,
    licenseId: payload.licenseId,
    customer: payload.customer,
    seats: {
      limit: seatLimit,
      used: activeSeats,
      exceeded: seatExceeded,
    },
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    daysRemaining,
    features: [...new Set(payload.features)].sort(),
    reason,
  };
}

/** 判断当前有效授权是否包含指定企业特性开关（支持 `*` 全功能通配）。 */
export function hasLicenseFeature(
  state: LicenseState,
  feature: string,
): boolean {
  if (!state.valid) return false;
  if (state.status === "community_unlicensed" && !state.enforced) return true;
  return state.features.includes("*") || state.features.includes(feature);
}
