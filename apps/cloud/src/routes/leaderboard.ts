import { titleFor, type EloTitle, type LeaderboardResponse, type SiteStats } from "@elodev/contracts";
import { apiError, json, type RouteHandler } from "../env";

function intParam(v: string | null, def: number, min: number, max: number): number {
  const n = v === null ? NaN : Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export const handleLeaderboard: RouteHandler = async (req, env, _ctx, url) => {
  const path = url.pathname;
  if (path !== "/api/leaderboard" && path !== "/api/stats") return null;
  if (req.method !== "GET" && req.method !== "HEAD") return apiError(405, "method_not_allowed");

  if (path === "/api/stats") {
    const [users, solves, active, problems] = await env.DB.batch<{ n?: number; version?: string }>([
      env.DB.prepare("SELECT COUNT(*) AS n FROM users"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM verified_solves"),
      env.DB.prepare("SELECT version FROM pack_releases WHERE is_active = 1 LIMIT 1"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM problems_live"),
    ]);
    const stats: SiteStats = {
      users: users?.results?.[0]?.n ?? 0,
      verifiedSolves: solves?.results?.[0]?.n ?? 0,
      activePackVersion: active?.results?.[0]?.version ?? null,
      problemCount: problems?.results?.[0]?.n ?? 0,
    };
    return json(stats, { headers: { "cache-control": "public, max-age=60" } });
  }

  const limit = intParam(url.searchParams.get("limit"), 50, 1, 100);
  const offset = intParam(url.searchParams.get("offset"), 0, 0, 1_000_000);
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      `SELECT handle, display_name, avatar_url, visible_elo, title, mastered_count, total_solves
         FROM users WHERE provisional = 0 ORDER BY visible_elo DESC, total_solves DESC, created_at ASC LIMIT ?1 OFFSET ?2`,
    )
      .bind(limit, offset)
      .all<{
        handle: string;
        display_name: string;
        avatar_url: string | null;
        visible_elo: number;
        title: string;
        mastered_count: number;
        total_solves: number;
      }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE provisional = 0").first<{ n: number }>(),
  ]);
  const out: LeaderboardResponse = {
    entries: (rows.results ?? []).map((r, i) => ({
      rank: offset + i + 1,
      handle: r.handle,
      displayName: r.display_name,
      avatarUrl: r.avatar_url,
      elo: r.visible_elo,
      title: (r.title as EloTitle) || titleFor(r.visible_elo),
      masteredCount: r.mastered_count,
      totalSolves: r.total_solves,
    })),
    total: total?.n ?? 0,
  };
  return json(out, { headers: { "cache-control": "public, max-age=30" } });
};
