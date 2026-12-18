import { useCallback, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  IPC_EVENTS,
  PUBLIC_ORIGIN,
  type ClaimProgressEvent,
  type ClaimResult,
  type LocalProfile,
  type ProblemMode,
  type UserRatingState,
} from "@elodev/contracts";
import { invoke } from "../../ipc";
import BadgesGrid from "./BadgesGrid";

const STYLE_ID = "elodev-profile-drawer-styles";
const STYLES = `
.pd {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(400px, 92vw);
  z-index: 40;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--hairline);
  box-shadow: -24px 0 80px -24px rgba(0, 0, 0, 0.9), -1px 0 0 0 color-mix(in srgb, var(--violet) 20%, transparent);
  transform: translateX(100%);
  visibility: hidden;
  transition: transform var(--dur-med) var(--ease-out), visibility 0s linear var(--dur-med);
  color: var(--text);
}
.pd--open { transform: none; visibility: visible; transition: transform var(--dur-med) var(--ease-out), visibility 0s; }
.pd__head { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--hairline); }
.pd__head h2 { margin: 0; font-size: 14px; font-weight: 600; color: var(--text-muted); flex: 1; }
.pd__close { appearance: none; width: 28px; height: 28px; display: grid; place-items: center; border-radius: var(--radius-control); border: 1px solid var(--hairline); background: var(--elevated); color: var(--text-muted); cursor: pointer; font-size: 14px; }
.pd__close:hover { color: var(--text); border-color: var(--hairline-strong); }
.pd__body { flex: 1; min-height: 0; overflow-y: auto; padding: var(--space-4); display: flex; flex-direction: column; gap: var(--space-4); }
.pd__body > * { flex-shrink: 0; }
.pd__elo { text-align: center; padding: var(--space-5) var(--space-4); }
.pd__elo-value { font-family: var(--font-mono); font-size: 44px; font-weight: 700; letter-spacing: -0.02em; line-height: 1; text-shadow: 0 0 24px var(--cobalt-glow); }
.pd__elo-title { margin-top: var(--space-2); font-size: 13px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--cobalt); }
.pd__elo-meta { margin-top: var(--space-3); display: flex; justify-content: center; flex-wrap: wrap; gap: var(--space-2); }
.pd__section-title { margin: 0 0 var(--space-3); font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--text-dim); }
.pd__stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--space-2); margin: 0; }
.pd__stat { padding: var(--space-3); display: flex; flex-direction: column; gap: 2px; }
.pd__stat dt { font-size: 11px; color: var(--text-dim); order: 2; }
.pd__stat dd { margin: 0; font-family: var(--font-mono); font-size: 20px; font-weight: 700; order: 1; }
.pd__stat--mastered dd { color: var(--cobalt); }
.pd__stat--practiced dd { color: color-mix(in srgb, var(--violet) 65%, var(--text)); }
.pd__stat--streak dd { color: var(--warn); }
.pd__modes { display: flex; flex-direction: column; gap: var(--space-2); margin-top: var(--space-3); }
.pd__mode { display: grid; grid-template-columns: 56px 1fr 36px; align-items: center; gap: var(--space-2); font-size: 12px; color: var(--text-muted); }
.pd__mode-bar { height: 6px; border-radius: var(--radius-pill); background: var(--hairline); overflow: hidden; }
.pd__mode-bar > span { display: block; height: 100%; border-radius: inherit; }
.pd__mode-count { font-family: var(--font-mono); text-align: right; color: var(--text); }
.pd__claim { display: flex; flex-direction: column; gap: var(--space-2); }
.pd__handle { color: var(--cobalt); font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; gap: var(--space-2); }
.pd__handle:hover { text-decoration: underline; text-underline-offset: 3px; }
.pd__stage { font-size: 12px; color: var(--text-muted); display: flex; align-items: center; gap: var(--space-2); }
.pd__stage--error { color: color-mix(in srgb, var(--fail) 70%, var(--text)); }
.pd__stage--done { color: var(--pass); }
.pd__spinner { width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--hairline-strong); border-top-color: var(--cobalt); animation: pd-spin 0.7s linear infinite; flex: none; }
@keyframes pd-spin { to { transform: rotate(360deg); } }
.pd__error { padding: var(--space-3); border-radius: var(--radius-control); border: 1px solid color-mix(in srgb, var(--fail) 45%, transparent); background: color-mix(in srgb, var(--fail) 10%, transparent); color: color-mix(in srgb, var(--fail) 70%, var(--text)); font-size: 12.5px; display: flex; align-items: center; gap: var(--space-2); }
.pd__retry { appearance: none; margin-left: auto; padding: 2px 10px; border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }
.pd__skeleton { height: 120px; border-radius: var(--radius-card); background: linear-gradient(90deg, var(--card), var(--elevated), var(--card)); background-size: 200% 100%; animation: pd-shimmer 1.4s linear infinite; }
@keyframes pd-shimmer { to { background-position: -200% 0; } }
.pd__foot { padding: var(--space-2) var(--space-4); border-top: 1px solid var(--hairline); font-size: 11px; color: var(--text-dim); font-family: var(--font-mono); }

.eh { display: inline-flex; align-items: center; gap: var(--space-2); }
.eh__chip { appearance: none; display: inline-flex; align-items: baseline; gap: var(--space-2); padding: 4px 12px; border-radius: var(--radius-pill); border: 1px solid color-mix(in srgb, var(--cobalt) 40%, var(--hairline)); background: color-mix(in srgb, var(--cobalt) 10%, var(--elevated)); color: var(--text); font: inherit; cursor: pointer; transition: box-shadow var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out); }
.eh__chip:hover { box-shadow: 0 0 16px var(--cobalt-glow); border-color: var(--cobalt); }
.eh__elo { font-family: var(--font-mono); font-weight: 700; font-size: 14px; }
.eh__title { font-size: 11px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--cobalt); }
.pd-claim-pill { appearance: none; display: inline-flex; align-items: center; gap: var(--space-2); padding: 3px 10px; border-radius: var(--radius-pill); border: 1px solid var(--hairline); background: var(--elevated); color: var(--text-muted); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; transition: color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out); }
.pd-claim-pill:hover:not(:disabled) { color: var(--text); border-color: color-mix(in srgb, var(--violet) 55%, var(--hairline)); }
.pd-claim-pill:disabled { cursor: progress; opacity: 0.7; }
.pd-claim-pill__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--warn); box-shadow: 0 0 6px var(--warn); }
@media (prefers-reduced-motion: reduce) { .pd, .pd--open { transition: none; } .pd__spinner, .pd__skeleton { animation: none; } }
`;

function ensureStyles(): void {
  if (typeof document === "undefined") return;
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    document.head.appendChild(el);
  }
  if (el.textContent !== STYLES) el.textContent = STYLES;
}
ensureStyles();

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "Unexpected error";
}

function openExternal(e: ReactMouseEvent<HTMLAnchorElement>, url: string): void {
  e.preventDefault();
  openUrl(url).catch(() => undefined);
}

const STAGE_TEXT: Record<ClaimProgressEvent["stage"], string> = {
  waiting_browser: "Finish signing in in your browser…",
  exchanging: "Exchanging secure credentials…",
  syncing: "Verifying and syncing your solves…",
  done: "Claim complete",
  error: "Claim failed",
};

const MODE_ORDER: ProblemMode[] = ["build", "debug", "extend"];
const MODE_COLOR: Record<ProblemMode, string> = {
  build: "var(--cobalt)",
  debug: "var(--warn)",
  extend: "var(--violet)",
};

function solvesLabel(n: number): string {
  return `${n} solve${n === 1 ? "" : "s"}`;
}

/** Compact top-bar Elo chip plus the offline-claim pill. */
export function EloHeader(props: {
  rating: UserRatingState | null;
  unsyncedSolves: number;
  onOpenProfile: () => void;
  onClaim: () => void;
}) {
  const { rating, unsyncedSolves, onOpenProfile, onClaim } = props;
  return (
    <div className="eh">
      <button
        type="button"
        className="eh__chip"
        onClick={onOpenProfile}
        aria-label={rating ? `Elo ${rating.displayElo}, ${rating.title}. Open profile` : "Unrated. Open profile"}
        title={rating ? `Peak ${rating.peakElo} · ${solvesLabel(rating.totalSolves)}` : "Open profile"}
      >
        <span className="eh__elo">{rating ? rating.displayElo : "—"}</span>
        <span className="eh__title">{rating ? rating.title : "Unrated"}</span>
      </button>
      {unsyncedSolves > 0 && (
        <button type="button" className="pd-claim-pill" onClick={onClaim} title="Sign in on the web to verify and publish these solves">
          <span className="pd-claim-pill__dot" aria-hidden="true" />
          Offline • {solvesLabel(unsyncedSolves)} ready to claim
        </button>
      )}
    </div>
  );
}

type ClaimState =
  | { phase: "idle" }
  | { phase: "running"; stage: ClaimProgressEvent["stage"]; message: string | null }
  | { phase: "done"; result: ClaimResult }
  | { phase: "error"; message: string };

export default function ProfileDrawer(props: { open: boolean; onClose: () => void; refreshKey: number }) {
  const { open, onClose, refreshKey } = props;
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [claim, setClaim] = useState<ClaimState>({ phase: "idle" });
  const claimingRef = useRef(false);
  const unlistenRef = useRef<UnlistenFn | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    invoke("cmd_get_profile", {})
      .then((p) => {
        if (!cancelled) setProfile(p);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(`Couldn't load your profile: ${errorMessage(err)}`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, refreshKey, reloadTick]);

  // Esc closes (unless something inside already consumed it); focus moves in on open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    const t = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 50);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(t);
    };
  }, [open]);

  useEffect(
    () => () => {
      unlistenRef.current?.();
      unlistenRef.current = null;
    },
    [],
  );

  const startClaim = useCallback(async () => {
    if (claimingRef.current) return;
    claimingRef.current = true;
    setClaim({ phase: "running", stage: "waiting_browser", message: null });
    try {
      unlistenRef.current?.();
      unlistenRef.current = await listen<ClaimProgressEvent>(IPC_EVENTS.claimProgress, (event) => {
        const { stage, message } = event.payload;
        setClaim((prev) => (prev.phase === "running" ? { phase: "running", stage, message } : prev));
      });
    } catch {
      // Progress events are best-effort; the claim itself still reports its result.
    }
    try {
      const result = await invoke("cmd_start_loopback_claim", {});
      setClaim({ phase: "done", result });
      setReloadTick((n) => n + 1);
    } catch (err) {
      setClaim({ phase: "error", message: errorMessage(err) });
    } finally {
      unlistenRef.current?.();
      unlistenRef.current = null;
      claimingRef.current = false;
    }
  }, []);

  const rating = profile?.rating ?? null;
  const modeTotal = profile ? MODE_ORDER.reduce((s, m) => s + (profile.solvesByMode[m] ?? 0), 0) : 0;
  const handle = claim.phase === "done" ? claim.result.handle : profile?.claimedHandle ?? null;
  const handleUrl =
    claim.phase === "done" ? claim.result.profileUrl : handle ? `${PUBLIC_ORIGIN}/u/${encodeURIComponent(handle)}` : null;

  return (
    <aside
      ref={panelRef}
      className={`pd ambient-violet${open ? " pd--open" : ""}`}
      aria-labelledby={titleId}
      aria-hidden={!open}
      inert={!open}
    >
      <div className="pd__head">
        <h2 id={titleId}>Profile</h2>
        <button ref={closeRef} type="button" className="pd__close" onClick={onClose} aria-label="Close profile (Esc)">
          ✕
        </button>
      </div>

      <div className="pd__body">
        {loadError && (
          <div className="pd__error" role="alert">
            <span>{loadError}</span>
            <button type="button" className="pd__retry" onClick={() => setReloadTick((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}

        {!profile && loading && <div className="pd__skeleton" aria-label="Loading profile" role="status" />}

        {profile && rating && (
          <>
            <section className="bento-card cobalt-beam pd__elo" aria-label="Rating">
              <div className="pd__elo-value" aria-label={`Elo ${rating.displayElo}`}>
                {rating.displayElo}
              </div>
              <div className="pd__elo-title">{rating.title}</div>
              <div className="pd__elo-meta">
                <span className="pill">Peak {rating.peakElo}</span>
                {rating.provisional && rating.provisionalSolvesLeft > 0 && (
                  <span className="pill" title="Solve near your level to lock in your placement">
                    Provisional · {rating.provisionalSolvesLeft} to lock
                  </span>
                )}
                {rating.placementElo !== null && <span className="pill">Placed {rating.placementElo}</span>}
              </div>
            </section>

            <section aria-labelledby={`${titleId}-mastery`}>
              <h3 id={`${titleId}-mastery`} className="pd__section-title">
                Syntax mastery
              </h3>
              <dl className="pd__stats">
                <div className="elevated pd__stat pd__stat--mastered">
                  <dt>Mastered</dt>
                  <dd>{profile.masteredSkills}</dd>
                </div>
                <div className="elevated pd__stat pd__stat--practiced">
                  <dt>Practiced</dt>
                  <dd>{profile.practicedSkills}</dd>
                </div>
                <div className="elevated pd__stat">
                  <dt>Solves</dt>
                  <dd>{profile.totalSolves}</dd>
                </div>
                <div className="elevated pd__stat pd__stat--streak">
                  <dt>Day streak</dt>
                  <dd>{profile.streakDays}</dd>
                </div>
              </dl>
              <div className="pd__modes" aria-label="Solves by mode">
                {MODE_ORDER.map((m) => {
                  const n = profile.solvesByMode[m] ?? 0;
                  const pct = modeTotal > 0 ? (n / modeTotal) * 100 : 0;
                  return (
                    <div key={m} className="pd__mode">
                      <span style={{ textTransform: "capitalize" }}>{m}</span>
                      <div
                        className="pd__mode-bar"
                        role="meter"
                        aria-label={`${m} solves`}
                        aria-valuemin={0}
                        aria-valuemax={Math.max(1, modeTotal)}
                        aria-valuenow={n}
                      >
                        <span style={{ width: `${pct}%`, background: MODE_COLOR[m] }} />
                      </div>
                      <span className="pd__mode-count">{n}</span>
                    </div>
                  );
                })}
              </div>
            </section>

            <section aria-labelledby={`${titleId}-badges`}>
              <h3 id={`${titleId}-badges`} className="pd__section-title">
                Badges · {profile.badges.filter((b) => b.earned).length}/{profile.badges.length}
              </h3>
              <BadgesGrid badges={profile.badges} />
            </section>

            <section className="pd__claim" aria-labelledby={`${titleId}-public`}>
              <h3 id={`${titleId}-public`} className="pd__section-title">
                Public profile
              </h3>
              {handle && handleUrl ? (
                <a className="pd__handle" href={handleUrl} onClick={(e) => openExternal(e, handleUrl)}>
                  @{handle} <span aria-hidden="true">↗</span>
                </a>
              ) : null}
              {profile.unsyncedSolves > 0 && claim.phase !== "running" && (
                <div>
                  <button type="button" className="pd-claim-pill" onClick={() => void startClaim()}>
                    <span className="pd-claim-pill__dot" aria-hidden="true" />
                    Offline • {solvesLabel(profile.unsyncedSolves)} ready to claim
                  </button>
                </div>
              )}
              {!handle && profile.unsyncedSolves === 0 && claim.phase === "idle" && (
                <span className="pd__stage">Solve problems offline, then claim them to a public profile.</span>
              )}
              {claim.phase === "running" && (
                <span className="pd__stage" role="status" aria-live="polite">
                  <span className="pd__spinner" aria-hidden="true" />
                  {claim.message ?? STAGE_TEXT[claim.stage]}
                </span>
              )}
              {claim.phase === "done" && (
                <span className="pd__stage pd__stage--done" role="status">
                  Synced {solvesLabel(claim.result.syncedCount)} to @{claim.result.handle}
                  {claim.result.rejectedCount > 0 ? ` · ${claim.result.rejectedCount} rejected` : ""}
                </span>
              )}
              {claim.phase === "error" && (
                <span className="pd__stage pd__stage--error" role="alert">
                  {STAGE_TEXT.error}: {claim.message}
                </span>
              )}
            </section>
          </>
        )}
      </div>

      {profile && <div className="pd__foot">pack {profile.activePackVersion}</div>}
    </aside>
  );
}
