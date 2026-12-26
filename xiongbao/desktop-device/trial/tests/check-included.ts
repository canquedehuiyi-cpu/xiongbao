/**
 * Which commit of each open pull request a package says it holds, worked out from git.
 *
 *   bun test ./desktop-device/trial/tests/check-included.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { note } from "../build";
import { included } from "../included";

let repo = "";
const at: Record<string, string> = {};

/**
 * Commit by commit, each on the branch it is made on: its name, what it comes after, what it merges.
 * Handed to git in one go, because starting git once for each takes Windows too long.
 */
const HISTORY: [
  branch: string,
  name: string,
  after?: string,
  merged?: string,
][] = [
  ["main", "main-1"],
  ["setup", "setup-1", "main-1"],
  // On top of another one, and later brought up to it.
  ["trial", "trial-1", "setup-1"],
  ["on-setup", "on-setup-1", "setup-1"],
  ["combination", "setup-in", "main-1", "setup-1"],
  ["combination", "combination", "setup-in", "trial-1"],
  // What came after the combination was made.
  ["setup", "setup-2", "setup-1"],
  ["trial", "setup-again", "trial-1", "setup-2"],
  ["trial", "trial-2", "setup-again"],
  ["unrelated", "unrelated-1", "main-1"],
  ["main", "main-2", "main-1"],
];

const pull = (number: number, ref: string, base = "main", from = "a/b") => ({
  ...{ number, title: `第 ${number} 个` },
  head: { ref, repo: { full_name: from } },
  base: { ref: base, repo: { full_name: "a/b" } },
});

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "trial-included-"));
  const mark = (name: string) =>
    `:${1 + HISTORY.findIndex(([, one]) => one === name)}`;
  const stream = HISTORY.map(([branch, name, after, merged], index) =>
    [
      `commit refs/remotes/origin/${branch}`,
      `mark ${mark(name)}`,
      `committer t <t@example.test> ${1_700_000_000 + index} +0000`,
      `data ${name.length}\n${name}`,
      ...(after ? [`from ${mark(after)}`] : []),
      ...(merged ? [`merge ${mark(merged)}`] : []),
    ].join("\n"),
  ).join("\n");
  const run = (args: string[], stdin?: Uint8Array) => {
    const child = Bun.spawnSync(["git", ...args], { cwd: repo, stdin });
    if (child.exitCode !== 0) throw new Error(`${args[0]}: ${child.stderr}`);
  };
  run(["init", "-q"]);
  run(
    ["fast-import", "--quiet", "--export-marks=marks"],
    new TextEncoder().encode(`${stream}\n`),
  );
  for (const line of readFileSync(join(repo, "marks"), "utf8").split("\n")) {
    const [index, commit] = line.slice(1).split(" ");
    const name = HISTORY[Number(index) - 1]?.[1];
    if (name && commit) at[name] = commit;
  }
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const PULLS = [
  pull(5, "unrelated"),
  pull(3, "trial", "setup"),
  pull(4, "on-setup", "setup"),
  pull(2, "setup"),
  // Somebody else's copy of the repository, with a branch by the same name.
  pull(9, "setup", "main", "c/b"),
];

test("a combination holds each one as it was then, not as it is now", () => {
  expect(included(repo, at.combination ?? "", PULLS)).toEqual([
    { commit: at["main-1"] ?? "", what: "主线" },
    { commit: at["setup-1"] ?? "", what: "#2 第 2 个" },
    { commit: at["trial-1"] ?? "", what: "#3 第 3 个" },
  ]);
});

test("a branch holds itself and what it is on top of", () => {
  const all = included(repo, at["trial-2"] ?? "", PULLS);
  expect(all.map(({ commit }) => commit)).toEqual([
    at["main-1"] ?? "",
    at["setup-2"] ?? "",
    at["trial-2"] ?? "",
  ]);
});

test("a branch that is not there stops it, and is not left out", () => {
  expect(() => included(repo, at.combination ?? "", [pull(7, "gone")])).toThrow(
    "gone",
  );
});

test("the note in the package names every one of them whole", () => {
  const list = included(repo, at.combination ?? "", PULLS);
  const text = note("0.0.1", at.combination ?? "", list);
  for (const { commit, what } of list)
    expect(text).toContain(`${commit}  ${what}\r\n`);
  // Made by hand, it does not pretend to know.
  expect(note("0.0.1", at.combination ?? "")).not.toContain("里面有");
});
