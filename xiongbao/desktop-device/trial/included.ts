/**
 * What a package is made of: the commit of the main line and of every pull request in it that is not
 * part of that line.
 *
 *   bun desktop-device/trial/included.ts OWNER/REPOSITORY FILE
 *
 * Whoever tries a package wants to know which of the pull requests it holds, and at which commit: a
 * combination is made of a dozen, and each goes on while the combination is being tried. So this is
 * looked up and written into the package, never typed.
 *
 * The shape of the history does not tell whose a commit is, or what a branch was when it was taken in:
 * branches are started from one another, merged into one another and rewritten. GitHub knows what was
 * pushed to each branch and when, so what is named is the last state of a pull request that is in the
 * package. It needs the whole history checked out and `gh` signed in.
 */
import { writeFileSync } from "node:fs";

/** As GitHub's `/pulls` has it. */
export type Pull = {
  number: number;
  title: string;
  created_at: string;
  closed_at: string | null;
  merged_at: string | null;
  merge_commit_sha: string | null;
  /** `repo` is null when the copy it came from is gone. */
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
};
/** As GitHub's `/activity` has it: what a branch became, and when. */
export type Push = { timestamp: string; after: string };
export type Included = { commit: string; what: string };
/** What `build.ts` is given: the list, and what it is a list for. */
export type Holds = { commit: string; list: Included[] };

/** What a pull request has been, the newest first. A branch may have served another one before or after. */
function states(pull: Pull, pushes: readonly Push[]): string[] {
  const until = pull.closed_at ?? "9";
  const past = pushes
    .filter(({ timestamp }) => timestamp <= until)
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  // The last one before it was opened is what it was opened with.
  const opened = past.findIndex(
    ({ timestamp }) => timestamp <= pull.created_at,
  );
  const own = opened === -1 ? past : past.slice(0, opened + 1);
  return [pull.head.sha, ...own.map(({ after }) => after)];
}

/** `pushes` gives those to a branch of this repository. */
export function included(
  repository: string,
  commit: string,
  pulls: readonly Pull[],
  pushes: (branch: string) => readonly Push[],
): Included[] {
  /** The commits, and when each was made, in seconds. */
  const commits = (...args: string[]) => {
    const child = Bun.spawnSync(["git", "log", "--format=%H %ct", ...args], {
      cwd: repository,
    });
    if (child.exitCode !== 0)
      throw new Error(`git log ${args.join(" ")}: ${child.stderr}`);
    const lines = child.stdout.toString().split("\n").filter(Boolean);
    return new Map(
      lines.map((line) => [line.slice(0, 40), Number(line.slice(41))]),
    );
  };
  const holds = commits(commit);
  const main = [...commits("--first-parent", "origin/main").keys()].find(
    (one) => holds.has(one),
  );
  if (!main) throw new Error(`${commit} has nothing of the main line in it.`);
  const beside = commits(commit, `^${main}`);
  const oldest = Math.min(...beside.values()) * 1000;

  const found: Included[] = [{ commit: main, what: "主线" }];
  for (const pull of [...pulls].sort((a, b) => a.number - b.number)) {
    const { number, title, merged_at, merge_commit_sha, head, base } = pull;
    const merged = merged_at ? (merge_commit_sha ?? "") : "";
    // Part of that line, whatever became of its own commits.
    if (holds.has(merged) && !beside.has(merged)) continue;
    // Over before any of this was made: GitHub need not be asked about each one there ever was.
    if (pull.closed_at && Date.parse(pull.closed_at) < oldest) continue;
    // Of a branch in somebody else's copy of the repository only the end is known.
    const here = head.repo?.full_name === base.repo.full_name;
    const own = states(pull, here ? pushes(head.ref) : []).find((one) =>
      beside.has(one),
    );
    if (own)
      found.push({
        commit: own,
        what: `#${number} ${title}${merged_at ? "（已合并）" : ""}`,
      });
  }
  return found;
}

/** Everything GitHub has at a path, of each only what `jq` picks. */
function github<T>(path: string, jq: string): T[] {
  const child = Bun.spawnSync([
    ...["gh", "api", "--paginate", path, "--jq", `.[]|${jq}|@json`],
  ]);
  if (child.exitCode !== 0) throw new Error(`gh api ${path}: ${child.stderr}`);
  const lines = child.stdout.toString().split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line) as T);
}

export const pullsOf = (name: string) =>
  github<Pull>(
    `repos/${name}/pulls?state=all&per_page=100`,
    "{number,title,created_at,closed_at,merged_at,merge_commit_sha,head:{ref:.head.ref,sha:.head.sha,repo:.head.repo},base:{repo:.base.repo}}",
  );

export const pushesTo = (name: string) => (branch: string) =>
  github<Push>(
    `repos/${name}/activity?per_page=100&ref=${encodeURIComponent(`refs/heads/${branch}`)}`,
    "{timestamp,after}",
  );

if (import.meta.main) {
  const [name, file] = process.argv.slice(2);
  if (!name || !file) throw new Error("included.ts OWNER/REPOSITORY FILE");
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"]);
  const commit = head.stdout.toString().trim();
  const list = included(".", commit, pullsOf(name), pushesTo(name));
  for (const one of list) console.log(`holds: ${one.commit}  ${one.what}`);
  writeFileSync(file, JSON.stringify({ commit, list } satisfies Holds));
}
