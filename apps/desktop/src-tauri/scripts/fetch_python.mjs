#!/usr/bin/env node
/**
 * Fetches a relocatable CPython 3.12 (astral-sh/python-build-standalone,
 * `install_only_stripped`) for the Tauri target triple, extracts it into
 * src-tauri/resources/python/, installs jedi + pytest into its own
 * site-packages and asserts they import.
 *
 * Idempotent: exits early when the interpreter already exists and
 * the pinned jedi + pytest versions import.
 *
 * Env:
 *   TAURI_ENV_TARGET_TRIPLE  target triple (set by the Tauri CLI); host triple otherwise
 *   GITHUB_TOKEN             optional, raises the GitHub API rate limit
 *   ELODEV_PYTHON_FORCE=1    re-download even if a working runtime is present
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const SRC_TAURI = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESOURCES = join(SRC_TAURI, "resources");
const PYTHON_DIR = join(RESOURCES, "python");
// Bump these together; the release tag decides which CPython 3.12 patch version ships.
const RELEASE_TAG = "20261215";
const RELEASE_API = `https://api.github.com/repos/astral-sh/python-build-standalone/releases/tags/${RELEASE_TAG}`;
const PY_MINOR = "3.12";
const PINS = { jedi: "0.20.2", pytest: "9.2.0" };
const PACKAGES = Object.entries(PINS).map(([name, version]) => `${name}==${version}`);
// Fails unless the runtime holds the pinned versions, so a stale staged runtime is replaced.
const PIN_CHECK = `import jedi, pytest; assert (jedi.__version__, pytest.__version__) == ("${PINS.jedi}", "${PINS.pytest}")`;

function fail(msg) {
  console.error(`[fetch_python] ERROR: ${msg}`);
  process.exit(1);
}

function log(msg) {
  console.log(`[fetch_python] ${msg}`);
}

function hostTriple() {
  const { platform, arch } = process;
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "win32" && arch === "arm64") return "aarch64-pc-windows-msvc";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-gnu";
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  return fail(`unsupported host ${platform}/${arch}`);
}

const triple = (process.env.TAURI_ENV_TARGET_TRIPLE || "").trim() || hostTriple();
const targetIsWindows = triple.includes("windows");
const hostIsWindows = process.platform === "win32";
const pythonExe = targetIsWindows ? join(PYTHON_DIR, "python.exe") : join(PYTHON_DIR, "bin", "python3");
const canExecute = targetIsWindows === hostIsWindows;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: opts.quiet ? "pipe" : "inherit", encoding: "utf8", ...opts });
  if (r.error) return { ok: false, out: String(r.error) };
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function runtimeWorks() {
  if (!existsSync(pythonExe)) return false;
  if (!canExecute) return true; // cross-target build: presence is all we can check
  return run(pythonExe, ["-I", "-c", PIN_CHECK], { quiet: true }).ok;
}

function systemTar() {
  if (hostIsWindows) {
    const sys = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (existsSync(sys)) return sys;
  }
  return "tar";
}

async function githubJson(url) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "elodev-build", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) fail(`GitHub API ${url} → HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

function pickAsset(release) {
  const escaped = triple.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^cpython-${PY_MINOR.replace(".", "\\.")}\\.(\\d+)\\+\\d+-${escaped}-install_only_stripped\\.tar\\.gz$`);
  const matches = release.assets
    .map((a) => ({ a, m: re.exec(a.name) }))
    .filter((x) => x.m)
    .sort((x, y) => Number(y.m[1]) - Number(x.m[1]));
  if (!matches.length) fail(`no CPython ${PY_MINOR} install_only_stripped asset for ${triple} in ${release.tag_name}`);
  return matches[0].a;
}

async function expectedSha256(release, asset) {
  if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:")) return asset.digest.slice(7).toLowerCase();
  const sums = release.assets.find((a) => a.name === "SHA256SUMS");
  if (sums) {
    const res = await fetch(sums.browser_download_url, { headers: { "User-Agent": "elodev-build" } });
    if (!res.ok) fail(`SHA256SUMS download → HTTP ${res.status}`);
    for (const line of (await res.text()).split(/\r?\n/)) {
      const [hash, name] = line.trim().split(/\s+/);
      if (name === asset.name) return hash.toLowerCase();
    }
  }
  const side = release.assets.find((a) => a.name === `${asset.name}.sha256`);
  if (side) {
    const res = await fetch(side.browser_download_url, { headers: { "User-Agent": "elodev-build" } });
    if (res.ok) return (await res.text()).trim().split(/\s+/)[0].toLowerCase();
  }
  return fail(`no published SHA-256 for ${asset.name}`);
}

async function downloadOnce(url, dest) {
  const res = await fetch(url, { headers: { "User-Agent": "elodev-build" }, redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const hash = createHash("sha256");
  const src = Readable.fromWeb(res.body);
  src.on("data", (chunk) => hash.update(chunk));
  await pipeline(src, createWriteStream(dest));
  return hash.digest("hex");
}

async function download(url, dest, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await downloadOnce(url, dest);
    } catch (e) {
      const why = e?.cause?.message || e?.cause?.code || e?.message || String(e);
      if (i >= attempts) return fail(`download ${url} failed after ${attempts} attempts: ${why}`);
      log(`download attempt ${i} failed (${why}); retrying`);
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

async function main() {
  if (process.env.ELODEV_PYTHON_FORCE !== "1" && runtimeWorks()) {
    log(`runtime already present for ${triple} (${pythonExe}); pinned jedi + pytest import OK — skipping`);
    return;
  }
  mkdirSync(RESOURCES, { recursive: true });

  log(`resolving python-build-standalone ${RELEASE_TAG} for ${triple}`);
  const release = await githubJson(RELEASE_API);
  const asset = pickAsset(release);
  const sha = await expectedSha256(release, asset);
  log(`${release.tag_name}: ${asset.name} (${(asset.size / 1048576).toFixed(1)} MiB)`);

  const work = mkdtempSync(join(tmpdir(), "elodev-python-"));
  try {
    const archive = join(work, asset.name);
    const got = await download(asset.browser_download_url, archive);
    if (got !== sha) fail(`SHA-256 mismatch for ${asset.name}: expected ${sha}, got ${got}`);
    log("checksum verified; extracting");

    const staging = join(work, "extract");
    mkdirSync(staging);
    const tar = run(systemTar(), ["-xzf", archive, "-C", staging]);
    if (!tar.ok) fail(`tar extraction failed: ${tar.out}`);
    const extracted = join(staging, "python");
    if (!existsSync(extracted)) fail("archive did not contain a top-level python/ directory");

    rmSync(PYTHON_DIR, { recursive: true, force: true });
    try {
      renameSync(extracted, PYTHON_DIR);
    } catch {
      // cross-device temp dir: fall back to a copy via tar round-trip
      const copy = run(systemTar(), ["-xzf", archive, "-C", RESOURCES]);
      if (!copy.ok) fail(`could not place runtime into ${PYTHON_DIR}: ${copy.out}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  if (!existsSync(pythonExe)) fail(`interpreter missing after extraction: ${pythonExe}`);
  if (!canExecute) {
    log(`cross-target (${triple}) on ${process.platform}: cannot run the interpreter to install ${PACKAGES.join(", ")}`);
    fail("build on the target OS so jedi + pytest can be installed into the bundled runtime");
  }

  const hasPip = run(pythonExe, ["-I", "-m", "pip", "--version"], { quiet: true }).ok;
  if (!hasPip) {
    log("pip missing; bootstrapping with ensurepip");
    if (!run(pythonExe, ["-I", "-m", "ensurepip", "--default-pip"]).ok) fail("ensurepip failed");
  }
  log(`installing ${PACKAGES.join(", ")}`);
  const pip = run(pythonExe, [
    "-I",
    "-m",
    "pip",
    "install",
    "--no-cache-dir",
    "--disable-pip-version-check",
    "--no-warn-script-location",
    "--retries",
    "5",
    "--timeout",
    "60",
    "--upgrade",
    ...PACKAGES,
  ]);
  if (!pip.ok) fail("pip install failed");

  const check = run(pythonExe, ["-I", "-c", "import jedi, pytest, sys; print(sys.version.split()[0], jedi.__version__, pytest.__version__)"], {
    quiet: true,
  });
  if (!check.ok) fail(`import check failed: ${check.out}`);
  log(`ready: python/jedi/pytest = ${check.out.trim()}`);
}

main().catch((e) => fail(`${e?.stack || e}${e?.cause ? `\ncause: ${e.cause?.stack || e.cause}` : ""}`));

