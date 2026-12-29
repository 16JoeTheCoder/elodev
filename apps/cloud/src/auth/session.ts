import type { Env } from "../env";
import { randomToken, sha256Hex } from "./crypto";

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 90 * DAY_MS;
const RENEW_BELOW_MS = 30 * DAY_MS;
// __Host-: the browser refuses it without Secure and Path=/, or with a Domain, so no subdomain can plant one.
const SESSION_COOKIE = "__Host-elodev_session";
const SESSION_COOKIE_ATTRS = "HttpOnly; Secure; SameSite=Lax; Path=/";
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // base64url of 32 bytes

export interface UserSession {
  userId: string;
  tokenHash: string;
  /** Set-Cookie value that MUST reach the browser on every response: the old web token stopped working when this was minted. */
  renewedCookie: string | null;
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export const sessionCookie = (token: string) => `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE_ATTRS}; Max-Age=${SESSION_TTL_MS / 1000}`;
export const CLEARED_SESSION_COOKIE = `${SESSION_COOKIE}=; ${SESSION_COOKIE_ATTRS}; Max-Age=0`;

/** Mints an opaque token. Only its SHA-256 is stored, so a database leak yields no usable session. */
export async function createSession(env: Env, userId: string): Promise<{ token: string; expiresAt: number }> {
  const token = randomToken(32);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare("INSERT INTO user_sessions (token_hash, user_id, expires_at, revoked, created_at) VALUES (?1, ?2, ?3, 0, ?4)")
    .bind(await sha256Hex(token), userId, expiresAt, new Date(now).toISOString())
    .run();
  return { token, expiresAt };
}

/** SameSite=Lax still lets sibling subdomains send the cookie, so cookie-authenticated writes also need our own Origin. */
function isSameOriginWrite(request: Request, env: Env): boolean {
  if (request.method === "GET" || request.method === "HEAD") return true;
  const origin = request.headers.get("origin");
  return origin !== null && (origin === env.PUBLIC_ORIGIN || origin === new URL(request.url).origin);
}

/** Accepts `Authorization: Bearer` (desktop) or the session cookie (web). Null means unauthenticated. */
export async function requireUserSession(request: Request, env: Env): Promise<UserSession | null> {
  const header = request.headers.get("authorization");
  const token = header === null ? readCookie(request, SESSION_COOKIE) : (/^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? null);
  if (!token || !TOKEN_RE.test(token)) return null;
  if (header === null && !isSameOriginWrite(request, env)) return null;

  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare("SELECT user_id, expires_at FROM user_sessions WHERE token_hash = ?1 AND revoked = 0 AND expires_at > ?2")
    .bind(tokenHash, now)
    .first<{ user_id: string; expires_at: number }>();
  if (!row) return null;

  if (row.expires_at - now >= RENEW_BELOW_MS) return { userId: row.user_id, tokenHash, renewedCookie: null };
  if (header !== null) {
    // The desktop has no channel for a replacement token, so its session is only extended.
    await env.DB.prepare("UPDATE user_sessions SET expires_at = ?1 WHERE token_hash = ?2 AND revoked = 0")
      .bind(now + SESSION_TTL_MS, tokenHash)
      .run();
    return { userId: row.user_id, tokenHash, renewedCookie: null };
  }
  const nextToken = randomToken(32);
  const nextHash = await sha256Hex(nextToken);
  const rotated = await env.DB.prepare("UPDATE user_sessions SET token_hash = ?1, expires_at = ?2 WHERE token_hash = ?3 AND revoked = 0")
    .bind(nextHash, now + SESSION_TTL_MS, tokenHash)
    .run();
  // A parallel request rotated it first; that response carries the new cookie.
  if ((rotated.meta.changes ?? 0) !== 1) return { userId: row.user_id, tokenHash, renewedCookie: null };
  return { userId: row.user_id, tokenHash: nextHash, renewedCookie: sessionCookie(nextToken) };
}

/** Ends whatever web session this browser holds; used when a new sign-in is about to replace its cookie. */
export async function revokeCookieSession(request: Request, env: Env): Promise<void> {
  const token = readCookie(request, SESSION_COOKIE);
  if (token && TOKEN_RE.test(token)) await revokeSession(env, await sha256Hex(token));
}

export async function revokeSession(env: Env, tokenHash: string): Promise<void> {
  await env.DB.prepare("UPDATE user_sessions SET revoked = 1 WHERE token_hash = ?1").bind(tokenHash).run();
}
