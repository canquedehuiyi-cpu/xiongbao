/**
 * What goes on in an account's folders (`src/leftovers.ts`): which programs are ended before a move,
 * which are in its way, and which are nobody's business. The real ones are in `account-switch.test.ts`,
 * on Linux and on macOS.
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
  type StillHere,
} from "../src/leftovers";
import { removeScratch } from "./fixtures/scratch";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "leftovers-")));
afterAll(() => removeScratch(scratch));
const dataDir = join(scratch, "data dir");
const workspaceDir = join(dataDir, "runner-workspace");
mkdirSync(workspaceDir, { recursive: true });
const places = { dataDir, workspaceDir };
const mark = createLeftovers(places).mark[STARTED_FOR] ?? "";

const folders = [workspaceDir, join(dataDir, "runner-accounts")];

const SELF = 500;
const theirs = { mark: null, home: homedir() };
const program = (
  pid: number,
  parent: number,
  more: Partial<RunningProgram> = {},
): RunningProgram => ({
  pid,
  parent,
  name: `p${pid}`,
  env: theirs,
  args: "",
  ...more,
});
const me = program(SELF, 400);
const marked = { env: { mark, home: "/anywhere" } };

/** `deaf` ones do not end when asked, and `stubborn` ones stay whatever is done. */
function among(
  programs: RunningProgram[],
  { deaf = [], stubborn = [] }: { deaf?: number[]; stubborn?: number[] } = {},
) {
  let running = [...programs];
  const ended: number[] = [];
  const killed: number[] = [];
  const leftovers = createLeftovers(places, {
    platform: "linux",
    self: SELF,
    askedMs: 30,
    clearMs: 90,
    look: () => running,
    kill: (pid, signal) => {
      if (stubborn.includes(pid)) throw new Error("EPERM");
      if (signal === "SIGKILL") killed.push(pid);
      else if (deaf.includes(pid)) return;
      ended.push(pid);
      running = running.filter((one) => one.pid !== pid);
    },
  });
  return { ended, killed, clear: () => leftovers.clear(folders) };
}

test("what bears the mark is ended with all it started, and nobody else's program is", () => {
  const { ended, killed, clear } = among([
    me,
    program(10, 1, marked),
    // Its shell shows nobody what it was started with.
    program(11, 10, { env: null }),
    program(12, 11),
    // Of a version from before this one.
    program(20, 1, { env: { mark: null, home: workspaceDir } }),
    // The owner's, and another device app's.
    program(30, 1, { cwd: () => homedir() }),
    program(31, 1, { env: { mark: "of another data directory", home: "/x" } }),
  ]);
  expect(clear()).toBeNull();
  expect(ended.sort()).toEqual([10, 11, 12, 20]);
  expect(killed).toEqual([]);
});

test("one that does not end when it is asked is killed; what will not end at all is named", () => {
  const deaf = among([me, program(10, 1, marked)], { deaf: [10] });
  expect(deaf.clear()).toBeNull();
  expect(deaf.killed).toEqual([10]);

  const { clear } = among(
    [
      me,
      program(9, 1, { name: "tmux: server" }),
      program(10, 9, { name: "node", ...marked }),
      program(11, 1, { name: "sh", ...marked }),
    ],
    { stubborn: [10, 11] },
  );
  expect(clear()).toEqual({
    why: "will not end",
    programs: ["node（进程号 10，由 tmux: server 打开）", "sh（进程号 11）"],
  });
});

test("on a computer too busy to look in time: nothing is said before what was done has been looked at", () => {
  /** Every look but the first comes long after the time is up. */
  const slowly = (running: () => RunningProgram[], kill = () => {}) => {
    let looks = 0;
    const leftovers = createLeftovers(places, {
      platform: "linux",
      self: SELF,
      askedMs: 10,
      clearMs: 30,
      look: () => {
        if (++looks > 1) Bun.sleepSync(60);
        return [me, ...running()];
      },
      kill: (_pid, signal) => {
        if (signal === "SIGKILL") kill();
      },
    });
    return { still: leftovers.clear(folders), looks };
  };
  // Killed by the look that came late, and gone by now.
  let isThere = true;
  const deaf = slowly(
    () => (isThere ? [program(10, 1, marked)] : []),
    () => {
      isThere = false;
    },
  );
  expect(deaf.still).toBeNull();
  // Over between two looks, though the first of them was late.
  let seen = 0;
  const ending = slowly(() =>
    ++seen < 3 ? [program(10, 9, { cwd: () => workspaceDir })] : [],
  );
  expect(ending.still).toBeNull();
  // It does come to an end with one that stays, and with one that is always started again.
  expect(slowly(() => [program(10, 1, marked)]).still?.why).toBe(
    "will not end",
  );
  let pid = 1_000;
  const again = slowly(() => [program(++pid, 1, marked)]);
  expect(again.still?.why).toBe("will not end");
  expect(again.looks).toBeLessThan(6);
});

test("a first look that takes long does not count: whatever it finds is asked before it is killed", () => {
  const signals: string[] = [];
  let looks = 0;
  const leftovers = createLeftovers(places, {
    platform: "linux",
    self: SELF,
    askedMs: 20,
    clearMs: 40,
    look: () => {
      if (++looks === 1) Bun.sleepSync(80);
      return signals.length ? [me] : [me, program(10, 1, marked)];
    },
    kill: (_pid, signal) => signals.push(signal),
  });
  expect(leftovers.clear(folders)).toBeNull();
  expect(signals).toEqual(["SIGTERM"]);
});

test("what works in these folders and may be the person's own is named, not ended", () => {
  const tmux = program(9, 1, { name: "tmux: server", cwd: () => homedir() });
  const cases: Record<string, Partial<RunningProgram>> = {
    "by where it works": { cwd: () => workspaceDir },
    "in a folder below": { cwd: () => join(workspaceDir, "a", "b") },
    "in what another account put away": {
      cwd: () => join(dataDir, "runner-accounts", "x", "runner-workspace"),
    },
    "by what it was started with": {
      args: `sh -c while :; do date >> "${workspaceDir}/late.txt"; done`,
      cwd: () => "/",
    },
    "with its environment hidden": { env: null, cwd: () => workspaceDir },
  };
  for (const [name, more] of Object.entries(cases)) {
    const { ended, clear } = among([
      me,
      tmux,
      program(10, 9, { name: "sh", ...more }),
    ]);
    expect(clear(), name).toEqual({
      why: "works here",
      programs: ["sh（进程号 10，由 tmux: server 打开）"],
    });
    expect(ended, name).toEqual([]);
  }

  const elsewhere = among([
    me,
    tmux,
    // Beside them: the device app itself, and names that only begin or end the same.
    program(10, 1, { cwd: () => dataDir, args: `app --data-dir ${dataDir}` }),
    program(11, 9, {
      cwd: () => `${workspaceDir}-old`,
      args: `cat ${workspaceDir}-old/a /mnt${workspaceDir}/a`,
    }),
    program(12, 9, { cwd: () => null }),
  ]);
  expect(elsewhere.clear()).toBeNull();
  expect(elsewhere.ended).toEqual([]);
});

test("one that is just ending is waited for", () => {
  let looks = 0;
  const leftovers = createLeftovers(places, {
    platform: "linux",
    self: SELF,
    askedMs: 5,
    clearMs: 5_000,
    look: () => [
      me,
      ...(++looks < 4 ? [program(10, 1, { cwd: () => workspaceDir })] : []),
    ],
  });
  expect(leftovers.clear(folders)).toBeNull();
  expect(looks).toBe(4);
});

test("this runner, what it has running and what it was started from are left alone", () => {
  const { ended, clear } = among([
    program(10, 1, { env: { mark, home: workspaceDir } }),
    program(400, 10, { cwd: () => workspaceDir }),
    program(SELF, 400, { env: { mark, home: workspaceDir } }),
    program(501, SELF, marked),
    program(502, 501, { cwd: () => workspaceDir }),
    program(503, 10),
  ]);
  expect(clear()).toBeNull();
  expect(ended).toEqual([503]);
});

test("one whose environment nobody may see is a coworker's only in these folders and with nobody above it", () => {
  const hidden = (pid: number, parent: number, cwd: string | null) =>
    program(pid, parent, { env: null, cwd: () => cwd });
  const { ended, clear } = among([
    me,
    hidden(10, 1, workspaceDir),
    hidden(11, 10, "/"),
    hidden(30, 1, "/"),
    hidden(31, 1, null),
    hidden(32, 1, `${workspaceDir}-of-another`),
    // On Linux whoever is left alone goes to the person's own systemd.
    program(40, 1, { name: "systemd" }),
    hidden(41, 40, workspaceDir),
  ]);
  expect(clear()).toBeNull();
  expect(ended.sort()).toEqual([10, 11, 41]);
});

test("a workspace that is the owner's own home folder makes nothing of theirs a coworker's", () => {
  const ended: number[] = [];
  createLeftovers(
    { dataDir, workspaceDir: homedir() },
    {
      platform: "linux",
      self: SELF,
      clearMs: 60,
      look: () => [me, program(10, 1), program(11, 10)],
      kill: (pid) => ended.push(pid),
    },
  ).clear(folders);
  expect(ended).toEqual([]);
});

test("when nobody can say what is running, it is not taken for nothing", () => {
  const unknown: StillHere = { why: "cannot tell", programs: [] };
  const looking = (look: () => RunningProgram[]) =>
    createLeftovers(places, {
      platform: "linux",
      self: SELF,
      clearMs: 60,
      look,
    }).clear(folders);
  expect(
    looking(() => {
      throw new Error("no such list");
    }),
  ).toEqual(unknown);
  // An empty list, or one that was cut short: this process itself is not on it.
  expect(looking(() => [])).toEqual(unknown);
  expect(looking(() => [program(10, 1)])).toEqual(unknown);
  const cannotSayWhere = () => {
    throw new Error("lsof timed out");
  };
  expect(looking(() => [me, program(10, 1, { cwd: cannotSayWhere })])).toEqual(
    unknown,
  );
  // It is asked again, and what it says then counts.
  let looks = 0;
  expect(
    looking(() => {
      if (++looks === 1) throw new Error("busy");
      return [me];
    }),
  ).toBeNull();
});

test("on Windows nothing is looked for: the device app's job object ended it, and what is in use cannot be moved", () => {
  const { clear } = createLeftovers(places, {
    platform: "win32",
    look: () => {
      throw new Error("not asked");
    },
  });
  expect(clear(folders)).toBeNull();
});

test("the mark tells one data directory from another and does not say where it is", () => {
  expect(mark).toMatch(/^[0-9a-f]{32}$/);
  const other = join(scratch, "other");
  mkdirSync(other);
  expect(
    createLeftovers({ dataDir: other, workspaceDir }).mark[STARTED_FOR],
  ).not.toBe(mark);
});

test("macOS: the environment is read from behind the arguments, and the arguments without it", () => {
  let asked = 0;
  const rows: [head: string, command: string, env: string][] = [
    [
      "  10     1   501 Ss  ",
      "tmux new-session -d",
      ` TERM=xterm HOME=${workspaceDir} PATH=/usr/bin ${STARTED_FOR}=${mark}`,
    ],
    ["  11    10   501 S+  ", "/bin/zsh", ""],
    ["  12     1   501 S   ", "/bin/sh -c while :; do echo x; done", ""],
    ["  13     1   501 S   ", "/usr/libexec/trustd --agent", ""],
    ["  15     1     0 Ss  ", "/usr/sbin/syslogd", ""],
    ["  16     1   501 Z   ", "(sh)", ""],
    // Opened in that folder once, and somewhere else by now.
    [
      "  17     1   501 S   ",
      "node server.js",
      ` PATH=/usr/bin OLDPWD=${workspaceDir} HOME=/Users/me`,
    ],
    [" 500     1   501 S   ", "runner", " PATH=/usr/bin HOME=/Users/me"],
  ];
  const programs = readMacOSPrograms(
    {
      plain: rows.map(([head, command]) => `${head}${command}\n`).join(""),
      withEnv: rows
        .map(([head, command, env]) => `${head}${command}${env}\n`)
        .join(""),
    },
    501,
    () => {
      asked += 1;
      return readCwds(`p12\nfcwd\nn${workspaceDir}\np17\nfcwd\nn/\n`);
    },
  );
  expect(programs.map(({ pid }) => pid)).toEqual([10, 11, 12, 13, 17, SELF]);
  expect(programs[0]?.env).toEqual({ mark, home: workspaceDir });
  expect(programs[1]?.env).toBeNull();
  expect(programs[4]?.env).toEqual({ mark: null, home: "/Users/me" });
  expect(programs[4]?.args).toBe("node server.js");
  expect(programs.map((one) => one.cwd?.() ?? null)).toEqual([
    ...[null, null, workspaceDir, null, "/", null],
  ]);
  // One look answers for all of them.
  expect(asked).toBe(1);

  const { ended, clear } = among(programs);
  expect(clear()).toBeNull();
  expect(ended.sort()).toEqual([10, 11, 12]);
});

test("the system's own list has this process on it, and where it works", () => {
  if (process.platform === "win32") return;
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    `const { createLeftovers } = await import(${JSON.stringify(join(import.meta.dir, "../src/leftovers.ts"))});
     const began = Date.now();
     const still = createLeftovers(${JSON.stringify(places)}).clear(${JSON.stringify(folders)});
     console.log(JSON.stringify({ still, quick: Date.now() - began < 4_000 }));`,
  ]);
  expect(child.stderr.toString()).toBe("");
  expect(JSON.parse(child.stdout.toString())).toEqual({
    still: null,
    quick: true,
  });
});
