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
console.log(native());
console.log("LIST", JSON.stringify(list().map((w) => [w.app_name, w.title, w.is_focused, w.minimized, w.bounds])));
await focus("already in front");
await window.minimize();
await focus("minimized, nothing else");

const place = [40, 150, 700, 250];
for (const kinds of ["topmost,noactivate", "topmost,noactivate,framed", "topmost,noactivate,tool", "topmost,noactivate,layered", "topmost,noactivate,layered,transparent", "topmost,noactivate,layered,transparent,clear", "topmost,noactivate,layered,transparent,tool", "topmost,noactivate,cloaked", "topmost,framed", "noactivate", "framed"])
  for (const title of ["a cover", ""]) {
    if (title === "" && !/^topmost,noactivate(,layered,transparent)?$/.test(kinds)) continue;
    const child = await cover(kinds, place, title);
    const all = list();
    const mine = all.findIndex((w) => w.id === id);
    const theirs = all.findIndex((w) => w.app_name.toLowerCase().startsWith("cover"));
    console.log(`COVER ${kinds} title='${title}' | listed at ${theirs}, target at ${mine}, target focused=${all[mine]?.is_focused} | ${JSON.stringify(all[theirs] ?? null)}`);
    await focus(`under ${kinds} '${title}'`);
    const after = list();
    console.log(`  then: cover at ${after.findIndex((w) => w.app_name.toLowerCase().startsWith("cover"))}, target at ${after.findIndex((w) => w.id === id)}, focused=${after.find((w) => w.id === id)?.is_focused}`);
    await window.minimize();
    await focus(`minimized, with ${kinds} '${title}'`);
    child.kill();
    await Bun.sleep(300);
  }

console.log(native("200000"));
for (const minimized of [false, true])
  for (const kinds of ["framed,click", "framed,click,typing", "framed,click,topmost"]) {
    if (minimized) await window.minimize();
    const child = await cover(kinds, [500, 300, 500, 400], "a person's window");
    await focus(`${minimized ? "minimized" : "behind"}, foreground lock on, person in ${kinds}`);
    await focus("the same, once more");
    child.kill();
    await Bun.sleep(300);
  }
console.log(native());
window.close();
process.exit(0);
