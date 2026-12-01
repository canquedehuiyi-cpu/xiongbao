import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Every `bun install` that CI or an image runs installs from a lockfile.
 *
 * The Mastra Bot had none: its CI step and its Dockerfile ran a plain `bun install` against
 * `"*"` ranges, so every run resolved the registry afresh. CI failed the day a dependency's new
 * release was still reaching npm's CDN (a 404 for a version minutes old), and the Bot's image
 * could ship different code from one build to the next with nothing in the tree changed.
 *
 * `--frozen-lockfile` alone does not hold this. With no `bun.lock` beside the package.json, Bun
 * resolves freshly and exits 0, so the lockfile's presence is checked too: in the directory a CI
 * step installs in, and as a COPY ahead of the install in a Dockerfile.
 */

const root = join(import.meta.dir, "..");
/** The repository root: its `.github/workflows/` is what CI runs, and steps name directories from it. */
const repository = join(root, "..");
const workflowsDir = join(repository, ".github/workflows");

type Step = {
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  "working-directory"?: string;
};
type RunDefaults = { run?: { "working-directory"?: string } };
type Workflow = {
  defaults?: RunDefaults;
  jobs?: Record<
    string,
    {
      defaults?: RunDefaults;
      steps?: Step[];
      strategy?: { matrix?: Record<string, unknown> };
    }
  >;
};

/**
 * A step's directory, once per value its job's matrix gives `${{ matrix.<key> }}`: a list under the
 * key, or the `include` entries, less those a step's `if: matrix.<flag>` turns away.
 */
function expandMatrix(
  dir: string,
  matrix: Record<string, unknown> = {},
  condition?: string,
): string[] {
  const key = dir.match(/\$\{\{\s*matrix\.(\w+)\s*\}\}/)?.[1];
  if (!key) return [dir];
  const listed = matrix[key];
  const flag = condition?.trim().match(/^matrix\.([\w-]+)$/)?.[1];
  const values = Array.isArray(listed)
    ? listed
    : Array.isArray(matrix.include)
      ? (matrix.include as Record<string, unknown>[])
          .filter((entry) => !flag || Boolean(entry[flag]))
          .map((entry) => entry[key])
          .filter((value) => value !== undefined)
      : [];
  if (values.length === 0) return [dir];
  return values.map((value) => dir.replace(/\$\{\{[^}]*\}\}/, String(value)));
}

/**
 * Where a step's `bun install` runs, relative to the repository root: the step's own
 * `working-directory`, else the job's default, else the workflow's, then any `cd <dir> &&` on the
 * line. A job that checks the repository out under a `path:` names directories under it; that
 * prefix is taken off, since in this tree the checkout is the root itself.
 */
function installDirectory(
  workflow: Workflow,
  job: NonNullable<Workflow["jobs"]>[string],
  step: Step,
  line: string,
): string {
  const base =
    step["working-directory"] ??
    job.defaults?.run?.["working-directory"] ??
    workflow.defaults?.run?.["working-directory"] ??
    ".";
  const cd = line.match(/\bcd\s+(\S+)\s*&&/)?.[1];
  let dir = cd ? join(base, cd) : base;
  for (const checkout of job.steps ?? []) {
    const path = checkout.with?.path;
    if (
      !checkout.uses?.startsWith("actions/checkout") ||
      typeof path !== "string"
    )
      continue;
    if (dir === path) dir = ".";
    else if (dir.startsWith(`${path}/`)) dir = dir.slice(path.length + 1);
  }
  return dir;
}

function workflowInstalls() {
  return readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => {
      const workflow = Bun.YAML.parse(
        readFileSync(join(workflowsDir, name), "utf8"),
      ) as Workflow;
      return Object.entries(workflow.jobs ?? {}).flatMap(([jobName, job]) =>
        (job.steps ?? []).flatMap((step) =>
          (step.run ?? "")
            .split("\n")
            .filter(
              (line) =>
                /\bbun install\b/.test(line) && !line.trim().startsWith("#"),
            )
            .flatMap((line) =>
              expandMatrix(
                installDirectory(workflow, job, step, line),
                job.strategy?.matrix,
                step.if,
              ).map((cwd) => ({
                where: `${name} ${jobName} (${cwd}): ${line.trim()}`,
                line,
                cwd,
              })),
            ),
        ),
      );
    });
}

function dockerfiles(dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return dockerfiles(path);
    return /^Dockerfile/.test(entry.name) ? [path] : [];
  });
}

function dockerInstalls() {
  return dockerfiles().flatMap((path) => {
    const lines = readFileSync(path, "utf8").split("\n");
    return lines.flatMap((line, index) => {
      if (!/^RUN\b.*\bbun install\b/.test(line)) return [];
      const dir = line.match(/\bcd\s+(\S+)\s*&&/)?.[1];
      const lock = dir ? `${dir}/bun.lock` : "bun.lock";
      return [
        {
          where: `${path.slice(root.length + 1)}:${index + 1}: ${line.trim()}`,
          line,
          copiesLock: lines
            .slice(0, index)
            .some((before) => /^COPY\b/.test(before) && before.includes(lock)),
        },
      ];
    });
  });
}

describe("bun installs come from a lockfile", () => {
  test("CI finds installs to check", () => {
    // A parser that matched nothing would pass every assertion below.
    expect(workflowInstalls().length).toBeGreaterThan(5);
    expect(dockerInstalls().length).toBeGreaterThan(5);
  });

  test("every CI install is frozen, in a directory with a bun.lock", () => {
    const loose = workflowInstalls().filter(
      ({ line, cwd }) =>
        !line.includes("--frozen-lockfile") ||
        !existsSync(join(repository, cwd, "bun.lock")),
    );
    expect(loose.map(({ where }) => where)).toEqual([]);
  });

  test("every Dockerfile install is frozen, after a COPY of its bun.lock", () => {
    const loose = dockerInstalls().filter(
      ({ line, copiesLock }) =>
        !line.includes("--frozen-lockfile") || !copiesLock,
    );
    expect(loose.map(({ where }) => where)).toEqual([]);
  });
});
