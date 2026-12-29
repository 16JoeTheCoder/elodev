import {
  BADGE_DEFS,
  SKILL_TREE,
  computePeakStreakDays,
  computeRating,
  computeStreakDays,
  deriveSkillNodes,
  evaluateBadges,
  titleFor,
  type BadgeData,
  type EloTitle,
  type ProblemMode,
  type PublicProfileData,
  type RatedSolve,
  type SkillNodeData,
  type SkillTreeNodeDef,
} from "@elodev/contracts";
import { apiError, json, type Env, type RouteHandler } from "../env";

const MODES: ProblemMode[] = ["build", "debug", "extend"];

function parseStringArray(text: string | null | undefined): string[] {
  try {
    const v = JSON.parse(text ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Skill DAG: D1 skills_tree if seeded, else the bundled SKILL_TREE. */
export async function loadSkillDefs(env: Env): Promise<SkillTreeNodeDef[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, label, prereqs_json, tier, min_elo, problem_count FROM skills_tree ORDER BY tier, id",
  ).all<{ id: string; label: string; prereqs_json: string; tier: number; min_elo: number; problem_count: number }>();
  if (!results || results.length === 0) return SKILL_TREE.nodes;
  return results.map((r) => ({
    id: r.id,
    label: r.label,
    prereqs: parseStringArray(r.prereqs_json),
    tier: r.tier,
    minElo: r.min_elo,
    problemCount: r.problem_count,
  }));
}

function emptyModeCounts(): Record<ProblemMode, number> {
  return { build: 0, debug: 0, extend: 0 };
}

interface SolveRow {
  problem_id: string;
  problem_elo: number;
  mode: ProblemMode;
  grade: "easy" | "hard";
  skip_attempt: number;
  skill_id: string | null;
  solved_at: number;
  assisted: number;
}

async function loadProblemSkills(env: Env, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT id, skills_json FROM problems_live WHERE id IN (${chunk.map((_, j) => `?${j + 1}`).join(",")})`,
    )
      .bind(...chunk)
      .all<{ id: string; skills_json: string }>();
    for (const r of results ?? []) out.set(r.id, parseStringArray(r.skills_json));
  }
  return out;
}

/**
 * Recomputes rating, skills, badges and mastered count for a user from verified_solves.
 * Visible Elo stays monotonic: max(stored visible_elo, computed).
 */
export async function recomputeUser(env: Env, userId: string): Promise<void> {
  const user = await env.DB.prepare("SELECT placement_elo, visible_elo, peak_elo FROM users WHERE id = ?1")
    .bind(userId)
    .first<{ placement_elo: number | null; visible_elo: number; peak_elo: number }>();
  if (!user) return;

  const { results } = await env.DB.prepare(
    "SELECT problem_id, problem_elo, mode, grade, skip_attempt, skill_id, solved_at, assisted FROM verified_solves WHERE user_id = ?1",
  )
    .bind(userId)
    .all<SolveRow>();
  const solves = results ?? [];

  const rated: RatedSolve[] = solves.map((s) => ({
    problemId: s.problem_id,
    problemElo: s.problem_elo,
    grade: s.grade,
    skipAttempt: s.skip_attempt === 1,
    assisted: s.assisted === 1,
  }));
  const rating = computeRating(user.placement_elo, rated);
  const visible = Math.max(user.visible_elo, rating.elo);
  const peak = Math.max(user.peak_elo, visible);

  const distinctIds = [...new Set(solves.map((s) => s.problem_id))];
  const skillsByProblem = await loadProblemSkills(env, distinctIds);
  const solvedCounts: Record<string, number> = {};
  for (const pid of distinctIds) for (const sk of skillsByProblem.get(pid) ?? []) solvedCounts[sk] = (solvedCounts[sk] ?? 0) + 1;
  const skipped = new Set<string>();
  for (const s of solves) if (s.skip_attempt === 1 && s.skill_id) skipped.add(s.skill_id);

  const defs = await loadSkillDefs(env);
  const nodes = deriveSkillNodes(defs, solvedCounts, skipped);
  const masteredCount = nodes.filter((n) => n.state === "mastered").length;

  const solvesByMode = emptyModeCounts();
  for (const mode of MODES) solvesByMode[mode] = new Set(solves.filter((s) => s.mode === mode).map((s) => s.problem_id)).size;
  const now = Date.now();
  const solvedAt = solves.map((s) => new Date(s.solved_at).toISOString());

  const { results: badgeRows } = await env.DB.prepare("SELECT badge_id, earned_at FROM user_badges WHERE user_id = ?1")
    .bind(userId)
    .all<{ badge_id: string; earned_at: number }>();
  const earnedAt: Record<string, string> = {};
  for (const b of badgeRows ?? []) earnedAt[b.badge_id] = new Date(b.earned_at).toISOString();
  const badges = evaluateBadges(BADGE_DEFS, {
    totalSolves: rating.totalSolves,
    solvesByMode,
    masteredCount,
    peakElo: peak,
    streakDays: computeStreakDays(solvedAt, new Date(now).toISOString()),
    peakStreakDays: computePeakStreakDays(solvedAt),
    provisional: rating.provisional,
    skillCount: defs.length,
  }, earnedAt);

  const stmts: D1PreparedStatement[] = [];
  for (const n of nodes) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO user_skills (user_id, skill_id, state, solved_count, skipped, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(user_id, skill_id) DO UPDATE SET state = excluded.state, solved_count = excluded.solved_count,
           skipped = excluded.skipped, updated_at = excluded.updated_at`,
      ).bind(userId, n.id, n.state, n.solvedCount, skipped.has(n.id) ? 1 : 0, now),
    );
  }
  stmts.push(
    env.DB.prepare(
      "DELETE FROM user_skills WHERE user_id = ?1 AND skill_id NOT IN (SELECT value FROM json_each(?2))",
    ).bind(userId, JSON.stringify(defs.map((d) => d.id))),
  );
  for (const b of badges) {
    if (b.earned && earnedAt[b.id] === undefined) {
      stmts.push(
        env.DB.prepare("INSERT OR IGNORE INTO user_badges (user_id, badge_id, earned_at) VALUES (?1, ?2, ?3)").bind(userId, b.id, now),
      );
    }
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE users SET visible_elo = ?1, peak_elo = ?2, provisional = ?3, title = ?4, total_solves = ?5,
         mastered_count = ?6, updated_at = ?7 WHERE id = ?8`,
    ).bind(visible, peak, rating.provisional ? 1 : 0, titleFor(visible), rating.totalSolves, masteredCount, now, userId),
  );
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
}

interface UserRow {
  id: string;
  handle: string;
  display_name: string;
  avatar_url: string | null;
  visible_elo: number;
  peak_elo: number;
  provisional: number;
  title: string;
  total_solves: number;
  mastered_count: number;
  created_at: number;
}

/** Public profile assembled from persisted state (no recomputation). null when handle unknown. */
export async function buildPublicProfile(env: Env, handle: string): Promise<PublicProfileData | null> {
  const user = await env.DB.prepare(
    `SELECT id, handle, display_name, avatar_url, visible_elo, peak_elo, provisional, title, total_solves, mastered_count, created_at
       FROM users WHERE handle = ?1`,
  )
    .bind(handle.toLowerCase())
    .first<UserRow>();
  if (!user) return null;

  const [skillRes, badgeRes, modeRes, recentRes, dayRes, defs] = await Promise.all([
    env.DB.prepare("SELECT skill_id, solved_count, skipped FROM user_skills WHERE user_id = ?1")
      .bind(user.id)
      .all<{ skill_id: string; solved_count: number; skipped: number }>(),
    env.DB.prepare("SELECT badge_id, earned_at FROM user_badges WHERE user_id = ?1")
      .bind(user.id)
      .all<{ badge_id: string; earned_at: number }>(),
    env.DB.prepare("SELECT mode, COUNT(DISTINCT problem_id) AS n FROM verified_solves WHERE user_id = ?1 GROUP BY mode")
      .bind(user.id)
      .all<{ mode: ProblemMode; n: number }>(),
    env.DB.prepare(
      `SELECT v.problem_id, COALESCE(p.title, v.problem_id) AS title, v.problem_elo, v.mode, v.solved_at
         FROM verified_solves v LEFT JOIN problems_live p ON p.id = v.problem_id
        WHERE v.user_id = ?1 ORDER BY v.solved_at DESC LIMIT 20`,
    )
      .bind(user.id)
      .all<{ problem_id: string; title: string; problem_elo: number; mode: ProblemMode; solved_at: number }>(),
    env.DB.prepare(
      `SELECT DISTINCT strftime('%Y-%m-%d', solved_at / 1000, 'unixepoch') AS day
         FROM verified_solves WHERE user_id = ?1 ORDER BY day DESC`,
    )
      .bind(user.id)
      .all<{ day: string }>(),
    loadSkillDefs(env),
  ]);

  const counts: Record<string, number> = {};
  const skipped: string[] = [];
  for (const s of skillRes.results ?? []) {
    counts[s.skill_id] = s.solved_count;
    if (s.skipped === 1) skipped.push(s.skill_id);
  }
  const skills: SkillNodeData[] = deriveSkillNodes(defs, counts, skipped);

  const earnedAt: Record<string, string> = {};
  for (const b of badgeRes.results ?? []) earnedAt[b.badge_id] = new Date(b.earned_at).toISOString();
  const solvesByMode = emptyModeCounts();
  for (const m of modeRes.results ?? []) if (MODES.includes(m.mode)) solvesByMode[m.mode] = m.n;
  const now = new Date().toISOString();
  const days = (dayRes.results ?? []).map((d) => d.day);
  const badges: BadgeData[] = evaluateBadges(BADGE_DEFS, {
    totalSolves: user.total_solves,
    solvesByMode,
    masteredCount: user.mastered_count,
    peakElo: user.peak_elo,
    streakDays: computeStreakDays(days, now),
    peakStreakDays: computePeakStreakDays(days),
    provisional: user.provisional === 1,
    skillCount: defs.length,
  }, earnedAt);

  return {
    handle: user.handle,
    displayName: user.display_name,
    avatarUrl: user.avatar_url,
    rating: {
      elo: user.visible_elo,
      title: (user.title as EloTitle) || titleFor(user.visible_elo),
      peakElo: user.peak_elo,
      provisional: user.provisional === 1,
    },
    totalSolves: user.total_solves,
    masteredCount: user.mastered_count,
    skills,
    badges,
    recentSolves: (recentRes.results ?? []).map((r) => ({
      problemId: r.problem_id,
      title: r.title,
      elo: r.problem_elo,
      mode: r.mode,
      solvedAt: new Date(r.solved_at).toISOString(),
    })),
    joinedAt: new Date(user.created_at).toISOString(),
  };
}

export const handleProfile: RouteHandler = async (req, env, _ctx, url) => {
  const path = url.pathname;
  if (path === "/api/skills/tree") {
    if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");
    const nodes = deriveSkillNodes(await loadSkillDefs(env), {}, []);
    return json(nodes, { headers: { "cache-control": "public, max-age=300" } });
  }
  const m = /^\/api\/profile\/([^/]+)$/.exec(path);
  if (!m) return null;
  if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");
  let handle: string;
  try {
    handle = decodeURIComponent(m[1]!).toLowerCase();
  } catch {
    return apiError(400, "invalid_handle");
  }
  if (!/^[a-z0-9_-]{3,24}$/.test(handle)) return apiError(404, "profile_not_found");
  const profile = await buildPublicProfile(env, handle);
  if (!profile) return apiError(404, "profile_not_found");
  return json(profile, { headers: { "cache-control": "public, max-age=60" } });
};
