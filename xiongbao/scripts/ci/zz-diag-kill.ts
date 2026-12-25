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
import { realpathSync } from "node:fs";
const me = Bun.spawnSync(["whoami", "/user", "/fo", "csv", "/nh"]).stdout.toString().match(/S-1-[0-9-]+/)?.[0];
const icacls = (...a: string[]) => {
  const p = Bun.spawnSync(["icacls", ...a]);
  return `${p.exitCode} ${p.stdout.toString().trim()}${p.stderr.toString().trim()}`;
};
const long = realpathSync.native(tmpdir());
for (const [name, base] of [["short temp", tmpdir()], ["long temp", long], ["LocalAppData", process.env.LOCALAPPDATA ?? long], ["home", process.env.USERPROFILE ?? long], ["D", process.env.RUNNER_TEMP ?? long]]) {
  const parent = mkdtempSync(join(base ?? long, "acl-"));
  const at = (n: string) => { const d = join(parent, n); mkdirSync(d); return d; };
  const one = at("one");
  await secureWindowsStateDir(one);
  const only = at("only-inheritance");
  const o1 = icacls(only, "/inheritance:r");
  const two = at("two-calls");
  icacls(two, "/inheritance:r");
  icacls(two, "/grant:r", `*${me}:(OI)(CI)F`);
  const swapped = at("grant-first");
  icacls(swapped, "/grant:r", `*${me}:(OI)(CI)F`, "/inheritance:r");
  const twice = at("twice");
  await secureWindowsStateDir(twice);
  await secureWindowsStateDir(twice);
  say({ name, parent, before: acl(parent), client: acl(one), onlyInheritance: acl(only), o1, twoCalls: acl(two), grantFirst: acl(swapped), twice: acl(twice) });
}
process.exit(0);
