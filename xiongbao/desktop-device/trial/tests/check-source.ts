/**
 * The trial's source shares nothing with the installed device app.
 *
 *   bun test ./desktop-device/trial/tests/check-source.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { note } from "../build";
import { applyChange, CHANGES, derive, withoutTests } from "../derive";

const DEVICE = join(import.meta.dir, "..", "..");
// Written out, not taken from derive.ts: a change of one of these there has to be noticed here.
const PRODUCT = "熊宝数字员工 设备端（试用版）";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

let out = "";

function* files(folder: string, skip: RegExp): Generator<string> {
  for (const name of readdirSync(folder)) {
    if (skip.test(name)) continue;
    const path = join(folder, name);
    if (statSync(path).isDirectory()) yield* files(path, skip);
    else yield path;
  }
}

/** Every file of the device app's source, with its content's hash. */
function deviceApp(): Map<string, string> {
  const skip = /^(trial|node_modules|target|gen|binaries)$/;
  return new Map(
    [...files(DEVICE, skip)].map((path) => [
      path,
      Bun.hash(readFileSync(path)).toString(),
    ]),
  );
}

const read = (...path: string[]) => readFileSync(join(out, ...path), "utf8");
/** A Rust file's code: no comments, which name the installed app freely. */
const code = (name: string) =>
  read("src-tauri", "src", name).replace(/^\s*\/\/.*$/gm, "");
const sources = () => readdirSync(join(out, "src-tauri", "src"));

let before = new Map<string, string>();
beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "trial-derive-"));
  before = deviceApp();
  derive(out, COMMIT);
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("the trial", () => {
  test("is a program of its own", () => {
    const config = JSON.parse(read("src-tauri", "tauri.conf.json"));
    expect(config).toMatchObject({
      identifier: "com.xiongbao.trial",
      productName: PRODUCT,
      mainBinaryName: "xiongbao-trial",
      bundle: { active: false },
      plugins: { "xiongbao-device-server": { url: "http://localhost:3775" } },
    });
    expect(Object.keys(config.plugins)).toEqual(["xiongbao-device-server"]);
    expect(config.app.windows).toHaveLength(1);
    expect(config.app.windows[0]).toMatchObject({
      title: PRODUCT,
      create: false,
    });
    // Tauri merges a configuration named for the platform by itself: there must be no other.
    expect(
      readdirSync(join(out, "src-tauri")).filter((name) =>
        /conf\.json$/.test(name),
      ),
    ).toEqual(["tauri.conf.json"]);
    expect(code("main.rs")).toContain(`const PRODUCT: &str = "${PRODUCT}";`);
    expect(code("sidecar.rs")).toContain(
      'pub const SIDECAR: &str = "xiongbao-trial-runner";',
    );
    for (const name of ["Cargo.toml", "Cargo.lock"]) {
      expect(read("src-tauri", name)).toContain('name = "xiongbao-trial"');
      expect(read("src-tauri", name)).not.toContain('"xiongbao-device"');
    }
  });

  test("uses the installed app's name only in what it says to the server and its page", () => {
    const uses = sources().flatMap((name) =>
      [...code(name).matchAll(/[\w/]*xiongbao-(?:device|runner)[\w{}-]*/g)].map(
        ([use]) => `${name}: ${use}`,
      ),
    );
    expect(uses.sort()).toEqual(
      [
        "connect.rs: xiongbao-device-server",
        "connect.rs: xiongbao-device",
        "main.rs: xiongbao-device",
        // Looked for beside the trial, to stay out of the installed app's folder.
        "trial.rs: xiongbao-device",
        "update.rs: xiongbao-device-update",
        "update.rs: xiongbao-device_{version}_",
        "workspace.rs: /__xiongbao-device",
        "workspace.rs: xiongbao-device",
        "workspace.rs: xiongbao-device-declined",
      ].sort(),
    );
    for (const name of sources())
      if (name !== "trial.rs")
        expect(code(name), name).not.toContain("com.xiongbao.device");
    // There to stay out of a folder of that name, and nothing else.
    expect(code("trial.rs").match(/INSTALLED_DATA\b.*/g)).toEqual([
      'INSTALLED_DATA: &str = "com.xiongbao.device";',
      "INSTALLED_DATA))",
    ]);
  });

  test("keeps nothing under the account's application data and asks for no such folder", () => {
    for (const name of sources())
      for (const place of [
        /\bapp_(data|local_data|log|config|cache)_dir\(\)/,
        /\.(data|local_data|config|cache|home|document|download|desktop|temp)_dir\(\)/,
        /temp_dir\(\)/,
        // Read, that is: a program may be given a home of its own.
        /\b(env|var|var_os)\("(LOCALAPPDATA|APPDATA|USERPROFILE|HOME|TEMP|TMP)"\)/,
      ]) {
        const found = code(name)
          // Unit tests of what is left keep their scratch files in the system's own place.
          .replace(/\n#\[cfg\(test\)\][\s\S]*$/, "")
          // Where Chrome and Edge are looked for on a Mac.
          .replace('env("HOME")', "")
          .match(place);
        expect(found?.[0], `${name} ${place}`).toBeUndefined();
      }
    const main = code("main.rs");
    expect(main).toContain("let data = trial::data_dir()?;");
    expect(main).toContain('data.join("logs").join("runner.log")');
    // Every window is made in trial.rs, which gives it the trial's own profile.
    for (const name of sources())
      if (name !== "trial.rs")
        expect(code(name), name).not.toMatch(/Webview(Window)?Builder::/);
    expect(code("trial.rs").match(/WebviewWindowBuilder::\w+/g)).toEqual([
      "WebviewWindowBuilder::new",
      "WebviewWindowBuilder::from_config",
    ]);
  });

  test("writes no registry, starts at no login and has no updater", () => {
    for (const name of sources())
      expect(code(name), name).not.toMatch(
        /Reg(Set|Create|Delete|Open)\w*|HKEY_|CurrentVersion/,
      );
    expect(code("autostart.rs")).not.toMatch(/windows|LaunchAgents|\.config/);
    const main = code("main.rs");
    expect(main).toContain(
      "let update_settings: Option<update::Settings> = None;",
    );
    expect(main).not.toContain("Settings::from_config(");
  });

  test("starts its folder check before anything else", () => {
    expect(code("main.rs")).toMatch(/\nfn main\(\) \{\s*trial::begin\(\);/);
  });

  test("says in its window what it is, and from which commit", () => {
    const page = read("ui", "index.html");
    expect(page).toContain(`<title>${PRODUCT}</title>`);
    expect(page).toContain('id="trial-quit"');
    expect(page).toContain(COMMIT);
    expect(page).not.toMatch(/@\w+@/);
    expect(page).not.toContain("bot.example.com");
  });

  test("does not say that it connects when the computer starts", async () => {
    const { connectScope, lasts } = await import(join(out, "ui", "start.js"));
    for (const said of [
      lasts(false, false),
      lasts(true, false),
      lasts(true, true),
    ]) {
      expect(said).toStartWith("试用版开着的时候有效，退出就断开。");
      expect(said).not.toContain("开机");
    }
    for (const where of ["cloud", "device", undefined])
      expect(connectScope(where).join()).not.toMatch(/窗口|命令|网页/);
  });

  test("speaks of no apps and no browser where it says what stays with an account", async () => {
    const { describeStanding, describeWhose } = await import(
      join(out, "ui", "start.js")
    );
    const { COMES_BACK, forgetWarning } = await import(
      join(out, "ui", "pairing.js")
    );
    const { describeHeldFolders } = await import(join(out, "ui", "folders.js"));
    const account = { id: "u1", name: "小王", email: "" };
    const said = ["other", "unsure"].flatMap((standing) => [
      describeStanding(standing, "online", { comesBack: true }).warning,
      describeWhose({ prompt: { account, standing } }).warning,
    ]);
    for (const warning of [said[0], said[2]]) {
      expect(warning).toContain("别的账号在这里添加过的文件夹不会给这个账号用");
      expect(warning).toEndWith(COMES_BACK);
    }
    expect(COMES_BACK).toContain("它的文件夹和工作文件都会恢复");
    said.push(
      forgetWarning(true, true),
      describeHeldFolders({ folders: 1, apps: 0, files: true }),
    );
    for (const line of said) {
      expect(line).toContain("文件");
      expect(line).not.toMatch(/应用|浏览器/);
    }
  });

  test("comes with a note Notepad reads, naming the whole commit", () => {
    const text = note("0.0.1", COMMIT);
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain(`提交：${COMMIT}\r\n`);
    expect(text.replaceAll("\r\n", "")).not.toContain("\n");
  });

  test("leaves out the device app's unit tests, which are about the device app", () => {
    for (const name of sources())
      if (name !== "trial.rs")
        expect(code(name), name).not.toMatch(/#\[test\]/);
    expect(
      withoutTests("a.rs", "fn a() {}\n\n#[cfg(test)]\nmod tests {\n}\n"),
    ).toBe("fn a() {}\n\n");
    expect(() =>
      withoutTests("a.rs", "\n#[cfg(test)]\nmod tests {\n}\nfn late() {}\n"),
    ).toThrow("follows");
  });
});

describe("the device app", () => {
  test("is only read", () => {
    expect(deviceApp()).toEqual(before);
  });

  test("breaks the trial's build when it changes where the trial does", () => {
    const [first] = CHANGES;
    if (!first) throw new Error("no changes");
    expect(() => applyChange("something else", first)).toThrow("0 times");
    expect(() => applyChange(`${first.find}\n${first.find}`, first)).toThrow(
      "2 times",
    );
  });
});
