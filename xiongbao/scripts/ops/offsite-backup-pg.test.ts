import { afterAll, expect, test } from "bun:test";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runBackup,
  runDrill,
  runKeygen,
  runTransfer,
} from "./offsite-backup";

const REQUIRED_PG_BINARIES = [
  "initdb",
  "pg_ctl",
  "pg_dump",
  "pg_restore",
  "psql",
] as const;
const KNOWN_PG_MAJORS = ["18", "17", "16", "15"] as const;
const MIN_SUPPORTED_PG_MAJOR = 15;
const REAL_PG_TEST_TIMEOUT_MS = 30_000;

function hasAllPgBinaries(dir: string): boolean {
  return REQUIRED_PG_BINARIES.every((name) => {
    const full = join(dir, name);
    try {
      return existsSync(full) && statSync(full).isFile();
    } catch {
      return false;
    }
  });
}

function findPgBinDir(options?: {
  rootDir?: string;
  overrideDir?: string;
}): string | null {
  const overrideRaw =
    options?.overrideDir ?? process.env.OFFSITE_BACKUP_PG_BIN_DIR;
  if (overrideRaw !== undefined && overrideRaw.trim() !== "") {
    const trimmed = overrideRaw.trim();
    return hasAllPgBinaries(trimmed) ? trimmed : null;
  }

  const rootDir = options?.rootDir ?? "/usr/lib/postgresql";
  const majors = new Set<string>(KNOWN_PG_MAJORS);
  if (existsSync(rootDir)) {
    try {
      for (const entry of readdirSync(rootDir)) {
        if (/^\d+$/.test(entry) && Number(entry) >= MIN_SUPPORTED_PG_MAJOR) {
          majors.add(entry);
        }
      }
    } catch {
      // Ignore unreadable root directories and fall back to known majors.
    }
  }
  const sortedMajors = [...majors].sort((a, b) => Number(b) - Number(a));
  for (const major of sortedMajors) {
    const candidate = join(rootDir, major, "bin");
    if (hasAllPgBinaries(candidate)) {
      return candidate;
    }
  }
  return null;
}

const PG_BIN = findPgBinDir();
const REQUIRE_REAL_PG = process.env.OFFSITE_BACKUP_REQUIRE_REAL_PG === "1";

const cleanupDirs: string[] = [];
const runningClusters: Array<{ dataDir: string; pgCtl: string }> = [];

afterAll(() => {
  for (const cluster of runningClusters.splice(0)) {
    spawnSync(cluster.pgCtl, ["-D", cluster.dataDir, "-m", "immediate", "stop"], {
      stdio: "ignore",
    });
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function mustExec(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  const res = spawnSync(cmd, args, {
    env,
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout;
}

test("findPgBinDir supports PostgreSQL 18+, preserves older versions, skips incomplete dirs, and honors overrideDir", () => {
  const root = mkdtempSync(join(tmpdir(), "xb-pg-detect-"));
  cleanupDirs.push(root);

  const populate = (dir: string, bins: readonly string[]) => {
    mkdirSync(dir, { recursive: true });
    for (const bin of bins) {
      writeFileSync(join(dir, bin), "");
    }
  };

  // Only PG 16 present (older supported version preserved).
  populate(join(root, "16", "bin"), REQUIRED_PG_BINARIES);
  expect(findPgBinDir({ rootDir: root, overrideDir: "" })).toBe(
    join(root, "16", "bin"),
  );

  // Incomplete PG 18 dir is skipped in favor of complete PG 16.
  populate(join(root, "18", "bin"), ["psql", "pg_dump"]);
  expect(findPgBinDir({ rootDir: root, overrideDir: "" })).toBe(
    join(root, "16", "bin"),
  );

  // Complete PG 18 is preferred over PG 16.
  populate(join(root, "18", "bin"), REQUIRED_PG_BINARIES);
  expect(findPgBinDir({ rootDir: root, overrideDir: "" })).toBe(
    join(root, "18", "bin"),
  );

  // Complete future major (e.g. PG 19) is detected numerically descending.
  populate(join(root, "19", "bin"), REQUIRED_PG_BINARIES);
  expect(findPgBinDir({ rootDir: root, overrideDir: "" })).toBe(
    join(root, "19", "bin"),
  );

  // Unsupported older major (PG 14) is ignored when newer supported dirs are absent.
  const oldRoot = mkdtempSync(join(tmpdir(), "xb-pg-detect-old-"));
  cleanupDirs.push(oldRoot);
  populate(join(oldRoot, "14", "bin"), REQUIRED_PG_BINARIES);
  expect(findPgBinDir({ rootDir: oldRoot, overrideDir: "" })).toBeNull();

  // Explicit overrideDir takes precedence, and incomplete overrideDir returns null instead of falling back.
  const customDir = join(root, "custom-pg", "bin");
  populate(customDir, REQUIRED_PG_BINARIES);
  expect(findPgBinDir({ rootDir: root, overrideDir: customDir })).toBe(
    customDir,
  );
  const incompleteCustom = join(root, "incomplete-pg", "bin");
  populate(incompleteCustom, ["psql"]);
  expect(
    findPgBinDir({ rootDir: root, overrideDir: incompleteCustom }),
  ).toBeNull();
});

test.skipIf(!PG_BIN && !REQUIRE_REAL_PG)(
  "real PostgreSQL pg_dump -Fc, encrypted archive, corruption refusal, and isolated empty-DB restore drill",
  () => {
    if (!PG_BIN) {
      throw new Error(
        "OFFSITE_BACKUP_REQUIRE_REAL_PG=1 but PostgreSQL server binaries (initdb/pg_ctl/pg_dump/pg_restore/psql) were not found under /usr/lib/postgresql/<18|17|16|15>/bin or OFFSITE_BACKUP_PG_BIN_DIR",
      );
    }
    const initdb = join(PG_BIN, "initdb");
    const pgCtl = join(PG_BIN, "pg_ctl");
    const pgDump = join(PG_BIN, "pg_dump");
    const pgRestore = join(PG_BIN, "pg_restore");
    const psql = join(PG_BIN, "psql");

    const root = mkdtempSync(join(tmpdir(), "xb-real-pg-drill-"));
    cleanupDirs.push(root);
    const dataDir = join(root, "pgdata");
    const sockDir = join(root, "sock");
    const pgLog = join(root, "pg.log");
    mkdirSync(sockDir, { mode: 0o700 });

    const pgEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LC_ALL: "C",
    };
    mustExec(
      initdb,
      [
        "-D",
        dataDir,
        "-U",
        "xiongbao",
        "--auth=trust",
        "--encoding=UTF8",
        "--locale=C",
        "--no-sync",
      ],
      pgEnv,
    );
    mustExec(
      pgCtl,
      [
        "-D",
        dataDir,
        "-l",
        pgLog,
        "-o",
        `-k ${sockDir} -h '' -c unix_socket_permissions=0700`,
        "-w",
        "start",
      ],
      pgEnv,
    );
    runningClusters.push({ dataDir, pgCtl });

    const sockEnv: NodeJS.ProcessEnv = {
      ...pgEnv,
      PGHOST: sockDir,
      PGUSER: "xiongbao",
    };
    mustExec(
      psql,
      ["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "CREATE ROLE xiongbao_app LOGIN NOSUPERUSER NOBYPASSRLS;"],
      sockEnv,
    );
    mustExec(
      psql,
      ["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "CREATE DATABASE synthetic_primary;"],
      sockEnv,
    );

    const seedSql = `
CREATE SCHEMA drizzle;
CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL);
INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES
  ('1111111111111111111111111111111111111111111111111111111111111111', 100),
  ('2222222222222222222222222222222222222222222222222222222222222222', 200);
CREATE TABLE public.users (id text PRIMARY KEY, email text NOT NULL);
INSERT INTO public.users (id, email) VALUES
  ('u-1', 'active@example.test'),
  ('u-2', 'old-stopped@example.test');
CREATE TABLE public.revoked_access (email text PRIMARY KEY, revoked_at timestamptz NOT NULL, revoked_by text NOT NULL, directory_id text);
CREATE TABLE public.sessions (id text PRIMARY KEY, user_id text NOT NULL);
INSERT INTO public.sessions (id, user_id) VALUES ('s-1', 'u-1'), ('s-2', 'u-2');
CREATE TABLE public.signup_invitations (id text PRIMARY KEY, email text NOT NULL, accepted_at timestamptz, revoked_at timestamptz);
INSERT INTO public.signup_invitations (id, email, accepted_at, revoked_at) VALUES
  ('inv-open', 'new@example.test', NULL, NULL),
  ('inv-used', 'active@example.test', now(), NULL);
CREATE TABLE public.synthetic_notes (id text PRIMARY KEY, body text NOT NULL);
INSERT INTO public.synthetic_notes (id, body) VALUES ('n-1', 'SYNTH_REAL_PG_ROW_42');
GRANT USAGE ON SCHEMA public TO xiongbao_app;
GRANT SELECT ON public.synthetic_notes TO xiongbao_app;
`;
    mustExec(psql, ["-d", "synthetic_primary", "-X", "-q", "-v", "ON_ERROR_STOP=1"], sockEnv, seedSql);

    const rightsSql =
      "SELECT 'table', c.oid::regclass::text, a.grantee::regrole::text, a.privilege_type FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = ANY (ARRAY(SELECT oid FROM pg_namespace WHERE nspname IN ('public', 'drizzle'))) ORDER BY 1, 2, 3, 4;";
    const preRightsHash = sha256(
      mustExec(psql, ["-d", "synthetic_primary", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", rightsSql], sockEnv),
    );
    const preLedgerRaw = mustExec(
      psql,
      [
        "-d",
        "synthetic_primary",
        "-X",
        "-q",
        "-A",
        "-t",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "SELECT coalesce(string_agg(hash, ',' ORDER BY created_at), '') FROM drizzle.__drizzle_migrations;",
      ],
      sockEnv,
    ).trim();
    const preLedgerHash = sha256(preLedgerRaw);

    const keyFile = join(root, "custody", "realpg.key");
    const wsDir = join(root, "live", "workspace");
    const profDir = join(root, "live", "profiles");
    const backupDir = join(root, "backups");
    const offsiteDir = join(root, "offsite");
    const restoreRoot = join(root, "restore");
    mkdirSync(join(wsDir, "bots", "alpha"), { recursive: true });
    mkdirSync(join(profDir, "session-1"), { recursive: true });
    const wsBody = "SYNTH_REALPG_WORKSPACE_FILE\n";
    const profBody = "{\"synthetic\":true}\n";
    writeFileSync(join(wsDir, "bots", "alpha", "artifact.txt"), wsBody, { mode: 0o600 });
    chmodSync(join(wsDir, "bots", "alpha", "artifact.txt"), 0o600);
    writeFileSync(join(profDir, "session-1", "prefs.json"), profBody, { mode: 0o600 });
    chmodSync(join(profDir, "session-1", "prefs.json"), 0o600);
    const refsPath = join(root, "refs.json");
    writeFileSync(
      refsPath,
      JSON.stringify([
        { scope: "workspace", relPath: "bots/alpha/artifact.txt", sha256: sha256(wsBody) },
        { scope: "profiles", relPath: "session-1/prefs.json", sha256: sha256(profBody) },
      ]),
    );

    runKeygen({
      outPath: keyFile,
      disallowedDirs: [backupDir, offsiteDir, wsDir, profDir, restoreRoot],
    });

    const backupId = "xb-20261226T120000Z-realpg01";
    const backupReceipt = runBackup({
      backupDir,
      keyFile,
      workspaceDir: wsDir,
      profilesDir: profDir,
      quiesced: true,
      dbSocketDir: sockDir,
      dbUser: "xiongbao",
      dbName: "synthetic_primary",
      pgDumpBin: pgDump,
      pgRestoreBin: pgRestore,
      psqlBin: psql,
      refsManifestPath: refsPath,
      backupId,
      nowIso: "2026-12-26T12:00:00.000Z",
    });
    expect(backupReceipt.status).toBe("PASS");

    const sourceSlot = join(backupDir, backupId);
    const encRaw = readFileSync(join(sourceSlot, "backup.xbbak"));
    expect(encRaw.toString("latin1")).not.toContain("SYNTH_REAL_PG_ROW_42");
    expect(encRaw.toString("latin1")).not.toContain("old-stopped@example.test");
    expect(encRaw.toString("latin1")).not.toContain("PGDMP");

    const transferReceipt = runTransfer({
      sourceSlotDir: sourceSlot,
      offsiteDir,
      keyFile,
      pgRestoreBin: pgRestore,
    });
    expect(transferReceipt.status).toBe("PASS");
    const offsiteSlot = join(offsiteDir, backupId);

    // Truncated archive must be rejected before creating any database.
    const corruptSlot = join(root, "corrupt-slot");
    mkdirSync(corruptSlot, { recursive: true });
    writeFileSync(join(corruptSlot, "manifest.json"), readFileSync(join(offsiteSlot, "manifest.json")));
    writeFileSync(join(corruptSlot, "manifest.sig"), readFileSync(join(offsiteSlot, "manifest.sig")));
    writeFileSync(join(corruptSlot, "backup.xbbak"), encRaw.subarray(0, Math.floor(encRaw.length / 2)));
    expect(() =>
      runDrill({
        slotDir: corruptSlot,
        keyFile,
        restoreRoot: join(root, "restore-corrupt"),
        targetDb: "xb_offsite_drill_bad_01",
        dbSocketDir: sockDir,
        dbUser: "xiongbao",
        pgRestoreBin: pgRestore,
        psqlBin: psql,
      }),
    ).toThrow();
    const badDbExists = mustExec(
      psql,
      ["-d", "postgres", "-X", "-q", "-A", "-t", "-c", "SELECT count(*) FROM pg_database WHERE datname = 'xb_offsite_drill_bad_01';"],
      sockEnv,
    ).trim();
    expect(badDbExists).toBe("0");

    // Separate revoked.tsv simulating §6 step 2 (user u-2 changed email after backup).
    const revokedFile = join(root, "revoked.tsv");
    writeFileSync(
      revokedFile,
      "stopped@example.test\t2026-12-26T11:55:00Z\tadmin\tdir-99\tu-2\n",
    );

    const targetDb = "xb_offsite_drill_realpg_01";
    const drillReceipt = runDrill({
      slotDir: offsiteSlot,
      keyFile,
      restoreRoot,
      targetDb,
      dbSocketDir: sockDir,
      dbUser: "xiongbao",
      pgRestoreBin: pgRestore,
      psqlBin: psql,
      revokedFile,
      keepRestoredDb: true,
      keepRestoredFiles: true,
      nowIso: "2026-12-26T13:00:00.000Z",
    });
    expect(drillReceipt.status).toBe("PASS");
    expect(drillReceipt.metrics.ledgerSha256).toBe(preLedgerHash);
    expect(drillReceipt.metrics.rightsSha256).toBe(preRightsHash);
    expect(drillReceipt.metrics.sessionsCleared).toBe(2);
    expect(drillReceipt.metrics.invitationsRevoked).toBe(1);
    expect(drillReceipt.metrics.revokedApplied).toBe(2);

    const verifyOut = mustExec(
      psql,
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
        `SELECT (SELECT body FROM synthetic_notes WHERE id='n-1') || '|' ||
                (SELECT count(*) FROM sessions) || '|' ||
                (SELECT string_agg(email || ':' || coalesce(directory_id, ''), ',' ORDER BY email) FROM revoked_access) || '|' ||
                (SELECT count(*) FROM signup_invitations WHERE id='inv-open' AND revoked_at IS NOT NULL) || '|' ||
                (SELECT count(*) FROM signup_invitations WHERE id='inv-used' AND revoked_at IS NULL) || '|' ||
                (SELECT rolsuper::text || '/' || rolbypassrls::text FROM pg_roles WHERE rolname='xiongbao_app');`,
      ],
      sockEnv,
    ).trim();
    expect(verifyOut).toBe(
      "SYNTH_REAL_PG_ROW_42|0|old-stopped@example.test:dir-99,stopped@example.test:dir-99|1|1|false/false",
    );

    const restoredArtifact = join(restoreRoot, "files", "workspace", "bots", "alpha", "artifact.txt");
    expect(readFileSync(restoredArtifact, "utf8")).toBe(wsBody);
    expect(statSync(restoredArtifact).mode & 0o777).toBe(0o600);

    // Refuses overwriting an already-existing isolated DB.
    expect(() =>
      runDrill({
        slotDir: offsiteSlot,
        keyFile,
        restoreRoot: join(root, "restore-second"),
        targetDb,
        dbSocketDir: sockDir,
        dbUser: "xiongbao",
        pgRestoreBin: pgRestore,
        psqlBin: psql,
      }),
    ).toThrow(/TARGET_DB_ALREADY_EXISTS/);

    mustExec(psql, ["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE "${targetDb}";`], sockEnv);
  },
  REAL_PG_TEST_TIMEOUT_MS,
);
