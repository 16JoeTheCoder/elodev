import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import { Group, Panel, Separator } from "react-resizable-panels";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  DRAFT_MAX_BYTES,
  type Grade,
  type NextProblem,
  type ProblemMode,
  type ProblemRecord,
  type RunResult,
  type UserPreferences,
  type UserRatingState,
} from "@elodev/contracts";
import { invoke } from "../../ipc";
import SpoilerHintsDrawer from "../hints/SpoilerHintsDrawer";
import { applyEditorPrefs, applyEditorTheme, createEditorExtensions, programmaticChange } from "./cmSetup";
import { checkFimStatus, DEFAULT_FIM_CONFIG, dismissFimGhost, type FimStatus } from "./fimClient";
import RunPanel, { summarize } from "./RunPanel";
import ActionBar, { type MenuItem } from "./ActionBar";
import { DEFAULT_PASS_GRADE, EASY_PASS_GRADE, type PassGrade } from "./passGrades";
import ReferenceDiffModal from "./ReferenceDiffModal";

export interface CodeWorkspaceProps {
  current: NextProblem;
  /** False while another view covers the workspace: it keeps its state but ignores shortcuts. */
  active: boolean;
  onRatingChange: (r: UserRatingState) => void;
  onProblemChange: (next: NextProblem) => void;
  prefs: UserPreferences;
  onPrefsChange: (patch: Partial<UserPreferences>) => void;
  /** Surfaces errors that do not belong to the current run. */
  onNotice?: (text: string) => void;
}

const DRAFT_DELAY_MS = 800;
const FAILS_BEFORE_HINT = 3;
/** Ctrl+Enter also means Next, but not when it was only an impatient second Run. */
const NEXT_GUARD_MS = 600;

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

/** Some prompts open with their own title, which is already on screen. */
function withoutTitle(text: string, title: string): string {
  return text.replace(/^\s*#{1,6}[ \t]+(.+)\n+/, (all, heading: string) => (heading.trim() === title ? "" : all));
}

function Prompt({ title, text, onNotice }: { title: string; text: string; onNotice: (text: string) => void }) {
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  return useMemo(() => {
    const components: Components = {
      a: ({ href, children }) => {
        const onClick = (e: ReactMouseEvent<HTMLAnchorElement>) => {
          if (!href || href.startsWith("#")) return;
          e.preventDefault();
          openUrl(href).catch((err) => noticeRef.current(`Couldn't open the link: ${errorMessage(err)}`));
        };
        return (
          <a href={href} onClick={onClick} rel="noreferrer noopener">
            {children}
          </a>
        );
      },
    };
    return (
      <div className="cw__prompt">
        <Markdown components={components}>{withoutTitle(text, title)}</Markdown>
      </div>
    );
  }, [title, text]);
}

export default function CodeWorkspace(props: CodeWorkspaceProps) {
  const { current, active, onRatingChange, onProblemChange, prefs, onPrefsChange, onNotice } = props;
  const problem = current.problem;
  const zen = prefs.layoutPreset === "zen";
  const titleId = useId();

  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const runRef = useRef<() => void>(() => undefined);
  const currentRef = useRef(current);
  currentRef.current = current;
  const callbacksRef = useRef({ onRatingChange, onProblemChange, onPrefsChange, onNotice });
  callbacksRef.current = { onRatingChange, onProblemChange, onPrefsChange, onNotice };
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const notice = useCallback((text: string) => callbacksRef.current.onNotice?.(text), []);

  const [result, setResult] = useState<RunResult | null>(null);
  const [running, setRunning] = useState(false);
  const [runCount, setRunCount] = useState(0);
  const [consecutiveFails, setConsecutiveFails] = useState(0);
  const [passed, setPassed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextPending, setNextPending] = useState(false);
  const [hintsShown, setHintsShown] = useState(0);
  const [hintsOpen, setHintsOpen] = useState(false);
  const [startedAt, setStartedAt] = useState(() => performance.now());
  const [solvedAt, setSolvedAt] = useState<number | null>(null);
  const [reference, setReference] = useState<{ title: string; userCode: string; referenceCode: string } | null>(null);
  const [fimStatus, setFimStatus] = useState<FimStatus | null>(null);
  const [fimChecking, setFimChecking] = useState(false);
  const [fimSetupOpen, setFimSetupOpen] = useState(false);
  const fimCheckSeqRef = useRef(0);
  const ghostEnabledRef = useRef(prefs.fimGhostText);
  ghostEnabledRef.current = prefs.fimGhostText;

  const loadedIdRef = useRef(problem.id);
  const problemIdRef = useRef(problem.id);
  /** Bumped whenever a problem is loaded. Anything awaited under an older value is stale and must not touch state. */
  const epochRef = useRef(0);
  const runningRef = useRef(false);
  const busyRef = useRef(false);
  const passedCodeRef = useRef<string | null>(null);
  const passedAtRef = useRef(0);
  const startedAtRef = useRef(startedAt);
  const solvedAtRef = useRef<number | null>(null);
  /** When the workspace was covered by another view; that time is not solve time. */
  const pausedAtRef = useRef<number | null>(null);

  // ── Drafts ──
  const draftRef = useRef<{ problemId: string; timer: number } | null>(null);
  const draftSaveRef = useRef<Promise<void>>(Promise.resolve());

  const saveDraft = useCallback(
    (problemId: string, code: string) => {
      if (new TextEncoder().encode(code).length > DRAFT_MAX_BYTES) {
        notice("This solution is too long to keep as a draft.");
        return;
      }
      // Chained, so an older save can never land after a newer one.
      draftSaveRef.current = draftSaveRef.current
        .then(() => invoke("cmd_save_draft", { problemId, code }))
        .catch((err) => notice(`Couldn't save your draft: ${errorMessage(err)}`));
    },
    [notice],
  );

  /** Drops the scheduled save and returns whether there was one. */
  const cancelDraft = useCallback((): boolean => {
    const pending = draftRef.current;
    if (!pending) return false;
    window.clearTimeout(pending.timer);
    draftRef.current = null;
    return true;
  }, []);

  const flushDraft = useCallback(() => {
    const pending = draftRef.current;
    const view = viewRef.current;
    if (cancelDraft() && pending && view) saveDraft(pending.problemId, view.state.doc.toString());
  }, [cancelDraft, saveDraft]);

  const scheduleDraft = useCallback(() => {
    cancelDraft();
    draftRef.current = { problemId: problemIdRef.current, timer: window.setTimeout(flushDraft, DRAFT_DELAY_MS) };
  }, [cancelDraft, flushDraft]);

  /** Brings back unfinished code, unless the user already started typing. */
  const restoreDraft = useCallback(
    async (p: ProblemRecord) => {
      const epoch = epochRef.current;
      let draft: string | null;
      try {
        await draftSaveRef.current;
        draft = await invoke("cmd_load_draft", { problemId: p.id });
      } catch (err) {
        notice(`Couldn't load your draft: ${errorMessage(err)}`);
        return;
      }
      const view = viewRef.current;
      if (!view || epoch !== epochRef.current || draft === null) return;
      if (draft === p.starterCode || view.state.doc.toString() !== p.starterCode) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: draft },
        annotations: [programmaticChange.of(true), Transaction.addToHistory.of(false)],
      });
    },
    [notice],
  );

  // ── Editor ──
  const createState = useCallback(
    (doc: string) =>
      EditorState.create({
        doc,
        extensions: createEditorExtensions({
          prefs: prefsRef.current,
          onRun: () => runRef.current(),
          fimEnabled: () => prefsRef.current.fimGhostText,
          onEdit: scheduleDraft,
        }),
      }),
    [scheduleDraft],
  );

  const resetForProblem = useCallback(
    (p: ProblemRecord) => {
      flushDraft();
      epochRef.current += 1;
      loadedIdRef.current = p.id;
      problemIdRef.current = p.id;
      const view = viewRef.current;
      if (view) {
        view.setState(createState(p.starterCode));
        view.focus();
      }
      const now = performance.now();
      startedAtRef.current = now;
      solvedAtRef.current = null;
      if (pausedAtRef.current !== null) pausedAtRef.current = now;
      passedCodeRef.current = null;
      // Whatever was in flight belongs to the previous problem and will be ignored.
      runningRef.current = false;
      busyRef.current = false;
      setRunning(false);
      setBusy(false);
      setStartedAt(now);
      setSolvedAt(null);
      setResult(null);
      setRunCount(0);
      setConsecutiveFails(0);
      setPassed(false);
      setError(null);
      setNextPending(false);
      setHintsShown(0);
      setHintsOpen(false);
      setReference(null);
      void restoreDraft(p);
    },
    [createState, flushDraft, restoreDraft],
  );

  // Create the editor once; problem switches reuse it via setState (fresh history).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({ parent: host, state: createState(currentRef.current.problem.starterCode) });
    viewRef.current = view;
    view.focus();
    void restoreDraft(currentRef.current.problem);
    return () => {
      flushDraft();
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
  }, [createState, flushDraft, restoreDraft]);

  // Closing or hiding the window must not lose the last keystrokes.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") flushDraft();
    };
    window.addEventListener("pagehide", flushDraft);
    window.addEventListener("blur", flushDraft);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      window.removeEventListener("blur", flushDraft);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [flushDraft]);

  useEffect(() => {
    if (viewRef.current) applyEditorTheme(viewRef.current, prefs.theme);
  }, [prefs.theme]);

  const { fontSize, tabWidth, wordWrap, lineNumbers, autocompleteEnabled } = prefs;
  useEffect(() => {
    if (viewRef.current) applyEditorPrefs(viewRef.current, { fontSize, tabWidth, wordWrap, lineNumbers, autocompleteEnabled });
  }, [fontSize, tabWidth, wordWrap, lineNumbers, autocompleteEnabled]);

  useEffect(() => {
    if (loadedIdRef.current === problem.id) return;
    resetForProblem(problem);
  }, [problem, resetForProblem]);

  /** One undoable edit, so Ctrl+Z brings the code back. */
  const resetToStarter = () => {
    const view = viewRef.current;
    if (!view) return;
    const starter = currentRef.current.problem.starterCode;
    if (view.state.doc.toString() !== starter) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: starter },
        selection: { anchor: 0 },
        annotations: Transaction.addToHistory.of(true),
        scrollIntoView: true,
      });
    }
    view.focus();
  };

  // ── Runs ──
  const run = useCallback(async () => {
    const view = viewRef.current;
    if (!view || runningRef.current || busyRef.current) return;
    const epoch = epochRef.current;
    const problemId = problemIdRef.current;
    const code = view.state.doc.toString();
    runningRef.current = true;
    setRunning(true);
    setError(null);
    try {
      const res = await invoke("cmd_run_code", { problemId, code });
      if (epoch !== epochRef.current) return;
      setResult(res);
      setRunCount((c) => c + 1);
      if (res.passed) {
        passedCodeRef.current = code;
        passedAtRef.current = performance.now();
        if (solvedAtRef.current === null) {
          const at = pausedAtRef.current ?? performance.now();
          solvedAtRef.current = at;
          setSolvedAt(at);
        }
        setPassed(true);
        setConsecutiveFails(0);
      } else {
        passedCodeRef.current = null;
        setPassed(false);
        setConsecutiveFails((n) => n + 1);
      }
    } catch (err) {
      if (epoch !== epochRef.current) return;
      setError(`Run failed: ${errorMessage(err)}`);
    } finally {
      if (epoch === epochRef.current) {
        runningRef.current = false;
        setRunning(false);
      }
    }
  }, []);
  const fetchNext = useCallback(async () => {
    const cur = currentRef.current;
    const epoch = epochRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await invoke("cmd_next_problem", {
        skillId: cur.reason === "skill_grind" ? cur.skillId : null,
        skipAttempt: false,
      });
      // The user picked another problem meanwhile: theirs wins.
      if (epoch !== epochRef.current) return;
      if (next.problem.id === problemIdRef.current) resetForProblem(next.problem);
      callbacksRef.current.onProblemChange(next);
    } catch (err) {
      if (epoch !== epochRef.current) return;
      setNextPending(true);
      setError(`Couldn't load the next problem: ${errorMessage(err)}`);
    } finally {
      if (epoch === epochRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [resetForProblem]);

  const submit = useCallback(
    async (grade: Grade) => {
      if (busyRef.current || runningRef.current) return;
      const code = grade === "fail" ? viewRef.current?.state.doc.toString() ?? null : passedCodeRef.current;
      if (code === null) return;
      const cur = currentRef.current;
      const epoch = epochRef.current;
      const end = grade === "fail" ? performance.now() : solvedAtRef.current ?? performance.now();
      const elapsedMs = Math.max(0, Math.round(end - startedAtRef.current));
      busyRef.current = true;
      setBusy(true);
      setError(null);
      // A recorded solve deletes the draft, so no save may still be on its way behind it.
      const hadDraft = grade !== "fail" && cancelDraft();
      try {
        await draftSaveRef.current;
        const next = await invoke("cmd_submit_rating", {
          problemId: cur.problem.id,
          code,
          grade,
          skipAttempt: cur.skipAttempt,
          elapsedMs,
        });
        callbacksRef.current.onRatingChange(next);
        // Edits made while the rating was being saved are for a finished problem.
        if (grade !== "fail" && epoch === epochRef.current) cancelDraft();
      } catch (err) {
        if (epoch !== epochRef.current) {
          notice(`Couldn't save your result: ${errorMessage(err)}`);
          return;
        }
        if (hadDraft) scheduleDraft();
        setError(`Couldn't save your result: ${errorMessage(err)}`);
        busyRef.current = false;
        setBusy(false);
        return;
      }
      if (epoch !== epochRef.current) return;
      setPassed(false);
      await fetchNext();
    },
    [cancelDraft, fetchNext, notice, scheduleDraft],
  );

  const solved = passed || nextPending;
  const goNext = (grade: PassGrade) => void (nextPending ? fetchNext() : submit(grade));
  const toggleHints = useCallback(() => {
    // Asking for a hint shows one; there is no second click to reveal it.
    setHintsShown((n) => Math.max(1, n));
    setHintsOpen((o) => !o);
  }, []);

  /** Ctrl+Enter: Run, and Next (no easy bonus) once the code on screen is the code that passed. */
  runRef.current = () => {
    if (reference !== null) return;
    const unchanged = passedCodeRef.current !== null && viewRef.current?.state.doc.toString() === passedCodeRef.current;
    if (!nextPending && !(passed && unchanged)) void run();
    else if (performance.now() - passedAtRef.current > NEXT_GUARD_MS) goNext(DEFAULT_PASS_GRADE);
  };

  const onCompare = useCallback(async () => {
    const userCode = passedCodeRef.current;
    if (userCode === null) return;
    const epoch = epochRef.current;
    const { id, title } = currentRef.current.problem;
    try {
      const { referenceSolution } = await invoke("cmd_get_reference_solution", { problemId: id });
      if (epoch === epochRef.current) setReference({ title, userCode, referenceCode: referenceSolution });
    } catch (err) {
      if (epoch === epochRef.current) setError(`Couldn't load the reference: ${errorMessage(err)}`);
    }
  }, []);
  const closeReference = useCallback(() => setReference(null), []);

  useEffect(() => {
    if (!active) {
      pausedAtRef.current = performance.now();
      return;
    }
    if (pausedAtRef.current !== null) {
      if (solvedAtRef.current === null) {
        startedAtRef.current += performance.now() - pausedAtRef.current;
        setStartedAt(startedAtRef.current);
      }
      pausedAtRef.current = null;
    }
    viewRef.current?.requestMeasure();
    viewRef.current?.focus();
  }, [active]);

  // Shortcuts that work anywhere in the workspace (the editor handles its own Ctrl+Enter).
  const shortcutsOn = active && reference === null;
  useEffect(() => {
    if (!shortcutsOn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.shiftKey) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && e.key === "Enter") {
        e.preventDefault();
        runRef.current();
      } else if (mod && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        if (!e.repeat) toggleLayout();
      } else if (e.altKey && !mod && e.code === "KeyH") {
        e.preventDefault();
        if (!e.repeat) toggleHints();
      }
    };
    // Before the editor sees it: a held Ctrl+Enter must not run, pass and move on by itself.
    const dropRepeat = (e: KeyboardEvent) => {
      if (!e.repeat || e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", dropRepeat, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", dropRepeat, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [shortcutsOn, toggleHints]);

  const toggleLayout = () =>
    callbacksRef.current.onPrefsChange({ layoutPreset: prefsRef.current.layoutPreset === "zen" ? "side-by-side" : "zen" });
  const toggleTheme = () => onPrefsChange({ theme: prefs.theme === "dark" ? "light" : "dark" });
  /** Probes Ollama lazily (menu open, toggle, Retry) and never blocks the editor. */
  const refreshFimStatus = useCallback(async (force = false, openIfNotReady = false) => {
    const seq = ++fimCheckSeqRef.current;
    setFimChecking(true);
    try {
      const status = await checkFimStatus(DEFAULT_FIM_CONFIG, { force });
      if (seq !== fimCheckSeqRef.current) return;
      setFimStatus(status);
      if (status.state === "ready") setFimSetupOpen(false);
      else if (openIfNotReady) setFimSetupOpen(true);
    } finally {
      if (seq === fimCheckSeqRef.current) setFimChecking(false);
    }
  }, []);

  const onMenuOpen = useCallback(() => {
    if (ghostEnabledRef.current) void refreshFimStatus();
  }, [refreshFimStatus]);

  const setGhostEnabled = (on: boolean) => {
    ghostEnabledRef.current = on;
    onPrefsChange({ fimGhostText: on });
    const view = viewRef.current;
    if (view) {
      if (!on) dismissFimGhost(view);
      view.focus();
    }
  };

  const turnOffFim = () => {
    fimCheckSeqRef.current += 1;
    setFimChecking(false);
    setFimSetupOpen(false);
    setGhostEnabled(false);
  };

  const toggleFim = () => {
    if (ghostEnabledRef.current) {
      if (fimStatus?.state === "ready") {
        turnOffFim();
        return;
      }
      // Setup needed (or not checked yet): explain what is missing instead of toggling into nothing.
      setFimSetupOpen(true);
      if (!fimStatus && !fimChecking) void refreshFimStatus(false, true);
      return;
    }
    setFimSetupOpen(false);
    setGhostEnabled(true);
    void refreshFimStatus(false, true);
  };

  const canSkip = runCount > 0 && !solved && !busy && !running;
  const stuck = consecutiveFails >= FAILS_BEFORE_HINT;
  const fimLabel = !prefs.fimGhostText
    ? "AI ghost text Off"
    : fimStatus?.state === "ready"
      ? "AI ghost text - ready"
      : "AI ghost text - setup needed";
  const menu: MenuItem[] = [
    { label: zen ? "Show the problem" : "Hide the problem", keys: "Ctrl+B", onSelect: toggleLayout },
    { label: prefs.theme === "dark" ? "Light theme" : "Dark theme", onSelect: toggleTheme },
    { label: fimLabel, checked: prefs.fimGhostText, onSelect: toggleFim },
    { label: "Start over", disabled: busy, onSelect: resetToStarter },
    { label: "Skip this problem", disabled: !canSkip, onSelect: () => void submit("fail") },
  ];
  const status = running
    ? "Running…"
    : solved && solvedAt !== null
      ? `Solved in ${formatClock(solvedAt - startedAt)}`
      : result
        ? summarize(result)
        : "";

  const fimGuidance: ReactNode = (() => {
    if (!prefs.fimGhostText || !fimSetupOpen) return null;
    const endpoint = fimStatus?.baseUrl ?? DEFAULT_FIM_CONFIG.baseUrl;
    const model = fimStatus?.model ?? DEFAULT_FIM_CONFIG.model;
    let text: ReactNode;
    if (!fimStatus) {
      text = (
        <>
          Checking Ollama at <code>{endpoint}</code> for <code>{model}</code>…
        </>
      );
    } else if (fimStatus.state === "ready") {
      text = (
        <>
          Ollama is ready at <code>{endpoint}</code> with <code>{model}</code>.
        </>
      );
    } else if (fimStatus.state === "model-missing") {
      text = (
        <>
          Ollama is running at <code>{endpoint}</code>, but the FIM model <code>{model}</code> is missing. Run{" "}
          <code>ollama pull {model}</code>.
        </>
      );
    } else if (fimStatus.nonLoopback) {
      text = (
        <>
          AI ghost text only checks a loopback Ollama endpoint, so <code>{endpoint}</code> was not probed. Use{" "}
          <code>{DEFAULT_FIM_CONFIG.baseUrl}</code> to check it.
        </>
      );
    } else {
      text = (
        <>
          Ollama isn't reachable at <code>{endpoint}</code>. Start it with <code>ollama serve</code>, then run{" "}
          <code>ollama pull {model}</code>.
        </>
      );
    }
    return (
      <div
        className="cw__fim-setup"
        role="status"
        aria-live="polite"
        style={{
          flex: "none",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px 12px",
          padding: "8px 16px",
          borderTop: "1px solid var(--hairline)",
          background: "var(--card)",
          color: "var(--text-muted)",
          fontSize: "13px",
          lineHeight: 1.5,
          overflowWrap: "anywhere",
        }}
      >
        <span style={{ flex: "1 1 260px", minWidth: 0 }}>{text}</span>
        <span style={{ display: "flex", gap: "4px", flex: "none" }}>
          <button
            type="button"
            className="ab__quiet"
            disabled={fimChecking}
            onClick={() => void refreshFimStatus(true, true)}
          >
            Retry
          </button>
          <button type="button" className="ab__quiet" onClick={turnOffFim}>
            Turn off
          </button>
          <button type="button" className="ab__quiet" onClick={() => setFimSetupOpen(false)}>
            Dismiss
          </button>
        </span>
      </div>
    );
  })();

  const hintsDrawer = (
    <SpoilerHintsDrawer
      open={hintsOpen}
      hints={problem.hints}
      revealedCount={hintsShown}
      pulse={stuck && hintsShown === 0}
      onToggle={toggleHints}
      onRevealNext={() => setHintsShown((n) => Math.min(problem.hints.length, n + 1))}
    />
  );

  return (
    <div className="cw">
      <Group
        orientation="horizontal"
        onLayoutChanged={(layout, meta) => {
          const share = layout.problem;
          if (meta.isUserInteraction && share !== undefined) onPrefsChange({ splitPercent: Math.round(share * 10) / 10 });
        }}
      >
        {!zen && (
          <Panel key="problem" id="problem" defaultSize={`${prefs.splitPercent}%`} minSize="25%" maxSize="75%">
            <section className="cw__problem" aria-labelledby={titleId}>
              <header>
                <h1 id={titleId} className="cw__title">
                  {problem.title}
                </h1>
                <p className="cw__meta">
                  {MODE_LABEL[problem.mode] ?? problem.mode} · Elo {problem.elo}
                  {current.skipAttempt ? " · skip attempt" : ""}
                </p>
              </header>
              <Prompt title={problem.title} text={problem.promptMd} onNotice={notice} />
              {hintsDrawer}
            </section>
          </Panel>
        )}
        {!zen && <Separator key="split" id="split" className="cw__resize" aria-label="Resize the problem panel" />}
        <Panel key="solution" id="solution" minSize="25%">
          <section className="cw__right" aria-label="Solution">
            <div ref={hostRef} className="cw__editor" />
            {/* The problem panel is hidden here; hints must stay reachable with Alt+H. */}
            {zen && hintsOpen && <div className="cw__zen-hints">{hintsDrawer}</div>}
            {error && (
              <p className="cw__error" role="alert">
                {error}
              </p>
            )}
            <div className={`cw__results${running ? " cw__results--stale" : ""}`}>
              <RunPanel key={runCount} result={result} />
            </div>
            {fimGuidance}
            <ActionBar
              status={status}
              tone={running ? "plain" : solved ? "pass" : result ? "fail" : "plain"}
              solved={solved}
              running={running}
              busy={busy}
              suspended={!shortcutsOn}
              menu={menu}
              onMenuOpen={onMenuOpen}
              onSkip={canSkip && stuck ? () => void submit("fail") : null}
              onRun={() => void run()}
              onNext={() => goNext(DEFAULT_PASS_GRADE)}
              onEasy={() => goNext(EASY_PASS_GRADE)}
              onCompare={() => void onCompare()}
            />
          </section>
        </Panel>
      </Group>
      <ReferenceDiffModal
        open={reference !== null && active}
        problemTitle={reference?.title ?? ""}
        userCode={reference?.userCode ?? ""}
        referenceCode={reference?.referenceCode ?? ""}
        onClose={closeReference}
      />
    </div>
  );
}
