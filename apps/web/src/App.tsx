import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router";
import { MotionConfig } from "motion/react";
import { API, type DownloadInfo } from "@elodev/contracts";
import Landing, { detectDefaultOs } from "./pages/Landing";
import { scrollToTopImmediate, useSmoothScroll } from "./lib/smoothScroll";

const PublicProfile = lazy(() => import("./pages/PublicProfile"));
const Leaderboard = lazy(() => import("./pages/Leaderboard"));
const PacksChangelog = lazy(() => import("./pages/PacksChangelog"));
const Docs = lazy(() => import("./pages/Docs"));
const ClaimSync = lazy(() => import("./pages/ClaimSync"));
const AdminQueue = lazy(() => import("./pages/AdminQueue"));

const GITHUB_URL = "https://github.com/16JoeTheCoder/elodev";
const RELEASES_URL = "https://github.com/16JoeTheCoder/elodev/releases/latest";

const LINKS: ReadonlyArray<readonly [string, string, boolean?]> = [
  ["/", "Overview", true],
  ["/leaderboard", "Leaderboard"],
  ["/packs", "Packs"],
  ["/docs", "Docs"],
];

/** Direct installer link for this OS; undefined until the API answers, so the click stays on the site. */
function useInstallerUrl(): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const ac = new AbortController();
    fetch(API.downloads, { signal: ac.signal })
      .then((r) => (r.ok ? (r.json() as Promise<DownloadInfo>) : null))
      .then((d) => {
        const asset = detectDefaultOs() === "linux" ? d?.deb : d?.exe;
        if (asset) setUrl(asset.url);
      })
      .catch(() => {});
    return () => ac.abort();
  }, []);
  return url;
}

const TOAST_MS = 12_000;

/** Appears only after a Download press. Stays while hovered or focused. */
function DownloadToast({ state, onClose }: { state: string; onClose: () => void }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (held) return;
    const t = window.setTimeout(onClose, TOAST_MS);
    return () => window.clearTimeout(t);
  }, [held, onClose, state]);

  return (
    <div
      role="status"
      className="bento-card ed-toast"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <b>{state === "ready" ? "Your download is starting" : "The installer isn’t available yet"}</b>
      <span className="text-muted">
        {state === "ready" ? "File not downloading? " : "Check back shortly, or "}
        <a className="text-cyan" href={RELEASES_URL} target="_blank" rel="noreferrer">
          Download manually on GitHub
        </a>
      </span>
      <button type="button" className="lp-trust-toggle" onClick={onClose}>
        Dismiss
      </button>
    </div>
  );
}

function NotFound() {
  return (
    <div className="ed-404 bento-card">
      <h1 className="mono" style={{ margin: 0, fontSize: 48, letterSpacing: "-0.04em" }}>
        404
      </h1>
      <p className="text-muted">That square is empty.</p>
      <Link to="/" viewTransition className="text-cyan">
        Back to the board
      </Link>
    </div>
  );
}

export default function App() {
  useSmoothScroll();
  const { pathname, hash } = useLocation();
  const isLanding = pathname === "/";
  const installerUrl = useInstallerUrl();
  const [download, setDownload] = useState<string | null>(null);
  const closeToast = useCallback(() => setDownload(null), []);

  useEffect(() => {
    if (!hash) {
      scrollToTopImmediate();
    }
  }, [pathname, hash]);

  return (
    <MotionConfig reducedMotion="user">
      <div style={{ display: "contents" }} onClickCapture={(e) => {
        // Only a plain left click (or Enter) starts a download in this tab.
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const hit = (e.target as Element).closest("[data-dl]");
        if (hit) setDownload(hit.getAttribute("data-dl"));
      }}>
      <div className="ed-shell">
        <div className="ed-scroll-progress" aria-hidden="true" />
        <div className="ed-microgrid" aria-hidden="true" />

        <nav className="ed-nav" aria-label="Primary">
          <div className="ed-nav-inner">
            <Link to="/" viewTransition className="ed-brand">
              <span className="ed-brand-mark" aria-hidden="true">
                E
              </span>
              Elodev
            </Link>

            <div className="ed-links">
              {LINKS.map(([to, label, end]) => (
                <NavLink key={to} to={to} end={end} viewTransition>
                  {label}
                </NavLink>
              ))}
            </div>

            <div className="ed-nav-actions">
              <a className="ed-nav-gh" href={GITHUB_URL} target="_blank" rel="noreferrer">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
                </svg>
                <span>GitHub</span>
              </a>
              <a className="ed-nav-cta" href={installerUrl ?? RELEASES_URL} data-dl={installerUrl ? "ready" : "missing"} tabIndex={0}>
                Download
              </a>
            </div>
          </div>
        </nav>

        <main className={isLanding ? "ed-main ed-main--landing" : "ed-main"}>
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
          <span className="mono">© {new Date().getFullYear()} Elodev</span>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            16JoeTheCoder/elodev
          </a>
          <a href={RELEASES_URL}>Releases</a>
          <Link to="/packs" viewTransition>
            Packs
          </Link>
          <Link to="/docs" viewTransition>
            Docs
          </Link>
        </footer>
      </div>
      {download && <DownloadToast state={download} onClose={closeToast} />}
      </div>
    </MotionConfig>
  );
}
