import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ELO_TITLE_THRESHOLDS, PLACEMENT_MAX, PLACEMENT_MIN, type EloTitle, type UserRatingState } from "@elodev/contracts";
import { invoke } from "../../ipc";

const STEP = 100;
const DEFAULT_ELO = 800;

const STYLE_ID = "elodev-placement-bar-styles";
const STYLES = `
.pb {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--hairline);
  background:
    radial-gradient(40% 160% at 50% 0%, var(--cobalt-glow) 0%, transparent 70%),
    var(--card);
  color: var(--text);
}
.pb__intro { display: flex; flex-direction: column; gap: 2px; min-width: 180px; }
.pb__heading { font-weight: 700; font-size: 14px; margin: 0; }
.pb__sub { color: var(--text-muted); font-size: 12px; margin: 0; }
.pb__scale { display: flex; flex-direction: column; gap: 4px; flex: 1 1 520px; min-width: 0; }
.pb__seg { display: flex; gap: 2px; padding: 3px 4px; border-radius: var(--radius-control); background: var(--void); border: 1px solid var(--hairline); overflow-x: auto; }
.pb__opt {
  appearance: none;
  flex: 1 1 0;
  min-width: 40px;
  padding: 5px 0;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.pb__opt:hover { color: var(--text); background: var(--elevated); }
.pb__opt--band { border-left-color: var(--hairline); }
.pb__opt[aria-checked="true"] {
  color: var(--text);
  background: var(--cobalt);
  border-color: var(--cobalt);
  box-shadow: 0 0 16px var(--cobalt-glow);
}
.pb__bands { display: flex; gap: 6px; padding: 0 5px; }
.pb__band { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-top: 1px solid var(--hairline); padding-top: 2px; }
.pb__band--active { color: var(--cobalt); border-top-color: var(--cobalt); }
.pb__actions { display: flex; align-items: center; gap: var(--space-3); }
.pb__start {
  appearance: none;
  padding: 6px 16px;
  border-radius: var(--radius-control);
  border: 1px solid var(--cobalt);
  background: var(--cobalt);
  color: var(--text);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.pb__start:not(:disabled):hover { box-shadow: 0 0 18px var(--cobalt-glow); }
.pb__start:disabled, .pb__skip:disabled { opacity: 0.55; cursor: progress; }
.pb__skip { appearance: none; background: transparent; border: none; color: var(--text-dim); font: inherit; font-size: 12.5px; cursor: pointer; padding: 4px; white-space: nowrap; }
.pb__skip:hover:not(:disabled) { color: var(--text-muted); text-decoration: underline; text-underline-offset: 3px; }
.pb__error { flex-basis: 100%; color: color-mix(in srgb, var(--fail) 70%, var(--text)); font-size: 12.5px; }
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

function titleFor(elo: number): EloTitle {
  let title: EloTitle = "Novice";
  for (const [t, min] of ELO_TITLE_THRESHOLDS) if (elo >= min) title = t;
  return title;
}

const TITLE_BLURB: Partial<Record<EloTitle, string>> = {
  Novice: "New to Python",
  Apprentice: "Comfortable with basics",
  Practitioner: "Writes Python regularly",
  Specialist: "Strong problem solver",
  CM: "Competitive level",
};

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

export default function PlacementBar(props: { onPlaced: (r: UserRatingState) => void }) {
  const { onPlaced } = props;
  const options = useMemo(() => {
    const out: { elo: number; title: EloTitle }[] = [];
    for (let elo = PLACEMENT_MIN; elo <= PLACEMENT_MAX; elo += STEP) out.push({ elo, title: titleFor(elo) });
    return out;
  }, []);
  const bands = useMemo(() => {
    const out: { title: EloTitle; count: number }[] = [];
    for (const o of options) {
      const last = out[out.length - 1];
      if (last && last.title === o.title) last.count++;
      else out.push({ title: o.title, count: 1 });
    }
    return out;
  }, [options]);

  const initial = Math.min(PLACEMENT_MAX, Math.max(PLACEMENT_MIN, DEFAULT_ELO));
  const [selected, setSelected] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const place = async (elo: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const rating = await invoke("cmd_set_placement", { elo });
      onPlaced(rating);
    } catch (err) {
      setError(`Couldn't save placement: ${errorMessage(err)}`);
      setBusy(false);
    }
  };

  const onRadioKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = options.findIndex((o) => o.elo === selected);
    let next = idx;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(options.length - 1, idx + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, idx - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    else if (e.key === "Enter") {
      e.preventDefault();
      void place(selected);
      return;
    } else return;
    e.preventDefault();
    const target = options[next];
    if (!target) return;
    setSelected(target.elo);
    optionRefs.current[next]?.focus();
  };

  const selTitle = titleFor(selected);

  return (
    <div className="pb" role="region" aria-label="Choose your starting level">
      <div className="pb__intro">
        <p className="pb__heading">Where do you start?</p>
        <p className="pb__sub">
          {selected} · {selTitle}
          {TITLE_BLURB[selTitle] ? ` — ${TITLE_BLURB[selTitle]}` : ""}. Provisional until you solve a couple.
        </p>
      </div>

      <div className="pb__scale">
        <div className="pb__seg" role="radiogroup" aria-label="Starting Elo" onKeyDown={onRadioKey}>
          {options.map((o, i) => {
            const checked = o.elo === selected;
            const bandStart = i > 0 && options[i - 1]?.title !== o.title;
            return (
              <button
                key={o.elo}
                ref={(el) => {
                  optionRefs.current[i] = el;
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={`${o.elo}, ${o.title}`}
                title={`${o.elo} · ${o.title}`}
                tabIndex={checked ? 0 : -1}
                className={`pb__opt${bandStart ? " pb__opt--band" : ""}`}
                onClick={() => setSelected(o.elo)}
                onDoubleClick={() => void place(o.elo)}
                disabled={busy}
              >
                {o.elo}
              </button>
            );
          })}
        </div>
        <div className="pb__bands" aria-hidden="true">
          {bands.map((b) => (
            <span
              key={b.title}
              className={`pb__band${b.title === selTitle ? " pb__band--active" : ""}`}
              style={{ flex: `${b.count} 0 0` }}
            >
              {b.title}
            </span>
          ))}
        </div>
      </div>

      <div className="pb__actions">
        <button type="button" className="pb__start" onClick={() => void place(selected)} disabled={busy}>
          {busy ? "Starting…" : `Start at ${selected}`}
        </button>
        <button type="button" className="pb__skip" onClick={() => void place(PLACEMENT_MIN)} disabled={busy}>
          Skip — start at {PLACEMENT_MIN}
        </button>
      </div>

      {error && (
        <div className="pb__error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
