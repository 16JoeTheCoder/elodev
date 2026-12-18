import { useEffect, useRef } from "react";

const STYLE_ID = "elodev-flow-bar-styles";
const STYLES = `
.fb {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-4);
  border-top: 1px solid color-mix(in srgb, var(--pass) 35%, var(--hairline));
  background:
    radial-gradient(60% 140% at 0% 50%, var(--pass-glow) 0%, transparent 70%),
    var(--card);
  animation: fb-in var(--dur-med) var(--ease-out);
}
@keyframes fb-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.fb__title { font-weight: 600; color: var(--pass); display: flex; align-items: center; gap: var(--space-2); }
.fb__title-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--pass); box-shadow: 0 0 10px var(--pass); }
.fb__hint { color: var(--text-dim); font-size: 12px; }
.fb__spacer { flex: 1; }
.fb__btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: 6px 14px;
  border-radius: var(--radius-control);
  border: 1px solid var(--hairline-strong);
  background: var(--elevated);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.fb__btn:disabled { opacity: 0.55; cursor: progress; }
.fb__btn--easy { border-color: color-mix(in srgb, var(--cobalt) 60%, var(--hairline)); background: color-mix(in srgb, var(--cobalt) 18%, var(--elevated)); }
.fb__btn--easy:not(:disabled):hover { background: color-mix(in srgb, var(--cobalt) 30%, var(--elevated)); box-shadow: 0 0 18px var(--cobalt-glow); }
.fb__btn--hard { border-color: color-mix(in srgb, var(--violet) 55%, var(--hairline)); }
.fb__btn--hard:not(:disabled):hover { background: var(--violet-glow); box-shadow: 0 0 18px var(--violet-glow); }
.fb kbd { font-size: 11px; padding: 0 6px; border-radius: 5px; border: 1px solid var(--hairline-strong); background: var(--void); color: var(--text-muted); font-weight: 500; }
.fb__spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--hairline-strong); border-top-color: var(--pass); animation: fb-spin 0.7s linear infinite; }
@keyframes fb-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .fb { animation: none; } .fb__spinner { animation: none; } }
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

export default function FlowBar(props: { visible: boolean; busy: boolean; onGrade: (grade: "easy" | "hard") => void }) {
  const { visible, busy, onGrade } = props;
  const gradeRef = useRef(onGrade);
  gradeRef.current = onGrade;

  useEffect(() => {
    if (!visible || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      const grade = e.code === "Digit1" || e.code === "Numpad1" ? "easy" : e.code === "Digit2" || e.code === "Numpad2" ? "hard" : null;
      if (!grade) return;
      e.preventDefault();
      e.stopPropagation();
      gradeRef.current(grade);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, busy]);

  if (!visible) return null;

  return (
    <div className="fb" role="region" aria-label="Solved — rate difficulty" aria-busy={busy}>
      <span className="fb__title" role="status">
        <span className="fb__title-dot" aria-hidden="true" />
        Solved
      </span>
      <span className="fb__hint">How did that feel?</span>
      <span className="fb__spacer" />
      {busy && <span className="fb__spinner" aria-label="Saving" />}
      <button
        type="button"
        className="fb__btn fb__btn--easy"
        disabled={busy}
        aria-keyshortcuts="Alt+1"
        onClick={() => onGrade("easy")}
      >
        <kbd>Alt+1</kbd> Easy → Next
      </button>
      <button
        type="button"
        className="fb__btn fb__btn--hard"
        disabled={busy}
        aria-keyshortcuts="Alt+2"
        onClick={() => onGrade("hard")}
      >
        <kbd>Alt+2</kbd> Hard → Reinforce
      </button>
    </div>
  );
}
