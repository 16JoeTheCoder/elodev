//! App state, startup wiring and the frozen IPC surface (IpcCommands in types.ts).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::Utc;
use tauri::{window::Color, AppHandle, Manager, Runtime, State, Theme};

use crate::contracts::{
    AppUpdateInfo, BadgeDef, BadgesFile, ClaimResult, CmdResult, CompletionItem, Grade, LocalProfile, NextProblem,
    NextProblemReason, PackSyncStatus, ReferenceSolutionResult, RunResult, SkillNodeData, SkillState, ThemeMode,
    UserPreferences, UserRatingState, BADGES_JSON, PLACEMENT_MAX, PLACEMENT_MIN, RECALIBRATE_MAX, RECALIBRATE_MIN,
};
use crate::db::{iso, AttemptWrite, Db, KEY_CLAIMED_HANDLE, KEY_PLACEMENT_PENDING};
use crate::elo_engine::{self, BadgeStats, FsrsRating, SelectionInput};
use crate::pack_loader::{self, sha256_hex, PackManager, PackStore};
use crate::python_worker::{interpreter_in, PythonRuntime};
use crate::sync_client::{self, SyncClient, TokenStore};
use crate::updater;

const PYTHON_RESOURCE: &str = "resources/python";
const MAX_CODE_BYTES: usize = 256 * 1024;
const MAX_ELAPSED_MS: f64 = 86_400_000.0;
/// Unrated passing runs remembered per session; the oldest are forgotten first.
const MAX_PASSING: usize = 256;

/// packVersion, problemId and sha256(code) of a run that passed every test.
type Proof = (String, String, String);

/// What the session knows about problems it served and runs it verified.
#[derive(Default)]
struct SessionLog {
    /// Passing runs that have not been rated yet, oldest first.
    passing: VecDeque<Proof>,
    /// problemId → skill of the grind/skip it was served for, plus whether it was a skip.
    issued: HashMap<String, (Option<String>, bool)>,
    last_problem: Option<String>,
    /// Due reviews served back to back.
    recent_due_streak: u32,
}

impl SessionLog {
    fn remember(&mut self, proof: Proof) {
        if self.passing.contains(&proof) {
            return;
        }
        if self.passing.len() >= MAX_PASSING {
            self.passing.pop_front();
        }
        self.passing.push_back(proof);
    }

    fn consume(&mut self, proof: &Proof) -> bool {
        let found = self.passing.iter().position(|p| p == proof);
        found.is_some_and(|i| self.passing.remove(i).is_some())
    }
}

pub struct AppState {
    db: Db,
    packs: PackManager,
    sync: SyncClient,
    badges: Vec<BadgeDef>,
    session: Mutex<SessionLog>,
}

/// Managed separately so the rating logic can be tested without an interpreter.
pub struct Python(Arc<PythonRuntime>);

impl AppState {
    fn new(db: Db, packs: PackManager, sync: SyncClient) -> Result<Self, String> {
        let badges = serde_json::from_str::<BadgesFile>(BADGES_JSON).map_err(|e| format!("badges.json: {e}"))?.badges;
        Ok(Self { db, packs, sync, badges, session: Mutex::default() })
    }

    fn session(&self) -> MutexGuard<'_, SessionLog> {
        self.session.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn rating(&self) -> CmdResult<UserRatingState> {
        Ok(elo_engine::compute_rating(self.db.placement_elo()?, &self.db.rated_solves()?))
    }

    fn skill_nodes(&self, pack: &PackStore) -> CmdResult<Vec<SkillNodeData>> {
        Ok(elo_engine::derive_skill_nodes(
            &pack.skill_tree.nodes,
            &self.db.solved_counts()?,
            &self.db.skipped_skills()?,
        ))
    }

    /// `pack_version` is the pack whose tests ran, which a sync may have replaced meanwhile.
    fn record_run(&self, pack_version: &str, code: &str, result: &RunResult) {
        if result.passed {
            let proof = (pack_version.to_string(), result.problem_id.clone(), sha256_hex(code.as_bytes()));
            self.session().remember(proof);
        }
    }

    fn submit_rating(
        &self,
        problem_id: &str,
        code: String,
        grade: Grade,
        skip_attempt: bool,
        elapsed_ms: i64,
        assisted: bool,
    ) -> CmdResult<UserRatingState> {
        let pack = self.packs.current();
        let problem = pack.problem(problem_id).ok_or_else(|| format!("unknown problem: {problem_id}"))?;
        let passed = grade != Grade::Fail;
        let proof = (pack.version().to_string(), problem_id.to_string(), sha256_hex(code.as_bytes()));
        let skill_id = {
            let mut session = self.session();
            let issued = session.issued.get(problem_id).cloned();
            let skill_id = match issued {
                Some((skill, was_skip)) if was_skip == skip_attempt => skill,
                _ if skip_attempt && passed => {
                    return Err("This problem was not served as a skip attempt. Start the skip again.".into())
                }
                _ => None,
            };
            // Each passing run can be rated once, so a double click cannot record two solves.
            if passed && !session.consume(&proof) {
                return Err("Run this exact code and pass every test before rating it.".into());
            }
            skill_id
        };

        let recorded = self.record(&pack, problem, code, grade, skip_attempt, skill_id, elapsed_ms, assisted);
        if recorded.is_err() && passed {
            self.session().remember(proof); // nothing was saved; allow a retry
        }
        recorded?;
        self.profile()?; // persists newly earned badges with today's date
        self.rating()
    }

    #[allow(clippy::too_many_arguments)]
    fn record(
        &self,
        pack: &PackStore,
        problem: &crate::contracts::ProblemRecord,
        code: String,
        grade: Grade,
        skip_attempt: bool,
        skill_id: Option<String>,
        elapsed_ms: i64,
        assisted: bool,
    ) -> CmdResult<()> {
        let now = Utc::now();
        let provisional = self.rating()?.provisional;
        let hidden = elo_engine::update_hidden_elo(self.db.hidden_elo()?, problem.elo, grade, provisional);
        let card =
            elo_engine::fsrs_review(self.db.fsrs_card(&problem.id)?.as_ref(), &problem.id, FsrsRating::from(grade), now);
        self.db.record_attempt(&AttemptWrite {
            id: uuid::Uuid::new_v4().to_string(),
            problem_id: problem.id.clone(),
            problem_elo: problem.elo,
            mode: problem.mode,
            skills: problem.skills.clone(),
            pack_version: pack.version().to_string(),
            code,
            grade,
            skip_attempt,
            skill_id,
            assisted,
            elapsed_ms: elapsed_ms.max(0),
            at: now,
            hidden_elo: hidden,
            card,
        })
    }

    fn next_problem(&self, skill_id: Option<String>, skip_attempt: bool) -> CmdResult<NextProblem> {
        let pack = self.packs.current();
        let nodes = self.skill_nodes(&pack)?;
        let solved = self.db.solved_ids()?;
        let cards = self.db.fsrs_cards()?;
        let (last, recent_due_streak) = {
            let session = self.session();
            (session.last_problem.clone(), session.recent_due_streak)
        };
        let pick = elo_engine::select_next(&SelectionInput {
            problems: &pack.problems,
            nodes: &nodes,
            solved: &solved,
            hidden_elo: self.db.hidden_elo()?,
            placement_elo: self.db.placement_elo()?,
            cards: &cards,
            now: Utc::now(),
            skill_id: skill_id.as_deref(),
            skip_attempt,
            placement_pending: self.db.get_setting(KEY_PLACEMENT_PENDING)?.is_some(),
            last_problem_id: last.as_deref(),
            recent_due_streak,
        })?;
        self.db.delete_setting(KEY_PLACEMENT_PENDING)?;
        let problem = pack.problems[pick.index].clone();
        let mut session = self.session();
        session.issued.insert(problem.id.clone(), (pick.skill_id.clone(), pick.skip_attempt));
        session.last_problem = Some(problem.id.clone());
        session.recent_due_streak =
            if pick.reason == NextProblemReason::FsrsDue { session.recent_due_streak + 1 } else { 0 };
        Ok(NextProblem { problem, reason: pick.reason, skill_id: pick.skill_id, skip_attempt: pick.skip_attempt })
    }

    /// The reference is only for comparing after a pass; it never helps to get one.
    fn reference_solution(&self, problem_id: &str) -> CmdResult<ReferenceSolutionResult> {
        let pack = self.packs.current();
        let problem = pack.problem(problem_id).ok_or_else(|| format!("unknown problem: {problem_id}"))?;
        let passed_now = self.session().passing.iter().any(|(v, p, _)| v == pack.version() && p == problem_id);
        if !passed_now && !self.db.has_passed_problem(problem_id)? {
            return Err("Pass every test first, then compare with the reference.".into());
        }
        let code = problem.reference_solution.clone().ok_or("This problem has no reference solution.")?;
        Ok(ReferenceSolutionResult { problem_id: problem.id.clone(), reference_solution: code })
    }

    fn save_draft(&self, problem_id: &str, code: &str) -> CmdResult<()> {
        if self.packs.current().problem(problem_id).is_none() {
            return Err(format!("unknown problem: {problem_id}"));
        }
        self.db.save_draft(problem_id, code)
    }

    fn set_placement(&self, elo: i64) -> CmdResult<UserRatingState> {
        if !(PLACEMENT_MIN..=PLACEMENT_MAX).contains(&elo) || elo % 100 != 0 {
            return Err(format!("Placement must be {PLACEMENT_MIN} to {PLACEMENT_MAX} in steps of 100."));
        }
        if !self.db.set_placement_once(elo)? {
            return Err("Your placement is already set.".into());
        }
        self.rating()
    }

    /// Moves only the hidden practice difficulty; visible Elo, placement and floor stay untouched.
    fn recalibrate_difficulty(&self, elo: i64) -> CmdResult<UserRatingState> {
        let hidden = (elo as f64).clamp(RECALIBRATE_MIN as f64, RECALIBRATE_MAX as f64);
        self.db.set_hidden_elo(hidden)?;
        self.rating()
    }

    fn profile(&self) -> CmdResult<LocalProfile> {
        let pack = self.packs.current();
        let rating = self.rating()?;
        let nodes = self.skill_nodes(&pack)?;
        let count = |state| nodes.iter().filter(|n| n.state == state).count() as i64;
        let (mastered, practiced) = (count(SkillState::Mastered), count(SkillState::Practiced));
        let now = iso(Utc::now());
        let solved_at = self.db.solved_at()?;
        let stats = BadgeStats {
            total_solves: rating.total_solves,
            solves_by_mode: self.db.solves_by_mode()?,
            mastered_count: mastered,
            peak_elo: rating.peak_elo,
            streak_days: elo_engine::compute_streak_days(&solved_at, &now),
            peak_streak_days: elo_engine::compute_peak_streak_days(&solved_at),
            provisional: rating.provisional,
            skill_count: pack.skill_tree.nodes.len() as i64,
        };
        let mut badges = elo_engine::evaluate_badges(&self.badges, &stats, &self.db.badge_awards()?);
        for b in badges.iter_mut().filter(|b| b.earned && b.earned_at.is_none()) {
            self.db.award_badge(&b.id, &now)?;
            b.earned_at = Some(now.clone());
        }
        Ok(LocalProfile {
            total_solves: rating.total_solves,
            unsynced_solves: self.db.unsynced_count()?,
            mastered_skills: mastered,
            practiced_skills: practiced,
            solves_by_mode: stats.solves_by_mode,
            streak_days: stats.streak_days,
            badges,
            claimed_handle: self.db.get_setting(KEY_CLAIMED_HANDLE)?,
            active_pack_version: pack.version().to_string(),
            rating,
        })
    }

    async fn sync_packs(&self, app: &AppHandle) -> PackSyncStatus {
        let status = self.packs.sync(&self.db, self.sync.http(), self.sync.origin()).await;
        pack_loader::emit_if_updated(app, &status);
        status
    }
}

/// Runs database work off the async runtime, so a slow disk never stalls other commands.
async fn in_background<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce(&AppState) -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || work(&app.state::<AppState>()))
        .await
        .map_err(|e| format!("background task failed: {e}"))?
}

/// Milliseconds from a JS number; NaN and infinities count as 0.
fn clamp_elapsed(ms: f64) -> i64 {
    if ms.is_finite() {
        ms.round().clamp(0.0, MAX_ELAPSED_MS) as i64
    } else {
        0
    }
}

/// Native frame theme and the colour behind the webview (`--void` in tokens.css).
fn apply_theme(app: &AppHandle, theme: ThemeMode) {
    let Some(window) = app.get_webview_window("main") else { return };
    let (native, color) = match theme {
        ThemeMode::Dark => (Theme::Dark, Color(0x04, 0x06, 0x0a, 0xff)),
        ThemeMode::Light => (Theme::Light, Color(0xf6, 0xf4, 0xee, 0xff)),
    };
    if let Err(e) = window.set_theme(Some(native)).and_then(|_| window.set_background_color(Some(color))) {
        log::debug!("could not apply the window theme: {e}");
    }
}

fn spawn_background_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        match state.sync.background_sync(&state.db).await {
            Ok(0) => {}
            Ok(_) => crate::sync_client::announce_synced(&app),
            Err(e) => log::debug!("background sync: {e}"),
        }
    });
}

// ───────────────────────────── Wiring ─────────────────────────────

pub fn plugins<R: Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    // Single-instance must come first so a second launch exits before anything else starts.
    #[cfg(desktop)]
    let b = b.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    }));
    b.plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let local_dir = app.path().app_local_data_dir()?;
    std::fs::create_dir_all(&local_dir)?;

    let db = Db::open(&local_dir.join("elodev.db"))?;
    // Before the first paint, so a light-theme user never sees a dark flash or the reverse.
    apply_theme(&handle, db.get_preferences()?.theme);
    let packs_dir = app.path().app_data_dir()?.join("packs");
    let packs = PackManager::load(&pack_loader::bundled_zip_path(&handle)?, packs_dir, &db)?;
    let http = sync_client::http_client()?;
    let tokens = TokenStore::new(&local_dir);
    let sync = SyncClient::new(http.clone(), sync_client::api_origin(), tokens);
    let python = interpreter_in(&pack_loader::resource_path(&handle, PYTHON_RESOURCE)?);

    app.manage(Python(PythonRuntime::start(python, &local_dir)?));
    app.manage(AppState::new(db, packs, sync)?);

    let startup = handle.clone();
    tauri::async_runtime::spawn(async move {
        let state = startup.state::<AppState>();
        if let Some(e) = state.sync_packs(&startup).await.error {
            log::debug!("startup pack sync: {e}");
        }
    });
    spawn_background_sync(handle.clone());
    updater::spawn_startup_check(handle, http);
    Ok(())
}

// ───────────────────────────── Commands ─────────────────────────────

#[tauri::command]
pub async fn cmd_run_code(
    state: State<'_, AppState>,
    python: State<'_, Python>,
    problem_id: String,
    code: String,
) -> CmdResult<RunResult> {
    if code.len() > MAX_CODE_BYTES {
        return Err("This solution is too large to run.".into());
    }
    let pack = state.packs.current();
    let problem = pack.problem(&problem_id).ok_or_else(|| format!("unknown problem: {problem_id}"))?;
    let result = python.0.run(&problem_id, &code, &problem.tests_py).await?;
    state.record_run(pack.version(), &code, &result);
    Ok(result)
}

#[tauri::command]
pub async fn cmd_submit_rating(
    app: AppHandle,
    problem_id: String,
    code: String,
    grade: Grade,
    skip_attempt: bool,
    elapsed_ms: f64, // JS number; performance.now() deltas are fractional
    assisted: Option<bool>,
) -> CmdResult<UserRatingState> {
    if code.len() > MAX_CODE_BYTES {
        return Err("This solution is too large to rate.".into());
    }
    let (elapsed_ms, assisted) = (clamp_elapsed(elapsed_ms), assisted.unwrap_or(false));
    let rating = in_background(&app, move |s| {
        s.submit_rating(&problem_id, code, grade, skip_attempt, elapsed_ms, assisted)
    })
    .await?;
    if grade != Grade::Fail {
        spawn_background_sync(app);
    }
    Ok(rating)
}

#[tauri::command]
pub async fn cmd_next_problem(
    app: AppHandle,
    skill_id: Option<String>,
    skip_attempt: bool,
) -> CmdResult<NextProblem> {
    in_background(&app, move |s| s.next_problem(skill_id, skip_attempt)).await
}

#[tauri::command]
pub async fn cmd_get_skill_tree(app: AppHandle) -> CmdResult<Vec<SkillNodeData>> {
    in_background(&app, |s| s.skill_nodes(&s.packs.current())).await
}

#[tauri::command]
pub async fn cmd_set_placement(app: AppHandle, elo: i64) -> CmdResult<UserRatingState> {
    in_background(&app, move |s| s.set_placement(elo)).await
}

#[tauri::command]
pub async fn cmd_recalibrate_difficulty(app: AppHandle, elo: i64) -> CmdResult<UserRatingState> {
    in_background(&app, move |s| s.recalibrate_difficulty(elo)).await
}

#[tauri::command]
pub async fn cmd_sync_packs(app: AppHandle, state: State<'_, AppState>) -> CmdResult<PackSyncStatus> {
    Ok(state.sync_packs(&app).await)
}

#[tauri::command]
pub async fn cmd_autocomplete_python(
    python: State<'_, Python>,
    code: String,
    line: i64,
    column: i64,
) -> CmdResult<Vec<CompletionItem>> {
    if code.len() > MAX_CODE_BYTES {
        return Ok(vec![]);
    }
    python.0.complete(&code, line, column).await
}

#[tauri::command]
pub async fn cmd_get_profile(app: AppHandle) -> CmdResult<LocalProfile> {
    in_background(&app, |s| s.profile()).await
}

#[tauri::command]
pub async fn cmd_start_loopback_claim(app: AppHandle, state: State<'_, AppState>) -> CmdResult<ClaimResult> {
    sync_client::start_loopback_claim(&app, &state.sync, &state.db).await
}

#[tauri::command]
pub async fn cmd_get_reference_solution(app: AppHandle, problem_id: String) -> CmdResult<ReferenceSolutionResult> {
    in_background(&app, move |s| s.reference_solution(&problem_id)).await
}

#[tauri::command]
pub async fn cmd_save_draft(app: AppHandle, problem_id: String, code: String) -> CmdResult<()> {
    in_background(&app, move |s| s.save_draft(&problem_id, &code)).await
}

#[tauri::command]
pub async fn cmd_load_draft(app: AppHandle, problem_id: String) -> CmdResult<Option<String>> {
    in_background(&app, move |s| s.db.load_draft(&problem_id)).await
}

#[tauri::command]
pub async fn cmd_get_preferences(app: AppHandle) -> CmdResult<UserPreferences> {
    in_background(&app, |s| s.db.get_preferences()).await
}

#[tauri::command]
pub async fn cmd_set_preferences(app: AppHandle, prefs: UserPreferences) -> CmdResult<UserPreferences> {
    let saved = in_background(&app, move |s| s.db.set_preferences(prefs)).await?;
    apply_theme(&app, saved.theme);
    Ok(saved)
}

#[tauri::command]
pub async fn cmd_check_update(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Option<AppUpdateInfo>> {
    updater::check_now(&app, state.sync.http()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::{NextProblemReason, BUNDLED_PACK_RESOURCE};
    use std::path::Path;

    fn state() -> AppState {
        let db = Db::open_in_memory();
        let dir = std::env::temp_dir().join(format!("elodev-cmd-{}", uuid::Uuid::new_v4()));
        let zip = Path::new(env!("CARGO_MANIFEST_DIR")).join(BUNDLED_PACK_RESOURCE);
        let packs = PackManager::load(&zip, dir, &db).unwrap();
        let sync = SyncClient::new(
            sync_client::http_client().unwrap(),
            "http://127.0.0.1:1",
            crate::sync_client::tests::token_store(),
        );
        AppState::new(db, packs, sync).unwrap()
    }

    fn pass(s: &AppState, problem: &str, code: &str) {
        s.record_run(
            s.packs.current().version(),
            code,
            &RunResult {
                problem_id: problem.into(),
                passed: true,
                passed_count: 1,
                total_count: 1,
                tests: vec![],
                stdout: String::new(),
                stderr: String::new(),
                hints: vec![],
                duration_ms: 1,
                timed_out: false,
                error: None,
            },
        );
    }

    #[test]
    fn passing_grades_need_a_matching_verified_run() {
        let s = state();
        assert!(s.submit_rating("elo_001", "x".into(), Grade::Easy, false, 5, false).is_err());
        pass(&s, "elo_001", "x");
        assert!(s.submit_rating("elo_001", "y".into(), Grade::Easy, false, 5, false).is_err());
        assert!(s.submit_rating("elo_002", "x".into(), Grade::Hard, false, 5, false).is_err());
        assert_eq!(s.submit_rating("elo_001", "x".into(), Grade::Easy, false, 5, false).unwrap().total_solves, 1);
        // One run, one solve.
        assert!(s.submit_rating("elo_001", "x".into(), Grade::Easy, false, 5, false).is_err());
        // Fails need no proof and never lower the visible rating.
        let before = s.rating().unwrap().elo;
        let hidden = s.db.hidden_elo().unwrap();
        assert_eq!(s.submit_rating("elo_001", "z".into(), Grade::Fail, false, 5, false).unwrap().elo, before);
        assert!(s.db.hidden_elo().unwrap() < hidden);
        assert!(s.submit_rating("nope", "x".into(), Grade::Fail, false, 5, false).is_err());
    }

    #[test]
    fn default_hard_pass_gets_no_easy_bonus_and_explicit_easy_adds_fifty() {
        let hard = state();
        pass(&hard, "elo_001", "same");
        let hard_rating = hard.submit_rating("elo_001", "same".into(), Grade::Hard, false, 5, false).unwrap();
        let hard_card = hard.db.fsrs_card("elo_001").unwrap().unwrap();
        assert!((hard_card.stability - elo_engine::FSRS_W[1]).abs() < 1e-12);
        assert_eq!(hard_card.reps, 1);

        let easy = state();
        pass(&easy, "elo_001", "same");
        let easy_rating = easy.submit_rating("elo_001", "same".into(), Grade::Easy, false, 5, false).unwrap();
        let easy_card = easy.db.fsrs_card("elo_001").unwrap().unwrap();
        assert!((easy_card.stability - elo_engine::FSRS_W[2]).abs() < 1e-12);
        assert!(easy_card.stability > hard_card.stability);
        assert!(easy_rating.elo > hard_rating.elo);

        let before = easy_rating.elo;
        let failed = easy.submit_rating("elo_001", "other".into(), Grade::Fail, false, 5, false).unwrap();
        assert_eq!(failed.elo, before);
    }

    #[test]
    fn runs_from_another_pack_version_are_no_proof_and_the_log_is_bounded() {
        let s = state();
        let version = s.packs.current().version().to_string();
        let proof = |v: &str, code: &str| (v.to_string(), "elo_001".to_string(), sha256_hex(code.as_bytes()));
        s.session().remember(proof("0.0.1", "x"));
        assert!(s.submit_rating("elo_001", "x".into(), Grade::Easy, false, 5, false).is_err());
        for i in 0..MAX_PASSING + 1 {
            s.session().remember(proof(&version, &i.to_string()));
        }
        assert_eq!(s.session().passing.len(), MAX_PASSING);
        assert!(s.submit_rating("elo_001", "0".into(), Grade::Easy, false, 5, false).is_err());
        assert!(s.submit_rating("elo_001", "1".into(), Grade::Easy, false, 5, false).is_ok());
    }

    #[test]
    fn the_reference_is_locked_until_the_problem_is_passed() {
        let s = state();
        assert!(s.reference_solution("elo_001").is_err());
        assert!(s.reference_solution("nope").is_err());
        s.submit_rating("elo_001", "x".into(), Grade::Fail, false, 5, false).unwrap();
        assert!(s.reference_solution("elo_001").is_err());
        pass(&s, "elo_001", "x");
        assert!(s.reference_solution("elo_002").is_err());
        assert!(!s.reference_solution("elo_001").unwrap().reference_solution.is_empty());
        s.submit_rating("elo_001", "x".into(), Grade::Hard, false, 5, false).unwrap();
        assert!(s.reference_solution("elo_001").is_ok()); // now from the stored solve
    }

    #[test]
    fn elapsed_time_and_drafts_are_validated() {
        for (ms, want) in [(f64::NAN, 0), (f64::INFINITY, 0), (-4.0, 0), (1.6, 2), (1e300, 86_400_000)] {
            assert_eq!(clamp_elapsed(ms), want, "{ms}");
        }
        let s = state();
        assert!(s.save_draft("nope", "x").is_err());
        s.save_draft("elo_001", "x").unwrap();
        assert_eq!(s.db.load_draft("elo_001").unwrap().as_deref(), Some("x"));
    }

    #[test]
    fn placement_rules_and_first_problem_reason() {
        let s = state();
        for bad in [300, 2000, 1250, -400] {
            assert!(s.set_placement(bad).is_err(), "{bad}");
        }
        assert_eq!(s.set_placement(1200).unwrap().display_elo, "1200?");
        assert!(s.set_placement(1300).is_err());
        let first = s.next_problem(None, false).unwrap();
        assert_eq!(first.reason, NextProblemReason::Placement);
        assert!((first.problem.elo - 1200).abs() <= 100, "{}", first.problem.elo);
        let second = s.next_problem(None, false).unwrap();
        assert_eq!(second.reason, NextProblemReason::Adaptive);
        assert_ne!(second.problem.id, first.problem.id);
    }

    #[test]
    fn recalibration_changes_hidden_elo_without_changing_visible_rating_or_floor() {
        let s = state();
        assert_eq!(s.set_placement(1200).unwrap().placement_elo, Some(1200));
        let before = s.rating().unwrap();
        let after = s.recalibrate_difficulty(700).unwrap();
        assert_eq!(s.db.hidden_elo().unwrap(), 700.0);
        assert_eq!(after, before);
        assert_eq!(after.elo, before.elo);
        assert_eq!(after.display_elo, before.display_elo);
        assert_eq!(after.placement_elo, Some(1200));
        assert_eq!(s.db.placement_elo().unwrap(), Some(1200));
        // Rating a solve afterwards keeps the visible floor monotonic and placement intact.
        pass(&s, "elo_001", "recal");
        let rated = s.submit_rating("elo_001", "recal".into(), Grade::Easy, false, 1, false).unwrap();
        assert!(rated.elo >= before.elo);
        assert_eq!(rated.placement_elo, Some(1200));
    }

    #[test]
    fn recalibration_clamps_difficulty_bounds() {
        let s = state();
        assert_eq!(s.set_placement(1200).unwrap().placement_elo, Some(1200));
        let visible = s.rating().unwrap();
        let low = s.recalibrate_difficulty(-999).unwrap();
        assert_eq!(s.db.hidden_elo().unwrap(), elo_engine::HIDDEN_MIN);
        let high = s.recalibrate_difficulty(999_999).unwrap();
        assert_eq!(s.db.hidden_elo().unwrap(), elo_engine::HIDDEN_MAX);
        assert_eq!(low, visible);
        assert_eq!(high, visible);
        assert_eq!(s.db.placement_elo().unwrap(), Some(1200));
    }

    #[test]
    fn placement_cannot_be_overwritten_through_old_endpoint() {
        let s = state();
        assert_eq!(s.set_placement(1200).unwrap().placement_elo, Some(1200));
        assert!(s.set_placement(1600).is_err());
        assert!(!s.db.set_placement_once(800).unwrap());
        assert_eq!(s.db.placement_elo().unwrap(), Some(1200));
        // Recalibrating hidden difficulty does not reopen placement either.
        s.recalibrate_difficulty(600).unwrap();
        assert!(s.set_placement(1200).is_err());
        assert_eq!(s.db.placement_elo().unwrap(), Some(1200));
        assert_eq!(s.db.hidden_elo().unwrap(), 600.0);
    }

    #[test]
    fn passed_skip_unlocks_the_branch_and_badges_persist() {
        let s = state();
        let pack = s.packs.current();
        let target = pack
            .skill_tree
            .nodes
            .iter()
            .filter(|n| n.prereqs.len() > 1 && n.problem_count > 3)
            .max_by_key(|n| n.tier)
            .unwrap()
            .id
            .clone();
        let next = s.next_problem(Some(target.clone()), true).unwrap();
        assert!(next.skip_attempt && next.problem.skills.contains(&target));

        // A problem that was never served as a skip cannot claim the bonus.
        let other = pack.problems.iter().find(|p| p.id != next.problem.id).unwrap();
        pass(&s, &other.id, "c");
        assert!(s.submit_rating(&other.id, "c".into(), Grade::Easy, true, 1, false).is_err());

        pass(&s, &next.problem.id, "c");
        s.submit_rating(&next.problem.id, "c".into(), Grade::Hard, true, 1, false).unwrap();
        let nodes = s.skill_nodes(&pack).unwrap();
        for id in elo_engine::ancestors_of(&pack.skill_tree.nodes, &target).iter().chain([&target]) {
            let st = nodes.iter().find(|n| &n.id == id).unwrap().state;
            assert!(matches!(st, SkillState::Practiced | SkillState::Mastered), "{id}: {st:?}");
        }
        let p = s.profile().unwrap();
        assert_eq!((p.total_solves, p.unsynced_solves, p.streak_days), (1, 1, 1));
        assert_eq!(p.claimed_handle, None);
        assert!(p.badges.iter().filter(|b| b.earned).all(|b| b.earned_at.is_some()));
        assert_eq!(p.badges, s.profile().unwrap().badges);
    }

    #[test]
    fn locked_skills_reject_grind_but_skip_unlocks_the_branch() {
        let s = state();
        assert_eq!(s.set_placement(800).unwrap().display_elo, "800?");
        // Spend the pending placement pick so later requests are plain next-problem calls.
        let first = s.next_problem(None, false).unwrap();
        assert_eq!(first.reason, NextProblemReason::Placement);

        // Regex Matching is locked (min_elo 1231 > 800); Arithmetic is locked with
        // min_elo 400 <= 800 and must be rejected all the same.
        for id in ["regex-matching", "arithmetic-math"] {
            let err = match s.next_problem(Some(id.into()), false) {
                Ok(p) => panic!("locked grind of {id} was served: {}", p.problem.id),
                Err(e) => e,
            };
            assert!(err.to_lowercase().contains("locked"), "{id}: {err}");
        }
        let pack = s.packs.current();
        let state_of = |id: &str| s.skill_nodes(&pack).unwrap().into_iter().find(|n| n.id == id).unwrap().state;
        assert_eq!(state_of("regex-groups"), SkillState::Locked);

        // A served unlocked skill can be ground directly.
        let grind = s.next_problem(Some("variables-types".into()), false).unwrap();
        assert_eq!(grind.reason, NextProblemReason::SkillGrind);
        assert!(!grind.skip_attempt);
        assert_eq!(grind.skill_id.as_deref(), Some("variables-types"));

        // Locked skip is allowed.
        let skip = s.next_problem(Some("regex-matching".into()), true).unwrap();
        assert!(skip.skip_attempt);
        assert_eq!(skip.skill_id.as_deref(), Some("regex-matching"));
        assert!(skip.problem.skills.iter().any(|k| k == "regex-matching"));

        // Passing the skip practices target + ancestors and unlocks the child.
        pass(&s, &skip.problem.id, "regex-skip");
        s.submit_rating(&skip.problem.id, "regex-skip".into(), Grade::Hard, true, 1, false).unwrap();
        for id in ["regex-matching", "string-methods", "variables-types"] {
            assert!(matches!(state_of(id), SkillState::Practiced | SkillState::Mastered), "{id}");
        }
        assert_eq!(state_of("regex-groups"), SkillState::Unlocked);
    }

    #[test]
    fn served_problems_never_expose_the_reference_solution() {
        let wire = serde_json::to_value(state().next_problem(None, false).unwrap()).unwrap();
        assert!(wire["problem"].get("referenceSolution").is_none());
        assert!(wire["problem"]["promptMd"].is_string());
    }
}
