import { useState } from "react";
import { PROVISIONAL_SOLVES, type UserRatingState } from "@elodev/contracts";
import { invoke } from "../../ipc";

const LEVELS = [
  { label: "New to it", elo: 400 },
  { label: "I know the basics", elo: 800 },
  { label: "I use it regularly", elo: 1200 },
  { label: "Very well", elo: 1600 },
] as const;

/** Pick a level, see what it locks in, then confirm. The rating stays provisional while it settles. */
export default function PlacementBar({ onPlaced }: { onPlaced: (r: UserRatingState) => void }) {
  const [selected, setSelected] = useState<(typeof LEVELS)[number] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const place = async (elo: number) => {
    setBusy(true);
    setError(null);
    try {
      onPlaced(await invoke("cmd_set_placement", { elo }));
    } catch (err) {
      setError(`Couldn't save that: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
    }
  };

  return (
    <div className="pb" role="group" aria-label="Choose your starting level">
      <span className="pb__ask">How well do you know Python?</span>
      {LEVELS.map((level) => (
        <button
          key={level.elo}
          type="button"
          className={`pb__opt${selected?.elo === level.elo ? " pb__opt--selected" : ""}`}
          disabled={busy}
          aria-pressed={selected?.elo === level.elo}
          title={`Start at Elo ${level.elo}`}
          onClick={() => {
            setSelected(level);
            setError(null);
          }}
        >
          {level.label}
        </button>
      ))}
      <span className="pb__note">
        This starts your rating floor; it will not go down. You can recalibrate practice difficulty later.
      </span>
      <span className="pb__hint">
        The ? after a new rating is provisional: it settles after {PROVISIONAL_SOLVES} solves near the chosen level.
      </span>
      {selected && (
        <div className="pb__confirm" role="group" aria-label="Confirm placement">
          <span className="pb__summary">
            Selected: <b>{selected.label}</b>. Starting floor: <b>{selected.elo}</b> — it will not go down. Your rating
            will show <b>{selected.elo}?</b> until {PROVISIONAL_SOLVES} solves near this level settle it.
          </span>
          <button type="button" className="pb__confirm-btn" disabled={busy} onClick={() => void place(selected.elo)}>
            {busy ? "Saving…" : "Confirm"}
          </button>
          <button type="button" className="pb__cancel" disabled={busy} onClick={() => setSelected(null)}>
            Cancel
          </button>
        </div>
      )}
      {error && (
        <span className="pb__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
