//! Problem packs: the bundled zip, verified OTA zips, and hot-swapping between them.
//!
//! The active pack lives in `RwLock<Arc<PackStore>>`: readers clone the Arc and keep a
//! consistent snapshot while a sync swaps the pointer underneath them. The server's
//! `activeVersion` is authoritative in both directions, so rollbacks are honored.

use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::contracts::{
    PackManifest, PackSource, PackSyncStatus, ProblemRecord, RemotePackIndex, SkillTreeFile,
    BUNDLED_PACK_RESOURCE, EVENT_PACKS_UPDATED, PACK_MANIFEST_URL, PACK_ZIP_MANIFEST_PATH,
    PACK_ZIP_SKILL_TREE_PATH, SKILL_TREE_JSON,
};
use crate::db::{Db, KEY_ACTIVE_PACK_VERSION};
use crate::sync_client::{describe_http_error, http_client_with, resolve_url};

const MAX_ZIP_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
/// Across every entry read from one pack, so many small bombs cannot add up.
const MAX_TOTAL_INFLATED_BYTES: u64 = 64 * 1024 * 1024;

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[derive(Debug)]
pub struct PackStore {
    pub manifest: PackManifest,
    pub problems: Vec<ProblemRecord>,
    pub skill_tree: SkillTreeFile,
    pub source: PackSource,
    by_id: HashMap<String, usize>,
}

type Archive<'a> = zip::ZipArchive<Cursor<&'a [u8]>>;

fn read_entry(zip: &mut Archive<'_>, path: &str, budget: &mut u64) -> Result<Option<Vec<u8>>, String> {
    let file = match zip.by_name(path) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("pack entry {path}: {e}")),
    };
    let mut out = Vec::new();
    // The declared size is untrusted; bound what is actually inflated.
    let limit = MAX_ENTRY_BYTES.min(*budget);
    file.take(limit + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("pack entry {path}: {e}"))?;
    if out.len() as u64 > limit {
        return Err(if limit < MAX_ENTRY_BYTES {
            "pack is too large when unpacked".into()
        } else {
            format!("pack entry {path} is too large")
        });
    }
    *budget -= out.len() as u64;
    Ok(Some(out))
}

impl PackStore {
    /// Parses and fully validates a pack zip. Nothing is extracted to disk.
    pub fn from_zip(bytes: &[u8], source: PackSource) -> Result<Self, String> {
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("not a valid pack zip: {e}"))?;
        let mut budget = MAX_TOTAL_INFLATED_BYTES;
        let raw = read_entry(&mut zip, PACK_ZIP_MANIFEST_PATH, &mut budget)?.ok_or("pack has no manifest.json")?;
        let manifest: PackManifest = serde_json::from_slice(&raw).map_err(|e| format!("manifest.json: {e}"))?;
        if manifest.problems.is_empty() {
            return Err("pack contains no problems".into());
        }
        if manifest.total_problems != manifest.problems.len() as i64 {
            return Err(format!(
                "manifest lists {} problems but declares {}",
                manifest.problems.len(),
                manifest.total_problems
            ));
        }

        let mut contents: HashMap<&str, Vec<u8>> = HashMap::with_capacity(manifest.files.len());
        for (path, expected) in &manifest.files {
            if !safe_rel_path(path) {
                return Err(format!("manifest lists an unsafe path: {path:?}"));
            }
            let bytes = read_entry(&mut zip, path, &mut budget)?.ok_or_else(|| format!("pack is missing {path}"))?;
            if !sha256_hex(&bytes).eq_ignore_ascii_case(expected) {
                return Err(format!("sha256 mismatch for {path}"));
            }
            contents.insert(path, bytes);
        }

        let mut problems = Vec::with_capacity(manifest.problems.len());
        let mut by_id = HashMap::with_capacity(manifest.problems.len());
        for entry in &manifest.problems {
            let pinned = manifest
                .files
                .get(&entry.path)
                .ok_or_else(|| format!("{} is not listed in manifest.files", entry.path))?;
            if !pinned.eq_ignore_ascii_case(&entry.sha256) {
                return Err(format!("{}: entry sha256 disagrees with manifest.files", entry.id));
            }
            let p: ProblemRecord =
                serde_json::from_slice(&contents[entry.path.as_str()]).map_err(|e| format!("{}: {e}", entry.path))?;
            if p.id != entry.id {
                return Err(format!("{} contains problem {} instead of {}", entry.path, p.id, entry.id));
            }
            if by_id.insert(p.id.clone(), problems.len()).is_some() {
                return Err(format!("duplicate problem id {}", p.id));
            }
            problems.push(p);
        }

        let skill_tree: SkillTreeFile = match read_entry(&mut zip, PACK_ZIP_SKILL_TREE_PATH, &mut budget)? {
            Some(raw) => serde_json::from_slice(&raw),
            None => serde_json::from_str(SKILL_TREE_JSON),
        }
        .map_err(|e| format!("skill_tree.json: {e}"))?;

        Ok(Self { manifest, problems, skill_tree, source, by_id })
    }

    pub fn problem(&self, id: &str) -> Option<&ProblemRecord> {
        self.by_id.get(id).map(|i| &self.problems[*i])
    }

    pub fn version(&self) -> &str {
        &self.manifest.version
    }

    fn status(&self, updated: bool, error: Option<String>) -> PackSyncStatus {
        PackSyncStatus {
            active_version: self.manifest.version.clone(),
            source: self.source.clone(),
            problem_count: self.problems.len() as i64,
            updated,
            error,
        }
    }
}

/// Versions become file names, so only a conservative charset is accepted.
fn safe_version(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && !v.starts_with('.')
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

/// Plain forward-slash relative paths only: no root, drive, `.`/`..` segment or control character.
fn safe_rel_path(p: &str) -> bool {
    p.len() <= 256
        && !p.chars().any(|c| c.is_control() || matches!(c, '\\' | ':'))
        && p.split('/').all(|s| !matches!(s, "" | "." | ".."))
}

fn sha_key(version: &str) -> String {
    format!("pack_sha256:{version}")
}

pub struct PackManager {
    store: RwLock<Arc<PackStore>>,
    bundled: Arc<PackStore>,
    packs_dir: PathBuf,
    sync_lock: tokio::sync::Mutex<()>,
}

impl PackManager {
    /// Loads the persisted OTA pack if it still verifies, else the bundled one.
    pub fn load(bundled_zip: &Path, packs_dir: PathBuf, db: &Db) -> Result<Self, String> {
        let bytes = std::fs::read(bundled_zip)
            .map_err(|e| format!("cannot read bundled pack {}: {e}", bundled_zip.display()))?;
        let bundled = Arc::new(PackStore::from_zip(&bytes, PackSource::Bundled)?);
        let manager = Self {
            store: RwLock::new(bundled.clone()),
            bundled,
            packs_dir,
            sync_lock: tokio::sync::Mutex::new(()),
        };
        if let Some(wanted) = db.get_setting(KEY_ACTIVE_PACK_VERSION)? {
            if wanted != manager.bundled.version() {
                let sha = db.get_setting(&sha_key(&wanted))?;
                match sha.and_then(|sha| manager.read_cached(&wanted, &sha)) {
                    Some(store) => manager.swap(store),
                    None => log::warn!("pack {wanted} is unavailable or failed verification; using the bundled pack"),
                }
            }
        }
        db.set_setting(KEY_ACTIVE_PACK_VERSION, manager.current().version())?;
        Ok(manager)
    }

    pub fn current(&self) -> Arc<PackStore> {
        self.store.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn swap(&self, next: Arc<PackStore>) {
        *self.store.write().unwrap_or_else(|p| p.into_inner()) = next;
    }

    fn zip_path(&self, version: &str) -> PathBuf {
        self.packs_dir.join(format!("{version}.zip"))
    }

    fn read_cached(&self, version: &str, sha256: &str) -> Option<Arc<PackStore>> {
        if !safe_version(version) {
            return None;
        }
        let bytes = std::fs::read(self.zip_path(version)).ok()?;
        if !sha256_hex(&bytes).eq_ignore_ascii_case(sha256) {
            return None;
        }
        let store = PackStore::from_zip(&bytes, PackSource::Ota).ok()?;
        (store.version() == version).then(|| Arc::new(store))
    }

    /// Follows the server's active version. Offline or invalid responses keep the current
    /// pack and are reported through `error`; this never fails.
    pub async fn sync(&self, db: &Db, http: &reqwest::Client, origin: &str) -> PackSyncStatus {
        let _guard = self.sync_lock.lock().await;
        match self.sync_inner(db, http, origin).await {
            Ok(updated) => self.current().status(updated, None),
            Err(e) => self.current().status(false, Some(e)),
        }
    }

    async fn sync_inner(&self, db: &Db, http: &reqwest::Client, origin: &str) -> Result<bool, String> {
        let index: RemotePackIndex = http
            .get(resolve_url(origin, PACK_MANIFEST_URL))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(describe_http_error)?
            .json()
            .await
            .map_err(describe_http_error)?;

        let current = self.current();
        if index.pack_id != self.bundled.manifest.pack_id {
            return Err(format!("server offered an unrelated pack ({})", index.pack_id));
        }
        if index.active_version == current.version() {
            return Ok(false);
        }
        if !safe_version(&index.active_version) {
            return Err("server sent an invalid pack version".into());
        }

        let next = if index.active_version == self.bundled.version() {
            self.bundled.clone()
        } else if let Some(cached) = self.read_cached(&index.active_version, &index.sha256) {
            cached
        } else {
            let bytes = self.download(&index, origin).await?;
            let (path, announced) = (self.zip_path(&index.active_version), index.active_version.clone());
            // Unpacking, hashing and fsync would stall the async runtime.
            tauri::async_runtime::spawn_blocking(move || {
                let store = PackStore::from_zip(&bytes, PackSource::Ota)?;
                if store.version() != announced {
                    return Err(format!(
                        "downloaded pack is version {} but {announced} was announced",
                        store.version()
                    ));
                }
                write_atomic(&path, &bytes).map_err(|e| format!("cannot save pack {announced}: {e}"))?;
                Ok(Arc::new(store))
            })
            .await
            .map_err(|e| format!("cannot install the pack: {e}"))??
        };
        let version = &index.active_version;
        db.set_pack_pointer(version, &sha_key(version), &index.sha256.to_ascii_lowercase())?;
        self.swap(next);
        Ok(true)
    }

    async fn download(&self, index: &RemotePackIndex, origin: &str) -> Result<Vec<u8>, String> {
        let url = resolve_url(origin, &index.url);
        if !url.starts_with(&format!("{origin}/")) {
            return Err("refusing to download a pack from a different origin".into());
        }
        // The origin check above only holds if the server cannot send us somewhere else.
        let mut res = http_client_with(reqwest::redirect::Policy::none())?
            .get(url)
            .timeout(std::time::Duration::from_secs(180))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(describe_http_error)?;
        if !res.status().is_success() {
            return Err(format!("the pack download answered HTTP {}", res.status().as_u16()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(describe_http_error)? {
            if (bytes.len() + chunk.len()) as u64 > MAX_ZIP_BYTES {
                return Err("pack download exceeds the size limit".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if !sha256_hex(&bytes).eq_ignore_ascii_case(&index.sha256) {
            return Err(format!("pack {} failed SHA-256 verification", index.active_version));
        }
        Ok(bytes)
    }
}

/// Temp file + fsync + rename, so a crash can never leave a half-written pack behind.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().ok_or_else(|| std::io::Error::other("the pack path has no directory"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let written = std::fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()))
        .and_then(|_| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Resource path in an installed app, with a fallback to the source tree for dev runs.
pub fn resource_path(app: &AppHandle, relative: &str) -> Result<PathBuf, String> {
    let bundled = app
        .path()
        .resolve(relative, tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("cannot resolve {relative}: {e}"))?;
    if bundled.exists() {
        return Ok(strip_verbatim(bundled));
    }
    let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join(relative);
    if cfg!(debug_assertions) && dev.exists() {
        return Ok(dev);
    }
    Err(format!("missing resource {}", bundled.display()))
}

/// `\\?\C:\...` confuses Python's import machinery; plain drive paths are equivalent here.
fn strip_verbatim(p: PathBuf) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => p,
    }
}

pub fn bundled_zip_path(app: &AppHandle) -> Result<PathBuf, String> {
    resource_path(app, BUNDLED_PACK_RESOURCE)
}

pub fn emit_if_updated(app: &AppHandle, status: &PackSyncStatus) {
    if status.updated {
        if let Err(e) = app.emit(EVENT_PACKS_UPDATED, status) {
            log::warn!("could not emit {EVENT_PACKS_UPDATED}: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_client::tests::{http_client_for_tests, json_response, serve, Reply};

    fn bundled_path() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join(BUNDLED_PACK_RESOURCE)
    }

    /// Rebuilds the bundled pack under another version, optionally corrupting one problem.
    fn repack(version: &str, corrupt: bool) -> Vec<u8> {
        let bytes = std::fs::read(bundled_path()).unwrap();
        let mut src = zip::ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let mut out = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        for i in 0..src.len() {
            let mut f = src.by_index(i).unwrap();
            let name = f.name().unwrap().into_owned();
            let mut data = Vec::new();
            f.read_to_end(&mut data).unwrap();
            if name == PACK_ZIP_MANIFEST_PATH {
                let mut v: serde_json::Value = serde_json::from_slice(&data).unwrap();
                v["version"] = version.into();
                data = serde_json::to_vec(&v).unwrap();
            } else if corrupt && name.ends_with("elo_001.json") {
                data.push(b' ');
            }
            out.start_file(name, opts).unwrap();
            out.write_all(&data).unwrap();
        }
        out.finish().unwrap().into_inner()
    }

    fn index(version: &str, sha: &str) -> String {
        serde_json::json!({
            "packId": "elodev-core", "activeVersion": version, "sha256": sha,
            "url": format!("https://elodev.josefyang.com/api/packs/download/{version}"),
            "sizeBytes": 1, "problemCount": 200, "publishedAt": "2026-01-01T00:00:00Z", "releaseNotes": ""
        })
        .to_string()
    }

    #[test]
    fn bundled_pack_validates() {
        let store = PackStore::from_zip(&std::fs::read(bundled_path()).unwrap(), PackSource::Bundled).unwrap();
        assert_eq!(store.problems.len(), 200);
        assert_eq!(store.skill_tree.nodes.len(), 59);
        assert_eq!(store.problem("elo_001").unwrap().id, "elo_001");
        assert!(store.problem("nope").is_none());
    }

    /// OTA packs list only problem files (no schema/*.json) and may hold any number of them.
    #[test]
    fn pack_without_schema_files_and_other_count_is_accepted() {
        let bytes = std::fs::read(bundled_path()).unwrap();
        let mut src = zip::ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let raw = read_entry(&mut src, PACK_ZIP_MANIFEST_PATH, &mut u64::MAX.clone()).unwrap().unwrap();
        let mut m: PackManifest = serde_json::from_slice(&raw).unwrap();
        m.problems.truncate(7);
        m.total_problems = 7;
        m.files.retain(|path, _| m.problems.iter().any(|p| &p.path == path));
        let mut out = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        out.start_file(PACK_ZIP_MANIFEST_PATH, opts).unwrap();
        out.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
        for path in m.files.keys() {
            out.start_file(path.as_str(), opts).unwrap();
            out.write_all(&read_entry(&mut src, path, &mut u64::MAX.clone()).unwrap().unwrap()).unwrap();
        }
        let store = PackStore::from_zip(&out.finish().unwrap().into_inner(), PackSource::Ota).unwrap();
        assert_eq!(store.problems.len(), 7);
        assert_eq!(store.skill_tree.nodes.len(), 59); // embedded tree when the zip has none
    }

    #[test]
    fn tampered_pack_is_rejected() {
        let err = PackStore::from_zip(&repack("1.1.0", true), PackSource::Ota).unwrap_err();
        assert!(err.contains("sha256 mismatch"), "{err}");
        assert!(PackStore::from_zip(b"not a zip", PackSource::Ota).is_err());
    }

    #[test]
    fn unsafe_paths_and_oversized_packs_are_rejected() {
        assert!(safe_rel_path("packs/b1/elo_001.json"));
        for bad in ["", "/etc/x", "../x", "a/../b", "a//b", "./a", r"a\b", "C:/x", "a\0b"] {
            assert!(!safe_rel_path(bad), "{bad:?}");
        }
        let bytes = std::fs::read(bundled_path()).unwrap();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes.as_slice())).unwrap();
        let mut budget = 10;
        assert!(read_entry(&mut zip, PACK_ZIP_MANIFEST_PATH, &mut budget).unwrap_err().contains("unpacked"));
    }

    #[tokio::test]
    async fn redirected_downloads_are_refused() {
        let dir = std::env::temp_dir().join(format!("elodev-packs-{}", uuid::Uuid::new_v4()));
        let db = Db::open_in_memory();
        let m = PackManager::load(&bundled_path(), dir, &db).unwrap();
        let idx = index("9.9.0", &"0".repeat(64));
        let origin = serve(move |req| match req.path.as_str() {
            "/api/packs/manifest.json" => json_response(200, &idx),
            _ => json_response(302, ""),
        })
        .await;
        let s = m.sync(&db, &http_client_for_tests(), &origin).await;
        assert!(s.error.unwrap().contains("HTTP 302"));
    }

    #[test]
    fn version_names_are_path_safe() {
        assert!(safe_version("1.2.0-rc.1"));
        for bad in ["", "../x", "a/b", r"a\b", ".hidden", "1 0"] {
            assert!(!safe_version(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn ota_update_mismatch_rollback_and_offline() {
        let dir = std::env::temp_dir().join(format!("elodev-packs-{}", uuid::Uuid::new_v4()));
        let db = Db::open_in_memory();
        let m = PackManager::load(&bundled_path(), dir.clone(), &db).unwrap();
        let bundled_version = m.current().version().to_string();
        let http = http_client_for_tests();
        let zip = repack("9.9.0", false);
        let sha = sha256_hex(&zip);

        // Wrong whole-zip hash: rejected, current pack kept.
        let (z, idx) = (zip.clone(), index("9.9.0", &"0".repeat(64)));
        let origin = serve(move |req| match req.path.as_str() {
            "/api/packs/manifest.json" => json_response(200, &idx),
            _ => Reply { status: 200, body: z.clone() },
        })
        .await;
        let s = m.sync(&db, &http, &origin).await;
        assert!(!s.updated && s.error.unwrap().contains("SHA-256"));
        assert_eq!(m.current().version(), bundled_version);

        // Correct hash: hot swap + persisted.
        let (z, idx) = (zip.clone(), index("9.9.0", &sha));
        let origin = serve(move |req| match req.path.as_str() {
            "/api/packs/manifest.json" => json_response(200, &idx),
            "/api/packs/download/9.9.0" => Reply { status: 200, body: z.clone() },
            _ => json_response(404, "{}"),
        })
        .await;
        let s = m.sync(&db, &http, &origin).await;
        assert_eq!((s.updated, s.error, s.source), (true, None, PackSource::Ota));
        assert!(!m.sync(&db, &http, &origin).await.updated);
        // Survives a restart.
        let again = PackManager::load(&bundled_path(), dir.clone(), &db).unwrap();
        assert_eq!(again.current().version(), "9.9.0");

        // Rollback to the older bundled version.
        let idx = index(&bundled_version, &"0".repeat(64));
        let rolled = serve(move |_| json_response(200, &idx)).await;
        let s = m.sync(&db, &http, &rolled).await;
        assert_eq!((s.updated, s.source), (true, PackSource::Bundled));
        assert_eq!(s.active_version, bundled_version);

        // Offline: a status with an error, never a failure.
        let s = m.sync(&db, &http, "http://127.0.0.1:1").await;
        assert!(!s.updated && s.error.is_some());

        // A cached OTA file that was modified on disk is ignored at startup.
        db.set_setting(KEY_ACTIVE_PACK_VERSION, "9.9.0").unwrap();
        std::fs::write(dir.join("9.9.0.zip"), repack("9.9.0", true)).unwrap();
        let m = PackManager::load(&bundled_path(), dir.clone(), &db).unwrap();
        assert_eq!(m.current().version(), bundled_version);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
