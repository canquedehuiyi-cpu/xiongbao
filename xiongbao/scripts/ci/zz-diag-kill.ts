// TEMPORARY diagnostic, removed before merge: how a killed agent-desktop ends on Windows.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentDesktopCli } from "../../runner/src/desktop/agent-desktop";

const helper = process.argv[2] ?? "";
const FAKE = join(import.meta.dir, "../../runner/tests/fixtures/fake-agent-desktop.ts");
const say = (o: unknown) => console.log(JSON.stringify(o));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const procs = () => {
  const p = Bun.spawnSync([
    "powershell", "-NoProfile", "-Command",
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress",
  ]);
  return JSON.parse(p.stdout.toString()) as { ProcessId: number; ParentProcessId: number; Name: string }[];
};
const under = (all: ReturnType<typeof procs>, pid: number): string[] =>
  all.filter((p) => p.ParentProcessId === pid && p.ProcessId !== pid)
    .flatMap((p) => [`${p.Name}:${p.ProcessId}`, ...under(all, p.ProcessId)]);
const goneAfter = async (pid: number, cap = 20_000) => {
  const t = performance.now();
  while (alive(pid)) {
    if (performance.now() - t > cap) return -1;
    await Bun.sleep(5);
  }
  return Math.round(performance.now() - t);
};
const root = mkdtempSync(join(tmpdir(), "diag-"));
const pids: number[] = [];
const spawn = ((cmd: string[], o: object) => {
  const c = Bun.spawn(cmd, o as never) as unknown as { pid: number };
  pids.push(c.pid);
  return c;
}) as unknown as typeof Bun.spawn;

// 1. What the fake answers here, asked raw: with a child, with a held pipe, detached.
for (const [name, script, detached] of [
  ["plain", {}, false],
  ["plain detached", {}, true],
  ["spawnChild", { commands: { "list-windows": { spawnChild: true } } }, false],
  ["holdPipe", { commands: { "list-windows": { holdPipe: true } } }, false],
] as const) {
  const log = join(root, `${name}.jsonl`);
  writeFileSync(log, "");
  const c = Bun.spawn(["bun", FAKE, "list-windows"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, detached,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TEMP: process.env.TEMP ?? "",
      FAKE_AD_SCRIPT: JSON.stringify(script), FAKE_AD_LOG: log },
  });
  const r = await Promise.race([
    Promise.all([c.exited, new Response(c.stdout).text(), new Response(c.stderr).text()]),
    Bun.sleep(4000).then(() => ["still running or pipe held", c.exitCode, ""]),
  ]);
  say({ raw: name, code: r[0], out: String(r[1]).slice(0, 200), err: String(r[2]).slice(-600), log: readFileSync(log, "utf8").slice(0, 200) });
}

// 2. The real binary: killed by a timeout and by an abort while it waits.
const cli = createAgentDesktopCli({ binary: helper, stateDir: join(root, "state"), spawn });
Bun.spawn(["notepad.exe"]);
await Bun.sleep(3000);
const windows = (await cli.run(["list-windows"])) as { id: string; title: string; app_name: string }[];
say({ windows: windows.map((w) => `${w.id} ${w.app_name} ${w.title}`) });
const w = windows.find((x) => /notepad/i.test(`${x.app_name} ${x.title}`)) ?? windows[0];
const wait = ["snapshot", "--window-id", w?.id ?? "", "--compact", "--max-depth", "20", "--wait-for", ":no such text zz", "--wait-timeout", "25000"];
for (const how of ["timeout", "abort", "timeout", "abort"]) {
  const controller = new AbortController();
  const p = cli
    .run(wait, how === "timeout" ? { timeoutMs: 6000 } : { signal: controller.signal, timeoutMs: 60_000 })
    .then(() => "answered", (e: Error & { code?: string }) => `${e.name} ${e.code ?? ""} ${e.message}`);
  await Bun.sleep(3000);
  const pid = pids.at(-1) ?? 0;
  const children = under(procs(), pid);
  const before = alive(pid);
  if (how === "abort") controller.abort();
  const result = await p;
  say({ real: how, result, pid, aliveBefore: before, children, goneAfterMs: await goneAfter(pid) });
}
const t = performance.now();
await cli.run(["list-windows"]);
say({ nextCommandAfterKill: Math.round(performance.now() - t) });
// 3. Who is the parent of an app that agent-desktop launches?
const launch = await cli.run(["launch", "mspaint.exe"]).catch((e: Error & { code?: string }) => `${e.code} ${e.message}`);
const launcher = pids.at(-1) ?? 0;
await Bun.sleep(1500);
say({ launch: JSON.stringify(launch).slice(0, 300), launcher, launcherAlive: alive(launcher), paint: procs().filter((p) => /paint/i.test(p.Name)) });
await cli.close();
const left = procs().filter((p) => /agent-desktop/i.test(p.Name));
say({ agentDesktopLeft: left });

// 4. A child of the child: killed with it, and when its parent has already gone.
const HOLD = "setTimeout(() => {}, 60000)";
for (const [parentExits, detached] of [[false, false], [true, false], [true, true]] as const) {
  const code = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HOLD)}], { stdio: ["ignore", "inherit", "ignore"], detached: ${detached} }); require("node:fs").writeFileSync(process.env.PIDFILE, String(c.pid)); ${parentExits ? "c.unref();" : ""}`;
  const pidfile = join(root, `pid-${parentExits}-${detached}`);
  const made: number[] = [];
  const c2 = createAgentDesktopCli({
    binary: "x", stateDir: join(root, `s-${parentExits}-${detached}`),
    spawn: ((cmd: string[], o: { env: object }) => {
      const real = cmd[1] === "version"
        ? [process.execPath, FAKE, "version"]
        : [process.execPath, "-e", code];
      const c = Bun.spawn(real, { ...o, env: { ...o.env, PIDFILE: pidfile, FAKE_AD_SCRIPT: "{}" } } as never);
      made.push(c.pid);
      return c;
    }) as unknown as typeof Bun.spawn,
  });
  const r = await c2.run(["list-windows"], { timeoutMs: 4000 }).then(() => "answered", (e: Error & { code?: string }) => `${e.code}`);
  const parent = made.at(-1) ?? 0;
  const grandchild = Number(readFileSync(pidfile, "utf8"));
  say({ tree: parentExits ? "parent already exited, grandchild holds the pipe" : "parent running", detached, result: r,
    parentGoneAfterMs: await goneAfter(parent, 5000), grandchildGoneAfterMs: await goneAfter(grandchild, 8000) });
}
process.exit(0);
