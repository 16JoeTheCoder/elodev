#!/usr/bin/env node
/**
 * End-to-end smoke verification. Exercises the REAL Rust crate, Worker (wrangler dev, local D1/R2),
 * Python sandbox and shared rules; nothing under test is mocked. The external identity providers
 * (Google, GitHub and the Cloudflare Access JWKS) are replaced by local test doubles.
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
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { strFromU8, unzipSync } from "fflate";
import { createTestHarness } from "wrangler";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLOUD = join(ROOT, "apps/cloud");
const TAURI = join(ROOT, "apps/desktop/src-tauri");
const WRANGLER = join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const WIN = process.platform === "win32";
const SKIP_RUST = process.argv.includes("--no-rust");
const TMP = mkdtempSync(join(tmpdir(), "elodev-smoke-"));
const STATE = join(TMP, "state");
// Deadlines: every request, check and subprocess is bounded so a wedged step fails clearly instead of
// leaving the smoke run hanging until an external harness timeout (was 15 minutes in practice).
const RUN_TIMEOUT_MS = Number(process.env.SMOKE_RUN_TIMEOUT_MS ?? 840_000);
const FETCH_TIMEOUT_MS = Number(process.env.SMOKE_FETCH_TIMEOUT_MS ?? 90_000);
const SANDBOX_TIMEOUT_MS = Number(process.env.SMOKE_SANDBOX_TIMEOUT_MS ?? 60_000);
const CHECK_TIMEOUT_MS = Number(process.env.SMOKE_CHECK_TIMEOUT_MS ?? 120_000);
const COMMAND_TIMEOUT_MS = Number(process.env.SMOKE_COMMAND_TIMEOUT_MS ?? 90_000);

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const b64url = (b) => Buffer.from(b).toString("base64url");
const raw = (id) => {
  const entry = manifest.problems.find((p) => p.id === id);
  return JSON.parse(readFileSync(join(ROOT, entry.path), "utf8"));
};

// The wrangler calls below block this process for seconds, long enough for the Worker to close idle connections.
// One turn of the event loop lets fetch notice that before it reuses one and fails with ECONNRESET.
// Every fetch gets a deadline unless the caller supplied its own AbortSignal.
const plainFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
  const ownSignal = !init?.signal;
  const signal = init?.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    return await plainFetch(input, { ...(init ?? {}), signal });
  } catch (e) {
    if (ownSignal && (e?.name === "TimeoutError" || e?.name === "AbortError")) {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      throw new Error(`fetch timed out after ${FETCH_TIMEOUT_MS} ms: ${url.split("?")[0]}`);
    }
    throw e;
  }
};

async function timedFetch(url, init, ms, label) {
  try {
    return await fetch(url, { ...(init ?? {}), signal: AbortSignal.timeout(ms) });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error(`${label} timed out after ${ms} ms`);
    throw e;
  }
}

let passed = 0;
const failures = [];
const children = [];

const CHECK_TIMEOUT_CODE = "CHECK_TIMEOUT";

function withDeadline(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms} ms`);
      err.code = CHECK_TIMEOUT_CODE;
      reject(err);
    }, ms);
  });
  return Promise.race([Promise.resolve().then(() => promise), timeout]).finally(() => clearTimeout(timer));
}

async function check(name, fn, timeoutMs = CHECK_TIMEOUT_MS) {
  try {
    await withDeadline(Promise.resolve().then(fn), timeoutMs, `check "${name}"`);
    passed++;
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL  ${name}\n        ${String(e?.message ?? e).split("\n").slice(0, 8).join("\n        ")}`);
    // A timed-out check may still have work in flight; stop the run and let finally clean up children.
    if (e?.code === CHECK_TIMEOUT_CODE) throw e;
  }
}

function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (WIN) {
    const r = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000, windowsHide: true });
    if (r.error) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

/** Runs a command to completion with a bounded deadline; on timeout the whole process tree is killed. */
function run(cmd, args, { cwd, env, timeoutMs = COMMAND_TIMEOUT_MS, shell = false, label = `${cmd} ${args.slice(0, 3).join(" ")}` } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer;
    let killTimer;
    const MAX_OUT = 1 << 26;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      const idx = child ? children.indexOf(child) : -1;
      if (idx >= 0) children.splice(idx, 1);
      resolve(result);
    };
    child = spawn(cmd, args, { cwd, env, shell, stdio: ["ignore", "pipe", "pipe"], detached: !WIN, windowsHide: true });
    children.push(child);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_OUT) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < MAX_OUT) stderr += d;
    });
    child.on("error", (error) => finish({ status: null, stdout, stderr, timedOut, error }));
    child.on("close", (status, signal) => finish({ status, stdout, stderr, timedOut, error: null, signal }));
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      killTimer = setTimeout(
        () => finish({ status: null, stdout, stderr, timedOut: true, error: new Error(`${label} timed out after ${timeoutMs} ms and did not exit after kill`) }),
        5_000,
      );
    }, timeoutMs);
  });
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

async function wrangler(args, timeoutMs = 90_000) {
  const label = `wrangler ${args.slice(0, 3).join(" ")}`;
  const r = await run(process.execPath, [WRANGLER, ...args], {
    cwd: CLOUD,
    env: { ...process.env, CI: "1" },
    timeoutMs,
    label,
  });
  if (r.timedOut) throw new Error(`${label} timed out after ${timeoutMs} ms`);
  if (r.error) throw new Error(`${label} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${label} failed:\n${(r.stdout + r.stderr).slice(-2000)}`);
  return r.stdout;
}

async function d1(sql) {
  const out = await wrangler(["d1", "execute", "elodev", "--local", "--persist-to", STATE, "--json", "--command", sql]);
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

/**
 * Drives sign-in through the real Worker in workerd with its own D1. The harness sends the Worker's
 * outbound requests to globalThis.fetch, which is where the two provider doubles live.
 */
async function oauthChecks() {
  const ORIGIN = "https://elodev.josefyang.com";
  const secrets = { GOOGLE_CLIENT_ID: "goog-id", GOOGLE_CLIENT_SECRET: "goog-secret", GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret" };
  const server = createTestHarness({ root: CLOUD, workers: [{ configPath: "wrangler.jsonc", secrets }] });
  const nodeFetch = globalThis.fetch;
  const s256 = (v) => b64url(createHash("sha256").update(v).digest());

  // Provider double: one-time codes bound to the PKCE challenge, as the real endpoints behave.
  const grants = new Map();
  const tokens = new Map();
  let tokenCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input?.url ?? input));
    if (url.hostname === "127.0.0.1") return nodeFetch(input, init);
    const headers = new Headers(init.headers);
    const who = tokens.get((headers.get("authorization") ?? "").replace("Bearer ", ""));
    switch (url.origin + url.pathname) {
      case "https://oauth2.googleapis.com/token":
      case "https://github.com/login/oauth/access_token": {
        tokenCalls++;
        const provider = url.hostname === "github.com" ? "github" : "google";
        const q = new URLSearchParams(await new Response(init.body).text());
        const grant = grants.get(q.get("code"));
        grants.delete(q.get("code"));
        const ok = grant?.provider === provider && s256(q.get("code_verifier") ?? "") === grant.challenge && q.get("redirect_uri") === `${ORIGIN}/api/auth/callback/${provider}` &&
          q.get("client_id") === secrets[`${provider.toUpperCase()}_CLIENT_ID`] && q.get("client_secret") === secrets[`${provider.toUpperCase()}_CLIENT_SECRET`] && headers.get("accept") === "application/json";
        if (!ok) return Response.json({ error: "bad_verification_code" }, { status: provider === "github" ? 200 : 400 });
        const token = b64url(randomBytes(16));
        tokens.set(token, grant.who);
        return Response.json({ access_token: token, token_type: "bearer" });
      }
      case "https://openidconnect.googleapis.com/v1/userinfo":
        return Response.json(who);
      case "https://api.github.com/user":
        assert.ok(headers.get("user-agent"), "GitHub refuses requests without a User-Agent");
        return Response.json(who.user);
      case "https://api.github.com/user/emails":
        return Response.json(who.emails);
      default:
        throw new Error(`unexpected outbound request to ${url.origin}${url.pathname}`);
    }
  };
  const google = (sub, name, email, email_verified = true) => ({ sub, name, email, email_verified, hd: "x.test", picture: "https://img.test/a.png" });
  const github = (id, login, ...emails) => ({ user: { id, login, name: null, avatar_url: "https://img.test/b.png" }, emails });
  const mail = (email, over = {}) => ({ email, primary: true, verified: true, ...over });

  try {
    await server.listen();
    const { DB } = await server.getWorker().getEnv();
    const schema = readFileSync(join(CLOUD, "src/schema.sql"), "utf8").replace(/--.*$/gm, "").split(";").map((q) => q.trim()).filter((q) => q && !q.startsWith("PRAGMA"));
    await DB.batch(schema.map((q) => DB.prepare(q)));
    const all = async (sql, ...args) => (await DB.prepare(sql).bind(...args).all()).results;

    // Rate limits have a check of their own; everywhere else they would only get in the way.
    const noLimits = () => DB.prepare("DELETE FROM rate_limits").run();
    const call = async (path, init = {}) => {
      await noLimits();
      return callLimited(path, init);
    };
    const callLimited = (path, init = {}) => server.fetch(ORIGIN + path, { redirect: "manual", ...init });
    const postJson = (path, body, headers = {}) => call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
    const start = async (provider, desktop) => {
      const res = await call(`/api/auth/start/${provider}${desktop ? `?${new URLSearchParams(desktop)}` : ""}`);
      assert.equal(res.status, 302, await res.text());
      const url = new URL(res.headers.get("location"));
      return { url, state: url.searchParams.get("state"), challenge: url.searchParams.get("code_challenge"), setCookie: cookieOf(res, "elodev_oauth_state") };
    };
    const grant = (provider, flow, who) => {
      const code = b64url(randomBytes(16));
      grants.set(code, { provider, challenge: flow.challenge, who });
      return code;
    };
    const callback = (provider, query, cookie) => call(`/api/auth/callback/${provider}?${new URLSearchParams(query)}`, { headers: cookie ? { cookie: `other=1; elodev_oauth_state=${cookie}` } : {} });
    const signIn = async (provider, who, desktop) => {
      const flow = await start(provider, desktop);
      return callback(provider, { code: grant(provider, flow, who), state: flow.state }, flow.state);
    };
    const webHandle = async (provider, who) => {
      const res = await signIn(provider, who);
      assert.equal(res.status, 302);
      return /^\/u\/([a-z0-9_-]{3,24})$/.exec(res.headers.get("location"))?.[1] ?? assert.fail(res.headers.get("location"));
    };
    const desktopParams = (verifier, over = {}) => ({ desktop_port: "45671", desktop_state: "desk-state_1", desktop_challenge: s256(verifier), ...over });

    await check("start: PKCE S256 + state in D1 + HttpOnly/Secure/Lax cookie, for both providers", async () => {
      for (const [provider, host] of [["google", "accounts.google.com"], ["github", "github.com"]]) {
        const f = await start(provider);
        assert.equal(f.url.hostname, host);
        assert.equal(f.url.searchParams.get("code_challenge_method"), "S256");
        assert.equal(f.url.searchParams.get("redirect_uri"), `${ORIGIN}/api/auth/callback/${provider}`);
        const [row] = await all("SELECT * FROM oauth_states WHERE state = ?1", f.state);
        assert.ok(row.code_verifier.length >= 43 && s256(row.code_verifier) === f.challenge);
        assert.ok(Math.abs(row.expires_at - Date.now() - 600_000) < 10_000);
        assert.equal(f.setCookie, `elodev_oauth_state=${f.state}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/callback; Max-Age=600`);
      }
      assert.equal((await call("/api/auth/start/gitlab")).status, 404);
      assert.equal((await call("/api/auth/start/constructor")).status, 404);
      assert.equal((await postJson("/api/auth/start/google", {})).status, 405);
    });
    await check("start: desktop_port must be 1024-65535, state and challenge well formed, host never configurable", async () => {
      const ok = desktopParams("v".repeat(43));
      for (const port of ["80", "1023", "65536", "99999", "abc", "", "1e4", "0x2000", "8080.5", " 8080", "-8080", "080800", "8080@evil.test"])
        assert.equal((await call(`/api/auth/start/google?${new URLSearchParams({ ...ok, desktop_port: port })}`)).status, 400, `port ${port}`);
      for (const bad of [{ desktop_state: "short" }, { desktop_state: "has space 123" }, { desktop_state: "x".repeat(129) }, { desktop_state: "a&code=evil" }, { desktop_challenge: "abc" }])
        assert.equal((await call(`/api/auth/start/google?${new URLSearchParams({ ...ok, ...bad })}`)).status, 400, JSON.stringify(bad));
      for (const drop of Object.keys(ok)) {
        const q = new URLSearchParams(ok);
        q.delete(drop);
        assert.equal((await call(`/api/auth/start/google?${q}`)).status, 400, `without ${drop}`);
      }
      for (const port of ["1024", "45671", "65535"]) {
        const res = await signIn("google", google("loop", "Loop User", null, false), { ...ok, desktop_port: port, redirect_uri: "https://evil.test", desktop_host: "evil.test" });
        const back = new URL(res.headers.get("location"));
        assert.equal(`${back.protocol}//${back.host}${back.pathname}`, `http://127.0.0.1:${port}/callback`);
        assert.deepEqual([...back.searchParams.keys()].sort(), ["code", "state"]);
        assert.equal(back.searchParams.get("state"), ok.desktop_state);
      }
    });
    await check("callback: login CSRF, replay, expiry and provider mix-up are refused before any token call", async () => {
      const who = google("csrf", "Csrf User", null, false);
      const [mine, attacker] = [await start("google"), await start("google")];
      const before = tokenCalls;
      const code = grant("google", mine, who);
      assert.equal((await callback("google", { code, state: mine.state })).status, 403, "no cookie");
      assert.equal((await callback("google", { code, state: attacker.state }, mine.state)).status, 403, "state of another browser");
      assert.equal((await callback("google", { code }, mine.state)).status, 403, "no state");
      assert.equal((await callback("google", { code, state: "forged" }, "forged")).status, 400, "unknown to D1");
      assert.equal((await callback("github", { code, state: mine.state }, mine.state)).status, 400, "other provider");
      await DB.prepare("UPDATE oauth_states SET expires_at = ?1 WHERE state = ?2").bind(Date.now() - 1, attacker.state).run();
      assert.equal((await callback("google", { code, state: attacker.state }, attacker.state)).status, 400, "expired");
      assert.equal(tokenCalls, before);
      const twice = await Promise.all([1, 2].map(() => callback("google", { code, state: mine.state }, mine.state)));
      assert.deepEqual(twice.map((r) => r.status).sort(), [302, 400], "a state works exactly once");
      assert.deepEqual(await all("SELECT 1 FROM oauth_states WHERE state = ?1", mine.state), []);
      assert.match(cookieOf(twice.find((r) => r.status === 302), "elodev_oauth_state"), /^elodev_oauth_state=; .*Path=\/api\/auth\/callback; Max-Age=0$/);
    });
    await check("web session: hashed in D1, cookie needs our Origin for writes, logout revokes and clears", async () => {
      const res = await signIn("github", github(7, "Web_User", mail("web@x.test")));
      assert.equal(res.headers.get("location"), "/u/web_user");
      const set = cookieOf(res, "__Host-elodev_session");
      assert.match(set, /^__Host-elodev_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=7776000$/);
      const token = set.slice("__Host-elodev_session=".length, set.indexOf(";"));
      const [row] = await all("SELECT * FROM user_sessions WHERE token_hash = ?1", sha256(token));
      assert.ok(row && row.revoked === 0 && !JSON.stringify(row).includes(token));
      const sync = (headers) => postJson("/api/sync/claim", { deviceId: "d", placementElo: null, items: [] }, headers).then((r) => r.status);
      const cookie = `__Host-elodev_session=${token}`;
      assert.equal(await sync({ cookie, origin: ORIGIN }), 200);
      assert.equal(await sync({ cookie }), 401, "no Origin");
      assert.equal(await sync({ cookie, origin: "https://sandbox.elodev.josefyang.com" }), 401, "sibling subdomain");
      assert.equal(await sync({ cookie, origin: ORIGIN, authorization: "Bearer nope" }), 401, "a bad Bearer must not fall back to the cookie");
      assert.equal(await sync({ authorization: `Bearer ${sha256(token)}` }), 401, "the stored hash is not a credential");
      const out = await postJson("/api/auth/logout", {}, { cookie, origin: ORIGIN });
      assert.equal(await sync({ cookie: `elodev_session=${token}`, origin: ORIGIN }), 401, "a name a subdomain could plant");
      assert.match(cookieOf(out, "__Host-elodev_session"), /^__Host-elodev_session=; .*Max-Age=0$/);
      assert.equal(await sync({ cookie, origin: ORIGIN }), 401);
      assert.equal((await all("SELECT revoked FROM user_sessions WHERE token_hash = ?1", sha256(token)))[0].revoked, 1);
    });
    await check("desktop: 60 s single-use code + PKCE → session → sync → logout revokes", async () => {
      const verifier = b64url(randomBytes(32));
      const who = google("desk", "Désk Üser", "desk@x.test");
      const newCode = async () => {
        const res = await signIn("google", who, desktopParams(verifier));
        assert.equal(cookieOf(res, "__Host-elodev_session"), undefined, "a desktop sign-in must not sign the browser in");
        return new URL(res.headers.get("location")).searchParams.get("code");
      };
      const swap = (code, codeVerifier = verifier) => postJson("/api/auth/exchange", { code, codeVerifier });
      const c1 = await newCode();
      const [row] = await all("SELECT * FROM oauth_exchange_codes WHERE code_hash = ?1", sha256(c1));
      assert.equal(row.expires_at - row.created_at, 60_000);
      assert.equal((await swap(c1, b64url(randomBytes(32)))).status, 400);
      assert.equal((await swap(c1)).status, 400, "a wrong verifier must burn the code");
      const c2 = await newCode();
      await DB.prepare("UPDATE oauth_exchange_codes SET expires_at = ?1 WHERE code_hash = ?2").bind(Date.now() - 1, sha256(c2)).run();
      assert.equal((await swap(c2)).status, 400, "expired");
      const c3 = await newCode();
      const race = await Promise.all(Array.from({ length: 5 }, () => swap(c3)));
      assert.deepEqual(race.map((r) => r.status).sort(), [200, 400, 400, 400, 400]);
      assert.deepEqual(await all("SELECT 1 FROM oauth_exchange_codes WHERE code_hash = ?1", sha256(c3)), []);
      const out = await race.find((r) => r.status === 200).json();
      assert.deepEqual(Object.keys(out).sort(), ["expiresAt", "sessionToken", "user"]);
      assert.deepEqual(out.user, { handle: "desk-user", displayName: "Désk Üser", avatarUrl: "https://img.test/a.png" });
      const bearer = { authorization: `Bearer ${out.sessionToken}` };
      const sync = () => postJson("/api/sync/claim", { deviceId: "d", placementElo: null, items: [] }, bearer);
      assert.equal((await (await sync()).json()).profile.handle, "desk-user");
      assert.equal((await postJson("/api/auth/logout", {}, bearer)).status, 200);
      assert.equal((await sync()).status, 401);
    });
    await check("sessions slide: a web token is replaced, for 90 days, only below 30 days left, never after expiry", async () => {
      const res = await signIn("github", github(8, "slider"));
      let cookie = cookieOf(res, "__Host-elodev_session").split(";")[0];
      const hashOf = (c) => sha256(c.split("=")[1]);
      const DAY = 86_400_000;
      const sync = (c) => postJson("/api/sync/claim", { deviceId: "d", placementElo: null, items: [] }, { cookie: c, origin: ORIGIN });
      const useWith = async (daysLeft) => {
        await DB.prepare("UPDATE user_sessions SET expires_at = ?1 WHERE token_hash = ?2").bind(Date.now() + daysLeft * DAY, hashOf(cookie)).run();
        const r = await sync(cookie);
        const next = cookieOf(r, "__Host-elodev_session")?.split(";")[0] ?? null;
        const [row] = await all("SELECT expires_at FROM user_sessions WHERE token_hash = ?1", hashOf(next ?? cookie));
        return { status: r.status, days: Math.round((row.expires_at - Date.now()) / DAY), next };
      };
      assert.deepEqual(await useWith(31), { status: 200, days: 31, next: null });
      const renewed = await useWith(29);
      assert.deepEqual([renewed.status, renewed.days], [200, 90]);
      assert.ok(renewed.next && renewed.next !== cookie, "the browser must get a new token");
      assert.equal((await sync(cookie)).status, 401, "the replaced token is dead");
      cookie = renewed.next;
      assert.equal((await sync(cookie)).status, 200);
      assert.deepEqual(await useWith(-1), { status: 401, days: -1, next: null });
    });
    await check("sign-in starts are limited per address: 20 in 10 minutes, then 429 with Retry-After", async () => {
      await noLimits();
      const statuses = [];
      for (let i = 0; i < 21; i++) statuses.push(await callLimited("/api/auth/start/google"));
      assert.deepEqual(statuses.map((r) => r.status), [...Array(20).fill(302), 429]);
      assert.ok(Number(statuses[20].headers.get("retry-after")) > 0);
    });
    await check("a provider account is its own user: a shared address never links two; handles stay unique", async () => {
      const ada = await webHandle("google", google("ada", "Ada L", "Ada@X.test"));
      assert.equal(ada, "ada-l");
      assert.equal(await webHandle("google", google("ada", "Ada Renamed", "ada@x.test")), ada, "same subject, same user");
      const stranger = async (label, provider, who) => assert.notEqual(await webHandle(provider, who), ada, label);
      await stranger("verified GitHub address", "github", github(100, "ada-l", mail("ada@x.test")));
      await stranger("GitHub address not verified", "github", github(101, "ada-l", mail("ada@x.test", { verified: false })));
      await stranger("same provider, recycled address", "google", google("ada-2", "Ada L", "ada@x.test"));
      const grace = await webHandle("github", github(103, "grace", mail("grace@x.test")));
      assert.notEqual(await webHandle("google", google("grace-g", "Grace", "grace@x.test")), grace, "verified on both sides");
      assert.equal(await webHandle("github", github(103, "grace", mail("grace@x.test"))), grace);
      const again = await Promise.all([1, 2, 3].map(() => webHandle("github", github(104, "parallel", mail("p@x.test")))));
      assert.equal(new Set(again).size, 1, "parallel first sign-ins create one user");
      assert.equal(await webHandle("google", google("cjk", "山田", null)), "player");
      assert.match(await webHandle("google", google("cjk2", "李", null)), /^player-[0-9a-f]{6}$/);
    });
    await check("cancelled and failed sign-ins return to where they began, without an account", async () => {
      const [before] = await all("SELECT COUNT(*) AS n FROM users");
      for (const [desktop, where] of [[undefined, "/claim?error="], [desktopParams("v".repeat(43)), "http://127.0.0.1:45671/callback?error="]]) {
        const a = await start("github", desktop);
        assert.ok((await callback("github", { error: "access_denied", state: a.state }, a.state)).headers.get("location").startsWith(`${where}access_denied`));
        const b = await start("github", desktop);
        assert.ok((await callback("github", { code: "bogus", state: b.state }, b.state)).headers.get("location").startsWith(`${where}server_error`));
      }
      assert.deepEqual(await all("SELECT COUNT(*) AS n FROM users"), [before]);
      for (const gone of ["config", "token", "refresh"]) assert.equal((await call(`/api/auth/${gone}`)).status, 404);
    });
    await check("tokens, codes and client secrets never reach the Worker's logs", () => {
      const logs = JSON.stringify(server.getLogs());
      assert.ok(logs.includes("oauth callback failed"), "expected the failed sign-ins above to be logged");
      for (const secret of [...tokens.keys(), "goog-secret", "gh-secret", "bogus"]) assert.ok(!logs.includes(secret));
    });
  } finally {
    globalThis.fetch = nodeFetch;
    await server.close();
  }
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
    await check("cargo test passes, including root-pack deserialization and Elo engine", async () => {
      const r = await run("cargo", ["test", "--manifest-path", join(TAURI, "Cargo.toml")], {
        timeoutMs: Number(process.env.SMOKE_CARGO_TIMEOUT_MS ?? 480_000),
        label: "cargo test",
      });
      if (r.timedOut) throw new Error(`cargo test timed out after ${process.env.SMOKE_CARGO_TIMEOUT_MS ?? 480_000} ms`);
      if (r.error) throw new Error(`cannot run cargo: ${r.error.message}`);
      const out = r.stdout + r.stderr;
      assert.equal(r.status, 0, out.slice(-3000));
      const ok = [...out.matchAll(/^test (\S+) \.\.\. ok$/gm)].map((m) => m[1]);
      assert.ok(ok.some((n) => n.includes("repo_root_pack_deserializes")), "root pack test did not run");
      for (const mod of ["elo_engine", "python_worker", "pack_loader", "db", "sync_client"])
        assert.ok(ok.some((n) => n.startsWith(`${mod}::`)), `no passing tests in ${mod}`);
      console.log(`        ${ok.length} rust tests passed`);
    }, Number(process.env.SMOKE_CARGO_TIMEOUT_MS ?? 480_000) + 30_000);
  }

  await check("the 0.42.0 migration turns a 0.41 database into the current schema and keeps its rows", async () => {
    const old = await run("git", ["show", "e5a43be:apps/cloud/src/schema.sql"], { cwd: ROOT, timeoutMs: 30_000, label: "git show schema.sql" });
    if (old.timedOut) throw new Error("git show schema.sql timed out after 30000 ms");
    if (old.status !== 0) return console.log("        skipped: the 0.41 commit is not in this clone");
    const shape = (db) =>
      db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
        .map((o) => [o.type, o.name, o.tbl_name, o.type === "table" ? db.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${o.name}') ORDER BY name`).all() : db.prepare(`SELECT name FROM pragma_index_info('${o.name}')`).all()]);
    const [fresh, upgraded] = [new DatabaseSync(":memory:"), new DatabaseSync(":memory:")];
    fresh.exec(readFileSync(join(CLOUD, "src/schema.sql"), "utf8"));
    upgraded.exec(old.stdout);
    upgraded.exec(`INSERT INTO staging_queue (id, problem_id, payload_json, submitted_by, created_at) VALUES ('s', 'elo_001', '{}', 'mcp', 1);
      INSERT INTO publish_requests (id, version, release_notes, requested_by, status, created_at) VALUES ('a', '9.9.9', '', 'mcp', 'pending', 1), ('b', '9.9.9', '', 'mcp', 'pending', 2);`);
    upgraded.exec(readFileSync(join(CLOUD, "migrations/0001_v0.42.0.sql"), "utf8"));
    assert.deepEqual(shape(upgraded), shape(fresh));
    assert.deepEqual(upgraded.prepare("SELECT id FROM publish_requests WHERE status = 'pending'").all().map((r) => r.id), ["b"]);
    upgraded.exec("UPDATE staging_queue SET status = 'publishing' WHERE id = 's'");
  });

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
  await check("/mcp takes an Access service token only when its client id is the configured one", async () => {
    const service = await new jose.SignJWT({ common_name: "agent.access" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setSubject("").setIssuer(`https://${team}`).setAudience(aud).setIssuedAt().setExpirationTime("5m").sign(good.privateKey);
    const human = await mint(good.privateKey);
    const statusWith = async (token, extra) => {
      const server = createTestHarness({ root: CLOUD, workers: [{ configPath: "wrangler.jsonc", secrets: { CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: aud, ...extra } }] });
      try {
        await server.listen();
        const r = await server.fetch("https://elodev.josefyang.com/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", "Cf-Access-Jwt-Assertion": token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
        await r.text();
        return r.status;
      } finally {
        await server.close();
      }
    };
    assert.equal(await statusWith(service, {}), 401, "no client id configured");
    assert.equal(await statusWith(service, { CF_ACCESS_SERVICE_CLIENT_ID: "other.access" }), 401, "another service");
    assert.equal(await statusWith(human, { CF_ACCESS_SERVICE_CLIENT_ID: "agent.access" }), 401, "a person's token");
    assert.equal(await statusWith(service, { CF_ACCESS_SERVICE_CLIENT_ID: "agent.access" }), 200);
  });
  globalThis.fetch = realFetch;

  // ───────── 5. direct OAuth ─────────
  console.log("\n[5] Google + GitHub sign-in (real Worker + D1, provider doubles)");
  await withDeadline(oauthChecks(), 180_000, "oauth section");

  await check("verifier sends SANDBOX_URL the shared secret, and Access service-token headers only when both are set", async () => {
    const { verifyBatch } = await importTs(join(CLOUD, "src/verifier_client.ts"), "verifier_client");
    const env = { SANDBOX_URL: "https://sandbox.test/", SANDBOX_SHARED_SECRET: "shared" };
    const calls = [];
    let reply = () => Response.json({ results: [{ id: "a", passed: true, passedCount: 1, totalCount: 1, durationMs: 1, timedOut: false, error: null, output: "" }] });
    globalThis.fetch = async (url, init) => (calls.push({ url, redirect: init.redirect, headers: Object.fromEntries(new Headers(init.headers)) }), reply());
    try {
      const run = async (extra) => (await verifyBatch({ ...env, ...extra }, [{ id: "a", code: "", testsPy: "" }]))[0];
      assert.equal((await run({})).passed, true);
      assert.equal(calls[0].url, "https://sandbox.test/verify-batch");
      assert.equal(calls[0].headers["x-sandbox-secret"], "shared");
      await run({ SANDBOX_CF_ACCESS_ID: "id.access" });
      await run({ SANDBOX_CF_ACCESS_SECRET: "sec" });
      for (const c of calls) assert.ok(!("cf-access-client-id" in c.headers) && !("cf-access-client-secret" in c.headers));
      await run({ SANDBOX_CF_ACCESS_ID: "id.access", SANDBOX_CF_ACCESS_SECRET: "sec" });
      assert.deepEqual([calls[3].headers["cf-access-client-id"], calls[3].headers["cf-access-client-secret"]], ["id.access", "sec"]);
      // Access answers a refused token with a redirect to its login page.
      reply = () => new Response(null, { status: 302, headers: { location: "https://login.test/" } });
      assert.equal((await run({})).error, "sandbox_unavailable");
      assert.ok(calls.every((c) => c.redirect === "manual"));
      calls.length = 0;
      assert.equal((await run({ SANDBOX_SHARED_SECRET: "" })).error, "sandbox_unavailable");
      assert.equal(calls.length, 0, "must not call without a secret");
    } finally {
      globalThis.fetch = realFetch;
    }
    const cfg = readFileSync(join(CLOUD, "wrangler.jsonc"), "utf8");
    assert.match(cfg, /"SANDBOX_URL": "https:\/\/[a-z0-9.-]+\.josefyang\.com"/);
  });
  await check("no trace of the old auth and sandbox hosts in apps/, infra/, packages/ and scripts/", async () => {
    const ls = await run("git", ["ls-files", "-co", "--exclude-standard", "--", "apps", "infra", "packages", "scripts", "pnpm-lock.yaml", "CLAUDE.md"], { cwd: ROOT, timeoutMs: 30_000, label: "git ls-files" });
    if (ls.timedOut) throw new Error("git ls-files timed out after 30000 ms");
    const files = ls.stdout.split("\n").filter((f) => f && existsSync(join(ROOT, f)));
    assert.ok(files.length > 50, ls.stderr);
    for (const f of files) {
      assert.ok(!f.endsWith("fly.toml"), f);
      const hit = /supabase|firebase|fly\.(toml|io|dev)|fly_sandbox|jwt_signing_secret/i.exec(readFileSync(join(ROOT, f), "latin1"));
      assert.equal(hit, null, `${f}: ${hit?.[0]}`);
    }
  });

  // ───────── 6. live worker ─────────
  console.log("\n[6] worker + D1 + R2 + sandbox");
  if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) {
    const r = await run("npx", ["--yes", "pnpm@9.15.9", "--filter", "@elodev/web", "build"], { cwd: ROOT, shell: WIN, timeoutMs: 180_000, label: "web build" });
    if (r.timedOut) throw new Error("web build timed out after 180000 ms");
    if (r.error) throw new Error(`web build failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`web build failed\n${r.stdout}${r.stderr}`);
  }

  const bundledPy = join(TAURI, "resources/python", WIN ? "python.exe" : "bin/python3");
  const sandboxPort = await freePort();
  const SANDBOX_SHARED_SECRET = b64url(randomBytes(24));
  const sandbox = start(existsSync(bundledPy) ? bundledPy : "python3", ["-u", join(ROOT, "infra/sandbox/runner.py")], {
    env: { ...process.env, PORT: String(sandboxPort), SANDBOX_SHARED_SECRET, ELODEV_SANDBOX_ALLOW_INSECURE_DEV: "1",
      // Windows starts Python slowly and has no rlimits. 20 s is dev-only headroom for CPU contention
      // (measured 0.8-3.2 s idle, 4.6-4.7 s under 2x CPU oversubscription); production stays at 5 s.
      ...(WIN && { ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S: "20" }) },
  });
  const sandboxUrl = `http://127.0.0.1:${sandboxPort}`;
  await waitFor(`${sandboxUrl}/healthz`, sandbox);

  const verify = (items, secret = SANDBOX_SHARED_SECRET, timeoutMs = SANDBOX_TIMEOUT_MS) =>
    timedFetch(
      `${sandboxUrl}/verify-batch`,
      { method: "POST", headers: { "content-type": "application/json", "x-sandbox-secret": secret }, body: JSON.stringify({ items }) },
      timeoutMs,
      "sandbox /verify-batch",
    );
  await check("sandbox: pass / fail / infinite loop / env theft / bad secret / >10 items", async () => {
    const t = "from solution import f\n\ndef test_f():\n    assert f() == 1\n";
    const started = Date.now();
    const res = await (
      await verify([
        { id: "ok", code: "def f():\n    return 1\n", testsPy: t },
        { id: "bad", code: "def f():\n    return 2\n", testsPy: t },
        { id: "loop", code: "def f():\n    while True: pass\n", testsPy: t },
        { id: "env", code: "import os\ndef f():\n    raise RuntimeError('ENV=' + repr(dict(os.environ)))\n", testsPy: t },
      ])
    ).json();
    console.log(`        /verify-batch 4 items in ${Date.now() - started} ms: ` + res.results.map((r) => `${r.id}=${r.durationMs}ms${r.error ? `(${r.error})` : ""}`).join(" "));
    const by = Object.fromEntries(res.results.map((r) => [r.id, r]));
    assert.equal(by.ok.passed, true, JSON.stringify(by.ok));
    assert.equal(by.bad.passed, false);
    assert.equal(by.loop.timedOut, true);
    assert.match(by.env.output, /ENV=/);
    assert.ok(!by.env.output.includes(SANDBOX_SHARED_SECRET) && !/SANDBOX_SHARED_SECRET|USERPROFILE|HOME=/.test(by.env.output), by.env.output);
    assert.equal((await verify([{ id: "x", code: "", testsPy: "" }], "wrong")).status, 401);
    assert.equal((await verify(Array.from({ length: 11 }, (_, i) => ({ id: String(i), code: "", testsPy: "" })))).status, 400);
  });

  await wrangler(["d1", "execute", "elodev", "--local", "--persist-to", STATE, "--file", "src/schema.sql"]);
  const seed = await run(process.execPath, [join(ROOT, "scripts/seed_root_pack.mjs"), "--local", "--persist-to", STATE], {
    cwd: ROOT,
    env: { ...process.env, CI: "1" },
    timeoutMs: 120_000,
    label: "seed root pack",
  });
  if (seed.timedOut) throw new Error("seed timed out after 120000 ms");
  if (seed.error) throw new Error(`seed failed: ${seed.error.message}`);
  if (seed.status !== 0) throw new Error(`seed failed\n${(seed.stdout + seed.stderr).slice(-3000)}`);

  const MCP_TOKEN = b64url(randomBytes(24));
  // Secrets go in an env file outside the repo, never on a command line.
  const envFile = join(TMP, "worker.env");
  const startWorker = async (bypass) => {
    const port = await freePort();
    writeFileSync(
      envFile,
      Object.entries({
        SANDBOX_SHARED_SECRET,
        ADMIN_MCP_TOKEN: MCP_TOKEN,
        PIN_ATTEMPT_PEPPER: b64url(randomBytes(16)),
        CF_ACCESS_TEAM_DOMAIN: team,
        CF_ACCESS_AUD: aud,
        SANDBOX_URL: sandboxUrl,
        DEV_BYPASS_ACCESS: String(bypass),
        // The bypass refuses to work for a Worker with a public origin.
        ...(bypass && { PUBLIC_ORIGIN: `http://127.0.0.1:${port}` }),
      })
        .map(([k, v]) => `${k}="${v}"`)
        .join("\n"),
    );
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

  /** The admin API accepts writes from our own pages only. */
  const adminPost = (path, body) => post(w.base, path, body, { origin: w.base });

  // 6a. Access enforced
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
    assert.deepEqual(await d1("SELECT COUNT(*) AS n FROM admin_settings"), [{ n: 0 }]);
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

  // 6b. desktop claim. Section 5 covers how a code is issued; here one is planted as the callback would store it.
  const handle = "smoke-tester";
  let sessionToken;
  await check("desktop claim on the live worker: code + PKCE verifier → session stored only as a hash", async () => {
    const [verifier, code, userId] = [b64url(randomBytes(32)), b64url(randomBytes(32)), randomUUID()];
    const now = Date.now();
    await d1(`INSERT INTO users (id, handle, display_name, auth_provider, auth_subject, created_at, updated_at) VALUES ('${userId}', '${handle}', 'Smoke <b>"Tester"</b>', 'github', 'github:1', ${now}, ${now});
        INSERT INTO oauth_exchange_codes (code_hash, user_id, code_challenge, state, port, created_at, expires_at) VALUES ('${sha256(code)}', '${userId}', '${b64url(createHash("sha256").update(verifier).digest())}', 'x', 45671, ${now}, ${now + 60_000});`);
    const r = await post(w.base, "/api/auth/exchange", { code, codeVerifier: verifier });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.user.handle, handle);
    sessionToken = j.sessionToken;
    assert.deepEqual(await d1("SELECT token_hash FROM user_sessions"), [{ token_hash: sha256(sessionToken) }]);
    assert.equal((await post(w.base, "/api/auth/exchange", { code, codeVerifier: verifier })).status, 400, "replay");
  });
  const claim = (items, placementElo = 400) =>
    post(w.base, "/api/sync/claim", { deviceId: "smoke", placementElo, items }, { authorization: `Bearer ${sessionToken}` });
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
  await check("a problem solved again counts once; an assisted solve earns no Elo", async () => {
    const before = await (await fetch(`${w.base}/api/profile/${handle}`)).json();
    const again = item("elo_001", `${raw("elo_001").reference_solution}\n# again`);
    const helped = { ...item("elo_004", raw("elo_004").reference_solution), assisted: true };
    const r = await (await claim([again, helped])).json();
    assert.deepEqual(new Set(r.accepted), new Set([again.localId, helped.localId]), JSON.stringify(r.rejected));
    assert.equal(r.profile.totalSolves, 3, "elo_001 must not count twice");
    assert.equal(r.profile.rating.elo, before.rating.elo);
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
  await check("malformed claims are refused, and rapid ones get 429 with Retry-After", async () => {
    await d1("DELETE FROM rate_limits");
    const broken = await fetch(`${w.base}/api/sync/claim`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` }, body: "{" });
    assert.equal(broken.status, 400);
    const burst = await Promise.all(Array.from({ length: 8 }, () => claim([])));
    assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 429, 429, 429]);
    assert.ok(Number(burst.find((r) => r.status === 429).headers.get("retry-after")) > 0);
    await d1("DELETE FROM rate_limits");
  });
  await check("logout revokes the desktop session at once", async () => {
    assert.equal((await claim([])).status, 200);
    assert.equal((await post(w.base, "/api/auth/logout", {}, { authorization: `Bearer ${sessionToken}` })).status, 200);
    assert.equal((await claim([])).status, 401);
    assert.deepEqual(await d1("SELECT revoked FROM user_sessions"), [{ revoked: 1 }]);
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

  // 6c. admin + MCP (dev bypass on)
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
  await check("admin writes need our own Origin and valid JSON", async () => {
    for (const headers of [{}, { origin: "https://evil.test" }, { origin: "null" }])
      assert.equal((await post(w.base, "/api/admin/publish", { version: "9.9.9" }, headers)).status, 403, JSON.stringify(headers));
    const broken = await fetch(`${w.base}/api/admin/rollback`, { method: "POST", headers: { origin: w.base }, body: '{"version":' });
    assert.equal(broken.status, 400, "broken JSON must not mean 'roll back to the previous one'");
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
    assert.equal((await adminPost("/api/admin/pin/arm")).status, 409, "nothing to arm yet");
    assert.equal((await adminPost("/api/admin/pin/set", { pin: "12345" })).status, 400);
    assert.equal((await adminPost("/api/admin/pin/set", { pin: PIN })).status, 200);
    const [row] = await d1("SELECT pin_hash, pin_salt FROM admin_settings WHERE key = 'mcp_pin'");
    assert.match(row.pin_hash, /^[0-9a-f]{64}$/);
    assert.match(row.pin_salt, /^[0-9a-f]{32}$/);
    assert.notEqual(row.pin_hash, sha256(PIN));
    const publish = (pin) => tool("publish_pack", { version: "1.0.2", release_notes: "smoke", force_pin: pin });
    const burst = await Promise.all(Array.from({ length: 12 }, () => publish(WRONG)));
    assert.equal(burst.filter((r) => r.pin === "invalid_pin").length, 4, "parallel guesses must share one limit");
    assert.equal((await adminPost("/api/admin/pin/reset-lockout")).status, 200);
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
    assert.equal((await adminPost(`/api/admin/queue/${by.elo_201.stagingId}/approve`)).status, 200);
    assert.equal((await adminPost(`/api/admin/queue/${by.elo_202.stagingId}/approve`)).status, 409);
    assert.equal((await adminPost("/api/admin/pin/reset-lockout")).status, 200);
    const out = await tool("publish_pack", { version: "1.0.2", release_notes: "smoke", force_pin: PIN });
    assert.equal(out.published, true, JSON.stringify(out));
    const [rel] = await d1("SELECT sha256, is_active, problem_count FROM pack_releases WHERE version = '1.0.2'");
    assert.deepEqual([rel.is_active, rel.problem_count], [1, 201]);
    const zip = new Uint8Array(await (await fetch(`${w.base}/api/packs/download/1.0.2`)).arrayBuffer());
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
        const r = await adminPost(`/api/admin/queue/${s.stagingId}/${act}`, body);
        assert.equal(r.status, 200, `${act} ${JSON.stringify(s)}: ${await r.text()}`);
      }
    const r = await adminPost("/api/admin/publish", { version: "1.0.3", releaseNotes: "after withdrawal" });
    assert.equal(r.status, 200, await r.clone().text());
    const files = unzipSync(new Uint8Array(await (await fetch(`${w.base}/api/packs/download/1.0.3`)).arrayBuffer()));
    const m = JSON.parse(strFromU8(files["manifest.json"]));
    assert.equal(m.total_problems, 201);
    assert.equal(m.problems.find((x) => x.id === "elo_002").title, raw("elo_002").title);
  });
  await check("a publish that fails in D1 after the upload leaves no pack behind and frees its items", async () => {
    const p = { ...raw("elo_001"), id: "elo_204", slug: "smoke-stranded", title: "Stranded" };
    const { staged } = await tool("stage_and_verify_problems", { problems: [p] });
    assert.equal((await adminPost(`/api/admin/queue/${staged[0].stagingId}/approve`)).status, 200);
    await d1("CREATE TRIGGER smoke_fail BEFORE INSERT ON pack_releases WHEN NEW.version = '1.0.9' BEGIN SELECT RAISE(ABORT, 'simulated'); END");
    assert.equal((await adminPost("/api/admin/publish", { version: "1.0.9", releaseNotes: "" })).status, 500);
    await d1("DROP TRIGGER smoke_fail");
    const stored = async (v) => {
      const r = await run(process.execPath, [WRANGLER, "r2", "object", "get", `elodev-packs/packs/elodev-core-${v}.zip`, "--local", "--persist-to", STATE, "--file", join(TMP, "probe.zip")], {
        cwd: CLOUD,
        env: { ...process.env, CI: "1" },
        timeoutMs: 30_000,
        label: `wrangler r2 object get ${v}`,
      });
      if (r.timedOut) throw new Error(`wrangler r2 object get ${v} timed out after 30000 ms`);
      return r.status === 0;
    };
    assert.equal(await stored("1.0.3"), true);
    assert.equal(await stored("1.0.9"), false, "orphaned pack");
    assert.deepEqual(await d1("SELECT status FROM staging_queue WHERE problem_id = 'elo_204'"), [{ status: "approved" }]);
    assert.equal((await (await fetch(`${w.base}/api/packs/manifest.json?t=9`)).json()).activeVersion, "1.0.3");
    assert.equal((await adminPost(`/api/admin/queue/${staged[0].stagingId}/reject`, { reason: "smoke" })).status, 200);
  });
  await check("1-click rollback restores the previous release as the single active one", async () => {
    const r = await adminPost("/api/admin/rollback", { version: manifest.version });
    assert.equal(r.status, 200);
    assert.deepEqual(await d1("SELECT version FROM pack_releases WHERE is_active = 1"), [{ version: manifest.version }]);
    const idx = await (await fetch(`${w.base}/api/packs/manifest.json?t=1`)).json();
    assert.equal(idx.activeVersion, manifest.version);
    assert.deepEqual(await d1("SELECT COUNT(*) AS n, SUM(id = 'elo_201') AS bad FROM problems_live"), [{ n: 200, bad: 0 }]);
    // The withdrawn release must not leak into the next one, but can itself be reactivated.
    assert.equal((await adminPost("/api/admin/publish", { version: "1.0.4", releaseNotes: "after rollback" })).status, 200);
    assert.deepEqual(await d1("SELECT problem_count AS n FROM pack_releases WHERE version = '1.0.4'"), [{ n: 200 }]);
    assert.equal((await adminPost("/api/admin/rollback", { version: "1.0.3" })).status, 200);
    assert.deepEqual(await d1("SELECT COUNT(*) AS n FROM problems_live"), [{ n: 201 }]);
    assert.ok((await d1("SELECT COUNT(*) AS n FROM skills_tree WHERE json_valid(prereqs_json)"))[0].n > 10);
  });
  await check("PINs and tokens never reach worker logs", () => {
    for (const log of [strictWorkerLogs.log, w.child.log]) for (const s of [PIN, MCP_TOKEN, SANDBOX_SHARED_SECRET, sessionToken]) assert.ok(!log.includes(s));
  });
}

let crashed = null;
const cleanup = () => {
  for (const child of children) killTree(child);
};
const watchdog = setTimeout(() => {
  crashed = new Error(`smoke run exceeded ${RUN_TIMEOUT_MS} ms budget`);
  console.error(`\nABORTED: ${crashed.message}`);
  cleanup();
  process.exit(1);
}, RUN_TIMEOUT_MS);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}
try {
  await main();
} catch (e) {
  crashed = e;
  console.error(`\nABORTED: ${e?.stack ?? e}`);
} finally {
  clearTimeout(watchdog);
  cleanup();
  await new Promise((r) => setTimeout(r, 800));
  try {
    rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    console.error(`could not remove ${TMP}`);
  }
}
console.log(`\n${passed} passed, ${failures.length} failed${crashed ? ", run aborted" : ""}`);
process.exit(failures.length || crashed ? 1 : 0);
