/**
 * What a coworker started and what outlived its command (`src/leftovers.ts`): which programs are ended,
 * and which never are. The real ones are in `account-switch.test.ts`, on Linux and on macOS.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLeftovers,
  type RunningProgram,
  readCwds,
  readMacOSPrograms,
  STARTED_FOR,
} from "../src/leftovers";
import { removeScratch } from "./fixtures/scratch";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "leftovers-")));
afterAll(() => removeScratch(scratch));
const dataDir = join(scratch, "data dir");
const workspaceDir = join(dataDir, "runner-workspace");
mkdirSync(workspaceDir, { recursive: true });
const places = { dataDir, workspaceDir };
const mark = createLeftovers(places).mark[STARTED_FOR] ?? "";

const SELF = 500;
const theirs = { mark: null, home: homedir() };
const program = (
  pid: number,
  parent: number,
  more: Partial<RunningProgram> = {},
): RunningProgram => ({ pid, parent, name: `p${pid}`, env: theirs, ...more });

/** Ends what it finds among these; `stubborn` ones stay whatever is done. */
function among(programs: RunningProgram[], stubborn: number[] = []) {
  let running = [...programs];
  const ended: number[] = [];
  const leftovers = createLeftovers(places, {
    platform: "linux",
    self: SELF,
    endMs: 60,
    look: () => running,
    kill: (pid) => {
      if (stubborn.includes(pid)) throw new Error("EPERM");
      ended.push(pid);
      running = running.filter((one) => one.pid !== pid);
    },
  });
  return { ended, end: leftovers.end };
}

test("what bears the mark is ended with all it started, and nobody else's program is", () => {
  const { ended, end } = among([
    program(SELF, 400),
    program(10, 1, { env: { mark, home: "/anywhere" } }),
    // Its shell shows nobody what it was started with.
    program(11, 10, { env: null }),
    program(12, 11),
    // Of a version from before this one.
    program(20, 1, { env: { mark: null, home: workspaceDir } }),
    // The owner's, another device app's, and one that only works in that folder.
    program(30, 1),
    program(31, 1, { env: { mark: "of another data directory", home: "/x" } }),
    program(32, 30, { cwd: () => workspaceDir }),
  ]);
  expect(end()).toEqual([]);
  expect(ended.sort()).toEqual([10, 11, 12, 20]);
});

test("what this runner still has running is left to it, until the end", () => {
  const running = [
    program(400, 1),
    program(SELF, 400, { env: { mark, home: workspaceDir } }),
    program(501, SELF, { env: { mark, home: "/x" } }),
    program(502, 501),
    program(503, 1, { env: { mark, home: "/x" } }),
  ];
  const during = among(running);
  expect(during.end()).toEqual([]);
  expect(during.ended).toEqual([503]);
  // Then all of it, but never the runner itself.
  const last = among(running);
  expect(last.end({ mine: true })).toEqual([]);
  expect(last.ended.sort()).toEqual([501, 502, 503]);
});

test("a runner that somebody's coworker started does not end what it was started from", () => {
  const { ended, end } = among([
    program(10, 1, { env: { mark, home: workspaceDir } }),
    program(11, 10),
    program(SELF, 11),
    program(12, 10),
  ]);
  expect(end({ mine: true })).toEqual([]);
  expect(ended).toEqual([12]);
});

test("one whose environment nobody may see is a leftover only in that folder and with nobody above it", () => {
  const hidden = (pid: number, parent: number, cwd: string | null) =>
    program(pid, parent, { env: null, cwd: () => cwd });
  const { ended, end } = among([
    hidden(10, 1, workspaceDir),
    hidden(11, 10, "/"),
    // A person's terminal, opened there.
    program(20, 1, { name: "Terminal" }),
    hidden(21, 20, workspaceDir),
    hidden(30, 1, "/"),
    hidden(31, 1, null),
    hidden(32, 1, `${dataDir}-of-another`),
    // On Linux whoever is left alone goes to the person's own systemd.
    program(40, 1, { name: "systemd" }),
    hidden(41, 40, dataDir),
  ]);
  expect(end()).toEqual([]);
  expect(ended.sort()).toEqual([10, 11, 41]);
});

test("what will not end is named, and the look ends in time", () => {
  const { end } = among(
    [program(10, 1, { name: "tmux", env: { mark, home: "/x" } })],
    [10],
  );
  expect(end()).toEqual(["tmux（进程号 10）"]);
});

test("a workspace that is the owner's own home folder makes nothing of theirs a leftover", () => {
  const ended: number[] = [];
  createLeftovers(
    { dataDir, workspaceDir: homedir() },
    {
      platform: "linux",
      self: SELF,
      endMs: 60,
      look: () => [program(10, 1), program(11, 10)],
      kill: (pid) => ended.push(pid),
    },
  ).end();
  expect(ended).toEqual([]);
});

test("a list that cannot be read ends nothing and stops nobody", () => {
  const { end } = createLeftovers(places, {
    platform: "linux",
    look: () => {
      throw new Error("no such list");
    },
  });
  expect(end()).toEqual([]);
});

test("the mark tells one data directory from another and does not say where it is", () => {
  expect(mark).toMatch(/^[0-9a-f]{32}$/);
  const other = join(scratch, "other");
  mkdirSync(other);
  expect(
    createLeftovers({ dataDir: other, workspaceDir }).mark[STARTED_FOR],
  ).not.toBe(mark);
});

test("macOS: the environment is read from behind the arguments, and the folder asked for only where there is none", () => {
  const asked: number[][] = [];
  const printed = [
    `  10     1   501 Ss   tmux new-session -d TERM=xterm HOME=${workspaceDir} PATH=/usr/bin ${STARTED_FOR}=${mark}`,
    "  11    10   501 S+   /bin/zsh",
    `  12     1   501 S    /bin/sh -c while :; do echo x >> late.txt; done`,
    "  13     1   501 S    /usr/libexec/trustd --agent",
    "  14     1   501 S    /Applications/Safari.app/Contents/MacOS/Safari",
    "  15     1     0 Ss   /usr/sbin/syslogd",
    "  16     1   501 Z    (sh)",
    `  17     1   501 S    node server.js PATH=/usr/bin HOME=/Users/me`,
    "",
  ].join("\n");
  const programs = readMacOSPrograms(printed, 501, (pids) => {
    asked.push(pids);
    return readCwds(`p12\nfcwd\nn${workspaceDir}\n`);
  });
  expect(programs.map(({ pid }) => pid)).toEqual([10, 11, 12, 13, 14, 17]);
  expect(programs[0]?.env).toEqual({ mark, home: workspaceDir });
  expect(programs[1]?.env).toBeNull();
  expect(programs[5]?.env).toEqual({ mark: null, home: "/Users/me" });
  // Asked once, about the one that may be left over.
  expect(programs.map((one) => one.cwd?.() ?? null)).toEqual([
    ...[null, null, workspaceDir, null, null, null],
  ]);
  expect(asked).toEqual([[12]]);

  const { ended, end } = among(programs);
  expect(end()).toEqual([]);
  expect(ended.sort()).toEqual([10, 11, 12]);
});
