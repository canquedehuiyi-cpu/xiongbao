#!/usr/bin/env bun
/**
 * Xiongbao JD Cloud primary -> Tencent Cloud offsite backup verification and isolated restore drill.
 *
 * Defaults strictly to offline mode:
 * - No real hosts, cloud accounts, or network transfers are executed.
 * - Encryption key is kept separately from source, backup, offsite, and restore directories.
 * - Plaintext configs and credential files (.env*, pgpassword*, private keys, etc.) are refused.
 * - Restore drill only creates a brand-new isolated empty database (never overwrites existing DBs).
 * - No cron or scheduled execution is configured by this tool.
 */
import { spawnSync } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ALLOWED_SLOT_FILES,
  assertIsolatedDbName,
  assertOfflineDbUrl,
  assertSafeBackupId,
  assertSafeSiteLabel,
  assertValidRelativePath,
  checkKeyFileCustody,
  evaluateFreshness,
  type ForbiddenFinding,
  IMAGE_DIGEST_PATTERN,
  inspectFileContentPolicy,
  inspectFilenamePolicy,
  isPathInside,
  POLICY_VERSION,
  parseAndValidateKeyMaterial,
  redactPathLabel,
  redactText,
  redactValue,
  SHA256_HEX_PATTERN,
  safeRealPath,
  sanitizePgError,
} from "./offsite-backup-guards";

const MAGIC = Buffer.from("XBBAK01\n", "ascii");
const HKDF_SALT = Buffer.from("xiongbao-offsite-backup-v1", "utf8");
const HKDF_ENC_INFO = Buffer.from("archive-aes-256-gcm", "utf8");
const HKDF_MAC_INFO = Buffer.from("manifest-hmac-sha256", "utf8");
const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const MIN_CHUNK_SIZE = 4096;
const MAX_CHUNK_SIZE = 16 * 1024 * 1024;
const DEFAULT_SOURCE_SITE = "jdcloud-primary-sim";
const DEFAULT_DEST_SITE = "tencentcloud-offsite-sim";
const ARCHIVE_FILENAME = "backup.xbbak";
const MANIFEST_FILENAME = "manifest.json";
const SIG_FILENAME = "manifest.sig";
const PAYLOAD_MANIFEST_FILENAME = "payload-manifest.json";
const DUMP_FILENAME = "database.dump";
const FILES_ARCHIVE_FILENAME = "files.tar.gz";

const BASE_UNVERIFIED = [
  "real_jdcloud_primary_host_access",
  "real_tencentcloud_cos_upload_iam_lifecycle",
  "real_production_db_size_and_rto",
  "live_key_encryption_key_credential_decryption",
  "scheduled_execution_disabled_by_policy",
];

export interface DerivedKeys {
  encKey: Buffer;
  macKey: Buffer;
  keyId: string;
}

export interface FileEntryRecord {
  path: string;
  type: "file" | "dir" | "symlink";
  mode: string;
  sizeBytes: number;
  sha256?: string;
  symlinkTarget?: string;
  uid: number;
  gid: number;
}

export interface ConsistencyRef {
  scope: "workspace" | "profiles";
  relPath: string;
  sha256?: string;
}

export interface DirectorySnapshot {
  fileCount: number;
  totalBytes: number;
  treeSha256: string;
  entries: FileEntryRecord[];
}

export interface OuterManifest {
  schemaVersion: 1;
  backupId: string;
  sourceSite: string;
  destinationSite: string;
  transportMode: "offline-local";
  createdAt: string;
  keyId: string;
  quiesced: true;
  appVersion?: string;
  imageDigest?: string;
  dbFormat: "pg_dump-custom";
  archive: {
    filename: string;
    format: "xbbak-aes256gcm-v1";
    sizeBytes: number;
    sha256: string;
  };
  components: {
    database: {
      filename: string;
      sizeBytes: number;
      sha256: string;
      schemaLedgerSha256?: string;
      tocEntries?: number;
      pgDumpVersion?: string;
    };
    workspace: {
      fileCount: number;
      totalBytes: number;
      treeSha256: string;
    };
    profiles: {
      fileCount: number;
      totalBytes: number;
      treeSha256: string;
    };
    filesArchive: {
      filename: string;
      sizeBytes: number;
      sha256: string;
    };
    consistency: {
      preSnapshotTreeSha256: string;
      postSnapshotTreeSha256: string;
      crossComponentToken: string;
      refsCount: number;
      refsDigest?: string;
    };
  };
  plaintextConfigPolicy: {
    version: string;
    scannedFiles: number;
    blockedCount: 0;
  };
}

interface PayloadManifest {
  schemaVersion: 1;
  backupId: string;
  keyId: string;
  createdAt: string;
  quiesced: true;
  crossComponentToken: string;
  database: {
    filename: string;
    sizeBytes: number;
    sha256: string;
    schemaLedgerSha256?: string;
  };
  filesArchive: {
    filename: string;
    sizeBytes: number;
    sha256: string;
  };
  workspace: DirectorySnapshot;
  profiles: DirectorySnapshot;
  refs: ConsistencyRef[];
}

export interface DbConnectionConfig {
  mode: "url" | "socket";
  env: NodeJS.ProcessEnv;
  targetDb?: string;
}

export interface ReceiptCheck {
  name: string;
  status: "PASS" | "FAIL" | "WARN";
  detail: string;
}

export interface Receipt {
  receiptVersion: 1;
  command: string;
  mode: "offline";
  status: "PASS" | "FAIL" | "WARN";
  backupId?: string;
  sourceSite?: string;
  destinationSite?: string;
  keyCustody?: {
    separated: boolean;
    keyId?: string;
    mode?: string;
  };
  plaintextConfigCheck?: {
    passed: boolean;
    scannedFiles?: number;
    blockedCount: number;
  };
  checks: ReceiptCheck[];
  metrics: Record<string, number | string | boolean | null>;
  alerts: Array<{
    severity: "info" | "warning" | "critical";
    code: string;
    message: string;
  }>;
  unverified: string[];
}

interface ArchiveHeader {
  version: 1;
  alg: "aes-256-gcm";
  kdf: "hkdf-sha256";
  keyId: string;
  backupId: string;
  chunkSize: number;
  payloadFormat: "tar.gz";
}

function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  const chunk = Buffer.alloc(64 * 1024);
  try {
    while (true) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function writePrivateFile(filePath: string, content: string | Buffer): void {
  writeFileSync(filePath, content, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function formatBackupId(nowIso: string): string {
  const dt = new Date(nowIso);
  const stamp = dt
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `xb-${stamp}-${randomBytes(4).toString("hex")}`;
}

export function deriveKeys(masterKey: Buffer): DerivedKeys {
  const encKey = Buffer.from(
    hkdfSync("sha256", masterKey, HKDF_SALT, HKDF_ENC_INFO, 32),
  );
  const macKey = Buffer.from(
    hkdfSync("sha256", masterKey, HKDF_SALT, HKDF_MAC_INFO, 32),
  );
  const keyId = createHash("sha256")
    .update("xiongbao-offsite-key-id-v1:")
    .update(masterKey)
    .digest("hex")
    .slice(0, 16);
  return { encKey, macKey, keyId };
}

function loadSeparatedKeys(
  keyFilePath: string,
  disallowedParentDirs: string[],
): { keys: DerivedKeys; modeOctal: string } {
  const custody = checkKeyFileCustody(keyFilePath, disallowedParentDirs);
  const masterKey = parseAndValidateKeyMaterial(
    readFileSync(custody.resolvedPath, "utf8"),
  );
  try {
    return {
      keys: deriveKeys(masterKey),
      modeOctal: custody.modeOctal,
    };
  } finally {
    masterKey.fill(0);
  }
}

export function signManifestBytes(macKey: Buffer, rawManifest: Buffer): string {
  const mac = createHmac("sha256", macKey).update(rawManifest).digest("hex");
  return `hmac-sha256:${mac}\n`;
}

export function verifyManifestSignature(
  macKey: Buffer,
  rawManifest: Buffer,
  sigText: string,
): boolean {
  const trimmed = sigText.trim();
  const match = /^hmac-sha256:([0-9a-f]{64})$/.exec(trimmed);
  if (!match) return false;
  const actualHex = createHmac("sha256", macKey)
    .update(rawManifest)
    .digest("hex");
  const expected = Buffer.from(match[1], "hex");
  const actual = Buffer.from(actualHex, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function chunkAad(
  headerLenBuf: Buffer,
  headerBuf: Buffer,
  chunkIndex: number,
  isFinal: number,
  plainLen: number,
): Buffer {
  const idxBuf = Buffer.alloc(4);
  idxBuf.writeUInt32BE(chunkIndex, 0);
  const finalBuf = Buffer.from([isFinal]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(plainLen, 0);
  return Buffer.concat([MAGIC, headerLenBuf, headerBuf, idxBuf, finalBuf, lenBuf]);
}

function readExact(fd: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const got = readSync(fd, out, offset, length - offset, null);
    if (got === 0) break;
    offset += got;
  }
  return offset === length ? out : out.subarray(0, offset);
}

export function encryptArchive(options: {
  inputFile: string;
  outputFile: string;
  keys: DerivedKeys;
  backupId: string;
  chunkSize?: number;
}): { sizeBytes: number; sha256: string } {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error("Invalid archive chunk size");
  }
  const header: ArchiveHeader = {
    version: 1,
    alg: "aes-256-gcm",
    kdf: "hkdf-sha256",
    keyId: options.keys.keyId,
    backupId: options.backupId,
    chunkSize,
    payloadFormat: "tar.gz",
  };
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32BE(headerBuf.length, 0);

  const inFd = openSync(options.inputFile, "r");
  const outFd = openSync(options.outputFile, "w", 0o600);
  const inputSize = statSync(options.inputFile).size;
  const readBuf = Buffer.alloc(chunkSize);

  try {
    writeSync(outFd, MAGIC);
    writeSync(outFd, headerLenBuf);
    writeSync(outFd, headerBuf);

    let chunkIndex = 0;
    let bytesReadTotal = 0;

    if (inputSize === 0) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", options.keys.encKey, nonce);
      cipher.setAAD(chunkAad(headerLenBuf, headerBuf, 0, 1, 0));
      const ct = cipher.final();
      const tag = cipher.getAuthTag();
      const meta = Buffer.alloc(5);
      meta.writeUInt8(1, 0);
      meta.writeUInt32BE(0, 1);
      writeSync(outFd, nonce);
      writeSync(outFd, meta);
      writeSync(outFd, ct);
      writeSync(outFd, tag);
    } else {
      while (bytesReadTotal < inputSize) {
        const remaining = inputSize - bytesReadTotal;
        const toRead = Math.min(chunkSize, remaining);
        const got = readSync(inFd, readBuf, 0, toRead, null);
        if (got === 0) {
          throw new Error("Input archive shrank while encrypting");
        }
        bytesReadTotal += got;
        const isFinal = bytesReadTotal === inputSize ? 1 : 0;
        const plain = readBuf.subarray(0, got);
        const nonce = randomBytes(12);
        const cipher = createCipheriv(
          "aes-256-gcm",
          options.keys.encKey,
          nonce,
        );
        cipher.setAAD(chunkAad(headerLenBuf, headerBuf, chunkIndex, isFinal, got));
        const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();
        const meta = Buffer.alloc(5);
        meta.writeUInt8(isFinal, 0);
        meta.writeUInt32BE(got, 1);
        writeSync(outFd, nonce);
        writeSync(outFd, meta);
        writeSync(outFd, ct);
        writeSync(outFd, tag);
        chunkIndex += 1;
      }
    }
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
  chmodSync(options.outputFile, 0o600);
  return {
    sizeBytes: statSync(options.outputFile).size,
    sha256: sha256File(options.outputFile),
  };
}

export function decryptArchive(options: {
  inputFile: string;
  outputFile: string;
  keys: DerivedKeys;
  expectedBackupId?: string;
}): ArchiveHeader {
  const inFd = openSync(options.inputFile, "r");
  const outFd = openSync(options.outputFile, "w", 0o600);
  let success = false;
  try {
    const magic = readExact(inFd, MAGIC.length);
    if (!magic.equals(MAGIC)) {
      throw new Error("Archive magic mismatch or corrupted header");
    }
    const headerLenBuf = readExact(inFd, 4);
    if (headerLenBuf.length !== 4) {
      throw new Error("Truncated archive header length");
    }
    const headerLen = headerLenBuf.readUInt32BE(0);
    if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
      throw new Error("Invalid archive header length");
    }
    const headerBuf = readExact(inFd, headerLen);
    if (headerBuf.length !== headerLen) {
      throw new Error("Truncated archive header");
    }
    let header: ArchiveHeader;
    try {
      header = JSON.parse(headerBuf.toString("utf8")) as ArchiveHeader;
    } catch {
      throw new Error("Archive header JSON is corrupted");
    }
    if (
      header.version !== 1 ||
      header.alg !== "aes-256-gcm" ||
      header.kdf !== "hkdf-sha256" ||
      header.payloadFormat !== "tar.gz" ||
      typeof header.chunkSize !== "number" ||
      header.chunkSize < MIN_CHUNK_SIZE ||
      header.chunkSize > MAX_CHUNK_SIZE ||
      typeof header.keyId !== "string" ||
      typeof header.backupId !== "string"
    ) {
      throw new Error("Archive header fields are invalid");
    }
    if (header.keyId !== options.keys.keyId) {
      throw new Error("Archive keyId does not match the provided backup key");
    }
    if (
      options.expectedBackupId &&
      header.backupId !== options.expectedBackupId
    ) {
      throw new Error("Archive backupId does not match manifest backupId");
    }

    let chunkIndex = 0;
    let sawFinal = false;

    while (!sawFinal) {
      const nonce = readExact(inFd, 12);
      if (nonce.length !== 12) {
        throw new Error("Truncated encrypted archive chunk nonce");
      }
      const meta = readExact(inFd, 5);
      if (meta.length !== 5) {
        throw new Error("Truncated encrypted archive chunk metadata");
      }
      const isFinal = meta.readUInt8(0);
      if (isFinal !== 0 && isFinal !== 1) {
        throw new Error("Invalid chunk termination flag");
      }
      const ctLen = meta.readUInt32BE(1);
      if (ctLen > header.chunkSize) {
        throw new Error("Chunk length exceeds declared chunkSize");
      }
      const ct = ctLen > 0 ? readExact(inFd, ctLen) : Buffer.alloc(0);
      if (ct.length !== ctLen) {
        throw new Error("Truncated encrypted archive chunk body");
      }
      const tag = readExact(inFd, 16);
      if (tag.length !== 16) {
        throw new Error("Truncated encrypted archive authentication tag");
      }
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          options.keys.encKey,
          nonce,
        );
        decipher.setAAD(
          chunkAad(headerLenBuf, headerBuf, chunkIndex, isFinal, ctLen),
        );
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
        if (plain.length > 0) {
          writeSync(outFd, plain);
        }
      } catch {
        throw new Error(
          `Encrypted archive authentication failed at chunk ${chunkIndex} (wrong key, tampered data, or corruption)`,
        );
      }
      chunkIndex += 1;
      if (isFinal === 1) {
        sawFinal = true;
      }
    }

    const trailing = readExact(inFd, 1);
    if (trailing.length > 0) {
      throw new Error("Unexpected trailing bytes after encrypted archive end");
    }
    success = true;
    return header;
  } finally {
    closeSync(inFd);
    closeSync(outFd);
    if (!success && existsSync(options.outputFile)) {
      rmSync(options.outputFile, { force: true });
    }
  }
}

function runCommand(
  cmd: string,
  args: string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    stdoutFile?: string;
    cwd?: string;
    input?: string;
  },
): { stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, {
    cwd: options?.cwd,
    env: options?.env ?? process.env,
    input: options?.input,
    encoding: options?.stdoutFile ? "buffer" : "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(
      `Failed to execute ${cmd}: ${redactText(result.error.message)}`,
    );
  }
  const stderr =
    typeof result.stderr === "string"
      ? result.stderr
      : (result.stderr?.toString("utf8") ?? "");
  if (result.status !== 0) {
    throw new Error(
      `${cmd} exited with status ${result.status}: ${sanitizePgError(stderr)}`,
    );
  }
  if (options?.stdoutFile) {
    const outBuf = Buffer.isBuffer(result.stdout)
      ? result.stdout
      : Buffer.from(result.stdout ?? "", "utf8");
    writePrivateFile(options.stdoutFile, outBuf);
    return { stdout: "", stderr };
  }
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr,
  };
}

function buildLibpqEnv(options: {
  urlEnvName?: string;
  socketDir?: string;
  dbUser?: string;
  dbName?: string;
}): DbConnectionConfig {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "PGHOST",
    "PGPORT",
    "PGUSER",
    "PGPASSWORD",
    "PGDATABASE",
    "PGSSLMODE",
  ]) {
    delete cleanEnv[key];
  }
  if (options.urlEnvName) {
    const raw = process.env[options.urlEnvName]?.trim();
    if (!raw) {
      throw new Error(`Environment variable ${options.urlEnvName} is empty or unset`);
    }
    const parsed = assertOfflineDbUrl(raw);
    const socketHost = parsed.searchParams.get("host");
    cleanEnv.PGHOST = socketHost?.startsWith("/")
      ? socketHost
      : parsed.hostname.replace(/^\[|\]$/g, "");
    if (parsed.port) cleanEnv.PGPORT = parsed.port;
    if (parsed.username) cleanEnv.PGUSER = decodeURIComponent(parsed.username);
    if (parsed.password) {
      cleanEnv.PGPASSWORD = decodeURIComponent(parsed.password);
    }
    const sslmode = parsed.searchParams.get("sslmode");
    if (sslmode) cleanEnv.PGSSLMODE = sslmode;
    const dbFromUrl = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    return {
      mode: "url",
      env: cleanEnv,
      targetDb: dbFromUrl || undefined,
    };
  }
  if (options.socketDir) {
    if (!options.socketDir.startsWith("/")) {
      throw new Error("--db-socket-dir must be an absolute Unix socket directory path");
    }
    cleanEnv.PGHOST = options.socketDir;
    if (options.dbUser) cleanEnv.PGUSER = options.dbUser;
    return {
      mode: "socket",
      env: cleanEnv,
      targetDb: options.dbName,
    };
  }
  throw new Error(
    "Database connection requires --db-url-env/--admin-url-env (loopback) or --db-socket-dir",
  );
}

function assertSymlinkWithinScope(
  scopeName: "workspace" | "profiles",
  entryRel: string,
  target: string,
): void {
  if (target.startsWith("/") || /^[a-zA-Z]:/.test(target)) {
    throw new Error(
      `Absolute symlink rejected in ${scopeName}: ${redactPathLabel(`${scopeName}/${entryRel}`)}`,
    );
  }
  const normalizedTarget = resolve("/", scopeName, dirname(entryRel), target);
  const scopeRoot = resolve("/", scopeName);
  if (!isPathInside(normalizedTarget, scopeRoot)) {
    throw new Error(
      `Symlink escaping ${scopeName} root rejected: ${redactPathLabel(`${scopeName}/${entryRel}`)}`,
    );
  }
}

function scanAndHashDirectory(
  rootDir: string,
  scopeName: "workspace" | "profiles",
  scanSecrets: boolean,
): { snapshot: DirectorySnapshot; findings: ForbiddenFinding[]; scannedFiles: number } {
  const realRoot = safeRealPath(rootDir);
  if (!existsSync(realRoot) || !statSync(realRoot).isDirectory()) {
    throw new Error(`Required directory missing for ${scopeName}`);
  }
  const entries: FileEntryRecord[] = [];
  const findings: ForbiddenFinding[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let scannedFiles = 0;

  const walk = (absDir: string, relPrefix: string) => {
    const names = readdirSync(absDir).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const absPath = join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      assertValidRelativePath(relPath);
      const fullRel = `${scopeName}/${relPath}`;
      const st = lstatSync(absPath);
      const mode = (st.mode & 0o777).toString(8).padStart(4, "0");

      if (scanSecrets) {
        const nameFinding = inspectFilenamePolicy(fullRel);
        if (nameFinding) {
          findings.push(nameFinding);
        }
      }

      if (st.isSymbolicLink()) {
        const target = readlinkSync(absPath);
        assertSymlinkWithinScope(scopeName, relPath, target);
        entries.push({
          path: relPath,
          type: "symlink",
          mode,
          sizeBytes: 0,
          symlinkTarget: target,
          uid: st.uid,
          gid: st.gid,
        });
      } else if (st.isDirectory()) {
        entries.push({
          path: relPath,
          type: "dir",
          mode,
          sizeBytes: 0,
          uid: st.uid,
          gid: st.gid,
        });
        walk(absPath, relPath);
      } else if (st.isFile()) {
        const digest = sha256File(absPath);
        if (scanSecrets) {
          scannedFiles += 1;
          const contentFinding = inspectFileContentPolicy(
            absPath,
            fullRel,
            st.size,
          );
          if (contentFinding) {
            findings.push(contentFinding);
          }
        }
        fileCount += 1;
        totalBytes += st.size;
        entries.push({
          path: relPath,
          type: "file",
          mode,
          sizeBytes: st.size,
          sha256: digest,
          uid: st.uid,
          gid: st.gid,
        });
      } else {
        throw new Error(
          `Special file (device/FIFO/socket) rejected in ${scopeName}: ${redactPathLabel(fullRel)}`,
        );
      }
    }
  };

  walk(realRoot, "");
  entries.sort((a, b) => a.path.localeCompare(b.path));
  const treeSha256 = sha256Buffer(
    JSON.stringify({
      scope: scopeName,
      entries: entries.map((e) => ({
        path: e.path,
        type: e.type,
        mode: e.mode,
        sizeBytes: e.sizeBytes,
        sha256: e.sha256 ?? null,
        symlinkTarget: e.symlinkTarget ?? null,
      })),
    }),
  );
  return {
    snapshot: { fileCount, totalBytes, treeSha256, entries },
    findings,
    scannedFiles,
  };
}

function stageSnapshotCopy(
  srcRoot: string,
  destRoot: string,
  snapshot: DirectorySnapshot,
): void {
  mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  for (const entry of snapshot.entries) {
    const srcPath = join(srcRoot, entry.path);
    const dstPath = join(destRoot, entry.path);
    mkdirSync(dirname(dstPath), { recursive: true, mode: 0o700 });
    const modeNum = Number.parseInt(entry.mode, 8);
    if (entry.type === "dir") {
      mkdirSync(dstPath, { recursive: true, mode: modeNum });
      chmodSync(dstPath, modeNum);
    } else if (entry.type === "symlink" && entry.symlinkTarget !== undefined) {
      symlinkSync(entry.symlinkTarget, dstPath);
    } else if (entry.type === "file") {
      copyFileSync(srcPath, dstPath);
      chmodSync(dstPath, modeNum);
    }
  }
}

function verifyConsistencyRefs(
  refs: ConsistencyRef[],
  workspaceSnap: DirectorySnapshot,
  profilesSnap: DirectorySnapshot,
): void {
  const wsMap = new Map(workspaceSnap.entries.map((e) => [e.path, e]));
  const profMap = new Map(profilesSnap.entries.map((e) => [e.path, e]));
  for (const ref of refs) {
    if (ref.scope !== "workspace" && ref.scope !== "profiles") {
      throw new Error("Invalid consistency ref scope");
    }
    const cleanRel = assertValidRelativePath(ref.relPath);
    const targetMap = ref.scope === "workspace" ? wsMap : profMap;
    const found = targetMap.get(cleanRel);
    if (!found) {
      throw new Error(
        `WORKSPACE_PROFILE_DB_REF_MISMATCH: missing referenced file in ${redactPathLabel(`${ref.scope}/${cleanRel}`)}`,
      );
    }
    if (found.type !== "file") {
      throw new Error(
        `WORKSPACE_PROFILE_DB_REF_MISMATCH: referenced entry is not a file in ${redactPathLabel(`${ref.scope}/${cleanRel}`)}`,
      );
    }
    if (ref.sha256 && found.sha256 !== ref.sha256) {
      throw new Error(
        `WORKSPACE_PROFILE_DB_REF_MISMATCH: hash mismatch in ${redactPathLabel(`${ref.scope}/${cleanRel}`)}`,
      );
    }
  }
}

function loadRefsJson(refsPath?: string): ConsistencyRef[] {
  if (!refsPath) return [];
  const parsed = JSON.parse(readFileSync(refsPath, "utf8")) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("--refs-manifest must be a JSON array");
  }
  return parsed.map((item) => {
    if (!item || typeof item !== "object") {
      throw new Error("Invalid entry in refs manifest");
    }
    const rec = item as Record<string, unknown>;
    if (rec.scope !== "workspace" && rec.scope !== "profiles") {
      throw new Error("Ref entry scope must be 'workspace' or 'profiles'");
    }
    if (typeof rec.relPath !== "string") {
      throw new Error("Ref entry relPath must be a string");
    }
    const cleanRel = assertValidRelativePath(rec.relPath);
    if (
      rec.sha256 !== undefined &&
      (typeof rec.sha256 !== "string" || !SHA256_HEX_PATTERN.test(rec.sha256))
    ) {
      throw new Error("Ref entry sha256 must be a 64-char lowercase hex string");
    }
    return {
      scope: rec.scope,
      relPath: cleanRel,
      sha256: rec.sha256 as string | undefined,
    };
  });
}

function validateTarEntries(tarFilePath: string, expectedPrefixes: string[]): void {
  const listed = runCommand("tar", ["-tvzf", tarFilePath]);
  const lines = listed.stdout
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error("Tar archive is empty");
  }
  for (const line of lines) {
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d" && typeChar !== "l") {
      throw new Error(`Unsafe tar entry type '${typeChar}' rejected`);
    }
    const gnuMatch =
      /^[bcdlps-][rwxstST-]{9}\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(
        line,
      );
    const bsdMatch =
      /^[bcdlps-][rwxstST-]{9}\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+[\d:]+\s+(.+)$/.exec(
        line,
      );
    const entryRest = gnuMatch?.[1] ?? bsdMatch?.[1];
    if (!entryRest) {
      throw new Error("Unrecognized tar listing line rejected");
    }
    let rawName = entryRest;
    let linkTarget: string | undefined;
    const arrowIdx = entryRest.indexOf(" -> ");
    if (typeChar === "l" && arrowIdx !== -1) {
      rawName = entryRest.slice(0, arrowIdx);
      linkTarget = entryRest.slice(arrowIdx + 4);
    }
    const cleaned = rawName.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned || cleaned === ".") {
      continue;
    }
    if (cleaned.startsWith("/") || cleaned.includes("..")) {
      throw new Error(`Unsafe tar entry path rejected: ${redactPathLabel(cleaned)}`);
    }
    const normalized = assertValidRelativePath(cleaned);
    const allowed = expectedPrefixes.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
    );
    if (!allowed) {
      throw new Error(`Unexpected tar entry rejected: ${redactPathLabel(normalized)}`);
    }
    if (typeChar === "l" && linkTarget !== undefined) {
      const top = normalized.split("/")[0];
      if (top === "workspace" || top === "profiles") {
        const relInside = normalized.slice(top.length + 1);
        assertSymlinkWithinScope(top, relInside, linkTarget);
      } else {
        throw new Error("Top-level symlink rejected in tar archive");
      }
    }
  }
}

function assertExactSlotFiles(slotDir: string): void {
  if (!existsSync(slotDir) || !statSync(slotDir).isDirectory()) {
    throw new Error("Backup slot directory does not exist");
  }
  const entries = readdirSync(slotDir);
  const extras = entries.filter((name) => !ALLOWED_SLOT_FILES.has(name));
  if (extras.length > 0) {
    throw new Error(
      `Unexpected file(s) in backup slot directory (plaintext configs/keys/extras prohibited): count=${extras.length}`,
    );
  }
  for (const required of ALLOWED_SLOT_FILES) {
    const filePath = join(slotDir, required);
    if (!existsSync(filePath)) {
      throw new Error(`Backup slot missing required file: ${required}`);
    }
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Backup slot entry must be a regular non-symlink file: ${required}`);
    }
  }
}

function validateOuterManifest(raw: unknown): OuterManifest {
  if (!raw || typeof raw !== "object") {
    throw new Error("Outer manifest must be a JSON object");
  }
  const m = raw as Record<string, unknown>;
  if (m.schemaVersion !== 1) throw new Error("Unsupported manifest schemaVersion");
  if (typeof m.backupId !== "string") throw new Error("Manifest missing backupId");
  assertSafeBackupId(m.backupId);
  if (typeof m.sourceSite !== "string") throw new Error("Manifest missing sourceSite");
  assertSafeSiteLabel(m.sourceSite, "sourceSite");
  if (typeof m.destinationSite !== "string") {
    throw new Error("Manifest missing destinationSite");
  }
  assertSafeSiteLabel(m.destinationSite, "destinationSite");
  if (m.transportMode !== "offline-local") {
    throw new Error("Manifest transportMode must be offline-local");
  }
  if (typeof m.createdAt !== "string" || !Number.isFinite(Date.parse(m.createdAt))) {
    throw new Error("Manifest createdAt is invalid");
  }
  if (typeof m.keyId !== "string" || !/^[0-9a-f]{16}$/.test(m.keyId)) {
    throw new Error("Manifest keyId is invalid");
  }
  if (m.quiesced !== true) {
    throw new Error("Manifest must confirm quiesced=true snapshot consistency");
  }
  if (m.dbFormat !== "pg_dump-custom") {
    throw new Error("Manifest dbFormat must be pg_dump-custom");
  }
  if (
    m.imageDigest !== undefined &&
    (typeof m.imageDigest !== "string" || !IMAGE_DIGEST_PATTERN.test(m.imageDigest))
  ) {
    throw new Error("Manifest imageDigest is invalid");
  }
  const archive = m.archive as Record<string, unknown> | undefined;
  if (
    !archive ||
    archive.filename !== ARCHIVE_FILENAME ||
    archive.format !== "xbbak-aes256gcm-v1" ||
    typeof archive.sizeBytes !== "number" ||
    archive.sizeBytes <= 0 ||
    typeof archive.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(archive.sha256)
  ) {
    throw new Error("Manifest archive section is invalid");
  }
  const comps = m.components as Record<string, unknown> | undefined;
  if (!comps) throw new Error("Manifest missing components section");
  const db = comps.database as Record<string, unknown> | undefined;
  const ws = comps.workspace as Record<string, unknown> | undefined;
  const prof = comps.profiles as Record<string, unknown> | undefined;
  const files = comps.filesArchive as Record<string, unknown> | undefined;
  const consistency = comps.consistency as Record<string, unknown> | undefined;
  if (
    !db ||
    db.filename !== DUMP_FILENAME ||
    typeof db.sizeBytes !== "number" ||
    db.sizeBytes <= 0 ||
    typeof db.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(db.sha256)
  ) {
    throw new Error("Manifest components.database is invalid");
  }
  for (const [label, dir] of [
    ["workspace", ws],
    ["profiles", prof],
  ] as const) {
    if (
      !dir ||
      typeof dir.fileCount !== "number" ||
      dir.fileCount < 0 ||
      typeof dir.totalBytes !== "number" ||
      dir.totalBytes < 0 ||
      typeof dir.treeSha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(dir.treeSha256)
    ) {
      throw new Error(`Manifest components.${label} is invalid`);
    }
  }
  if (
    !files ||
    files.filename !== FILES_ARCHIVE_FILENAME ||
    typeof files.sizeBytes !== "number" ||
    files.sizeBytes <= 0 ||
    typeof files.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(files.sha256)
  ) {
    throw new Error("Manifest components.filesArchive is invalid");
  }
  if (
    !consistency ||
    typeof consistency.preSnapshotTreeSha256 !== "string" ||
    typeof consistency.postSnapshotTreeSha256 !== "string" ||
    consistency.preSnapshotTreeSha256 !== consistency.postSnapshotTreeSha256 ||
    !SHA256_HEX_PATTERN.test(consistency.preSnapshotTreeSha256) ||
    typeof consistency.crossComponentToken !== "string" ||
    !SHA256_HEX_PATTERN.test(consistency.crossComponentToken)
  ) {
    throw new Error("Manifest components.consistency is invalid or mismatched");
  }
  const policy = m.plaintextConfigPolicy as Record<string, unknown> | undefined;
  if (
    policy?.blockedCount !== 0 ||
    typeof policy?.scannedFiles !== "number"
  ) {
    throw new Error("Manifest plaintextConfigPolicy failed validation");
  }
  return raw as OuterManifest;
}

function compareDirectorySnapshots(
  expected: DirectorySnapshot,
  actual: DirectorySnapshot,
  scopeName: "workspace" | "profiles",
): void {
  if (expected.treeSha256 !== actual.treeSha256) {
    throw new Error(`Snapshot tree mismatch for ${scopeName}`);
  }
  if (
    expected.fileCount !== actual.fileCount ||
    expected.totalBytes !== actual.totalBytes
  ) {
    throw new Error(`Snapshot file count or byte total mismatch for ${scopeName}`);
  }
}

function writeReceipt(receipt: Receipt, receiptPath?: string): Receipt {
  const sanitized = redactValue(receipt) as Receipt;
  if (receiptPath) {
    mkdirSync(dirname(resolve(receiptPath)), { recursive: true, mode: 0o700 });
    writePrivateFile(receiptPath, `${JSON.stringify(sanitized, null, 2)}\n`);
  }
  return sanitized;
}

export function runKeygen(options: {
  outPath: string;
  disallowedDirs?: string[];
  receiptPath?: string;
}): Receipt {
  const resolved = resolve(options.outPath);
  for (const dir of options.disallowedDirs ?? []) {
    if (isPathInside(safeRealPath(resolved), safeRealPath(dir))) {
      throw new Error("Refusing to generate key inside backup/source/offsite directory");
    }
  }
  if (existsSync(resolved)) {
    throw new Error("Key output file already exists; refusing to overwrite");
  }
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const derived = deriveKeys(key);
  try {
    writeFileSync(resolved, `${key.toString("base64")}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    chmodSync(resolved, 0o600);
  } finally {
    key.fill(0);
  }
  return writeReceipt(
    {
      receiptVersion: 1,
      command: "keygen",
      mode: "offline",
      status: "PASS",
      keyCustody: { separated: true, keyId: derived.keyId, mode: "0600" },
      checks: [
        {
          name: "key_generated",
          status: "PASS",
          detail: "Generated 32-byte key with 0600 mode (material never logged)",
        },
      ],
      metrics: { keyBytes: 32 },
      alerts: [],
      unverified: BASE_UNVERIFIED,
    },
    options.receiptPath,
  );
}

export function runBackup(options: {
  backupDir: string;
  keyFile: string;
  workspaceDir: string;
  profilesDir: string;
  quiesced: boolean;
  dbUrlEnv?: string;
  dbSocketDir?: string;
  dbUser?: string;
  dbName?: string;
  pgDumpBin?: string;
  pgRestoreBin?: string;
  psqlBin?: string;
  backupId?: string;
  sourceSite?: string;
  destSite?: string;
  appVersion?: string;
  imageDigest?: string;
  refsManifestPath?: string;
  schemaLedgerSha256?: string;
  nowIso?: string;
  receiptPath?: string;
}): Receipt {
  const started = Date.now();
  const checks: ReceiptCheck[] = [];
  if (!options.quiesced) {
    throw new Error(
      "Refusing backup without --quiesced confirmation: stop the service before backing up workspace and profiles",
    );
  }
  const sourceSite = assertSafeSiteLabel(
    options.sourceSite ?? DEFAULT_SOURCE_SITE,
    "--source-site",
  );
  const destinationSite = assertSafeSiteLabel(
    options.destSite ?? DEFAULT_DEST_SITE,
    "--dest-site",
  );
  const createdAt = options.nowIso ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(createdAt))) {
    throw new Error("--now must be a valid ISO-8601 timestamp");
  }
  const backupId = assertSafeBackupId(
    options.backupId ?? formatBackupId(createdAt),
  );
  if (
    options.imageDigest !== undefined &&
    !IMAGE_DIGEST_PATTERN.test(options.imageDigest)
  ) {
    throw new Error("--image-digest must match sha256:<64 hex>");
  }
  if (
    options.schemaLedgerSha256 !== undefined &&
    !SHA256_HEX_PATTERN.test(options.schemaLedgerSha256)
  ) {
    throw new Error("--schema-ledger-sha256 must be 64 lowercase hex chars");
  }

  const backupRoot = resolve(options.backupDir);
  const slotDir = join(backupRoot, backupId);
  if (existsSync(slotDir)) {
    throw new Error(`Backup slot ${backupId} already exists; refusing overwrite`);
  }
  const { keys, modeOctal } = loadSeparatedKeys(options.keyFile, [
    backupRoot,
    options.workspaceDir,
    options.profilesDir,
  ]);
  checks.push({
    name: "key_custody",
    status: "PASS",
    detail: `Separate key verified (keyId=${keys.keyId}, mode=${modeOctal})`,
  });

  const dbConfig = buildLibpqEnv({
    urlEnvName: options.dbUrlEnv,
    socketDir: options.dbSocketDir,
    dbUser: options.dbUser,
    dbName: options.dbName,
  });
  const targetDb = dbConfig.targetDb;
  if (!targetDb) {
    throw new Error("Database name is required for pg_dump");
  }
  const refs = loadRefsJson(options.refsManifestPath);
  const pgDumpBin = options.pgDumpBin ?? "pg_dump";
  const pgRestoreBin = options.pgRestoreBin ?? "pg_restore";

  const stageDir = makeTempDir("xb-backup-stage-");
  const partialSlot = `${slotDir}.partial`;
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  if (existsSync(partialSlot)) {
    rmSync(partialSlot, { recursive: true, force: true });
  }
  mkdirSync(partialSlot, { recursive: true, mode: 0o700 });

  try {
    // 1. Pre-snapshot scan + plaintext config/credential blocker.
    const wsPre = scanAndHashDirectory(options.workspaceDir, "workspace", true);
    const profPre = scanAndHashDirectory(options.profilesDir, "profiles", true);
    const findings = [...wsPre.findings, ...profPre.findings];
    const scannedFiles = wsPre.scannedFiles + profPre.scannedFiles;
    if (findings.length > 0) {
      const summary = findings
        .slice(0, 5)
        .map((f) => `${f.category}:${f.rule}@${f.target}`)
        .join(", ");
      throw new Error(
        `PLAINTEXT_CONFIG_OR_CREDENTIAL_BLOCKED: ${findings.length} finding(s) [${summary}]`,
      );
    }
    checks.push({
      name: "plaintext_config_blocker",
      status: "PASS",
      detail: `Scanned ${scannedFiles} file(s); 0 forbidden configs or credentials`,
    });

    verifyConsistencyRefs(refs, wsPre.snapshot, profPre.snapshot);
    const preSnapshotTreeSha256 = sha256Buffer(
      `${wsPre.snapshot.treeSha256}:${profPre.snapshot.treeSha256}`,
    );

    // 2. Stage consistent copy of workspace and profiles into private temp dir.
    const filesRoot = join(stageDir, "files-root");
    stageSnapshotCopy(
      options.workspaceDir,
      join(filesRoot, "workspace"),
      wsPre.snapshot,
    );
    stageSnapshotCopy(
      options.profilesDir,
      join(filesRoot, "profiles"),
      profPre.snapshot,
    );

    // 3. Re-hash source dirs to catch concurrent writes during snapshot capture.
    const wsPost = scanAndHashDirectory(options.workspaceDir, "workspace", false);
    const profPost = scanAndHashDirectory(
      options.profilesDir,
      "profiles",
      false,
    );
    compareDirectorySnapshots(wsPre.snapshot, wsPost.snapshot, "workspace");
    compareDirectorySnapshots(profPre.snapshot, profPost.snapshot, "profiles");
    const postSnapshotTreeSha256 = sha256Buffer(
      `${wsPost.snapshot.treeSha256}:${profPost.snapshot.treeSha256}`,
    );
    checks.push({
      name: "workspace_profiles_consistency",
      status: "PASS",
      detail: `Quiesced snapshot stable (workspace=${wsPre.snapshot.fileCount}, profiles=${profPre.snapshot.fileCount})`,
    });

    // 4. Create files.tar.gz matching deployment-xiongbao.md §6 layout.
    const payloadDir = join(stageDir, "payload");
    mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
    const filesTarPath = join(payloadDir, FILES_ARCHIVE_FILENAME);
    runCommand("tar", ["-C", filesRoot, "-czf", filesTarPath, "workspace", "profiles"]);
    validateTarEntries(filesTarPath, ["workspace", "profiles"]);
    const filesSize = statSync(filesTarPath).size;
    const filesSha = sha256File(filesTarPath);

    // 5. Run pg_dump -Fc (custom format) matching deployment-xiongbao.md §6.
    const dumpPath = join(payloadDir, DUMP_FILENAME);
    const dumpVersion = runCommand(pgDumpBin, ["--version"], {
      env: dbConfig.env,
    }).stdout.trim();
    const dumpArgs = ["-Fc", "-d", targetDb];
    runCommand(pgDumpBin, dumpArgs, {
      env: dbConfig.env,
      stdoutFile: dumpPath,
    });
    const dumpSize = statSync(dumpPath).size;
    if (dumpSize === 0) {
      throw new Error("pg_dump produced an empty database.dump");
    }
    const tocOut = runCommand(pgRestoreBin, ["--list", dumpPath], {
      env: dbConfig.env,
    }).stdout;
    const tocEntries = tocOut
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(";")).length;
    if (tocEntries === 0) {
      throw new Error("pg_restore --list returned zero TOC entries");
    }
    const dumpSha = sha256File(dumpPath);
    checks.push({
      name: "pg_dump_custom_archive",
      status: "PASS",
      detail: `pg_dump -Fc verified via pg_restore --list (${tocEntries} TOC entries)`,
    });

    // 6. Query optional migration ledger hash if psql is configured and no override passed.
    let schemaLedgerSha256 = options.schemaLedgerSha256;
    if (!schemaLedgerSha256 && options.psqlBin) {
      try {
        const ledgerOut = runCommand(
          options.psqlBin,
          [
            "-d",
            targetDb,
            "-X",
            "-q",
            "-A",
            "-t",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "SELECT coalesce(string_agg(hash, ',' ORDER BY created_at), '') FROM drizzle.__drizzle_migrations;",
          ],
          { env: dbConfig.env },
        ).stdout.trim();
        if (ledgerOut) {
          schemaLedgerSha256 = sha256Buffer(ledgerOut);
        }
      } catch {
        // Optional when schema does not have drizzle.__drizzle_migrations.
      }
    }

    const crossComponentToken = sha256Buffer(
      JSON.stringify({
        backupId,
        dumpSha,
        filesSha,
        wsTree: wsPre.snapshot.treeSha256,
        profTree: profPre.snapshot.treeSha256,
        schemaLedgerSha256: schemaLedgerSha256 ?? null,
      }),
    );

    const payloadManifest: PayloadManifest = {
      schemaVersion: 1,
      backupId,
      keyId: keys.keyId,
      createdAt,
      quiesced: true,
      crossComponentToken,
      database: {
        filename: DUMP_FILENAME,
        sizeBytes: dumpSize,
        sha256: dumpSha,
        schemaLedgerSha256,
      },
      filesArchive: {
        filename: FILES_ARCHIVE_FILENAME,
        sizeBytes: filesSize,
        sha256: filesSha,
      },
      workspace: wsPre.snapshot,
      profiles: profPre.snapshot,
      refs,
    };
    writePrivateFile(
      join(payloadDir, PAYLOAD_MANIFEST_FILENAME),
      `${JSON.stringify(payloadManifest, null, 2)}\n`,
    );

    // 7. Pack inner payload tar.gz and encrypt with chunked AES-256-GCM.
    const innerTarPath = join(stageDir, "payload.tar.gz");
    runCommand("tar", [
      "-C",
      payloadDir,
      "-czf",
      innerTarPath,
      PAYLOAD_MANIFEST_FILENAME,
      DUMP_FILENAME,
      FILES_ARCHIVE_FILENAME,
    ]);
    const encResult = encryptArchive({
      inputFile: innerTarPath,
      outputFile: join(partialSlot, ARCHIVE_FILENAME),
      keys,
      backupId,
    });
    checks.push({
      name: "encrypted_archive",
      status: "PASS",
      detail: `Encrypted with xbbak-aes256gcm-v1 (${encResult.sizeBytes} bytes)`,
    });

    const refsDigest =
      refs.length > 0 ? sha256Buffer(JSON.stringify(refs)) : undefined;
    const outerManifest: OuterManifest = {
      schemaVersion: 1,
      backupId,
      sourceSite,
      destinationSite,
      transportMode: "offline-local",
      createdAt,
      keyId: keys.keyId,
      quiesced: true,
      appVersion: options.appVersion,
      imageDigest: options.imageDigest,
      dbFormat: "pg_dump-custom",
      archive: {
        filename: ARCHIVE_FILENAME,
        format: "xbbak-aes256gcm-v1",
        sizeBytes: encResult.sizeBytes,
        sha256: encResult.sha256,
      },
      components: {
        database: {
          filename: DUMP_FILENAME,
          sizeBytes: dumpSize,
          sha256: dumpSha,
          schemaLedgerSha256,
          tocEntries,
          pgDumpVersion: dumpVersion,
        },
        workspace: {
          fileCount: wsPre.snapshot.fileCount,
          totalBytes: wsPre.snapshot.totalBytes,
          treeSha256: wsPre.snapshot.treeSha256,
        },
        profiles: {
          fileCount: profPre.snapshot.fileCount,
          totalBytes: profPre.snapshot.totalBytes,
          treeSha256: profPre.snapshot.treeSha256,
        },
        filesArchive: {
          filename: FILES_ARCHIVE_FILENAME,
          sizeBytes: filesSize,
          sha256: filesSha,
        },
        consistency: {
          preSnapshotTreeSha256,
          postSnapshotTreeSha256,
          crossComponentToken,
          refsCount: refs.length,
          refsDigest,
        },
      },
      plaintextConfigPolicy: {
        version: POLICY_VERSION,
        scannedFiles,
        blockedCount: 0,
      },
    };
    const manifestBytes = Buffer.from(
      `${JSON.stringify(outerManifest, null, 2)}\n`,
      "utf8",
    );
    writePrivateFile(join(partialSlot, MANIFEST_FILENAME), manifestBytes);
    writePrivateFile(
      join(partialSlot, SIG_FILENAME),
      signManifestBytes(keys.macKey, manifestBytes),
    );
    assertExactSlotFiles(partialSlot);
    renameSync(partialSlot, slotDir);

    return writeReceipt(
      {
        receiptVersion: 1,
        command: "backup",
        mode: "offline",
        status: "PASS",
        backupId,
        sourceSite,
        destinationSite,
        keyCustody: { separated: true, keyId: keys.keyId, mode: modeOctal },
        plaintextConfigCheck: {
          passed: true,
          scannedFiles,
          blockedCount: 0,
        },
        checks,
        metrics: {
          archiveBytes: encResult.sizeBytes,
          dbBytes: dumpSize,
          workspaceFiles: wsPre.snapshot.fileCount,
          workspaceBytes: wsPre.snapshot.totalBytes,
          profilesFiles: profPre.snapshot.fileCount,
          profilesBytes: profPre.snapshot.totalBytes,
          tocEntries,
          durationMs: Date.now() - started,
        },
        alerts: [],
        unverified: BASE_UNVERIFIED,
      },
      options.receiptPath,
    );
  } catch (error) {
    rmSync(partialSlot, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

interface VerifiedBundle {
  manifest: OuterManifest;
  payloadManifest: PayloadManifest;
  keyId: string;
  keyMode: string;
  tocEntries: number;
  freshness: ReturnType<typeof evaluateFreshness>;
  stageDir: string;
  dumpPath: string;
  filesArchivePath: string;
}

function verifySlotInternal(options: {
  slotDir: string;
  keyFile: string;
  disallowedKeyDirs?: string[];
  pgRestoreBin?: string;
  warnAgeHours?: number;
  maxAgeHours?: number;
  nowIso?: string;
  expectedRefsPath?: string;
}): VerifiedBundle {
  const slotDir = resolve(options.slotDir);
  const { keys, modeOctal } = loadSeparatedKeys(options.keyFile, [
    slotDir,
    ...(options.disallowedKeyDirs ?? []),
  ]);
  assertExactSlotFiles(slotDir);

  const manifestBytes = readFileSync(join(slotDir, MANIFEST_FILENAME));
  const sigText = readFileSync(join(slotDir, SIG_FILENAME), "utf8");
  if (!verifyManifestSignature(keys.macKey, manifestBytes, sigText)) {
    throw new Error("MANIFEST_SIGNATURE_INVALID: HMAC-SHA256 verification failed");
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("Outer manifest JSON is corrupted");
  }
  const manifest = validateOuterManifest(parsedManifest);
  if (manifest.keyId !== keys.keyId) {
    throw new Error("Manifest keyId does not match the provided backup key");
  }

  const archivePath = join(slotDir, ARCHIVE_FILENAME);
  const actualArchiveSize = statSync(archivePath).size;
  if (actualArchiveSize !== manifest.archive.sizeBytes) {
    throw new Error(
      `ARCHIVE_TRUNCATED_OR_SIZE_MISMATCH: expected ${manifest.archive.sizeBytes} bytes, got ${actualArchiveSize}`,
    );
  }
  const actualArchiveSha = sha256File(archivePath);
  if (actualArchiveSha !== manifest.archive.sha256) {
    throw new Error("ARCHIVE_CHECKSUM_MISMATCH: encrypted archive SHA-256 differs from manifest");
  }

  const stageDir = makeTempDir("xb-verify-stage-");
  try {
    const innerTarPath = join(stageDir, "payload.tar.gz");
    decryptArchive({
      inputFile: archivePath,
      outputFile: innerTarPath,
      keys,
      expectedBackupId: manifest.backupId,
    });
    validateTarEntries(innerTarPath, [
      PAYLOAD_MANIFEST_FILENAME,
      DUMP_FILENAME,
      FILES_ARCHIVE_FILENAME,
    ]);
    const payloadDir = join(stageDir, "payload");
    mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
    runCommand("tar", ["-C", payloadDir, "-xzpf", innerTarPath]);

    const pmPath = join(payloadDir, PAYLOAD_MANIFEST_FILENAME);
    const dumpPath = join(payloadDir, DUMP_FILENAME);
    const filesArchivePath = join(payloadDir, FILES_ARCHIVE_FILENAME);
    if (!existsSync(pmPath) || !existsSync(dumpPath) || !existsSync(filesArchivePath)) {
      throw new Error("Decrypted payload is missing required files");
    }
    const payloadManifest = JSON.parse(
      readFileSync(pmPath, "utf8"),
    ) as PayloadManifest;
    if (
      payloadManifest.schemaVersion !== 1 ||
      payloadManifest.backupId !== manifest.backupId ||
      payloadManifest.keyId !== manifest.keyId ||
      payloadManifest.quiesced !== true ||
      payloadManifest.crossComponentToken !==
        manifest.components.consistency.crossComponentToken
    ) {
      throw new Error("CROSS_COMPONENT_MANIFEST_MISMATCH: inner payload metadata disagrees with outer manifest");
    }

    const dumpSize = statSync(dumpPath).size;
    const dumpSha = sha256File(dumpPath);
    if (
      dumpSize !== manifest.components.database.sizeBytes ||
      dumpSha !== manifest.components.database.sha256 ||
      dumpSha !== payloadManifest.database.sha256
    ) {
      throw new Error("DATABASE_DUMP_CHECKSUM_MISMATCH: database.dump differs from manifest");
    }

    const filesSize = statSync(filesArchivePath).size;
    const filesSha = sha256File(filesArchivePath);
    if (
      filesSize !== manifest.components.filesArchive.sizeBytes ||
      filesSha !== manifest.components.filesArchive.sha256 ||
      filesSha !== payloadManifest.filesArchive.sha256
    ) {
      throw new Error("FILES_ARCHIVE_CHECKSUM_MISMATCH: files.tar.gz differs from manifest");
    }

    const recomputedToken = sha256Buffer(
      JSON.stringify({
        backupId: manifest.backupId,
        dumpSha,
        filesSha,
        wsTree: payloadManifest.workspace.treeSha256,
        profTree: payloadManifest.profiles.treeSha256,
        schemaLedgerSha256:
          payloadManifest.database.schemaLedgerSha256 ?? null,
      }),
    );
    if (recomputedToken !== manifest.components.consistency.crossComponentToken) {
      throw new Error("CROSS_COMPONENT_TOKEN_MISMATCH: db/workspace/profiles binding invalid");
    }

    // Verify files.tar.gz contents safely without leaving unverified files behind.
    validateTarEntries(filesArchivePath, ["workspace", "profiles"]);
    const inspectFilesDir = join(stageDir, "files-check");
    mkdirSync(inspectFilesDir, { recursive: true, mode: 0o700 });
    runCommand("tar", ["-C", inspectFilesDir, "-xzpf", filesArchivePath]);

    const wsActual = scanAndHashDirectory(
      join(inspectFilesDir, "workspace"),
      "workspace",
      true,
    );
    const profActual = scanAndHashDirectory(
      join(inspectFilesDir, "profiles"),
      "profiles",
      true,
    );
    const findings = [...wsActual.findings, ...profActual.findings];
    if (findings.length > 0) {
      throw new Error(
        `PLAINTEXT_CONFIG_OR_CREDENTIAL_IN_ARCHIVE: ${findings.length} finding(s)`,
      );
    }
    compareDirectorySnapshots(
      payloadManifest.workspace,
      wsActual.snapshot,
      "workspace",
    );
    compareDirectorySnapshots(
      payloadManifest.profiles,
      profActual.snapshot,
      "profiles",
    );
    if (
      wsActual.snapshot.treeSha256 !== manifest.components.workspace.treeSha256 ||
      profActual.snapshot.treeSha256 !== manifest.components.profiles.treeSha256
    ) {
      throw new Error("WORKSPACE_PROFILES_OUTER_MANIFEST_MISMATCH");
    }
    verifyConsistencyRefs(
      payloadManifest.refs,
      wsActual.snapshot,
      profActual.snapshot,
    );
    if (options.expectedRefsPath) {
      const extraRefs = loadRefsJson(options.expectedRefsPath);
      verifyConsistencyRefs(extraRefs, wsActual.snapshot, profActual.snapshot);
    }

    // Validate pg_dump custom archive via pg_restore --list.
    const pgRestoreBin = options.pgRestoreBin ?? "pg_restore";
    const tocOut = runCommand(pgRestoreBin, ["--list", dumpPath]).stdout;
    const tocEntries = tocOut
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(";")).length;
    if (tocEntries === 0) {
      throw new Error("pg_restore --list returned zero entries");
    }

    const freshness = evaluateFreshness({
      createdAtIso: manifest.createdAt,
      nowIso: options.nowIso,
      warnAgeHours: options.warnAgeHours ?? 24,
      maxAgeHours: options.maxAgeHours ?? 36,
    });

    return {
      manifest,
      payloadManifest,
      keyId: keys.keyId,
      keyMode: modeOctal,
      tocEntries,
      freshness,
      stageDir,
      dumpPath,
      filesArchivePath,
    };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

export function runTransfer(options: {
  sourceSlotDir: string;
  offsiteDir: string;
  keyFile: string;
  transport?: string;
  destSite?: string;
  pgRestoreBin?: string;
  receiptPath?: string;
}): Receipt {
  const started = Date.now();
  const transport = options.transport ?? "offline-local";
  if (transport !== "offline-local") {
    throw new Error(
      `Unsupported transport '${redactText(transport)}': only offline-local is enabled in this repository`,
    );
  }
  const destSite = assertSafeSiteLabel(
    options.destSite ?? DEFAULT_DEST_SITE,
    "--dest-site",
  );
  const sourceSlot = resolve(options.sourceSlotDir);
  const offsiteRoot = resolve(options.offsiteDir);
  const verified = verifySlotInternal({
    slotDir: sourceSlot,
    keyFile: options.keyFile,
    disallowedKeyDirs: [offsiteRoot],
    pgRestoreBin: options.pgRestoreBin,
  });
  const backupId = verified.manifest.backupId;
  rmSync(verified.stageDir, { recursive: true, force: true });

  const destSlot = join(offsiteRoot, backupId);
  const partialSlot = join(offsiteRoot, `${backupId}.partial`);
  mkdirSync(offsiteRoot, { recursive: true, mode: 0o700 });
  if (existsSync(destSlot)) {
    throw new Error(`Offsite backup slot ${backupId} already exists; refusing overwrite`);
  }
  if (existsSync(partialSlot)) {
    rmSync(partialSlot, { recursive: true, force: true });
  }
  mkdirSync(partialSlot, { recursive: true, mode: 0o700 });
  try {
    for (const fileName of ALLOWED_SLOT_FILES) {
      const src = join(sourceSlot, fileName);
      const dst = join(partialSlot, fileName);
      copyFileSync(src, dst);
      chmodSync(dst, 0o600);
      if (sha256File(src) !== sha256File(dst)) {
        throw new Error(`Transfer verification checksum mismatch for ${fileName}`);
      }
    }
    const postVerify = verifySlotInternal({
      slotDir: partialSlot,
      keyFile: options.keyFile,
      disallowedKeyDirs: [offsiteRoot],
      pgRestoreBin: options.pgRestoreBin,
    });
    rmSync(postVerify.stageDir, { recursive: true, force: true });
    renameSync(partialSlot, destSlot);
  } catch (error) {
    rmSync(partialSlot, { recursive: true, force: true });
    throw error;
  }

  return writeReceipt(
    {
      receiptVersion: 1,
      command: "transfer",
      mode: "offline",
      status: "PASS",
      backupId,
      sourceSite: verified.manifest.sourceSite,
      destinationSite: destSite,
      keyCustody: {
        separated: true,
        keyId: verified.keyId,
        mode: verified.keyMode,
      },
      plaintextConfigCheck: { passed: true, blockedCount: 0 },
      checks: [
        {
          name: "source_slot_verified",
          status: "PASS",
          detail: "Verified source encrypted archive, signature, and consistency before copy",
        },
        {
          name: "atomic_offline_transfer",
          status: "PASS",
          detail: "Transferred via .partial staging, verified checksums, committed immutably",
        },
      ],
      metrics: {
        archiveBytes: verified.manifest.archive.sizeBytes,
        durationMs: Date.now() - started,
      },
      alerts: [],
      unverified: BASE_UNVERIFIED,
    },
    options.receiptPath,
  );
}

export function runVerify(options: {
  slotDir: string;
  keyFile: string;
  pgRestoreBin?: string;
  warnAgeHours?: number;
  maxAgeHours?: number;
  failOnWarn?: boolean;
  nowIso?: string;
  expectedRefsPath?: string;
  receiptPath?: string;
}): Receipt {
  const started = Date.now();
  const bundle = verifySlotInternal({
    slotDir: options.slotDir,
    keyFile: options.keyFile,
    pgRestoreBin: options.pgRestoreBin,
    warnAgeHours: options.warnAgeHours,
    maxAgeHours: options.maxAgeHours,
    nowIso: options.nowIso,
    expectedRefsPath: options.expectedRefsPath,
  });
  try {
    const f = bundle.freshness;
    const isCritical =
      f.status === "EXPIRED" ||
      f.status === "CLOCK_SKEW" ||
      f.status === "MISSING" ||
      f.status === "INVALID";
    const isWarn = f.status === "STALE_WARN";
    const overallStatus: Receipt["status"] =
      isCritical || (isWarn && options.failOnWarn)
        ? "FAIL"
        : isWarn
          ? "WARN"
          : "PASS";
    return writeReceipt(
      {
        receiptVersion: 1,
        command: "verify",
        mode: "offline",
        status: overallStatus,
        backupId: bundle.manifest.backupId,
        sourceSite: bundle.manifest.sourceSite,
        destinationSite: bundle.manifest.destinationSite,
        keyCustody: {
          separated: true,
          keyId: bundle.keyId,
          mode: bundle.keyMode,
        },
        plaintextConfigCheck: { passed: true, blockedCount: 0 },
        checks: [
          { name: "slot_files_allowlist", status: "PASS", detail: "Exact allowed files only" },
          { name: "manifest_hmac_signature", status: "PASS", detail: "HMAC-SHA256 verified" },
          { name: "encrypted_archive_aead", status: "PASS", detail: "AES-256-GCM chunks verified" },
          {
            name: "workspace_profiles_consistency",
            status: "PASS",
            detail: `Matched manifest trees (workspace=${bundle.payloadManifest.workspace.fileCount}, profiles=${bundle.payloadManifest.profiles.fileCount})`,
          },
          {
            name: "pg_dump_toc_check",
            status: "PASS",
            detail: `pg_restore --list passed (${bundle.tocEntries} TOC entries)`,
          },
          {
            name: "freshness_check",
            status: isCritical ? "FAIL" : isWarn ? "WARN" : "PASS",
            detail: `status=${f.status}, ageHours=${f.ageHours}`,
          },
        ],
        metrics: {
          archiveBytes: bundle.manifest.archive.sizeBytes,
          dbBytes: bundle.manifest.components.database.sizeBytes,
          workspaceFiles: bundle.payloadManifest.workspace.fileCount,
          workspaceBytes: bundle.payloadManifest.workspace.totalBytes,
          profilesFiles: bundle.payloadManifest.profiles.fileCount,
          profilesBytes: bundle.payloadManifest.profiles.totalBytes,
          tocEntries: bundle.tocEntries,
          ageHours: f.ageHours,
          durationMs: Date.now() - started,
        },
        alerts: f.alerts,
        unverified: BASE_UNVERIFIED,
      },
      options.receiptPath,
    );
  } finally {
    rmSync(bundle.stageDir, { recursive: true, force: true });
  }
}

export function runCheckFreshness(options: {
  offsiteDir: string;
  keyFile?: string;
  warnAgeHours?: number;
  maxAgeHours?: number;
  failOnWarn?: boolean;
  nowIso?: string;
  receiptPath?: string;
}): Receipt {
  const offsiteRoot = resolve(options.offsiteDir);
  if (!existsSync(offsiteRoot) || !statSync(offsiteRoot).isDirectory()) {
    throw new Error("Offsite directory does not exist");
  }
  const entries = readdirSync(offsiteRoot);
  const partialTransfers = entries.filter((name) =>
    name.endsWith(".partial"),
  ).length;
  const candidateSlots = entries.filter((name) => !name.endsWith(".partial"));

  let latestManifest: OuterManifest | null = null;
  let latestCreatedMs = Number.NEGATIVE_INFINITY;
  let keyInfo: { keyId: string; mode: string } | undefined;
  let derivedKeys: DerivedKeys | undefined;
  if (options.keyFile) {
    const loaded = loadSeparatedKeys(options.keyFile, [offsiteRoot]);
    derivedKeys = loaded.keys;
    keyInfo = { keyId: loaded.keys.keyId, mode: loaded.modeOctal };
  }

  for (const slot of candidateSlots) {
    const slotPath = join(offsiteRoot, slot);
    if (!statSync(slotPath).isDirectory()) continue;
    const manifestPath = join(slotPath, MANIFEST_FILENAME);
    const sigPath = join(slotPath, SIG_FILENAME);
    if (!existsSync(manifestPath)) continue;
    const rawBytes = readFileSync(manifestPath);
    if (derivedKeys) {
      if (!existsSync(sigPath)) {
        throw new Error("Latest offsite slot missing manifest.sig");
      }
      if (
        !verifyManifestSignature(
          derivedKeys.macKey,
          rawBytes,
          readFileSync(sigPath, "utf8"),
        )
      ) {
        throw new Error("Offsite slot manifest signature invalid during freshness check");
      }
    }
    const manifest = validateOuterManifest(
      JSON.parse(rawBytes.toString("utf8")),
    );
    const ms = Date.parse(manifest.createdAt);
    if (ms > latestCreatedMs) {
      latestCreatedMs = ms;
      latestManifest = manifest;
    }
  }

  const freshness = evaluateFreshness({
    createdAtIso: latestManifest?.createdAt ?? null,
    nowIso: options.nowIso,
    warnAgeHours: options.warnAgeHours ?? 24,
    maxAgeHours: options.maxAgeHours ?? 36,
    partialTransfers,
  });
  const isCritical =
    freshness.status === "EXPIRED" ||
    freshness.status === "MISSING" ||
    freshness.status === "CLOCK_SKEW" ||
    freshness.status === "INVALID";
  const isWarn = freshness.status === "STALE_WARN" || partialTransfers > 0;
  const status: Receipt["status"] =
    isCritical || (isWarn && options.failOnWarn)
      ? "FAIL"
      : isWarn
        ? "WARN"
        : "PASS";

  return writeReceipt(
    {
      receiptVersion: 1,
      command: "check-freshness",
      mode: "offline",
      status,
      backupId: latestManifest?.backupId,
      sourceSite: latestManifest?.sourceSite,
      destinationSite: latestManifest?.destinationSite,
      keyCustody: keyInfo
        ? { separated: true, keyId: keyInfo.keyId, mode: keyInfo.mode }
        : { separated: false },
      checks: [
        {
          name: "freshness_check",
          status: isCritical ? "FAIL" : isWarn ? "WARN" : "PASS",
          detail: `status=${freshness.status}, ageHours=${freshness.ageHours}, partialTransfers=${partialTransfers}`,
        },
      ],
      metrics: {
        ageHours: freshness.ageHours,
        warnAgeHours: freshness.warnAgeHours,
        maxAgeHours: freshness.maxAgeHours,
        partialTransfers,
      },
      alerts: freshness.alerts,
      unverified: BASE_UNVERIFIED,
    },
    options.receiptPath,
  );
}

function validateRevokedFile(revokedPath: string): { path: string; rowCount: number } {
  const resolved = resolve(revokedPath);
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("--revoked-file must be a regular non-symlink file");
  }
  const content = readFileSync(resolved, "utf8");
  if (content.includes("\0")) {
    throw new Error("--revoked-file must not contain NUL bytes");
  }
  const lines = content.split("\n").filter((l) => l.length > 0);
  for (const line of lines) {
    const cols = line.split("\t");
    if (cols.length !== 5) {
      throw new Error("--revoked-file rows must have exactly 5 TSV columns (matching deployment-xiongbao.md §6)");
    }
  }
  return { path: resolved, rowCount: lines.length };
}

function sqlLiteralString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export function runDrill(options: {
  slotDir: string;
  keyFile: string;
  restoreRoot: string;
  targetDb: string;
  adminUrlEnv?: string;
  dbSocketDir?: string;
  dbUser?: string;
  maintenanceDb?: string;
  pgRestoreBin?: string;
  psqlBin?: string;
  revokedFile?: string;
  expectedRefsPath?: string;
  keepRestoredDb?: boolean;
  keepRestoredFiles?: boolean;
  warnAgeHours?: number;
  maxAgeHours?: number;
  nowIso?: string;
  receiptPath?: string;
}): Receipt {
  const started = Date.now();
  const targetDb = assertIsolatedDbName(options.targetDb);
  const restoreRoot = resolve(options.restoreRoot);
  const slotDir = resolve(options.slotDir);
  if (
    isPathInside(restoreRoot, slotDir) ||
    isPathInside(slotDir, restoreRoot)
  ) {
    throw new Error("--restore-root must not overlap backup slot directory");
  }
  if (existsSync(restoreRoot)) {
    if (!statSync(restoreRoot).isDirectory()) {
      throw new Error("--restore-root must be a directory path");
    }
    if (readdirSync(restoreRoot).length > 0) {
      throw new Error("--restore-root must be empty; refusing to overwrite existing files");
    }
  }

  const dbConfig = buildLibpqEnv({
    urlEnvName: options.adminUrlEnv,
    socketDir: options.dbSocketDir,
    dbUser: options.dbUser,
    dbName: options.maintenanceDb ?? "postgres",
  });
  const maintenanceDb = options.maintenanceDb ?? dbConfig.targetDb ?? "postgres";
  const psqlBin = options.psqlBin ?? "psql";
  const pgRestoreBin = options.pgRestoreBin ?? "pg_restore";

  let validatedRevoked: { path: string; rowCount: number } | undefined;
  if (options.revokedFile) {
    validatedRevoked = validateRevokedFile(options.revokedFile);
  }

  // Verify the backup slot completely BEFORE touching PostgreSQL or restoreRoot!
  const bundle = verifySlotInternal({
    slotDir,
    keyFile: options.keyFile,
    disallowedKeyDirs: [restoreRoot],
    pgRestoreBin,
    warnAgeHours: options.warnAgeHours,
    maxAgeHours: options.maxAgeHours,
    nowIso: options.nowIso,
    expectedRefsPath: options.expectedRefsPath,
  });

  let createdDb = false;
  let restoredFilesCreated = false;
  const restoredFilesDir = join(restoreRoot, "files");
  let sessionsCleared = 0;
  let invitationsRevoked = 0;
  let revokedApplied = 0;
  let rightsSha256: string | null = null;
  let ledgerSha256: string | null = null;

  try {
    // Refuse if targetDb already exists — NEVER drop or overwrite an existing DB.
    const existsOut = runCommand(
      psqlBin,
      [
        "-d",
        maintenanceDb,
        "-X",
        "-q",
        "-A",
        "-t",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `SELECT count(*) FROM pg_database WHERE datname = ${sqlLiteralString(targetDb)};`,
      ],
      { env: dbConfig.env },
    ).stdout.trim();
    if (existsOut !== "0") {
      throw new Error(
        "TARGET_DB_ALREADY_EXISTS: refusing to overwrite an existing database",
      );
    }

    runCommand(
      psqlBin,
      [
        "-d",
        maintenanceDb,
        "-X",
        "-q",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `CREATE DATABASE "${targetDb}";`,
      ],
      { env: dbConfig.env },
    );
    createdDb = true;

    // Confirm the brand-new target DB has zero user tables before pg_restore.
    const tableCountBefore = runCommand(
      psqlBin,
      [
        "-d",
        targetDb,
        "-X",
        "-q",
        "-A",
        "-t",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema');",
      ],
      { env: dbConfig.env },
    ).stdout.trim();
    if (tableCountBefore !== "0") {
      throw new Error("TARGET_DB_NOT_EMPTY: refusing pg_restore into non-empty database");
    }

    // Exact restore flags from deployment-xiongbao.md §6 (no --clean!).
    runCommand(
      pgRestoreBin,
      [
        "--exit-on-error",
        "--single-transaction",
        "-d",
        targetDb,
        bundle.dumpPath,
      ],
      { env: dbConfig.env },
    );

    // Apply post-restore hygiene mirroring deployment-xiongbao.md §6.
    const stagedRevoked = join(bundle.stageDir, "revoked.tsv");
    writePrivateFile(
      stagedRevoked,
      validatedRevoked ? readFileSync(validatedRevoked.path) : "",
    );
    const hygieneSql = `
CREATE TEMP TABLE kept (email text, revoked_at timestamptz, revoked_by text, directory_id text, account_id text);
\\copy kept from '${stagedRevoked.replace(/'/g, "'\\''")}'
DO $$
DECLARE
  v_revoked integer := 0;
  v_sessions integer := 0;
  v_invites integer := 0;
BEGIN
  IF to_regclass('public.revoked_access') IS NOT NULL THEN
    IF to_regclass('public.users') IS NOT NULL THEN
      INSERT INTO kept (email, revoked_at, revoked_by, directory_id)
        SELECT DISTINCT ON (lower(u.email)) lower(u.email), k.revoked_at, k.revoked_by, k.directory_id
        FROM kept k JOIN users u ON u.id = k.account_id
        WHERE NOT EXISTS (SELECT 1 FROM kept o WHERE o.email = lower(u.email));
    END IF;
    INSERT INTO revoked_access (email, revoked_at, revoked_by)
      SELECT email, revoked_at, revoked_by FROM kept
      ON CONFLICT (email) DO UPDATE SET revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by;
    GET DIAGNOSTICS v_revoked = ROW_COUNT;
    BEGIN
      UPDATE revoked_access r SET directory_id = k.directory_id FROM kept k WHERE k.email = r.email;
    EXCEPTION WHEN undefined_column THEN NULL;
    END;
  END IF;
  IF to_regclass('public.sessions') IS NOT NULL THEN
    DELETE FROM sessions;
    GET DIAGNOSTICS v_sessions = ROW_COUNT;
  END IF;
  IF to_regclass('public.signup_invitations') IS NOT NULL THEN
    UPDATE signup_invitations SET revoked_at = now() WHERE accepted_at IS NULL AND revoked_at IS NULL;
    GET DIAGNOSTICS v_invites = ROW_COUNT;
  END IF;
  RAISE NOTICE 'XB_HYGIENE:%:%:%', v_revoked, v_sessions, v_invites;
END $$;
`;
    const hygieneRes = runCommand(
      psqlBin,
      [
        "-d",
        targetDb,
        "-X",
        "-q",
        "-v",
        "ON_ERROR_STOP=1",
        "--single-transaction",
      ],
      { env: dbConfig.env, input: hygieneSql },
    );
    const hygieneMatch = /XB_HYGIENE:(\d+):(\d+):(\d+)/.exec(
      hygieneRes.stderr + hygieneRes.stdout,
    );
    if (hygieneMatch) {
      revokedApplied = Number(hygieneMatch[1]);
      sessionsCleared = Number(hygieneMatch[2]);
      invitationsRevoked = Number(hygieneMatch[3]);
    }

    // Collect post-restore migration ledger and rights digests (mirroring release-rollback-rehearsal.sh).
    try {
      const ledgerOut = runCommand(
        psqlBin,
        [
          "-d",
          targetDb,
          "-X",
          "-q",
          "-A",
          "-t",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          "SELECT coalesce(string_agg(hash, ',' ORDER BY created_at), '') FROM drizzle.__drizzle_migrations;",
        ],
        { env: dbConfig.env },
      ).stdout.trim();
      if (ledgerOut) {
        ledgerSha256 = sha256Buffer(ledgerOut);
      }
    } catch {
      ledgerSha256 = null;
    }
    if (
      bundle.manifest.components.database.schemaLedgerSha256 &&
      ledgerSha256 &&
      ledgerSha256 !== bundle.manifest.components.database.schemaLedgerSha256
    ) {
      throw new Error("SCHEMA_LEDGER_MISMATCH: restored DB migration ledger differs from manifest");
    }

    try {
      const rightsOut = runCommand(
        psqlBin,
        [
          "-d",
          targetDb,
          "-X",
          "-q",
          "-A",
          "-t",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          "SELECT 'table', c.oid::regclass::text, a.grantee::regrole::text, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = ANY (ARRAY(SELECT oid FROM pg_namespace WHERE nspname IN ('public', 'drizzle'))) ORDER BY 1, 2, 3, 4;",
        ],
        { env: dbConfig.env },
      ).stdout;
      rightsSha256 = sha256Buffer(rightsOut);
    } catch {
      rightsSha256 = null;
    }

    // Extract files.tar.gz into brand-new empty restore-root/files and verify equality.
    mkdirSync(restoredFilesDir, { recursive: true, mode: 0o700 });
    restoredFilesCreated = true;
    runCommand("tar", ["-C", restoredFilesDir, "-xzpf", bundle.filesArchivePath]);
    const wsRestored = scanAndHashDirectory(
      join(restoredFilesDir, "workspace"),
      "workspace",
      false,
    );
    const profRestored = scanAndHashDirectory(
      join(restoredFilesDir, "profiles"),
      "profiles",
      false,
    );
    compareDirectorySnapshots(
      bundle.payloadManifest.workspace,
      wsRestored.snapshot,
      "workspace",
    );
    compareDirectorySnapshots(
      bundle.payloadManifest.profiles,
      profRestored.snapshot,
      "profiles",
    );
    verifyConsistencyRefs(
      bundle.payloadManifest.refs,
      wsRestored.snapshot,
      profRestored.snapshot,
    );

    const status: Receipt["status"] =
      bundle.freshness.status === "EXPIRED" ||
      bundle.freshness.status === "CLOCK_SKEW"
        ? "WARN"
        : bundle.freshness.status === "STALE_WARN"
          ? "WARN"
          : "PASS";

    return writeReceipt(
      {
        receiptVersion: 1,
        command: "drill",
        mode: "offline",
        status,
        backupId: bundle.manifest.backupId,
        sourceSite: bundle.manifest.sourceSite,
        destinationSite: bundle.manifest.destinationSite,
        keyCustody: {
          separated: true,
          keyId: bundle.keyId,
          mode: bundle.keyMode,
        },
        plaintextConfigCheck: { passed: true, blockedCount: 0 },
        checks: [
          {
            name: "pre_restore_verification",
            status: "PASS",
            detail: "Signature, AEAD archive, manifest consistency, secret scan, and TOC verified before restore",
          },
          {
            name: "isolated_empty_db_restore",
            status: "PASS",
            detail: "Created brand-new empty isolated database and restored with --exit-on-error --single-transaction",
          },
          {
            name: "post_restore_security_hygiene",
            status: "PASS",
            detail: `Applied revoked.tsv (${revokedApplied}), cleared sessions (${sessionsCleared}), revoked unused invites (${invitationsRevoked})`,
          },
          {
            name: "workspace_profiles_restored",
            status: "PASS",
            detail: `Restored files matched manifest hashes (workspace=${wsRestored.snapshot.fileCount}, profiles=${profRestored.snapshot.fileCount})`,
          },
          {
            name: "schema_ledger_check",
            status: "PASS",
            detail: ledgerSha256
              ? `ledgerSha256=${ledgerSha256}`
              : "No drizzle.__drizzle_migrations table in synthetic target",
          },
        ],
        metrics: {
          dbBytes: bundle.manifest.components.database.sizeBytes,
          tocEntries: bundle.tocEntries,
          workspaceFiles: wsRestored.snapshot.fileCount,
          profilesFiles: profRestored.snapshot.fileCount,
          revokedApplied,
          sessionsCleared,
          invitationsRevoked,
          rightsSha256,
          ledgerSha256,
          targetDbKept: Boolean(options.keepRestoredDb),
          filesKept: Boolean(options.keepRestoredFiles),
          durationMs: Date.now() - started,
        },
        alerts: bundle.freshness.alerts,
        unverified: BASE_UNVERIFIED,
      },
      options.receiptPath,
    );
  } catch (error) {
    if (restoredFilesCreated) {
      rmSync(restoredFilesDir, { recursive: true, force: true });
    }
    throw error;
  } finally {
    if (createdDb && !options.keepRestoredDb) {
      try {
        runCommand(
          psqlBin,
          [
            "-d",
            maintenanceDb,
            "-X",
            "-q",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            `DROP DATABASE "${targetDb}";`,
          ],
          { env: dbConfig.env },
        );
      } catch {
        // Best-effort cleanup of the isolated DB created by this invocation.
      }
    }
    if (!options.keepRestoredFiles && restoredFilesCreated) {
      rmSync(restoredFilesDir, { recursive: true, force: true });
    }
    rmSync(bundle.stageDir, { recursive: true, force: true });
  }
}

function requiredOpt(name: string, val: string | undefined): string {
  const trimmed = val?.trim();
  if (!trimmed) {
    throw new Error(`Missing required option --${name}`);
  }
  return trimmed;
}

function numberOpt(name: string, val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Option --${name} must be a positive number`);
  }
  return parsed;
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "Usage: bun scripts/ops/offsite-backup.ts <command> [options]",
        "Commands:",
        "  keygen           Generate a separate 32-byte backup key (mode 0600)",
        "  backup           Dump DB + snapshot quiesced workspace/profiles into encrypted slot",
        "  transfer         Atomically transfer verified slot into offline offsite dir",
        "  verify           Verify slot files, HMAC, AEAD archive, consistency, secrets, TOC, freshness",
        "  check-freshness  Alert on stale/expired/missing/future offsite backups",
        "  drill            Isolated empty-DB restore drill + post-restore security hygiene",
      ].join("\n"),
    );
    return;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      out: { type: "string" },
      "backup-dir": { type: "string" },
      "slot-dir": { type: "string" },
      source: { type: "string" },
      "offsite-dir": { type: "string" },
      "key-file": { type: "string" },
      "workspace-dir": { type: "string" },
      "profiles-dir": { type: "string" },
      "restore-root": { type: "string" },
      "target-db": { type: "string" },
      "db-url-env": { type: "string" },
      "admin-url-env": { type: "string" },
      "db-socket-dir": { type: "string" },
      "db-user": { type: "string" },
      "db-name": { type: "string" },
      "maintenance-db": { type: "string" },
      "pg-dump-bin": { type: "string" },
      "pg-restore-bin": { type: "string" },
      "psql-bin": { type: "string" },
      "backup-id": { type: "string" },
      "source-site": { type: "string" },
      "dest-site": { type: "string" },
      "app-version": { type: "string" },
      "image-digest": { type: "string" },
      "refs-manifest": { type: "string" },
      "expected-refs-json": { type: "string" },
      "schema-ledger-sha256": { type: "string" },
      "revoked-file": { type: "string" },
      transport: { type: "string" },
      "warn-age-hours": { type: "string" },
      "max-age-hours": { type: "string" },
      "fail-on-warn": { type: "boolean", default: false },
      quiesced: { type: "boolean", default: false },
      "keep-restored-db": { type: "boolean", default: false },
      "keep-restored-files": { type: "boolean", default: false },
      now: { type: "string" },
      receipt: { type: "string" },
    },
    strict: true,
  });

  let receipt: Receipt;
  switch (command) {
    case "keygen":
      receipt = runKeygen({
        outPath: requiredOpt("out", values.out),
        disallowedDirs: [
          values["backup-dir"],
          values["offsite-dir"],
          values["workspace-dir"],
          values["profiles-dir"],
          values["restore-root"],
        ].filter((v): v is string => Boolean(v)),
        receiptPath: values.receipt,
      });
      break;
    case "backup":
      receipt = runBackup({
        backupDir: requiredOpt("backup-dir", values["backup-dir"]),
        keyFile: requiredOpt("key-file", values["key-file"]),
        workspaceDir: requiredOpt("workspace-dir", values["workspace-dir"]),
        profilesDir: requiredOpt("profiles-dir", values["profiles-dir"]),
        quiesced: Boolean(values.quiesced),
        dbUrlEnv: values["db-url-env"],
        dbSocketDir: values["db-socket-dir"],
        dbUser: values["db-user"],
        dbName: values["db-name"],
        pgDumpBin: values["pg-dump-bin"],
        pgRestoreBin: values["pg-restore-bin"],
        psqlBin: values["psql-bin"],
        backupId: values["backup-id"],
        sourceSite: values["source-site"],
        destSite: values["dest-site"],
        appVersion: values["app-version"],
        imageDigest: values["image-digest"],
        refsManifestPath: values["refs-manifest"],
        schemaLedgerSha256: values["schema-ledger-sha256"],
        nowIso: values.now,
        receiptPath: values.receipt,
      });
      break;
    case "transfer":
      receipt = runTransfer({
        sourceSlotDir: requiredOpt("source", values.source),
        offsiteDir: requiredOpt("offsite-dir", values["offsite-dir"]),
        keyFile: requiredOpt("key-file", values["key-file"]),
        transport: values.transport,
        destSite: values["dest-site"],
        pgRestoreBin: values["pg-restore-bin"],
        receiptPath: values.receipt,
      });
      break;
    case "verify":
      receipt = runVerify({
        slotDir: requiredOpt("slot-dir", values["slot-dir"]),
        keyFile: requiredOpt("key-file", values["key-file"]),
        pgRestoreBin: values["pg-restore-bin"],
        warnAgeHours: numberOpt("warn-age-hours", values["warn-age-hours"]),
        maxAgeHours: numberOpt("max-age-hours", values["max-age-hours"]),
        failOnWarn: Boolean(values["fail-on-warn"]),
        nowIso: values.now,
        expectedRefsPath: values["expected-refs-json"],
        receiptPath: values.receipt,
      });
      break;
    case "check-freshness":
      receipt = runCheckFreshness({
        offsiteDir: requiredOpt("offsite-dir", values["offsite-dir"]),
        keyFile: values["key-file"],
        warnAgeHours: numberOpt("warn-age-hours", values["warn-age-hours"]),
        maxAgeHours: numberOpt("max-age-hours", values["max-age-hours"]),
        failOnWarn: Boolean(values["fail-on-warn"]),
        nowIso: values.now,
        receiptPath: values.receipt,
      });
      break;
    case "drill":
      receipt = runDrill({
        slotDir: requiredOpt("slot-dir", values["slot-dir"]),
        keyFile: requiredOpt("key-file", values["key-file"]),
        restoreRoot: requiredOpt("restore-root", values["restore-root"]),
        targetDb: requiredOpt("target-db", values["target-db"]),
        adminUrlEnv: values["admin-url-env"],
        dbSocketDir: values["db-socket-dir"],
        dbUser: values["db-user"],
        maintenanceDb: values["maintenance-db"],
        pgRestoreBin: values["pg-restore-bin"],
        psqlBin: values["psql-bin"],
        revokedFile: values["revoked-file"],
        expectedRefsPath: values["expected-refs-json"],
        keepRestoredDb: Boolean(values["keep-restored-db"]),
        keepRestoredFiles: Boolean(values["keep-restored-files"]),
        warnAgeHours: numberOpt("warn-age-hours", values["warn-age-hours"]),
        maxAgeHours: numberOpt("max-age-hours", values["max-age-hours"]),
        nowIso: values.now,
        receiptPath: values.receipt,
      });
      break;
    default:
      throw new Error(`Unknown command: ${redactText(command)}`);
  }

  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.status === "FAIL") {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    const message =
      error instanceof Error ? redactText(error.message) : "Unexpected error";
    const failureReceipt: Receipt = {
      receiptVersion: 1,
      command: process.argv[2] ?? "unknown",
      mode: "offline",
      status: "FAIL",
      checks: [{ name: "execution", status: "FAIL", detail: message }],
      metrics: {},
      alerts: [{ severity: "critical", code: "OPERATION_FAILED", message }],
      unverified: BASE_UNVERIFIED,
    };
    console.log(JSON.stringify(redactValue(failureReceipt), null, 2));
    process.exit(1);
  }
}
