import type { AuthExchangeRequest, AuthExchangeResponse, OAuthProvider } from "@elodev/contracts";
import { base64Url, constantTimeEqualStrings, randomToken, sha256Bytes, sha256Hex } from "../auth/crypto";
import {
  beginOAuth,
  CLEARED_STATE_COOKIE,
  consumeState,
  fetchIdentity,
  isConfigured,
  isProvider,
  loopbackUrl,
  parseDesktopTarget,
  resolveUser,
  stateMatchesCookie,
} from "../auth/oauth";
import { clientIpHash, hitRateLimit, rateLimited } from "../auth/rate_limit";
import { CLEARED_SESSION_COOKIE, createSession, requireUserSession, revokeCookieSession, revokeSession, sessionCookie } from "../auth/session";
import { apiError, json, type Env, type RouteHandler } from "../env";
import { xmlEscape } from "./badges";

const EXCHANGE_CODE_TTL_MS = 60_000;
const START_LIMIT = 20;
const START_WINDOW_MS = 10 * 60_000;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export type JsonBody<T> = { ok: true; value: T } | { ok: false; reason: "empty" | "too_large" | "invalid" };

/** Reads at most `maxBytes` (counted on the stream, whatever content-length claims) and says why a body was refused. */
export async function readJsonStrict<T>(req: Request, maxBytes = 1_048_576): Promise<JsonBody<T>> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) return { ok: false, reason: "too_large" };
  if (!req.body) return { ok: false, reason: "empty" };
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const reader = (req.body as ReadableStream<Uint8Array>).getReader();
    let size = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (!text.trim()) return { ok: false, reason: "empty" };
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export async function readJson<T>(req: Request, maxBytes = 1_048_576): Promise<T | null> {
  const body = await readJsonStrict<T>(req, maxBytes);
  return body.ok ? body.value : null;
}

function redirect(location: string, cookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/** The callback is opened by a person, so a refusal is a readable page rather than JSON. */
function refusalPage(status: number, rawTitle: string, rawText: string): Response {
  const [title, text] = [xmlEscape(rawTitle), xmlEscape(rawText)];
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-content:center;gap:8px;padding:24px;text-align:center;background:#050507;color:#f4f4f5;font:16px/1.5 system-ui,sans-serif}h1{margin:0;font-size:24px}p{margin:0;color:#a1a1aa}</style><h1>${title}</h1><p>${text}</p></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

/** Best-effort cleanup; runs after the response. */
async function purgeExpired(env: Env): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.batch([
      ...["oauth_states", "oauth_exchange_codes", "user_sessions"].map((table) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE expires_at < ?1`).bind(now),
      ),
      env.DB.prepare("DELETE FROM rate_limits WHERE reset_at < ?1").bind(now),
    ]);
  } catch {
    /* the next sign-in tries again */
  }
}

async function handleStart(req: Request, env: Env, ctx: ExecutionContext, url: URL, provider: OAuthProvider): Promise<Response> {
  if (!isConfigured(env, provider)) return apiError(503, "auth_not_configured");
  const desktop = parseDesktopTarget(url.searchParams);
  if (desktop === null) return apiError(400, "invalid_request", "desktop_port must be 1024-65535, with a valid desktop_state and desktop_challenge");
  const retryAfter = await hitRateLimit(env, `oauth:${await clientIpHash(req, env)}`, START_LIMIT, START_WINDOW_MS);
  if (retryAfter !== null) return rateLimited(retryAfter);
  const { url: location, cookie } = await beginOAuth(env, provider, desktop);
  ctx.waitUntil(purgeExpired(env));
  return redirect(location, [cookie]);
}

async function handleCallback(req: Request, env: Env, url: URL, provider: OAuthProvider): Promise<Response> {
  const state = url.searchParams.get("state");
  if (!(await stateMatchesCookie(req, state)))
    return refusalPage(403, "This sign-in didn’t start here", "Go back to Elodev and sign in again from this browser.");
  const flow = await consumeState(env, provider, state!);
  if (!flow) return refusalPage(400, "This sign-in has expired", "Go back to Elodev and start again.");

  const { desktop } = flow;
  const fail = (error: "access_denied" | "server_error") =>
    redirect(desktop ? loopbackUrl(desktop, { error }) : `/claim?error=${error}`, [CLEARED_STATE_COOKIE]);

  const code = url.searchParams.get("code");
  if (!code) return fail(url.searchParams.get("error") === "access_denied" ? "access_denied" : "server_error");
  try {
    const user = await resolveUser(env, provider, await fetchIdentity(env, provider, code, flow.verifier));
    if (!desktop) {
      await revokeCookieSession(req, env);
      const { token } = await createSession(env, user.id);
      return redirect(`/u/${user.handle}`, [CLEARED_STATE_COOKIE, sessionCookie(token)]);
    }
    const exchangeCode = randomToken(32);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO oauth_exchange_codes (code_hash, user_id, code_challenge, state, port, used, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7)`,
    )
      .bind(await sha256Hex(exchangeCode), user.id, desktop.challenge, desktop.state, desktop.port, now, now + EXCHANGE_CODE_TTL_MS)
      .run();
    return redirect(loopbackUrl(desktop, { code: exchangeCode }), [CLEARED_STATE_COOKIE]);
  } catch (e) {
    console.error("oauth callback failed", provider, e instanceof Error ? e.message : "unknown");
    return fail("server_error");
  }
}

async function handleExchange(req: Request, env: Env): Promise<Response> {
  const body = await readJson<Partial<AuthExchangeRequest>>(req, 4096);
  if (!body) return apiError(400, "invalid_json");
  const { code, codeVerifier } = body;
  if (typeof code !== "string" || code.length < 16 || code.length > 128) return apiError(400, "invalid_grant");
  if (typeof codeVerifier !== "string" || !VERIFIER_RE.test(codeVerifier)) return apiError(400, "invalid_grant");

  // Single use: the delete burns the code whether or not the verifier matches, so there is no second guess.
  const row = await env.DB.prepare("DELETE FROM oauth_exchange_codes WHERE code_hash = ?1 RETURNING user_id, code_challenge, expires_at")
    .bind(await sha256Hex(code))
    .first<{ user_id: string; code_challenge: string; expires_at: number }>();
  if (!row || row.expires_at <= Date.now()) return apiError(400, "invalid_grant");
  if (!(await constantTimeEqualStrings(base64Url(await sha256Bytes(codeVerifier)), row.code_challenge))) return apiError(400, "invalid_grant");

  const user = await env.DB.prepare("SELECT handle, display_name, avatar_url FROM users WHERE id = ?1")
    .bind(row.user_id)
    .first<{ handle: string; display_name: string; avatar_url: string | null }>();
  if (!user) return apiError(400, "invalid_grant");
  const { token, expiresAt } = await createSession(env, row.user_id);
  const out: AuthExchangeResponse = {
    sessionToken: token,
    expiresAt: new Date(expiresAt).toISOString(),
    user: { handle: user.handle, displayName: user.display_name, avatarUrl: user.avatar_url },
  };
  return json(out, { headers: { "cache-control": "no-store" } });
}

async function handleLogout(req: Request, env: Env): Promise<Response> {
  const session = await requireUserSession(req, env);
  if (session) await revokeSession(env, session.tokenHash);
  return json({ ok: true }, { headers: { "cache-control": "no-store", "set-cookie": CLEARED_SESSION_COOKIE } });
}

export const handleAuth: RouteHandler = async (req, env, ctx, url) => {
  const path = url.pathname;
  if (!path.startsWith("/api/auth/")) return null;

  if (path === "/api/auth/exchange") return req.method === "POST" ? handleExchange(req, env) : apiError(405, "method_not_allowed");
  if (path === "/api/auth/logout") return req.method === "POST" ? handleLogout(req, env) : apiError(405, "method_not_allowed");

  const [step, provider, ...rest] = path.slice("/api/auth/".length).split("/");
  if ((step !== "start" && step !== "callback") || !provider || rest.length > 0 || !isProvider(provider)) return apiError(404, "not_found");
  if (req.method !== "GET") return apiError(405, "method_not_allowed");
  return step === "start" ? handleStart(req, env, ctx, url, provider) : handleCallback(req, env, url, provider);
};
