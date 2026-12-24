//! Auto-update from this repository's GitHub Releases.
//!
//! A device release (`device-v*`, .github/workflows/device-release.yml) carries a `latest.json`
//! update manifest and a minisign signature (`.sig`) for each installer, made with the updater key
//! the release workflow holds. The public half is baked into the app by that workflow, through a
//! config overlay that also turns this module on: `plugins.updater.pubkey`, and
//! `plugins.xiongbao-device-update` (`{ "channel", "repository" }`). A build without the overlay
//! (CI's unsigned bundles, a developer's `tauri dev`) has no updater at all.
//!
//! GitHub's `releases/latest` cannot be the endpoint: it is the server's `v*` release, and it skips
//! prereleases, which every unsigned device release is. So this asks GitHub's API for the recent
//! releases, picks the newest device release of this build's channel that is newer than this app
//! ([`pick`]), and hands its `latest.json` to the Tauri updater, which downloads the installer and
//! refuses it unless its signature verifies against the baked-in key.
//!
//! Channels: a build from a `device-vX.Y.Z-rc.N` tag is `beta` and takes every published device
//! release, prereleases included. A build from a plain `device-vX.Y.Z` tag is `stable` and takes
//! only full releases, which the workflow publishes only when every installer was code-signed, so a
//! signed install is never replaced by an unsigned one.
//!
//! Installing: on Windows and macOS a downloaded update is installed by itself as soon as no
//! desktop session is under way; the runner is stopped first, as on Quit, and the app starts again
//! on the new version. On Linux, installing the deb needs an administrator's password (pkexec), so
//! the tray and the window offer it and the person clicks.

use semver::Version;
use serde::{Deserialize, Serialize};

/// A download that has not finished in this long (30 minutes) fails and is tried again later.
pub const DOWNLOAD_TIMEOUT_SECS: u64 = 30 * 60;
/// Releases per page of GitHub's list (its maximum).
pub const PER_PAGE: usize = 100;
/// Pages a check reads at most: five anonymous API calls, the newest 500 releases.
pub const MAX_PAGES: u32 = 5;

/// Whether to read another page: this one was full and nothing was picked yet.
pub fn read_on(page: u32, page_len: usize, picked: bool) -> bool {
    !picked && page_len >= PER_PAGE && page < MAX_PAGES
}

/// The config overlay's own key under `plugins`.
pub const CONFIG_KEY: &str = "xiongbao-device-update";
/// The manifest's file name on each device release.
pub const MANIFEST: &str = "latest.json";
/// The first check waits this long after start, so it does not compete with pairing and the runner.
pub const FIRST_CHECK_SECS: u64 = 90;
/// Then once every this many seconds (6 hours): well inside GitHub's 60 anonymous API calls an hour.
pub const CHECK_EVERY_SECS: u64 = 6 * 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Stable,
    Beta,
}

/// `plugins.xiongbao-device-update`, as the release workflow writes it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub channel: Channel,
    /// `owner/name` on github.com.
    pub repository: String,
}

impl Settings {
    /// The overlay's settings, if this build has them and an updater key to go with them.
    pub fn from_config(
        own: Option<&serde_json::Value>,
        updater: Option<&serde_json::Value>,
    ) -> Option<Settings> {
        let pubkey = updater?.get("pubkey")?.as_str()?;
        if pubkey.trim().is_empty() {
            return None;
        }
        let settings: Settings = serde_json::from_value(own?.clone()).ok()?;
        valid_repository(&settings.repository).then_some(settings)
    }

    /// One page of the release list, newest first. Server (`v*`) releases share the list, so a
    /// check reads on until it finds a device release or [`MAX_PAGES`] run out.
    pub fn releases_url(&self, page: u32) -> String {
        format!(
            "https://api.github.com/repos/{}/releases?per_page={PER_PAGE}&page={page}",
            self.repository
        )
    }
}

fn valid_repository(repository: &str) -> bool {
    let mut parts = repository.split('/');
    let ok = |part: Option<&str>| {
        part.is_some_and(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        })
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// The parts of GitHub's release object this reads.
#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub name: String,
    pub browser_download_url: String,
}

/// The release [`pick`] chose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picked {
    pub tag: String,
    /// The version the app in it was built with (the tag's, without `-rc.N`).
    pub version: Version,
    pub manifest_url: String,
}

/// `device-vX.Y.Z` or `device-vX.Y.Z-rc.N`: the tag's own version (for ordering) and the version
/// the app is built with (`X.Y.Z`, what the manifest announces).
fn tag_version(tag: &str) -> Option<(Version, Version)> {
    let full = Version::parse(tag.strip_prefix("device-v")?).ok()?;
    if !full.build.is_empty() {
        return None;
    }
    if !full.pre.is_empty() {
        let pre = full.pre.as_str();
        let n = pre.strip_prefix("rc.")?;
        if n.is_empty() || n.starts_with('0') || !n.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
    }
    let built = Version::new(full.major, full.minor, full.patch);
    Some((full, built))
}

/// The newest published device release this build's channel takes whose app is newer than
/// `current`, if it carries a manifest at the URL its own tag gives.
pub fn pick(
    releases: &[Release],
    channel: Channel,
    current: &Version,
    repository: &str,
) -> Option<Picked> {
    releases
        .iter()
        .filter(|release| !release.draft)
        .filter(|release| channel == Channel::Beta || !release.prerelease)
        .filter_map(|release| {
            let (full, built) = tag_version(&release.tag_name)?;
            if built <= *current {
                return None;
            }
            let expected = format!(
                "https://github.com/{repository}/releases/download/{}/{MANIFEST}",
                release.tag_name
            );
            release
                .assets
                .iter()
                .any(|asset| asset.name == MANIFEST && asset.browser_download_url == expected)
                .then(|| {
                    (
                        full,
                        Picked {
                            tag: release.tag_name.clone(),
                            version: built,
                            manifest_url: expected,
                        },
                    )
                })
        })
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, picked)| picked)
}

/// Where the updater is, for the tray and the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Status {
    /// This build has no updater (no overlay).
    Off,
    Idle,
    Checking,
    UpToDate,
    Downloading {
        version: String,
    },
    /// Downloaded and verified; waits for a quiet moment (Windows, macOS) or a click (Linux).
    Ready {
        version: String,
    },
    Installing {
        version: String,
    },
    Failed {
        message: String,
    },
}

impl Status {
    /// The tray item's words.
    pub fn label(&self, current: &str) -> String {
        match self {
            Status::Off => format!("设备端版本 {current}"),
            Status::Idle => format!("设备端版本 {current} · 检查更新"),
            Status::Checking => "正在检查更新…".into(),
            Status::UpToDate => format!("设备端版本 {current} · 已是最新，再次检查"),
            Status::Downloading { version } => format!("正在下载新版本 {version}…"),
            Status::Ready { version } => format!("安装新版本 {version} 并重新打开"),
            Status::Installing { version } => format!("正在安装新版本 {version}…"),
            Status::Failed { .. } => "检查更新失败，点此重试".into(),
        }
    }

    /// Whether clicking the tray item does something: checks, or installs a ready update.
    pub fn clickable(&self) -> bool {
        matches!(
            self,
            Status::Idle | Status::UpToDate | Status::Ready { .. } | Status::Failed { .. }
        )
    }
}

/// Whether a ready update is installed without asking: not on Linux (pkexec asks for a password),
/// and never in the middle of a desktop session.
pub fn installs_by_itself(linux: bool, in_session: bool) -> bool {
    !linux && !in_session
}

/// An error and every cause under it, so "error sending request" says what actually went wrong
/// (a DNS failure, a refused connection, a timeout). A cause whose words its parent already
/// repeats is left out.
pub fn explain(error: &(dyn std::error::Error + 'static)) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let words = cause.to_string();
        if !words.is_empty() && !text.contains(&words) {
            text.push('：');
            text.push_str(&words);
        }
        source = cause.source();
    }
    text
}

/// Said when GitHub cannot be reached at all, with the likely fix for this network.
pub const UNREACHABLE_HINT: &str =
    "这台电脑连不上 GitHub。如果要通过代理上网，请在系统设置里开启代理（本应用会使用系统代理），然后点重试";

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct Layer(&'static str, Option<Box<Layer>>);
    impl std::fmt::Display for Layer {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(self.0)
        }
    }
    impl std::error::Error for Layer {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            self.1.as_deref().map(|layer| layer as _)
        }
    }

    #[test]
    fn an_error_is_explained_down_to_its_cause() {
        let error = Layer(
            "error sending request",
            Some(Box::new(Layer(
                "client error (Connect)",
                Some(Box::new(Layer("dns error: no such host", None))),
            ))),
        );
        assert_eq!(
            explain(&error),
            "error sending request：client error (Connect)：dns error: no such host"
        );
        let repeated = Layer(
            "timed out: deadline",
            Some(Box::new(Layer("deadline", None))),
        );
        assert_eq!(explain(&repeated), "timed out: deadline");
    }

    const REPO: &str = "acme/xiongbao";

    fn release(tag: &str, prerelease: bool, manifest: bool) -> Release {
        let mut assets = vec![Asset {
            name: "SHA256SUMS".into(),
            browser_download_url: format!(
                "https://github.com/{REPO}/releases/download/{tag}/SHA256SUMS"
            ),
        }];
        if manifest {
            assets.push(Asset {
                name: MANIFEST.into(),
                browser_download_url: format!(
                    "https://github.com/{REPO}/releases/download/{tag}/{MANIFEST}"
                ),
            });
        }
        Release {
            tag_name: tag.into(),
            draft: false,
            prerelease,
            assets,
        }
    }

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    #[test]
    fn tags_are_device_tags_with_at_most_an_rc() {
        assert_eq!(
            tag_version("device-v0.2.22"),
            Some((v("0.2.22"), v("0.2.22")))
        );
        assert_eq!(
            tag_version("device-v0.3.0-rc.2"),
            Some((v("0.3.0-rc.2"), v("0.3.0")))
        );
        for tag in [
            "v0.2.22",
            "device-v0.2",
            "device-v0.2.22-beta.1",
            "device-v0.2.22-rc.0",
            "device-v0.2.22-rc.01",
            "device-v0.2.22-rc.",
            "device-v0.2.22+build",
            "device-v01.2.3",
            "",
        ] {
            assert_eq!(tag_version(tag), None, "{tag}");
        }
    }

    #[test]
    fn beta_takes_the_newest_device_release_prereleases_included() {
        let releases = vec![
            release("v0.2.30", false, true),
            release("device-v0.2.22-rc.1", true, true),
            release("device-v0.2.23-rc.2", true, true),
            release("device-v0.2.23-rc.1", true, true),
            release("device-v0.2.21", false, true),
        ];
        let picked = pick(&releases, Channel::Beta, &v("0.2.21"), REPO).unwrap();
        assert_eq!(picked.tag, "device-v0.2.23-rc.2");
        assert_eq!(picked.version, v("0.2.23"));
        assert_eq!(
            picked.manifest_url,
            format!("https://github.com/{REPO}/releases/download/device-v0.2.23-rc.2/latest.json")
        );
    }

    #[test]
    fn stable_skips_prereleases() {
        let releases = vec![
            release("device-v0.2.23-rc.1", true, true),
            // Unsigned releases are published as prereleases even without -rc.
            release("device-v0.2.24", true, true),
            release("device-v0.2.22", false, true),
        ];
        let picked = pick(&releases, Channel::Stable, &v("0.2.21"), REPO).unwrap();
        assert_eq!(picked.tag, "device-v0.2.22");
        assert_eq!(pick(&releases, Channel::Stable, &v("0.2.22"), REPO), None);
    }

    #[test]
    fn nothing_older_or_the_same_and_an_rc_of_the_same_version_is_the_same_app() {
        let releases = vec![
            release("device-v0.2.21-rc.2", true, true),
            release("device-v0.2.20", false, true),
        ];
        assert_eq!(pick(&releases, Channel::Beta, &v("0.2.21"), REPO), None);
    }

    #[test]
    fn drafts_releases_without_a_manifest_and_foreign_urls_are_skipped() {
        let mut draft = release("device-v0.2.30", false, true);
        draft.draft = true;
        let mut foreign = release("device-v0.2.29", false, false);
        foreign.assets.push(Asset {
            name: MANIFEST.into(),
            browser_download_url: "https://example.com/latest.json".into(),
        });
        let mut other_repo = release("device-v0.2.28", false, false);
        other_repo.assets.push(Asset {
            name: MANIFEST.into(),
            browser_download_url:
                "https://github.com/someone/else/releases/download/device-v0.2.28/latest.json"
                    .into(),
        });
        let releases = vec![
            draft,
            foreign,
            other_repo,
            release("device-v0.2.27", false, false),
            release("device-v0.2.22", false, true),
        ];
        let picked = pick(&releases, Channel::Beta, &v("0.2.21"), REPO).unwrap();
        assert_eq!(picked.tag, "device-v0.2.22");
    }

    #[test]
    fn settings_need_the_overlay_and_a_key() {
        let own = serde_json::json!({ "channel": "beta", "repository": REPO });
        let key = serde_json::json!({ "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu" });
        assert_eq!(
            Settings::from_config(Some(&own), Some(&key)),
            Some(Settings {
                channel: Channel::Beta,
                repository: REPO.into()
            })
        );
        assert_eq!(Settings::from_config(None, Some(&key)), None);
        assert_eq!(Settings::from_config(Some(&own), None), None);
        let empty = serde_json::json!({ "pubkey": " " });
        assert_eq!(Settings::from_config(Some(&own), Some(&empty)), None);
        for bad in [
            serde_json::json!({ "channel": "nightly", "repository": REPO }),
            serde_json::json!({ "channel": "stable", "repository": "acme" }),
            serde_json::json!({ "channel": "stable", "repository": "acme/x/y" }),
            serde_json::json!({ "channel": "stable", "repository": "../x" }),
            serde_json::json!({ "channel": "stable", "repository": "acme/x?y" }),
            serde_json::json!({ "channel": "stable", "repository": REPO, "extra": 1 }),
        ] {
            assert_eq!(Settings::from_config(Some(&bad), Some(&key)), None, "{bad}");
        }
    }

    #[test]
    fn the_releases_url_is_github_s_api() {
        let settings = Settings {
            channel: Channel::Stable,
            repository: REPO.into(),
        };
        assert_eq!(
            settings.releases_url(2),
            "https://api.github.com/repos/acme/xiongbao/releases?per_page=100&page=2"
        );
    }

    #[test]
    fn a_check_reads_on_past_full_pages_until_it_picks_something() {
        assert!(read_on(1, PER_PAGE, false));
        assert!(!read_on(1, PER_PAGE, true));
        assert!(!read_on(1, PER_PAGE - 1, false));
        assert!(!read_on(MAX_PAGES, PER_PAGE, false));
        assert!(read_on(MAX_PAGES - 1, PER_PAGE, false));
    }

    #[test]
    fn only_a_quiet_moment_off_linux_installs_by_itself() {
        assert!(installs_by_itself(false, false));
        assert!(!installs_by_itself(false, true));
        assert!(!installs_by_itself(true, false));
        assert!(!installs_by_itself(true, true));
    }

    #[test]
    fn the_tray_item_says_whose_version_it_is() {
        // The server's version is on the page this app shows, and the two are released apart.
        assert_eq!(Status::Off.label("0.2.25"), "设备端版本 0.2.25");
        assert_eq!(Status::Idle.label("0.2.25"), "设备端版本 0.2.25 · 检查更新");
        assert_eq!(
            Status::UpToDate.label("0.2.25"),
            "设备端版本 0.2.25 · 已是最新，再次检查"
        );
    }

    #[test]
    fn the_tray_item_says_what_a_click_does() {
        assert!(Status::Idle.clickable());
        assert!(Status::Ready {
            version: "0.2.22".into()
        }
        .clickable());
        assert!(!Status::Checking.clickable());
        assert!(!Status::Off.clickable());
        assert!(!Status::Installing {
            version: "0.2.22".into()
        }
        .clickable());
        assert_eq!(
            Status::Ready {
                version: "0.2.22".into()
            }
            .label("0.2.21"),
            "安装新版本 0.2.22 并重新打开"
        );
    }
}
