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

// 1. Whose entries are on a state directory: as made, and as the client protects it.
import { mkdirSync } from "node:fs";
import { secureWindowsStateDir } from "../../runner/src/desktop/agent-desktop";
const acl = (dir: string) => {
  const p = Bun.spawnSync(["powershell", "-NoProfile", "-Command",
    `$a=[System.IO.Directory]::GetAccessControl($env:D); "me=$([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) protected=$($a.AreAccessRulesProtected) sddl=$($a.Sddl)"`],
    { env: { ...process.env, D: dir } });
  return p.stdout.toString().trim() + p.stderr.toString().trim().slice(0, 300);
};
for (const base of [tmpdir(), process.env.RUNNER_TEMP ?? tmpdir()]) {
  const parent = mkdtempSync(join(base, "acl-"));
  say({ aclOf: "mkdtemp", base, acl: acl(parent) });
  const plain = join(parent, "plain");
  mkdirSync(plain);
  say({ aclOf: "mkdir", acl: acl(plain) });
  const strict = join(parent, "strict");
  mkdirSync(strict, { mode: 0o700 });
  say({ aclOf: "mkdir 0700", acl: acl(strict) });
  await secureWindowsStateDir(strict);
  say({ aclOf: "mkdir 0700, secured", acl: acl(strict) });
  await secureWindowsStateDir(plain);
  say({ aclOf: "mkdir, secured", acl: acl(plain) });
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
// Ordinary commands: what is left under any agent-desktop after it exited?
const timed: Record<string, string> = {};
for (const [name, args] of Object.entries({
  "list-displays": ["list-displays"],
  snapshot: ["snapshot", "--window-id", w?.id ?? "", "--compact", "--max-depth", "20"],
  focus: ["focus-window", "--window-id", w?.id ?? ""],
  "launch charmap": ["launch", "charmap.exe"],
  "launch mspaint": ["launch", "mspaint.exe"],
  "launch write": ["launch", "wordpad.exe"],
  "clipboard-get": ["clipboard-get"],
})) {
  const from = performance.now();
  const r = await cli.run(args, { timeoutMs: 20_000 }).then(() => "ok", (e: Error & { code?: string }) => `${e.code} ${e.message}`);
  timed[name] = `${r} ${Math.round(performance.now() - from)} ms`;
}
await Bun.sleep(1000);
say({ commands: timed, leftUnderAgentDesktop: procs().filter((p) => pids.includes(p.ParentProcessId)).map((p) => p.Name) });
const t = performance.now();
await cli.run(["list-windows"]);
say({ nextCommandAfterKill: Math.round(performance.now() - t) });
await cli.close();
const left = procs().filter((p) => /agent-desktop/i.test(p.Name));
say({ agentDesktopLeft: left });

process.exit(0);
