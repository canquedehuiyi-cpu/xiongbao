import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decryptArchive,
  deriveKeys,
  encryptArchive,
  type OuterManifest,
  runBackup,
  runCheckFreshness,
  runDrill,
  runKeygen,
  runTransfer,
  runVerify,
  signManifestBytes,
} from "./offsite-backup";
import {
  assertIsolatedDbName,
  assertOfflineDbUrl,
  parseAndValidateKeyMaterial,
  redactValue,
} from "./offsite-backup-guards";

const LIFECYCLE_TEST_TIMEOUT_MS = 30_000;
const SUBPROCESS_TEST_TIMEOUT_MS = 20_000;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeScratch(prefix = "xb-offsite-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function createSyntheticStubs(binDir: string, stateFile: string) {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    stateFile,
    JSON.stringify({
      existingDbs: ["postgres", "xiongbao", "repo_tests", "xb_drill_existing_db"],
      tablesByDb: {},
      dumpsByDb: {
        synthetic_primary:
          "PGDMP_SYNTHETIC_V1\nDB_SENTINEL=SYNTH_DB_ROW_918273\nTABLE=users,agents,revoked_access,sessions,signup_invitations\n",
      },
      ledgerHash: "abc123ledgerhash001",
      invokedOps: [],
      failDumpStderr: "",
    }),
  );

  const stubHelper = `
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
function loadState() { return JSON.parse(fs.readFileSync(statePath, "utf8")); }
function saveState(s) { fs.writeFileSync(statePath, JSON.stringify(s, null, 2)); }
module.exports = { loadState, saveState };
`;
  writeFileSync(join(binDir, "state.cjs"), stubHelper);

  const pgDumpPath = join(binDir, "pg_dump");
  writeFileSync(
    pgDumpPath,
    `#!/usr/bin/env node
const { loadState, saveState } = require("./state.cjs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("pg_dump (PostgreSQL) 16.9-synthetic");
  process.exit(0);
}
const state = loadState();
if (state.failDumpStderr) {
  process.stderr.write(state.failDumpStderr);
  process.exit(2);
}
const dbIdx = args.indexOf("-d");
const db = dbIdx >= 0 ? args[dbIdx + 1] : process.env.PGDATABASE;
if (!args.includes("-Fc")) {
  process.stderr.write("expected -Fc custom format\\n");
  process.exit(1);
}
state.invokedOps.push({ tool: "pg_dump", db, args });
saveState(state);
const payload = state.dumpsByDb[db] || ("PGDMP_SYNTHETIC_V1\\nDB=" + db + "\\n");
process.stdout.write(payload);
`,
  );
  chmodSync(pgDumpPath, 0o755);

  const pgRestorePath = join(binDir, "pg_restore");
  writeFileSync(
    pgRestorePath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { loadState, saveState } = require("./state.cjs");
const args = process.argv.slice(2);
const dumpPath = args[args.length - 1];
const data = fs.readFileSync(dumpPath, "utf8");
if (!data.startsWith("PGDMP_SYNTHETIC_V1\\n")) {
  process.stderr.write("pg_restore: error: input file does not appear to be a valid archive\\n");
  process.exit(1);
}
if (args.includes("--list")) {
  console.log("; Archive created for synthetic test");
  console.log("1; 1259 16384 TABLE public users xiongbao");
  console.log("2; 1259 16385 TABLE public revoked_access xiongbao");
  console.log("3; 1259 16386 TABLE public sessions xiongbao");
  console.log("4; 1259 16387 TABLE public signup_invitations xiongbao");
  process.exit(0);
}
if (args.includes("--clean") || args.includes("-c")) {
  process.stderr.write("refusing --clean flag\\n");
  process.exit(1);
}
if (!args.includes("--exit-on-error") || !args.includes("--single-transaction")) {
  process.stderr.write("missing --exit-on-error or --single-transaction\\n");
  process.exit(1);
}
const dbIdx = args.indexOf("-d");
const db = dbIdx >= 0 ? args[dbIdx + 1] : "";
const state = loadState();
if (!state.existingDbs.includes(db)) {
  process.stderr.write("database does not exist: " + db + "\\n");
  process.exit(1);
}
state.tablesByDb[db] = ["users", "revoked_access", "sessions", "signup_invitations"];
state.invokedOps.push({ tool: "pg_restore", db, args });
saveState(state);
`,
  );
  chmodSync(pgRestorePath, 0o755);

  const psqlPath = join(binDir, "psql");
  writeFileSync(
    psqlPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const { loadState, saveState } = require("./state.cjs");
const args = process.argv.slice(2);
const dbIdx = args.indexOf("-d");
const db = dbIdx >= 0 ? args[dbIdx + 1] : "postgres";
const cIdx = args.indexOf("-c");
const sql = cIdx >= 0 ? args[cIdx + 1] : fs.readFileSync(0, "utf8");
const state = loadState();
state.invokedOps.push({ tool: "psql", db, sql: sql.slice(0, 120) });

const existsMatch = /FROM pg_database WHERE datname = '([^']+)'/.exec(sql);
if (existsMatch) {
  console.log(state.existingDbs.includes(existsMatch[1]) ? "1" : "0");
  saveState(state);
  process.exit(0);
}
const createMatch = /CREATE DATABASE "([^"]+)"/.exec(sql);
if (createMatch) {
  if (state.existingDbs.includes(createMatch[1])) {
    process.stderr.write("ERROR: database already exists\\n");
    process.exit(1);
  }
  state.existingDbs.push(createMatch[1]);
  state.tablesByDb[createMatch[1]] = [];
  saveState(state);
  process.exit(0);
}
const dropMatch = /DROP DATABASE "([^"]+)"/.exec(sql);
if (dropMatch) {
  state.existingDbs = state.existingDbs.filter((d) => d !== dropMatch[1]);
  delete state.tablesByDb[dropMatch[1]];
  saveState(state);
  process.exit(0);
}
if (sql.includes("information_schema.tables")) {
  console.log(String((state.tablesByDb[db] || []).length));
  saveState(state);
  process.exit(0);
}
if (sql.includes("XB_HYGIENE")) {
  const copyMatch = /\\\\copy kept from '([^']+)'/.exec(sql);
  let revokedCount = 0;
  if (copyMatch && fs.existsSync(copyMatch[1])) {
    const raw = fs.readFileSync(copyMatch[1], "utf8");
    revokedCount = raw.split("\\n").filter(Boolean).length;
  }
  process.stderr.write("NOTICE:  XB_HYGIENE:" + revokedCount + ":2:1\\n");
  saveState(state);
  process.exit(0);
}
if (sql.includes("drizzle.__drizzle_migrations")) {
  console.log(state.ledgerHash);
  saveState(state);
  process.exit(0);
}
if (sql.includes("aclexplode")) {
  console.log("table|public.users|xiongbao_app|SELECT");
  saveState(state);
  process.exit(0);
}
saveState(state);
`,
  );
  chmodSync(psqlPath, 0o755);

  return { pgDumpPath, pgRestorePath, psqlPath, stateFile };
}

function setupSyntheticSite(root: string) {
  const keyFile = join(root, "custody", "offsite-backup.key");
  const workspaceDir = join(root, "live", "workspace");
  const profilesDir = join(root, "live", "profiles");
  const backupDir = join(root, "local-backups");
  const offsiteDir = join(root, "tencent-offsite-sim");
  const restoreRoot = join(root, "isolated-restore");
  const binDir = join(root, "stubs");
  const stateFile = join(root, "stubs", "state.json");

  mkdirSync(join(workspaceDir, "bots", "demo-bot"), { recursive: true });
  mkdirSync(join(profilesDir, "browser-1"), { recursive: true });

  const wsContent = "SYNTH_WS_DOC_445566: employee quarterly summary\n";
  const wsFile = join(workspaceDir, "bots", "demo-bot", "report.txt");
  writeFileSync(wsFile, wsContent, { mode: 0o600 });
  chmodSync(wsFile, 0o600);
  symlinkSync("report.txt", join(workspaceDir, "bots", "demo-bot", "latest.txt"));

  const profContent = JSON.stringify({ syntheticCookieJar: "SYNTH_PROF_SESSION_778899" });
  const profFile = join(profilesDir, "browser-1", "state.json");
  writeFileSync(profFile, profContent, { mode: 0o600 });
  chmodSync(profFile, 0o600);

  const refsPath = join(root, "refs.json");
  writeFileSync(
    refsPath,
    JSON.stringify([
      {
        scope: "workspace",
        relPath: "bots/demo-bot/report.txt",
        sha256: sha256(wsContent),
      },
      {
        scope: "profiles",
        relPath: "browser-1/state.json",
        sha256: sha256(profContent),
      },
    ]),
  );

  const stubs = createSyntheticStubs(binDir, stateFile);
  runKeygen({
    outPath: keyFile,
    disallowedDirs: [backupDir, offsiteDir, workspaceDir, profilesDir, restoreRoot],
  });

  process.env.XB_TEST_SYNTH_DB_URL =
    "postgres://xiongbao_synthetic:fake_synthetic_pw@127.0.0.1:5432/synthetic_primary";

  return {
    keyFile,
    workspaceDir,
    profilesDir,
    backupDir,
    offsiteDir,
    restoreRoot,
    refsPath,
    stubs,
  };
}

function readStubState(stateFile: string) {
  return JSON.parse(readFileSync(stateFile, "utf8")) as {
    existingDbs: string[];
    tablesByDb: Record<string, string[]>;
    invokedOps: Array<{ tool: string; db?: string; sql?: string; args?: string[] }>;
    failDumpStderr: string;
  };
}

test("keygen stores separate 0600 key, omits key material, and refuses overwrite or co-location", () => {
  const root = makeScratch();
  const keyPath = join(root, "keys", "backup.key");
  const receipt = runKeygen({
    outPath: keyPath,
    disallowedDirs: [join(root, "backups")],
  });
  expect(receipt.status).toBe("PASS");
  expect(receipt.keyCustody?.separated).toBe(true);
  expect(receipt.keyCustody?.keyId).toMatch(/^[0-9a-f]{16}$/);
  const keyRaw = readFileSync(keyPath, "utf8").trim();
  expect(JSON.stringify(receipt)).not.toContain(keyRaw);
  expect(statSync(keyPath).mode & 0o777).toBe(0o600);

  expect(() => runKeygen({ outPath: keyPath })).toThrow(/already exists/i);
  expect(() =>
    runKeygen({
      outPath: join(root, "backups", "co-located.key"),
      disallowedDirs: [join(root, "backups")],
    }),
  ).toThrow(/Refusing to generate key/i);
});

test("full offline lifecycle: backup -> transfer -> verify -> freshness -> isolated drill", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);
  const nowIso = "2026-12-26T12:00:00.000Z";
  const receiptPath = join(root, "receipts", "drill.json");

  const backupReceipt = runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    psqlBin: ctx.stubs.psqlPath,
    refsManifestPath: ctx.refsPath,
    backupId: "xb-20261226T120000Z-aaaa1111",
    appVersion: "0.2.28",
    nowIso,
  });
  expect(backupReceipt.status).toBe("PASS");
  const slotDir = join(ctx.backupDir, "xb-20261226T120000Z-aaaa1111");
  expect(readdirSync(slotDir).sort()).toEqual([
    "backup.xbbak",
    "manifest.json",
    "manifest.sig",
  ]);

  // Encrypted archive must not expose plaintext synthetic markers.
  const encBytes = readFileSync(join(slotDir, "backup.xbbak"));
  expect(encBytes.toString("latin1")).not.toContain("SYNTH_DB_ROW_918273");
  expect(encBytes.toString("latin1")).not.toContain("SYNTH_WS_DOC_445566");
  expect(encBytes.toString("latin1")).not.toContain("SYNTH_PROF_SESSION_778899");
  expect(encBytes.toString("latin1")).not.toContain("PGDMP_SYNTHETIC_V1");

  // Outer manifest must stay redacted (no user filenames or emails).
  const outerText = readFileSync(join(slotDir, "manifest.json"), "utf8");
  expect(outerText).not.toContain("report.txt");
  expect(outerText).not.toContain("state.json");
  expect(outerText).not.toContain("fake_synthetic_pw");

  // Non-offline transport must be rejected.
  expect(() =>
    runTransfer({
      sourceSlotDir: slotDir,
      offsiteDir: ctx.offsiteDir,
      keyFile: ctx.keyFile,
      transport: "cos",
    }),
  ).toThrow(/offline-local/i);

  const transferReceipt = runTransfer({
    sourceSlotDir: slotDir,
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    pgRestoreBin: ctx.stubs.pgRestorePath,
  });
  expect(transferReceipt.status).toBe("PASS");
  const offsiteSlot = join(ctx.offsiteDir, "xb-20261226T120000Z-aaaa1111");
  expect(existsSync(offsiteSlot)).toBe(true);

  // Immutable slot refuses overwriting an already transferred backup.
  expect(() =>
    runTransfer({
      sourceSlotDir: slotDir,
      offsiteDir: ctx.offsiteDir,
      keyFile: ctx.keyFile,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/already exists/i);

  const verifyReceipt = runVerify({
    slotDir: offsiteSlot,
    keyFile: ctx.keyFile,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    expectedRefsPath: ctx.refsPath,
    nowIso: "2026-12-26T14:00:00.000Z",
  });
  expect(verifyReceipt.status).toBe("PASS");
  expect(verifyReceipt.metrics.ageHours).toBe(2);

  const revokedFile = join(root, "separate-revoked.tsv");
  writeFileSync(
    revokedFile,
    "revoked@example.test\t2026-12-26T11:00:00Z\tadmin\tdir-1\tuser-1\n",
  );

  const drillReceipt = runDrill({
    slotDir: offsiteSlot,
    keyFile: ctx.keyFile,
    restoreRoot: ctx.restoreRoot,
    targetDb: "xb_offsite_drill_happy_01",
    adminUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgRestoreBin: ctx.stubs.pgRestorePath,
    psqlBin: ctx.stubs.psqlPath,
    revokedFile,
    keepRestoredFiles: true,
    nowIso: "2026-12-26T15:00:00.000Z",
    receiptPath,
  });
  expect(drillReceipt.status).toBe("PASS");
  expect(drillReceipt.metrics.revokedApplied).toBe(1);
  expect(drillReceipt.metrics.sessionsCleared).toBe(2);
  expect(drillReceipt.metrics.invitationsRevoked).toBe(1);
  expect(drillReceipt.metrics.targetDbKept).toBe(false);
  expect(drillReceipt.unverified).toContain("real_jdcloud_primary_host_access");
  expect(drillReceipt.unverified).toContain(
    "real_tencentcloud_cos_upload_iam_lifecycle",
  );
  expect(statSync(receiptPath).mode & 0o777).toBe(0o600);

  // Restored files preserve exact mode and content; isolated DB was dropped after drill.
  const restoredReport = join(
    ctx.restoreRoot,
    "files",
    "workspace",
    "bots",
    "demo-bot",
    "report.txt",
  );
  expect(readFileSync(restoredReport, "utf8")).toContain("SYNTH_WS_DOC_445566");
  expect(statSync(restoredReport).mode & 0o777).toBe(0o600);
  expect(readStubState(ctx.stubs.stateFile).existingDbs).not.toContain(
    "xb_offsite_drill_happy_01",
  );
}, LIFECYCLE_TEST_TIMEOUT_MS);

test("refuses unquiesced backup, insecure key mode, co-located key, and wrong key", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);

  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: false,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/quiesced/i);

  chmodSync(ctx.keyFile, 0o644);
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/0644/);
  chmodSync(ctx.keyFile, 0o600);

  const colocatedKey = join(ctx.backupDir, "bad.key");
  mkdirSync(ctx.backupDir, { recursive: true });
  writeFileSync(colocatedKey, readFileSync(ctx.keyFile), { mode: 0o600 });
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: colocatedKey,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/separately/i);

  const symlinkKey = join(root, "link.key");
  symlinkSync(ctx.keyFile, symlinkKey);
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: symlinkKey,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/symbolic link/i);

  expect(() => parseAndValidateKeyMaterial("00".repeat(32))).toThrow(/entropy/i);
  expect(() => parseAndValidateKeyMaterial("too-short")).toThrow(/32-byte/i);

  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-bbbb2222",
  });
  const wrongKey = join(root, "custody", "other.key");
  runKeygen({ outPath: wrongKey });
  expect(() =>
    runVerify({
      slotDir: join(ctx.backupDir, "xb-20261226T120000Z-bbbb2222"),
      keyFile: wrongKey,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/MANIFEST_SIGNATURE_INVALID/i);
}, SUBPROCESS_TEST_TIMEOUT_MS);

test("blocks plaintext config files, secret content, symlinks escaping root, and stray slot files", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);

  const envFile = join(ctx.workspaceDir, ".env.delivery");
  writeFileSync(envFile, "XIONGBAO_SINGLE_USER=false\n");
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/PLAINTEXT_CONFIG_OR_CREDENTIAL_BLOCKED/);
  rmSync(envFile);

  const pgPass = join(ctx.profilesDir, "pgpassword-app");
  writeFileSync(pgPass, "synthetic-only");
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/PLAINTEXT_CONFIG_OR_CREDENTIAL_BLOCKED/);
  rmSync(pgPass);

  const leakFile = join(ctx.workspaceDir, "notes.txt");
  writeFileSync(leakFile, "KEY_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n");
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/PLAINTEXT_CONFIG_OR_CREDENTIAL_BLOCKED/);
  rmSync(leakFile);

  const badLink = join(ctx.workspaceDir, "escape-link");
  symlinkSync("../../outside", badLink);
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/Symlink escaping workspace root rejected/i);
  rmSync(badLink);

  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-cccc3333",
  });
  const slotDir = join(ctx.backupDir, "xb-20261226T120000Z-cccc3333");
  writeFileSync(join(slotDir, ".env.delivery"), "NOPE=1\n");
  expect(() =>
    runVerify({
      slotDir,
      keyFile: ctx.keyFile,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/Unexpected file/i);
}, SUBPROCESS_TEST_TIMEOUT_MS);

test("rejects truncated, bit-flipped, trailing-byte, tampered-manifest, swapped-archive, and corrupted-dump restores before creating DB", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);

  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-dddd4444",
    nowIso: "2026-12-26T12:00:00.000Z",
  });
  const goodSlot = join(ctx.backupDir, "xb-20261226T120000Z-dddd4444");

  const cloneSlot = (name: string) => {
    const target = join(root, name);
    mkdirSync(target, { recursive: true });
    for (const f of readdirSync(goodSlot)) {
      writeFileSync(join(target, f), readFileSync(join(goodSlot, f)));
    }
    return target;
  };

  const assertDrillRefusedUntouchedDb = (slotDir: string, dbName: string) => {
    const beforeOps = readStubState(ctx.stubs.stateFile).invokedOps.length;
    expect(() =>
      runDrill({
        slotDir,
        keyFile: ctx.keyFile,
        restoreRoot: join(root, `restore-${dbName}`),
        targetDb: dbName,
        adminUrlEnv: "XB_TEST_SYNTH_DB_URL",
        pgRestoreBin: ctx.stubs.pgRestorePath,
        psqlBin: ctx.stubs.psqlPath,
      }),
    ).toThrow();
    const state = readStubState(ctx.stubs.stateFile);
    expect(state.existingDbs).not.toContain(dbName);
    const newOps = state.invokedOps.slice(beforeOps);
    expect(newOps.filter((o) => o.tool === "psql" || o.tool === "pg_restore")).toEqual([]);
  };

  // 1. Truncated archive (half size)
  const truncated = cloneSlot("slot-truncated");
  const raw = readFileSync(join(truncated, "backup.xbbak"));
  writeFileSync(
    join(truncated, "backup.xbbak"),
    raw.subarray(0, Math.floor(raw.length / 2)),
  );
  assertDrillRefusedUntouchedDb(truncated, "xb_drill_reject_trunc");

  // 2. Single-byte bit flip in archive
  const flipped = cloneSlot("slot-flipped");
  const flippedBuf = Buffer.from(raw);
  flippedBuf[flippedBuf.length - 1] ^= 0x01;
  writeFileSync(join(flipped, "backup.xbbak"), flippedBuf);
  assertDrillRefusedUntouchedDb(flipped, "xb_drill_reject_flip");

  // 3. Trailing byte appended
  const trailing = cloneSlot("slot-trailing");
  writeFileSync(
    join(trailing, "backup.xbbak"),
    Buffer.concat([raw, Buffer.from([0x42])]),
  );
  assertDrillRefusedUntouchedDb(trailing, "xb_drill_reject_trail");

  // 4. Tampered manifest
  const tamperedManifest = cloneSlot("slot-tampered-manifest");
  const m = JSON.parse(
    readFileSync(join(tamperedManifest, "manifest.json"), "utf8"),
  ) as OuterManifest;
  m.createdAt = "2099-01-01T00:00:00.000Z";
  writeFileSync(
    join(tamperedManifest, "manifest.json"),
    JSON.stringify(m, null, 2),
  );
  assertDrillRefusedUntouchedDb(tamperedManifest, "xb_drill_reject_sig");

  // 5. Missing manifest.sig
  const missingSig = cloneSlot("slot-missing-sig");
  rmSync(join(missingSig, "manifest.sig"));
  assertDrillRefusedUntouchedDb(missingSig, "xb_drill_reject_nosig");

  // 6. Swapped archive from backup B paired with manifest A
  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-eeee5555",
  });
  const swapped = cloneSlot("slot-swapped");
  writeFileSync(
    join(swapped, "backup.xbbak"),
    readFileSync(
      join(ctx.backupDir, "xb-20261226T120000Z-eeee5555", "backup.xbbak"),
    ),
  );
  assertDrillRefusedUntouchedDb(swapped, "xb_drill_reject_swap");

  // 7. Re-signed manifest referencing truncated archive (still caught by size & AEAD)
  const forged = cloneSlot("slot-resigned-trunc");
  const forgedBytes = raw.subarray(0, raw.length - 10);
  writeFileSync(join(forged, "backup.xbbak"), forgedBytes);
  const forgedManifest = JSON.parse(
    readFileSync(join(forged, "manifest.json"), "utf8"),
  ) as OuterManifest;
  forgedManifest.archive.sizeBytes = forgedBytes.length;
  forgedManifest.archive.sha256 = sha256(forgedBytes);
  const forgedManifestBuf = Buffer.from(JSON.stringify(forgedManifest, null, 2));
  const keys = deriveKeys(
    parseAndValidateKeyMaterial(readFileSync(ctx.keyFile, "utf8")),
  );
  writeFileSync(join(forged, "manifest.json"), forgedManifestBuf);
  writeFileSync(
    join(forged, "manifest.sig"),
    signManifestBytes(keys.macKey, forgedManifestBuf),
  );
  assertDrillRefusedUntouchedDb(forged, "xb_drill_reject_forged");

  // 8. Corrupted database.dump inside validly encrypted+signed archive
  const state = readStubState(ctx.stubs.stateFile);
  const nextState = {
    ...state,
    dumpsByDb: {
      synthetic_primary: "CORRUPTED_NOT_PGDMP",
    },
  };
  writeFileSync(ctx.stubs.stateFile, JSON.stringify(nextState, null, 2));
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/valid archive/i);
}, LIFECYCLE_TEST_TIMEOUT_MS);

test("chunked AEAD encryption catches wrong key, tail truncation, bit flip, and trailing bytes", () => {
  const root = makeScratch();
  const input = join(root, "plain.tar.gz");
  const output = join(root, "enc.xbbak");
  const decrypted = join(root, "dec.tar.gz");
  const content = Buffer.alloc(10_500, 0x61);
  content.write("XB_CHUNK_BOUNDARY_SENTINEL", 5000);
  writeFileSync(input, content);

  const keyA = deriveKeys(Buffer.from("0123456789abcdef0123456789abcdef"));
  const keyB = deriveKeys(Buffer.from("fedcba9876543210fedcba9876543210"));
  encryptArchive({
    inputFile: input,
    outputFile: output,
    keys: keyA,
    backupId: "xb-chunk-test-01",
    chunkSize: 4096,
  });

  decryptArchive({
    inputFile: output,
    outputFile: decrypted,
    keys: keyA,
    expectedBackupId: "xb-chunk-test-01",
  });
  expect(readFileSync(decrypted).equals(content)).toBe(true);

  expect(() =>
    decryptArchive({
      inputFile: output,
      outputFile: join(root, "bad-key.tar.gz"),
      keys: keyB,
    }),
  ).toThrow(/keyId/i);

  const raw = readFileSync(output);
  const cut = join(root, "cut.xbbak");
  writeFileSync(cut, raw.subarray(0, raw.length - 50));
  expect(() =>
    decryptArchive({
      inputFile: cut,
      outputFile: join(root, "cut-out.tar.gz"),
      keys: keyA,
    }),
  ).toThrow(/Truncated|authentication failed/i);

  const bit = join(root, "bit.xbbak");
  const mutated = Buffer.from(raw);
  mutated[mutated.length - 20] ^= 0xff;
  writeFileSync(bit, mutated);
  expect(() =>
    decryptArchive({
      inputFile: bit,
      outputFile: join(root, "bit-out.tar.gz"),
      keys: keyA,
    }),
  ).toThrow(/authentication failed/i);

  const ext = join(root, "ext.xbbak");
  writeFileSync(ext, Buffer.concat([raw, Buffer.from("X")]));
  expect(() =>
    decryptArchive({
      inputFile: ext,
      outputFile: join(root, "ext-out.tar.gz"),
      keys: keyA,
    }),
  ).toThrow(/trailing bytes/i);
});

test("workspace/profiles consistency refs check catches missing and altered files", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);
  const badRefs = join(root, "bad-refs.json");
  writeFileSync(
    badRefs,
    JSON.stringify([
      {
        scope: "workspace",
        relPath: "bots/demo-bot/missing.txt",
      },
    ]),
  );
  expect(() =>
    runBackup({
      backupDir: ctx.backupDir,
      keyFile: ctx.keyFile,
      workspaceDir: ctx.workspaceDir,
      profilesDir: ctx.profilesDir,
      quiesced: true,
      dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgDumpBin: ctx.stubs.pgDumpPath,
      pgRestoreBin: ctx.stubs.pgRestorePath,
      refsManifestPath: badRefs,
    }),
  ).toThrow(/WORKSPACE_PROFILE_DB_REF_MISMATCH/);
});

test("isolation guards refuse production DB names, existing DBs, non-empty restore dirs, and remote hosts", () => {
  expect(() => assertIsolatedDbName("xiongbao")).toThrow();
  expect(() => assertIsolatedDbName("xiongbao_b")).toThrow();
  expect(() => assertIsolatedDbName("postgres")).toThrow();
  expect(() => assertIsolatedDbName("repo_tests")).toThrow();
  expect(assertIsolatedDbName("xb_offsite_drill_20261226")).toBe(
    "xb_offsite_drill_20261226",
  );

  expect(() =>
    assertOfflineDbUrl("postgres://user:pass@db.example.com:5432/xiongbao"),
  ).toThrow(/non-loopback/i);
  expect(() =>
    assertOfflineDbUrl("postgres://user:pass@198.51.100.10:5432/xiongbao"),
  ).toThrow(/non-loopback/i);
  expect(
    assertOfflineDbUrl("postgres://user:pass@127.0.0.1:5432/xb_drill_01")
      .hostname,
  ).toBe("127.0.0.1");
  expect(
    assertOfflineDbUrl("postgres:///xb_drill_01?host=/tmp/pg-sock").searchParams.get(
      "host",
    ),
  ).toBe("/tmp/pg-sock");

  const root = makeScratch();
  const ctx = setupSyntheticSite(root);
  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-ffff6666",
  });
  const slotDir = join(ctx.backupDir, "xb-20261226T120000Z-ffff6666");

  // Already existing DB name is refused even if it carries the xb_drill_ prefix.
  expect(() =>
    runDrill({
      slotDir,
      keyFile: ctx.keyFile,
      restoreRoot: ctx.restoreRoot,
      targetDb: "xb_drill_existing_db",
      adminUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgRestoreBin: ctx.stubs.pgRestorePath,
      psqlBin: ctx.stubs.psqlPath,
    }),
  ).toThrow(/TARGET_DB_ALREADY_EXISTS/);

  mkdirSync(ctx.restoreRoot, { recursive: true });
  writeFileSync(join(ctx.restoreRoot, "keep.txt"), "do not overwrite");
  expect(() =>
    runDrill({
      slotDir,
      keyFile: ctx.keyFile,
      restoreRoot: ctx.restoreRoot,
      targetDb: "xb_drill_fresh_02",
      adminUrlEnv: "XB_TEST_SYNTH_DB_URL",
      pgRestoreBin: ctx.stubs.pgRestorePath,
      psqlBin: ctx.stubs.psqlPath,
    }),
  ).toThrow(/must be empty/i);
}, SUBPROCESS_TEST_TIMEOUT_MS);

test("freshness alerts detect OK, STALE_WARN, EXPIRED, CLOCK_SKEW, MISSING, and leftover .partial transfers", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);

  mkdirSync(ctx.offsiteDir, { recursive: true });
  const missing = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    nowIso: "2026-12-26T12:00:00.000Z",
  });
  expect(missing.status).toBe("FAIL");
  expect(missing.alerts[0]?.code).toBe("BACKUP_MISSING");

  runBackup({
    backupDir: ctx.backupDir,
    keyFile: ctx.keyFile,
    workspaceDir: ctx.workspaceDir,
    profilesDir: ctx.profilesDir,
    quiesced: true,
    dbUrlEnv: "XB_TEST_SYNTH_DB_URL",
    pgDumpBin: ctx.stubs.pgDumpPath,
    pgRestoreBin: ctx.stubs.pgRestorePath,
    backupId: "xb-20261226T120000Z-aaaa9999",
    nowIso: "2026-12-26T12:00:00.000Z",
  });
  runTransfer({
    sourceSlotDir: join(ctx.backupDir, "xb-20261226T120000Z-aaaa9999"),
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    pgRestoreBin: ctx.stubs.pgRestorePath,
  });

  const ok = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    warnAgeHours: 24,
    maxAgeHours: 36,
    nowIso: "2026-12-26T18:00:00.000Z",
  });
  expect(ok.status).toBe("PASS");
  expect(ok.alerts).toEqual([]);

  const warn = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    warnAgeHours: 24,
    maxAgeHours: 36,
    nowIso: "2026-12-27T18:00:00.000Z",
  });
  expect(warn.status).toBe("WARN");
  expect(warn.alerts[0]?.code).toBe("BACKUP_STALE");

  const expired = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    warnAgeHours: 24,
    maxAgeHours: 36,
    nowIso: "2026-12-28T12:00:00.000Z",
  });
  expect(expired.status).toBe("FAIL");
  expect(expired.alerts[0]?.code).toBe("BACKUP_EXPIRED");

  const future = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    warnAgeHours: 24,
    maxAgeHours: 36,
    nowIso: "2026-12-26T09:00:00.000Z",
  });
  expect(future.status).toBe("FAIL");
  expect(future.alerts[0]?.code).toBe("CLOCK_SKEW_FUTURE_BACKUP");

  mkdirSync(join(ctx.offsiteDir, "xb-incomplete.partial"), { recursive: true });
  const partial = runCheckFreshness({
    offsiteDir: ctx.offsiteDir,
    keyFile: ctx.keyFile,
    warnAgeHours: 24,
    maxAgeHours: 36,
    nowIso: "2026-12-26T14:00:00.000Z",
  });
  expect(partial.status).toBe("WARN");
  expect(partial.alerts.some((a) => a.code === "PARTIAL_TRANSFER_PRESENT")).toBe(
    true,
  );
}, SUBPROCESS_TEST_TIMEOUT_MS);

test("receipts and CLI failure output redact credentials, emails, tokens, and IPv4 addresses", () => {
  const dirty = redactValue({
    password: "SuperFakePassword123",
    keyId: "0123456789abcdef",
    nested: {
      dsn: "postgres://alice:SecretPw99@198.51.100.42:5432/xiongbao",
      note: "KEY_ENCRYPTION_KEY=FAKEKEYVALUE9999 AKID1234567890ABCDEFGH JDC_1234567890ABCDEFGH sk-abcdefghijklmnopqrstuvwxyz1234 alice@example.test 203.0.113.7",
    },
  });
  const text = JSON.stringify(dirty);
  for (const leaked of [
    "SuperFakePassword123",
    "SecretPw99",
    "198.51.100.42",
    "FAKEKEYVALUE9999",
    "AKID1234567890ABCDEFGH",
    "JDC_1234567890ABCDEFGH",
    "sk-abcdefghijklmnopqrstuvwxyz1234",
    "alice@example.test",
    "203.0.113.7",
  ]) {
    expect(text).not.toContain(leaked);
  }
  expect(text).toContain("0123456789abcdef");

  const root = makeScratch();
  const ctx = setupSyntheticSite(root);
  const state = readStubState(ctx.stubs.stateFile);
  state.failDumpStderr =
    "FATAL: postgres://admin:LeakPw55@198.51.100.99:5432/db failed for bob@example.test token=sk-secretsecretsecretsecret1234\n";
  writeFileSync(ctx.stubs.stateFile, JSON.stringify(state, null, 2));

  const res = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "offsite-backup.ts"),
      "backup",
      "--backup-dir",
      ctx.backupDir,
      "--key-file",
      ctx.keyFile,
      "--workspace-dir",
      ctx.workspaceDir,
      "--profiles-dir",
      ctx.profilesDir,
      "--quiesced",
      "--db-url-env",
      "XB_TEST_SYNTH_DB_URL",
      "--pg-dump-bin",
      ctx.stubs.pgDumpPath,
      "--pg-restore-bin",
      ctx.stubs.pgRestorePath,
    ],
    { encoding: "utf8", env: process.env },
  );
  expect(res.status).toBe(1);
  const combined = res.stdout + res.stderr;
  for (const secret of [
    "LeakPw55",
    "198.51.100.99",
    "bob@example.test",
    "sk-secretsecretsecretsecret1234",
  ]) {
    expect(combined).not.toContain(secret);
  }
  const parsed = JSON.parse(res.stdout) as { status: string; unverified: string[] };
  expect(parsed.status).toBe("FAIL");
  expect(parsed.unverified.length).toBeGreaterThan(0);
}, SUBPROCESS_TEST_TIMEOUT_MS);

test("rejects malicious tar traversal and mismatched cross-component database/files inside encrypted archive", () => {
  const root = makeScratch();
  const ctx = setupSyntheticSite(root);
  const keys = deriveKeys(
    parseAndValidateKeyMaterial(readFileSync(ctx.keyFile, "utf8")),
  );

  // Build a malicious files.tar.gz containing ../escape.txt and pack into a validly signed slot.
  const evilDir = join(root, "evil-src");
  mkdirSync(join(evilDir, "workspace"), { recursive: true });
  writeFileSync(join(evilDir, "workspace", "ok.txt"), "ok");
  const evilTar = join(root, "files.tar.gz");
  const tarList = spawnSync("tar", [
    "-C",
    evilDir,
    "-czf",
    evilTar,
    "--transform",
    "s,^workspace/ok.txt$,../escape.txt,",
    "workspace",
  ]);
  expect(tarList.status).toBe(0);

  const payloadDir = join(root, "evil-payload");
  mkdirSync(payloadDir, { recursive: true });
  const dumpBytes = Buffer.from("PGDMP_SYNTHETIC_V1\nDB=evil\n");
  writeFileSync(join(payloadDir, "database.dump"), dumpBytes);
  const evilTarBytes = readFileSync(evilTar);
  writeFileSync(join(payloadDir, "files.tar.gz"), evilTarBytes);
  const emptyTree = sha256(JSON.stringify({ scope: "workspace", entries: [] }));
  const emptyProf = sha256(JSON.stringify({ scope: "profiles", entries: [] }));
  const token = sha256(
    JSON.stringify({
      backupId: "xb-20261226T120000Z-deadbeef",
      dumpSha: sha256(dumpBytes),
      filesSha: sha256(evilTarBytes),
      wsTree: emptyTree,
      profTree: emptyProf,
      schemaLedgerSha256: null,
    }),
  );
  writeFileSync(
    join(payloadDir, "payload-manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      backupId: "xb-20261226T120000Z-deadbeef",
      keyId: keys.keyId,
      createdAt: "2026-12-26T12:00:00.000Z",
      quiesced: true,
      crossComponentToken: token,
      database: {
        filename: "database.dump",
        sizeBytes: dumpBytes.length,
        sha256: sha256(dumpBytes),
      },
      filesArchive: {
        filename: "files.tar.gz",
        sizeBytes: evilTarBytes.length,
        sha256: sha256(evilTarBytes),
      },
      workspace: { fileCount: 0, totalBytes: 0, treeSha256: emptyTree, entries: [] },
      profiles: { fileCount: 0, totalBytes: 0, treeSha256: emptyProf, entries: [] },
      refs: [],
    }),
  );
  const innerTar = join(root, "inner.tar.gz");
  expect(
    spawnSync("tar", [
      "-C",
      payloadDir,
      "-czf",
      innerTar,
      "payload-manifest.json",
      "database.dump",
      "files.tar.gz",
    ]).status,
  ).toBe(0);

  const evilSlot = join(root, "evil-slot");
  mkdirSync(evilSlot, { recursive: true });
  const enc = encryptArchive({
    inputFile: innerTar,
    outputFile: join(evilSlot, "backup.xbbak"),
    keys,
    backupId: "xb-20261226T120000Z-deadbeef",
  });
  const outer = {
    schemaVersion: 1,
    backupId: "xb-20261226T120000Z-deadbeef",
    sourceSite: "jdcloud-primary-sim",
    destinationSite: "tencentcloud-offsite-sim",
    transportMode: "offline-local",
    createdAt: "2026-12-26T12:00:00.000Z",
    keyId: keys.keyId,
    quiesced: true,
    dbFormat: "pg_dump-custom",
    archive: {
      filename: "backup.xbbak",
      format: "xbbak-aes256gcm-v1",
      sizeBytes: enc.sizeBytes,
      sha256: enc.sha256,
    },
    components: {
      database: {
        filename: "database.dump",
        sizeBytes: dumpBytes.length,
        sha256: sha256(dumpBytes),
      },
      workspace: { fileCount: 0, totalBytes: 0, treeSha256: emptyTree },
      profiles: { fileCount: 0, totalBytes: 0, treeSha256: emptyProf },
      filesArchive: {
        filename: "files.tar.gz",
        sizeBytes: evilTarBytes.length,
        sha256: sha256(evilTarBytes),
      },
      consistency: {
        preSnapshotTreeSha256: sha256(`${emptyTree}:${emptyProf}`),
        postSnapshotTreeSha256: sha256(`${emptyTree}:${emptyProf}`),
        crossComponentToken: token,
        refsCount: 0,
      },
    },
    plaintextConfigPolicy: { version: "1", scannedFiles: 0, blockedCount: 0 },
  };
  const outerBytes = Buffer.from(JSON.stringify(outer, null, 2));
  writeFileSync(join(evilSlot, "manifest.json"), outerBytes);
  writeFileSync(join(evilSlot, "manifest.sig"), signManifestBytes(keys.macKey, outerBytes));
  expect(() =>
    runVerify({
      slotDir: evilSlot,
      keyFile: ctx.keyFile,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/Unsafe tar entry path rejected/i);

  // Build a second validly signed slot where inner payload substitutes another database.dump.
  const swappedPayload = join(root, "swap-payload");
  mkdirSync(swappedPayload, { recursive: true });
  const otherDump = Buffer.from("PGDMP_SYNTHETIC_V1\nDB=other_backup\n");
  const cleanFilesTar = join(root, "clean-files.tar.gz");
  mkdirSync(join(evilDir, "profiles"), { recursive: true });
  expect(
    spawnSync("tar", ["-C", evilDir, "-czf", cleanFilesTar, "workspace", "profiles"]).status,
  ).toBe(0);
  const cleanFilesBytes = readFileSync(cleanFilesTar);
  writeFileSync(join(swappedPayload, "database.dump"), otherDump);
  writeFileSync(join(swappedPayload, "files.tar.gz"), cleanFilesBytes);
  const badToken = sha256(
    JSON.stringify({
      backupId: "xb-20261226T120000Z-deadbeef",
      dumpSha: sha256(dumpBytes),
      filesSha: sha256(cleanFilesBytes),
      wsTree: emptyTree,
      profTree: emptyProf,
      schemaLedgerSha256: null,
    }),
  );
  writeFileSync(
    join(swappedPayload, "payload-manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      backupId: "xb-20261226T120000Z-deadbeef",
      keyId: keys.keyId,
      createdAt: "2026-12-26T12:00:00.000Z",
      quiesced: true,
      crossComponentToken: badToken,
      database: {
        filename: "database.dump",
        sizeBytes: otherDump.length,
        sha256: sha256(otherDump),
      },
      filesArchive: {
        filename: "files.tar.gz",
        sizeBytes: cleanFilesBytes.length,
        sha256: sha256(cleanFilesBytes),
      },
      workspace: { fileCount: 0, totalBytes: 0, treeSha256: emptyTree, entries: [] },
      profiles: { fileCount: 0, totalBytes: 0, treeSha256: emptyProf, entries: [] },
      refs: [],
    }),
  );
  const swapInner = join(root, "swap-inner.tar.gz");
  expect(
    spawnSync("tar", [
      "-C",
      swappedPayload,
      "-czf",
      swapInner,
      "payload-manifest.json",
      "database.dump",
      "files.tar.gz",
    ]).status,
  ).toBe(0);
  const swapSlot = join(root, "swap-slot");
  mkdirSync(swapSlot, { recursive: true });
  const swapEnc = encryptArchive({
    inputFile: swapInner,
    outputFile: join(swapSlot, "backup.xbbak"),
    keys,
    backupId: "xb-20261226T120000Z-deadbeef",
  });
  outer.archive.sizeBytes = swapEnc.sizeBytes;
  outer.archive.sha256 = swapEnc.sha256;
  outer.components.database.sizeBytes = otherDump.length;
  outer.components.database.sha256 = sha256(otherDump);
  outer.components.filesArchive.sizeBytes = cleanFilesBytes.length;
  outer.components.filesArchive.sha256 = sha256(cleanFilesBytes);
  outer.components.consistency.crossComponentToken = badToken;
  const swapOuterBytes = Buffer.from(JSON.stringify(outer, null, 2));
  writeFileSync(join(swapSlot, "manifest.json"), swapOuterBytes);
  writeFileSync(join(swapSlot, "manifest.sig"), signManifestBytes(keys.macKey, swapOuterBytes));
  expect(() =>
    runVerify({
      slotDir: swapSlot,
      keyFile: ctx.keyFile,
      pgRestoreBin: ctx.stubs.pgRestorePath,
    }),
  ).toThrow(/CROSS_COMPONENT_TOKEN_MISMATCH/i);
}, SUBPROCESS_TEST_TIMEOUT_MS);

