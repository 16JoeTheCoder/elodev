import type { OAuthProvider } from "@elodev/contracts";
import type { Env } from "../env";
import { base64Url, bytesToHex, constantTimeEqualStrings, randomToken, sha256Bytes } from "./crypto";
import { readCookie } from "./session";

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_COOKIE = "elodev_oauth_state";
const STATE_COOKIE_ATTRS = "HttpOnly; Secure; SameSite=Lax; Path=/api/auth/callback";
export const CLEARED_STATE_COOKIE = `${STATE_COOKIE}=; ${STATE_COOKIE_ATTRS}; Max-Age=0`;

const PROVIDERS = {
  google: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scope: "openid email profile",
    client: (env: Env) => ({ id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET }),
    identify: identifyGoogle,
  },
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scope: "read:user user:email",
    client: (env: Env) => ({ id: env.GITHUB_CLIENT_ID, secret: env.GITHUB_CLIENT_SECRET }),
    identify: identifyGithub,
  },
} as const;

export interface ProviderIdentity {
  subject: string;
  /** Lower-cased, and only when the provider vouches that this person holds the address today. */
  verifiedEmail: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  handleHint: string | null;
}

/** Where a desktop sign-in returns to. The host is never part of it: it is always 127.0.0.1. */
export interface DesktopTarget {
  port: number;
  state: string;
  challenge: string;
}

export function isProvider(value: string): value is OAuthProvider {
  return Object.hasOwn(PROVIDERS, value);
}

export function isConfigured(env: Env, provider: OAuthProvider): boolean {
  const { id, secret } = PROVIDERS[provider].client(env);
  return Boolean(id && secret);
}

/** Undefined when no desktop parameter is present, null when any of them is missing or malformed. */
export function parseDesktopTarget(query: URLSearchParams): DesktopTarget | null | undefined {
  const [port, state, challenge] = ["desktop_port", "desktop_state", "desktop_challenge"].map((k) => query.get(k));
  if (port == null && state == null && challenge == null) return undefined;
  const portNumber = /^[0-9]{4,5}$/.test(port ?? "") ? Number(port) : 0;
  if (portNumber < 1024 || portNumber > 65535) return null;
  if (!state || !/^[A-Za-z0-9_-]{8,128}$/.test(state)) return null;
  if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return null;
  return { port: portNumber, state, challenge };
}

export function loopbackUrl(target: DesktopTarget, result: { code: string } | { error: string }): string {
  return `http://127.0.0.1:${target.port}/callback?${new URLSearchParams({ ...result, state: target.state })}`;
}

const redirectUri = (env: Env, provider: OAuthProvider) => `${env.PUBLIC_ORIGIN}/api/auth/callback/${provider}`;

/** Stores a fresh state + PKCE verifier and returns the provider URL plus the cookie that ties both to this browser. */
export async function beginOAuth(env: Env, provider: OAuthProvider, desktop: DesktopTarget | undefined): Promise<{ url: string; cookie: string }> {
  const state = randomToken(32);
  const verifier = randomToken(32);
  await env.DB.prepare(
    `INSERT INTO oauth_states (state, code_verifier, desktop_port, desktop_state, desktop_challenge, provider, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(state, verifier, desktop?.port ?? null, desktop?.state ?? null, desktop?.challenge ?? null, provider, Date.now() + STATE_TTL_MS)
    .run();
  const { authorizeUrl, scope, client } = PROVIDERS[provider];
  const query = new URLSearchParams({
    client_id: client(env).id,
    redirect_uri: redirectUri(env, provider),
    response_type: "code",
    scope,
    state,
    code_challenge: base64Url(await sha256Bytes(verifier)),
    code_challenge_method: "S256",
    // Always show the account picker: a link someone else made must not sign in silently.
    prompt: "select_account",
  });
  return {
    url: `${authorizeUrl}?${query}`,
    cookie: `${STATE_COOKIE}=${state}; ${STATE_COOKIE_ATTRS}; Max-Age=${STATE_TTL_MS / 1000}`,
  };
}

/** True when the callback comes from the browser that started the sign-in. */
export async function stateMatchesCookie(request: Request, state: string | null): Promise<boolean> {
  const cookie = readCookie(request, STATE_COOKIE);
  return Boolean(state && cookie) && constantTimeEqualStrings(state!, cookie!);
}

/** Deletes and returns the state in one statement, so two callbacks can never both use it. */
export async function consumeState(
  env: Env,
  provider: OAuthProvider,
  state: string,
): Promise<{ verifier: string; desktop: DesktopTarget | null } | null> {
  const row = await env.DB.prepare(
    `DELETE FROM oauth_states WHERE state = ?1 AND provider = ?2
     RETURNING code_verifier, desktop_port, desktop_state, desktop_challenge, expires_at`,
  )
    .bind(state, provider)
    .first<{
      code_verifier: string;
      desktop_port: number | null;
      desktop_state: string | null;
      desktop_challenge: string | null;
      expires_at: number;
    }>();
  if (!row || row.expires_at <= Date.now()) return null;
  const desktop =
    row.desktop_port !== null && row.desktop_state !== null && row.desktop_challenge !== null
      ? { port: row.desktop_port, state: row.desktop_state, challenge: row.desktop_challenge }
      : null;
  return { verifier: row.code_verifier, desktop };
}

// ───────────────────────────── provider calls ─────────────────────────────

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const httpsUrl = (v: unknown): string | null => (typeof v === "string" && v.startsWith("https://") ? v : null);

async function identifyGoogle(accessToken: string): Promise<ProviderIdentity> {
  const u = (await fetchJson("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${accessToken}` },
  })) as Record<string, unknown>;
  const subject = text(u["sub"]);
  if (!subject) throw new Error("Google returned no subject");
  const name = text(u["name"]);
  const email = text(u["email"])?.toLowerCase() ?? "";
  // Google hosts Gmail and Workspace (`hd`) addresses. Any other address was checked once, at sign-up,
  // and may belong to someone else by now, so it must not open an existing account.
  const current = email.endsWith("@gmail.com") || text(u["hd"]) !== null;
  return {
    subject,
    verifiedEmail: u["email_verified"] === true && email && current ? email : null,
    displayName: name,
    avatarUrl: httpsUrl(u["picture"]),
    handleHint: name,
  };
}

async function identifyGithub(accessToken: string): Promise<ProviderIdentity> {
  const headers = { authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json", "user-agent": "elodev" };
  const [user, emails] = await Promise.all([
    fetchJson("https://api.github.com/user", { headers }) as Promise<Record<string, unknown>>,
    fetchJson("https://api.github.com/user/emails", { headers }),
  ]);
  const id = user["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("GitHub returned no user id");
  const primary = (Array.isArray(emails) ? (emails as Record<string, unknown>[]) : []).find((e) => e["primary"] === true && e["verified"] === true);
  const login = text(user["login"]);
  return {
    subject: String(id),
    verifiedEmail: text(primary?.["email"])?.toLowerCase() ?? null,
    displayName: text(user["name"]) ?? login,
    avatarUrl: httpsUrl(user["avatar_url"]),
    handleHint: login,
  };
}

/** Redeems the provider's code and asks the provider who signed in. Throws on any failure; never logs codes or tokens. */
export async function fetchIdentity(env: Env, provider: OAuthProvider, code: string, verifier: string): Promise<ProviderIdentity> {
  const { tokenUrl, client, identify } = PROVIDERS[provider];
  const { id, secret } = client(env);
  const token = (await fetchJson(tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "elodev" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: id,
      client_secret: secret,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri(env, provider),
    }).toString(),
  })) as Record<string, unknown>;
  // GitHub reports a bad code as HTTP 200 with an `error` field and no access_token.
  const accessToken = text(token["access_token"]);
  if (!accessToken) throw new Error(`${provider} returned no access token`);
  return identify(accessToken);
}

// ───────────────────────────── accounts ─────────────────────────────

export interface SignedInUser {
  id: string;
  handle: string;
}

function findAccount(env: Env, provider: OAuthProvider, subject: string): Promise<SignedInUser | null> {
  return env.DB.prepare(
    `SELECT u.id, u.handle FROM oauth_accounts a JOIN users u ON u.id = a.user_id
      WHERE a.provider = ?1 AND a.provider_user_id = ?2`,
  )
    .bind(provider, subject)
    .first<SignedInUser>();
}

/**
 * The one user who already proved this address with a different provider. Someone holding the same
 * address under another account of the *same* provider is a different person (recycled addresses).
 */
async function findByVerifiedEmail(env: Env, provider: OAuthProvider, email: string): Promise<SignedInUser | null> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT u.id, u.handle FROM oauth_accounts a JOIN users u ON u.id = a.user_id
      WHERE a.email = ?1
        AND NOT EXISTS (SELECT 1 FROM oauth_accounts b WHERE b.user_id = a.user_id AND b.provider = ?2)
      LIMIT 2`,
  )
    .bind(email, provider)
    .all<SignedInUser>();
  return results.length === 1 ? results[0]! : null;
}

/** Public handle suggestion: ^[a-z0-9_-]{3,24}$. */
export function slugHandle(hint: string | null): string {
  const slug = (hint ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 24)
    .replace(/^-+|-+$/g, "");
  return slug.length >= 3 ? slug : "player";
}

/** Finds, links or creates the user behind a provider identity. */
export async function resolveUser(env: Env, provider: OAuthProvider, who: ProviderIdentity): Promise<SignedInUser> {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const displayName = (who.displayName ?? "Elodev user").slice(0, 80);
  const insertAccount = (userId: string, verb: "INSERT" | "INSERT OR IGNORE") =>
    env.DB.prepare(`${verb} INTO oauth_accounts (provider, provider_user_id, user_id, email, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(
      provider,
      who.subject,
      userId,
      who.verifiedEmail,
      createdAt,
    );

  let user = await findAccount(env, provider, who.subject);
  if (!user && who.verifiedEmail) {
    const owner = await findByVerifiedEmail(env, provider, who.verifiedEmail);
    if (owner) {
      await insertAccount(owner.id, "INSERT OR IGNORE").run();
      user = await findAccount(env, provider, who.subject);
    }
  }
  if (user) {
    await env.DB.batch([
      env.DB.prepare("UPDATE oauth_accounts SET email = ?1 WHERE provider = ?2 AND provider_user_id = ?3").bind(who.verifiedEmail, provider, who.subject),
      env.DB.prepare("UPDATE users SET display_name = ?1, avatar_url = ?2, updated_at = ?3 WHERE id = ?4").bind(displayName, who.avatarUrl, now, user.id),
    ]);
    return user;
  }

  const base = slugHandle(who.handleHint);
  for (let attempt = 0; ; attempt++) {
    const suffix = bytesToHex(crypto.getRandomValues(new Uint8Array(3)));
    const created = { id: crypto.randomUUID(), handle: attempt === 0 ? base : `${base.slice(0, 17)}-${suffix}` };
    try {
      // One transaction: a user without its provider account could never sign in again.
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO users (id, handle, display_name, avatar_url, auth_provider, auth_subject, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
        ).bind(created.id, created.handle, displayName, who.avatarUrl, provider, `${provider}:${who.subject}`, now),
        insertAccount(created.id, "INSERT"),
      ]);
      return created;
    } catch (e) {
      if (attempt >= 4 || !/UNIQUE/i.test(e instanceof Error ? e.message : "")) throw e;
      // Either the handle is taken, or a parallel callback just created this same account.
      const winner = await findAccount(env, provider, who.subject);
      if (winner) return winner;
    }
  }
}
