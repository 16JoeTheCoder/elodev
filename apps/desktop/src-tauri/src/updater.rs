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

const RELEASE_PAGE: &str = "https://github.com/16JoeTheCoder/elodev/releases/latest";
const LATEST_JSON: &str = "https://github.com/16JoeTheCoder/elodev/releases/latest/download/latest.json";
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

async fn check(app: &AppHandle, http: &reqwest::Client) -> Result<Option<AppUpdateInfo>, String> {
    if is_deb_install() {
        let latest: LatestRelease = http
            .get(LATEST_JSON)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let current = app.package_info().version.to_string();
        return Ok(is_newer(&latest.version, &current).then(|| AppUpdateInfo {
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
        match check(&app, &http).await {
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
