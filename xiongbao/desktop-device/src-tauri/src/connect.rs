//! Signing in once, and connecting this computer without copying a pairing code.
//!
//! The person signs in to the server in the workspace window. That sign-in is all this app needs to
//! ask the server for a pairing code itself, so connecting is one button in the app's OWN window,
//! which says whose account it is and what connecting allows. The rules it keeps:
//!
//! - Only that button connects. The workspace page can bring the window up (`workspace::CONNECT_PATH`)
//!   and nothing else: it cannot press the button, choose the account, or hand over a code.
//! - The sign-in cookie is read from this app's own web view for the chosen server alone, sent to that
//!   server alone (redirects are not followed), kept in no file and written to no log.
//! - The code is the same one-use, ten-minute code the web page shows, made by the same request.
//! - The account shown is the account connected: `pair_code` runs only for the person `account` named.
//! - "Already connected" is said only when it is certain ([`standing`]). Anything less and the window
//!   keeps warning that connecting again moves this computer to the account it names.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

/// The config key under `plugins` a build can name its own server with (`{ "url": "https://…" }`).
/// Left out of the repository: without it the window asks for the address once and remembers it.
pub const DEFAULT_SERVER_KEY: &str = "xiongbao-device-server";

/// The build's own server, when it was given one that is a web address.
pub fn default_server(config: Option<&serde_json::Value>) -> Option<String> {
    crate::sidecar::normalize_server(config?.get("url")?.as_str()?).ok()
}

/// The server a person signed in to without pairing this computer, in a file of its own
/// (`workspace.json`). `device.json` means "paired" to this app, to its installer checks and to older
/// versions of it, so a server that is only chatted with is never written there.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Chosen {
    pub server: String,
}

impl Chosen {
    pub fn load(file: &Path) -> Option<Chosen> {
        let chosen: Chosen = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
        crate::sidecar::normalize_server(&chosen.server).ok()?;
        Some(chosen)
    }

    pub fn save(&self, file: &Path) -> std::io::Result<()> {
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let text = serde_json::to_string_pretty(self).map_err(std::io::Error::other)?;
        let temporary = file.with_extension("json.tmp");
        std::fs::write(&temporary, text)?;
        std::fs::rename(temporary, file)
    }

    pub fn forget(file: &Path) -> std::io::Result<()> {
        match std::fs::remove_file(file) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }
}

/// This computer's id as the runner keeps it, so the web page can tell which of the listed computers
/// it is being shown on. The token beside it in that file is not read.
pub fn device_id(runner_dir: &Path) -> Option<String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Runner {
        device_id: String,
    }
    let text = std::fs::read_to_string(runner_dir.join("runner-state.json")).ok()?;
    let runner: Runner = serde_json::from_str(&text).ok()?;
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':');
    (!runner.device_id.is_empty()
        && runner.device_id.len() <= 200
        && runner.device_id.chars().all(plain))
    .then_some(runner.device_id)
}

/// Whether what the connected account added here comes back when it is connected again after another
/// one: the runner keeps it under the name the server gave that account (`runner/src/accounts.ts`), and
/// a server from before accounts had one gives none.
pub fn comes_back(runner_dir: &Path) -> bool {
    #[derive(Deserialize)]
    struct Note {
        account: Option<String>,
    }
    std::fs::read_to_string(runner_dir.join("runner-account.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Note>(&text).ok())
        .and_then(|note| note.account)
        .is_some_and(|account| !account.is_empty())
}

/// Who is signed in, as the window names them.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Account {
    pub id: String,
    pub name: String,
    /// Shown beside the name, so two accounts of one name are told apart. Empty when there is none.
    pub email: String,
}

/// How this computer stands with the account that is signed in.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Standing {
    /// Not paired to anybody.
    New,
    /// This account's, and working right now: there is nothing left to connect.
    Connected,
    /// This account's, only not reaching the server at the moment.
    Away,
    /// Was this account's until it was removed on the web page.
    Removed,
    /// Another account's.
    Other,
    /// Paired, and this app cannot tell to whom.
    Unsure,
}

/// What this app itself knows about the pairing it has.
#[derive(Clone, Copy, Debug)]
pub struct Paired<'a> {
    /// `Settings::account`.
    pub account: Option<&'a str>,
    /// The runner says it is connected.
    pub online: bool,
    /// Nothing about the pairing changed, or was tried, for longer than [`SETTLED`].
    pub settled: bool,
}

/// The server calls a computer online for a minute after it last heard from it, and pairing counts as
/// hearing from it even when this computer never learns that it worked. So for this long after a
/// pairing was last tried, "online" on somebody's list may be about another one than the one in use.
pub const SETTLED: Duration = Duration::from_secs(180);

/// `listed` is this computer on the signed-in account's own list: absent from it, or there and online
/// or not. None when the list could not be read.
///
/// The computer's id alone proves nothing. It stays the same when the computer is paired to somebody
/// else, and the entry on the first account's list stays too, so that account would be told it is
/// connected while the runner works for another. What counts is the account this app connected it to;
/// without that, the list and the runner both saying "online" about a pairing that has not changed.
pub fn standing(
    paired: Option<Paired<'_>>,
    signed_in: &str,
    listed: Option<Option<bool>>,
) -> Standing {
    let Some(paired) = paired else {
        return Standing::New;
    };
    let same = match paired.account {
        Some(account) if account != signed_in => return Standing::Other,
        Some(_) => true,
        None => false,
    };
    match listed {
        Some(Some(true)) if paired.online && (same || paired.settled) => Standing::Connected,
        // The runner is connected and the list does not say so: it is connected as somebody else.
        _ if paired.online || !same => Standing::Unsure,
        Some(Some(_)) => Standing::Away,
        Some(None) => Standing::Removed,
        None => Standing::Unsure,
    }
}

/// What the window says before 「连接这台电脑」 is pressed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub account: Account,
    pub standing: Standing,
    /// The server's host.
    pub server: String,
    /// `cloud` when only the person's windows, shared folders and local apps are used here, `device`
    /// when their coworkers do all their work on it. None from a server that does not say.
    pub employees_run_on: Option<String>,
}

/// The answer of `GET /api/me`.
fn account_of(body: &serde_json::Value) -> Option<Account> {
    let user = body.get("user")?;
    let text = |key: &str| {
        user.get(key)
            .and_then(|value| value.as_str())
            .map(str::trim)
            .unwrap_or_default()
            .to_string()
    };
    let (id, name, email) = (text("id"), text("name"), text("email"));
    if id.is_empty() {
        return None;
    }
    let name = if name.is_empty() { email.clone() } else { name };
    Some(Account { id, name, email })
}

/// This computer in the answer of `GET /api/devices`: whether it is there, and then whether online.
/// None from an answer that is not a list, which says nothing.
fn listed(body: &serde_json::Value, device_id: &str) -> Option<Option<bool>> {
    let devices = body.get("devices")?.as_array()?;
    let own = devices
        .iter()
        .find(|device| device.get("deviceId").and_then(|id| id.as_str()) == Some(device_id));
    match own {
        Some(own) => own.get("online")?.as_bool().map(Some),
        None => Some(None),
    }
}

/// The `Cookie` header for the server, or None when the web view holds none for it.
pub fn cookie_header<'a>(cookies: impl Iterator<Item = (&'a str, &'a str)>) -> Option<String> {
    let sendable = |text: &str| !text.chars().any(|c| c.is_control() || c == ';');
    let header = cookies
        .filter(|(name, value)| !name.is_empty() && sendable(name) && sendable(value))
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
    (!header.is_empty()).then_some(header)
}

/// Why something could not be done, in words for the window. `sign_in` when signing in is what helps.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub message: String,
    pub sign_in: bool,
}

impl Refusal {
    pub fn new(message: impl Into<String>) -> Refusal {
        Refusal {
            message: message.into(),
            sign_in: false,
        }
    }

    pub fn sign_in(message: impl Into<String>) -> Refusal {
        Refusal {
            message: message.into(),
            sign_in: true,
        }
    }
}

pub const SIGN_IN_FIRST: &str = "请先在工作台里登录，再回来连接。";
/// The server's code for "the terms come first" (`server/src/legal/gate.ts`).
const CONSENT_DUE_CODE: &str = "legal_consent_required";
/// This app never agrees for anybody: it sends the person to where they can read them.
const CONSENT_FIRST: &str = "请先在工作台里看完并同意协议，再回来连接。";

/// What a refused request says. The server's own sentence when it is written for a person (Chinese),
/// otherwise the status: an English sentence from a proxy helps nobody here.
fn refused(status: u16, body: &serde_json::Value) -> Refusal {
    let text = |key: &str| body.get(key).and_then(|value| value.as_str());
    if status == 401 {
        return Refusal::sign_in(SIGN_IN_FIRST);
    }
    if text("code") == Some(CONSENT_DUE_CODE) {
        return Refusal::sign_in(CONSENT_FIRST);
    }
    let own = [text("message"), text("error")]
        .into_iter()
        .flatten()
        .find(|text| text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)));
    match own {
        Some(own) => Refusal::new(own.chars().take(200).collect::<String>()),
        None => Refusal::new(format!("服务器没有答应这次连接（{status}），请稍后再试。")),
    }
}

/// The host a person reads: no scheme, no path.
pub fn host_of(server: &str) -> String {
    tauri::Url::parse(server)
        .ok()
        .and_then(|url| {
            let host = url.host_str()?.to_string();
            Some(match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        })
        .unwrap_or_else(|| server.to_string())
}

/// Requests to one server, on behalf of the person signed in to it.
pub struct Server {
    client: reqwest::Client,
    base: String,
}

impl Server {
    pub fn new(server: &str, version: &str) -> Result<Server, String> {
        crate::update::use_the_ring_provider();
        let client = reqwest::Client::builder()
            .user_agent(format!("xiongbao-device/{version}"))
            // A redirect could carry the sign-in somewhere else.
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|error| format!("无法创建网络连接：{error}"))?;
        Ok(Server {
            client,
            base: server.trim_end_matches('/').to_string(),
        })
    }

    fn unreachable(&self) -> String {
        format!("连不上 {}，请检查网络后再试。", host_of(&self.base))
    }

    /// Whether the address answers, and as this product. Asked before the workspace window opens on it,
    /// so a mistyped address is said here and not shown as a browser's error page.
    pub async fn answers(&self) -> Result<(), String> {
        let answer = self
            .client
            .get(format!("{}/health", self.base))
            .send()
            .await
            .map_err(|_| self.unreachable())?;
        // Something in front of the server that wants a sign-in of its own: the window can show it.
        if answer.status().is_redirection() || matches!(answer.status().as_u16(), 401 | 403) {
            return Ok(());
        }
        let ours = answer.status().is_success()
            && answer
                .json::<serde_json::Value>()
                .await
                .is_ok_and(|body| body.get("status").is_some());
        if ours {
            Ok(())
        } else {
            Err(format!(
                "{} 上没有找到数字员工的服务，请核对地址。",
                host_of(&self.base)
            ))
        }
    }

    async fn read(
        &self,
        request: reqwest::RequestBuilder,
        cookie: &str,
    ) -> Result<serde_json::Value, Refusal> {
        let mut cookie = reqwest::header::HeaderValue::from_str(cookie)
            .map_err(|_| Refusal::sign_in(SIGN_IN_FIRST))?;
        cookie.set_sensitive(true);
        let answer = request
            .header(reqwest::header::COOKIE, cookie)
            .send()
            .await
            .map_err(|_| Refusal::new(self.unreachable()))?;
        let status = answer.status();
        let body = answer
            .json::<serde_json::Value>()
            .await
            .unwrap_or(serde_json::Value::Null);
        if status.is_success() {
            Ok(body)
        } else {
            Err(refused(status.as_u16(), &body))
        }
    }

    pub async fn account(&self, cookie: &str) -> Result<Account, Refusal> {
        let body = self
            .read(self.client.get(format!("{}/api/me", self.base)), cookie)
            .await?;
        account_of(&body).ok_or_else(|| Refusal::sign_in(SIGN_IN_FIRST))
    }

    /// This computer on the signed-in person's own list (see [`standing`]). None when it could not be
    /// read: a question that failed is not an answer.
    pub async fn listed(&self, cookie: &str, device_id: &str) -> Option<Option<bool>> {
        let body = self
            .read(
                self.client.get(format!("{}/api/devices", self.base)),
                cookie,
            )
            .await
            .ok()?;
        listed(&body, device_id)
    }

    /// Where this server's coworkers work, as anybody may read it. No sign-in is sent.
    pub async fn employees_run_on(&self) -> Option<String> {
        let answer = self
            .client
            .get(format!("{}/api/capabilities", self.base))
            .send()
            .await
            .ok()?;
        let body = answer.json::<serde_json::Value>().await.ok()?;
        let said = body.get("employeesRunOn")?.as_str()?;
        matches!(said, "cloud" | "device").then(|| said.to_string())
    }

    /// A one-use pairing code for the person whose sign-in this is.
    pub async fn pair_code(&self, cookie: &str) -> Result<String, Refusal> {
        let body = self
            .read(
                self.client.post(format!("{}/api/devices/pair", self.base)),
                cookie,
            )
            .await?;
        body.get("code")
            .and_then(|code| code.as_str())
            .map(str::to_string)
            .ok_or_else(|| Refusal::new("服务器没有给出配对码，请稍后再试。"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_build_names_its_server_or_leaves_it_out() {
        assert_eq!(
            default_server(Some(&json!({ "url": "https://bot.example.com/" }))).as_deref(),
            Some("https://bot.example.com")
        );
        assert_eq!(default_server(None), None);
        for wrong in [
            json!({}),
            json!({ "url": "" }),
            json!({ "url": "ftp://x" }),
            json!("x"),
        ] {
            assert_eq!(default_server(Some(&wrong)), None, "{wrong}");
        }
        // The repository is public: which server a build is for comes from the build, never from here.
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["plugins"][DEFAULT_SERVER_KEY].is_null());
    }

    #[test]
    fn the_chosen_server_is_remembered_apart_from_a_pairing() {
        let dir = std::env::temp_dir().join(format!("xb-chosen-{}", std::process::id()));
        let file = dir.join("workspace.json");
        assert_eq!(Chosen::load(&file), None);
        assert!(Chosen::forget(&file).is_ok());
        let chosen = Chosen {
            server: "https://bot.example.com".into(),
        };
        chosen.save(&file).unwrap();
        assert_eq!(Chosen::load(&file), Some(chosen));
        std::fs::write(&file, r#"{"server":"file:///etc"}"#).unwrap();
        assert_eq!(Chosen::load(&file), None);
        Chosen::forget(&file).unwrap();
        assert!(!file.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_the_id_is_taken_from_the_runners_file_and_only_a_plain_one() {
        let dir = std::env::temp_dir().join(format!("xb-device-id-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(device_id(&dir), None);
        let write = |id: &str| {
            std::fs::write(
                dir.join("runner-state.json"),
                json!({ "deviceId": id, "token": "secret", "server": "https://x" }).to_string(),
            )
            .unwrap();
        };
        write("0b3c-1");
        assert_eq!(device_id(&dir).as_deref(), Some("0b3c-1"));
        // It is written into a script for the page, so nothing that could end a string gets through.
        write("x\");alert(1);(\"");
        assert_eq!(device_id(&dir), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_an_account_added_comes_back_only_where_the_server_named_it() {
        let dir = std::env::temp_dir().join(format!("xiongbao-comes-back-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!comes_back(&dir), "nothing was ever connected here");
        for (note, expected) in [
            (json!({ "id": "a", "account": "7c1f" }), true),
            // A server from before accounts had a name, and one that has not said it yet.
            (json!({ "id": "a", "account": null }), false),
            (json!({ "id": "a" }), false),
            (json!("x"), false),
        ] {
            std::fs::write(dir.join("runner-account.json"), note.to_string()).unwrap();
            assert_eq!(comes_back(&dir), expected, "{note}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
        // The file and the field are the runner's own.
        let runner = include_str!("../../../runner/src/accounts.ts");
        assert!(runner.contains(r#"ACCOUNT_FILE = "runner-account.json""#));
        assert!(runner.contains("  account: string | null;"));
    }

    #[test]
    fn the_account_is_named_by_its_name_or_its_address() {
        let named = json!({ "user": { "id": "u1", "name": " 小王 ", "email": "w@example.com" } });
        assert_eq!(
            account_of(&named),
            Some(Account {
                id: "u1".into(),
                name: "小王".into(),
                email: "w@example.com".into()
            })
        );
        let unnamed = json!({ "user": { "id": "u1", "name": null, "email": "w@example.com" } });
        assert_eq!(account_of(&unnamed).unwrap().name, "w@example.com");
        assert_eq!(account_of(&json!({ "user": null })), None);
        assert_eq!(account_of(&json!({ "user": { "name": "x" } })), None);
    }

    #[test]
    fn already_connected_is_said_only_when_it_is_certain() {
        use Standing::*;
        let paired = |account, online, settled| {
            Some(Paired {
                account,
                online,
                settled,
            })
        };
        let (here, away, gone, unread) = (Some(Some(true)), Some(Some(false)), Some(None), None);
        assert_eq!(standing(None, "u1", here), New);

        // Connected by the button as this very account.
        let own = |online| paired(Some("u1"), online, false);
        assert_eq!(standing(own(true), "u1", here), Connected);
        assert_eq!(standing(own(false), "u1", here), Away);
        assert_eq!(standing(own(false), "u1", away), Away);
        assert_eq!(standing(own(false), "u1", gone), Removed);
        assert_eq!(standing(own(false), "u1", unread), Unsure);
        // The runner is connected and this account does not see it: whoever it works for, not them.
        assert_eq!(standing(own(true), "u1", away), Unsure);
        assert_eq!(standing(own(true), "u1", gone), Unsure);
        assert_eq!(standing(own(true), "u1", unread), Unsure);

        // Somebody else signed in: their own old entry for this computer changes nothing.
        for listed in [here, away, gone, unread] {
            for online in [true, false] {
                assert_eq!(standing(own(online), "u2", listed), Other, "{listed:?}");
            }
        }

        // A typed code, or a pairing of an older version: only the two sides together say it, and not
        // while the server may still be counting the pairing before this one.
        assert_eq!(standing(paired(None, true, true), "u1", here), Connected);
        assert_eq!(standing(paired(None, true, false), "u1", here), Unsure);
        assert_eq!(standing(paired(None, false, true), "u1", here), Unsure);
        for listed in [away, gone, unread] {
            for online in [true, false] {
                let unknown = paired(None, online, true);
                assert_eq!(standing(unknown, "u1", listed), Unsure, "{listed:?}");
            }
        }
    }

    #[test]
    fn this_computer_is_found_on_the_list_by_its_id_and_an_odd_answer_says_nothing() {
        let list = json!({ "devices": [
            { "deviceId": "other", "online": true },
            { "deviceId": "mine", "online": false },
            { "deviceId": "odd" },
        ] });
        assert_eq!(listed(&list, "other"), Some(Some(true)));
        assert_eq!(listed(&list, "mine"), Some(Some(false)));
        assert_eq!(listed(&list, "nobody"), Some(None));
        assert_eq!(listed(&list, "odd"), None);
        assert_eq!(listed(&json!({}), "mine"), None);
        assert_eq!(listed(&json!({ "devices": "x" }), "mine"), None);
    }

    #[test]
    fn a_list_that_cannot_be_read_is_not_an_empty_one() {
        let (base, asked) = serve(vec![
            json_answer("200 OK", r#"{"devices":[{"deviceId":"d1","online":true}]}"#),
            json_answer("401 Unauthorized", "{}"),
        ]);
        let said = tauri::async_runtime::block_on(async {
            let server = Server::new(&base, "1").unwrap();
            [
                server.listed("s=1", "d1").await,
                server.listed("s=1", "d1").await,
            ]
        });
        assert_eq!(said, [Some(Some(true)), None]);
        let request = asked.recv().unwrap().to_lowercase();
        assert!(request.starts_with("get /api/devices "), "{request}");
        assert!(request.contains("cookie: s=1\r\n"), "{request}");
    }

    #[test]
    fn cookies_become_one_header_and_a_broken_one_is_left_out() {
        assert_eq!(
            cookie_header([("a", "1"), ("b", "2=3")].into_iter()).as_deref(),
            Some("a=1; b=2=3")
        );
        assert_eq!(
            cookie_header([("a", "1\r\nx: y"), ("b;c", "2"), ("", "3")].into_iter()),
            None
        );
    }

    #[test]
    fn a_refusal_says_what_helps() {
        assert_eq!(
            refused(401, &json!({ "error": "请先登录。" })),
            Refusal::sign_in(SIGN_IN_FIRST)
        );
        // The terms are for the person to agree to, in the workspace.
        assert_eq!(
            refused(
                403,
                &json!({ "code": "legal_consent_required", "error": "请先同意协议。" })
            ),
            Refusal::sign_in(CONSENT_FIRST)
        );
        assert_eq!(
            refused(402, &json!({ "error": "套餐只能连接一台电脑。" })).message,
            "套餐只能连接一台电脑。"
        );
        assert_eq!(
            refused(502, &json!({ "error": "Bad gateway" })).message,
            "服务器没有答应这次连接（502），请稍后再试。"
        );
        assert!(!refused(502, &serde_json::Value::Null).sign_in);
    }

    #[test]
    fn a_server_is_named_by_its_host() {
        assert_eq!(host_of("https://bot.example.com"), "bot.example.com");
        assert_eq!(host_of("http://10.0.0.5:3000"), "10.0.0.5:3000");
    }

    /// One answer per connection from a server on this machine, and the requests it was sent.
    fn serve(answers: Vec<&'static str>) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (sender, asked) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for answer in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buffer = [0u8; 8192];
                let mut request = String::new();
                while !request.contains("\r\n\r\n") {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.push_str(&String::from_utf8_lossy(&buffer[..read]));
                }
                let _ = sender.send(request);
                let _ = stream.write_all(answer.as_bytes());
            }
        });
        (base, asked)
    }

    fn json_answer(status: &str, body: &str) -> &'static str {
        Box::leak(
            format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            )
            .into_boxed_str(),
        )
    }

    #[test]
    fn a_code_is_asked_for_with_the_sign_in_and_nothing_else() {
        let (base, asked) = serve(vec![
            json_answer(
                "200 OK",
                r#"{"user":{"id":"u1","name":"Wang","email":"w@example.com"}}"#,
            ),
            json_answer("201 Created", r#"{"code":"AB12CD34"}"#),
        ]);
        tauri::async_runtime::block_on(async {
            let server = Server::new(&base, "1.2.3").unwrap();
            assert_eq!(server.account("s=1").await.unwrap().id, "u1");
            assert_eq!(server.pair_code("s=1").await.unwrap(), "AB12CD34");
        });
        let me = asked.recv().unwrap().to_lowercase();
        assert!(me.starts_with("get /api/me "), "{me}");
        assert!(me.contains("cookie: s=1\r\n"), "{me}");
        let pair = asked.recv().unwrap().to_lowercase();
        assert!(pair.starts_with("post /api/devices/pair "), "{pair}");
        assert!(pair.contains("cookie: s=1\r\n"), "{pair}");
    }

    #[test]
    fn where_the_coworkers_work_is_asked_without_the_sign_in_and_only_known_words_count() {
        let (base, asked) = serve(vec![
            json_answer("200 OK", r#"{"employeesRunOn":"device"}"#),
            json_answer("200 OK", r#"{"employeesRunOn":"elsewhere"}"#),
            json_answer("200 OK", "{}"),
        ]);
        let said = tauri::async_runtime::block_on(async {
            let server = Server::new(&base, "1").unwrap();
            [
                server.employees_run_on().await,
                server.employees_run_on().await,
                server.employees_run_on().await,
            ]
        });
        assert_eq!(said, [Some("device".to_string()), None, None]);
        assert!(!asked.recv().unwrap().to_lowercase().contains("cookie:"));
    }

    #[test]
    fn the_sign_in_does_not_follow_a_redirect() {
        let (elsewhere, reached) = serve(vec![json_answer("200 OK", "{}")]);
        let redirect: &'static str = Box::leak(
            format!(
                "HTTP/1.1 302 Found\r\nlocation: {elsewhere}/api/me\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            )
            .into_boxed_str(),
        );
        let (base, _asked) = serve(vec![redirect]);
        let answer = tauri::async_runtime::block_on(async {
            Server::new(&base, "1").unwrap().account("s=1").await
        });
        assert!(answer.is_err());
        assert!(reached.try_recv().is_err(), "the redirect was followed");
    }

    #[test]
    fn an_address_that_is_not_ours_is_said_before_the_window_opens() {
        let asked = |answer: &'static str| {
            let (base, _requests) = serve(vec![answer]);
            tauri::async_runtime::block_on(async {
                Server::new(&base, "1").unwrap().answers().await
            })
        };
        assert!(asked(json_answer("200 OK", r#"{"status":"ok"}"#)).is_ok());
        assert!(asked(json_answer("401 Unauthorized", "{}")).is_ok());
        assert!(asked(json_answer("200 OK", "<html>"))
            .unwrap_err()
            .contains("请核对地址"));
        // Nothing listens there any more.
        let free = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let answer = tauri::async_runtime::block_on(async {
            Server::new(&format!("http://{free}"), "1")
                .unwrap()
                .answers()
                .await
        });
        assert!(answer.unwrap_err().starts_with("连不上 127.0.0.1:"));
    }
}
