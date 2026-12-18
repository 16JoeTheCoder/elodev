import { useCallback, useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import Markdown, { type Components } from "react-markdown";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Grade, NextProblem, ProblemMode, ProblemRecord, RunResult, UserRatingState } from "@elodev/contracts";
import { invoke } from "../../ipc";
import { createEditorExtensions } from "./cmSetup";
import { dismissFimGhost } from "./fimClient";
import RunPanel from "./RunPanel";
import FlowBar from "./FlowBar";

export interface CodeWorkspaceProps {
  current: NextProblem;
  rating: UserRatingState;
  /** False while another view covers the workspace: it keeps its state but ignores shortcuts. */
  active: boolean;
  onRatingChange: (r: UserRatingState) => void;
  onProblemChange: (next: NextProblem) => void;
}

const FIM_STORAGE_KEY = "elodev.editor.fimGhostText";

const STYLE_ID = "elodev-code-workspace-styles";
const STYLES = `
.cw { display: grid; grid-template-columns: minmax(320px, 2fr) minmax(0, 3fr); height: 100%; min-height: 0; background: var(--void); color: var(--text); }
.cw__problem { min-height: 0; overflow-y: auto; border-right: 1px solid var(--hairline); background: var(--card); padding: var(--space-5); display: flex; flex-direction: column; gap: var(--space-4); }
.cw__title { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; line-height: 1.25; }
.cw__meta { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
.cw__elo { font-family: var(--font-mono); color: var(--text); border-color: color-mix(in srgb, var(--cobalt) 45%, var(--hairline)); background: color-mix(in srgb, var(--cobalt) 12%, var(--elevated)); }
.cw__mode { text-transform: capitalize; }
.cw__mode--build { color: var(--cobalt); border-color: color-mix(in srgb, var(--cobalt) 40%, var(--hairline)); }
.cw__mode--debug { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, var(--hairline)); }
.cw__mode--extend { color: color-mix(in srgb, var(--violet) 65%, var(--text)); border-color: color-mix(in srgb, var(--violet) 45%, var(--hairline)); }
.cw__reason { color: var(--text-dim); font-size: 12px; }
.cw__prompt { font-size: 14px; line-height: 1.65; color: var(--text); }
.cw__prompt > :first-child { margin-top: 0; }
.cw__prompt h1, .cw__prompt h2, .cw__prompt h3 { font-size: 15px; font-weight: 700; margin: var(--space-4) 0 var(--space-2); }
.cw__prompt p { margin: 0 0 var(--space-3); color: color-mix(in srgb, var(--text) 88%, var(--text-muted)); }
.cw__prompt ul, .cw__prompt ol { margin: 0 0 var(--space-3); padding-left: 1.3em; }
.cw__prompt li { margin: 2px 0; }
.cw__prompt a { color: var(--cobalt); }
.cw__prompt code { font-size: 12.5px; padding: 1px 5px; border-radius: 5px; background: var(--elevated); border: 1px solid var(--hairline); }
.cw__prompt pre { margin: 0 0 var(--space-3); padding: var(--space-3); border-radius: var(--radius-control); background: var(--void); border: 1px solid var(--hairline); overflow-x: auto; }
.cw__prompt pre code { padding: 0; border: none; background: transparent; font-size: 12.5px; }
.cw__prompt blockquote { margin: 0 0 var(--space-3); padding-left: var(--space-3); border-left: 2px solid var(--violet); color: var(--text-muted); }
.cw__prompt table { border-collapse: collapse; margin-bottom: var(--space-3); font-size: 13px; }
.cw__prompt th, .cw__prompt td { border: 1px solid var(--hairline); padding: 4px 8px; text-align: left; }
.cw__hints { border: 1px solid var(--hairline); border-radius: var(--radius-control); background: var(--elevated); }
.cw__hints-toggle { appearance: none; width: 100%; display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); background: transparent; border: none; color: var(--text-muted); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; text-align: left; }
.cw__hints-toggle:hover { color: var(--text); }
.cw__chev { display: inline-block; transition: transform var(--dur-fast) var(--ease-out); }
.cw__chev--open { transform: rotate(90deg); }
.cw__hints-body { padding: 0 var(--space-3) var(--space-3); display: flex; flex-direction: column; gap: var(--space-2); }
.cw__hints-list { margin: 0; padding-left: 1.3em; display: flex; flex-direction: column; gap: var(--space-2); color: var(--text); font-size: 13px; }
.cw__hints-list li::marker { color: var(--violet); font-family: var(--font-mono); }
.cw__hints-empty { color: var(--text-dim); font-size: 12.5px; margin: 0; }
.cw__right { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.cw__toolbar { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--hairline); background: var(--card); }
.cw__spacer { flex: 1; }
.cw__btn { appearance: none; display: inline-flex; align-items: center; gap: var(--space-2); padding: 5px 12px; border-radius: var(--radius-control); border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: background var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out); }
.cw__btn:disabled { opacity: 0.55; cursor: progress; }
.cw__btn--run { background: var(--cobalt); border-color: var(--cobalt); }
.cw__btn--run:not(:disabled):hover { box-shadow: 0 0 18px var(--cobalt-glow); background: color-mix(in srgb, var(--cobalt) 88%, var(--text)); }
.cw__btn kbd { font-size: 11px; padding: 0 5px; border-radius: 4px; background: color-mix(in srgb, var(--void) 35%, transparent); border: 1px solid color-mix(in srgb, var(--text) 25%, transparent); font-weight: 500; }
.cw__switch { appearance: none; display: inline-flex; align-items: center; gap: var(--space-2); background: transparent; border: none; color: var(--text-muted); font: inherit; font-size: 12px; cursor: pointer; padding: 4px 6px; border-radius: var(--radius-control); }
.cw__switch:hover { color: var(--text); }
.cw__track { width: 26px; height: 14px; border-radius: var(--radius-pill); background: var(--hairline-strong); position: relative; transition: background var(--dur-fast) var(--ease-out); }
.cw__track::after { content: ""; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 50%; background: var(--text-muted); transition: transform var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out); }
.cw__switch[aria-checked="true"] .cw__track { background: color-mix(in srgb, var(--violet) 70%, var(--hairline)); }
.cw__switch[aria-checked="true"] .cw__track::after { transform: translateX(12px); background: var(--text); }
.cw__timer { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.cw__timer--over { color: var(--warn); }
.cw__timer--done { color: var(--pass); border-color: color-mix(in srgb, var(--pass) 40%, var(--hairline)); }
.cw__skip { appearance: none; background: transparent; border: none; color: var(--text-dim); font: inherit; font-size: 12.5px; cursor: pointer; padding: 4px 6px; border-radius: var(--radius-control); }
.cw__skip:hover:not(:disabled) { color: var(--text-muted); text-decoration: underline; text-underline-offset: 3px; }
.cw__skip:disabled { opacity: 0.5; cursor: progress; }
.cw__editor { flex: 1 1 auto; min-height: 160px; overflow: hidden; }
.cw__editor .cm-editor { height: 100%; }
.cw__results { flex: 0 1 auto; max-height: 42%; min-height: 64px; overflow-y: auto; border-top: 1px solid var(--hairline); background: var(--void); }
.cw__error { display: flex; align-items: center; gap: var(--space-3); margin: var(--space-2) var(--space-3) 0; padding: var(--space-2) var(--space-3); border-radius: var(--radius-control); border: 1px solid color-mix(in srgb, var(--fail) 45%, transparent); background: color-mix(in srgb, var(--fail) 10%, transparent); color: color-mix(in srgb, var(--fail) 70%, var(--text)); font-size: 12.5px; }
.cw__error .cw__btn { padding: 2px 10px; font-size: 12px; }
@media (max-width: 860px) {
  .cw { grid-template-columns: 1fr; grid-template-rows: minmax(180px, 38%) minmax(0, 1fr); }
  .cw__problem { border-right: none; border-bottom: 1px solid var(--hairline); }
}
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

function readFimPreference(): boolean {
  try {
    return window.localStorage.getItem(FIM_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeFimPreference(on: boolean): void {
  try {
    window.localStorage.setItem(FIM_STORAGE_KEY, on ? "1" : "0");
  } catch {
    // Storage unavailable (private mode / quota): the toggle still works for this session.
  }
}

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "Unexpected error";
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const MODE_LABEL: Record<ProblemMode, string> = { build: "Build", debug: "Debug", extend: "Extend" };
const REASON_LABEL: Record<NextProblem["reason"], string> = {
  fsrs_due: "Review due",
  adaptive: "Adaptive pick",
  skill_grind: "Skill grind",
  skill_skip: "Skill-skip attempt",
  placement: "Placement",
};

function SolveTimer({ startedAt, stoppedAt, estimateMinutes }: { startedAt: number; stoppedAt: number | null; estimateMinutes: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    setNow(performance.now());
    if (stoppedAt !== null) return;
    const t = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(t);
  }, [startedAt, stoppedAt]);
  const elapsed = (stoppedAt ?? now) - startedAt;
  const over = stoppedAt === null && estimateMinutes > 0 && elapsed > estimateMinutes * 60_000;
  const cls = `pill cw__timer${stoppedAt !== null ? " cw__timer--done" : over ? " cw__timer--over" : ""}`;
  return (
    <span className={cls} role="timer" aria-label={`Solve time ${formatClock(elapsed)}`} title={stoppedAt !== null ? "Solve time" : "Time on this problem"}>
      {formatClock(elapsed)}
    </span>
  );
}

const markdownComponents: Components = {
  a: ({ href, children }) => {
    const onClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
      if (!href || href.startsWith("#")) return;
      e.preventDefault();
      openUrl(href).catch(() => undefined);
    };
    return (
      <a href={href} onClick={onClick} rel="noreferrer noopener">
        {children}
      </a>
    );
  },
};

export default function CodeWorkspace({ current, rating, active, onRatingChange, onProblemChange }: CodeWorkspaceProps) {
  const problem = current.problem;
  const hintsId = useId();

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const extensionsRef = useRef<Extension[] | null>(null);
  const runRef = useRef<() => void>(() => undefined);
  const currentRef = useRef(current);
  currentRef.current = current;
  const callbacksRef = useRef({ onRatingChange, onProblemChange });
  callbacksRef.current = { onRatingChange, onProblemChange };

  const [fimEnabled, setFimEnabled] = useState(readFimPreference);
  const fimRef = useRef(fimEnabled);
  fimRef.current = fimEnabled;

  const [result, setResult] = useState<RunResult | null>(null);
  const [running, setRunning] = useState(false);
  const [runCount, setRunCount] = useState(0);
  const [passed, setPassed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextPending, setNextPending] = useState(false);
  const [hintsShown, setHintsShown] = useState(0);
  const [hintsOpen, setHintsOpen] = useState(true);
  const [startedAt, setStartedAt] = useState(() => performance.now());
  const [solvedAt, setSolvedAt] = useState<number | null>(null);

  const loadedIdRef = useRef(problem.id);
  const problemIdRef = useRef(problem.id);
  const runningRef = useRef(false);
  const busyRef = useRef(false);
  const passedCodeRef = useRef<string | null>(null);
  const startedAtRef = useRef(startedAt);
  const solvedAtRef = useRef<number | null>(null);

  const getExtensions = useCallback((): Extension[] => {
    if (!extensionsRef.current) {
      extensionsRef.current = createEditorExtensions({
        onRun: () => runRef.current(),
        fimEnabled: () => fimRef.current,
      });
    }
    return extensionsRef.current;
  }, []);

  const resetForProblem = useCallback(
    (p: ProblemRecord) => {
      loadedIdRef.current = p.id;
      problemIdRef.current = p.id;
      const view = viewRef.current;
      if (view) {
        view.setState(EditorState.create({ doc: p.starterCode, extensions: getExtensions() }));
        view.focus();
      }
      const now = performance.now();
      startedAtRef.current = now;
      solvedAtRef.current = null;
      passedCodeRef.current = null;
      setStartedAt(now);
      setSolvedAt(null);
      setResult(null);
      setRunCount(0);
      setPassed(false);
      setError(null);
      setNextPending(false);
      setHintsShown(0);
      setHintsOpen(true);
    },
    [getExtensions],
  );

  // Create the editor once; problem switches reuse it via setState (fresh history).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({ doc: currentRef.current.problem.starterCode, extensions: getExtensions() }),
    });
    viewRef.current = view;
    view.focus();
    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
  }, [getExtensions]);

  useEffect(() => {
    if (loadedIdRef.current === problem.id) return;
    resetForProblem(problem);
  }, [problem, resetForProblem]);

  const run = useCallback(async () => {
    const view = viewRef.current;
    if (!view || runningRef.current || busyRef.current) return;
    const problemId = problemIdRef.current;
    const code = view.state.doc.toString();
    runningRef.current = true;
    setRunning(true);
    setError(null);
    try {
      const res = await invoke("cmd_run_code", { problemId, code });
      if (problemIdRef.current !== problemId) return;
      setResult(res);
      setRunCount((c) => c + 1);
      if (res.passed) {
        passedCodeRef.current = code;
        if (solvedAtRef.current === null) {
          const at = performance.now();
          solvedAtRef.current = at;
          setSolvedAt(at);
        }
        setPassed(true);
      }
    } catch (err) {
      if (problemIdRef.current === problemId) setError(`Run failed: ${errorMessage(err)}`);
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, []);
  runRef.current = () => void run();

  const fetchNext = useCallback(async () => {
    const cur = currentRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await invoke("cmd_next_problem", {
        skillId: cur.reason === "skill_grind" ? cur.skillId : null,
        skipAttempt: false,
      });
      setNextPending(false);
      if (next.problem.id === problemIdRef.current) resetForProblem(next.problem);
      callbacksRef.current.onProblemChange(next);
    } catch (err) {
      setNextPending(true);
      setError(`Couldn't load the next problem: ${errorMessage(err)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [resetForProblem]);

  const submit = useCallback(
    async (grade: Grade) => {
      if (busyRef.current || runningRef.current) return;
      const view = viewRef.current;
      const code = grade === "fail" ? view?.state.doc.toString() ?? null : passedCodeRef.current;
      if (code === null) return;
      const cur = currentRef.current;
      const end = grade === "fail" ? performance.now() : solvedAtRef.current ?? performance.now();
      const elapsedMs = Math.max(0, Math.round(end - startedAtRef.current));
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const next = await invoke("cmd_submit_rating", {
          problemId: cur.problem.id,
          code,
          grade,
          skipAttempt: cur.skipAttempt,
          elapsedMs,
        });
        callbacksRef.current.onRatingChange(next);
      } catch (err) {
        setError(`Couldn't save your result: ${errorMessage(err)}`);
        busyRef.current = false;
        setBusy(false);
        return;
      }
      setPassed(false);
      await fetchNext();
    },
    [fetchNext],
  );

  const onGrade = useCallback((grade: "easy" | "hard") => void submit(grade), [submit]);

  useEffect(() => {
    if (!active) return;
    viewRef.current?.requestMeasure();
    viewRef.current?.focus();
  }, [active]);

  // Ctrl/Cmd+Enter runs from anywhere in the workspace (the editor handles its own).
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      e.preventDefault();
      runRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  const toggleFim = () => {
    const on = !fimEnabled;
    setFimEnabled(on);
    fimRef.current = on;
    writeFimPreference(on);
    const view = viewRef.current;
    if (view && !on) dismissFimGhost(view);
    view?.focus();
  };

  const hints = problem.hints;
  const canSkip = runCount > 0 && !passed && !nextPending;

  return (
    <div className="cw">
      <section className="cw__problem" aria-labelledby={`${hintsId}-title`}>
        <header style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <h1 id={`${hintsId}-title`} className="cw__title">
            {problem.title}
          </h1>
          <div className="cw__meta">
            <span className="pill cw__elo" title={`Problem rating · you are ${rating.displayElo} (${rating.title})`}>
              Elo {problem.elo}
            </span>
            <span className={`pill cw__mode cw__mode--${problem.mode}`}>{MODE_LABEL[problem.mode] ?? problem.mode}</span>
            <span className="pill" title="Estimated time">
              ~{problem.estimatedMinutes} min
            </span>
            <span className="cw__reason">
              {REASON_LABEL[current.reason]}
              {current.skillId ? ` · ${current.skillId}` : ""}
              {current.skipAttempt ? " · skip attempt" : ""}
            </span>
          </div>
        </header>

        <div className="cw__prompt">
          <Markdown components={markdownComponents}>{problem.promptMd}</Markdown>
        </div>

        {hints.length > 0 && (
          <div className="cw__hints">
            <button
              type="button"
              className="cw__hints-toggle"
              aria-expanded={hintsOpen}
              aria-controls={`${hintsId}-hints`}
              onClick={() => setHintsOpen((o) => !o)}
            >
              <span className={`cw__chev${hintsOpen ? " cw__chev--open" : ""}`} aria-hidden="true">
                ›
              </span>
              Hints
              <span className="mono" style={{ color: "var(--text-dim)", fontWeight: 500 }}>
                {hintsShown}/{hints.length}
              </span>
            </button>
            {hintsOpen && (
              <div id={`${hintsId}-hints`} className="cw__hints-body">
                {hintsShown === 0 ? (
                  <p className="cw__hints-empty">Stuck? Reveal hints one at a time — each nudges a little further.</p>
                ) : (
                  <ol className="cw__hints-list" aria-live="polite">
                    {hints.slice(0, hintsShown).map((h, i) => (
                      <li key={i}>
                        <Markdown components={markdownComponents}>{h}</Markdown>
                      </li>
                    ))}
                  </ol>
                )}
                {hintsShown < hints.length && (
                  <div>
                    <button type="button" className="cw__btn" onClick={() => setHintsShown((n) => Math.min(hints.length, n + 1))}>
                      Reveal hint {hintsShown + 1} of {hints.length}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="cw__right" aria-label="Solution">
        <div className="cw__toolbar" role="toolbar" aria-label="Editor actions">
          <button
            type="button"
            className="cw__btn cw__btn--run"
            onClick={() => runRef.current()}
            disabled={running || busy}
            aria-keyshortcuts="Control+Enter"
          >
            {running ? "Running…" : "▶ Run"} <kbd>Ctrl+Enter</kbd>
          </button>
          <SolveTimer startedAt={startedAt} stoppedAt={solvedAt} estimateMinutes={problem.estimatedMinutes} />
          <span className="cw__spacer" />
          <button
            type="button"
            role="switch"
            aria-checked={fimEnabled}
            className="cw__switch"
            onClick={toggleFim}
            title="Local AI ghost text via Ollama (qwen2.5-coder). Tab accepts, Esc dismisses."
          >
            <span className="cw__track" aria-hidden="true" />
            Ghost text
          </button>
          {canSkip && (
            <button
              type="button"
              className="cw__skip"
              onClick={() => void submit("fail")}
              disabled={busy || running}
              title="Log this as a miss (never lowers your Elo) and move on"
            >
              Skip →
            </button>
          )}
        </div>

        {error && (
          <div className="cw__error" role="alert">
            <span style={{ flex: 1 }}>{error}</span>
            {nextPending && (
              <button type="button" className="cw__btn" onClick={() => void fetchNext()} disabled={busy}>
                Retry
              </button>
            )}
          </div>
        )}

        <div ref={hostRef} className="cw__editor" />

        <div className="cw__results">
          <RunPanel result={result} running={running} />
        </div>

        <FlowBar visible={active && passed && !nextPending} busy={busy} onGrade={onGrade} />
      </section>
    </div>
  );
}
