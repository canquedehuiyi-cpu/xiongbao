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
//! refuses it unless its signature verifies against the baked-in key. The manifest itself is not
//! signed, so the version it announces has to be the one in the signed file name ([`signed_for`]):
//! an older installer, whose signature is genuine too, cannot be passed off as a new version.
//!
//! Channels: a build from a `device-vX.Y.Z-rc.N` tag is `beta` and takes every published device
//! release, prereleases included. A build from a plain `device-vX.Y.Z` tag is `stable` and takes
//! only full releases, which the workflow publishes only when every installer was code-signed. The app
//! does not check the code signature itself: that a stable install is not replaced by an unsigned one
//! rests on nobody editing a release by hand.
//!
//! Installing: on Windows and macOS a downloaded update is installed by itself as soon as no
//! desktop session is under way; the runner is stopped first, as on Quit, and the app starts again
//! on the new version. On Linux, installing the deb needs an administrator's password (pkexec), so
//! the tray and the window offer it and the person clicks.

use semver::Version;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

/// A download that has not finished in this long (2 hours) fails and is tried again later, from the
/// start. The installers are 48 to 64 MB and come from GitHub, which some lines reach at 10 to 30 KB/s.
pub const DOWNLOAD_TIMEOUT_SECS: u64 = 2 * 60 * 60;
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
/// Then once every this many seconds (6 hours).
pub const CHECK_EVERY_SECS: u64 = 6 * 60 * 60;
/// The next check after one that failed.
const RETRY_CHECK_SECS: u64 = 60 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Stable,
    Beta,
}

/// reqwest is built without a crypto provider of its own; the updater plugin installs this same one
/// when it checks. Asked for before every client this app makes.
pub fn use_the_ring_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // The plugin's own provider, deprecated only for lacking post-quantum key exchange.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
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
        .filter_map(|release| {
            let (full, built) = tag_version(&release.tag_name)?;
            // The tag counts too: one wrong tick on GitHub's page must not send every signed
            // install an unsigned candidate.
            let candidate = release.prerelease || !full.pre.is_empty();
            if channel == Channel::Stable && candidate {
                return None;
            }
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

/// Whether an updater signature (`latest.json`'s, base64 of a minisign `.sig`) is for this version's
/// installer. The release workflow signs `xiongbao-device_<version>_<platform>`, and the signature's
/// trusted comment carries that name; the download is refused unless the comment's own signature
/// verifies, so nobody without the updater key can change it.
pub fn signed_for(signature: &str, version: &str) -> bool {
    signed_file(signature)
        .is_some_and(|file| file.starts_with(&format!("xiongbao-device_{version}_")))
}

/// The `file:` in the trusted comment, minisign's third line.
fn signed_file(signature: &str) -> Option<String> {
    use base64::Engine as _;
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(signature.trim())
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let comment = text.lines().nth(2)?.strip_prefix("trusted comment: ")?;
    comment
        .split('\t')
        .find_map(|field| field.strip_prefix("file:"))
        .map(str::to_owned)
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

/// How long until the next check: sooner when this one failed. GitHub answers 60 anonymous requests an
/// hour for one address on the internet, which the computers of an office share.
pub fn next_check_secs(status: &Status) -> u64 {
    match status {
        Status::Failed { .. } => RETRY_CHECK_SECS,
        _ => CHECK_EVERY_SECS,
    }
}

/// Work that has gone on this long no longer holds an update back: a computer that is never idle, or
/// a runner that lost count, still has to get its fixes.
pub const WORK_HOLDS_SECS: u64 = 24 * 60 * 60;

/// Whether a ready update is installed without asking: not on Linux (pkexec asks for a password),
/// never in the middle of a desktop session, not while an employee works on this computer
/// (`working`: for how long), and not again soon after Windows refused to install it (`failed`: how
/// long ago), since every try stops the runner. A click installs at once.
pub fn installs_by_itself(
    linux: bool,
    in_session: bool,
    working: Option<Duration>,
    failed: Option<Duration>,
) -> bool {
    let in_work = working.is_some_and(|time| time < Duration::from_secs(WORK_HOLDS_SECS));
    let just_failed = failed.is_some_and(|ago| ago < Duration::from_secs(CHECK_EVERY_SECS));
    !linux && !in_session && !in_work && !just_failed
}

/// The version last handed to an installer, and when (seconds since 1970). On Windows the installer ends
/// this app, so whether it worked is for the next start to see: an installer that found a file in use
/// replaces nothing and opens the same version again (installer/hooks.nsh).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Attempt {
    version: String,
    at: u64,
}

impl Attempt {
    /// Written before the installer starts. Not being able to is no reason not to install.
    pub fn save(file: &Path, version: &str, now: u64) {
        let attempt = Attempt {
            version: version.to_owned(),
            at: now,
        };
        if let Ok(text) = serde_json::to_string(&attempt) {
            let _ = std::fs::write(file, text);
        }
    }

    /// At start: the version that was to be installed and was not, and how long ago, unless that was so
    /// long ago that it is due again. One that was installed is forgotten.
    pub fn refused(file: &Path, current: &Version, now: u64) -> Option<(String, Duration)> {
        let attempt: Attempt = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
        if !Version::parse(&attempt.version).is_ok_and(|version| version > *current) {
            let _ = std::fs::remove_file(file);
            return None;
        }
        let ago = Duration::from_secs(now.saturating_sub(attempt.at));
        (ago < Duration::from_secs(CHECK_EVERY_SECS)).then_some((attempt.version, ago))
    }
}

/// Now, in seconds since 1970, for [`Attempt`]: a time that outlives this process.
pub fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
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

    /// The signatures in device-v0.2.28-rc.1's latest.json, as published.
    const PUBLISHED: [&str; 2] = [
        "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTTU1mWTM3b0Q3WCtL\
             MXVvV3lpeExqNVFpSmg5NFJjcVB0V1FrYUo3Zi82cnFqcXRuRU1kSEtaNXQwZVYzanlyZ21QUDR1eVplMDVuYmVL\
             RTAvaEdOWElUU2FrWllwL0FnPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MTY0OTYyCWZpbGU6eGlv\
             bmdiYW8tZGV2aWNlXzAuMi4yOF94NjQtc2V0dXAuZXhlCmlDWFhXVTJUTDVjc1ZteVdxYlRtcGJwV3dyYVY5aFZI\
             UkdzMjZmd0VwWDh6WVIxeHUyWXkxbEg4M0o2OGZFRWo4RkpRN1piYmhCNU9lZmpQT0pHdURBPT0K",
        "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTTU1mWTM3b0Q3WDVl\
             Rzg3cVladWVmbVgvTmx4dEprRkl6YkpEd09kSVBjc3V0M0gvQWU4d3FGRG5ZblNxK1p0d2NWZVNOcy9YYmFrekFD\
             TThnckZRSFRVQ3NicDAzQkF3PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MTY0OTYzCWZpbGU6eGlv\
             bmdiYW8tZGV2aWNlXzAuMi4yOF9hbWQ2NC5kZWIKRGNNUHJhb0FmSE1RdGZVZVY2V2o5K290MU1YZXBaZDRTTG95\
             YlVINXV5ajFwd00waVlHcG5WZy9jVWU4bEN5b3dlWTZDRzYxanZZbC81NDl4ZlRIQlE9PQo=",
    ];

    #[test]
    fn a_signature_is_only_for_the_version_in_the_signed_file_name() {
        use base64::Engine as _;
        for (signature, file) in PUBLISHED.iter().zip([
            "xiongbao-device_0.2.28_x64-setup.exe",
            "xiongbao-device_0.2.28_amd64.deb",
        ]) {
            assert_eq!(signed_file(signature).as_deref(), Some(file));
            assert!(signed_for(signature, "0.2.28"));
            // An old installer announced as something newer, and versions that only begin alike.
            for other in ["9.9.9", "0.2.2", "0.2.280", "0.2.28-rc.1", ""] {
                assert!(!signed_for(signature, other), "{other}");
            }
        }
        let sig = |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
        for unnamed in [
            "not base64".to_owned(),
            sig(""),
            sig("untrusted comment: x\nAAAA\ntrusted comment: timestamp:1\nAAAA\n"),
            // The comment nobody signs does not count.
            sig("untrusted comment: file:xiongbao-device_0.2.28_x64-setup.exe\nAAAA\ntrusted comment: timestamp:1\nAAAA\n"),
            sig("untrusted comment: x\nAAAA\ntrusted comment: timestamp:1\tfile:other_0.2.28_x64.exe\nAAAA\n"),
        ] {
            assert!(!signed_for(&unnamed, "0.2.28"), "{unnamed}");
        }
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
    fn a_stable_install_takes_no_candidate_even_when_github_calls_it_a_full_release() {
        let releases = vec![
            release("device-v0.3.0-rc.1", false, true),
            release("device-v0.2.22", false, true),
        ];
        let tag = |channel| pick(&releases, channel, &v("0.2.21"), REPO).unwrap().tag;
        assert_eq!(tag(Channel::Stable), "device-v0.2.22");
        assert_eq!(tag(Channel::Beta), "device-v0.3.0-rc.1");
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
    fn a_failed_check_is_tried_again_sooner() {
        let failed = Status::Failed {
            message: "x".into(),
        };
        assert_eq!(next_check_secs(&failed), 60 * 60);
        assert_eq!(next_check_secs(&Status::UpToDate), 6 * 60 * 60);
    }

    #[test]
    fn only_a_quiet_moment_off_linux_installs_by_itself() {
        let hours = |count: u64| Some(Duration::from_secs(count * 60 * 60));
        assert!(installs_by_itself(false, false, None, None));
        assert!(!installs_by_itself(false, true, None, None));
        assert!(!installs_by_itself(true, false, None, None));
        // Work holds it back, for a day at most; a desktop session for as long as it lasts.
        assert!(!installs_by_itself(false, false, hours(0), None));
        assert!(!installs_by_itself(false, false, hours(23), None));
        assert!(installs_by_itself(false, false, hours(24), None));
        assert!(!installs_by_itself(false, true, hours(24), None));
        // Refused by Windows: not again until the next check.
        assert!(!installs_by_itself(false, false, None, hours(5)));
        assert!(installs_by_itself(false, false, None, hours(6)));
    }

    #[test]
    fn a_start_knows_whether_the_last_install_took() {
        let folder = std::env::temp_dir().join(format!("update-attempt-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("update-attempt.json");
        let version = |text| Version::parse(text).unwrap();
        let hour = 60 * 60;

        assert_eq!(Attempt::refused(&file, &version("0.2.28"), 0), None);
        Attempt::save(&file, "0.2.29", 100 * hour);
        // The same version opened again: nothing was replaced, and it is not tried again at once.
        assert_eq!(
            Attempt::refused(&file, &version("0.2.28"), 101 * hour),
            Some(("0.2.29".into(), Duration::from_secs(hour)))
        );
        // A clock that was set back does not make it long ago.
        assert_eq!(
            Attempt::refused(&file, &version("0.2.28"), 99 * hour),
            Some(("0.2.29".into(), Duration::ZERO))
        );
        // Due again.
        assert_eq!(
            Attempt::refused(&file, &version("0.2.28"), 106 * hour),
            None
        );
        assert!(file.exists());
        // Installed: forgotten, so going back to an older version later is not taken for a refusal.
        assert_eq!(
            Attempt::refused(&file, &version("0.2.29"), 101 * hour),
            None
        );
        assert!(!file.exists());
        std::fs::remove_dir_all(folder).unwrap();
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
