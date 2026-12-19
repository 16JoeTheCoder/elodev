import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { API, PUBLIC_ORIGIN, type PublicProfileData } from "@elodev/contracts";
import { SkillTreeCanvas } from "@elodev/ui";

const CSS = `
.pp { display: grid; grid-template-columns: 1.6fr 1fr; gap: var(--space-4); }
.pp > * { min-width: 0; }
.pp-wide { grid-column: 1 / -1; }
.pp h1 { margin: 0; font-size: clamp(26px, 4vw, 38px); line-height: 1.1; letter-spacing: -0.03em; overflow-wrap: anywhere; }
.pp h2 { margin: 0 0 var(--space-4); font-size: 18px; letter-spacing: -0.02em; }
.pp-head { display: flex; align-items: center; gap: var(--space-5); flex-wrap: wrap; }
.pp-avatar { width: 80px; height: 80px; border-radius: var(--radius-card); object-fit: cover; border: 1px solid var(--hairline-strong); background: var(--elevated);
  display: grid; place-items: center; font: 700 30px var(--font-mono); color: var(--cyan); flex: none; }
.pp-id { flex: 1 1 220px; min-width: 0; }
.pp-id p { margin: var(--space-1) 0 0; color: var(--text-muted); font-family: var(--font-mono); font-size: 13px; }
.pp-rating { text-align: right; }
.pp-rating strong { display: block; font: 700 60px/1 var(--font-mono); font-variant-numeric: tabular-nums; letter-spacing: -0.05em; color: var(--ice); }
.pp-facts { display: flex; gap: var(--space-2); flex-wrap: wrap; margin-top: var(--space-4); }
.pp-badges { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: var(--space-3); }
.pp-badge { padding: var(--space-3); }
.pp-badge[data-earned="false"] { opacity: 0.62; }
.pp-badge[data-earned="true"] { border-color: var(--tier); }
.pp-badge b { display: block; } .pp-badge span { font-size: 12px; color: var(--text-muted); }
.pp-badge progress { width: 100%; height: 4px; accent-color: var(--cobalt); display: block; margin-top: var(--space-2); }
.pp-solves { list-style: none; margin: 0; padding: 0; }
.pp-solves li { display: flex; justify-content: space-between; gap: var(--space-3); padding: 10px 0; border-top: 1px solid var(--hairline); }
.pp-solves li:first-child { border-top: 0; padding-top: 0; }
.pp-solves small { display: block; color: var(--text-dim); }
.pp-embed { display: grid; gap: var(--space-3); justify-items: start; }
.pp-embed img { max-width: 100%; height: auto; }
.pp-embed code { display: block; width: 100%; padding: var(--space-3); font-size: 12px; overflow-wrap: anywhere; color: var(--text-muted); }
.pp-btn { min-height: 36px; padding: 0 var(--space-4); border-radius: var(--radius-sharp); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: 600 13px var(--font-sans); cursor: pointer; transition: border-color var(--dur-fast) var(--ease-out); }
.pp-btn:hover { border-color: var(--hairline-hover); color: var(--ice); }
@media (max-width: 860px) { .pp { grid-template-columns: 1fr; } .pp-rating { text-align: left; } }
`;

const TIER_COLOR = { bronze: "var(--warn)", silver: "var(--text-muted)", gold: "var(--warn)", cobalt: "var(--cobalt)" } as const;

type State = { kind: "loading" } | { kind: "missing" } | { kind: "error" } | { kind: "ready"; profile: PublicProfileData };

export default function PublicProfile() {
  const { handle = "" } = useParams();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");

  useEffect(() => {
    const ac = new AbortController();
    setState({ kind: "loading" });
    setCopy("idle");
    fetch(API.profile(handle), { signal: ac.signal })
      .then(async (r) => {
        if (r.status === 404) return setState({ kind: "missing" });
        if (!r.ok) throw new Error(String(r.status));
        setState({ kind: "ready", profile: (await r.json()) as PublicProfileData });
      })
      .catch(() => {
        if (!ac.signal.aborted) setState({ kind: "error" });
      });
    return () => ac.abort();
  }, [handle, attempt]);

  if (state.kind !== "ready") {
    return (
      <div className="pp">
        <style>{CSS}</style>
        <section className="bento-card pp-wide" aria-busy={state.kind === "loading"}>
          {state.kind === "loading" && <p className="text-muted">Loading @{handle}…</p>}
          {state.kind === "missing" && (
            <>
              <h1>No player called @{handle}</h1>
              <p className="text-muted">
                The handle may be misspelled or still unclaimed. <Link className="text-cobalt" to="/docs#claim">How to claim a handle</Link>
              </p>
            </>
          )}
          {state.kind === "error" && (
            <>
              <h1>This profile didn’t load</h1>
              <p className="text-muted">Check your connection and try again.</p>
              <button type="button" className="pp-btn" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
            </>
          )}
        </section>
      </div>
    );
  }

  const p = state.profile;
  const badges = [...p.badges].sort((a, b) => Number(b.earned) - Number(a.earned) || b.progress - a.progress);
  const markdown = `[![Elodev rating](${PUBLIC_ORIGIN}${API.badge(p.handle)})](${PUBLIC_ORIGIN}/u/${p.handle})`;

  return (
    <div className="pp">
      <style>{CSS}</style>
      <header className="bento-card cobalt-beam pp-wide">
        <div className="pp-head">
          {p.avatarUrl ? (
            <img className="pp-avatar" src={p.avatarUrl} alt="" referrerPolicy="no-referrer" />
          ) : (
            <div className="pp-avatar" aria-hidden="true">{p.handle.charAt(0).toUpperCase()}</div>
          )}
          <div className="pp-id">
            <h1>{p.displayName}</h1>
            <p>@{p.handle} · joined {new Date(p.joinedAt).toLocaleDateString(undefined, { year: "numeric", month: "long" })}</p>
          </div>
          <div className="pp-rating">
            <strong>{p.rating.elo}{p.rating.provisional ? "?" : ""}</strong>
            <span className="text-cobalt">{p.rating.title}</span>
          </div>
        </div>
        <div className="pp-facts">
          <span className="pill">Peak {p.rating.peakElo}</span>
          <span className="pill">{p.totalSolves} verified {p.totalSolves === 1 ? "solve" : "solves"}</span>
          <span className="pill">{p.masteredCount} {p.masteredCount === 1 ? "skill" : "skills"} mastered</span>
          {p.rating.provisional && <span className="pill text-warn">Provisional rating</span>}
        </div>
      </header>

      <section className="bento-card pp-wide">
        <h2>Skill map</h2>
        <div data-lenis-prevent-touch data-lenis-prevent-horizontal>
          <SkillTreeCanvas readOnly nodes={p.skills} height={460} />
        </div>
      </section>

      <section className="bento-card">
        <h2>Badges</h2>
        <div className="pp-badges">
          {badges.map((b) => (
            <div
              key={b.id}
              className="elevated pp-badge"
              data-earned={b.earned}
              style={{ ["--tier" as string]: TIER_COLOR[b.tier] }}
            >
              <b>{b.label}</b>
              <span>{b.description}</span>
              {b.earned ? (
                <span style={{ display: "block", color: "var(--tier)" }}>
                  Earned{b.earnedAt ? ` ${new Date(b.earnedAt).toLocaleDateString()}` : ""}
                </span>
              ) : (
                <progress value={b.progress} max={1} aria-label={`${b.label} progress`} />
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="bento-card">
        <h2>Recent solves</h2>
        {p.recentSolves.length === 0 ? (
          <p className="text-muted">No verified solves yet. They appear here after the desktop app syncs.</p>
        ) : (
          <ul className="pp-solves">
            {p.recentSolves.map((s, i) => (
              <li key={`${s.problemId}-${s.solvedAt}-${i}`}>
                <span>
                  {s.title}
                  <small>{s.mode} · {new Date(s.solvedAt).toLocaleDateString()}</small>
                </span>
                <span className="mono">{s.elo}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="bento-card ambient-violet pp-wide">
        <h2>Embed this rating</h2>
        <div className="pp-embed">
          <img src={API.badge(p.handle)} alt={`Elodev badge for ${p.handle}`} width={360} height={120} />
          <code className="elevated">{markdown}</code>
          <button
            type="button"
            className="pp-btn"
            aria-live="polite"
            onClick={() => navigator.clipboard.writeText(markdown).then(() => setCopy("done"), () => setCopy("failed"))}
          >
            {copy === "done" ? "Copied" : copy === "failed" ? "Select and copy manually" : "Copy markdown"}
          </button>
        </div>
      </section>
    </div>
  );
}
