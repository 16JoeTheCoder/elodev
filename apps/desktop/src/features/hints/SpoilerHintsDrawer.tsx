import { useEffect, useId, useRef } from "react";
import Markdown from "react-markdown";

export interface SpoilerHintsDrawerProps {
  open: boolean;
  hints: string[];
  revealedCount: number;
  /** The user seems stuck: make the offer a little more visible. */
  pulse: boolean;
  onToggle: () => void;
  onRevealNext: () => void;
}

/** Controlled: the parent owns the Alt+H shortcut. Hints that were not asked for never reach the DOM. */
export default function SpoilerHintsDrawer(props: SpoilerHintsDrawerProps) {
  const { open, hints, revealedCount, pulse, onToggle, onRevealNext } = props;
  const listId = useId();
  const lastRef = useRef<HTMLLIElement>(null);
  const focusLastRef = useRef(false);
  const shown = Math.min(Math.max(0, revealedCount), hints.length);

  // "Another hint" may disappear with the last hint: keep keyboard focus on what it revealed.
  useEffect(() => {
    if (!focusLastRef.current) return;
    focusLastRef.current = false;
    lastRef.current?.focus();
  }, [shown]);

  if (hints.length === 0) return null;

  return (
    <section className="hd" aria-label="Hints">
      {open && (
        <ol id={listId} className="hd__list">
          {hints.slice(0, shown).map((hint, i) => (
            <li key={i} ref={i === shown - 1 ? lastRef : undefined} tabIndex={-1}>
              {/* Links are unwrapped: following one would navigate the webview away. */}
              <Markdown disallowedElements={["a", "img"]} unwrapDisallowed>
                {hint}
              </Markdown>
            </li>
          ))}
        </ol>
      )}
      <div className="hd__actions">
        {open && shown < hints.length && (
          <button
            type="button"
            className="hd__link"
            onClick={() => {
              focusLastRef.current = true;
              onRevealNext();
            }}
          >
            Another hint
          </button>
        )}
        <button
          type="button"
          className={`hd__link${pulse && !open ? " hd__link--offer" : ""}`}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-keyshortcuts="Alt+H"
          title="Alt+H"
          onClick={onToggle}
        >
          {open ? "Hide hints" : pulse ? "Stuck? Take a hint" : "Need a hint?"}
        </button>
      </div>
    </section>
  );
}
