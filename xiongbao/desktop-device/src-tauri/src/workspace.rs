//! The 工作台 window: the paired server's own web app, in a window of this app, so a person installs
//! one program and gets both the workspace and the computer their coworkers use.
//!
//! The window shows remote content, so it must never reach this app's commands. Tauri already refuses
//! IPC from a remote origin unless a capability names it with `remote.urls` (none does, and a test
//! below keeps it that way), and `main.rs` also rejects every app command that does not come from the
//! local `main` window.
//!
//! Everything here is a pure decision about a URL, so it can be tested without a window.

use tauri::Url;

/// The one thing the page may ask of this app: to bring up the app's own window, where the person can
/// connect this computer (src/connect.rs). A new-window request for this path on the server's own
/// origin, which no server answers and this app never loads. It carries nothing: whatever follows the
/// path is ignored, and only the button in the app's window connects anything.
pub const CONNECT_PATH: &str = "/__xiongbao-device/connect";

/// The page's side: `window.xiongbaoDevice`, on the server's own origin alone, so the web app knows it
/// is shown inside this app and which of the listed computers it is on. Said again with an event when
/// that changes. A version and an id the server already has; no function to call.
pub fn page_note(server: &Url, version: &str, device_id: Option<&str>) -> String {
    let quoted = |text: &str| serde_json::to_string(text).unwrap_or_else(|_| "null".into());
    format!(
        "if(location.origin==={origin}){{window.xiongbaoDevice=Object.freeze({{version:{version},deviceId:{device}}});window.dispatchEvent(new Event(\"xiongbao-device\"))}}",
        origin = quoted(&server.origin().ascii_serialization()),
        version = quoted(version),
        device = device_id.map_or_else(|| "null".into(), quoted),
    )
}

/// Told to the page when the person pressed 「暂不」 in this app's window: the page asked for that
/// window and is waiting for an answer. Like the note above it says one thing and carries nothing, on
/// the server's own origin alone; which conversation asked is the page's to know.
pub fn declined_note(server: &Url) -> String {
    format!(
        "if(location.origin==={origin}){{window.dispatchEvent(new Event(\"xiongbao-device-declined\"))}}",
        origin = serde_json::to_string(&server.origin().ascii_serialization())
            .unwrap_or_else(|_| "null".into()),
    )
}

/// The window's label. Never `main`: only `main` may call this app's commands.
pub const LABEL: &str = "workspace";
pub const TITLE: &str = "熊宝数字员工";

/// The address the window opens: the server's own root, which sends a signed-out person to sign in.
pub fn start_url(server: &str) -> Result<Url, String> {
    let url = Url::parse(server).map_err(|_| format!("服务器地址无效：{server}"))?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return Err(format!("服务器地址无效：{server}"));
    }
    Ok(url)
}

/// The size the window would like, in logical pixels.
pub const WIDTH: f64 = 1280.0;
pub const HEIGHT: f64 = 820.0;

/// Where the window goes on a monitor whose work area (the screen without the taskbar) is
/// `area_x, area_y, area_w, area_h` in physical pixels at `scale`, for a window whose title bar and
/// borders add `frame_w, frame_h` to its content. The whole window, frame included, gets its
/// preferred size, shrunk to 92% of the work area when that is smaller, centred in it. Returns the
/// outer position and the content (inner) size, physical: `(x, y, inner_w, inner_h)`.
///
/// Placed by hand rather than with the builder's `center()`, which on a scaled Windows display put
/// the window partly above the screen, its title bar out of reach.
#[allow(clippy::too_many_arguments)]
pub fn fit(
    area_x: i32,
    area_y: i32,
    area_w: u32,
    area_h: u32,
    scale: f64,
    frame_w: u32,
    frame_h: u32,
) -> (i32, i32, u32, u32) {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let outer_w = ((WIDTH * scale).round() as u32 + frame_w).min((area_w as f64 * 0.92) as u32);
    let outer_h = ((HEIGHT * scale).round() as u32 + frame_h).min((area_h as f64 * 0.92) as u32);
    let x = area_x + (area_w.saturating_sub(outer_w) / 2) as i32;
    let y = area_y + (area_h.saturating_sub(outer_h) / 2) as i32;
    (
        x,
        y,
        outer_w.saturating_sub(frame_w).max(1),
        outer_h.saturating_sub(frame_h).max(1),
    )
}

/// Where the device window goes so that all of it is on its screen: its buttons are at its bottom, and
/// at 150% on a small screen the bottom of a window the system placed is below the taskbar. `area` is
/// the monitor's work area and `window` the window with its frame, both `(x, y, width, height)` in
/// physical pixels. None when it is fine where it is: `slack` is what may stick out, because a window
/// on Windows has an invisible border that does when it is put against an edge.
pub fn inside(
    area: (i32, i32, u32, u32),
    window: (i32, i32, u32, u32),
    slack: u32,
) -> Option<(i32, i32, u32, u32)> {
    // Along one axis: no longer than the area, then moved no further than it takes.
    let along = |from: i32, length: u32, at: i32, size: u32| {
        let slack = slack as i32;
        let (end, reach) = (from + length as i32, at + size as i32);
        if at >= from - slack && reach <= end + slack {
            return (at, size);
        }
        let size = size.min(length);
        (at.clamp(from, end - size as i32), size)
    };
    let (x, w) = along(area.0, area.2, window.0, window.2);
    let (y, h) = along(area.1, area.3, window.1, window.3);
    ((x, y, w, h) != window).then_some((x, y, w, h))
}

/// What to do with a navigation of the window's own page.
///
/// Any web page may be shown: signing in with an organization's SSO and connecting an app both pass
/// through other sites and come back. What is not a web page (`file:`, a custom scheme) is refused,
/// and a `mailto:` goes to the system's mail program.
#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    Allow,
    System(Url),
    Deny,
}

pub fn navigation(url: &Url) -> Navigation {
    match url.scheme() {
        "https" | "http" => Navigation::Allow,
        "about" if url.path() == "blank" => Navigation::Allow,
        "mailto" => Navigation::System(url.clone()),
        _ => Navigation::Deny,
    }
}

/// What to do with a page's `window.open` or a `target="_blank"` link.
#[derive(Debug, PartialEq, Eq)]
pub enum NewWindow {
    /// Not a window at all: the page asks for this app's own (see `CONNECT_PATH`).
    Connect,
    /// A window of this app, sharing the workspace's sign-in: the server's own pages, and the blank
    /// tab the web app claims on a click and only then points at a consent page (see
    /// `app/src/components/plugins/connect-in-new-tab.ts`).
    Allow,
    /// Another site: the person's own browser.
    System(Url),
    Deny,
}

pub fn new_window(server: &Url, url: &Url) -> NewWindow {
    match url.scheme() {
        "about" if url.path() == "blank" => NewWindow::Allow,
        "https" | "http" if url.origin() == server.origin() && url.path() == CONNECT_PATH => {
            NewWindow::Connect
        }
        "https" | "http" if url.origin() == server.origin() => NewWindow::Allow,
        "https" | "http" | "mailto" => NewWindow::System(url.clone()),
        _ => NewWindow::Deny,
    }
}

/// Open `url` in the person's default browser (or mail program). Only a URL `navigation` or
/// `new_window` chose: http, https or mailto, already parsed, so it holds no spaces or quotes.
pub fn open_in_system(url: &Url) -> std::io::Result<()> {
    if !matches!(url.scheme(), "https" | "http" | "mailto") {
        return Err(std::io::Error::other(
            "refused a scheme that is not a web page",
        ));
    }
    let mut command = system_opener(url.as_str());
    command.spawn().map(|_| ())
}

fn system_opener(url: &str) -> std::process::Command {
    if cfg!(target_os = "windows") {
        // Not `cmd /c start`: cmd would read `&` in a query as a second command.
        let mut command = std::process::Command::new("rundll32.exe");
        command.args(["url.dll,FileProtocolHandler", url]);
        command
    } else if cfg!(target_os = "macos") {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.arg(url);
        command
    } else {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn the_window_opens_the_paired_server() {
        assert_eq!(
            start_url("https://work.example.com").unwrap().as_str(),
            "https://work.example.com/"
        );
        assert_eq!(
            start_url("http://10.0.0.5:3772").unwrap().as_str(),
            "http://10.0.0.5:3772/"
        );
        assert!(start_url("file:///etc/passwd").is_err());
        assert!(start_url("not a url").is_err());
    }

    #[test]
    fn the_device_window_is_brought_wholly_onto_its_screen() {
        // 1920x1080 at 150% with a 72 px taskbar: 460x600 logical and its frame, placed by the system.
        let area = (0, 0, 1920, 1008);
        assert_eq!(
            inside(area, (300, 200, 706, 947), 15),
            Some((300, 61, 706, 947))
        );
        // Taller than the screen has room for: shortened too.
        assert_eq!(
            inside((0, 0, 1366, 690), (100, 40, 690, 780), 15),
            Some((100, 0, 690, 690))
        );
        // Wholly on it, or only its invisible border over the edge: left where the person put it.
        assert_eq!(inside(area, (0, 0, 706, 947), 15), None);
        assert_eq!(inside(area, (-11, 0, 982, 1019), 15), None);
        // A second screen to the left, whose coordinates are below zero.
        assert_eq!(
            inside((-1920, 0, 1920, 1040), (-300, 500, 476, 639), 10),
            Some((-476, 401, 476, 639))
        );
        // Off the screen altogether, as when that second one was unplugged.
        assert_eq!(
            inside(area, (-3000, -500, 476, 639), 10),
            Some((0, 0, 476, 639))
        );
    }

    #[test]
    fn the_window_fits_inside_the_work_area() {
        // A 1920x1080 screen at 150% with a 48 px taskbar and a 16x59 px frame: 1280x820 logical
        // is 1920x1230 physical, too big, so the whole window, frame included, shrinks to fit.
        let (x, y, w, h) = fit(0, 0, 1920, 1032, 1.5, 16, 59);
        assert!(x >= 0 && y >= 0);
        assert!(x as u32 + w + 16 <= 1920 && y as u32 + h + 59 <= 1032);
        assert_eq!((x, y, w, h), (77, 41, 1750, 890));
        // Room to spare: the preferred size, centred with its frame.
        assert_eq!(fit(0, 0, 2560, 1400, 1.0, 0, 0), (640, 290, 1280, 820));
        assert_eq!(fit(0, 0, 2560, 1400, 1.0, 16, 40), (632, 270, 1280, 820));
        // A second monitor to the left keeps its own origin.
        let (x, y, ..) = fit(-1920, 0, 1920, 1040, 1.0, 0, 0);
        assert_eq!((x, y), (-1600, 110));
        // A nonsense scale is treated as 1.
        assert_eq!(fit(0, 0, 2560, 1400, 0.0, 0, 0), (640, 290, 1280, 820));
    }

    #[test]
    fn the_page_can_go_through_other_sites_but_not_leave_the_web() {
        assert_eq!(
            navigation(&url("https://work.example.com/chat")),
            Navigation::Allow
        );
        // An organization's SSO, or an app's consent page, on the way back to the server.
        assert_eq!(
            navigation(&url("https://login.example.org/authorize?x=1&y=2")),
            Navigation::Allow
        );
        assert_eq!(navigation(&url("about:blank")), Navigation::Allow);
        assert_eq!(
            navigation(&url("mailto:someone@example.com")),
            Navigation::System(url("mailto:someone@example.com"))
        );
        assert_eq!(navigation(&url("file:///C:/Windows")), Navigation::Deny);
        assert_eq!(navigation(&url("tauri://localhost/")), Navigation::Deny);
        assert_eq!(navigation(&url("javascript:alert(1)")), Navigation::Deny);
    }

    #[test]
    fn new_windows_stay_in_the_app_only_for_the_server_itself() {
        let server = url("https://work.example.com/");
        assert_eq!(
            new_window(&server, &url("https://work.example.com/artifacts/1")),
            NewWindow::Allow
        );
        assert_eq!(new_window(&server, &url("about:blank")), NewWindow::Allow);
        assert_eq!(
            new_window(&server, &url("https://docs.example.org/page")),
            NewWindow::System(url("https://docs.example.org/page"))
        );
        // Another port is another origin.
        assert_eq!(
            new_window(&server, &url("https://work.example.com:8443/")),
            NewWindow::System(url("https://work.example.com:8443/"))
        );
        assert_eq!(
            new_window(&server, &url("file:///etc/passwd")),
            NewWindow::Deny
        );
    }

    #[test]
    fn the_page_can_only_ask_for_the_apps_own_window() {
        let server = url("https://work.example.com/");
        for asked in [
            "https://work.example.com/__xiongbao-device/connect",
            // Nothing the page adds is read.
            "https://work.example.com/__xiongbao-device/connect?server=https://evil.example&code=AB12",
        ] {
            assert_eq!(new_window(&server, &url(asked)), NewWindow::Connect);
        }
        // Another site's page of that name is only a page.
        let elsewhere = url("https://evil.example/__xiongbao-device/connect");
        assert_eq!(
            new_window(&server, &elsewhere),
            NewWindow::System(elsewhere.clone())
        );
    }

    #[test]
    fn the_page_is_told_a_version_and_an_id_on_the_servers_own_pages_alone() {
        let server = url("https://work.example.com/app");
        assert_eq!(
            page_note(&server, "0.2.29", Some("d-1")),
            r#"if(location.origin==="https://work.example.com"){window.xiongbaoDevice=Object.freeze({version:"0.2.29",deviceId:"d-1"});window.dispatchEvent(new Event("xiongbao-device"))}"#
        );
        assert!(page_note(&server, "0.2.29", None).contains("deviceId:null"));
        // What cannot be plain text in a script is quoted, never pasted in.
        assert!(page_note(&server, "1\"});alert(1)", None).contains(r#"version:"1\"});alert(1)""#));
    }

    #[test]
    fn the_page_is_told_that_the_person_said_not_now_and_nothing_else() {
        assert_eq!(
            declined_note(&url("https://work.example.com/app")),
            r#"if(location.origin==="https://work.example.com"){window.dispatchEvent(new Event("xiongbao-device-declined"))}"#
        );
    }

    #[test]
    fn only_web_and_mail_addresses_are_handed_to_the_system() {
        assert!(open_in_system(&url("file:///etc/passwd")).is_err());
        assert!(open_in_system(&url("smb://host/share")).is_err());
    }

    #[test]
    fn the_label_is_not_the_one_window_allowed_to_call_commands() {
        assert_ne!(LABEL, "main");
    }

    /// Remote content reaches this app's commands only through a capability with `remote.urls`, and
    /// only a window a capability names gets any permission at all.
    #[test]
    fn no_capability_lets_remote_content_or_the_workspace_in() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap();
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert!(
                value.get("remote").is_none(),
                "{} lets remote content call commands",
                path.display()
            );
            let windows = value
                .get("windows")
                .and_then(|w| w.as_array())
                .cloned()
                .unwrap_or_default();
            assert!(
                !windows
                    .iter()
                    .any(|w| w.as_str() == Some(LABEL) || w.as_str() == Some("*")),
                "{} names the workspace window",
                path.display()
            );
            let webviews = value.get("webviews").and_then(|w| w.as_array());
            assert!(
                webviews.map_or(true, |w| w
                    .iter()
                    .all(|w| w.as_str() != Some(LABEL) && w.as_str() != Some("*"))),
                "{} names the workspace webview",
                path.display()
            );
        }
    }
}
