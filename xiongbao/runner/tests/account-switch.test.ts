/**
 * One computer, one account after another: what the first one shared stays the first one's.
 *
 * The runner itself (`src/index.ts`, its own process, its own data directory) against a deployment of
 * several accounts. What a person added while the computer was connected to their account, and what
 * their coworkers wrote here, is never reported to, read by or removed for another account, and is
 * there again, with nothing to confirm, when their account comes back.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fakeDeployment, type Result } from "./fixtures/fake-deployment";
import { removeScratch } from "./fixtures/scratch";

const RUNNER = resolve(import.meta.dir, "../src/index.ts");
const scratch = mkdtempSync(join(tmpdir(), "account-switch-"));
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => removeScratch(scratch));

/** For a command that is the same in PowerShell and in bash: writes a line where it runs, then waits. */
const SLOW = join(scratch, "slow.js");
writeFileSync(
  SLOW,
  'require("node:fs").appendFileSync("ran.txt", "ran\\n"); setTimeout(() => {}, 30_000);',
);

type Folder = { ref: string; name: string; path: string; mode?: string };
type Reply = {
  ok: boolean;
  error?: string;
  roots?: Folder[];
  apps?: { ref: string; name: string }[];
  root?: Folder;
  held?: { folders: number; apps: number; files: boolean; place?: string };
};

/** A computer with its own data directory, and two folders of the people who use it. */
function computer(options?: Parameters<typeof fakeDeployment>[0]) {
  const base = mkdtempSync(join(scratch, "pc-"));
  const data = join(base, "data");
  const server = fakeDeployment(options);
  cleanups.push(server.stop);
  const folder = (name: string, text: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "note.txt"), text);
    return path;
  };
  let running: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  const spawn = (args: string[]) =>
    Bun.spawn(["bun", RUNNER, "--data-dir", data, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
    const child = running;
    running = undefined;
    if (!child) return "";
    child.kill(signal);
    await child.exited;
    return (
      (await new Response(child.stdout).text()) +
      (await new Response(child.stderr).text())
    );
  };
  cleanups.push(() => stop());
  /** What happens while the running runner does not get to do anything. */
  const pause = async (meanwhile: () => Promise<void>) => {
    running?.kill("SIGSTOP");
    try {
      await meanwhile();
    } finally {
      running?.kill("SIGCONT");
    }
  };
  /** Starts the runner, with a code when it is to be paired, and waits until this person hears it. */
  const start = async (person: string, code?: string) => {
    await stop();
    const heard = server.beats.length;
    const child = spawn([
      "--server",
      server.url,
      "--name",
      "pc",
      "--interval",
      "5",
      ...(code ? ["--pair", code] : []),
    ]);
    running = child;
    const until = Date.now() + 15_000;
    while (!server.beats.slice(heard).some((beat) => beat.person === person)) {
      if (child.exitCode !== null || Date.now() > until)
        throw new Error(`${person} never heard the computer: ${await stop()}`);
      await Bun.sleep(25);
    }
  };
  const command = async (...args: string[]): Promise<Reply> => {
    const child = spawn(args);
    await child.exited;
    return JSON.parse(await new Response(child.stdout).text());
  };
  /** What this person's account was told last. */
  const told = (person: string) => {
    const beat = server.beats.findLast((one) => one.person === person);
    return {
      folders: beat?.roots.map((root) => root.name) ?? [],
      apps: beat?.apps.map((app) => app.name) ?? [],
    };
  };
  let asked = 0;
  const ask = (
    person: string,
    action: string,
    payload: unknown,
    key = `ask-${++asked}`,
  ): Promise<Result> => server.send(person, key, action, payload);
  return {
    data,
    server,
    spawn,
    folder,
    start,
    stop,
    pause,
    command,
    told,
    ask,
    pair: (person: string) => start(person, server.code(person)),
    addFolder: async (name: string, path: string, mode = "read") => {
      const reply = await command(
        "--add-root",
        `${name}=${path}`,
        "--root-mode",
        mode,
      );
      expect(reply.error).toBeUndefined();
      return reply.root as Folder;
    },
    addApp: async (name: string) => {
      const reply = await command(
        "--add-app",
        JSON.stringify({ kind: "http", name, url: "http://127.0.0.1:9/mcp" }),
      );
      expect(reply.error).toBeUndefined();
    },
    folders: async () =>
      (await command("--list-roots")).roots?.map((root) => root.name),
    apps: async () =>
      (await command("--list-apps")).apps?.map((app) => app.name),
  };
}

const NOTHING = { folders: [], apps: [] };

/** Makes what the connected account has impossible to put away, as an open file does on Windows. */
function inTheWay(pc: { data: string }) {
  const { id } = JSON.parse(
    readFileSync(join(pc.data, "runner-account.json"), "utf8"),
  );
  const box = join(pc.data, "runner-accounts", id);
  rmSync(box, { recursive: true, force: true });
  writeFileSync(box, "");
  return () => rmSync(box);
}

/** Waits for `condition`, and says what never happened when it does not. */
async function until(what: string, condition: () => unknown, ms = 15_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await Bun.sleep(25);
  }
}

/** 甲's computer: a folder to write in, an app, and a file a coworker of 甲's wrote. */
async function jias(options?: Parameters<typeof fakeDeployment>[0]) {
  const pc = computer(options);
  await pc.pair("jia");
  const contracts = pc.folder("contracts", "甲的合同内容");
  const shared = await pc.addFolder("合同", contracts, "write");
  await pc.addApp("甲的邮箱");
  expect(
    await pc.ask(
      "jia",
      "files.write",
      { path: "work.txt", contents: "甲的工作文件" },
      "jia-wrote",
    ),
  ).toMatchObject({ ok: true });
  expect(
    await pc.ask("jia", "files.read", { path: "work.txt" }, "jia-read"),
  ).toMatchObject({ ok: true });
  return { ...pc, contracts, shared };
}

/** Everything below the data directory whose text holds `text`, so nothing of the kind was deleted. */
function holds(directory: string, text: string): boolean {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).some(
    (entry) =>
      entry.isFile() &&
      readFileSync(join(entry.parentPath, entry.name), "utf8").includes(text),
  );
}

test("another account gets nothing the first one shared: not in the report, the window, by reference, or in the work folder", async () => {
  const pc = await jias();
  await pc.start("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });

  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  expect(await pc.folders()).toEqual([]);
  expect(await pc.apps()).toEqual([]);

  const root = pc.shared.ref;
  const read = await pc.ask("yi", "files.read", { root, path: "note.txt" });
  expect(read.ok).toBe(false);
  expect(JSON.stringify(read)).not.toContain("甲的合同内容");
  for (const [action, payload] of [
    ["files.list", { root }],
    ["files.write", { root, path: "yi.txt", contents: "乙", writable: true }],
    ["exec", { root, command: "echo yi > yi.txt", writable: true }],
  ] as const)
    expect((await pc.ask("yi", action, payload)).ok, action).toBe(false);
  // Not to be taken off by another account either.
  expect((await pc.command("--remove-root", root)).ok).toBe(false);
  expect(await pc.ask("yi", "roots.forget", { ref: root })).toMatchObject({
    output: { removed: false },
  });

  expect(await pc.ask("yi", "files.list", {})).toMatchObject({
    ok: true,
    output: { entries: [] },
  });
  expect((await pc.ask("yi", "files.read", { path: "work.txt" })).ok).toBe(
    false,
  );

  // Nothing was deleted, and nothing was changed in the folder itself.
  expect(readdirSync(pc.contracts)).toEqual(["note.txt"]);
  expect(readFileSync(join(pc.contracts, "note.txt"), "utf8")).toBe(
    "甲的合同内容",
  );
  expect(holds(pc.data, "甲的工作文件")).toBe(true);
}, 60_000);

test("it stays that way after a restart, and going back needs nothing chosen again", async () => {
  const pc = await jias();
  await pc.pair("yi");
  await pc.start("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  expect((await pc.ask("yi", "files.read", { path: "work.txt" })).ok).toBe(
    false,
  );
  // The same names, chosen by 乙: they do not meet 甲's.
  const own = await pc.addFolder("合同", pc.folder("yi", "乙的合同内容"));
  await pc.addApp("甲的邮箱");
  await pc.ask("yi", "files.write", { path: "work.txt", contents: "乙的" });
  await pc.start("yi");
  expect(pc.told("yi")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
  expect(
    await pc.ask("yi", "files.read", { root: own.ref, path: "note.txt" }),
  ).toMatchObject({ output: { text: "乙的合同内容" } });

  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
  expect((await pc.command("--list-roots")).roots).toEqual([
    expect.objectContaining({ ref: pc.shared.ref, path: pc.shared.path }),
  ]);
  expect(
    await pc.ask("jia", "files.read", {
      root: pc.shared.ref,
      path: "note.txt",
    }),
  ).toMatchObject({ output: { text: "甲的合同内容" } });
  expect(await pc.ask("jia", "files.read", { path: "work.txt" })).toMatchObject(
    { output: { text: "甲的工作文件" } },
  );
  expect(
    (await pc.ask("jia", "files.read", { root: own.ref, path: "note.txt" })).ok,
  ).toBe(false);

  await pc.pair("yi");
  expect((await pc.command("--list-roots")).roots?.[0]?.ref).toBe(own.ref);
  expect(await pc.ask("yi", "files.read", { path: "work.txt" })).toMatchObject({
    output: { text: "乙的" },
  });
}, 90_000);

test("the same account keeps everything when it connects again, also after it removed the computer", async () => {
  const pc = await jias();
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
  pc.server.remove("jia");
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
  expect(
    await pc.ask("jia", "files.read", {
      root: pc.shared.ref,
      path: "note.txt",
    }),
  ).toMatchObject({ ok: true });
  expect(await pc.ask("jia", "files.read", { path: "work.txt" })).toMatchObject(
    { output: { text: "甲的工作文件" } },
  );
}, 60_000);

test("a runner that was left running for the first account ends before the computer moves to another", async () => {
  const pc = await jias();
  const second = pc.spawn([
    ...["--server", pc.server.url, "--name", "pc", "--interval", "5"],
    ...["--pair", pc.server.code("yi")],
  ]);
  cleanups.push(async () => {
    second.kill();
    await second.exited;
  });
  await until("乙 is connected", () => pc.server.online("yi"));
  // It was gone by then, and so was everything of 甲's.
  expect(pc.server.online("jia")).toBe(false);
  expect(pc.told("yi")).toEqual(NOTHING);
  await pc.addFolder("乙的", pc.folder("yi", "乙的内容"));
  expect(await pc.stop()).toContain("另一个设备端要用这台电脑上的文件");
  expect(await pc.folders()).toEqual(["乙的"]);
}, 60_000);

test("a runner that starts while the computer is being connected to another account goes on for that one", async () => {
  let accepted: (() => unknown) | undefined;
  const pc = await jias({ accepted: () => accepted?.() });
  await pc.stop();
  const args = ["--server", pc.server.url, "--name", "pc", "--interval", "5"];
  let late: ReturnType<typeof pc.spawn> | undefined;
  // It was started for 甲, and waits its turn while 乙's code is taken.
  accepted = () => {
    late = pc.spawn(args);
    return until("it waits", () =>
      existsSync(join(pc.data, "runner-accounts", "leave")),
    );
  };
  const pairing = pc.spawn([...args, "--pair", pc.server.code("yi")]);
  cleanups.push(async () => {
    for (const child of [pairing, late]) child?.kill();
    await Promise.all([pairing.exited, late?.exited]);
  });
  await pairing.exited;
  await until("乙 is connected", () => pc.server.online("yi"));
  expect(late?.exitCode).toBeNull();
  expect(pc.told("yi")).toEqual(NOTHING);
  expect(pc.server.online("jia")).toBe(false);
}, 60_000);

test("a runner that is stopped while it waits for another one leaves nothing that ends a later one", async () => {
  if (process.platform === "win32") return; // Ended from outside there, it is not told so.
  const pc = await jias();
  // The one that serves does not get to answer.
  await pc.pause(async () => {
    const waiting = pc.spawn([
      ...["--server", pc.server.url, "--name", "pc", "--interval", "5"],
    ]);
    const leave = join(pc.data, "runner-accounts", "leave");
    await until("it waits", () => existsSync(leave));
    waiting.kill();
    await waiting.exited;
    expect(existsSync(leave)).toBe(false);
  });
  await Bun.sleep(2_500);
  expect(pc.server.online("jia")).toBe(true);
}, 60_000);

test("a code that is refused beside a running runner: it says that one was stopped for it", async () => {
  const pc = await jias();
  const second = pc.spawn([
    ...["--server", pc.server.url, "--name", "pc", "--interval", "5"],
    ...["--pair", "WRONG123"],
  ]);
  await second.exited;
  const said = await new Response(second.stderr).text();
  expect(said).toContain("原来在运行的设备端已经停下");
  expect(said).toContain("该配对码无效");
  expect(said).toContain("runner: not paired, the one before: untouched");
  await pc.start("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
}, 60_000);

/** A runner of a version from before: it has the journal open, and cannot be asked to end. */
async function olderRunner(pc: { data: string }) {
  const old = Bun.spawn(
    [
      "bun",
      "-e",
      `const { Database } = require("bun:sqlite");
       globalThis.journal = new Database(process.argv[1]);
       journal.exec("PRAGMA journal_mode=WAL");
       journal.query("SELECT count(*) FROM actions").get();
       console.log("runs");
       setInterval(() => journal.query("SELECT 1").get(), 1000);`,
      join(pc.data, "runner-state.json.actions.sqlite"),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  cleanups.push(() => old.kill());
  await old.stdout.getReader().read();
  return old;
}

test("a runner of a version from before that still runs: nothing changes hands, and the code is not spent", async () => {
  const pc = await jias();
  await pc.stop();
  // It cannot be asked to end, and would go on reading whatever lies here as 甲's.
  const old = await olderRunner(pc);
  const asked = pc.server.registered.length;
  const code = pc.server.code("yi");
  await expect(pc.start("yi", code)).rejects.toThrow("还有另一个设备端在运行");
  expect(pc.server.registered).toHaveLength(asked);
  expect(await pc.folders()).toEqual(["合同"]);
  old.kill();
  await old.exited;
  await pc.start("yi", code);
  expect(pc.told("yi")).toEqual(NOTHING);
}, 60_000);

test("a runner that was stopped for a pairing is spoken of whatever then went wrong, with a way on when its token is over", async () => {
  const args = ["--name", "pc", "--interval", "5"];
  // One of this version ends, and one of an older version stays.
  const first = await jias();
  await olderRunner(first);
  const refused = first.spawn([
    ...["--server", first.server.url, ...args],
    ...["--pair", first.server.code("yi")],
  ]);
  await refused.exited;
  const said = await new Response(refused.stderr).text();
  expect(said).toContain("原来在运行的设备端已经停下");
  expect(said).toContain("还有另一个设备端在运行");

  // The code was taken, so the token before is over, and the new one could not be written down.
  let accepted: (() => unknown) | undefined;
  const second = await jias({ accepted: () => accepted?.() });
  accepted = () => {
    const state = join(second.data, "runner-state.json");
    rmSync(state);
    mkdirSync(join(state, "in the way"), { recursive: true });
  };
  const lost = second.spawn([
    ...["--server", second.server.url, ...args],
    ...["--pair", second.server.code("jia")],
  ]);
  expect(await lost.exited).not.toBe(0);
  const over = await new Response(lost.stderr).text();
  expect(over).toContain("还是连不上，就再连接一次");
  expect(over).toContain("runner: not paired, the one before: ended");
}, 60_000);

test("a runner that starts while the computer is being connected to another server says which one it is connected to", async () => {
  const pc = await jias();
  await pc.stop();
  const args = ["--name", "pc", "--interval", "5"];
  let late: ReturnType<typeof pc.spawn> | undefined;
  const other = fakeDeployment({
    accepted: () => {
      late = pc.spawn(["--server", pc.server.url, ...args]);
      return until("it waits", () =>
        existsSync(join(pc.data, "runner-accounts", "leave")),
      );
    },
  });
  cleanups.push(other.stop);
  const pairing = pc.spawn([
    ...["--server", other.url, ...args],
    ...["--pair", other.code("yi")],
  ]);
  cleanups.push(async () => {
    for (const child of [pairing, late]) child?.kill();
    await Promise.all([pairing.exited, late?.exited]);
  });
  await pairing.exited;
  expect(await late?.exited).toBe(2);
  expect(await new Response(late?.stderr as ReadableStream).text()).toContain(
    `already paired to ${other.url}`,
  );
  expect(pc.server.online("jia")).toBe(false);
}, 60_000);

// Ctrl-C, a service manager, a closed terminal and Ctrl-\.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const)
  test(`what a command left running does not work on in the next account's folder, after ${signal}`, async () => {
    if (process.platform === "win32") return; // The device app's job object ends it there.
    const pc = await jias();
    const late = join(pc.data, "runner-workspace", "late.txt");
    const command =
      "nohup sh -c 'while :; do echo 甲 >> \"$HOME/late.txt\"; sleep 0.1; done' >/dev/null 2>&1 &";
    expect(await pc.ask("jia", "exec", { command })).toMatchObject({
      ok: true,
    });
    await until("it runs on its own", () => existsSync(late));
    await pc.stop(signal);
    await pc.pair("yi");
    await Bun.sleep(1_000);
    expect(existsSync(late)).toBe(false);
    expect(await pc.ask("yi", "files.list", {})).toMatchObject({
      output: { entries: [] },
    });
  }, 60_000);

test("a runner started to outlive its terminal does", async () => {
  if (process.platform === "win32") return;
  const pc = await jias();
  await pc.stop();
  await until("the one before is gone", () => !pc.server.online("jia"));
  const child = Bun.spawn(
    [
      ...["nohup", "bun", RUNNER, "--data-dir", pc.data],
      ...["--server", pc.server.url, "--name", "pc", "--interval", "5"],
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  cleanups.push(async () => {
    child.kill();
    await child.exited;
  });
  await until("甲 is connected", () => pc.server.online("jia"));
  child.kill("SIGHUP");
  await Bun.sleep(1_000);
  expect(child.exitCode).toBeNull();
  expect(await pc.ask("jia", "files.list", {})).toMatchObject({ ok: true });
}, 60_000);

test("a runner left running for an account whose computer was removed ends too, with what it was running", async () => {
  if (process.platform === "win32") return; // The device app's job object ends what it ran there.
  const pc = await jias();
  const ran = join(pc.data, "runner-workspace", "late.txt");
  const answer = pc
    .ask("jia", "exec", {
      command: 'while :; do echo 甲 >> "$HOME/late.txt"; sleep 0.1; done',
    })
    .then(() => "answered");
  await until("the command runs", () => existsSync(ran));
  // Nothing reaches this runner any more: it hears no frame and sends no beat.
  pc.server.remove("jia");
  await until("the computer is gone", () => !pc.server.online("jia"));
  const second = pc.spawn([
    ...["--server", pc.server.url, "--name", "pc", "--interval", "5"],
    ...["--pair", pc.server.code("yi")],
  ]);
  cleanups.push(async () => {
    second.kill();
    await second.exited;
  });
  await until("乙 is connected", () => pc.server.online("yi"));
  // Not a line of it reached what is 乙's.
  await Bun.sleep(3_000);
  expect(existsSync(ran)).toBe(false);
  expect(await Promise.race([answer, "nobody was told"])).toBe(
    "nobody was told",
  );
  expect(await pc.stop()).toContain("另一个设备端要用这台电脑上的文件");
}, 60_000);

/**
 * Leaves the command that starts it at once, as tmux, a daemon or `setsid` does, and goes on by itself:
 * a line each 50 ms, by the full path, so it follows nobody when folders are moved. `late.pid` is its
 * own number. As Bun, and as a program of the system itself, whose environment macOS shows nobody.
 */
const DAEMON = join(scratch, "daemon.js");
writeFileSync(
  DAEMON,
  `const fs = require("node:fs"), path = require("node:path");
const [mode, folder = process.cwd()] = process.argv.slice(2);
if (mode === "start") {
  const { spawn } = require("node:child_process");
  spawn(process.execPath, [__filename, "work", folder], { detached: true, stdio: "ignore" }).unref();
} else {
  fs.writeFileSync(path.join(folder, "late.pid"), String(process.pid));
  process.on("SIGTERM", () => {
    fs.writeFileSync(path.join(folder, "saved.txt"), "存好了");
    process.exit();
  });
  setInterval(() => fs.appendFileSync(path.join(folder, "late.txt"), "甲的订单\\n"), 50);
}`,
);
const DAEMONS = {
  "a program of its own": `"${process.execPath}" "${DAEMON}" start`,
  "a shell of the system": `perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec "/bin/sh", "-c", q(echo $$ > "$PWD/late.pid"; while :; do echo 甲的订单 >> "$PWD/late.txt"; sleep 0.05; done)' > /dev/null 2>&1 < /dev/null &`,
};
/** One that has ended and was not collected yet still has its number. */
const isAlive = (pid: number) =>
  /^[^Z\s]/.test(
    Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString(),
  );

for (const [kind, command] of Object.entries(DAEMONS))
  for (const end of ["as it should", "killed"] as const)
    test(`what left its command behind does not go on into the next account's folder: ${kind}, the runner ended ${end}`, async () => {
      if (process.platform === "win32") return; // The device app's job object ends what it ran there.
      const pc = await jias();
      const workspace = join(pc.data, "runner-workspace");
      expect(await pc.ask("jia", "exec", { command })).toMatchObject({
        ok: true,
      });
      await until("it goes on", () => existsSync(join(workspace, "late.txt")));
      const pid = Number(readFileSync(join(workspace, "late.pid"), "utf8"));
      cleanups.push(() => {
        if (isAlive(pid)) process.kill(pid, "SIGKILL");
      });

      await pc.stop(end === "killed" ? "SIGKILL" : undefined);
      // The device app was restarted, or updated: it may be a document opened for the person.
      await pc.start("jia");
      await pc.stop();
      expect(isAlive(pid)).toBe(true);
      await pc.pair("yi");
      expect(isAlive(pid)).toBe(false);
      await Bun.sleep(300);
      expect(await pc.ask("yi", "files.list", {})).toMatchObject({
        ok: true,
        output: { entries: [] },
      });
      // What it wrote until then is 甲's, and is there again.
      await pc.pair("jia");
      expect(await pc.ask("jia", "files.read", { path: "late.txt" })).toEqual(
        expect.objectContaining({ ok: true }),
      );
    }, 60_000);

test("what a coworker left running in a shared folder ends with the account too", async () => {
  if (process.platform === "win32") return;
  const pc = await jias();
  await pc.ask("jia", "exec", {
    root: pc.shared.ref,
    writable: true,
    command: DAEMONS["a program of its own"],
  });
  await until("it goes on", () => existsSync(join(pc.contracts, "late.txt")));
  const pid = Number(readFileSync(join(pc.contracts, "late.pid"), "utf8"));
  cleanups.push(() => {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  await pc.stop("SIGKILL");
  await pc.pair("yi");
  expect(isAlive(pid)).toBe(false);
  // It was asked to end, not cut off.
  expect(existsSync(join(pc.contracts, "saved.txt"))).toBe(true);
}, 60_000);

test("a program that nobody can tell from the person's own keeps the computer where it is, and is not ended", async () => {
  if (process.platform === "win32") return; // Windows does not move a folder that somebody works in.
  const pc = await jias();
  const workspace = join(pc.data, "runner-workspace");
  await pc.ask("jia", "files.write", { path: "order.txt", contents: "甲的" });
  // What a coworker starts through a terminal the person had open (`tmux new-session`) is that
  // terminal's: its environment is the person's, and only where it works says anything.
  const own = Bun.spawn([process.execPath, DAEMON, "work"], {
    cwd: workspace,
    stdin: "ignore",
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  cleanups.push(() => own.kill());
  await until("it goes on", () => existsSync(join(workspace, "late.txt")));
  await pc.stop();
  const code = pc.server.code("yi");
  await expect(pc.start("yi", code)).rejects.toThrow(
    new RegExp(`文件和账号都没有变。正在运行的是：.*进程号 ${own.pid}`),
  );
  expect(own.exitCode).toBeNull();
  // The account it is connected to goes on beside it, also with a new code.
  await pc.start("jia");
  await pc.pair("jia");
  await pc.stop();

  own.kill();
  await own.exited;
  // The code is still good, and nothing of 甲's is there.
  await pc.start("yi", code);
  expect(await pc.ask("yi", "files.list", {})).toMatchObject({
    ok: true,
    output: { entries: [] },
  });
}, 60_000);

test("a command that was cut off by the end of the runner is not written down as done", async () => {
  const pc = await jias();
  const workspace = join(pc.data, "runner-workspace");
  const work = { command: `bun "${DAEMON}" work` };
  void pc.ask("jia", "exec", work, "job-1");
  await until("it runs", () => existsSync(join(workspace, "late.txt")));
  if (process.platform === "win32") {
    // Nothing ends it here: that is the device app's job object. So nothing changes hands either.
    await pc.stop();
    const code = pc.server.code("yi");
    await expect(pc.start("yi", code)).rejects.toThrow("文件和账号都没有变");
    process.kill(Number(readFileSync(join(workspace, "late.pid"), "utf8")));
    await pc.start("yi", code);
  } else await pc.pair("yi");
  await pc.pair("jia");
  expect(await pc.ask("jia", "exec", work, "job-1")).toMatchObject({
    ok: false,
    outcomeUnknown: true,
  });
}, 60_000);

test("another account's record cannot be read: a third one is refused before its code is spent, and told which file", async () => {
  const pc = await jias();
  await pc.pair("yi");
  const boxes = join(pc.data, "runner-accounts");
  const [note = ""] = readdirSync(boxes)
    .map((box) => join(boxes, box, "runner-account.json"))
    .filter(existsSync);
  // A folder in its place is there and cannot be read, for whoever asks.
  renameSync(note, `${note}.kept`);
  mkdirSync(note);
  await pc.stop();
  const code = pc.server.code("bing");
  await expect(pc.start("bing", code)).rejects.toThrow(note);
  await pc.start("yi");
  rmdirSync(note);
  renameSync(`${note}.kept`, note);
  // Still good, and good for one account only.
  await pc.start("bing", code);
  expect(pc.told("bing")).toEqual(NOTHING);
}, 60_000);

test("files in use, and the same account connects again: nothing has to be moved, so it does", async () => {
  const pc = await jias();
  await pc.stop();
  const closed = inTheWay(pc);
  pc.server.remove("jia");
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
  closed();
}, 60_000);

test("another account's note cannot be read: the connected one starts and connects again all the same", async () => {
  const pc = await jias();
  await pc.pair("yi");
  await pc.stop();
  const box = readdirSync(join(pc.data, "runner-accounts"))
    .map((name) => join(pc.data, "runner-accounts", name))
    .find((path) => existsSync(join(path, "runner-account.json")));
  const note = join(String(box), "runner-account.json");
  renameSync(note, `${note}.kept`);
  mkdirSync(note);
  await pc.start("yi");
  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  await pc.stop();
  rmdirSync(note);
  renameSync(`${note}.kept`, note);
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
}, 60_000);

test("files in use: the code is not spent, and the same one works once they are closed", async () => {
  const pc = await jias();
  await pc.stop();
  const closed = inTheWay(pc);
  const code = pc.server.code("yi");
  await expect(pc.start("yi", code)).rejects.toThrow("文件和账号都没有变");
  await pc.start("jia");
  expect(pc.told("jia").folders).toEqual(["合同"]);
  closed();
  await pc.start("yi", code);
  expect(pc.told("yi")).toEqual(NOTHING);
}, 60_000);

test("files opened between asking and moving: it says the code is spent, and nothing is given or lost", async () => {
  let open: (() => void) | undefined;
  const pc = await jias({ accepted: () => open?.() });
  let closed = () => {};
  open = () => {
    closed = inTheWay(pc);
  };
  const failed = await pc.pair("yi").catch(String);
  // The code was somebody else's, so the token from before is still good.
  expect(failed).toContain("runner: not paired, the one before: kept");
  expect(failed).toContain("再连接一次。");
  // Read by a person who may have pressed a button and never saw a code.
  expect(failed).not.toContain("配对码");
  open = undefined;
  await pc.start("jia");
  expect(pc.told("jia").folders).toEqual(["合同"]);
  closed();
  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
}, 60_000);

test("a pairing that got no answer says so, and that nobody can tell what became of the one before", async () => {
  let instead: Response | undefined;
  const pc = await jias({ accepted: () => instead });
  // It took the code, and what stands before it lost the answer.
  instead = new Response("Bad gateway", { status: 502 });
  const failed = await pc.pair("yi").catch(String);
  expect(failed).toContain("runner: not paired, the one before: unsure");
  expect(failed).toContain("服务器没有答复");

  // One that is not there took nothing.
  const { url } = pc.server;
  pc.server.stop();
  const gone = pc.spawn([
    ...["--server", url, "--name", "pc", "--interval", "5"],
    ...["--pair", "ANY12345"],
  ]);
  expect(await gone.exited).not.toBe(0);
  const said = await new Response(gone.stderr).text();
  expect(said).toContain("runner: not paired, the one before: untouched");
  expect(said).toContain("连不上服务器");
}, 60_000);

test("a server that does not say whose the code was leaves open what became of the one before", async () => {
  let accepted: (() => unknown) | undefined;
  const pc = await jias({ names: false, accepted: () => accepted?.() });
  accepted = () => inTheWay(pc);
  const failed = await pc.pair("yi").catch(String);
  expect(failed).toContain("runner: not paired, the one before: unsure");
}, 60_000);

test("a code that is refused changes nothing", async () => {
  const pc = await jias();
  const before = await pc.command("--list-roots");
  await expect(pc.start("yi", "WRONG123")).rejects.toThrow("该配对码无效");
  expect(await pc.command("--list-roots")).toEqual(before);
  await pc.start("jia");
  expect(pc.told("jia")).toEqual({ folders: ["合同"], apps: ["甲的邮箱"] });
}, 60_000);

test("what was taken back stays taken back: a removed folder does not return with its account", async () => {
  const pc = await jias();
  expect((await pc.command("--remove-root", pc.shared.ref)).ok).toBe(true);
  const read = () =>
    pc.ask("jia", "files.read", { root: pc.shared.ref, path: "note.txt" });
  expect((await read()).ok).toBe(false);
  await pc.pair("yi");
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual({ folders: [], apps: ["甲的邮箱"] });
  expect((await read()).ok).toBe(false);
}, 60_000);

test("a removed computer answers nobody until it is connected again", async () => {
  const pc = await jias();
  await pc.stop();
  pc.server.remove("jia");
  const heard = pc.server.beats.length;
  await expect(
    Promise.race([
      pc.start("jia"),
      Bun.sleep(2_500).then(() => Promise.reject(new Error("still refused"))),
    ]),
  ).rejects.toThrow("still refused");
  expect(pc.server.beats.length).toBe(heard);
  await pc.stop();
}, 60_000);

test("an action one account asked for is neither answered to nor run for another, and not run twice when it returns", async () => {
  const pc = await jias();
  const count = join(pc.contracts, "ran.txt");
  const slow = {
    root: pc.shared.ref,
    command: `bun '${SLOW}'`,
    writable: true,
  };
  void pc.server.send("jia", "jia-slow", "exec", slow);
  while (!existsSync(count)) await Bun.sleep(25);
  // Cut off while it runs, as switching accounts does.
  await pc.pair("yi");

  // The very same requests, from the other account: no answer of 甲's, and nothing done.
  const replay = await pc.ask(
    "yi",
    "files.read",
    { path: "work.txt" },
    "jia-read",
  );
  expect(replay.ok).toBe(false);
  expect(JSON.stringify(replay)).not.toContain("甲的工作文件");
  expect((await pc.ask("yi", "exec", slow, "jia-slow")).ok).toBe(false);

  await pc.pair("jia");
  expect(await pc.ask("jia", "exec", slow, "jia-slow")).toMatchObject({
    ok: false,
    outcomeUnknown: true,
  });
  expect(readFileSync(count, "utf8")).toBe("ran\n");
  // What had finished is still answered from the record.
  expect(
    await pc.ask("jia", "files.read", { path: "work.txt" }, "jia-read"),
  ).toMatchObject({ output: { text: "甲的工作文件" } });
}, 90_000);

// --- a computer that comes from the version before ---

/** The data directory as the version before leaves it: one list for whoever is connected. */
function left(
  pc: ReturnType<typeof computer>,
  folders: { name: string; path: string }[],
) {
  mkdirSync(join(pc.data, "runner-workspace"), { recursive: true });
  const journal = new Database(
    join(pc.data, "runner-state.json.actions.sqlite"),
    { create: true },
  );
  journal.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS actions (scope TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT, PRIMARY KEY(scope, key));",
  );
  journal.close();
  writeFileSync(
    join(pc.data, "runner-roots.json"),
    JSON.stringify({
      roots: folders.map(({ name, path }, index) => ({
        ref: `fld_${String(index).padStart(22, "A")}`,
        name,
        path,
        addedAt: new Date().toISOString(),
      })),
    }),
  );
  writeFileSync(
    join(pc.data, "runner-apps.json"),
    JSON.stringify({
      apps: [
        {
          ref: `app_${"A".repeat(22)}`,
          name: "以前的邮箱",
          kind: "http",
          url: "http://127.0.0.1:9/mcp",
          enabled: true,
        },
      ],
    }),
  );
  writeFileSync(join(pc.data, "runner-workspace", "work.txt"), "以前的文件");
}

/** Pairs as the version before did: the same file, written over in place. */
async function pairedBefore(pc: ReturnType<typeof computer>, person: string) {
  const file = join(pc.data, "runner-state.json");
  mkdirSync(pc.data, { recursive: true });
  const answer = await fetch(`${pc.server.url}/api/runner/register`, {
    method: "POST",
    body: JSON.stringify({ code: pc.server.code(person), deviceId: "old-pc" }),
  });
  const { token } = (await answer.json()) as { token: string };
  writeFileSync(
    file,
    JSON.stringify({ deviceId: "old-pc", token, server: pc.server.url }),
  );
}

test("updating the app keeps what a computer that was only ever connected once has shared", async () => {
  const pc = computer();
  await pairedBefore(pc, "jia");
  await Bun.sleep(1_100);
  left(pc, [{ name: "旧合同", path: pc.folder("old", "旧合同内容") }]);
  await pc.start("jia");
  expect(pc.told("jia")).toEqual({
    folders: ["旧合同"],
    apps: ["以前的邮箱"],
  });
  expect(await pc.ask("jia", "files.read", { path: "work.txt" })).toMatchObject(
    { output: { text: "以前的文件" } },
  );
  expect((await pc.command("--list-roots")).held).toBeUndefined();

  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  expect((await pc.ask("yi", "files.read", { path: "work.txt" })).ok).toBe(
    false,
  );
  await pc.pair("jia");
  expect(pc.told("jia").folders).toEqual(["旧合同"]);
}, 90_000);

test("updating a computer that was moved between accounts before: nobody is given anything, and it says how much there was", async () => {
  const pc = computer();
  await pairedBefore(pc, "jia");
  await Bun.sleep(1_300);
  await pairedBefore(pc, "yi");
  await Bun.sleep(1_100);
  left(pc, [
    { name: "甲留下的", path: pc.folder("jia-old", "甲的旧内容") },
    { name: "乙加的", path: pc.folder("yi-old", "乙的旧内容") },
  ]);
  const held = {
    ...{ folders: 2, apps: 1, files: true },
    place: join(pc.data, "runner-accounts"),
  };
  // Asked before the runner has run, as the window may.
  expect(await pc.command("--list-roots")).toEqual({
    ok: true,
    roots: [],
    held,
  });
  await pc.start("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  expect((await pc.ask("yi", "files.read", { path: "work.txt" })).ok).toBe(
    false,
  );
  // 乙 chooses again, and is reminded of what is still to choose by every answer.
  const again = await pc.addFolder("乙加的", pc.folder("yi-old", "乙的旧内容"));
  const apps = { folders: 0, apps: 1, files: false };
  for (const args of [
    ["--list-roots"],
    ["--remove-root", again.ref],
    ["--list-apps"],
  ])
    expect((await pc.command(...args)).held, args[0]).toEqual(apps);
  await pc.addApp("乙的邮箱");
  expect((await pc.command("--disable-app", "乙的邮箱")).held).toBeUndefined();
  // Nobody is guessed to be the owner: 甲 chooses again too, and is told so. And nothing was deleted.
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual(NOTHING);
  expect((await pc.command("--list-roots")).held).toEqual(held);
  expect(holds(pc.data, "以前的文件")).toBe(true);
  expect(holds(pc.data, "甲留下的")).toBe(true);
  expect(existsSync(join(pc.data, "..", "jia-old", "note.txt"))).toBe(true);
}, 90_000);

test("updating a computer that was paired twice, and connecting it again first: it says how much there was", async () => {
  const pc = computer();
  await pairedBefore(pc, "jia");
  await Bun.sleep(1_300);
  await pairedBefore(pc, "jia");
  await Bun.sleep(1_100);
  left(pc, [{ name: "旧合同", path: pc.folder("old", "旧合同内容") }]);
  const held = { folders: 1, apps: 1, files: true };
  await pc.pair("jia");
  expect((await pc.command("--list-roots")).held).toMatchObject(held);
  await pc.pair("jia");
  expect((await pc.command("--list-apps")).held).toMatchObject(held);
}, 60_000);

test("a start that finds files in use goes on by itself once they are closed", async () => {
  const pc = await jias();
  const token = join(pc.data, "runner-state.json");
  const jia = readFileSync(token, "utf8");
  await pc.pair("yi");
  await pc.stop();
  // The computer went off when 乙's things were out and the token was still 甲's.
  writeFileSync(token, jia);
  const closed = inTheWay(pc);
  const started = pc.start("jia");
  await Bun.sleep(3_000);
  closed();
  await started;
  expect(pc.told("jia").folders).toEqual(["合同"]);
}, 60_000);

test("going back to the version before, connecting it to another account there, and updating again gives that account nothing", async () => {
  const pc = await jias();
  await pc.stop();
  // The version before knows nothing of accounts: it only writes the new token over the old one.
  await Bun.sleep(1_300);
  await pairedBefore(pc, "yi");
  await pc.start("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  expect(await pc.apps()).toEqual([]);
  expect((await pc.ask("yi", "files.read", { path: "work.txt" })).ok).toBe(
    false,
  );
}, 60_000);

test("a computer whose token is gone gives what it holds to nobody new", async () => {
  const pc = await jias();
  await pc.stop();
  rmSync(join(pc.data, "runner-state.json"));
  // Told, rather than shown an empty list: the token may only be kept elsewhere (`--state`).
  for (const args of [["--list-roots"], ["--list-apps"]]) {
    const reply = await pc.command(...args);
    expect(reply.ok, args[0]).toBe(false);
    expect(reply.error, args[0]).toContain("--state");
  }
  expect(
    (await pc.command("--add-root", `乙=${pc.folder("yi", "乙")}`)).ok,
  ).toBe(false);
  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  await pc.pair("jia");
  expect(pc.told("jia").folders).toEqual(["合同"]);
}, 60_000);

test("a server that does not say whose computer it is: every pairing starts empty, and the next one after it was updated does not", async () => {
  const pc = await jias({ names: false });
  await pc.pair("jia");
  expect(pc.told("jia")).toEqual(NOTHING);
  await pc.addFolder("再加一次", pc.contracts);
  pc.server.learnsNames();
  // Told on the next connection, without pairing.
  await pc.start("jia");
  // Written down once the server answered, and on Windows a stop does not wait for that.
  await until(
    "the runner wrote down whose computer it is",
    () =>
      JSON.parse(readFileSync(join(pc.data, "runner-account.json"), "utf8"))
        .account === "id-jia",
  );
  expect(pc.told("jia").folders).toEqual(["再加一次"]);
  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
  await pc.pair("jia");
  expect(pc.told("jia").folders).toEqual(["再加一次"]);
}, 90_000);

test("a folder added before any account was ever connected goes to the first one, and only to that one", async () => {
  const pc = computer();
  await pc.addFolder("先加的", pc.folder("first", "先加的内容"));
  await pc.pair("jia");
  expect(pc.told("jia").folders).toEqual(["先加的"]);
  await pc.pair("yi");
  expect(pc.told("yi")).toEqual(NOTHING);
}, 60_000);
