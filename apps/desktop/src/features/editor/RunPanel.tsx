import { useId, useState } from "react";
import type { AstHintKind, RunResult, TestCaseResult } from "@elodev/contracts";
import { RUN_TIMEOUT_MS } from "@elodev/contracts";

const STYLE_ID = "elodev-run-panel-styles";
const STYLES = `
.rp { display: flex; flex-direction: column; gap: var(--space-3); padding: var(--space-3) var(--space-4); font-size: 13px; color: var(--text); }
.rp__head { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.rp__summary { font-weight: 600; }
.rp__summary--pass { color: var(--pass); }
.rp__summary--fail { color: var(--fail); }
.rp__spacer { flex: 1; }
.rp__timing { font-family: var(--font-mono); }
.rp__timing--fast { color: var(--pass); border-color: color-mix(in srgb, var(--pass) 40%, var(--hairline)); background: var(--pass-glow); }
.rp__bar { height: 3px; border-radius: var(--radius-pill); background: var(--hairline); overflow: hidden; }
.rp__bar > span { display: block; height: 100%; background: var(--fail); transition: width var(--dur-med) var(--ease-out); }
.rp__bar--pass > span { background: var(--pass); box-shadow: 0 0 10px var(--pass); }
.rp__banner { display: flex; gap: var(--space-2); align-items: flex-start; padding: var(--space-2) var(--space-3); border-radius: var(--radius-control); border: 1px solid; font-size: 12.5px; }
.rp__banner--timeout { border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.rp__banner--error { border-color: color-mix(in srgb, var(--fail) 45%, transparent); background: color-mix(in srgb, var(--fail) 10%, transparent); color: color-mix(in srgb, var(--fail) 70%, var(--text)); }
.rp__banner pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
.rp__tests { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-1); }
.rp__test { border: 1px solid var(--hairline); border-radius: var(--radius-control); background: var(--card); }
.rp__test--fail { border-color: color-mix(in srgb, var(--fail) 30%, var(--hairline)); }
.rp__test-row { display: flex; align-items: center; gap: var(--space-2); padding: 6px var(--space-3); font-family: var(--font-mono); font-size: 12.5px; }
.rp__mark { flex: none; width: 16px; height: 16px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; font-weight: 700; color: var(--void); }
.rp__mark--pass { background: var(--pass); }
.rp__mark--fail { background: var(--fail); }
.rp__test-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp__test-body { padding: 0 var(--space-3) var(--space-2) calc(var(--space-3) + 24px); display: flex; flex-direction: column; gap: var(--space-1); }
.rp__msg { color: var(--text-muted); font-family: var(--font-mono); font-size: 12px; white-space: pre-wrap; word-break: break-word; margin: 0; }
.rp__diff { display: grid; grid-template-columns: auto 1fr; gap: 2px var(--space-2); font-family: var(--font-mono); font-size: 12px; margin: 0; }
.rp__diff dt { color: var(--text-dim); }
.rp__diff dd { margin: 0; white-space: pre-wrap; word-break: break-word; padding: 0 6px; border-radius: 4px; }
.rp__diff-exp { color: var(--pass); background: var(--pass-glow); }
.rp__diff-act { color: color-mix(in srgb, var(--fail) 75%, var(--text)); background: color-mix(in srgb, var(--fail) 12%, transparent); }
.rp__hints { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.rp__hint { border-color: color-mix(in srgb, var(--violet) 45%, var(--hairline)); background: var(--violet-glow); color: var(--text); }
.rp__hint b { color: color-mix(in srgb, var(--violet) 60%, var(--text)); font-weight: 600; }
.rp__hint .mono { color: var(--text-muted); }
.rp__stream { border: 1px solid var(--hairline); border-radius: var(--radius-control); background: var(--card); }
.rp__stream-toggle { appearance: none; width: 100%; display: flex; align-items: center; gap: var(--space-2); background: transparent; border: none; color: var(--text-muted); font: inherit; font-size: 12px; padding: 6px var(--space-3); cursor: pointer; text-align: left; }
.rp__stream-toggle:hover { color: var(--text); }
.rp__chev { display: inline-block; transition: transform var(--dur-fast) var(--ease-out); }
.rp__chev--open { transform: rotate(90deg); }
.rp__stream pre { margin: 0; padding: var(--space-2) var(--space-3); border-top: 1px solid var(--hairline); max-height: 180px; overflow: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; color: var(--text-muted); }
.rp__stream--err pre { color: color-mix(in srgb, var(--fail) 65%, var(--text)); }
.rp__empty { color: var(--text-dim); font-size: 12.5px; display: flex; align-items: center; gap: var(--space-2); }
.rp__empty kbd, .rp kbd { font-size: 11px; padding: 1px 6px; border-radius: 5px; border: 1px solid var(--hairline-strong); background: var(--elevated); color: var(--text-muted); }
.rp__spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--hairline-strong); border-top-color: var(--cobalt); animation: rp-spin 0.7s linear infinite; }
@keyframes rp-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .rp__spinner { animation: none; border-color: var(--cobalt); } }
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

const HINT_LABEL: Record<AstHintKind, string> = {
  missing_return: "Missing return",
  assign_vs_compare: "= vs ==",
  mutate_while_iterating: "Mutating while iterating",
};

function prettyTestName(name: string): string {
  const leaf = name.includes("::") ? name.slice(name.lastIndexOf("::") + 2) : name;
  return leaf;
}

function TestRow({ test }: { test: TestCaseResult }) {
  const hasDiff = !test.passed && (test.expected !== null || test.actual !== null);
  return (
    <li className={`rp__test${test.passed ? "" : " rp__test--fail"}`}>
      <div className="rp__test-row">
        <span className={`rp__mark rp__mark--${test.passed ? "pass" : "fail"}`} aria-hidden="true">
          {test.passed ? "✓" : "✕"}
        </span>
        <span className="rp__test-name" title={test.name}>
          {prettyTestName(test.name)}
        </span>
        <span style={SR_ONLY}>
          {test.passed ? "passed" : "failed"}
        </span>
      </div>
      {!test.passed && (hasDiff || test.message) && (
        <div className="rp__test-body">
          {hasDiff && (
            <dl className="rp__diff">
              <dt>expected</dt>
              <dd className="rp__diff-exp">{test.expected ?? "—"}</dd>
              <dt>actual</dt>
              <dd className="rp__diff-act">{test.actual ?? "—"}</dd>
            </dl>
          )}
          {test.message && <pre className="rp__msg">{test.message}</pre>}
        </div>
      )}
    </li>
  );
}

const SR_ONLY = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

function Stream({ label, text, error }: { label: string; text: string; error?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const lines = text.split("\n").length;
  return (
    <div className={`rp__stream${error ? " rp__stream--err" : ""}`}>
      <button type="button" className="rp__stream-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <span className={`rp__chev${open ? " rp__chev--open" : ""}`} aria-hidden="true">
          ›
        </span>
        {label}
        <span className="mono" style={{ color: "var(--text-dim)" }}>
          {lines} line{lines === 1 ? "" : "s"}
        </span>
      </button>
      {open && (
        <pre id={id} className="mono">
          {text}
        </pre>
      )}
    </div>
  );
}

export default function RunPanel(props: { result: RunResult | null; running: boolean }) {
  const { result, running } = props;

  if (!result) {
    return (
      <section className="rp" aria-label="Test results" aria-live="polite" aria-busy={running}>
        <div className="rp__empty">
          {running ? (
            <>
              <span className="rp__spinner" aria-hidden="true" /> Running tests…
            </>
          ) : (
            <>
              Run your solution with <kbd>Ctrl</kbd>+<kbd>Enter</kbd> to see test results.
            </>
          )}
        </div>
      </section>
    );
  }

  const fast = result.durationMs < 80;
  const ratio = result.totalCount > 0 ? result.passedCount / result.totalCount : 0;
  const summary = result.timedOut
    ? "Timed out"
    : result.error
      ? "Did not run"
      : result.passed
        ? `All ${result.totalCount} tests passed`
        : `${result.passedCount}/${result.totalCount} tests passed`;

  return (
    <section className="rp" aria-label="Test results" aria-busy={running}>
      <div className="rp__head" aria-live="polite">
        {running && <span className="rp__spinner" aria-label="Running" />}
        <span className={`rp__summary rp__summary--${result.passed ? "pass" : "fail"}`}>{summary}</span>
        <span className="rp__spacer" />
        <span className={`pill rp__timing${fast ? " rp__timing--fast" : ""}`} title="Wall time of your code">
          {Math.round(result.durationMs)} ms
        </span>
      </div>
      {result.totalCount > 0 && (
        <div
          className={`rp__bar${result.passed ? " rp__bar--pass" : ""}`}
          role="progressbar"
          aria-label="Tests passed"
          aria-valuemin={0}
          aria-valuemax={result.totalCount}
          aria-valuenow={result.passedCount}
        >
          <span style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
      )}
      {result.timedOut && (
        <div className="rp__banner rp__banner--timeout" role="alert">
          <span aria-hidden="true">⏱</span>
          <span>
            Execution exceeded the {(RUN_TIMEOUT_MS / 1000).toFixed(1)}s limit. Look for an infinite loop or an
            algorithm that grows too fast.
          </span>
        </div>
      )}
      {result.error && (
        <div className="rp__banner rp__banner--error" role="alert">
          <span aria-hidden="true">!</span>
          <pre className="mono">{result.error}</pre>
        </div>
      )}
      {result.hints.length > 0 && (
        <div className="rp__hints" aria-label="Code hints">
          {result.hints.map((h, i) => (
            <span
              key={`${h.kind}-${h.line}-${i}`}
              className="pill rp__hint"
              title={h.message}
              role="note"
              aria-label={`${HINT_LABEL[h.kind] ?? h.kind} on line ${h.line}: ${h.message}`}
            >
              <b>{HINT_LABEL[h.kind] ?? h.kind}</b>
              <span className="mono">L{h.line}</span>
            </span>
          ))}
        </div>
      )}
      {result.tests.length > 0 && (
        <ul className="rp__tests" aria-label="Test cases">
          {result.tests.map((t) => (
            <TestRow key={t.name} test={t} />
          ))}
        </ul>
      )}
      {result.stdout.trim().length > 0 && <Stream label="stdout" text={result.stdout} />}
      {result.stderr.trim().length > 0 && <Stream label="stderr" text={result.stderr} error />}
    </section>
  );
}
