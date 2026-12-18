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
}

export function creditFor(s: RatedSolve): number {
  return s.problemElo + (s.grade === "easy" ? EASY_BONUS : 0) + (s.skipAttempt ? SKIP_BONUS : 0);
}

export function computeRating(placementElo: number | null, solves: RatedSolve[]): UserRatingState {
  const floor = placementElo ?? ELO_FLOOR;
  const best = new Map<string, number>();
  const bandIds = new Set<string>();
  let totalSolves = 0;
  for (const s of solves) {
    if (s.grade === "fail") continue;
    totalSolves++;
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
    totalSolves,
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

/** Consecutive UTC days with ≥1 solve, ending today or yesterday (relative to nowIso). */
export function computeStreakDays(solvedAtIso: string[], nowIso: string): number {
  const days = new Set(solvedAtIso.map((s) => s.slice(0, 10)));
  const dayMs = 86_400_000;
  let cursor = Date.parse(nowIso.slice(0, 10) + "T00:00:00Z");
  if (!days.has(new Date(cursor).toISOString().slice(0, 10))) cursor -= dayMs;
  let streak = 0;
  while (days.has(new Date(cursor).toISOString().slice(0, 10))) {
    streak++;
    cursor -= dayMs;
  }
  return streak;
}

export interface BadgeStats {
  totalSolves: number;
  solvesByMode: Record<ProblemMode, number>;
  masteredCount: number;
  peakElo: number;
  streakDays: number;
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
        value = stats.peakElo;
        break;
      case "streak":
        value = stats.streakDays;
        break;
    }
    const earned = value >= d.threshold || earnedAt[d.id] !== undefined;
    return {
      id: d.id,
      label: d.label,
      description: d.description,
      tier: d.tier,
      earned,
      earnedAt: earned ? earnedAt[d.id] ?? null : null,
      progress: earned ? 1 : Math.max(0, Math.min(1, value / d.threshold)),
    };
  });
}
