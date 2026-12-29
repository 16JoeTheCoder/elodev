#!/usr/bin/env node
/**
 * Seeds the Elodev cloud (R2 + D1) with the repo-root problem pack.
 *
 *   node scripts/seed_root_pack.mjs --local  [--zip pack.zip] [--config apps/cloud/wrangler.jsonc] [--skip-schema]
 *   node scripts/seed_root_pack.mjs --remote [--zip pack.zip] [--config apps/cloud/wrangler.jsonc] [--skip-schema]
 *   --persist-to <dir> (with --local) keeps wrangler state in an isolated directory.
 *   add --dry-run to build + verify the zip and SQL without calling wrangler.
 *
 * Source: repo-root manifest.json + packs/**, or the zip given with --zip. A zip is never picked up by itself.
 * Every problem file is verified against manifest.files (sha256) and schema/problem.schema.json — any mismatch aborts.
 * Output zip layout (desktop loader format): manifest.json, packs/bN/elo_XXX.json, skill_tree.json.
 * Idempotent: INSERT OR REPLACE everywhere; the seeded version becomes the single active release.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACK_ID = "elodev-core";
const BUCKET = "elodev-packs";
const DB_NAME = "elodev";
const ZIP_MTIME = new Date("2026-01-01T00:00:00Z");
const MAX_STATEMENT_BYTES = 90_000;
const BANDS = [
  { key: "400-799", dir: "b1", max: 799 },
  { key: "800-1199", dir: "b2", max: 1199 },
  { key: "1200-1599", dir: "b3", max: 1599 },
  { key: "1600-1999", dir: "b4", max: 1999 },
  { key: "2000-2500", dir: "b5", max: Infinity },
];

function die(msg) {
  console.error(`\n[seed] ERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { target: null, config: "apps/cloud/wrangler.jsonc", skipSchema: false, dryRun: false, persistTo: null, zip: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--local" || a === "--remote") {
      if (args.target && args.target !== a) die("pass exactly one of --local / --remote");
      args.target = a;
    } else if (a === "--config") {
      args.config = argv[++i] ?? die("--config needs a path");
    } else if (a === "--zip") {
      args.zip = argv[++i] ?? die("--zip needs a path");
    } else if (a === "--persist-to") {
      args.persistTo = argv[++i] ?? die("--persist-to needs a directory");
    } else if (a === "--dry-run") {
      args.dryRun = true;
    } else if (a === "--skip-schema") {
      args.skipSchema = true;
    } else if (a === "-h" || a === "--help") {
      console.log("usage: node scripts/seed_root_pack.mjs --local|--remote [--zip pack.zip] [--config apps/cloud/wrangler.jsonc] [--persist-to dir] [--skip-schema] [--dry-run]");
      process.exit(0);
    } else {
      die(`unknown argument ${a}`);
    }
  }
  if (!args.target) die("pass --local or --remote");
  if (args.persistTo && args.target !== "--local") die("--persist-to only applies to --local");
  return args;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bandFor = (elo) => BANDS.find((b) => elo <= b.max) ?? BANDS[BANDS.length - 1];

/** Checks `value` against the JSON Schema keywords our schema uses. An unknown keyword aborts instead of being skipped. */
function schemaIssues(schema, value, at = "$") {
  const issues = [];
  const fail = (msg) => issues.push(`${at}: ${msg}`);
  const type = Array.isArray(value) ? "array" : value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value;
  const size = typeof value === "string" ? [...value].length : Array.isArray(value) ? value.length : 0;
  for (const [k, want] of Object.entries(schema)) {
    if (k === "type") {
      if (type !== want && !(want === "number" && type === "integer")) return [`${at}: expected ${want}, got ${type}`];
    } else if (k === "required") want.filter((p) => !(p in value)).forEach((p) => fail(`missing ${p}`));
    else if (k === "properties") {
      for (const [p, sub] of Object.entries(want)) if (p in value) issues.push(...schemaIssues(sub, value[p], `${at}.${p}`));
    } else if (k === "additionalProperties") {
      if (want === false) Object.keys(value).filter((p) => !(p in schema.properties)).forEach((p) => fail(`unexpected ${p}`));
    } else if (k === "items") value.forEach((v, i) => issues.push(...schemaIssues(want, v, `${at}[${i}]`)));
    else if (k === "pattern") new RegExp(want, "u").test(value) || fail(`does not match ${want}`);
    else if (k === "enum") want.includes(value) || fail(`must be one of ${want.join(", ")}`);
    else if (k === "minLength" || k === "minItems") size >= want || fail(`${k} ${want}`);
    else if (k === "maxLength" || k === "maxItems") size <= want || fail(`${k} ${want}`);
    else if (k === "minimum") value >= want || fail(`${k} ${want}`);
    else if (k === "maximum") value <= want || fail(`${k} ${want}`);
    else if (k === "uniqueItems") !want || new Set(value.map((v) => JSON.stringify(v))).size === value.length || fail("duplicate items");
    else if (!["$schema", "$id", "title", "description"].includes(k)) die(`schema keyword ${k} is not supported here`);
  }
  return issues;
}

// ───────────────────────────── load source pack ─────────────────────────────

function loadSource(zipPath) {
  /** @type {Record<string, Uint8Array>} */
  let entries = {};
  let source;
  if (zipPath) {
    if (!existsSync(zipPath)) die(`no such file: ${zipPath}`);
    source = basename(zipPath);
    entries = unzipSync(readFileSync(zipPath));
    if (!entries["manifest.json"]) die(`${source} has no manifest.json`);
  } else {
    source = "manifest.json + packs/**";
    const manifestPath = join(ROOT, "manifest.json");
    if (!existsSync(manifestPath)) die("no manifest.json at the repo root");
    entries["manifest.json"] = new Uint8Array(readFileSync(manifestPath));
    const manifest = JSON.parse(strFromU8(entries["manifest.json"]));
    for (const p of Object.keys(manifest.files ?? {})) {
      const norm = posix.normalize(p);
      if (norm.startsWith("..") || norm.startsWith("/")) die(`unsafe path in manifest.files: ${p}`);
      const abs = join(ROOT, ...norm.split("/"));
      if (!existsSync(abs)) die(`manifest lists missing file ${p}`);
      entries[norm] = new Uint8Array(readFileSync(abs));
    }
  }
  const manifest = JSON.parse(strFromU8(entries["manifest.json"]));
  if (!manifest || typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+$/.test(manifest.version))
    die("manifest.version must be semver MAJOR.MINOR.PATCH");
  if (!manifest.files || typeof manifest.files !== "object") die("manifest.files missing");
  if (!Array.isArray(manifest.problems)) die("manifest.problems missing");

  let mismatches = 0;
  for (const [p, expected] of Object.entries(manifest.files)) {
    const bytes = entries[p];
    if (!bytes) {
      console.error(`  missing: ${p}`);
      mismatches++;
      continue;
    }
    const actual = sha256(bytes);
    if (actual !== String(expected).toLowerCase()) {
      console.error(`  sha256 mismatch: ${p}\n    manifest ${expected}\n    actual   ${actual}`);
      mismatches++;
    }
  }
  for (const entry of manifest.problems) {
    if (!manifest.files[entry.path]) {
      console.error(`  problem ${entry.id} path ${entry.path} not in manifest.files`);
      mismatches++;
    }
  }
  if (mismatches > 0) die(`${mismatches} integrity failure(s) in ${source}`);

  const schema = JSON.parse(readFileSync(join(ROOT, "schema", "problem.schema.json"), "utf8"));
  const problems = manifest.problems.map((entry) => {
    const raw = JSON.parse(strFromU8(entries[entry.path]));
    const issues = schemaIssues(schema, raw);
    if (issues.length > 0) die(`${entry.path} breaks the schema:\n  ${issues.join("\n  ")}`);
    if (raw.id !== entry.id) die(`${entry.path}: id ${raw.id} != manifest ${entry.id}`);
    return { entry, raw };
  });

  let skillTreeBytes = entries["skill_tree.json"];
  if (!skillTreeBytes) {
    const p = join(ROOT, "packages", "contracts", "src", "skill_tree.json");
    if (!existsSync(p)) die("skill_tree.json not found in zip or packages/contracts/src");
    skillTreeBytes = new Uint8Array(readFileSync(p));
  }
  const skillTree = JSON.parse(strFromU8(skillTreeBytes));
  if (!Array.isArray(skillTree.nodes)) die("skill_tree.json has no nodes[]");

  return { source, entries, manifest, problems, skillTreeBytes, skillTree };
}

// ───────────────────────────── build zip ─────────────────────────────

function buildZip({ entries, manifest, problems, skillTreeBytes }) {
  /** @type {Record<string, Uint8Array>} */
  const files = { "manifest.json": entries["manifest.json"], "skill_tree.json": skillTreeBytes };
  for (const { entry } of problems) {
    const expectedDir = `packs/${bandFor(entry.elo).dir}/`;
    if (!entry.path.startsWith(expectedDir)) console.warn(`  warn: ${entry.path} is outside band dir ${expectedDir}`);
    files[entry.path] = entries[entry.path];
  }
  for (const p of Object.keys(manifest.files)) files[p] ??= entries[p];
  return zipSync(files, { level: 6, mtime: ZIP_MTIME });
}

// ───────────────────────────── SQL ─────────────────────────────

const lit = (v) => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) die(`non-finite number in SQL: ${v}`);
    return String(v);
  }
  // eslint-disable-next-line no-control-regex
  return `'${String(v).replace(/\u0000/g, "").replace(/'/g, "''")}'`;
};

function chunkedInsert(table, columns, rows) {
  const head = `INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES\n`;
  const out = [];
  let buf = [];
  let size = head.length;
  for (const row of rows) {
    const tuple = `(${row.map(lit).join(", ")})`;
    if (buf.length > 0 && size + tuple.length + 2 > MAX_STATEMENT_BYTES) {
      out.push(`${head}${buf.join(",\n")};`);
      buf = [];
      size = head.length;
    }
    buf.push(tuple);
    size += tuple.length + 2;
  }
  if (buf.length > 0) out.push(`${head}${buf.join(",\n")};`);
  return out;
}

function buildSql({ entries, manifest, problems, skillTree }, zipInfo) {
  const now = Date.now();
  const version = manifest.version;
  const stmts = [];

  stmts.push(
    ...chunkedInsert(
      "problems_live",
      ["id", "slug", "title", "elo", "mode", "estimated_minutes", "skills_json", "prompt_md", "starter_code", "reference_solution", "tests_py", "hints_json", "pack_version", "sha256", "updated_at"],
      problems.map(({ entry, raw }) => [
        raw.id,
        raw.slug,
        raw.title,
        raw.elo,
        raw.mode,
        raw.estimated_minutes,
        JSON.stringify(raw.skills),
        raw.prompt_md,
        raw.starter_code,
        raw.reference_solution,
        raw.tests_py,
        JSON.stringify(raw.hints),
        version,
        sha256(entries[entry.path]),
        now,
      ]),
    ),
  );

  // Upsert first, prune after: a failure in between leaves too many skills rather than none.
  stmts.push(
    ...chunkedInsert(
      "skills_tree",
      ["id", "label", "prereqs_json", "tier", "min_elo", "problem_count", "updated_at"],
      skillTree.nodes.map((n) => [n.id, n.label, JSON.stringify(n.prereqs ?? []), n.tier ?? 0, n.minElo ?? 400, n.problemCount ?? 0, now]),
    ),
  );

  stmts.push(`DELETE FROM skills_tree WHERE id NOT IN (${skillTree.nodes.map((n) => lit(n.id)).join(", ")});`);

  stmts.push(`UPDATE pack_releases SET is_active = 0 WHERE version != ${lit(version)};`);
  stmts.push(
    ...chunkedInsert(
      "pack_releases",
      ["version", "sha256", "r2_key", "size_bytes", "problem_count", "release_notes", "is_active", "published_at", "published_by"],
      [[version, zipInfo.sha256, zipInfo.r2Key, zipInfo.size, problems.length, `Seeded from ${zipInfo.source}`, 1, now, "seed"]],
    ),
  );
  return `-- generated by scripts/seed_root_pack.mjs (${new Date(now).toISOString()})\n${stmts.join("\n\n")}\n`;
}

// ───────────────────────────── wrangler ─────────────────────────────

function quoteArg(a) {
  if (process.platform !== "win32") return a;
  return /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
}

function wrangler(args) {
  const full = ["--yes", "wrangler", ...args];
  console.log(`[seed] $ npx ${full.join(" ")}`);
  const res = spawnSync("npx", full.map(quoteArg), { cwd: ROOT, stdio: "inherit", shell: process.platform === "win32" });
  if (res.status !== 0) die(`wrangler ${args.slice(0, 3).join(" ")} failed (exit ${res.status ?? res.signal})`);
}

// ───────────────────────────── main ─────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = resolve(ROOT, args.config);
  if (!existsSync(config)) die(`wrangler config not found: ${config}`);

  const src = loadSource(args.zip && resolve(args.zip));
  console.log(`[seed] source: ${src.source} — ${src.problems.length} problems, version ${src.manifest.version}`);
  if (src.problems.length !== src.manifest.total_problems && src.manifest.total_problems !== undefined)
    die(`manifest.total_problems=${src.manifest.total_problems} but problems[] has ${src.problems.length}`);

  const zip = buildZip(src);
  const version = src.manifest.version;
  const r2Key = `packs/${PACK_ID}-${version}.zip`;
  const outDir = join(tmpdir(), `elodev-seed-${version}`);
  mkdirSync(outDir, { recursive: true });
  const zipPath = join(outDir, `${PACK_ID}-${version}.zip`);
  writeFileSync(zipPath, zip);
  const zipInfo = { sha256: sha256(zip), size: zip.byteLength, r2Key, source: src.source };
  console.log(`[seed] zip ${zipPath} (${zip.byteLength} bytes, sha256 ${zipInfo.sha256})`);

  const sqlPath = join(outDir, "seed.sql");
  writeFileSync(sqlPath, buildSql(src, zipInfo), "utf8");
  console.log(`[seed] sql ${sqlPath}`);

  if (args.dryRun) {
    console.log("[seed] --dry-run: skipping wrangler (R2 upload + D1 execute)");
    return;
  }
  const common = [args.target, "--config", config];
  if (args.persistTo) common.push("--persist-to", resolve(args.persistTo));
  if (!args.skipSchema) {
    wrangler(["d1", "execute", DB_NAME, "--file", join(ROOT, "apps", "cloud", "src", "schema.sql"), "-y", ...common]);
  }
  wrangler(["r2", "object", "put", `${BUCKET}/${r2Key}`, "--file", zipPath, "--content-type", "application/zip", ...common]);
  wrangler(["d1", "execute", DB_NAME, "--file", sqlPath, "-y", ...common]);
  console.log(`[seed] done: ${PACK_ID}@${version} active (${args.target.slice(2)}), ${src.problems.length} problems, ${src.skillTree.nodes.length} skills`);
}

main();
