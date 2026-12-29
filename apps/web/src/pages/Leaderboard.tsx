import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { API, type LeaderboardResponse } from "@elodev/contracts";

const PAGE_SIZE = 25;

export default function Leaderboard() {
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setStatus("loading");
    fetch(`${API.leaderboard}?limit=${PAGE_SIZE}&offset=${offset}`, { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        setData((await r.json()) as LeaderboardResponse);
        setStatus("ready");
      })
      .catch(() => {
        if (!ac.signal.aborted) setStatus("error");
      });
    return () => ac.abort();
  }, [offset, attempt]);

  const go = (n: number) => setParams(n <= 1 ? {} : { page: String(n) });
  const entries = data?.entries ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="lb">
      <h1>Leaderboard</h1>
      <p>Ranked by Elo, then by solves. Every solve here was re-run and verified on the server.</p>
      <section className="bento-card lb-card" aria-busy={status === "loading"}>
        {status === "error" ? (
          <div className="lb-msg">
            <p>The leaderboard didn’t load. Check your connection and try again.</p>
            <button type="button" className="lb-btn" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </div>
        ) : status === "loading" && !data ? (
          <div className="lb-msg">Loading players…</div>
        ) : entries.length === 0 ? (
          <div className="lb-msg">
            {page > 1 ? "There are no players on this page." : "No one has claimed a rating yet."}{" "}
            {page > 1 ? (
              <button type="button" className="lb-btn" onClick={() => go(1)}>Go to the first page</button>
            ) : (
              <Link className="text-cobalt" to="/docs#claim">Be the first</Link>
            )}
          </div>
        ) : (
          <>
            <div className="lb-scroll" data-lenis-prevent-horizontal>
              <table>
                <thead>
                  <tr>
                    <th className="num" scope="col">Rank</th>
                    <th scope="col">Player</th>
                    <th className="num" scope="col">Elo</th>
                    <th scope="col">Title</th>
                    <th className="num" scope="col">Mastered</th>
                    <th className="num" scope="col">Solves</th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((e) => (
                    <tr key={e.handle} className={e.rank <= 3 ? "lb-top" : undefined}>
                      <td className="num">{e.rank}</td>
                      <td>
                        <Link className="lb-player" to={`/u/${encodeURIComponent(e.handle)}`} viewTransition>
                          {e.avatarUrl ? (
                            <img className="lb-av" src={e.avatarUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
                          ) : (
                            <span className="lb-av" aria-hidden="true">{e.handle.charAt(0).toUpperCase()}</span>
                          )}
                          <span><b>{e.displayName}</b><small>@{e.handle}</small></span>
                        </Link>
                      </td>
                      <td className="num lb-elo">{e.elo}</td>
                      <td>{e.title}</td>
                      <td className="num">{e.masteredCount}</td>
                      <td className="num">{e.totalSolves}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="lb-foot">
              <span>Page {page} of {pages} · {total.toLocaleString()} players</span>
              <div>
                <button type="button" className="lb-btn" disabled={page <= 1 || status === "loading"} onClick={() => go(page - 1)}>Previous</button>
                <button type="button" className="lb-btn" disabled={page >= pages || status === "loading"} onClick={() => go(page + 1)}>Next</button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
