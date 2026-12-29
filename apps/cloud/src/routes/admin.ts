import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import {
  SKILL_TREE,
  type AdminQueueResponse,
  type BatchVerifyResult,
  type PackRelease,
  type ProblemMode,
  type PublishRequestItem,
  type RawProblemFile,
  type SkillTreeFile,
  type SkillTreeNodeDef,
  type StagingItem,
  type StagingStatus,
} from "@elodev/contracts";
import { devBypass, type AccessIdentity } from "../auth/cf_access";
import { apiError, json, type Env } from "../env";
import { getPinStatus, PIN_RE, resetLockouts, setPin, setPinEnabled } from "../mcp/pin_guard";
import { sha256Hex } from "../auth/crypto";
import { acquireLease } from "../auth/rate_limit";
import { readJsonStrict } from "./auth";
import { getActiveRelease, listReleases, PACK_ID, SEMVER_RE, toPackRelease, type PackReleaseRow } from "./packs";
import { loadSkillDefs } from "./profile";

// ───────────────────────────── problem files ─────────────────────────────

export const ELO_BANDS: ReadonlyArray<{ key: string; dir: string; max: number }> = [
  { key: "400-799", dir: "b1", max: 799 },
  { key: "800-1199", dir: "b2", max: 1199 },
  { key: "1200-1599", dir: "b3", max: 1599 },
  { key: "1600-1999", dir: "b4", max: 1999 },
  { key: "2000-2500", dir: "b5", max: Number.POSITIVE_INFINITY },
];
const MODES: ProblemMode[] = ["build", "debug", "extend"];

export const RELEASE_NOTES_MAX_BYTES = 4000;
const UNZIP_MAX_BYTES = 32 * 1024 * 1024;
const UNZIP_MAX_ENTRIES = 2000;
const PUBLISH_LEASE_MS = 5 * 60 * 1000;

/** Size on the wire and on disk; string.length undercounts anything outside ASCII. */
export const utf8Length = (s: string): number => new TextEncoder().encode(s).byteLength;

export function bandFor(elo: number): { key: string; dir: string } {
  return ELO_BANDS.find((b) => elo <= b.max) ?? ELO_BANDS[ELO_BANDS.length - 1]!;
}

export function problemPath(p: { id: string; elo: number }): string {
  return `packs/${bandFor(p.elo).dir}/${p.id}.json`;
}

/** Canonical snake_case problem file text (fixed key order, 2-space indent, trailing newline). */
export function canonicalProblemJson(p: RawProblemFile): string {
  const ordered: RawProblemFile = {
    id: p.id,
    slug: p.slug,
    title: p.title,
    elo: p.elo,
    mode: p.mode,
    estimated_minutes: p.estimated_minutes,
    skills: p.skills,
    prompt_md: p.prompt_md,
    starter_code: p.starter_code,
    reference_solution: p.reference_solution,
    tests_py: p.tests_py,
    hints: p.hints,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Shape validation mirroring the pack JSON schema. Returns a list of issues (empty = valid). */
export function validateRawProblem(raw: unknown, skillIds: Set<string>): string[] {
  const issues: string[] = [];
  const p = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string, min: number, max: number) => {
    const v = p[k];
    if (typeof v !== "string" || v.length < min || utf8Length(v) > max) issues.push(`${k}: string ${min}-${max} bytes`);
  };
  if (typeof p.id !== "string" || !/^elo_[0-9]{3}$/.test(p.id)) issues.push("id: must match ^elo_[0-9]{3}$");
  if (typeof p.slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(p.slug) || p.slug.length > 80)
    issues.push("slug: kebab-case, <=80 chars");
  str("title", 1, 120);
  if (typeof p.elo !== "number" || !Number.isInteger(p.elo) || p.elo < 400 || p.elo > 2500) issues.push("elo: integer 400-2500");
  if (typeof p.mode !== "string" || !MODES.includes(p.mode as ProblemMode)) issues.push("mode: build|debug|extend");
  if (typeof p.estimated_minutes !== "number" || !Number.isInteger(p.estimated_minutes) || p.estimated_minutes < 1 || p.estimated_minutes > 240)
    issues.push("estimated_minutes: integer 1-240");
  str("prompt_md", 1, 20_000);
  str("starter_code", 0, 20_000);
  str("reference_solution", 1, 20_000);
  str("tests_py", 1, 40_000);
  const skills = p.skills;
  if (!Array.isArray(skills) || skills.length < 2 || skills.length > 4 || !skills.every((s) => typeof s === "string")) {
    issues.push("skills: 2-4 skill ids");
  } else {
    if (new Set(skills).size !== skills.length) issues.push("skills: duplicates");
    for (const s of skills as string[]) if (!skillIds.has(s)) issues.push(`skills: unknown skill '${s}'`);
  }
  const hints = p.hints;
  if (!Array.isArray(hints) || hints.length !== 3 || !hints.every((h) => typeof h === "string" && h.length > 0 && h.length <= 1000))
    issues.push("hints: exactly 3 non-empty strings");
  if (typeof p.tests_py === "string" && !/def\s+test_/.test(p.tests_py)) issues.push("tests_py: no test_ functions");
  return issues;
}

// ───────────────────────────── skill DAG helpers ─────────────────────────────

/** Validates acyclicity + prereq references and recomputes tiers (longest path). */
export function normalizeSkillTree(
  defs: SkillTreeNodeDef[],
  problemCounts?: Record<string, number>,
): { ok: true; nodes: SkillTreeNodeDef[] } | { ok: false; error: string } {
  const byId = new Map<string, SkillTreeNodeDef>();
  for (const d of defs) {
    if (byId.has(d.id)) return { ok: false, error: `duplicate skill '${d.id}'` };
    byId.set(d.id, d);
  }
  for (const d of defs) {
    for (const p of d.prereqs) {
      if (p === d.id) return { ok: false, error: `skill '${d.id}' lists itself as prereq` };
      if (!byId.has(p)) return { ok: false, error: `dangling prereq '${p}' on '${d.id}'` };
    }
  }
  const tier = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (id: string): number => {
    const known = tier.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) throw new Error(`cycle through '${id}'`);
    visiting.add(id);
    const node = byId.get(id)!;
    const t = node.prereqs.length === 0 ? 0 : 1 + Math.max(...node.prereqs.map(visit));
    visiting.delete(id);
    tier.set(id, t);
    return t;
  };
  try {
    for (const d of defs) visit(d.id);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "cycle detected" };
  }
  return {
    ok: true,
    nodes: defs
      .map((d) => ({
        id: d.id,
        label: d.label,
        prereqs: [...d.prereqs],
        tier: tier.get(d.id) ?? 0,
        minElo: d.minElo,
        problemCount: problemCounts ? problemCounts[d.id] ?? 0 : d.problemCount,
      }))
      .sort((a, b) => a.tier - b.tier || a.id.localeCompare(b.id)),
  };
}

export function semverCompare(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// ───────────────────────────── pack building ─────────────────────────────

interface ProblemLiveRow {
  id: string;
  slug: string;
  title: string;
  elo: number;
  mode: ProblemMode;
  estimated_minutes: number;
  skills_json: string;
  prompt_md: string;
  starter_code: string;
  reference_solution: string;
  tests_py: string;
  hints_json: string;
}

function rowToRaw(r: ProblemLiveRow): RawProblemFile {
  const arr = (t: string) => {
    try {
      const v = JSON.parse(t);
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  };
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    elo: r.elo,
    mode: r.mode,
    estimated_minutes: r.estimated_minutes,
    skills: arr(r.skills_json),
    prompt_md: r.prompt_md,
    starter_code: r.starter_code,
    reference_solution: r.reference_solution,
    tests_py: r.tests_py,
    hints: arr(r.hints_json),
  };
}

export interface BuiltPack {
  zip: Uint8Array;
  sha256: string;
  problemCount: number;
}

const ZIP_MTIME = new Date("2026-01-01T00:00:00Z");

/** Builds the desktop-compatible pack zip from problems_live, overlaid with `changes`, + the skill DAG. */
export async function buildPackZip(env: Env, version: string, changes: RawProblemFile[] = []): Promise<BuiltPack> {
  const { results } = await env.DB.prepare("SELECT * FROM problems_live ORDER BY elo, id").all<ProblemLiveRow>();
  const byId = new Map((results ?? []).map((r) => [r.id, rowToRaw(r)]));
  for (const c of changes) byId.set(c.id, c);
  const problems = [...byId.values()].sort((a, b) => a.elo - b.elo || a.id.localeCompare(b.id));
  const files: Zippable = {};
  const fileHashes: Record<string, string> = {};
  const countsByBand: Record<string, number> = Object.fromEntries(ELO_BANDS.map((b) => [b.key, 0]));
  const countsByMode: Record<ProblemMode, number> = { build: 0, debug: 0, extend: 0 };
  const skillIndex: Record<string, string[]> = {};
  const entries: Record<string, unknown>[] = [];

  for (const p of problems) {
    const path = problemPath(p);
    const bytes = strToU8(canonicalProblemJson(p));
    const sha = await sha256Hex(bytes);
    files[path] = bytes;
    fileHashes[path] = sha;
    countsByBand[bandFor(p.elo).key] = (countsByBand[bandFor(p.elo).key] ?? 0) + 1;
    countsByMode[p.mode]++;
    for (const s of p.skills) (skillIndex[s] ??= []).push(p.id);
    entries.push({
      id: p.id,
      slug: p.slug,
      title: p.title,
      elo: p.elo,
      mode: p.mode,
      estimated_minutes: p.estimated_minutes,
      skills: p.skills,
      path,
      sha256: sha,
    });
  }
  for (const k of Object.keys(skillIndex)) skillIndex[k]!.sort();

  const problemCounts: Record<string, number> = {};
  for (const [k, ids] of Object.entries(skillIndex)) problemCounts[k] = ids.length;
  const normalized = normalizeSkillTree(await loadSkillDefs(env), problemCounts);
  if (!normalized.ok) throw new Error(`skill_tree_invalid: ${normalized.error}`);
  const skillTree: SkillTreeFile = { version, excluded: SKILL_TREE.excluded, nodes: normalized.nodes };

  const manifest = {
    pack_id: PACK_ID,
    version,
    total_problems: problems.length,
    counts_by_elo_band: countsByBand,
    counts_by_mode: countsByMode,
    skill_index: skillIndex,
    problems: entries,
    files: fileHashes,
  };
  files["manifest.json"] = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
  files["skill_tree.json"] = strToU8(`${JSON.stringify(skillTree, null, 2)}\n`);

  const zip = zipSync(files, { level: 6, mtime: ZIP_MTIME });
  return { zip, sha256: await sha256Hex(zip), problemCount: problems.length };
}

export class AdminError extends Error {
  constructor(
    public status: number,
    public code: string,
    detail?: string,
  ) {
    super(detail ?? code);
  }
}

interface PublishOptions {
  version: string;
  releaseNotes: string;
  publishedBy: string;
  publishRequestId?: string | null;
}

/** Builds + uploads a new pack, activates it, marks approved staging items published. One publish runs at a time. */
export async function publishVersion(env: Env, opts: PublishOptions): Promise<PackRelease> {
  const release = await acquireLease(env, "publish", PUBLISH_LEASE_MS);
  if (!release) throw new AdminError(409, "publish_in_progress");
  try {
    return await publishLocked(env, opts);
  } finally {
    await release().catch(() => undefined); // it lapses by itself
  }
}

async function publishLocked(env: Env, opts: PublishOptions): Promise<PackRelease> {
  const { version, releaseNotes, publishedBy } = opts;
  if (!SEMVER_RE.test(version)) throw new AdminError(400, "invalid_version", "version must be MAJOR.MINOR.PATCH");
  if (utf8Length(releaseNotes) > RELEASE_NOTES_MAX_BYTES) throw new AdminError(400, "release_notes_too_long");
  const existing = await env.DB.prepare("SELECT 1 AS x FROM pack_releases WHERE version = ?1").bind(version).first();
  if (existing) throw new AdminError(409, "version_exists");
  const active = await getActiveRelease(env);
  if (active && semverCompare(version, active.version) <= 0)
    throw new AdminError(409, "version_not_newer", `active is ${active.version}`);

  // Claim the approved items, so none can be rejected while the pack that contains it is built and uploaded.
  // The lease is ours, so a row still 'publishing' was left behind by a publish that died: take it too.
  const { results: claimed } = await env.DB.prepare(
    `UPDATE staging_queue SET status = 'publishing' WHERE status IN ('approved', 'publishing')
     RETURNING id, payload_json, reviewed_at, created_at`,
  ).all<ClaimedRow>();
  const r2Key = `packs/${PACK_ID}-${version}.zip`;
  let uploaded = false;
  try {
    return await buildAndActivate(env, opts, claimed ?? [], r2Key, () => (uploaded = true));
  } catch (e) {
    // D1 can report an error for a batch that did commit. Then the release is live and nothing may be undone.
    const live = await env.DB.prepare("SELECT * FROM pack_releases WHERE version = ?1").bind(version).first<PackReleaseRow>();
    if (live) return toPackRelease(live);
    if (uploaded) await env.R2_PACKS_BUCKET.delete(r2Key).catch(() => console.error("orphaned pack left in R2", r2Key));
    await env.DB.prepare(
      "UPDATE staging_queue SET status = 'approved' WHERE status = 'publishing' AND id IN (SELECT value FROM json_each(?1))",
    )
      .bind(JSON.stringify((claimed ?? []).map((r) => r.id)))
      .run();
    throw e;
  }
}

interface ClaimedRow {
  id: string;
  payload_json: string;
  reviewed_at: number | null;
  created_at: number;
}

async function buildAndActivate(
  env: Env,
  opts: PublishOptions,
  claimed: ClaimedRow[],
  r2Key: string,
  onUpload: () => void,
): Promise<PackRelease> {
  const { version, releaseNotes, publishedBy } = opts;
  // RETURNING has no order; the latest review of a problem must win.
  const rows = [...claimed].sort((a, b) => (a.reviewed_at ?? 0) - (b.reviewed_at ?? 0) || a.created_at - b.created_at);
  const changes = new Map<string, RawProblemFile>();
  for (const r of rows) {
    const p = JSON.parse(r.payload_json) as RawProblemFile;
    changes.set(p.id, p);
  }
  // A rollback may have removed a skill since the item was approved.
  const skillIds = new Set((await loadSkillDefs(env)).map((d) => d.id));
  for (const p of changes.values()) {
    const issues = validateRawProblem(p, skillIds);
    if (issues.length > 0) throw new AdminError(409, "approved_problem_invalid", `${p.id}: ${issues.join("; ")}`);
  }

  const built = await buildPackZip(env, version, [...changes.values()]);
  if (built.problemCount === 0) throw new AdminError(409, "no_problems");
  onUpload();
  await env.R2_PACKS_BUCKET.put(r2Key, built.zip, {
    httpMetadata: { contentType: "application/zip" },
    customMetadata: { sha256: built.sha256, version },
    sha256: built.sha256,
  });

  const now = Date.now();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE pack_releases SET is_active = 0 WHERE is_active = 1"),
    env.DB.prepare(
      `INSERT INTO pack_releases (version, sha256, r2_key, size_bytes, problem_count, release_notes, is_active, published_at, published_by)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)`,
    ).bind(version, built.sha256, r2Key, built.zip.byteLength, built.problemCount, releaseNotes, now, publishedBy),
    env.DB.prepare(
      "UPDATE staging_queue SET status = 'published', published_version = ?1 WHERE id IN (SELECT value FROM json_each(?2))",
    ).bind(version, JSON.stringify(rows.map((r) => r.id))),
  ];
  for (const p of changes.values()) stmts.push(await upsertLiveProblem(env, p, version));
  if (opts.publishRequestId) {
    stmts.push(
      env.DB.prepare("UPDATE publish_requests SET status = 'published', resolved_at = ?1 WHERE id = ?2 AND status = 'pending'").bind(
        now,
        opts.publishRequestId,
      ),
    );
  }
  stmts.push(
    env.DB.prepare(
      "UPDATE publish_requests SET status = 'published', resolved_at = ?1 WHERE version = ?2 AND status = 'pending'",
    ).bind(now, version),
  );
  await env.DB.batch(stmts);
  return {
    version,
    sha256: built.sha256,
    r2Key,
    problemCount: built.problemCount,
    releaseNotes,
    isActive: true,
    publishedAt: new Date(now).toISOString(),
  };
}

/** Statements that put problems_live and skills_tree back to exactly what a release's zip contains. */
async function restoreCatalog(env: Env, row: PackReleaseRow): Promise<D1PreparedStatement[]> {
  const object = await env.R2_PACKS_BUCKET.get(row.r2_key);
  if (!object) throw new AdminError(409, "pack_missing", `${row.r2_key} is not in storage`);
  const zip = new Uint8Array(await object.arrayBuffer());
  if ((await sha256Hex(zip)) !== row.sha256) throw new AdminError(409, "pack_corrupt", `${row.r2_key} does not match its hash`);
  let entries = 0;
  let inflated = 0;
  const files = unzipSync(zip, {
    filter: (f) => {
      inflated += f.originalSize;
      if (++entries > UNZIP_MAX_ENTRIES || inflated > UNZIP_MAX_BYTES) throw new AdminError(409, "pack_too_large", row.r2_key);
      return true;
    },
  });
  const read = <T>(path: string): T => {
    const bytes = files[path];
    if (!bytes) throw new AdminError(409, "pack_corrupt", `${path} is missing from ${row.r2_key}`);
    return JSON.parse(strFromU8(bytes)) as T;
  };
  const problems = read<{ problems: { path: string }[] }>("manifest.json").problems.map((e) => read<RawProblemFile>(e.path));
  const { nodes } = read<SkillTreeFile>("skill_tree.json");

  const { results } = await env.DB.prepare("SELECT id, sha256 FROM problems_live").all<{ id: string; sha256: string }>();
  const live = new Map((results ?? []).map((r) => [r.id, r.sha256]));
  const stmts = [
    env.DB.prepare("DELETE FROM problems_live WHERE id NOT IN (SELECT value FROM json_each(?1))").bind(
      JSON.stringify(problems.map((p) => p.id)),
    ),
    env.DB.prepare("DELETE FROM skills_tree"),
    env.DB.prepare(
      `INSERT INTO skills_tree (id, label, prereqs_json, tier, min_elo, problem_count, updated_at)
       SELECT json_extract(value, '$.id'), json_extract(value, '$.label'), json_extract(value, '$.prereqs'),
              json_extract(value, '$.tier'), json_extract(value, '$.minElo'), json_extract(value, '$.problemCount'), ?2
         FROM json_each(?1)`,
    ).bind(JSON.stringify(nodes), Date.now()),
  ];
  for (const p of problems) {
    if (live.get(p.id) !== (await sha256Hex(canonicalProblemJson(p)))) stmts.push(await upsertLiveProblem(env, p, row.version));
  }
  return stmts;
}

/** Atomically makes `version` the single active release and restores its catalog. */
export async function activateRelease(env: Env, version: string): Promise<PackRelease> {
  const row = await env.DB.prepare("SELECT * FROM pack_releases WHERE version = ?1").bind(version).first<PackReleaseRow>();
  if (!row) throw new AdminError(404, "release_not_found");
  if (row.is_active === 1) return toPackRelease(row);
  await env.DB.batch([
    ...(await restoreCatalog(env, row)),
    env.DB.prepare("UPDATE pack_releases SET is_active = 0 WHERE is_active = 1 AND version != ?1").bind(version),
    env.DB.prepare("UPDATE pack_releases SET is_active = 1 WHERE version = ?1").bind(version),
  ]);
  return toPackRelease({ ...row, is_active: 1 });
}

export async function rollbackRelease(env: Env, version?: string | null): Promise<PackRelease> {
  if (version) {
    if (!SEMVER_RE.test(version)) throw new AdminError(400, "invalid_version");
    return activateRelease(env, version);
  }
  const active = await getActiveRelease(env);
  const prev = active
    ? await env.DB.prepare(
        // Strictly before the active one in (published_at, version) order, so equal timestamps cannot ping-pong.
        `SELECT * FROM pack_releases WHERE published_at < ?2 OR (published_at = ?2 AND version < ?1)
          ORDER BY published_at DESC, version DESC LIMIT 1`,
      )
        .bind(active.version, active.published_at)
        .first<PackReleaseRow>()
    : await env.DB.prepare("SELECT * FROM pack_releases ORDER BY published_at DESC, version DESC LIMIT 1").first<PackReleaseRow>();
  if (!prev) throw new AdminError(409, "no_previous_release");
  return activateRelease(env, prev.version);
}

// ───────────────────────────── staging review ─────────────────────────────

interface StagingRow {
  id: string;
  problem_id: string;
  payload_json: string;
  verify_passed: number;
  verify_report_json: string | null;
  status: StagingStatus;
  submitted_by: string;
  created_at: number;
  reviewed_at: number | null;
}

function toStagingItem(r: StagingRow): StagingItem {
  let p: Partial<RawProblemFile> = {};
  let report: BatchVerifyResult | null = null;
  try {
    p = JSON.parse(r.payload_json) as RawProblemFile;
  } catch {
    p = {};
  }
  try {
    report = r.verify_report_json ? (JSON.parse(r.verify_report_json) as BatchVerifyResult) : null;
  } catch {
    report = null;
  }
  return {
    id: r.id,
    problemId: r.problem_id,
    title: typeof p.title === "string" ? p.title : r.problem_id,
    elo: typeof p.elo === "number" ? p.elo : 0,
    mode: (MODES.includes(p.mode as ProblemMode) ? p.mode : "build") as ProblemMode,
    skills: Array.isArray(p.skills) ? p.skills.map(String) : [],
    status: r.status,
    verifyPassed: r.verify_passed === 1,
    verifyReport: report,
    submittedBy: r.submitted_by,
    createdAt: new Date(r.created_at).toISOString(),
    reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
  };
}

export async function upsertLiveProblem(env: Env, p: RawProblemFile, packVersion: string): Promise<D1PreparedStatement> {
  const sha = await sha256Hex(canonicalProblemJson(p));
  return env.DB.prepare(
    `INSERT INTO problems_live (id, slug, title, elo, mode, estimated_minutes, skills_json, prompt_md, starter_code,
       reference_solution, tests_py, hints_json, pack_version, sha256, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
     ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, title = excluded.title, elo = excluded.elo, mode = excluded.mode,
       estimated_minutes = excluded.estimated_minutes, skills_json = excluded.skills_json, prompt_md = excluded.prompt_md,
       starter_code = excluded.starter_code, reference_solution = excluded.reference_solution, tests_py = excluded.tests_py,
       hints_json = excluded.hints_json, pack_version = excluded.pack_version, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
  ).bind(
    p.id,
    p.slug,
    p.title,
    p.elo,
    p.mode,
    p.estimated_minutes,
    JSON.stringify(p.skills),
    p.prompt_md,
    p.starter_code,
    p.reference_solution,
    p.tests_py,
    JSON.stringify(p.hints),
    packVersion,
    sha,
    Date.now(),
  );
}

async function approveStaging(env: Env, id: string, reviewer: string, override: boolean): Promise<StagingItem> {
  const row = await env.DB.prepare("SELECT * FROM staging_queue WHERE id = ?1").bind(id).first<StagingRow>();
  if (!row) throw new AdminError(404, "staging_not_found");
  if (row.status !== "pending_review") throw new AdminError(409, "not_pending", `status is ${row.status}`);
  if (row.verify_passed !== 1 && !override)
    throw new AdminError(409, "verify_failed", "reference solution did not pass; resend with override=true to approve anyway");
  let payload: RawProblemFile;
  try {
    payload = JSON.parse(row.payload_json) as RawProblemFile;
  } catch {
    throw new AdminError(422, "payload_corrupt");
  }
  const defs = await loadSkillDefs(env);
  const issues = validateRawProblem(payload, new Set(defs.map((d) => d.id)));
  if (issues.length > 0) throw new AdminError(422, "payload_invalid", issues.join("; "));
  const now = Date.now();
  const res = await env.DB.prepare(
    "UPDATE staging_queue SET status = 'approved', reviewed_at = ?1, reviewed_by = ?2 WHERE id = ?3 AND status = 'pending_review'",
  )
    .bind(now, reviewer, id)
    .run();
  if ((res.meta.changes ?? 0) !== 1) throw new AdminError(409, "not_pending", "status changed concurrently");
  return toStagingItem({ ...row, status: "approved", reviewed_at: now });
}

async function rejectStaging(env: Env, id: string, reviewer: string, reason: string): Promise<StagingItem> {
  const row = await env.DB.prepare("SELECT * FROM staging_queue WHERE id = ?1").bind(id).first<StagingRow>();
  if (!row) throw new AdminError(404, "staging_not_found");
  if (row.status !== "pending_review" && row.status !== "approved")
    throw new AdminError(409, "not_reviewable", `status is ${row.status}`);
  const now = Date.now();
  const res = await env.DB.prepare(
    `UPDATE staging_queue SET status = 'rejected', reject_reason = ?1, reviewed_at = ?2, reviewed_by = ?3
      WHERE id = ?4 AND status IN ('pending_review', 'approved')`,
  )
    .bind(reason, now, reviewer, id)
    .run();
  if ((res.meta.changes ?? 0) !== 1) throw new AdminError(409, "not_reviewable", "status changed concurrently");
  return toStagingItem({ ...row, status: "rejected", reviewed_at: now });
}

async function buildQueue(env: Env): Promise<AdminQueueResponse> {
  const [staging, requests, releases, pin] = await Promise.all([
    env.DB.prepare(
      `SELECT id, problem_id, payload_json, verify_passed, verify_report_json, status, submitted_by, created_at, reviewed_at
         FROM staging_queue
        ORDER BY CASE status WHEN 'pending_review' THEN 0 WHEN 'publishing' THEN 1 WHEN 'approved' THEN 1 WHEN 'rejected' THEN 2 ELSE 3 END, created_at DESC
        LIMIT 200`,
    ).all<StagingRow>(),
    env.DB.prepare(
      "SELECT id, version, release_notes, requested_by, status, created_at FROM publish_requests ORDER BY created_at DESC LIMIT 50",
    ).all<{ id: string; version: string; release_notes: string; requested_by: string; status: PublishRequestItem["status"]; created_at: number }>(),
    listReleases(env),
    getPinStatus(env),
  ]);
  return {
    staging: (staging.results ?? []).map(toStagingItem),
    publishRequests: (requests.results ?? []).map((r) => ({
      id: r.id,
      version: r.version,
      releaseNotes: r.release_notes,
      requestedBy: r.requested_by,
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
    })),
    releases,
    pin,
  };
}

// ───────────────────────────── router ─────────────────────────────

function sameOriginOk(req: Request, env: Env): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return false; // browsers send it on every POST
  if (origin === env.PUBLIC_ORIGIN || origin === new URL(req.url).origin) return true;
  return devBypass(env) && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/** Parsed object body. An empty body is {} (some actions need none); a broken one is refused, never read as "no options". */
async function readBody(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const body = await readJsonStrict<unknown>(req, maxBytes);
  if (!body.ok) {
    if (body.reason === "empty") return {};
    throw body.reason === "too_large" ? new AdminError(413, "too_large") : new AdminError(400, "invalid_json");
  }
  if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) throw new AdminError(400, "invalid_json");
  return body.value as Record<string, unknown>;
}

export async function handleAdmin(
  req: Request,
  env: Env,
  _ctx: ExecutionContext,
  url: URL,
  identity: AccessIdentity,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/admin/")) return null;
  const reviewer = identity.email ?? identity.sub;
  const noStore = { headers: { "cache-control": "no-store" } };

  try {
    if (path === "/api/admin/queue") {
      if (req.method !== "GET") return apiError(405, "method_not_allowed");
      return json(await buildQueue(env), noStore);
    }
    if (req.method !== "POST") return apiError(405, "method_not_allowed");
    if (!sameOriginOk(req, env)) return apiError(403, "cross_origin_forbidden");

    const action = /^\/api\/admin\/queue\/([^/]+)\/(approve|reject)$/.exec(path);
    if (action) {
      const id = action[1]!; // a UUID, never percent-encoded
      const body = await readBody(req, 8192);
      if (action[2] === "approve") return json(await approveStaging(env, id, reviewer, body.override === true), noStore);
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!reason || reason.length > 500) return apiError(400, "invalid_reason", "reason: 1-500 chars");
      return json(await rejectStaging(env, id, reviewer, reason), noStore);
    }

    switch (path) {
      case "/api/admin/publish": {
        const body = await readBody(req, 16_384);
        if (typeof body.version !== "string") return apiError(400, "invalid_request", "version required");
        const release = await publishVersion(env, {
          version: body.version.trim(),
          releaseNotes: typeof body.releaseNotes === "string" ? body.releaseNotes.trim() : "",
          publishedBy: reviewer,
          publishRequestId: typeof body.publishRequestId === "string" ? body.publishRequestId : null,
        });
        return json(release, noStore);
      }
      case "/api/admin/rollback": {
        const body = await readBody(req, 4096);
        const version = typeof body.version === "string" && body.version.trim() ? body.version.trim() : null;
        return json(await rollbackRelease(env, version), noStore);
      }
      case "/api/admin/pin/set": {
        const body = await readBody(req, 1024);
        const pin = typeof body.pin === "string" ? body.pin : "";
        if (!PIN_RE.test(pin)) return apiError(400, "invalid_pin_format", "PIN must be 6-8 digits");
        return json(await setPin(env, pin), noStore);
      }
      case "/api/admin/pin/disarm":
        return json(await setPinEnabled(env, false), noStore);
      case "/api/admin/pin/arm":
        return json(await setPinEnabled(env, true), noStore);
      case "/api/admin/pin/reset-lockout":
        await resetLockouts(env);
        return json({ ok: true }, noStore);
      default:
        return apiError(404, "not_found");
    }
  } catch (e) {
    if (e instanceof AdminError) return apiError(e.status, e.code, e.message !== e.code ? e.message : undefined);
    if (e instanceof Error && e.message === "pin_not_configured") return apiError(409, "pin_not_configured");
    console.error("admin_error", path, e instanceof Error ? e.message : "unknown");
    return apiError(500, "admin_error");
  }
}
