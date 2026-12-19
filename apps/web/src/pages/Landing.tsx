import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  API,
  ELO_TITLE_THRESHOLDS,
  PUBLIC_ORIGIN,
  SKILL_TREE,
  deriveSkillNodes,
  type DownloadInfo,
  type RemotePackIndex,
  type SiteStats,
  type SkillNodeData,
} from "@elodev/contracts";
import { SkillTreeCanvas } from "@elodev/ui";

const RELEASES_URL = "https://github.com/16JoeTheCoder/elodev/releases/latest";
const DEB_COMMAND = "sudo apt install ./Elodev_*_amd64.deb";

const CSS = `
.lp-grid { display: grid; grid-template-columns: 1.15fr 1fr 0.85fr; gap: var(--space-4); }
.lp-grid > * { min-width: 0; }
.lp-hero { grid-column: 1 / -1; text-align: center; padding: var(--space-7) var(--space-5); }
.lp-hero h1 { margin: var(--space-4) auto var(--space-3); max-width: 16ch; font-size: clamp(38px, 6.4vw, 76px);
  line-height: 1; letter-spacing: -0.045em; font-weight: 800; text-wrap: balance; }
.lp-hero > p { margin: 0 auto var(--space-5); max-width: 54ch; font-size: 17px; color: var(--text-muted); }
.lp-cta { display: flex; justify-content: center; gap: var(--space-3); flex-wrap: wrap; }
.lp-btn { display: inline-flex; align-items: center; gap: var(--space-2); min-height: 44px; padding: 0 var(--space-5);
  border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text);
  font: 600 15px var(--font-sans); text-decoration: none; cursor: pointer; transition: border-color var(--dur-fast) var(--ease-out), transform var(--dur-fast) var(--ease-out); }
.lp-btn:hover { border-color: var(--cobalt); transform: translateY(-1px); }
.lp-btn.primary { background: var(--cobalt); border-color: var(--cobalt); color: var(--void); box-shadow: 0 12px 48px -8px var(--cobalt-glow); }
.lp-btn.small { min-height: 34px; padding: 0 var(--space-3); font-size: 13px; }
.lp-strip { display: grid; gap: var(--space-2); margin: var(--space-5) auto 0; max-width: 760px; padding: var(--space-3) var(--space-4); text-align: left; font-size: 12px; }
.lp-strip > div { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
.lp-strip code { color: var(--text-muted); overflow-wrap: anywhere; flex: 1 1 240px; }
.lp-strip b { flex: 0 0 92px; font-weight: 600; }
.lp-w2 { grid-column: span 2; }
.lp-tile { display: flex; flex-direction: column; gap: var(--space-3); }
.lp-tile h2 { margin: 0; font-size: 20px; line-height: 1.2; letter-spacing: -0.02em; }
.lp-tile p { margin: 0; color: var(--text-muted); }
.lp-code { margin: 0; padding: var(--space-4); overflow-x: auto; font-size: 13px; line-height: 1.7; }
.lp-kw { color: var(--violet); filter: brightness(1.6); } .lp-fn { color: var(--cobalt); } .lp-str { color: var(--pass); } .lp-cm { color: var(--text-dim); }
.lp-big { font: 700 56px/1 var(--font-mono); letter-spacing: -0.05em; color: var(--pass); }
.lp-tests { list-style: none; margin: auto 0 0; padding: 0; display: grid; gap: var(--space-2); font: 12px var(--font-mono); color: var(--text-muted); }
.lp-tests li { display: flex; justify-content: space-between; gap: var(--space-2); border-top: 1px solid var(--hairline); padding-top: var(--space-2); }
.lp-bar { flex: 1; align-content: space-evenly; font-size: 16px; display: grid; gap: var(--space-3); padding: var(--space-4); border-color: var(--cobalt); box-shadow: 0 0 40px var(--cobalt-glow); }
.lp-step { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.lp-step kbd { padding: 6px 10px; border: 1px solid var(--hairline-strong); border-bottom-width: 2px; border-radius: 6px; background: var(--void); font-size: 13px; white-space: nowrap; }
.lp-ladder { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.lp-ladder li { position: relative; display: flex; justify-content: space-between; padding: 5px 10px; border-radius: 6px; overflow: hidden; isolation: isolate; }
.lp-ladder li::before { content: ""; position: absolute; inset: 0 auto 0 0; width: var(--w); background: var(--cobalt-glow); z-index: -1; border-radius: 6px; }
.lp-row { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.lp-input { min-height: 36px; flex: 1 1 160px; min-width: 0; padding: 0 var(--space-3); border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--void); color: var(--text); font: 14px var(--font-mono); }
.lp-badge { min-height: 120px; display: flex; align-items: center; }
.lp-badge img { max-width: 100%; height: auto; display: block; }
.lp-snippet { padding: var(--space-3); font-size: 12px; overflow-wrap: anywhere; color: var(--text-muted); }
.lp-stats { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-3); margin: 0; }
.lp-stats dt { color: var(--text-dim); font-size: 12px; } .lp-stats dd { margin: 0; font: 700 22px var(--font-mono); }
@media (max-width: 1000px) { .lp-grid { grid-template-columns: 1fr 1fr; } }
@media (max-width: 680px) { .lp-grid { grid-template-columns: 1fr; } .lp-w2 { grid-column: auto; } .lp-hero { padding: var(--space-6) var(--space-4); } }
`;

type Loadable<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error" };

function useApi<T>(path: string): Loadable<T> {
  const [state, setState] = useState<Loadable<T>>({ status: "loading" });
  useEffect(() => {
    const ac = new AbortController();
    fetch(path, { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        setState({ status: "ready", data: (await r.json()) as T });
      })
      .catch(() => {
        if (!ac.signal.aborted) setState({ status: "error" });
      });
    return () => ac.abort();
  }, [path]);
  return state;
}

type Os = "windows" | "linux" | "other";

function detectOs(): Os {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform || nav.platform || "").toLowerCase();
  if (/android/i.test(nav.userAgent)) return "other";
  if (platform.startsWith("win")) return "windows";
  if (platform.includes("linux")) return "linux";
  return "other";
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1800);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      className="lp-btn small"
      aria-live="polite"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => setState("done"),
          () => setState("failed"),
        );
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Select and copy manually" : label}
    </button>
  );
}

function Hero() {
  const downloads = useApi<DownloadInfo>(API.downloads);
  const [os] = useState<Os>(detectOs);
  const info = downloads.status === "ready" ? downloads.data : null;
  const releaseUrl = info?.releaseUrl ?? RELEASES_URL;
  const exe = { label: "Download for Windows (.exe)", url: info?.exe?.url ?? releaseUrl };
  const deb = { label: "Download for Linux (.deb)", url: info?.deb?.url ?? releaseUrl };
  const [primary, secondary] = os === "linux" ? [deb, exe] : [exe, deb];
  const asset = os === "linux" ? info?.deb : info?.exe;

  let checksum: ReactNode;
  if (downloads.status === "loading") checksum = <code>Looking up the latest release…</code>;
  else if (asset?.sha256)
    checksum = (
      <>
        <code>{asset.sha256}</code>
        <CopyButton text={asset.sha256} />
      </>
    );
  else
    checksum = (
      <code>
        Checksums are listed with each build on the <a className="text-cobalt" href={releaseUrl}>release page</a>.
      </code>
    );

  return (
    <header className="bento-card cobalt-beam lp-hero">
      <span className="pill">{info?.version ? `v${info.version}` : "Windows and Linux"} · works offline</span>
      <h1>Python practice with a real rating.</h1>
      <p>Solve short problems in a fast desktop editor. Every pass moves a chess-style Elo that never drops.</p>
      <div className="lp-cta">
        <a className="lp-btn primary" href={primary.url}>{primary.label}</a>
        <a className="lp-btn" href={secondary.url}>{secondary.label}</a>
      </div>
      <div className="elevated lp-strip">
        <div><b>SHA-256</b>{checksum}</div>
        <div>
          <b>Provenance</b>
          <code>Built and published from <a className="text-cobalt" href={releaseUrl}>GitHub Releases</a></code>
        </div>
        <div><b>Linux install</b><code>{DEB_COMMAND}</code><CopyButton text={DEB_COMMAND} /></div>
      </div>
    </header>
  );
}

function CodeTile() {
  return (
    <section className="bento-card ambient-violet lp-tile lp-w2">
      <h2>Build, debug or extend</h2>
      <p>Write something new, find the bug, or add a feature to working code.</p>
      <pre className="elevated lp-code"><code>
        <span className="lp-kw">def</span> <span className="lp-fn">longest_streak</span>(days):{"\n"}
        {"    "}<span className="lp-str">"""Length of the longest run of consecutive ints."""</span>{"\n"}
        {"    "}seen = <span className="lp-fn">set</span>(days){"\n"}
        {"    "}best = 0{"\n"}
        {"    "}<span className="lp-kw">for</span> d <span className="lp-kw">in</span> seen:{"\n"}
        {"        "}<span className="lp-kw">if</span> d - 1 <span className="lp-kw">in</span> seen:{"\n"}
        {"            "}<span className="lp-kw">continue</span>  <span className="lp-cm"># not the start of a run</span>{"\n"}
        {"        "}end = d{"\n"}
        {"        "}<span className="lp-kw">while</span> end + 1 <span className="lp-kw">in</span> seen:{"\n"}
        {"            "}end += 1{"\n"}
        {"        "}best = <span className="lp-fn">max</span>(best, end - d + 1){"\n"}
        {"    "}<span className="lp-kw">return</span> best
      </code></pre>
    </section>
  );
}

function TelemetryTile() {
  return (
    <section className="bento-card lp-tile">
      <h2>Tests run locally</h2>
      <div className="lp-big">&lt;80ms</div>
      <p>Target time for a typical run. Python ships with the app, so nothing waits on a server.</p>
      <ul className="lp-tests">
        <li><span>Per-test result</span><span className="text-pass">expected vs actual</span></li>
        <li><span>Common mistakes</span><span className="text-pass">line hints</span></li>
        <li><span>Infinite loops</span><span className="text-warn">stopped at 2.5s</span></li>
      </ul>
    </section>
  );
}

function CommandTile() {
  return (
    <section className="bento-card lp-tile">
      <h2>Hands stay on the keyboard</h2>
      <div className="elevated lp-bar">
        <div className="lp-step"><span>Run tests</span><kbd>Ctrl + Enter</kbd></div>
        <div className="lp-step"><span>Passed, felt easy</span><kbd>Alt + 1</kbd></div>
        <div className="lp-step"><span>Passed, felt hard</span><kbd>Alt + 2</kbd></div>
      </div>
      <p>Grading a pass updates your rating and loads the next problem.</p>
    </section>
  );
}

function SkillTile() {
  const remote = useApi<SkillNodeData[]>(API.skillTree);
  const offline = useMemo(() => deriveSkillNodes(SKILL_TREE.nodes, {}, []), []);
  const nodes = remote.status === "ready" && Array.isArray(remote.data) && remote.data.length > 0 ? remote.data : offline;
  return (
    <section className="bento-card lp-tile lp-w2">
      <h2>{nodes.length} skills, one map</h2>
      <p>Solve problems to master a skill, or skip ahead by passing a harder one. Drag to explore.</p>
      <SkillTreeCanvas readOnly nodes={nodes} height={380} />
    </section>
  );
}

function LadderTile() {
  const top = ELO_TITLE_THRESHOLDS[ELO_TITLE_THRESHOLDS.length - 1]![1];
  return (
    <section className="bento-card lp-tile">
      <h2>Eight titles to climb</h2>
      <ol className="lp-ladder" reversed>
        {[...ELO_TITLE_THRESHOLDS].reverse().map(([title, min]) => (
          <li key={title} style={{ ["--w" as string]: `${(min / top) * 100}%` }}>
            <span>{title}</span>
            <span className="mono">{min}+</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function BadgeTile() {
  const [input, setInput] = useState("");
  const [handle, setHandle] = useState("");
  const [failed, setFailed] = useState(false);
  const clean = input.trim().toLowerCase().replace(/^@/, "");
  const valid = /^[a-z0-9_-]{3,24}$/.test(clean);
  useEffect(() => {
    setFailed(false);
    const t = setTimeout(() => setHandle(valid ? clean : ""), 350);
    return () => clearTimeout(t);
  }, [clean, valid]);
  const shown = handle || "your-handle";
  const markdown = `[![Elodev rating](${PUBLIC_ORIGIN}${API.badge(shown)})](${PUBLIC_ORIGIN}/u/${shown})`;
  return (
    <section className="bento-card lp-tile lp-w2">
      <h2>Put your rating on GitHub</h2>
      <p>The badge updates itself after every sync.</p>
      <div className="lp-row">
        <input
          className="lp-input"
          aria-label="Elodev handle"
          placeholder="your-handle"
          value={input}
          maxLength={25}
          spellCheck={false}
          autoCapitalize="none"
          onChange={(e) => setInput(e.target.value)}
        />
        <CopyButton text={markdown} label="Copy markdown" />
      </div>
      {input && !valid && <p className="text-warn">Handles are 3–24 characters: a–z, 0–9, _ or -.</p>}
      <div className="lp-badge">
        {handle && !failed ? (
          <img src={API.badge(handle)} alt={`Elodev badge for ${handle}`} onError={() => setFailed(true)} />
        ) : (
          <p>
            {failed
              ? `No badge for @${handle} yet. Link the desktop app to claim that handle.`
              : "Enter a handle to preview its badge."}
          </p>
        )}
      </div>
      <code className="elevated lp-snippet">{markdown}</code>
    </section>
  );
}

function PackTile() {
  const pack = useApi<RemotePackIndex>(API.packManifest);
  const stats = useApi<SiteStats>(API.stats);
  const loading = pack.status === "loading" || stats.status === "loading";
  const p = pack.status === "ready" ? pack.data : null;
  const s = stats.status === "ready" ? stats.data : null;
  const num = (n: number | undefined) => (n === undefined ? (loading ? "…" : "n/a") : n.toLocaleString());
  return (
    <section className="bento-card lp-tile">
      <h2>New problems arrive on their own</h2>
      <dl className="lp-stats" aria-busy={loading}>
        <div><dt>Active pack</dt><dd>{p?.activeVersion ?? s?.activePackVersion ?? (loading ? "…" : "n/a")}</dd></div>
        <div><dt>Problems</dt><dd>{num(p?.problemCount ?? s?.problemCount)}</dd></div>
        <div><dt>Rated players</dt><dd>{num(s?.users)}</dd></div>
        <div><dt>Verified solves</dt><dd>{num(s?.verifiedSolves)}</dd></div>
      </dl>
      {!loading && !p && !s ? (
        <p>Live numbers are unavailable right now. The app still works with its bundled pack.</p>
      ) : (
        <p>{p ? `Updated ${new Date(p.publishedAt).toLocaleDateString()}. ` : ""}Each download is checked against its SHA-256 before use.</p>
      )}
      <Link className="text-cobalt" to="/packs">See pack history</Link>
    </section>
  );
}

export default function Landing() {
  return (
    <div className="lp-grid">
      <style>{CSS}</style>
      <Hero />
      <CodeTile />
      <TelemetryTile />
      <CommandTile />
      <SkillTile />
      <BadgeTile />
      <LadderTile />
      <PackTile />
      <LeaderTile />
    </div>
  );
}

function LeaderTile() {
  return (
    <section className="bento-card lp-tile lp-w2">
      <h2>Play anonymously, claim it later</h2>
      <p>
        No account is needed to start. When you want a public profile, link the desktop app: the server re-runs each of your
        passing solutions before it counts toward the leaderboard.
      </p>
      <div className="lp-row">
        <Link className="lp-btn small" to="/leaderboard">View leaderboard</Link>
        <Link className="lp-btn small" to="/docs">How ratings work</Link>
      </div>
    </section>
  );
}
