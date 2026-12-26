/**
 * The trial device app's source, made from the device app's own (see README.md).
 *
 * THE DEVICE APP IS READ HERE AND NEVER WRITTEN. The trial is a second program that runs beside the
 * installed one in the same Windows account, and what separates the two (where it keeps things, what it
 * may talk to) is not something the shipped app should carry a switch for. So the shell and its page are
 * copied into `target/`, which is not committed, and changed there.
 *
 * EVERY CHANGE NAMES THE TEXT IT REPLACES AND HOW OFTEN IT IS THERE, and the derivation stops when that
 * is not so. A change to the device app that touches one of these places therefore breaks the trial's
 * build, where somebody looks, instead of quietly shipping a trial that writes where the app does.
 */
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const TRIAL = import.meta.dir;
const DEVICE = join(TRIAL, "..");
/** Written whole on every derivation, never committed. */
export const BUILD = join(TRIAL, "target");

export const IDENTIFIER = "com.xiongbao.trial";
export const PRODUCT = "熊宝数字员工 设备端（试用版）";
export const APP = "xiongbao-trial";
export const RUNNER = "xiongbao-trial-runner";
/** In the window's note, where `derive` puts the commit the trial is made from. */
const COMMIT = "@COMMIT@";
const SHORT_COMMIT = "@SHORT_COMMIT@";
/** Where `scripts/ci/trial-server.ts` listens. */
export const SERVER = "http://localhost:3775";

type Change = {
  /** Under `desktop-device/`. */
  file: string;
  find: string;
  put: string;
  /** How often `find` is in the file. */
  times?: number;
};

const main = "src-tauri/src/main.rs";
const page = "ui/index.html";

export const CHANGES: readonly Change[] = [
  // --- a program of its own ---
  {
    file: "src-tauri/Cargo.toml",
    find: 'name = "xiongbao-device"',
    put: `name = "${APP}"`,
  },
  {
    file: "src-tauri/Cargo.lock",
    find: 'name = "xiongbao-device"',
    put: `name = "${APP}"`,
  },
  // For the box that says why it cannot run (trial.rs `tell`).
  {
    file: "src-tauri/Cargo.toml",
    find: '  "Win32_System_Threading",\n',
    put: '  "Win32_System_Threading",\n  "Win32_UI_WindowsAndMessaging",\n',
  },
  {
    file: main,
    find: "mod sidecar;\nmod supervise;\n",
    put: "mod sidecar;\nmod supervise;\nmod trial;\n",
  },
  {
    file: main,
    find: "//! 熊宝数字员工 设备端: a tray app",
    // What the trial leaves out is left in the shell, unused.
    put: "#![allow(dead_code, unused_imports)]\n\n//! 熊宝数字员工 设备端: a tray app",
  },
  {
    file: main,
    find: 'const PRODUCT: &str = "熊宝数字员工 设备端";',
    put: `const PRODUCT: &str = "${PRODUCT}";`,
  },
  {
    file: main,
    find: "fn main() {\n",
    put: "fn main() {\n    trial::begin();\n",
  },
  {
    file: "src-tauri/src/workspace.rs",
    find: 'pub const TITLE: &str = "熊宝数字员工";',
    put: 'pub const TITLE: &str = "熊宝数字员工（试用版）";',
  },
  {
    file: "src-tauri/src/sidecar.rs",
    find: 'pub const SIDECAR: &str = if cfg!(windows) {\n    "xiongbao-device-runner"\n} else {\n    "xiongbao-runner"\n};',
    put: `pub const SIDECAR: &str = "${RUNNER}";`,
  },

  // --- its files in its own folder ---
  {
    file: main,
    find: "let data = app.path().app_data_dir()?;",
    put: "let data = trial::data_dir()?;\n            trial::make_main_window(app.handle())?;",
  },
  {
    file: main,
    find: 'let log = app\n                .path()\n                .app_log_dir()\n                .unwrap_or_else(|_| data.join("logs"))\n                .join("runner.log");',
    put: 'let log = data.join("logs").join("runner.log");',
  },
  {
    file: main,
    find: "WebviewWindowBuilder::new(",
    put: "trial::window(",
    times: 2,
  },

  // --- this computer only ---
  {
    file: "src-tauri/src/sidecar.rs",
    find: '    Ok(format!("{scheme}{rest}"))\n',
    put: '    crate::trial::only_this_computer(&format!("{scheme}{rest}"))\n',
  },
  {
    file: "src-tauri/src/connect.rs",
    find: "    pub fn new(server: &str, version: &str) -> Result<Server, String> {\n",
    put: "    pub fn new(server: &str, version: &str) -> Result<Server, String> {\n        crate::trial::only_this_computer(server)?;\n",
  },
  {
    file: "src-tauri/src/connect.rs",
    find: "            .redirect(reqwest::redirect::Policy::none())\n",
    put: '            .redirect(reqwest::redirect::Policy::none())\n            .no_proxy()\n            .resolve_to_addrs("localhost", &crate::trial::LOOPBACK)\n',
  },
  {
    file: "src-tauri/src/workspace.rs",
    find: "pub fn start_url(server: &str) -> Result<Url, String> {\n",
    put: "pub fn start_url(server: &str) -> Result<Url, String> {\n    crate::trial::only_this_computer(server)?;\n",
  },
  {
    file: "src-tauri/src/workspace.rs",
    find: '        "https" | "http" => Navigation::Allow,\n',
    put: '        "https" | "http" if crate::trial::is_this_computer(url) => Navigation::Allow,\n',
  },
  {
    file: "src-tauri/src/workspace.rs",
    find: '        "https" | "http" | "mailto" => NewWindow::System(url.clone()),\n',
    put: "",
  },
  {
    file: "src-tauri/src/workspace.rs",
    find: "    let mut command = system_opener(url.as_str());\n    command.spawn().map(|_| ())\n",
    put: "    Err(std::io::Error::other(crate::trial::NO_OUTSIDE_LINKS))\n",
  },

  // --- no updates, no start at login (autostart.rs is replaced whole) ---
  {
    file: main,
    find: 'let update_settings =\n        update::Settings::from_config(plugins.get(update::CONFIG_KEY), plugins.get("updater"));',
    put: "let update_settings: Option<update::Settings> = None;",
  },
  {
    file: main,
    find: '        "开机自动启动",\n        true,\n',
    put: '        "开机自动启动（试用版没有）",\n        false,\n',
  },

  // --- the window ---
  {
    file: main,
    find: "        connect_computer\n    ]);",
    put: "        connect_computer,\n        trial::quit_trial\n    ]);",
  },
  {
    file: page,
    find: "<title>熊宝数字员工 设备端</title>",
    put: `<title>${PRODUCT}</title>`,
  },
  {
    file: page,
    find: "<h1>熊宝数字员工 设备端</h1>",
    put: `<h1>${PRODUCT}</h1>`,
  },
  {
    file: page,
    find: "  </head>\n",
    put: '    <link rel="stylesheet" href="trial.css" />\n  </head>\n',
  },
  {
    file: page,
    find: '    <main class="shell">\n',
    put: `    <main class="shell">
      <div id="trial" class="notice">
        <p>只连这台电脑上的试用服务，不碰已经装好的正式版。员工在这里只能看和改文件，不能运行命令、操作桌面或打开网页。</p>
        <div>
          <strong>试用版</strong>
          <span class="hint" title="${COMMIT}">提交 ${SHORT_COMMIT}</span>
          <button id="trial-quit" type="button" class="quiet">退出试用版</button>
        </div>
      </div>
`,
  },
  {
    file: page,
    find: '    <script type="module" src="main.js"></script>\n',
    put: '    <script type="module" src="main.js"></script>\n    <script type="module" src="trial.js"></script>\n',
  },
  {
    file: page,
    find: 'placeholder="bot.example.com"',
    put: 'placeholder="localhost:3775"',
    times: 2,
  },
  {
    file: page,
    find: "不能添加设备端自己的数据目录，也不能添加包含它的文件夹。",
    put: "不能添加试用版自己的文件夹、正式版的文件夹、AppData，也不能添加包含它们的文件夹。",
  },
  // What connecting allows, in the words of a build that allows less.
  {
    file: "ui/start.js",
    find: "export function connectScope(employeesRunOn) {\n",
    put: `export function connectScope(employeesRunOn) {
  return [
    "看和改试用版自己的工作文件夹里的文件。",
    "看你在这里添加的文件夹，你允许修改的才能改。",
  ];
`,
  },
  {
    file: "ui/start.js",
    find: "一直有效，开机后自动连接。",
    put: "试用版开着的时候有效，退出就断开。",
  },
  {
    file: "ui/start.js",
    find: "没有开启开机自动启动，打开设备端以后才会连上。",
    put: "试用版开着的时候有效，退出就断开。",
  },
  {
    file: "ui/start.js",
    find: "别的账号在这里添加过的文件夹和本机应用不会给这个账号用，要用请重新添加。",
    put: "别的账号在这里添加过的文件夹不会给这个账号用，要用请重新添加。",
  },
  {
    file: "ui/start.js",
    find: "在这里添加的文件夹和本机应用，会给那个账号的员工用。",
    put: "在这里添加的文件夹，会给那个账号的员工用。",
  },
  {
    file: "ui/start.js",
    find: "在这里添加的文件夹和本机应用，会给它连接的那个账号的员工用。",
    put: "在这里添加的文件夹，会给它连接的那个账号的员工用。",
  },
  {
    file: "ui/pairing.js",
    find: "它的文件夹、本机应用、工作文件和浏览器登录都会恢复，不用重新添加。",
    put: "它的文件夹和工作文件都会恢复，不用重新添加。",
  },
  {
    file: "ui/pairing.js",
    find: "在这里添加过的文件夹和本机应用不会给别的账号用，",
    put: "在这里添加过的文件夹不会给别的账号用，",
  },
  {
    file: "ui/folders.js",
    find: "留下的工作文件和浏览器登录状态也另外收好了，",
    put: "留下的工作文件也另外收好了，",
  },
];

/** Not part of the trial, or put in below in the trial's own form. */
const NOT_COPIED = new Set([
  "binaries",
  "gen",
  "icons",
  "installer",
  "linux",
  "target",
  // Configurations are the trial's own: tauri reads those named for a platform without being asked.
  ...readdirSync(join(DEVICE, "src-tauri")).filter((name) =>
    /^tauri\..*conf\.json$/.test(name),
  ),
]);

/** The unit tests at the end of a source file, which are the device app's about the device app. */
export function withoutTests(name: string, source: string): string {
  const at = source.search(
    /\n#\[cfg\(test\)\]\n(pub\(crate\) )?mod \w+ \{\n(?![\s\S]*\n#\[cfg\(test\)\]\n(pub\(crate\) )?mod )/,
  );
  if (at === -1) return source;
  if (source.indexOf("\n}\n", at) !== source.length - 3)
    throw new Error(`${name}: something follows its unit tests.`);
  return source.slice(0, at + 1);
}

function occurrences(text: string, find: string): number {
  return text.split(find).length - 1;
}

export function applyChange(text: string, change: Change): string {
  const wanted = change.times ?? 1;
  const found = occurrences(text, change.find);
  if (found !== wanted)
    throw new Error(
      `desktop-device/${change.file} has this ${found} times, not ${wanted}. The device app changed where the trial changes it: look at what it does there now, then change derive.ts.\n\n${change.find}`,
    );
  return text.replaceAll(change.find, () => change.put);
}

/** The trial's tauri.conf.json: the window and its content security policy are the device app's. */
export function configuration(
  device: Record<string, unknown>,
  version: string,
) {
  const app = device.app as {
    windows: Record<string, unknown>[];
    security: Record<string, unknown>;
  };
  return {
    $schema: device.$schema,
    productName: PRODUCT,
    mainBinaryName: APP,
    version,
    identifier: IDENTIFIER,
    build: { frontendDist: "../ui" },
    app: {
      ...app,
      windows: app.windows.map((window) => ({
        ...window,
        title: PRODUCT,
        // Made by trial.rs, which says where its profile goes.
        create: false,
      })),
    },
    // Nothing is bundled: the package is a folder (build.ts). The icons go into the executable.
    bundle: {
      active: false,
      icon: ["icons/32x32.png", "icons/128x128.png", "icons/icon.ico"],
    },
    plugins: { "xiongbao-device-server": { url: SERVER } },
  };
}

/** Writes the trial's source to `out`, replacing what is there, except a build's own `target`. */
export function derive(out: string = BUILD, commit = "未记录"): void {
  for (const name of ["src-tauri", "ui"]) {
    const from = join(DEVICE, name);
    const to = join(out, name);
    mkdirSync(to, { recursive: true });
    for (const old of readdirSync(to))
      if (old !== "target") rmSync(join(to, old), { recursive: true });
    for (const entry of readdirSync(from))
      if (!NOT_COPIED.has(entry))
        cpSync(join(from, entry), join(to, entry), { recursive: true });
  }

  const shell = join(out, "src-tauri");
  for (const name of readdirSync(join(shell, "src"))) {
    const path = join(shell, "src", name);
    writeFileSync(path, withoutTests(name, readFileSync(path, "utf8")));
  }
  for (const change of CHANGES) {
    const path = join(out, change.file);
    writeFileSync(path, applyChange(readFileSync(path, "utf8"), change));
  }
  const window = join(out, page);
  writeFileSync(
    window,
    readFileSync(window, "utf8")
      .replace(COMMIT, () => commit)
      .replace(SHORT_COMMIT, () => commit.slice(0, 8)),
  );
  for (const name of ["trial.rs", "autostart.rs"])
    cpSync(join(TRIAL, "shell", name), join(shell, "src", name));
  for (const name of ["trial.css", "trial.js"])
    cpSync(join(TRIAL, "ui", name), join(out, "ui", name));
  cpSync(join(TRIAL, "icons"), join(shell, "icons"), { recursive: true });

  const { version } = JSON.parse(
    readFileSync(join(DEVICE, "..", "package.json"), "utf8"),
  ) as { version: string };
  const device = JSON.parse(
    readFileSync(join(DEVICE, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  writeFileSync(
    join(shell, "tauri.conf.json"),
    `${JSON.stringify(configuration(device, version), null, 2)}\n`,
  );
}

if (import.meta.main) {
  derive();
  console.log(`trial source: ${BUILD}`);
}
