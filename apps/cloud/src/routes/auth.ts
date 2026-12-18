import { SignJWT, jwtVerify } from "jose";
import type {
  AuthConfigResponse,
  AuthExchangeRequest,
  AuthExchangeResponse,
  AuthTokenResponse,
} from "@elodev/contracts";
import { apiError, json, type Env, type RouteHandler } from "../env";

// ───────────────────────────── shared crypto helpers ─────────────────────────────

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  return out;
}

export function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Bytes(data: string | Uint8Array): Promise<Uint8Array> {
  const input = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(data));
}

export function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** Constant-time byte comparison (length leak only). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Constant-time string comparison via SHA-256 digests (no length leak). */
export async function constantTimeEqualStrings(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return constantTimeEqual(da, db);
}

export async function readJson<T>(req: Request, maxBytes = 1_048_576): Promise<T | null> {
  const lenHeader = req.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > maxBytes) return null;
  try {
    const text = await req.text();
    if (text.length > maxBytes) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// ───────────────────────────── constants ─────────────────────────────

const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EXCHANGE_CODE_TTL_MS = 120_000;
const JWT_ISSUER = "elodev";
const JWT_AUDIENCE = "elodev-desktop";
const HANDLE_RE = /^[a-z0-9_-]{3,24}$/;
const B64URL_PARAM_RE = /^[A-Za-z0-9_-]{16,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

function signingKey(env: Env): Uint8Array | null {
  if (!env.JWT_SIGNING_SECRET || env.JWT_SIGNING_SECRET.length < 32) return null;
  return encoder.encode(env.JWT_SIGNING_SECRET);
}

// ───────────────────────────── access tokens ─────────────────────────────

async function issueTokens(env: Env, userId: string, handle: string, rotatedFrom: string | null): Promise<AuthTokenResponse | null> {
  const key = signingKey(env);
  if (!key) return null;
  const accessToken = await new SignJWT({ handle })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_S}s`)
    .sign(key);
  const refreshToken = randomToken(32);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO device_sessions (id, user_id, refresh_token_hash, rotated_from, revoked, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
  )
    .bind(crypto.randomUUID(), userId, await sha256Hex(refreshToken), rotatedFrom, now, now + REFRESH_TTL_MS)
    .run();
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_S, handle };
}

/** Verifies the desktop HS256 access JWT from `Authorization: Bearer`. */
export async function requireDesktopUser(req: Request, env: Env): Promise<{ userId: string; handle: string } | null> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([A-Za-z0-9._-]+)$/i.exec(header.trim());
  const key = signingKey(env);
  if (!match || !key) return null;
  try {
    const { payload } = await jwtVerify(match[1]!, key, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    const handle = payload["handle"];
    if (typeof payload.sub !== "string" || !payload.sub || typeof handle !== "string") return null;
    return { userId: payload.sub, handle };
  } catch {
    return null;
  }
}

// ───────────────────────────── Supabase identity ─────────────────────────────

interface SupabaseUser {
  id?: string;
  email?: string;
  app_metadata?: { provider?: string };
  user_metadata?: Record<string, unknown>;
}

async function fetchSupabaseUser(env: Env, accessToken: string): Promise<SupabaseUser | null> {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  try {
    const res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = (await res.json()) as SupabaseUser;
    return typeof user.id === "string" && user.id ? user : null;
  } catch {
    return null;
  }
}

function metaString(meta: Record<string, unknown> | undefined, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = meta?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

// ───────────────────────────── handlers ─────────────────────────────

async function handleExchange(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson<Partial<AuthExchangeRequest>>(req, 16_384);
  if (!body) return apiError(400, "invalid_json");
  const { supabaseAccessToken, port, state, challenge } = body;
  if (typeof supabaseAccessToken !== "string" || !supabaseAccessToken || supabaseAccessToken.length > 8192)
    return apiError(400, "invalid_request", "supabaseAccessToken required");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535)
    return apiError(400, "invalid_request", "port must be 1024-65535");
  if (typeof state !== "string" || !B64URL_PARAM_RE.test(state)) return apiError(400, "invalid_request", "bad state");
  if (typeof challenge !== "string" || !B64URL_PARAM_RE.test(challenge))
    return apiError(400, "invalid_request", "bad challenge");

  const sbUser = await fetchSupabaseUser(env, supabaseAccessToken);
  if (!sbUser) return apiError(401, "invalid_supabase_token");

  const subject = sbUser.id as string;
  const provider = (sbUser.app_metadata?.provider ?? "oauth").slice(0, 32);
  const meta = sbUser.user_metadata;
  const avatarUrl = metaString(meta, "avatar_url", "picture");
  const fallbackName = metaString(meta, "full_name", "name", "user_name", "preferred_username") ?? sbUser.email?.split("@")[0] ?? "Elodev user";
  const now = Date.now();

  let user = await env.DB.prepare("SELECT id, handle FROM users WHERE auth_subject = ?1")
    .bind(subject)
    .first<{ id: string; handle: string }>();

  if (user) {
    await env.DB.prepare("UPDATE users SET display_name = ?1, avatar_url = ?2, updated_at = ?3 WHERE id = ?4")
      .bind(fallbackName.slice(0, 80), avatarUrl, now, user.id)
      .run();
  } else {
    const handle = typeof body.handle === "string" ? body.handle.trim().toLowerCase() : "";
    if (!handle) return apiError(400, "handle_required", "Pick a public handle for your first claim");
    if (!HANDLE_RE.test(handle)) return apiError(400, "invalid_handle", "Handle must match ^[a-z0-9_-]{3,24}$");
    const taken = await env.DB.prepare("SELECT 1 AS x FROM users WHERE handle = ?1").bind(handle).first();
    if (taken) return apiError(409, "handle_taken");
    const id = crypto.randomUUID();
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, handle, display_name, avatar_url, auth_provider, auth_subject, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
      )
        .bind(id, handle, fallbackName.slice(0, 80), avatarUrl, provider, subject, now)
        .run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (/UNIQUE/i.test(msg) && /handle/i.test(msg)) return apiError(409, "handle_taken");
      if (/UNIQUE/i.test(msg)) {
        user = await env.DB.prepare("SELECT id, handle FROM users WHERE auth_subject = ?1")
          .bind(subject)
          .first<{ id: string; handle: string }>();
        if (!user) return apiError(500, "user_create_failed");
      } else {
        return apiError(500, "user_create_failed");
      }
    }
    user ??= { id, handle };
  }

  const code = randomToken(32);
  await env.DB.prepare(
    `INSERT INTO oauth_exchange_codes (code_hash, user_id, code_challenge, state, port, used, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7)`,
  )
    .bind(await sha256Hex(code), user.id, challenge, state, port, now, now + EXCHANGE_CODE_TTL_MS)
    .run();
  ctx.waitUntil(purgeExpiredCodes(env, now));

  const redirectUrl = `http://127.0.0.1:${port}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
  const out: AuthExchangeResponse = { redirectUrl, handle: user.handle };
  return json(out, { headers: { "cache-control": "no-store" } });
}

/** Best-effort purge of long-expired exchange codes (runs after the response). */
async function purgeExpiredCodes(env: Env, now: number): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM oauth_exchange_codes WHERE expires_at < ?1").bind(now - 24 * 60 * 60 * 1000).run();
  } catch {
    /* non-critical */
  }
}

async function handleToken(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ code?: unknown; codeVerifier?: unknown }>(req, 4096);
  if (!body) return apiError(400, "invalid_json");
  const { code, codeVerifier } = body;
  if (typeof code !== "string" || code.length < 16 || code.length > 128) return apiError(400, "invalid_grant");
  if (typeof codeVerifier !== "string" || !VERIFIER_RE.test(codeVerifier)) return apiError(400, "invalid_grant");

  const codeHash = await sha256Hex(code);
  const row = await env.DB.prepare(
    `SELECT c.user_id, c.code_challenge, c.used, c.expires_at, u.handle
       FROM oauth_exchange_codes c JOIN users u ON u.id = c.user_id
      WHERE c.code_hash = ?1`,
  )
    .bind(codeHash)
    .first<{ user_id: string; code_challenge: string; used: number; expires_at: number; handle: string }>();
  if (!row || row.used !== 0 || row.expires_at < Date.now()) return apiError(400, "invalid_grant");

  const computed = base64Url(await sha256Bytes(codeVerifier));
  const challengeOk = await constantTimeEqualStrings(computed, row.code_challenge);

  // Single use: burn the code whether or not the verifier matched.
  const burn = await env.DB.prepare("UPDATE oauth_exchange_codes SET used = 1 WHERE code_hash = ?1 AND used = 0")
    .bind(codeHash)
    .run();
  if (!challengeOk || (burn.meta.changes ?? 0) !== 1) return apiError(400, "invalid_grant");

  const tokens = await issueTokens(env, row.user_id, row.handle, null);
  if (!tokens) return apiError(500, "server_misconfigured", "JWT signing secret missing");
  return json(tokens, { headers: { "cache-control": "no-store" } });
}

async function handleRefresh(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ refreshToken?: unknown }>(req, 4096);
  if (!body) return apiError(400, "invalid_json");
  const { refreshToken } = body;
  if (typeof refreshToken !== "string" || refreshToken.length < 16 || refreshToken.length > 256)
    return apiError(401, "invalid_refresh_token");

  const row = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.revoked, s.expires_at, u.handle
       FROM device_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.refresh_token_hash = ?1`,
  )
    .bind(await sha256Hex(refreshToken))
    .first<{ id: string; user_id: string; revoked: number; expires_at: number; handle: string }>();
  if (!row) return apiError(401, "invalid_refresh_token");

  const revokeAll = () =>
    env.DB.prepare("UPDATE device_sessions SET revoked = 1 WHERE user_id = ?1").bind(row.user_id).run();

  if (row.revoked !== 0) {
    await revokeAll();
    return apiError(401, "refresh_token_reused", "All sessions revoked; sign in again");
  }
  if (row.expires_at < Date.now()) return apiError(401, "refresh_token_expired");

  const rotate = await env.DB.prepare("UPDATE device_sessions SET revoked = 1 WHERE id = ?1 AND revoked = 0")
    .bind(row.id)
    .run();
  if ((rotate.meta.changes ?? 0) !== 1) {
    await revokeAll();
    return apiError(401, "refresh_token_reused", "All sessions revoked; sign in again");
  }
  const tokens = await issueTokens(env, row.user_id, row.handle, row.id);
  if (!tokens) return apiError(500, "server_misconfigured", "JWT signing secret missing");
  return json(tokens, { headers: { "cache-control": "no-store" } });
}

export const handleAuth: RouteHandler = async (req, env, ctx, url) => {
  const path = url.pathname;
  if (!path.startsWith("/api/auth/")) return null;
  switch (path) {
    case "/api/auth/config": {
      if (req.method !== "GET") return apiError(405, "method_not_allowed");
      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return apiError(503, "auth_not_configured");
      const out: AuthConfigResponse = { supabaseUrl: env.SUPABASE_URL, supabaseAnonKey: env.SUPABASE_ANON_KEY };
      return json(out, { headers: { "cache-control": "public, max-age=300" } });
    }
    case "/api/auth/exchange":
      return req.method === "POST" ? handleExchange(req, env, ctx) : apiError(405, "method_not_allowed");
    case "/api/auth/token":
      return req.method === "POST" ? handleToken(req, env) : apiError(405, "method_not_allowed");
    case "/api/auth/refresh":
      return req.method === "POST" ? handleRefresh(req, env) : apiError(405, "method_not_allowed");
    default:
      return apiError(404, "not_found");
  }
};
