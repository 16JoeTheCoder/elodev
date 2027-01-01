import { useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  PROVISIONAL_SOLVES,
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

/** Hidden practice levels offered by "Recalibrate practice difficulty". */
const PRACTICE_LEVELS = [
  { label: "New to it", elo: 400 },
  { label: "I know the basics", elo: 800 },
  { label: "I use it regularly", elo: 1200 },
  { label: "Very well", elo: 1600 },
  { label: "Advanced", elo: 1900 },
] as const;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** Visible, enabled, non-inert focus targets inside the dialog, in DOM order. */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute("hidden") &&
      !el.closest("[inert]") &&
      el.getClientRects().length > 0 &&
      window.getComputedStyle(el).visibility !== "hidden",
  );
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
  const provisionalNote = rating?.provisional
    ? `Provisional: the ? settles after ${PROVISIONAL_SOLVES} solves near the chosen level`
    : null;
  const label = [rating ? `Elo ${rating.displayElo}, ${rating.title}` : "Unrated", provisionalNote, waiting, "Open profile"]
    .filter(Boolean)
    .join(". ");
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
  const [recalOpen, setRecalOpen] = useState(false);
  const [recalChoice, setRecalChoice] = useState<number | null>(null);
  const [recalBusy, setRecalBusy] = useState(false);
  const [recalError, setRecalError] = useState<string | null>(null);
  const [recalDone, setRecalDone] = useState<string | null>(null);

  useEffect(() => {
    if (open) return;
    setRecalOpen(false);
    setRecalChoice(null);
    setRecalBusy(false);
    setRecalError(null);
    setRecalDone(null);
  }, [open]);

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

  // Modal behaviour: trap focus, inert the rest of the app, swallow background
  // shortcuts, close on Esc, and restore focus to whatever opened the drawer.
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;

    const active = document.activeElement;
    const previousFocus = active instanceof HTMLElement && active !== document.body ? active : null;

    // Everything outside the dialog (including the header and the editor) is inert.
    const inerted: HTMLElement[] = [];
    let node: HTMLElement | null = panel;
    while (node && node.parentElement && node.parentElement !== document.body) {
      const parent: HTMLElement = node.parentElement;
      const siblings: Element[] = Array.from(parent.children);
      for (const child of siblings) {
        if (child === node || !(child instanceof HTMLElement)) continue;
        if (child.hasAttribute("data-pd-own") || child.inert) continue;
        child.inert = true;
        inerted.push(child);
      }
      node = parent;
    }

    const trapTab = (e: KeyboardEvent) => {
      const items = focusableIn(panel);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus({ preventScroll: true });
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const current = document.activeElement;
      const inside = current instanceof HTMLElement && panel.contains(current);
      if (e.shiftKey) {
        if (!inside || current === first) {
          e.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!inside || current === last) {
        e.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    // Capture phase on window: keys aimed outside the dialog never reach the editor or global
    // shortcuts behind it. Keys inside the panel are left alone so inputs/widgets in the modal
    // can run their own listeners; the panel's bubble listener still keeps them from the window.
    const onKeyCapture = (e: KeyboardEvent) => {
      const target = e.target;
      const inside = target instanceof Node && panel.contains(target);
      if (e.key === "Escape") return; // handled below so inner widgets may consume it first
      if (e.key === "Tab") {
        trapTab(e);
        return;
      }
      if (!inside) e.stopImmediatePropagation();
    };
    const onPanelKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return; // window onKey closes unless an inner widget consumed it
      e.stopPropagation();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    // Safety net: if focus somehow escapes (e.g. a programmatic focus call), pull it back in.
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement) || target === document.body || panel.contains(target)) return;
      const items = focusableIn(panel);
      (items[0] ?? panel).focus({ preventScroll: true });
    };

    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("keydown", onKey);
    panel.addEventListener("keydown", onPanelKey);
    document.addEventListener("focusin", onFocusIn, true);

    const focusInitial = () => {
      if (panel.contains(document.activeElement)) return;
      const items = focusableIn(panel);
      (closeRef.current ?? items[0] ?? panel).focus({ preventScroll: true });
    };
    focusInitial();
    const raf = requestAnimationFrame(focusInitial);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("keydown", onKey);
      panel.removeEventListener("keydown", onPanelKey);
      document.removeEventListener("focusin", onFocusIn, true);
      for (const el of inerted) el.inert = false;
      const restore = previousFocus && previousFocus.isConnected && !previousFocus.closest("[inert]")
        ? previousFocus
        : document.querySelector<HTMLElement>(".eh__chip");
      if (restore && restore.isConnected && !restore.closest("[inert]")) {
        restore.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const rating = profile?.rating ?? null;
  const handle = claim.phase === "done" ? claim.result.handle : profile?.claimedHandle ?? null;
  const handleUrl =
    claim.phase === "done" ? claim.result.profileUrl : handle ? `${PUBLIC_ORIGIN}/u/${encodeURIComponent(handle)}` : null;
  const practiceLabel = recalChoice === null ? null : PRACTICE_LEVELS.find((l) => l.elo === recalChoice)?.label ?? null;

  const applyRecalibration = async () => {
    if (recalChoice === null) return;
    setRecalBusy(true);
    setRecalError(null);
    setRecalDone(null);
    try {
      const updated = await invoke("cmd_recalibrate_difficulty", { elo: recalChoice });
      setProfile((p) => (p ? { ...p, rating: updated } : p));
      setRecalOpen(false);
      setRecalChoice(null);
      setRecalDone(
        "Practice difficulty updated — future problems will match this level. Visible Elo and placement floor are unchanged.",
      );
    } catch (err) {
      setRecalError(`Couldn't recalibrate practice difficulty: ${errorMessage(err)}`);
    } finally {
      setRecalBusy(false);
    }
  };

  return (
    <>
      <div
        className={`pd__scrim${open ? " pd__scrim--open" : ""}`}
        onClick={open ? onClose : undefined}
        aria-hidden="true"
        data-pd-own="true"
      />
      <aside
        ref={panelRef}
        className={`pd${open ? " pd--open" : ""}`}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-labelledby={titleId}
        aria-hidden={!open}
        inert={!open}
        tabIndex={-1}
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
                  {rating.provisional
                    ? ` · provisional: the ? settles after ${PROVISIONAL_SOLVES} solves near the chosen level${
                        rating.provisionalSolvesLeft > 0 ? ` (${solvesLabel(rating.provisionalSolvesLeft)} left)` : ""
                      }`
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

              <section className="pd__practice" aria-labelledby={`${titleId}-practice`}>
                <h3 id={`${titleId}-practice`} className="pd__section-title">
                  Practice difficulty
                </h3>
                <p className="pd__practice-note">
                  Recalibrating changes the hidden difficulty used to pick future problems. It never changes your visible
                  Elo or your placement floor.
                </p>
                {!recalOpen ? (
                  <button
                    type="button"
                    className="pd__claim-btn"
                    aria-expanded={false}
                    onClick={() => {
                      setRecalOpen(true);
                      setRecalError(null);
                      setRecalDone(null);
                    }}
                  >
                    Recalibrate practice difficulty
                  </button>
                ) : (
                  <div className="pd__recal">
                    <div className="pd__recal-levels" role="group" aria-label="Practice difficulty">
                      {PRACTICE_LEVELS.map(({ label, elo }) => (
                        <button
                          key={elo}
                          type="button"
                          className={`pd__recal-opt${recalChoice === elo ? " pd__recal-opt--selected" : ""}`}
                          aria-pressed={recalChoice === elo}
                          disabled={recalBusy}
                          onClick={() => {
                            setRecalChoice(elo);
                            setRecalError(null);
                            setRecalDone(null);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    {recalChoice !== null && (
                      <div className="pd__recal-confirm" role="group" aria-label="Confirm practice difficulty">
                        <span>
                          New practice level: <b>{practiceLabel}</b> (Elo {recalChoice}). Visible Elo and placement floor
                          stay unchanged.
                        </span>
                        <div className="pd__recal-actions">
                          <button
                            type="button"
                            className="pd__claim-btn"
                            disabled={recalBusy}
                            onClick={() => void applyRecalibration()}
                          >
                            {recalBusy ? "Saving…" : "Confirm"}
                          </button>
                          <button
                            type="button"
                            className="pd__recal-cancel"
                            disabled={recalBusy}
                            onClick={() => setRecalChoice(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="pd__recal-actions">
                      <button
                        type="button"
                        className="pd__recal-cancel"
                        disabled={recalBusy}
                        onClick={() => {
                          setRecalOpen(false);
                          setRecalChoice(null);
                          setRecalError(null);
                        }}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                )}
                {recalError && (
                  <span className="pd__stage pd__stage--error" role="alert">
                    {recalError}
                  </span>
                )}
                {recalDone && (
                  <span className="pd__stage pd__stage--done" role="status">
                    {recalDone}
                  </span>
                )}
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
    </>
  );
}
