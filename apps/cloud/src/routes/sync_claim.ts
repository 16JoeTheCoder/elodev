import {
  CLAIM_MAX_ITEMS,
  PLACEMENT_MAX,
  PLACEMENT_MIN,
  type BatchVerifyItem,
  type ClaimSolveItem,
  type ClaimSyncRequest,
  type ClaimSyncResponse,
  type ProblemMode,
} from "@elodev/contracts";
import { apiError, json, type Env, type RouteHandler } from "../env";
import { verifyBatch } from "../verifier_client";
import { sha256Hex } from "../auth/crypto";
import { hitRateLimit, rateLimited } from "../auth/rate_limit";
import { requireUserSession, type UserSession } from "../auth/session";
import { readJsonStrict } from "./auth";
import { badgeCacheKeys } from "./badges";
import { buildPublicProfile, recomputeUser } from "./profile";

const LOCAL_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const PROBLEM_ID_RE = /^elo_[0-9]{3}$/;
const SKILL_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
const MAX_CODE_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const CLAIMS_PER_MINUTE = 6;
/** Client clocks are not trusted further back than this, so a claim cannot invent an old streak. */
const MAX_BACKDATE_MS = 24 * 60 * 60 * 1000;

function itemIssue(it: Partial<ClaimSolveItem>): string | null {
  if (typeof it.problemId !== "string" || !PROBLEM_ID_RE.test(it.problemId)) return "invalid_problem_id";
  if (typeof it.packVersion !== "string" || it.packVersion.length < 1 || it.packVersion.length > 32) return "invalid_pack_version";
  if (typeof it.code !== "string" || it.code.length === 0 || it.code.length > MAX_CODE_BYTES) return "invalid_code";
  if (it.grade !== "easy" && it.grade !== "hard") return "invalid_grade";
  if (typeof it.skipAttempt !== "boolean") return "invalid_skip_attempt";
  if (it.skillId !== null && it.skillId !== undefined && (typeof it.skillId !== "string" || !SKILL_ID_RE.test(it.skillId)))
    return "invalid_skill_id";
  if (it.skipAttempt && !it.skillId) return "invalid_skill_id";
  if (typeof it.elapsedMs !== "number" || !Number.isFinite(it.elapsedMs) || it.elapsedMs < 0) return "invalid_elapsed_ms";
  if (typeof it.solvedAt !== "string" || !Number.isFinite(Date.parse(it.solvedAt))) return "invalid_solved_at";
  if (it.assisted !== undefined && typeof it.assisted !== "boolean") return "invalid_assisted";
  return null;
}

export const handleSyncClaim: RouteHandler = async (req, env, ctx, url) => {
  if (url.pathname !== "/api/sync/claim") return null;
  if (req.method !== "POST") return apiError(405, "method_not_allowed");

  const session = await requireUserSession(req, env);
  if (!session) return apiError(401, "unauthorized");
  const res = await claim(req, env, ctx, url, session);
  // Refusals carry it too: the token this browser sent no longer works.
  if (session.renewedCookie) res.headers.append("set-cookie", session.renewedCookie);
  return res;
};

async function claim(req: Request, env: Env, ctx: ExecutionContext, url: URL, session: UserSession): Promise<Response> {
  const retryAfter = await hitRateLimit(env, `sync:${session.userId}`, CLAIMS_PER_MINUTE, 60_000);
  if (retryAfter !== null) return rateLimited(retryAfter);

  const body = await readJsonStrict<Partial<ClaimSyncRequest> | null>(req, MAX_BODY_BYTES);
  if (!body.ok) return body.reason === "too_large" ? apiError(413, "too_large", `max ${MAX_BODY_BYTES} bytes`) : apiError(400, "invalid_json");
  if (typeof body.value !== "object" || body.value === null) return apiError(400, "invalid_json");
  const { deviceId, placementElo, items } = body.value;
  if (typeof deviceId !== "string" || deviceId.length < 1 || deviceId.length > 128) return apiError(400, "invalid_request", "deviceId");
  if (
    placementElo !== null &&
    placementElo !== undefined &&
    (typeof placementElo !== "number" ||
      !Number.isInteger(placementElo) ||
      placementElo < PLACEMENT_MIN ||
      placementElo > PLACEMENT_MAX ||
      placementElo % 100 !== 0)
  )
    return apiError(400, "invalid_request", "placementElo");
  if (!Array.isArray(items)) return apiError(400, "invalid_request", "items");
  if (items.length > CLAIM_MAX_ITEMS) return apiError(413, "too_many_items", `max ${CLAIM_MAX_ITEMS}`);

  const user = await env.DB.prepare("SELECT id, handle, placement_elo FROM users WHERE id = ?1")
    .bind(session.userId)
    .first<{ id: string; handle: string; placement_elo: number | null }>();
  if (!user) return apiError(401, "unknown_user");

  const accepted: string[] = [];
  const rejected: { localId: string; reason: string }[] = [];
  const seen = new Set<string>();
  const valid: ClaimSolveItem[] = [];
  for (const raw of items as Partial<ClaimSolveItem>[]) {
    const localId = typeof raw?.localId === "string" ? raw.localId : "";
    if (!LOCAL_ID_RE.test(localId)) {
      rejected.push({ localId: localId.slice(0, 64), reason: "invalid_local_id" });
      continue;
    }
    if (seen.has(localId)) continue;
    seen.add(localId);
    const issue = itemIssue(raw);
    if (issue) rejected.push({ localId, reason: issue });
    else valid.push(raw as ClaimSolveItem);
  }

  // Idempotency: already-verified localIds count as accepted.
  const existing = new Set<string>();
  if (valid.length > 0) {
    const { results } = await env.DB.prepare(
      "SELECT local_id FROM verified_solves WHERE user_id = ?1 AND local_id IN (SELECT value FROM json_each(?2))",
    )
      .bind(user.id, JSON.stringify(valid.map((v) => v.localId)))
      .all<{ local_id: string }>();
    for (const r of results ?? []) existing.add(r.local_id);
  }
  const pending = valid.filter((v) => {
    if (existing.has(v.localId)) {
      accepted.push(v.localId);
      return false;
    }
    return true;
  });

  const problems = new Map<string, { elo: number; mode: ProblemMode; tests_py: string; skills_json: string }>();
  const problemIds = [...new Set(pending.map((p) => p.problemId))];
  if (problemIds.length > 0) {
    const { results } = await env.DB.prepare(
      "SELECT id, elo, mode, tests_py, skills_json FROM problems_live WHERE id IN (SELECT value FROM json_each(?1))",
    )
      .bind(JSON.stringify(problemIds))
      .all<{ id: string; elo: number; mode: ProblemMode; tests_py: string; skills_json: string }>();
    for (const r of results ?? []) problems.set(r.id, r);
  }

  const toVerify: ClaimSolveItem[] = [];
  for (const p of pending) {
    const prob = problems.get(p.problemId);
    if (!prob) rejected.push({ localId: p.localId, reason: "unknown_problem" });
    // A skip only counts for a skill the problem actually exercises.
    else if (p.skipAttempt && !(JSON.parse(prob.skills_json) as string[]).includes(p.skillId!))
      rejected.push({ localId: p.localId, reason: "skill_mismatch" });
    else toVerify.push(p);
  }

  if (toVerify.length > 0) {
    const batch: BatchVerifyItem[] = toVerify.map((p) => ({
      id: p.localId,
      code: p.code,
      testsPy: problems.get(p.problemId)!.tests_py,
    }));
    const results = await verifyBatch(env, batch);
    const now = Date.now();
    const inserts: D1PreparedStatement[] = [];
    for (let i = 0; i < toVerify.length; i++) {
      const item = toVerify[i]!;
      const r = results[i];
      if (!r || !r.passed) {
        const reason = r?.error ?? (r?.timedOut ? "timeout" : `tests_failed (${r?.passedCount ?? 0}/${r?.totalCount ?? 0})`);
        rejected.push({ localId: item.localId, reason });
        continue;
      }
      const prob = problems.get(item.problemId)!;
      inserts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO verified_solves
             (id, user_id, local_id, device_id, problem_id, problem_elo, mode, pack_version, grade, skip_attempt,
              skill_id, elapsed_ms, code_sha256, solved_at, verified_at, assisted)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
        ).bind(
          crypto.randomUUID(),
          user.id,
          item.localId,
          deviceId,
          item.problemId,
          prob.elo,
          prob.mode,
          item.packVersion,
          item.grade,
          item.skipAttempt ? 1 : 0,
          item.skipAttempt ? item.skillId : null,
          Math.floor(item.elapsedMs),
          await sha256Hex(item.code),
          Math.max(now - MAX_BACKDATE_MS, Math.min(Date.parse(item.solvedAt), now)),
          now,
          item.assisted ? 1 : 0,
        ),
      );
      accepted.push(item.localId);
    }
    for (let i = 0; i < inserts.length; i += 50) await env.DB.batch(inserts.slice(i, i + 50));
  }

  if (user.placement_elo === null && typeof placementElo === "number") {
    await env.DB.prepare("UPDATE users SET placement_elo = ?1 WHERE id = ?2 AND placement_elo IS NULL")
      .bind(placementElo, user.id)
      .run();
  }
  await recomputeUser(env, user.id);
  // Best effort, and only in this data centre; elsewhere the badge refreshes within its max-age.
  ctx.waitUntil(Promise.allSettled(badgeCacheKeys(url.origin, user.handle).map((key) => caches.default.delete(key))));
  const profile = await buildPublicProfile(env, user.handle);
  if (!profile) return apiError(500, "profile_unavailable");

  const out: ClaimSyncResponse = { accepted, rejected, profile };
  return json(out, { headers: { "cache-control": "no-store" } });
}
