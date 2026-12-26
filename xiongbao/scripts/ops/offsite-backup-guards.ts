import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export const POLICY_VERSION = "1";
export const MAX_SECRET_SCAN_BYTES = 2 * 1024 * 1024;
export const ALLOWED_SLOT_FILES = new Set([
  "backup.xbbak",
  "manifest.json",
  "manifest.sig",
]);
export const ISOLATED_DB_NAME_PATTERN =
  /^(xiongbao_restore|xb_offsite_drill|xb_drill)_[a-z0-9_]{3,48}$/;
export const BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{5,80}$/i;
export const SITE_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const IMAGE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const FORBIDDEN_FILE_PATTERNS: ReadonlyArray<{
  rule: string;
  pattern: RegExp;
}> = [
  { rule: "dotenv-file", pattern: /^\.env(\..+)?$/i },
  { rule: "delivery-env-file", pattern: /^delivery\.env(\..+)?$/i },
  { rule: "pg-password-file", pattern: /^pgpassword(-.*)?$/i },
  { rule: "pgpass-file", pattern: /^\.pgpass$/i },
  { rule: "netrc-file", pattern: /^\.netrc$/i },
  { rule: "cloud-cli-config", pattern: /^(coscmd\.conf|\.cos\.yaml|\.cos\.yml|credentials)$/i },
  { rule: "private-key-ext", pattern: /\.(pem|key|p12|pfx|jks|kdbx)$/i },
  { rule: "ssh-private-key", pattern: /^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/i },
  { rule: "credentials-json", pattern: /^credentials(\..+)?\.json$/i },
  { rule: "backup-envelope-nested", pattern: /\.xbbak$/i },
];

const FORBIDDEN_CONTENT_PATTERNS: ReadonlyArray<{
  rule: string;
  pattern: RegExp;
}> = [
  { rule: "key-encryption-key-assignment", pattern: /\bKEY_ENCRYPTION_KEY\s*=\s*[^\s"'#]+/ },
  { rule: "better-auth-secret-assignment", pattern: /\bBETTER_AUTH_SECRET\s*=\s*[^\s"'#]+/ },
  {
    rule: "database-url-assignment",
    pattern: /\b(MIGRATION_|ROLE_WRITER_)?DATABASE_URL\s*=\s*postgres(ql)?:\/\/\S+/i,
  },
  { rule: "openai-api-key-assignment", pattern: /\bOPENAI_API_KEY\s*=\s*[^\s"'#]+/ },
  { rule: "media-api-key-assignment", pattern: /\bXIONGBAO_(IMAGE|VIDEO)_API_KEY\s*=\s*[^\s"'#]+/ },
  { rule: "crawl-token-assignment", pattern: /\bXIONGBAO_CRAWL_TOKEN\s*=\s*[^\s"'#]+/ },
  { rule: "phone-mcp-key-assignment", pattern: /\bPHONE_MCP_KEY\s*=\s*[^\s"'#]+/ },
  { rule: "secret-kv-assignment", pattern: /\b(SECRET_KEY|SecretKey|SecretId|ACCESS_KEY_SECRET)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{12,}/ },
  {
    rule: "private-key-pem-block",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    rule: "postgres-dsn-with-password",
    pattern: /postgres(?:ql)?:\/\/[^:\s/@]+:[^@\s/]+@/i,
  },
  { rule: "tencent-secret-id", pattern: /\bAKID[A-Za-z0-9]{16,}\b/ },
  { rule: "jdcloud-key-token", pattern: /\bJDC_[A-Za-z0-9]{16,}\b/ },
  { rule: "bearer-sk-token", pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
];

const SENSITIVE_FIELD_NAMES = new Set([
  "password",
  "passphrase",
  "secret",
  "secretid",
  "secretkey",
  "token",
  "apikey",
  "accesskey",
  "credential",
  "credentials",
  "authorization",
  "cookie",
  "setcookie",
  "dsn",
  "databaseurl",
  "migrationdatabaseurl",
  "rolewriterdatabaseurl",
  "privatekey",
  "encryptionkey",
  "keymaterial",
  "rawkey",
  "keybase64",
]);

const SAFE_FIELD_NAMES = new Set([
  "keyid",
  "keyseparated",
  "keyfilemode",
  "plaintextconfigcheck",
  "blockedcount",
  "scannedcount",
  "sessionscleared",
  "invitationsrevoked",
  "revokedapplied",
  "schemaledgersha256",
  "sha256",
  "treesha256",
  "presnapshottreesha256",
  "postsnapshottreesha256",
  "crosscomponenttoken",
]);

export interface ForbiddenFinding {
  rule: string;
  target: string;
  category: "filename" | "content" | "symlink";
}

export interface FreshnessResult {
  status: "OK" | "STALE_WARN" | "EXPIRED" | "MISSING" | "CLOCK_SKEW" | "INVALID";
  ageHours: number | null;
  warnAgeHours: number;
  maxAgeHours: number;
  alerts: Array<{
    severity: "info" | "warning" | "critical";
    code: string;
    message: string;
  }>;
}

export function isPathInside(childPath: string, parentPath: string): boolean {
  const rel = relative(parentPath, childPath);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}

export function safeRealPath(inputPath: string): string {
  try {
    return realpathSync(inputPath);
  } catch {
    return resolve(inputPath);
  }
}

export function assertValidRelativePath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute path rejected: ${redactText(normalized)}`);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Explicitly block NUL and control characters in archive paths.
  if (/[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error("Unsafe control character in path rejected");
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new Error(`Unsafe path segment rejected: ${redactText(normalized)}`);
    }
  }
  return parts.join("/");
}

export function checkKeyFileCustody(
  keyFilePath: string,
  disallowedParentDirs: string[],
): { resolvedPath: string; modeOctal: string } {
  const resolved = resolve(keyFilePath);
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error("Key file must not be a symbolic link");
  }
  if (!st.isFile()) {
    throw new Error("Key file must be a regular file");
  }
  if ((st.mode & 0o077) !== 0) {
    const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");
    throw new Error(
      `Key file permissions ${modeOctal} are too permissive; expected 0600 or 0400`,
    );
  }
  const realKey = realpathSync(resolved);
  for (const dir of disallowedParentDirs) {
    if (!dir) continue;
    const realDir = safeRealPath(dir);
    if (isPathInside(realKey, realDir)) {
      throw new Error(
        "Key file must be stored separately from backup source, archive, offsite, and restore directories",
      );
    }
  }
  return {
    resolvedPath: realKey,
    modeOctal: (st.mode & 0o777).toString(8).padStart(4, "0"),
  };
}

export function parseAndValidateKeyMaterial(rawText: string): Buffer {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Key file is empty");
  }
  let key: Buffer;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    const decoded = Buffer.from(trimmed, "base64");
    const canonical = decoded.toString("base64").replace(/=+$/, "");
    const inputNoPad = trimmed.replace(/=+$/, "");
    if (decoded.length !== 32 || canonical !== inputNoPad) {
      throw new Error("Key file must contain a 32-byte base64 or hex key");
    }
    key = decoded;
  }
  if (key.length !== 32) {
    throw new Error("Key file must contain a 32-byte base64 or hex key");
  }
  let allZero = true;
  const distinct = new Set<number>();
  for (const byte of key) {
    if (byte !== 0) allZero = false;
    distinct.add(byte);
  }
  if (allZero || distinct.size < 8) {
    throw new Error("Key file has insufficient entropy");
  }
  return key;
}

export function inspectFilenamePolicy(relPath: string): ForbiddenFinding | null {
  const name = basename(relPath);
  for (const entry of FORBIDDEN_FILE_PATTERNS) {
    if (entry.pattern.test(name)) {
      return {
        rule: entry.rule,
        target: redactPathLabel(relPath),
        category: "filename",
      };
    }
  }
  return null;
}

export function inspectFileContentPolicy(
  absPath: string,
  relPath: string,
  sizeBytes: number,
): ForbiddenFinding | null {
  if (sizeBytes === 0 || sizeBytes > MAX_SECRET_SCAN_BYTES) {
    return null;
  }
  const buf = readFileSync(absPath);
  // Skip binary payloads containing NUL bytes in the leading header window.
  const probe = buf.subarray(0, Math.min(buf.length, 4096));
  if (probe.includes(0)) {
    return null;
  }
  const text = buf.toString("utf8");
  for (const entry of FORBIDDEN_CONTENT_PATTERNS) {
    if (entry.pattern.test(text)) {
      return {
        rule: entry.rule,
        target: redactPathLabel(relPath),
        category: "content",
      };
    }
  }
  return null;
}

export function assertOfflineDbUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Database URL is invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Database URL must use postgres:// or postgresql:// scheme");
  }
  const socketHost = parsed.searchParams.get("host");
  if (socketHost?.startsWith("/")) {
    return parsed;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new Error("Offline database guard requires loopback host or Unix socket path");
  }
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      "Offline database guard refused non-loopback host; remote hosts are disabled",
    );
  }
  return parsed;
}

export function assertIsolatedDbName(dbName: string): string {
  if (!ISOLATED_DB_NAME_PATTERN.test(dbName)) {
    throw new Error(
      `Refusing non-isolated target database name; expected prefix xiongbao_restore_, xb_offsite_drill_, or xb_drill_ (got redacted length ${dbName.length})`,
    );
  }
  return dbName;
}

export function assertSafeSiteLabel(label: string, flagName: string): string {
  if (!SITE_LABEL_PATTERN.test(label)) {
    throw new Error(`Invalid ${flagName}: expected alphanumeric label with ._-`);
  }
  return label;
}

export function assertSafeBackupId(backupId: string): string {
  if (!BACKUP_ID_PATTERN.test(backupId)) {
    throw new Error("Invalid backup ID format");
  }
  return backupId;
}

export function evaluateFreshness(options: {
  createdAtIso: string | null;
  nowIso?: string;
  warnAgeHours: number;
  maxAgeHours: number;
  partialTransfers?: number;
}): FreshnessResult {
  const { warnAgeHours, maxAgeHours, partialTransfers = 0 } = options;
  if (!Number.isFinite(warnAgeHours) || warnAgeHours <= 0) {
    throw new Error("--warn-age-hours must be a positive number");
  }
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < warnAgeHours) {
    throw new Error("--max-age-hours must be >= --warn-age-hours");
  }
  const alerts: FreshnessResult["alerts"] = [];
  if (partialTransfers > 0) {
    alerts.push({
      severity: "warning",
      code: "PARTIAL_TRANSFER_PRESENT",
      message: `Detected ${partialTransfers} incomplete .partial transfer directory(ies)`,
    });
  }
  if (!options.createdAtIso) {
    alerts.push({
      severity: "critical",
      code: "BACKUP_MISSING",
      message: "No committed offsite backup manifest was found",
    });
    return {
      status: "MISSING",
      ageHours: null,
      warnAgeHours,
      maxAgeHours,
      alerts,
    };
  }
  const createdMs = Date.parse(options.createdAtIso);
  const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) {
    alerts.push({
      severity: "critical",
      code: "INVALID_TIMESTAMP",
      message: "Backup createdAt or reference now timestamp could not be parsed",
    });
    return {
      status: "INVALID",
      ageHours: null,
      warnAgeHours,
      maxAgeHours,
      alerts,
    };
  }
  const diffMs = nowMs - createdMs;
  const ageHours = Math.round((diffMs / 3_600_000) * 100) / 100;
  // Allow up to 5 minutes of clock drift before flagging future timestamps.
  if (diffMs < -300_000) {
    alerts.push({
      severity: "critical",
      code: "CLOCK_SKEW_FUTURE_BACKUP",
      message: `Backup timestamp is ${Math.abs(ageHours)}h in the future relative to reference clock`,
    });
    return {
      status: "CLOCK_SKEW",
      ageHours,
      warnAgeHours,
      maxAgeHours,
      alerts,
    };
  }
  if (diffMs > maxAgeHours * 3_600_000) {
    alerts.push({
      severity: "critical",
      code: "BACKUP_EXPIRED",
      message: `Latest offsite backup age (${ageHours}h) exceeds critical limit (${maxAgeHours}h)`,
    });
    return {
      status: "EXPIRED",
      ageHours,
      warnAgeHours,
      maxAgeHours,
      alerts,
    };
  }
  if (diffMs > warnAgeHours * 3_600_000) {
    alerts.push({
      severity: "warning",
      code: "BACKUP_STALE",
      message: `Latest offsite backup age (${ageHours}h) exceeds warning threshold (${warnAgeHours}h)`,
    });
    return {
      status: "STALE_WARN",
      ageHours,
      warnAgeHours,
      maxAgeHours,
      alerts,
    };
  }
  return {
    status: "OK",
    ageHours,
    warnAgeHours,
    maxAgeHours,
    alerts,
  };
}

export function redactPathLabel(input: string): string {
  const normalized = input.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return "[PATH]";
  const top = segments[0];
  if (top === "workspace" || top === "profiles") {
    return `${top}/[entry:${segments.length - 1}]`;
  }
  return `[PATH:${basename(normalized).slice(0, 48)}]`;
}

export function redactText(raw: string): string {
  let out = raw;
  out = out.replace(
    /postgres(?:ql)?:\/\/([^:\s/@]+):([^@\s/]+)@([^\s/]+)/gi,
    "postgres://[REDACTED]@[HOST]",
  );
  out = out.replace(
    /https?:\/\/([^:\s/@]+):([^@\s/]+)@([^\s/]+)/gi,
    "https://[REDACTED]@[HOST]",
  );
  out = out.replace(
    /\b(KEY_ENCRYPTION_KEY|BETTER_AUTH_SECRET|OPENAI_API_KEY|XIONGBAO_(?:IMAGE|VIDEO)_API_KEY|XIONGBAO_CRAWL_TOKEN|PHONE_MCP_KEY|SECRET_KEY|ACCESS_KEY_SECRET|PASSWORD|PASSWD|TOKEN|SECRET|SecretKey|SecretId)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1$2[REDACTED]",
  );
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
  out = out.replace(/\bAKID[A-Za-z0-9]{12,}\b/g, "[REDACTED_CLOUD_ID]");
  out = out.replace(/\bJDC_[A-Za-z0-9]{12,}\b/g, "[REDACTED_CLOUD_ID]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  out = out.replace(
    /\b([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    "$1***$3",
  );
  // Mask IPv4 literals so real host addresses never leak into receipts.
  out = out.replace(
    /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g,
    "[REDACTED_IP]",
  );
  return out;
}

export function redactValue(value: unknown, fieldName = ""): unknown {
  const normalizedKey = fieldName.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalizedKey && !SAFE_FIELD_NAMES.has(normalizedKey)) {
    if (SENSITIVE_FIELD_NAMES.has(normalizedKey)) {
      return "[REDACTED]";
    }
    if (
      normalizedKey.endsWith("secret") ||
      normalizedKey.endsWith("password") ||
      normalizedKey.endsWith("token") ||
      normalizedKey.endsWith("apikey") ||
      normalizedKey.endsWith("privatekey") ||
      normalizedKey.endsWith("credential")
    ) {
      return "[REDACTED]";
    }
  }
  if (typeof value === "string") {
    if (SAFE_FIELD_NAMES.has(normalizedKey) && SHA256_HEX_PATTERN.test(value)) {
      return value;
    }
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}

export function sanitizePgError(stderr: string): string {
  const compact = stderr.replace(/\s+/g, " ").trim().slice(0, 400);
  return redactText(compact) || "command failed without stderr";
}
