//! FROZEN CONTRACTS — 1:1 mirror of packages/contracts/src/types.ts.
//! Wire format is camelCase. Every snake_case on-disk pack field has an explicit
//! `#[serde(alias = "...")]` so repo-root / OTA pack files deserialize without panics.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// ───────────────────────────── Enums ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EloTitle {
    Novice,
    Apprentice,
    Practitioner,
    Specialist,
    CM,
    Master,
    IM,
    GM,
}

pub const ELO_TITLE_THRESHOLDS: [(EloTitle, i64); 8] = [
    (EloTitle::Novice, 400),
    (EloTitle::Apprentice, 800),
    (EloTitle::Practitioner, 1200),
    (EloTitle::Specialist, 1600),
    (EloTitle::CM, 1900),
    (EloTitle::Master, 2100),
    (EloTitle::IM, 2300),
    (EloTitle::GM, 2500),
];

pub const ELO_FLOOR: i64 = 400;
pub const PLACEMENT_MIN: i64 = 400;
pub const PLACEMENT_MAX: i64 = 1900;
pub const PROVISIONAL_SOLVES: i64 = 2;
pub const PROVISIONAL_BAND_SLACK: i64 = 200;
/// Hidden practice-difficulty recalibration bounds (mirrors RECALIBRATE_MIN/MAX in types.ts).
pub const RECALIBRATE_MIN: i64 = 100;
pub const RECALIBRATE_MAX: i64 = 3500;
pub const TOP_WEIGHTS: [f64; 5] = [0.35, 0.25, 0.18, 0.12, 0.10];
pub const EASY_BONUS: i64 = 50;
pub const SKIP_BONUS: i64 = 50;
pub const MASTERY_TARGET_MAX: i64 = 3;
pub const RUN_TIMEOUT_MS: u64 = 2500;
pub const CLAIM_MAX_ITEMS: usize = 200;
pub const PUBLIC_ORIGIN: &str = "https://elodev.josefyang.com";
pub const PACK_MANIFEST_URL: &str = "https://elodev.josefyang.com/api/packs/manifest.json";
pub const SYNC_CLAIM_URL: &str = "https://elodev.josefyang.com/api/sync/claim";
pub const AUTH_EXCHANGE_URL: &str = "https://elodev.josefyang.com/api/auth/exchange";
pub const CLAIM_PAGE_URL: &str = "https://elodev.josefyang.com/claim";
pub const BUNDLED_PACK_RESOURCE: &str = "resources/elodev-core.zip";
pub const PACK_ZIP_MANIFEST_PATH: &str = "manifest.json";
pub const PACK_ZIP_SKILL_TREE_PATH: &str = "skill_tree.json";

pub const EVENT_PACKS_UPDATED: &str = "packs://updated";
pub const EVENT_APP_UPDATE: &str = "app://update-available";
pub const EVENT_CLAIM_PROGRESS: &str = "claim://progress";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProblemMode {
    Build,
    Debug,
    Extend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillState {
    Locked,
    Unlocked,
    Practiced,
    Mastered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Grade {
    Easy,
    Hard,
    Fail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BadgeTier {
    Bronze,
    Silver,
    Gold,
    Cobalt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BadgeKind {
    Solves,
    Mode,
    Mastered,
    Elo,
    Streak,
}

// ───────────────────────────── Rating ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserRatingState {
    pub elo: i64,
    pub display_elo: String,
    pub title: EloTitle,
    pub provisional: bool,
    pub provisional_solves_left: i64,
    pub placement_elo: Option<i64>,
    pub peak_elo: i64,
    pub total_solves: i64,
}

// ───────────────────────────── Problems & packs ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemRecord {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub elo: i64,
    pub mode: ProblemMode,
    #[serde(alias = "estimated_minutes")]
    pub estimated_minutes: i64,
    pub skills: Vec<String>,
    #[serde(alias = "prompt_md")]
    pub prompt_md: String,
    #[serde(alias = "starter_code")]
    pub starter_code: String,
    #[serde(alias = "tests_py")]
    pub tests_py: String,
    pub hints: Vec<String>,
    /// Loaded from packs; NEVER serialized to the webview.
    #[serde(alias = "reference_solution", default, skip_serializing)]
    pub reference_solution: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackProblemEntry {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub elo: i64,
    pub mode: ProblemMode,
    #[serde(alias = "estimated_minutes")]
    pub estimated_minutes: i64,
    pub skills: Vec<String>,
    pub path: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackManifest {
    #[serde(alias = "pack_id")]
    pub pack_id: String,
    pub version: String,
    #[serde(alias = "total_problems")]
    pub total_problems: i64,
    #[serde(alias = "counts_by_elo_band", default)]
    pub counts_by_elo_band: BTreeMap<String, i64>,
    #[serde(alias = "counts_by_mode", default)]
    pub counts_by_mode: BTreeMap<String, i64>,
    #[serde(alias = "skill_index", default)]
    pub skill_index: BTreeMap<String, Vec<String>>,
    pub problems: Vec<PackProblemEntry>,
    /// path → hex sha256
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePackIndex {
    #[serde(alias = "pack_id")]
    pub pack_id: String,
    #[serde(alias = "active_version")]
    pub active_version: String,
    pub sha256: String,
    pub url: String,
    #[serde(alias = "size_bytes")]
    pub size_bytes: i64,
    #[serde(alias = "problem_count")]
    pub problem_count: i64,
    #[serde(alias = "published_at")]
    pub published_at: String,
    #[serde(alias = "release_notes")]
    pub release_notes: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackSource {
    Bundled,
    Ota,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackSyncStatus {
    pub active_version: String,
    pub source: PackSource,
    pub problem_count: i64,
    pub updated: bool,
    pub error: Option<String>,
}

// ───────────────────────────── Skill tree ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTreeNodeDef {
    pub id: String,
    pub label: String,
    pub prereqs: Vec<String>,
    pub tier: i64,
    #[serde(alias = "min_elo")]
    pub min_elo: i64,
    #[serde(alias = "problem_count")]
    pub problem_count: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTreeFile {
    pub version: String,
    #[serde(default)]
    pub excluded: Vec<String>,
    pub nodes: Vec<SkillTreeNodeDef>,
}

/// Embedded frozen DAG (also shipped inside pack zips as skill_tree.json).
pub const SKILL_TREE_JSON: &str = include_str!("../../../../packages/contracts/src/skill_tree.json");
pub const BADGES_JSON: &str = include_str!("../../../../packages/contracts/src/badges.json");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillNodeData {
    pub id: String,
    pub label: String,
    pub prereqs: Vec<String>,
    pub tier: i64,
    pub min_elo: i64,
    pub state: SkillState,
    pub xp: f64,
    pub solved_count: i64,
    pub problem_count: i64,
}

// ───────────────────────────── Runs ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseResult {
    pub name: String,
    pub passed: bool,
    pub message: Option<String>,
    pub expected: Option<String>,
    pub actual: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AstHintKind {
    MissingReturn,
    AssignVsCompare,
    MutateWhileIterating,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AstHint {
    pub kind: AstHintKind,
    pub line: i64,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub problem_id: String,
    pub passed: bool,
    pub passed_count: i64,
    pub total_count: i64,
    pub tests: Vec<TestCaseResult>,
    pub stdout: String,
    pub stderr: String,
    pub hints: Vec<AstHint>,
    pub duration_ms: i64,
    pub timed_out: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    pub label: String,
    pub kind: String,
    pub detail: Option<String>,
}

// ───────────────────────────── Badges & profile ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BadgeDef {
    pub id: String,
    pub label: String,
    pub description: String,
    pub tier: BadgeTier,
    pub kind: BadgeKind,
    pub threshold: i64,
    /// "skill_count": the threshold is the number of skills in the active tree.
    #[serde(default)]
    pub dynamic_threshold: Option<String>,
    #[serde(default)]
    pub mode: Option<ProblemMode>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BadgesFile {
    pub version: String,
    pub badges: Vec<BadgeDef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BadgeData {
    pub id: String,
    pub label: String,
    pub description: String,
    pub tier: BadgeTier,
    pub earned: bool,
    pub earned_at: Option<String>,
    pub progress: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SolvesByMode {
    pub build: i64,
    pub debug: i64,
    pub extend: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfile {
    pub rating: UserRatingState,
    pub total_solves: i64,
    pub unsynced_solves: i64,
    pub mastered_skills: i64,
    pub practiced_skills: i64,
    pub solves_by_mode: SolvesByMode,
    pub streak_days: i64,
    pub badges: Vec<BadgeData>,
    pub claimed_handle: Option<String>,
    pub active_pack_version: String,
}

// ───────────────────────────── Claim / auth ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimSolveItem {
    pub local_id: String,
    pub problem_id: String,
    pub pack_version: String,
    pub code: String,
    /// Easy | Hard only.
    pub grade: Grade,
    pub skip_attempt: bool,
    /// Skill this problem was served for (grind/skip).
    pub skill_id: Option<String>,
    pub elapsed_ms: i64,
    pub solved_at: String,
    /// Solved with the reference in view: synced, but worth no Elo or provisional credit.
    #[serde(default)]
    pub assisted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimSyncRequest {
    pub device_id: String,
    pub placement_elo: Option<i64>,
    pub items: Vec<ClaimSolveItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRejection {
    pub local_id: String,
    pub reason: String,
}

/// Desktop only needs accepted/rejected; `profile` is kept opaque.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimSyncResponse {
    pub accepted: Vec<String>,
    pub rejected: Vec<ClaimRejection>,
    pub profile: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthExchangeRequest {
    pub code: String,
    pub code_verifier: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthUser {
    pub handle: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthExchangeResponse {
    pub session_token: String,
    pub expires_at: String,
    pub user: AuthUser,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimResult {
    pub handle: String,
    pub synced_count: i64,
    pub rejected_count: i64,
    pub profile_url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaimStage {
    WaitingBrowser,
    Exchanging,
    Syncing,
    Done,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimProgressEvent {
    pub stage: ClaimStage,
    pub message: Option<String>,
}

// ───────────────────────────── Next problem / updates ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NextProblemReason {
    FsrsDue,
    Adaptive,
    SkillGrind,
    SkillSkip,
    Placement,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NextProblem {
    pub problem: ProblemRecord,
    pub reason: NextProblemReason,
    pub skill_id: Option<String>,
    pub skip_attempt: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AppUpdateKind {
    Auto,
    ManualDeb,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub version: String,
    pub notes: Option<String>,
    pub kind: AppUpdateKind,
    pub url: String,
}

// ───────────────────────────── Preferences ─────────────────────────────

pub const DRAFT_MAX_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    #[default]
    Dark,
    Light,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayoutPreset {
    #[default]
    SideBySide,
    Zen,
}

/// The container-level default fills any field missing from an older stored row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UserPreferences {
    pub theme: ThemeMode,
    pub layout_preset: LayoutPreset,
    pub split_percent: f64,
    pub fim_ghost_text: bool,
    pub launch_to_editor: bool,
    pub font_size: f64,
    pub tab_width: i64,
    pub word_wrap: bool,
    pub line_numbers: bool,
    pub autocomplete_enabled: bool,
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            theme: ThemeMode::Dark,
            layout_preset: LayoutPreset::SideBySide,
            split_percent: 40.0,
            fim_ghost_text: false,
            launch_to_editor: true,
            font_size: 14.0,
            tab_width: 4,
            word_wrap: false,
            line_numbers: true,
            autocomplete_enabled: true,
        }
    }
}

impl UserPreferences {
    pub fn clamped(mut self) -> Self {
        let bound = |v: f64, lo: f64, hi: f64, fallback: f64| if v.is_finite() { v.clamp(lo, hi) } else { fallback };
        self.split_percent = bound(self.split_percent, 25.0, 75.0, 40.0);
        self.font_size = bound(self.font_size, 10.0, 32.0, 14.0);
        self.tab_width = if self.tab_width == 2 { 2 } else { 4 };
        self
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceSolutionResult {
    pub problem_id: String,
    pub reference_solution: String,
}

// ───────────────────────────── Sandbox ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVerifyItem {
    pub id: String,
    pub code: String,
    pub tests_py: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVerifyRequest {
    pub items: Vec<BatchVerifyItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVerifyResult {
    pub id: String,
    pub passed: bool,
    pub passed_count: i64,
    pub total_count: i64,
    pub duration_ms: i64,
    pub timed_out: bool,
    pub error: Option<String>,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchVerifyResponse {
    pub results: Vec<BatchVerifyResult>,
}

/// Uniform error string returned by every #[tauri::command] (Result<T, String>).
pub type CmdResult<T> = Result<T, String>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_tree_and_badges_parse() {
        let tree: SkillTreeFile = serde_json::from_str(SKILL_TREE_JSON).unwrap();
        assert_eq!(tree.nodes.len(), 59);
        let badges: BadgesFile = serde_json::from_str(BADGES_JSON).unwrap();
        assert!(!badges.badges.is_empty());
    }

    #[test]
    fn preferences_fill_missing_fields_and_clamp() {
        let p: UserPreferences =
            serde_json::from_str(r#"{"theme":"light","splitPercent":99,"fontSize":2,"tabWidth":7,"future":1}"#).unwrap();
        let p = p.clamped();
        assert_eq!(p.theme, ThemeMode::Light);
        assert_eq!((p.split_percent, p.font_size, p.tab_width), (75.0, 10.0, 4));
        assert!(p.launch_to_editor && p.autocomplete_enabled && !p.word_wrap);
        assert!(!p.fim_ghost_text);
        let wire = serde_json::to_value(UserPreferences::default()).unwrap();
        assert_eq!(wire["layoutPreset"], "side-by-side");
    }

    #[test]
    fn fim_ghost_text_defaults_off_and_stored_true_is_preserved() {
        assert!(!UserPreferences::default().fim_ghost_text);
        let wire = serde_json::to_value(UserPreferences::default()).unwrap();
        assert_eq!(wire["fimGhostText"], false);
        // An older row with an explicit `true` keeps the user's choice.
        let stored: UserPreferences = serde_json::from_str(r#"{"fimGhostText":true}"#).unwrap();
        assert!(stored.fim_ghost_text);
        let missing: UserPreferences = serde_json::from_str(r#"{"theme":"light"}"#).unwrap();
        assert!(!missing.fim_ghost_text);
    }

    #[test]
    fn repo_root_pack_deserializes() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let manifest: PackManifest =
            serde_json::from_slice(&std::fs::read(root.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest.total_problems, 200);
        assert_eq!(manifest.problems.len(), 200);
        for entry in &manifest.problems {
            let bytes = std::fs::read(root.join(&entry.path)).unwrap();
            let p: ProblemRecord = serde_json::from_slice(&bytes)
                .unwrap_or_else(|e| panic!("{}: {e}", entry.path));
            assert_eq!(p.id, entry.id);
            assert!(p.reference_solution.is_some());
            let wire = serde_json::to_value(&p).unwrap();
            assert!(wire.get("referenceSolution").is_none());
            assert!(wire.get("promptMd").is_some());
        }
    }
}
