import { Suspense, lazy } from "react";
import { NavLink, Route, Routes, Link } from "react-router";
import Landing from "./pages/Landing";

const PublicProfile = lazy(() => import("./pages/PublicProfile"));
const Leaderboard = lazy(() => import("./pages/Leaderboard"));
const PacksChangelog = lazy(() => import("./pages/PacksChangelog"));
const Docs = lazy(() => import("./pages/Docs"));
const ClaimSync = lazy(() => import("./pages/ClaimSync"));
const AdminQueue = lazy(() => import("./pages/AdminQueue"));

const SHELL_CSS = `
.ed-shell { min-height: 100vh; display: flex; flex-direction: column; }
.ed-nav { position: sticky; top: 0; z-index: 50; display: flex; align-items: center; gap: var(--space-5);
  padding: var(--space-3) var(--space-5); background: rgba(5,5,7,0.78); backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--hairline); }
.ed-brand { display: flex; align-items: center; gap: var(--space-2); color: var(--text); text-decoration: none;
  font-weight: 800; letter-spacing: -0.02em; font-size: 16px; }
.ed-brand-mark { width: 22px; height: 22px; border-radius: 6px; background: linear-gradient(135deg, var(--cobalt), var(--violet));
  box-shadow: 0 0 18px var(--cobalt-glow); }
.ed-links { display: flex; gap: var(--space-1); margin-left: auto; flex-wrap: wrap; }
.ed-links a { color: var(--text-muted); text-decoration: none; padding: 6px 12px; border-radius: var(--radius-pill);
  font-weight: 500; transition: color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out); }
.ed-links a:hover { color: var(--text); background: var(--elevated); }
.ed-links a.active { color: var(--text); background: var(--elevated); box-shadow: inset 0 0 0 1px var(--hairline); }
.ed-main { flex: 1; width: 100%; max-width: 1280px; margin: 0 auto; padding: var(--space-6) var(--space-5) var(--space-7); }
.ed-foot { border-top: 1px solid var(--hairline); padding: var(--space-5); color: var(--text-dim); font-size: 12px;
  display: flex; gap: var(--space-4); justify-content: center; flex-wrap: wrap; }
.ed-foot a { color: var(--text-muted); text-decoration: none; }
.ed-404 { text-align: center; padding: var(--space-7) 0; }
@media (max-width: 640px) { .ed-nav { flex-wrap: wrap; } .ed-links { margin-left: 0; } }
`;

const LINKS: [string, string][] = [
  ["/leaderboard", "Leaderboard"],
  ["/packs", "Packs"],
  ["/docs", "Docs"],
];

function NotFound() {
  return (
    <div className="ed-404 bento-card">
      <h1 style={{ margin: 0, fontSize: 48, letterSpacing: "-0.03em" }}>404</h1>
      <p className="text-muted">That square is empty.</p>
      <Link to="/" className="text-cobalt">
        Back to the board
      </Link>
    </div>
  );
}

export default function App() {
  return (
    <div className="ed-shell">
      <style>{SHELL_CSS}</style>
      <nav className="ed-nav" aria-label="Primary">
        <Link to="/" className="ed-brand">
          <span className="ed-brand-mark" aria-hidden="true" />
          Elodev
        </Link>
        <div className="ed-links">
          {LINKS.map(([to, label]) => (
            <NavLink key={to} to={to}>
              {label}
            </NavLink>
          ))}
        </div>
      </nav>
      <main className="ed-main">
        <Suspense fallback={<p className="text-muted" role="status">Loading…</p>}>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/u/:handle" element={<PublicProfile />} />
          <Route path="/leaderboard" element={<Leaderboard />} />
          <Route path="/packs" element={<PacksChangelog />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="/claim" element={<ClaimSync />} />
          <Route path="/admin" element={<AdminQueue />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
        </Suspense>
      </main>
      <footer className="ed-foot">
        <span>© {new Date().getFullYear()} Elodev</span>
        <a href="https://github.com/16JoeTheCoder/elodev">GitHub</a>
        <Link to="/docs">Docs</Link>
      </footer>
    </div>
  );
}
