// No console window behind the app on Windows, in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! 熊宝数字员工 设备端: a tray app that keeps the runner (`xiongbao/runner`, compiled into the
//! `xiongbao-runner` sidecar) connected to a deployment, so a tenant's coworkers can use this
//! computer (F2 stage 1, option A of docs/specs/2026-11-02-f2-runner-desktop-client.md).
//!
//! It is deliberately not `xiongbao/desktop`, which installs and runs a whole self-hosted stack.
//! This app pairs, supervises one process, and shows whether it is online. The runner dials out;
//! nothing here listens on a port.
//!
//! On Linux, `tauri.linux.conf.json` sets an ASCII product name, because the deb's `Package:` field
//! is made from it and dpkg refuses one that is not; its desktop entry keeps the Chinese name.
//!
//! TODO(D8): the product name and the identifier `com.xiongbao.device` in tauri.conf.json are
//! placeholders until the brand owner decides. Whatever they become, the identifier stays under
//! our own `com.xiongbao.` (a test below holds that line).

mod apps;
mod autostart;
mod connect;
mod desktop_guard;
mod desktop_permissions;
mod process_tree;
mod roots;
mod sidecar;
mod supervise;
mod update;
mod workspace;

use desktop_guard::{Banner, DesktopEvent, Effects, Guard, GuardAction, HotkeyError};
use serde::Serialize;
use sidecar::{ControlPipe, RunnerLauncher, Settings};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use supervise::{Before, Observer, Policy, State, Supervisor};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_global_shortcut::GlobalShortcut;
use tauri_plugin_updater::UpdaterExt;

const PRODUCT: &str = "熊宝数字员工 设备端";
const BROWSER_MISSING: &str = "未检测到 Chrome 或 Edge，浏览器相关任务无法执行";

struct Paths {
    /// What this app remembers about the pairing (`device.json`).
    settings: PathBuf,
    /// The server a person signed in to without pairing this computer (`connect::Chosen`).
    workspace: PathBuf,
    /// The runner's `--data-dir`.
    data_dir: PathBuf,
    log: PathBuf,
    /// agent-desktop's home for the 「桌面操作」 card's probe: private, emptied before each probe,
    /// and not the runner's `agent-desktop-state`.
    probe: PathBuf,
    /// Left by `restart_app` so the restarted app shows its window even if it was started at login.
    show_once: PathBuf,
    /// The version last handed to an installer (`update::Attempt`).
    update_attempt: PathBuf,
}

struct Device {
    paths: Paths,
    browser: Option<PathBuf>,
    supervisor: Mutex<Option<Supervisor>>,
    /// The latest state, for the window. Unpaired until a supervisor says otherwise.
    state: Mutex<State>,
    /// The settings a pairing run was started with, saved once the runner says it paired.
    pending: Mutex<Option<Settings>>,
    status_item: Mutex<Option<MenuItem<Wry>>>,
    autostart_item: Mutex<Option<CheckMenuItem<Wry>>>,
    quitting: AtomicBool,
    stopped: AtomicBool,
    /// When the window was last brought up for a `permission-needed`.
    desktop_raised: Mutex<Option<Instant>>,
    /// The desktop session's guard. Never locked on the main thread: carrying its actions out waits
    /// for the main thread (window and menu calls), so a main-thread caller would deadlock.
    guard: Mutex<Guard>,
    /// Since when an employee has been working on this computer; None while nothing runs.
    working_since: Mutex<Option<Instant>>,
    /// The running runner's stdin, for the control channel's answers.
    control: ControlPipe,
    /// The tray's 「停止桌面操作」, enabled while the banner is up.
    stop_desktop_item: Mutex<Option<MenuItem<Wry>>>,
    /// This build's own server, when it has one (`connect::DEFAULT_SERVER_KEY`).
    default_server: Option<String>,
    /// The pairing under way was started by 「连接这台电脑」, so its end goes back to the workspace.
    connecting: AtomicBool,
}

impl Device {
    fn settings(&self) -> Option<Settings> {
        Settings::load(&self.paths.settings)
    }

    /// The server the workspace shows: the paired one, else the one the person signed in to.
    fn server(&self) -> Option<String> {
        self.settings()
            .map(|settings| settings.server)
            .or_else(|| connect::Chosen::load(&self.paths.workspace).map(|chosen| chosen.server))
    }
}

/// Passes the supervisor's news to the tray and the window, and saves a pairing that worked.
struct Tray(AppHandle);

impl Observer for Tray {
    fn changed(&self, state: &State) {
        let device = self.0.state::<Device>();
        *device.state.lock().unwrap() = state.clone();
        show_state(&self.0, state);
        // A new runner has no session: no banner, no stop key.
        if desktop_guard::runner_gone(state) {
            guard_do(&self.0, Guard::reset);
            self.working(false);
        }
    }

    fn working(&self, working: bool) {
        let device = self.0.state::<Device>();
        *device.working_since.lock().unwrap() = working.then(Instant::now);
    }

    fn desktop(&self, event: DesktopEvent) {
        let cursor = cursor(&self.0);
        guard_do(&self.0, |guard| guard.on_event(&event, cursor));
    }

    fn paired(&self) {
        let device = self.0.state::<Device>();
        let Some(settings) = device.pending.lock().unwrap().take() else {
            return;
        };
        if let Err(error) = settings.save(&device.paths.settings) {
            eprintln!(
                "[device] could not save {}: {error}",
                device.paths.settings.display()
            );
        }
        // A paired computer should come back online after a restart without anybody touching it
        // (stage 1, criterion 4). It can be turned off again from the tray.
        let identifier = self.0.config().identifier.clone();
        match autostart::set(true, &identifier) {
            Ok(()) => set_autostart_check(&self.0, true),
            Err(error) => eprintln!("[device] could not turn on start at login: {error}"),
        }
        // A code for another server than the one being chatted with: its window goes with it.
        if let Some(chosen) = connect::Chosen::load(&device.paths.workspace) {
            if chosen.server != settings.server {
                close_workspace(&self.0);
            }
            if let Err(error) = connect::Chosen::forget(&device.paths.workspace) {
                eprintln!("[device] could not forget the chosen server: {error}");
            }
        }
        tell_page(&self.0);
        // Paired: the person's next step is the workspace itself, or back to it.
        if device.connecting.swap(false, Ordering::SeqCst) {
            if let Some(window) = self.0.get_webview_window("main") {
                let _ = window.hide();
            }
        }
        show_workspace(&self.0);
    }

    fn desktop_permission(&self) {
        let Some(window) = self.0.get_webview_window("main") else {
            return;
        };
        let visible =
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
        let device = self.0.state::<Device>();
        let mut raised = device.desktop_raised.lock().unwrap();
        let now = Instant::now();
        match desktop_permissions::react(visible, *raised, now) {
            desktop_permissions::Reaction::Scroll => scroll_to_desktop(&self.0),
            desktop_permissions::Reaction::Raise => {
                *raised = Some(now);
                show_window(&self.0);
                scroll_to_desktop(&self.0);
            }
            desktop_permissions::Reaction::Nothing => {}
        }
    }
}

// --- desktop session guard (sub-project 2, write phase) ---

/// Decide with the guard, then carry the decision out, under its lock so the runner's lines, the
/// mouse check and the tray are handled one at a time. Not on the main thread (see `Device::guard`).
fn guard_do(app: &AppHandle, decide: impl FnOnce(&mut Guard) -> Vec<GuardAction>) {
    let device = app.state::<Device>();
    // A panic elsewhere while it was held leaves the guard's state as it was; carrying on with it
    // beats taking the runner's output thread down too.
    let mut guard = device
        .guard
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let actions = decide(&mut guard);
    desktop_guard::apply(&mut guard, actions, &mut Shell(app));
}

fn cursor(app: &AppHandle) -> Option<(f64, f64)> {
    app.cursor_position()
        .ok()
        .map(|position| (position.x, position.y))
}

/// The guard's actions on the banner window, the stop key and the runner's stdin.
struct Shell<'a>(&'a AppHandle);

impl Shell<'_> {
    fn banner(&self) -> Result<tauri::WebviewWindow, String> {
        self.0
            .get_webview_window(desktop_guard::BANNER_LABEL)
            .ok_or_else(|| "没有提示条窗口".to_string())
    }

    /// The banner's words: its title for screen readers, and which of its words the page shows.
    fn say(&self, window: &tauri::WebviewWindow, banner: Banner) -> Result<(), String> {
        let _ = window.set_title(&desktop_guard::banner_title(banner));
        self.0
            .emit_to(
                desktop_guard::BANNER_LABEL,
                desktop_guard::BANNER_EVENT,
                desktop_guard::BannerView { state: banner },
            )
            .map_err(|error| error.to_string())
    }
}

impl Effects for Shell<'_> {
    fn show_banner(&mut self, banner: Banner) -> Result<(), String> {
        let window = self.banner()?;
        if let Ok(Some(monitor)) = window.primary_monitor() {
            let area = monitor.work_area();
            let (x, y) = desktop_guard::banner_origin(
                (area.position.x, area.position.y),
                area.size.width,
                monitor.scale_factor(),
            );
            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        }
        // Shown, never focused: whatever the person is typing into keeps the keyboard.
        window.show().map_err(|error| error.to_string())?;
        window
            .set_ignore_cursor_events(true)
            .map_err(|error| error.to_string())?;
        self.say(&window, banner)?;
        if !window.is_visible().map_err(|error| error.to_string())? {
            return Err("提示条窗口没有显示".into());
        }
        set_stop_desktop_item(self.0, true);
        Ok(())
    }

    fn update_banner(&mut self, banner: Banner) -> Result<(), String> {
        let window = self.banner()?;
        self.say(&window, banner)
    }

    fn hide_banner(&mut self) {
        if let Some(window) = self.0.get_webview_window(desktop_guard::BANNER_LABEL) {
            let _ = window.hide();
        }
        set_stop_desktop_item(self.0, false);
    }

    fn register_hotkey(&mut self) -> Result<(), HotkeyError> {
        register_stop_key(self.0)
    }

    fn unregister_hotkey(&mut self) {
        unregister_stop_key(self.0)
    }

    fn notice(&mut self, text: &'static str) {
        eprintln!("[device] {text}");
        let device = self.0.state::<Device>();
        let state = device.state.lock().unwrap().label();
        if let Some(item) = menu_item(&device.status_item) {
            let _ = item.set_text(format!("状态：{state} · {text}"));
        }
        if let Some(tray) = self.0.tray_by_id("device") {
            let _ = tray.set_tooltip(Some(format!("{PRODUCT} · {text}")));
        }
    }

    fn clear_notice(&mut self) {
        let state = self.0.state::<Device>().state.lock().unwrap().clone();
        show_state(self.0, &state);
    }

    fn send(&mut self, line: &str) -> std::io::Result<()> {
        self.0.state::<Device>().control.send(line)
    }
}

/// The stop key, Ctrl+Alt+Esc (⌃⌥⎋ on a Mac): the one place it is registered, for a session only.
/// The plugin does the registering on the main thread and this waits for the answer (ruling C5:
/// no `session-ready` without the key). That is safe here: the guard's lock, which the caller holds,
/// is never taken on the main thread. Linux has no plugin (see `main`), so no key and no session.
/// Always asks the system, never the plugin's list: an unregistering still queued on the main
/// thread (see below) runs first there, so only the system's answer says the key is up.
fn register_stop_key(app: &AppHandle) -> Result<(), HotkeyError> {
    let Some(shortcuts) = app.try_state::<GlobalShortcut<Wry>>() else {
        return Err(HotkeyError::Unsupported);
    };
    shortcuts
        .register(desktop_guard::stop_shortcut())
        .map_err(|error| match error {
            // The system's refusal: only some of these mean another program holds the key.
            tauri_plugin_global_shortcut::Error::GlobalHotkey(message) => {
                desktop_guard::hotkey_refusal(message)
            }
            // The event loop is gone or never answered: nothing to tell the person.
            other => HotkeyError::Failed(other.to_string()),
        })
}

/// Must be harmless when the key is not registered: a failed or replaced session unregisters too.
/// Handed to the main thread without waiting, so a session that ends never waits on it; a later
/// registration is queued behind it there, so it cannot be undone by it.
fn unregister_stop_key(app: &AppHandle) {
    let Some(shortcuts) = app.try_state::<GlobalShortcut<Wry>>() else {
        return;
    };
    if !shortcuts.is_registered(desktop_guard::stop_shortcut()) {
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let shortcuts = handle.state::<GlobalShortcut<Wry>>();
        if let Err(error) = shortcuts.unregister(desktop_guard::stop_shortcut()) {
            eprintln!("[device] could not unregister the stop key: {error}");
        }
    });
}

/// The stop key's plugin. Its handler runs on the main thread, where the guard is never locked, so
/// the stop goes through a thread of its own, as the tray's button does.
fn stop_key_plugin() -> tauri::plugin::TauriPlugin<Wry> {
    use tauri_plugin_global_shortcut::ShortcutState;
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state == ShortcutState::Pressed && *shortcut == desktop_guard::stop_shortcut()
            {
                let app = app.clone();
                std::thread::spawn(move || guard_do(&app, |guard| guard.on_stop("hotkey")));
            }
        })
        .build()
}

fn set_stop_desktop_item(app: &AppHandle, enabled: bool) {
    if let Some(item) = menu_item(&app.state::<Device>().stop_desktop_item) {
        let _ = item.set_enabled(enabled);
    }
}

/// A tray menu item, cloned out of its slot so the slot's lock is not held while the item changes:
/// off the main thread, changing it waits for the main thread, which takes these locks too (`quit`,
/// `restart_app`, the tray's menu).
fn menu_item<T: Clone>(slot: &Mutex<Option<T>>) -> Option<T> {
    slot.lock().unwrap().clone()
}

/// The banner, made at start-up and kept hidden until a session (see `desktop_guard::BANNER_WINDOW`).
fn create_banner(app: &AppHandle) -> tauri::Result<()> {
    let config = &desktop_guard::BANNER_WINDOW;
    WebviewWindowBuilder::new(app, config.label, WebviewUrl::App(config.page.into()))
        .title(desktop_guard::banner_title(Banner::Watching))
        .inner_size(config.width, config.height)
        .always_on_top(config.always_on_top)
        .decorations(config.decorations)
        .skip_taskbar(config.skip_taskbar)
        .focused(config.focused)
        .focusable(config.focusable)
        .resizable(config.resizable)
        .visible_on_all_workspaces(config.visible_on_all_workspaces)
        .visible(config.visible)
        .build()?;
    Ok(())
}

/// The mouse check: every `POLL_MS`, while a session is on and no `--headed` step is under way, the
/// cursor is compared with where it started; a move stops the session, and so does a cursor that
/// keeps failing to be read. A session just approved first waits here for the mouse to rest. Until
/// this thread has told the guard it runs, no session is ready, and once it leaves its loop (a
/// panic) no session is again. Not on Linux, which has no write actions.
fn watch_the_mouse(app: &AppHandle) {
    /// Dropped only when the loop is left: the guard then stops counting on the check.
    struct Ended(AppHandle);
    impl Drop for Ended {
        fn drop(&mut self) {
            guard_do(&self.0, Guard::mouse_check_ended);
        }
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("desktop-mouse".into())
        .spawn(move || {
            guard_do(&app, |guard| {
                guard.mouse_check_started();
                Vec::new()
            });
            let _ended = Ended(app.clone());
            loop {
                std::thread::sleep(std::time::Duration::from_millis(desktop_guard::POLL_MS));
                guard_do(&app, |guard| guard.poll(|| cursor(&app)));
            }
        });
    // The guard was never told the check runs, so every session gets `session-failed`.
    if let Err(error) = spawned {
        eprintln!(
            "[device] could not start the mouse check; no desktop session can start: {error}"
        );
    }
}

// --- end desktop session guard ---

fn show_state(app: &AppHandle, state: &State) {
    let label = state.label();
    if let Some(item) = menu_item(&app.state::<Device>().status_item) {
        let _ = item.set_text(format!("状态：{label}"));
    }
    if let Some(tray) = app.tray_by_id("device") {
        let _ = tray.set_tooltip(Some(format!("{PRODUCT} · {label}")));
    }
}

fn set_autostart_check(app: &AppHandle, on: bool) {
    if let Some(item) = menu_item(&app.state::<Device>().autostart_item) {
        let _ = item.set_checked(on);
    }
}

/// Stop whatever is running, then supervise the runner for `settings`. Nothing while quitting
/// (final review M5): a supervisor installed after Quit stopped the last one would be joined on the
/// main thread at Exit while it waits for the main thread.
fn start(app: &AppHandle, settings: Settings, pair_code: Option<String>) -> Result<(), String> {
    let device = app.state::<Device>();
    if device.quitting.load(Ordering::SeqCst) {
        return Ok(());
    }
    stop(app);
    let pairing = pair_code.is_some();
    if pairing {
        // What was stopped for it said so last.
        *device.state.lock().unwrap() = State::Pairing;
    }
    let program = sidecar::sidecar_path().map_err(|error| error.to_string())?;
    *device.pending.lock().unwrap() = pairing.then(|| settings.clone());
    let launcher = RunnerLauncher {
        program,
        data_dir: device.paths.data_dir.clone(),
        settings,
        pair_code,
        browser: device.browser.clone(),
        desktop_helper: sidecar::agent_desktop_path().ok(),
        log: device.paths.log.clone(),
        control: device.control.clone(),
    };
    let supervisor = Supervisor::start(
        launcher,
        Policy::default(),
        pairing,
        Box::new(Tray(app.clone())),
    );
    *device.supervisor.lock().unwrap() = Some(supervisor);
    Ok(())
}

/// Stop the runner and everything under it, waiting for that to finish.
fn stop(app: &AppHandle) {
    let taken = app.state::<Device>().supervisor.lock().unwrap().take();
    if let Some(mut supervisor) = taken {
        supervisor.stop();
    }
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        keep_on_screen(&window);
        let _ = window.set_focus();
    }
}

fn monitor_of(window: &tauri::WebviewWindow) -> Option<tauri::Monitor> {
    window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
}

/// The device window with all of it on its screen (`workspace::inside`).
fn keep_on_screen(window: &tauri::WebviewWindow) {
    // Moved onto a screen of another scale it changes its size, so it is measured once more.
    if bring_inside(window) {
        bring_inside(window);
    }
}

/// Whether the window had to be moved.
fn bring_inside(window: &tauri::WebviewWindow) -> bool {
    if window.is_maximized().unwrap_or(false) {
        return false;
    }
    let Some(monitor) = monitor_of(window) else {
        return false;
    };
    let (Ok(at), Ok(outer), Ok(inner)) = (
        window.outer_position(),
        window.outer_size(),
        window.inner_size(),
    ) else {
        return false;
    };
    // Not drawn yet (X11): where it will be is not known.
    if outer.width == 0 || outer.height == 0 {
        return false;
    }
    let area = monitor.work_area();
    let Some((x, y, w, h)) = workspace::inside(
        (
            area.position.x,
            area.position.y,
            area.size.width,
            area.size.height,
        ),
        (at.x, at.y, outer.width, outer.height),
        (10.0 * monitor.scale_factor()) as u32,
    ) else {
        return false;
    };
    if (w, h) != (outer.width, outer.height) {
        // A size is given without the frame.
        let _ = window.set_size(tauri::PhysicalSize::new(
            w.saturating_sub(outer.width.saturating_sub(inner.width)),
            h.saturating_sub(outer.height.saturating_sub(inner.height)),
        ));
    }
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    true
}

// --- 工作台 window (src/workspace.rs) ---

/// The workspace window, made on first use for the paired server, or for the one the person signed in
/// to without pairing. Neither yet: the device window, which is where one is chosen.
fn show_workspace(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(workspace::LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let Some(server) = app.state::<Device>().server() else {
        show_window(app);
        return;
    };
    // Made on a thread of its own: this is called from the tray's and single-instance's synchronous
    // callbacks, where making a window can deadlock on Windows. One at a time, so a double click
    // does not try to make it twice.
    static CREATING: AtomicBool = AtomicBool::new(false);
    if CREATING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        if app.get_webview_window(workspace::LABEL).is_none() {
            if let Err(error) = create_workspace(&app, &server) {
                eprintln!("[device] could not open the workspace window: {error}");
                show_window(&app);
            }
            // 「更换服务器」 while it was being made: a window for the old server must not stay.
            let current = app.state::<Device>().server();
            if current.as_deref() != Some(server.as_str()) {
                close_workspace(&app);
            }
        }
        CREATING.store(false, Ordering::SeqCst);
    });
}

fn create_workspace(app: &AppHandle, server: &str) -> Result<(), String> {
    let start = workspace::start_url(server)?;
    let origin = start.clone();
    let asked = app.clone();
    let note = workspace::page_note(
        &start,
        &app.package_info().version.to_string(),
        connected_id(app).as_deref(),
    );
    let window = WebviewWindowBuilder::new(app, workspace::LABEL, WebviewUrl::External(start))
        .title(workspace::TITLE)
        .inner_size(workspace::WIDTH, workspace::HEIGHT)
        .min_inner_size(800.0, 560.0)
        // Shown once placed on the screen below.
        .visible(false)
        // The web app's own HTML5 drop (attachments in the chat composer) needs this on Windows.
        .disable_drag_drop_handler()
        .initialization_script(note)
        // The note above is as old as the window; a page loaded later is told how things are now.
        .on_page_load(|window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                tell_page(window.app_handle());
            }
        })
        .on_navigation(|url| match workspace::navigation(url) {
            workspace::Navigation::Allow => true,
            workspace::Navigation::System(url) => {
                open_externally(&url);
                false
            }
            workspace::Navigation::Deny => false,
        })
        .on_new_window(
            move |url, _features| match workspace::new_window(&origin, &url) {
                workspace::NewWindow::Connect => {
                    show_connect(&asked);
                    tauri::webview::NewWindowResponse::Deny
                }
                workspace::NewWindow::Allow => tauri::webview::NewWindowResponse::Allow,
                workspace::NewWindow::System(url) => {
                    open_externally(&url);
                    tauri::webview::NewWindowResponse::Deny
                }
                workspace::NewWindow::Deny => tauri::webview::NewWindowResponse::Deny,
            },
        )
        .build()
        .map_err(|error| error.to_string())?;
    place_workspace(&window);
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// Size and centre the window inside its monitor's work area (see `workspace::fit`).
fn place_workspace(window: &tauri::WebviewWindow) {
    let Some(monitor) = monitor_of(window) else {
        let _ = window.center();
        return;
    };
    let area = monitor.work_area();
    // What the title bar and borders add, so the whole window fits, not only its content.
    let (frame_w, frame_h) = match (window.outer_size(), window.inner_size()) {
        (Ok(outer), Ok(inner)) => (
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        ),
        _ => (0, 0),
    };
    let (x, y, w, h) = workspace::fit(
        area.position.x,
        area.position.y,
        area.size.width,
        area.size.height,
        monitor.scale_factor(),
        frame_w,
        frame_h,
    );
    let _ = window.set_size(tauri::PhysicalSize::new(w, h));
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

fn open_externally(url: &tauri::Url) {
    if let Err(error) = workspace::open_in_system(url) {
        eprintln!("[device] could not open {url} in the browser: {error}");
    }
}

/// Close the workspace window, for a pairing that no longer holds (its server is gone). Waits until
/// it is gone, so a window for another server can be made right after. Never on the main thread,
/// which is what closes it.
fn close_workspace(app: &AppHandle) {
    let Some(window) = app.get_webview_window(workspace::LABEL) else {
        return;
    };
    let _ = window.destroy();
    let asked = Instant::now();
    while app.get_webview_window(workspace::LABEL).is_some()
        && asked.elapsed() < std::time::Duration::from_secs(3)
    {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// The device window's 「打开工作台」.
#[tauri::command]
async fn open_workspace(app: AppHandle) {
    show_workspace(&app);
}

/// This computer's id for the page, once it is paired. An id left by an earlier pairing is not one.
fn connected_id(app: &AppHandle) -> Option<String> {
    let device = app.state::<Device>();
    device.settings()?;
    connect::device_id(&device.paths.data_dir)
}

/// Say something to the workspace page, as `note` writes it for the server's own origin. The window is
/// only ever hidden, so the page that asked is still there; without one there is nobody to tell.
fn say_to_page(app: &AppHandle, note: impl FnOnce(&tauri::Url) -> String) {
    let Some(window) = app.get_webview_window(workspace::LABEL) else {
        return;
    };
    let Some(server) = app.state::<Device>().server() else {
        return;
    };
    let Ok(start) = workspace::start_url(&server) else {
        return;
    };
    let _ = window.eval(note(&start));
}

/// Tell the workspace page which computer it is on, now (see `workspace::page_note`).
fn tell_page(app: &AppHandle) {
    say_to_page(app, |server| {
        workspace::page_note(
            server,
            &app.package_info().version.to_string(),
            connected_id(app).as_deref(),
        )
    });
}

/// Back from 「连接这台电脑」 to the settings: the person closed the window at that step, or opened it from
/// the tray's 「设备设置…」. What the page asked for then does not come up again with the next thing this
/// window is needed for.
fn leave_connect(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.leaveConnect && window.leaveConnect()");
    }
}

/// The window, at 「连接这台电脑」: what the page's button brings up. Nothing is connected by it.
fn show_connect(app: &AppHandle) {
    show_window(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.showConnect && window.showConnect()");
    }
}

/// 「登录」: remember the server and open its workspace, where the person signs in. `anyway` skips the
/// question whether it answers: this app's own requests can be blocked where the web view's are not.
#[tauri::command]
async fn open_server(app: AppHandle, server: String, anyway: bool) -> Result<(), String> {
    let server = sidecar::complete_server(&server)?;
    let device = app.state::<Device>();
    if let Some(current) = device.settings() {
        if current.server != server {
            return Err(already_paired(&current.server));
        }
    }
    if !anyway {
        let version = app.package_info().version.to_string();
        connect::Server::new(&server, &version)?.answers().await?;
    }
    if device.server().as_deref() != Some(server.as_str()) {
        close_workspace(&app);
        connect::Chosen {
            server: server.clone(),
        }
        .save(&device.paths.workspace)
        .map_err(|error| format!("无法记住这个服务器：{error}"))?;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    show_workspace(&app);
    Ok(())
}

fn already_paired(server: &str) -> String {
    format!("这台电脑已配对到 {server}。要配对到新的服务器，请先点「更换服务器」。")
}

/// The person's sign-in at the chosen server, from this app's own web view, and a way to ask with it.
/// Not in a synchronous command: reading cookies there deadlocks on Windows.
fn signed_in(app: &AppHandle) -> Result<(connect::Server, String, String), connect::Refusal> {
    let sign_in = || connect::Refusal::sign_in(connect::SIGN_IN_FIRST);
    let server = app.state::<Device>().server().ok_or_else(sign_in)?;
    let url = workspace::start_url(&server).map_err(connect::Refusal::new)?;
    // The windows share one web view profile, so either answers for the server.
    let window = app
        .get_webview_window(workspace::LABEL)
        .or_else(|| app.get_webview_window("main"))
        .ok_or_else(sign_in)?;
    let cookies = window
        .cookies_for_url(url)
        .map_err(|error| connect::Refusal::new(format!("读不到登录状态：{error}")))?;
    let cookie = connect::cookie_header(cookies.iter().map(|cookie| cookie.name_value()))
        .ok_or_else(sign_in)?;
    let version = app.package_info().version.to_string();
    let asking = connect::Server::new(&server, &version).map_err(connect::Refusal::new)?;
    Ok((asking, cookie, server))
}

/// How this computer stands with the person signed in as `account` (`connect::standing`).
async fn standing(
    app: &AppHandle,
    asking: &connect::Server,
    cookie: &str,
    account: &str,
) -> connect::Standing {
    let device = app.state::<Device>();
    let Some(settings) = device.settings() else {
        return connect::standing(None, account, None);
    };
    let online = || matches!(*device.state.lock().unwrap(), State::Online);
    let mut listed = None;
    if let Some(id) = connect::device_id(&device.paths.data_dir) {
        listed = asking.listed(cookie, &id).await;
        // The runner is a moment ahead of the server's list when it has only just connected.
        if online() && listed == Some(Some(false)) {
            let _ = tauri::async_runtime::spawn_blocking(|| {
                std::thread::sleep(std::time::Duration::from_millis(1500));
            })
            .await;
            listed = asking.listed(cookie, &id).await;
        }
    }
    let settled = std::fs::metadata(&device.paths.settings)
        .and_then(|file| file.modified())
        .ok()
        .and_then(|paired| paired.elapsed().ok())
        .is_some_and(|age| age > connect::SETTLED);
    let paired = connect::Paired {
        account: settings.account.as_deref(),
        online: online(),
        settled,
    };
    connect::standing(Some(paired), account, listed)
}

/// Whose account 「连接这台电脑」 would connect to and what that allows there, for the person to read
/// before they press it, and whether it is connected to it already.
#[tauri::command]
async fn connect_prompt(app: AppHandle) -> Result<connect::Prompt, connect::Refusal> {
    let (asking, cookie, server) = signed_in(&app)?;
    let account = asking.account(&cookie).await?;
    Ok(connect::Prompt {
        standing: standing(&app, &asking, &cookie, &account.id).await,
        account,
        server: connect::host_of(&server),
        employees_run_on: asking.employees_run_on().await,
    })
}

/// Back to the workspace, with nothing connected. `declined` is 「暂不」: the conversation that asked
/// stops waiting for this computer. Going there to sign in first is not an answer.
#[tauri::command]
async fn connect_later(app: AppHandle, declined: bool) {
    if declined {
        say_to_page(&app, workspace::declined_note);
    }
    back_to_workspace(&app);
}

fn back_to_workspace(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    show_workspace(app);
}

/// 「连接这台电脑」, pressed in this window under the name `account` (an id) shows. Asks the server for
/// a pairing code as that person and pairs with it, exactly as a typed code does.
#[tauri::command]
async fn connect_computer(app: AppHandle, account: String) -> Result<(), connect::Refusal> {
    let (asking, cookie, server) = signed_in(&app)?;
    // Somebody else signed in since the name was drawn: their account was never shown.
    if asking.account(&cookie).await?.id != account {
        return Err(connect::Refusal::new(
            "工作台里换了账号，请看清上面的账号后再点一次。",
        ));
    }
    // It came back by itself since the window was drawn: nothing to pair, only somewhere to go.
    if standing(&app, &asking, &cookie, &account).await == connect::Standing::Connected {
        back_to_workspace(&app);
        return Ok(());
    }
    let code = asking.pair_code(&cookie).await?;
    let device = app.state::<Device>();
    let settings = Settings {
        server,
        name: device.settings().and_then(|settings| settings.name),
        account: Some(account),
    };
    start_pairing(&app, settings, code, true).map_err(connect::Refusal::new)
}

/// The window a launch brings up: the workspace once a server is known, otherwise the first step.
fn show_front(app: &AppHandle) {
    if app.state::<Device>().server().is_some() {
        show_workspace(app);
    } else {
        show_window(app);
    }
}

// --- end 工作台 window ---

/// Quit, on a thread of its own: stopping the runner can take its grace period, and the event loop
/// must keep answering meanwhile or the OS reports the app as not responding.
fn quit(app: &AppHandle) {
    let device = app.state::<Device>();
    if device.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(item) = menu_item(&device.status_item) {
        let _ = item.set_text("状态：正在退出…");
    }
    let app = app.clone();
    std::thread::spawn(move || {
        stop(&app);
        app.state::<Device>().stopped.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    state: State,
    label: String,
    paired: bool,
    /// The account this computer is on gets its things back when it is connected again.
    comes_back: bool,
    /// The paired server, or the one signed in to without pairing.
    server: Option<String>,
    default_server: Option<String>,
    name: Option<String>,
    browser_missing: bool,
    autostart: bool,
    log: String,
    version: String,
    update: update::Status,
}

#[tauri::command]
fn status(app: AppHandle) -> View {
    let device = app.state::<Device>();
    let settings = device.settings();
    let state = device.state.lock().unwrap().clone();
    View {
        label: state.label(),
        state,
        paired: settings.is_some(),
        comes_back: connect::comes_back(&device.paths.data_dir),
        server: device.server(),
        default_server: device.default_server.clone(),
        name: settings.and_then(|s| s.name),
        browser_missing: device.browser.is_none(),
        autostart: autostart::is_enabled(&app.config().identifier),
        log: device.paths.log.display().to_string(),
        version: app.package_info().version.to_string(),
        update: app.state::<Updates>().status.lock().unwrap().clone(),
    }
}

/// Pair this computer. Returns once the runner has been started; the window follows the state.
#[tauri::command]
async fn pair(app: AppHandle, server: String, code: String, name: String) -> Result<(), String> {
    let (settings, code) = sidecar::validate_pairing(&server, &code, &name)?;
    if let Some(current) = app.state::<Device>().settings() {
        if current.server != settings.server {
            // The runner refuses this too, with a message in English; saying it here is kinder.
            return Err(already_paired(&current.server));
        }
    }
    start_pairing(&app, settings, code, false)
}

/// The one run that is given a pairing code. `connecting` when 「连接这台电脑」 asked for it.
fn start_pairing(
    app: &AppHandle,
    settings: Settings,
    code: String,
    connecting: bool,
) -> Result<(), String> {
    let device = app.state::<Device>();
    // From here until the runner says it paired, nobody can say whose this computer is: the server may
    // take the code and the answer never arrive, and it is the account before that the runner goes on
    // working for. So the name is dropped first, and the file's date says when this was tried.
    if let Some(held) = device.settings() {
        let unclaimed = Settings {
            account: None,
            ..held
        };
        unclaimed
            .save(&device.paths.settings)
            .map_err(|error| format!("没能保存设备端的设置，请再试一次：{error}"))?;
    }
    *device.state.lock().unwrap() = State::Pairing;
    device.connecting.store(connecting, Ordering::SeqCst);
    start(app, settings, Some(code)).inspect_err(|error| {
        // The runner that was working is stopped by now, and nothing else will say that this is over.
        let failed = State::Failed {
            message: format!("无法启动设备端服务：{error}"),
            before: Some(Before::Untouched),
        };
        *device.state.lock().unwrap() = failed.clone();
        show_state(app, &failed);
    })
}

/// Unpair this computer from its server, so it can be paired to another (the old server is not
/// reachable to be asked first, which is the usual reason for this). The runner is stopped, the
/// pairing forgotten, and the window shows the form; the old server keeps a device record that its
/// owner can remove on 「电脑与设备」. Pairing again replaces the runner's token. A server that was
/// only signed in to is forgotten the same way.
#[tauri::command]
async fn forget_server(app: AppHandle) -> Result<(), String> {
    let device = app.state::<Device>();
    if device.quitting.load(Ordering::SeqCst) {
        return Ok(());
    }
    stop(&app);
    *device.pending.lock().unwrap() = None;
    Settings::forget(&device.paths.settings)
        .map_err(|error| format!("无法清除原来的配对记录：{error}"))?;
    connect::Chosen::forget(&device.paths.workspace)
        .map_err(|error| format!("无法清除原来的服务器：{error}"))?;
    *device.state.lock().unwrap() = State::Unpaired;
    show_state(&app, &State::Unpaired);
    close_workspace(&app);
    Ok(())
}

/// Start the runner again, after it was given up on or stopped.
#[tauri::command]
async fn restart(app: AppHandle) -> Result<(), String> {
    let settings = app
        .state::<Device>()
        .settings()
        .ok_or_else(|| "这台电脑还没有配对。".to_string())?;
    start(&app, settings, None)
}

/// The folders this computer offers its owner's 分身, changed by running the sidecar once (see
/// roots.rs). They are those of the account this computer is connected to: the runner keeps every
/// account's apart. One added before any account was connected is the first one's.
fn folders(app: &AppHandle, command: roots::RootCommand) -> Result<roots::Listing, String> {
    let program = sidecar::sidecar_path().map_err(|error| error.to_string())?;
    roots::run(&program, &app.state::<Device>().paths.data_dir, &command)
}

#[tauri::command]
async fn list_roots(app: AppHandle) -> Result<roots::Listing, String> {
    folders(&app, roots::RootCommand::List)
}

/// Offer a folder, `read` or `write` as the person at this computer chose (RES2 D3; only those two
/// words are accepted). The runner checks it again and refuses one over its own files.
#[tauri::command]
async fn add_root(
    app: AppHandle,
    name: String,
    path: String,
    mode: String,
) -> Result<roots::Listing, String> {
    let (name, path, mode) = roots::validate_add(&name, &path, &mode)?;
    folders(&app, roots::RootCommand::Add { name, path, mode })
}

#[tauri::command]
async fn remove_root(app: AppHandle, reference: String) -> Result<roots::Listing, String> {
    folders(&app, roots::RootCommand::Remove { reference })
}

/// The local MCP apps, changed by running the sidecar once (see apps.rs). Commands and keys stay in
/// the runner's file on this computer; the runner prints env values masked.
fn app_reply(app: &AppHandle, command: apps::AppCommand) -> Result<serde_json::Value, String> {
    let program = sidecar::sidecar_path().map_err(|error| error.to_string())?;
    apps::run(&program, &app.state::<Device>().paths.data_dir, &command)
}

#[tauri::command]
async fn list_apps(app: AppHandle) -> Result<serde_json::Value, String> {
    app_reply(&app, apps::AppCommand::List).map(|reply| apps::listing_of(&reply))
}

#[tauri::command]
async fn add_app(
    app: AppHandle,
    definition: serde_json::Value,
) -> Result<serde_json::Value, String> {
    apps::validate_app(&definition)?;
    app_reply(&app, apps::AppCommand::Add(definition)).map(|reply| apps::listing_of(&reply))
}

#[tauri::command]
async fn remove_app(app: AppHandle, target: String) -> Result<serde_json::Value, String> {
    let target = apps::validate_target(&target)?;
    app_reply(&app, apps::AppCommand::Remove(target)).map(|reply| apps::listing_of(&reply))
}

/// Start the app once and list its tools. Returns `{ tools, count }`.
#[tauri::command]
async fn test_app(app: AppHandle, target: String) -> Result<serde_json::Value, String> {
    let target = apps::validate_target(&target)?;
    app_reply(&app, apps::AppCommand::Test(target))
}

#[tauri::command]
async fn set_app_enabled(
    app: AppHandle,
    target: String,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    let target = apps::validate_target(&target)?;
    let command = if enabled {
        apps::AppCommand::Enable(target)
    } else {
        apps::AppCommand::Disable(target)
    };
    app_reply(&app, command).map(|reply| apps::listing_of(&reply))
}

// --- app discovery (sub-project 3) ---
/// What this computer could offer, by name. Returns the runner's whole reply (`candidates`, ...).
#[tauri::command]
async fn discover_apps(app: AppHandle) -> Result<serde_json::Value, String> {
    app_reply(&app, apps::AppCommand::Discover)
}

/// Register a discovered candidate and test it. Returns `{ app, tools, apps }`.
#[tauri::command]
async fn enable_candidate(app: AppHandle, candidate: String) -> Result<serde_json::Value, String> {
    let candidate = apps::validate_target(&candidate)?;
    app_reply(&app, apps::AppCommand::EnableCandidate(candidate))
}
// --- end app discovery ---

/// The notices bundled as resources (tauri.bundle.conf.json) that the 「关于」 section may show.
const BUNDLED_NOTICES: [&str; 5] = [
    "LICENSE",
    "THIRD-PARTY-NOTICES.md",
    "licenses/agent-desktop/LICENSE",
    "licenses/agent-desktop/THIRD-PARTY.md",
    "licenses/agent-desktop/COPYRIGHT",
];

/// `name` if it is one of the bundled notices, exactly. Anything else is refused, never resolved.
fn bundled_notice(name: &str) -> Result<&'static str, String> {
    BUNDLED_NOTICES
        .into_iter()
        .find(|notice| *notice == name)
        .ok_or_else(|| "没有这份许可文件。".to_string())
}

/// One of the bundled notices, for the 「关于」 section.
#[tauri::command]
fn read_bundled_text(app: AppHandle, name: String) -> Result<String, String> {
    let name = bundled_notice(&name)?;
    let mut path = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?;
    path.extend(name.split('/'));
    std::fs::read_to_string(&path).map_err(|error| format!("无法读取 {name}：{error}"))
}

/// Whether this computer lets the app read and operate windows, as the bundled agent-desktop says.
/// The helper is given up to five seconds, on a blocking thread of its own.
#[tauri::command]
async fn desktop_permissions(
    app: AppHandle,
) -> Result<desktop_permissions::DesktopPermissionView, String> {
    let home = app.state::<Device>().paths.probe.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let platform = std::env::consts::OS;
        let reply = match desktop_permissions::command_for(platform) {
            Some(command) => {
                let program = sidecar::agent_desktop_path().map_err(|error| error.to_string())?;
                desktop_permissions::run(&program, &[command], &home, desktop_permissions::TIMEOUT)?
            }
            None => String::new(),
        };
        desktop_permissions::view_for(platform, &reply)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Open System Settings at the pane for `kind` (`accessibility` or `screen`). macOS only.
#[tauri::command]
fn open_desktop_settings(kind: String) -> Result<(), String> {
    let url = desktop_permissions::settings_url(&kind).ok_or("没有这个设置项。")?;
    if !cfg!(target_os = "macos") {
        return Err("只有 macOS 需要在系统设置里开启。".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map_err(|error| error.to_string())
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err("无法打开系统设置。".into())
            }
        })
}

/// Start this app again, for a grant macOS applies only to a new process. The runner's tree is
/// stopped first, as on Quit, so the new copy does not find a second runner using the same token.
#[tauri::command]
fn restart_app(app: AppHandle) {
    let device = app.state::<Device>();
    if device.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(item) = menu_item(&device.status_item) {
        let _ = item.set_text("状态：正在重新打开…");
    }
    // The new process gets this one's arguments, `--autostart` included: this note makes it show
    // its window all the same.
    if let Err(error) = desktop_permissions::mark_show_once(&device.paths.show_once) {
        eprintln!("[device] could not leave the show-window note: {error}");
    }
    let app = app.clone();
    std::thread::spawn(move || {
        stop(&app);
        app.state::<Device>().stopped.store(true, Ordering::SeqCst);
        // From a thread other than the main one, this asks the event loop to exit and restarts on
        // its Exit, which `run` below lets through because the runner is already stopped.
        app.restart();
    });
}

/// Refresh the 「桌面操作」 card and scroll to it, without showing or focusing the window.
fn scroll_to_desktop(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.showDesktop && window.showDesktop()");
    }
}

/// The window, opened at its folder section, for the tray's 「添加本地文件夹…」.
fn show_folders(app: &AppHandle) {
    show_window(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.showFolders && window.showFolders()");
    }
}

fn chose(app: &AppHandle, id: &str) {
    match id {
        "workspace" => show_workspace(app),
        "open" => {
            leave_connect(app);
            show_window(app);
        }
        "folders" => show_folders(app),
        // Off the main thread: the guard is never locked there.
        "stop-desktop" => {
            let app = app.clone();
            std::thread::spawn(move || guard_do(&app, |guard| guard.on_stop("button")));
        }
        "restart" => {
            let app = app.clone();
            std::thread::spawn(move || {
                if let Some(settings) = app.state::<Device>().settings() {
                    let _ = start(&app, settings, None);
                } else {
                    show_window(&app);
                }
            });
        }
        "autostart" => {
            let identifier = app.config().identifier.clone();
            let on = !autostart::is_enabled(&identifier);
            if let Err(error) = autostart::set(on, &identifier) {
                eprintln!("[device] could not change start at login: {error}");
            }
            set_autostart_check(app, autostart::is_enabled(&identifier));
        }
        "update" => update_clicked(app),
        "quit" => quit(app),
        _ => {}
    }
}

fn build_tray(app: &AppHandle, browser_missing: bool, identifier: &str) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "状态：未配对", false, None::<&str>)?;
    let browser = MenuItem::with_id(app, "browser", BROWSER_MISSING, false, None::<&str>)?;
    let workspace = MenuItem::with_id(app, "workspace", "打开工作台", true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "设备设置…", true, None::<&str>)?;
    let folders = MenuItem::with_id(app, "folders", "添加本地文件夹…", true, None::<&str>)?;
    let stop_desktop = MenuItem::with_id(app, "stop-desktop", "停止桌面操作", false, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自动启动",
        true,
        autostart::is_enabled(identifier),
        None::<&str>,
    )?;
    let restart = MenuItem::with_id(app, "restart", "重新启动设备端服务", true, None::<&str>)?;
    let updates = app.state::<Updates>();
    let update_status = updates.status.lock().unwrap().clone();
    let update_item = MenuItem::with_id(
        app,
        "update",
        update_status.label(&app.package_info().version.to_string()),
        update_status.clickable(),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let separator_two = PredefinedMenuItem::separator(app)?;
    let menu = if browser_missing {
        Menu::with_items(
            app,
            &[
                &status,
                &browser,
                &stop_desktop,
                &separator,
                &workspace,
                &open,
                &folders,
                &autostart,
                &restart,
                &update_item,
                &separator_two,
                &quit,
            ],
        )?
    } else {
        Menu::with_items(
            app,
            &[
                &status,
                &stop_desktop,
                &separator,
                &workspace,
                &open,
                &folders,
                &autostart,
                &restart,
                &update_item,
                &separator_two,
                &quit,
            ],
        )?
    };
    TrayIconBuilder::with_id("device")
        .icon(tauri::include_image!("icons/64x64.png"))
        .tooltip(PRODUCT)
        .menu(&menu)
        .on_menu_event(|app, event| chose(app, event.id().as_ref()))
        // A left click opens the workspace; the menu is on the right button. (Linux trays always
        // show the menu and send no clicks.)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_workspace(tray.app_handle());
            }
        })
        .build(app)?;
    let device = app.state::<Device>();
    *device.status_item.lock().unwrap() = Some(status);
    *device.autostart_item.lock().unwrap() = Some(autostart);
    *device.stop_desktop_item.lock().unwrap() = Some(stop_desktop);
    *updates.item.lock().unwrap() = Some(update_item);
    Ok(())
}

// --- auto-update (src/update.rs) ---

/// The updater's state. `settings` is None in a build without the release workflow's overlay.
struct Updates {
    settings: Option<update::Settings>,
    status: Mutex<update::Status>,
    /// Downloaded and verified, waiting to be installed.
    ready: Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>,
    /// When installing it last failed, in this process or in the one the installer ended.
    install_failed: Mutex<Option<Instant>>,
    /// A check or download is under way.
    busy: AtomicBool,
    item: Mutex<Option<MenuItem<Wry>>>,
}

fn set_update_status(app: &AppHandle, status: update::Status) {
    let updates = app.state::<Updates>();
    if let Some(item) = menu_item(&updates.item) {
        let _ = item.set_text(status.label(&app.package_info().version.to_string()));
        let _ = item.set_enabled(status.clickable());
    }
    if let update::Status::Failed { message } = &status {
        eprintln!("[device] update: {message}");
    }
    *updates.status.lock().unwrap() = status;
}

/// Ask GitHub for the newest release of this build's channel, then let the updater fetch its
/// manifest and download (and verify) the installer. Some(version) once one is ready.
async fn find_and_download(
    app: &AppHandle,
    settings: &update::Settings,
) -> Result<Option<String>, String> {
    let current = app.package_info().version.clone();
    update::use_the_ring_provider();
    let client = reqwest::Client::builder()
        .user_agent(format!("xiongbao-device/{current}"))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|error| format!("无法创建网络连接：{error}"))?;
    // Server releases share the list, so read on past full pages until a device release is picked.
    let mut releases: Vec<update::Release> = Vec::new();
    let mut page = 1;
    let picked = loop {
        let batch: Vec<update::Release> = client
            .get(settings.releases_url(page))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .map_err(|error| {
                format!(
                    "{}（{}）",
                    update::UNREACHABLE_HINT,
                    update::explain(&error.without_url())
                )
            })?
            .error_for_status()
            .map_err(|error| format!("GitHub 拒绝了版本列表请求：{error}"))?
            .json()
            .await
            .map_err(|error| format!("GitHub 返回的版本列表无法解析：{error}"))?;
        let page_len = batch.len();
        releases.extend(batch);
        let picked = update::pick(&releases, settings.channel, &current, &settings.repository);
        if !update::read_on(page, page_len, picked.is_some()) {
            break picked;
        }
        page += 1;
    };
    let Some(picked) = picked else {
        return Ok(None);
    };
    let manifest = tauri::Url::parse(&picked.manifest_url).map_err(|error| error.to_string())?;
    let updater = app
        .updater_builder()
        .endpoints(vec![manifest])
        // reqwest has no timeout of its own: a stalled connection would leave the check busy.
        .map(|builder| builder.timeout(std::time::Duration::from_secs(30)))
        .and_then(|builder| builder.build())
        .map_err(|error| format!("更新器设置有误：{error}"))?;
    let Some(mut found) = updater.check().await.map_err(|error| {
        format!(
            "无法读取 {} 的更新清单：{}",
            picked.tag,
            update::explain(&error)
        )
    })?
    else {
        return Ok(None);
    };
    if found.version != picked.version.to_string() {
        return Err(format!(
            "{} 的更新清单写的是版本 {}，与发布不符",
            picked.tag, found.version
        ));
    }
    if !update::signed_for(&found.signature, &found.version) {
        return Err(format!(
            "{} 的签名不是版本 {} 安装包的，没有下载",
            picked.tag, found.version
        ));
    }
    let version = found.version.clone();
    // The whole download, body included: generous for a slow line, but it does end.
    found.timeout = Some(std::time::Duration::from_secs(
        update::DOWNLOAD_TIMEOUT_SECS,
    ));
    set_update_status(
        app,
        update::Status::Downloading {
            version: version.clone(),
        },
    );
    // Verified against the key built into this app before it is returned.
    let bytes = found.download(|_, _| {}, || {}).await.map_err(|error| {
        format!(
            "下载或校验新版本 {version} 失败：{}",
            update::explain(&error)
        )
    })?;
    *app.state::<Updates>().ready.lock().unwrap() = Some((found, bytes));
    Ok(Some(version))
}

/// One check. Not on the main thread: it may go on to install, which locks the guard.
fn check_for_updates(app: &AppHandle, clicked: bool) {
    let updates = app.state::<Updates>();
    let Some(settings) = updates.settings.clone() else {
        return;
    };
    if updates.ready.lock().unwrap().is_some() {
        install_when_quiet(app, clicked);
        return;
    }
    if updates.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    set_update_status(app, update::Status::Checking);
    let result = tauri::async_runtime::block_on(find_and_download(app, &settings));
    updates.busy.store(false, Ordering::SeqCst);
    match result {
        Ok(Some(version)) => {
            set_update_status(app, update::Status::Ready { version });
            install_when_quiet(app, false);
        }
        Ok(None) => set_update_status(app, update::Status::UpToDate),
        Err(message) => set_update_status(app, update::Status::Failed { message }),
    }
}

/// Install a ready update now if a person asked, or by itself at a quiet moment (not on Linux).
fn install_when_quiet(app: &AppHandle, clicked: bool) {
    let device = app.state::<Device>();
    let in_session = device
        .guard
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .in_session();
    let since = |at: &Mutex<Option<Instant>>| at.lock().unwrap().map(|at| at.elapsed());
    let working = since(&device.working_since);
    let failed = since(&app.state::<Updates>().install_failed);
    if clicked || update::installs_by_itself(cfg!(target_os = "linux"), in_session, working, failed)
    {
        install_update(app);
    }
}

/// Stop the runner as on Quit, install, and start again on the new version. On Windows the
/// installer takes over and this process ends inside `install`. If installing fails, the runner
/// is started again and the update is kept for another try.
fn install_update(app: &AppHandle) {
    let device = app.state::<Device>();
    let updates = app.state::<Updates>();
    let Some((found, bytes)) = updates.ready.lock().unwrap().take() else {
        return;
    };
    if device.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let version = found.version.clone();
    set_update_status(
        app,
        update::Status::Installing {
            version: version.clone(),
        },
    );
    if let Some(item) = menu_item(&device.status_item) {
        let _ = item.set_text(format!("状态：正在更新到 {version}…"));
    }
    stop(app);
    device.stopped.store(true, Ordering::SeqCst);
    update::Attempt::save(&device.paths.update_attempt, &version, update::unix_now());
    match found.install(&bytes) {
        // macOS and Linux: the new version is in place; start it.
        Ok(()) => app.restart(),
        Err(error) => {
            // The installer never started: the next start has no refusal to report.
            let _ = std::fs::remove_file(&device.paths.update_attempt);
            *updates.ready.lock().unwrap() = Some((found, bytes));
            *updates.install_failed.lock().unwrap() = Some(Instant::now());
            set_update_status(
                app,
                update::Status::Failed {
                    message: format!("安装新版本 {version} 失败：{error}"),
                },
            );
            device.stopped.store(false, Ordering::SeqCst);
            device.quitting.store(false, Ordering::SeqCst);
            match device.settings() {
                Some(settings) => {
                    if let Err(error) = start(app, settings, None) {
                        *device.state.lock().unwrap() = State::Failed {
                            message: error,
                            before: None,
                        };
                    }
                    // Released before show_state: it waits for the main thread, which may be
                    // waiting for this lock in `status`.
                    let state = device.state.lock().unwrap().clone();
                    show_state(app, &state);
                }
                None => show_state(app, &State::Unpaired),
            }
        }
    }
}

fn update_clicked(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || check_for_updates(&app, true));
}

/// The window's 「检查更新」/「立即更新」, the same as the tray item.
#[tauri::command]
fn update_now(app: AppHandle) {
    update_clicked(&app);
}

/// The first check soon after start, then every few hours, sooner after one that failed; a ready update that waits for a quiet
/// moment is tried again every few minutes.
fn watch_for_updates(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("device-updates".into())
        .spawn(move || {
            let step = std::time::Duration::from_secs(5 * 60);
            std::thread::sleep(std::time::Duration::from_secs(update::FIRST_CHECK_SECS));
            loop {
                check_for_updates(&app, false);
                let status = app.state::<Updates>().status.lock().unwrap().clone();
                let next = update::next_check_secs(&status);
                let mut waited = 0;
                while waited < next {
                    std::thread::sleep(step);
                    waited += step.as_secs();
                    if app.state::<Updates>().ready.lock().unwrap().is_some() {
                        install_when_quiet(&app, false);
                    }
                }
            }
        });
}

// --- end auto-update ---

/// Set by a termination signal; read by a thread that turns it into an ordinary quit.
#[cfg(unix)]
static TERMINATE: AtomicBool = AtomicBool::new(false);

/// Logging out, `kill`, or Ctrl-C in a development terminal send a signal, not a Quit, and the default
/// action ends this process without stopping the runner, which would then keep the device online
/// with nobody watching it. The handler only sets a flag (all a signal handler may safely do); the
/// watcher thread does the quitting. A runner started after this keeps the default handlers: exec
/// resets caught signals. Windows needs none of this, because the job object ends the tree.
#[cfg(unix)]
fn route_signals_to_quit(app: &AppHandle) {
    extern "C" fn flag(_: libc::c_int) {
        TERMINATE.store(true, Ordering::SeqCst);
    }
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        // SAFETY: the handler only stores to an atomic, which is async-signal-safe.
        unsafe {
            libc::signal(
                signal,
                flag as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("device-signals".into())
        .spawn(move || loop {
            if TERMINATE.load(Ordering::SeqCst) {
                quit(&app);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        });
}

fn main() {
    let autostarted = std::env::args().any(|arg| arg == autostart::AUTOSTART_ARG);
    let builder = tauri::Builder::default()
        // Two copies would run two runners with one device token. A second launch shows the window.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_front(app);
        }));
    // The stop key, registered only during a desktop session. Not on Linux (no session there).
    let builder = if cfg!(target_os = "linux") {
        builder
    } else {
        builder.plugin(stop_key_plugin())
    };
    // The updater only in a build the release workflow gave an update key and channel (update.rs).
    let context = tauri::generate_context!();
    let plugins = &context.config().plugins.0;
    let update_settings =
        update::Settings::from_config(plugins.get(update::CONFIG_KEY), plugins.get("updater"));
    let default_server = connect::default_server(plugins.get(connect::DEFAULT_SERVER_KEY));
    let builder = if update_settings.is_some() {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    let commands: Box<tauri::ipc::InvokeHandler<Wry>> = Box::new(tauri::generate_handler![
        status,
        pair,
        forget_server,
        restart,
        list_roots,
        add_root,
        remove_root,
        list_apps,
        add_app,
        remove_app,
        test_app,
        set_app_enabled,
        // --- app discovery (sub-project 3) ---
        discover_apps,
        enable_candidate,
        // --- end app discovery ---
        desktop_permissions,
        open_desktop_settings,
        restart_app,
        read_bundled_text,
        update_now,
        open_workspace,
        open_server,
        connect_prompt,
        connect_later,
        connect_computer
    ]);
    builder
        // Only the device window, which shows this app's own pages, may call its commands: never the
        // workspace (a remote site) or the banner. Tauri refuses remote content already; this holds
        // even if a capability someday says otherwise.
        .invoke_handler(move |invoke: tauri::ipc::Invoke<Wry>| {
            if invoke.message.webview_ref().label() != "main" {
                invoke.resolver.reject("这个窗口不能调用设备端命令。");
                return true;
            }
            commands(invoke)
        })
        // Closing the window hides it; the app lives in the tray and Quit is there.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                if window.label() == "main" {
                    leave_connect(window.app_handle());
                }
            }
        })
        .setup(move |app| {
            let data = app.path().app_data_dir()?;
            let log = app
                .path()
                .app_log_dir()
                .unwrap_or_else(|_| data.join("logs"))
                .join("runner.log");
            let browser = sidecar::detect_browser(
                &sidecar::browser_candidates(&|name| std::env::var_os(name)),
                &|path| path.is_file(),
            );
            app.manage(Device {
                paths: Paths {
                    settings: data.join("device.json"),
                    workspace: data.join("workspace.json"),
                    data_dir: data.join("runner"),
                    log,
                    probe: data.join("agent-desktop-probe"),
                    show_once: data.join("show-window-once"),
                    update_attempt: data.join("update-attempt.json"),
                },
                browser,
                supervisor: Mutex::new(None),
                state: Mutex::new(State::Unpaired),
                pending: Mutex::new(None),
                status_item: Mutex::new(None),
                autostart_item: Mutex::new(None),
                quitting: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
                desktop_raised: Mutex::new(None),
                guard: Mutex::new(Guard::new()),
                working_since: Mutex::new(None),
                control: ControlPipe::default(),
                stop_desktop_item: Mutex::new(None),
                default_server,
                connecting: AtomicBool::new(false),
            });
            let updates_on = update_settings.is_some();
            let refused = update::Attempt::refused(
                &app.state::<Device>().paths.update_attempt,
                &app.package_info().version,
                update::unix_now(),
            );
            app.manage(Updates {
                status: Mutex::new(match &refused {
                    _ if !updates_on => update::Status::Off,
                    Some((version, _)) => update::Status::Failed {
                        message: format!(
                            "新版本 {version} 没有装上，可能是设备端的文件当时被别的程序占用；现在用的还是原来的版本，稍后会再试"
                        ),
                    },
                    None => update::Status::Idle,
                }),
                settings: update_settings,
                ready: Mutex::new(None),
                install_failed: Mutex::new(refused.map(|(_, ago)| {
                    let now = Instant::now();
                    now.checked_sub(ago).unwrap_or(now)
                })),
                busy: AtomicBool::new(false),
                item: Mutex::new(None),
            });
            let handle = app.handle().clone();
            #[cfg(unix)]
            route_signals_to_quit(&handle);
            let identifier = app.config().identifier.clone();
            let device = app.state::<Device>();
            build_tray(&handle, device.browser.is_none(), &identifier)?;
            // Without a banner no session can start (`show_banner` fails, the runner is told
            // `session-failed`), so this is not fatal to the rest of the app.
            if let Err(error) = create_banner(&handle) {
                eprintln!("[device] could not make the desktop banner: {error}");
            }
            // No mouse check on Linux: no session can be ready there (no write actions either).
            if !cfg!(target_os = "linux") {
                watch_the_mouse(&handle);
            }
            if updates_on {
                watch_for_updates(&handle);
            }

            match device.settings() {
                Some(settings) => {
                    if let Err(error) = start(&handle, settings, None) {
                        *device.state.lock().unwrap() = State::Failed {
                            message: error,
                            before: None,
                        };
                    }
                    show_state(&handle, &device.state.lock().unwrap().clone());
                    // Restarted from the 「桌面操作」 card: shown even when it was started at login.
                    let show_once = desktop_permissions::take_show_once(&device.paths.show_once);
                    if show_once {
                        show_window(&handle);
                    } else if !autostarted {
                        show_workspace(&handle);
                    }
                }
                // Not paired: chatting needs no pairing, so the workspace opens once a server is known.
                // With neither, the window is the only thing that can fix that, so it opens even when
                // started at login.
                None if device.server().is_none() => show_window(&handle),
                None if !autostarted => show_workspace(&handle),
                None => {}
            }
            Ok(())
        })
        .build(context)
        .expect("熊宝数字员工 设备端 could not start")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                // Every way out goes through `quit`, so the runner's tree is stopped first.
                if !app.state::<Device>().stopped.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    quit(app);
                }
            }
            tauri::RunEvent::Exit => stop(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_the_bundled_notices_can_be_read() {
        for name in super::BUNDLED_NOTICES {
            assert_eq!(super::bundled_notice(name), Ok(name));
        }
        for name in [
            "../device.json",
            "/etc/passwd",
            "licenses/agent-desktop/../../x",
            "licenses/agent-desktop/../../LICENSE",
            "./LICENSE",
            "LICENSE ",
            "license",
            "licenses\\agent-desktop\\LICENSE",
            "C:\\Windows\\win.ini",
            // No longer bundled: the MIT notice it carried opens THIRD-PARTY-NOTICES.md.
            "NOTICE",
            "",
        ] {
            assert!(super::bundled_notice(name).is_err(), "{name}");
        }
        // Each one is a resource the bundle really ships.
        let bundle: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.bundle.conf.json")).unwrap();
        let shipped: Vec<&str> = bundle["bundle"]["resources"]
            .as_object()
            .unwrap()
            .values()
            .filter_map(|target| target.as_str())
            .collect();
        for name in super::BUNDLED_NOTICES {
            assert!(shipped.contains(&name), "{name} is not bundled");
        }
    }

    #[test]
    fn the_identifier_is_ours_and_the_name_is_the_product_s() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let identifier = config["identifier"].as_str().unwrap();
        // TODO(D8): the brand owner picks the final identifier; it stays under our own prefix.
        assert!(identifier.starts_with("com.xiongbao."), "{identifier}");
        assert_ne!(
            identifier, "com.xiongbao.desktop",
            "would collide with xiongbao/desktop"
        );
        assert_eq!(config["productName"], super::PRODUCT);
        assert_eq!(config["mainBinaryName"], "xiongbao-device");
        assert!(
            config["bundle"]["externalBin"].is_null(),
            "the sidecar is added by tauri.bundle.conf.json, so cargo test needs no runner binary"
        );
    }

    /// Final review M5: a start (Restart, or pairing) that runs while Quit is under way must not
    /// install a supervisor after Quit stopped the last one: the main thread would join it on Exit
    /// while its thread waits for the main thread (menu and tray calls). `start` returns at once.
    #[test]
    fn start_returns_at_once_while_quitting() {
        let source = include_str!("main.rs");
        let at = source
            .find("fn start(app: &AppHandle")
            .expect("start is defined");
        let body = &source[at..];
        let quitting = body
            .find("if device.quitting.load(Ordering::SeqCst)")
            .expect("start checks quitting");
        let stops = body.find("stop(app);").expect("start stops what runs");
        assert!(quitting < stops, "the check comes before anything is done");
        assert!(
            body[quitting..stops].contains("return Ok(());"),
            "and returns"
        );
    }

    /// Two pairings can cross when a run with a code is cut off (see `start_pairing`): whoever was
    /// paired before must not stay written down as the owner, and there is no other way to a pairing.
    #[test]
    fn a_run_with_a_code_first_drops_whose_computer_it_was() {
        let source = include_str!("main.rs");
        let source = &source[..source.find("#[cfg(test)]").expect("the tests")];
        assert_eq!(
            source.matches("start(app, settings, Some(code))").count(),
            1
        );
        assert_eq!(source.matches("Some(code)").count(), 1);
        let body = &source[source.find("fn start_pairing(").expect("start_pairing")..];
        let at = |text: &str| body.find(text).unwrap_or_else(|| panic!("no {text}"));
        assert!(at("account: None") < at(".save(&device.paths.settings)"));
        assert!(at(".save(&device.paths.settings)") < at("State::Pairing"));
        assert!(at("State::Pairing") < at("start(app, settings, Some(code))"));
    }
}
