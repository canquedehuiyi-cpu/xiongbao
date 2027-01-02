//! What makes this the trial build. Only the tree `derive.ts` writes has this file: the device app
//! itself knows nothing of a trial.
//!
//! The trial runs beside the installed device app in one Windows account, so three things hold here,
//! whatever the rest of the shell does:
//!
//! - EVERYTHING IT KEEPS IS IN ITS OWN FOLDER, `data` beside the executable: the pairing, the runner's
//!   token and workspace, the web view's profile, the log. Nothing goes to the account's application
//!   data, where the installed app keeps its own, so deleting the folder deletes the trial.
//! - IT TALKS TO THIS COMPUTER ONLY. An address is used when it is `localhost`, `127.0.0.1` or `::1`,
//!   and no proxy is asked for the way there.
//! - IT NEVER STARTS OR UPDATES BY ITSELF (`autostart.rs` beside this file; `main.rs` has no updater).

use std::ffi::{OsStr, OsString};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::{AppHandle, Url, WebviewUrl, WebviewWindowBuilder, Wry};

/// The executable of the installed app, in its folder, and the name of the two where it keeps its data.
const INSTALLED_APP: &str = "xiongbao-device";
const INSTALLED_DATA: &str = "com.xiongbao.device";
const DATA: &str = "data";

const ONLY_THIS_COMPUTER: &str =
    "试用版只连这台电脑上的试用服务（localhost 或 127.0.0.1），不会连接别的地址。";
const NOT_UNPACKED: &str =
    "请先把压缩包全部解压到一个文件夹，再从解压出来的文件夹里打开试用版。";
const NOT_HERE: &str = "这里是正式版的文件夹。请把试用版解压到另一个文件夹再打开。";
const NOT_WRITABLE: &str =
    "试用版的数据都放在它自己的文件夹里，但这个文件夹写不进去。请把它移到桌面或「下载」里再打开。";
pub const NO_OUTSIDE_LINKS: &str = "试用版不打开外部链接";

/// What `localhost` is, whatever the computer's hosts file says. The port is the address's own.
pub const LOOPBACK: [SocketAddr; 2] = [
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 0),
];

/// The web view's own network: names and addresses other than this computer's do not resolve, the
/// system's proxy is not used, and a page's call (WebRTC), which asks no resolver, gets no UDP. The
/// first switch is the one wry passes by itself; giving it any replaces that. The same for every
/// window: one profile cannot be opened with two sets.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --no-proxy-server --webrtc-ip-handling-policy=disable_non_proxied_udp --host-resolver-rules=\"MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE *.localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1\"";

static HOME: OnceLock<PathBuf> = OnceLock::new();

/// First thing in `main`: find the trial's folder, or say why it cannot run and stop.
pub fn begin() {
    let folder = std::env::current_exe().ok().and_then(|exe| {
        let folder = exe.parent()?.to_path_buf();
        Some(folder)
    });
    let ready = match &folder {
        Some(folder) => prepare(folder),
        None => Err(NOT_UNPACKED.into()),
    };
    if let Err(message) = ready {
        tell(&message);
        std::process::exit(1);
    }
    let folder = folder.unwrap_or_default();
    clean_environment(&folder);
    let _ = HOME.set(folder);
}

/// Whether the trial can live in `folder`, and its data folder made.
fn prepare(folder: &Path) -> Result<(), String> {
    let program = |place: &Path, name: &str| {
        place
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
            .is_file()
    };
    // In one of the installed app's folders, or further down in it, the trial's own would be written there.
    if folder.ancestors().any(|place| {
        program(place, INSTALLED_APP)
            || place
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case(INSTALLED_DATA))
    }) {
        return Err(NOT_HERE.into());
    }
    // Opened from inside the zip, Windows unpacks the one file that was clicked.
    if !program(folder, crate::sidecar::SIDECAR) {
        return Err(NOT_UNPACKED.into());
    }
    let data = folder.join(DATA);
    let probe = data.join("write-test");
    std::fs::create_dir_all(&data)
        .and_then(|()| std::fs::write(&probe, b""))
        .and_then(|()| std::fs::remove_file(&probe))
        .map_err(|error| format!("{NOT_WRITABLE}\n\n{}\n{error}", folder.display()))
}

/// Settings the account or another program left in the environment that would send the trial, or the
/// runner it starts, somewhere else: a proxy, the installed app's own switches, Bun's.
fn is_foreign(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_ascii_uppercase();
    matches!(
        name.as_str(),
        "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY" | "NO_PROXY"
    ) || ["XIONGBAO_", "BUN_", "NODE_"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

fn clean_environment(folder: &Path) {
    let foreign: Vec<OsString> = std::env::vars_os()
        .map(|(name, _)| name)
        .filter(|name| is_foreign(name))
        .collect();
    for name in foreign {
        std::env::remove_var(name);
    }
    // WebView2 lets these two win over what a program asks for, so they say the same as `local` below.
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", webview_dir_in(folder));
    let given = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        format!("{given} {BROWSER_ARGS}").trim(),
    );
}

fn home() -> &'static Path {
    HOME.get().expect("begin ran first")
}

/// Where this app keeps what the installed one keeps under the account's application data.
pub fn data_dir() -> std::io::Result<PathBuf> {
    let data = home().join(DATA);
    std::fs::create_dir_all(&data)?;
    Ok(data)
}

fn webview_dir_in(folder: &Path) -> PathBuf {
    folder.join(DATA).join("webview")
}

/// Every window of the trial is made here, so none can fall back to the account's application data.
pub fn window<'a>(
    app: &'a AppHandle,
    label: &str,
    url: WebviewUrl,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    local(WebviewWindowBuilder::new(app, label, url))
}

/// The device window, from tauri.conf.json (`"create": false` there: tauri would make it itself, with
/// its profile under the account's application data).
pub fn make_main_window(app: &AppHandle) -> tauri::Result<()> {
    for config in &app.config().app.windows {
        local(WebviewWindowBuilder::from_config(app, config)?).build()?;
    }
    Ok(())
}

fn local<'a>(
    builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    builder
        .data_directory(webview_dir_in(home()))
        .additional_browser_args(BROWSER_ARGS)
}

pub fn is_this_computer(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("localhost") | Some("127.0.0.1") | Some("[::1]")
        )
}

/// `address` as every part of the trial then uses it, or why it is refused. The address the parser
/// read is returned, not the text: what was checked is what is dialled.
pub fn only_this_computer(address: &str) -> Result<String, String> {
    Url::parse(address)
        .ok()
        .filter(is_this_computer)
        .map(|url| url.as_str().trim_end_matches('/').to_string())
        .ok_or_else(|| ONLY_THIS_COMPUTER.to_string())
}

/// 「退出试用版」 in the window. Deleting the folder needs the trial closed, and its tray icon can be
/// out of sight behind the arrow.
#[tauri::command]
pub fn quit_trial(app: AppHandle) {
    crate::quit(&app);
}

/// Say it in a box: there is no window yet, and no console.
#[cfg(windows)]
fn tell(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK};
    let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
    let (text, title) = (wide(message), wide(crate::PRODUCT));
    // SAFETY: both strings end in a NUL and outlive the call; no owner window is given.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONINFORMATION,
        );
    }
}

#[cfg(not(windows))]
fn tell(message: &str) {
    eprintln!("[device] {message}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("trial-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn program(folder: &Path, name: &str) {
        std::fs::write(
            folder.join(format!("{name}{}", std::env::consts::EXE_SUFFIX)),
            b"",
        )
        .unwrap();
    }

    #[test]
    fn only_addresses_of_this_computer_are_used() {
        for (typed, used) in [
            ("http://localhost:3775", "http://localhost:3775"),
            ("http://localhost:3775/", "http://localhost:3775"),
            ("http://LOCALHOST:3775", "http://localhost:3775"),
            ("https://127.0.0.1:8443/", "https://127.0.0.1:8443"),
            ("http://[::1]:3775", "http://[::1]:3775"),
            // Another spelling of 127.0.0.1: the address it stands for is the one used.
            ("http://0x7f.1:3775", "http://127.0.0.1:3775"),
        ] {
            assert_eq!(only_this_computer(typed).as_deref(), Ok(used), "{typed}");
        }
        for other in [
            "https://bot.example.com",
            "http://192.168.1.5:3775",
            "http://10.0.0.1",
            "http://0.0.0.0:3775",
            "http://127.0.0.2:3775",
            "http://localhost.example.com",
            "http://localhost.:3775",
            "http://localhost@bot.example.com",
            "http://bot.example.com\\@localhost",
            "http://someone@localhost:3775",
            "http://someone:secret@localhost:3775",
            "http://[::ffff:10.0.0.1]",
            "ftp://localhost",
            "file:///C:/Windows/win.ini",
            "localhost:3775",
            "",
        ] {
            assert!(only_this_computer(other).is_err(), "{other}");
        }
    }

    #[test]
    fn every_way_to_name_a_server_goes_through_that_rule() {
        use crate::{connect, sidecar, workspace};
        let away = "https://bot.example.com";
        assert!(sidecar::normalize_server(away).is_err());
        assert!(sidecar::complete_server("bot.example.com").is_err());
        assert!(sidecar::validate_pairing(away, "ABCD", "").is_err());
        assert!(workspace::start_url(away).is_err());
        assert!(connect::Server::new(away, "0").is_err());
        assert_eq!(
            connect::default_server(Some(&serde_json::json!({ "url": away }))),
            None
        );
        assert_eq!(
            sidecar::complete_server("localhost:3775").as_deref(),
            Ok("http://localhost:3775")
        );

        // A file somebody wrote an address into by hand is read as no pairing.
        let folder = scratch("files");
        let file = folder.join("device.json");
        std::fs::write(&file, format!(r#"{{"server":"{away}"}}"#)).unwrap();
        assert!(sidecar::Settings::load(&file).is_none());
        assert!(connect::Chosen::load(&file).is_none());
        std::fs::write(&file, r#"{"server":"http://localhost:3775"}"#).unwrap();
        assert!(sidecar::Settings::load(&file).is_some());
        assert!(connect::Chosen::load(&file).is_some());
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_windows_stay_on_this_computer() {
        use crate::workspace::{navigation, new_window, open_in_system, Navigation, NewWindow};
        let url = |text: &str| Url::parse(text).unwrap();
        let server = url("http://localhost:3775/");
        for here in ["http://localhost:3775/chat", "about:blank"] {
            assert_eq!(navigation(&url(here)), Navigation::Allow, "{here}");
            assert_eq!(new_window(&server, &url(here)), NewWindow::Allow, "{here}");
        }
        for away in [
            "https://bot.example.com/",
            "http://192.168.1.5:3775/",
            "file:///C:/Windows/win.ini",
        ] {
            assert_eq!(navigation(&url(away)), Navigation::Deny, "{away}");
            assert_eq!(new_window(&server, &url(away)), NewWindow::Deny, "{away}");
        }
        for link in ["https://bot.example.com/", "http://localhost:3775/", "mailto:a@b.c"] {
            assert!(open_in_system(&url(link)).is_err(), "{link}");
        }
    }

    #[test]
    fn it_never_starts_at_login() {
        assert!(crate::autostart::set(true, "com.xiongbao.trial").is_err());
        assert!(crate::autostart::set(false, "com.xiongbao.trial").is_err());
        assert!(!crate::autostart::is_enabled("com.xiongbao.trial"));
    }

    #[test]
    fn it_runs_only_from_a_folder_of_its_own() {
        let folder = scratch("folder");
        assert_eq!(prepare(&folder), Err(NOT_UNPACKED.to_string()));
        assert!(!folder.join(DATA).exists(), "nothing is made before that");

        program(&folder, crate::sidecar::SIDECAR);
        assert_eq!(prepare(&folder), Ok(()));
        assert!(folder.join(DATA).is_dir());
        assert_eq!(std::fs::read_dir(folder.join(DATA)).unwrap().count(), 0);

        for inside in [folder.join("a").join("b"), folder.join("Com.Xiongbao.Device").join("c")] {
            std::fs::create_dir_all(&inside).unwrap();
            program(&inside, crate::sidecar::SIDECAR);
        }
        let refused = Err(NOT_HERE.to_string());
        assert_eq!(prepare(&folder.join("Com.Xiongbao.Device").join("c")), refused);
        assert_eq!(prepare(&folder.join("a").join("b")), Ok(()));
        program(&folder, INSTALLED_APP);
        assert_eq!(prepare(&folder), refused);
        assert_eq!(prepare(&folder.join("a").join("b")), refused);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn what_it_keeps_is_below_its_own_folder() {
        let folder = scratch("home");
        assert_eq!(webview_dir_in(&folder), folder.join("data").join("webview"));
        HOME.set(folder.clone()).unwrap();
        assert_eq!(data_dir().unwrap(), folder.join("data"));
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn settings_of_others_are_left_out_of_its_environment() {
        for name in [
            "HTTP_PROXY",
            "https_proxy",
            "All_Proxy",
            "NO_PROXY",
            "XIONGBAO_RUNNER_DATA_DIR",
            "XIONGBAO_DESKTOP_ENGINE",
            "BUN_OPTIONS",
            "BUN_BE_BUN",
            "NODE_OPTIONS",
        ] {
            assert!(is_foreign(OsStr::new(name)), "{name}");
        }
        for name in ["PATH", "APPDATA", "SystemRoot", "TEMP", "XIONG", "PROXY"] {
            assert!(!is_foreign(OsStr::new(name)), "{name}");
        }
    }
}
