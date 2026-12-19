import { useEffect, useState } from "react";
import { API, type PackRelease } from "@elodev/contracts";

const CSS = `
.pk { max-width: 860px; margin: 0 auto; }
.pk h1 { margin: 0 0 var(--space-1); font-size: clamp(30px, 5vw, 44px); letter-spacing: -0.035em; line-height: 1.1; }
.pk > p { margin: 0 0 var(--space-5); color: var(--text-muted); max-width: 62ch; }
.pk ol { list-style: none; margin: 0; padding: 0 0 0 var(--space-5); border-left: 1px solid var(--hairline-strong); display: grid; gap: var(--space-4); }
.pk li { position: relative; }
.pk li::before { content: ""; position: absolute; left: calc(-1 * var(--space-5) - 5px); top: 30px; width: 9px; height: 9px; border-radius: 2px; background: var(--text-dim); z-index: 1; }
.pk li[data-active="true"]::before { background: var(--cyan); box-shadow: 0 0 0 5px var(--cyan-glow); }
.pk-top { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
.pk-top h2 { margin: 0; font: 700 22px var(--font-mono); color: var(--ice); }
.pk-top time { margin-left: auto; color: var(--text-dim); font-family: var(--font-mono); font-size: 12px; }
.pk-notes { margin: var(--space-3) 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-muted); }
.pk-sha { display: block; padding: var(--space-2) var(--space-3); font-size: 12px; color: var(--text-muted); overflow-wrap: anywhere; border-radius: var(--radius-sharp); }
.pk-foot { display: flex; justify-content: space-between; align-items: center; margin-top: var(--space-3); color: var(--text-muted); font-family: var(--font-mono); font-size: 12px; }
.pk-btn { min-height: 36px; padding: 0 var(--space-4); border-radius: var(--radius-sharp); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: 600 13px var(--font-sans); cursor: pointer; transition: border-color var(--dur-fast) var(--ease-out); }
.pk-btn:hover { border-color: var(--hairline-hover); color: var(--ice); }
`;

export default function PacksChangelog() {
  const [releases, setReleases] = useState<PackRelease[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setFailed(false);
    fetch(API.packReleases, { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        setReleases((await r.json()) as PackRelease[]);
      })
      .catch(() => {
        if (!ac.signal.aborted) setFailed(true);
      });
    return () => ac.abort();
  }, [attempt]);

  return (
    <div className="pk">
      <style>{CSS}</style>
      <h1>Problem packs</h1>
      <p>The desktop app checks for the active pack, verifies its SHA-256 and swaps it in without a restart.</p>
      {failed ? (
        <section className="bento-card">
          <p>Pack history didn’t load. Check your connection and try again.</p>
          <button type="button" className="pk-btn" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </section>
      ) : releases === null ? (
        <section className="bento-card text-muted" aria-busy="true">Loading releases…</section>
      ) : releases.length === 0 ? (
        <section className="bento-card text-muted">
          No packs have been published online yet. The desktop app uses the pack it shipped with.
        </section>
      ) : (
        <ol>
          {releases.map((r) => (
            <li key={r.version} data-active={r.isActive}>
              <article className={`bento-card${r.isActive ? " ambient-violet" : ""}`}>
                <div className="pk-top">
                  <h2>{r.version}</h2>
                  {r.isActive && <span className="pill text-cyan">Active</span>}
                  <time dateTime={r.publishedAt}>
                    {new Date(r.publishedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
                  </time>
                </div>
                <p className="pk-notes">{r.releaseNotes || "No release notes for this version."}</p>
                <code className="elevated pk-sha">sha256 {r.sha256}</code>
                <div className="pk-foot">
                  <span>{r.problemCount} problems</span>
                  <a className="text-cyan" href={API.packDownload(r.version)}>Download zip</a>
                </div>
              </article>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
