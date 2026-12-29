import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RawProblemFile, SkillTreeNodeDef } from "@elodev/contracts";
import type { Env } from "../env";
import { verifyBatch } from "../verifier_client";
import {
  AdminError,
  ELO_BANDS,
  RELEASE_NOTES_MAX_BYTES,
  canonicalProblemJson,
  normalizeSkillTree,
  publishVersion,
  semverCompare,
  utf8Length,
  validateRawProblem,
} from "../routes/admin";
import { getActiveRelease, SEMVER_RE } from "../routes/packs";
import { loadSkillDefs } from "../routes/profile";
import { verifyPin } from "./pin_guard";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
function fail(error: string, detail?: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(detail === undefined ? { error } : { error, detail }) }], isError: true };
}

const rawProblem = z.object({
  id: z.string().regex(/^elo_[0-9]{3}$/),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  title: z.string().min(1).max(120),
  elo: z.number().int().min(400).max(2500),
  mode: z.enum(["build", "debug", "extend"]),
  estimated_minutes: z.number().int().min(1).max(240),
  skills: z.array(z.string()).min(2).max(4),
  prompt_md: z.string().min(1).max(20_000),
  starter_code: z.string().max(20_000),
  reference_solution: z.string().min(1).max(20_000),
  tests_py: z.string().min(1).max(40_000),
  hints: z.array(z.string().min(1).max(1000)).length(3),
});

async function catalogSummary(env: Env) {
  const [byBand, byMode, bySkill, totals, active] = await Promise.all([
    env.DB.prepare(
      `SELECT CASE WHEN elo < 800 THEN '400-799' WHEN elo < 1200 THEN '800-1199' WHEN elo < 1600 THEN '1200-1599'
              WHEN elo < 2000 THEN '1600-1999' ELSE '2000-2500' END AS k, COUNT(*) AS n FROM problems_live GROUP BY k`,
    ).all<{ k: string; n: number }>(),
    env.DB.prepare("SELECT mode AS k, COUNT(*) AS n FROM problems_live GROUP BY mode").all<{ k: string; n: number }>(),
    env.DB.prepare(
      "SELECT j.value AS k, COUNT(*) AS n FROM problems_live p, json_each(p.skills_json) j GROUP BY j.value ORDER BY n DESC",
    ).all<{ k: string; n: number }>(),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM problems_live) AS problems,
              (SELECT COUNT(*) FROM staging_queue WHERE status = 'pending_review') AS pending_review,
              (SELECT COUNT(*) FROM staging_queue WHERE status = 'approved') AS approved_unpublished,
              (SELECT COUNT(*) FROM publish_requests WHERE status = 'pending') AS pending_publish_requests,
              (SELECT COALESCE(MAX(CAST(substr(id, 5) AS INTEGER)), 0) FROM
                 (SELECT id FROM problems_live UNION SELECT problem_id AS id FROM staging_queue WHERE status != 'rejected')) AS max_id_num`,
    ).first<{ problems: number; pending_review: number; approved_unpublished: number; pending_publish_requests: number; max_id_num: number }>(),
    getActiveRelease(env),
  ]);
  const toMap = (rows: { k: string; n: number }[] | undefined) => Object.fromEntries((rows ?? []).map((r) => [r.k, r.n]));
  const bands = Object.fromEntries(ELO_BANDS.map((b) => [b.key, 0]));
  return {
    activeVersion: active?.version ?? null,
    totalProblems: totals?.problems ?? 0,
    nextFreeId: `elo_${String((totals?.max_id_num ?? 0) + 1).padStart(3, "0")}`,
    byBand: { ...bands, ...toMap(byBand.results) },
    byMode: toMap(byMode.results),
    bySkill: toMap(bySkill.results),
    staging: {
      pendingReview: totals?.pending_review ?? 0,
      approvedUnpublished: totals?.approved_unpublished ?? 0,
      pendingPublishRequests: totals?.pending_publish_requests ?? 0,
    },
  };
}

async function stageProblems(env: Env, problems: RawProblemFile[]) {
  const defs = await loadSkillDefs(env);
  const skillIds = new Set(defs.map((d) => d.id));
  const rejected: { id: string; issues: string[] }[] = [];
  const valid: { stagingId: string; p: RawProblemFile }[] = [];
  for (const p of problems) {
    const issues = validateRawProblem(p, skillIds);
    if (issues.length > 0) rejected.push({ id: p.id, issues });
    else valid.push({ stagingId: crypto.randomUUID(), p });
  }
  const results = await verifyBatch(
    env,
    valid.map((v) => ({ id: v.stagingId, code: v.p.reference_solution, testsPy: v.p.tests_py })),
  );
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  const staged = valid.map((v, i) => {
    const r = results[i]!;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO staging_queue (id, problem_id, payload_json, verify_passed, verify_report_json, status, submitted_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending_review', 'mcp', ?6)`,
      ).bind(v.stagingId, v.p.id, canonicalProblemJson(v.p), r.passed ? 1 : 0, JSON.stringify(r), now),
    );
    return {
      id: v.p.id,
      stagingId: v.stagingId,
      verifyPassed: r.passed,
      tests: `${r.passedCount}/${r.totalCount}`,
      timedOut: r.timedOut,
      error: r.error,
    };
  });
  if (stmts.length > 0) await env.DB.batch(stmts);
  return { staged, rejected };
}

async function manageSkills(
  env: Env,
  input: { action: "add" | "update" | "remove"; id: string; label?: string | undefined; prereqs?: string[] | undefined; min_elo?: number | undefined },
) {
  const before = await loadSkillDefs(env);
  const defs: SkillTreeNodeDef[] = before.map((d) => ({ ...d, prereqs: [...d.prereqs] }));
  const idx = defs.findIndex((d) => d.id === input.id);
  if (input.action === "add") {
    if (idx >= 0) return fail("skill_exists");
    if (!input.label) return fail("label_required");
    defs.push({ id: input.id, label: input.label, prereqs: input.prereqs ?? [], tier: 0, minElo: input.min_elo ?? 400, problemCount: 0 });
  } else if (input.action === "update") {
    if (idx < 0) return fail("skill_not_found");
    const cur = defs[idx]!;
    defs[idx] = {
      ...cur,
      label: input.label ?? cur.label,
      prereqs: input.prereqs ?? cur.prereqs,
      minElo: input.min_elo ?? cur.minElo,
    };
  } else {
    if (idx < 0) return fail("skill_not_found");
    const used = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM problems_live p, json_each(p.skills_json) j WHERE j.value = ?1",
    )
      .bind(input.id)
      .first<{ n: number }>();
    if ((used?.n ?? 0) > 0) return fail("skill_in_use", { problems: used?.n });
    defs.splice(idx, 1);
  }
  const { results } = await env.DB.prepare(
    "SELECT j.value AS k, COUNT(*) AS n FROM problems_live p, json_each(p.skills_json) j GROUP BY j.value",
  ).all<{ k: string; n: number }>();
  const counts = Object.fromEntries((results ?? []).map((r) => [r.k, r.n]));
  const norm = normalizeSkillTree(defs, counts);
  if (!norm.ok) return fail("invalid_tree", norm.error);
  const now = Date.now();
  // Only touched rows are written. An unseeded table (loadSkillDefs fell back to the bundled tree) gets every row.
  const seeded = (await env.DB.prepare("SELECT 1 AS x FROM skills_tree LIMIT 1").first()) !== null;
  const rowKey = (n: SkillTreeNodeDef) => JSON.stringify([n.label, n.prereqs, n.tier, n.minElo, n.problemCount]);
  const stored = new Map(seeded ? before.map((n) => [n.id, rowKey(n)]) : []);
  const stmts: D1PreparedStatement[] = [];
  if (input.action === "remove") stmts.push(env.DB.prepare("DELETE FROM skills_tree WHERE id = ?1").bind(input.id));
  for (const n of norm.nodes) {
    if (stored.get(n.id) === rowKey(n)) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO skills_tree (id, label, prereqs_json, tier, min_elo, problem_count, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, prereqs_json = excluded.prereqs_json, tier = excluded.tier,
           min_elo = excluded.min_elo, problem_count = excluded.problem_count, updated_at = excluded.updated_at`,
      ).bind(n.id, n.label, JSON.stringify(n.prereqs), n.tier, n.minElo, n.problemCount, now),
    );
  }
  if (stmts.length > 0) await env.DB.batch(stmts);
  return ok({ action: input.action, id: input.id, nodes: norm.nodes.length, maxTier: Math.max(0, ...norm.nodes.map((n) => n.tier)) });
}

async function publishPack(
  env: Env,
  caller: { pinKey: string },
  input: { version: string; release_notes: string; force_pin?: string | undefined },
) {
  const version = input.version.trim();
  if (!SEMVER_RE.test(version)) return fail("invalid_version");
  if (utf8Length(input.release_notes) > RELEASE_NOTES_MAX_BYTES) return fail("release_notes_too_long");
  const active = await getActiveRelease(env);
  if (active && semverCompare(version, active.version) <= 0) return fail("version_not_newer", { active: active.version });
  const exists = await env.DB.prepare("SELECT 1 AS x FROM pack_releases WHERE version = ?1").bind(version).first();
  if (exists) return fail("version_exists");

  let pinNote: string | null = null;
  if (input.force_pin !== undefined) {
    const pin = await verifyPin(env, input.force_pin, caller.pinKey);
    if (pin.ok) {
      try {
        const release = await publishVersion(env, { version, releaseNotes: input.release_notes, publishedBy: "mcp" });
        return ok({ published: true, release });
      } catch (e) {
        if (e instanceof AdminError) return fail(e.code, e.message);
        return fail("publish_failed", e instanceof Error ? e.message : undefined);
      }
    }
    pinNote = pin.reason;
  }
  // idx_publish_requests_pending allows one pending request per version; a repeat returns the first one.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO publish_requests (id, version, release_notes, requested_by, status, created_at) VALUES (?1, ?2, ?3, 'mcp', 'pending', ?4)",
  )
    .bind(crypto.randomUUID(), version, input.release_notes, Date.now())
    .run();
  const request = await env.DB.prepare("SELECT id FROM publish_requests WHERE version = ?1 AND status = 'pending'")
    .bind(version)
    .first<{ id: string }>();
  if (!request) return fail("publish_request_resolved");
  return ok({ published: false, queued: true, publishRequestId: request.id, pin: pinNote, next: "Admin approves in /admin" });
}

/** Exactly 4 lean admin tools. */
export function registerTools(server: McpServer, env: Env, _ctx: ExecutionContext, caller: { pinKey: string }): void {
  server.registerTool(
    "get_catalog_summary",
    { description: "Problem counts by band/mode/skill, active pack version, staging/publish backlog, next free id." },
    async () => ok(await catalogSummary(env)),
  );

  server.registerTool(
    "stage_and_verify_problems",
    {
      description:
        "Stage ≤10 RawProblemFile (snake_case) problems. Validates shape + skills, runs reference_solution vs tests_py in the sandbox, queues for human review.",
      inputSchema: z.object({ problems: z.array(rawProblem).min(1).max(10) }),
    },
    async ({ problems }) => ok(await stageProblems(env, problems as RawProblemFile[])),
  );

  server.registerTool(
    "manage_skills_tree",
    {
      description: "Add/update/remove a skill DAG node. Rejects cycles, dangling prereqs, removal of in-use skills; recomputes tiers.",
      inputSchema: z.object({
        action: z.enum(["add", "update", "remove"]),
        id: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,47}$/),
        label: z.string().min(1).max(60).optional(),
        prereqs: z.array(z.string()).max(8).optional(),
        min_elo: z.number().int().min(400).max(2500).optional(),
      }),
    },
    async (input) => manageSkills(env, input),
  );

  server.registerTool(
    "publish_pack",
    {
      description:
        "Publish approved problems as pack `version` (semver > active). With force_pin (armed PIN) publishes now; otherwise queues a publish request for the admin.",
      inputSchema: z.object({
        version: z.string().max(32),
        release_notes: z.string().min(1).max(2000),
        force_pin: z.string().max(16).optional(),
      }),
    },
    async (input) => publishPack(env, caller, input),
  );
}
