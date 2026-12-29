import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { API, PUBLIC_ORIGIN, type PublicProfileData } from "@elodev/contracts";
import { SkillTreeCanvas } from "@elodev/ui";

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
