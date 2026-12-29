import { useEffect, useState } from "react";
import { API, type PackRelease } from "@elodev/contracts";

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
