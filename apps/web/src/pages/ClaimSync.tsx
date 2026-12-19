import { useState } from "react";
import { Link } from "react-router";
import { API, type LoopbackClaimParams, type OAuthProvider } from "@elodev/contracts";

const CSS = `
.cl { max-width: 520px; margin: var(--space-6) auto 0; }
.cl h1 { margin: 0 0 var(--space-2); font-size: 30px; line-height: 1.15; letter-spacing: -0.03em; }
.cl p { margin: 0 0 var(--space-4); color: var(--text-muted); }
.cl-stack { display: grid; gap: var(--space-3); margin-bottom: var(--space-4); }
.cl-btn { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 46px; padding: 0 var(--space-4); border-radius: var(--radius-sharp); border: 1px solid var(--hairline-strong); background: var(--void); color: var(--text); font: 600 15px var(--font-sans); text-decoration: none; transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out); }
.cl-btn:hover { border-color: var(--hairline-hover); background: var(--elevated); color: var(--ice); }
.cl-link { border: 0; padding: 0; background: none; color: var(--cyan); font: 500 14px var(--font-sans); cursor: pointer; }
.cl p.cl-err { color: var(--fail); }
.cl p.cl-note { margin: 0; font-size: 14px; }
`;

type Query = { kind: "desktop"; params: LoopbackClaimParams } | { kind: "broken" } | { kind: "web" };

function readQuery(): Query {
  const q = new URLSearchParams(window.location.search);
  const [port, state, challenge] = [q.get("port"), q.get("state"), q.get("challenge")];
  if (port === null && state === null && challenge === null) return { kind: "web" };
  const portNumber = /^[0-9]{4,5}$/.test(port ?? "") ? Number(port) : 0;
  if (portNumber < 1024 || portNumber > 65535) return { kind: "broken" };
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(state ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(challenge ?? "")) return { kind: "broken" };
  return { kind: "desktop", params: { port: portNumber, state: state!, challenge: challenge! } };
}

const ERRORS: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  server_error: "Sign-in didn’t work. Try again.",
};

function startUrl(provider: OAuthProvider, params: LoopbackClaimParams | null): string {
  if (!params) return API.authStart(provider);
  const q = new URLSearchParams({ desktop_port: String(params.port), desktop_state: params.state, desktop_challenge: params.challenge });
  return `${API.authStart(provider)}?${q}`;
}

const GitHubMark = () => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

const GoogleMark = () => (
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z" />
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65Z" />
    <path fill="#FBBC05" d="M10.53 28.59A14.5 14.5 0 0 1 9.77 24c0-1.6.27-3.14.76-4.59l-7.98-6.19A23.9 23.9 0 0 0 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19Z" />
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z" />
  </svg>
);

/** Plain links: sign-in is a full-page trip through the Worker, which sets the state cookie and redirects. */
function ProviderLinks({ params }: { params: LoopbackClaimParams | null }) {
  return (
    <div className="cl-stack">
      <a className="cl-btn" href={startUrl("github", params)}><GitHubMark />Continue with GitHub</a>
      <a className="cl-btn" href={startUrl("google", params)}><GoogleMark />Continue with Google</a>
    </div>
  );
}

function SignOut() {
  const [label, setLabel] = useState("Sign out of this browser");
  const signOut = async () => {
    const ok = await fetch(API.authLogout, { method: "POST" }).then((r) => r.ok, () => false);
    setLabel(ok ? "Signed out" : "Couldn’t sign out. Try again");
  };
  return <button type="button" className="cl-link" aria-live="polite" onClick={() => void signOut()}>{label}</button>;
}

export default function ClaimSync() {
  const [query] = useState(readQuery);
  const [error] = useState(() => ERRORS[new URLSearchParams(window.location.search).get("error") ?? ""] ?? null);

  return (
    <div className="cl">
      <style>{CSS}</style>
      <section className={`bento-card${query.kind === "desktop" ? " cobalt-beam" : ""}`}>
        {query.kind === "desktop" && (
          <>
            <h1>Claim your rating</h1>
            <p>Sign in to link this computer and give your local progress a public profile. Only continue if you just started this from Elodev.</p>
            {error && <p className="cl-err" role="alert">{error}</p>}
            <ProviderLinks params={query.params} />
            <p className="cl-note">Keep Elodev open: this tab hands the sign-in back to it.</p>
          </>
        )}
        {query.kind === "web" && (
          <>
            <h1>Sign in</h1>
            <p>This opens your public profile. To bring over solves you already have, open the desktop app and claim your profile from there.</p>
            {error && <p className="cl-err" role="alert">{error}</p>}
            <ProviderLinks params={null} />
            <p className="cl-note"><SignOut /></p>
          </>
        )}
        {query.kind === "broken" && (
          <>
            <h1>Start again from the desktop app</h1>
            <p>This link is incomplete, so it can’t be matched to your computer. Open Elodev and choose to claim your profile again.</p>
            <Link className="text-cyan" to="/docs#claim" viewTransition>How claiming works</Link>
          </>
        )}
      </section>
    </div>
  );
}
