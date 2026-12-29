import { useEffect, useId, useMemo, useRef } from "react";
import { createPortal } from "react-dom";

export interface ReferenceDiffModalProps {
  open: boolean;
  problemTitle: string;
  userCode: string;
  referenceCode: string;
  onClose: () => void;
}

interface Line {
  n: number;
  text: string;
}

interface Row {
  left: Line | null;
  right: Line | null;
  same: boolean;
}

/** Above this many table cells the changed block is shown as removed-then-added. */
const MAX_LCS_CELLS = 4_000_000;

function splitLines(code: string): string[] {
  const text = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return text === "" ? [] : text.split("\n");
}

/** Line diff by longest common subsequence, with removals and additions paired side by side. */
function diffRows(a: string[], b: string[]): Row[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const rows: Row[] = [];
  const same = (i: number, j: number) =>
    rows.push({ left: { n: i + 1, text: a[i]! }, right: { n: j + 1, text: b[j]! }, same: true });
  let removed: Line[] = [];
  let added: Line[] = [];
  const flush = () => {
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      rows.push({ left: removed[k] ?? null, right: added[k] ?? null, same: false });
    }
    removed = [];
    added = [];
  };

  for (let i = 0; i < start; i++) same(i, i);

  const h = endA - start;
  const w = endB - start;
  // lcs[i][j]: common length of a[start+i..endA] and b[start+j..endB].
  const lcs = h * w <= MAX_LCS_CELLS ? new Uint32Array((h + 1) * (w + 1)) : null;
  if (lcs) {
    for (let i = h - 1; i >= 0; i--) {
      for (let j = w - 1; j >= 0; j--) {
        lcs[i * (w + 1) + j] =
          a[start + i] === b[start + j]
            ? lcs[(i + 1) * (w + 1) + j + 1]! + 1
            : Math.max(lcs[(i + 1) * (w + 1) + j]!, lcs[i * (w + 1) + j + 1]!);
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < h || j < w) {
    if (lcs && i < h && j < w && a[start + i] === b[start + j]) {
      flush();
      same(start + i, start + j);
      i++;
      j++;
    } else if (i < h && (j >= w || !lcs || lcs[(i + 1) * (w + 1) + j]! >= lcs[i * (w + 1) + j + 1]!)) {
      removed.push({ n: start + i + 1, text: a[start + i]! });
      i++;
    } else {
      added.push({ n: start + j + 1, text: b[start + j]! });
      j++;
    }
  }
  flush();
  for (let k = 0; endA + k < a.length; k++) same(endA + k, endB + k);
  return rows;
}

function Cell({ line, kind }: { line: Line | null; kind: "same" | "del" | "add" }) {
  const changed = line !== null && kind !== "same";
  return (
    <>
      <td className="rd__num">{line?.n}</td>
      <td className={`rd__code${changed ? ` rd__code--${kind}` : ""}`}>
        {line && (
          <>
            <span className="rd__sign" aria-hidden="true">
              {changed ? (kind === "del" ? "−" : "+") : ""}
            </span>
            {changed && <span className="rd__sr">{kind === "del" ? "Only in yours: " : "Only in reference: "}</span>}
            {line.text}
          </>
        )}
      </td>
    </>
  );
}

function Dialog({ problemTitle, userCode, referenceCode, onClose }: Omit<ReferenceDiffModalProps, "open">) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const rows = useMemo(() => diffRows(splitLines(userCode), splitLines(referenceCode)), [userCode, referenceCode]);
  const changed = rows.filter((r) => !r.same).length;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    // Capture phase on window: shortcuts behind the modal never see the key.
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button, [tabindex="0"]') ?? [])];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      const inside = dialogRef.current?.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      previous?.focus();
    };
  }, []);

  return (
    <div
      className="rd"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div ref={dialogRef} className="rd__dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="rd__head">
          <h2 id={titleId}>Compare with reference: {problemTitle}</h2>
          <span className="rd__summary">{changed === 0 ? "Identical" : `${changed} differing line${changed === 1 ? "" : "s"}`}</span>
          <button ref={closeRef} type="button" className="rd__close" onClick={onClose} aria-keyshortcuts="Escape">
            Close (Esc)
          </button>
        </div>
        <div className="rd__body" tabIndex={0} role="region" aria-label="Line differences">
          <table className="rd__table">
            <colgroup>
              <col style={{ width: 56 }} />
              <col />
              <col style={{ width: 56 }} />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th colSpan={2} scope="colgroup">
                  Your solution
                </th>
                <th colSpan={2} scope="colgroup">
                  Reference solution
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  <Cell line={row.left} kind={row.same ? "same" : "del"} />
                  <Cell line={row.right} kind={row.same ? "same" : "add"} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export default function ReferenceDiffModal({ open, ...rest }: ReferenceDiffModalProps) {
  return open ? createPortal(<Dialog {...rest} />, document.body) : null;
}
