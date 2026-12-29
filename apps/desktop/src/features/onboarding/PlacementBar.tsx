import { useState } from "react";
import type { UserRatingState } from "@elodev/contracts";
import { invoke } from "../../ipc";

const LEVELS = [
  { label: "New to it", elo: 400 },
  { label: "I know the basics", elo: 800 },
  { label: "I use it regularly", elo: 1200 },
  { label: "Very well", elo: 1600 },
] as const;

/** One question, one click. The rating stays provisional, so a wrong guess corrects itself. */
export default function PlacementBar({ onPlaced }: { onPlaced: (r: UserRatingState) => void }) {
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
      {LEVELS.map(({ label, elo }) => (
        <button key={elo} type="button" className="pb__opt" disabled={busy} title={`Start at Elo ${elo}`} onClick={() => void place(elo)}>
          {label}
        </button>
      ))}
      {error && (
        <span className="pb__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
