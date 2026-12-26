/**
 * Which commit of each open pull request a package says it holds, worked out from git.
 *
 *   bun test ./desktop-device/trial/tests/check-included.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { note } from "../build";
import { included } from "../included";

let repo = "";
const at: Record<string, string> = {};

function git(...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.test"];
  const child = Bun.spawnSync(["git", ...identity, ...args], { cwd: repo });
  if (child.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${child.stderr}`);
  return child.stdout.toString().trim();
}
/** One commit, known by its message, which is also the file it writes. */
function commit(name: string) {
  writeFileSync(join(repo, name), name);
  git("add", name);
  git("commit", "-q", "-m", name);
  at[name] = git("rev-parse", "HEAD");
}
const branch = (name: string, from: string) =>
  git("checkout", "-q", "-b", name, from);
/** As a checkout of the whole history has it. */
const publish = (...names: string[]) => {
  for (const name of names)
    git("update-ref", `refs/remotes/origin/${name}`, name);
};

const pull = (number: number, ref: string, base = "main", from = "a/b") => ({
  ...{ number, title: `第 ${number} 个` },
  head: { ref, repo: { full_name: from } },
  base: { ref: base, repo: { full_name: "a/b" } },
});

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "trial-included-"));
  git("init", "-q", "-b", "main");
  commit("main-1");
  branch("setup", "main");
  commit("setup-1");
  // On top of another one, and later brought up to it.
  branch("trial", "setup");
  commit("trial-1");
  branch("on-setup", "setup");
  commit("on-setup-1");
  branch("combination", "main");
  git("merge", "-q", "--no-ff", "-m", "setup in", "setup");
  git("merge", "-q", "--no-ff", "-m", "trial in", "trial");
  at.combination = git("rev-parse", "HEAD");
  // What came after the combination was made.
  git("checkout", "-q", "setup");
  commit("setup-2");
  git("checkout", "-q", "trial");
  git("merge", "-q", "--no-ff", "-m", "setup again", "setup");
  commit("trial-2");
  branch("unrelated", "main");
  commit("unrelated-1");
  git("checkout", "-q", "main");
  commit("main-2");
  publish("main", "setup", "trial", "on-setup", "unrelated", "combination");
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
  expect(() => included(repo, "HEAD", [pull(7, "gone")])).toThrow("gone");
});

test("the note in the package names every one of them whole", () => {
  const list = included(repo, at.combination ?? "", PULLS);
  const text = note("0.0.1", at.combination ?? "", list);
  for (const { commit, what } of list)
    expect(text).toContain(`${commit}  ${what}\r\n`);
  // Made by hand, it does not pretend to know.
  expect(note("0.0.1", at.combination ?? "")).not.toContain("里面有");
});
