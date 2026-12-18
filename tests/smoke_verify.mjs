#!/usr/bin/env node
/**
 * End-to-end smoke verification. Exercises the REAL Rust crate, Worker (wrangler dev, local D1/R2),
 * Python sandbox and shared rules; nothing under test is mocked. Two external identity providers
 * (Supabase /auth/v1/user and the Cloudflare Access JWKS) are replaced by local test doubles.
 *
 *   node tests/smoke_verify.mjs            # everything
 *   node tests/smoke_verify.mjs --no-rust  # skip cargo test
 *
 * Needs: pnpm install, apps/web/dist (built on demand), staged resources/python for the sandbox.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { strFromU8, unzipSync } from "fflate";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLOUD = join(ROOT, "apps/cloud");
const TAURI = join(ROOT, "apps/desktop/src-tauri");
const WRANGLER = join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const WIN = process.platform === "win32";
const SKIP_RUST = process.argv.includes("--no-rust");
const TMP = mkdtempSync(join(tmpdir(), "elodev-smoke-"));
const STATE = join(TMP, "state");

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const b64url = (b) => Buffer.from(b).toString("base64url");
const raw = (id) => {
  const entry = manifest.problems.find((p) => p.id === id);
  return JSON.parse(readFileSync(join(ROOT, entry.path), "utf8"));
};

let passed = 0;
const failures = [];
const children = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL  ${name}\n        ${String(e?.message ?? e).split("\n").slice(0, 8).join("\n        ")}`);
  }
}

function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (WIN) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createTcpServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

function start(cmd, args, opts) {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: !WIN, ...opts });
  child.log = "";
  child.stdout.on("data", (d) => (child.log += d));
  child.stderr.on("data", (d) => (child.log += d));
  children.push(child);
  return child;
}

async function waitFor(url, child, ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`process exited early:\n${child.log.slice(-2000)}`);
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`timeout waiting for ${url}:\n${child.log.slice(-2000)}`);
}

function wrangler(args) {
  const r = spawnSync(process.execPath, [WRANGLER, ...args], { cwd: CLOUD, encoding: "utf8", env: { ...process.env, CI: "1" } });
  if (r.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(r.stdout + r.stderr).slice(-2000)}`);
  return r.stdout;
}

function d1(sql) {
  const out = wrangler(["d1", "execute", "elodev", "--local", "--persist-to", STATE, "--json", "--command", sql]);
  return JSON.parse(out.slice(out.indexOf("[")))[0].results;
}

const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));

/** Bundle a TS entry with the esbuild that ships with wrangler and import it. */
async function importTs(entry, name) {
  const req = createRequire(createRequire(join(ROOT, "package.json")).resolve("wrangler/package.json"));
  const esbuild = req("esbuild");
  const out = join(TMP, `${name}.mjs`);
  await esbuild.build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "import"], outfile: out, logLevel: "silent" });
  return import(pathToFileURL(out).href);
}

async function main() {
  // ───────── 1. root pack ─────────
  console.log("\n[1] root pack");
  await check("200 problems, every file matches its manifest sha256", () => {
    assert.equal(manifest.problems.length, 200);
    for (const p of manifest.problems) assert.equal(manifest.files[p.path], p.sha256, p.id);
    for (const [path, want] of Object.entries(manifest.files)) assert.equal(sha256(readFileSync(join(ROOT, path))), want, path);
  });
  await check("every problem skill exists in the DAG; DAG is acyclic with correct tiers", () => {
    const tree = JSON.parse(readFileSync(join(ROOT, "packages/contracts/src/skill_tree.json"), "utf8"));
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    for (const p of manifest.problems) for (const s of p.skills) assert.ok(byId.has(s), `${p.id}: ${s}`);
    const depth = (id, seen = []) => {
      assert.ok(!seen.includes(id), `cycle at ${id}`);
      const n = byId.get(id);
      return n.prereqs.length ? 1 + Math.max(...n.prereqs.map((q) => depth(q, [...seen, id]))) : 0;
    };
    for (const n of tree.nodes) assert.equal(depth(n.id), n.tier, n.id);
  });
  await check("staged desktop resource zip contains all 200 files byte-identical", () => {
    const zip = unzipSync(readFileSync(join(TAURI, "resources/elodev-core.zip")));
    for (const [path, want] of Object.entries(manifest.files)) assert.equal(sha256(zip[path]), want, path);
    assert.ok(zip["manifest.json"] && zip["skill_tree.json"]);
  });

  // ───────── 2. shared rating rules ─────────
  console.log("\n[2] rating + skills (packages/contracts)");
  const C = await importTs(join(ROOT, "packages/contracts/src/index.ts"), "contracts");
  const solve = (problemId, problemElo, grade = "hard", skipAttempt = false) => ({ problemId, problemElo, grade, skipAttempt });
  await check("placement 1200 shows '1200?' and locks after exactly 2 in-band solves", () => {
    const r0 = C.computeRating(1200, []);
    assert.equal(r0.displayElo, "1200?");
    assert.equal(r0.provisionalSolvesLeft, 2);
    const r1 = C.computeRating(1200, [solve("a", 1210)]);
    assert.equal(r1.provisionalSolvesLeft, 1);
    const below = C.computeRating(1200, [solve("a", 1210), solve("b", 500)]);
    assert.equal(below.provisional, true, "out-of-band solve must not lock placement");
    const r2 = C.computeRating(1200, [solve("a", 1210), solve("b", 1220)]);
    assert.equal(r2.provisional, false);
    assert.equal(r2.displayElo, String(r2.elo));
  });
  await check("solving a problem below the placement floor never lowers Elo", () => {
    const high = [2000, 1900, 1800].map((e, i) => solve(`h${i}`, e));
    const before = C.computeRating(800, high).elo;
    assert.equal(C.computeRating(800, [...high, solve("low", 450)]).elo, before);
  });
  await check("visible Elo never drops over 500 random attempts including fails", () => {
    const hist = [];
    let prev = C.computeRating(800, hist).elo;
    let rose = false;
    for (let i = 0; i < 500; i++) {
      const grade = ["fail", "hard", "easy"][Math.floor(Math.random() * 3)];
      hist.push(solve(`p${Math.floor(Math.random() * 200)}`, 400 + Math.floor(Math.random() * 2100), grade, Math.random() < 0.1));
      const now = C.computeRating(800, hist).elo;
      assert.ok(now >= prev, `${prev} -> ${now}`);
      if (grade === "fail") assert.equal(now, prev, "a fail must not move the rating");
      rose ||= now > prev;
      prev = now;
    }
    assert.ok(rose);
  });
  await check("passing a skill-skip practices target + ancestors and unlocks children", () => {
    const before = new Map(C.deriveSkillNodes(C.SKILL_TREE.nodes, {}, []).map((n) => [n.id, n.state]));
    assert.equal(before.get("decorators"), "locked");
    assert.equal(before.get("variables-types"), "unlocked");
    const after = new Map(C.deriveSkillNodes(C.SKILL_TREE.nodes, {}, ["decorators"]).map((n) => [n.id, n.state]));
    for (const id of ["decorators", "functions-scope", "lists", "for-loops", "conditionals", "variables-types"]) assert.equal(after.get(id), "practiced", id);
    assert.equal(after.get("generators"), "locked");
    assert.equal(after.get("type-annotations"), "unlocked");
  });

  // ───────── 3. Rust ─────────
  if (!SKIP_RUST) {
    console.log("\n[3] desktop crate (cargo test)");
    await check("cargo test passes, including root-pack deserialization and Elo engine", () => {
      const r = spawnSync("cargo", ["test", "--manifest-path", join(TAURI, "Cargo.toml")], { encoding: "utf8", maxBuffer: 1 << 26 });
      const out = r.stdout + r.stderr;
      assert.equal(r.status, 0, out.slice(-3000));
      const ok = [...out.matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]);
      assert.ok(ok.some((n) => n.includes("repo_root_pack_deserializes")), "root pack test did not run");
      for (const mod of ["elo_engine", "python_worker", "pack_loader", "db", "sync_client"])
        assert.ok(ok.some((n) => n.startsWith(`${mod}::`)), `no passing tests in ${mod}`);
      console.log(`        ${ok.length} rust tests passed`);
    });
  }

  // ───────── 4. Access JWT verification ─────────
  console.log("\n[4] Cloudflare Access verification");
  const jose = await import(pathToFileURL(createRequire(join(CLOUD, "package.json")).resolve("jose")).href);
  const access = await importTs(join(CLOUD, "src/auth/cf_access.ts"), "cf_access");
  const good = await jose.generateKeyPair("RS256", { extractable: true });
  const evil = await jose.generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await jose.exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const team = "smoke.cloudflareaccess.com";
  const aud = "a".repeat(64);
  const mint = (key, over = {}) =>
    new jose.SignJWT({ email: "admin@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setSubject("u1")
      .setIssuer(over.iss ?? `https://${team}`)
      .setAudience(over.aud ?? aud)
      .setIssuedAt()
      .setExpirationTime(over.exp ?? "5m")
      .sign(key);
  const accessEnv = { CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: aud, DEV_BYPASS_ACCESS: "false" };
  const verifyWith = (token, env = accessEnv) =>
    access.verifyAccess(new Request("https://x/", { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} }), env);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url === `https://${team}/cdn-cgi/access/certs`) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
    if (url.includes("cloudflareaccess.com")) throw new Error("unreachable");
    return realFetch(input, init);
  };
  await check("valid token accepted; missing, forged, wrong-aud, wrong-iss, expired, alg=none rejected", async () => {
    assert.equal((await verifyWith(await mint(good.privateKey)))?.email, "admin@example.com");
    assert.equal(await verifyWith(null), null);
    assert.equal(await verifyWith(await mint(evil.privateKey)), null, "forged signature");
    assert.equal(await verifyWith(await mint(good.privateKey, { aud: "other" })), null, "audience");
    assert.equal(await verifyWith(await mint(good.privateKey, { iss: "https://evil.cloudflareaccess.com" })), null, "issuer");
    assert.equal(await verifyWith(await mint(good.privateKey, { exp: Math.floor(Date.now() / 1000) - 600 })), null, "expired");
    const none = `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify({ iss: `https://${team}`, aud, sub: "u1", email: "a@b" }))}.`;
    assert.equal(await verifyWith(none), null, "alg none");
    assert.equal(await verifyWith(await mint(good.privateKey), { ...accessEnv, CF_ACCESS_AUD: "" }), null, "unconfigured must fail closed");
    assert.equal(await verifyWith(await mint(good.privateKey), { ...accessEnv, CF_ACCESS_TEAM_DOMAIN: "down.cloudflareaccess.com" }), null, "JWKS outage must fail closed");
  });
  globalThis.fetch = realFetch;

  // ───────── 5. live worker ─────────
  console.log("\n[5] worker + D1 + R2 + sandbox");
  if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) {
    const r = spawnSync("npx", ["--yes", "pnpm@9.15.9", "--filter", "@elodev/web", "build"], { cwd: ROOT, shell: WIN, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`web build failed\n${r.stdout}${r.stderr}`);
  }

  const bundledPy = join(TAURI, "resources/python", WIN ? "python.exe" : "bin/python3");
  const sandboxPort = await freePort();
  const SANDBOX_SECRET = b64url(randomBytes(24));
  const sandbox = start(existsSync(bundledPy) ? bundledPy : "python3", ["-u", join(ROOT, "infra/sandbox/runner.py")], {
    env: { ...process.env, PORT: String(sandboxPort), SANDBOX_SECRET, ELODEV_SANDBOX_ALLOW_INSECURE_DEV: "1", ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S: "8" },
  });
  const sandboxUrl = `http://127.0.0.1:${sandboxPort}`;
  await waitFor(`${sandboxUrl}/healthz`, sandbox);

  const verify = (items, secret = SANDBOX_SECRET) =>
    fetch(`${sandboxUrl}/verify-batch`, { method: "POST", headers: { "content-type": "application/json", "x-sandbox-secret": secret }, body: JSON.stringify({ items }) });
  await check("sandbox: pass / fail / infinite loop / env theft / bad secret / >10 items", async () => {
    const t = "from solution import f\n\ndef test_f():\n    assert f() == 1\n";
    const res = await (
      await verify([
        { id: "ok", code: "def f():\n    return 1\n", testsPy: t },
        { id: "bad", code: "def f():\n    return 2\n", testsPy: t },
        { id: "loop", code: "def f():\n    while True: pass\n", testsPy: t },
        { id: "env", code: "import os\ndef f():\n    raise RuntimeError('ENV=' + repr(dict(os.environ)))\n", testsPy: t },
      ])
    ).json();
    const by = Object.fromEntries(res.results.map((r) => [r.id, r]));
    assert.equal(by.ok.passed, true, JSON.stringify(by.ok));
    assert.equal(by.bad.passed, false);
    assert.equal(by.loop.timedOut, true);
    assert.match(by.env.output, /ENV=/);
    assert.ok(!by.env.output.includes(SANDBOX_SECRET) && !/SANDBOX_SECRET|USERPROFILE|HOME=/.test(by.env.output), by.env.output);
    assert.equal((await verify([{ id: "x", code: "", testsPy: "" }], "wrong")).status, 401);
    assert.equal((await verify(Array.from({ length: 11 }, (_, i) => ({ id: String(i), code: "", testsPy: "" })))).status, 400);
  });

  // Supabase identity double: only the GET /auth/v1/user contract the Worker consumes.
  const supa = createServer((req, res) => {
    const ok = req.url === "/auth/v1/user" && req.headers.apikey === "anon" && req.headers.authorization === "Bearer sb-valid";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(ok ? JSON.stringify({ id: "sb-user-1", app_metadata: { provider: "github" }, user_metadata: { full_name: 'Smoke <b>"Tester"</b>' } }) : "{}");
  });
  await new Promise((r) => supa.listen(0, "127.0.0.1", r));
  const supaUrl = `http://127.0.0.1:${supa.address().port}`;

  wrangler(["d1", "execute", "elodev", "--local", "--persist-to", STATE, "--file", "src/schema.sql"]);
  const seed = spawnSync(process.execPath, [join(ROOT, "scripts/seed_root_pack.mjs"), "--local", "--persist-to", STATE], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } });
  if (seed.status !== 0) throw new Error(`seed failed\n${(seed.stdout + seed.stderr).slice(-3000)}`);

  const MCP_TOKEN = b64url(randomBytes(24));
  // Secrets go in an env file outside the repo, never on a command line.
  const envFile = join(TMP, "worker.env");
  const startWorker = async (bypass) => {
    writeFileSync(
      envFile,
      Object.entries({
        JWT_SIGNING_SECRET: b64url(randomBytes(48)),
        SANDBOX_SECRET,
        ADMIN_MCP_TOKEN: MCP_TOKEN,
        PIN_ATTEMPT_PEPPER: b64url(randomBytes(16)),
        CF_ACCESS_TEAM_DOMAIN: team,
        CF_ACCESS_AUD: aud,
        SUPABASE_URL: supaUrl,
        SUPABASE_ANON_KEY: "anon",
        FLY_SANDBOX_URL: sandboxUrl,
        DEV_BYPASS_ACCESS: String(bypass),
      })
        .map(([k, v]) => `${k}="${v}"`)
        .join("\n"),
    );
    const port = await freePort();
    const child = start(process.execPath, [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()), "--persist-to", STATE, "--env-file", envFile, "--show-interactive-dev-session=false"], {
      cwd: CLOUD,
      env: { ...process.env, CI: "1" },
    });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(`${base}/api/stats`, child);
    return { base, child };
  };
  const post = (base, path, body, headers = {}) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });

  // 5a. Access enforced
  let w = await startWorker(false);
  const strictWorkerLogs = w.child;
  await check("admin API + page + MCP fail closed with 401", async () => {
    const forged = await mint(evil.privateKey);
    for (const headers of [{}, { "Cf-Access-Jwt-Assertion": forged }, { "Cf-Access-Jwt-Assertion": "garbage" }, { cookie: `CF_Authorization=${forged}` }]) {
      for (const p of ["/api/admin/queue", "/admin", "/admin/x"]) assert.equal((await fetch(w.base + p, { headers })).status, 401, p);
      assert.equal((await post(w.base, "/api/admin/rollback", {}, headers)).status, 401);
      assert.equal((await post(w.base, "/api/admin/pin/set", { pin: "123456" }, headers)).status, 401);
      assert.equal((await post(w.base, "/mcp", {}, headers)).status, 401);
    }
    for (const p of ["//api/admin/queue", "/api/admin%2Fqueue", "/API/admin/queue"]) {
      const r = await fetch(w.base + p);
      assert.ok(!(await r.text()).includes('"staging"'), `${p} leaked the queue`);
    }
    assert.equal((await post(w.base, "/mcp", {}, { authorization: "Bearer wrong-token-wrong-token" })).status, 401);
    assert.deepEqual(d1("SELECT COUNT(*) AS n FROM admin_settings"), [{ n: 0 }]);
  });
  await check("seeded catalog is served: stats, OTA manifest, downloadable verified zip, SPA", async () => {
    const stats = await (await fetch(`${w.base}/api/stats`)).json();
    assert.equal(stats.problemCount, 200);
    const idx = await (await fetch(`${w.base}/api/packs/manifest.json`)).json();
    assert.equal(idx.activeVersion, manifest.version);
    const zip = new Uint8Array(await (await fetch(`${w.base}/api/packs/download/${idx.activeVersion}`)).arrayBuffer());
    assert.equal(sha256(zip), idx.sha256);
    assert.equal(zip.length, idx.sizeBytes);
    const spa = await fetch(`${w.base}/leaderboard`);
    assert.match(await spa.text(), /<div id="root">/);
    assert.equal((await fetch(`${w.base}/api/nope`)).status, 404);
  });

  // 5b. loopback claim
  const handle = "smoke-tester";
  let tokens;
  await check("loopback claim: exchange → PKCE token; wrong verifier and code replay rejected", async () => {
    const verifier = b64url(randomBytes(32));
    const state = b64url(randomBytes(16));
    const req = { supabaseAccessToken: "sb-valid", port: 45671, state, challenge: b64url(createHash("sha256").update(verifier).digest()), handle };
    assert.equal((await post(w.base, "/api/auth/exchange", { ...req, supabaseAccessToken: "nope" })).status, 401);
    const codeFrom = async () => {
      const r = await post(w.base, "/api/auth/exchange", req);
      const j = await r.json();
      assert.equal(r.status, 200, JSON.stringify(j));
      const u = new URL(j.redirectUrl);
      assert.equal(u.origin, "http://127.0.0.1:45671");
      assert.equal(u.searchParams.get("state"), state);
      return u.searchParams.get("code");
    };
    const c1 = await codeFrom();
    assert.equal((await post(w.base, "/api/auth/token", { code: c1, codeVerifier: b64url(randomBytes(32)) })).status, 400);
    assert.equal((await post(w.base, "/api/auth/token", { code: c1, codeVerifier: verifier })).status, 400, "code must burn after a wrong verifier");
    const c2 = await codeFrom();
    const r = await post(w.base, "/api/auth/token", { code: c2, codeVerifier: verifier });
    tokens = await r.json();
    assert.equal(r.status, 200, JSON.stringify(tokens));
    assert.equal(tokens.handle, handle);
    assert.equal((await post(w.base, "/api/auth/token", { code: c2, codeVerifier: verifier })).status, 400, "replay");
  });
  const claim = (items, placementElo = 400) =>
    post(w.base, "/api/sync/claim", { deviceId: "smoke", placementElo, items }, { authorization: `Bearer ${tokens.accessToken}` });
  const item = (id, code) => ({ localId: randomUUID(), problemId: id, packVersion: manifest.version, code, grade: "easy", skipAttempt: false, skillId: null, elapsedMs: 60_000, solvedAt: new Date().toISOString() });
  await check("offline solves verified server-side: real solutions accepted, bogus rejected, idempotent", async () => {
    const good1 = item("elo_001", raw("elo_001").reference_solution);
    const good2 = item("elo_002", raw("elo_002").reference_solution);
    const bad = item("elo_003", raw("elo_003").starter_code);
    assert.equal((await post(w.base, "/api/sync/claim", { deviceId: "x", placementElo: 400, items: [] })).status, 401);
    const r = await claim([good1, good2, bad]);
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.deepEqual(new Set(j.accepted), new Set([good1.localId, good2.localId]), JSON.stringify(j.rejected));
    assert.deepEqual(j.rejected.map((x) => x.localId), [bad.localId]);
    const want = C.computeRating(400, [solve("elo_001", raw("elo_001").elo, "easy"), solve("elo_002", raw("elo_002").elo, "easy")]);
    assert.equal(j.profile.rating.elo, want.elo);
    assert.equal(j.profile.rating.provisional, false);
    const again = await (await claim([good1])).json();
    assert.deepEqual(again.accepted, [good1.localId]);
    assert.equal(again.profile.totalSolves, 2);
  });
  await check("claimed skill-skip credits only the targeted skill and its ancestors", async () => {
    const tree = new Map(C.SKILL_TREE.nodes.map((n) => [n.id, n]));
    const anc = (id) => C.ancestorsOf(C.SKILL_TREE.nodes, id);
    // A problem whose other tag has an ancestor the target does not, so over-crediting is visible.
    const solvedTags = new Set(["elo_001", "elo_002"].flatMap((id) => raw(id).skills));
    const pick = manifest.problems.flatMap((p) => p.skills.map((s) => {
      const extra = p.skills.filter((o) => o !== s).flatMap((o) => [...anc(o)]).find((a) => a !== s && !anc(s).has(a) && !p.skills.includes(a) && !solvedTags.has(a));
      return extra && tree.get(s).prereqs.length ? { p, s, extra } : null;
    })).find(Boolean);
    assert.ok(pick);
    const base = { ...item(pick.p.id, raw(pick.p.id).reference_solution), skipAttempt: true };
    const bad = await (await claim([{ ...base, localId: randomUUID(), skillId: null }, { ...base, localId: randomUUID(), skillId: "not-a-tag" }])).json();
    assert.deepEqual(bad.rejected.map((r) => r.reason).sort(), ["invalid_skill_id", "skill_mismatch"]);
    const r = await (await claim([{ ...base, skillId: pick.s }])).json();
    assert.deepEqual(r.accepted, [base.localId], JSON.stringify(r.rejected));
    const state = new Map(r.profile.skills.map((n) => [n.id, n.state]));
    for (const a of anc(pick.s)) assert.ok(["practiced", "mastered"].includes(state.get(a)), a);
    assert.ok(!["practiced", "mastered"].includes(state.get(pick.extra)), `${pick.extra} must not be credited`);
  });
  await check("refresh tokens rotate; reuse of an old one revokes the session family", async () => {
    const r1 = await (await post(w.base, "/api/auth/refresh", { refreshToken: tokens.refreshToken })).json();
    assert.ok(r1.refreshToken && r1.refreshToken !== tokens.refreshToken);
    assert.equal((await post(w.base, "/api/auth/refresh", { refreshToken: tokens.refreshToken })).status, 401);
    assert.equal((await post(w.base, "/api/auth/refresh", { refreshToken: r1.refreshToken })).status, 401);
  });
  await check("SVG badges: card + pill valid and escaped; unknown handle is a 404 SVG; profile is live", async () => {
    const profile = await (await fetch(`${w.base}/api/profile/${handle}`)).json();
    for (const style of ["card", "pill"]) {
      const r = await fetch(`${w.base}/badge/${handle}.svg?style=${style}`);
      const svg = await r.text();
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /^image\/svg\+xml/);
      assert.match(r.headers.get("cache-control"), /max-age=300/);
      assert.ok(svg.startsWith("<svg") && svg.trimEnd().endsWith("</svg>"));
      assert.ok(svg.includes(String(profile.rating.elo)) && svg.includes(profile.rating.title), svg);
    }
    const un = await fetch(`${w.base}/badge/${encodeURIComponent('"><script>')}.svg`);
    assert.equal(un.status, 404);
    assert.ok(!(await un.text()).includes("<script"));
  });
  killTree(w.child);
  await new Promise((r) => setTimeout(r, 1500));

  // 5c. admin + MCP (dev bypass on)
  w = await startWorker(true);
  let rpcId = 0;
  const rpc = async (method, params) => {
    const r = await post(w.base, "/mcp", { jsonrpc: "2.0", id: ++rpcId, method, params }, { authorization: `Bearer ${MCP_TOKEN}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" });
    const text = await r.text();
    const payload = text.trimStart().startsWith("{") ? text : text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop();
    assert.ok(payload, `HTTP ${r.status}: ${text.slice(0, 400)}`);
    const msg = JSON.parse(payload);
    assert.ok(!msg.error, JSON.stringify(msg.error));
    return msg.result;
  };
  const tool = async (name, args) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
  const PIN = String(100_000 + Math.floor(Math.random() * 899_999));
  const WRONG = PIN === "123456" ? "654321" : "123456";

  await check("admin page HTML is served once Access passes", async () => {
    const r = await fetch(`${w.base}/admin`, { redirect: "manual" });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /<div id="root">/);
  });
  await check("MCP lists exactly the 4 tools", async () => {
    const { tools } = await rpc("tools/list", {});
    assert.deepEqual(tools.map((t) => t.name).sort(), ["get_catalog_summary", "manage_skills_tree", "publish_pack", "stage_and_verify_problems"]);
    assert.ok(JSON.stringify(tools).length < 4000, `tool list is ${JSON.stringify(tools).length} chars`);
    assert.equal((await tool("get_catalog_summary", {})).totalProblems, 200);
  });
  await check("MCP skill tree edit rejects a cycle and a dangling prereq", async () => {
    assert.equal((await tool("manage_skills_tree", { action: "update", id: "variables-types", prereqs: ["decorators"] })).error, "invalid_tree");
    assert.equal((await tool("manage_skills_tree", { action: "update", id: "decorators", prereqs: ["nope"] })).error, "invalid_tree");
  });
  await check("PIN: 5 wrong attempts lock out even the right PIN; only a salted hash is stored", async () => {
    assert.equal((await post(w.base, "/api/admin/pin/set", { pin: "12345" })).status, 400);
    assert.equal((await post(w.base, "/api/admin/pin/set", { pin: PIN })).status, 200);
    const [row] = d1("SELECT pin_hash, pin_salt FROM admin_settings WHERE key = 'mcp_pin'");
    assert.match(row.pin_hash, /^[0-9a-f]{64}$/);
    assert.match(row.pin_salt, /^[0-9a-f]{32}$/);
    assert.notEqual(row.pin_hash, sha256(PIN));
    const publish = (pin) => tool("publish_pack", { version: "1.0.1", release_notes: "smoke", force_pin: pin });
    const burst = await Promise.all(Array.from({ length: 12 }, () => publish(WRONG)));
    assert.equal(burst.filter((r) => r.pin === "invalid_pin").length, 4, "parallel guesses must share one limit");
    assert.equal((await post(w.base, "/api/admin/pin/reset-lockout")).status, 200);
    for (let i = 1; i <= 5; i++) {
      const r = await publish(WRONG);
      assert.equal(r.published, false);
      assert.equal(r.pin, i < 5 ? "invalid_pin" : "locked_out", `attempt ${i}`);
    }
    const locked = await publish(PIN);
    assert.equal(locked.published, false);
    assert.equal(locked.pin, "locked_out");
  });
  await check("stage → sandbox verify → approve → reset lockout → valid PIN publish → OTA zip has 201", async () => {
    const p = { ...raw("elo_001"), id: "elo_201", slug: "smoke-problem", title: "Smoke Problem" };
    const staged = await tool("stage_and_verify_problems", { problems: [p, { ...p, id: "elo_202", slug: "smoke-broken", reference_solution: "def split_cafe_bill(*a):\n    return None\n" }] });
    const by = Object.fromEntries(staged.staged.map((s) => [s.id, s]));
    assert.equal(by.elo_201.verifyPassed, true, JSON.stringify(staged));
    assert.equal(by.elo_202.verifyPassed, false);
    assert.equal((await post(w.base, `/api/admin/queue/${by.elo_201.stagingId}/approve`)).status, 200);
    assert.equal((await post(w.base, `/api/admin/queue/${by.elo_202.stagingId}/approve`)).status, 409);
    assert.equal((await post(w.base, "/api/admin/pin/reset-lockout")).status, 200);
    const out = await tool("publish_pack", { version: "1.0.1", release_notes: "smoke", force_pin: PIN });
    assert.equal(out.published, true, JSON.stringify(out));
    const [rel] = d1("SELECT sha256, is_active, problem_count FROM pack_releases WHERE version = '1.0.1'");
    assert.deepEqual([rel.is_active, rel.problem_count], [1, 201]);
    const zip = new Uint8Array(await (await fetch(`${w.base}/api/packs/download/1.0.1`)).arrayBuffer());
    assert.equal(sha256(zip), rel.sha256);
    const files = unzipSync(zip);
    const m = JSON.parse(strFromU8(files["manifest.json"]));
    assert.equal(m.total_problems, 201);
    for (const [path, want] of Object.entries(m.files)) assert.equal(sha256(files[path]), want, path);
  });
  await check("rejecting an approved-but-unpublished problem keeps it out of the next pack", async () => {
    const p = { ...raw("elo_001"), id: "elo_203", slug: "smoke-withdrawn", title: "Withdrawn" };
    const edited = { ...raw("elo_002"), title: "Edited then withdrawn" };
    const { staged } = await tool("stage_and_verify_problems", { problems: [p, edited] });
    assert.equal(staged.length, 2);
    for (const s of staged)
      for (const [act, body] of [["approve", {}], ["reject", { reason: "changed my mind" }]]) {
        const r = await post(w.base, `/api/admin/queue/${s.stagingId}/${act}`, body);
        assert.equal(r.status, 200, `${act} ${JSON.stringify(s)}: ${await r.text()}`);
      }
    const r = await post(w.base, "/api/admin/publish", { version: "1.0.2", releaseNotes: "after withdrawal" });
    assert.equal(r.status, 200, await r.clone().text());
    const files = unzipSync(new Uint8Array(await (await fetch(`${w.base}/api/packs/download/1.0.2`)).arrayBuffer()));
    const m = JSON.parse(strFromU8(files["manifest.json"]));
    assert.equal(m.total_problems, 201);
    assert.equal(m.problems.find((x) => x.id === "elo_002").title, raw("elo_002").title);
  });
  await check("1-click rollback restores the previous release as the single active one", async () => {
    const r = await post(w.base, "/api/admin/rollback", { version: manifest.version });
    assert.equal(r.status, 200);
    assert.deepEqual(d1("SELECT version FROM pack_releases WHERE is_active = 1"), [{ version: manifest.version }]);
    const idx = await (await fetch(`${w.base}/api/packs/manifest.json?t=1`)).json();
    assert.equal(idx.activeVersion, manifest.version);
    assert.deepEqual(d1("SELECT COUNT(*) AS n, SUM(id = 'elo_201') AS bad FROM problems_live"), [{ n: 200, bad: 0 }]);
    // The withdrawn release must not leak into the next one, but can itself be reactivated.
    assert.equal((await post(w.base, "/api/admin/publish", { version: "1.0.3", releaseNotes: "after rollback" })).status, 200);
    assert.deepEqual(d1("SELECT problem_count AS n FROM pack_releases WHERE version = '1.0.3'"), [{ n: 200 }]);
    assert.equal((await post(w.base, "/api/admin/rollback", { version: "1.0.2" })).status, 200);
    assert.deepEqual(d1("SELECT COUNT(*) AS n FROM problems_live"), [{ n: 201 }]);
    assert.ok(d1("SELECT COUNT(*) AS n FROM skills_tree WHERE json_valid(prereqs_json)")[0].n > 10);
  });
  await check("PINs and tokens never reach worker logs", () => {
    for (const log of [strictWorkerLogs.log, w.child.log]) for (const s of [PIN, MCP_TOKEN, SANDBOX_SECRET]) assert.ok(!log.includes(s));
  });
  supa.close();
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  console.error(`\nABORTED: ${e?.stack ?? e}`);
} finally {
  children.forEach(killTree);
  await new Promise((r) => setTimeout(r, 800));
  try {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    console.error(`could not remove ${TMP}`);
  }
}
console.log(`\n${passed} passed, ${failures.length} failed${crashed ? ", run aborted" : ""}`);
process.exit(failures.length || crashed ? 1 : 0);
