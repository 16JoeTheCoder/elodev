import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import {
  API,
  type ApiError,
  type AuthConfigResponse,
  type AuthExchangeRequest,
  type AuthExchangeResponse,
  type LoopbackClaimParams,
} from "@elodev/contracts";

const CSS = `
.cl { max-width: 520px; margin: var(--space-6) auto 0; }
.cl h1 { margin: 0 0 var(--space-2); font-size: 30px; line-height: 1.15; letter-spacing: -0.03em; }
.cl p { margin: 0 0 var(--space-4); color: var(--text-muted); }
.cl-stack { display: grid; gap: var(--space-3); }
.cl-btn { min-height: 46px; padding: 0 var(--space-4); border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: 600 15px var(--font-sans); cursor: pointer; }
.cl-btn:hover:not(:disabled) { border-color: var(--cobalt); } .cl-btn:disabled { opacity: 0.55; cursor: default; }
.cl-btn.primary { background: var(--cobalt); border-color: var(--cobalt); color: var(--void); }
.cl-link { border: 0; padding: 0; background: none; color: var(--cobalt); font: 500 14px var(--font-sans); cursor: pointer; justify-self: start; }
.cl label { font-weight: 600; } .cl small { color: var(--text-dim); }
.cl input { width: 100%; min-height: 46px; padding: 0 var(--space-3); border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--void); color: var(--text); font: 16px var(--font-mono); }
.cl .cl-err { color: var(--fail); margin: 0; }
`;

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const HANDLE_RE = /^[a-z0-9_-]{3,24}$/;

function readParams(): LoopbackClaimParams | null {
  const q = new URLSearchParams(window.location.search);
  const portText = q.get("port") ?? "";
  const port = Number(portText);
  const state = q.get("state") ?? "";
  const challenge = q.get("challenge") ?? "";
  if (!/^\d{4,5}$/.test(portText) || port < 1024 || port > 65535) return null;
  if (!TOKEN_RE.test(state) || !TOKEN_RE.test(challenge)) return null;
  return { port, state, challenge };
}

/** Current claim URL without any OAuth response parameters left over from a previous attempt. */
function claimUrl(p: LoopbackClaimParams): string {
  const q = new URLSearchParams({ port: String(p.port), state: p.state, challenge: p.challenge });
  return `${window.location.origin}${window.location.pathname}?${q}`;
}

function oauthError(): string | null {
  const q = new URLSearchParams(window.location.search);
  const h = new URLSearchParams(window.location.hash.slice(1));
  return q.get("error_description") ?? h.get("error_description");
}

type Phase = "loading" | "signin" | "confirm" | "handle" | "linking" | "done" | "fatal";

export default function ClaimSync() {
  const [params] = useState(readParams);
  const [phase, setPhase] = useState<Phase>("loading");
  const [error, setError] = useState<string | null>(oauthError);
  const [session, setSession] = useState<Session | null>(null);
  const [handle, setHandle] = useState("");
  const [linkedHandle, setLinkedHandle] = useState("");
  const client = useRef<SupabaseClient | null>(null);

  useEffect(() => {
    if (!params) return;
    let alive = true;
    let unsubscribe: (() => void) | undefined;
    (async () => {
      try {
        const res = await fetch(API.authConfig);
        if (!res.ok) throw new Error("config");
        const cfg = (await res.json()) as AuthConfigResponse;
        if (!alive) return;
        // Reuse one client across StrictMode remounts so the PKCE code is only redeemed once.
        client.current ??= createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
          auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true },
        });
        const sb = client.current;
        const { data } = await sb.auth.getSession();
        if (!alive) return;
        setSession(data.session);
        setPhase(data.session ? "confirm" : "signin");
        const sub = sb.auth.onAuthStateChange((_event, next) => {
          setSession(next);
          if (next) setPhase((p) => (p === "signin" || p === "loading" ? "confirm" : p));
        });
        unsubscribe = () => sub.data.subscription.unsubscribe();
      } catch {
        if (alive) {
          setError("Sign-in is unavailable right now. Reload this page in a moment.");
          setPhase("fatal");
        }
      }
    })();
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [params]);

  const signIn = async (provider: "github" | "google") => {
    if (!params || !client.current) return;
    setError(null);
    const { error: err } = await client.current.auth.signInWithOAuth({ provider, options: { redirectTo: claimUrl(params) } });
    if (err) setError(`Could not open ${provider === "github" ? "GitHub" : "Google"} sign-in. ${err.message}`);
  };

  const switchAccount = async () => {
    setError(null);
    await client.current?.auth.signOut({ scope: "local" });
    setSession(null);
    setPhase("signin");
  };

  const link = useCallback(
    async (chosen: string | null) => {
      if (!params || !client.current) return;
      const back: Phase = chosen === null ? "confirm" : "handle";
      setError(null);
      setPhase("linking");
      try {
        // getSession refreshes an expired access token.
        const { data } = await client.current.auth.getSession();
        if (!data.session) {
          setError("Your sign-in expired. Sign in again.");
          setPhase("signin");
          return;
        }
        const body: AuthExchangeRequest = { supabaseAccessToken: data.session.access_token, ...params, handle: chosen };
        const res = await fetch(API.authExchange, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          const out = (await res.json()) as AuthExchangeResponse;
          setLinkedHandle(out.handle);
          setPhase("done");
          window.location.assign(out.redirectUrl);
          return;
        }
        const err = (await res.json().catch(() => ({ error: "unknown" }))) as ApiError;
        switch (err.error) {
          case "handle_required":
            setPhase("handle");
            return;
          case "handle_taken":
            setError(`@${chosen} is taken. Try another handle.`);
            setPhase("handle");
            return;
          case "invalid_handle":
            setError("Use 3–24 characters: a–z, 0–9, _ or -.");
            setPhase("handle");
            return;
          case "invalid_supabase_token":
            setError("Your sign-in expired. Sign in again.");
            setPhase("signin");
            return;
          default:
            setError("Linking didn’t work. Try again.");
            setPhase(back);
        }
      } catch {
        setError("Could not reach the server. Check your connection and try again.");
        setPhase(back);
      }
    },
    [params],
  );

  const submitHandle = (e: FormEvent) => {
    e.preventDefault();
    if (HANDLE_RE.test(handle)) void link(handle);
    else setError("Use 3–24 characters: a–z, 0–9, _ or -.");
  };

  if (!params) {
    return (
      <div className="cl">
        <style>{CSS}</style>
        <section className="bento-card">
          <h1>Start from the desktop app</h1>
          <p>This page links your local progress to a public profile. It needs a link that only the desktop app can create.</p>
          <p>Open Elodev, choose to claim your profile, and this page will open again ready to go.</p>
          <Link className="text-cobalt" to="/docs#claim">How claiming works</Link>
        </section>
      </div>
    );
  }

  const who = session?.user.email ?? (session?.user.user_metadata?.["user_name"] as string | undefined) ?? "your account";

  return (
    <div className="cl">
      <style>{CSS}</style>
      <section className="bento-card cobalt-beam" aria-busy={phase === "loading" || phase === "linking"}>
        {phase === "loading" && (
          <>
            <h1>Claim your rating</h1>
            <p>Checking your sign-in…</p>
          </>
        )}
        {phase === "fatal" && <h1>Claim your rating</h1>}
        {phase === "signin" && (
          <>
            <h1>Claim your rating</h1>
            <p>Sign in to give your local progress a public profile.</p>
            <div className="cl-stack">
              <button type="button" className="cl-btn primary" onClick={() => void signIn("github")}>Continue with GitHub</button>
              <button type="button" className="cl-btn" onClick={() => void signIn("google")}>Continue with Google</button>
            </div>
          </>
        )}
        {(phase === "confirm" || phase === "linking") && (
          <>
            <h1>Link the desktop app</h1>
            <p>Signed in as {who}. Only continue if you just started this from Elodev on this computer.</p>
            <div className="cl-stack">
              <button type="button" className="cl-btn primary" disabled={phase === "linking"} onClick={() => void link(null)}>
                {phase === "linking" ? "Linking…" : "Link this computer"}
              </button>
              {phase === "confirm" && (
                <button type="button" className="cl-link" onClick={() => void switchAccount()}>Use a different account</button>
              )}
            </div>
          </>
        )}
        {phase === "handle" && (
          <form className="cl-stack" onSubmit={submitHandle}>
            <h1>Pick your handle</h1>
            <label htmlFor="cl-handle">Public handle</label>
            <input
              id="cl-handle"
              value={handle}
              maxLength={24}
              autoFocus
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-describedby="cl-hint"
              onChange={(e) => setHandle(e.target.value.toLowerCase())}
            />
            <small id="cl-hint">Your profile will be at /u/{handle || "your-handle"}. 3–24 characters: a–z, 0–9, _ or -.</small>
            <button type="submit" className="cl-btn primary">Claim handle and link</button>
          </form>
        )}
        {phase === "done" && (
          <>
            <h1>Linked as @{linkedHandle}</h1>
            <p>Returning to the desktop app, which will now sync your solves. If nothing happens, check that Elodev is still open.</p>
            <Link className="text-cobalt" to={`/u/${linkedHandle}`}>View your profile</Link>
          </>
        )}
        {error && <p className="cl-err" role="alert" style={{ marginTop: "var(--space-3)" }}>{error}</p>}
      </section>
    </div>
  );
}
