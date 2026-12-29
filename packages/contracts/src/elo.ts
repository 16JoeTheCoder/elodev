/**
 * Shared deterministic rating / skill / badge rules.
 * MIRRORED 1:1 in apps/desktop/src-tauri/src/elo_engine.rs — change both or neither.
 *
 * VISIBLE ELO (monotonic, history-derived):
 *   floor     = placementElo ?? 400
 *   credit(p) = max(floor, problem.elo + (grade == "easy" ? 50 : 0) + (skipAttempt ? 50 : 0))
 *               (clamped so a solve below the floor can never displace floor padding and lower perf)
 *   per problem keep only the MAX credit (dedupe by problemId; "fail" never contributes)
 *   top5      = credits sorted desc, padded with `floor` to length 5
 *   perf      = round(Σ top5[i] * W[i]),  W = [0.35, 0.25, 0.18, 0.12, 0.10]
 *   elo       = max(floor, perf)            → can never drop: credits only accumulate.
 * PROVISIONAL:
 *   totalSolves = #distinct passed problems (assisted ones included)
 *   An assisted solve earns no credit and never counts toward inBand.
 *   inBand    = #distinct passed problems with elo >= (placementElo ?? 400) - 200
 *   provisionalSolvesLeft = max(0, 2 - inBand); provisional = left > 0
 */
import type {
  BadgeData,
  BadgeDef,
  EloTitle,
  Grade,
  ProblemMode,
  SkillNodeData,
  SkillState,
  SkillTreeNodeDef,
  UserRatingState,
} from "./types";
import { ELO_FLOOR, ELO_TITLE_THRESHOLDS, PROVISIONAL_BAND_SLACK, PROVISIONAL_SOLVES } from "./types";

export const TOP_WEIGHTS = [0.35, 0.25, 0.18, 0.12, 0.1] as const;
export const EASY_BONUS = 50;
export const SKIP_BONUS = 50;
export const MASTERY_TARGET_MAX = 3;

export function titleFor(elo: number): EloTitle {
  let t: EloTitle = "Novice";
  for (const [title, min] of ELO_TITLE_THRESHOLDS) if (elo >= min) t = title;
  return t;
}

export function formatDisplayElo(elo: number, provisional: boolean): string {
  return provisional ? `${elo}?` : `${elo}`;
}

export interface RatedSolve {
  problemId: string;
  problemElo: number;
  grade: Grade;
  skipAttempt: boolean;
  assisted?: boolean;
}

export function creditFor(s: RatedSolve): number {
  return s.problemElo + (s.grade === "easy" ? EASY_BONUS : 0) + (s.skipAttempt ? SKIP_BONUS : 0);
}

export function computeRating(placementElo: number | null, solves: RatedSolve[]): UserRatingState {
  const floor = placementElo ?? ELO_FLOOR;
  const best = new Map<string, number>();
  const bandIds = new Set<string>();
  const solvedIds = new Set<string>();
  for (const s of solves) {
    if (s.grade === "fail") continue;
    solvedIds.add(s.problemId);
    if (s.assisted) continue;
    const c = Math.max(floor, creditFor(s));
    const prev = best.get(s.problemId);
    if (prev === undefined || c > prev) best.set(s.problemId, c);
    if (s.problemElo >= floor - PROVISIONAL_BAND_SLACK) bandIds.add(s.problemId);
  }
  const credits = [...best.values()].sort((a, b) => b - a).slice(0, TOP_WEIGHTS.length);
  while (credits.length < TOP_WEIGHTS.length) credits.push(floor);
  const perf = Math.round(credits.reduce((acc, c, i) => acc + c * TOP_WEIGHTS[i]!, 0));
  const elo = Math.max(floor, perf, ELO_FLOOR);
  const provisionalSolvesLeft = Math.max(0, PROVISIONAL_SOLVES - bandIds.size);
  const provisional = provisionalSolvesLeft > 0;
  return {
    elo,
    displayElo: formatDisplayElo(elo, provisional),
    title: titleFor(elo),
    provisional,
    provisionalSolvesLeft,
    placementElo,
    peakElo: elo,
    totalSolves: solvedIds.size,
  };
}

// ───────────────────────────── Skills ─────────────────────────────

export function masteryTarget(problemCount: number): number {
  return Math.max(1, Math.min(MASTERY_TARGET_MAX, problemCount));
}

/** All transitive prerequisites of `id` (excluding id). */
export function ancestorsOf(defs: SkillTreeNodeDef[], id: string): Set<string> {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const out = new Set<string>();
  const stack = [...(byId.get(id)?.prereqs ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    stack.push(...(byId.get(cur)?.prereqs ?? []));
  }
  return out;
}

/**
 * solvedCounts: skillId → # DISTINCT passed problems tagged with that skill.
 * skippedSkills: skills whose skill-skip attempt was PASSED (target + all ancestors become ≥ practiced).
 */
export function deriveSkillNodes(
  defs: SkillTreeNodeDef[],
  solvedCounts: Record<string, number>,
  skippedSkills: Iterable<string>,
): SkillNodeData[] {
  const practiced = new Set<string>();
  for (const [k, v] of Object.entries(solvedCounts)) if (v > 0) practiced.add(k);
  for (const s of skippedSkills) {
    practiced.add(s);
    for (const a of ancestorsOf(defs, s)) practiced.add(a);
  }
  return defs.map((d) => {
    const solved = solvedCounts[d.id] ?? 0;
    const target = masteryTarget(d.problemCount);
    let state: SkillState;
    if (solved >= target) state = "mastered";
    else if (practiced.has(d.id)) state = "practiced";
    else if (d.prereqs.every((p) => practiced.has(p) || (solvedCounts[p] ?? 0) > 0)) state = "unlocked";
    else state = "locked";
    return {
      id: d.id,
      label: d.label,
      prereqs: d.prereqs,
      tier: d.tier,
      minElo: d.minElo,
      state,
      xp: Math.min(1, solved / target),
      solvedCount: solved,
      problemCount: d.problemCount,
    };
  });
}

// ───────────────────────────── Streak & badges ─────────────────────────────

const DAY_MS = 86_400_000;

/** Epoch ms of the UTC day an ISO timestamp starts with, or null when it is not a real calendar day. */
function utcDay(iso: string): number | null {
  const day = iso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day ? null : ms;
}

/** Consecutive UTC days with ≥1 solve, ending today or yesterday (relative to nowIso). 0 when nowIso is malformed. */
export function computeStreakDays(solvedAtIso: string[], nowIso: string): number {
  const days = new Set(solvedAtIso.map(utcDay));
  const today = utcDay(nowIso);
  if (today === null) return 0;
  let cursor = today;
  if (!days.has(cursor)) cursor -= DAY_MS;
  let streak = 0;
  while (days.has(cursor)) {
    streak++;
    cursor -= DAY_MS;
  }
  return streak;
}

/** Longest run of consecutive UTC days with ≥1 solve anywhere in the history. */
export function computePeakStreakDays(solvedAtIso: string[]): number {
  const days = [...new Set(solvedAtIso.map(utcDay))].filter((d): d is number => d !== null).sort((a, b) => a - b);
  let peak = 0;
  let run = 0;
  days.forEach((d, i) => {
    run = i > 0 && d - days[i - 1]! === DAY_MS ? run + 1 : 1;
    if (run > peak) peak = run;
  });
  return peak;
}

export interface BadgeStats {
  totalSolves: number;
  solvesByMode: Record<ProblemMode, number>;
  masteredCount: number;
  peakElo: number;
  streakDays: number;
  /** Longest streak ever; streak badges use max(streakDays, peakStreakDays). */
  peakStreakDays: number;
  /** Elo badges cannot be earned from a provisional (placement-only) rating. */
  provisional: boolean;
  /** Skills in the active tree; the threshold of `dynamicThreshold: "skill_count"` badges. */
  skillCount: number;
}

export function evaluateBadges(
  defs: BadgeDef[],
  stats: BadgeStats,
  earnedAt: Record<string, string> = {},
): BadgeData[] {
  return defs.map((d) => {
    let value: number;
    switch (d.kind) {
      case "solves":
        value = stats.totalSolves;
        break;
      case "mode":
        value = d.mode ? stats.solvesByMode[d.mode] ?? 0 : 0;
        break;
      case "mastered":
        value = stats.masteredCount;
        break;
      case "elo":
        value = stats.provisional ? 0 : stats.peakElo;
        break;
      case "streak":
        value = Math.max(stats.streakDays, stats.peakStreakDays);
        break;
    }
    const threshold = d.dynamicThreshold === "skill_count" ? Math.max(1, stats.skillCount) : d.threshold;
    const earned = value >= threshold || earnedAt[d.id] !== undefined;
    return {
      id: d.id,
      label: d.label,
      description: d.description,
      tier: d.tier,
      earned,
      earnedAt: earned ? earnedAt[d.id] ?? null : null,
      progress: earned ? 1 : Math.max(0, Math.min(1, value / threshold)),
    };
  });
}
