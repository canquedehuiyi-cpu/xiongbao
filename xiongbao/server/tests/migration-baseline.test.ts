import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { applyRelease, MIGRATIONS_FOLDER } from "../scripts/migrate";
import {
  rollbackAfterBaseline,
  rollbackScript,
} from "../scripts/rollback-after-baseline";
import {
  applyMigrations,
  MIGRATIONS_JOURNAL,
} from "../src/db/apply-migrations";
import {
  BASELINE_TAG,
  BaselineMismatchError,
  PRE_BASELINE_LEDGER,
  readBaselineStructure,
} from "../src/db/baseline-adoption";
import { readMigrationFolder } from "../src/db/migration-reach";
import {
  diffStructure,
  flattenBooleanNesting,
  formatStructureDifferences,
  readStructure,
} from "../src/db/schema-structure";
import { UpgradeRefusedError } from "../src/db/upgrade-gate";
import { baselineOnlyFolder } from "./support/baseline-folder";
import {
  dumpDifference,
  normalizeSchemaDump,
  pgDumpSchema,
} from "./support/schema-dump";
import { splitSqlStatements } from "./support/sql-statements";
import {
  dropHistoryOwner,
  ensureHistoryOwner,
  LAST_V0215_MIGRATION,
  migrateThroughHistory,
  removeExtractedHistory,
  v0216MigrationsFolder,
} from "./support/v0216-history";

/**
 * v0.2.17 replaced the migration history (222 migrations, 0000–0241) with one baseline,
 * `drizzle/0000_baseline.sql`. These are the four things that make that safe:
 *
 *  - a new database built by the baseline is the database v0.2.16's history builds: the same structure
 *    item by item (`src/db/schema-structure`), the same schema-only dump once normalised
 *    (`tests/support/schema-dump`), and the same rows the history wrote into it;
 *  - production's own schema-only dump, taken on the v0.2.16 JD Cloud server
 *    (`tests/fixtures/production-schema-v0.2.16.sql`, structure only), is the baseline's;
 *  - a database whose structure is NOT the baseline's is refused at start, with every difference printed;
 *  - a database v0.2.16 left behind has its ledger rewritten to the baseline once, and only once.
 *
 * Databases are created through the owner (`TEST_DATABASE_ADMIN_URL`, a superuser); without it the
 * database half is skipped. The history comes from a fixture (`tests/support/v0216-history`).
 *
 * THE BASELINE, NOT THE FOLDER. What stands for "the baseline's structure" (the committed expected
 * structure, production's dump, v0.2.16's history) is compared with a database built by the baseline
 * alone (`tests/support/baseline-folder`), because the start-up check adopts a database before any later
 * migration runs. Migrations after the baseline are tested for what they must do instead: run right after
 * the adoption, and come undone back to the baseline's structure (`scripts/rollback-after-baseline`).
 */
const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "production-schema-v0.2.16.sql",
);
/** What the dump measured on the server it was taken on (2026-11-27). */
const FIXTURE_SHA256 =
  "57f3091c9f83ec245b98e10cd95c4239a297f3b943ee49d2b250fb4d7ca9931f";
const FIXTURE_BYTES = 838_688;
const FIXTURE_TABLES = 211;
/** The baseline as released in v0.2.17 (see the test that pins it). */
const BASELINE_SHA256 =
  "f28afdd65f58d5ead75a82654778c83eca544fc494de3ed764e9fc1b9c24f8f2";
/** Rows in v0.2.16's ledger: migrations 0000–0241, with the numbers the history skipped. */
const V0216_LEDGER_ROWS = 222;

const owner = process.env.TEST_DATABASE_ADMIN_URL?.trim();
const created: string[] = [];

function databaseUrl(name: string, role?: { role: string; password: string }) {
  const url = new URL(owner as string);
  url.pathname = `/${name}`;
  if (role) {
    url.username = role.role;
    url.password = role.password;
  }
  return url.href;
}

async function onAdmin<T>(work: (admin: postgres.Sql) => Promise<T>) {
  const admin = postgres(databaseUrl("postgres"), {
    max: 1,
    onnotice: () => {},
  });
  try {
    return await work(admin);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** A new empty database and a one-connection superuser client on it. */
async function newDatabase(label: string) {
  const name = `xiongbao_baseline_${label}_${randomUUID().slice(0, 8)}`;
  await onAdmin((admin) => admin.unsafe(`CREATE DATABASE "${name}"`));
  created.push(name);
  return {
    name,
    client: postgres(databaseUrl(name), { max: 1, onnotice: () => {} }),
  };
}

/** Close the client and drop its database now, rather than at the end: each one is a full schema. */
async function finish(database: { name: string; client: postgres.Sql }) {
  await database.client.end({ timeout: 5 });
  await onAdmin((admin) =>
    admin.unsafe(`DROP DATABASE IF EXISTS "${database.name}" WITH (FORCE)`),
  );
  created.splice(created.indexOf(database.name), 1);
}

/** A database v0.2.16 left behind: migrated through the whole history by its owner. */
async function v0216Database(label: string) {
  const database = await newDatabase(label);
  await onAdmin((admin) => ensureHistoryOwner(admin));
  await migrateThroughHistory(database.client);
  return database;
}

async function ledger(client: postgres.Sql) {
  return client<{ id: number; hash: string; created_at: string | null }[]>`
    select id, hash, created_at::text as created_at
      from drizzle.__drizzle_migrations order by id`;
}

async function archiveExists(client: postgres.Sql) {
  const [row] = await client<{ present: string | null }[]>`
    select to_regclass(${`drizzle.${PRE_BASELINE_LEDGER}`})::text as present`;
  return row?.present !== null && row?.present !== undefined;
}

/** Every row of every table in `public` that has any, as sorted JSON per table. */
async function rows(client: postgres.Sql) {
  const tables = await client<{ name: string }[]>`
    select quote_ident(relname) as name from pg_catalog.pg_class
     where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`;
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const [row] = await client.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', 'platform', true)`;
      return tx.unsafe<{ rows: string | null }[]>(
        `select json_agg(t order by t::text)::text as rows from public.${name} t`,
      );
    });
    if (row?.rows) out[name] = row.rows;
  }
  return out;
}

const baselineHash = async () => {
  const [baseline] = await readMigrationFolder(MIGRATIONS_FOLDER);
  if (!baseline) throw new Error("no baseline");
  return baseline;
};

/** The ledger a database holds once the whole folder has run: one row per migration, in order. */
async function folderLedger(folder = MIGRATIONS_FOLDER) {
  return (await readMigrationFolder(folder)).map(({ hash, when }) => [
    hash,
    String(when),
  ]);
}

/** The columns `0001_memory_corrections` adds, as the database has them. */
async function memoryCorrectionColumns(client: postgres.Sql) {
  return (
    await client<{ name: string }[]>`
      select column_name as name from information_schema.columns
       where table_schema = 'public' and table_name = 'personal_memories'
         and column_name in ('from_correction', 'correction_count', 'replaces_id')
       order by column_name`
  ).map(({ name }) => name);
}

/** Every migration after the baseline undone, newest first, by the script an operator runs. */
async function undoAfterBaseline(client: postgres.Sql) {
  await client.unsafe(
    rollbackScript(await rollbackAfterBaseline(MIGRATIONS_FOLDER)),
  );
}

afterAll(async () => {
  await removeExtractedHistory();
  if (!owner) return;
  await onAdmin(async (admin) => {
    for (const name of created)
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await dropHistoryOwner(admin);
  });
}, 120_000);

describe("the baseline", () => {
  test("is the folder's first entry, and every migration after it is stamped after it", async () => {
    // A migration after the baseline stamped before it is never run on a database already on the
    // baseline (the migrator only runs stamps newer than the newest it holds); `migration-reach`
    // would refuse that database instead. Numbering and stamps: docs/development.md, "Migrations".
    const folder = await readMigrationFolder(MIGRATIONS_FOLDER);
    const [baseline, ...after] = folder;
    expect(baseline?.tag).toBe(BASELINE_TAG);
    for (const migration of after) {
      expect(migration.tag).not.toStartWith("0000_");
      expect(migration.when).toBeGreaterThan(baseline?.when ?? Infinity);
    }
  });

  test("every migration after it says how to undo it", async () => {
    // Throws, naming the migration, when one has no 回滚： block in its header comment.
    const undo = await rollbackAfterBaseline(MIGRATIONS_FOLDER);
    const folder = await readMigrationFolder(MIGRATIONS_FOLDER);
    expect(undo.map(({ tag }) => tag)).toEqual(
      folder
        .slice(1)
        .map(({ tag }) => tag)
        .reverse(),
    );
    for (const { statements } of undo)
      expect(statements.length).toBeGreaterThan(0);
  });

  test("is never edited once released: every adopted or new database records exactly this hash", async () => {
    // A database adopted onto the baseline, or built by it, holds its hash in the ledger. Edit the file and
    // that hash no longer names it: the ledger reads as the history, the history check refuses the database
    // (it lacks v0.2.16's data-structure migrations) and the service does not start. A change of structure is a
    // new migration after the baseline, never an edit to it.
    const [baseline] = await readMigrationFolder(MIGRATIONS_FOLDER);
    expect(baseline?.hash).toBe(BASELINE_SHA256);
  });

  test("names no role the product had before v0.2.16", async () => {
    const text = await readFile(
      join(MIGRATIONS_FOLDER, `${BASELINE_TAG}.sql`),
      "utf8",
    );
    expect(text).not.toMatch(/FOR ROLE\s/);
    expect(text).not.toMatch(/OWNER TO\s/);
    expect(text).toContain("CREATE ROLE xiongbao_app");
    expect(text).toContain("CREATE ROLE xiongbao_role_writer");
  });
});

describe.skipIf(!owner)("against v0.2.16's history", () => {
  test("fresh database from baseline equals database migrated from v0.2.16 history", async () => {
    const fresh = await newDatabase("fresh");
    const history = await v0216Database("history");
    const onlyBaseline = await baselineOnlyFolder();
    try {
      await applyRelease(fresh.client, onlyBaseline);

      const built = await fresh.client.begin((tx) => readStructure(tx));
      const migrated = await history.client.begin((tx) => readStructure(tx));
      expect(built).toEqual(migrated);
      // What the start-up check compares a database v0.2.16 left behind with is what the baseline builds.
      expect(built).toEqual(await readBaselineStructure(MIGRATIONS_FOLDER));

      const dumped = normalizeSchemaDump(pgDumpSchema(databaseUrl(fresh.name)));
      expect(
        dumpDifference(
          normalizeSchemaDump(pgDumpSchema(databaseUrl(history.name))),
          dumped,
        ),
      ).toEqual({ missing: [], unexpected: [] });

      // The rows the history wrote into an empty database (plans, provider templates), the baseline writes.
      expect(await rows(fresh.client)).toEqual(await rows(history.client));
      expect(Object.keys(await rows(fresh.client)).length).toBeGreaterThan(0);
    } finally {
      await rm(onlyBaseline, { recursive: true, force: true });
      await finish(fresh);
      await finish(history);
    }
  }, 600_000);

  test("a board card paused by the account cut stays unclaimable when 0018 is undone, and is paused again after the upgrade", async () => {
    const database = await newDatabase("paused_card");
    const { client } = database;
    const card = () =>
      client.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', 'platform', true)`;
        const [row] =
          await tx`select status, claimed_at > now() as parked from public.board_cards`;
        return row;
      });
    try {
      await applyRelease(client, MIGRATIONS_FOLDER);
      await client.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', 'platform', true)`;
        await tx`insert into public.users (id, email, name) values ('card-person', 'card@example.test', 'Card')`;
        await tx`insert into public.board_cards (owner_user_id, title, role, status, account_paused_at, created_by) values ('card-person', 'Paused', 'Editor', 'paused', now(), 'card-person')`;
      });
      await undoAfterBaseline(client);
      expect(await card()).toMatchObject({ status: "claimed", parked: true });
      await applyRelease(client, MIGRATIONS_FOLDER);
      expect(await card()).toMatchObject({ status: "paused", parked: null });
    } finally {
      await finish(database);
    }
  });

  /** The events that carry the address the person had at that moment. */
  const SAYS_THE_ADDRESS = [
    "session.signed_in",
    "person.provisioned",
    "person.deprovisioned",
    "person.reprovisioned",
    "person.access_revoked",
    "person.access_restored",
    "person.role_changed",
    "person.admin_by_configuration",
  ];

  test("0020 finds the addresses people had before it in the audit trail, and guesses none", async () => {
    const database = await newDatabase("former_addresses");
    const { client } = database;
    const kept = () =>
      client`select email, user_id, had_at::text from public.former_addresses order by email, user_id`;
    try {
      await applyRelease(client, MIGRATIONS_FOLDER);
      await undoAfterBaseline(client);
      await client.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', 'platform', true)`;
        await tx`insert into public.users (id, email, name) values
          ('moved', 'New@Example.test', 'Moved'), ('stayed', 'stayed@example.test', 'Stayed'),
          ('often', 'often@example.test', 'Often'), ('lender', 'lent@example.test', 'Lender'),
          ('borrower', 'borrower@example.test', 'Borrower'), ('taker', 'given@example.test', 'Taker'),
          ('giver', 'giver@example.test', 'Giver')`;
        const trail = (
          user: string,
          event: string,
          email: string | null,
          at: string,
        ) =>
          tx`insert into public.audit_events (tenant_id, event_type, target_type, target_id, payload, created_at)
            values (${user}, ${event}, 'person', ${user}, ${JSON.stringify(email === null ? {} : { email })}::text::jsonb, ${at})`;
        await trail(
          "moved",
          "person.provisioned",
          "Old@Example.test",
          "2026-01-01Z",
        );
        await trail(
          "moved",
          "session.signed_in",
          "old@example.test ",
          "2026-02-01Z",
        );
        await trail(
          "moved",
          "session.signed_in",
          "new@example.test",
          "2026-03-01Z",
        );
        await trail("moved", "session.signed_in", null, "2026-03-02Z");
        // Refused is not in: an address somebody only tried is nobody's here.
        await trail(
          "moved",
          "session.refused",
          "tried@example.test",
          "2026-03-03Z",
        );
        await trail(
          "stayed",
          "session.signed_in",
          "STAYED@example.test",
          "2026-03-01Z",
        );
        await trail(
          "gone",
          "session.signed_in",
          "gone@example.test",
          "2026-03-01Z",
        );
        for (const event of SAYS_THE_ADDRESS)
          await trail("often", event, `${event}@example.test`, "2026-01-01Z");
        // One lent and given back, one given away for good: who had it first has to be known of both.
        for (const [user, email, at] of [
          ["lender", "lent@example.test", "2026-01-01Z"],
          ["borrower", "lent@example.test", "2026-02-01Z"],
          ["borrower", "borrower@example.test", "2026-03-01Z"],
          ["lender", "Lent@example.test", "2026-04-01Z"],
          ["giver", "given@example.test", "2026-01-01Z"],
          ["taker", "given@example.test", "2026-02-01Z"],
        ] as const)
          await trail(user, "session.signed_in", email, at);
      });
      await applyRelease(client, MIGRATIONS_FOLDER);
      const found = await kept();
      const of = (user: string) =>
        found.filter(({ user_id }) => user_id === user);
      expect(
        of("moved").map(({ email, had_at }) => [
          email,
          new Date(had_at).toISOString(),
        ]),
      ).toEqual([["old@example.test", "2026-01-01T00:00:00.000Z"]]);
      expect(of("often").map(({ email }) => email)).toEqual(
        SAYS_THE_ADDRESS.map((event) => `${event}@example.test`).sort(),
      );
      const first = async (email: string) => {
        const holders =
          await client`select user_id from public.former_addresses where email = ${email} order by had_at`;
        return holders.map(({ user_id }) => user_id);
      };
      expect(await first("lent@example.test")).toEqual(["lender", "borrower"]);
      expect(await first("given@example.test")).toEqual(["giver", "taker"]);
      expect(found).toHaveLength(1 + SAYS_THE_ADDRESS.length + 4);
    } finally {
      await finish(database);
    }
  });

  test("undoing the migrations after the baseline takes their ledger rows too, so a restart runs them again", async () => {
    // Somebody runs the undo and starts v0.2.17 again instead of going back to v0.2.16: with the rows
    // left, the migrator would take the undone migrations as applied and serve without their columns.
    const database = await newDatabase("undo");
    try {
      await applyRelease(database.client, MIGRATIONS_FOLDER);
      const full = await folderLedger();
      await undoAfterBaseline(database.client);
      expect(await memoryCorrectionColumns(database.client)).toEqual([]);
      expect(
        (await ledger(database.client)).map(({ hash, created_at }) => [
          hash,
          created_at,
        ]),
      ).toEqual(full.slice(0, 1));
      await applyRelease(database.client, MIGRATIONS_FOLDER);
      expect(await memoryCorrectionColumns(database.client)).toEqual([
        "correction_count",
        "from_correction",
        "replaces_id",
      ]);
      expect(
        (await ledger(database.client)).map(({ hash, created_at }) => [
          hash,
          created_at,
        ]),
      ).toEqual(full);
    } finally {
      await finish(database);
    }
  }, 300_000);

  test("a migration after the baseline does not change what the adoption compares", async () => {
    // A folder with one more migration after the baseline than this tree has: a database v0.2.16 left
    // behind is still adopted (the comparison is with the baseline's structure, not the folder's), and
    // the extra migration runs right after the adoption, in the same start.
    const folder = await readMigrationFolder(MIGRATIONS_FOLDER);
    const last = folder.at(-1);
    if (!last) throw new Error("no migrations");
    const extended = await baselineOnlyFolder(MIGRATIONS_FOLDER, [
      ...(await Promise.all(
        folder.slice(1).map(async ({ tag, when }) => ({
          tag,
          when,
          sql: await readFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8"),
        })),
      )),
      {
        tag: `${String(folder.length).padStart(4, "0")}_after_baseline_probe`,
        when: last.when + 1000,
        sql: "CREATE TABLE public.after_baseline_probe (id integer);",
      },
    ]);
    const history = await v0216Database("extended");
    try {
      await applyRelease(history.client, extended);
      expect(
        (await ledger(history.client)).map(({ hash, created_at }) => [
          hash,
          created_at,
        ]),
      ).toEqual(await folderLedger(extended));
      const [probe] = await history.client<{ present: string | null }[]>`
        select to_regclass('public.after_baseline_probe')::text as present`;
      expect(probe?.present).toBe("after_baseline_probe");
    } finally {
      await rm(extended, { recursive: true, force: true });
      await finish(history);
    }
  }, 600_000);
});

describe("reading the structure", () => {
  test("a boolean expression regrouped by a dump and restore reads the same, a changed one does not", () => {
    const stored =
      "type=c CHECK ((((char_length(title) >= 1) AND (char_length(title) <= 80)) AND (revision >= 0)))";
    const restored =
      "type=c CHECK (((char_length(title) >= 1) AND (char_length(title) <= 80) AND (revision >= 0)))";
    expect(flattenBooleanNesting(stored)).toBe(flattenBooleanNesting(restored));
    expect(flattenBooleanNesting("(((a) OR (b)) OR (c))")).toBe(
      "((a) OR (b) OR (c))",
    );
    // A grouping that changes the meaning, a different bound, and text inside quotes stay as they are.
    expect(flattenBooleanNesting("((a) OR ((b) AND (c)))")).toBe(
      "((a) OR ((b) AND (c)))",
    );
    expect(flattenBooleanNesting(stored)).not.toBe(
      flattenBooleanNesting(stored.replace("<= 80", "<= 81")),
    );
    expect(flattenBooleanNesting("CHECK ((a = '((x) AND (y)) AND z'))")).toBe(
      "CHECK ((a = '((x) AND (y)) AND z'))",
    );
  });

  test("differences are listed per object, missing, unexpected or changed", () => {
    const expected = [
      [
        "index",
        "public.a_idx",
        "CREATE INDEX a_idx ON public.a USING btree (x)",
      ],
      ["policy", "public.a.p", "command=r"],
    ] as const;
    const actual = [
      [
        "index",
        "public.b_idx",
        "CREATE INDEX b_idx ON public.a USING btree (y)",
      ],
      ["policy", "public.a.p", "command=*"],
    ] as const;
    const differences = diffStructure(expected, actual);
    expect(differences).toEqual([
      { kind: "index", name: "public.a_idx", expected: expected[0][2] },
      { kind: "index", name: "public.b_idx", actual: actual[0][2] },
      {
        kind: "policy",
        name: "public.a.p",
        expected: "command=r",
        actual: "command=*",
      },
    ]);
    const printed = formatStructureDifferences(differences);
    expect(printed).toContain("index public.a_idx\n  - CREATE INDEX a_idx");
    expect(printed).toContain("  + （这个库里没有）");
    expect(printed).toContain("  - （基线里没有）");
  });
});

describe("production's schema dump", () => {
  test("is the file taken on the server, and holds no data", async () => {
    const bytes = await readFile(FIXTURE);
    expect(bytes.length).toBe(FIXTURE_BYTES);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      FIXTURE_SHA256,
    );
    const text = bytes.toString("utf8");
    expect((text.match(/^CREATE TABLE /gm) ?? []).length).toBe(FIXTURE_TABLES);
    expect(text).not.toMatch(/^(INSERT INTO|COPY) /m);
    expect(text).not.toMatch(/pg_catalog\.setval/);
  });

  test.skipIf(!owner)(
    "production schema dump matches the baseline",
    async () => {
      const fresh = await newDatabase("production");
      const onlyBaseline = await baselineOnlyFolder();
      try {
        await applyRelease(fresh.client, onlyBaseline);
        const difference = dumpDifference(
          normalizeSchemaDump(await readFile(FIXTURE, "utf8")),
          normalizeSchemaDump(pgDumpSchema(databaseUrl(fresh.name))),
        );
        expect(difference).toEqual({ missing: [], unexpected: [] });
      } finally {
        await rm(onlyBaseline, { recursive: true, force: true });
        await finish(fresh);
      }
    },
    300_000,
  );

  test.skipIf(!owner)(
    "a database restored from production's dump, with v0.2.16's ledger, is taken onto the baseline",
    async () => {
      // What the start-up check concludes on production: its structure, rebuilt from its own dump (owners
      // left to the restoring role, psql's meta-commands and the client encoding dropped), under the
      // ledger v0.2.16 records. A restore also regroups some boolean expressions; the structure read
      // treats the two groupings as one (`flattenBooleanNesting`), which this proves on production's.
      const restored = await newDatabase("restored");
      const history = await v0216MigrationsFolder();
      try {
        const statements = splitSqlStatements(await readFile(FIXTURE, "utf8"))
          .filter((statement) => !statement.startsWith("\\"))
          // The production database's encoding (SQL_ASCII) is not this connection's to take.
          .filter((statement) => !statement.startsWith("SET client_encoding"))
          .filter(
            (statement) => !/^ALTER [A-Z ]+ .+ OWNER TO \S+$/s.test(statement),
          );
        await restored.client.unsafe(`${statements.join(";\n")};`);
        for (const migration of await readMigrationFolder(history))
          await restored.client`
            insert into drizzle.__drizzle_migrations (hash, created_at)
            values (${migration.hash}, ${migration.when})`;
        expect(await restored.client.begin((tx) => readStructure(tx))).toEqual(
          await readBaselineStructure(MIGRATIONS_FOLDER),
        );
        expect(await memoryCorrectionColumns(restored.client)).toEqual([]);
        await applyRelease(restored.client, MIGRATIONS_FOLDER);
        // Adopted, and every migration after the baseline run in the same start.
        expect(
          (await ledger(restored.client)).map(({ hash, created_at }) => [
            hash,
            created_at,
          ]),
        ).toEqual(await folderLedger());
        expect(await memoryCorrectionColumns(restored.client)).toEqual([
          "correction_count",
          "from_correction",
          "replaces_id",
        ]);
      } finally {
        await rm(history, { recursive: true, force: true });
        await finish(restored);
      }
    },
    300_000,
  );

  test("normalising keeps every structural statement and drops only per-environment noise", async () => {
    const text = await readFile(FIXTURE, "utf8");
    const normalized = normalizeSchemaDump(text);
    // Gone: version comments, the per-run restrict key, session settings, owners, the ledger's own table.
    for (const statement of normalized) {
      expect(statement).not.toMatch(
        /^(--|\\|SET |SELECT pg_catalog\.set_config)/,
      );
      expect(statement).not.toMatch(/OWNER TO/);
      expect(statement).not.toMatch(/FOR ROLE/);
      expect(statement).not.toMatch(/drizzle\.__drizzle_migrations/);
    }
    // Kept: the grants to the application roles, the policies, the functions, the triggers, the ledger
    // schema's grant.
    expect(normalized).toContain(
      "GRANT USAGE ON SCHEMA drizzle TO xiongbao_app",
    );
    const lines = (pattern: RegExp) => (text.match(pattern) ?? []).length;
    const statements = (prefix: string) =>
      normalized.filter((statement) => statement.startsWith(prefix)).length;
    expect(lines(/^CREATE POLICY /gm)).toBeGreaterThan(900);
    expect(statements("CREATE POLICY")).toBe(lines(/^CREATE POLICY /gm));
    expect(statements("CREATE FUNCTION")).toBe(lines(/^CREATE FUNCTION /gm));
    expect(statements("CREATE TRIGGER")).toBe(lines(/^CREATE TRIGGER /gm));
    expect(statements("GRANT ")).toBe(lines(/^GRANT /gm));
    // A real difference is not normalised away: one more index, one column's type.
    const changed = normalizeSchemaDump(
      text
        .replace(
          "CREATE TABLE public.users (",
          "CREATE INDEX users_extra ON public.users USING btree (id);\n\nCREATE TABLE public.users (",
        )
        .replace(/(CREATE TABLE public\.plans \(\n\s+id) text/, "$1 varchar"),
    );
    const difference = dumpDifference(normalized, changed);
    expect(difference.unexpected.length).toBe(2);
    expect(difference.missing.length).toBe(1);
  });
});

describe.skipIf(!owner)("starting on a database v0.2.16 left behind", () => {
  test("migration ledger is rewritten once", async () => {
    const database = await v0216Database("adopt");
    const { client } = database;
    try {
      const before = await ledger(client);
      expect(before.length).toBe(V0216_LEDGER_ROWS);
      // A row the service wrote, which the adoption must not touch.
      await client.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', 'platform', true)`;
        await tx`insert into public.users (id, email, name) values ('baseline-person', 'baseline@example.test', 'Baseline')`;
      });

      expect(await memoryCorrectionColumns(client)).toEqual([]);
      await applyRelease(client, MIGRATIONS_FOLDER);
      const baseline = await baselineHash();
      const after = await ledger(client);
      // The baseline's row in place of the history, then every migration after the baseline, run right
      // after the adoption: v0.2.16 had none of their columns.
      expect(after.map(({ hash, created_at }) => [hash, created_at])).toEqual(
        await folderLedger(),
      );
      expect(after[0]?.hash).toBe(baseline.hash);
      expect(await memoryCorrectionColumns(client)).toEqual([
        "correction_count",
        "from_correction",
        "replaces_id",
      ]);
      // Built from the whole folder or adopted and migrated, a database ends up the same.
      const built = await newDatabase("built");
      try {
        await applyRelease(built.client, MIGRATIONS_FOLDER);
        expect(await client.begin((tx) => readStructure(tx))).toEqual(
          await built.client.begin((tx) => readStructure(tx)),
        );
      } finally {
        await finish(built);
      }
      const kept = await client<
        { id: number; hash: string; created_at: string | null }[]
      >`
        select id, hash, created_at::text as created_at
          from ${client(MIGRATIONS_JOURNAL.migrationsSchema)}.${client(PRE_BASELINE_LEDGER)} order by id`;
      expect(kept).toEqual(before);

      // The second start: the ledger already holds the baseline, so nothing is rewritten or kept again.
      await applyRelease(client, MIGRATIONS_FOLDER);
      expect(await ledger(client)).toEqual(after);
      const [still] = await client<{ n: number }[]>`
        select count(*)::int as n from ${client(MIGRATIONS_JOURNAL.migrationsSchema)}.${client(PRE_BASELINE_LEDGER)}`;
      expect(still?.n).toBe(V0216_LEDGER_ROWS);

      const [person] = await client.begin(async (tx) => {
        await tx`select set_config('app.tenant_id', 'platform', true)`;
        return tx<
          { email: string }[]
        >`select email from public.users where id = 'baseline-person'`;
      });
      expect(person?.email).toBe("baseline@example.test");

      // The way back: every migration after the baseline undone (their 回滚： blocks), which leaves the
      // baseline's structure, the one a later upgrade adopts again; then the kept rows put back, and
      // v0.2.16's own migrator finds nothing to do here.
      await undoAfterBaseline(client);
      expect(await client.begin((tx) => readStructure(tx))).toEqual(
        await readBaselineStructure(MIGRATIONS_FOLDER),
      );
      await client.begin(async (tx) => {
        await tx`delete from drizzle.__drizzle_migrations`;
        await tx.unsafe(
          `insert into drizzle.__drizzle_migrations (id, hash, created_at)
           select id, hash, created_at from drizzle.${PRE_BASELINE_LEDGER}`,
        );
      });
      const history = await v0216MigrationsFolder();
      try {
        await applyMigrations(client, history);
      } finally {
        await rm(history, { recursive: true, force: true });
      }
      expect((await ledger(client)).length).toBe(V0216_LEDGER_ROWS);
    } finally {
      await finish(database);
    }
  }, 600_000);

  test("mismatched schema refuses to start and prints the difference", async () => {
    const database = await v0216Database("mismatch");
    const { client } = database;
    try {
      await client.unsafe(
        "CREATE INDEX baseline_test_extra ON public.users USING btree (name)",
      );
      await client.unsafe("DROP POLICY tenant_isolation ON public.credentials");
      const before = await ledger(client);

      const refused = await applyRelease(client, MIGRATIONS_FOLDER).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(BaselineMismatchError);
      const message = (refused as Error).message;
      expect(message).toContain("共 2 处");
      expect(message).toContain("index public.baseline_test_extra");
      expect(message).toContain("policy public.credentials.tenant_isolation");
      expect(message).toContain("数据库没有任何改动");
      // Says which PostgreSQL it read, for a difference that comes from a newer major version.
      expect(message).toMatch(/这个库的 PostgreSQL 版本：\d+/);
      expect(await ledger(client)).toEqual(before);
      expect(await archiveExists(client)).toBe(false);

      // The same through the script every deployment runs: it exits non-zero and prints the difference.
      const credentials = await onAdmin((admin) => ensureHistoryOwner(admin));
      const run = spawnSync(
        process.execPath,
        [join(import.meta.dir, "..", "scripts", "migrate.ts")],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            NODE_ENV: "test",
            DATABASE_URL: databaseUrl(database.name, credentials),
          },
          timeout: 120_000,
        },
      );
      expect(run.status).not.toBe(0);
      expect(run.stdout).not.toContain("migrations-applied");
      expect(run.stderr).toContain("和 v0.2.17 的基线不一致");
      expect(run.stderr).toContain("index public.baseline_test_extra");
      expect(run.stderr).toContain("  + （这个库里没有）");
      expect(await ledger(client)).toEqual(before);
    } finally {
      await finish(database);
    }
  }, 600_000);

  test("an empty ledger over existing tables is refused, not run as a new database", async () => {
    const database = await newDatabase("unrecorded");
    const { client } = database;
    try {
      await client.unsafe("CREATE TABLE public.users (id text PRIMARY KEY)");
      const refused = await applyRelease(client, MIGRATIONS_FOLDER).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(BaselineMismatchError);
      expect((refused as Error).message).toContain(
        "迁移记录（drizzle.__drizzle_migrations）是空的，但 public 下已经有 1 张表",
      );
      // Nothing ran: no ledger was made, and the table is as it was.
      const [made] = await client<{ ledger: string | null }[]>`
        select to_regclass('drizzle.__drizzle_migrations')::text as ledger`;
      expect(made?.ledger ?? null).toBeNull();
      const [columns] = await client<{ n: number }[]>`
        select count(*)::int as n from information_schema.columns
         where table_schema = 'public' and table_name = 'users'`;
      expect(columns?.n).toBe(1);
    } finally {
      await finish(database);
    }
  }, 300_000);

  test("a database v0.2.15 left behind is refused by the upgrade gate before any structure is compared", async () => {
    const database = await newDatabase("v0215");
    const { client } = database;
    try {
      await onAdmin((admin) => ensureHistoryOwner(admin));
      await migrateThroughHistory(client, { through: LAST_V0215_MIGRATION });
      const before = await ledger(client);
      const refused = await applyRelease(client, MIGRATIONS_FOLDER).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(UpgradeRefusedError);
      expect((refused as Error).message).toContain("请先升级到 v0.2.16");
      expect(await ledger(client)).toEqual(before);
      expect(await archiveExists(client)).toBe(false);
    } finally {
      await finish(database);
    }
  }, 600_000);
});
