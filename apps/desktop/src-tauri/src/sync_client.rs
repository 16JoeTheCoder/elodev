//! Account claim (loopback + PKCE), token storage and solve sync.
//!
//! Everything works offline and anonymously until the user claims a profile. Tokens are
//! kept in the OS keyring (Stronghold snapshot as fallback) and are never logged.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use reqwest::StatusCode;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Emitter, Url};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex};
use tokio::time::timeout;

use crate::contracts::{
    AuthRefreshRequest, AuthTokenRequest, AuthTokenResponse, ClaimProgressEvent, ClaimResult, ClaimStage,
    ClaimSyncRequest, ClaimSyncResponse, AUTH_REFRESH_URL, AUTH_TOKEN_URL, CLAIM_MAX_ITEMS, CLAIM_PAGE_URL,
    EVENT_CLAIM_PROGRESS, PUBLIC_ORIGIN, SYNC_CLAIM_URL,
};
use crate::db::{Db, KEY_CLAIMED_HANDLE};

const CALLBACK_WAIT: Duration = Duration::from_secs(5 * 60);
const REQUEST_HEAD_LIMIT: usize = 8 * 1024;
/// The server re-runs every submission before accepting it, so a full chunk takes a while.
const CLAIM_TIMEOUT: Duration = Duration::from_secs(300);
const SESSION_EXPIRED: &str = "Your session expired. Claim your profile again to keep syncing.";

// ───────────────────────────── HTTP helpers ─────────────────────────────

/// API origin: the public https origin, or ELODEV_API_ORIGIN in debug builds.
pub fn api_origin() -> &'static str {
    static ORIGIN: OnceLock<String> = OnceLock::new();
    ORIGIN.get_or_init(|| {
        #[cfg(debug_assertions)]
        if let Ok(o) = std::env::var("ELODEV_API_ORIGIN") {
            let o = o.trim().trim_end_matches('/');
            if o.starts_with("http://") || o.starts_with("https://") {
                return o.to_string();
            }
        }
        PUBLIC_ORIGIN.to_string()
    })
}

/// Rebases a contract URL (always under PUBLIC_ORIGIN) onto `origin`.
pub fn resolve_url(origin: &str, url: &str) -> String {
    match url.strip_prefix(PUBLIC_ORIGIN) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{origin}{rest}"),
        _ => url.to_string(),
    }
}

pub fn http_client() -> Result<reqwest::Client, String> {
    // Err only means a provider is already installed (the updater uses the same one).
    // ring is deprecated only for lacking post-quantum key exchange; aws-lc-rs would add a C build.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .user_agent(concat!("Elodev-Desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("cannot create the HTTP client: {e}"))
}

/// Short user-facing text. The URL is dropped so query strings can never leak.
pub fn describe_http_error(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "The server took too long to respond.".into()
    } else if e.is_connect() {
        "Could not reach the server. You appear to be offline.".into()
    } else if let Some(status) = e.status() {
        format!("The server responded with HTTP {}.", status.as_u16())
    } else {
        format!("Network error: {}", e.without_url())
    }
}

async fn read_json<T: serde::de::DeserializeOwned>(res: reqwest::Response) -> Result<T, String> {
    let status = res.status();
    if !status.is_success() {
        let body: serde_json::Value = res.json().await.unwrap_or_default();
        return Err(match body["error"].as_str() {
            Some(msg) => format!("{msg} (HTTP {})", status.as_u16()),
            None => format!("The server responded with HTTP {}.", status.as_u16()),
        });
    }
    res.json().await.map_err(describe_http_error)
}

// ───────────────────────────── Token storage ─────────────────────────────

const KEYRING_SERVICE: &str = "com.josefyang.elodev";
const KEYRING_USER: &str = "refresh-token";
const VAULT_CLIENT: &[u8] = b"elodev";
const VAULT_KEY: &[u8] = b"refresh-token";

/// Refresh-token storage: OS keyring first, Stronghold snapshot when no keyring exists.
/// Calls block on OS services; async callers go through `spawn_blocking`.
pub struct TokenStore {
    vault_path: PathBuf,
    salt_path: PathBuf,
    vault_password: String,
    use_keyring: bool,
}

impl TokenStore {
    pub fn new(data_dir: PathBuf, device_id: String) -> Self {
        Self {
            vault_path: data_dir.join("elodev.hold"),
            salt_path: data_dir.join("stronghold.salt"),
            vault_password: device_id,
            use_keyring: true,
        }
    }

    fn entry(&self) -> Option<keyring::Entry> {
        self.use_keyring.then(|| keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).ok()).flatten()
    }

    pub fn save(&self, token: &str) -> Result<(), String> {
        if let Some(entry) = self.entry() {
            match entry.set_password(token) {
                Ok(()) => {
                    // A stale fallback copy would hold an already rotated token.
                    let _ = std::fs::remove_file(&self.vault_path);
                    return Ok(());
                }
                Err(e) => log::warn!("OS keyring unavailable, using the encrypted vault: {e}"),
            }
        }
        self.vault_write(token)
    }

    pub fn load(&self) -> Option<String> {
        // The vault only exists when the keyring failed last time, so it is the newer copy.
        if self.vault_path.exists() {
            match self.vault_read() {
                Ok(Some(t)) => return Some(t),
                Ok(None) => {}
                Err(e) => log::warn!("cannot read the encrypted vault: {e}"),
            }
        }
        self.entry()?.get_password().ok()
    }

    pub fn clear(&self) {
        if let Some(entry) = self.entry() {
            let _ = entry.delete_credential();
        }
        let _ = std::fs::remove_file(&self.vault_path);
    }

    fn vault(&self) -> Result<tauri_plugin_stronghold::stronghold::Stronghold, String> {
        let key = tauri_plugin_stronghold::kdf::KeyDerivation::argon2(&self.vault_password, &self.salt_path);
        tauri_plugin_stronghold::stronghold::Stronghold::new(&self.vault_path, key).map_err(|e| e.to_string())
    }

    fn vault_write(&self, token: &str) -> Result<(), String> {
        // Always a fresh snapshot: it holds exactly one value.
        let _ = std::fs::remove_file(&self.vault_path);
        let vault = self.vault()?;
        let client = vault.create_client(VAULT_CLIENT).map_err(|e| e.to_string())?;
        client
            .store()
            .insert(VAULT_KEY.to_vec(), token.as_bytes().to_vec(), None)
            .map_err(|e| e.to_string())?;
        vault.save().map_err(|e| e.to_string())
    }

    fn vault_read(&self) -> Result<Option<String>, String> {
        let vault = self.vault()?;
        let client = vault.load_client(VAULT_CLIENT).map_err(|e| e.to_string())?;
        let raw = client.store().get(VAULT_KEY).map_err(|e| e.to_string())?;
        Ok(raw.and_then(|b| String::from_utf8(b).ok()))
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("background task failed: {e}"))
}

// ───────────────────────────── PKCE + loopback ─────────────────────────────

fn random_b64url<const N: usize>() -> String {
    let mut bytes = [0u8; N];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

#[derive(Debug, PartialEq)]
enum Callback {
    Code(String),
    Denied,
    /// Valid path but wrong or missing state/code: never trusted, keep waiting.
    Invalid,
    NotFound,
}

fn parse_callback(head: &str, expected_state: &str) -> Callback {
    let mut parts = head.lines().next().unwrap_or_default().split(' ');
    let (method, target) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default());
    if method != "GET" || !target.starts_with('/') {
        return Callback::NotFound;
    }
    let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Callback::NotFound;
    };
    if url.path() != "/callback" {
        return Callback::NotFound;
    }
    let get = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    let state = get("state").unwrap_or_default();
    if !bool::from(state.as_bytes().ct_eq(expected_state.as_bytes())) {
        return Callback::Invalid;
    }
    if get("error").is_some() {
        return Callback::Denied;
    }
    match get("code") {
        Some(code) if !code.is_empty() => Callback::Code(code),
        _ => Callback::Invalid,
    }
}

fn callback_page(title: &str, text: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{margin:0;min-height:100vh;display:grid;place-content:center;gap:8px;text-align:center;\
         background:#050507;color:#f4f4f5;font:16px/1.5 system-ui,sans-serif}}h1{{margin:0;font-size:24px}}\
         p{{margin:0;color:#a1a1aa}}</style><h1>{title}</h1><p>{text}</p></html>"
    )
}

async fn read_head(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while buf.len() < REQUEST_HEAD_LIMIT {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn handle_connection(mut stream: TcpStream, state: Arc<str>, tx: mpsc::Sender<Callback>) {
    // Browsers open speculative connections that never send anything.
    let Ok(Ok(head)) = timeout(Duration::from_secs(10), read_head(&mut stream)).await else {
        return;
    };
    let callback = parse_callback(&head, &state);
    let (status, page) = match &callback {
        Callback::Code(_) => ("200 OK", callback_page("Return to Elodev", "You can close this tab.")),
        Callback::Denied => (
            "200 OK",
            callback_page("Claim cancelled", "Return to Elodev to try again."),
        ),
        Callback::Invalid => (
            "400 Bad Request",
            callback_page("This link is not valid", "Start the claim again from Elodev."),
        ),
        Callback::NotFound => ("404 Not Found", callback_page("Not found", "Return to Elodev.")),
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
    if matches!(callback, Callback::Code(_) | Callback::Denied) {
        let _ = tx.send(callback).await;
    }
}

/// Serves the loopback listener until a callback carrying the right state arrives.
async fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, String> {
    let state: Arc<str> = Arc::from(state);
    let (tx, mut rx) = mpsc::channel(1);
    let serve = async {
        loop {
            tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => { tokio::spawn(handle_connection(stream, state.clone(), tx.clone())); }
                    Err(e) => return Err(format!("the local callback listener failed: {e}")),
                },
                Some(cb) = rx.recv() => return match cb {
                    Callback::Code(code) => Ok(code),
                    _ => Err("The claim was cancelled in the browser.".into()),
                },
            }
        }
    };
    timeout(CALLBACK_WAIT, serve)
        .await
        .map_err(|_| "The claim timed out. Start it again when you are ready.".to_string())?
}

// ───────────────────────────── Client ─────────────────────────────

struct Access {
    token: String,
    expires: Instant,
}

/// Guarded by one mutex: refresh tokens are single-use, so two concurrent refreshes would
/// invalidate the session.
#[derive(Default)]
struct Session {
    access: Option<Access>,
    /// Rows the server refused during this app session; background syncs skip them.
    rejected: HashSet<String>,
}

pub struct SyncClient {
    http: reqwest::Client,
    origin: String,
    tokens: Arc<TokenStore>,
    session: Mutex<Session>,
    claiming: Mutex<()>,
}

impl SyncClient {
    pub fn new(http: reqwest::Client, origin: &str, tokens: TokenStore) -> Self {
        Self {
            http,
            origin: origin.to_string(),
            tokens: Arc::new(tokens),
            session: Mutex::new(Session::default()),
            claiming: Mutex::new(()),
        }
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// Persists the rotated refresh token before the access token is used.
    async fn adopt(&self, session: &mut Session, t: AuthTokenResponse) -> Result<String, String> {
        let (store, refresh) = (self.tokens.clone(), t.refresh_token);
        blocking(move || store.save(&refresh)).await??;
        let ttl = Duration::from_secs(t.expires_in.clamp(60, 86_400) as u64 - 30);
        session.access = Some(Access { token: t.access_token, expires: Instant::now() + ttl });
        Ok(t.handle)
    }

    async fn exchange(&self, db: &Db, code: String, verifier: String) -> Result<String, String> {
        let res = self
            .http
            .post(resolve_url(&self.origin, AUTH_TOKEN_URL))
            .json(&AuthTokenRequest { code, code_verifier: verifier })
            .send()
            .await
            .map_err(describe_http_error)?;
        let tokens: AuthTokenResponse = read_json(res).await?;
        let mut session = self.session.lock().await;
        let handle = self.adopt(&mut session, tokens).await?;
        db.set_setting(KEY_CLAIMED_HANDLE, &handle)?;
        Ok(handle)
    }

    async fn refresh(&self, session: &mut Session) -> Result<String, String> {
        session.access = None;
        let store = self.tokens.clone();
        let refresh_token = blocking(move || store.load()).await?.ok_or(SESSION_EXPIRED)?;
        let res = self
            .http
            .post(resolve_url(&self.origin, AUTH_REFRESH_URL))
            .json(&AuthRefreshRequest { refresh_token })
            .send()
            .await
            .map_err(describe_http_error)?;
        if matches!(res.status(), StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
            let store = self.tokens.clone();
            blocking(move || store.clear()).await?;
            return Err(SESSION_EXPIRED.into());
        }
        let tokens = read_json(res).await?;
        self.adopt(session, tokens).await?;
        self.access_token(session).ok_or_else(|| SESSION_EXPIRED.into())
    }

    fn access_token(&self, session: &Session) -> Option<String> {
        session.access.as_ref().filter(|a| a.expires > Instant::now()).map(|a| a.token.clone())
    }

    /// Uploads every unsynced solve in chunks. Returns (accepted, rejected).
    async fn push(&self, db: &Db, session: &mut Session, retry_rejected: bool) -> Result<(i64, i64), String> {
        if retry_rejected {
            session.rejected.clear();
        }
        let mut pending = db.unsynced_solves()?;
        pending.retain(|s| !session.rejected.contains(&s.local_id));
        let (device_id, placement_elo) = (db.device_id()?, db.placement_elo()?);
        let (mut accepted, mut rejected) = (0, 0);
        for chunk in pending.chunks(CLAIM_MAX_ITEMS) {
            let body = ClaimSyncRequest { device_id: device_id.clone(), placement_elo, items: chunk.to_vec() };
            let mut token = match self.access_token(session) {
                Some(t) => t,
                None => self.refresh(session).await?,
            };
            let mut res = self.post_claim(&token, &body).await?;
            if res.status() == StatusCode::UNAUTHORIZED {
                token = self.refresh(session).await?;
                res = self.post_claim(&token, &body).await?;
            }
            let reply: ClaimSyncResponse = read_json(res).await?;
            db.mark_synced(&reply.accepted)?;
            accepted += reply.accepted.len() as i64;
            // A verifier outage says nothing about the solve: leave those rows for the next sync.
            let refused: Vec<String> =
                reply.rejected.into_iter().filter(|r| !is_transient(&r.reason)).map(|r| r.local_id).collect();
            rejected += refused.len() as i64;
            session.rejected.extend(refused);
        }
        Ok((accepted, rejected))
    }

    async fn post_claim(&self, token: &str, body: &ClaimSyncRequest) -> Result<reqwest::Response, String> {
        self.http
            .post(resolve_url(&self.origin, SYNC_CLAIM_URL))
            .bearer_auth(token)
            .timeout(CLAIM_TIMEOUT)
            .json(body)
            .send()
            .await
            .map_err(describe_http_error)
    }

    /// Quietly uploads new solves when a claimed session exists. Safe to call after every solve.
    /// Returns how many the server accepted.
    pub async fn background_sync(&self, db: &Db) -> Result<i64, String> {
        if db.get_setting(KEY_CLAIMED_HANDLE)?.is_none() || db.unsynced_count()? == 0 {
            return Ok(0);
        }
        let mut session = self.session.lock().await;
        if self.access_token(&session).is_none() {
            let store = self.tokens.clone();
            if blocking(move || store.load()).await?.is_none() {
                return Ok(0);
            }
        }
        self.push(db, &mut session, false).await.map(|(accepted, _)| accepted)
    }

    async fn claim(&self, db: &Db, app: &AppHandle) -> Result<ClaimResult, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("cannot open a local callback port: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let verifier = random_b64url::<32>();
        let state = random_b64url::<32>();
        let url = claim_url(&self.origin, port, &state, &s256_challenge(&verifier))?;

        progress(app, ClaimStage::WaitingBrowser, None);
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| format!("cannot open your browser: {e}"))?;
        let code = wait_for_code(listener, &state).await?;

        progress(app, ClaimStage::Exchanging, None);
        let handle = self.exchange(db, code, verifier).await?;

        progress(app, ClaimStage::Syncing, None);
        let (synced_count, rejected_count) = {
            let mut session = self.session.lock().await;
            self.push(db, &mut session, true).await?
        };
        progress(app, ClaimStage::Done, None);
        Ok(ClaimResult {
            profile_url: format!("{PUBLIC_ORIGIN}/u/{handle}"),
            handle,
            synced_count,
            rejected_count,
        })
    }
}

/// Verifier failures that are not a verdict on the code.
fn is_transient(reason: &str) -> bool {
    matches!(reason, "sandbox_unavailable" | "missing_result") || reason.starts_with("sandbox_error")
}

/// Tells the UI that solves were synced, so it can refresh its counters.
pub fn announce_synced(app: &AppHandle) {
    progress(app, ClaimStage::Done, None);
}

fn claim_url(origin: &str, port: u16, state: &str, challenge: &str) -> Result<String, String> {
    Url::parse_with_params(
        &resolve_url(origin, CLAIM_PAGE_URL),
        [("port", port.to_string().as_str()), ("state", state), ("challenge", challenge)],
    )
    .map(String::from)
    .map_err(|e| format!("invalid claim URL: {e}"))
}

fn progress(app: &AppHandle, stage: ClaimStage, message: Option<String>) {
    if let Err(e) = app.emit(EVENT_CLAIM_PROGRESS, ClaimProgressEvent { stage, message }) {
        log::warn!("could not emit {EVENT_CLAIM_PROGRESS}: {e}");
    }
}

/// Full claim flow behind cmd_start_loopback_claim.
pub async fn start_loopback_claim(app: &AppHandle, client: &SyncClient, db: &Db) -> Result<ClaimResult, String> {
    let Ok(_running) = client.claiming.try_lock() else {
        return Err("A claim is already in progress. Finish it in your browser.".into());
    };
    let result = client.claim(db, app).await;
    if let Err(e) = &result {
        progress(app, ClaimStage::Error, Some(e.clone()));
    }
    result
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::contracts::Grade;
    use crate::db::tests::attempt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub struct Request {
        pub path: String,
        pub head: String,
        pub body: Vec<u8>,
    }

    pub struct Reply {
        pub status: u16,
        pub body: Vec<u8>,
    }

    pub fn json_response(status: u16, body: &str) -> Reply {
        Reply { status, body: body.as_bytes().to_vec() }
    }

    pub fn http_client_for_tests() -> reqwest::Client {
        http_client().unwrap()
    }

    /// Minimal HTTP/1.1 server; returns its origin.
    pub async fn serve(handler: impl Fn(Request) -> Reply + Send + Sync + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head, body) = loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break (String::new(), vec![]);
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..i]).to_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .map_or(0, |v| v.trim().parse::<usize>().unwrap());
                        if buf.len() >= i + 4 + len {
                            break (head, buf[i + 4..i + 4 + len].to_vec());
                        }
                    }
                };
                let path = head.split(' ').nth(1).unwrap_or_default().to_string();
                let reply = handler(Request { path, head, body });
                let head = format!(
                    "HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    reply.status,
                    reply.body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&reply.body).await;
                let _ = stream.shutdown().await;
            }
        });
        origin
    }

    /// Vault-only store, so tests never touch the developer's real OS keyring.
    fn token_store() -> (TokenStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("elodev-tok-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = TokenStore::new(dir.clone(), "device".into());
        store.use_keyring = false;
        (store, dir)
    }

    #[test]
    fn pkce_matches_rfc7636_vector() {
        assert_eq!(
            s256_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(random_b64url::<32>().len(), 43);
        assert_ne!(random_b64url::<32>(), random_b64url::<32>());
    }

    #[test]
    fn callback_parsing_requires_the_exact_state() {
        let get = |t: &str| parse_callback(&format!("GET {t} HTTP/1.1\r\nHost: x\r\n\r\n"), "s-1");
        assert_eq!(get("/callback?code=a%2Bb&state=s-1"), Callback::Code("a+b".into()));
        assert_eq!(get("/callback?code=a&state=s-2"), Callback::Invalid);
        assert_eq!(get("/callback?code=a"), Callback::Invalid);
        assert_eq!(get("/callback?state=s-1"), Callback::Invalid);
        assert_eq!(get("/callback?error=denied&state=s-1"), Callback::Denied);
        assert_eq!(get("/favicon.ico"), Callback::NotFound);
        assert_eq!(parse_callback("POST /callback?code=a&state=s-1 HTTP/1.1", "s-1"), Callback::NotFound);
        assert_eq!(parse_callback("", "s-1"), Callback::NotFound);
    }

    #[test]
    fn urls_rebase_only_the_public_origin() {
        assert_eq!(resolve_url("http://127.0.0.1:8787", SYNC_CLAIM_URL), "http://127.0.0.1:8787/api/sync/claim");
        assert_eq!(resolve_url("http://x", "https://elodev.josefyang.com.evil.io/a"), "https://elodev.josefyang.com.evil.io/a");
        assert_eq!(
            claim_url(PUBLIC_ORIGIN, 5000, "a_b", "c-d").unwrap(),
            "https://elodev.josefyang.com/claim?port=5000&state=a_b&challenge=c-d"
        );
    }

    #[tokio::test]
    async fn loopback_ignores_forged_callbacks_and_idle_connections() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let waiting = tokio::spawn(async move { wait_for_code(listener, "good").await });
        let _idle = TcpStream::connect(addr).await.unwrap();
        let send = |target: &'static str| async move {
            let mut s = TcpStream::connect(addr).await.unwrap();
            s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        };
        assert!(send("/callback?code=evil&state=bad").await.starts_with("HTTP/1.1 400"));
        assert!(!waiting.is_finished());
        assert!(send("/callback?code=real&state=good").await.contains("Return to Elodev"));
        assert_eq!(waiting.await.unwrap().unwrap(), "real");
    }

    #[test]
    fn vault_round_trip() {
        let (store, dir) = token_store();
        assert_eq!(store.load(), None);
        store.save("first").unwrap();
        store.save("second").unwrap();
        assert_eq!(store.load().as_deref(), Some("second"));
        store.clear();
        assert_eq!(store.load(), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn sync_refreshes_on_401_rotates_and_marks_accepted() {
        let db = Db::open_in_memory();
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        db.record_attempt(&attempt("p2", 900, Grade::Hard, None)).unwrap();
        let ids: Vec<String> = db.unsynced_solves().unwrap().into_iter().map(|s| s.local_id).collect();
        let claims = Arc::new(AtomicUsize::new(0));
        let seen = claims.clone();
        let origin = serve(move |req| match req.path.as_str() {
            "/api/auth/token" => {
                let b: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
                assert_eq!((b["code"].as_str(), b["codeVerifier"].as_str()), (Some("c"), Some("v")));
                json_response(200, r#"{"accessToken":"stale","refreshToken":"r1","expiresIn":900,"handle":"ada"}"#)
            }
            "/api/auth/refresh" => {
                let b: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
                assert_eq!(b["refreshToken"], "r1");
                json_response(200, r#"{"accessToken":"fresh","refreshToken":"r2","expiresIn":900,"handle":"ada"}"#)
            }
            "/api/sync/claim" if req.head.contains("bearer fresh") => {
                seen.fetch_add(1, Ordering::SeqCst);
                let b: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
                let items = b["items"].as_array().unwrap();
                let body = serde_json::json!({
                    "accepted": [items[0]["localId"]],
                    "rejected": [{ "localId": items[1]["localId"], "reason": "tests failed" }],
                    "profile": {}
                });
                json_response(200, &body.to_string())
            }
            _ => json_response(401, r#"{"error":"unauthorized"}"#),
        })
        .await;
        let (store, dir) = token_store();
        let client = SyncClient::new(http_client_for_tests(), &origin, store);

        client.background_sync(&db).await.unwrap(); // anonymous: nothing happens
        assert_eq!(claims.load(Ordering::SeqCst), 0);

        assert_eq!(client.exchange(&db, "c".into(), "v".into()).await.unwrap(), "ada");
        assert_eq!(db.get_setting(KEY_CLAIMED_HANDLE).unwrap().as_deref(), Some("ada"));
        let counts = client.push(&db, &mut *client.session.lock().await, true).await.unwrap();
        assert_eq!(counts, (1, 1));
        assert_eq!(client.tokens.load().as_deref(), Some("r2"));
        let left = db.unsynced_solves().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].local_id, ids[1]);

        client.background_sync(&db).await.unwrap(); // the refused row is not resent
        assert_eq!(claims.load(Ordering::SeqCst), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn verifier_outages_are_retried_and_not_counted_as_rejected() {
        let db = Db::open_in_memory();
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let origin = serve(move |req| {
            if req.path == "/api/auth/token" {
                return json_response(200, r#"{"accessToken":"a","refreshToken":"r1","expiresIn":900,"handle":"ada"}"#);
            }
            let b: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
            let id = b["items"][0]["localId"].clone();
            let body = if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                serde_json::json!({ "accepted": [], "rejected": [{ "localId": id, "reason": "sandbox_unavailable" }], "profile": {} })
            } else {
                serde_json::json!({ "accepted": [id], "rejected": [], "profile": {} })
            };
            json_response(200, &body.to_string())
        })
        .await;
        let (store, dir) = token_store();
        let client = SyncClient::new(http_client_for_tests(), &origin, store);
        client.exchange(&db, "c".into(), "v".into()).await.unwrap();
        assert_eq!(client.push(&db, &mut *client.session.lock().await, true).await.unwrap(), (0, 0));
        assert_eq!(client.background_sync(&db).await.unwrap(), 1);
        assert_eq!(db.unsynced_count().unwrap(), 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn revoked_session_clears_the_token_but_offline_keeps_it() {
        let db = Db::open_in_memory();
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        db.set_setting(KEY_CLAIMED_HANDLE, "ada").unwrap();

        let (store, dir) = token_store();
        store.save("r1").unwrap();
        let offline = SyncClient::new(http_client_for_tests(), "http://127.0.0.1:1", store);
        assert!(offline.background_sync(&db).await.is_err());
        assert_eq!(offline.tokens.load().as_deref(), Some("r1"));
        std::fs::remove_dir_all(dir).unwrap();

        let origin = serve(|_| json_response(401, "{}")).await;
        let (store, dir) = token_store();
        store.save("r1").unwrap();
        let revoked = SyncClient::new(http_client_for_tests(), &origin, store);
        assert_eq!(revoked.background_sync(&db).await.unwrap_err(), SESSION_EXPIRED);
        assert_eq!(revoked.tokens.load(), None);
        assert_eq!(db.unsynced_count().unwrap(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
