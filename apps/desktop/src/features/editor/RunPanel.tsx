import { useId, useState } from "react";
import type { AstHintKind, RunResult, TestCaseResult } from "@elodev/contracts";
import { RUN_TIMEOUT_MS } from "@elodev/contracts";

const HINT_LABEL: Record<AstHintKind, string> = {
  missing_return: "Missing return",
  assign_vs_compare: "= vs ==",
  mutate_while_iterating: "Mutating while iterating",
};

/**
 * Turn a pytest node name into a readable label while keeping the raw name in the
 * hover title. Examples: test_valid_invoice -> "Valid invoice",
 * TestMath::test_sum -> "Sum", test_add[1-2] -> "Add [1-2]".
 */
export function humanizeTestName(name: string): string {
  const raw = name.trim();
  if (!raw) return raw;
  const leaf = raw.includes("::") ? raw.slice(raw.lastIndexOf("::") + 2) : raw;
  const bracket = leaf.indexOf("[");
  const base = bracket >= 0 ? leaf.slice(0, bracket) : leaf;
  const param = bracket >= 0 ? leaf.slice(bracket) : "";
  const withoutPrefix = /^test_/i.test(base) ? base.replace(/^test_/i, "") : base;
  const words = withoutPrefix.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  const readableBase = words ? words.charAt(0).toUpperCase() + words.slice(1) : base.trim();
  if (!readableBase) return leaf || raw;
  return param ? `${readableBase} ${param}` : readableBase;
}

function FailedTest({ test }: { test: TestCaseResult }) {
  const hasDiff = test.expected !== null || test.actual !== null;
  // The first line only repeats the two values; what follows says which call produced them.
  const message = hasDiff ? test.message?.split("\n").slice(1).join("\n").replace(/^\s*\+\s*/gm, "") : test.message;
  return (
    <div className="rp__test-body">
      {hasDiff && (
        <dl className="rp__diff">
          <dt>expected</dt>
          <dd className="rp__diff-exp">{test.expected ?? "—"}</dd>
          <dt>actual</dt>
          <dd className="rp__diff-act">{test.actual ?? "—"}</dd>
        </dl>
      )}
      {message && <pre className="rp__msg">{message}</pre>}
    </div>
  );
}

function Stream({ label, text, error }: { label: string; text: string; error?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={`rp__stream${error ? " rp__stream--err" : ""}`}>
      <button type="button" className="rp__stream-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <span className={`rp__chev${open ? " rp__chev--open" : ""}`} aria-hidden="true">
          ›
        </span>
        {label}
      </button>
      {open && (
        <pre id={id} className="mono">
          {text}
        </pre>
      )}
    </div>
  );
}

export function summarize(result: RunResult): string {
  if (result.timedOut) return "Timed out";
  if (result.error) return "Did not run";
  if (result.passed) return `All ${result.totalCount} tests passed`;
  return `${result.passedCount} of ${result.totalCount} tests passed`;
}

/** Only what needs attention: nothing before the first run, and only the output once everything passes. */
export default function RunPanel({ result }: { result: RunResult | null }) {
  if (!result) return null;
  const failed = result.tests.filter((t) => !t.passed);
  const stdout = result.stdout.trim().length > 0;
  const stderr = result.stderr.trim().length > 0;
  if (result.passed && !stdout && !stderr) return null;
  return (
    <section className="rp" aria-label="Test results">
      {result.timedOut && (
        <p className="rp__note">
          Your code ran longer than {(RUN_TIMEOUT_MS / 1000).toFixed(1)} s. Look for an infinite loop, or an approach that grows too fast.
        </p>
      )}
      {result.error && <pre className="rp__error">{result.error}</pre>}
      {result.hints.map((h, i) => (
        <p key={`${h.kind}-${h.line}-${i}`} className="rp__note">
          <b>
            Line {h.line}: {HINT_LABEL[h.kind] ?? h.kind}.
          </b>{" "}
          {h.message}
        </p>
      ))}
      {failed.length > 0 && (
        <ul className="rp__tests" aria-label="Failed tests">
          {/* One problem at a time: the others are a click away. */}
          {failed.map((t, i) => (
            <li key={`${t.name}-${i}`}>
              <details open={i === 0}>
                <summary title={t.name}>{humanizeTestName(t.name)}</summary>
                <FailedTest test={t} />
              </details>
            </li>
          ))}
        </ul>
      )}
      {stdout && <Stream label="Output" text={result.stdout} />}
      {stderr && <Stream label="Errors" text={result.stderr} error />}
    </section>
  );
}
