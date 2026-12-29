//! Startup update check. Notifies only; installing is always a user action.
//!
//! * Windows (NSIS) / AppImage: emits kind "auto" and the webview installs through
//!   @tauri-apps/plugin-updater when the user asks.
//! * Linux .deb (APPIMAGE unset): emits kind "manual-deb" with the release page. The
//!   updater plugin is never involved, because dpkg-managed files must not be self-patched.

use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use crate::contracts::{AppUpdateInfo, AppUpdateKind, EVENT_APP_UPDATE};
use crate::sync_client::describe_http_error;

const RELEASE_PAGE: &str = "https://github.com/16JoeTheCoder/elodev/releases/latest";
const LATEST_JSON: &str = "https://github.com/16JoeTheCoder/elodev/releases/latest/download/latest.json";
const DOWNLOADS: &str = "https://github.com/16JoeTheCoder/elodev/releases/download";
/// Gives the webview time to register its listener.
const STARTUP_DELAY: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct LatestRelease {
    version: String,
    notes: Option<String>,
}

fn is_deb_install() -> bool {
    cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_none()
}

/// (major, minor, patch, is_release): a pre-release sorts below its release.
fn version_key(v: &str) -> Option<(u64, u64, u64, bool)> {
    let v = v.trim().trim_start_matches('v').split('+').next()?;
    let (core, pre) = v.split_once('-').map_or((v, false), |(c, _)| (c, true));
    let mut it = core.split('.').map(|p| p.parse::<u64>().ok());
    let key = (it.next()??, it.next()??, it.next()??, !pre);
    it.next().is_none().then_some(key)
}

fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((version_key(candidate), version_key(current)), (Some(a), Some(b)) if a > b)
}

/// Download URL of the .deb the release workflow attaches; None for a version that is not plain semver.
fn deb_url(version: &str) -> Option<String> {
    let v = version.trim().trim_start_matches('v');
    version_key(v)?;
    let plain = v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    plain.then(|| format!("{DOWNLOADS}/v{v}/Elodev_{v}_amd64.deb"))
}

/// Asks once whether a newer version exists. Used at startup and by cmd_check_update.
pub async fn check_now(app: &AppHandle, http: &reqwest::Client) -> Result<Option<AppUpdateInfo>, String> {
    if is_deb_install() {
        let latest: LatestRelease = http
            .get(LATEST_JSON)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(describe_http_error)?
            .json()
            .await
            .map_err(describe_http_error)?;
        let current = app.package_info().version.to_string();
        if !is_newer(&latest.version, &current) {
            return Ok(None);
        }
        // A Windows-only release has nothing to offer here.
        let Some(url) = deb_url(&latest.version) else { return Ok(None) };
        let asset = http.head(url).send().await.map_err(describe_http_error)?;
        if asset.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        asset.error_for_status().map_err(describe_http_error)?;
        return Ok(Some(AppUpdateInfo {
            version: latest.version,
            notes: latest.notes,
            kind: AppUpdateKind::ManualDeb,
            url: RELEASE_PAGE.into(),
        }));
    }
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    Ok(update.map(|u| AppUpdateInfo {
        version: u.version,
        notes: u.body,
        kind: AppUpdateKind::Auto,
        url: RELEASE_PAGE.into(),
    }))
}

/// Fire-and-forget; failures are only logged.
pub fn spawn_startup_check(app: AppHandle, http: reqwest::Client) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(STARTUP_DELAY).await;
        match check_now(&app, &http).await {
            Ok(Some(info)) => {
                if let Err(e) = app.emit(EVENT_APP_UPDATE, info) {
                    log::debug!("could not emit {EVENT_APP_UPDATE}: {e}");
                }
            }
            Ok(None) => {}
            Err(e) => log::debug!("update check failed: {e}"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deb_urls_match_the_release_assets() {
        assert_eq!(
            deb_url("v0.42.0").unwrap(),
            "https://github.com/16JoeTheCoder/elodev/releases/download/v0.42.0/Elodev_0.42.0_amd64.deb"
        );
        assert_eq!(deb_url("1.2.3-../../x"), None);
        assert_eq!(deb_url("garbage"), None);
    }

    #[test]
    fn version_ordering() {
        assert!(is_newer("1.0.1", "1.0.0"));
        assert!(is_newer("v1.10.0", "1.9.9"));
        assert!(is_newer("2.0.0", "2.0.0-rc.1"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("1.0.0-rc.1", "1.0.0"));
        assert!(!is_newer("0.9.0", "1.0.0"));
        assert!(!is_newer("garbage", "1.0.0"));
    }
}
