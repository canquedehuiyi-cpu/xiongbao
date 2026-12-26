/**
 * What a package is made of: the commit of the main line and of every open pull request in it.
 *
 * Whoever tries a package wants to know which of the pull requests it holds, and at which commit: a
 * combination is made of a dozen, and each goes on while the combination is being tried. So this is read
 * from git and written into the package, never typed.
 *
 * It needs every branch checked out, and `gh` signed in to ask which pull requests there are.
 */
/** As GitHub's `/pulls` has it. `repo` is null when the copy it came from is gone. */
export type Pull = {
  number: number;
  title: string;
  head: { ref: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
};
export type Included = { commit: string; what: string };

const MAIN = "main";
const MOST = 100;

/** The open pull requests of `name`, an `owner/repository`. */
export function openPulls(name: string): Pull[] {
  const child = Bun.spawnSync([
    ...["gh", "api", `repos/${name}/pulls?state=open&per_page=${MOST}`],
  ]);
  if (child.exitCode !== 0) throw new Error(`gh: ${child.stderr}`);
  const pulls = JSON.parse(child.stdout.toString()) as Pull[];
  if (pulls.length === MOST)
    throw new Error(`More than ${MOST} open: ask for the next page too.`);
  return pulls;
}

export function included(
  repository: string,
  commit: string,
  pulls: readonly Pull[],
): Included[] {
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(["git", ...args], { cwd: repository });
    if (child.exitCode !== 0)
      throw new Error(`git ${args.join(" ")}: ${child.stderr}`);
    return child.stdout.toString().trim();
  };
  const holds = new Set(git("rev-list", commit).split("\n"));
  /** The newest commit of a branch that is in this one: its own commits only, not what it merged. */
  const newest = (branch: string, ...without: string[]) =>
    git(
      ...["rev-list", "--first-parent", `origin/${branch}`],
      ...without.map((other) => `^origin/${other}`),
    )
      .split("\n")
      .find((one) => holds.has(one));

  const main = newest(MAIN);
  if (!main) throw new Error(`${commit} has nothing of ${MAIN} in it.`);
  const found: Included[] = [{ commit: main, what: "主线" }];
  for (const pull of [...pulls].sort((a, b) => a.number - b.number)) {
    // A branch of somebody else's copy of the repository is not here to be asked about.
    if (pull.head.repo?.full_name !== pull.base.repo.full_name) continue;
    const own = newest(pull.head.ref, ...new Set([MAIN, pull.base.ref]));
    if (own) found.push({ commit: own, what: `#${pull.number} ${pull.title}` });
  }
  return found;
}
