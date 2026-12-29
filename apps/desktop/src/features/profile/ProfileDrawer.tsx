import { useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  PUBLIC_ORIGIN,
  type ClaimProgressEvent,
  type ClaimResult,
  type LocalProfile,
  type ProblemMode,
  type UserRatingState,
} from "@elodev/contracts";
import { invoke } from "../../ipc";
import BadgesGrid from "./BadgesGrid";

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


function solvesLabel(n: number): string {
  return `${n} solve${n === 1 ? "" : "s"}`;
}

export type ClaimState =
  | { phase: "idle" }
  | { phase: "running"; stage: ClaimProgressEvent["stage"]; message: string | null }
  | { phase: "done"; result: ClaimResult }
  | { phase: "error"; message: string };

export interface ProfileDrawerProps {
  open: boolean;
  onClose: () => void;
  refreshKey: number;
  claim: ClaimState;
  onClaim: () => void;
  onCheckUpdate: () => void;
}

/** The rating, and the way into the profile. A dot says that solves are waiting to be published there. */
export function EloHeader(props: { rating: UserRatingState | null; unsyncedSolves: number; onOpenProfile: () => void }) {
  const { rating, unsyncedSolves, onOpenProfile } = props;
  const waiting = unsyncedSolves > 0 ? `${solvesLabel(unsyncedSolves)} ready to claim` : null;
  const label = [rating ? `Elo ${rating.displayElo}, ${rating.title}` : "Unrated", waiting, "Open profile"].filter(Boolean).join(". ");
  return (
    <button type="button" className="eh__chip" onClick={onOpenProfile} aria-label={label} title={label}>
      {rating ? rating.displayElo : "—"}
      {waiting && <span className="eh__dot" aria-hidden="true" />}
    </button>
  );
}

export default function ProfileDrawer(props: ProfileDrawerProps) {
  const { open, onClose, refreshKey, claim, onClaim, onCheckUpdate } = props;
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [profile, setProfile] = useState<LocalProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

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

  const rating = profile?.rating ?? null;
  const handle = claim.phase === "done" ? claim.result.handle : profile?.claimedHandle ?? null;
  const handleUrl =
    claim.phase === "done" ? claim.result.profileUrl : handle ? `${PUBLIC_ORIGIN}/u/${encodeURIComponent(handle)}` : null;

  return (
    <aside
      ref={panelRef}
      className={`pd${open ? " pd--open" : ""}`}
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
            <section className="pd__elo" aria-label="Rating">
              <div className="pd__elo-value" aria-label={`Elo ${rating.displayElo}`}>
                {rating.displayElo}
              </div>
              <p>
                {rating.title}
                {rating.provisional && rating.provisionalSolvesLeft > 0
                  ? ` · ${solvesLabel(rating.provisionalSolvesLeft)} near your level to settle it`
                  : ` · peak ${rating.peakElo}`}
              </p>
            </section>

            <dl className="pd__stats">
              <div>
                <dt>Solved</dt>
                <dd>{profile.totalSolves}</dd>
              </div>
              <div>
                <dt>Day streak</dt>
                <dd>{profile.streakDays}</dd>
              </div>
              <div>
                <dt>Skills mastered</dt>
                <dd>{profile.masteredSkills}</dd>
              </div>
            </dl>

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
                  <button type="button" className="pd__claim-btn" onClick={onClaim}>
                    Publish {solvesLabel(profile.unsyncedSolves)}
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

            <section aria-labelledby={`${titleId}-badges`}>
              <h3 id={`${titleId}-badges`} className="pd__section-title">
                Badges
              </h3>
              <BadgesGrid badges={profile.badges} />
            </section>
          </>
        )}
      </div>

      <div className="pd__foot">
        <span>{profile ? `pack ${profile.activePackVersion}` : ""}</span>
        <button type="button" className="pd__update" onClick={onCheckUpdate}>
          Check for updates
        </button>
      </div>
    </aside>
  );
}
