#!/usr/bin/env node
/**
 * Stages the bundled problem pack at src-tauri/resources/elodev-core.zip
 * (BUNDLED_PACK_RESOURCE).
 *
 *   1. If the repo root holds one or more `elodev-core-*.zip`, the newest one
 *      (by mtime) is verified and copied.
 *   2. Otherwise the zip is built from the repo-root problem stack:
 *        manifest.json + packs/** + packages/contracts/src/skill_tree.json (as skill_tree.json)
 *
 * Every file pinned by manifest.files (problems and any schema files) is copied and verified against manifest.files (hex SHA-256) and every
 * manifest entry must be present; any mismatch aborts the build.
 * Output is deterministic (fixed mtimes, sorted entries) and only rewritten when
 * the bytes change, so it never needlessly invalidates the Cargo build.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, zipSync } from "fflate";

const SRC_TAURI = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(SRC_TAURI, "..", "..", "..");
const OUT = join(SRC_TAURI, "resources", "elodev-core.zip");
const FIXED_MTIME = new Date("2025-01-01T00:00:00Z");

function fail(msg) {
  console.error(`[stage_root_pack] ERROR: ${msg}`);
  process.exit(1);
}
const log = (msg) => console.log(`[stage_root_pack] ${msg}`);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function parseJson(bytes, label) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (e) {
    return fail(`${label} is not valid JSON: ${e.message}`);
  }
}

const PROBLEM_KEYS = ["id", "slug", "title", "elo", "mode", "estimated_minutes", "skills", "prompt_md", "starter_code", "tests_py", "hints"];

/** Validates a pack given a lookup of zip-relative path → bytes. Returns the manifest. */
function validatePack(get, label) {
  const manifestBytes = get("manifest.json");
  if (!manifestBytes) fail(`${label}: manifest.json missing`);
  const manifest = parseJson(manifestBytes, `${label}: manifest.json`);
  const files = manifest.files;
  const problems = manifest.problems;
  if (!manifest.version || typeof manifest.version !== "string") fail(`${label}: manifest.version missing`);
  if (!files || typeof files !== "object") fail(`${label}: manifest.files missing`);
  if (!Array.isArray(problems)) fail(`${label}: manifest.problems missing`);
  const total = manifest.total_problems ?? manifest.totalProblems;
  if (total !== problems.length) fail(`${label}: total_problems=${total} but problems[] has ${problems.length}`);

  let mismatches = 0;
  for (const [path, expected] of Object.entries(files)) {
    const bytes = get(path);
    if (!bytes) {
      console.error(`  missing: ${path}`);
      mismatches++;
      continue;
    }
    const got = sha256(bytes);
    if (got !== String(expected).toLowerCase()) {
      console.error(`  sha256 mismatch: ${path}\n    manifest ${expected}\n    actual   ${got}`);
      mismatches++;
    }
  }
  const ids = new Set();
  for (const p of problems) {
    if (ids.has(p.id)) fail(`${label}: duplicate problem id ${p.id}`);
    ids.add(p.id);
    if (!(p.path in files)) fail(`${label}: problem ${p.id} path ${p.path} not listed in manifest.files`);
    if (String(files[p.path]).toLowerCase() !== String(p.sha256).toLowerCase()) fail(`${label}: problem ${p.id} sha256 disagrees with manifest.files`);
    const bytes = get(p.path);
    if (!bytes) continue;
    const raw = parseJson(bytes, `${label}: ${p.path}`);
    for (const k of PROBLEM_KEYS) if (!(k in raw)) fail(`${label}: ${p.path} lacks field ${k}`);
    if (raw.id !== p.id) fail(`${label}: ${p.path} id ${raw.id} ≠ manifest ${p.id}`);
  }
  if (mismatches) fail(`${label}: ${mismatches} file(s) failed SHA-256 verification against manifest.files`);

  const tree = get("skill_tree.json");
  if (!tree) fail(`${label}: skill_tree.json missing`);
  const treeJson = parseJson(tree, `${label}: skill_tree.json`);
  if (!Array.isArray(treeJson.nodes) || !treeJson.nodes.length) fail(`${label}: skill_tree.json has no nodes`);
  return manifest;
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function writeIfChanged(bytes) {
  mkdirSync(dirname(OUT), { recursive: true });
  if (existsSync(OUT) && sha256(readFileSync(OUT)) === sha256(bytes)) {
    log(`unchanged: ${relative(REPO_ROOT, OUT)} (sha256 ${sha256(bytes)})`);
    return;
  }
  const tmp = `${OUT}.tmp-${process.pid}`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, OUT);
  log(`wrote ${relative(REPO_ROOT, OUT)} (${bytes.length} bytes, sha256 ${sha256(bytes)})`);
}

function fromPrebuiltZip() {
  const zips = readdirSync(REPO_ROOT)
    .filter((n) => /^elodev-core-.*\.zip$/.test(n))
    .map((n) => ({ n, t: statSync(join(REPO_ROOT, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  if (!zips.length) return null;
  const path = join(REPO_ROOT, zips[0].n);
  const bytes = readFileSync(path);
  let entries;
  try {
    entries = unzipSync(new Uint8Array(bytes));
  } catch (e) {
    return fail(`${zips[0].n} is not a readable zip: ${e.message}`);
  }
  const manifest = validatePack((p) => entries[p], zips[0].n);
  log(`using prebuilt ${zips[0].n} (pack ${manifest.version}, ${manifest.problems.length} problems)`);
  return new Uint8Array(bytes);
}

function fromRepoRoot() {
  const manifestPath = join(REPO_ROOT, "manifest.json");
  const treePath = join(REPO_ROOT, "packages", "contracts", "src", "skill_tree.json");
  const packsDir = join(REPO_ROOT, "packs");
  if (!existsSync(manifestPath)) fail(`missing ${manifestPath}`);
  if (!existsSync(treePath)) fail(`missing ${treePath}`);
  if (!existsSync(packsDir)) fail(`missing ${packsDir}`);

  const entries = new Map();
  entries.set("manifest.json", readFileSync(manifestPath));
  entries.set("skill_tree.json", readFileSync(treePath));
  for (const full of walk(packsDir)) {
    const rel = relative(REPO_ROOT, full).split(sep).join("/");
    entries.set(rel, readFileSync(full));
  }
  // Any other file the manifest pins (e.g. schema/*.json) ships alongside the problems.
  const pinned = parseJson(entries.get("manifest.json"), "repo root: manifest.json").files ?? {};
  for (const rel of Object.keys(pinned)) {
    if (entries.has(rel)) continue;
    if (rel.includes("..") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) fail(`unsafe path in manifest.files: ${rel}`);
    const full = join(REPO_ROOT, ...rel.split("/"));
    if (existsSync(full)) entries.set(rel, readFileSync(full));
  }
  const manifest = validatePack((p) => entries.get(p), "repo root");
  for (const rel of entries.keys()) {
    if (rel.startsWith("packs/") && !(rel in manifest.files)) fail(`packs file not listed in manifest.files: ${rel}`);
  }

  const zipInput = {};
  for (const rel of [...entries.keys()].sort()) {
    zipInput[rel] = [new Uint8Array(entries.get(rel)), { mtime: FIXED_MTIME, level: 9 }];
  }
  const bytes = zipSync(zipInput, { mtime: FIXED_MTIME });
  // Round-trip check: the archive we are about to ship must validate on its own.
  const back = unzipSync(bytes);
  validatePack((p) => back[p], "staged zip");
  log(`built from repo root (pack ${manifest.version}, ${manifest.problems.length} problems, ${entries.size} files)`);
  return bytes;
}

const bytes = fromPrebuiltZip() ?? fromRepoRoot();
writeIfChanged(bytes);
