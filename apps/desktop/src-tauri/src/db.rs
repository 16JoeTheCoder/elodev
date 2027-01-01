//! Local persistence: rusqlite (bundled) at app_local_data_dir/elodev.db, WAL mode.
//!
//! Anonymous by default. Nothing here ever lowers the visible rating: passing solves are
//! append-only in `local_solves`, failures live in `attempts` and are never synced.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::contracts::{ClaimSolveItem, Grade, ProblemMode, SolvesByMode, UserPreferences, DRAFT_MAX_BYTES, ELO_FLOOR};
use crate::elo_engine::{FsrsCard, RatedSolve, HIDDEN_MAX, HIDDEN_MIN};

pub const KEY_DEVICE_ID: &str = "device_id";
pub const KEY_PLACEMENT_ELO: &str = "placement_elo";
pub const KEY_CLAIMED_HANDLE: &str = "claimed_handle";
pub const KEY_HIDDEN_ELO: &str = "hidden_elo";
pub const KEY_ACTIVE_PACK_VERSION: &str = "active_pack_version";
/// "1" between cmd_set_placement and the first problem served afterwards.
pub const KEY_PLACEMENT_PENDING: &str = "placement_pending";

const SCHEMA_VERSION: i64 = 2;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS local_solves (
  id           TEXT PRIMARY KEY,
  problem_id   TEXT NOT NULL,
  problem_elo  INTEGER NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('build','debug','extend')),
  skills_json  TEXT NOT NULL,
  pack_version TEXT NOT NULL,
  code         TEXT NOT NULL,
  grade        TEXT NOT NULL CHECK (grade IN ('easy','hard')),
  skip_attempt INTEGER NOT NULL DEFAULT 0 CHECK (skip_attempt IN (0,1)),
  skill_id     TEXT,
  elapsed_ms   INTEGER NOT NULL,
  solved_at    TEXT NOT NULL,
  synced       INTEGER NOT NULL DEFAULT 0,
  assisted     INTEGER NOT NULL DEFAULT 0 CHECK (assisted IN (0,1))
);
CREATE INDEX IF NOT EXISTS idx_local_solves_problem ON local_solves(problem_id);
CREATE INDEX IF NOT EXISTS idx_local_solves_synced  ON local_solves(synced, solved_at);
CREATE TABLE IF NOT EXISTS attempts (
  id           TEXT PRIMARY KEY,
  problem_id   TEXT NOT NULL,
  problem_elo  INTEGER NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('build','debug','extend')),
  skills_json  TEXT NOT NULL,
  pack_version TEXT NOT NULL,
  code         TEXT NOT NULL,
  grade        TEXT NOT NULL CHECK (grade = 'fail'),
  skip_attempt INTEGER NOT NULL DEFAULT 0 CHECK (skip_attempt IN (0,1)),
  skill_id     TEXT,
  elapsed_ms   INTEGER NOT NULL,
  attempted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fsrs_cards (
  problem_id  TEXT PRIMARY KEY,
  stability   REAL NOT NULL,
  difficulty  REAL NOT NULL,
  due         TEXT NOT NULL,
  last_review TEXT NOT NULL,
  reps        INTEGER NOT NULL,
  lapses      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fsrs_due ON fsrs_cards(due);
CREATE TABLE IF NOT EXISTS skipped_skills (
  skill_id   TEXT PRIMARY KEY,
  skipped_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS badge_awards (
  badge_id  TEXT PRIMARY KEY,
  earned_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS drafts (
  problem_id TEXT PRIMARY KEY,
  code       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_preferences (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  prefs_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
"#;

/// Creates or upgrades the schema in one transaction: a crash leaves the old version intact.
fn migrate(conn: &mut Connection) -> Result<(), String> {
    let version: i64 =
        conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(e2s("user_version"))?;
    if version > SCHEMA_VERSION {
        return Err(format!("elodev.db was created by a newer Elodev (schema {version}); please update the app"));
    }
    let tx = conn.transaction().map_err(e2s("migration"))?;
    tx.execute_batch(SCHEMA).map_err(e2s("schema"))?;
    // Checked by column, not by version: early builds created tables before setting user_version.
    let has_assisted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('local_solves') WHERE name = 'assisted')",
            [],
            |r| r.get(0),
        )
        .map_err(e2s("migration"))?;
    if !has_assisted {
        tx.execute_batch(
            "ALTER TABLE local_solves ADD COLUMN assisted INTEGER NOT NULL DEFAULT 0 CHECK (assisted IN (0,1));",
        )
        .map_err(e2s("migration"))?;
    }
    if version < 2 {
        // Unusable memory states restart from neutral values; the review history is kept.
        tx.execute_batch(
            "UPDATE fsrs_cards SET stability = 1.0
               WHERE typeof(stability) NOT IN ('real','integer') OR NOT (stability > 0 AND stability < 1e9);
             UPDATE fsrs_cards SET difficulty = 5.0
               WHERE typeof(difficulty) NOT IN ('real','integer') OR NOT (difficulty > 0 AND difficulty < 1e9);",
        )
        .map_err(e2s("migration"))?;
    }
    tx.execute_batch(&format!("PRAGMA user_version={SCHEMA_VERSION};")).map_err(e2s("user_version"))?;
    tx.commit().map_err(e2s("migration"))
}

pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn e2s(context: &'static str) -> impl Fn(rusqlite::Error) -> String {
    move |e| format!("database error ({context}): {e}")
}

fn mode_str(m: ProblemMode) -> &'static str {
    match m {
        ProblemMode::Build => "build",
        ProblemMode::Debug => "debug",
        ProblemMode::Extend => "extend",
    }
}

fn grade_str(g: Grade) -> &'static str {
    match g {
        Grade::Easy => "easy",
        Grade::Hard => "hard",
        Grade::Fail => "fail",
    }
}

/// An unknown grade is a corrupt row, never silently a fail.
fn parse_grade_strict(r: &Row<'_>, i: usize) -> rusqlite::Result<Grade> {
    match r.get::<_, String>(i)?.as_str() {
        "easy" => Ok(Grade::Easy),
        "hard" => Ok(Grade::Hard),
        "fail" => Ok(Grade::Fail),
        other => Err(rusqlite::Error::FromSqlConversionFailure(
            i,
            rusqlite::types::Type::Text,
            format!("unknown grade {other:?}").into(),
        )),
    }
}

/// One graded attempt and every derived write that must land with it.
#[derive(Debug, Clone)]
pub struct AttemptWrite {
    pub id: String,
    pub problem_id: String,
    pub problem_elo: i64,
    pub mode: ProblemMode,
    pub skills: Vec<String>,
    pub pack_version: String,
    pub code: String,
    pub grade: Grade,
    pub skip_attempt: bool,
    pub skill_id: Option<String>,
    pub assisted: bool,
    pub elapsed_ms: i64,
    pub at: DateTime<Utc>,
    pub hidden_elo: f64,
    pub card: FsrsCard,
}

pub struct Db {
    conn: Mutex<Connection>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        Self::init(Connection::open(path).map_err(e2s("open"))?)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Self {
        Self::init(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn init(mut conn: Connection) -> Result<Self, String> {
        conn.busy_timeout(Duration::from_secs(5)).map_err(e2s("busy_timeout"))?;
        // PRAGMA journal_mode returns a row, so it is read as a query.
        conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))
            .map_err(e2s("journal_mode"))?;
        conn.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;")
            .map_err(e2s("pragmas"))?;
        migrate(&mut conn)?;
        let db = Self { conn: Mutex::new(conn) };
        db.device_id()?;
        Ok(db)
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        // A poisoned lock only means another thread panicked; SQLite itself is still consistent.
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    // ── settings ──

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        self.lock()
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .map_err(e2s("get setting"))
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        self.lock()
            .execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)", [key, value])
            .map(|_| ())
            .map_err(e2s("set setting"))
    }

    /// Points the app at a pack and pins its hash together, so a crash cannot separate them.
    pub fn set_pack_pointer(&self, version: &str, sha_key: &str, sha256: &str) -> Result<(), String> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(e2s("pack pointer"))?;
        for (k, v) in [(sha_key, sha256), (KEY_ACTIVE_PACK_VERSION, version)] {
            tx.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)", [k, v])
                .map_err(e2s("pack pointer"))?;
        }
        tx.commit().map_err(e2s("pack pointer"))
    }

    pub fn delete_setting(&self, key: &str) -> Result<(), String> {
        self.lock()
            .execute("DELETE FROM settings WHERE key = ?1", [key])
            .map(|_| ())
            .map_err(e2s("delete setting"))
    }

    pub fn device_id(&self) -> Result<String, String> {
        let conn = self.lock();
        conn.execute(
            "INSERT OR IGNORE INTO settings(key, value) VALUES (?1, ?2)",
            [KEY_DEVICE_ID, uuid::Uuid::new_v4().to_string().as_str()],
        )
        .map_err(e2s("device id"))?;
        conn.query_row("SELECT value FROM settings WHERE key = ?1", [KEY_DEVICE_ID], |r| r.get(0))
            .map_err(e2s("device id"))
    }

    pub fn placement_elo(&self) -> Result<Option<i64>, String> {
        Ok(self.get_setting(KEY_PLACEMENT_ELO)?.and_then(|v| v.parse().ok()))
    }

    /// Atomically records the first-run placement. Returns false if one already exists.
    pub fn set_placement_once(&self, elo: i64) -> Result<bool, String> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(e2s("placement"))?;
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO settings(key, value) VALUES (?1, ?2)",
                [KEY_PLACEMENT_ELO, elo.to_string().as_str()],
            )
            .map_err(e2s("placement"))?;
        if inserted == 0 {
            return Ok(false);
        }
        for (k, v) in [(KEY_HIDDEN_ELO, elo.to_string()), (KEY_PLACEMENT_PENDING, "1".to_string())] {
            tx.execute("INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)", [k, v.as_str()])
                .map_err(e2s("placement"))?;
        }
        tx.commit().map_err(e2s("placement"))?;
        Ok(true)
    }

    /// Hidden adaptive rating; starts at the placement (or the floor).
    pub fn hidden_elo(&self) -> Result<f64, String> {
        if let Some(v) = self.get_setting(KEY_HIDDEN_ELO)?.and_then(|v| v.parse::<f64>().ok()) {
            if v.is_finite() {
                return Ok(v);
            }
        }
        Ok(self.placement_elo()?.unwrap_or(ELO_FLOOR) as f64)
    }

    /// Sets only the hidden practice difficulty, clamped to the hidden Elo bounds.
    /// Never touches visible solves, placement ELO, or the visible floor.
    pub fn set_hidden_elo(&self, elo: f64) -> Result<(), String> {
        if !elo.is_finite() {
            return Err("Practice difficulty must be a finite number.".into());
        }
        let clamped = elo.clamp(HIDDEN_MIN, HIDDEN_MAX);
        self.set_setting(KEY_HIDDEN_ELO, &clamped.to_string())
    }

    // ── attempts ──

    /// Persists a graded attempt: solve/fail row, hidden Elo, FSRS card and (for a passed
    /// skip attempt) the skipped skill, all in one transaction.
    pub fn record_attempt(&self, a: &AttemptWrite) -> Result<(), String> {
        let skills = serde_json::to_string(&a.skills).map_err(|e| e.to_string())?;
        let at = iso(a.at);
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(e2s("record attempt"))?;
        let sql = if a.grade == Grade::Fail {
            "INSERT INTO attempts(id, problem_id, problem_elo, mode, skills_json, pack_version, code, grade,
                                  skip_attempt, skill_id, elapsed_ms, attempted_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)"
        } else {
            "INSERT INTO local_solves(id, problem_id, problem_elo, mode, skills_json, pack_version, code, grade,
                                      skip_attempt, skill_id, elapsed_ms, solved_at, synced, assisted)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,0,?13)"
        };
        let (mode, grade) = (mode_str(a.mode), grade_str(a.grade));
        let mut values: Vec<&dyn rusqlite::ToSql> = vec![
            &a.id,
            &a.problem_id,
            &a.problem_elo,
            &mode,
            &skills,
            &a.pack_version,
            &a.code,
            &grade,
            &a.skip_attempt,
            &a.skill_id,
            &a.elapsed_ms,
            &at,
        ];
        if a.grade != Grade::Fail {
            values.push(&a.assisted);
        }
        tx.execute(sql, values.as_slice()).map_err(e2s("record attempt"))?;
        if a.grade != Grade::Fail {
            // A later review starts from the starter code, not from the old answer.
            tx.execute("DELETE FROM drafts WHERE problem_id = ?1", [&a.problem_id]).map_err(e2s("draft"))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings(key, value) VALUES (?1, ?2)",
            params![KEY_HIDDEN_ELO, a.hidden_elo.to_string()],
        )
        .map_err(e2s("hidden elo"))?;
        tx.execute(
            "INSERT OR REPLACE INTO fsrs_cards(problem_id, stability, difficulty, due, last_review, reps, lapses)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                a.card.problem_id,
                a.card.stability,
                a.card.difficulty,
                iso(a.card.due),
                iso(a.card.last_review),
                a.card.reps,
                a.card.lapses
            ],
        )
        .map_err(e2s("fsrs card"))?;
        if a.skip_attempt && a.grade != Grade::Fail {
            if let Some(skill) = &a.skill_id {
                tx.execute(
                    "INSERT OR IGNORE INTO skipped_skills(skill_id, skipped_at) VALUES (?1, ?2)",
                    params![skill, at],
                )
                .map_err(e2s("skipped skill"))?;
            }
        }
        tx.commit().map_err(e2s("record attempt"))
    }

    pub fn rated_solves(&self) -> Result<Vec<RatedSolve>, String> {
        self.collect(
            "SELECT problem_id, problem_elo, grade, skip_attempt, assisted FROM local_solves ORDER BY solved_at, id",
            "rated solves",
            |r| {
                Ok(RatedSolve {
                    problem_id: r.get(0)?,
                    problem_elo: r.get(1)?,
                    grade: parse_grade_strict(r, 2)?,
                    skip_attempt: r.get(3)?,
                    assisted: r.get(4)?,
                })
            },
        )
    }

    pub fn solved_ids(&self) -> Result<HashSet<String>, String> {
        Ok(self
            .collect("SELECT DISTINCT problem_id FROM local_solves", "solved ids", |r| r.get(0))?
            .into_iter()
            .collect())
    }

    pub fn has_passed_problem(&self, problem_id: &str) -> Result<bool, String> {
        self.lock()
            .query_row("SELECT EXISTS(SELECT 1 FROM local_solves WHERE problem_id = ?1)", [problem_id], |r| r.get(0))
            .map_err(e2s("passed problem"))
    }

    /// skillId → number of DISTINCT passed problems tagged with it.
    pub fn solved_counts(&self) -> Result<HashMap<String, i64>, String> {
        let rows: Vec<(String, String)> =
            self.collect("SELECT problem_id, skills_json FROM local_solves", "skill counts", |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let mut seen: HashSet<(String, String)> = HashSet::new();
        let mut counts = HashMap::new();
        for (problem, skills) in rows {
            let skills: Vec<String> = serde_json::from_str(&skills).unwrap_or_default();
            for skill in skills {
                if seen.insert((problem.clone(), skill.clone())) {
                    *counts.entry(skill).or_insert(0) += 1;
                }
            }
        }
        Ok(counts)
    }

    /// DISTINCT passed problems per mode; rematches do not count again.
    pub fn solves_by_mode(&self) -> Result<SolvesByMode, String> {
        let rows: Vec<(String, i64)> = self.collect(
            "SELECT mode, COUNT(DISTINCT problem_id) FROM local_solves GROUP BY mode",
            "solves by mode",
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut out = SolvesByMode::default();
        for (mode, n) in rows {
            match mode.as_str() {
                "build" => out.build = n,
                "debug" => out.debug = n,
                _ => out.extend = n,
            }
        }
        Ok(out)
    }

    pub fn solved_at(&self) -> Result<Vec<String>, String> {
        self.collect("SELECT solved_at FROM local_solves", "solve dates", |r| r.get(0))
    }

    // ── sync ──

    pub fn unsynced_count(&self) -> Result<i64, String> {
        self.lock()
            .query_row("SELECT COUNT(*) FROM local_solves WHERE synced = 0", [], |r| r.get(0))
            .map_err(e2s("unsynced count"))
    }

    pub fn unsynced_solves(&self) -> Result<Vec<ClaimSolveItem>, String> {
        self.collect(
            "SELECT id, problem_id, pack_version, code, grade, skip_attempt, elapsed_ms, solved_at, skill_id, assisted
             FROM local_solves WHERE synced = 0 ORDER BY solved_at, id",
            "unsynced solves",
            |r| {
                Ok(ClaimSolveItem {
                    local_id: r.get(0)?,
                    problem_id: r.get(1)?,
                    pack_version: r.get(2)?,
                    code: r.get(3)?,
                    grade: parse_grade_strict(r, 4)?,
                    skip_attempt: r.get(5)?,
                    elapsed_ms: r.get(6)?,
                    solved_at: r.get(7)?,
                    skill_id: r.get(8)?,
                    assisted: r.get(9)?,
                })
            },
        )
    }

    /// Marks rows synced and returns how many actually changed.
    pub fn mark_synced(&self, ids: &[String]) -> Result<i64, String> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(e2s("mark synced"))?;
        let mut n = 0;
        for id in ids {
            n += tx
                .execute("UPDATE local_solves SET synced = 1 WHERE id = ?1 AND synced = 0", [id])
                .map_err(e2s("mark synced"))? as i64;
        }
        tx.commit().map_err(e2s("mark synced"))?;
        Ok(n)
    }

    // ── drafts / preferences ──

    pub fn save_draft(&self, problem_id: &str, code: &str) -> Result<(), String> {
        if code.len() > DRAFT_MAX_BYTES {
            return Err("This draft is too large to save.".into());
        }
        self.lock()
            .execute(
                "INSERT OR REPLACE INTO drafts(problem_id, code, updated_at) VALUES (?1, ?2, ?3)",
                [problem_id, code, iso(Utc::now()).as_str()],
            )
            .map(|_| ())
            .map_err(e2s("save draft"))
    }

    pub fn load_draft(&self, problem_id: &str) -> Result<Option<String>, String> {
        self.lock()
            .query_row("SELECT code FROM drafts WHERE problem_id = ?1", [problem_id], |r| r.get(0))
            .optional()
            .map_err(e2s("load draft"))
    }

    /// Stored preferences, or the defaults when none are stored or the row is unreadable.
    pub fn get_preferences(&self) -> Result<UserPreferences, String> {
        let raw: Option<String> = self
            .lock()
            .query_row("SELECT prefs_json FROM user_preferences WHERE id = 1", [], |r| r.get(0))
            .optional()
            .map_err(e2s("preferences"))?;
        Ok(raw.and_then(|j| serde_json::from_str::<UserPreferences>(&j).ok()).unwrap_or_default().clamped())
    }

    pub fn set_preferences(&self, prefs: UserPreferences) -> Result<UserPreferences, String> {
        let prefs = prefs.clamped();
        let json = serde_json::to_string(&prefs).map_err(|e| e.to_string())?;
        self.lock()
            .execute(
                "INSERT OR REPLACE INTO user_preferences(id, prefs_json, updated_at) VALUES (1, ?1, ?2)",
                [json.as_str(), iso(Utc::now()).as_str()],
            )
            .map_err(e2s("preferences"))?;
        Ok(prefs)
    }

    // ── FSRS / skills / badges ──

    pub fn fsrs_cards(&self) -> Result<Vec<FsrsCard>, String> {
        self.collect(
            "SELECT problem_id, stability, difficulty, due, last_review, reps, lapses FROM fsrs_cards",
            "fsrs cards",
            card_from_row,
        )
    }

    pub fn fsrs_card(&self, problem_id: &str) -> Result<Option<FsrsCard>, String> {
        self.lock()
            .query_row(
                "SELECT problem_id, stability, difficulty, due, last_review, reps, lapses
                 FROM fsrs_cards WHERE problem_id = ?1",
                [problem_id],
                card_from_row,
            )
            .optional()
            .map_err(e2s("fsrs card"))
    }

    pub fn skipped_skills(&self) -> Result<Vec<String>, String> {
        self.collect("SELECT skill_id FROM skipped_skills ORDER BY skill_id", "skipped skills", |r| r.get(0))
    }

    pub fn badge_awards(&self) -> Result<HashMap<String, String>, String> {
        Ok(self
            .collect("SELECT badge_id, earned_at FROM badge_awards", "badges", |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .into_iter()
            .collect())
    }

    pub fn award_badge(&self, badge_id: &str, earned_at: &str) -> Result<(), String> {
        self.lock()
            .execute(
                "INSERT OR IGNORE INTO badge_awards(badge_id, earned_at) VALUES (?1, ?2)",
                [badge_id, earned_at],
            )
            .map(|_| ())
            .map_err(e2s("award badge"))
    }

    fn collect<T>(
        &self,
        sql: &str,
        context: &'static str,
        map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
    ) -> Result<Vec<T>, String> {
        let conn = self.lock();
        let mut stmt = conn.prepare(sql).map_err(e2s(context))?;
        let rows = stmt.query_map([], map).map_err(e2s(context))?;
        rows.collect::<rusqlite::Result<Vec<T>>>().map_err(e2s(context))
    }
}

fn card_from_row(r: &Row<'_>) -> rusqlite::Result<FsrsCard> {
    Ok(FsrsCard {
        problem_id: r.get(0)?,
        stability: r.get(1)?,
        difficulty: r.get(2)?,
        due: time_col(r, 3)?,
        last_review: time_col(r, 4)?,
        reps: r.get(5)?,
        lapses: r.get(6)?,
    })
}

fn time_col(r: &Row<'_>, i: usize) -> rusqlite::Result<DateTime<Utc>> {
    let s: String = r.get(i)?;
    DateTime::parse_from_rfc3339(&s).map(|t| t.with_timezone(&Utc)).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(i, rusqlite::types::Type::Text, Box::new(e))
    })
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::elo_engine::{fsrs_review, FsrsRating};

    pub fn attempt(problem: &str, elo: i64, grade: Grade, skip: Option<&str>) -> AttemptWrite {
        let at = Utc::now();
        AttemptWrite {
            id: uuid::Uuid::new_v4().to_string(),
            problem_id: problem.into(),
            problem_elo: elo,
            mode: ProblemMode::Build,
            skills: vec!["loops".into(), "lists".into()],
            pack_version: "1.0.0".into(),
            code: "def f(): return 1".into(),
            grade,
            skip_attempt: skip.is_some(),
            skill_id: skip.map(Into::into),
            assisted: false,
            elapsed_ms: 1234,
            at,
            hidden_elo: 987.25,
            card: fsrs_review(None, problem, FsrsRating::from(grade), at),
        }
    }

    #[test]
    fn placement_is_set_exactly_once() {
        let db = Db::open_in_memory();
        assert_eq!(db.placement_elo().unwrap(), None);
        assert_eq!(db.hidden_elo().unwrap(), 400.0);
        assert!(db.set_placement_once(1200).unwrap());
        assert!(!db.set_placement_once(1300).unwrap());
        assert_eq!(db.placement_elo().unwrap(), Some(1200));
        assert_eq!(db.hidden_elo().unwrap(), 1200.0);
        assert_eq!(db.get_setting(KEY_PLACEMENT_PENDING).unwrap().as_deref(), Some("1"));
        assert_eq!(db.device_id().unwrap(), db.device_id().unwrap());
    }

    #[test]
    fn hidden_elo_recalibration_clamps_and_never_touches_placement() {
        let db = Db::open_in_memory();
        assert!(db.set_placement_once(1200).unwrap());
        db.set_hidden_elo(700.0).unwrap();
        assert_eq!(db.hidden_elo().unwrap(), 700.0);
        assert_eq!(db.placement_elo().unwrap(), Some(1200));
        db.set_hidden_elo(-5.0).unwrap();
        assert_eq!(db.hidden_elo().unwrap(), HIDDEN_MIN);
        db.set_hidden_elo(99_999.0).unwrap();
        assert_eq!(db.hidden_elo().unwrap(), HIDDEN_MAX);
        assert!(db.set_hidden_elo(f64::NAN).is_err());
        assert!(db.set_hidden_elo(f64::INFINITY).is_err());
        assert_eq!(db.placement_elo().unwrap(), Some(1200));
    }

    #[test]
    fn passes_and_fails_are_stored_separately() {
        let db = Db::open_in_memory();
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        db.record_attempt(&attempt("p1", 900, Grade::Hard, None)).unwrap();
        db.record_attempt(&attempt("p2", 950, Grade::Fail, Some("lists"))).unwrap();
        assert_eq!(db.rated_solves().unwrap().len(), 2);
        assert_eq!(db.solved_ids().unwrap().len(), 1);
        assert_eq!(db.solved_counts().unwrap()["loops"], 1); // distinct problems
        assert_eq!(db.solves_by_mode().unwrap().build, 1); // rematches do not count again
        assert!(db.skipped_skills().unwrap().is_empty()); // a failed skip grants nothing
        assert_eq!(db.fsrs_cards().unwrap().len(), 2);
        assert_eq!(db.fsrs_card("p2").unwrap().unwrap().lapses, 1);
        assert_eq!(db.hidden_elo().unwrap(), 987.25);
        db.record_attempt(&attempt("p3", 950, Grade::Hard, Some("lists"))).unwrap();
        assert_eq!(db.skipped_skills().unwrap(), vec!["lists".to_string()]);
    }

    #[test]
    fn sync_marks_only_accepted_rows() {
        let db = Db::open_in_memory();
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        db.record_attempt(&attempt("p2", 900, Grade::Hard, None)).unwrap();
        db.record_attempt(&attempt("p3", 900, Grade::Fail, None)).unwrap();
        let rows = db.unsynced_solves().unwrap();
        assert_eq!(rows.len(), 2); // fails never sync
        assert_eq!(db.mark_synced(&[rows[0].local_id.clone(), "unknown".into()]).unwrap(), 1);
        assert_eq!(db.mark_synced(&[rows[0].local_id.clone()]).unwrap(), 0);
        assert_eq!(db.unsynced_count().unwrap(), 1);
    }

    #[test]
    fn drafts_and_preferences_round_trip() {
        use crate::contracts::ThemeMode;
        let db = Db::open_in_memory();
        assert_eq!(db.load_draft("p1").unwrap(), None);
        db.save_draft("p1", "a").unwrap();
        db.save_draft("p1", "é").unwrap();
        assert_eq!(db.load_draft("p1").unwrap().as_deref(), Some("é"));
        assert!(db.save_draft("p1", &"x".repeat(DRAFT_MAX_BYTES + 1)).is_err());
        assert!(!db.has_passed_problem("p1").unwrap());
        db.record_attempt(&attempt("p1", 900, Grade::Fail, None)).unwrap();
        assert!(db.load_draft("p1").unwrap().is_some() && !db.has_passed_problem("p1").unwrap());
        db.record_attempt(&attempt("p1", 900, Grade::Easy, None)).unwrap();
        assert!(db.load_draft("p1").unwrap().is_none() && db.has_passed_problem("p1").unwrap());

        assert_eq!(db.get_preferences().unwrap(), UserPreferences::default());
        let saved = db
            .set_preferences(UserPreferences { theme: ThemeMode::Light, split_percent: 5.0, ..Default::default() })
            .unwrap();
        assert_eq!((saved.theme, saved.split_percent), (ThemeMode::Light, 25.0));
        assert_eq!(db.get_preferences().unwrap(), saved);
        db.lock().execute("UPDATE user_preferences SET prefs_json = '{oops'", []).unwrap();
        assert_eq!(db.get_preferences().unwrap(), UserPreferences::default());
    }

    #[test]
    fn assisted_flag_reaches_rating_and_sync() {
        let db = Db::open_in_memory();
        db.record_attempt(&AttemptWrite { assisted: true, ..attempt("p1", 900, Grade::Easy, None) }).unwrap();
        db.record_attempt(&attempt("p2", 900, Grade::Easy, None)).unwrap();
        let find = |id: &str| db.rated_solves().unwrap().into_iter().find(|s| s.problem_id == id).unwrap().assisted;
        assert!(find("p1") && !find("p2"));
        assert_eq!(db.unsynced_solves().unwrap().iter().filter(|s| s.assisted).count(), 1);
    }

    #[test]
    fn version_1_databases_are_upgraded_in_place() {
        let conn = Connection::open_in_memory().unwrap();
        let v1 = SCHEMA
            .split("CREATE TABLE IF NOT EXISTS drafts")
            .next()
            .unwrap()
            .replace(",\n  assisted     INTEGER NOT NULL DEFAULT 0 CHECK (assisted IN (0,1))", "");
        assert!(!v1.contains("assisted"));
        conn.execute_batch(&v1).unwrap();
        conn.execute_batch(
            "INSERT INTO local_solves VALUES('a','p1',900,'build','[]','1.0.0','x','easy',0,NULL,5,'2026-01-01T00:00:00.000Z',1);
             INSERT INTO fsrs_cards VALUES('p1', 9e999, -2.0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 4, 1);
             INSERT INTO fsrs_cards VALUES('p2', 3.5, 6.0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 2, 0);
             PRAGMA user_version=1;",
        )
        .unwrap();
        let db = Db::init(conn).unwrap();
        let solves = db.rated_solves().unwrap();
        assert!(solves.len() == 1 && !solves[0].assisted);
        let fixed = db.fsrs_card("p1").unwrap().unwrap();
        assert_eq!((fixed.stability, fixed.difficulty, fixed.reps), (1.0, 5.0, 4));
        assert_eq!(db.fsrs_card("p2").unwrap().unwrap().stability, 3.5);
        db.save_draft("p1", "x").unwrap();
        let version: i64 = db.lock().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(version, 2);
    }

    #[test]
    fn file_database_reopens_in_wal() {
        let dir = std::env::temp_dir().join(format!("elodev-db-{}", uuid::Uuid::new_v4()));
        let path = dir.join("elodev.db");
        let id = {
            let db = Db::open(&path).unwrap();
            db.award_badge("b", "2026-01-01T00:00:00.000Z").unwrap();
            db.award_badge("b", "2027-01-01T00:00:00.000Z").unwrap();
            db.device_id().unwrap()
        };
        let db = Db::open(&path).unwrap();
        assert_eq!(db.device_id().unwrap(), id);
        assert_eq!(db.badge_awards().unwrap()["b"], "2026-01-01T00:00:00.000Z");
        let mode: String = db.lock().query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "wal");
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
