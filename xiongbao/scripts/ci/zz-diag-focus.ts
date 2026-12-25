// Temporary: what makes agent-desktop's focus-window fail, and which windows it lists above another.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openTestWindow } from "../desktop-acceptance/window.ts";

const [helper, outArg] = process.argv.slice(2) as [string, string];
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
for (const name of ["cover", "native"]) {
  const made = spawnSync(csc, ["/nologo", name === "cover" ? "/target:winexe" : "/target:exe", "/codepage:65001", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", `/out:${join(out, `${name}.exe`)}`, join(import.meta.dir, `zz-diag-${name}.cs`)], { encoding: "utf8" });
  if (made.status !== 0) throw new Error(made.stdout + made.stderr);
}
const native = (...args: string[]) => spawnSync(join(out, "native.exe"), args, { encoding: "utf8" }).stdout.trimEnd();
type W = { id: string; title: string; is_focused: boolean; app_name: string; bounds: unknown; visible: boolean; minimized: boolean };
const ad = (...args: string[]) => {
  const from = Date.now();
  const ran = spawnSync(helper, args, { encoding: "utf8", env: { ...process.env, AGENT_DESKTOP_HOME: join(out, "home") } });
  let said: { ok?: boolean; data?: unknown; error?: unknown } = {};
  try { said = JSON.parse(ran.stdout); } catch { said = { error: ran.stdout + ran.stderr }; }
  return { ms: Date.now() - from, exit: ran.status, ...said };
};
const window = await openTestWindow(out, join(out, "saved.txt"));
const list = () => ad("list-windows").data as W[];
const target = () => list().find((w) => w.title === "桌面验收测试窗口") as W;
const id = target().id;
const cover = async (kinds: string, at: number[], title: string) => {
  const child = spawn(join(out, "cover.exe"), [kinds, ...at.map(String), title], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => child.stdout.once("data", r));
  await Bun.sleep(700);
  return child;
};
const focus = async (label: string) => {
  const before = await window.state();
  const done = ad("focus-window", "--window-id", id);
  const at: string[] = [];
  for (const ms of [0, 300, 1000]) { await Bun.sleep(ms); const s = await window.state(); at.push(`${s.inFront ? "front" : s.front}${s.minimized ? " minimized" : ""}`); }
  console.log(`FOCUS ${label} | before: ${before.inFront ? "front" : before.front}${before.minimized ? " minimized" : ""} | ${done.ms} ms ok=${done.ok} ${JSON.stringify(done.error ?? (done.data as { focused: W }).focused.is_focused)} | after: ${at.join(" / ")}`);
};
const times = async (label: string) => {
  const ms = [1, 2, 3].map(() => ad("list-windows").ms);
  console.log(`LISTING ${label} | ${ms.join(" ")} ms, version alone ${ad("version").ms} ms, windows ${list().length}, processes ${spawnSync("powershell", ["-NoProfile", "-Command", "(Get-Process).Count"], { encoding: "utf8" }).stdout.trim()}`);
  for (const minimized of [false, true]) {
    if (minimized) await window.minimize();
    await focus(`${label}${minimized ? ", minimized" : ""}`);
  }
};
await times("plain");
for (const kinds of ["framed,noactivate,hung", "framed,noactivate,hung,topmost"]) {
  const child = await cover(kinds, [500, 300, 300, 200], "hung");
  await Bun.sleep(6000);
  await times(kinds);
  child.kill();
}
const windows = [];
for (const more of [20, 40, 80]) {
  const child = spawn(join(out, "cover.exe"), ["framed,noactivate", "600", "400", "200", "100", "many", String(more)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => child.stdout.once("data", r));
  windows.push(child);
  await Bun.sleep(4000);
  await times(`${more} more windows`);
}
const idle = [];
for (const more of [100, 100]) {
  for (let i = 0; i < more; i++) idle.push(spawn("waitfor.exe", [`never${idle.length}`, "/t", "900"], { stdio: "ignore", windowsHide: true }));
  await Bun.sleep(8000);
  await times(`and ${idle.length} more programs`);
}
for (const child of windows) child.kill();
await Bun.sleep(1000);
await times(`only the ${idle.length} programs`);
for (const child of idle) child.kill();
console.log(native());
window.close();
process.exit(0);
