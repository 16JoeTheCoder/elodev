import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { passShortcutAction } from "./passGrades";

export interface MenuItem {
  label: string;
  /** Shown in the menu only, so the screen itself stays free of key badges. */
  keys?: string;
  checked?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

function MoreMenu({ items, onOpen }: { items: MenuItem[]; onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
    const onPointer = (e: PointerEvent) => {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [open]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (!open) return;
    if (e.key === "Tab") setOpen(false);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const all = [...(rootRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    all[(at + step + all.length) % all.length]?.focus();
  };

  return (
    <div className="ab__more" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="ab__icon"
        aria-label="More options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen((o) => !o);
        }}
      >
        ⋯
      </button>
      {open && (
        <div className="ab__menu" role="menu" aria-label="More options">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={item.checked}
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
              <span className="ab__aside">{item.checked ? "On" : item.checked === false ? "Off" : item.keys}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The only bar of the workspace: one main button, which is Run until the problem is solved and Next afterwards. */
export default function ActionBar(props: {
  status: string;
  tone: "plain" | "pass" | "fail";
  solved: boolean;
  running: boolean;
  busy: boolean;
  /** Ignore the shortcuts, e.g. while another view or the comparison covers the workspace. */
  suspended: boolean;
  menu: MenuItem[];
  /** Called when the menu opens, e.g. to lazily check ghost-text readiness. */
  onMenuOpen?: () => void;
  /** Null unless skipping should be offered in the open. */
  onSkip: (() => void) | null;
  onRun: () => void;
  /** Next / Ctrl+Enter: ordinary pass, no easy bonus. */
  onNext: () => void;
  /** "That was easy": explicit +50 Elo pass. */
  onEasy: () => void;
  onCompare: () => void;
}) {
  const { status, tone, solved, running, busy, suspended, menu, onMenuOpen, onSkip, onRun, onNext, onEasy, onCompare } = props;
  const handlersRef = useRef({ onNext, onEasy, onCompare });
  handlersRef.current = { onNext, onEasy, onCompare };

  useEffect(() => {
    if (!solved || busy || suspended) return;
    const onKey = (e: KeyboardEvent) => {
      // Registered before modals open, so a modal on top of the workspace must silence these.
      if (document.querySelector('[aria-modal="true"]')) return;
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      const digit = /^(?:Digit|Numpad)([123])$/.exec(e.code)?.[1];
      const action = digit ? passShortcutAction(digit) : null;
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "next") handlersRef.current.onNext();
      else if (action === "easy") handlersRef.current.onEasy();
      else handlersRef.current.onCompare();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [solved, busy, suspended]);

  return (
    <div className="ab" role="group" aria-label="Actions" aria-busy={busy || running}>
      <MoreMenu items={menu} onOpen={onMenuOpen} />
      <span className={`ab__status ab__status--${tone}`} role="status" aria-live="polite">
        {status}
      </span>
      {solved ? (
        <>
          <button type="button" className="ab__quiet" disabled={busy} onClick={onCompare} aria-keyshortcuts="Alt+3" title="See the reference solution next to yours (Alt+3)">
            Compare
          </button>
          <button type="button" className="ab__quiet" disabled={busy} onClick={onEasy} aria-keyshortcuts="Alt+2" title="Move on with the +50 easy bonus (Alt+2)">
            That was easy
          </button>
          <button type="button" className="ab__main" disabled={busy} onClick={onNext} aria-keyshortcuts="Control+Enter Alt+1" title="Move on with no bonus (Ctrl+Enter or Alt+1)">
            Next
          </button>
        </>
      ) : (
        <>
          {onSkip && (
            <button type="button" className="ab__quiet" disabled={busy || running} onClick={onSkip} title="Move on. This never lowers your Elo.">
              Skip
            </button>
          )}
          <button type="button" className="ab__main" disabled={busy || running} onClick={onRun} aria-keyshortcuts="Control+Enter" title="Ctrl+Enter">
            Run
          </button>
        </>
      )}
    </div>
  );
}
