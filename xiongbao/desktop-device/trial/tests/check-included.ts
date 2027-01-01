/**
 * Which commit of each pull request a package says it holds.
 *
 *   bun test ./desktop-device/trial/tests/check-included.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { note } from "../build";
import { type Included, included, type Pull, type Push } from "../included";

/** What is in git: each commit's name, the one it comes after, the one it merges. */
const HISTORY: [name: string, after?: string, merged?: string][] = [
  ["main-1"],
  ["early-1", "main-1"],
  ["main-2", "main-1", "early-1"],
  ["setup-1", "main-2"],
  ["setup-2", "setup-1"],
  ["late-1", "main-2"],
  ["rewritten-1", "main-2"],
  ["trial-1", "setup-2"],
  ["with-setup", "main-2", "setup-2"],
  ["with-late", "with-setup", "late-1"],
  ["with-rewritten", "with-late", "rewritten-1"],
  ["combination", "with-rewritten", "trial-1"],
  // Since the combination was made.
  ["main-3", "main-2", "late-1"],
];
const at: Record<string, string> = {};
/** A commit by its name; one that is not in this history is somewhere else, as a rewritten one may be. */
const sha = (name: string) => at[name] ?? `${name} is not in git`;

let repo = "";
beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "trial-included-"));
  const mark = (name: string) =>
    `:${1 + HISTORY.findIndex(([one]) => one === name)}`;
  // In one go: starting git once for each commit takes Windows too long.
  const stream = HISTORY.flatMap(([name, after, merged], index) => [
    `commit refs/remotes/origin/${name.startsWith("main") ? "main" : name}`,
    `mark ${mark(name)}`,
    `committer t <t@example.test> ${Date.UTC(2026, 0, 1) / 1000 + index} +0000`,
    `data ${name.length}\n${name}`,
    ...(after ? [`from ${mark(after)}`] : []),
    ...(merged ? [`merge ${mark(merged)}`] : []),
  ]);
  const run = (args: string[], stdin?: Uint8Array) => {
    const child = Bun.spawnSync(["git", ...args], { cwd: repo, stdin });
    if (child.exitCode !== 0) throw new Error(`${args[0]}: ${child.stderr}`);
  };
  run(["init", "-q"]);
  run(
    ["fast-import", "--quiet", "--export-marks=marks"],
    new TextEncoder().encode(`${stream.join("\n")}\n`),
  );
  for (const line of readFileSync(join(repo, "marks"), "utf8").split("\n")) {
    const [index, commit] = line.slice(1).split(" ");
    const name = HISTORY[Number(index) - 1]?.[0];
    if (name && commit) at[name] = commit;
  }
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const hour = (hours: number) =>
  new Date(Date.UTC(2026, 0, 1, hours)).toISOString();

/** What was pushed to each branch at which hour, the newest first as GitHub gives it. */
const PUSHED: Record<string, [hour: number, name: string][]> = {
  // Went on from a merge made elsewhere: what it was is no longer in its own line of commits.
  setup: [
    [20, "setup-3"],
    [6, "setup-2"],
    [4, "setup-1"],
  ],
  // Started from another one's commit, before it had any of its own.
  beside: [
    [9, "beside-1"],
    [8, "setup-1"],
  ],
  // Served an earlier pull request too.
  shared: [
    [10, "late-1"],
    [2, "early-1"],
  ],
  rewritten: [
    [21, "rewritten-1-again"],
    [11, "rewritten-1"],
  ],
  trial: [
    [22, "trial-2"],
    [12, "trial-1"],
  ],
};
const pushes = (branch: string): Push[] =>
  (PUSHED[branch] ?? []).map(([hours, name]) => ({
    timestamp: hour(hours),
    after: sha(name),
  }));

type Closed = { at: number; merged?: string };
function pull(
  number: number,
  ref: string,
  head: string,
  opened: number,
  closed?: Closed,
  from = "a/b",
): Pull {
  return {
    ...{ number, title: `第 ${number} 个`, created_at: hour(opened) },
    closed_at: closed ? hour(closed.at) : null,
    merged_at: closed?.merged ? hour(closed.at) : null,
    merge_commit_sha: closed?.merged ? sha(closed.merged) : null,
    head: { ref, sha: sha(head), repo: { full_name: from } },
    base: { repo: { full_name: "a/b" } },
  };
}
const pulls = () => [
  pull(6, "trial", "trial-2", 13),
  pull(5, "rewritten", "rewritten-1-again", 11),
  pull(4, "shared", "late-1", 10, { at: 23, merged: "main-3" }),
  pull(3, "beside", "beside-1", 9),
  pull(2, "setup", "setup-3", 5),
  pull(1, "shared", "early-1", 2, { at: 3, merged: "main-2" }),
  // Somebody else's copy of the repository, with a branch by the same name.
  pull(7, "setup", "theirs-1", 14, undefined, "c/b"),
];
const listed = (list: Included[]) =>
  list.map(({ commit, what }) => [
    what,
    HISTORY.find(([name]) => at[name] === commit)?.[0],
  ]);

test("a combination holds each one as it was then, not as it is now", () => {
  const list = included(repo, sha("combination"), pulls(), pushes);
  expect(listed(list)).toEqual([
    ["主线", "main-2"],
    ["#2 第 2 个", "setup-2"],
    ["#4 第 4 个（已合并）", "late-1"],
    ["#5 第 5 个", "rewritten-1"],
    ["#6 第 6 个", "trial-1"],
  ]);
});

test("a branch holds itself and what it is on top of", () => {
  const list = included(repo, sha("trial-1"), pulls(), pushes);
  expect(listed(list)).toEqual([
    ["主线", "main-2"],
    ["#2 第 2 个", "setup-2"],
    ["#6 第 6 个", "trial-1"],
  ]);
});

test("what is part of the main line is not named beside it", () => {
  const list = included(repo, sha("main-3"), pulls(), pushes);
  expect(listed(list)).toEqual([["主线", "main-3"]]);
});

test("the note in the package names every one of them whole", () => {
  const list = included(repo, sha("combination"), pulls(), pushes);
  const text = note("0.0.1", sha("combination"), list);
  for (const { commit, what } of list) {
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(text).toContain(`${commit}  ${what}\r\n`);
  }
  // Made by hand, it does not pretend to know.
  expect(note("0.0.1", sha("combination"))).not.toContain("里面有");
});
