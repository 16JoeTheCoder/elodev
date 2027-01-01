//! Rating, skill-tree, badge, hidden adaptive Elo, FSRS-5 and next-problem selection.
//!
//! The first section is an EXACT mirror of packages/contracts/src/elo.ts (visible,
//! monotonic, history-derived rating). Everything after it is desktop-only and never
//! shown to the user: a hidden adaptive Elo that can drop, FSRS-5 review cards per
//! problem, and the deterministic picker behind `cmd_next_problem`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::{DateTime, Duration, NaiveDate, Utc};

use crate::contracts::{
    BadgeData, BadgeDef, BadgeKind, EloTitle, Grade, NextProblemReason, ProblemMode, ProblemRecord,
    SkillNodeData, SkillState, SkillTreeNodeDef, SolvesByMode, UserRatingState, EASY_BONUS,
    ELO_FLOOR, ELO_TITLE_THRESHOLDS, MASTERY_TARGET_MAX, PROVISIONAL_BAND_SLACK,
    PROVISIONAL_SOLVES, SKIP_BONUS, TOP_WEIGHTS,
};

// ───────────────────────────── elo.ts mirror ─────────────────────────────

pub fn title_for(elo: i64) -> EloTitle {
    let mut t = EloTitle::Novice;
    for (title, min) in ELO_TITLE_THRESHOLDS {
        if elo >= min {
            t = title;
        }
    }
    t
}

pub fn format_display_elo(elo: i64, provisional: bool) -> String {
    if provisional {
        format!("{elo}?")
    } else {
        format!("{elo}")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RatedSolve {
    pub problem_id: String,
    pub problem_elo: i64,
    pub grade: Grade,
    pub skip_attempt: bool,
    pub assisted: bool,
}

pub fn credit_for(s: &RatedSolve) -> i64 {
    s.problem_elo
        + if s.grade == Grade::Easy { EASY_BONUS } else { 0 }
        + if s.skip_attempt { SKIP_BONUS } else { 0 }
}

pub fn compute_rating(placement_elo: Option<i64>, solves: &[RatedSolve]) -> UserRatingState {
    let floor = placement_elo.unwrap_or(ELO_FLOOR);
    let mut best: HashMap<&str, i64> = HashMap::new();
    let mut band_ids: HashSet<&str> = HashSet::new();
    let mut solved_ids: HashSet<&str> = HashSet::new();
    for s in solves {
        if s.grade == Grade::Fail {
            continue;
        }
        solved_ids.insert(s.problem_id.as_str());
        if s.assisted {
            continue;
        }
        // Clamped so a below-floor solve can never displace floor padding and lower the rating.
        let c = credit_for(s).max(floor);
        let e = best.entry(s.problem_id.as_str()).or_insert(c);
        if c > *e {
            *e = c;
        }
        if s.problem_elo >= floor - PROVISIONAL_BAND_SLACK {
            band_ids.insert(s.problem_id.as_str());
        }
    }
    let mut credits: Vec<i64> = best.values().copied().collect();
    credits.sort_unstable_by(|a, b| b.cmp(a));
    credits.truncate(TOP_WEIGHTS.len());
    while credits.len() < TOP_WEIGHTS.len() {
        credits.push(floor);
    }
    // Same left-to-right accumulation order as Array.prototype.reduce → identical f64.
    let mut acc = 0.0f64;
    for (i, c) in credits.iter().enumerate() {
        acc += *c as f64 * TOP_WEIGHTS[i];
    }
    // Math.round == f64::round for non-negative values (ties toward +∞).
    let perf = acc.round() as i64;
    let elo = floor.max(perf).max(ELO_FLOOR);
    let provisional_solves_left = (PROVISIONAL_SOLVES - band_ids.len() as i64).max(0);
    let provisional = provisional_solves_left > 0;
    UserRatingState {
        elo,
        display_elo: format_display_elo(elo, provisional),
        title: title_for(elo),
        provisional,
        provisional_solves_left,
        placement_elo,
        peak_elo: elo,
        total_solves: solved_ids.len() as i64,
    }
}

pub fn mastery_target(problem_count: i64) -> i64 {
    problem_count.min(MASTERY_TARGET_MAX).max(1)
}

/// All transitive prerequisites of `id` (excluding id).
pub fn ancestors_of(defs: &[SkillTreeNodeDef], id: &str) -> HashSet<String> {
    let by_id: HashMap<&str, &SkillTreeNodeDef> = defs.iter().map(|d| (d.id.as_str(), d)).collect();
    let mut out = HashSet::new();
    let mut stack: Vec<String> = by_id.get(id).map(|d| d.prereqs.clone()).unwrap_or_default();
    while let Some(cur) = stack.pop() {
        if out.contains(&cur) {
            continue;
        }
        if let Some(d) = by_id.get(cur.as_str()) {
            stack.extend(d.prereqs.iter().cloned());
        }
        out.insert(cur);
    }
    out
}

/// solved_counts: skillId → # DISTINCT passed problems tagged with that skill.
/// skipped_skills: skills whose skill-skip attempt was PASSED (target + ancestors ≥ practiced).
pub fn derive_skill_nodes<'a, I>(
    defs: &[SkillTreeNodeDef],
    solved_counts: &HashMap<String, i64>,
    skipped_skills: I,
) -> Vec<SkillNodeData>
where
    I: IntoIterator<Item = &'a String>,
{
    let mut practiced: HashSet<String> = solved_counts
        .iter()
        .filter(|(_, v)| **v > 0)
        .map(|(k, _)| k.clone())
        .collect();
    for s in skipped_skills {
        practiced.insert(s.clone());
        practiced.extend(ancestors_of(defs, s));
    }
    defs.iter()
        .map(|d| {
            let solved = solved_counts.get(&d.id).copied().unwrap_or(0);
            let target = mastery_target(d.problem_count);
            let state = if solved >= target {
                SkillState::Mastered
            } else if practiced.contains(&d.id) {
                SkillState::Practiced
            } else if d
                .prereqs
                .iter()
                .all(|p| practiced.contains(p) || solved_counts.get(p).copied().unwrap_or(0) > 0)
            {
                SkillState::Unlocked
            } else {
                SkillState::Locked
            };
            SkillNodeData {
                id: d.id.clone(),
                label: d.label.clone(),
                prereqs: d.prereqs.clone(),
                tier: d.tier,
                min_elo: d.min_elo,
                state,
                xp: (solved as f64 / target as f64).min(1.0),
                solved_count: solved,
                problem_count: d.problem_count,
            }
        })
        .collect()
}

/// The UTC day an ISO timestamp starts with, or None when it is not a real calendar day.
fn utc_day(iso: &str) -> Option<NaiveDate> {
    let day = iso.get(..10)?;
    let shaped = day.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
    if !shaped {
        return None;
    }
    NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()
}

/// Consecutive UTC days with ≥1 solve, ending today or yesterday (relative to now_iso). 0 when now_iso is malformed.
pub fn compute_streak_days(solved_at_iso: &[String], now_iso: &str) -> i64 {
    let days: HashSet<NaiveDate> = solved_at_iso.iter().filter_map(|s| utc_day(s)).collect();
    let Some(mut cursor) = utc_day(now_iso) else {
        return 0;
    };
    if !days.contains(&cursor) {
        cursor -= Duration::days(1);
    }
    let mut streak = 0;
    while days.contains(&cursor) {
        streak += 1;
        cursor -= Duration::days(1);
    }
    streak
}

/// Longest run of consecutive UTC days with ≥1 solve anywhere in the history.
pub fn compute_peak_streak_days(solved_at_iso: &[String]) -> i64 {
    let days: BTreeSet<NaiveDate> = solved_at_iso.iter().filter_map(|s| utc_day(s)).collect();
    let (mut peak, mut run, mut prev) = (0, 0, None::<NaiveDate>);
    for d in days {
        run = if prev.is_some_and(|p| d - p == Duration::days(1)) { run + 1 } else { 1 };
        peak = peak.max(run);
        prev = Some(d);
    }
    peak
}

#[derive(Debug, Clone, PartialEq)]
pub struct BadgeStats {
    pub total_solves: i64,
    pub solves_by_mode: SolvesByMode,
    pub mastered_count: i64,
    pub peak_elo: i64,
    pub streak_days: i64,
    /// Longest streak ever; streak badges use max(streak_days, peak_streak_days).
    pub peak_streak_days: i64,
    /// Elo badges cannot be earned from a provisional (placement-only) rating.
    pub provisional: bool,
    /// Skills in the active tree; the threshold of `skill_count` badges.
    pub skill_count: i64,
}

fn mode_count(m: &SolvesByMode, mode: ProblemMode) -> i64 {
    match mode {
        ProblemMode::Build => m.build,
        ProblemMode::Debug => m.debug,
        ProblemMode::Extend => m.extend,
    }
}

pub fn evaluate_badges(
    defs: &[BadgeDef],
    stats: &BadgeStats,
    earned_at: &HashMap<String, String>,
) -> Vec<BadgeData> {
    defs.iter()
        .map(|d| {
            let value = match d.kind {
                BadgeKind::Solves => stats.total_solves,
                BadgeKind::Mode => d.mode.map(|m| mode_count(&stats.solves_by_mode, m)).unwrap_or(0),
                BadgeKind::Mastered => stats.mastered_count,
                BadgeKind::Elo if stats.provisional => 0,
                BadgeKind::Elo => stats.peak_elo,
                BadgeKind::Streak => stats.streak_days.max(stats.peak_streak_days),
            };
            let threshold = if d.dynamic_threshold.as_deref() == Some("skill_count") {
                stats.skill_count.max(1)
            } else {
                d.threshold
            };
            let prior = earned_at.get(&d.id);
            let earned = value >= threshold || prior.is_some();
            BadgeData {
                id: d.id.clone(),
                label: d.label.clone(),
                description: d.description.clone(),
                tier: d.tier,
                earned,
                earned_at: if earned { prior.cloned() } else { None },
                progress: if earned {
                    1.0
                } else {
                    (value as f64 / threshold as f64).clamp(0.0, 1.0)
                },
            }
        })
        .collect()
}

// ───────────────────────────── Hidden adaptive Elo ─────────────────────────────

pub const HIDDEN_K_PROVISIONAL: f64 = 64.0;
pub const HIDDEN_K_STABLE: f64 = 32.0;
pub const HIDDEN_MIN: f64 = 100.0;
pub const HIDDEN_MAX: f64 = 3500.0;
/// The adaptive picker aims slightly above the learner's hidden strength.
pub const ADAPTIVE_STRETCH: f64 = 50.0;

pub fn hidden_score(grade: Grade) -> f64 {
    match grade {
        Grade::Easy => 1.0,
        Grade::Hard => 0.75,
        Grade::Fail => 0.0,
    }
}

/// Standard Elo update of the hidden rating vs. the problem's Elo. CAN drop. Never shown.
pub fn update_hidden_elo(hidden: f64, problem_elo: i64, grade: Grade, provisional: bool) -> f64 {
    let expected = 1.0 / (1.0 + 10f64.powf((problem_elo as f64 - hidden) / 400.0));
    let k = if provisional { HIDDEN_K_PROVISIONAL } else { HIDDEN_K_STABLE };
    (hidden + k * (hidden_score(grade) - expected)).clamp(HIDDEN_MIN, HIDDEN_MAX)
}

// ───────────────────────────── FSRS-5 ─────────────────────────────

/// FSRS-5 default parameters (19 weights).
pub const FSRS_W: [f64; 19] = [
    0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925,
    1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
];
pub const FSRS_DECAY: f64 = -0.5;
pub const FSRS_FACTOR: f64 = 19.0 / 81.0;
pub const FSRS_DESIRED_RETENTION: f64 = 0.9;
pub const FSRS_MAX_INTERVAL_DAYS: f64 = 36_500.0;
pub const FSRS_MAX_ELAPSED_DAYS: f64 = 365.0;
/// After this many due reviews in a row, one adaptive problem is served if any is unsolved.
pub const DUE_STREAK_CAP: u32 = 3;
/// A lapsed problem comes back after a short relearning step.
pub const FSRS_RELEARN_MINUTES: i64 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsrsRating {
    Again = 1,
    Hard = 2,
    Good = 3,
    Easy = 4,
}

impl From<Grade> for FsrsRating {
    fn from(g: Grade) -> Self {
        match g {
            Grade::Fail => FsrsRating::Again,
            Grade::Hard => FsrsRating::Hard,
            Grade::Easy => FsrsRating::Good,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct FsrsCard {
    pub problem_id: String,
    pub stability: f64,
    pub difficulty: f64,
    pub due: DateTime<Utc>,
    pub last_review: DateTime<Utc>,
    pub reps: i64,
    pub lapses: i64,
}

fn fsrs_init_difficulty(g: f64) -> f64 {
    (FSRS_W[4] - (FSRS_W[5] * (g - 1.0)).exp() + 1.0).clamp(1.0, 10.0)
}

pub fn fsrs_retrievability(elapsed_days: f64, stability: f64) -> f64 {
    (1.0 + FSRS_FACTOR * elapsed_days / stability).powf(FSRS_DECAY)
}

pub fn fsrs_interval_days(stability: f64) -> f64 {
    let raw = stability / FSRS_FACTOR * (FSRS_DESIRED_RETENTION.powf(1.0 / FSRS_DECAY) - 1.0);
    raw.round().clamp(1.0, FSRS_MAX_INTERVAL_DAYS)
}

fn fsrs_next_difficulty(d: f64, g: f64) -> f64 {
    let delta = -FSRS_W[6] * (g - 3.0);
    let damped = d + delta * (10.0 - d) / 9.0;
    (FSRS_W[7] * fsrs_init_difficulty(4.0) + (1.0 - FSRS_W[7]) * damped).clamp(1.0, 10.0)
}

fn fsrs_recall_stability(d: f64, s: f64, r: f64, rating: FsrsRating) -> f64 {
    let hard = if rating == FsrsRating::Hard { FSRS_W[15] } else { 1.0 };
    let easy = if rating == FsrsRating::Easy { FSRS_W[16] } else { 1.0 };
    s * (FSRS_W[8].exp()
        * (11.0 - d)
        * s.powf(-FSRS_W[9])
        * ((FSRS_W[10] * (1.0 - r)).exp() - 1.0)
        * hard
        * easy
        + 1.0)
}

fn fsrs_forget_stability(d: f64, s: f64, r: f64) -> f64 {
    let sf = FSRS_W[11]
        * d.powf(-FSRS_W[12])
        * ((s + 1.0).powf(FSRS_W[13]) - 1.0)
        * (FSRS_W[14] * (1.0 - r)).exp();
    sf.min(s)
}

fn fsrs_short_term_stability(s: f64, g: f64) -> f64 {
    s * (FSRS_W[17] * (g - 3.0 + FSRS_W[18])).exp()
}

/// Applies one review to a card (or creates it) and schedules the next due time.
pub fn fsrs_review(card: Option<&FsrsCard>, problem_id: &str, rating: FsrsRating, now: DateTime<Utc>) -> FsrsCard {
    let g = rating as i64 as f64;
    let (stability, difficulty, reps, lapses) = match card {
        None => (
            FSRS_W[(rating as usize) - 1],
            fsrs_init_difficulty(g),
            1,
            i64::from(rating == FsrsRating::Again),
        ),
        Some(c) => {
            let elapsed = ((now - c.last_review).num_seconds().max(0) as f64 / 86_400.0).min(FSRS_MAX_ELAPSED_DAYS);
            // A corrupt row restarts from the initial values instead of poisoning every later review.
            let sound = |v: f64, fallback: f64| if v.is_finite() && v > 0.0 { v } else { fallback };
            let c = &FsrsCard {
                stability: sound(c.stability, FSRS_W[(rating as usize) - 1]),
                difficulty: sound(c.difficulty, fsrs_init_difficulty(g)).clamp(1.0, 10.0),
                ..c.clone()
            };
            let d = fsrs_next_difficulty(c.difficulty, g);
            let s = if elapsed < 1.0 {
                fsrs_short_term_stability(c.stability, g)
            } else {
                let r = fsrs_retrievability(elapsed, c.stability);
                if rating == FsrsRating::Again {
                    fsrs_forget_stability(c.difficulty, c.stability, r)
                } else {
                    fsrs_recall_stability(c.difficulty, c.stability, r, rating)
                }
            };
            (
                s.clamp(0.01, FSRS_MAX_INTERVAL_DAYS),
                d,
                c.reps + 1,
                c.lapses + i64::from(rating == FsrsRating::Again),
            )
        }
    };
    let due = if rating == FsrsRating::Again {
        now + Duration::minutes(FSRS_RELEARN_MINUTES)
    } else {
        now + Duration::seconds((fsrs_interval_days(stability) * 86_400.0) as i64)
    };
    FsrsCard {
        problem_id: problem_id.to_string(),
        stability,
        difficulty,
        due,
        last_review: now,
        reps,
        lapses,
    }
}

// ───────────────────────────── Next-problem selection ─────────────────────────────

pub struct SelectionInput<'a> {
    pub problems: &'a [ProblemRecord],
    pub nodes: &'a [SkillNodeData],
    /// Problem ids with at least one passing solve.
    pub solved: &'a HashSet<String>,
    pub hidden_elo: f64,
    pub placement_elo: Option<i64>,
    /// FSRS cards (any order); due ones are reviewed first.
    pub cards: &'a [FsrsCard],
    pub now: DateTime<Utc>,
    pub skill_id: Option<&'a str>,
    pub skip_attempt: bool,
    pub placement_pending: bool,
    /// Most recently served problem; avoided when an alternative exists.
    pub last_problem_id: Option<&'a str>,
    /// FsrsDue problems served back to back just before this pick.
    pub recent_due_streak: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Selection {
    pub index: usize,
    pub reason: NextProblemReason,
    pub skill_id: Option<String>,
    pub skip_attempt: bool,
}

fn nearest<'p>(cands: impl Iterator<Item = (usize, &'p ProblemRecord)>, target: f64, avoid: Option<&str>) -> Option<usize> {
    let mut all: Vec<(usize, &ProblemRecord)> = cands.collect();
    if all.len() > 1 {
        if let Some(a) = avoid {
            all.retain(|(_, p)| p.id != a);
        }
    }
    all.into_iter()
        .min_by(|(_, a), (_, b)| {
            let da = (a.elo as f64 - target).abs();
            let db = (b.elo as f64 - target).abs();
            da.total_cmp(&db).then(a.elo.cmp(&b.elo)).then(a.id.cmp(&b.id))
        })
        .map(|(i, _)| i)
}

/// Median Elo of the problems tagged with `skill` (mean of the middle pair when even).
pub fn skill_median_elo(problems: &[ProblemRecord], skill: &str) -> Option<f64> {
    let mut elos: Vec<i64> = problems.iter().filter(|p| p.skills.iter().any(|s| s == skill)).map(|p| p.elo).collect();
    if elos.is_empty() {
        return None;
    }
    elos.sort_unstable();
    let n = elos.len();
    Some(if n % 2 == 1 {
        elos[n / 2] as f64
    } else {
        (elos[n / 2 - 1] + elos[n / 2]) as f64 / 2.0
    })
}

/// A problem is reachable when every tagged skill is unlocked (or better), or sits at or
/// below the learner's placement band. Skills absent from the tree never gate.
fn reachable(p: &ProblemRecord, states: &HashMap<&str, (SkillState, i64)>, placement: i64) -> bool {
    p.skills.iter().all(|s| match states.get(s.as_str()) {
        None => true,
        Some((SkillState::Locked, min_elo)) => *min_elo <= placement,
        Some(_) => true,
    })
}

pub fn select_next(input: &SelectionInput<'_>) -> Result<Selection, String> {
    let problems = input.problems;
    if problems.is_empty() {
        return Err("the active problem pack is empty".into());
    }
    let avoid = input.last_problem_id;
    let hidden = input.hidden_elo;

    if let Some(skill) = input.skill_id {
        let node = input.nodes.iter().find(|n| n.id == skill).ok_or_else(|| format!("unknown skill: {skill}"))?;
        let tagged = || problems.iter().enumerate().filter(move |(_, p)| p.skills.iter().any(|s| s == skill));
        if tagged().next().is_none() {
            return Err(format!("no problems are tagged with skill {skill}"));
        }
        if input.skip_attempt {
            let median = skill_median_elo(problems, skill).unwrap_or(hidden);
            let target = hidden.max(median);
            let above = || tagged().filter(move |(_, p)| p.elo as f64 >= median);
            let idx = nearest(above().filter(|(_, p)| !input.solved.contains(&p.id)), target, avoid)
                .or_else(|| nearest(above(), target, avoid))
                .ok_or_else(|| format!("no skip problem available for {skill}"))?;
            return Ok(Selection { index: idx, reason: NextProblemReason::SkillSkip, skill_id: Some(skill.into()), skip_attempt: true });
        }
        // Explicit grinding requires a reached skill; a locked one may only be attempted
        // through skill-skip, regardless of whether min_elo <= placement_elo.
        if node.state == SkillState::Locked {
            return Err(format!("skill {skill} is locked; attempt a skill-skip to unlock it"));
        }
        let idx = nearest(tagged().filter(|(_, p)| !input.solved.contains(&p.id)), hidden, avoid)
            .or_else(|| nearest(tagged(), hidden, avoid))
            .ok_or_else(|| format!("no problem available for {skill}"))?;
        return Ok(Selection { index: idx, reason: NextProblemReason::SkillGrind, skill_id: Some(skill.into()), skip_attempt: false });
    }
    if input.skip_attempt {
        return Err("skipAttempt requires a skillId".into());
    }

    let states: HashMap<&str, (SkillState, i64)> =
        input.nodes.iter().map(|n| (n.id.as_str(), (n.state, n.min_elo))).collect();
    let placement = input.placement_elo.unwrap_or(ELO_FLOOR);
    let by_id: BTreeMap<&str, usize> = problems.iter().enumerate().map(|(i, p)| (p.id.as_str(), i)).collect();

    if input.placement_pending {
        let target = placement as f64;
        let pool = || problems.iter().enumerate().filter(|(_, p)| !input.solved.contains(&p.id));
        if let Some(idx) = nearest(pool().filter(|(_, p)| reachable(p, &states, placement)), target, avoid)
            .or_else(|| nearest(pool(), target, avoid))
        {
            return Ok(Selection { index: idx, reason: NextProblemReason::Placement, skill_id: None, skip_attempt: false });
        }
    }

    let mut due: Vec<&FsrsCard> = input
        .cards
        .iter()
        .filter(|c| c.due <= input.now && by_id.contains_key(c.problem_id.as_str()))
        .collect();
    due.sort_by(|a, b| a.due.cmp(&b.due).then(a.problem_id.cmp(&b.problem_id)));
    if due.len() > 1 {
        if let Some(a) = avoid {
            due.retain(|c| c.problem_id != a);
        }
    }
    let interleave = input.recent_due_streak >= DUE_STREAK_CAP && problems.iter().any(|p| !input.solved.contains(&p.id));
    if let Some(card) = due.first().filter(|_| !interleave) {
        return Ok(Selection {
            index: by_id[card.problem_id.as_str()],
            reason: NextProblemReason::FsrsDue,
            skill_id: None,
            skip_attempt: false,
        });
    }

    let target = hidden + ADAPTIVE_STRETCH;
    let unsolved = || problems.iter().enumerate().filter(|(_, p)| !input.solved.contains(&p.id));
    let idx = nearest(unsolved().filter(|(_, p)| reachable(p, &states, placement)), target, avoid)
        .or_else(|| nearest(unsolved(), target, avoid))
        .or_else(|| nearest(problems.iter().enumerate(), target, avoid))
        .ok_or_else(|| "no problem available".to_string())?;
    Ok(Selection { index: idx, reason: NextProblemReason::Adaptive, skill_id: None, skip_attempt: false })
}

// ───────────────────────────── Tests ─────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts::{BadgesFile, SkillTreeFile, BADGES_JSON, SKILL_TREE_JSON};

    fn s(id: &str, elo: i64, grade: Grade, skip: bool) -> RatedSolve {
        RatedSolve { problem_id: id.into(), problem_elo: elo, grade, skip_attempt: skip, assisted: false }
    }

    fn tree() -> Vec<SkillTreeNodeDef> {
        serde_json::from_str::<SkillTreeFile>(SKILL_TREE_JSON).unwrap().nodes
    }

    #[test]
    fn title_thresholds() {
        assert_eq!(title_for(0), EloTitle::Novice);
        assert_eq!(title_for(400), EloTitle::Novice);
        assert_eq!(title_for(799), EloTitle::Novice);
        assert_eq!(title_for(800), EloTitle::Apprentice);
        assert_eq!(title_for(1199), EloTitle::Apprentice);
        assert_eq!(title_for(1200), EloTitle::Practitioner);
        assert_eq!(title_for(1600), EloTitle::Specialist);
        assert_eq!(title_for(1899), EloTitle::Specialist);
        assert_eq!(title_for(1900), EloTitle::CM);
        assert_eq!(title_for(2100), EloTitle::Master);
        assert_eq!(title_for(2300), EloTitle::IM);
        assert_eq!(title_for(2499), EloTitle::IM);
        assert_eq!(title_for(2500), EloTitle::GM);
        assert_eq!(title_for(3200), EloTitle::GM);
    }

    #[test]
    fn empty_history_is_floor_and_provisional() {
        let r = compute_rating(None, &[]);
        assert_eq!(r.elo, 400);
        assert_eq!(r.display_elo, "400?");
        assert!(r.provisional);
        assert_eq!(r.provisional_solves_left, 2);
        assert_eq!(r.total_solves, 0);
    }

    /// Hand-computed from the elo.ts formula:
    /// credits: p1 = max(1200+50, 1200) = 1250, p2 = 1000+50+50 = 1100, p3 = 900+50 = 950,
    /// p4 = 860, p5 (fail) ignored, pad 400.
    /// perf = 1250·.35 + 1100·.25 + 950·.18 + 860·.12 + 400·.10
    ///      = 437.5 + 275 + 171 + 103.2 + 40 = 1026.7 → 1027.
    #[test]
    fn parity_fixed_vector() {
        let solves = vec![
            s("p1", 1200, Grade::Easy, false),
            s("p2", 1000, Grade::Easy, true),
            s("p3", 900, Grade::Easy, false),
            s("p4", 860, Grade::Hard, false),
            s("p1", 1200, Grade::Hard, false),
            s("p5", 2000, Grade::Fail, false),
        ];
        let r = compute_rating(None, &solves);
        assert_eq!(r.elo, 1027);
        assert_eq!(r.display_elo, "1027");
        assert_eq!(r.title, EloTitle::Apprentice);
        assert!(!r.provisional);
        assert_eq!(r.provisional_solves_left, 0);
        assert_eq!(r.peak_elo, 1027);
        assert_eq!(r.total_solves, 4);
        assert_eq!(r.placement_elo, None);
        assert_eq!(credit_for(&s("x", 700, Grade::Hard, true)), 750);
        assert_eq!(credit_for(&s("x", 700, Grade::Easy, true)), 800);
        // An ordinary pass earns no easy bonus; only an explicit Easy adds 50.
        assert_eq!(credit_for(&s("x", 700, Grade::Hard, false)), 700);
        assert_eq!(credit_for(&s("x", 700, Grade::Easy, false)), 750);
    }

    #[test]
    fn monotonic_on_fail_and_hard() {
        let mut solves = Vec::new();
        let mut last = compute_rating(Some(800), &solves).elo;
        let seq = [
            ("a", 900, Grade::Easy, false),
            ("a", 900, Grade::Fail, false),
            ("a", 900, Grade::Hard, false),
            ("b", 500, Grade::Hard, false),
            ("c", 1500, Grade::Fail, false),
            ("d", 1300, Grade::Hard, true),
            ("d", 1300, Grade::Fail, false),
            ("e", 420, Grade::Hard, false),
            ("f", 450, Grade::Hard, false),
            ("g", 430, Grade::Hard, false),
            ("h", 410, Grade::Hard, false),
        ];
        for (id, elo, g, skip) in seq {
            solves.push(s(id, elo, g, skip));
            let r = compute_rating(Some(800), &solves);
            assert!(r.elo >= last, "elo dropped from {last} to {} after {id}/{g:?}", r.elo);
            assert!(r.elo >= 800);
            last = r.elo;
        }
    }

    /// Long pseudo-random history above a floor of 800: no append may ever lower the rating.
    #[test]
    fn never_decreases_over_long_random_history() {
        for seed in 1..=20u64 {
            let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
            let mut next = |n: u64| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state % n
            };
            let mut solves = Vec::new();
            let mut last = compute_rating(Some(800), &solves).elo;
            assert_eq!(last, 800);
            for step in 0..400 {
                let grade = [Grade::Easy, Grade::Hard, Grade::Fail][next(3) as usize];
                let elo = 400 + next(2101) as i64;
                solves.push(s(&format!("p{}", next(200)), elo, grade, next(5) == 0));
                let r = compute_rating(Some(800), &solves);
                assert!(r.elo >= last, "seed {seed} step {step}: {last} -> {} after {:?}", r.elo, solves.last());
                last = r.elo;
            }
        }
    }

    /// credits with floor 800: 1000, and 500 clamped to 800, padded with 800.
    /// perf = 1000*.35 + 800*.65 = 870. Unclamped, the 500 would have given 795 -> 800.
    #[test]
    fn below_floor_solve_does_not_displace_padding() {
        let mut solves = vec![s("a", 1000, Grade::Hard, false)];
        assert_eq!(compute_rating(Some(800), &solves).elo, 870);
        solves.push(s("b", 500, Grade::Hard, false));
        assert_eq!(compute_rating(Some(800), &solves).elo, 870);
    }

    #[test]
    fn provisional_locks_after_two_in_band_solves() {
        let mut solves = vec![];
        let r = compute_rating(Some(1200), &solves);
        assert_eq!(r.display_elo, "1200?");
        assert_eq!(r.provisional_solves_left, 2);
        // 900 < 1200 - 200 → out of band
        solves.push(s("low", 900, Grade::Easy, false));
        assert_eq!(compute_rating(Some(1200), &solves).provisional_solves_left, 2);
        // a fail never counts
        solves.push(s("x", 1300, Grade::Fail, false));
        assert_eq!(compute_rating(Some(1200), &solves).provisional_solves_left, 2);
        solves.push(s("b1", 1000, Grade::Hard, false));
        let r = compute_rating(Some(1200), &solves);
        assert_eq!(r.provisional_solves_left, 1);
        assert_eq!(r.display_elo, "1200?");
        // re-solving the same problem does not count twice
        solves.push(s("b1", 1000, Grade::Easy, false));
        assert_eq!(compute_rating(Some(1200), &solves).provisional_solves_left, 1);
        solves.push(s("b2", 1100, Grade::Hard, false));
        let r = compute_rating(Some(1200), &solves);
        assert!(!r.provisional);
        assert_eq!(r.provisional_solves_left, 0);
        assert_eq!(r.elo, 1200);
        assert_eq!(r.display_elo, "1200");
        assert_eq!(r.title, EloTitle::Practitioner);
    }

    #[test]
    fn skip_transition_practices_target_and_ancestors() {
        let defs = tree();
        let target = defs.iter().max_by_key(|d| (d.tier, d.id.clone())).unwrap().clone();
        let ancestors = ancestors_of(&defs, &target.id);
        assert!(!ancestors.is_empty());
        let before = derive_skill_nodes(&defs, &HashMap::new(), std::iter::empty::<&String>());
        assert_eq!(before.iter().find(|n| n.id == target.id).unwrap().state, SkillState::Locked);

        let skipped = vec![target.id.clone()];
        let after = derive_skill_nodes(&defs, &HashMap::new(), skipped.iter());
        let get = |id: &str| after.iter().find(|n| n.id == id).unwrap();
        assert_eq!(get(&target.id).state, SkillState::Practiced);
        for a in &ancestors {
            assert_eq!(get(a).state, SkillState::Practiced, "ancestor {a}");
        }
        // direct dependents whose prereqs are now all practiced become unlocked
        let practiced: HashSet<String> = ancestors.iter().cloned().chain([target.id.clone()]).collect();
        for d in &defs {
            if !practiced.contains(&d.id) && d.prereqs.iter().all(|p| practiced.contains(p)) {
                assert_eq!(get(&d.id).state, SkillState::Unlocked, "{}", d.id);
            }
        }
    }

    #[test]
    fn skill_states_and_mastery() {
        let defs = tree();
        let root = defs.iter().find(|d| d.prereqs.is_empty()).unwrap();
        let mut counts = HashMap::new();
        let nodes = derive_skill_nodes(&defs, &counts, std::iter::empty::<&String>());
        assert_eq!(nodes.iter().find(|n| n.id == root.id).unwrap().state, SkillState::Unlocked);
        counts.insert(root.id.clone(), mastery_target(root.problem_count));
        let nodes = derive_skill_nodes(&defs, &counts, std::iter::empty::<&String>());
        let n = nodes.iter().find(|n| n.id == root.id).unwrap();
        assert_eq!(n.state, SkillState::Mastered);
        assert_eq!(n.xp, 1.0);
        assert_eq!(mastery_target(0), 1);
        assert_eq!(mastery_target(2), 2);
        assert_eq!(mastery_target(40), 3);
    }

    #[test]
    fn streak_days() {
        let days = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let now = "2026-03-10T12:00:00Z";
        assert_eq!(compute_streak_days(&days(&[]), now), 0);
        assert_eq!(compute_streak_days(&days(&["2026-03-10T01:00:00Z", "2026-03-09T23:00:00Z", "2026-03-08T00:00:00Z"]), now), 3);
        assert_eq!(compute_streak_days(&days(&["2026-03-09T01:00:00Z", "2026-03-08T00:00:00Z"]), now), 2);
        assert_eq!(compute_streak_days(&days(&["2026-03-08T01:00:00Z"]), now), 0);
        assert_eq!(compute_streak_days(&days(&["2026-03-01T01:00:00Z", "2026-02-28T01:00:00Z"]), "2026-03-01T05:00:00Z"), 2);
    }

    #[test]
    fn badges_evaluate() {
        let defs = serde_json::from_str::<BadgesFile>(BADGES_JSON).unwrap().badges;
        let stats = BadgeStats {
            total_solves: 0,
            solves_by_mode: SolvesByMode::default(),
            mastered_count: 0,
            peak_elo: 400,
            streak_days: 0,
            peak_streak_days: 0,
            provisional: true,
            skill_count: 59,
        };
        let out = evaluate_badges(&defs, &stats, &HashMap::new());
        assert_eq!(out.len(), defs.len());
        for (b, d) in out.iter().zip(&defs) {
            if d.kind == BadgeKind::Elo && d.threshold <= 400 {
                assert!(b.earned);
            } else if d.threshold > 0 {
                assert!(!b.earned || d.threshold <= 0);
                assert!(b.progress >= 0.0 && b.progress <= 1.0);
            }
        }
        let mut prior = HashMap::new();
        prior.insert(defs[0].id.clone(), "2026-01-01T00:00:00Z".to_string());
        let out = evaluate_badges(&defs, &stats, &prior);
        assert!(out[0].earned);
        assert_eq!(out[0].earned_at.as_deref(), Some("2026-01-01T00:00:00Z"));
        assert_eq!(out[0].progress, 1.0);
    }

    #[test]
    fn assisted_solves_count_but_earn_nothing() {
        let assisted = |id: &str| RatedSolve { assisted: true, ..s(id, 1500, Grade::Easy, true) };
        let mut solves = vec![assisted("a"), assisted("b"), assisted("a")];
        let r = compute_rating(Some(800), &solves);
        assert_eq!((r.elo, r.provisional_solves_left, r.total_solves), (800, 2, 2));
        // A solo rematch earns the credit without adding a second solve.
        solves.push(s("a", 1500, Grade::Easy, false));
        let r = compute_rating(Some(800), &solves);
        assert!(r.elo > 800);
        assert_eq!((r.provisional_solves_left, r.total_solves), (1, 2));
    }

    #[test]
    fn badge_gates() {
        let defs = serde_json::from_str::<BadgesFile>(BADGES_JSON).unwrap().badges;
        let mut stats = BadgeStats {
            total_solves: 0,
            solves_by_mode: SolvesByMode::default(),
            mastered_count: 0,
            peak_elo: 1900,
            streak_days: 0,
            peak_streak_days: 7,
            provisional: true,
            skill_count: 59,
        };
        let earned = |st: &BadgeStats, id: &str| {
            evaluate_badges(&defs, st, &HashMap::new()).into_iter().find(|b| b.id == id).unwrap().earned
        };
        assert!(!earned(&stats, "elo-1200"));
        assert!(earned(&stats, "streak-7"));
        assert!(!earned(&stats, "mastery-all"));
        stats.provisional = false;
        assert!(earned(&stats, "elo-1900"));
        stats.mastered_count = 59;
        assert!(earned(&stats, "mastery-all"));
        stats.skill_count = 60;
        assert!(!earned(&stats, "mastery-all"));
    }

    #[test]
    fn peak_streak_and_malformed_dates() {
        let days = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let hist = days(&["2026-01-31T09:00:00Z", "2026-02-01T09:00:00Z", "2026-02-02T09:00:00Z", "2026-02-02T10:00:00Z", "2026-03-01T00:00:00Z", "junk", "2026-02-30T00:00:00Z"]);
        assert_eq!(compute_peak_streak_days(&hist), 3);
        assert_eq!(compute_peak_streak_days(&[]), 0);
        assert_eq!(compute_streak_days(&hist, "not-a-date"), 0);
        assert_eq!(compute_streak_days(&hist, ""), 0);
    }

    #[test]
    fn fsrs_recovers_from_corrupt_cards() {
        let now = Utc::now();
        for bad in [f64::NAN, f64::INFINITY, 0.0, -3.0] {
            let card = FsrsCard { problem_id: "p".into(), stability: bad, difficulty: bad, due: now, last_review: now - Duration::days(4000), reps: 3, lapses: 0 };
            let next = fsrs_review(Some(&card), "p", FsrsRating::Good, now);
            assert!(next.stability.is_finite() && next.stability > 0.0);
            assert!((1.0..=10.0).contains(&next.difficulty));
            assert!(next.due > now);
        }
    }

    #[test]
    fn hidden_elo_moves_both_ways() {
        let up = update_hidden_elo(1000.0, 1000, Grade::Easy, true);
        assert!((up - 1032.0).abs() < 1e-9);
        let hard = update_hidden_elo(1000.0, 1000, Grade::Hard, false);
        assert!((hard - 1008.0).abs() < 1e-9);
        let down = update_hidden_elo(1000.0, 1000, Grade::Fail, false);
        assert!((down - 984.0).abs() < 1e-9);
        assert!(update_hidden_elo(1000.0, 1400, Grade::Fail, true) < 1000.0);
    }

    #[test]
    fn fsrs_schedules_and_lapses() {
        let now = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        let c = fsrs_review(None, "p", FsrsRating::Good, now);
        assert!((c.stability - FSRS_W[2]).abs() < 1e-12);
        assert_eq!(fsrs_interval_days(c.stability), 3.0);
        assert_eq!(c.due, now + Duration::days(3));
        let later = c.due;
        let c2 = fsrs_review(Some(&c), "p", FsrsRating::Good, later);
        assert!(c2.stability > c.stability);
        assert!(c2.due > later + Duration::days(3));
        let c3 = fsrs_review(Some(&c2), "p", FsrsRating::Again, c2.due);
        assert!(c3.stability < c2.stability);
        assert_eq!(c3.lapses, 1);
        assert_eq!(c3.due, c2.due + Duration::minutes(FSRS_RELEARN_MINUTES));
        assert!(c3.difficulty > c2.difficulty);
        assert_eq!(FsrsRating::from(Grade::Hard), FsrsRating::Hard);
        assert_eq!(FsrsRating::from(Grade::Easy), FsrsRating::Good);
        let hard_pass = fsrs_review(None, "p", FsrsRating::Hard, now);
        assert!((hard_pass.stability - FSRS_W[1]).abs() < 1e-12);
        assert_eq!(fsrs_interval_days(hard_pass.stability), 1.0);
        assert!(hard_pass.stability < c.stability);
        assert_eq!(hard_pass.due, now + Duration::days(1));
        assert!((fsrs_retrievability(c.stability, c.stability) - 0.9).abs() < 1e-9);
    }

    fn prob(id: &str, elo: i64, skills: &[&str]) -> ProblemRecord {
        ProblemRecord {
            id: id.into(),
            slug: id.into(),
            title: id.into(),
            elo,
            mode: ProblemMode::Build,
            estimated_minutes: 5,
            skills: skills.iter().map(|s| s.to_string()).collect(),
            prompt_md: String::new(),
            starter_code: String::new(),
            tests_py: String::new(),
            hints: vec![],
            reference_solution: None,
        }
    }

    #[test]
    fn selection_paths() {
        let defs = tree();
        let root = defs.iter().find(|d| d.prereqs.is_empty()).unwrap().id.clone();
        // Deepest skill a 1900 placement reaches: its first problem is rated 1800 or lower.
        let deep = defs.iter().filter(|d| d.min_elo <= 1800).max_by_key(|d| (d.tier, d.id.clone())).unwrap().id.clone();
        let problems = vec![
            prob("a", 400, &[&root]),
            prob("b", 600, &[&root]),
            prob("c", 900, &[&root]),
            prob("d", 1800, &[&deep]),
            prob("e", 2000, &[&deep]),
        ];
        let nodes = derive_skill_nodes(&defs, &HashMap::new(), std::iter::empty::<&String>());
        let solved = HashSet::new();
        let now = Utc::now();
        let base = SelectionInput {
            problems: &problems,
            nodes: &nodes,
            solved: &solved,
            hidden_elo: 500.0,
            placement_elo: None,
            cards: &[],
            now,
            skill_id: None,
            skip_attempt: false,
            placement_pending: false,
            last_problem_id: None,
            recent_due_streak: 0,
        };
        let adaptive = select_next(&base).unwrap();
        assert_eq!(adaptive.reason, NextProblemReason::Adaptive);
        assert_eq!(problems[adaptive.index].id, "b"); // nearest 550 among reachable

        let placed = select_next(&SelectionInput { placement_elo: Some(1900), placement_pending: true, ..base }).unwrap();
        assert_eq!(placed.reason, NextProblemReason::Placement);
        assert_eq!(problems[placed.index].id, "d");

        let card = FsrsCard {
            problem_id: "c".into(),
            stability: 1.0,
            difficulty: 5.0,
            due: now - Duration::hours(1),
            last_review: now - Duration::days(2),
            reps: 1,
            lapses: 0,
        };
        let cards = [card];
        let due = select_next(&SelectionInput { cards: &cards, ..base }).unwrap();
        assert_eq!(due.reason, NextProblemReason::FsrsDue);
        assert_eq!(problems[due.index].id, "c");
        let rest = select_next(&SelectionInput { cards: &cards, recent_due_streak: DUE_STREAK_CAP, ..base }).unwrap();
        assert_eq!(rest.reason, NextProblemReason::Adaptive);

        // Grinding requires a reached skill; unlock `deep` by practicing its prerequisites.
        let deep_def = defs.iter().find(|d| d.id == deep).unwrap();
        let mut counts = HashMap::new();
        for prereq in &deep_def.prereqs {
            counts.insert(prereq.clone(), 1);
        }
        let unlocked_nodes = derive_skill_nodes(&defs, &counts, std::iter::empty::<&String>());
        assert_eq!(unlocked_nodes.iter().find(|n| n.id == deep).unwrap().state, SkillState::Unlocked);
        let grind = select_next(&SelectionInput { nodes: &unlocked_nodes, skill_id: Some(&deep), ..base }).unwrap();
        assert_eq!(grind.reason, NextProblemReason::SkillGrind);
        assert_eq!(problems[grind.index].id, "d");

        let skip = select_next(&SelectionInput { skill_id: Some(&root), skip_attempt: true, ..base }).unwrap();
        assert_eq!(skip.reason, NextProblemReason::SkillSkip);
        assert!(skip.skip_attempt);
        assert!(problems[skip.index].elo >= 600); // median of 400/600/900

        assert!(select_next(&SelectionInput { skip_attempt: true, ..base }).is_err());
        assert!(select_next(&SelectionInput { skill_id: Some("nope"), ..base }).is_err());
    }

    #[test]
    fn locked_skill_grind_is_rejected_even_when_min_elo_is_reachable() {
        let defs = tree();
        let nodes = derive_skill_nodes(&defs, &HashMap::new(), std::iter::empty::<&String>());
        let locked_low = defs.iter().find(|d| d.id == "arithmetic-math").unwrap();
        assert!(locked_low.min_elo <= 800, "test assumes min_elo <= placement");
        assert_eq!(nodes.iter().find(|n| n.id == locked_low.id).unwrap().state, SkillState::Locked);
        assert_eq!(nodes.iter().find(|n| n.id == "regex-matching").unwrap().state, SkillState::Locked);

        let problems = vec![
            prob("root", 450, &["variables-types"]),
            prob("math", 450, &["arithmetic-math"]),
            prob("regex", 1231, &["regex-matching"]),
        ];
        let solved = HashSet::new();
        let now = Utc::now();
        let base = SelectionInput {
            problems: &problems,
            nodes: &nodes,
            solved: &solved,
            hidden_elo: 500.0,
            placement_elo: Some(800),
            cards: &[],
            now,
            skill_id: None,
            skip_attempt: false,
            placement_pending: false,
            last_problem_id: None,
            recent_due_streak: 0,
        };

        // min_elo (400) <= placement (800), yet the skill is locked.
        let err = select_next(&SelectionInput { skill_id: Some("arithmetic-math"), ..base }).unwrap_err();
        assert!(err.contains("locked"), "{err}");
        // min_elo (1231) > placement (800) is rejected too.
        let err = select_next(&SelectionInput { skill_id: Some("regex-matching"), ..base }).unwrap_err();
        assert!(err.contains("locked"), "{err}");

        // A locked skill may still be attempted through skill-skip.
        let skip = select_next(&SelectionInput { skill_id: Some("arithmetic-math"), skip_attempt: true, ..base }).unwrap();
        assert_eq!(skip.reason, NextProblemReason::SkillSkip);
        assert!(skip.skip_attempt);
        assert_eq!(problems[skip.index].id, "math");

        // Grinding an unlocked skill still works.
        let grind = select_next(&SelectionInput { skill_id: Some("variables-types"), ..base }).unwrap();
        assert_eq!(grind.reason, NextProblemReason::SkillGrind);
        assert!(!grind.skip_attempt);
        assert_eq!(problems[grind.index].id, "root");
    }
}
