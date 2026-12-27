//! The runner as this app starts it: the compiled `xiongbao-runner` sidecar, its arguments, where
//! its files go, and which browser it is pointed at.
//!
//! Everything the runner writes goes under one directory in the app's data directory, passed as
//! `--data-dir` (F2 stage 0): its token, its action journal, the workspace and the browser
//! profiles. It is also started *in* that directory, so nothing can land wherever the app happened
//! to be launched from.

use crate::supervise::{Launcher, Output};
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

/// The sidecar's name, as `externalBin` places it next to this app's own executable.
///
/// On Windows it has a name of its own (`tauri.windows-runner.conf.json`), because of the way back. The
/// installers up to 0.2.28 end only the app, wait half a second, and leave out any file still in use:
/// put over a newer version, they kept the newer runner under the older app. Their runner is
/// `xiongbao-runner.exe`, a file no version since has open, so they always write it.
pub const SIDECAR: &str = if cfg!(windows) {
    "xiongbao-device-runner"
} else {
    "xiongbao-runner"
};

/// The desktop helper's name, shipped next to this app's own executable like the sidecar. The
/// runner reads the desktop through it on macOS and Linux (and on Windows when asked for).
pub const AGENT_DESKTOP: &str = "agent-desktop";

/// What this app remembers about a pairing. Not the token: that is the runner's, in its data dir.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
    pub server: String,
    /// The name shown on the My Devices screen. None: the runner uses the machine's hostname.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Whose computer this is on the server: the id of the account that was on the screen when
    /// 「连接这台电脑」 was pressed, which is the account the pairing code was made for. None when this
    /// app cannot know: a code somebody typed, or a pairing made before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

impl Settings {
    pub fn load(file: &Path) -> Option<Settings> {
        let text = std::fs::read_to_string(file).ok()?;
        let settings: Settings = serde_json::from_str(&text).ok()?;
        normalize_server(&settings.server).ok()?;
        Some(settings)
    }

    pub fn save(&self, file: &Path) -> io::Result<()> {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        let temporary = file.with_extension("json.tmp");
        std::fs::write(&temporary, text)?;
        std::fs::rename(temporary, file)
    }

    /// Forget the pairing so the window offers the form again, for a new server. The file is kept
    /// beside as `device.json.old` (replacing an older one), not deleted: a mistaken click can be
    /// undone by renaming it back. Nothing to forget is not an error.
    pub fn forget(file: &Path) -> io::Result<()> {
        match std::fs::rename(file, file.with_extension("json.old")) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }
}

/// The server address the runner accepts: http(s), no trailing slash.
pub fn normalize_server(input: &str) -> Result<String, String> {
    let input = input.trim();
    let scheme = ["https://", "http://"]
        .into_iter()
        .find(|scheme| input.starts_with(scheme))
        .ok_or_else(|| "服务器地址需要以 https:// 或 http:// 开头。".to_string())?;
    let rest = input[scheme.len()..].trim_end_matches('/');
    if rest.is_empty() || rest.chars().any(char::is_whitespace) {
        return Err("服务器地址不完整。".into());
    }
    Ok(format!("{scheme}{rest}"))
}

/// An address as a person types it: `bot.example.com` means `https://bot.example.com`, and a name of
/// this very computer means plain `http`. Anything that names a scheme keeps it. They are asked for
/// the address they open in the browser, so a sign-in page, a conversation or an invitation link is
/// what many paste: only the server it is on counts, and nothing of the rest is sent anywhere.
pub fn complete_server(input: &str) -> Result<String, String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("请输入服务器地址。".into());
    }
    let (scheme, rest) = match input.split_once("://") {
        Some((scheme, rest)) => (Some(scheme), rest),
        None => (None, input),
    };
    let input = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if let Some(scheme) = scheme {
        return normalize_server(&format!("{scheme}://{input}"));
    }
    let host = input.split(':').next().unwrap_or_default();
    let scheme = if matches!(host, "localhost" | "127.0.0.1") {
        "http"
    } else {
        "https"
    };
    normalize_server(&format!("{scheme}://{input}"))
}

/// What the pairing form sent, checked again here because the window is not the only caller.
pub fn validate_pairing(
    server: &str,
    code: &str,
    name: &str,
) -> Result<(Settings, String), String> {
    let server = complete_server(server)?;
    let code = code.trim();
    if code.is_empty() {
        return Err("请输入配对码。".into());
    }
    if code.len() > 64 || code.chars().any(char::is_whitespace) {
        return Err("配对码格式不正确。".into());
    }
    let name = name.trim();
    if name.chars().count() > 120 {
        return Err("设备名称不能超过 120 个字符。".into());
    }
    Ok((
        Settings {
            server,
            name: (!name.is_empty()).then(|| name.to_string()),
            account: None,
        },
        code.to_string(),
    ))
}

/// The runner's command line. `pair` only for the run that pairs: a code is single use, and a
/// restart that sent it again would be refused by the server.
pub fn runner_args(
    settings: &Settings,
    data_dir: &Path,
    pair: Option<&str>,
    browser: Option<&Path>,
    desktop_helper: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = vec![
        "--server".into(),
        settings.server.clone().into(),
        "--data-dir".into(),
        data_dir.as_os_str().to_owned(),
    ];
    if let Some(name) = &settings.name {
        args.extend(["--name".into(), name.into()]);
    }
    if let Some(code) = pair {
        args.extend(["--pair".into(), code.into()]);
    }
    if let Some(browser) = browser {
        args.extend([
            "--browser-executable".into(),
            browser.as_os_str().to_owned(),
        ]);
    }
    if let Some(helper) = desktop_helper {
        args.extend(["--desktop-helper".into(), helper.as_os_str().to_owned()]);
    }
    args
}

/// The desktop engine this machine asks for, as `--desktop-engine`: `XIONGBAO_DESKTOP_ENGINE`,
/// passed on exactly as set. The runner decides what the name means and refuses one it does not
/// know; the app does not guess. A variable that is empty (or only spaces), as
/// `setx XIONGBAO_DESKTOP_ENGINE ""` leaves it, counts as not set. Not set: no flag, and the runner
/// keeps its own default for the platform.
pub fn desktop_engine_args(env: &dyn Fn(&str) -> Option<OsString>) -> Vec<OsString> {
    env("XIONGBAO_DESKTOP_ENGINE")
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(|engine| vec!["--desktop-engine".into(), engine])
        .unwrap_or_default()
}

/// Where Chrome, Edge and Chromium are installed on this operating system, in order of preference.
/// D9: no browser is bundled, so the runner can only use one of these.
pub fn browser_candidates(env: &dyn Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if cfg!(windows) {
        for root in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(root) = env(root) {
                let root = PathBuf::from(root);
                candidates.push(root.join(r"Google\Chrome\Application\chrome.exe"));
                candidates.push(root.join(r"Microsoft\Edge\Application\msedge.exe"));
            }
        }
    } else if cfg!(target_os = "macos") {
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = env("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        for root in roots {
            for app in [
                "Google Chrome.app/Contents/MacOS/Google Chrome",
                "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "Chromium.app/Contents/MacOS/Chromium",
            ] {
                candidates.push(root.join(app));
            }
        }
    } else {
        for path in [
            "/opt/google/chrome/chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/google-chrome",
            "/opt/microsoft/msedge/msedge",
            "/usr/bin/microsoft-edge-stable",
            "/usr/bin/microsoft-edge",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
        ] {
            candidates.push(PathBuf::from(path));
        }
    }
    candidates
}

pub fn detect_browser(candidates: &[PathBuf], exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    candidates.iter().find(|path| exists(path)).cloned()
}

/// A development override from the environment.
fn dev_override(name: &str) -> Option<OsString> {
    dev_override_in(&|name| std::env::var_os(name), name)
}

/// `dev_override` against any environment. An empty value counts as not set, as a cleared
/// `setx NAME ""` leaves it.
fn dev_override_in(env: &dyn Fn(&str) -> Option<OsString>, name: &str) -> Option<OsString> {
    env(name).filter(|value| !value.is_empty())
}

/// The development override names, for the runner and for the desktop helper.
const RUNNER_BINARY_VAR: &str = "XIONGBAO_RUNNER_BINARY";
const AGENT_DESKTOP_BINARY_VAR: &str = "XIONGBAO_AGENT_DESKTOP_BINARY";

/// The sidecar next to this executable, where Tauri's `externalBin` puts it in every bundle.
///
/// A debug build also honours `XIONGBAO_RUNNER_BINARY`, so the shell can be run with `cargo run` against a runner compiled by `scripts/build-sidecar.ts`
/// without bundling.
pub fn sidecar_path() -> io::Result<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(path) = dev_override(RUNNER_BINARY_VAR) {
            return Ok(PathBuf::from(path));
        }
    }
    let exe = std::env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| io::Error::other("the app's executable has no directory"))?;
    Ok(dir.join(format!("{SIDECAR}{}", std::env::consts::EXE_SUFFIX)))
}

/// The desktop helper next to this executable, where the sidecar is.
///
/// A debug build also honours `XIONGBAO_AGENT_DESKTOP_BINARY`, as `sidecar_path` does
/// `XIONGBAO_RUNNER_BINARY`. Whether the file is there is found out by the runner, when a desktop action first needs it.
pub fn agent_desktop_path() -> io::Result<PathBuf> {
    if cfg!(debug_assertions) {
        if let Some(path) = dev_override(AGENT_DESKTOP_BINARY_VAR) {
            return Ok(PathBuf::from(path));
        }
    }
    let exe = std::env::current_exe()?;
    let dir = exe
        .parent()
        .ok_or_else(|| io::Error::other("the app's executable has no directory"))?;
    Ok(dir.join(format!("{AGENT_DESKTOP}{}", std::env::consts::EXE_SUFFIX)))
}

/// The runner's stdin, where the device answers its desktop control channel (`--desktop-control
/// stdio`, `runner/src/desktop/control.ts`): one JSON object per line. Shared between the launcher,
/// which plugs in each new runner's stdin, and the app, which writes; a write after the runner has
/// gone fails instead of reaching the next one.
#[derive(Clone, Default)]
pub struct ControlPipe(Arc<Mutex<Option<Box<dyn Write + Send>>>>);

impl ControlPipe {
    pub fn connect(&self, pipe: impl Write + Send + 'static) {
        *self.0.lock().unwrap() = Some(Box::new(pipe));
    }

    pub fn disconnect(&self) {
        *self.0.lock().unwrap() = None;
    }

    #[cfg(test)]
    pub fn is_connected(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }

    /// Write `line` and a newline, and flush. A line holding a newline of its own is refused: the
    /// runner would read it as two.
    pub fn send(&self, line: &str) -> io::Result<()> {
        if line.contains(['\n', '\r']) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "a control line is one line",
            ));
        }
        let mut pipe = self.0.lock().unwrap();
        let pipe = pipe
            .as_mut()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotConnected, "no runner is running"))?;
        let mut bytes = Vec::with_capacity(line.len() + 1);
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        pipe.write_all(&bytes)?;
        pipe.flush()
    }
}

/// Starts the compiled runner, writes its output to a log, and hands each line to the supervisor.
pub struct RunnerLauncher {
    pub program: PathBuf,
    pub data_dir: PathBuf,
    pub settings: Settings,
    /// Taken by the first launch.
    pub pair_code: Option<String>,
    pub browser: Option<PathBuf>,
    /// The agent-desktop binary, passed as `--desktop-helper`. None: the runner looks next to itself.
    pub desktop_helper: Option<PathBuf>,
    pub log: PathBuf,
    /// The runner's stdin, for the desktop control channel; plugged in again at every launch.
    pub control: ControlPipe,
}

/// Log files bigger than this are started again rather than appended to.
const LOG_LIMIT: u64 = 5 * 1024 * 1024;

impl RunnerLauncher {
    /// One line to the running runner's stdin (see [`ControlPipe::send`]). The app writes through
    /// its own clone of `control`, because the launcher itself moves into the supervisor.
    #[allow(dead_code)]
    pub fn send_control(&self, line: &str) -> io::Result<()> {
        self.control.send(line)
    }

    pub fn command(&mut self, pairing: bool) -> Command {
        let code = if pairing { self.pair_code.take() } else { None };
        let mut command = Command::new(&self.program);
        command
            .args(runner_args(
                &self.settings,
                &self.data_dir,
                code.as_deref(),
                self.browser.as_deref(),
                self.desktop_helper.as_deref(),
            ))
            // The engine switch (Windows trials agent-desktop with it), read at every launch.
            .args(desktop_engine_args(&|name| std::env::var_os(name)))
            // The device app's end of the desktop control channel: its banner and stop key.
            .args(["--desktop-control", "stdio"])
            .current_dir(&self.data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn open_log(&self) -> io::Result<std::fs::File> {
        if let Some(parent) = self.log.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let large = std::fs::metadata(&self.log)
            .map(|meta| meta.len() > LOG_LIMIT)
            .unwrap_or(false);
        std::fs::OpenOptions::new()
            .create(true)
            .append(!large)
            .write(true)
            .truncate(large)
            .open(&self.log)
    }
}

impl Launcher for RunnerLauncher {
    type Child = crate::process_tree::Tree;

    fn launch(&mut self, pairing: bool, output: Output) -> io::Result<Self::Child> {
        // Before the first start. The runner makes it private (0700) when it is asked for by flag.
        std::fs::create_dir_all(&self.data_dir)?;
        // The last runner's stdin is not this one's: nothing is written to it from here on.
        self.control.disconnect();
        let log = Arc::new(Mutex::new(self.open_log()?));
        let mut tree = crate::process_tree::spawn(self.command(pairing))?;
        if let Ok(mut file) = log.lock() {
            let _ = writeln!(
                file,
                "[device] started the runner, pid {}{}",
                tree.id(),
                if pairing { ", to pair" } else { "" }
            );
        }
        let child = tree.child_mut();
        match child.stdin.take() {
            Some(stdin) => self.control.connect(stdin),
            None => self.control.disconnect(),
        }
        if let Some(stdout) = child.stdout.take() {
            forward(stdout, Arc::clone(&log), output.clone(), false);
        }
        if let Some(stderr) = child.stderr.take() {
            forward(stderr, log, output, true);
        }
        Ok(tree)
    }

    fn log_location(&self) -> String {
        self.log.display().to_string()
    }
}

/// Read a pipe line by line until it closes. Never echoes a line that could hold the device token:
/// the runner does not print it, and the pairing code is only in the arguments.
fn forward(
    pipe: impl Read + Send + 'static,
    log: Arc<Mutex<std::fs::File>>,
    output: Output,
    stderr: bool,
) {
    let _ = std::thread::Builder::new()
        .name(
            if stderr {
                "runner-stderr"
            } else {
                "runner-stdout"
            }
            .into(),
        )
        .spawn(move || {
            for line in BufReader::new(pipe).lines() {
                let Ok(line) = line else { break };
                if let Ok(mut file) = log.lock() {
                    let _ = writeln!(file, "{}{line}", if stderr { "[stderr] " } else { "" });
                }
                if stderr {
                    output.stderr(&line);
                } else {
                    output.stdout(&line);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Settings {
        Settings {
            server: "https://bot.example.com".into(),
            name: Some("前台电脑".into()),
            account: None,
        }
    }

    fn strings(args: &[OsString]) -> Vec<String> {
        args.iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn the_sidecar_has_a_name_of_its_own_on_windows() {
        #[cfg(windows)]
        assert_eq!(SIDECAR, "xiongbao-device-runner");
        #[cfg(not(windows))]
        assert_eq!(SIDECAR, "xiongbao-runner");
    }

    #[test]
    fn the_data_dir_is_always_passed() {
        let dir = PathBuf::from("/data/熊宝 设备端/runner");
        let args = strings(&runner_args(&settings(), &dir, None, None, None));
        let at = args
            .iter()
            .position(|a| a == "--data-dir")
            .expect("--data-dir missing");
        assert_eq!(
            args[at + 1],
            dir.to_string_lossy(),
            "one argument, spaces and all"
        );
        assert_eq!(
            args,
            vec![
                "--server",
                "https://bot.example.com",
                "--data-dir",
                &dir.to_string_lossy(),
                "--name",
                "前台电脑",
            ]
        );
    }

    #[test]
    fn the_pairing_code_is_only_sent_when_pairing() {
        let dir = PathBuf::from("/d");
        let pairing = strings(&runner_args(
            &settings(),
            &dir,
            Some("AB12CD34"),
            None,
            None,
        ));
        assert!(pairing.windows(2).any(|w| w == ["--pair", "AB12CD34"]));
        let steady = strings(&runner_args(&settings(), &dir, None, None, None));
        assert!(!steady.iter().any(|a| a == "--pair"));
    }

    #[test]
    fn no_name_lets_the_runner_use_the_hostname_and_a_browser_is_passed_by_path() {
        let unnamed = Settings {
            name: None,
            ..settings()
        };
        let chrome = PathBuf::from("/opt/google/chrome/chrome");
        let args = strings(&runner_args(
            &unnamed,
            Path::new("/d"),
            None,
            Some(&chrome),
            None,
        ));
        assert!(!args.iter().any(|a| a == "--name"));
        assert!(args
            .windows(2)
            .any(|w| w == ["--browser-executable", "/opt/google/chrome/chrome"]));
    }

    #[test]
    fn the_launcher_uses_the_code_once_and_runs_in_the_data_dir() {
        let mut launcher = RunnerLauncher {
            program: PathBuf::from("runner"),
            data_dir: PathBuf::from("/data/runner"),
            settings: settings(),
            pair_code: Some("CODE1234".into()),
            browser: None,
            desktop_helper: None,
            log: PathBuf::from("/data/runner.log"),
            control: ControlPipe::default(),
        };
        let first = launcher.command(true);
        assert_eq!(first.get_current_dir(), Some(Path::new("/data/runner")));
        assert!(first.get_args().any(|a| a == "CODE1234"));
        let again = launcher.command(true);
        assert!(
            !again.get_args().any(|a| a == "--pair"),
            "a code is single use"
        );
    }

    #[test]
    fn the_desktop_helper_is_passed_when_known() {
        let dir = PathBuf::from("/d");
        let helper = PathBuf::from("/Applications/熊宝 设备端.app/Contents/MacOS/agent-desktop");
        let args = strings(&runner_args(&settings(), &dir, None, None, Some(&helper)));
        assert!(
            args.windows(2)
                .any(|w| w == ["--desktop-helper", &*helper.to_string_lossy()]),
            "one argument, spaces and all"
        );
        let unknown = strings(&runner_args(&settings(), &dir, None, None, None));
        assert!(!unknown.iter().any(|a| a == "--desktop-helper"));

        let mut launcher = RunnerLauncher {
            program: PathBuf::from("runner"),
            data_dir: PathBuf::from("/data/runner"),
            settings: settings(),
            pair_code: None,
            browser: None,
            desktop_helper: Some(helper.clone()),
            log: PathBuf::from("/data/runner.log"),
            control: ControlPipe::default(),
        };
        let command = launcher.command(false);
        let launched: Vec<String> = command
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(launched
            .windows(2)
            .any(|w| w == ["--desktop-helper", &*helper.to_string_lossy()]));
    }

    #[test]
    fn the_desktop_engine_switch_is_passed_on_as_set() {
        let env = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| OsString::from(*value))
            }
        };
        // Neither variable: no flag, and the runner keeps its own default.
        assert!(desktop_engine_args(&env(&[])).is_empty());
        assert_eq!(
            strings(&desktop_engine_args(&env(&[(
                "XIONGBAO_DESKTOP_ENGINE",
                "agent-desktop"
            )]))),
            ["--desktop-engine", "agent-desktop"]
        );
        // As set: the runner, not the app, decides what an engine name means.
        assert_eq!(
            strings(&desktop_engine_args(&env(&[(
                "XIONGBAO_DESKTOP_ENGINE",
                "Agent-Desktop "
            )]))),
            ["--desktop-engine", "Agent-Desktop "]
        );
        // Cleared (`setx XIONGBAO_DESKTOP_ENGINE ""`): as if not set.
        assert!(desktop_engine_args(&env(&[("XIONGBAO_DESKTOP_ENGINE", "")])).is_empty());
        assert!(desktop_engine_args(&env(&[("XIONGBAO_DESKTOP_ENGINE", "  ")])).is_empty());
    }

    #[test]
    fn the_runner_gets_a_piped_stdin_and_the_control_flag() {
        let dir = crate::process_tree::tests::scratch("control-pipe");
        let mut launcher = RunnerLauncher {
            // Any program that starts: this test binary, which refuses the runner's arguments and
            // exits. Its stdin is what is checked.
            program: std::env::current_exe().unwrap(),
            data_dir: dir.join("runner"),
            settings: settings(),
            pair_code: None,
            browser: None,
            desktop_helper: None,
            log: dir.join("runner.log"),
            control: ControlPipe::default(),
        };
        for pairing in [true, false] {
            let args: Vec<String> = launcher
                .command(pairing)
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.windows(2).any(|w| w == ["--desktop-control", "stdio"]),
                "{args:?}"
            );
        }
        let app_side = launcher.control.clone();
        assert!(!app_side.is_connected());
        assert_eq!(
            launcher.send_control("{}").unwrap_err().kind(),
            io::ErrorKind::NotConnected
        );
        let output = crate::supervise::tests::output();
        let mut tree = launcher.launch(false, output).unwrap();
        assert!(
            app_side.is_connected(),
            "the runner's stdin is a pipe the app can write to"
        );
        assert!(
            tree.child_mut().stdin.is_none(),
            "kept by the pipe, not the child"
        );
        tree.kill_tree(std::time::Duration::ZERO);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[derive(Clone, Default)]
    struct Sink(Arc<Mutex<Vec<u8>>>);
    impl Write for Sink {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn control_lines_go_to_the_runner_one_per_line() {
        let pipe = ControlPipe::default();
        assert_eq!(
            pipe.send("{}").unwrap_err().kind(),
            io::ErrorKind::NotConnected
        );
        let sink = Sink::default();
        pipe.connect(sink.clone());
        pipe.send(r#"{"control":"stop","reason":"button"}"#)
            .unwrap();
        pipe.send(r#"{"control":"headed-ack","seq":2}"#).unwrap();
        assert_eq!(
            pipe.send("{}\n{}").unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(
            String::from_utf8(sink.0.lock().unwrap().clone()).unwrap(),
            "{\"control\":\"stop\",\"reason\":\"button\"}\n{\"control\":\"headed-ack\",\"seq\":2}\n"
        );
        pipe.disconnect();
        assert!(pipe.send("{}").is_err());
    }

    #[test]
    fn server_addresses_are_checked_and_tidied() {
        assert_eq!(
            normalize_server("  https://bot.example.com/// ").unwrap(),
            "https://bot.example.com"
        );
        assert_eq!(
            normalize_server("http://10.0.0.5:3000").unwrap(),
            "http://10.0.0.5:3000"
        );
        assert!(normalize_server("bot.example.com").is_err());
        assert_eq!(
            normalize_server("https:///").unwrap_err(),
            "服务器地址不完整。"
        );
        assert!(normalize_server("ftp://x").is_err());
    }

    #[test]
    fn an_address_typed_without_its_scheme_is_completed() {
        for (typed, server) in [
            (" bot.example.com/ ", "https://bot.example.com"),
            ("bot.example.com:8443", "https://bot.example.com:8443"),
            ("localhost:4780", "http://localhost:4780"),
            ("127.0.0.1:4780", "http://127.0.0.1:4780"),
            // A scheme that was typed is kept: plain http on the person's own network still works.
            ("http://10.0.0.5:3000", "http://10.0.0.5:3000"),
            // What the browser's address bar or an invitation holds: a page, of which only the server counts.
            ("https://bot.example.com/sign", "https://bot.example.com"),
            (
                "bot.example.com/sign?invited=1#invitation=a/b",
                "https://bot.example.com",
            ),
            ("https://bot.example.com?next=/x", "https://bot.example.com"),
            ("localhost:4780/channel/1", "http://localhost:4780"),
        ] {
            assert_eq!(complete_server(typed).as_deref(), Ok(server));
        }
        for wrong in ["", "  ", "ftp://x", "file:///etc", "two words", "https://"] {
            assert!(complete_server(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn the_pairing_form_is_checked_again_here() {
        let (settings, code) = validate_pairing("https://a.example/", " AB12 ", "").unwrap();
        assert_eq!(settings.server, "https://a.example");
        assert_eq!(settings.name, None);
        assert_eq!(code, "AB12");
        assert!(validate_pairing("https://a.example", "  ", "x").is_err());
        assert!(validate_pairing("https://a.example", "AB 12", "x").is_err());
        assert!(validate_pairing("https://a.example", "AB12", &"名".repeat(121)).is_err());
    }

    #[test]
    fn settings_round_trip_and_bad_files_are_ignored() {
        let dir = crate::process_tree::tests::scratch("settings");
        let file = dir.join("device.json");
        assert_eq!(Settings::load(&file), None);
        settings().save(&file).unwrap();
        assert_eq!(Settings::load(&file), Some(settings()));
        std::fs::write(&file, r#"{"server":"not a url"}"#).unwrap();
        assert_eq!(Settings::load(&file), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn forgetting_keeps_the_old_file_and_can_be_repeated() {
        let dir = crate::process_tree::tests::scratch("forget");
        let file = dir.join("device.json");
        Settings::forget(&file).unwrap();
        settings().save(&file).unwrap();
        Settings::forget(&file).unwrap();
        assert_eq!(Settings::load(&file), None);
        assert_eq!(
            Settings::load(&dir.join("device.json.old")),
            Some(settings())
        );
        // A second pairing forgotten replaces the first one's leftover.
        settings().save(&file).unwrap();
        Settings::forget(&file).unwrap();
        assert!(!file.exists());
        assert!(dir.join("device.json.old").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_first_installed_browser_wins_and_none_is_reported() {
        let candidates = browser_candidates(&|name| match name {
            "HOME" => Some("/Users/a".into()),
            "ProgramFiles" => Some(r"C:\Program Files".into()),
            "ProgramFiles(x86)" => Some(r"C:\Program Files (x86)".into()),
            "LOCALAPPDATA" => Some(r"C:\Users\a\AppData\Local".into()),
            _ => None,
        });
        assert!(candidates.len() >= 3);
        let edge = candidates
            .iter()
            .find(|path| path.to_string_lossy().to_lowercase().contains("edge"))
            .unwrap()
            .clone();
        assert_eq!(
            detect_browser(&candidates, &|path| path == edge),
            Some(edge.clone())
        );
        assert_eq!(
            detect_browser(&candidates, &|_| true),
            candidates.first().cloned(),
            "Chrome first when both are installed"
        );
        assert_eq!(detect_browser(&candidates, &|_| false), None);
    }

    #[test]
    fn the_sidecar_sits_next_to_the_app() {
        if dev_override(RUNNER_BINARY_VAR).is_some() {
            return;
        }
        let path = sidecar_path().unwrap();
        assert_eq!(path.parent(), std::env::current_exe().unwrap().parent());
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(SIDECAR));
    }

    #[test]
    fn agent_desktop_path_is_next_to_the_app() {
        // Either override moves a path this test compares, as in `the_sidecar_sits_next_to_the_app`.
        if dev_override(AGENT_DESKTOP_BINARY_VAR).is_some()
            || dev_override(RUNNER_BINARY_VAR).is_some()
        {
            return;
        }
        let path = agent_desktop_path().unwrap();
        assert_eq!(path.parent(), std::env::current_exe().unwrap().parent());
        assert_eq!(
            path.file_name().unwrap().to_string_lossy(),
            format!("{AGENT_DESKTOP}{}", std::env::consts::EXE_SUFFIX)
        );
        assert_eq!(AGENT_DESKTOP, "agent-desktop");
        assert_eq!(path.parent(), sidecar_path().unwrap().parent());
    }

    // Names of its own: the process environment is shared by every test thread.
    #[test]
    fn dev_override_reads_its_name() {
        std::env::set_var("XB_TEST_OVERRIDE_A", "new");
        assert_eq!(
            dev_override("XB_TEST_OVERRIDE_A"),
            Some(OsString::from("new"))
        );
        assert_eq!(dev_override("XB_TEST_OVERRIDE_UNSET_B"), None);
    }

    #[test]
    fn an_empty_name_counts_as_not_set() {
        let env = |pairs: &'static [(&str, &str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| OsString::from(value))
            }
        };
        assert_eq!(dev_override_in(&env(&[("N", "")]), "N"), None);
        assert_eq!(
            dev_override_in(&env(&[("N", "new")]), "N"),
            Some(OsString::from("new"))
        );
    }

    #[test]
    fn the_real_override_names_are_the_ones_documented() {
        // `sidecar_path` and `agent_desktop_path` read exactly these.
        assert_eq!(RUNNER_BINARY_VAR, "XIONGBAO_RUNNER_BINARY");
        assert_eq!(AGENT_DESKTOP_BINARY_VAR, "XIONGBAO_AGENT_DESKTOP_BINARY");
    }
}
