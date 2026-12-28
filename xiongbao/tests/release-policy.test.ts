import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findManualRecoveryReasons,
  parseReleasePolicy,
  readReleaseConfiguration,
} from "../scripts/release-manifest";

// The upgrade policy is reviewed with the release it describes: it lives in the tree, is read from
// the release commit, and is refused unless it names the version being released and the database
// transition its migrations actually make.

const root = join(import.meta.dir, "..");
const cli = join(root, "scripts/release-manifest.ts");
const policy = JSON.parse(
  readFileSync(join(root, "release-policy.json"), "utf8"),
);
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function validate(cwd: string, env: Record<string, string>) {
  const run = Bun.spawnSync([process.execPath, cli, "--validate-policy"], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
}
function commit(repo: string, message: string) {
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Release Test",
    "-c",
    "user.email=release@example.test",
    "commit",
    "-m",
    message,
  );
}
/** A Drizzle journal whose last migration is the given tag (keeping the starting tag when distinct). */
function journal(repo: string, last: string, from?: string) {
  const tags =
    from && from !== last ? ["0000_schema", from, last] : ["0000_schema", last];
  mkdirSync(join(repo, "server/drizzle/meta"), { recursive: true });
  writeFileSync(
    join(repo, "server/drizzle/meta/_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: tags.map((tag, idx) => ({
        idx,
        version: "7",
        when: 1786891733850 + idx,
        tag,
        breakpoints: true,
      })),
    }),
  );
}
/**
 * The upstream repository publishing a release: earlier releases tagged with the last migration
 * each shipped, then the release commit with its own last migration and the given policy. By
 * default the fixture's migrations are the ones the committed policy names, so writing the next
 * release's policy never breaks these tests.
 */
function publisher(
  committed: unknown,
  {
    tags = { "v0.3.0": policy.compatibility.database.from[0] } as Record<
      string,
      string
    >,
    migration = policy.compatibility.database.to,
  } = {},
) {
  const repo = mkdtempSync(join(tmpdir(), "xiongbao-policy-"));
  directories.push(repo);
  git(repo, "init", "-b", "main");
  for (const [version, last] of Object.entries(tags)) {
    journal(repo, last);
    writeFileSync(join(repo, "core.txt"), `${version}\n`);
    commit(repo, version);
    git(repo, "tag", version);
  }
  journal(repo, migration, Object.values(tags)[0]);
  writeFileSync(join(repo, "core.txt"), "release\n");
  if (committed !== undefined)
    writeFileSync(
      join(repo, "release-policy.json"),
      `${JSON.stringify(committed, null, 2)}\n`,
    );
  commit(repo, "release");
  return {
    repo,
    env: {
      GITHUB_REPOSITORY: "acme/xiongbao",
      GITHUB_SHA: git(repo, "rev-parse", "HEAD"),
      VERSION: "v0.4.0",
    },
  };
}
// The fixture's starting releases all ship the policy's first starting database, so the policy it
// writes starts from that one alone. The committed policy can list more than one (a release that
// upgrades from several releases with different last migrations), and copied whole it would name a
// starting database no fixture release has.
const forVersion = (version: string, fromVersions = ["v0.3.0"]) => ({
  ...policy,
  version,
  compatibility: {
    ...policy.compatibility,
    database: {
      ...policy.compatibility.database,
      from: [policy.compatibility.database.from[0]],
    },
  },
  upgrade: { ...policy.upgrade, fromVersions },
});

describe("release policy", () => {
  // CI checks the committed policy against the checked-in journal and migration SQL directly so a
  // new migration or rollback-sensitive SQL cannot land while release-policy.json stays behind.
  test("the committed policy is a valid policy for the version it names", () => {
    expect(() => parseReleasePolicy(policy, policy.version)).not.toThrow();
  });

  test("the committed policy matches the latest migration with no skipped numbers", () => {
    const journal = JSON.parse(
      readFileSync(join(root, "server/drizzle/meta/_journal.json"), "utf8"),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.length).toBeGreaterThan(0);
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, position) => position),
    );
    for (const entry of journal.entries) {
      expect(existsSync(join(root, `server/drizzle/${entry.tag}.sql`))).toBe(
        true,
      );
    }
    const tags = new Set(journal.entries.map((entry) => entry.tag));
    for (const from of policy.compatibility.database.from) {
      expect(tags.has(from)).toBe(true);
    }
    expect(policy.compatibility.database.to).toBe(journal.entries.at(-1)?.tag);
  });

  test("the committed policy forbids rollbackCompatible: true when migrations require manual recovery", () => {
    const journal = JSON.parse(
      readFileSync(join(root, "server/drizzle/meta/_journal.json"), "utf8"),
    ) as { entries: Array<{ idx: number; tag: string }> };
    const findings = findManualRecoveryReasons(
      journal.entries,
      policy.compatibility.database.from,
      (tag) => readFileSync(join(root, `server/drizzle/${tag}.sql`), "utf8"),
    );
    expect(findings.map((finding) => finding.tag)).toEqual([
      "0015_work_signed_in_with",
      "0016_account_paused_at",
      "0017_standing_work_signed_in_with",
      "0018_board_cards_signed_in_with",
      "0019_invitations_and_consents",
      "0020_former_addresses",
      "0021_directory_claims",
    ]);
    if (findings.length > 0) {
      expect(policy.compatibility.database.rollbackCompatible).toBe(false);
      expect(policy.upgrade.recovery).toBe("restore-backup");
    }
  });

  test("the committed policy is for this release or the next one, never an earlier one", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(
      Bun.semver.order(policy.version, `v${pkg.version}`),
    ).toBeGreaterThanOrEqual(0);
    expect(policy.upgrade.fromVersions.length).toBeGreaterThan(0);
  });

  test("the committed policy names its schema, and the schema's references resolve", () => {
    const schemaPath = join(root, policy.$schema);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    expect(schema.required).toEqual(["version", "compatibility", "upgrade"]);
    const refs = JSON.stringify(schema).match(/"\$ref":"([^"]+)"/g) ?? [];
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const [file, pointer] = ref.slice(8, -1).split("#");
      const target = JSON.parse(
        readFileSync(join(dirname(schemaPath), file!), "utf8"),
      );
      const resolved = pointer!
        .split("/")
        .slice(1)
        .reduce((node, key) => node?.[key], target);
      expect(resolved).toBeDefined();
    }
  });

  test("a policy left over from the previous release is refused, and says why", () => {
    const { repo, env } = publisher(forVersion("v0.3.0", ["v0.2.0"]));
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(
      'release-policy.json describes "v0.3.0", but this release is v0.4.0',
    );
  });

  test("a policy written for this release passes", () => {
    const { repo, env } = publisher(forVersion("v0.4.0"));
    expect(validate(repo, env)).toEqual({
      exitCode: 0,
      output: expect.stringContaining("describes v0.4.0"),
    });
  });

  test("a migration that landed after the policy was written stops the release, naming the fix", () => {
    const { repo, env } = publisher(forVersion("v0.4.0"), {
      migration: "0075_later_migration",
    });
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(
      'Set compatibility.database.to to "0075_later_migration".',
    );
  });

  test("a starting database other than the one its starting release shipped stops the release", () => {
    const { repo, env } = publisher(forVersion("v0.4.0"), {
      tags: { "v0.3.0": "0060_shipped_in_v0_3_0" },
    });
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(
      'Set compatibility.database.from to ["0060_shipped_in_v0_3_0"].',
    );
  });

  test("every starting release needs its own database, read at its tag", () => {
    const { repo, env } = publisher(
      forVersion("v0.4.0", ["v0.2.0", "v0.3.0"]),
      {
        tags: { "v0.2.0": "0040_older", "v0.3.0": "0053_identity_links" },
      },
    );
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(
      'Set compatibility.database.from to ["0040_older","0053_identity_links"].',
    );
  });

  test("a starting release with no tag stops the release", () => {
    const { repo, env } = publisher(forVersion("v0.4.0", ["v0.3.0", "v0.3.1"]));
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("has no v0.3.1 tag");
  });

  test("two starting releases on the same migration name it once", () => {
    const { repo, env } = publisher(
      forVersion("v0.4.0", ["v0.3.0", "v0.3.1"]),
      {
        // Both on the migration the committed policy starts from, whichever release that is.
        tags: {
          "v0.3.0": policy.compatibility.database.from[0],
          "v0.3.1": policy.compatibility.database.from[0],
        },
      },
    );
    expect(validate(repo, env).exitCode).toBe(0);
  });

  test("a repository variable cannot stand in for the committed policy", () => {
    const { repo, env } = publisher(forVersion("v0.3.0", ["v0.2.0"]));
    const result = validate(repo, {
      ...env,
      XIONGBAO_RELEASE_POLICY: JSON.stringify(forVersion("v0.4.0")),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('describes "v0.3.0"');
  });

  test("the policy is read from the release commit, not the working tree", () => {
    const { repo, env } = publisher(forVersion("v0.3.0", ["v0.2.0"]));
    writeFileSync(
      join(repo, "release-policy.json"),
      JSON.stringify(forVersion("v0.4.0")),
    );
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(
      'release-policy.json describes "v0.3.0", but this release is v0.4.0',
    );
  });

  test("a release commit without a policy is refused", () => {
    const { repo, env } = publisher(undefined);
    expect(existsSync(join(repo, "release-policy.json"))).toBe(false);
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain("has no release-policy.json");
  });

  test.each([
    [
      "names this version as a starting version",
      forVersion("v0.4.0", ["v0.4.0"]),
      "is not earlier than v0.4.0",
    ],
    [
      "names a later starting version",
      forVersion("v0.4.0", ["v0.5.0"]),
      "is not earlier than v0.4.0",
    ],
    [
      "names something that is not a release",
      forVersion("v0.4.0", ["latest"]),
      "is not a release version",
    ],
    [
      "carries an unknown field",
      { ...forVersion("v0.4.0"), notes: "x" },
      "unsupported fields: notes",
    ],
    [
      "promises a restart onto a database the previous release cannot read",
      {
        ...forVersion("v0.4.0"),
        compatibility: {
          ...forVersion("v0.4.0").compatibility,
          database: {
            ...forVersion("v0.4.0").compatibility.database,
            rollbackCompatible: false,
          },
        },
        upgrade: {
          ...forVersion("v0.4.0").upgrade,
          recovery: "restart-previous",
        },
      },
      "incompatible database requires restore-backup",
    ],
  ])("refuses a policy that %s", (_name, committed, reason) => {
    const { repo, env } = publisher(committed);
    const result = validate(repo, env);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(reason);
  });
  test.each([
    [
      "names a trigger migration as rollbackCompatible",
      "CREATE TRIGGER sample_tg AFTER INSERT ON public.users FOR EACH ROW EXECUTE FUNCTION public.noop();",
      "creates trigger",
    ],
    [
      "names a constraint rewrite migration as rollbackCompatible",
      "ALTER TABLE public.board_cards DROP CONSTRAINT board_cards_status;",
      "drops constraint",
    ],
    [
      "names a backfill migration as rollbackCompatible",
      "INSERT INTO public.former_addresses (email, user_id) VALUES ('a@example.test', 'u1');",
      "rewrites or backfills rows",
    ],
    [
      "names a sign-in origin column migration as rollbackCompatible",
      "ALTER TABLE public.routines ADD COLUMN signed_in_with text;",
      "adds sign-in origin or pause-tracking column",
    ],
  ])("refuses a policy that %s", (_name, sqlBody, expectedReason) => {
    const candidate = {
      ...forVersion("v0.4.0"),
      compatibility: {
        ...forVersion("v0.4.0").compatibility,
        database: {
          ...forVersion("v0.4.0").compatibility.database,
          rollbackCompatible: true,
        },
      },
      upgrade: {
        ...forVersion("v0.4.0").upgrade,
        recovery: "restart-previous",
      },
    };
    const { repo, env } = publisher(candidate);
    writeFileSync(
      join(repo, `server/drizzle/${candidate.compatibility.database.to}.sql`),
      `${sqlBody}\n`,
    );
    commit(repo, "add sql");
    const result = validate(repo, {
      ...env,
      GITHUB_SHA: git(repo, "rev-parse", "HEAD"),
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain(expectedReason);
    expect(result.output).toContain("restore-backup");
  });

  test("ignores rollback instructions in SQL comments when evaluating rollback safety", () => {
    const findings = findManualRecoveryReasons(
      [
        { idx: 0, tag: "0000_base" },
        { idx: 1, tag: "0001_comment_only" },
      ],
      ["0000_base"],
      () =>
        "/* 回滚：DROP TRIGGER t ON public.users; UPDATE public.users SET a = 1; */\n-- signed_in_with\nCREATE TABLE public.extra (id text PRIMARY KEY);\n",
    );
    expect(findings).toEqual([]);
  });

  function monorepoPublisher(
    committed: unknown,
    {
      prefix = "xiongbao",
      includeJournal = true,
      includeSql = true,
      sqlBody = "CREATE TABLE public.extra (id text PRIMARY KEY);\n",
    } = {},
  ) {
    const repo = mkdtempSync(join(tmpdir(), "xiongbao-monorepo-policy-"));
    directories.push(repo);
    git(repo, "init", "-b", "main");
    const productRoot = prefix ? join(repo, prefix) : repo;
    const writeJournal = (tags: string[]) => {
      mkdirSync(join(productRoot, "server/drizzle/meta"), { recursive: true });
      writeFileSync(
        join(productRoot, "server/drizzle/meta/_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: tags.map((tag, idx) => ({
            idx,
            version: "7",
            when: 1786891733850 + idx,
            tag,
            breakpoints: true,
          })),
        }),
      );
    };
    writeJournal(["0000_schema", policy.compatibility.database.from[0]]);
    writeFileSync(join(productRoot, "core.txt"), "v0.3.0\n");
    commit(repo, "v0.3.0");
    git(repo, "tag", "v0.3.0");
    const historicalSha = git(repo, "rev-parse", "HEAD");

    if (includeJournal) {
      writeJournal([
        "0000_schema",
        policy.compatibility.database.from[0],
        policy.compatibility.database.to,
      ]);
    } else {
      rmSync(join(productRoot, "server/drizzle/meta/_journal.json"), {
        force: true,
      });
    }
    if (includeSql) {
      mkdirSync(join(productRoot, "server/drizzle"), { recursive: true });
      writeFileSync(
        join(
          productRoot,
          `server/drizzle/${policy.compatibility.database.to}.sql`,
        ),
        sqlBody,
      );
    }
    if (committed !== undefined) {
      writeFileSync(
        join(productRoot, "release-policy.json"),
        `${JSON.stringify(committed, null, 2)}\n`,
      );
    }
    commit(repo, "v0.4.0");
    const releaseSha = git(repo, "rev-parse", "HEAD");
    return { repo, productRoot, historicalSha, releaseSha };
  }

  test("validates policy from a monorepo subdirectory and from repo root identically", () => {
    const sub = monorepoPublisher(forVersion("v0.4.0"), { prefix: "xiongbao" });
    expect(
      validate(sub.productRoot, {
        GITHUB_REPOSITORY: "acme/xiongbao",
        GITHUB_SHA: sub.releaseSha,
        VERSION: "v0.4.0",
      }),
    ).toEqual({
      exitCode: 0,
      output: expect.stringContaining("describes v0.4.0"),
    });

    const flat = monorepoPublisher(forVersion("v0.4.0"), { prefix: "" });
    expect(
      validate(flat.productRoot, {
        GITHUB_REPOSITORY: "acme/xiongbao",
        GITHUB_SHA: flat.releaseSha,
        VERSION: "v0.4.0",
      }),
    ).toEqual({
      exitCode: 0,
      output: expect.stringContaining("describes v0.4.0"),
    });
  });

  test("reads a specified historical commit in a monorepo subdirectory without consulting later commits or working tree", () => {
    const sub = monorepoPublisher(forVersion("v0.4.0"), { prefix: "xiongbao" });
    const historyPolicy = {
      ...forVersion("v0.3.5", ["v0.3.0"]),
      compatibility: {
        ...forVersion("v0.3.5", ["v0.3.0"]).compatibility,
        database: {
          from: [policy.compatibility.database.from[0]],
          to: "0014_history_only",
          rollbackCompatible: false,
        },
      },
      upgrade: {
        fromVersions: ["v0.3.0"],
        requiresDowntime: true,
        recovery: "restore-backup",
      },
    };
    const historyRepo = mkdtempSync(join(tmpdir(), "xiongbao-hist-policy-"));
    directories.push(historyRepo);
    git(historyRepo, "init", "-b", "main");
    const productRoot = join(historyRepo, "xiongbao");
    const writeAt = (
      last: string,
      committed: unknown,
      body = "SELECT 1;\n",
    ) => {
      mkdirSync(join(productRoot, "server/drizzle/meta"), { recursive: true });
      writeFileSync(
        join(productRoot, "server/drizzle/meta/_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: ["0000_schema", last].map((tag, idx) => ({
            idx,
            version: "7",
            when: 1786891733850 + idx,
            tag,
            breakpoints: true,
          })),
        }),
      );
      writeFileSync(join(productRoot, `server/drizzle/${last}.sql`), body);
      if (committed !== undefined) {
        writeFileSync(
          join(productRoot, "release-policy.json"),
          `${JSON.stringify(committed, null, 2)}\n`,
        );
      }
    };
    writeAt(policy.compatibility.database.from[0], undefined);
    commit(historyRepo, "v0.3.0");
    git(historyRepo, "tag", "v0.3.0");
    writeAt("0014_history_only", historyPolicy);
    commit(historyRepo, "v0.3.5");
    const targetSha = git(historyRepo, "rev-parse", "HEAD");
    // Advance HEAD to a newer incompatible commit and dirty working tree; validating targetSha must still succeed.
    writeAt("0015_newer", forVersion("v0.4.0", ["v0.3.0"]));
    commit(historyRepo, "v0.4.0");
    writeFileSync(
      join(productRoot, "release-policy.json"),
      "{not valid json\n",
    );
    expect(
      validate(productRoot, {
        GITHUB_REPOSITORY: "acme/xiongbao",
        GITHUB_SHA: targetSha,
        VERSION: "v0.3.5",
      }),
    ).toEqual({
      exitCode: 0,
      output: expect.stringContaining("describes v0.3.5"),
    });
    // Also confirm reading the even earlier tag commit with no policy fails closed.
    const earlier = validate(sub.productRoot, {
      GITHUB_REPOSITORY: "acme/xiongbao",
      GITHUB_SHA: sub.historicalSha,
      VERSION: "v0.3.0",
    });
    expect(earlier.exitCode).not.toBe(0);
    expect(earlier.output).toContain("has no xiongbao/release-policy.json");
  });

  test("refuses release in a monorepo subdirectory when policy, journal, or rollback-checked SQL is missing", () => {
    const noPolicy = monorepoPublisher(undefined, { prefix: "xiongbao" });
    const policyRes = validate(noPolicy.productRoot, {
      GITHUB_REPOSITORY: "acme/xiongbao",
      GITHUB_SHA: noPolicy.releaseSha,
      VERSION: "v0.4.0",
    });
    expect(policyRes.exitCode).not.toBe(0);
    expect(policyRes.output).toContain("has no xiongbao/release-policy.json");

    const noJournal = monorepoPublisher(forVersion("v0.4.0"), {
      prefix: "xiongbao",
      includeJournal: false,
    });
    const journalRes = validate(noJournal.productRoot, {
      GITHUB_REPOSITORY: "acme/xiongbao",
      GITHUB_SHA: noJournal.releaseSha,
      VERSION: "v0.4.0",
    });
    expect(journalRes.exitCode).not.toBe(0);
    expect(journalRes.output).toContain(
      "has no xiongbao/server/drizzle/meta/_journal.json",
    );

    const compatPolicy = {
      ...forVersion("v0.4.0"),
      compatibility: {
        ...forVersion("v0.4.0").compatibility,
        database: {
          ...forVersion("v0.4.0").compatibility.database,
          rollbackCompatible: true,
        },
      },
      upgrade: {
        ...forVersion("v0.4.0").upgrade,
        recovery: "restart-previous",
      },
    };
    const noSql = monorepoPublisher(compatPolicy, {
      prefix: "xiongbao",
      includeSql: false,
    });
    const sqlRes = validate(noSql.productRoot, {
      GITHUB_REPOSITORY: "acme/xiongbao",
      GITHUB_SHA: noSql.releaseSha,
      VERSION: "v0.4.0",
    });
    expect(sqlRes.exitCode).not.toBe(0);
    expect(sqlRes.output).toContain(
      `has no xiongbao/server/drizzle/${policy.compatibility.database.to}.sql`,
    );
    expect(sqlRes.output).toContain("refusing rollbackCompatible: true");
  });
});

describe("release source", () => {
  test("a source named in another repository needs its commit, and says which setting", () => {
    expect(() =>
      readReleaseConfiguration(
        {
          GITHUB_REPOSITORY: "acme/xiongbao",
          GITHUB_SHA: "a".repeat(40),
          VERSION: "v0.3.0",
          XIONGBAO_UPSTREAM_REPOSITORY: "example/source",
        },
        root,
      ),
    ).toThrow("XIONGBAO_UPSTREAM_COMMIT is required");
  });
});
